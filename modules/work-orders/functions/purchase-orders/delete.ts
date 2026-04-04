import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, DeleteCommand } from '@aws-sdk/lib-dynamodb';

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

    await docClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME!,
        Key: {
          institutionId,
          po_number: poNumber,
        },
      }),
    );

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({ message: 'Purchase order deleted successfully' }),
    };
  } catch (error) {
    console.error('Error deleting purchase order:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
