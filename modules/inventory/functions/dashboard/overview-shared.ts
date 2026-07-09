import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { isDivisionSheetRecord } from '../../../shared/division-sheet';
import { matchesOperationLocation, sortRecordsByDateDesc } from '../../../shared/list-params';

const docClient = inventoryDocClient;

export const WORK_ORDERS_TABLE = process.env.STAGE === 'prod'
  ? process.env.WORK_ORDERS_TABLE
  : process.env.BETA_WORK_ORDERS_TABLE;

export const ITEMS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

export const HEADERS_JSON = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const LOW_STOCK_THRESHOLD = 10;
export const OVERVIEW_LIST_MAX = 50;

export async function loadAllForInstitution(tableName: string, institutionId: string) {
  const items: Record<string, unknown>[] = [];
  let key: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId },
        ExclusiveStartKey: key,
      }),
    );
    items.push(...((page.Items ?? []) as Record<string, unknown>[]));
    key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);
  return items;
}

export function toNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function toStringValue(value: unknown, fallback = ''): string {
  const text = String(value ?? '').trim();
  return text || fallback;
}

function normalizeStoreKey(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

function readStoreQtyFromMap(map: unknown, storeKey: string): number | null {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  const source = map as Record<string, unknown>;
  const normalizedTarget = normalizeStoreKey(storeKey);

  for (const [key, value] of Object.entries(source)) {
    if (normalizeStoreKey(key) === normalizedTarget) {
      return toNumber(value);
    }
  }
  return null;
}

function readQtyFromStoreMap(map: unknown): number {
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    return toNumber(map);
  }
  return Object.values(map as Record<string, unknown>).reduce(
    (sum, value) => sum + toNumber(value),
    0,
  );
}

function resolveLegacyWarehouseField(loc: string): 'bhubaneshwar' | 'bhwanipatna' {
  const normalized = normalizeStoreKey(loc);
  if (normalized === 'bwp1' || normalized.includes('bwp') || normalized.includes('bhawan')) {
    return 'bhwanipatna';
  }
  return 'bhubaneshwar';
}

export function resolveLocationStockQty(row: Record<string, unknown>, loc: string): number {
  const storeKey = String(loc).trim();
  if (!storeKey) return 0;

  const fromLocation = readStoreQtyFromMap(row.location, storeKey);
  if (fromLocation !== null) return fromLocation;

  for (const field of ['bhubaneshwarMap', 'bhwanipatnaMap', 'bhubaneshwar', 'bhwanipatna']) {
    const qty = readStoreQtyFromMap(row[field], storeKey);
    if (qty !== null) return qty;
  }

  if (Array.isArray(row.locations)) {
    const normalizedTarget = normalizeStoreKey(storeKey);
    for (const raw of row.locations) {
      const entry = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const candidates = [entry.warehouseId, entry.location, entry.warehouse]
        .filter(Boolean)
        .map((value) => normalizeStoreKey(value));
      if (candidates.includes(normalizedTarget)) {
        return toNumber(entry.qty);
      }
    }
  }

  const legacyField = resolveLegacyWarehouseField(loc);
  const legacyValue = row[legacyField]
    ?? (legacyField === 'bhubaneshwar' ? row.bhubaneswar : row.bhawanipatna);
  if (legacyValue !== undefined && legacyValue !== null) {
    if (typeof legacyValue === 'object' && !Array.isArray(legacyValue)) {
      return readQtyFromStoreMap(legacyValue);
    }
    const scalar = toNumber(legacyValue);
    if (scalar > 0) return scalar;
  }

  return 0;
}

export function normalizeWorkOrder(row: Record<string, unknown>) {
  return {
    work_order_number: toStringValue(row.work_order_number ?? row.woNumber),
    location: toStringValue(row.location, 'N/A'),
    department_name: toStringValue(row.department_name ?? row.deptName, 'N/A'),
    status: toStringValue(row.status, 'pending'),
    work_order_value: toNumber(row.work_order_value ?? row.workOrderValue),
  };
}

export function parseOverviewLimit(raw: string | undefined): number {
  if (!raw) return OVERVIEW_LIST_MAX;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return OVERVIEW_LIST_MAX;
  return Math.min(parsed, OVERVIEW_LIST_MAX);
}

export async function loadScopedWorkOrders(institutionId: string, loc: string) {
  const workOrderRows = await loadAllForInstitution(WORK_ORDERS_TABLE!, institutionId);
  const scopedWorkOrderRows = workOrderRows
    .filter((row) => !isDivisionSheetRecord(row.work_order_number ?? row.woNumber))
    .filter((row) => matchesOperationLocation(row, loc));

  const sortedWorkOrderRows = sortRecordsByDateDesc(
    scopedWorkOrderRows,
    ['wo_date', 'woDate', 'created_at', 'createdAt'],
    (a, b) => String(b.work_order_number ?? b.woNumber ?? '').localeCompare(
      String(a.work_order_number ?? a.woNumber ?? ''),
    ),
  );

  return sortedWorkOrderRows
    .map(normalizeWorkOrder)
    .filter((row) => row.work_order_number);
}

export async function loadStockAlerts(institutionId: string, loc: string) {
  const itemRows = await loadAllForInstitution(ITEMS_TABLE!, institutionId);

  return itemRows
    .map((row) => {
      const itemId = toStringValue(row.item_id ?? row.itemId ?? row.id ?? row.product_id);
      const itemName = toStringValue(row.item_name ?? row.itemName ?? row.name);
      const unit = toStringValue(row.unit ?? row.item_unit ?? row.itemUnit);
      const currentStock = resolveLocationStockQty(row, loc);
      return {
        item_id: itemId,
        item_name: itemName,
        current_stock: currentStock,
        minimum_required: LOW_STOCK_THRESHOLD,
        unit,
      };
    })
    .filter((item) => item.item_id || item.item_name)
    .filter((item) => item.current_stock < LOW_STOCK_THRESHOLD)
    .sort((a, b) => a.current_stock - b.current_stock || a.item_name.localeCompare(b.item_name));
}
