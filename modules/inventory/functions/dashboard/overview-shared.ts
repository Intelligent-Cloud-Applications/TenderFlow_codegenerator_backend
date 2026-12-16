import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { isDivisionSheetRecord } from '../../../shared/division-sheet';
import { pickCoalesced } from '../../../shared/field-schema';
import { matchesOperationLocation, sortRecordsByDateDesc } from '../../../shared/list-params';

const docClient = inventoryDocClient;

export const WORK_ORDERS_TABLE = process.env.STAGE === 'prod'
  ? process.env.WORK_ORDERS_TABLE
  : process.env.BETA_WORK_ORDERS_TABLE;

export const ITEMS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

export const PURCHASE_ORDERS_TABLE = process.env.STAGE === 'prod'
  ? process.env.PURCHASE_ORDERS_TABLE
  : process.env.BETA_PURCHASE_ORDERS_TABLE;

export const STOCK_REQUISITION_TABLE = process.env.STAGE === 'prod'
  ? process.env.STOCK_REQUISITION_TABLE
  : process.env.BETA_STOCK_REQUISITION_TABLE;

export const STOCK_RETURN_TABLE = process.env.STAGE === 'prod'
  ? process.env.STOCK_RETURN_TABLE
  : process.env.BETA_STOCK_RETURN_TABLE;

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

export function roundMoney(value: unknown): number {
  const parsed = toNumber(value);
  return Math.round((parsed + Number.EPSILON) * 100) / 100;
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
  // 'all' = both warehouses together.
  if (storeKey === 'all') return resolveLocationStockQty(row, 'bhu1') + resolveLocationStockQty(row, 'bwp1');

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

export function normalizeStatusKey(status: unknown): string {
  return String(status ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

/** Prefer gross when GST is included; otherwise list / work_order_value. */
export function resolveWorkOrderProjectedValue(row: Record<string, unknown>): number {
  const listAmount = toNumber(
    row.work_order_value ?? row.workOrderValue ?? row.woValue ?? row.wo_value,
  );
  const gross = toNumber(
    row.gross_value ?? row.grossValue ?? row.gross_amount ?? row.grossAmount ?? row.gross,
  );
  const cgst = toNumber(row.cgst ?? row.cgst_rate ?? row.cgstRate);
  const sgst = toNumber(row.sgst ?? row.sgst_rate ?? row.sgstRate);
  const isGstIncluded = row.is_gst_included !== undefined && row.is_gst_included !== null
    ? Boolean(row.is_gst_included)
    : true;

  if (isGstIncluded) {
    if (gross > 0) return roundMoney(gross);
    if (listAmount > 0 && (cgst > 0 || sgst > 0)) {
      return roundMoney(listAmount + (listAmount * (cgst + sgst)) / 100);
    }
  }
  return roundMoney(listAmount);
}

/**
 * Completion buckets without double-counting:
 * - completed → completed
 * - inProgress → inProgress
 * - notStarted OR verified (no completion yet) → notStarted
 * - draft/pending/boqPending → excluded from completion counts
 */
export function resolveCompletionBucket(
  status: unknown,
): 'notStarted' | 'inProgress' | 'completed' | null {
  const key = normalizeStatusKey(status);
  if (key === 'completed') return 'completed';
  if (key === 'inprogress') return 'inProgress';
  if (key === 'notstarted' || key === 'verified') return 'notStarted';
  return null;
}

export function isOngoingProjectStatus(status: unknown): boolean {
  const key = normalizeStatusKey(status);
  return key === 'verified' || key === 'inprogress' || key === 'notstarted';
}

export function resolveWorkOrderDateRaw(row: Record<string, unknown>): unknown {
  return pickCoalesced(row, 'wo_date');
}

export function normalizeWorkOrder(row: Record<string, unknown>) {
  const workOrderValue = toNumber(row.work_order_value ?? row.workOrderValue ?? row.woValue);
  return {
    work_order_number: toStringValue(row.work_order_number ?? row.woNumber),
    location: toStringValue(row.location, 'N/A'),
    department_name: toStringValue(row.department_name ?? row.deptName, 'N/A'),
    division: toStringValue(row.division ?? row.division_name ?? row.divisionName, 'N/A'),
    sub_division: toStringValue(pickCoalesced(row, 'sub_division')),
    status: toStringValue(pickCoalesced(row, 'status'), 'pending'),
    work_order_value: workOrderValue,
    projected_value: resolveWorkOrderProjectedValue(row),
    billing_amount: toNumber(row.billing_amount ?? row.billingAmount),
  };
}

export function countByLabel(
  rows: Array<{ name: string }>,
): Array<{ name: string; count: number }> {
  const map = new Map<string, { name: string; count: number }>();
  for (const row of rows) {
    const label = String(row.name || '').trim() || 'N/A';
    const key = label.toLowerCase();
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      map.set(key, { name: label, count: 1 });
    }
  }
  return Array.from(map.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export function hasLinkedWorkOrder(row: Record<string, unknown>): boolean {
  const wo = toStringValue(
    row.work_order_number
    ?? row.workOrderNumber
    ?? row.work_order_no
    ?? row.workOrderNo
    ?? row.linked_work_order
    ?? row.linkedWorkOrder
    ?? row.woNumber,
  );
  return Boolean(wo);
}

export function parseOverviewLimit(raw: string | undefined): number {
  if (!raw) return OVERVIEW_LIST_MAX;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return OVERVIEW_LIST_MAX;
  return Math.min(parsed, OVERVIEW_LIST_MAX);
}

export function isValidCalendarDateKey(key: string): boolean {
  const match = key.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isFinite(year) || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year
    && probe.getUTCMonth() === month - 1
    && probe.getUTCDate() === day
  );
}

export function parseOverviewDateKey(value: unknown): string | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;

  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const key = `${iso[1]}-${iso[2]}-${iso[3]}`;
    return isValidCalendarDateKey(key) ? key : null;
  }

  // DD/MM/YYYY or DD-MM-YYYY (common WO date storage / display)
  const dmy = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (dmy) {
    const dd = dmy[1].padStart(2, '0');
    const mm = dmy[2].padStart(2, '0');
    const yyyy = dmy[3];
    const key = `${yyyy}-${mm}-${dd}`;
    return isValidCalendarDateKey(key) ? key : null;
  }

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  const y = parsed.getUTCFullYear();
  const m = String(parsed.getUTCMonth() + 1).padStart(2, '0');
  const d = String(parsed.getUTCDate()).padStart(2, '0');
  const key = `${y}-${m}-${d}`;
  return isValidCalendarDateKey(key) ? key : null;
}

/** Normalize API date-range query params; invalid dates (e.g. 2026-06-31) are dropped. */
export function normalizeOverviewQueryDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const key = parseOverviewDateKey(value);
  return key ?? undefined;
}

