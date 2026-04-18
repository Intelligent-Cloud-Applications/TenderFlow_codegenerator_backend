import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ACTION_TYPE_INDEX_NAME } from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME =
  process.env.STAGE === 'prod' ? process.env.ACTIONS_TABLE : process.env.BETA_ACTIONS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

/**
 * Action types that move stock in/out; quantities are read from action_details (and top-level fallbacks).
 * - issue_item: outward
 * - return_item: inward
 * - adjust_item: use adjFlow (inward|outward) or adjustment_type (Increase|Decrease) in action_details
 * - adjustment_in / adjustment_out: batch-style adjustments
 */
const MOVEMENT_TYPES = [
  'issue_item',
  'return_item',
  'adjust_item',
  'adjustment_in',
  'adjustment_out',
] as const;

type MovementType = (typeof MOVEMENT_TYPES)[number];

function parseDetails(action_details: unknown): Record<string, unknown> {
  if (action_details == null) return {};
  if (typeof action_details === 'string') {
    try {
      return JSON.parse(action_details) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  if (typeof action_details === 'object') return action_details as Record<string, unknown>;
  return {};
}

function resolveOperationLocation(item: Record<string, unknown>): string | undefined {
  const top = item.operationLocation;
  if (typeof top === 'string' && top.trim()) return top.trim();
  const d = parseDetails(item.action_details);
  const w = d.warehouseId ?? d.warehouse_id;
  if (typeof w === 'string' && w.trim()) return w.trim();
  const loc = d.location;
  if (typeof loc === 'string' && loc.trim()) return loc.trim();
  return undefined;
}

function getQuantity(actionType: string, row: Record<string, unknown>): number {
  const d = parseDetails(row.action_details);
  switch (actionType) {
    case 'issue_item':
      return Number(d.qty_issued ?? row.qty_issued ?? 0) || 0;
    case 'return_item':
      return Number(d.qty_returned ?? row.qty_returned ?? 0) || 0;
    case 'adjust_item':
      return (
        Number(d.adjQty ?? row.adjQty ?? d.adjusted_qty ?? row.adjusted_qty ?? d.qty ?? 0) || 0
      );
    case 'adjustment_in':
    case 'adjustment_out':
      return Number(d.adjusted_qty ?? d.qty ?? row.quantity ?? 0) || 0;
    default:
      return 0;
  }
}

type MovementDirection = 'inward' | 'outward';

/**
 * Classifies how a row affects movement totals.
 * - return_item: always inward (stock returned to store).
 * - adjust_item: adjFlow/adj_flow on row or action_details (inward|outward), else adjustment_type Increase→inward, Decrease→outward.
 */
function getMovementDirection(
  actionType: string,
  row: Record<string, unknown>,
): MovementDirection | null {
  const d = parseDetails(row.action_details);
  switch (actionType) {
    case 'issue_item':
      return 'outward';
    case 'return_item':
      return 'inward';
    case 'adjustment_in':
      return 'inward';
    case 'adjustment_out':
      return 'outward';
    case 'adjust_item': {
      const flowRaw = row.adjFlow ?? row.adj_flow ?? d.adjFlow ?? d.adj_flow;
      if (typeof flowRaw === 'string') {
        const f = flowRaw.trim().toLowerCase();
        if (f === 'inward') return 'inward';
        if (f === 'outward') return 'outward';
      }
      const adjType = String(d.adjustment_type ?? row.adjustment_type ?? '').trim().toLowerCase();
      if (adjType === 'increase') return 'inward';
      if (adjType === 'decrease') return 'outward';
      return null;
    }
    default:
      return null;
  }
}

function actionIdInRange(actionId: unknown, startMs: number, endMs: number): boolean {
  if (actionId == null) return false;
  const n = typeof actionId === 'number' ? actionId : Number(String(actionId).trim());
  if (!Number.isFinite(n)) return false;
  return n >= startMs && n <= endMs;
}

/**
 * Query all actions of a given type via GSI, then narrow by institution, epoch action_id range, and itemId.
 */
async function fetchActionsForType(
  actionType: MovementType,
  institutionId: string,
  startStr: string,
  endStr: string,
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
          ':s': startStr,
          ':e': endStr,
        },
        FilterExpression:
          'institutionId = :i AND attribute_exists(itemId) AND action_id >= :s AND action_id <= :e',
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    out.push(...((res.Items ?? []) as Record<string, unknown>[]));
    exclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
  return out;
}

function parseMsRange(event: APIGatewayProxyEvent): { ok: true; startMs: number; endMs: number } | { ok: false; message: string } {
  const q = event.queryStringParameters ?? {};
  let startMs = q.startMs != null ? parseInt(String(q.startMs), 10) : NaN;
  let endMs = q.endMs != null ? parseInt(String(q.endMs), 10) : NaN;

  if (!Number.isFinite(startMs) && q.fromDate) {
    startMs = new Date(q.fromDate).getTime();
  }
  if (!Number.isFinite(endMs) && q.toDate) {
    const d = new Date(q.toDate);
    if (!Number.isNaN(d.getTime())) {
      d.setHours(23, 59, 59, 999);
      endMs = d.getTime();
    }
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
  return { ok: true, startMs, endMs };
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
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: range.message }) };
    }

    const { startMs, endMs } = range;
    const startStr = String(startMs);
    const endStr = String(endMs);

    const q = event.queryStringParameters ?? {};
    const operationLocationRaw = q.operationLocation ?? q.loc ?? q.operation_location;
    const operationLocation =
      typeof operationLocationRaw === 'string' && operationLocationRaw.trim()
        ? operationLocationRaw.trim()
        : undefined;

    const rows: Record<string, unknown>[] = [];
    for (const t of MOVEMENT_TYPES) {
      const batch = await fetchActionsForType(t, institutionId, startStr, endStr);
      rows.push(...batch);
    }

    type ItemAgg = {
      itemId: string;
      inward: number;
      outward: number;
      actions: Array<{
        action_id: string;
        action_type: string;
        quantity: number;
        direction: MovementDirection;
        operationLocation?: string;
      }>;
    };

    const byItem = new Map<string, ItemAgg>();

    for (const row of rows) {
      if (!actionIdInRange(row.action_id, startMs, endMs)) continue;

      const itemIdRaw = row.itemId ?? parseDetails(row.action_details).item_id;
      const itemId = itemIdRaw != null ? String(itemIdRaw).trim() : '';
      if (!itemId) continue;

      const actionType = String(row.action_type ?? '');
      const direction = getMovementDirection(actionType, row);
      if (!direction) continue;

      const loc = resolveOperationLocation(row);
      if (operationLocation !== undefined) {
        if (loc !== operationLocation) continue;
      }

      const qty = getQuantity(actionType, row);
      let agg = byItem.get(itemId);
      if (!agg) {
        agg = { itemId, inward: 0, outward: 0, actions: [] };
        byItem.set(itemId, agg);
      }
      if (direction === 'inward') agg.inward += qty;
      else agg.outward += qty;
      agg.actions.push({
        action_id: String(row.action_id ?? ''),
        action_type: actionType,
        quantity: qty,
        direction,
        ...(loc !== undefined ? { operationLocation: loc } : {}),
      });
    }

    const items = Array.from(byItem.values()).sort((a, b) => a.itemId.localeCompare(b.itemId));

    const totals = items.reduce(
      (acc, it) => {
        acc.inward += it.inward;
        acc.outward += it.outward;
        return acc;
      },
      { inward: 0, outward: 0 },
    );

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        institutionId,
        startMs,
        endMs,
        ...(operationLocation !== undefined ? { operationLocation } : {}),
        totals,
        items,
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'actions/item-movement-summary');
  }
};
