import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ACTION_TYPE_INDEX_NAME } from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { isFromEarlierItem, itemHistoryStarts } from '../../../shared/item-history';
import { pickCoalesced } from '../../../shared/field-schema';
import { resolveWorkOrdersTable, workOrdersDocClient } from '../../dynamo-client';

const docClient = workOrdersDocClient;

const TABLE_NAME = resolveWorkOrdersTable(process.env.ACTIONS_TABLE, process.env.BETA_ACTIONS_TABLE);

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

/**
 * Action types that move stock in/out; quantities are read from action_details (and top-level fallbacks).
 * - issue_item: outward (single line per item)
 * - create_Issue: outward (batch challan; quantities in action_details.materials[])
 * - return_item: inward
 * - create_item: inward (initial stock on hand)
 * - adjust_item: use adjFlow (inward|outward) or adjustment_type (Increase|Decrease) in action_details
 * - adjustment_in / adjustment_out: batch-style adjustments
 * - purchase_entry: inward (goods received on purchase)
 *
 * Opening balance (per item, after location/store filters):
 * 1) `new_total_qty` snapshot: latest among (a) actions with `ms < startMs`, and (b) actions whose
 *    calendar date in the report timezone is the **day before** the range start day and
 *    `ms <= end of that previous day` (covers boundary quirks). The later timestamp wins.
 * 2) Otherwise opening = net signed quantity from all movements before startMs (ledger).
 *
 * Plain `YYYY-MM-DD` for `fromDate` / `toDate` **overrides** `startMs` / `endMs` when both are sent,
 * and uses that calendar day in `Asia/Kolkata` by default (`timeZone=UTC` for UTC midnight).
 *
 * Same-calendar-day gap: movements on the range start day are "in period", so ledger opening is 0.
 * If opening is still 0 after snapshots, the **earliest in-range** `issue_item` with `new_total_qty`
 * sets opening to **on-hand before that issue** (= `new_total_qty + qty_issued`), so a report that
 * starts on e.g. 30 Apr still shows opening when the only prior activity is that day's first issue.
 */
const MOVEMENT_TYPES = [
  'create_item',
  'issue_item',
  'create_Issue',
  'return_item',
  'adjust_item',
  'adjustment_in',
  'adjustment_out',
  'purchase_entry',
  'tata_receipt',
  'stock_entry',
] as const;

type MovementType = (typeof MOVEMENT_TYPES)[number];

/** Unwrap nested DynamoDB JSON shapes if DocumentClient did not flatten them. */
function isDynamoAttrKeys(o: Record<string, unknown>): boolean {
  const keys = Object.keys(o);
  if (keys.length === 0) return false;
  const allowed = new Set(['S', 'N', 'B', 'BOOL', 'NULL', 'M', 'L', 'SS', 'NS', 'BS']);
  return keys.every((k) => allowed.has(k));
}

function deepUnmarshallAttrValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object' || Array.isArray(value)) return value;
  const o = value as Record<string, unknown>;
  if (!isDynamoAttrKeys(o)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      out[k] = deepUnmarshallAttrValue(v);
    }
    return out;
  }
  if (typeof o.S === 'string') return o.S;
  if (typeof o.N === 'string') return o.N;
  if (typeof o.BOOL === 'boolean') return o.BOOL;
  if (o.NULL === true) return null;
  if (o.M !== null && typeof o.M === 'object' && !Array.isArray(o.M)) {
    const inner = o.M as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(inner)) {
      out[k] = deepUnmarshallAttrValue(v);
    }
    return out;
  }
  if (Array.isArray(o.L)) {
    return (o.L as unknown[]).map(deepUnmarshallAttrValue);
  }
  return value;
}

function parseDetails(action_details: unknown): Record<string, unknown> {
  if (action_details == null) return {};
  if (typeof action_details === 'string') {
    try {
      const parsed = JSON.parse(action_details) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return deepUnmarshallAttrValue(parsed) as Record<string, unknown>;
      }
      return {};
    } catch {
      return {};
    }
  }
  if (typeof action_details === 'object') {
    return deepUnmarshallAttrValue(action_details) as Record<string, unknown>;
  }
  return {};
}

