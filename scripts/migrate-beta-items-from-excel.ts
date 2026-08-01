/**
 * Wipe beta_tenderflow_items and reload from parsed Excel STOCK JSON.
 *
 * BETA ONLY. Matches historical item shape:
 *   unit, item_name, item_rate, item_id, category, sub_category,
 *   institutionId, created_at, updated_at,
 *   bhwanipatna: { [storeId]: qty }, bhubaneshwar: { [storeId]: qty }
 *
 * All STOCK qty → Pabitra Store; every other store key is 0.
 *
 *   python scripts/parse-items-stock-xlsx.py
 *   npx ts-node scripts/migrate-beta-items-from-excel.ts --confirm
 */
import { resolve } from 'path';
import { readFileSync, existsSync } from 'fs';
import { config } from 'dotenv';
import {
  assertBetaTableName,
  BETA_REGION,
  INSTITUTION_ID,
} from './lib/beta-tables';
import { argValue, flag, isConfirmed } from './lib/parse-args';
import {
  batchDelete,
  batchPut,
  createDocClient,
  nowIso,
  scanAll,
} from './lib/dynamo-helpers';

config({ path: resolve(__dirname, '../.env') });

type ParsedItem = {
  item_code: string;
  item_name: string;
  unit: string;
  qty: number;
  rate: number;
  category: string;
  sub_category: string;
};

type ParsedPayload = {
  counts: Record<string, number>;
  items: ParsedItem[];
};

type StoreRow = {
  store_id: string;
  store_name: string;
  operation_location: string;
};

const ITEMS_KEY = { pk: 'institutionId' as const, sk: 'item_id' };
const PABITRA_STORE_NAME = 'pabitra store';

function parseArgs() {
  const args = process.argv.slice(2);
  return {
    confirm: isConfirmed(args),
    dryRun: flag(args, '--dry-run'),
    institution: argValue(args, '--institution', INSTITUTION_ID).trim() || INSTITUTION_ID,
    jsonPath: resolve(
      process.cwd(),
      argValue(args, '--json', 'data/items_update/parsed-items.json'),
    ),
    storeName: argValue(args, '--store-name', 'Pabitra Store').trim() || 'Pabitra Store',
  };
}

function isBhawanipatnaLoc(loc: string): boolean {
  const n = loc.trim().toLowerCase();
  return n === 'bwp1' || n.includes('bwp') || n.includes('bhawan') || n.includes('bhwanipatna');
}

async function loadStores(
  docClient: ReturnType<typeof createDocClient>,
  institutionId: string,
  storeName: string,
): Promise<{ stores: StoreRow[]; pabitraStoreId: string }> {
  const tableName =
    process.env.BETA_STORE_MANAGEMENT_TABLE || 'beta_tenderflow_store_management';
  assertBetaTableName(tableName, 'store_management');

  const rows = await scanAll(docClient, tableName, institutionId);
  const stores: StoreRow[] = rows
    .map((row) => ({
      store_id: String(row.store_id ?? '').trim(),
      store_name: String(row.store_name ?? row.name ?? '').trim(),
      operation_location: String(row.operation_location ?? '').trim() || 'bwp1',
    }))
    .filter((s) => s.store_id);

  if (stores.length === 0) {
    throw new Error(`No stores found for ${institutionId} in ${tableName}`);
  }

  const wanted = storeName.trim().toLowerCase();
  const pabitra = stores.find((s) => {
    const name = s.store_name.toLowerCase();
    return name === wanted || name.includes(PABITRA_STORE_NAME);
  });

  if (!pabitra) {
    throw new Error(
      `Store "${storeName}" not found. Available: `
      + stores.map((s) => `${s.store_id}:${s.store_name}`).join(', '),
    );
  }

  return { stores, pabitraStoreId: pabitra.store_id };
}

/**
 * Historical item shape (exact fields used in prod/beta items):
 * {
 *   unit, bhubaneshwar: { storeId: qty }, bhwanipatna: { storeId: qty },
 *   created_at, sub_category, institutionId, updated_at, category,
 *   item_rate, item_id, item_name
 * }
 */
