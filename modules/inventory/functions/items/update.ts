import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { UpdateCommand, GetCommand, PutCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient, inventoryDynamoRegionLabel } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { HEADERS_JSON } from '../../../shared/list-params';
import {
  buildUpdateExpressionParts,
  prepareUpdatePayload,
} from '../../../shared/field-schema';

const docClient = inventoryDocClient;

const tableName = () =>
  process.env.STAGE === 'prod' ? process.env.ITEMS_TABLE : process.env.BETA_ITEMS_TABLE;

type StoreStocks = Record<string, Partial<Record<'bhubaneshwar' | 'bhwanipatna', number>>>;

function toNumber(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function deriveTotalsFromStoreStocks(storeStocks: StoreStocks): {
  bhubaneshwar: number;
  bhwanipatna: number;
  item_qty: number;
} {
  let bbs = 0;
  let bwp = 0;
  for (const storeId of Object.keys(storeStocks)) {
    const row = storeStocks[storeId];
    if (!row || typeof row !== 'object') continue;
    bbs += Math.max(0, toNumber(row.bhubaneshwar));
    bwp += Math.max(0, toNumber(row.bhwanipatna));
  }
  const total = bbs + bwp;
  return { bhubaneshwar: bbs, bhwanipatna: bwp, item_qty: total };
}

function normalizeLocationMap(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const id = String(k).trim();
    if (!id) continue;
    out[id] = Math.max(0, toNumber(v));
  }
  return Object.keys(out).length ? out : undefined;
}

function deriveStoreStocksFromLocation(location: Record<string, number>): StoreStocks {
  const out: StoreStocks = {};
  for (const [storeId, q] of Object.entries(location)) {
    out[storeId] = { bhubaneshwar: q, bhwanipatna: 0 };
  }
  return out;
}

function sumWarehouseQuantityValue(value: unknown): number {
  if (typeof value === 'number') return Math.max(0, toNumber(value));
  if (!value || typeof value !== 'object') return 0;
  return Object.values(value as Record<string, unknown>).reduce<number>(
    (sum, qty) => sum + Math.max(0, toNumber(qty)),
    0,
  );
}

function hasPerStoreWarehouseMaps(updateData: Record<string, unknown>): boolean {
  return (
    (updateData.bhubaneshwar != null && typeof updateData.bhubaneshwar === 'object')
    || (updateData.bhwanipatna != null && typeof updateData.bhwanipatna === 'object')
  );
}

