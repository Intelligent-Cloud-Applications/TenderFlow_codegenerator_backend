/**
 * Remove August 2026 stock movements + opening-balance actions from prod
 * so Closing Stock for August is empty. September actions are kept.
 *
 *   node scripts/purge-august-stock-movements.mjs --dry-run
 *   node scripts/purge-august-stock-movements.mjs --confirm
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
const INSTITUTION = process.env.PROD_SEED_INSTITUTION || 'PABITRA001';
const ACTIONS_TABLE = process.env.ACTIONS_TABLE || 'tenderflow_actions';
const STOCKS_TABLE = process.env.STOCKS_TABLE || 'tenderflow_stocks';
const REPORT_TZ = 'Asia/Kolkata';

const MOVEMENT_TYPES = new Set([
  'create_item',
  'issue_item',
  'create_Issue',
  'return_item',
  'adjust_item',
  'adjustment_in',
  'adjustment_out',
  'purchase_entry',
  'stock_entry',
]);

const dryRun = process.argv.includes('--dry-run');
const confirm =
  process.argv.includes('--confirm')
  || ['1', 'true', 'yes'].includes(String(process.env.PROD_CONFIRM || '').trim().toLowerCase());

if (!dryRun && !confirm) {
  console.error('Pass --dry-run or --confirm (or PROD_CONFIRM=1)');
  process.exit(1);
}
if (ACTIONS_TABLE.startsWith('beta_')) {
  throw new Error('Refusing beta actions table');
}

const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), {
  marshallOptions: { removeUndefinedValues: true },
});

function ymdInTz(ms) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: REPORT_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function epochMsFromActionId(actionId) {
  const s = String(actionId ?? '').trim();
  if (!/^\d{10,15}$/.test(s)) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) return undefined;
  return n < 1_000_000_000_000 ? n * 1000 : n;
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

function resolveActionTimestampMs(row) {
  const details = parseDetails(row.action_details);
  const fromActionId = epochMsFromActionId(row.action_id);
  const candidates = [
    ...(fromActionId !== undefined ? [fromActionId] : []),
    row.created_at,
    row.updated_at,
    row.createdAt,
    row.updatedAt,
    row.date,
    details.created_at,
    details.createdAt,
    details.date,
    details.adjustment_date,
    row.adjustment_date,
    row.action_id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return candidate < 1_000_000_000_000 ? candidate * 1000 : candidate;
    }
    const value = String(candidate ?? '').trim();
    if (!value) continue;
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && /^\d{10,15}$/.test(value)) {
      return asNumber < 1_000_000_000_000 ? asNumber * 1000 : asNumber;
    }
    const parsed = new Date(value).getTime();
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

async function scanAll(tableName) {
  const items = [];
  let lastKey;
  do {
    const res = await client.send(
      new ScanCommand({
        TableName: tableName,
        ExclusiveStartKey: lastKey,
      }),
    );
    items.push(...(res.Items ?? []));
    lastKey = res.LastEvaluatedKey;
  } while (lastKey);
  return items;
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

function monthKey(ymd) {
  return ymd.slice(0, 7);
}

function summarize(rows) {
  const byType = {};
  const byMonth = {};
  for (const row of rows) {
    const type = String(row.action_type || 'unknown');
    byType[type] = (byType[type] || 0) + 1;
    const ymd = row._ymd || 'unknown';
    const mk = ymd === 'unknown' ? 'unknown' : monthKey(ymd);
    byMonth[mk] = (byMonth[mk] || 0) + 1;
  }
  return { byType, byMonth };
}

async function main() {
  console.log('PROD August stock movement purge');
  console.log(`Table: ${ACTIONS_TABLE} (${REGION})`);
  console.log(`Institution: ${INSTITUTION}`);
  console.log(dryRun ? 'Mode: DRY RUN\n' : 'Mode: CONFIRM (DELETE)\n');

  const all = (await scanAll(ACTIONS_TABLE)).filter(
    (r) => String(r.institutionId || r.institution || '') === INSTITUTION,
  );
  console.log(`Scanned actions for institution: ${all.length}`);

  const annotated = all.map((row) => {
    const ms = resolveActionTimestampMs(row);
    const ymd = ms !== undefined ? ymdInTz(ms) : '';
    return { row, ms, ymd };
  });

  const movement = annotated.filter((a) => MOVEMENT_TYPES.has(String(a.row.action_type || '')));
  const toDelete = [];
  const keep = [];

  for (const a of movement) {
    const ymd = a.ymd;
    const isAugustOrEarlier =
      !ymd || ymd < '2026-09-01';
    if (isAugustOrEarlier) {
      toDelete.push(a);
    } else {
      keep.push(a);
    }
  }

  const deleteRows = toDelete.map((a) => {
    const details = parseDetails(a.row.action_details);
    return {
      action_id: a.row.action_id,
      action_type: a.row.action_type,
      item_id: a.row.item_id || a.row.itemId || details.item_id || details.itemId || '',
      ymd: a.ymd || 'unknown',
      created_at: a.row.created_at || a.row.createdAt || '',
    };
  });

  const deleteSummary = summarize(deleteRows.map((r) => ({ ...r, _ymd: r.ymd })));
  const keepSummary = summarize(
    keep.map((a) => ({ action_type: a.row.action_type, _ymd: a.ymd || 'unknown' })),
  );

  let stocksDeleted = 0;
  let stockKeys = [];
  try {
    const stocks = (await scanAll(STOCKS_TABLE)).filter(
      (r) => String(r.institutionId || r.institution || '') === INSTITUTION,
    );
    stockKeys = stocks
      .filter((r) => {
        const month = String(r.month || r.stock_month || r.period || r.date || '').trim();
        return month.startsWith('2026-08') || /aug/i.test(month);
      })
      .map((r) => {
        if (r.institutionId && r.stock_id) return { institutionId: r.institutionId, stock_id: r.stock_id };
        if (r.institutionId && r.item_id) return { institutionId: r.institutionId, item_id: r.item_id };
        return null;
      })
      .filter(Boolean);
    console.log(`Stocks table rows scanned: ${stocks.length}; August-like: ${stockKeys.length}`);
  } catch (err) {
    console.log(`Stocks table skip: ${err.message}`);
  }

  console.log('DELETE (August + earlier movements / opening):');
  console.log(JSON.stringify(deleteSummary, null, 2));
  console.log(`Delete count: ${deleteRows.length}`);
  console.log('KEEP (Sept+ movements):');
  console.log(JSON.stringify(keepSummary, null, 2));
  console.log(`Keep count: ${keep.length}`);

  const report = {
    mode: dryRun ? 'dry-run' : 'deleted',
    at: new Date().toISOString(),
    institution: INSTITUTION,
    actions_table: ACTIONS_TABLE,
    delete_count: deleteRows.length,
    keep_count: keep.length,
    delete_summary: deleteSummary,
    keep_summary: keepSummary,
    deleted: deleteRows,
    stocks_august_like: stockKeys.length,
  };

  const reportPath = resolve(__dirname, '../data/items_update/2026-08-purge-august-movements-report.json');

  if (!dryRun) {
    const keys = toDelete
      .map((a) => {
        const institutionId = a.row.institutionId;
        const action_id = a.row.action_id;
        if (!institutionId || !action_id) return null;
        return { institutionId, action_id };
      })
      .filter(Boolean);
    const deleted = await batchDelete(ACTIONS_TABLE, keys);
    console.log(`Deleted actions: ${deleted}`);
    if (stockKeys.length) {
      stocksDeleted = await batchDelete(STOCKS_TABLE, stockKeys);
      console.log(`Deleted stocks rows: ${stocksDeleted}`);
    }
    report.deleted_actions = deleted;
    report.deleted_stocks = stocksDeleted;
  }

  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Report: ${reportPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
