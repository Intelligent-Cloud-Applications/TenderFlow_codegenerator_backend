import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { randomUUID } from 'crypto';
import { handleApiError } from '../../../shared/api-errors';
import { coalesceToSnakeCase } from '../../../shared/field-schema';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.RECONCILIATION_TABLE
  : process.env.BETA_RECONCILIATION_TABLE;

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

    const data = coalesceToSnakeCase(JSON.parse(event.body) as Record<string, unknown>, { deep: true });
    if (!data.institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    const reconciliation_id = String(data.reconciliation_id ?? `REC-${randomUUID()}`);
    const now = new Date().toISOString();
    const item = {
      ...data,
      institutionId: data.institutionId,
      reconciliation_id,
      status: data.status ?? 'pending',
      created_at: data.created_at ?? now,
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
    return handleApiError(error, event, 'reconciliations/create');
  }
};
