import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  ACTION_TYPE_INDEX_NAME,
  HEADERS_JSON,
  itemMatchesCaseInsensitiveSearch,
  parseListQuery,
  queryByItemId,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { isFromEarlierItem, itemHistoryStarts } from '../../../shared/item-history';
import { resolveWorkOrdersTable, workOrdersDocClient } from '../../dynamo-client';

const docClient = workOrdersDocClient;

const TABLE_NAME = resolveWorkOrdersTable(process.env.ACTIONS_TABLE, process.env.BETA_ACTIONS_TABLE);

const HEADERS = HEADERS_JSON;

const SEARCH_FIELDS = [
  'action_id',
  'action_type',
  'status',
  'work_order_number',
  'woNumber',
  'item_id',
  'itemId',
];

/**
 * Batch action types that may reference an item inside action_details.materials/items
 * rather than on the top-level itemId attribute.
 */
const PASSBOOK_BATCH_TYPES = [
  'adjustment_in',
  'adjustment_out',
  'purchase_entry',
  'return_item',
  'create_Reconciliation',
  'create_Issue',
  'issue_item',
  'adjust_item',
] as const;

function parseActionDetailsRecord(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  return {};
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function enrichActionItemForResponse(item: Record<string, unknown>): Record<string, unknown> {
  const type = String(item.action_type ?? '');
  if (type !== 'issue_item') return item;

  const details = parseActionDetailsRecord(item.action_details);
  const warehouseLoc = firstNonEmptyString(
    details.operationLocation,
    details.operation_location,
    details.warehouse_location,
    details.warehouseLocation,
    details.warehouseId,
    details.warehouse_id,
    item.operationLocation,
    item.operation_location,
    item.warehouse_location,
  );
  const siteOrTo = firstNonEmptyString(
    details.site_name,
    details.siteName,
    details.requesting_location,
    details.requestingLocation,
    item.site_name,
    item.siteName,
    item.requesting_location,
  );
  const issuedLocation =
    firstNonEmptyString(details.issued_location, details.issuedLocation) ?? siteOrTo ?? warehouseLoc;

  const merged: Record<string, unknown> = { ...details };
  if (warehouseLoc !== undefined) {
    if (merged.operationLocation === undefined) merged.operationLocation = warehouseLoc;
    if (merged.warehouse_location === undefined && merged.warehouseLocation === undefined) {
      merged.warehouse_location = warehouseLoc;
    }
    if (merged.warehouseId === undefined && merged.warehouse_id === undefined) {
      merged.warehouseId = warehouseLoc;
    }
  }
  if (siteOrTo !== undefined) {
    if (merged.site_name === undefined && merged.siteName === undefined) merged.site_name = siteOrTo;
    if (merged.requesting_location === undefined && merged.requestingLocation === undefined) {
      merged.requesting_location = siteOrTo;
    }
  }
  if (issuedLocation !== undefined) {
    merged.issued_location = issuedLocation;
  }

  return { ...item, action_details: merged };
}

function actionContainsItem(action: Record<string, unknown>, itemId: string): boolean {
  const topLevelItemId = String(action.item_id ?? action.itemId ?? '').trim();
  if (topLevelItemId === itemId) return true;

  const details = parseActionDetailsRecord(action.action_details ?? action.actionDetails);
  if (String(details.item_id ?? details.itemId ?? '').trim() === itemId) return true;

  const itemLists = [
    ...(Array.isArray(details.items) ? details.items : []),
    ...(Array.isArray(details.materials) ? details.materials : []),
  ];
  return itemLists.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const row = entry as Record<string, unknown>;
    return String(row.item_id ?? row.itemId ?? '').trim() === itemId;
  });
}

