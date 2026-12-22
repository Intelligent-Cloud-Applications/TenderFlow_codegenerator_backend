import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

const QUERY_PAGE_SIZE = 500;
const MAX_QUERY_PAGES = 200;

export type MaterialReconciliationReportRow = {
  material_name: string;
  item_id: string;
  unit: string;
  quantity: number;
  site_name: string;
  work_order: string;
  boq_qty: number;
  total: number;
  total_req: number;
  already_issued: number;
  total_return: number;
  last_activity_at: string;
};

type RowBucket = {
  material_name: string;
  item_id: string;
  unit: string;
  site_name: string;
  work_order: string;
  total_req: number;
  already_issued: number;
  total_return: number;
  last_activity_ms: number;
};

type BuildReportInput = {
  requisitions: Record<string, unknown>[];
  issues: Record<string, unknown>[];
  returns: Record<string, unknown>[];
  boqQtyByWoItem: Map<string, number>;
  boqMetaByWoItem: Map<string, { name: string; unit: string }>;
};

export type BuildReportFilters = {
  search?: string;
  workOrder?: string;
  siteName?: string;
};

function tableNames() {
  const isProd = process.env.STAGE === 'prod';
  return {
    workOrders: (isProd ? process.env.WORK_ORDERS_TABLE : process.env.BETA_WORK_ORDERS_TABLE) ?? '',
    boq: (isProd ? process.env.BOQ_ITEMS_TABLE : process.env.BETA_BOQ_ITEMS_TABLE) ?? '',
    requisitions: (isProd ? process.env.STOCK_REQUISITION_TABLE : process.env.BETA_STOCK_REQUISITION_TABLE) ?? '',
    issues: (isProd ? process.env.STOCK_ISSUE_TABLE : process.env.BETA_STOCK_ISSUE_TABLE) ?? '',
    returns: (isProd ? process.env.STOCK_RETURN_TABLE : process.env.BETA_STOCK_RETURN_TABLE) ?? '',
  };
}

function normalizeText(value: unknown): string {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function toQty(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

function roundQty(value: number): number {
  return Number(value.toFixed(2));
}

function isDraftStatus(status: unknown): boolean {
  return String(status || '').trim().toLowerCase().includes('draft');
}

function readSite(record: Record<string, unknown>): string {
  const site = String(
    record.site_name
    ?? record.siteName
    ?? record.location
    ?? record.requesting_location
    ?? record.requestingLocation
    ?? record.returned_from
    ?? record.returnedFrom
    ?? '',
  ).trim();
  return site || '—';
}

function readWorkOrder(record: Record<string, unknown>): string {
  return String(
    record.linked_work_order
    ?? record.linkedWorkOrder
    ?? record.work_order_number
    ?? record.workOrderNo
    ?? '',
  ).trim();
}

function readClusterId(record: Record<string, unknown>): string {
  return String(record.cluster_id ?? record.clusterId ?? '').trim();
}

function readClusterName(record: Record<string, unknown>): string {
  return String(record.village_name ?? record.village ?? record.cluster_name ?? record.clusterName ?? '').trim();
}

function requisitionKeys(record: Record<string, unknown>): string[] {
  return [record.requisition_id, record.requisition_number, record.requisition_no]
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
}

export function matchesCluster(
  record: Record<string, unknown>,
  clusterId: string | undefined,
  clusterName: string | undefined,
  requisitions: Record<string, unknown>[],
): boolean {
  const id = String(clusterId || '').trim();
  const name = String(clusterName || '').trim().toLowerCase();
  if (!id && !name) return true;
  const rowId = readClusterId(record);
  const rowName = readClusterName(record).toLowerCase();
  if (id && rowId === id) return true;
  if (name && rowName && (rowName === name || rowName.includes(name) || name.includes(rowName))) return true;
  const refs = new Set(requisitionKeys(record));
  if (refs.size === 0) return false;
  return requisitions.some((requisition) => {
    const reqId = readClusterId(requisition);
    const reqName = readClusterName(requisition).toLowerCase();
    const sameCluster = (id && reqId === id) || (name && reqName === name);
    if (!sameCluster) return false;
    return requisitionKeys(requisition).some((key) => refs.has(key));
  });
}

function readMaterialKey(material: Record<string, unknown>): string {
  return String(material.item_id ?? material.itemId ?? material.item_name ?? material.itemName ?? '').trim();
}

function readMaterialName(material: Record<string, unknown>, fallbackKey: string): string {
  return String(
    material.item_name
    ?? material.itemName
    ?? material.description
    ?? material.item_description
    ?? fallbackKey,
  ).trim() || fallbackKey;
}

function readUnit(material: Record<string, unknown>): string {
  return String(material.unit ?? material.item_unit ?? material.uom ?? 'Nos').trim() || 'Nos';
}

function readActivityMs(record: Record<string, unknown>): number {
  const raw = record.updated_at
    ?? record.updatedAt
    ?? record.created_at
    ?? record.createdAt
    ?? record.date
    ?? record.return_date
    ?? record.requisition_date
    ?? '';
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : 0;
}

function boqIdPrefixesForWorkOrder(workOrderNumber: string): string[] {
  const wo = workOrderNumber.trim();
  if (!wo) return [];
  const hyphenated = wo.replace(/\//g, '-');
  const keys = wo === hyphenated ? [wo] : [wo, hyphenated];
  const prefixes = new Set<string>();
  for (const key of keys) {
    prefixes.add(`${key}-`);
    prefixes.add(`BOQ-${key}-`);
  }
  return [...prefixes];
}

export async function queryAllByInstitution(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
): Promise<Record<string, unknown>[]> {
  if (!tableName) return [];
  const collected: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;
  let pages = 0;

  while (pages < MAX_QUERY_PAGES) {
    const res = await docClient.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'institutionId = :inst',
        ExpressionAttributeValues: { ':inst': institutionId },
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

async function queryBoqForWorkOrder(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
  workOrderNumber: string,
): Promise<Record<string, unknown>[]> {
  if (!tableName || !workOrderNumber.trim()) return [];

  for (const prefix of boqIdPrefixesForWorkOrder(workOrderNumber)) {
    const res = await docClient.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'institutionId = :i AND begins_with(boq_id, :woPrefix)',
        ExpressionAttributeValues: {
          ':i': institutionId,
          ':woPrefix': prefix,
        },
      }),
    );
    const items = (res.Items ?? []) as Record<string, unknown>[];
    if (items.length > 0) return items;
  }

  const fallback = await docClient.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: 'institutionId = :i',
      FilterExpression: 'work_order_number = :wo OR woNumber = :wo',
      ExpressionAttributeValues: {
        ':i': institutionId,
        ':wo': workOrderNumber,
      },
    }),
  );
  return (fallback.Items ?? []) as Record<string, unknown>[];
}

