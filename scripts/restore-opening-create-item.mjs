/**
 * Recreate missing create_item opening actions after the August purge.
 * Qty = current store qty minus September net movements (avoids double-count).
 *
 *   node scripts/restore-opening-create-item.mjs --dry-run
 *   node scripts/restore-opening-create-item.mjs --confirm
 */
import { writeFileSync } from 'fs';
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
const INSTITUTION = 'PABITRA001';
const ACTIONS_TABLE = process.env.ACTIONS_TABLE || 'tenderflow_actions';
const ITEMS_TABLE = process.env.ITEMS_TABLE || 'tenderflow_items';
const OPENING_MS = Date.parse('2026-05-11T09:53:36.000Z');

const dryRun = process.argv.includes('--dry-run');
const confirm =
  process.argv.includes('--confirm')
  || ['1', 'true', 'yes'].includes(String(process.env.PROD_CONFIRM || '').trim().toLowerCase());

if (!dryRun && !confirm) {
  console.error('Pass --dry-run or --confirm');
  process.exit(1);
}

const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), {
  marshallOptions: { removeUndefinedValues: true },
});

function ymdInTz(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function parseDetails(raw) {
  if (raw == null) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  return {};
}

function toNum(v) {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function cloneQtyMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const inner = {};
      for (const [sid, q] of Object.entries(v)) inner[sid] = toNum(q);
      out[k] = inner;
    }
  }
  return out;
}

function subtractFromMap(map, storeId, qty) {
  if (!storeId || !qty) return map;
  for (const bucket of Object.values(map)) {
    if (bucket && Object.prototype.hasOwnProperty.call(bucket, storeId)) {
      bucket[storeId] = Math.max(0, toNum(bucket[storeId]) - qty);
      return map;
    }
  }
  const first = Object.values(map)[0];
  if (first && typeof first === 'object') {
    const firstStore = Object.keys(first)[0];
    if (firstStore) first[firstStore] = Math.max(0, toNum(first[firstStore]) - qty);
  }
  return map;
}

function mapTotal(map) {
  let n = 0;
  for (const bucket of Object.values(map)) {
    if (!bucket || typeof bucket !== 'object') continue;
    for (const q of Object.values(bucket)) n += toNum(q);
  }
  return n;
}

async function scanAll(tableName) {
  const items = [];
  let lastKey;
  do {
    const res = await client.send(
      new ScanCommand({ TableName: tableName, ExclusiveStartKey: lastKey }),
    );
    items.push(...(res.Items ?? []));
    lastKey = res.LastEvaluatedKey;
  } while (lastKey);
  return items.filter((r) => String(r.institutionId || '') === INSTITUTION);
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

async function main() {
  const [items, actions] = await Promise.all([scanAll(ITEMS_TABLE), scanAll(ACTIONS_TABLE)]);
  const existingCreate = new Set(
    actions
      .filter((a) => String(a.action_type || '') === 'create_item')
      .map((a) => String(a.item_id || a.itemId || parseDetails(a.action_details).item_id || '')),
  );

  const septNetByItemStore = new Map();
  for (const row of actions) {
    const type = String(row.action_type || '');
    const details = parseDetails(row.action_details);
    const ms = Number(row.action_id);
    const created = Date.parse(String(row.created_at || ''));
    const t = Number.isFinite(ms) && String(row.action_id).length >= 10 ? (ms < 1e12 ? ms * 1000 : ms) : created;
    if (!Number.isFinite(t) || ymdInTz(t) < '2026-09-01') continue;

    const storeId = String(row.store_id || details.store_id || '').trim();
    const itemId = String(row.item_id || row.itemId || details.item_id || '').trim();
    let qty = 0;
    let sign = 0;
    if (type === 'purchase_entry' || type === 'stock_entry' || type === 'return_item') {
      qty = toNum(details.adjusted_qty ?? details.qty ?? row.adjusted_qty);
      sign = 1;
    } else if (type === 'issue_item') {
      qty = toNum(details.qty_issued ?? details.adjusted_qty ?? row.adjusted_qty);
      sign = -1;
    } else if (type === 'create_Issue' && Array.isArray(details.materials)) {
      for (const mat of details.materials) {
        const mid = String(mat?.item_id || mat?.itemId || '').trim();
        const mq = toNum(mat?.qty_issued ?? mat?.qty);
        if (!mid || mq <= 0) continue;
        const key = `${mid}::${storeId}`;
        septNetByItemStore.set(key, (septNetByItemStore.get(key) || 0) + mq);
      }
      continue;
    }
    if (!itemId || qty <= 0) continue;
    const key = `${itemId}::${storeId}`;
    septNetByItemStore.set(key, (septNetByItemStore.get(key) || 0) + sign * qty);
  }

  const toWrite = [];
  for (const item of items) {
    const itemId = String(item.item_id || '').trim();
    if (!itemId || existingCreate.has(itemId)) continue;

    const bwp = cloneQtyMap({ bhwanipatna: item.bhwanipatna, bhubaneshwar: item.bhubaneshwar });
    if (!bwp.bhwanipatna && item.location) {
      bwp.bhwanipatna = { ...item.location };
    }
    for (const [key, net] of septNetByItemStore) {
      const [id, storeId] = key.split('::');
      if (id !== itemId) continue;
      subtractFromMap(bwp, storeId, net);
    }

    const createdAt = Number.isFinite(Date.parse(String(item.created_at || '')))
      && Date.parse(String(item.created_at)) < Date.parse('2026-09-01')
      ? String(item.created_at)
      : '2026-05-11T09:53:36.000Z';
    const createdMs = Date.parse(createdAt);
    const actionMs = (Number.isFinite(createdMs) ? createdMs : OPENING_MS) + toWrite.length;

    toWrite.push({
      institutionId: INSTITUTION,
      action_id: String(actionMs),
      action_type: 'create_item',
      action_status: 'Completed',
      adj_flow: 'inward',
      item_id: itemId,
      itemId,
      operation_location: item.operation_location || 'bwp1',
      created_at: createdAt,
      updated_at: createdAt,
      details: `Item ${item.item_name || itemId} Added`,
      adjusted_qty: mapTotal(bwp),
      action_details: {
        item_id: itemId,
        item_code: item.item_code || itemId,
        bhubaneshwar: bwp.bhubaneshwar || {},
        bhwanipatna: bwp.bhwanipatna || {},
      },
    });
  }

  console.log(`Items: ${items.length}`);
  console.log(`Existing create_item: ${existingCreate.size}`);
  console.log(`Will restore: ${toWrite.length}`);
  console.log(dryRun ? 'Mode: DRY RUN' : 'Mode: CONFIRM');

  const reportPath = resolve(__dirname, '../data/items_update/2026-08-restore-opening-create-item-report.json');
  writeFileSync(reportPath, JSON.stringify({
    mode: dryRun ? 'dry-run' : 'restored',
    at: new Date().toISOString(),
    restore_count: toWrite.length,
    items: toWrite.map((r) => ({ item_id: r.item_id, adjusted_qty: r.adjusted_qty, created_at: r.created_at })),
  }, null, 2));

  if (!dryRun) {
    const written = await batchPut(ACTIONS_TABLE, toWrite);
    console.log(`Wrote create_item actions: ${written}`);
  }
  console.log(`Report: ${reportPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