export function matchesWorkOrderDate(
  row: Record<string, unknown>,
  fromDate?: string,
  toDate?: string,
): boolean {
  if (!fromDate && !toDate) return true;
  // Match verification list: filter on WO date only (wo_date / woDate / date), not created_at.
  const dateKey = parseOverviewDateKey(resolveWorkOrderDateRaw(row));
  if (!dateKey) return false;
  if (fromDate && dateKey < fromDate) return false;
  if (toDate && dateKey > toDate) return false;
  return true;
}

/** Location scope aligned with work-order list APIs (strict operation_location match). */
export function matchesOverviewLocation(row: Record<string, unknown>, loc: string): boolean {
  return matchesOperationLocation(row, loc);
}

export function isPendingNotVerifiedStatus(status: unknown): boolean {
  const key = normalizeStatusKey(status);
  return !key || key === 'pending' || key === 'draft' || key === 'boqpending';
}

export function isVerifiedWorkOrderStatus(status: unknown): boolean {
  const key = normalizeStatusKey(status);
  return (
    key === 'verified'
    || key === 'inprogress'
    || key === 'completed'
    || key === 'notstarted'
  );
}

export function isClosedWorkOrderStatus(status: unknown): boolean {
  return normalizeStatusKey(status) === 'completed';
}

export async function loadScopedWorkOrders(
  institutionId: string,
  loc: string,
  opts?: { fromDate?: string; toDate?: string },
) {
  const fromDate = normalizeOverviewQueryDate(opts?.fromDate);
  const toDate = normalizeOverviewQueryDate(opts?.toDate);

  const workOrderRows = await loadAllForInstitution(WORK_ORDERS_TABLE!, institutionId);
  const scopedWorkOrderRows = workOrderRows
    .filter((row) => !isDivisionSheetRecord(row.work_order_number ?? row.woNumber))
    .filter((row) => matchesOverviewLocation(row, loc))
    .filter((row) => matchesWorkOrderDate(row, fromDate, toDate));

  const sortedWorkOrderRows = sortRecordsByDateDesc(
    scopedWorkOrderRows,
    ['wo_date', 'woDate', 'date', 'created_at', 'createdAt'],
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
