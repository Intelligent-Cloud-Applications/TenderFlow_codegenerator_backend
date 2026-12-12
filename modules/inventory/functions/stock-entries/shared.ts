import { APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand, PutCommand, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import { inventoryDocClient } from '../../dynamo-client';
import { buildStoreStockDeltaUpdate } from '../../store-stock-mutation';
import { batchGetItems, resolveWarehouseStockField, runStockUpdateBatches } from '../purchase-entries/create';

export const ACTIONS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

export const ITEMS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

export const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

/** Audit rows written for every edit or delete; shown in the item passbook and closing stock details. */
export const STOCK_AUDIT_ACTION_TYPE = 'stock_audit';

/** Action types whose stock effect this module can reverse or change. */
export const EDITABLE_ACTION_TYPES = ['stock_entry', 'adjust_item', 'tata_receipt'] as const;

export function respond(statusCode: number, body: unknown): APIGatewayProxyResult {
  return { statusCode, headers: HEADERS, body: JSON.stringify(body) };
}

export function asRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      return asRecord(JSON.parse(raw));
    } catch {
      return {};
    }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
}

function firstText(...values: unknown[]): string {
  for (const v of values) {
    const s = String(v ?? '').trim();
    if (s) return s;
  }
  return '';
}

function firstNumber(...values: unknown[]): number {
  for (const v of values) {
    if (v === undefined || v === null || String(v).trim() === '') continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

export type EntryFacts = {
  actionType: string;
  itemId: string;
  storeId: string;
  warehouseId: string;
  flow: 'inward' | 'outward';
  qty: number;
  sourceRef: string;
};

/** What stock effect an action row has today. */
export function readEntryFacts(action: Record<string, unknown>): EntryFacts {
  const details = asRecord(action.action_details ?? action.actionDetails);
  const actionType = String(action.action_type ?? '');
  const flowText = firstText(details.adjustment_type, action.adj_flow, action.adjFlow, details.adj_flow, 'inward').toLowerCase();
  return {
    actionType,
    itemId: firstText(action.item_id, action.itemId, details.item_id, details.itemId),
    storeId: firstText(details.store_id, details.storeId, action.store_id, action.storeId),
    warehouseId: firstText(action.operation_location, action.operationLocation, details.warehouse_id, details.warehouseId, 'bwp1'),
    flow: flowText === 'outward' || flowText === 'decrease' ? 'outward' : 'inward',
    qty: firstNumber(action.adjusted_qty, action.adj_qty, action.adjQty, details.adjusted_qty, details.adj_qty, details.adjQty),
    sourceRef: firstText(action.source_id, details.voucher_no, details.invoice_number, action.details),
  };
}

export async function loadEditableAction(
  institutionId: string,
  actionId: string,
): Promise<{ error: APIGatewayProxyResult; action?: undefined } | { action: Record<string, unknown>; error?: undefined }> {
  const res = await inventoryDocClient.send(
    new GetCommand({ TableName: ACTIONS_TABLE!, Key: { institutionId, action_id: actionId } }),
  );
  const action = res.Item as Record<string, unknown> | undefined;
  if (!action) return { error: respond(404, { error: 'Entry not found' }) };
  const type = String(action.action_type ?? '');
  if (!(EDITABLE_ACTION_TYPES as readonly string[]).includes(type)) {
    return { error: respond(400, { error: `Entries of type ${type || 'unknown'} cannot be edited or deleted here` }) };
  }
  return { action };
}

/**
 * Moves one item's store stock by `delta` (positive adds). Returns a 409 response when
 * the change would take the store below zero, or null on success.
 */
export async function applyStockDelta(
  institutionId: string,
  facts: EntryFacts,
  delta: number,
  now: string,
): Promise<APIGatewayProxyResult | null> {
  if (delta === 0 || !facts.itemId) return null;
  const items = await batchGetItems(institutionId, [facts.itemId]);
  const item = items.get(facts.itemId);
  if (!item) return respond(404, { error: 'Item not found', missing_item_ids: [facts.itemId] });
  try {
    const built = buildStoreStockDeltaUpdate({
      item,
      institutionId,
      itemId: facts.itemId,
      warehouseField: resolveWarehouseStockField(facts.warehouseId),
      storeId: facts.storeId,
      delta,
      now,
      itemsTable: ITEMS_TABLE!,
    });
    await runStockUpdateBatches([built.transactItem] as NonNullable<TransactWriteCommandInput['TransactItems']>);
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith('INSUFFICIENT_STOCK:')) {
      const parts = message.split(':');
      return respond(409, {
        error: `Not enough stock to make this change (${parts[3] || 0} available, ${parts[2] || Math.abs(delta)} needed). Adjust or return stock first.`,
        code: 'INSUFFICIENT_STOCK',
        item_id: facts.itemId,
      });
    }
    throw error;
  }
}

export async function writeAudit(params: {
  institutionId: string;
  event: 'edited' | 'deleted';
  facts: EntryFacts;
  qtyBefore: number;
  qtyAfter: number;
  by: string;
  reason: string;
  sourceActionId: string;
  now: string;
}) {
  const { institutionId, event, facts, qtyBefore, qtyAfter, by, reason, sourceActionId, now } = params;
  const label = event === 'deleted' ? 'Deleted' : 'Edited';
  await inventoryDocClient.send(
    new PutCommand({
      TableName: ACTIONS_TABLE!,
      Item: {
        institutionId,
        action_id: `AUD-${Date.now()}-${randomUUID().slice(0, 8)}`,
        action_type: STOCK_AUDIT_ACTION_TYPE,
        source_type: facts.actionType,
        source_id: facts.sourceRef,
        action_status: 'Completed',
        action_by: by || 'unknown',
        adj_flow: 'none',
        adjusted_qty: 0,
        item_id: facts.itemId,
        itemId: facts.itemId,
        store_id: facts.storeId,
        operation_location: facts.warehouseId,
        details: `${label} ${facts.actionType.replace(/_/g, ' ')} (${facts.flow}) ${qtyBefore}${event === 'edited' ? ` -> ${qtyAfter}` : ''}${reason ? ` — ${reason}` : ''}`,
        created_at: now,
        updated_at: now,
        action_details: {
          audit_event: event,
          source_action_id: sourceActionId,
          source_action_type: facts.actionType,
          source_ref: facts.sourceRef,
          flow: facts.flow,
          qty_before: qtyBefore,
          qty_after: qtyAfter,
          store_id: facts.storeId,
          warehouse_id: facts.warehouseId,
          reason,
          performed_by: by || 'unknown',
          performed_at: now,
        },
      },
    }),
  );
}

export { inventoryDocClient };
