/**
 * Revert August stock apply using verification JSON + apply report.
 * - Restores previous Pabitra Store qty for updated/unchanged matched items
 * - Deletes items that were newly created by the apply
 *
 *   node scripts/revert-august-stock-update.mjs --confirm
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
const INSTITUTION = process.env.PROD_SEED_INSTITUTION || 'PABITRA001';
const PABITRA_STORE_ID = 'BWP6YVH';
const VERIFY_PATH = resolve(__dirname, '../data/items_update/2026-08-31-stock-update-verification.json');
const REPORT_PATH = resolve(__dirname, '../data/items_update/2026-08-31-stock-update-apply-report.json');
const REVERT_REPORT_PATH = resolve(__dirname, '../data/items_update/2026-08-31-stock-update-revert-report.json');

const dryRun = process.argv.includes('--dry-run');
const confirm =
  process.argv.includes('--confirm')
  || ['1', 'true', 'yes'].includes(String(process.env.PROD_CONFIRM || '').trim().toLowerCase());

if (ITEMS_TABLE.startsWith('beta_')) throw new Error('Refusing beta table');
if (!dryRun && !confirm) {
  console.error('Pass --dry-run or --confirm');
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

async function batchDelete(tableName, keys) {
  let deleted = 0;
  for (let i = 0; i < keys.length; i += 25) {
    const chunk = keys.slice(i, i + 25);
    let request = {
      RequestItems: {
        [tableName]: chunk.map((Key) => ({ DeleteRequest: { Key } })),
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
    deleted += chunk.length;
  }
  return deleted;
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

function restoreQty(row, storeId, qty, now) {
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
  next.item_qty = qty;
  next.qty = qty;
  next.updated_at = now;
  return next;
}

async function main() {
  const verify = JSON.parse(readFileSync(VERIFY_PATH, 'utf8'));
  const report = JSON.parse(readFileSync(REPORT_PATH, 'utf8'));
  if (report.mode !== 'applied') {
    console.log(`Apply report mode is "${report.mode}" — nothing to revert from that report.`);
  }

  const createdIds = new Set((report.created || []).map((r) => normalizeId(r.item_id)));
  const previousById = new Map();
  for (const item of verify.items || []) {
    const id = normalizeId(item.item_id);
    if (!id) continue;
    // Only restore matched items that had a prior DB quantity
    if (item.db_match === false) continue;
    previousById.set(id, {
      item_id: id,
      previous_quantity: item.current_quantity == null ? 0 : toNum(item.current_quantity),
      item_name: item.item_name,
    });
  }

  console.log('PROD stock REVERT');
  console.log(`Table: ${ITEMS_TABLE} (${REGION})`);
  console.log(`Restore qty for: ${previousById.size}`);
  console.log(`Delete created: ${createdIds.size}`);
  console.log(dryRun ? 'Mode: DRY RUN\n' : 'Mode: CONFIRM (REVERT)\n');

  const existing = (await scanAll(ITEMS_TABLE)).filter(
    (r) => String(r.institutionId || '') === INSTITUTION,
  );
  const byId = new Map(existing.map((r) => [normalizeId(r.item_id), r]));

  const now = new Date().toISOString();
  const toRestore = [];
  const restoreLog = [];
  const missingRestore = [];

  for (const [id, prev] of previousById) {
    if (createdIds.has(id)) continue; // will be deleted instead
    const row = byId.get(id);
    if (!row) {
      missingRestore.push(id);
      continue;
    }
    toRestore.push(restoreQty(row, PABITRA_STORE_ID, prev.previous_quantity, now));
    restoreLog.push({
      item_id: id,
      item_name: prev.item_name,
      restored_to: prev.previous_quantity,
    });
  }

  const deleteKeys = [];
  const deleteLog = [];
  for (const id of createdIds) {
    const row = byId.get(id);
    if (!row) continue;
    deleteKeys.push({ institutionId: INSTITUTION, item_id: id });
    deleteLog.push({ item_id: id, item_name: row.item_name });
  }

  console.log(`Will restore: ${toRestore.length}`);
  console.log(`Will delete: ${deleteKeys.length}`);
  if (missingRestore.length) console.log(`Missing for restore: ${missingRestore.length}`);

  const out = {
    mode: dryRun ? 'dry-run' : 'reverted',
    reverted_at: now,
    table: ITEMS_TABLE,
    region: REGION,
    store_id: PABITRA_STORE_ID,
    totals: {
      restore: toRestore.length,
      delete: deleteKeys.length,
      missing_for_restore: missingRestore.length,
    },
    restored: restoreLog,
    deleted: deleteLog,
    missing_for_restore: missingRestore,
  };

  if (dryRun) {
    writeFileSync(REVERT_REPORT_PATH, JSON.stringify(out, null, 2), 'utf8');
    console.log(`Dry-run report: ${REVERT_REPORT_PATH}`);
    return;
  }

  const restored = await batchPut(ITEMS_TABLE, toRestore);
  const deleted = await batchDelete(ITEMS_TABLE, deleteKeys);
  out.written_restore = restored;
  out.written_delete = deleted;
  writeFileSync(REVERT_REPORT_PATH, JSON.stringify(out, null, 2), 'utf8');
  console.log(`Restored: ${restored}`);
  console.log(`Deleted: ${deleted}`);
  console.log(`Report: ${REVERT_REPORT_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
