import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import { coalesceToSnakeCase, pickCoalesced } from '../../../shared/field-schema';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.VENDORS_TABLE
  : process.env.BETA_VENDORS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const parsed = event.body ? (JSON.parse(event.body) as Record<string, unknown>) : {};
    const data = coalesceToSnakeCase(parsed, { deep: true });
    const now = new Date().toISOString();

    const vendor_id = String(
      pickCoalesced(parsed, 'vendor_id')
      ?? `VENDOR-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    );

    const item = {
      ...data,
      institutionId: data.institutionId ?? '',
      vendor_id,
      created_at: data.created_at ?? now,
      updated_at: now,
    };

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: item,
      }),
    );

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify(item),
    };
  } catch (error) {
    return handleApiError(error, event, 'vendors/create');
  }
};
