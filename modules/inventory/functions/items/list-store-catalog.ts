import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { HEADERS_JSON, formatListResponse, type ParsedListQuery } from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;

function resolveWarehouseStockField(warehouseId: string): 'bhubaneshwar' | 'bhwanipatna' {
  const n = String(warehouseId ?? '').trim().toLowerCase();
  if (n === 'bwp1' || n.includes('bwp') || n.includes('bhawan') || n.includes('bhwanipatna')) return 'bhwanipatna';
  return 'bhubaneshwar';
}

function parseQuery(event: APIGatewayProxyEvent): {
  limit: number;
  exclusiveStartKey: Record<string, unknown> | undefined;
  storeId: string;
  loc?: string;
} | { error: string } {
  const q = event.queryStringParameters ?? {};

  const storeId = String(q.storeId ?? q.store_id ?? q.store ?? q.vendor ?? '').trim();
  if (!storeId) return { error: 'storeId query parameter is required' };

  const loc = typeof q.loc === 'string' && q.loc.trim() ? q.loc.trim() : undefined;

  let limit = DEFAULT_LIMIT;
  if (q.limit) {
    const n = parseInt(String(q.limit), 10);
    if (Number.isFinite(n) && n >= 1) limit = Math.min(n, MAX_LIMIT);
  }

  let exclusiveStartKey: Record<string, unknown> | undefined;
  if (q.nextToken) {
    try {
      const json = Buffer.from(String(q.nextToken), 'base64url').toString('utf8');
      const parsed = JSON.parse(json) as Record<string, unknown>;
      if (parsed && Object.keys(parsed).length > 0) exclusiveStartKey = parsed;
    } catch {
      exclusiveStartKey = undefined;
    }
  }

  return { limit, exclusiveStartKey, storeId, loc };
}

function extractStoreQty(item: Record<string, unknown>, storeId: string, warehouseField?: 'bhubaneshwar' | 'bhwanipatna'): number {
  const ss = item.storeStocks;
  if (ss && typeof ss === 'object') {
    const store = (ss as Record<string, unknown>)[storeId];
    if (store && typeof store === 'object') {
      if (!warehouseField) {
        const bbs = Number((store as Record<string, unknown>).bhubaneshwar ?? 0) || 0;
        const bwp = Number((store as Record<string, unknown>).bhwanipatna ?? 0) || 0;
        return bbs + bwp;
      }
      return Number((store as Record<string, unknown>)[warehouseField] ?? 0) || 0;
    }
  }
  const loc = item.location;
  if (loc && typeof loc === 'object') {
    const fromLoc = Number((loc as Record<string, unknown>)[storeId] ?? 0) || 0;
    if (fromLoc > 0 || (storeId in (loc as Record<string, unknown>))) return fromLoc;
  }
  // Historical shape: bhwanipatna / bhubaneshwar are maps of storeId → qty
  const fields: Array<'bhwanipatna' | 'bhubaneshwar'> = warehouseField
    ? [warehouseField]
    : ['bhwanipatna', 'bhubaneshwar'];
  let total = 0;
  let found = false;
  for (const field of fields) {
    const map = item[field];
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      if (storeId in (map as Record<string, unknown>)) {
        found = true;
        total += Number((map as Record<string, unknown>)[storeId] ?? 0) || 0;
      }
    }
  }
  if (found) return total;
  return 0;
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId
      ? decodeURIComponent(event.pathParameters.institutionId)
      : undefined;
    if (!institutionId?.trim()) {
      return { statusCode: 400, headers: HEADERS_JSON, body: JSON.stringify({ error: 'institutionId path parameter is required' }) };
    }

    const parsed = parseQuery(event);
    if ('error' in parsed) {
      return { statusCode: 400, headers: HEADERS_JSON, body: JSON.stringify({ error: parsed.error }) };
    }

    const warehouseField = parsed.loc ? resolveWarehouseStockField(parsed.loc) : undefined;

    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME!,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId.trim() },
        ProjectionExpression: 'item_id, item_code, item_name, #nm, storeStocks, #locm, bhwanipatna, bhubaneshwar',
        ExpressionAttributeNames: { '#nm': 'name', '#locm': 'location' },
        Limit: parsed.limit,
        ExclusiveStartKey: parsed.exclusiveStartKey,
      }),
    );

    const rawItems = (res.Items ?? []) as Record<string, unknown>[];
    const items = rawItems.map((it) => {
      const item_id = String(it.item_id ?? '').trim();
      const item_code = String(it.item_code ?? item_id).trim();
      const item_name = String(it.item_name ?? it.name ?? '').trim();
      const qty = extractStoreQty(it, parsed.storeId, warehouseField);
      return {
        item_id,
        item_code,
        item_name,
        storeId: parsed.storeId,
        ...(parsed.loc ? { loc: parsed.loc } : {}),
        qty,
      };
    });

    const listStub = {
      limit: parsed.limit,
      exclusiveStartKey: undefined,
      offset: undefined,
      isSearchRoute: false,
      fromDate: undefined,
      toDate: undefined,
      search: undefined,
    } satisfies ParsedListQuery;

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatListResponse(items, res.LastEvaluatedKey, listStub),
    };
  } catch (error) {
    return handleApiError(error, event, 'items/list-store-catalog');
  }
};

