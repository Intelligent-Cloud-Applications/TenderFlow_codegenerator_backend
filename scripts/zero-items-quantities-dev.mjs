/**
 * Zero stock quantities for every row in dev items table.
 *
 * Usage:
 *   node scripts/zero-items-quantities-dev.mjs --confirm
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';

const DEV_REGION = 'us-east-2';
const DEV_ITEMS_TABLE = 'beta_tenderflow_items';

const confirm = process.argv.includes('--confirm');
const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: DEV_REGION }));

async function scanAll(tableName) {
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
    updated_at: new Date().toISOString(),
  };
}

function chunk(array, size) {
  const out = [];
  for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
  return out;
}

async function batchPut(tableName, rows) {
  if (rows.length === 0) return 0;

  let written = 0;
  for (const batch of chunk(rows, 25)) {
    let request = {
      RequestItems: {
        [tableName]: batch.map((row) => ({
          PutRequest: { Item: row },
        })),
      },
    };

    while (request) {
      const res = await client.send(new BatchWriteCommand(request));
      const unprocessed = res.UnprocessedItems?.[tableName] ?? [];
      written += batch.length - unprocessed.length;

      if (unprocessed.length === 0) {
        request = null;
      } else {
        request = { RequestItems: { [tableName]: unprocessed } };
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }

  return written;
}

async function main() {
  console.log(`Table: ${DEV_ITEMS_TABLE} @ ${DEV_REGION}`);
  const rows = await scanAll(DEV_ITEMS_TABLE);
  console.log(`Items found: ${rows.length}`);

  const withQty = rows.filter((row) => {
    const total = Number(row.item_qty ?? row.qty ?? 0);
    const hasMaps = Boolean(
      row.location
      || row.locations?.length
      || row.bhubaneshwar
      || row.bhwanipatna,
    );
    return total > 0 || hasMaps;
  });
  console.log(`Items with stock to clear: ${withQty.length}`);

  if (!confirm) {
    console.log('Dry run only. Re-run with --confirm to apply changes.');
    return;
  }

  const cleaned = rows.map(stripItemQuantities);
  const written = await batchPut(DEV_ITEMS_TABLE, cleaned);
  console.log(`Updated items: ${written}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
