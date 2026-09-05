/**
 * Upsert items from JSON (insert/update only — does NOT wipe the table).
 *
 *   npx ts-node scripts/upsert-items-from-json.ts --beta --dry-run
 *   npx ts-node scripts/upsert-items-from-json.ts --beta --confirm
 *   npx ts-node scripts/upsert-items-from-json.ts --prod --dry-run
 *   PROD_CONFIRM=1 npx ts-node scripts/upsert-items-from-json.ts --prod --confirm
 */
import { resolve } from 'path';
import { readFileSync, existsSync } from 'fs';
import { config } from 'dotenv';
import {
  assertBetaTableName,
  BETA_REGION,
  INSTITUTION_ID,
  PROD_REGION,
} from './lib/beta-tables';
import { argValue, flag, isConfirmed, isProdConfirmed } from './lib/parse-args';
import {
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
  category?: string;
  sub_category?: string;
};

type ParsedPayload = {
  category?: string;
  items: ParsedItem[];
};

type StoreRow = {
  store_id: string;
  store_name: string;
  operation_location: string;
};

const PABITRA_STORE_NAME = 'pabitra store';
const DEFAULT_JSON = 'data/items_update/materials-20001-20030.json';

function parseArgs() {
  const args = process.argv.slice(2);
  const isBeta = flag(args, '--beta');
  const isProd = flag(args, '--prod');
  if (isBeta === isProd) {
    throw new Error('Pass exactly one of --beta or --prod');
  }

  return {
    target: isBeta ? ('beta' as const) : ('prod' as const),
    confirm: isBeta ? isConfirmed(args) : isProdConfirmed(args),
    dryRun: flag(args, '--dry-run'),
    institution: argValue(
      args,
      '--institution',
      isBeta ? INSTITUTION_ID : (process.env.PROD_SEED_INSTITUTION || 'PABITRA001'),
    ).trim(),
    jsonPath: resolve(process.cwd(), argValue(args, '--json', DEFAULT_JSON)),
    storeName: argValue(args, '--store-name', 'Pabitra Store').trim() || 'Pabitra Store',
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
  beta: boolean,
): Promise<{ stores: StoreRow[]; pabitraStoreId: string }> {
  const tableName = beta
    ? (process.env.BETA_STORE_MANAGEMENT_TABLE || 'beta_tenderflow_store_management')
    : (process.env.STORE_MANAGEMENT_TABLE || 'tenderflow_store_management');

  if (beta) {
    assertBetaTableName(tableName, 'store_management');
  } else if (tableName.startsWith('beta_')) {
    throw new Error(`Refusing beta store table in prod upsert: ${tableName}`);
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
  defaultCategory: string,
  stores: StoreRow[],
  pabitraStoreId: string,
  now: string,
  existingCreatedAt?: string,
) {
  const code = String(row.item_code || '').trim();
  const qty = Math.max(0, Number(row.qty) || 0);
  const rate = Math.max(0, Number(row.rate) || 0);
  const unit = String(row.unit ?? '').trim();
  const name = String(row.item_name ?? '').trim();
  const category = String(row.category ?? defaultCategory).trim() || defaultCategory;
  const subCategory = String(row.sub_category ?? category).trim() || category;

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
    created_at: existingCreatedAt || now,
    updated_at: now,
  };
}

async function main() {
  const { target, confirm, dryRun, institution, jsonPath, storeName, storeId } = parseArgs();
  const beta = target === 'beta';
  const region = beta ? BETA_REGION : PROD_REGION;
  const tableName = beta
    ? (process.env.BETA_ITEMS_TABLE || 'beta_tenderflow_items')
    : (process.env.ITEMS_TABLE || 'tenderflow_items');

  if (beta) {
    assertBetaTableName(tableName, 'items');
  } else if (tableName.startsWith('beta_')) {
    throw new Error(`Refusing beta table in prod upsert: ${tableName}`);
  }

  if (!confirm && !dryRun) {
    console.error(`
Refusing upsert without --confirm (or --dry-run).

  npx ts-node scripts/upsert-items-from-json.ts --${target} --dry-run
  npx ts-node scripts/upsert-items-from-json.ts --${target} --confirm
`);
    process.exit(1);
  }

  if (!existsSync(jsonPath)) {
    throw new Error(`JSON not found: ${jsonPath}`);
  }

  const payload = JSON.parse(readFileSync(jsonPath, 'utf8')) as ParsedPayload;
  const parsedItems = Array.isArray(payload.items) ? payload.items : [];
  if (parsedItems.length === 0) throw new Error('No items in JSON');

  const defaultCategory = String(payload.category ?? 'GENERAL').trim() || 'GENERAL';
  const docClient = createDocClient(region);
  const { stores, pabitraStoreId } = await loadStores(
    docClient,
    institution,
    storeName,
    storeId,
    beta,
  );
  const pabitra = stores.find((s) => s.store_id === pabitraStoreId)!;

  console.log(`${beta ? 'BETA' : 'PROD'} upsert items`);
  console.log(`Table: ${tableName} (${region})`);
  console.log(`Institution: ${institution}`);
  console.log(`Qty target: ${pabitraStoreId} (${pabitra.store_name})`);
  console.log(`Items to upsert: ${parsedItems.length}`);
  console.log(dryRun ? 'Mode: DRY RUN\n' : 'Mode: CONFIRM (UPSERT)\n');

  const existingRows = await scanAll(docClient, tableName, institution);
  const existingById = new Map(
    existingRows.map((row) => [String(row.item_id ?? '').trim(), row]),
  );

  const now = nowIso();
  const putRows = parsedItems.map((row) => {
    const code = String(row.item_code || '').trim();
    const existing = existingById.get(code);
    const createdAt = existing ? String(existing.created_at ?? now) : now;
    return buildItemRow(
      institution,
      row,
      defaultCategory,
      stores,
      pabitraStoreId,
      now,
      createdAt,
    );
  });

  const newCount = putRows.filter((row) => !existingById.has(row.item_id)).length;
  const updateCount = putRows.length - newCount;
  console.log(`New: ${newCount}, update existing: ${updateCount}`);

  if (dryRun) {
    console.log('Sample row:', JSON.stringify(putRows[0], null, 2));
    console.log(`Would upsert ${putRows.length} rows (no deletes).`);
    return;
  }

  const written = await batchPut(docClient, tableName, putRows);
  console.log(`Upserted: ${written}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
