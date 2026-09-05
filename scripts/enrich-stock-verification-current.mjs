/**
 * Enrich dual-store August stock verification JSON with current DynamoDB quantities
 * for Pabitra Store (BWP6YVH) and TPWODL Store (BWPZ3JV).
 *
 *   node scripts/enrich-stock-verification-current.mjs
 */
import { readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { config } from 'dotenv';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, '../.env') });

const REGION = 'us-east-1';
const ITEMS_TABLE = process.env.ITEMS_TABLE || 'tenderflow_items';
const INSTITUTION = process.env.PROD_SEED_INSTITUTION || 'PABITRA001';
const PABITRA_STORE_ID = 'BWP6YVH';
const TPWODL_STORE_ID = 'BWPZ3JV';

const JSON_PATH = resolve(
  __dirname,
  '../data/items_update/2026-08-31-stock-update-verification.json',
);
const REVIEW_PATH = resolve(
  __dirname,
  '../data/items_update/2026-08-31-stock-update-review.json',
);

const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function cleanQty(n) {
  if (!Number.isFinite(n)) return 0;
  return Number.isInteger(n) ? n : Math.round(n * 10000) / 10000;
}

function readStoreQty(row, storeId) {
  const maps = [
    row.bhwanipatna,
    row.bhawanipatna,
    row.bhubaneshwar,
    row.bhubaneswar,
    row.location,
    row.storeStocks,
  ];
  for (const map of maps) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    if (storeId in map) return toNum(map[storeId]?.qty ?? map[storeId]);
    const key = Object.keys(map).find((k) => k.toLowerCase() === storeId.toLowerCase());
    if (key) return toNum(map[key]?.qty ?? map[key]);
  }
  return 0;
}

async function scanAll(tableName) {
  const items = [];
  let exclusiveStartKey;
  do {
    const page = await client.send(
      new ScanCommand({
        TableName: tableName,
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    items.push(...(page.Items ?? []));
    exclusiveStartKey = page.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return items;
}

function normalizeId(v) {
  return String(v ?? '').trim().toUpperCase();
}

function enrichStoreBlock(block, current) {
  if (!block) return;
  block.current_quantity = cleanQty(current);
  if (block.in_excel && block.updated_quantity != null) {
    block.delta = cleanQty(toNum(block.updated_quantity) - block.current_quantity);
  } else {
    block.delta = null;
  }
}

async function main() {
  const payload = JSON.parse(readFileSync(JSON_PATH, 'utf8'));
  console.log(`Reading DB: ${ITEMS_TABLE} @ ${REGION}`);
  const rows = (await scanAll(ITEMS_TABLE)).filter(
    (r) => String(r.institutionId || '') === INSTITUTION,
  );
  console.log(`Loaded ${rows.length} DB items`);

  const byId = new Map();
  for (const row of rows) {
    const id = normalizeId(row.item_id ?? row.item_code);
    if (!id) continue;
    byId.set(id, row);
    const code = normalizeId(row.item_code);
    if (code && code !== id) byId.set(code, row);
  }

  let matched = 0;
  let missing = 0;
  let pabitraChanged = 0;
  let tpwodlChanged = 0;
  const missingIds = [];

  for (const item of payload.items) {
    const row = byId.get(normalizeId(item.item_id));
    if (!row) {
      item.db_match = false;
      enrichStoreBlock(item.pabitra_store, 0);
      enrichStoreBlock(item.tpwodl_store, 0);
      // keep current as 0 for missing, but flag match false
      if (!item.pabitra_store.in_excel) item.pabitra_store.current_quantity = null;
      if (!item.tpwodl_store.in_excel) item.tpwodl_store.current_quantity = null;
      missing += 1;
      missingIds.push(item.item_id);
      continue;
    }

    item.db_match = true;
    matched += 1;
    enrichStoreBlock(item.pabitra_store, readStoreQty(row, PABITRA_STORE_ID));
    enrichStoreBlock(item.tpwodl_store, readStoreQty(row, TPWODL_STORE_ID));
    if (item.pabitra_store.in_excel && item.pabitra_store.delta) pabitraChanged += 1;
    if (item.tpwodl_store.in_excel && item.tpwodl_store.delta) tpwodlChanged += 1;
  }

  payload.note =
    'updated_quantity = Excel as of 31.08.2026. current_quantity = DynamoDB. '
    + `Pabitra=${PABITRA_STORE_ID}, TPWODL=${TPWODL_STORE_ID}.`;
  payload.enrichment = {
    env: 'prod',
    table: ITEMS_TABLE,
    region: REGION,
    stores: {
      pabitra_store_id: PABITRA_STORE_ID,
      tpwodl_store_id: TPWODL_STORE_ID,
    },
    matched,
    missing_in_db: missing,
    pabitra_quantity_changed: pabitraChanged,
    tpwodl_quantity_changed: tpwodlChanged,
    missing_item_ids: missingIds,
  };
  payload.counts = {
    ...payload.counts,
    matched,
    missing_in_db: missing,
    pabitra_quantity_changed: pabitraChanged,
    tpwodl_quantity_changed: tpwodlChanged,
  };

  writeFileSync(JSON_PATH, JSON.stringify(payload, null, 2), 'utf8');

  const reviewItems = payload.items.map((item) => ({
    item_id: item.item_id,
    item_name: item.item_name,
    category: item.category,
    db_match: item.db_match,
    pabitra_store: {
      store_id: item.pabitra_store.store_id,
      current_quantity: item.pabitra_store.current_quantity,
      updated_quantity: item.pabitra_store.updated_quantity,
      delta: item.pabitra_store.delta,
      in_excel: item.pabitra_store.in_excel,
    },
    tpwodl_store: {
      store_id: item.tpwodl_store.store_id,
      current_quantity: item.tpwodl_store.current_quantity,
      updated_quantity: item.tpwodl_store.updated_quantity,
      delta: item.tpwodl_store.delta,
      in_excel: item.tpwodl_store.in_excel,
    },
  }));

  writeFileSync(
    REVIEW_PATH,
    JSON.stringify(
      {
        statement_date: payload.statement_date,
        stores: payload.stores,
        summary: payload.counts,
        enrichment: payload.enrichment,
        items: reviewItems,
        changed_pabitra: reviewItems.filter((i) => i.pabitra_store.in_excel && i.pabitra_store.delta),
        changed_tpwodl: reviewItems.filter((i) => i.tpwodl_store.in_excel && i.tpwodl_store.delta),
        missing_in_db: reviewItems.filter((i) => i.db_match === false),
      },
      null,
      2,
    ),
    'utf8',
  );

  console.log(JSON.stringify(payload.enrichment, null, 2));
  console.log(`Updated ${JSON_PATH}`);
  console.log(`Updated ${REVIEW_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
