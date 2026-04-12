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
 * Action types that may move stock in/out.
 * Includes canonical backend types and legacy/frontend-emitted types.
 */
const MOVEMENT_TYPES = [
  'issue_item',
  'return_item',
  'adjustment_in',
  'adjustment_out',
  'create_Issue',
  'update_Issue',
  'cancel_Issue',
  'create_Return',
  'update_Return',
  'cancel_Return',
  'complete_Return',
  'create_Reconciliation',
  'update_Reconciliation',
  'create_Adjustment',
  'update_Adjustment',
  'add_stock',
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

function toFiniteNumber(value: unknown): number {
  const parsed = Number(value);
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

function resolveOperationLocation(
  row: Record<string, unknown>,
  details: Record<string, unknown>,
  material?: Record<string, unknown>,
): string | undefined {
  return firstNonEmptyString(
    material?.operationLocation,
    material?.operation_location,
    material?.warehouse_location,
    material?.warehouseLocation,
    material?.warehouseId,
    material?.warehouse_id,
    material?.location,
    material?.issuing_location,
    material?.from_location,
    material?.source_location,
    material?.returned_from,
    material?.store_name,
    row.operationLocation,
    row.operation_location,
    row.warehouse_location,
    row.warehouseLocation,
    row.warehouseId,
    row.warehouse_id,
    row.location,
    row.issuing_location,
    row.from_location,
    row.source_location,
    row.returned_from,
    row.store_name,
    details.operationLocation,
    details.operation_location,
    details.warehouse_location,
    details.warehouseLocation,
    details.warehouseId,
    details.warehouse_id,
    details.location,
    details.issuing_location,
    details.from_location,
    details.source_location,
    details.returned_from,
    details.store_name,
  );
}

function resolveActionTimestampMs(
  row: Record<string, unknown>,
  details: Record<string, unknown>,
): number | undefined {
  const candidates: unknown[] = [
    row.action_id,
    row.created_at,
    row.createdAt,
    row.date,
    details.created_at,
    details.createdAt,
    details.date,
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

function parseMsRange(event: APIGatewayProxyEvent): { ok: true; startMs: number; endMs: number } | { ok: false; message: string } {
  const q = event.queryStringParameters ?? {};
  let startMs = q.startMs != null ? parseInt(String(q.startMs), 10) : NaN;
  let endMs = q.endMs != null ? parseInt(String(q.endMs), 10) : NaN;

  const fromDate = q.fromDate ?? q.startDate ?? q.startdate;
  const toDate = q.toDate ?? q.endDate ?? q.enddate;

  if (!Number.isFinite(startMs) && fromDate) {
    const parsed = new Date(fromDate).getTime();
    if (!Number.isNaN(parsed)) {
      const d = new Date(parsed);
      d.setHours(0, 0, 0, 0);
      startMs = d.getTime();
    }
  }
  if (!Number.isFinite(endMs) && toDate) {
    const d = new Date(toDate);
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

    const q = event.queryStringParameters ?? {};
    const operationLocationRaw = q.operationLocation ?? q.loc ?? q.operation_location;
    const operationLocation = normalizeLocation(operationLocationRaw);

    const rows: Record<string, unknown>[] = [];
    for (const t of MOVEMENT_TYPES) {
      const batch = await fetchActionsForType(t, institutionId);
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
        operationLocation?: string;
      }>;
    };

    const byItem = new Map<string, ItemAgg>();

    const upsertMovement = (
      itemIdRaw: unknown,
      qtyRaw: unknown,
      direction: 'inward' | 'outward',
      row: Record<string, unknown>,
      details: Record<string, unknown>,
      material?: Record<string, unknown>,
    ) => {
      const itemId = String(itemIdRaw ?? '').trim();
      const qty = toFiniteNumber(qtyRaw);
      if (!itemId || qty <= 0) return;

      const locRaw = resolveOperationLocation(row, details, material);
      const locNorm = normalizeLocation(locRaw);
      if (operationLocation && locNorm !== operationLocation) return;

      let agg = byItem.get(itemId);
      if (!agg) {
        agg = { itemId, inward: 0, outward: 0, actions: [] };
        byItem.set(itemId, agg);
      }

      if (direction === 'inward') agg.inward += qty;
      if (direction === 'outward') agg.outward += qty;

      agg.actions.push({
        action_id: String(row.action_id ?? row.id ?? ''),
        action_type: String(row.action_type ?? ''),
        quantity: qty,
        ...(locRaw ? { operationLocation: locRaw } : {}),
      });
    };

    for (const row of rows) {
      const details = parseDetails(row.action_details);
      const timestampMs = resolveActionTimestampMs(row, details);
      if (!Number.isFinite(timestampMs) || (timestampMs as number) < startMs || (timestampMs as number) > endMs) {
        continue;
      }

      const actionType = String(row.action_type ?? '');
      const materialsRaw = details.materials ?? details.items;
      const materials = Array.isArray(materialsRaw)
        ? materialsRaw.map((m) => (m && typeof m === 'object' ? (m as Record<string, unknown>) : {}))
        : [];

      if (actionType === 'issue_item') {
        upsertMovement(
          row.itemId ?? row.item_id ?? details.item_id ?? details.itemId,
          details.qty_issued ?? row.qty_issued ?? details.quantity ?? row.quantity ?? details.qty,
          'outward',
          row,
          details,
        );
        continue;
      }

      if (actionType === 'return_item') {
        upsertMovement(
          row.itemId ?? row.item_id ?? details.item_id ?? details.itemId,
          details.qty_returned ?? row.qty_returned ?? details.quantity ?? row.quantity ?? details.qty,
          'inward',
          row,
          details,
        );
        continue;
      }

      if (actionType === 'adjustment_in' || actionType === 'adjustment_out') {
        upsertMovement(
          row.itemId ?? row.item_id ?? details.item_id ?? details.itemId,
          details.adjusted_qty ?? details.qty ?? row.quantity ?? details.quantity,
          actionType === 'adjustment_in' ? 'inward' : 'outward',
          row,
          details,
        );
        continue;
      }

      if (actionType.includes('Issue') && actionType !== 'cancel_Issue') {
        if (materials.length > 0) {
          for (const material of materials) {
            upsertMovement(
              material.item_id ?? material.itemId ?? material.id ?? material.product_id ?? material.productId,
              material.qty_issued ?? material.quantity ?? material.qty,
              'outward',
              row,
              details,
              material,
            );
          }
        } else {
          upsertMovement(
            details.item_id ?? details.itemId ?? details.product_id ?? details.productId ?? row.itemId,
            details.qty_issued ?? details.quantity ?? details.qty,
            'outward',
            row,
            details,
          );
        }
        continue;
      }

      if (actionType.includes('Return') || actionType === 'cancel_Issue' || actionType === 'add_stock') {
        if (materials.length > 0) {
          for (const material of materials) {
            upsertMovement(
              material.item_id ?? material.itemId ?? material.id ?? material.product_id ?? material.productId,
              actionType === 'add_stock'
                ? material.qty_added ?? material.quantity ?? material.qty
                : material.qty_returned ?? material.quantity ?? material.qty,
              'inward',
              row,
              details,
              material,
            );
          }
        } else {
          upsertMovement(
            details.item_id ?? details.itemId ?? details.product_id ?? details.productId ?? row.itemId,
            actionType === 'add_stock'
              ? details.qty_added ?? details.quantity ?? details.qty
              : details.qty_returned ?? details.quantity ?? details.qty,
            'inward',
            row,
            details,
          );
        }
        continue;
      }

      if (actionType.includes('Reconciliation')) {
        if (materials.length > 0) {
          for (const material of materials) {
            upsertMovement(
              material.item_id ?? material.itemId ?? material.id ?? material.product_id ?? material.productId,
              material.quantity ?? material.qty ?? material.physical_qty,
              'inward',
              row,
              details,
              material,
            );
          }
        } else {
          upsertMovement(
            details.item_id ?? details.itemId ?? details.product_id ?? details.productId ?? row.itemId,
            details.quantity ?? details.qty ?? details.physical_qty,
            'inward',
            row,
            details,
          );
        }
        continue;
      }

      if (actionType.includes('Adjustment')) {
        const adjustmentRows = materials.length > 0 ? materials : [details];
        for (const adjustment of adjustmentRows) {
          const adjustmentType = String(adjustment.adjustment_type ?? details.adjustment_type ?? '').toLowerCase();
          const adjustedQty = toFiniteNumber(adjustment.adjusted_qty ?? adjustment.quantity ?? details.adjusted_qty ?? details.quantity);
          const oldQty = toFiniteNumber(adjustment.old_qty ?? adjustment.current_qty ?? details.old_qty ?? details.current_qty);
          const itemId =
            adjustment.item_id ??
            adjustment.itemId ??
            adjustment.id ??
            adjustment.product_id ??
            adjustment.productId ??
            details.item_id ??
            row.itemId;

          if (adjustedQty === 0 && !adjustmentType.includes('write-off')) {
            continue;
          }

          if (adjustmentType.includes('increase') || adjustmentType.includes('add')) {
            upsertMovement(itemId, adjustedQty, 'inward', row, details, adjustment);
            continue;
          }

          if (adjustmentType.includes('write-off') && !adjustmentType.includes('damage')) {
            const delta = adjustedQty - oldQty;
            if (delta === 0) continue;
            upsertMovement(itemId, Math.abs(delta), delta > 0 ? 'inward' : 'outward', row, details, adjustment);
            continue;
          }

          upsertMovement(itemId, adjustedQty, 'outward', row, details, adjustment);
        }
      }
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
