import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

/** Max items per request (DynamoDB can handle parallel updates; keep bounded for API/Lambda). */
const MAX_BATCH_ITEMS = 100;

export type GroupAllocation = {
  group_id: string;
  quantity: number;
};

function normalizeAllocations(raw: unknown): GroupAllocation[] | null {
  if (!Array.isArray(raw)) return null;
  const byGroup = new Map<string, number>();
  for (const row of raw) {
    if (!row || typeof row !== 'object') return null;
    const group_id = String((row as { group_id?: unknown }).group_id ?? '').trim();
    const q = (row as { quantity?: unknown }).quantity;
    const quantity = typeof q === 'number' && Number.isFinite(q) ? q : Number(q);
    if (!group_id || !Number.isFinite(quantity) || quantity < 0) return null;
    byGroup.set(group_id, (byGroup.get(group_id) ?? 0) + quantity);
  }
  return Array.from(byGroup.entries()).map(([group_id, quantity]) => ({ group_id, quantity }));
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const body = JSON.parse(event.body) as {
      institutionId?: string;
      items?: Array<{ item_id?: string; group_allocations?: unknown }>;
    };

    const institutionId = body.institutionId?.trim();
    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    if (!Array.isArray(body.items) || body.items.length === 0) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'items must be a non-empty array' }),
      };
    }

    if (body.items.length > MAX_BATCH_ITEMS) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({
          error: `items length must be at most ${MAX_BATCH_ITEMS}`,
        }),
      };
    }

    const now = new Date().toISOString();
    const tasks = body.items.map(async (row, index) => {
      const item_id = typeof row.item_id === 'string' ? row.item_id.trim() : '';
      if (!item_id) {
        return {
          index,
          item_id: row.item_id,
          ok: false as const,
          error: 'item_id is required',
        };
      }

      const allocations = normalizeAllocations(row.group_allocations);
      if (allocations === null) {
        return {
          index,
          item_id,
          ok: false as const,
          error:
            'group_allocations must be an array of { group_id: string, quantity: number >= 0 }',
        };
      }

      try {
        const result = await docClient.send(
          new UpdateCommand({
            TableName: TABLE_NAME!,
            Key: { institutionId, item_id },
            UpdateExpression:
              'SET #group_allocations = :group_allocations, #updated_at = :updated_at',
            ExpressionAttributeNames: {
              '#group_allocations': 'group_allocations',
              '#updated_at': 'updated_at',
            },
            ExpressionAttributeValues: {
              ':group_allocations': allocations,
              ':updated_at': now,
            },
            ReturnValues: 'ALL_NEW',
          }),
        );
        return {
          index,
          item_id,
          ok: true as const,
          attributes: result.Attributes,
        };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          index,
          item_id,
          ok: false as const,
          error: msg,
        };
      }
    });

    const settled = await Promise.all(tasks);

    const failed = settled.filter((r) => !r.ok);
    const updated = settled.filter((r) => r.ok).length;

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        institutionId,
        requested: body.items.length,
        updated,
        failed: failed.length,
        results: settled.sort((a, b) => a.index - b.index),
      }),
    };
  } catch (error) {
    console.error('batch group allocations:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
