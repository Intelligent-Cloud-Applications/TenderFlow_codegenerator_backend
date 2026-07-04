import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { randomUUID } from 'crypto';
import { handleApiError } from '../../../shared/api-errors';
import { coalesceToSnakeCase, pickCoalesced } from '../../../shared/field-schema';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.ITEMS_GROUP_TABLE
  : process.env.BETA_ITEMS_GROUP_TABLE;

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
    const data = coalesceToSnakeCase(parsed, { deep: true });
    if (!data.institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    const now = new Date().toISOString();
    const group_id = String(pickCoalesced(parsed, 'group_id') ?? `GRP-${randomUUID()}`);
    const item = {
      ...data,
      institutionId: data.institutionId as string,
      group_id,
      name: (data.name as string) ?? (data.group_name as string) ?? '',
      description: (data.description as string) ?? '',
      sort_order: typeof data.sort_order === 'number' ? data.sort_order : 0,
      created_at: (data.created_at as string) ?? now,
      updated_at: now,
    };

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
    return handleApiError(error, event, 'items-group/create');
  }
};
