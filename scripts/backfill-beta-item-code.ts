/**
 * Backfill item_code on beta items (item_code = item_id when missing).
 * Required before GSI institutionId-item_code can index rows.
 *
 *   npx ts-node scripts/backfill-beta-item-code.ts --dry-run
 *   npx ts-node scripts/backfill-beta-item-code.ts --confirm
 */
import { resolve } from 'path';
import { config } from 'dotenv';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  assertBetaTableName,
  BETA_REGION,
  INSTITUTION_ID,
} from './lib/beta-tables';
import { flag, isConfirmed } from './lib/parse-args';
import { createDocClient, scanAll } from './lib/dynamo-helpers';

config({ path: resolve(__dirname, '../.env') });

async function main() {
  const args = process.argv.slice(2);
  const confirm = isConfirmed(args);
  const dryRun = flag(args, '--dry-run');
  const tableName = process.env.BETA_ITEMS_TABLE || 'beta_tenderflow_items';
  assertBetaTableName(tableName, 'items');

  if (!confirm && !dryRun) {
    console.error('Pass --dry-run or --confirm');
    process.exit(1);
  }

  const doc = createDocClient(BETA_REGION);
  const rows = await scanAll(doc, tableName, INSTITUTION_ID);
  const needs = rows.filter((r) => {
    const id = String(r.item_id ?? '').trim();
    const code = String(r.item_code ?? '').trim();
    return id && !code;
  });

  console.log(`Institution: ${INSTITUTION_ID}`);
  console.log(`Total rows: ${rows.length}`);
  console.log(`Missing item_code: ${needs.length}`);
  console.log(dryRun ? 'Mode: DRY RUN' : 'Mode: CONFIRM');

  if (dryRun || needs.length === 0) return;

  let updated = 0;
  for (const row of needs) {
    const item_id = String(row.item_id).trim();
    await doc.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { institutionId: INSTITUTION_ID, item_id },
        UpdateExpression: 'SET item_code = :c, updated_at = :u',
        ExpressionAttributeValues: {
          ':c': item_id,
          ':u': new Date().toISOString(),
        },
      }),
    );
    updated += 1;
    if (updated % 50 === 0) console.log(`Updated ${updated}/${needs.length}`);
  }
  console.log(`Done. Updated ${updated} rows.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
