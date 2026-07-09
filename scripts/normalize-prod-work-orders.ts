/**
 * Normalize prod work-order rows to snake_case-only schema.
 *
 * Older rows stored both camelCase and snake_case for the same fields, e.g.:
 *   blockName + block_name, woNumber + work_order_number, deptName + department_name
 *
 * New writes already use snake_case only. This script rewrites legacy rows so
 * they match that clean shape (duplicate camelCase / alias keys are removed).
 *
 * Scan / dry-run (no writes):
 *   npm run prod:normalize-wo
 *   npm run prod:normalize-wo -- --wo="123"
 *
 * Apply deletes:

 *   npm run prod:normalize-wo:confirm
 *   npm run prod:normalize-wo:confirm -- --wo="123"
 *   npm run prod:normalize-wo:confirm -- --institution=PABITRA001
 *   $env:PROD_CONFIRM=1; npm run prod:normalize-wo
 *
 * Options:
 *   --confirm             Required to write (Put) normalized items
 *   --wo=<number>         Only normalize this work_order_number
 *   --institution=<id>    Default: PABITRA001
 *   --limit=<n>           Stop after normalizing n dirty rows (debug)
 */
import { resolve } from 'path';
import { config } from 'dotenv';
import { QueryCommand, PutCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { PROD_REGION } from './lib/beta-tables';
import { createDocClient } from './lib/dynamo-helpers';
import { argValue, isProdConfirmed } from './lib/parse-args';
import { coalesceToSnakeCase, SNAKE_FIELD_ALIASES } from '../modules/shared/field-schema';

config({ path: resolve(__dirname, '../.env') });

const DEFAULT_INSTITUTION = process.env.BETA_SEED_INSTITUTION || 'PABITRA001';

/** All known alias / legacy keys that must not remain on stored WO rows. */
const LEGACY_ALIAS_KEYS = new Set<string>(
  Object.values(SNAKE_FIELD_ALIASES).flatMap((aliases) => [...aliases]),
);

function parseArgs() {
  const args = process.argv.slice(2);
  const limitRaw = argValue(args, '--limit', '');
  return {
    confirm: isProdConfirmed(args),
    workOrder: argValue(args, '--wo', '').trim(),
    institution: argValue(args, '--institution', DEFAULT_INSTITUTION).trim() || DEFAULT_INSTITUTION,
    limit: limitRaw ? Math.max(1, Number(limitRaw) || 0) : undefined,
  };
}

function findLegacyKeys(row: Record<string, unknown>): string[] {
  return Object.keys(row).filter((key) => LEGACY_ALIAS_KEYS.has(key));
}

function normalizeWorkOrderRow(row: Record<string, unknown>): Record<string, unknown> {
  const institutionId = row.institutionId;
  const workOrderNumber =
    row.work_order_number ?? row.woNumber ?? row.workOrderNumber ?? row.woNum;

  const coalesced = coalesceToSnakeCase(row, { deep: true });

  // Keys / identity must stay exact for DynamoDB Put
  return {
    ...coalesced,
    institutionId,
    work_order_number: String(workOrderNumber ?? '').trim(),
  };
}

async function queryAllWorkOrders(
  docClient: ReturnType<typeof createDocClient>,
  tableName: string,
  institutionId: string,
): Promise<Record<string, unknown>[]> {
  const collected: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;
  let pages = 0;

  while (pages < 500) {
    const res = await docClient.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'institutionId = :inst',
        ExpressionAttributeValues: { ':inst': institutionId },
        ExclusiveStartKey: lastKey,
        Limit: 200,
      }),
    );
    collected.push(...((res.Items ?? []) as Record<string, unknown>[]));
    lastKey = res.LastEvaluatedKey;
    pages += 1;
    if (!lastKey) break;
  }

  return collected;
}

async function main() {
  const { confirm, workOrder, institution, limit } = parseArgs();

  process.env.STAGE = 'prod';
  const tableName = process.env.WORK_ORDERS_TABLE;
  if (!tableName) {
    console.error('Missing WORK_ORDERS_TABLE in .env');
    process.exit(1);
  }

  const docClient = createDocClient(PROD_REGION);

  console.log(`\n=== PROD work-order schema normalize (${PROD_REGION}) ===`);
  console.log(`Table: ${tableName}`);
  console.log(`Institution: ${institution}`);
  console.log(`Mode: ${confirm ? 'WRITE (Put normalized items)' : 'DRY-RUN (report only)'}`);
  if (workOrder) console.log(`Filter WO: ${workOrder}`);
  console.log('');

  let rows: Record<string, unknown>[] = [];

  if (workOrder) {
    const res = await docClient.send(
      new GetCommand({
        TableName: tableName,
        Key: { institutionId: institution, work_order_number: workOrder },
      }),
    );
    if (!res.Item) {
      console.error(`Work order "${workOrder}" not found for institution ${institution}`);
      process.exit(1);
    }
    rows = [res.Item as Record<string, unknown>];
  } else {
    rows = await queryAllWorkOrders(docClient, tableName, institution);
  }

  console.log(`Scanned ${rows.length} work order row(s)\n`);

  let dirty = 0;
  let written = 0;
  let skippedClean = 0;

  for (const row of rows) {
    const wo = String(row.work_order_number ?? row.woNumber ?? '').trim();
    const legacyKeys = findLegacyKeys(row);
    if (legacyKeys.length === 0) {
      skippedClean += 1;
      continue;
    }

    dirty += 1;
    const normalized = normalizeWorkOrderRow(row);
    const removedKeys = legacyKeys.filter((key) => !(key in normalized));

    console.log(`→ ${wo}`);
    console.log(`   legacy keys (${legacyKeys.length}): ${legacyKeys.join(', ')}`);
    console.log(`   will remove: ${removedKeys.join(', ') || '(none — aliases already coalesced)'}`);

    if (!confirm) {
      continue;
    }

    if (!normalized.work_order_number || !normalized.institutionId) {
      console.warn(`   SKIP — missing keys after normalize`);
      continue;
    }

    await docClient.send(
      new PutCommand({
        TableName: tableName,
        Item: normalized,
      }),
    );
    written += 1;
    console.log(`   written (snake_case only)`);

    if (limit && written >= limit) {
      console.log(`\nStopped at --limit=${limit}`);
      break;
    }
  }

  console.log(`\nSummary`);
  console.log(`  clean (already snake_case): ${skippedClean}`);
  console.log(`  dirty (had legacy keys):    ${dirty}`);
  console.log(`  written:                    ${written}${confirm ? '' : ' (dry-run — pass --confirm to write)'}`);
  if (!confirm && dirty > 0) {
    console.log(`\nRe-run with --confirm to rewrite dirty rows.`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
