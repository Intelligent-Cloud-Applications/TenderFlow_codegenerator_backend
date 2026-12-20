import { DeleteObjectsCommand, S3Client } from '@aws-sdk/client-s3';
import { QueryCommand, BatchWriteCommand, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { WORK_ORDER_ID_INDEX_NAME, type ExtraFilter } from './list-params';
import { pickCoalesced } from './field-schema';
import { buildStoreStockDeltaUpdate } from '../inventory/store-stock-mutation';
import { resolveStockWarehouseId, resolveStoreIdForInstitution } from '../inventory/store-resolution';

const s3 = new S3Client({});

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
  /** Store stock put back for the issues and returns that were removed. */
  stockReversal?: { reversed: number; skipped: { record: string; item_id: string; reason: string }[] };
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
  clusters: string;
  clusterAllocations: string;
  clusterDocuments: string;
  clusterBeneficiaries: string;
  clusterSummaries: string;
  documentsBucket: string;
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
    clusters: resolveTableName(isProd, process.env.CLUSTERS_TABLE, process.env.BETA_CLUSTERS_TABLE) || (isProd ? 'tenderflow_clusters' : 'beta_tenderflow_clusters'),
    clusterAllocations: resolveTableName(isProd, process.env.CLUSTER_BOQ_ALLOCATIONS_TABLE, process.env.BETA_CLUSTER_BOQ_ALLOCATIONS_TABLE) || (isProd ? 'tenderflow_cluster_boq_allocations' : 'beta_tenderflow_cluster_boq_allocations'),
    clusterDocuments: resolveTableName(isProd, process.env.CLUSTER_DOCUMENTS_TABLE, process.env.BETA_CLUSTER_DOCUMENTS_TABLE) || (isProd ? 'tenderflow_cluster_documents' : 'beta_tenderflow_cluster_documents'),
    clusterBeneficiaries: resolveTableName(isProd, process.env.CLUSTER_BENEFICIARIES_TABLE, process.env.BETA_CLUSTER_BENEFICIARIES_TABLE) || (isProd ? 'tenderflow_cluster_beneficiaries' : 'beta_tenderflow_cluster_beneficiaries'),
    clusterSummaries: resolveTableName(isProd, process.env.CLUSTER_WO_SUMMARY_TABLE, process.env.BETA_CLUSTER_WO_SUMMARY_TABLE) || (isProd ? 'tenderflow_cluster_wo_summary' : 'beta_tenderflow_cluster_wo_summary'),
    documentsBucket: resolveTableName(isProd, process.env.DOCUMENTS_BUCKET, process.env.BETA_DOCUMENTS_BUCKET) || (isProd ? 'tenderflow-documents-prod' : 'tenderflow-documents-beta'),
  };

  if (Object.values(tables).some((t) => !t)) return null;
  return tables;
}

async function queryAllByPartition(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  keyName: string,
  keyValue: string,
): Promise<Record<string, unknown>[]> {
  const collected: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;
  let pages = 0;
  while (pages < MAX_QUERY_PAGES) {
    const page = await docClient.send(new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: '#k = :v',
      ExpressionAttributeNames: { '#k': keyName },
      ExpressionAttributeValues: { ':v': keyValue },
      ExclusiveStartKey: lastKey,
    }));
    collected.push(...((page.Items ?? []) as Record<string, unknown>[]));
    lastKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
    pages += 1;
    if (!lastKey) break;
  }
  return collected;
}

