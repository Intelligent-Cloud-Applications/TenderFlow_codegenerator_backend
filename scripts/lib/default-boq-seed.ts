import { readFileSync, readdirSync } from 'fs';
import { resolve } from 'path';
import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  ResourceInUseException,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { INSTITUTION_ID } from './beta-tables';

export const PROD_REGION = 'us-east-1';
export const BETA_REGION = 'us-east-2';

const PK = 'institutionId';
const SK = 'default_boq_id';

export interface DefaultBoqItem {
  sl_no: number;
  description_of_items: string;
  unit: string;
  qty: number;
  rate: number;
  amount: number;
  boq_type?: string;
}

export interface DefaultBoqFile {
  work_order_type: string;
  file_slug?: string;
  institutionId: string;
  items: DefaultBoqItem[];
}

export function normalizeWorkOrderType(raw: string): string {
  return String(raw ?? '').trim().toUpperCase().replace(/\s+/g, '');
}

export function buildSortKey(workOrderType: string, slNo: number): string {
  return `${normalizeWorkOrderType(workOrderType)}#${String(slNo).padStart(5, '0')}`;
}

export function createDocClientForRegion(region: string): DynamoDBDocumentClient {
  const client = new DynamoDBClient({ region });
  return DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true },
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

export async function ensureDefaultBoqTable(
  client: DynamoDBClient,
  tableName: string,
): Promise<void> {
  try {
    const existing = await client.send(new DescribeTableCommand({ TableName: tableName }));
    console.log(`[skip] Table already exists: ${tableName} (${existing.Table?.TableStatus})`);
    return;
  } catch (err) {
    const e = err as { name?: string };
    if (e.name !== 'ResourceNotFoundException') throw err;
  }

  console.log(`[create] ${tableName}`);
  try {
    await client.send(
      new CreateTableCommand({
        TableName: tableName,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: PK, AttributeType: 'S' },
          { AttributeName: SK, AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: PK, KeyType: 'HASH' },
          { AttributeName: SK, KeyType: 'RANGE' },
        ],
      }),
    );
  } catch (err) {
    if (!(err instanceof ResourceInUseException)) throw err;
    console.log(`[skip] Table create raced: ${tableName}`);
  }

  for (let i = 0; i < 30; i += 1) {
    const desc = await client.send(new DescribeTableCommand({ TableName: tableName }));
    const status = desc.Table?.TableStatus;
    if (status === 'ACTIVE') {
      console.log(`[ready] ${tableName} is ACTIVE`);
      return;
    }
    console.log(`[wait] ${tableName} status=${status ?? 'unknown'} (${i + 1}/30)`);
    await sleep(2000);
  }

  throw new Error(`Table ${tableName} did not become ACTIVE in time`);
}

export function listDefaultBoqSeedFiles(): string[] {
  const dataDir = resolve(__dirname, '../data');
  return readdirSync(dataDir)
    .filter((name) => name.startsWith('default-boq-') && name.endsWith('.json'))
    .sort();
}

export function loadSeedFileByName(fileName: string): DefaultBoqFile {
  const filePath = resolve(__dirname, '../data', fileName);
  const raw = readFileSync(filePath, 'utf-8');
  return JSON.parse(raw) as DefaultBoqFile;
}

export function loadSeedFile(workOrderType: string): DefaultBoqFile {
  const normalized = normalizeWorkOrderType(workOrderType);
  const files = listDefaultBoqSeedFiles();
  const match = files.find((name) => {
    const seed = loadSeedFileByName(name);
    return normalizeWorkOrderType(seed.work_order_type) === normalized;
  });
  if (!match) {
    throw new Error(`No seed JSON found for work order type: ${workOrderType}`);
  }
  return loadSeedFileByName(match);
}

export function toDynamoRows(seed: DefaultBoqFile, now: string): Record<string, unknown>[] {
  const institutionId = seed.institutionId || INSTITUTION_ID;
  const workOrderType = normalizeWorkOrderType(seed.work_order_type);

  return seed.items.map((item) => ({
    [PK]: institutionId,
    [SK]: buildSortKey(workOrderType, item.sl_no),
    work_order_type: workOrderType,
    project_type: workOrderType,
    sl_no: item.sl_no,
    description_of_items: item.description_of_items,
    unit: item.unit,
    qty: item.qty,
    rate: item.rate,
    amount: item.amount,
    boq_type: String(item.boq_type ?? 'service').trim().toLowerCase() || 'service',
    selection_type: 'item',
    record_type: 'default_boq_template',
    created_at: now,
    updated_at: now,
  }));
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

export async function seedDefaultBoqFile(params: {
  tableName: string;
  region: string;
  seedFileName: string;
  ensureTable?: boolean;
}): Promise<{ workOrderType: string; written: number; itemCount: number }> {
  const { tableName, region, seedFileName, ensureTable = true } = params;
  const ddb = new DynamoDBClient({ region });
  if (ensureTable) {
    await ensureDefaultBoqTable(ddb, tableName);
  }

  const seed = loadSeedFileByName(seedFileName);
  const now = new Date().toISOString();
  const rows = toDynamoRows(seed, now);
  const doc = createDocClientForRegion(region);
  const written = await batchPut(doc, tableName, rows);

  return {
    workOrderType: normalizeWorkOrderType(seed.work_order_type),
    written,
    itemCount: seed.items.length,
  };
}