export function buildBoqLookupMaps(boqItems: Record<string, unknown>[]): {
  qtyByWoItem: Map<string, number>;
  metaByWoItem: Map<string, { name: string; unit: string }>;
} {
  const qtyByWoItem = new Map<string, number>();
  const metaByWoItem = new Map<string, { name: string; unit: string }>();

  const add = (workOrder: string, itemKey: string, name: string, unit: string, qty: number) => {
    if (!workOrder || !itemKey || qty <= 0) return;
    const mapKey = `${workOrder}|${itemKey}`;
    qtyByWoItem.set(mapKey, (qtyByWoItem.get(mapKey) || 0) + qty);
    if (!metaByWoItem.has(mapKey)) {
      metaByWoItem.set(mapKey, { name, unit });
    }
  };

  for (const boq of boqItems) {
    const workOrder = String(boq.work_order_number ?? boq.workOrderNumber ?? '').trim();
    if (!workOrder) continue;

    const groupDetails = Array.isArray(boq.group_item_details) ? boq.group_item_details : [];
    if (groupDetails.length > 0) {
      // group_item_details qtys are already scaled by BOQ group quantity — do not multiply again
      for (const detailRaw of groupDetails) {
        if (!detailRaw || typeof detailRaw !== 'object') continue;
        const detail = detailRaw as Record<string, unknown>;
        const itemKey = String(detail.item_id || detail.item_description || '').trim();
        if (!itemKey) continue;
        add(
          workOrder,
          itemKey,
          String(detail.item_description || itemKey),
          String(detail.unit || 'Nos'),
          toQty(detail.qty ?? detail.quantity),
        );
      }
      continue;
    }

    const itemKey = String(boq.item_id || boq.item_description || '').trim();
    if (!itemKey) continue;
    add(
      workOrder,
      itemKey,
      String(boq.item_description || itemKey),
      String(boq.unit || 'Nos'),
      toQty(boq.quantity),
    );
  }

  return { qtyByWoItem, metaByWoItem };
}

export async function loadBoqLookupForWorkOrders(
  docClient: DynamoDBDocumentClient,
  institutionId: string,
  workOrders: string[],
): Promise<{
  qtyByWoItem: Map<string, number>;
  metaByWoItem: Map<string, { name: string; unit: string }>;
  rateByWoItem: Map<string, number>;
}> {
  const tables = tableNames();
  const qtyByWoItem = new Map<string, number>();
  const metaByWoItem = new Map<string, { name: string; unit: string }>();
  const rateByWoItem = new Map<string, number>();

  const uniqueWorkOrders = [...new Set(workOrders.map((wo) => wo.trim()).filter(Boolean))];
  const batches = await Promise.all(
    uniqueWorkOrders.map((workOrder) => queryBoqForWorkOrder(docClient, tables.boq, institutionId, workOrder)),
  );

  for (const boqItems of batches) {
    for (const boq of boqItems) {
      const workOrder = String(boq.work_order_number ?? boq.workOrderNumber ?? '').trim();
      if (!workOrder) continue;
      // A group row's rate is for one whole set, never for an item inside it.
      const rate = Array.isArray(boq.group_item_details) && boq.group_item_details.length > 0 ? 0 : toQty(boq.rate);

      const applyRate = (itemKey: string, qty: number, name: string, unit: string) => {
        if (!itemKey) return;
        const mapKey = `${workOrder}|${itemKey}`;
        qtyByWoItem.set(mapKey, (qtyByWoItem.get(mapKey) || 0) + qty);
        if (!metaByWoItem.has(mapKey)) metaByWoItem.set(mapKey, { name, unit });
        if (rate > 0) rateByWoItem.set(mapKey, rate);

        const nameKey = normalizeText(name);
        if (nameKey) {
          const byNameKey = `${workOrder}|${nameKey}`;
          qtyByWoItem.set(byNameKey, (qtyByWoItem.get(byNameKey) || 0) + qty);
          if (!metaByWoItem.has(byNameKey)) metaByWoItem.set(byNameKey, { name, unit });
          if (rate > 0) rateByWoItem.set(byNameKey, rate);
        }
      };

      const groupDetails = Array.isArray(boq.group_item_details) ? boq.group_item_details : [];
      if (groupDetails.length > 0) {
        // group_item_details qtys are already scaled by BOQ group quantity — do not multiply again
        for (const detailRaw of groupDetails) {
          if (!detailRaw || typeof detailRaw !== 'object') continue;
          const detail = detailRaw as Record<string, unknown>;
          const itemKey = String(detail.item_id || detail.item_description || '').trim();
          applyRate(
            itemKey,
            toQty(detail.qty ?? detail.quantity),
            String(detail.item_description || itemKey),
            String(detail.unit || 'Nos'),
          );
        }
        continue;
      }

      const itemKey = String(boq.item_id || boq.item_description || '').trim();
      applyRate(
        itemKey,
        toQty(boq.quantity),
        String(boq.item_description || itemKey),
        String(boq.unit || 'Nos'),
      );
    }
  }

  return { qtyByWoItem, metaByWoItem, rateByWoItem };
}

