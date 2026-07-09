import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  ScanCommand,
  BatchWriteCommand,
  PutCommand,
} from '@aws-sdk/lib-dynamodb';
import { BETA_REGION } from './beta-tables';
import type { TableKeySpec } from './beta-tables';
import { buildKey } from './beta-tables';

export function createDocClient(region: string = BETA_REGION) {
  const client = new DynamoDBClient({ region });
  return DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true },
  });
}

export async function scanAll(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  filterInstitution?: string,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;

  while (true) {
    const res = await docClient.send(
      new ScanCommand({
        TableName: tableName,
        ExclusiveStartKey: lastKey,
      }),
    );
    const batch = (res.Items ?? []) as Record<string, unknown>[];
    if (filterInstitution) {
      items.push(
        ...batch.filter(
          (row) =>
            row.institutionId === filterInstitution || row.institution === filterInstitution,
        ),
      );
    } else {
      items.push(...batch);
    }
    lastKey = res.LastEvaluatedKey;
    if (!lastKey) break;
  }

  return items;
}

export async function batchDelete(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  keys: TableKeySpec,
  rows: Record<string, unknown>[],
): Promise<number> {
  let deleted = 0;
  const keyList = rows
    .map((row) => buildKey(row, keys))
    .filter((k): k is Record<string, unknown> => k !== null);

  for (let i = 0; i < keyList.length; i += 25) {
    const chunk = keyList.slice(i, i + 25);
    await docClient.send(
      new BatchWriteCommand({
        RequestItems: {
          [tableName]: chunk.map((Key) => ({ DeleteRequest: { Key } })),
        },
      }),
    );
    deleted += chunk.length;
  }

  return deleted;
}

export async function batchPut(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  rows: Record<string, unknown>[],
): Promise<number> {
  let written = 0;
  for (let i = 0; i < rows.length; i += 25) {
    const chunk = rows.slice(i, i + 25);
    await docClient.send(
      new BatchWriteCommand({
        RequestItems: {
          [tableName]: chunk.map((Item) => ({ PutRequest: { Item } })),
        },
      }),
    );
    written += chunk.length;
  }
  return written;
}

export async function putOne(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  item: Record<string, unknown>,
): Promise<void> {
  await docClient.send(new PutCommand({ TableName: tableName, Item: item }));
}

export function nowIso(): string {
  return new Date().toISOString();
}
