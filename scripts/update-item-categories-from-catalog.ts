/**
 * Update category + sub_category on existing items from catalog JSON files.
 * Does NOT change item_id or any other fields.
 *
 *   npx ts-node scripts/update-item-categories-from-catalog.ts --beta --dry-run
 *   npx ts-node scripts/update-item-categories-from-catalog.ts --beta --confirm
 *   npx ts-node scripts/update-item-categories-from-catalog.ts --prod --dry-run
 *   PROD_CONFIRM=1 npx ts-node scripts/update-item-categories-from-catalog.ts --prod --confirm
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

type CatalogItem = {
  category: string;
  sub_category: string;
  item_code: string;
  item_name?: string;
};

type CatalogPayload = {
  source_file?: string;
  items: CatalogItem[];
};

const DEFAULT_CATALOGS = [
  'data/items_update/2026-27-july-ele-catalog.json',
  'data/items_update/2026-27-july-olic-rl-catalog.json',
  'data/items_update/2026-27-july-rwed-street-light-catalog.json',
];

function parseArgs() {
  const args = process.argv.slice(2);
  const isBeta = flag(args, '--beta');
  const isProd = flag(args, '--prod');
  if (isBeta === isProd) {
    throw new Error('Pass exactly one of --beta or --prod');
  }

  const catalogArg = argValue(args, '--catalogs', '').trim();
  const catalogPaths = catalogArg
    ? catalogArg.split(',').map((p) => resolve(process.cwd(), p.trim()))
    : DEFAULT_CATALOGS.map((p) => resolve(process.cwd(), p));

  return {
    target: isBeta ? ('beta' as const) : ('prod' as const),
    confirm: isBeta ? isConfirmed(args) : isProdConfirmed(args),
    dryRun: flag(args, '--dry-run'),
    institution: argValue(
      args,
      '--institution',
      isBeta ? INSTITUTION_ID : (process.env.PROD_SEED_INSTITUTION || 'PABITRA001'),
    ).trim(),
    catalogPaths,
  };
}

function loadCatalogMap(paths: string[]): Map<string, { category: string; sub_category: string }> {
  const map = new Map<string, { category: string; sub_category: string }>();

  for (const jsonPath of paths) {
    if (!existsSync(jsonPath)) {
      throw new Error(`Catalog JSON not found: ${jsonPath}`);
    }
    const payload = JSON.parse(readFileSync(jsonPath, 'utf8')) as CatalogPayload;
    const items = Array.isArray(payload.items) ? payload.items : [];
    for (const row of items) {
      const code = String(row.item_code ?? '').trim();
      if (!code) continue;
      map.set(code, {
        category: String(row.category ?? '').trim(),
        sub_category: String(row.sub_category ?? '').trim(),
      });
    }
  }

  return map;
}

function itemCode(row: Record<string, unknown>): string {
  return String(row.item_code ?? row.item_id ?? '').trim();
}

function readCategory(row: Record<string, unknown>): { category: string; sub_category: string } {
  return {
    category: String(row.category ?? '').trim(),
    sub_category: String(row.sub_category ?? '').trim(),
  };
}

async function main() {
  const { target, confirm, dryRun, institution, catalogPaths } = parseArgs();
  const beta = target === 'beta';
  const region = beta ? BETA_REGION : PROD_REGION;
  const tableName = beta
    ? (process.env.BETA_ITEMS_TABLE || 'beta_tenderflow_items')
    : (process.env.ITEMS_TABLE || 'tenderflow_items');

  if (beta) {
    assertBetaTableName(tableName, 'items');
  } else if (tableName.startsWith('beta_')) {
    throw new Error(`Refusing beta table in prod update: ${tableName}`);
  }

  if (!confirm && !dryRun) {
    console.error(`
Refusing category update without --confirm (or --dry-run).

  npx ts-node scripts/update-item-categories-from-catalog.ts --${target} --dry-run
  npx ts-node scripts/update-item-categories-from-catalog.ts --${target} --confirm
`);
    process.exit(1);
  }

  const catalogMap = loadCatalogMap(catalogPaths);
  console.log(`${beta ? 'BETA' : 'PROD'} update item categories`);
  console.log(`Table: ${tableName} (${region})`);
  console.log(`Institution: ${institution}`);
  console.log(`Catalog entries: ${catalogMap.size}`);
  console.log(`Catalog files:\n  ${catalogPaths.join('\n  ')}`);
  console.log(dryRun ? 'Mode: DRY RUN\n' : 'Mode: CONFIRM (UPDATE)\n');

  const docClient = createDocClient(region);
  const existingRows = await scanAll(docClient, tableName, institution);
  console.log(`Existing items in DB: ${existingRows.length}`);

  const now = nowIso();
  const toUpdate: Record<string, unknown>[] = [];
  const alreadyCorrect: string[] = [];
  const notInCatalog: string[] = [];
  const missingInDb: string[] = [];

  for (const row of existingRows) {
    const code = itemCode(row);
    if (!code) continue;

    const catalog = catalogMap.get(code);
    if (!catalog) {
      notInCatalog.push(code);
      continue;
    }

    const current = readCategory(row);
    if (
      current.category === catalog.category
      && current.sub_category === catalog.sub_category
    ) {
      alreadyCorrect.push(code);
      catalogMap.delete(code);
      continue;
    }

    toUpdate.push({
      ...row,
      item_id: row.item_id,
      item_code: row.item_code ?? row.item_id,
      category: catalog.category,
      sub_category: catalog.sub_category,
      updated_at: now,
    });
    catalogMap.delete(code);
  }

  for (const code of catalogMap.keys()) {
    missingInDb.push(code);
  }

  console.log(`Will update: ${toUpdate.length}`);
  console.log(`Already correct: ${alreadyCorrect.length}`);
  console.log(`In DB but not in catalog: ${notInCatalog.length}`);
  console.log(`In catalog but missing from DB: ${missingInDb.length}`);

  if (toUpdate.length > 0) {
    console.log('\nSample updates:');
    for (const row of toUpdate.slice(0, 5)) {
      const code = itemCode(row);
      const before = readCategory(
        existingRows.find((r) => itemCode(r) === code) ?? {},
      );
      console.log(
        `  ${code}: "${before.category}" / "${before.sub_category}"`
        + ` → "${row.category}" / "${row.sub_category}"`,
      );
    }
  }

  if (notInCatalog.length > 0 && notInCatalog.length <= 20) {
    console.log(`\nDB items not in catalog: ${notInCatalog.join(', ')}`);
  } else if (notInCatalog.length > 20) {
    console.log(`\nDB items not in catalog (first 20): ${notInCatalog.slice(0, 20).join(', ')}…`);
  }

  if (missingInDb.length > 0 && missingInDb.length <= 20) {
    console.log(`Catalog codes missing from DB: ${missingInDb.join(', ')}`);
  } else if (missingInDb.length > 20) {
    console.log(`Catalog codes missing from DB (first 20): ${missingInDb.slice(0, 20).join(', ')}…`);
  }

  if (dryRun) {
    console.log(`\nWould update ${toUpdate.length} rows (item_id unchanged).`);
    return;
  }

  if (toUpdate.length === 0) {
    console.log('\nNothing to update.');
    return;
  }

  const written = await batchPut(docClient, tableName, toUpdate);
  console.log(`\nUpdated: ${written}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