function buildItemRow(
  institutionId: string,
  row: ParsedItem,
  stores: StoreRow[],
  pabitraStoreId: string,
  now: string,
) {
  const code = String(row.item_code || '').trim();
  const qty = Math.max(0, Number(row.qty) || 0);
  const rate = Math.max(0, Number(row.rate) || 0);
  // Exact names/units from Excel STOCK sheet (no renaming)
  const unit = String(row.unit ?? '').trim();
  const name = String(row.item_name ?? '').trim();
  const category = String(row.category ?? '').trim();
  const subCategory = String(row.sub_category ?? category).trim();

  const bhwanipatna: Record<string, number> = {};
  const bhubaneshwar: Record<string, number> = {};

  for (const store of stores) {
    if (isBhawanipatnaLoc(store.operation_location)) {
      bhwanipatna[store.store_id] = store.store_id === pabitraStoreId ? qty : 0;
    } else {
      bhubaneshwar[store.store_id] = 0;
    }
  }

  // Safety: ensure Pabitra key exists even if store_management loc is odd
  if (!(pabitraStoreId in bhwanipatna) && !(pabitraStoreId in bhubaneshwar)) {
    bhwanipatna[pabitraStoreId] = qty;
  } else if (pabitraStoreId in bhubaneshwar) {
    bhubaneshwar[pabitraStoreId] = qty;
  }

  return {
    institutionId,
    item_id: code,
    item_code: code,
    item_name: name,
    unit,
    item_rate: rate,
    category,
    sub_category: subCategory,
    bhwanipatna,
    bhubaneshwar,
    created_at: now,
    updated_at: now,
  };
}

async function main() {
  const { confirm, dryRun, institution, jsonPath, storeName } = parseArgs();
  const tableName = process.env.BETA_ITEMS_TABLE || 'beta_tenderflow_items';

  assertBetaTableName(tableName, 'items');

  if (!confirm && !dryRun) {
    console.error(`
Refusing to migrate without --confirm (or --dry-run).

Deletes all rows in ${tableName} (${BETA_REGION}), then inserts Excel STOCK items
using historical item shape; qty only on "${storeName}".

  npx ts-node scripts/migrate-beta-items-from-excel.ts --dry-run
  npx ts-node scripts/migrate-beta-items-from-excel.ts --confirm
`);
    process.exit(1);
  }

  if (!existsSync(jsonPath)) {
    throw new Error(`Parsed JSON not found: ${jsonPath}. Run parse-items-stock-xlsx.py first.`);
  }

  const payload = JSON.parse(readFileSync(jsonPath, 'utf8')) as ParsedPayload;
  const parsedItems = Array.isArray(payload.items) ? payload.items : [];
  if (parsedItems.length === 0) {
    throw new Error('No items in parsed JSON');
  }

  const docClient = createDocClient(BETA_REGION);
  const { stores, pabitraStoreId } = await loadStores(docClient, institution, storeName);
  const pabitra = stores.find((s) => s.store_id === pabitraStoreId)!;

  console.log(`Table: ${tableName}`);
  console.log(`Region: ${BETA_REGION}`);
  console.log(`Institution: ${institution}`);
  console.log(`Stores (${stores.length}):`, stores.map((s) => `${s.store_id}:${s.store_name}`).join(', '));
  console.log(`Qty target: ${pabitraStoreId} (${pabitra.store_name})`);
  console.log(`Parsed unique items: ${parsedItems.length}`);
  console.log(dryRun ? 'Mode: DRY RUN\n' : 'Mode: CONFIRM\n');

  const now = nowIso();
  const putRows = parsedItems.map((row) =>
    buildItemRow(institution, row, stores, pabitraStoreId, now),
  );

  if (dryRun) {
    console.log('Sample row:', JSON.stringify(putRows[0], null, 2));
    console.log(`Would delete existing, then insert ${putRows.length} rows.`);
    return;
  }

  console.log('Scanning existing beta items…');
  const existing = await scanAll(docClient, tableName);
  console.log(`Existing rows: ${existing.length}`);

  if (existing.length > 0) {
    console.log('Deleting existing rows…');
    console.log(`Deleted: ${await batchDelete(docClient, tableName, ITEMS_KEY, existing)}`);
  }

  const remaining = await scanAll(docClient, tableName);
  if (remaining.length > 0) {
    console.warn(`⚠ ${remaining.length} rows still present; retrying delete…`);
    await batchDelete(docClient, tableName, ITEMS_KEY, remaining);
  }

  console.log(`Inserting ${putRows.length} items…`);
  const written = await batchPut(docClient, tableName, putRows);

  const after = await scanAll(docClient, tableName, institution);
  const sample = after.find((r) => r.item_id === '10001') || after[0];
  const withQty = after.filter((r) => {
    const map = r.bhwanipatna as Record<string, number> | undefined;
    return map && Number(map[pabitraStoreId] ?? 0) > 0;
  }).length;

  console.log('\n=== SUMMARY ===');
  console.log(`Deleted: ${existing.length}`);
  console.log(`Inserted: ${written}`);
  console.log(`Rows after: ${after.length}`);
  console.log(`Rows with qty > 0 on ${pabitraStoreId}: ${withQty}`);
  console.log('Sample:', JSON.stringify(sample, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