/** Clusters, their BOQ lines, documents, beneficiaries, and the work-order roll-up. */
async function purgeClustersForWorkOrder(
  docClient: DynamoDBDocumentClient,
  institutionId: string,
  workOrderNumber: string,
  tables: PurgeWorkOrderTables,
): Promise<Record<string, number>> {
  const clusterRows = (await queryAllByPartition(docClient, tables.clusters, 'institutionId', institutionId))
    .filter((row) => {
      const clusterId = String(row.cluster_id ?? '');
      return String(row.work_order_number ?? '') === workOrderNumber
        || clusterId.startsWith(`NAME#${workOrderNumber}#`);
    });
  const clusterIds = clusterRows
    .map((row) => String(row.cluster_id ?? ''))
    .filter((id) => id.startsWith('CL_'));

  let documents = 0;
  let beneficiaries = 0;
  for (const clusterId of clusterIds) {
    const docs = await queryAllByPartition(docClient, tables.clusterDocuments, 'cluster_id', clusterId);
    const keys = docs.map((row) => String(row.s3_key ?? '')).filter(Boolean).map((Key) => ({ Key }));
    for (let i = 0; i < keys.length; i += 1000) {
      await s3.send(new DeleteObjectsCommand({
        Bucket: tables.documentsBucket,
        Delete: { Objects: keys.slice(i, i + 1000), Quiet: true },
      }));
    }
    documents += await batchDeleteByKeys(
      docClient,
      tables.clusterDocuments,
      docs.map((row) => ({ cluster_id: clusterId, document_id: row.document_id })),
    );
    const people = await queryAllByPartition(docClient, tables.clusterBeneficiaries, 'cluster_id', clusterId);
    beneficiaries += await batchDeleteByKeys(
      docClient,
      tables.clusterBeneficiaries,
      people.map((row) => ({ cluster_id: clusterId, beneficiary_key: row.beneficiary_key })),
    );
  }

  const allocations = await queryAllByPartition(
    docClient,
    tables.clusterAllocations,
    'inst_wo',
    `${institutionId}#${workOrderNumber}`,
  );

  return {
    clusters: await batchDeleteByKeys(
      docClient,
      tables.clusters,
      clusterRows.map((row) => ({ institutionId, cluster_id: row.cluster_id })),
    ),
    clusterAllocations: await batchDeleteByKeys(
      docClient,
      tables.clusterAllocations,
      allocations.map((row) => ({ inst_wo: row.inst_wo, line_key: row.line_key })),
    ),
    clusterDocuments: documents,
    clusterBeneficiaries: beneficiaries,
    clusterSummaries: await batchDeleteByKeys(docClient, tables.clusterSummaries, [{
      institutionId,
      work_order_number: workOrderNumber,
    }]),
  };
}

const ITEMS_TABLE = process.env.STAGE === 'prod' ? process.env.ITEMS_TABLE : process.env.BETA_ITEMS_TABLE;
const BILLS_TABLE = process.env.STAGE === 'prod'
  ? (process.env.WO_BILLS_TABLE || 'tenderflow_wo_bills')
  : (process.env.BETA_WO_BILLS_TABLE || 'beta_tenderflow_wo_bills');

function stockWarehouseField(warehouseId: string): 'bhubaneshwar' | 'bhwanipatna' {
  const n = String(warehouseId ?? '').trim().toLowerCase();
  return n === 'bwp1' || n.includes('bwp') || n.includes('bhawan') || n.includes('bhwanipatna') ? 'bhwanipatna' : 'bhubaneshwar';
}

/** Bills of the work order and their RA number markers. */
async function purgeBills(docClient: DynamoDBDocumentClient, institutionId: string, wo: string): Promise<Record<string, number>> {
  const bills: Record<string, unknown>[] = [];
  for (const prefix of ['BILL_', `SEQ#${wo}#`]) {
    let lastKey: Record<string, unknown> | undefined;
    do {
      const res = await docClient.send(new QueryCommand({
        TableName: BILLS_TABLE,
        KeyConditionExpression: 'institutionId = :i AND begins_with(bill_id, :p)',
        ExpressionAttributeValues: { ':i': institutionId, ':p': prefix },
        ExclusiveStartKey: lastKey,
      }));
      bills.push(...((res.Items ?? []) as Record<string, unknown>[]).filter((row) => (
        prefix === 'BILL_' ? String(row.work_order_number ?? '').trim() === wo : true
      )));
      lastKey = res.LastEvaluatedKey;
    } while (lastKey);
  }
  const removed = await batchDeleteByKeys(docClient, BILLS_TABLE, bills.map((row) => ({ institutionId, bill_id: row.bill_id })));
  return { bills: removed };
}

/**
 * Puts stock back for the issues (added back) and returns (taken back) of the work order,
 * before their rows are deleted. A line that cannot be reversed is skipped and reported.
 */