function toFiniteNumber(value: unknown): number {
  const leaf =
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    isDynamoAttrKeys(value as Record<string, unknown>)
      ? deepUnmarshallAttrValue(value)
      : value;
  const parsed = Number(leaf);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeLocation(value: unknown): string | undefined {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized) return undefined;

  if (
    [
      'bhu1',
      'bhubaneswar',
      'bhubaneshwar',
      'bhubaneswar warehouse',
      'bhubaneshwar warehouse',
    ].includes(normalized)
  ) {
    return 'bhu1';
  }

  if (
    [
      'bwp1',
      'bhawanipatna',
      'bhwanipatna',
      'bhawanipatna warehouse',
      'bhwanipatna warehouse',
    ].includes(normalized)
  ) {
    return 'bwp1';
  }

  return normalized;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** On-hand total after the action (e.g. issue_item); preferred source for opening when present. */
function parseNewTotalQty(
  row: Record<string, unknown>,
  details: Record<string, unknown>,
  filterStoreId?: string,
  filterStoreName?: string,
): number | undefined {
  if (filterStoreId || filterStoreName) {
    const storeSpecific =
      details.store_new_total_qty ??
      details.storeNewTotalQty ??
      details.new_store_qty ??
      details.newStoreQty;
    if (storeSpecific !== undefined && storeSpecific !== null) {
      const storeQty = toFiniteNumber(storeSpecific);
      if (Number.isFinite(storeQty) && storeQty >= 0) return storeQty;
    }
  }

  const raw =
    details.new_total_qty ??
    details.newTotalQty ??
    details.remaining_qty ??
    details.stock_balance ??
    row.new_total_qty ??
    row.newTotalQty;
  if (raw === undefined || raw === null) return undefined;
  const leaf = deepUnmarshallAttrValue(raw);
  if (typeof leaf === 'string' && !leaf.trim()) return undefined;
  const n = toFiniteNumber(leaf);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n;
}

/** Keys on create_item action_details that are not warehouse → store → qty maps. */
const CREATE_ITEM_DETAIL_SKIP_KEYS = new Set(
  [
    'item_id',
    'itemid',
    'qty',
    'quantity',
    'initial_qty',
    'stock_qty',
    'adjqty',
    'operationlocation',
    'warehouseid',
    'warehouse_location',
    'storeid',
    'store_id',
    'adjustment_type',
    'adjflow',
    'adj_flow',
    'created_at',
    'createdat',
    'date',
  ].map((k) => k.toLowerCase()),
);

function isRecordOfNumericQuantities(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  const vals = Object.values(o);
  if (vals.length === 0) return false;
  return vals.every((v) => Number.isFinite(toFiniteNumber(v)));
}

/**
 * create_item opening stock: action_details maps warehouse label → { storeId → qty }.
 */
function expandCreateItemNestedStores(
  details: Record<string, unknown>,
): Array<{ qty: number; locNorm?: string; storeId: string }> {
  const out: Array<{ qty: number; locNorm?: string; storeId: string }> = [];
  for (const [rawKey, val] of Object.entries(details)) {
    if (CREATE_ITEM_DETAIL_SKIP_KEYS.has(String(rawKey).trim().toLowerCase())) continue;
    const section = deepUnmarshallAttrValue(val);
    if (typeof section !== 'object' || section === null || Array.isArray(section)) continue;
    if (!isRecordOfNumericQuantities(section)) continue;
    const locNorm = normalizeLocation(rawKey);
    for (const [sid, q] of Object.entries(section as Record<string, unknown>)) {
      const qty = toFiniteNumber(q);
      if (qty <= 0) continue;
      const storeId = String(sid).trim();
      if (!storeId) continue;
      out.push({ qty, locNorm, storeId });
    }
  }
  return out;
}

function getFlatCreateItemQuantity(details: Record<string, unknown>, row: Record<string, unknown>): number {
  const fallbackQty = Number(details.adjQty ?? row.adjQty ?? 0) || 0;
  return (
    Number(
      details.qty ??
        details.quantity ??
        row.qty ??
        row.quantity ??
        details.initial_qty ??
        row.initial_qty ??
        details.stock_qty ??
        row.stock_qty ??
        0,
    ) || fallbackQty
  );
}

type MovementDirection = 'inward' | 'outward';

type MovementContribution = {
  qty: number;
  direction: MovementDirection;
  locNorm?: string;
  storeId?: string;
  /** Set when one action row covers multiple items (e.g. create_Issue materials). */
  itemId?: string;
};

function resolveItemId(row: Record<string, unknown>, details: Record<string, unknown>): string {
  const id = pickCoalesced(row, 'item_id') ?? pickCoalesced(details, 'item_id');
  return String(id ?? '').trim();
}

function resolveActionLocationAndStore(
  row: Record<string, unknown>,
  details: Record<string, unknown>,
): { locNorm?: string; storeId?: string } {
  const locRaw = firstNonEmptyString(
    pickCoalesced(row, 'operation_location') as string | undefined,
    pickCoalesced(details, 'operation_location') as string | undefined,
    pickCoalesced(details, 'warehouse_id') as string | undefined,
    pickCoalesced(details, 'warehouse_location') as string | undefined,
  );
  const locNorm = locRaw ? normalizeLocation(locRaw) : undefined;
  const actionStoreId = firstNonEmptyString(
    pickCoalesced(row, 'store_id') as string | undefined,
    pickCoalesced(details, 'store_id') as string | undefined,
    pickCoalesced(row, 'store_name') as string | undefined,
    pickCoalesced(details, 'store_name') as string | undefined,
  );
  return {
    ...(locNorm !== undefined ? { locNorm } : {}),
    ...(actionStoreId !== undefined ? { storeId: actionStoreId } : {}),
  };
}

function resolveAdjFlow(
  row: Record<string, unknown>,
  details: Record<string, unknown>,
): MovementDirection | null {
  const flowRaw = pickCoalesced(row, 'adj_flow') ?? pickCoalesced(details, 'adj_flow');
  if (typeof flowRaw === 'string') {
    const f = flowRaw.trim().toLowerCase();
    if (f === 'inward') return 'inward';
    if (f === 'outward') return 'outward';
  }
  return null;
}

function normalizeStoreKey(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

function storeKeysMatch(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  return normalizeStoreKey(a) === normalizeStoreKey(b);
}

function storeFilterMatches(
  contributionStoreId: string,
  filterStoreId?: string,
  filterStoreName?: string,
): boolean {
  if (filterStoreId && storeKeysMatch(contributionStoreId, filterStoreId)) return true;
  if (filterStoreName && storeKeysMatch(contributionStoreId, filterStoreName)) return true;
  return false;
}

function isManualIssueAction(row: Record<string, unknown>, details: Record<string, unknown>): boolean {
  const raw = String(
    row.source_type
    ?? details.source_type
    ?? details.issue_type
    ?? details.issueType
    ?? row.issue_type
    ?? '',
  )
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return raw === 'manual';
}

function movementMatchesFilters(
  contribution: MovementContribution,
  operationLocation?: string,
  storeId?: string,
  storeName?: string,
): boolean {
  if (storeId || storeName) {
    if (!contribution.storeId) return false;
    return storeFilterMatches(contribution.storeId, storeId, storeName);
  }
  if (operationLocation) {
    return contribution.locNorm === operationLocation;
  }
  return true;
}

/** Batch issue challan: one create_Issue action with materials[] (no top-level itemId). */
function expandCreateIssueMaterials(
  row: Record<string, unknown>,
  details: Record<string, unknown>,
): MovementContribution[] {
  const materials = details.materials;
  if (!Array.isArray(materials)) return [];

  const { locNorm, storeId } = resolveActionLocationAndStore(row, details);
  const out: MovementContribution[] = [];

  for (const mat of materials) {
    if (!mat || typeof mat !== 'object') continue;
    const m = mat as Record<string, unknown>;
    const itemId = String(m.item_id ?? m.itemId ?? '').trim();
    if (!itemId) continue;
    const qty = Number(m.qty_issued ?? m.qtyIssued ?? 0) || 0;
    if (qty <= 0) continue;
    out.push({
      itemId,
      qty,
      direction: 'outward',
      ...(locNorm !== undefined ? { locNorm } : {}),
      ...(storeId !== undefined ? { storeId } : {}),
    });
  }
  return out;
}

/**
 * One action row may expand to several movements (e.g. create_item per store/warehouse bucket).
 */
function getMovementContributions(
  actionType: string,
  row: Record<string, unknown>,
  details: Record<string, unknown>,
): MovementContribution[] {
  if (actionType === 'create_Issue') {
    return expandCreateIssueMaterials(row, details);
  }

  if (actionType === 'create_item') {
    const nested = expandCreateItemNestedStores(details);
    if (nested.length > 0) {
      return nested.map((n) => ({
        qty: n.qty,
        direction: 'inward' as const,
        ...(n.locNorm !== undefined ? { locNorm: n.locNorm } : {}),
        storeId: n.storeId,
      }));
    }
    const qty = getFlatCreateItemQuantity(details, row);
    if (qty <= 0) return [];
    const direction = getMovementDirection(actionType, row);
    if (!direction) return [];
    const { locNorm, storeId } = resolveActionLocationAndStore(row, details);
    return [
      {
        qty,
        direction,
        ...(locNorm !== undefined ? { locNorm } : {}),
        ...(storeId !== undefined ? { storeId } : {}),
      },
    ];
  }

  const direction = getMovementDirection(actionType, row);
  if (!direction) return [];
  const qty = getQuantity(actionType, row);
  if (qty <= 0) return [];

  const { locNorm, storeId } = resolveActionLocationAndStore(row, details);
  return [
    {
      qty,
      direction,
      ...(locNorm !== undefined ? { locNorm } : {}),
      ...(storeId !== undefined ? { storeId } : {}),
    },
  ];
}

function getQuantity(actionType: string, row: Record<string, unknown>): number {
  const d = parseDetails(row.action_details);
  const fallbackQty =
    Number(pickCoalesced(d, 'adjusted_qty') ?? pickCoalesced(row, 'adjusted_qty') ?? 0) || 0;

  switch (actionType) {
    case 'create_item':
      return getFlatCreateItemQuantity(d, row);
    case 'issue_item':
      return Number(pickCoalesced(d, 'qty_issued') ?? pickCoalesced(row, 'qty_issued') ?? 0) || fallbackQty;
    case 'return_item':
      return Number(pickCoalesced(d, 'qty_returned') ?? pickCoalesced(row, 'qty_returned') ?? 0) || fallbackQty;
    case 'adjust_item':
      return (
        Number(
          pickCoalesced(d, 'adjusted_qty') ??
            pickCoalesced(row, 'adjusted_qty') ??
            pickCoalesced(d, 'quantity') ??
            pickCoalesced(row, 'quantity') ??
            0,
        ) || fallbackQty
      );
    case 'adjustment_in':
    case 'adjustment_out':
      return Number(pickCoalesced(d, 'adjusted_qty') ?? pickCoalesced(d, 'quantity') ?? pickCoalesced(row, 'quantity') ?? 0) || fallbackQty;
    case 'purchase_entry':
    case 'tata_receipt':
      return (
        Number(
          pickCoalesced(d, 'adjusted_qty') ??
            pickCoalesced(row, 'adjusted_qty') ??
            pickCoalesced(d, 'adj_qty') ??
            pickCoalesced(row, 'adj_qty') ??
            d.qty_received ??
            d.received_qty ??
            d.purchase_qty ??
            d.qtyReceived ??
            d.receivedQty ??
            d.qty ??
            d.quantity ??
            row.qty_received ??
            row.received_qty ??
            row.quantity ??
            row.qty ??
            0,
        ) || fallbackQty
      );
    case 'stock_entry':
      return Number(d.quantity_received ?? d.quantity ?? row.quantity ?? 0) || fallbackQty;
    default:
      return fallbackQty;
  }
}

/**
 * Classifies how a row affects movement totals.
 * - return_item: always inward (stock returned to store).
 * - create_item: always inward (new item stock on hand).
 * - adjust_item: adj_flow on row or action_details (inward|outward), else adjustment_type Increase→inward, Decrease→outward.
 * - purchase_entry: inward (received quantity on purchase).
 * - stock_entry: inward (received quantity on purchase).
 */
function getMovementDirection(
  actionType: string,
  row: Record<string, unknown>,
): MovementDirection | null {
  const d = parseDetails(row.action_details);
  const fallbackFlow = resolveAdjFlow(row, d);

  switch (actionType) {
    case 'create_item':
      return fallbackFlow ?? 'inward';
    case 'issue_item':
    case 'create_Issue':
      return fallbackFlow ?? 'outward';
    case 'return_item':
      return fallbackFlow ?? 'inward';
    case 'adjustment_in':
    case 'purchase_entry':
    case 'tata_receipt':
      return fallbackFlow ?? 'inward';
    case 'stock_entry':
      return fallbackFlow ?? 'inward';
    case 'adjustment_out':
      return fallbackFlow ?? 'outward';
    case 'adjust_item': {
      if (fallbackFlow) return fallbackFlow;
      const adjType = String(
        pickCoalesced(d, 'adjustment_type') ?? pickCoalesced(row, 'adjustment_type') ?? '',
      ).trim().toLowerCase();
      if (adjType === 'increase' || adjType === 'inward') return 'inward';
      if (adjType === 'decrease' || adjType === 'outward') return 'outward';
      return null;
    }
    default:
      return fallbackFlow;
  }
}

/**
 * When action_id is a numeric epoch string (common for this API), use it as ms.
 * Skip UUID / opaque ids so we fall through to created_at (fixes wrong or missing ordering).
 */
function epochMsFromActionId(action_id: unknown): number | undefined {
  const s = String(action_id ?? '').trim();
  if (!/^\d{10,15}$/.test(s)) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) return undefined;
  return n < 1_000_000_000_000 ? n * 1000 : n;
}

function resolveActionTimestampMs(
  row: Record<string, unknown>,
  details: Record<string, unknown>,
): number | undefined {
  const fromActionId = epochMsFromActionId(row.action_id);
  /**
   * Prefer numeric epoch action_id first: this API sets action_id = Date.now() at write time;
   * created_at/updated_at can be edited or wrong on backfills, which breaks opening vs period.
   */
  const candidates: unknown[] = [
    ...(fromActionId !== undefined ? [fromActionId] : []),
    row.created_at,
    row.updated_at,
    row.createdAt,
    row.updatedAt,
    row.date,
    details.created_at,
    details.createdAt,
    details.updated_at,
    details.date,
    pickCoalesced(details, 'adjustment_date'),
    pickCoalesced(row, 'adjustment_date'),
    row.action_id,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return candidate < 1_000_000_000_000 ? candidate * 1000 : candidate;
    }

    const value = String(candidate ?? '').trim();
    if (!value) continue;

    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) {
      return asNumber < 1_000_000_000_000 ? asNumber * 1000 : asNumber;
    }

    const parsed = new Date(value).getTime();
    if (Number.isFinite(parsed)) return parsed;
  }

  return undefined;
}

