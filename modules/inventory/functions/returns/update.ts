import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  GetCommand,
  UpdateCommand,
  TransactWriteCommand,
  BatchGetCommand,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { applyClusterLink } from '../../cluster-link';
import { handleApiError } from '../../../shared/api-errors';
import { syncRecordCounter } from '../../../shared/work-order-counters';
import {
  buildUpdateExpressionParts,
  prepareUpdatePayload,
} from '../../../shared/field-schema';
import { buildStoreStockDeltaUpdate } from '../../store-stock-mutation';
import { putReturnItemActions } from './create';
import { resolveStoreIdForInstitution } from '../../store-resolution';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_RETURN_TABLE
  : process.env.BETA_STOCK_RETURN_TABLE;

const ITEMS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

function resolveWarehouseStockField(warehouseId: string): 'bhubaneshwar' | 'bhwanipatna' {
  const n = String(warehouseId ?? '').trim().toLowerCase();
  if (n === 'bwp1' || n.includes('bwp') || n.includes('bhawan') || n.includes('bhwanipatna')) {
    return 'bhwanipatna';
  }
  return 'bhubaneshwar';
}

function aggregateReturnQuantities(materials: unknown): { item_id: string; qty: number }[] {
  if (!Array.isArray(materials)) return [];
  const byId = new Map<string, number>();
  for (const row of materials) {
    if (!row || typeof row !== 'object') continue;
    const m = row as Record<string, unknown>;
    const itemId = String(m.item_id ?? m.itemId ?? '').trim();
    if (!itemId) continue;
    const qtyRaw = m.qty_returned ?? m.qtyReturned ?? m.qty;
    const qty = typeof qtyRaw === 'number' ? qtyRaw : Number(qtyRaw);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    byId.set(itemId, (byId.get(itemId) ?? 0) + qty);
  }
  return [...byId.entries()].map(([item_id, qty]) => ({ item_id, qty }));
}

