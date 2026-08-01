/**
 * PROD: Wipe tenderflow_items and reload from parsed Excel STOCK JSON.
 *
 * Region: us-east-1. Table: tenderflow_items.
 * Same historical shape as beta; all STOCK qty → Pabitra Store.
 *
 *   python scripts/parse-items-stock-xlsx.py
 *   npx ts-node scripts/migrate-prod-items-from-excel.ts --dry-run
 *   npx ts-node scripts/migrate-prod-items-from-excel.ts --confirm
 */
import { resolve } from 'path';
import { readFileSync, existsSync } from 'fs';
import { config } from 'dotenv';
import { PROD_REGION } from './lib/beta-tables';
import { argValue, flag, isProdConfirmed } from './lib/parse-args';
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
const DEFAULT_INSTITUTION = process.env.PROD_SEED_INSTITUTION || 'PABITRA001';

function assertProdItemsTable(tableName: string): void {
  if (tableName !== 'tenderflow_items' && tableName !== process.env.ITEMS_TABLE) {
    throw new Error(`Refusing non-prod items table: ${tableName}`);
  }
  if (tableName.startsWith('beta_')) {
    throw new Error(`Refusing beta table in prod migrate: ${tableName}`);
  }
}

function parseArgs() {
  const args = process.argv.slice(2);
  return {
    confirm: isProdConfirmed(args),
    dryRun: flag(args, '--dry-run'),
    institution: argValue(args, '--institution', DEFAULT_INSTITUTION).trim() || DEFAULT_INSTITUTION,
    jsonPath: resolve(
      process.cwd(),
      argValue(args, '--json', 'data/items_update/parsed-items.json'),
    ),
    storeName: argValue(args, '--store-name', 'Pabitra Store').trim() || 'Pabitra Store',
    // Prod seed historically used BWP6YVH for Pabitra Store (name often missing on store rows)
    storeId: argValue(args, '--store-id', 'BWP6YVH').trim() || 'BWP6YVH',
  };
}

function isBhawanipatnaLoc(loc: string, storeId?: string): boolean {
  const n = loc.trim().toLowerCase();
  if (n === 'bwp1' || n.includes('bwp') || n.includes('bhawan') || n.includes('bhwanipatna')) return true;
  const id = String(storeId || '').trim().toUpperCase();
  if (id.startsWith('BWP')) return true;
  if (id.startsWith('BHU')) return false;
  return false;
}

async function loadStores(
  docClient: ReturnType<typeof createDocClient>,
  institutionId: string,
  storeName: string,
  preferredStoreId: string,
): Promise<{ stores: StoreRow[]; pabitraStoreId: string }> {
  const tableName = process.env.STORE_MANAGEMENT_TABLE || 'tenderflow_store_management';
  if (tableName.startsWith('beta_')) {
    throw new Error(`Refusing beta store table: ${tableName}`);
  }

  const rows = await scanAll(docClient, tableName, institutionId);
  const stores: StoreRow[] = rows
    .map((row) => {
      const store_id = String(row.store_id ?? '').trim();
      const store_name = String(row.store_name ?? row.name ?? store_id).trim();
      let operation_location = String(row.operation_location ?? '').trim();
      if (!operation_location) {
        operation_location = store_id.toUpperCase().startsWith('BHU') ? 'bhu1' : 'bwp1';
      }
      return { store_id, store_name, operation_location };
    })
    .filter((s) => s.store_id);

  if (stores.length === 0) {
    throw new Error(`No stores found for ${institutionId} in ${tableName}`);
  }

  const wanted = storeName.trim().toLowerCase();
  const preferred = preferredStoreId.trim();
  const pabitra =
    stores.find((s) => s.store_id === preferred)
    || stores.find((s) => {
      const name = s.store_name.toLowerCase();
      return name === wanted || name.includes(PABITRA_STORE_NAME);
    });

  if (!pabitra) {
    throw new Error(
      `Store "${storeName}" / id "${preferred}" not found. Available: `
      + stores.map((s) => `${s.store_id}:${s.store_name}`).join(', '),
    );
  }

  return { stores, pabitraStoreId: pabitra.store_id };
}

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
  const unit = String(row.unit ?? '').trim();
  const name = String(row.item_name ?? '').trim();
  const category = String(row.category ?? '').trim();
  const subCategory = String(row.sub_category ?? category).trim();

  const bhwanipatna: Record<string, number> = {};
  const bhubaneshwar: Record<string, number> = {};

  for (const store of stores) {
    if (isBhawanipatnaLoc(store.operation_location, store.store_id)) {
      bhwanipatna[store.store_id] = store.store_id === pabitraStoreId ? qty : 0;
    } else {
      bhubaneshwar[store.store_id] = 0;
    }
  }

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
  const { confirm, dryRun, institution, jsonPath, storeName, storeId } = parseArgs();
  const tableName = process.env.ITEMS_TABLE || 'tenderflow_items';
  assertProdItemsTable(tableName);

  if (!confirm && !dryRun) {
    console.error(`
Refusing PROD migrate without --confirm (or --dry-run).

This DELETES all rows in ${tableName} (${PROD_REGION}) then inserts Excel STOCK items.
Set PROD_CONFIRM=1 or pass --confirm.

  npx ts-node scripts/migrate-prod-items-from-excel.ts --dry-run
  npx ts-node scripts/migrate-prod-items-from-excel.ts --confirm
`);
    process.exit(1);
  }

  if (!existsSync(jsonPath)) {
    throw new Error(`Parsed JSON not found: ${jsonPath}. Run parse-items-stock-xlsx.py first.`);
  }

  const payload = JSON.parse(readFileSync(jsonPath, 'utf8')) as ParsedPayload;
  const parsedItems = Array.isArray(payload.items) ? payload.items : [];
  if (parsedItems.length === 0) throw new Error('No items in parsed JSON');

  const docClient = createDocClient(PROD_REGION);
  const { stores, pabitraStoreId } = await loadStores(docClient, institution, storeName, storeId);
  const pabitra = stores.find((s) => s.store_id === pabitraStoreId)!;

  console.log(`!!! PRODUCTION MIGRATE !!!`);
  console.log(`Table: ${tableName}`);
  console.log(`Region: ${PROD_REGION}`);
  console.log(`Institution: ${institution}`);
  console.log(`Stores (${stores.length}):`, stores.map((s) => `${s.store_id}:${s.store_name}`).join(', '));
  console.log(`Qty target: ${pabitraStoreId} (${pabitra.store_name})`);
  console.log(`Parsed unique items: ${parsedItems.length}`);
  console.log(dryRun ? 'Mode: DRY RUN\n' : 'Mode: CONFIRM (DELETE + INSERT)\n');

  const now = nowIso();
  const putRows = parsedItems.map((row) =>
    buildItemRow(institution, row, stores, pabitraStoreId, now),
  );

  if (dryRun) {
    console.log('Sample row:', JSON.stringify(putRows[0], null, 2));
    console.log(`Would delete existing, then insert ${putRows.length} rows.`);
    return;
  }

  console.log('Scanning existing prod items…');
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

  console.log('\n=== PROD SUMMARY ===');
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