export function buildMaterialReconciliationReportRows(input: BuildReportInput): MaterialReconciliationReportRow[] {
  const buckets = new Map<string, RowBucket>();

  const upsert = (
    workOrder: string,
    siteName: string,
    itemKey: string,
    materialName: string,
    unit: string,
    activityMs: number,
  ): RowBucket => {
    const key = `${workOrder}|${siteName}|${itemKey}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.last_activity_ms = Math.max(existing.last_activity_ms, activityMs);
      return existing;
    }

    const row: RowBucket = {
      work_order: workOrder,
      site_name: siteName,
      item_id: itemKey,
      material_name: materialName,
      unit,
      total_req: 0,
      already_issued: 0,
      total_return: 0,
      last_activity_ms: activityMs,
    };
    buckets.set(key, row);
    return row;
  };

  input.requisitions.forEach((req) => {
    if (isDraftStatus(req.status)) return;
    const workOrder = readWorkOrder(req);
    if (!workOrder) return;
    const siteName = readSite(req);
    const activityMs = readActivityMs(req);
    const items = Array.isArray(req.items) ? req.items : Array.isArray(req.materials) ? req.materials : [];
    items.forEach((raw) => {
      const material = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const itemKey = readMaterialKey(material);
      if (!itemKey) return;
      const row = upsert(workOrder, siteName, itemKey, readMaterialName(material, itemKey), readUnit(material), activityMs);
      row.total_req += toQty(material.req_qty ?? material.reqQty ?? material.quantity);
    });
  });

  input.issues.forEach((issue) => {
    if (isDraftStatus(issue.status)) return;
    const workOrder = readWorkOrder(issue);
    if (!workOrder) return;
    const siteName = readSite(issue);
    const activityMs = readActivityMs(issue);
    const materials = Array.isArray(issue.materials) ? issue.materials : [];
    materials.forEach((raw) => {
      const material = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const itemKey = readMaterialKey(material);
      if (!itemKey) return;
      const row = upsert(workOrder, siteName, itemKey, readMaterialName(material, itemKey), readUnit(material), activityMs);
      row.already_issued += toQty(material.qty_issued ?? material.qtyIssued ?? material.qty);
    });
  });

  input.returns.forEach((ret) => {
    if (isDraftStatus(ret.status)) return;
    const workOrder = readWorkOrder(ret);
    if (!workOrder) return;
    const siteName = readSite(ret);
    const activityMs = readActivityMs(ret);
    const materials = Array.isArray(ret.materials) ? ret.materials : [];
    materials.forEach((raw) => {
      const material = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const itemKey = readMaterialKey(material);
      if (!itemKey) return;
      const row = upsert(workOrder, siteName, itemKey, readMaterialName(material, itemKey), readUnit(material), activityMs);
      row.total_return += toQty(material.qty_returned ?? material.qtyReturned ?? material.qty);
    });
  });

  const issuedTotals = new Map<string, number>();
  buckets.forEach((row) => {
    const totalKey = `${row.work_order}|${row.item_id}`;
    issuedTotals.set(totalKey, (issuedTotals.get(totalKey) || 0) + row.already_issued);
  });

  return Array.from(buckets.values())
    .map((row) => {
      const boqKey = `${row.work_order}|${row.item_id}`;
      const boqMeta = input.boqMetaByWoItem.get(boqKey);
      const boqQty = input.boqQtyByWoItem.get(boqKey) ?? 0;
      const totalIssued = issuedTotals.get(boqKey) || 0;
      const alreadyIssued = row.already_issued;
      const totalReturn = row.total_return;
      return {
        material_name: row.material_name || boqMeta?.name || row.item_id,
        item_id: row.item_id,
        unit: row.unit || boqMeta?.unit || 'Nos',
        quantity: roundQty(alreadyIssued - totalReturn),
        site_name: row.site_name,
        work_order: row.work_order,
        boq_qty: roundQty(boqQty),
        total: roundQty(totalIssued),
        total_req: roundQty(row.total_req),
        already_issued: roundQty(alreadyIssued),
        total_return: roundQty(totalReturn),
        last_activity_at: row.last_activity_ms > 0
          ? new Date(row.last_activity_ms).toISOString()
          : '',
      };
    })
    .filter((row) => row.work_order)
    .sort((a, b) => {
      const aMs = Date.parse(a.last_activity_at);
      const bMs = Date.parse(b.last_activity_at);
      if (Number.isFinite(bMs) && Number.isFinite(aMs) && bMs !== aMs) {
        return bMs - aMs;
      }
      const wo = a.work_order.localeCompare(b.work_order);
      if (wo !== 0) return wo;
      const site = a.site_name.localeCompare(b.site_name);
      if (site !== 0) return site;
      return a.material_name.localeCompare(b.material_name);
    });
}

export function filterMaterialReconciliationRows(
  rows: MaterialReconciliationReportRow[],
  filters: BuildReportFilters,
): MaterialReconciliationReportRow[] {
  const search = normalizeText(filters.search);
  const workOrder = String(filters.workOrder || '').trim();
  const siteName = String(filters.siteName || '').trim();

  return rows.filter((row) => {
    if (workOrder && row.work_order !== workOrder) return false;
    if (siteName && row.site_name !== siteName) return false;
    if (!search) return true;
    return (
      normalizeText(row.material_name).includes(search)
      || normalizeText(row.item_id).includes(search)
      || normalizeText(row.work_order).includes(search)
      || normalizeText(row.site_name).includes(search)
    );
  });
}

export function summarizeMaterialReconciliationRows(rows: MaterialReconciliationReportRow[]) {
  return rows.reduce(
    (acc, row) => {
      acc.total_req += row.total_req;
      acc.already_issued += row.already_issued;
      acc.total_return += row.total_return;
      return acc;
    },
    { total_req: 0, already_issued: 0, total_return: 0 },
  );
}

export function listMaterialReconciliationFilterOptions(rows: MaterialReconciliationReportRow[]) {
  const workOrders = new Set<string>();
  const sites = new Set<string>();
  rows.forEach((row) => {
    if (row.work_order) workOrders.add(row.work_order);
    if (row.site_name && row.site_name !== '—') sites.add(row.site_name);
  });
  return {
    work_orders: Array.from(workOrders).sort(),
    sites: Array.from(sites).sort(),
  };
}

export { tableNames as materialReconciliationTableNames };

export type SiteReconciliationChallan = {
  challan_id: string;
  challan_no: string;
  /** Site the document belongs to (shown in the combined all-sites view). */
  site_name?: string;
  date: string;
};

export type SiteReconciliationReturn = {
  return_id: string;
  return_no: string;
  site_name?: string;
  date: string;
};

export type SiteReconciliationRequisition = {
  requisition_id: string;
  requisition_no: string;
  site_name?: string;
  date: string;
};

export type SiteReconciliationItemRow = {
  sl_no: number;
  item_id: string;
  material_name: string;
  unit: string;
  /** W/O (BOQ) quantity */
  boq_qty: number;
  req_qty: Record<string, number>;
  challan_qty: Record<string, number>;
  /** Rate each challan issued this item at (weighted when a challan lists it twice). */
  challan_rate?: Record<string, number>;
  return_qty: Record<string, number>;
  total_issue_qty: number;
  total_req: number;
  total_return: number;
  balance_qty: number;
  final_measurement: number;
  /** Dif Qty Site: balance − final measurement when final > 0, else W/O − balance */
  diff_qty: number;
  unit_rate: number;
  total_amount: number;
  remark: string;
  last_activity_at: string;
};

export type SiteReconciliationMeta = {
  site_name: string;
  work_order: string;
  cluster_name: string;
  block_name: string;
  scheme_name: string;
  group_name: string;
  supervisor_name: string;
  latest_return_date: string;
  show_boq_qty: boolean;
};

type SiteMaterialBucket = {
  item_id: string;
  material_name: string;
  unit: string;
  req_qty: Record<string, number>;
  challan_qty: Record<string, number>;
  /** Per challan: sum of qty × rate over its lines that carry a rate, and the qty they cover. */
  challan_value: Record<string, number>;
  challan_rated_qty: Record<string, number>;
  return_qty: Record<string, number>;
  total_issue_qty: number;
  total_req: number;
  total_return: number;
  /** Average of the rates the item was issued at, weighted by quantity. */
  unit_rate: number;
  /** Sum of qty × rate over the issues that carried a rate, and the qty they cover. */
  rate_value: number;
  rate_qty: number;
  remark: string;
  last_activity_ms: number;
};

function readIssueDate(issue: Record<string, unknown>): string {
  return String(
    issue.date
    ?? issue.issue_date
    ?? issue.challan_date
    ?? issue.created_at
    ?? issue.createdAt
    ?? '',
  ).trim();
}

function readReturnDate(ret: Record<string, unknown>): string {
  return String(
    ret.return_date
    ?? ret.returnDate
    ?? ret.date
    ?? ret.created_at
    ?? ret.createdAt
    ?? '',
  ).trim();
}

function readChallanId(issue: Record<string, unknown>): string {
  return String(issue.challan_id ?? issue.challanId ?? issue.issue_id ?? issue.issueId ?? '').trim();
}

function readChallanNo(issue: Record<string, unknown>): string {
  const challanId = readChallanId(issue);
  const explicit = String(issue.challan_no ?? issue.challanNo ?? '').trim();
  if (explicit) return explicit;
  if (!challanId) return '';
  const parts = challanId.split(/[/-]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : challanId;
}

function readReturnId(ret: Record<string, unknown>): string {
  return String(ret.return_id ?? ret.returnId ?? ret.id ?? '').trim();
}

function readReturnNo(ret: Record<string, unknown>): string {
  const returnId = readReturnId(ret);
  const explicit = String(ret.return_no ?? ret.returnNo ?? '').trim();
  if (explicit) return explicit;
  if (!returnId) return '';
  const parts = returnId.split(/[/-]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : returnId;
}

function readRequisitionId(req: Record<string, unknown>): string {
  return String(req.requisition_id ?? req.requisitionId ?? req.id ?? '').trim();
}

function readRequisitionNo(req: Record<string, unknown>): string {
  const requisitionId = readRequisitionId(req);
  const explicit = String(
    req.requisition_number
    ?? req.requisitionNumber
    ?? req.requisition_no
    ?? req.requisitionNo
    ?? '',
  ).trim();
  if (explicit) return explicit;
  if (!requisitionId) return '';
  const parts = requisitionId.split(/[/-]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : requisitionId;
}

function readRequisitionDate(req: Record<string, unknown>): string {
  return String(
    req.requisition_date
    ?? req.requisitionDate
    ?? req.date
    ?? req.created_at
    ?? req.createdAt
    ?? '',
  ).trim();
}

function matchesSite(record: Record<string, unknown>, siteName: string): boolean {
  return normalizeText(readSite(record)) === normalizeText(siteName);
}

/** Filter value that selects records saved without a work order (manual issues / returns). */
export const NO_WORK_ORDER = 'NO_WORK_ORDER';

function matchesWorkOrder(record: Record<string, unknown>, workOrder?: string): boolean {
  if (!workOrder) return true;
  if (workOrder === NO_WORK_ORDER) return !readWorkOrder(record);
  return readWorkOrder(record) === workOrder;
}

function readGroupName(record: Record<string, unknown>): string {
  return String(record.group_name ?? record.groupName ?? '').trim();
}

function readGroupWorkOrderNo(record: Record<string, unknown>): string {
  return String(
    record.group_work_order_no
    ?? record.groupWorkOrderNo
    ?? record.group_work_order_number
    ?? record.groupWorkOrderNumber
    ?? '',
  ).trim();
}

function matchesGroupName(record: Record<string, unknown>, groupName?: string): boolean {
  if (!groupName) return true;
  return normalizeText(readGroupName(record)) === normalizeText(groupName);
}

function matchesGroupWorkOrderNo(record: Record<string, unknown>, groupWorkOrderNo?: string): boolean {
  if (!groupWorkOrderNo) return true;
  return normalizeText(readGroupWorkOrderNo(record)) === normalizeText(groupWorkOrderNo);
}

function isCancelledStatus(status: unknown): boolean {
  const value = String(status || '').trim().toLowerCase();
  return value.includes('cancel');
}

function isReturnedStatus(status: unknown): boolean {
  return String(status || '').trim().toLowerCase() === 'returned';
}

function normalizeCalendarDateKey(date: string): string {
  const raw = String(date || '').trim();
  if (!raw) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return '';
  return new Date(parsed).toISOString().slice(0, 10);
}

/** Group return columns by calendar date (same layout as challan-by-date). */
function readReturnColumnKey(ret: Record<string, unknown>): string {
  // One column per return, like challans, so two returns on the same day do not merge into one.
  const returnId = readReturnId(ret);
  if (returnId) return returnId;
  return normalizeCalendarDateKey(readReturnDate(ret));
}

function resolveBoqQty(
  workOrder: string,
  itemId: string,
  materialName: string,
  qtyByWoItem: Map<string, number>,
): number {
  if (!workOrder) return 0;
  const idKey = `${workOrder}|${itemId}`;
  const byId = qtyByWoItem.get(idKey);
  if (byId && byId > 0) return byId;
  const nameKey = `${workOrder}|${normalizeText(materialName)}`;
  return qtyByWoItem.get(nameKey) ?? 0;
}

function isUuidLikeItemKey(value: string): boolean {
  return /^[0-9a-f-]{20,}$/i.test(value);
}

/** One row per material — merge UUID id keys with description/name-only keys. */
function resolveSiteBucketKey(
  buckets: Map<string, SiteMaterialBucket>,
  itemKey: string,
  materialName: string,
): string {
  const trimmedKey = String(itemKey || '').trim();
  const nameNorm = normalizeText(materialName || trimmedKey);
  if (!trimmedKey && !nameNorm) return trimmedKey;

  if (isUuidLikeItemKey(trimmedKey)) {
    for (const [existingKey] of buckets) {
      if (existingKey === trimmedKey) return trimmedKey;
    }
    for (const [existingKey, bucket] of buckets) {
      const existingNameNorm = normalizeText(bucket.material_name || existingKey);
      if (existingNameNorm === nameNorm || normalizeText(existingKey) === nameNorm) {
        return trimmedKey;
      }
    }
    return trimmedKey;
  }

  for (const [existingKey, bucket] of buckets) {
    if (!isUuidLikeItemKey(existingKey)) continue;
    if (normalizeText(bucket.material_name) === nameNorm) return existingKey;
  }

  for (const [existingKey, bucket] of buckets) {
    const existingNameNorm = normalizeText(bucket.material_name || existingKey);
    if (existingNameNorm === nameNorm) return existingKey;
    if (normalizeText(existingKey) === nameNorm) return existingKey;
  }

  return trimmedKey;
}

function mergeSiteMaterialBucket(target: SiteMaterialBucket, source: SiteMaterialBucket): void {
  target.last_activity_ms = Math.max(target.last_activity_ms, source.last_activity_ms);
  if (!target.material_name && source.material_name) target.material_name = source.material_name;
  if (target.unit === 'Nos' && source.unit) target.unit = source.unit;
  target.total_req += source.total_req;
  target.total_issue_qty += source.total_issue_qty;
  target.total_return += source.total_return;
  for (const [key, qty] of Object.entries(source.req_qty)) {
    target.req_qty[key] = (target.req_qty[key] || 0) + qty;
  }
  for (const [key, qty] of Object.entries(source.challan_qty)) {
    target.challan_qty[key] = (target.challan_qty[key] || 0) + qty;
  }
  for (const [key, v] of Object.entries(source.challan_value)) target.challan_value[key] = (target.challan_value[key] || 0) + v;
  for (const [key, v] of Object.entries(source.challan_rated_qty)) target.challan_rated_qty[key] = (target.challan_rated_qty[key] || 0) + v;
  for (const [key, qty] of Object.entries(source.return_qty)) {
    target.return_qty[key] = (target.return_qty[key] || 0) + qty;
  }
  target.rate_value += source.rate_value;
  target.rate_qty += source.rate_qty;
  if (target.rate_qty > 0) target.unit_rate = target.rate_value / target.rate_qty;
  else if (target.unit_rate <= 0 && source.unit_rate > 0) target.unit_rate = source.unit_rate;
  if (!target.remark && source.remark) target.remark = source.remark;
}

function consolidateSiteMaterialBuckets(buckets: Map<string, SiteMaterialBucket>): Map<string, SiteMaterialBucket> {
  const merged = new Map<string, SiteMaterialBucket>();
  const canonicalByName = new Map<string, string>();

  for (const [key, bucket] of buckets) {
    const nameNorm = normalizeText(bucket.material_name || key);
    let canonicalKey = key;

    if (isUuidLikeItemKey(key)) {
      const existingCanonical = canonicalByName.get(nameNorm);
      if (existingCanonical && merged.has(existingCanonical)) {
        if (!isUuidLikeItemKey(existingCanonical)) {
          const legacy = merged.get(existingCanonical)!;
          merged.delete(existingCanonical);
          const promoted: SiteMaterialBucket = { ...legacy, item_id: key };
          merged.set(key, promoted);
          mergeSiteMaterialBucket(promoted, bucket);
          canonicalByName.set(nameNorm, key);
          continue;
        }
        canonicalKey = existingCanonical;
      } else {
        canonicalByName.set(nameNorm, key);
      }
    } else if (canonicalByName.has(nameNorm)) {
      canonicalKey = canonicalByName.get(nameNorm)!;
    } else {
      canonicalByName.set(nameNorm, key);
    }

    const existing = merged.get(canonicalKey);
    if (!existing) {
      merged.set(canonicalKey, {
        ...bucket,
        item_id: isUuidLikeItemKey(canonicalKey) ? canonicalKey : bucket.item_id,
      });
      continue;
    }
    mergeSiteMaterialBucket(existing, bucket);
    if (isUuidLikeItemKey(canonicalKey)) existing.item_id = canonicalKey;
  }

  return merged;
}

/** Last-pass merge so one material name never renders as two rows. */
function dedupeSiteReconciliationItems(items: SiteReconciliationItemRow[]): SiteReconciliationItemRow[] {
  const merged = new Map<string, SiteReconciliationItemRow>();

  for (const row of items) {
    const nameKey = normalizeText(row.material_name || row.item_id);
    if (!nameKey) continue;

    const existing = merged.get(nameKey);
    if (!existing) {
      merged.set(nameKey, {
        ...row,
        req_qty: { ...(row.req_qty ?? {}) },
        challan_qty: { ...(row.challan_qty ?? {}) },
        return_qty: { ...(row.return_qty ?? {}) },
      });
      continue;
    }

    // Two rows of one material: keep the average rate weighted by what each issued.
    const issuedBefore = existing.total_issue_qty;
    const mergedRate = existing.unit_rate > 0 && row.unit_rate > 0 && issuedBefore + row.total_issue_qty > 0
      ? (existing.unit_rate * issuedBefore + row.unit_rate * row.total_issue_qty) / (issuedBefore + row.total_issue_qty)
      : 0;
    existing.total_req = roundQty(existing.total_req + row.total_req);
    existing.total_issue_qty = roundQty(existing.total_issue_qty + row.total_issue_qty);
    existing.total_return = roundQty(existing.total_return + row.total_return);
    existing.balance_qty = roundQty(existing.total_issue_qty - existing.total_return);
    existing.boq_qty = roundQty(Math.max(existing.boq_qty, row.boq_qty));
    existing.final_measurement = roundQty(Math.max(existing.final_measurement, row.final_measurement));
    existing.unit_rate = mergedRate > 0 ? roundQty(mergedRate) : (existing.unit_rate > 0 ? existing.unit_rate : row.unit_rate);
    existing.total_amount = roundQty(existing.balance_qty * existing.unit_rate);
    existing.diff_qty = existing.final_measurement > 0
      ? roundQty(existing.balance_qty - existing.final_measurement)
      : (existing.boq_qty > 0
        ? roundQty(existing.boq_qty - existing.balance_qty)
        : 0);
    if (!existing.remark && row.remark) existing.remark = row.remark;

    for (const [key, qty] of Object.entries(row.req_qty ?? {})) {
      existing.req_qty[key] = roundQty((existing.req_qty[key] || 0) + qty);
    }
    for (const [key, rate] of Object.entries(row.challan_rate ?? {})) {
      const have = existing.challan_qty[key] || 0;
      const add = row.challan_qty?.[key] || 0;
      const prev = existing.challan_rate?.[key];
      existing.challan_rate = existing.challan_rate ?? {};
      existing.challan_rate[key] = prev && have + add > 0 ? roundQty((prev * have + rate * add) / (have + add)) : rate;
    }
    for (const [key, qty] of Object.entries(row.challan_qty ?? {})) {
      existing.challan_qty[key] = roundQty((existing.challan_qty[key] || 0) + qty);
    }
    for (const [key, qty] of Object.entries(row.return_qty ?? {})) {
      existing.return_qty[key] = roundQty((existing.return_qty[key] || 0) + qty);
    }

    const existingMs = Date.parse(existing.last_activity_at);
    const rowMs = Date.parse(row.last_activity_at);
    if (Number.isFinite(rowMs) && (!Number.isFinite(existingMs) || rowMs > existingMs)) {
      existing.last_activity_at = row.last_activity_at;
    }
    if (isUuidLikeItemKey(row.item_id) && !isUuidLikeItemKey(existing.item_id)) {
      existing.item_id = row.item_id;
    }
    if (!existing.material_name && row.material_name) existing.material_name = row.material_name;
  }

  return Array.from(merged.values());
}

function dedupeSiteNames(sites: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const site of sites) {
    const trimmed = String(site || '').trim();
    if (!trimmed || trimmed === '—') continue;
    const key = normalizeText(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(trimmed);
  }
  return unique.sort((a, b) => a.localeCompare(b));
}

export function buildSiteReconciliationReport(input: {
  siteName: string;
  workOrder?: string;
  clusterId?: string;
  clusterName?: string;
  groupName?: string;
  groupWorkOrderNo?: string;
  requisitions: Record<string, unknown>[];
  issues: Record<string, unknown>[];
  returns: Record<string, unknown>[];
  boqQtyByWoItem: Map<string, number>;
  boqMetaByWoItem: Map<string, { name: string; unit: string }>;
  boqRateByWoItem: Map<string, number>;
  search?: string;
}): {
  meta: SiteReconciliationMeta;
  requisitions: SiteReconciliationRequisition[];
  challans: SiteReconciliationChallan[];
  returns: SiteReconciliationReturn[];
  items: SiteReconciliationItemRow[];
} {
  const siteName = String(input.siteName || '').trim();
  const workOrderFilter = String(input.workOrder || '').trim();
  const groupNameFilter = String(input.groupName || '').trim();
  const groupWorkOrderFilter = String(input.groupWorkOrderNo || '').trim();
  const clusterId = String(input.clusterId || '').trim() || undefined;
  const clusterName = String(input.clusterName || '').trim() || undefined;
  const search = normalizeText(input.search);

  const scopedIssues = input.issues.filter((issue) => {
    if (isDraftStatus(issue.status) || isCancelledStatus(issue.status)) return false;
    if (siteName && !matchesSite(issue, siteName)) return false;
    if (!matchesWorkOrder(issue, workOrderFilter || undefined)) return false;
    if (!matchesCluster(issue, clusterId, clusterName, input.requisitions)) return false;
    if (!matchesGroupName(issue, groupNameFilter || undefined)) return false;
    if (!matchesGroupWorkOrderNo(issue, groupWorkOrderFilter || undefined)) return false;
    return true;
  });

  const scopedReturns = input.returns.filter((ret) => {
    if (isDraftStatus(ret.status) || isCancelledStatus(ret.status)) return false;
    if (siteName && !matchesSite(ret, siteName)) return false;
    if (!matchesWorkOrder(ret, workOrderFilter || undefined)) return false;
    if (!matchesCluster(ret, clusterId, clusterName, input.requisitions)) return false;
    if (!matchesGroupName(ret, groupNameFilter || undefined)) return false;
    if (!matchesGroupWorkOrderNo(ret, groupWorkOrderFilter || undefined)) return false;
    return true;
  });

  const scopedRequisitions = input.requisitions.filter((req) => {
    if (isDraftStatus(req.status) || isCancelledStatus(req.status)) return false;
    if (siteName && !matchesSite(req, siteName)) return false;
    if (!matchesWorkOrder(req, workOrderFilter || undefined)) return false;
    if (!matchesCluster(req, clusterId, clusterName, input.requisitions)) return false;
    if (!matchesGroupName(req, groupNameFilter || undefined)) return false;
    if (!matchesGroupWorkOrderNo(req, groupWorkOrderFilter || undefined)) return false;
    return true;
  });

  const workOrderCounts = new Map<string, number>();
  for (const row of [...scopedIssues, ...scopedReturns, ...scopedRequisitions]) {
    const wo = readWorkOrder(row);
    if (!wo) continue;
    workOrderCounts.set(wo, (workOrderCounts.get(wo) || 0) + 1);
  }
  const resolvedWorkOrder = workOrderFilter === NO_WORK_ORDER ? '' : workOrderFilter
    || [...workOrderCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
    || '';

  const challanMap = new Map<string, SiteReconciliationChallan>();
  scopedIssues.forEach((issue) => {
    const challanId = readChallanId(issue);
    if (!challanId) return;
    const existing = challanMap.get(challanId);
    const date = readIssueDate(issue);
    if (!existing) {
      challanMap.set(challanId, {
        challan_id: challanId,
        challan_no: readChallanNo(issue),
        site_name: readSite(issue),
        date,
      });
      return;
    }
    if (date && (!existing.date || Date.parse(date) < Date.parse(existing.date))) {
      existing.date = date;
    }
  });

  const challans = Array.from(challanMap.values()).sort((a, b) => {
    const aMs = Date.parse(a.date);
    const bMs = Date.parse(b.date);
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
    return a.challan_no.localeCompare(b.challan_no);
  });

  const returnMap = new Map<string, SiteReconciliationReturn>();
  scopedReturns.forEach((ret) => {
    if (!isReturnedStatus(ret.status)) return;
    const columnKey = readReturnColumnKey(ret);
    if (!columnKey) return;
    const returnNo = readReturnNo(ret);
    const date = normalizeCalendarDateKey(readReturnDate(ret)) || readReturnDate(ret);
    const existing = returnMap.get(columnKey);
    if (!existing) {
      returnMap.set(columnKey, {
        return_id: columnKey,
        return_no: returnNo,
        site_name: readSite(ret),
        date,
      });
      return;
    }
    if (returnNo && (!existing.return_no || returnNo.localeCompare(existing.return_no) < 0)) {
      existing.return_no = returnNo;
    }
  });

  const returns = Array.from(returnMap.values()).sort((a, b) => {
    const aMs = Date.parse(a.date);
    const bMs = Date.parse(b.date);
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
    return a.return_no.localeCompare(b.return_no);
  });

  const buckets = new Map<string, SiteMaterialBucket>();
  const upsertBucket = (
    itemKey: string,
    materialName: string,
    unit: string,
    activityMs: number,
  ): SiteMaterialBucket => {
    const canonicalKey = resolveSiteBucketKey(buckets, itemKey, materialName);
    const existing = buckets.get(canonicalKey);
    if (existing) {
      existing.last_activity_ms = Math.max(existing.last_activity_ms, activityMs);
      if (!existing.material_name && materialName) existing.material_name = materialName;
      if (existing.unit === 'Nos' && unit) existing.unit = unit;
      if (isUuidLikeItemKey(canonicalKey)) existing.item_id = canonicalKey;
      return existing;
    }
    const bucket: SiteMaterialBucket = {
      item_id: isUuidLikeItemKey(canonicalKey) ? canonicalKey : itemKey,
      material_name: materialName,
      unit,
      req_qty: {},
      challan_qty: {},
      challan_value: {},
      challan_rated_qty: {},
      return_qty: {},
      total_issue_qty: 0,
      total_req: 0,
      total_return: 0,
      unit_rate: 0,
      rate_value: 0,
      rate_qty: 0,
      remark: '',
      last_activity_ms: activityMs,
    };
    buckets.set(canonicalKey, bucket);
    return bucket;
  };

  let blockName = '';
  let schemeName = '';
  let groupName = '';
  let supervisorName = '';
  let latestReturnMs = 0;
  let latestReturnDate = '';

  scopedIssues.forEach((issue) => {
    blockName = blockName || String(issue.block_name ?? issue.blockName ?? '').trim();
    schemeName = schemeName || String(issue.scheme_name ?? issue.schemeName ?? '').trim();
    groupName = groupName || String(issue.group_name ?? issue.groupName ?? '').trim();
    supervisorName = supervisorName || String(issue.supervisor_name ?? issue.supervisorName ?? '').trim();

    const challanId = readChallanId(issue);
    const activityMs = readActivityMs(issue);
    const materials = Array.isArray(issue.materials) ? issue.materials : [];
    materials.forEach((raw) => {
      const material = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const itemKey = readMaterialKey(material);
      if (!itemKey) return;
      const bucket = upsertBucket(
        itemKey,
        readMaterialName(material, itemKey),
        readUnit(material),
        activityMs,
      );
      const qty = toQty(material.qty_issued ?? material.qtyIssued ?? material.qty);
      if (challanId) {
        bucket.challan_qty[challanId] = (bucket.challan_qty[challanId] || 0) + qty;
        const lineRate = toQty(material.rate);
        if (lineRate > 0 && qty > 0) {
          bucket.challan_value[challanId] = (bucket.challan_value[challanId] || 0) + qty * lineRate;
          bucket.challan_rated_qty[challanId] = (bucket.challan_rated_qty[challanId] || 0) + qty;
        }
      }
      bucket.total_issue_qty += qty;
      // Priced at the average of the rates it was issued at, weighted by quantity.
      const rate = toQty(material.rate);
      if (rate > 0 && qty > 0) {
        bucket.rate_value += qty * rate;
        bucket.rate_qty += qty;
        bucket.unit_rate = bucket.rate_value / bucket.rate_qty;
      }
      const remark = String(material.remarks ?? material.remark ?? '').trim();
      if (remark) bucket.remark = remark;
    });
  });

  scopedReturns.forEach((ret) => {
    if (!isReturnedStatus(ret.status)) return;
    const columnKey = readReturnColumnKey(ret);
    const returnDate = readReturnDate(ret);
    const returnMs = Date.parse(returnDate);
    if (Number.isFinite(returnMs) && returnMs >= latestReturnMs) {
      latestReturnMs = returnMs;
      latestReturnDate = returnDate;
    }
    const activityMs = readActivityMs(ret);
    const materials = Array.isArray(ret.materials) ? ret.materials : [];
    materials.forEach((raw) => {
      const material = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const itemKey = readMaterialKey(material);
      if (!itemKey) return;
      const bucket = upsertBucket(
        itemKey,
        readMaterialName(material, itemKey),
        readUnit(material),
        activityMs,
      );
      const qty = toQty(material.qty_returned ?? material.qtyReturned ?? material.qty);
      if (columnKey) {
        bucket.return_qty[columnKey] = (bucket.return_qty[columnKey] || 0) + qty;
      }
      bucket.total_return += qty;
    });
  });

  const requisitionMap = new Map<string, SiteReconciliationRequisition>();
  scopedRequisitions.forEach((req) => {
    const requisitionId = readRequisitionId(req);
    if (!requisitionId) return;
    const date = readRequisitionDate(req);
    const existing = requisitionMap.get(requisitionId);
    if (!existing) {
      requisitionMap.set(requisitionId, {
        requisition_id: requisitionId,
        requisition_no: readRequisitionNo(req),
        site_name: readSite(req),
        date,
      });
      return;
    }
    if (date && (!existing.date || Date.parse(date) < Date.parse(existing.date))) {
      existing.date = date;
    }
  });

  const requisitions = Array.from(requisitionMap.values()).sort((a, b) => {
    const aMs = Date.parse(a.date);
    const bMs = Date.parse(b.date);
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
    return a.requisition_no.localeCompare(b.requisition_no);
  });

  scopedRequisitions.forEach((req) => {
    const requisitionId = readRequisitionId(req);
    const activityMs = readActivityMs(req);
    const items = Array.isArray(req.items) ? req.items : Array.isArray(req.materials) ? req.materials : [];
    items.forEach((raw) => {
      const material = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const itemKey = readMaterialKey(material);
      if (!itemKey) return;
      const bucket = upsertBucket(
        itemKey,
        readMaterialName(material, itemKey),
        readUnit(material),
        activityMs,
      );
      const qty = toQty(material.req_qty ?? material.reqQty ?? material.quantity);
      // Not issued yet: price the line at the item rate saved on the requisition.
      if (bucket.unit_rate <= 0) bucket.unit_rate = toQty(material.rate);
      if (requisitionId) {
        bucket.req_qty[requisitionId] = (bucket.req_qty[requisitionId] || 0) + qty;
      }
      bucket.total_req += qty;
    });
  });

  if (workOrderFilter) {
    for (const [mapKey, qty] of input.boqQtyByWoItem.entries()) {
      if (qty <= 0 || !mapKey.startsWith(`${workOrderFilter}|`)) continue;
      const itemKey = mapKey.slice(workOrderFilter.length + 1);
      const meta = input.boqMetaByWoItem.get(mapKey);
      if (!meta || !itemKey) continue;

      // Name-alias keys exist only for resolveBoqQty lookup — never create table rows from them.
      if (!isUuidLikeItemKey(itemKey) && normalizeText(meta.name) === normalizeText(itemKey)) {
        continue;
      }

      upsertBucket(itemKey, meta.name, meta.unit, 0);
    }
  }

  const consolidatedBuckets = consolidateSiteMaterialBuckets(buckets);

  const boqWorkOrder = workOrderFilter || resolvedWorkOrder;

  const items = Array.from(consolidatedBuckets.values())
    .map((bucket) => {
      const boqMeta = boqWorkOrder
        ? input.boqMetaByWoItem.get(`${boqWorkOrder}|${bucket.item_id}`)
          ?? input.boqMetaByWoItem.get(`${boqWorkOrder}|${normalizeText(bucket.material_name)}`)
        : undefined;
      const boqQty = workOrderFilter
        ? resolveBoqQty(boqWorkOrder, bucket.item_id, bucket.material_name, input.boqQtyByWoItem)
        : 0;
      const boqRate = boqWorkOrder
        ? (input.boqRateByWoItem.get(`${boqWorkOrder}|${bucket.item_id}`)
          ?? input.boqRateByWoItem.get(`${boqWorkOrder}|${normalizeText(bucket.material_name)}`)
          ?? 0)
        : 0;
      const unitRate = bucket.unit_rate > 0 ? bucket.unit_rate : boqRate;
      const balanceQty = roundQty(bucket.total_issue_qty - bucket.total_return);
      const finalMeasurement = 0;
      const diffQty = finalMeasurement > 0
        ? roundQty(balanceQty - finalMeasurement)
        : (boqQty > 0 ? roundQty(boqQty - balanceQty) : 0);

      return {
        sl_no: 0,
        item_id: bucket.item_id,
        material_name: bucket.material_name || boqMeta?.name || bucket.item_id,
        unit: bucket.unit || boqMeta?.unit || 'Nos',
        boq_qty: roundQty(boqQty),
        req_qty: Object.fromEntries(
          Object.entries(bucket.req_qty).map(([key, qty]) => [key, roundQty(qty)]),
        ),
        challan_qty: Object.fromEntries(
          Object.entries(bucket.challan_qty).map(([key, qty]) => [key, roundQty(qty)]),
        ),
        challan_rate: Object.fromEntries(
          Object.entries(bucket.challan_value)
            .filter(([key]) => (bucket.challan_rated_qty[key] || 0) > 0)
            .map(([key, value]) => [key, roundQty(value / bucket.challan_rated_qty[key])]),
        ),
        return_qty: Object.fromEntries(
          Object.entries(bucket.return_qty).map(([key, qty]) => [key, roundQty(qty)]),
        ),
        total_issue_qty: roundQty(bucket.total_issue_qty),
        total_req: roundQty(bucket.total_req),
        total_return: roundQty(bucket.total_return),
        balance_qty: balanceQty,
        final_measurement: finalMeasurement,
        diff_qty: diffQty,
        unit_rate: roundQty(unitRate),
        total_amount: roundQty(balanceQty * unitRate),
        remark: bucket.remark,
        last_activity_at: bucket.last_activity_ms > 0
          ? new Date(bucket.last_activity_ms).toISOString()
          : '',
      };
    })
    .filter((row) => {
      if (!search) return true;
      return (
        normalizeText(row.material_name).includes(search)
        || normalizeText(row.item_id).includes(search)
      );
    })
    .sort((a, b) => {
      const aMs = Date.parse(a.last_activity_at);
      const bMs = Date.parse(b.last_activity_at);
      if (Number.isFinite(bMs) && Number.isFinite(aMs) && bMs !== aMs) return bMs - aMs;
      return a.material_name.localeCompare(b.material_name);
    });

  const dedupedItems = dedupeSiteReconciliationItems(items).map((row, index) => ({
    ...row,
    sl_no: index + 1,
  }));

  const activeReturnKeys = new Set<string>();
  const activeReqKeys = new Set<string>();
  for (const row of dedupedItems) {
    for (const [key, qty] of Object.entries(row.return_qty)) {
      if (qty > 0) activeReturnKeys.add(key);
    }
    for (const [key, qty] of Object.entries(row.req_qty)) {
      if (qty > 0) activeReqKeys.add(key);
    }
  }
  const activeReturns = returns.filter((ret) => activeReturnKeys.has(ret.return_id));
  const activeRequisitions = requisitions.filter((req) => activeReqKeys.has(req.requisition_id));

  return {
    meta: {
      site_name: siteName || 'All sites',
      work_order: resolvedWorkOrder,
      cluster_name: clusterName || '',
      // Block and supervisor differ by site, so they are left blank for the combined view.
      block_name: siteName ? blockName : '',
      scheme_name: schemeName,
      group_name: groupName,
      supervisor_name: siteName ? supervisorName : '',
      latest_return_date: latestReturnDate,
      show_boq_qty: Boolean(workOrderFilter),
    },
    requisitions: activeRequisitions,
    challans,
    returns: activeReturns,
    items: dedupedItems,
  };
}

export function listSitesFromRecords(
  requisitions: Record<string, unknown>[],
  issues: Record<string, unknown>[],
  returns: Record<string, unknown>[],
): string[] {
  const sites = new Set<string>();
  for (const row of [...requisitions, ...issues, ...returns]) {
    const site = readSite(row);
    if (site && site !== '—') sites.add(site);
  }
  return dedupeSiteNames(Array.from(sites));
}

export function listWorkOrdersForSite(
  siteName: string,
  requisitions: Record<string, unknown>[],
  issues: Record<string, unknown>[],
  returns: Record<string, unknown>[],
): string[] {
  const workOrders = new Set<string>();
  for (const row of [...requisitions, ...issues, ...returns]) {
    if (!matchesSite(row, siteName)) continue;
    const wo = readWorkOrder(row);
    if (wo) workOrders.add(wo);
  }
  return Array.from(workOrders).sort();
}

export function listWorkOrdersFromRecords(
  requisitions: Record<string, unknown>[],
  issues: Record<string, unknown>[],
  returns: Record<string, unknown>[],
): string[] {
  const workOrders = new Set<string>();
  let hasWithout = false;
  for (const row of [...requisitions, ...issues, ...returns]) {
    if (isDraftStatus(row.status) || isCancelledStatus(row.status)) continue;
    const wo = readWorkOrder(row);
    if (wo) workOrders.add(wo);
    else hasWithout = true;
  }
  const list = Array.from(workOrders).sort();
  return hasWithout ? [NO_WORK_ORDER, ...list] : list;
}

export function listSitesForWorkOrder(
  workOrder: string,
  requisitions: Record<string, unknown>[],
  issues: Record<string, unknown>[],
  returns: Record<string, unknown>[],
): string[] {
  const sites = new Set<string>();
  for (const row of [...requisitions, ...issues, ...returns]) {
    if (!matchesWorkOrder(row, workOrder)) continue;
    const site = readSite(row);
    if (site && site !== '—') sites.add(site);
  }
  return dedupeSiteNames(Array.from(sites));
}

export function listGroupFiltersForWorkOrderSite(
  workOrder: string,
  siteName: string,
  requisitions: Record<string, unknown>[],
  issues: Record<string, unknown>[],
  returns: Record<string, unknown>[],
): { group_names: string[]; group_work_order_nos: string[] } {
  const groupNames = new Set<string>();
  const groupWorkOrderNos = new Set<string>();

  for (const row of [...requisitions, ...issues, ...returns]) {
    if (isDraftStatus(row.status) || isCancelledStatus(row.status)) continue;
    if (!matchesWorkOrder(row, workOrder)) continue;
    if (siteName && !matchesSite(row, siteName)) continue;

    const groupName = readGroupName(row);
    if (groupName && groupName !== '—') groupNames.add(groupName);

    const groupWo = readGroupWorkOrderNo(row);
    if (groupWo && groupWo !== '—') groupWorkOrderNos.add(groupWo);
  }

  return {
    group_names: Array.from(groupNames).sort((a, b) => a.localeCompare(b)),
    group_work_order_nos: Array.from(groupWorkOrderNos).sort((a, b) => a.localeCompare(b)),
  };
}

export type SiteReconciliationSummary = {
  site_name: string;
  block_name: string;
  scheme_name: string;
  supervisor_name: string;
  item_count: number;
  requisition_count: number;
  challan_count: number;
  return_count: number;
  total_amount: number;
};

export type WorkOrderReconciliationSummary = {
  work_order: string;
  sites: SiteReconciliationSummary[];
};

export type ReconciliationRecords = {
  requisitions: Record<string, unknown>[];
  issues: Record<string, unknown>[];
  returns: Record<string, unknown>[];
};

export type WorkOrderMeta = {
  department: string;
  division: string;
  scheme: string;
};

export type WorkOrderSummaryFilters = {
  search?: string;
  department?: string;
  division?: string;
  workOrder?: string;
  /** YYYY-MM-DD, inclusive. Only records dated inside the range are counted. */
  fromDate?: string;
  toDate?: string;
};

export type MatchedWorkOrder = {
  work_order: string;
  site_names: string[];
  records: ReconciliationRecords;
};

function groupByWorkOrder(rows: Record<string, unknown>[]): Map<string, Record<string, unknown>[]> {
  const grouped = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const workOrder = readWorkOrder(row);
    if (!workOrder) continue;
    const bucket = grouped.get(workOrder);
    if (bucket) bucket.push(row);
    else grouped.set(workOrder, [row]);
  }
  return grouped;
}

function filterByDate(
  rows: Record<string, unknown>[],
  readDate: (row: Record<string, unknown>) => string,
  fromDate?: string,
  toDate?: string,
): Record<string, unknown>[] {
  if (!fromDate && !toDate) return rows;
  return rows.filter((row) => {
    const date = normalizeCalendarDateKey(readDate(row));
    if (!date) return false;
    return (!fromDate || date >= fromDate) && (!toDate || date <= toDate);
  });
}

function sitesMatchingSearch(siteNames: string[], rows: Record<string, unknown>[], search: string): string[] {
  const matched = new Set<string>();
  for (const row of rows) {
    const text = [
      readSite(row),
      row.block_name ?? row.blockName,
      row.supervisor_name ?? row.supervisorName,
    ];
    if (text.some((value) => normalizeText(value).includes(search))) {
      matched.add(normalizeText(readSite(row)));
    }
  }
  return siteNames.filter((name) => matched.has(normalizeText(name)));
}

/** Applies the list filters without doing any per-site totalling, so paging stays cheap. */
export function matchReconciliationWorkOrders(
  records: ReconciliationRecords,
  metaByWorkOrder: Map<string, WorkOrderMeta>,
  filters: WorkOrderSummaryFilters,
): MatchedWorkOrder[] {
  const { fromDate, toDate } = filters;
  const requisitionsByWo = groupByWorkOrder(
    filterByDate(records.requisitions, readRequisitionDate, fromDate, toDate),
  );
  const issuesByWo = groupByWorkOrder(filterByDate(records.issues, readIssueDate, fromDate, toDate));
  const returnsByWo = groupByWorkOrder(filterByDate(records.returns, readReturnDate, fromDate, toDate));
  const search = normalizeText(filters.search);

  const workOrders = [...new Set([
    ...requisitionsByWo.keys(),
    ...issuesByWo.keys(),
    ...returnsByWo.keys(),
  ])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  return workOrders.flatMap((workOrder) => {
    const meta = metaByWorkOrder.get(workOrder);
    if (filters.workOrder && workOrder !== filters.workOrder) return [];
    if (filters.department && normalizeText(meta?.department) !== normalizeText(filters.department)) return [];
    if (filters.division && normalizeText(meta?.division) !== normalizeText(filters.division)) return [];

    const scoped: ReconciliationRecords = {
      requisitions: requisitionsByWo.get(workOrder) ?? [],
      issues: issuesByWo.get(workOrder) ?? [],
      returns: returnsByWo.get(workOrder) ?? [],
    };
    let siteNames = listSitesForWorkOrder(workOrder, scoped.requisitions, scoped.issues, scoped.returns);

    if (search && ![workOrder, meta?.scheme].some((value) => normalizeText(value).includes(search))) {
      siteNames = sitesMatchingSearch(
        siteNames,
        [...scoped.requisitions, ...scoped.issues, ...scoped.returns],
        search,
      );
      if (siteNames.length === 0) return [];
    }

    return [{ work_order: workOrder, site_names: siteNames, records: scoped }];
  });
}

/** Per-site totals for the work orders passed in. */
export function buildWorkOrderReconciliationSummaries(
  matched: MatchedWorkOrder[],
  boqRateByWoItem: Map<string, number>,
): WorkOrderReconciliationSummary[] {
  return matched.map(({ work_order: workOrder, site_names: siteNames, records }) => {
    const sites = siteNames.map((siteName) => {
      const report = buildSiteReconciliationReport({
        siteName,
        workOrder,
        ...records,
        // Empty on purpose: only materials with site activity are counted, not every BOQ line.
        boqQtyByWoItem: new Map(),
        boqMetaByWoItem: new Map(),
        boqRateByWoItem,
      });
      // Report columns group returns by date, so return records are counted separately.
      const returnCount = records.returns.filter(
        (ret) => matchesSite(ret, siteName) && isReturnedStatus(ret.status),
      ).length;

      return {
        site_name: siteName,
        block_name: report.meta.block_name,
        scheme_name: report.meta.scheme_name,
        supervisor_name: report.meta.supervisor_name,
        item_count: report.items.length,
        requisition_count: report.requisitions.length,
        challan_count: report.challans.length,
        return_count: returnCount,
        total_amount: roundQty(report.items.reduce((sum, row) => sum + row.total_amount, 0)),
      };
    });

    return { work_order: workOrder, sites };
  });
}
