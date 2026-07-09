/**
 * Delete all rows from beta tables EXCEPT items (and profile by default).
 * Run:
 *   npm run beta:purge:confirm
 *   npm run beta:purge -- --confirm          (may not forward on Windows)
 *   $env:BETA_CONFIRM=1; npm run beta:purge  (PowerShell)
 * Options:
 *   --confirm           Required safety flag
 *   --include-profile   Also purge user profile table (breaks login until re-seeded)
 *   --institution=X     Only delete rows for this institution (default: wipe entire table)
 */
import { BETA_REGION, BETA_TABLES, INSTITUTION_ID, assertBetaTableName, buildKey } from './lib/beta-tables';
import { batchDelete, createDocClient, scanAll } from './lib/dynamo-helpers';
import { argValue, flag, isConfirmed } from './lib/parse-args';

function parseArgs() {
  const args = process.argv.slice(2);
  const institutionArg = argValue(args, '--institution', '');
  return {
    confirm: isConfirmed(args),
    includeProfile: flag(args, '--include-profile'),
    /** Empty = full table wipe (all institutions). */
    institution: institutionArg.trim() || undefined,
  };
}

async function main() {
  const { confirm, includeProfile, institution } = parseArgs();

  if (!confirm) {
    console.error(`
Refusing to purge without --confirm.

This will DELETE ALL ROWS from every **beta** DynamoDB table in **us-east-2 only**.
Prod tables (us-east-1, e.g. tenderflow_stock_issue) are never touched.
Items table is ALWAYS preserved.
Profile table is preserved unless you pass --include-profile.

By default every table is fully wiped (all institutions).
Pass --institution=${INSTITUTION_ID} to limit deletion to one institution only.

Example:
  npm run beta:purge:confirm
  npm run beta:purge -- --confirm
  $env:BETA_CONFIRM=1; npm run beta:purge
  npm run beta:purge:confirm -- --institution=${INSTITUTION_ID}
`);
    process.exit(1);
  }

  const docClient = createDocClient();
  let totalDeleted = 0;
  const scopeLabel = institution ? `institution=${institution}` : 'ALL institutions (full table wipe)';

  console.log(`Purging beta tables in ${BETA_REGION} — ${scopeLabel} (items preserved)\n`);

  for (const table of BETA_TABLES) {
    assertBetaTableName(table.tableName, table.entity);
    if (table.preserveOnPurge) {
      console.log(`SKIP ${table.entity} (preserved)`);
      continue;
    }
    if (table.entity === 'profile' && !includeProfile) {
      console.log(`SKIP profile (pass --include-profile to purge user records)`);
      continue;
    }

    console.log(`→ ${table.entity} (${table.tableName})`);
    const rows = await scanAll(docClient, table.tableName, institution);
    if (rows.length === 0) {
      console.log('   0 rows');
      continue;
    }

    const keyable = rows.filter((row) => buildKey(row, table.keys) !== null);
    const unkeyable = rows.length - keyable.length;
    if (unkeyable > 0) {
      console.warn(`   ⚠ ${unkeyable} row(s) missing partition/sort key — cannot delete`);
    }

    const deleted = await batchDelete(docClient, table.tableName, table.keys, keyable);
    totalDeleted += deleted;
    console.log(`   deleted ${deleted}`);

    const remaining = await scanAll(docClient, table.tableName, institution);
    if (remaining.length > 0) {
      console.warn(`   ⚠ ${remaining.length} row(s) still remain after delete`);
    }
  }

  console.log(`\nDone. ${totalDeleted} rows deleted.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
