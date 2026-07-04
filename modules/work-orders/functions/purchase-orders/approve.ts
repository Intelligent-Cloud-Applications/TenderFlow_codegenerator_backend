import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import { pickCoalesced } from '../../../shared/field-schema';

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
    const institutionId = event.pathParameters?.institutionId
      ? decodeURIComponent(event.pathParameters.institutionId)
      : '';
    const poNumber = event.pathParameters?.poNumber
      ? decodeURIComponent(event.pathParameters.poNumber)
      : '';

    if (!institutionId || !poNumber) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and poNumber are required' }),
      };
    }

    const body = event.body ? (JSON.parse(event.body) as Record<string, unknown>) : {};
    const approved_by = String(pickCoalesced(body, 'approved_by') ?? 'system');

    const result = await docClient.send(new UpdateCommand({
      TableName: TABLE_NAME!,
      Key: {
        institutionId,
        po_number: poNumber,
      },
      UpdateExpression:
        'SET #status = :status, #approved_by = :approved_by, #approved_at = :approved_at, #updated_at = :updated_at',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#approved_by': 'approved_by',
        '#approved_at': 'approved_at',
        '#updated_at': 'updated_at',
      },
      ExpressionAttributeValues: {
        ':status': 'approved',
        ':approved_by': approved_by,
        ':approved_at': new Date().toISOString(),
        ':updated_at': new Date().toISOString(),
      },
      ReturnValues: 'ALL_NEW',
    }));

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify(result.Attributes),
    };
  } catch (error) {
    return handleApiError(error, event, 'purchase-orders/approve');
  }
};
