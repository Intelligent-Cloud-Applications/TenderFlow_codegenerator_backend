import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { coalesceToSnakeCase, pickCoalesced } from '../../../shared/field-schema';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STORE_MANAGEMENT_TABLE
  : process.env.BETA_STORE_MANAGEMENT_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const data = coalesceToSnakeCase(parsed);
    const institutionId = String(data.institutionId ?? '').trim();
    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    const now = new Date().toISOString();
    const store_id = String(pickCoalesced(parsed, 'store_id') ?? `STR-${randomUUID()}`).trim();
    const name = String(data.name ?? data.store_name ?? store_id).trim();

    const item: Record<string, unknown> = {
      ...data,
      institutionId,
      store_id,
      name,
      active: data.active !== false,
      created_at: typeof data.created_at === 'string' ? data.created_at : now,
      updated_at: now,
    };

    delete item.store_name;

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME!,
        Item: item,
      }),
    );

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify(item),
    };
  } catch (error) {
    return handleApiError(error, event, 'stores/create');
  }
};
