import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';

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

    const body = event.body ? JSON.parse(event.body) : {};
    const approvedBy = body.approvedBy || 'system';

    const result = await docClient.send(new UpdateCommand({
      TableName: TABLE_NAME!,
      Key: {
        institutionId,
        po_number: poNumber,
      },
      UpdateExpression:
        'SET #status = :status, #approvedBy = :approvedBy, #approvedAt = :approvedAt, #updated_at = :updated_at',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#approvedBy': 'approvedBy',
        '#approvedAt': 'approvedAt',
        '#updated_at': 'updated_at',
      },
      ExpressionAttributeValues: {
        ':status': 'approved',
        ':approvedBy': approvedBy,
        ':approvedAt': new Date().toISOString(),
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
    console.error('Error approving purchase order:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
