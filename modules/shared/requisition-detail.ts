import { BatchGetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

const BATCH_GET_KEYS = 100;
const QUERY_PAGE_SIZE = 500;
const MAX_QUERY_PAGES = 200;

function tableNames() {
  const isProd = process.env.STAGE === 'prod';
  return {
    items: (isProd ? process.env.ITEMS_TABLE : process.env.BETA_ITEMS_TABLE) ?? '',
    boq: (isProd ? process.env.BOQ_ITEMS_TABLE : process.env.BETA_BOQ_ITEMS_TABLE) ?? '',
    requisitions: (isProd ? process.env.STOCK_REQUISITION_TABLE : process.env.BETA_STOCK_REQUISITION_TABLE) ?? '',
    issues: (isProd ? process.env.STOCK_ISSUE_TABLE : process.env.BETA_STOCK_ISSUE_TABLE) ?? '',
  };
}

function normalizeText(value: unknown): string {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function toNonNegativeNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

function readRequisitionSiteName(req: Record<string, unknown>): string {
  return String(
    req.site_name
    ?? req.siteName
    ?? req.requesting_location
    ?? req.requestingLocation
    ?? '',
  ).trim();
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

async function queryAllByInstitution(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
  filter?: {
    FilterExpression: string;
    ExpressionAttributeValues?: Record<string, unknown>;
    ExpressionAttributeNames?: Record<string, string>;
  },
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
        ...(filter?.FilterExpression ? { FilterExpression: filter.FilterExpression } : {}),
        ExpressionAttributeValues: {
          ':inst': institutionId,
          ...filter?.ExpressionAttributeValues,
        },
        ...(filter?.ExpressionAttributeNames && Object.keys(filter.ExpressionAttributeNames).length > 0
          ? { ExpressionAttributeNames: filter.ExpressionAttributeNames }
          : {}),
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

function itemHasStoredBoqQty(item: Record<string, unknown>): boolean {
  const saved = item.boq_qty ?? item.boqQty;
  return saved !== undefined && saved !== null && String(saved).trim() !== '';
}

function itemHasStoredRate(item: Record<string, unknown>): boolean {
  const saved = item.rate;
  return saved !== undefined && saved !== null && String(saved).trim() !== '';
}

function itemHasStoredDescription(item: Record<string, unknown>): boolean {
  return Boolean(
    String(item.item_description ?? item.description ?? item.item_name ?? '').trim(),
  );
}

function itemHasStoredUnit(item: Record<string, unknown>): boolean {
  return Boolean(String(item.unit ?? item.uom ?? '').trim());
}

export type RequisitionPickerItem = {
  item_id: string;
  item_name: string;
  item_unit: string;
  rate: number;
};

async function queryAllPickerItems(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
): Promise<RequisitionPickerItem[]> {
  if (!tableName) return [];
  const collected: RequisitionPickerItem[] = [];
  let lastKey: Record<string, unknown> | undefined;
  let pages = 0;

  while (pages < MAX_QUERY_PAGES) {
    const res = await docClient.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'institutionId = :inst',
        ExpressionAttributeValues: { ':inst': institutionId },
        ProjectionExpression: 'item_id, item_name, #nm, item_unit, itemUnit, item_rate, rate',
        ExpressionAttributeNames: { '#nm': 'name' },
        Limit: QUERY_PAGE_SIZE,
        ExclusiveStartKey: lastKey,
      }),
    );

    for (const raw of (res.Items ?? []) as Record<string, unknown>[]) {
      const item_id = String(raw.item_id ?? '').trim();
      if (!item_id) continue;
      const item_name = String(raw.item_name ?? raw.name ?? item_id).trim();
      collected.push({
        item_id,
        item_name,
        item_unit: String(raw.item_unit ?? raw.itemUnit ?? 'Nos').trim() || 'Nos',
        rate: toNonNegativeNumber(raw.item_rate ?? raw.rate),
      });
    }

    lastKey = res.LastEvaluatedKey;
    pages += 1;
    if (!lastKey) break;
  }

  return collected;
}

async function batchGetItems(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
  itemIds: string[],
): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  if (!tableName || itemIds.length === 0) return out;

  for (let i = 0; i < itemIds.length; i += BATCH_GET_KEYS) {
    const slice = itemIds.slice(i, i + BATCH_GET_KEYS);
    const res = await docClient.send(
      new BatchGetCommand({
        RequestItems: {
          [tableName]: {
            Keys: slice.map((item_id) => ({ institutionId, item_id })),
          },
        },
      }),
    );
    for (const row of res.Responses?.[tableName] ?? []) {
      const id = String((row as Record<string, unknown>).item_id ?? '').trim();
      if (id) out.set(id, row as Record<string, unknown>);
    }
  }

  return out;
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

type BoqMaps = {
  qtyMap: Record<string, number>;
  rateMap: Record<string, number>;
};

function buildBoqMaps(boqItems: Record<string, unknown>[]): BoqMaps {
  const qtyMap: Record<string, number> = {};
  const rateMap: Record<string, number> = {};

  const addKeys = (keys: string[], quantity: number, rate: number) => {
    for (const key of keys) {
      if (!key) continue;
      qtyMap[key] = (qtyMap[key] || 0) + quantity;
      if (!(key in rateMap) && rate > 0) rateMap[key] = rate;
    }
  };

  for (const raw of boqItems) {
    const quantity = toNonNegativeNumber(raw.quantity ?? raw.qty);
    const rate = toNonNegativeNumber(raw.rate);
    const keys = [
      normalizeText(raw.item_description ?? raw.description ?? raw.item_name ?? raw.item_id),
      normalizeText(raw.item_id),
    ].filter(Boolean);
    addKeys(keys, quantity, rate);

    const groupDetails = Array.isArray(raw.group_item_details) ? raw.group_item_details : [];
    for (const detailRaw of groupDetails) {
      if (!detailRaw || typeof detailRaw !== 'object') continue;
      const detail = detailRaw as Record<string, unknown>;
      const detailQty = toNonNegativeNumber(detail.qty ?? detail.quantity);
      const detailKeys = [
        normalizeText(detail.item_description ?? detail.description ?? detail.item_name ?? detail.item_id),
        normalizeText(detail.item_id),
      ].filter(Boolean);
      addKeys(detailKeys, detailQty, rate);
    }
  }

  return { qtyMap, rateMap };
}

function isCountablePriorRequisition(requisition: Record<string, unknown>): boolean {
  const status = normalizeText(requisition.status);
  return !status.includes('draft') && !status.includes('cancel');
}

/** Verified (approved) requisitions, including those already issued against. */
function isApprovedRequisition(requisition: Record<string, unknown>): boolean {
  return /^(verified|approved|issued|partial)/.test(normalizeText(requisition.status).replace(/_/g, ' '));
}

/** Whether `other` was raised before `current`: by creation time, else by date, then by number. */
function isRaisedBefore(other: Record<string, unknown>, current: Record<string, unknown>): boolean {
  const created = (r: Record<string, unknown>) => Date.parse(String(r.created_at ?? ''));
  const a = created(other);
  const b = created(current);
  if (Number.isFinite(a) && Number.isFinite(b) && a !== b) return a < b;
  const day = (r: Record<string, unknown>) => String(r.requisition_date ?? '').slice(0, 10);
  if (day(other) && day(current) && day(other) !== day(current)) return day(other) < day(current);
  const number = (r: Record<string, unknown>) => String(r.requisition_number ?? r.requisition_id ?? '');
  return number(other).localeCompare(number(current), undefined, { numeric: true }) < 0;
}

function filterPriorRequisitionsForScope(
  requisitions: Record<string, unknown>[],
  workOrder: string,
  siteName: string,
  groupName: string,
  excludeRequisitionId: string,
  clusterId = '',
  clusterName = '',
): Record<string, unknown>[] {
  const targetWo = normalizeText(workOrder);
  if (!targetWo) return [];

  const targetSite = normalizeText(siteName);
  const targetClusterId = clusterId.trim();
  const targetClusterName = normalizeText(clusterName);
  const hasCluster = Boolean(targetClusterId || targetClusterName);
  const excludeId = excludeRequisitionId.trim();

  return requisitions.filter((requisition) => {
    if (!isCountablePriorRequisition(requisition)) return false;
    const reqId = String(requisition.requisition_id ?? '').trim();
    if (excludeId && reqId === excludeId) return false;
    if (normalizeText(requisition.linked_work_order) !== targetWo) return false;

    if (hasCluster) {
      const reqClusterId = String(requisition.cluster_id ?? '').trim();
      const reqClusterName = normalizeText(requisition.cluster_name);
      const reqSite = normalizeText(readRequisitionSiteName(requisition));
      return (Boolean(targetClusterId) && reqClusterId === targetClusterId)
        || (Boolean(targetClusterName) && (reqClusterName === targetClusterName || reqSite === targetClusterName));
    }

    if (targetSite) {
      const reqSite = normalizeText(readRequisitionSiteName(requisition));
      if (reqSite && reqSite !== targetSite) return false;
    }
    // Requisitions at one site count together, whoever the contractor ("group") was on each of them.
    return true;
  });
}

function buildReqItemMatcher(rowId: string, rowName: string) {
  return (item: Record<string, unknown>) => {
    const itemId = String(item.item_id ?? '').trim();
    const itemName = normalizeText(item.item_description ?? item.item_name ?? item.description ?? item.name ?? '');
    return (Boolean(rowId) && rowId === itemId) || (Boolean(rowName) && rowName === itemName);
  };
}

function sumUniqueReqItemQty(
  items: unknown[],
  matchesItem: (item: Record<string, unknown>) => boolean,
): number {
  const seen = new Set<string>();
  return (Array.isArray(items) ? items : []).reduce((sum, raw) => {
    const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    if (!matchesItem(item)) return sum;

    const id = String(item.item_id ?? '').trim();
    const name = normalizeText(item.item_description ?? item.item_name ?? item.description ?? item.name ?? '');
    const key = id ? `id:${id}` : name ? `name:${name}` : '';
    if (!key || seen.has(key)) return sum;

    seen.add(key);
    return sum + toNonNegativeNumber(item.req_qty ?? item.reqQty);
  }, 0);
}

function sumAlreadyRequestedQty(
  requisitions: Record<string, unknown>[],
  itemId: string,
  description: string,
): number {
  const rowId = itemId.trim();
  const rowName = normalizeText(description);
  const matcher = buildReqItemMatcher(rowId, rowName);
  return requisitions.reduce(
    (sum, requisition) => sum + sumUniqueReqItemQty(requisition.items ?? [], matcher),
    0,
  );
}

function readIssueMaterialQty(material: Record<string, unknown>): number {
  return toNonNegativeNumber(material.qty_issued ?? material.qtyIssued ?? material.qty);
}

function sumAlreadyIssuedQty(
  challans: Record<string, unknown>[],
  itemId: string,
  itemName: string,
  groupName: string,
  siteName: string,
): number {
  const normalizedSite = normalizeText(siteName);
  const rowId = itemId.trim();
  const rowName = normalizeText(itemName);
  if (!rowId && !rowName) return 0;

  return challans
    .filter((challan) => {
      const status = normalizeText(challan.status);
      if (status.includes('draft') || status.includes('cancel')) return false;

      const chSite = normalizeText(challan.site_name ?? challan.siteName ?? challan.requesting_location ?? '');
      const siteMatch = !normalizedSite || chSite === normalizedSite;
      return siteMatch;
    })
    .reduce((sum, challan) => {
      const materials = Array.isArray(challan.materials) ? challan.materials : [];
      return sum + materials.reduce((rowSum, raw) => {
        const mat = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
        const matchesById = rowId && normalizeText(mat.item_id) === normalizeText(rowId);
        const matchesByName = rowName && normalizeText(mat.item_name ?? mat.description ?? mat.name) === rowName;
        if (!matchesById && !matchesByName) return rowSum;
        return rowSum + readIssueMaterialQty(mat);
      }, 0);
    }, 0);
}

function resolveBoqQty(
  item: Record<string, unknown>,
  itemId: string,
  description: string,
  maps: BoqMaps,
): number {
  const saved = item.boq_qty ?? item.boqQty;
  if (saved !== undefined && saved !== null && String(saved).trim() !== '') {
    return toNonNegativeNumber(saved);
  }
  const descKey = normalizeText(description);
  const idKey = normalizeText(itemId);
  return toNonNegativeNumber(maps.qtyMap[descKey] ?? maps.qtyMap[idKey] ?? 0);
}

function resolveRate(
  item: Record<string, unknown>,
  itemId: string,
  description: string,
  maps: BoqMaps,
): number {
  const saved = item.rate;
  if (saved !== undefined && saved !== null && String(saved).trim() !== '') {
    return toNonNegativeNumber(saved);
  }
  const descKey = normalizeText(description);
  const idKey = normalizeText(itemId);
  return toNonNegativeNumber(maps.rateMap[descKey] ?? maps.rateMap[idKey] ?? 0);
}

function readQtyFromStoreMap(map: unknown): number {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return 0;
  return Object.values(map as Record<string, unknown>).reduce(
    (sum, value) => sum + toNonNegativeNumber(value),
    0,
  );
}

function resolveTotalStockQty(catalog?: Record<string, unknown>): number {
  if (!catalog) return 0;

  const fromLocation = readQtyFromStoreMap(catalog.location);
  if (fromLocation > 0) return fromLocation;

  let legacyTotal = 0;
  for (const field of ['bhubaneshwarMap', 'bhwanipatnaMap', 'bhubaneshwar', 'bhwanipatna']) {
    legacyTotal += readQtyFromStoreMap(catalog[field]);
  }
  if (legacyTotal > 0) return legacyTotal;

  if (Array.isArray(catalog.locations)) {
    const fromLocations = catalog.locations.reduce((sum: number, raw) => {
      const row = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      return sum + toNonNegativeNumber(row.qty);
    }, 0);
    if (fromLocations > 0) return fromLocations;
  }

  if (catalog.storeStocks && typeof catalog.storeStocks === 'object') {
    let fromStores = 0;
    for (const entry of Object.values(catalog.storeStocks as Record<string, unknown>)) {
      if (entry && typeof entry === 'object') {
        const storeRow = entry as Record<string, unknown>;
        if (storeRow.qty !== undefined) {
          fromStores += toNonNegativeNumber(storeRow.qty);
        } else {
          fromStores += toNonNegativeNumber(storeRow.bhubaneshwar) + toNonNegativeNumber(storeRow.bhwanipatna);
        }
      } else {
        fromStores += toNonNegativeNumber(entry);
      }
    }
    if (fromStores > 0) return fromStores;
  }

  return toNonNegativeNumber(catalog.item_qty ?? catalog.itemQty ?? catalog.qty);
}

/** Attach item names, BOQ qty, already requested/issued, and current req qty in one payload. */
export async function enrichRequisitionDetail(
  docClient: DynamoDBDocumentClient,
  institutionId: string,
  requisition: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const tables = tableNames();
  const workOrder = String(requisition.linked_work_order ?? '').trim();
  const groupName = String(requisition.group_name ?? '').trim();
  const siteName = readRequisitionSiteName(requisition);
  const clusterId = String(requisition.cluster_id ?? '').trim();
  const clusterName = String(requisition.cluster_name ?? '').trim();
  const requisitionId = String(requisition.requisition_id ?? '').trim();
  const rawItems = Array.isArray(requisition.items) ? requisition.items : [];

  const normalizedRawItems = rawItems.map(
    (raw) => (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>,
  );

  const itemIds = [
    ...new Set(
      normalizedRawItems
        .map((item) => String(item.item_id ?? '').trim())
        .filter(Boolean),
    ),
  ];

  const needsCatalogMeta = normalizedRawItems.some(
    (item) => !itemHasStoredDescription(item) || !itemHasStoredUnit(item),
  );
  const needsCatalogStock = itemIds.length > 0;
  const needsBoq = Boolean(workOrder)
    && normalizedRawItems.some((item) => !itemHasStoredBoqQty(item) || !itemHasStoredRate(item));
  const needsRequisitions = Boolean(workOrder);
  const needsIssues = Boolean(workOrder || groupName);

  const [catalogById, boqItems, scopedRequisitions, issueChallans, pickerItems] = await Promise.all([
    (needsCatalogMeta || needsCatalogStock) && itemIds.length > 0
      ? batchGetItems(docClient, tables.items, institutionId, itemIds)
      : Promise.resolve(new Map<string, Record<string, unknown>>()),
    needsBoq
      ? queryBoqForWorkOrder(docClient, tables.boq, institutionId, workOrder)
      : Promise.resolve([]),
    needsRequisitions
      ? queryAllByInstitution(docClient, tables.requisitions, institutionId, {
        FilterExpression: 'linked_work_order = :wo',
        ExpressionAttributeValues: { ':wo': workOrder },
      })
      : Promise.resolve([]),
    needsIssues
      ? queryAllByInstitution(
        docClient,
        tables.issues,
        institutionId,
        workOrder
          ? {
            FilterExpression: 'work_order_number = :wo OR woNumber = :wo',
            ExpressionAttributeValues: { ':wo': workOrder },
          }
          : undefined,
      )
      : Promise.resolve([]),
    queryAllPickerItems(docClient, tables.items, institutionId),
  ]);

  const boqMaps = buildBoqMaps(boqItems);
  // Totals are as they stood when this requisition was raised, so later ones are left out.
  const priorRequisitions = filterPriorRequisitionsForScope(
    scopedRequisitions.filter((other) => isRaisedBefore(other, requisition)),
    workOrder,
    siteName,
    groupName,
    requisitionId,
    clusterId,
    clusterName,
  );

  const approvedRequisitions = priorRequisitions.filter(isApprovedRequisition);

  const enrichedItems = normalizedRawItems.map((item) => {
    const item_id = String(item.item_id ?? '').trim();
    const catalog = item_id ? catalogById.get(item_id) : undefined;
    const description = String(
      catalog?.item_name
      ?? catalog?.itemName
      ?? item.item_description
      ?? item.description
      ?? item.item_name
      ?? item_id,
    ).trim();
    const unit = String(
      item.unit
      ?? catalog?.item_unit
      ?? catalog?.itemUnit
      ?? 'Nos',
    ).trim() || 'Nos';
    const boq_qty = resolveBoqQty(item, item_id, description, boqMaps);
    const rate = resolveRate(item, item_id, description, boqMaps);
    const req_qty = toNonNegativeNumber(item.req_qty ?? item.reqQty);
    const already_requested_qty = sumAlreadyRequestedQty(priorRequisitions, item_id, description);
    const already_approved_qty = sumAlreadyRequestedQty(approvedRequisitions, item_id, description);
    const already_issued_qty = sumAlreadyIssuedQty(
      issueChallans,
      item_id,
      description,
      groupName,
      siteName,
    );
    const amount = toNonNegativeNumber(item.amount) || req_qty * rate;

    return {
      ...item,
      item_id,
      item_description: description,
      description,
      item_name: description,
      unit,
      boq_qty,
      already_requested_qty,
      already_approved_qty,
      already_issued_qty,
      req_qty,
      rate,
      amount,
      stock_avail: catalog
        ? resolveTotalStockQty(catalog)
        : toNonNegativeNumber(item.stock_avail ?? item.stockAvail),
    };
  });

  return {
    ...requisition,
    items: enrichedItems,
    picker_items: pickerItems,
    detail_enriched: true,
  };
}

export function wantsRequisitionDetail(event: { queryStringParameters?: Record<string, string | undefined> | null }): boolean {
  const q = event.queryStringParameters ?? {};
  const raw = String(q.detail ?? q.enriched ?? q.includeDetail ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}
