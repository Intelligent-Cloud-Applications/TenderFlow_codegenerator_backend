import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import { prepareCreateRecord, validationErrorResponse } from '../../../shared/schemas';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.PURCHASE_ORDERS_TABLE
  : process.env.BETA_PURCHASE_ORDERS_TABLE;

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
    const institutionId = parsed.institutionId;
    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    const po_number =
      String(parsed.po_number ?? parsed.poNumber ?? '').trim()
      || `PO-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    const now = new Date().toISOString();
    const prep = prepareCreateRecord('purchase_orders', {
      ...parsed,
      institutionId,
      po_number,
      created_at: parsed.created_at ?? now,
      updated_at: now,
    });
    if (!prep.ok) {
      return { ...validationErrorResponse(prep), headers: HEADERS };
    }

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: prep.data,
      }),
    );

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify(prep.data),
    };
  } catch (error) {
    return handleApiError(error, event, 'purchase-orders/create');
  }
};