async function reverseStock(
  docClient: DynamoDBDocumentClient,
  institutionId: string,
  records: { kind: 'issue' | 'return'; id: string; row: Record<string, unknown> }[],
): Promise<NonNullable<PurgeResult['stockReversal']>> {
  const out: NonNullable<PurgeResult['stockReversal']> = { reversed: 0, skipped: [] };
  if (!ITEMS_TABLE) return out;
  for (const { kind, id, row } of records) {
    const status = String(row.status ?? '').trim().toLowerCase();
    if (status === 'draft' || status === 'cancelled' || row.is_draft === true) continue;
    const warehouseId = String(pickCoalesced(row, 'operation_location') ?? row.warehouse_location ?? '').trim();
    const storeId = (await resolveStoreIdForInstitution(institutionId, row).catch(() => undefined))
      ?? (String(row.store_id ?? row.storeId ?? '').trim() || undefined);
    const stockWarehouseId = await resolveStockWarehouseId(institutionId, storeId, warehouseId).catch(() => warehouseId);
    const materials = Array.isArray(row.materials) ? row.materials : [];
    for (const raw of materials) {
      const m = (raw ?? {}) as Record<string, unknown>;
      const itemId = String(m.item_id ?? m.itemId ?? '').trim();
      const qty = Number(kind === 'issue' ? (m.qty_issued ?? m.qtyIssued ?? m.qty) : (m.qty_returned ?? m.qtyReturned ?? m.qty));
      if (!itemId || !Number.isFinite(qty) || qty <= 0) continue;
      if (!warehouseId) { out.skipped.push({ record: id, item_id: itemId, reason: 'no warehouse on the record' }); continue; }
      try {
        const item = (await docClient.send(new GetCommand({ TableName: ITEMS_TABLE, Key: { institutionId, item_id: itemId } }))).Item;
        if (!item) { out.skipped.push({ record: id, item_id: itemId, reason: 'item not found' }); continue; }
        const built = buildStoreStockDeltaUpdate({
          item: item as Record<string, unknown>,
          institutionId,
          itemId,
          warehouseField: stockWarehouseField(stockWarehouseId),
          storeId,
          delta: kind === 'issue' ? qty : -qty,
          now: new Date().toISOString(),
          itemsTable: ITEMS_TABLE,
        });
        await docClient.send(new TransactWriteCommand({ TransactItems: [built.transactItem] }));
        out.reversed += 1;
      } catch (error) {
        out.skipped.push({ record: id, item_id: itemId, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return out;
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

  // Stock first: the issue and return rows are still needed to know what to put back.
  const stockRecords: { kind: 'issue' | 'return'; id: string; row: Record<string, unknown> }[] = [];
  for (const cfg of relatedConfigs) {
    if (cfg.label !== 'stockIssues' && cfg.label !== 'stockReturns') continue;
    const rows = await queryAllByInstitution(docClient, cfg.tableName, institutionId, cfg.workOrderFilter);
    rows.filter((row) => itemMatchesWorkOrder(row, wo)).forEach((row) => {
      stockRecords.push({ kind: cfg.label === 'stockIssues' ? 'issue' : 'return', id: String(row[cfg.sortKey] ?? ''), row });
    });
  }
  // A TATA receipt added stock and is removed with the actions above, so take that stock out too.
  // Issues are reversed first so the quantity to take out is back in the store.
  for (const row of actionRows) {
    if (String(row.action_type ?? '') !== 'tata_receipt') continue;
    stockRecords.push({
      kind: 'return',
      id: String(row.action_id ?? ''),
      row: { ...row, materials: [{ item_id: row.item_id ?? row.itemId, qty_returned: row.adjusted_qty }] },
    });
  }
  stockRecords.sort((a, b) => Number(a.kind === 'return') - Number(b.kind === 'return'));
  const stockReversal = await reverseStock(docClient, institutionId, stockRecords);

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

  Object.assign(deleted, await purgeClustersForWorkOrder(docClient, institutionId, wo, tables));
  Object.assign(deleted, await purgeBills(docClient, institutionId, wo));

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
  return { workOrderNumber: wo, institutionId, workOrderFound, deleted, totalDeleted, stockReversal };
}
