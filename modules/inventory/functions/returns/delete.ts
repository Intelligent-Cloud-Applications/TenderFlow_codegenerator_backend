import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  BatchGetCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { syncRecordCounter } from '../../../shared/work-order-counters';
import { buildStoreStockDeltaUpdate } from '../../store-stock-mutation';
import { resolveStoreIdForInstitution } from '../../store-resolution';
import { callerRole, isSuperAdminRole } from '../../issue-type';
import { batchGetItems, resolveWarehouseStockField } from '../purchase-entries/create';
import { returnLedgerRows, returnStockApplied } from './shared';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_RETURN_TABLE
  : process.env.BETA_STOCK_RETURN_TABLE;

const ITEMS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

const ACTIONS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

const DELETE_WINDOW_MS = 24 * 60 * 60 * 1000;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

const respond = (statusCode: number, body: unknown): APIGatewayProxyResult => ({
  statusCode,
  headers: HEADERS,
  body: JSON.stringify(body),
});

/**
 * DELETE /stock-returns/{institutionId}/{returnId}?action_by=&role=
 *
 * Within 24 hours of creation, or any time for Super Admin. Takes the returned quantities back out
 * of store stock, removes the ledger rows closing stock reads, and records who deleted what.
 */
export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = decodeURIComponent(event.pathParameters?.institutionId ?? '').trim();
    const returnId = decodeURIComponent(event.pathParameters?.returnId ?? '').trim();
    if (!institutionId || !returnId) return respond(400, { error: 'institutionId and returnId are required' });

    const key = { institutionId, return_id: returnId };
    const existing = (await docClient.send(new GetCommand({ TableName: TABLE_NAME!, Key: key })))
      .Item as Record<string, unknown> | undefined;
    if (!existing) return respond(404, { error: 'Return record not found' });

    if (!isSuperAdminRole(callerRole(event as never))) {
      const createdMs = Date.parse(String(existing.created_at ?? ''));
      if (!Number.isFinite(createdMs) || Date.now() - createdMs > DELETE_WINDOW_MS) {
        return respond(403, { error: 'A return can be deleted only within 24 hours of creation (Super Admin can always delete).' });
      }
    }

    const quantities = new Map<string, number>();
    for (const raw of Array.isArray(existing.materials) ? existing.materials : []) {
      const m = (raw ?? {}) as Record<string, unknown>;
      const itemId = String(m.item_id ?? m.itemId ?? '').trim();
      const qty = Number(m.qty_returned ?? m.qtyReturned ?? m.qty);
      if (itemId && Number.isFinite(qty) && qty > 0) quantities.set(itemId, (quantities.get(itemId) ?? 0) + qty);
    }

    const now = new Date().toISOString();
    const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
      // The condition stops a second request from taking the stock out twice.
      { Delete: { TableName: TABLE_NAME!, Key: key, ConditionExpression: 'attribute_exists(return_id)' } },
    ];

    if (returnStockApplied(existing) && quantities.size > 0) {
      const warehouseId = String(existing.operation_location ?? existing.warehouse_location ?? '').trim();
      if (!warehouseId) return respond(400, { error: 'This return has no warehouse, so stock cannot be adjusted.' });
      const storeId = (await resolveStoreIdForInstitution(institutionId, existing))
        ?? (String(existing.store_id ?? existing.storeId ?? '').trim() || undefined);
      const items = await batchGetItems(institutionId, [...quantities.keys()]);
      try {
        for (const [itemId, qty] of quantities) {
          const item = items.get(itemId);
          if (!item) return respond(404, { error: `Inventory item not found: ${itemId}` });
          transactItems.push(buildStoreStockDeltaUpdate({
            item,
            institutionId,
            itemId,
            warehouseField: resolveWarehouseStockField(warehouseId),
            storeId,
            delta: -qty,
            now,
            itemsTable: ITEMS_TABLE!,
          }).transactItem);
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.startsWith('INSUFFICIENT_STOCK:')) {
          const parts = msg.split(':');
          return respond(409, {
            error: `Not enough stock to delete this return (${parts[3] || 0} available, ${parts[2] || 0} needed).`,
            code: 'INSUFFICIENT_STOCK',
            item_id: parts[1],
          });
        }
        throw e;
      }
    }

    // DynamoDB takes at most 100 writes in one transaction.
    for (let i = 0; i < transactItems.length; i += 100) {
      await docClient.send(new TransactWriteCommand({ TransactItems: transactItems.slice(i, i + 100) }));
    }
    await syncRecordCounter(docClient, institutionId, 'return', existing, undefined);

    const by = String(event.queryStringParameters?.action_by ?? '').trim() || 'unknown';
    if (ACTIONS_TABLE) {
      // Written first, so the record of the deletion exists even if the ledger clean-up fails.
      await docClient.send(new PutCommand({
        TableName: ACTIONS_TABLE,
        Item: {
          institutionId,
          action_id: `AUD-${Date.now()}-${randomUUID().slice(0, 8)}`,
          action_type: 'stock_audit',
          source_type: 'return',
          source_id: returnId,
          action_status: 'Completed',
          action_by: by,
          adj_flow: 'none',
          adjusted_qty: 0,
          details: `Deleted return ${returnId}: ${[...quantities].map(([id, qty]) => `${id} ${qty}`).join(', ') || 'no items'}`,
          created_at: now,
          updated_at: now,
          action_details: { audit_event: 'deleted', source_ref: returnId, source_action_type: 'return', deleted_record: existing, performed_by: by, performed_at: now },
        },
      }));
      for (const row of await returnLedgerRows(institutionId, returnId)) {
        await docClient.send(new DeleteCommand({
          TableName: ACTIONS_TABLE,
          Key: { institutionId, action_id: row.action_id as string },
        }));
      }
    }

    return respond(200, { message: 'Stock return deleted', return_id: returnId });
  } catch (error) {
    return handleApiError(error, event, 'returns/delete');
  }
};
