/**
 * Wipe dev items tables and copy all rows from prod (read-only on prod).
 *
 * Usage:
 *   node scripts/sync-items-prod-to-dev.mjs --confirm
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';

const PROD_REGION = 'us-east-1';
const DEV_REGION = 'us-east-2';

const PROD_ITEMS_TABLE = 'tenderflow_items';
const PROD_ITEMS_GROUP_TABLE = 'tenderflow_items_group';
const DEV_ITEMS_TABLE = 'beta_tenderflow_items';
const DEV_ITEMS_GROUP_TABLE = 'beta_tenderflow_items_group';

const TABLES = [
  {
    label: 'items',
    prodTable: PROD_ITEMS_TABLE,
    devTable: DEV_ITEMS_TABLE,
    keyNames: ['institutionId', 'item_id'],
  },
  {
    label: 'items_group',
    prodTable: PROD_ITEMS_GROUP_TABLE,
    devTable: DEV_ITEMS_GROUP_TABLE,
    keyNames: ['institutionId', 'group_id'],
  },
];

const confirm = process.argv.includes('--confirm');
const prodClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: PROD_REGION }));
const devClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: DEV_REGION }));

async function scanAll(client, tableName) {
  const items = [];
  let exclusiveStartKey;

  do {
    const page = await client.send(
      new ScanCommand({
        TableName: tableName,
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    items.push(...(page.Items ?? []));
    exclusiveStartKey = page.LastEvaluatedKey;
  } while (exclusiveStartKey);

  return items;
}

function chunk(array, size) {
  const out = [];
  for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
  return out;
}

async function batchDelete(client, tableName, rows, keyNames) {
  if (rows.length === 0) return 0;

  let deleted = 0;
  for (const batch of chunk(rows, 25)) {
    let request = {
      RequestItems: {
        [tableName]: batch.map((row) => ({
          DeleteRequest: {
            Key: Object.fromEntries(keyNames.map((k) => [k, row[k]])),
          },
        })),
      },
    };

    while (request) {
      const res = await client.send(new BatchWriteCommand(request));
      const pending = res.UnprocessedItems?.[tableName] ?? [];
      deleted += batch.length - pending.length;
      if (!pending.length) break;
      request = { RequestItems: { [tableName]: pending } };
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  return deleted;
}

async function batchPut(client, tableName, rows) {
  if (rows.length === 0) return 0;

  let written = 0;
  for (const batch of chunk(rows, 25)) {
    let request = {
      RequestItems: {
        [tableName]: batch.map((item) => ({ PutRequest: { Item: item } })),
      },
    };

    while (request) {
      const res = await client.send(new BatchWriteCommand(request));
      const pending = res.UnprocessedItems?.[tableName] ?? [];
      written += batch.length - pending.length;
      if (!pending.length) break;
      request = { RequestItems: { [tableName]: pending } };
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  return written;
}

function stripItemQuantities(row) {
  const {
    item_qty: _itemQty,
    qty: _qty,
    itemQty: _itemQtyCamel,
    bhubaneshwar: _bbs,
    bhwanipatna: _bwp,
    bhubaneswar: _bbsAlt,
    bhawanipatna: _bwpAlt,
    location: _location,
    storeStocks: _storeStocks,
    locations: _locations,
    ...rest
  } = row;

  return {
    ...rest,
    item_qty: 0,
    qty: 0,
  };
}

function prepareRowsForDev(label, rows) {
  if (label !== 'items') return rows;
  return rows.map(stripItemQuantities);
}

async function syncTable({ label, prodTable, devTable, keyNames }) {
  console.log(`\n=== ${label} ===`);
  console.log(`Reading prod (read-only): ${prodTable} @ ${PROD_REGION}`);
  const prodRows = await scanAll(prodClient, prodTable);
  console.log(`Prod rows: ${prodRows.length}`);

  console.log(`Reading dev (will wipe): ${devTable} @ ${DEV_REGION}`);
  const devRowsBefore = await scanAll(devClient, devTable);
  console.log(`Dev rows before: ${devRowsBefore.length}`);

  if (!confirm) {
    console.log('Dry run only. Re-run with --confirm to apply changes.');
    return;
  }

  const deleted = await batchDelete(devClient, devTable, devRowsBefore, keyNames);
  console.log(`Deleted from dev: ${deleted}`);

  const rowsToWrite = prepareRowsForDev(label, prodRows);
  if (label === 'items') {
    console.log('Copying item master data only (quantities zeroed, no stock maps).');
  }

  const written = await batchPut(devClient, devTable, rowsToWrite);
  console.log(`Copied prod -> dev: ${written}`);

  const devRowsAfter = await scanAll(devClient, devTable);
  console.log(`Dev rows after: ${devRowsAfter.length}`);
}

async function main() {
  console.log('Items sync: prod -> dev (prod is never modified)');
  console.log(`Confirm flag: ${confirm ? 'YES' : 'NO (dry run)'}`);

  for (const table of TABLES) {
    await syncTable(table);
  }

  console.log('\nDone.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