async function batchGetItems(
  institutionId: string,
  itemIds: string[],
): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < itemIds.length; i += 100) {
    const chunk = itemIds.slice(i, i + 100);
    const res = await docClient.send(
      new BatchGetCommand({
        RequestItems: {
          [ITEMS_TABLE!]: {
            Keys: chunk.map((item_id) => ({ institutionId, item_id })),
          },
        },
      }),
    );
    for (const row of res.Responses?.[ITEMS_TABLE!] ?? []) {
      out.set(String(row.item_id), row as Record<string, unknown>);
    }
  }
  return out;
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const returnIdRaw = event.pathParameters?.returnId;
    const returnId = returnIdRaw
      ? (() => {
          try {
            return decodeURIComponent(String(returnIdRaw).trim());
          } catch {
            return String(returnIdRaw).trim();
          }
        })()
      : undefined;

    if (!institutionId || !returnId || !event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId, returnId and body are required' }),
      };
    }

    const parsedBody = JSON.parse(event.body) as Record<string, unknown>;
    const existingRes = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME!,
        Key: { institutionId, return_id: returnId },
      }),
    );
    const existing = (existingRes.Item ?? {}) as Record<string, unknown>;
    if (!existingRes.Item) {
      return {
        statusCode: 404,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Return record not found' }),
      };
    }

    const updateData = prepareUpdatePayload(parsedBody);
    if ('cluster_id' in updateData) {
      const linked: Record<string, unknown> = { work_order_number: existing.work_order_number, ...updateData };
      const link = await applyClusterLink(institutionId, linked);
      if (!link.ok) {
        return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: link.error }) };
      }
      updateData.cluster_id = linked.cluster_id ?? '';
      updateData.cluster_name = linked.cluster_name ?? '';
    }
    const oldStatus = String(existing.status ?? '').trim().toLowerCase();
    const newStatus = String(updateData.status ?? existing.status ?? '').trim().toLowerCase();
    const wasDraft = oldStatus === 'draft';
    const isFinal = newStatus !== 'draft' && newStatus !== '';
    const stockAlreadyApplied = Boolean(existing.stock_applied);
    const shouldApplyStock = !stockAlreadyApplied && (
      (wasDraft && isFinal)
      || parsedBody.apply_stock === true
      || parsedBody.applyStock === true
    );

    const mergedRecord: Record<string, unknown> = {
      ...existing,
      ...updateData,
      institutionId,
      return_id: returnId,
    };

    if (shouldApplyStock) {
      const aggregated = aggregateReturnQuantities(mergedRecord.materials);
      if (aggregated.length > 0) {
        const warehouseId = String(
          mergedRecord.operation_location
          ?? mergedRecord.warehouse_location
          ?? mergedRecord.warehouseLocation
          ?? '',
        ).trim();
        if (!warehouseId) {
          return {
            statusCode: 400,
            headers: HEADERS,
            body: JSON.stringify({
              error: 'operationLocation or warehouse_location is required when finalizing a return',
            }),
          };
        }

        const storeIdRaw = await resolveStoreIdForInstitution(institutionId, mergedRecord)
          ?? String(mergedRecord.store_id ?? mergedRecord.storeId ?? '').trim();
        const storeId = storeIdRaw || undefined;
        const itemIds = aggregated.map((a) => a.item_id);
        const items = await batchGetItems(institutionId, itemIds);
        for (const id of itemIds) {
          if (!items.has(id)) {
            return {
              statusCode: 400,
              headers: HEADERS,
              body: JSON.stringify({ error: `Inventory item not found: ${id}` }),
            };
          }
        }

        const now = new Date().toISOString();
        const warehouseField = resolveWarehouseStockField(warehouseId);
        const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
          {
            Put: {
              TableName: TABLE_NAME!,
              Item: {
                ...mergedRecord,
                stock_applied: true,
                is_draft: false,
                updated_at: now,
              },
            },
          },
        ];

        for (const { item_id: iid, qty } of aggregated) {
          const row = items.get(iid)!;
          const built = buildStoreStockDeltaUpdate({
            item: row,
            institutionId,
            itemId: iid,
            warehouseField,
            storeId,
            delta: qty,
            now,
            itemsTable: ITEMS_TABLE!,
          });
          transactItems.push(built.transactItem);
        }

        await docClient.send(new TransactWriteCommand({ TransactItems: transactItems }));
        await syncRecordCounter(docClient, institutionId, 'return', existing, { ...mergedRecord, is_draft: false });

        try {
          await putReturnItemActions({
            data: mergedRecord,
            institutionId,
            warehouseId,
            storeId,
            return_id: returnId,
            now,
            newTotalQtyByItemId: new Map(),
            newStoreQtyByItemId: new Map(),
          });
        } catch (actionErr) {
          console.error('[returns/update] return_item action writes failed after successful return', actionErr);
        }

        return {
          statusCode: 200,
          headers: HEADERS,
          body: JSON.stringify({
            ...mergedRecord,
            stock_applied: true,
            is_draft: false,
            updated_at: now,
          }),
        };
      }
    }

    const { updateExpressions, expressionAttributeNames, expressionAttributeValues } =
      buildUpdateExpressionParts(updateData);

    if (updateExpressions.length === 0) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'No valid fields to update' }),
      };
    }

    updateExpressions.push('#updated_at = :updated_at');
    expressionAttributeNames['#updated_at'] = 'updated_at';
    expressionAttributeValues[':updated_at'] = new Date().toISOString();

    const result = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME!,
        Key: { institutionId, return_id: returnId },
        UpdateExpression: `SET ${updateExpressions.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      }),
    );

    await syncRecordCounter(docClient, institutionId, 'return', existing, result.Attributes);

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify(result.Attributes),
    };
  } catch (error) {
    return handleApiError(error, event, 'returns/update');
  }
};
