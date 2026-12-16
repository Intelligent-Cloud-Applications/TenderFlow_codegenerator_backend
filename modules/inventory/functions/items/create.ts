import { randomUUID } from 'crypto';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { coalesceToSnakeCase } from '../../../shared/field-schema';
import { validateWrite } from '../../../shared/schemas';
import { isItemCodeTaken } from '../../lib/item-code';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.ITEMS_TABLE 
  : process.env.BETA_ITEMS_TABLE;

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

/** When only `location: { storeId: qty }` is sent, map totals into Bhubaneswar bucket per store (split warehouses via `storeStocks`). */
function deriveStoreStocksFromLocation(location: Record<string, number>): StoreStocks {
  const out: StoreStocks = {};
  for (const [storeId, q] of Object.entries(location)) {
    out[storeId] = { bhubaneshwar: q, bhwanipatna: 0 };
  }
  return out;
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const item = coalesceToSnakeCase(parsed, { deep: true });

    const institutionId = item.institutionId;
    // The code is what the user types; the id is generated here and never changes.
    const item_code = String(item.item_code ?? item.item_id ?? '').trim();
    if (!institutionId || !item_code) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'institutionId and item_code are required' }),
      };
    }

    if (await isItemCodeTaken(TABLE_NAME!, String(institutionId), item_code)) {
      return {
        statusCode: 409,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: `An item with code "${item_code}" already exists.` }),
      };
    }
    const item_id = randomUUID();

    const locMap = normalizeLocationMap(item.location);
    let coercedStoreStocks: StoreStocks | undefined;
    if (item.storeStocks && typeof item.storeStocks === 'object') {
      coercedStoreStocks = item.storeStocks as StoreStocks;
    } else if (locMap) {
      coercedStoreStocks = deriveStoreStocksFromLocation(locMap);
    }

    const derived = coercedStoreStocks
      ? deriveTotalsFromStoreStocks(coercedStoreStocks)
      : undefined;

    const itemData: Record<string, unknown> = {
      ...item,
      institutionId,
      item_id,
      item_code,
      rate: item.rate ?? item.item_rate ?? 0,
      unit: item.unit ?? item.item_unit,
      category: item.category,
      ...(derived ? derived : {}),
      ...(coercedStoreStocks && !(parsed.storeStocks && typeof parsed.storeStocks === 'object')
        ? { storeStocks: coercedStoreStocks }
        : {}),
    };

    delete itemData.qty;
    delete itemData.itemId;

    const validated = validateWrite('items', itemData);
    if (!validated.success) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({
          error: 'Schema validation failed',
          entity: 'items',
          message: validated.message,
          details: validated.details,
        }),
      };
    }

    await docClient.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: validated.data,
    }));

    return {
      statusCode: 201,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify(validated.data),
    };
  } catch (error) {
    return handleApiError(error, event, 'items/create');
  }
};