/**
 * Query all actions of a given type via GSI, narrowed by institution.
 */
async function fetchActionsForType(
  actionType: MovementType,
  institutionId: string,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME!,
        IndexName: ACTION_TYPE_INDEX_NAME,
        KeyConditionExpression: 'action_type = :t',
        ExpressionAttributeValues: {
          ':t': actionType,
          ':i': institutionId,
        },
        FilterExpression: 'institutionId = :i',
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    out.push(...((res.Items ?? []) as Record<string, unknown>[]));
    exclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
  return out;
}

const YMD_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseYmdComponents(ymd: string): { y: number; m: number; d: number } | null {
  const m = YMD_ONLY.exec(ymd.trim());
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function ymdInTimeZone(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const year = parts.find((p) => p.type === 'year')?.value ?? '0000';
  const month = parts.find((p) => p.type === 'month')?.value ?? '00';
  const day = parts.find((p) => p.type === 'day')?.value ?? '00';
  return `${year}-${month}-${day}`;
}

/** First instant (UTC ms) when the calendar shows `ymd` in `timeZone`. */
function zonedDayStartMs(ymd: string, timeZone: string): number {
  if (timeZone === 'UTC') {
    const p = parseYmdComponents(ymd);
    if (!p) return NaN;
    return Date.UTC(p.y, p.m - 1, p.d, 0, 0, 0, 0);
  }
  const p = parseYmdComponents(ymd);
  if (!p) return NaN;
  let lo = Date.UTC(p.y, p.m - 1, p.d, 0, 0, 0, 0) - 48 * 60 * 60 * 1000;
  let hi = Date.UTC(p.y, p.m - 1, p.d, 0, 0, 0, 0) + 48 * 60 * 60 * 1000;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const my = ymdInTimeZone(mid, timeZone);
    if (my < ymd) lo = mid + 1;
    else hi = mid;
  }
  if (ymdInTimeZone(lo, timeZone) !== ymd) {
    lo = Date.UTC(p.y, p.m - 1, p.d, 0, 0, 0, 0) - 10 * 24 * 60 * 60 * 1000;
    hi = Date.UTC(p.y, p.m - 1, p.d, 0, 0, 0, 0) + 10 * 24 * 60 * 60 * 1000;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const my = ymdInTimeZone(mid, timeZone);
      if (my < ymd) lo = mid + 1;
      else hi = mid;
    }
  }
  return ymdInTimeZone(lo, timeZone) === ymd ? lo : NaN;
}

