/**
 * Seed default BOQ template rows into beta or production DynamoDB.
 *
 * Usage:
 *   npm run beta:default-boq:seed -- RL
 *   npm run beta:default-boq:seed -- --all
 *   npm run prod:default-boq:seed -- --all
 */
import { resolve } from 'path';
import { config } from 'dotenv';
import {
  BETA_REGION,
  listDefaultBoqSeedFiles,
  loadSeedFile,
  loadSeedFileByName,
  normalizeWorkOrderType,
  PROD_REGION,
  seedDefaultBoqFile,
} from './lib/default-boq-seed';

config({ path: resolve(__dirname, '../.env') });

function parseArgs(argv: string[]): { prod: boolean; all: boolean; workOrderType?: string } {
  const prod = argv.includes('--prod');
  const all = argv.includes('--all');
  const scriptIdx = argv.findIndex((arg) => arg.includes('seed-default-boq-table'));
  const tail = scriptIdx >= 0 ? argv.slice(scriptIdx + 1) : argv;
  const positional = tail.filter((arg) => !arg.startsWith('--'));
  const candidate = positional[0]?.trim();
  const workOrderType = candidate && /^[A-Za-z0-9_()/+-]+$/.test(candidate)
    ? candidate.toUpperCase()
    : undefined;
  return { prod, all, workOrderType };
}

function resolveSeedFiles(all: boolean, workOrderType?: string): string[] {
  if (all) return listDefaultBoqSeedFiles();
  const seed = loadSeedFile(workOrderType || 'RL');
  const normalized = normalizeWorkOrderType(seed.work_order_type);
  const match = listDefaultBoqSeedFiles().find((name) => {
    const loaded = loadSeedFileByName(name);
    return normalizeWorkOrderType(loaded.work_order_type) === normalized;
  });
  if (!match) {
    throw new Error(`Seed file missing for work order type: ${workOrderType || 'RL'}`);
  }
  return [match];
}

async function main(): Promise<void> {
  const { prod, all, workOrderType } = parseArgs(process.argv);
  const tableName = prod
    ? (process.env.DEFAULT_BOQ_TABLE?.trim() || 'tenderflow_default_boq')
    : (process.env.BETA_DEFAULT_BOQ_TABLE?.trim() || 'beta_tenderflow_default_boq');
  const region = prod ? PROD_REGION : BETA_REGION;

  const seedFiles = resolveSeedFiles(all, workOrderType);
  if (seedFiles.length === 0) {
    throw new Error('No default-boq-*.json files found in scripts/data. Run npm run default-boq:parse:all first.');
  }

  console.log(`Seeding ${seedFiles.length} work order type(s) into ${tableName} (${region})`);

  let totalWritten = 0;
  for (const seedFileName of seedFiles) {
    const result = await seedDefaultBoqFile({
      tableName,
      region,
      seedFileName,
      ensureTable: true,
    });
    totalWritten += result.written;
    console.log(`  ${result.workOrderType}: ${result.written}/${result.itemCount} items`);
  }

  console.log('');
  console.log('Default BOQ seed complete');
  console.log(`  table:         ${tableName}`);
  console.log(`  region:        ${region}`);
  console.log(`  types seeded:  ${seedFiles.length}`);
  console.log(`  items written: ${totalWritten}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
