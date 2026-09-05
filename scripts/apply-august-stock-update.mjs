/**
 * Apply dual-store August 31.08.2026 stock verification JSON to prod.
 * - Pabitra Store (BWP6YVH): update qty from main Excel rows
 * - TPWODL Store (BWPZ3JV): update qty from TPWODL Excel rows (create item if missing)
 *
 *   node scripts/apply-august-stock-update.mjs --dry-run
 *   node scripts/apply-august-stock-update.mjs --confirm
 */
import { readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { config } from 'dotenv';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, '../.env') });

const REGION = 'us-east-1';
const ITEMS_TABLE = process.env.ITEMS_TABLE || 'tenderflow_items';
const STORE_TABLE = process.env.STORE_MANAGEMENT_TABLE || 'tenderflow_store_management';
const INSTITUTION = process.env.PROD_SEED_INSTITUTION || 'PABITRA001';
const PABITRA_STORE_ID = 'BWP6YVH';
const TPWODL_STORE_ID = 'BWPZ3JV';
const JSON_PATH = resolve(
  __dirname,
  '../data/items_update/2026-08-31-stock-update-verification.json',
);
const REPORT_PATH = resolve(
  __dirname,
  '../data/items_update/2026-08-31-stock-update-apply-report.json',
);

const dryRun = process.argv.includes('--dry-run');
const confirm =
  process.argv.includes('--confirm')
  || ['1', 'true', 'yes'].includes(String(process.env.PROD_CONFIRM || '').trim().toLowerCase());

if (ITEMS_TABLE.startsWith('beta_') || STORE_TABLE.startsWith('beta_')) {
  throw new Error('Refusing beta tables for prod stock apply');
}
if (!dryRun && !confirm) {
  console.error('Pass --dry-run or --confirm (or PROD_CONFIRM=1)');
  process.exit(1);
}

const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), {
  marshallOptions: { removeUndefinedValues: true },
});

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function normalizeId(v) {
  return String(v ?? '').trim();
}

function isBhawanipatnaLoc(loc, storeId) {
  const n = String(loc || '').trim().toLowerCase();
  if (n === 'bwp1' || n.includes('bwp') || n.includes('bhawan') || n.includes('bhwanipatna')) return true;
  const id = String(storeId || '').trim().toUpperCase();
  if (id.startsWith('BWP')) return true;
  if (id.startsWith('BHU')) return false;
  return false;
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

async function batchPut(tableName, rows) {
  let written = 0;
  for (let i = 0; i < rows.length; i += 25) {
    const chunk = rows.slice(i, i + 25);
    let request = {
      RequestItems: {
        [tableName]: chunk.map((Item) => ({ PutRequest: { Item } })),
      },
    };
    while (request) {
      const res = await client.send(new BatchWriteCommand(request));
      const unprocessed = res.UnprocessedItems?.[tableName];
      if (unprocessed?.length) {
        request = { RequestItems: { [tableName]: unprocessed } };
        await new Promise((r) => setTimeout(r, 200));
      } else {
        request = null;
      }
    }
    written += chunk.length;
  }
  return written;
}

function setStoreQtyOnMap(map, storeId, qty) {
  const next = map && typeof map === 'object' && !Array.isArray(map) ? { ...map } : {};
  const existing = next[storeId];
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    next[storeId] = { ...existing, qty };
  } else {
    next[storeId] = qty;
  }
  return next;
}

function readStoreQty(row, storeId) {
  const maps = [row.bhwanipatna, row.bhawanipatna, row.bhubaneshwar, row.location, row.storeStocks];
  for (const map of maps) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    if (storeId in map) return toNum(map[storeId]?.qty ?? map[storeId]);
  }
  return 0;
}

function applyStoreQty(row, storeId, qty) {
  const next = { ...row };
  const legacy = 'bh' + 'wanipatna';
  const correct = 'bha' + 'wanipatna';

  next[legacy] = setStoreQtyOnMap(next[legacy] ?? next[correct], storeId, qty);
  if (Object.prototype.hasOwnProperty.call(next, correct)) {
    next[correct] = setStoreQtyOnMap(next[correct], storeId, qty);
  }
  if (next.bhubaneshwar && typeof next.bhubaneshwar === 'object' && storeId in next.bhubaneshwar) {
    next.bhubaneshwar = setStoreQtyOnMap(next.bhubaneshwar, storeId, qty);
  }
  if (next.location && typeof next.location === 'object' && !Array.isArray(next.location)) {
    next.location = setStoreQtyOnMap(next.location, storeId, qty);
  }
  if (next.storeStocks && typeof next.storeStocks === 'object' && !Array.isArray(next.storeStocks)) {
    next.storeStocks = setStoreQtyOnMap(next.storeStocks, storeId, qty);
  }
  return next;
}

