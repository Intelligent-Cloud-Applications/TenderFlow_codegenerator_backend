import { QueryCommand, BatchWriteCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { WORK_ORDER_ID_INDEX_NAME, type ExtraFilter } from './list-params';

const BATCH_WRITE_LIMIT = 25;
const QUERY_PAGE_SIZE = 500;
const MAX_QUERY_PAGES = 500;

export type PurgeTableConfig = {
  /** Response key for deleted counts */
  label: string;
  tableName: string;
  sortKey: string;
  /** When set, only rows matching this filter (plus institutionId) are removed */
  workOrderFilter?: ExtraFilter;
};

export type PurgeResult = {
  workOrderNumber: string;
  institutionId: string;
  /** Whether a row existed in the work orders table before purge */
  workOrderFound: boolean;
  deleted: Record<string, number>;
  totalDeleted: number;
};

const WORK_ORDER_FIELD_NAMES = [
  'work_order_number',
  'woNumber',
  'work_order_id',
  'workOrderId',
  'linked_work_order',
  'group_work_order_no',
] as const;

function parseRecord(value: unknown): Record<string, unknown> {
  if (value == null) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
}

/** Match a row against a work order id across common attribute names (including nested action_details). */
export function itemMatchesWorkOrder(
  item: Record<string, unknown>,
  workOrderNumber: string,
): boolean {
  const wo = workOrderNumber.trim();
  if (!wo) return false;

  const check = (row: Record<string, unknown>) =>
    WORK_ORDER_FIELD_NAMES.some((field) => String(row[field] ?? '').trim() === wo);

  if (check(item)) return true;
  return check(parseRecord(item.action_details));
}

/** DynamoDB filter for rows linked to a work order (top-level attributes). */
export function buildWorkOrderMatchFilter(workOrderNumber: string): ExtraFilter {
  const wo = workOrderNumber.trim();
  return {
    FilterExpression: [
      '#won = :wo',
      '#woNum = :wo',
      '#woid = :wo',
      '#woId = :wo',
      '#linked = :wo',
      '#groupWo = :wo',
    ].join(' OR '),
    ExpressionAttributeNames: {
      '#won': 'work_order_number',
      '#woNum': 'woNumber',
      '#woid': 'work_order_id',
      '#woId': 'workOrderId',
      '#linked': 'linked_work_order',
      '#groupWo': 'group_work_order_no',
    },
    ExpressionAttributeValues: { ':wo': wo },
  };
}

async function queryAllByInstitution(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
  extra?: ExtraFilter,
): Promise<Record<string, unknown>[]> {
  const collected: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;
  let pages = 0;

  while (pages < MAX_QUERY_PAGES) {
    const input: ConstructorParameters<typeof QueryCommand>[0] = {
      TableName: tableName,
      KeyConditionExpression: 'institutionId = :inst',
      ExpressionAttributeValues: {
        ':inst': institutionId,
        ...extra?.ExpressionAttributeValues,
      },
      Limit: QUERY_PAGE_SIZE,
      ExclusiveStartKey: lastKey,
    };
    if (extra?.FilterExpression) {
      input.FilterExpression = extra.FilterExpression;
      if (extra.ExpressionAttributeNames) {
        input.ExpressionAttributeNames = extra.ExpressionAttributeNames;
      }
    }

    const res = await docClient.send(new QueryCommand(input));
    collected.push(...((res.Items ?? []) as Record<string, unknown>[]));
    lastKey = res.LastEvaluatedKey;
    pages += 1;
    if (!lastKey) break;
  }

  return collected;
}

async function queryAllActionsByWorkOrderGsi(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  workOrderNumber: string,
  institutionId: string,
): Promise<Record<string, unknown>[]> {
  const collected: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;
  let pages = 0;

  while (pages < MAX_QUERY_PAGES) {
    const res = await docClient.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: WORK_ORDER_ID_INDEX_NAME,
        KeyConditionExpression: 'work_order_id = :wo',
        FilterExpression: 'institutionId = :inst',
        ExpressionAttributeValues: {
          ':wo': workOrderNumber,
          ':inst': institutionId,
        },
        Limit: QUERY_PAGE_SIZE,
        ExclusiveStartKey: lastKey,
      }),
    );
    collected.push(...((res.Items ?? []) as Record<string, unknown>[]));
    lastKey = res.LastEvaluatedKey;
    pages += 1;
    if (!lastKey) break;
  }

  return collected;
}

async function fetchActionsForWorkOrder(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
  workOrderNumber: string,
): Promise<Record<string, unknown>[]> {
  const woFilter = buildWorkOrderMatchFilter(workOrderNumber);
  const [fromGsi, fromMain] = await Promise.all([
    queryAllActionsByWorkOrderGsi(docClient, tableName, workOrderNumber, institutionId),
    queryAllByInstitution(docClient, tableName, institutionId, woFilter),
  ]);

  const byId = new Map<string, Record<string, unknown>>();
  for (const row of [...fromGsi, ...fromMain]) {
    const actionId = String(row.action_id ?? '').trim();
    if (!actionId) continue;
    if (!itemMatchesWorkOrder(row, workOrderNumber)) continue;
    byId.set(actionId, row);
  }
  return Array.from(byId.values());
}