function addOneCalendarDayYmd(ymd: string): string {
  const p = parseYmdComponents(ymd)!;
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function subtractOneCalendarDayYmd(ymd: string): string {
  const p = parseYmdComponents(ymd)!;
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d - 1));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function pickLaterSnapshot(
  a: { ms: number; qty: number } | undefined,
  b: { ms: number; qty: number } | undefined,
): { ms: number; qty: number } | undefined {
  if (!a) return b;
  if (!b) return a;
  return a.ms >= b.ms ? a : b;
}

/** Last instant (UTC ms) of calendar `ymd` in `timeZone`. */
function zonedDayEndMsInclusive(ymd: string, timeZone: string): number {
  if (timeZone === 'UTC') {
    const p = parseYmdComponents(ymd);
    if (!p) return NaN;
    return Date.UTC(p.y, p.m - 1, p.d, 23, 59, 59, 999);
  }
  const next = addOneCalendarDayYmd(ymd);
  const nextStart = zonedDayStartMs(next, timeZone);
  return Number.isFinite(nextStart) ? nextStart - 1 : NaN;
}

function parseMsRange(
  event: APIGatewayProxyEvent,
): { ok: true; startMs: number; endMs: number; reportTimeZone?: string } | { ok: false; message: string } {
  const q = event.queryStringParameters ?? {};
  let startMs = NaN;
  let endMs = NaN;

  const fromDate = q.fromDate ?? q.startDate ?? q.startdate;
  const toDate = q.toDate ?? q.endDate ?? q.enddate;
  const timeZoneRaw = (q.timeZone ?? q.tz ?? 'Asia/Kolkata').trim();
  const timeZone = timeZoneRaw || 'Asia/Kolkata';

  let reportTimeZone: string | undefined;

  if (fromDate) {
    const raw = String(fromDate).trim();
    if (YMD_ONLY.test(raw)) {
      startMs = zonedDayStartMs(raw, timeZone);
      reportTimeZone = timeZone;
    }
  }
  if (!Number.isFinite(startMs) && fromDate) {
    const parsed = new Date(String(fromDate).trim()).getTime();
    if (!Number.isNaN(parsed)) {
      const d = new Date(parsed);
      d.setHours(0, 0, 0, 0);
      startMs = d.getTime();
    }
  }
  if (!Number.isFinite(startMs) && q.startMs != null) {
    startMs = parseInt(String(q.startMs), 10);
  }

  if (toDate) {
    const raw = String(toDate).trim();
    if (YMD_ONLY.test(raw)) {
      endMs = zonedDayEndMsInclusive(raw, timeZone);
      reportTimeZone = timeZone;
    }
  }
  if (!Number.isFinite(endMs) && toDate) {
    const d = new Date(String(toDate).trim());
    if (!Number.isNaN(d.getTime())) {
      d.setHours(23, 59, 59, 999);
      endMs = d.getTime();
    }
  }
  if (!Number.isFinite(endMs) && q.endMs != null) {
    endMs = parseInt(String(q.endMs), 10);
  }

  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return {
      ok: false,
      message:
        'Provide startMs and endMs (epoch milliseconds), or fromDate and toDate (ISO date strings), inclusive range.',
    };
  }
  if (startMs > endMs) {
    return { ok: false, message: 'startMs/fromDate must be <= endMs/toDate' };
  }
  return { ok: true, startMs, endMs, ...(reportTimeZone !== undefined ? { reportTimeZone } : {}) };
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId path parameter is required' }),
      };
    }

    const range = parseMsRange(event);
    if (!range.ok) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: ('message' in range ? range.message : 'Invalid range') }) };
    }

    const { startMs, endMs, reportTimeZone } = range;

    const q = event.queryStringParameters ?? {};
    const openingTz = (reportTimeZone ?? (q.timeZone ?? q.tz ?? 'Asia/Kolkata')).trim() || 'Asia/Kolkata';
    const rangeStartYmd = ymdInTimeZone(startMs, openingTz);
    const prevCalendarYmd = subtractOneCalendarDayYmd(rangeStartYmd);
    const endOfPrevCalendarDayMs = zonedDayEndMsInclusive(prevCalendarYmd, openingTz);

    const operationLocationRaw = q.operationLocation ?? q.loc ?? q.operation_location;
    const operationLocation = normalizeLocation(operationLocationRaw);

    const storeIdRaw = q.storeId ?? q.store_id ?? q.store;
    const storeId = storeIdRaw ? String(storeIdRaw).trim() : undefined;
    const storeNameRaw = q.storeName ?? q.store_name;
    const storeName = storeNameRaw ? String(storeNameRaw).trim() : undefined;

    const rows: Record<string, unknown>[] = [];
    for (const t of MOVEMENT_TYPES) {
      const batch = await fetchActionsForType(t, institutionId);
      rows.push(...batch);
    }

    const starts = itemHistoryStarts(rows);

    /** Latest `new_total_qty` with ms strictly before range start. */
    const openingSnapshotBeforeStartByItem = new Map<string, { ms: number; qty: number }>();
    /** Latest `new_total_qty` on the calendar day before range start (report TZ), through end of that day. */
    const openingSnapshotPrevCalendarDayByItem = new Map<string, { ms: number; qty: number }>();

    /** Earliest movement in [startMs, endMs] per item (for same-day opening bootstrap from issues). */
    const firstInRangeEventByItem = new Map<
      string,
      { ms: number; actionType: string; row: Record<string, unknown> }
    >();

    type ItemAgg = {
      itemId: string;
      /** Ledger before start, or overridden by latest pre-range new_total_qty when present. */
      openingBalance: number;
      inward: number;
      outward: number;
      manualOutward: number;
    };

    const byItem = new Map<string, ItemAgg>();

    /** Avoid double outward when inventory API wrote issue_item and UI also logged create_Issue. */
    const issueItemDedupeKeys = new Set<string>();

    for (const row of rows) {
      if (String(row.action_type ?? '') !== 'issue_item') continue;
      const details = parseDetails(row.action_details);
      const ms = resolveActionTimestampMs(row, details);
      if (ms === undefined) continue;
      const itemId = resolveItemId(row, details);
      if (!itemId) continue;
      const qty = getQuantity('issue_item', row);
      if (qty <= 0) continue;
      const located = resolveActionLocationAndStore(row, details);
      if (
        !movementMatchesFilters(
          {
            qty,
            direction: 'outward',
            ...(located.locNorm !== undefined ? { locNorm: located.locNorm } : {}),
            ...(located.storeId !== undefined ? { storeId: located.storeId } : {}),
          },
          operationLocation,
          storeId,
          storeName,
        )
      ) {
        continue;
      }
      const challan = String(
        details.challan_no ??
          details.challan_id ??
          row.challan_id ??
          row.challanId ??
          '',
      ).trim();
      const day = ymdInTimeZone(ms, openingTz);
      issueItemDedupeKeys.add(`${itemId}|${challan}|${qty}|${day}`);
    }

    function ensureItemAgg(id: string): ItemAgg {
      let agg = byItem.get(id);
      if (!agg) {
        agg = { itemId: id, openingBalance: 0, inward: 0, outward: 0, manualOutward: 0 };
        byItem.set(id, agg);
      }
      return agg;
    }

    for (const row of rows) {
      const details = parseDetails(row.action_details);
      const ms = resolveActionTimestampMs(row, details);
      if (ms === undefined) continue;

      const actionType = String(row.action_type ?? '');
      const contributions = getMovementContributions(actionType, row, details);
      if (contributions.length === 0) continue;

      const snapQty = parseNewTotalQty(row, details, storeId, storeName);

      for (const c of contributions) {
        const itemId =
          (c.itemId && String(c.itemId).trim()) ||
          resolveItemId(row, details);
        if (!itemId || isFromEarlierItem(starts, itemId, row)) continue;

        if (!movementMatchesFilters(c, operationLocation, storeId, storeName)) {
          continue;
        }

        if (actionType === 'create_Issue' && c.direction === 'outward') {
          const challan = String(
            details.challan_id ??
              details.challanId ??
              row.challan_id ??
              row.challanId ??
              '',
          ).trim();
          const day = ymdInTimeZone(ms, openingTz);
          const dedupeKey = `${itemId}|${challan}|${c.qty}|${day}`;
          if (issueItemDedupeKeys.has(dedupeKey)) continue;
        }

        if (ms < startMs && snapQty !== undefined) {
          const prev = openingSnapshotBeforeStartByItem.get(itemId);
          if (!prev || ms > prev.ms) {
            openingSnapshotBeforeStartByItem.set(itemId, { ms, qty: snapQty });
          }
        }

        if (
          snapQty !== undefined &&
          Number.isFinite(endOfPrevCalendarDayMs) &&
          ymdInTimeZone(ms, openingTz) === prevCalendarYmd &&
          ms <= endOfPrevCalendarDayMs
        ) {
          const prev = openingSnapshotPrevCalendarDayByItem.get(itemId);
          if (!prev || ms > prev.ms) {
            openingSnapshotPrevCalendarDayByItem.set(itemId, { ms, qty: snapQty });
          }
        }

        if (ms >= startMs && ms <= endMs) {
          const prevEv = firstInRangeEventByItem.get(itemId);
          if (!prevEv || ms < prevEv.ms) {
            firstInRangeEventByItem.set(itemId, { ms, actionType, row });
          }
        }

        const agg = ensureItemAgg(itemId);
        const signed = c.direction === 'inward' ? c.qty : -c.qty;

        if (ms < startMs) {
          agg.openingBalance += signed;
        } else if (ms <= endMs) {
          if (c.direction === 'inward') {
            agg.inward += c.qty;
          } else {
            agg.outward += c.qty;
            if (isManualIssueAction(row, details)) agg.manualOutward += c.qty;
          }
        }
      }
    }

    for (const agg of byItem.values()) {
      const merged = pickLaterSnapshot(
        openingSnapshotBeforeStartByItem.get(agg.itemId),
        openingSnapshotPrevCalendarDayByItem.get(agg.itemId),
      );
      if (merged !== undefined) {
        agg.openingBalance = merged.qty;
      }
    }

    for (const agg of byItem.values()) {
      if (agg.openingBalance !== 0) continue;
      const ev = firstInRangeEventByItem.get(agg.itemId);
      if (!ev || ev.actionType !== 'issue_item') continue;
      const d = parseDetails(ev.row.action_details);
      const afterQty = parseNewTotalQty(ev.row, d, storeId, storeName);
      if (afterQty === undefined) continue;
      const issued = getQuantity('issue_item', ev.row);
      if (issued <= 0) continue;
      agg.openingBalance = afterQty + issued;
    }

    const items = Array.from(byItem.values())
      .filter((it) => it.openingBalance !== 0 || it.inward !== 0 || it.outward !== 0 || it.manualOutward !== 0)
      .map((it) => ({
        ...it,
        closingBalance: it.openingBalance + it.inward - it.outward,
      }))
      .sort((a, b) => a.itemId.localeCompare(b.itemId));

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        institutionId,
        startMs,
        endMs,
        ...(operationLocation !== undefined ? { operationLocation } : {}),
        ...(storeId !== undefined ? { storeId } : {}),
        items,
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'actions/item-movement-summary');
  }
};