function syncTotals(row) {
  const next = { ...row };
  // Keep item_qty as sum of known store maps where possible; fallback Pabitra+TPWODL
  const pabitra = readStoreQty(next, PABITRA_STORE_ID);
  const tpwodl = readStoreQty(next, TPWODL_STORE_ID);
  const total = pabitra + tpwodl;
  next.item_qty = total;
  next.qty = total;
  return next;
}

function buildNewItem(excel, stores, now) {
  const pabitraQty = excel.pabitra_store?.in_excel
    ? Math.max(0, toNum(excel.pabitra_store.updated_quantity))
    : 0;
  const tpwodlQty = excel.tpwodl_store?.in_excel
    ? Math.max(0, toNum(excel.tpwodl_store.updated_quantity))
    : 0;
  const rate = Math.max(0, toNum(excel.unit_rate));
  const code = normalizeId(excel.item_id);
  const bhwanipatna = {};
  const bhubaneshwar = {};

  for (const store of stores) {
    if (isBhawanipatnaLoc(store.operation_location, store.store_id)) {
      let qty = 0;
      if (store.store_id === PABITRA_STORE_ID) qty = pabitraQty;
      if (store.store_id === TPWODL_STORE_ID) qty = tpwodlQty;
      bhwanipatna[store.store_id] = qty;
    } else {
      bhubaneshwar[store.store_id] = 0;
    }
  }
  if (!(PABITRA_STORE_ID in bhwanipatna)) bhwanipatna[PABITRA_STORE_ID] = pabitraQty;
  if (!(TPWODL_STORE_ID in bhwanipatna)) bhwanipatna[TPWODL_STORE_ID] = tpwodlQty;

  const total = pabitraQty + tpwodlQty;
  return {
    institutionId: INSTITUTION,
    item_id: code,
    item_code: code,
    item_name: String(excel.item_name || '').trim(),
    unit: String(excel.unit || '').trim(),
    item_rate: rate,
    category: String(excel.category || '').trim(),
    sub_category: String(excel.sub_category || excel.category || '').trim(),
    bhwanipatna,
    bhubaneshwar,
    location: { ...bhwanipatna, ...bhubaneshwar },
    item_qty: total,
    qty: total,
    created_at: now,
    updated_at: now,
  };
}

