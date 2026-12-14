import { itemSupplyType } from '../../../shared/supply-type';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import {
  formatListResponse,
  HEADERS_JSON,
  type ParsedListQuery,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

/** Larger pages than default list (100); client uses nextToken to read the rest (e.g. 5000 rows). */
const DEFAULT_LITE_LIMIT = 600;
const MAX_LITE_LIMIT = 1000;

export type CatalogLiteRow = {
  item_id: string;
  item_code: string;
  item_name: string;
  category: string;
  supply_type: string;
  group_ids: string[];
};

function parseLiteQuery(event: APIGatewayProxyEvent): {
  limit: number;
  exclusiveStartKey: Record<string, unknown> | undefined;
} {
  const q = event.queryStringParameters ?? {};
  let limit = DEFAULT_LITE_LIMIT;
  if (q.limit) {
    const n = parseInt(String(q.limit), 10);
    if (Number.isFinite(n) && n >= 1) {
      limit = Math.min(n, MAX_LITE_LIMIT);
    }
  }
  let exclusiveStartKey: Record<string, unknown> | undefined;
  if (q.nextToken) {
    try {
      const json = Buffer.from(q.nextToken, 'base64url').toString('utf8');
      const parsed = JSON.parse(json) as Record<string, unknown>;
      if (parsed && Object.keys(parsed).length > 0) {
        exclusiveStartKey = parsed;
      }
    } catch {
      exclusiveStartKey = undefined;
    }
  }
  return { limit, exclusiveStartKey };
}

function extractGroupIds(raw: Record<string, unknown>): string[] {
  const ids = new Set<string>();

  const g = raw.groups;
  if (Array.isArray(g)) {
    for (const row of g) {
      if (row && typeof row === 'object') {
        const o = row as { groupId?: unknown; group_id?: unknown };
        const id = o.groupId ?? o.group_id;
        if (id != null && String(id).trim()) ids.add(String(id).trim());
      }
    }
  }

  const ga = raw.group_allocations;
  if (Array.isArray(ga)) {
    for (const row of ga) {
      if (row && typeof row === 'object') {
        const id = (row as { group_id?: unknown }).group_id;
        if (id != null && String(id).trim()) ids.add(String(id).trim());
      }
    }
  }

  const single = raw.group_id ?? raw.groupId;
  if (single != null && String(single).trim()) {
    ids.add(String(single).trim());
  }

  return Array.from(ids);
}

function toLiteRow(raw: Record<string, unknown>): CatalogLiteRow {
  const item_id = String(raw.item_id ?? '').trim();
  const item_code = String(raw.item_code ?? item_id).trim();
  const item_name = String(raw.item_name ?? raw.name ?? '').trim();
  return {
    item_id,
    item_code,
    item_name,
    category: String(raw.category ?? '').trim(),
    supply_type: itemSupplyType(raw),
    group_ids: extractGroupIds(raw),
  };
}

/**
 * GET /items/{institutionId}/catalog-lite?limit=500&nextToken=...
 * Returns item_id, item_code, item_name, and group_ids.
 * Uses DynamoDB ProjectionExpression to read less data per row.
 */
export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId
      ? decodeURIComponent(event.pathParameters.institutionId)
      : undefined;

    if (!institutionId?.trim()) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId path parameter is required' }),
      };
    }

    const { limit, exclusiveStartKey } = parseLiteQuery(event);

    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME!,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: {
          ':i': institutionId.trim(),
        },
        ProjectionExpression:
          'item_id, item_code, item_name, category, supply_type, #nm, #grps, group_allocations, group_id, groupId',
        ExpressionAttributeNames: {
          '#nm': 'name',
          '#grps': 'groups',
        },
        Limit: limit,
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );

    const rawItems = (res.Items ?? []) as Record<string, unknown>[];
    const items: CatalogLiteRow[] = rawItems.map(toLiteRow);

    const listStub = {
      limit,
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
    return handleApiError(error, event, 'items/list-catalog-lite');
  }
};
