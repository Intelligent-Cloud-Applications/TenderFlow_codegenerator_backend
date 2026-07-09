/**
 * Scan beta DynamoDB tables and infer field names + value types.
 * Run: npx ts-node scripts/collect-beta-schema.ts
 */
import { config } from 'dotenv';
import { resolve } from 'path';
import { writeFileSync, mkdirSync } from 'fs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';

config({ path: resolve(__dirname, '../.env') });

const REGION = 'us-east-2';

const BETA_TABLES: Record<string, string> = {
  work_orders: process.env.BETA_WORK_ORDERS_TABLE!,
  boq_items: process.env.BETA_BOQ_ITEMS_TABLE!,
  purchase_orders: process.env.BETA_PURCHASE_ORDERS_TABLE!,
  vendors: process.env.BETA_VENDORS_TABLE!,
  vendors_management: process.env.BETA_VENDORS_MANAGEMENT_TABLE!,
  items: process.env.BETA_ITEMS_TABLE!,
  items_group: process.env.BETA_ITEMS_GROUP_TABLE!,
  stocks: process.env.BETA_STOCKS_TABLE!,
  actions: process.env.BETA_ACTIONS_TABLE!,
  profile: process.env.BETA_PROFILE_TABLE!,
  stock_requisition: process.env.BETA_STOCK_REQUISITION_TABLE!,
  reconciliation: process.env.BETA_RECONCILIATION_TABLE!,
  stock_issue: process.env.BETA_STOCK_ISSUE_TABLE!,
  stock_return: process.env.BETA_STOCK_RETURN_TABLE!,
  stock_adjustment: process.env.BETA_STOCK_ADJUSTMENT_TABLE!,
  store_management: process.env.BETA_STORE_MANAGEMENT_TABLE!,
  default_boq: process.env.BETA_DEFAULT_BOQ_TABLE!,
};

type ValueKind = 'string' | 'number' | 'boolean' | 'null' | 'array' | 'object' | 'mixed';

function valueKind(v: unknown): ValueKind {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  const t = typeof v;
  if (t === 'string' || t === 'number' || t === 'boolean') return t;
  if (t === 'object') return 'object';
  return 'mixed';
}

function mergeKind(a: ValueKind, b: ValueKind): ValueKind {
  if (a === b) return a;
  if (a === 'null') return b;
  if (b === 'null') return a;
  return 'mixed';
}

type FieldStat = {
  count: number;
  kinds: Record<ValueKind, number>;
  sample?: unknown;
};

async function scanTable(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  maxItems = 500,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;

  while (items.length < maxItems) {
    const res = await docClient.send(
      new ScanCommand({
        TableName: tableName,
        Limit: Math.min(100, maxItems - items.length),
        ExclusiveStartKey: lastKey,
      }),
    );
    items.push(...((res.Items ?? []) as Record<string, unknown>[]));
    lastKey = res.LastEvaluatedKey;
    if (!lastKey) break;
  }

  return items;
}

function inferFields(rows: Record<string, unknown>[]): Record<string, FieldStat> {
  const fields: Record<string, FieldStat> = {};
  for (const row of rows) {
    for (const [key, val] of Object.entries(row)) {
      const kind = valueKind(val);
      if (!fields[key]) {
        fields[key] = { count: 0, kinds: {} as Record<ValueKind, number> };
      }
      fields[key].count += 1;
      fields[key].kinds[kind] = (fields[key].kinds[kind] ?? 0) + 1;
      if (fields[key].sample === undefined && val !== undefined && val !== null) {
        fields[key].sample = Array.isArray(val) || typeof val === 'object'
          ? JSON.stringify(val).slice(0, 120)
          : val;
      }
    }
  }
  return fields;
}

async function main() {
  const client = new DynamoDBClient({ region: REGION });
  const docClient = DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true },
  });

  const report: Record<string, {
    tableName: string;
    itemCount: number;
    fields: Record<string, FieldStat & { presencePct: number; primaryKind: ValueKind }>;
    sampleItem?: Record<string, unknown>;
  }> = {};

  for (const [entity, tableName] of Object.entries(BETA_TABLES)) {
    if (!tableName) {
      console.warn(`Skip ${entity}: table env not set`);
      continue;
    }
    console.log(`Scanning ${entity} (${tableName})...`);
    try {
      const rows = await scanTable(docClient, tableName);
      const fields = inferFields(rows);
      const enriched: typeof report[string]['fields'] = {};
      for (const [key, stat] of Object.entries(fields)) {
        const primaryKind = (Object.entries(stat.kinds).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'mixed') as ValueKind;
        enriched[key] = {
          ...stat,
          presencePct: rows.length ? Math.round((stat.count / rows.length) * 100) : 0,
          primaryKind,
        };
      }
      report[entity] = {
        tableName,
        itemCount: rows.length,
        fields: enriched,
        sampleItem: rows[0],
      };
      console.log(`  → ${rows.length} items, ${Object.keys(fields).length} distinct fields`);
    } catch (err) {
      console.error(`  ✗ ${entity}:`, (err as Error).message);
      report[entity] = {
        tableName,
        itemCount: 0,
        fields: {},
      };
    }
  }

  const outDir = resolve(__dirname, '../schema-samples');
  mkdirSync(outDir, { recursive: true });
  const outPath = resolve(outDir, 'beta-table-inventory.json');
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`\nWrote ${outPath}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