async function main() {
  const payload = JSON.parse(readFileSync(JSON_PATH, 'utf8'));
  const excelItems = Array.isArray(payload.items) ? payload.items : [];
  if (!excelItems.length) throw new Error('No items in verification JSON');
  if (!excelItems[0].pabitra_store || !excelItems[0].tpwodl_store) {
    throw new Error('JSON is not dual-store format. Re-run parse + enrich first.');
  }

  console.log('PROD dual-store stock apply');
  console.log(`Table: ${ITEMS_TABLE} (${REGION})`);
  console.log(`Institution: ${INSTITUTION}`);
  console.log(`Pabitra: ${PABITRA_STORE_ID}`);
  console.log(`TPWODL:  ${TPWODL_STORE_ID}`);
  console.log(`Excel items: ${excelItems.length}`);
  console.log(dryRun ? 'Mode: DRY RUN\n' : 'Mode: CONFIRM (WRITE)\n');

  const [itemRows, storeRows] = await Promise.all([
    scanAll(ITEMS_TABLE),
    scanAll(STORE_TABLE),
  ]);

  const existing = itemRows.filter((r) => String(r.institutionId || '') === INSTITUTION);
  const stores = storeRows
    .filter((r) => String(r.institutionId || '') === INSTITUTION)
    .map((r) => ({
      store_id: String(r.store_id ?? '').trim(),
      store_name: String(r.store_name ?? r.name ?? '').trim(),
      operation_location: String(r.operation_location ?? '').trim()
        || (String(r.store_id || '').toUpperCase().startsWith('BHU') ? 'bhu1' : 'bwp1'),
    }))
    .filter((s) => s.store_id);

  const byId = new Map();
  for (const row of existing) {
    const id = normalizeId(row.item_id);
    if (id) byId.set(id, row);
    const code = normalizeId(row.item_code);
    if (code && !byId.has(code)) byId.set(code, row);
  }

  const now = new Date().toISOString();
  const toWrite = [];
  const report = {
    updated_pabitra: [],
    updated_tpwodl: [],
    created: [],
    unchanged: [],
  };

  for (const excel of excelItems) {
    const id = normalizeId(excel.item_id);
    const existingRow = byId.get(id);
    const pabitraExcel = Boolean(excel.pabitra_store?.in_excel);
    const tpwodlExcel = Boolean(excel.tpwodl_store?.in_excel);
    const pabitraQty = pabitraExcel ? Math.max(0, toNum(excel.pabitra_store.updated_quantity)) : null;
    const tpwodlQty = tpwodlExcel ? Math.max(0, toNum(excel.tpwodl_store.updated_quantity)) : null;

    if (!existingRow) {
      const created = buildNewItem(excel, stores, now);
      report.created.push({
        item_id: id,
        item_name: excel.item_name,
        category: excel.category,
        pabitra_qty: created.bhwanipatna?.[PABITRA_STORE_ID] ?? 0,
        tpwodl_qty: created.bhwanipatna?.[TPWODL_STORE_ID] ?? 0,
      });
      toWrite.push(created);
      continue;
    }

    let next = { ...existingRow };
    let changed = false;

    if (pabitraExcel) {
      const before = readStoreQty(existingRow, PABITRA_STORE_ID);
      next = applyStoreQty(next, PABITRA_STORE_ID, pabitraQty);
      if (before !== pabitraQty) {
        report.updated_pabitra.push({
          item_id: id,
          item_name: excel.item_name,
          from: before,
          to: pabitraQty,
        });
        changed = true;
      }
    }

    if (tpwodlExcel) {
      const before = readStoreQty(existingRow, TPWODL_STORE_ID);
      next = applyStoreQty(next, TPWODL_STORE_ID, tpwodlQty);
      if (before !== tpwodlQty) {
        report.updated_tpwodl.push({
          item_id: id,
          item_name: excel.item_name,
          from: before,
          to: tpwodlQty,
        });
        changed = true;
      }
    }

    next = syncTotals(next);
    next.updated_at = now;

    if (!changed) {
      report.unchanged.push({ item_id: id });
    }
    // Always write rows touched by excel so location/totals stay consistent
    if (pabitraExcel || tpwodlExcel) {
      toWrite.push(next);
    }
  }

  console.log(`Will write: ${toWrite.length}`);
  console.log(`  Pabitra qty changes: ${report.updated_pabitra.length}`);
  console.log(`  TPWODL qty changes:  ${report.updated_tpwodl.length}`);
  console.log(`  create new: ${report.created.length}`);
  console.log(`  already matching: ${report.unchanged.length}`);
  if (report.updated_pabitra[0]) console.log(`  sample pabitra: ${JSON.stringify(report.updated_pabitra[0])}`);
  if (report.created[0]) console.log(`  sample create: ${JSON.stringify(report.created[0])}`);

  const summary = {
    write: toWrite.length,
    updated_pabitra: report.updated_pabitra.length,
    updated_tpwodl: report.updated_tpwodl.length,
    created: report.created.length,
    unchanged: report.unchanged.length,
  };

  if (dryRun) {
    writeFileSync(
      REPORT_PATH,
      JSON.stringify({
        mode: 'dry-run',
        table: ITEMS_TABLE,
        region: REGION,
        stores: { pabitra: PABITRA_STORE_ID, tpwodl: TPWODL_STORE_ID },
        totals: summary,
        ...report,
      }, null, 2),
      'utf8',
    );
    console.log(`Dry-run report: ${REPORT_PATH}`);
    return;
  }

  const written = await batchPut(ITEMS_TABLE, toWrite);
  writeFileSync(
    REPORT_PATH,
    JSON.stringify({
      mode: 'applied',
      applied_at: now,
      table: ITEMS_TABLE,
      region: REGION,
      stores: { pabitra: PABITRA_STORE_ID, tpwodl: TPWODL_STORE_ID },
      written,
      totals: summary,
      ...report,
    }, null, 2),
    'utf8',
  );
  console.log(`Upserted: ${written}`);
  console.log(`Report: ${REPORT_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