async function fetchAllActionsByItemId(
  institutionId: string,
  itemId: string,
  search?: string,
): Promise<Record<string, unknown>[]> {
  const all: Record<string, unknown>[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;

  do {
    const result = await queryByItemId(docClient, TABLE_NAME!, itemId, {
      limit: 100,
      exclusiveStartKey,
      search,
    }, {
      searchFields: SEARCH_FIELDS,
      institutionId,
    });
    all.push(...((result.Items ?? []) as Record<string, unknown>[]));
    exclusiveStartKey = result.LastEvaluatedKey;
  } while (exclusiveStartKey);

  return all;
}

async function fetchActionsForType(
  actionType: string,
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

const PASSBOOK_REPORT_TIME_ZONE = 'Asia/Kolkata';

function ymdInTimeZone(ms: number, timeZone: string = PASSBOOK_REPORT_TIME_ZONE): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function readVoucherRef(
  row: Record<string, unknown>,
  details: Record<string, unknown>,
  kind: 'issue' | 'return',
): string {
  const issueKeys = [
    'challan_no',
    'challanNo',
    'challan_id',
    'challanId',
    'challan_number',
    'challanNumber',
  ];
  const returnKeys = [
    'return_id',
    'returnId',
    'reconciliation_id',
    'reconciliationId',
    ...issueKeys,
  ];
  const keys = kind === 'issue' ? issueKeys : returnKeys;
  for (const key of keys) {
    const rowVal = row[key];
    if (typeof rowVal === 'string' && rowVal.trim()) return rowVal.trim();
    const detailVal = details[key];
    if (typeof detailVal === 'string' && detailVal.trim()) return detailVal.trim();
  }
  return '';
}

function readQtyFromMaterial(material: Record<string, unknown>, kind: 'issue' | 'return'): number {
  const keys =
    kind === 'issue'
      ? ['qty_issued', 'qtyIssued', 'quantity', 'qty', 'adjusted_qty', 'adjustedQty']
      : ['qty_returned', 'qtyReturned', 'quantity', 'qty', 'physical_qty', 'adjusted_qty', 'adjustedQty'];
  for (const key of keys) {
    const parsed = Number(material[key]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function actionTimestampMs(row: Record<string, unknown>): number {
  return new Date(String(row.created_at ?? row.createdAt ?? '')).getTime() || 0;
}

function movementDedupeKey(
  itemId: string,
  voucherRef: string,
  qty: number,
  rawDateMs: number,
): string | undefined {
  if (qty <= 0) return undefined;
  const day = ymdInTimeZone(rawDateMs);
  if (!day) return undefined;
  return `${itemId}|${voucherRef}|${qty}|${day}`;
}

function buildMovementDedupeKeys(
  actions: Record<string, unknown>[],
  itemId: string,
  actionType: 'issue_item' | 'return_item',
): Set<string> {
  const keys = new Set<string>();
  for (const row of actions) {
    if (String(row.action_type ?? '') !== actionType) continue;
    const details = parseActionDetailsRecord(row.action_details ?? row.actionDetails);
    const voucherRef = readVoucherRef(row, details, actionType === 'issue_item' ? 'issue' : 'return');
    const rawDateMs = actionTimestampMs(row);
    const topLevelItemId = String(row.item_id ?? row.itemId ?? '').trim();
    const materials = [
      ...(Array.isArray(details.materials) ? details.materials : []),
      ...(Array.isArray(details.items) ? details.items : []),
    ] as Record<string, unknown>[];

    if (materials.length === 0 && topLevelItemId === itemId) {
      const qty = readQtyFromMaterial({ ...row, ...details }, actionType === 'issue_item' ? 'issue' : 'return');
      const key = movementDedupeKey(itemId, voucherRef, qty, rawDateMs);
      if (key) keys.add(key);
      continue;
    }

    for (const material of materials) {
      if (!material || typeof material !== 'object') continue;
      const matItemId = String(material.item_id ?? material.itemId ?? '').trim();
      if (matItemId !== itemId) continue;
      const qty = readQtyFromMaterial(material, actionType === 'issue_item' ? 'issue' : 'return');
      const key = movementDedupeKey(itemId, voucherRef, qty, rawDateMs);
      if (key) keys.add(key);
    }
  }
  return keys;
}

/**
 * Batch headers (`create_Issue`, `create_Reconciliation`) duplicate line-level
 * movements (`issue_item`, `return_item`). Keep the line-level rows only.
 */
function dedupePassbookBatchHeaders(
  actions: Record<string, unknown>[],
  itemId: string,
): Record<string, unknown>[] {
  const issueItemKeys = buildMovementDedupeKeys(actions, itemId, 'issue_item');
  const returnItemKeys = buildMovementDedupeKeys(actions, itemId, 'return_item');

  return actions.filter((row) => {
    const actionType = String(row.action_type ?? '');
    const details = parseActionDetailsRecord(row.action_details ?? row.actionDetails);
    const rawDateMs = actionTimestampMs(row);

    if (actionType === 'create_Issue') {
      const voucherRef = readVoucherRef(row, details, 'issue');
      const materials = [
        ...(Array.isArray(details.materials) ? details.materials : []),
        ...(Array.isArray(details.items) ? details.items : []),
      ] as Record<string, unknown>[];
      const relevant = materials.filter(
        (material) => String(material.item_id ?? material.itemId ?? '').trim() === itemId,
      );
      if (relevant.length === 0) return true;
      return !relevant.every((material) => {
        const qty = readQtyFromMaterial(material, 'issue');
        const key = movementDedupeKey(itemId, voucherRef, qty, rawDateMs);
        return key ? issueItemKeys.has(key) : false;
      });
    }

    if (actionType === 'create_Reconciliation' && details.reconciliation_type === 'return') {
      const voucherRef = readVoucherRef(row, details, 'return');
      const materials = [
        ...(Array.isArray(details.materials) ? details.materials : []),
        ...(Array.isArray(details.items) ? details.items : []),
      ] as Record<string, unknown>[];
      const relevant = materials.filter(
        (material) => String(material.item_id ?? material.itemId ?? '').trim() === itemId,
      );
      if (relevant.length === 0) return true;
      return !relevant.every((material) => {
        const qty = readQtyFromMaterial(material, 'return');
        const key = movementDedupeKey(itemId, voucherRef, qty, rawDateMs);
        return key ? returnItemKeys.has(key) : false;
      });
    }

    return true;
  });
}

function mergePassbookActions(
  itemIndexRows: Record<string, unknown>[],
  batchRows: Record<string, unknown>[],
  itemId: string,
  search?: string,
): Record<string, unknown>[] {
  const searchTrim = search?.trim();
  const filteredBatch = searchTrim
    ? batchRows.filter((row) => itemMatchesCaseInsensitiveSearch(row, searchTrim, SEARCH_FIELDS))
    : batchRows;

  const seenActionIds = new Set<string>();
  const merged: Record<string, unknown>[] = [];

  for (const action of [...itemIndexRows, ...filteredBatch]) {
    const key = String(action.action_id ?? action.actionId ?? '').trim();
    if (!key || seenActionIds.has(key)) continue;
    seenActionIds.add(key);
    merged.push(action);
  }

  const deduped = dedupePassbookBatchHeaders(merged, itemId);

  return deduped.sort((a, b) => {
    const aDate = actionTimestampMs(a);
    const bDate = actionTimestampMs(b);
    return bDate - aDate;
  });
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = String(event.pathParameters?.institutionId ?? '').trim();
    const rawItemId = event.pathParameters?.itemId ?? '';
    let itemId = String(rawItemId).trim();
    try {
      itemId = decodeURIComponent(itemId).trim();
    } catch {
      itemId = String(rawItemId).trim();
    }

    if (!institutionId || !itemId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and itemId are required' }),
      };
    }

    const list = parseListQuery(event);

    const [itemIndexRows, createRows, ...batchTypeResults] = await Promise.all([
      fetchAllActionsByItemId(institutionId, itemId, list.search),
      fetchActionsForType('create_item', institutionId),
      ...PASSBOOK_BATCH_TYPES.map((actionType) => fetchActionsForType(actionType, institutionId)),
    ]);

    const batchMatches = batchTypeResults
      .flat()
      .filter((action) => actionContainsItem(action, itemId));

    const merged = mergePassbookActions(itemIndexRows, batchMatches, itemId, list.search);
    const starts = itemHistoryStarts(createRows);
    const actions = merged
      .filter((row) => !isFromEarlierItem(starts, itemId, row))
      .map((row) => enrichActionItemForResponse(row));

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        itemId,
        institutionId,
        actions,
        count: actions.length,
        ...(list.search ? { search: list.search } : {}),
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'actions/item-passbook');
  }
};
