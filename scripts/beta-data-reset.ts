/**
 * Full reset: collect backup → purge (keep items) → seed clean data.
 * Run: npm run beta:reset -- --confirm
 */
import { execSync } from 'child_process';
import { resolve } from 'path';
import { flag, isConfirmed } from './lib/parse-args';

const root = resolve(__dirname, '..');

async function main() {
  const args = process.argv.slice(2);
  if (!isConfirmed(args)) {
    console.error(`
Refusing without --confirm.

This will:
  1. Backup all beta tables to schema-samples/beta-data-dump/
  2. Delete all rows EXCEPT items (profile preserved unless --include-profile passed through)
  3. Insert clean snake_case seed data

Run:
  npm run beta:reset:confirm
  $env:BETA_CONFIRM=1; npm run beta:reset
`);
    process.exit(1);
  }

  console.log('=== Step 1/3: Collect backup ===\n');
  execSync('npx ts-node scripts/collect-beta-data.ts', { cwd: root, stdio: 'inherit' });

  console.log('\n=== Step 2/3: Purge (items preserved) ===\n');
  const extra = flag(args, '--include-profile') ? ' --include-profile' : '';
  execSync(`npx ts-node scripts/purge-beta-data.ts --confirm${extra}`, {
    cwd: root,
    stdio: 'inherit',
  });

  console.log('\n=== Step 3/3: Seed clean data ===\n');
  execSync('npx ts-node scripts/seed-beta-data.ts --confirm', { cwd: root, stdio: 'inherit' });

  console.log('\n=== Reset complete ===');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