function errorBody(
  error: string,
  detail?: string,
  extra?: Record<string, unknown>,
): string {
  return JSON.stringify({ error, ...(detail && { detail }), ...extra });
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const reqId = event.requestContext?.requestId ?? 'local';
  const stage = process.env.STAGE ?? 'unset';
  const resolvedTable = tableName();

  console.info('[items/update] start', {
    requestId: reqId,
    path: event.path,
    stageEnv: stage,
    dynamoRegion: inventoryDynamoRegionLabel,
    table: resolvedTable,
    tableEnvSet: !!resolvedTable,
  });

  try {
    const institutionId = event.pathParameters?.institutionId
      ? decodeURIComponent(event.pathParameters.institutionId)
      : undefined;
    const itemId = event.pathParameters?.itemId
      ? decodeURIComponent(event.pathParameters.itemId)
      : undefined;

    if (!institutionId || !itemId || !event.body) {
      console.warn('[items/update] missing params', { requestId: reqId, hasBody: !!event.body });
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: errorBody('Bad request', 'institutionId, itemId and request body are required'),
      };
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(event.body) as Record<string, unknown>;
    } catch {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: errorBody('Bad request', 'Request body must be valid JSON'),
      };
    }

    const renameTo = String(
      parsed.new_item_id ?? parsed.newItemId ?? '',
    ).trim();

    let updateData = prepareUpdatePayload(parsed);
    delete updateData.new_item_id;
    delete updateData.newItemId;

    const perStoreMaps = hasPerStoreWarehouseMaps(updateData);

    if (updateData.storeStocks && typeof updateData.storeStocks === 'object') {
      const derived = deriveTotalsFromStoreStocks(updateData.storeStocks as StoreStocks);
      updateData.bhubaneshwar = derived.bhubaneshwar;
      updateData.bhwanipatna = derived.bhwanipatna;
      updateData.item_qty = derived.item_qty;
    } else if (perStoreMaps) {
      const totalQty =
        sumWarehouseQuantityValue(updateData.bhubaneshwar)
        + sumWarehouseQuantityValue(updateData.bhwanipatna);
      updateData.item_qty = totalQty;
    } else {
      const locMap = normalizeLocationMap(updateData.location);
      if (locMap) {
        updateData.storeStocks = deriveStoreStocksFromLocation(locMap);
        const derived = deriveTotalsFromStoreStocks(updateData.storeStocks as StoreStocks);
        updateData.bhubaneshwar = derived.bhubaneshwar;
        updateData.bhwanipatna = derived.bhwanipatna;
        updateData.item_qty = derived.item_qty;
      }
    }

    delete updateData.qty;

    if (renameTo && renameTo !== itemId) {
      if (!/^[A-Za-z0-9._-]+$/.test(renameTo)) {
        return {
          statusCode: 400,
          headers: HEADERS_JSON,
          body: errorBody('Invalid item code', 'Item code can only contain letters, numbers, . _ -'),
        };
      }

      const existingNew = await docClient.send(new GetCommand({
        TableName: resolvedTable!,
        Key: { institutionId, item_id: renameTo },
      }));
      if (existingNew.Item) {
        return {
          statusCode: 409,
          headers: HEADERS_JSON,
          body: errorBody('Item code already exists', `An item with code "${renameTo}" already exists.`),
        };
      }

      const existingOld = await docClient.send(new GetCommand({
        TableName: resolvedTable!,
        Key: { institutionId, item_id: itemId },
      }));
      if (!existingOld.Item) {
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: errorBody('Item not found'),
        };
      }

      const now = new Date().toISOString();
      const renamedItem: Record<string, unknown> = {
        ...existingOld.Item,
        ...updateData,
        institutionId,
        item_id: renameTo,
        item_code: renameTo,
        updated_at: now,
      };
      delete renamedItem.new_item_id;
      delete renamedItem.newItemId;

      await docClient.send(new PutCommand({
        TableName: resolvedTable!,
        Item: renamedItem,
      }));
      await docClient.send(new DeleteCommand({
        TableName: resolvedTable!,
        Key: { institutionId, item_id: itemId },
      }));

      console.info('[items/update] renamed', {
        requestId: reqId,
        institutionId,
        from: itemId,
        to: renameTo,
      });

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify(renamedItem),
      };
    }

    const { updateExpressions, expressionAttributeNames, expressionAttributeValues } =
      buildUpdateExpressionParts(updateData);

    const receivedKeys = Object.keys(updateData);

    if (updateExpressions.length === 0) {
      console.warn('[items/update] no fields to update', {
        requestId: reqId,
        institutionId,
        itemId,
        receivedKeys,
        bodyLength: event.body.length,
        skippedBecauseKeyOnly: receivedKeys.length === 0,
      });
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: errorBody(
          'No updatable fields',
          'The path already identifies the item — the JSON body must include at least one attribute to change (e.g. rate, unit, category, name, group_allocations). Keys institutionId and item_id in the body are ignored.',
          {
            receivedKeys,
            hint: 'Send fields like { "rate": 10, "unit": "nos" } — not only institutionId/item_id.',
          },
        ),
      };
    }

    console.info('[items/update] applying', {
      requestId: reqId,
      institutionId,
      itemIdPrefix: `${itemId.slice(0, 24)}${itemId.length > 24 ? '…' : ''}`,
      fieldCount: updateExpressions.length,
      fields: receivedKeys,
    });

    const result = await docClient.send(
      new UpdateCommand({
        TableName: resolvedTable!,
        Key: {
          institutionId,
          item_id: itemId,
        },
        UpdateExpression: `SET ${updateExpressions.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      }),
    );

    console.info('[items/update] ok', { requestId: reqId, hasAttributes: !!result.Attributes });

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify(result.Attributes),
    };
  } catch (error) {
    const err = error as Error & { name?: string; __type?: string; $metadata?: { httpStatusCode?: number } };
    console.error('[items/update] failed', {
      requestId: reqId,
      name: err.name,
      message: err.message,
      type: err.__type,
      httpStatusCode: err.$metadata?.httpStatusCode,
      table: resolvedTable,
      dynamoRegion: inventoryDynamoRegionLabel,
      stageEnv: stage,
    });
    console.error('[items/update] stack', err.stack ?? error);
    return handleApiError(error, event, 'items/update');
  }
};