export async function batchDeleteByKeys(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  keys: Record<string, unknown>[],
): Promise<number> {
  if (keys.length === 0) return 0;

  let deleted = 0;
  for (let i = 0; i < keys.length; i += BATCH_WRITE_LIMIT) {
    const slice = keys.slice(i, i + BATCH_WRITE_LIMIT);
    let pending = slice.map((Key) => ({
      DeleteRequest: { Key },
    }));

    let attempts = 0;
    while (pending.length > 0 && attempts < 10) {
      const res = await docClient.send(
        new BatchWriteCommand({
          RequestItems: {
            [tableName]: pending,
          },
        }),
      );
      const unprocessed = res.UnprocessedItems?.[tableName] ?? [];
      deleted += pending.length - unprocessed.length;
      pending = unprocessed as typeof pending;
      attempts += 1;
      if (pending.length > 0) {
        await new Promise((r) => setTimeout(r, 200 * attempts));
      }
    }
  }

  return deleted;
}

function resolveTableName(isProd: boolean, prodEnv?: string, betaEnv?: string): string | undefined {
  return isProd ? prodEnv : betaEnv;
}

export type PurgeWorkOrderTables = {
  workOrders: string;
  boqItems: string;
  purchaseOrders: string;
  actions: string;
  stockRequisitions: string;
  reconciliations: string;
  stockIssues: string;
  stockReturns: string;
};

export function resolvePurgeWorkOrderTables(isProd: boolean): PurgeWorkOrderTables | null {
  const tables: PurgeWorkOrderTables = {
    workOrders: resolveTableName(isProd, process.env.WORK_ORDERS_TABLE, process.env.BETA_WORK_ORDERS_TABLE)!,
    boqItems: resolveTableName(isProd, process.env.BOQ_ITEMS_TABLE, process.env.BETA_BOQ_ITEMS_TABLE)!,
    purchaseOrders: resolveTableName(
      isProd,
      process.env.PURCHASE_ORDERS_TABLE,
      process.env.BETA_PURCHASE_ORDERS_TABLE,
    )!,
    actions: resolveTableName(isProd, process.env.ACTIONS_TABLE, process.env.BETA_ACTIONS_TABLE)!,
    stockRequisitions: resolveTableName(
      isProd,
      process.env.STOCK_REQUISITION_TABLE,
      process.env.BETA_STOCK_REQUISITION_TABLE,
    )!,
    reconciliations: resolveTableName(
      isProd,
      process.env.RECONCILIATION_TABLE,
      process.env.BETA_RECONCILIATION_TABLE,
    )!,
    stockIssues: resolveTableName(isProd, process.env.STOCK_ISSUE_TABLE, process.env.BETA_STOCK_ISSUE_TABLE)!,
    stockReturns: resolveTableName(isProd, process.env.STOCK_RETURN_TABLE, process.env.BETA_STOCK_RETURN_TABLE)!,
  };

  if (Object.values(tables).some((t) => !t)) return null;
  return tables;
}

/**
 * Deletes the work order and every row in related tables that references the given work order number.
 * Does not delete global master data (items, vendors, stores, profiles).
 */
export async function purgeWorkOrderData(
  docClient: DynamoDBDocumentClient,
  institutionId: string,
  workOrderNumber: string,
  tables: PurgeWorkOrderTables,
): Promise<PurgeResult> {
  const wo = workOrderNumber.trim();
  const woFilter = buildWorkOrderMatchFilter(wo);
  const deleted: Record<string, number> = {};

  const relatedConfigs: PurgeTableConfig[] = [
    { label: 'boqItems', tableName: tables.boqItems, sortKey: 'boq_id', workOrderFilter: woFilter },
    {
      label: 'purchaseOrders',
      tableName: tables.purchaseOrders,
      sortKey: 'po_number',
      workOrderFilter: woFilter,
    },
    {
      label: 'stockRequisitions',
      tableName: tables.stockRequisitions,
      sortKey: 'requisition_id',
      workOrderFilter: woFilter,
    },
    {
      label: 'reconciliations',
      tableName: tables.reconciliations,
      sortKey: 'reconciliation_id',
      workOrderFilter: woFilter,
    },
    { label: 'stockIssues', tableName: tables.stockIssues, sortKey: 'issue_id', workOrderFilter: woFilter },
    { label: 'stockReturns', tableName: tables.stockReturns, sortKey: 'return_id', workOrderFilter: woFilter },
  ];

  const actionRows = await fetchActionsForWorkOrder(
    docClient,
    tables.actions,
    institutionId,
    wo,
  );
  deleted.actions = await batchDeleteByKeys(
    docClient,
    tables.actions,
    actionRows.map((row) => ({
      institutionId,
      action_id: row.action_id,
    })),
  );

  for (const cfg of relatedConfigs) {
    const rows = await queryAllByInstitution(
      docClient,
      cfg.tableName,
      institutionId,
      cfg.workOrderFilter,
    );
    const matched = rows.filter((row) => itemMatchesWorkOrder(row, wo));
    deleted[cfg.label] = await batchDeleteByKeys(
      docClient,
      cfg.tableName,
      matched.map((row) => ({
        institutionId,
        [cfg.sortKey]: row[cfg.sortKey],
      })),
    );
  }

  const existingWo = await docClient.send(
    new GetCommand({
      TableName: tables.workOrders,
      Key: { institutionId, work_order_number: wo },
    }),
  );
  const workOrderFound = Boolean(existingWo.Item);

  if (workOrderFound) {
    deleted.workOrders = await batchDeleteByKeys(docClient, tables.workOrders, [
      { institutionId, work_order_number: wo },
    ]);
  } else {
    deleted.workOrders = 0;
  }

  const totalDeleted = Object.values(deleted).reduce((sum, n) => sum + n, 0);
  return { workOrderNumber: wo, institutionId, workOrderFound, deleted, totalDeleted };
}
