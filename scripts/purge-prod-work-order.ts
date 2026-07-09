/**
 * Purge all production DynamoDB rows linked to a work order number.
 *
 * Deletes from:
 *   work_orders, boq_items, purchase_orders, actions,
 *   stock_requisition, reconciliation, stock_issue, stock_return
 *
 * Does NOT touch: items, vendors, stores, profiles, stock adjustments, default BOQ.
 *
 * Interactive (enter WO numbers one-by-one):
 *   npm run prod:purge-wo:confirm
 *   $env:PROD_CONFIRM=1; npm run prod:purge-wo
 *
 * Single WO:
 *   npm run prod:purge-wo:confirm -- --wo="3164"
 *   npm run prod:purge-wo:confirm -- --wo="WO/2026/07/05"
 *
 * Options:
 *   --confirm                  Required safety flag
 *   --wo=<workOrderNumber>     Purge one WO then exit (skip interactive loop)
 *   --institution=<id>         Default: PABITRA001
 */
import { createInterface } from 'readline';
import { resolve } from 'path';
import { config } from 'dotenv';
import { PROD_REGION } from './lib/beta-tables';
import { createDocClient } from './lib/dynamo-helpers';
import { argValue, isProdConfirmed } from './lib/parse-args';
import {
  purgeWorkOrderData,
  resolvePurgeWorkOrderTables,
  type PurgeResult,
} from '../modules/shared/purge-work-order';

config({ path: resolve(__dirname, '../.env') });

const DEFAULT_INSTITUTION = process.env.BETA_SEED_INSTITUTION || 'PABITRA001';

function parseArgs() {
  const args = process.argv.slice(2);
  return {
    confirm: isProdConfirmed(args),
    workOrder: argValue(args, '--wo', '').trim(),
    institution: argValue(args, '--institution', DEFAULT_INSTITUTION).trim() || DEFAULT_INSTITUTION,
  };
}

function printUsage(): never {
  console.error(`
Refusing to purge prod without --confirm.

This script targets PRODUCTION DynamoDB in ${PROD_REGION} only.
It deletes the given work order and ALL related records from:
  work_orders, boq_items, purchase_orders, actions,
  stock_requisition, reconciliation, stock_issue, stock_return

Items / vendors / stores / profiles are preserved.

Examples:
  npm run prod:purge-wo:confirm
  npm run prod:purge-wo:confirm -- --wo="3164"
  npm run prod:purge-wo:confirm -- --institution=PABITRA001 --wo="WO/2026/07/05"
  $env:PROD_CONFIRM=1; npm run prod:purge-wo
`);
  process.exit(1);
}

function printResult(result: PurgeResult): void {
  console.log(`\n  Work order: ${result.workOrderNumber}`);
  console.log(`  Found WO row: ${result.workOrderFound ? 'yes' : 'no'}`);
  console.log(`  Total deleted: ${result.totalDeleted}`);
  for (const [label, count] of Object.entries(result.deleted)) {
    if (count > 0) console.log(`    ${label}: ${count}`);
  }
  if (result.totalDeleted === 0) {
    console.log('  (nothing found for this work order)');
  }
}

async function promptLine(rl: ReturnType<typeof createInterface>, question: string): Promise<string> {
  return new Promise((resolvePrompt) => {
    rl.question(question, (answer) => resolvePrompt(String(answer || '').trim()));
  });
}

async function main() {
  const { confirm, workOrder, institution } = parseArgs();
  if (!confirm) printUsage();

  // Force prod table resolution regardless of STAGE in .env when invoking this script.
  process.env.STAGE = 'prod';

  const tables = resolvePurgeWorkOrderTables(true);
  if (!tables) {
    console.error('Missing prod table env vars. Check WORK_ORDERS_TABLE, BOQ_ITEMS_TABLE, etc. in .env');
    process.exit(1);
  }

  const docClient = createDocClient(PROD_REGION);

  console.log(`\n=== PROD work-order purge (${PROD_REGION}) ===`);
  console.log(`Institution: ${institution}`);
  console.log('Tables:');
  for (const [key, name] of Object.entries(tables)) {
    console.log(`  ${key}: ${name}`);
  }
  console.log('');

  if (workOrder) {
    const result = await purgeWorkOrderData(docClient, institution, workOrder, tables);
    printResult(result);
    return;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log('Enter work order numbers one by one.');
  console.log('Press Enter on an empty line, or type "exit" / "quit", to stop.\n');

  try {
    while (true) {
      const input = await promptLine(rl, 'Work order number> ');
      if (!input || input.toLowerCase() === 'exit' || input.toLowerCase() === 'quit') {
        console.log('Done.');
        break;
      }

      try {
        const result = await purgeWorkOrderData(docClient, institution, input, tables);
        printResult(result);
      } catch (error) {
        console.error('  Failed:', error instanceof Error ? error.message : error);
      }
      console.log('');
    }
  } finally {
    rl.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
