import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, DeleteCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_ADJUSTMENT_TABLE
  : process.env.BETA_STOCK_ADJUSTMENT_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const adjustmentId = event.pathParameters?.adjustmentId;

    if (!institutionId || !adjustmentId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and adjustmentId are required' }),
      };
    }

    await docClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME!,
        Key: {
          institutionId,
          adjustment_id: adjustmentId,
        },
      }),
    );

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({ message: 'Stock adjustment deleted successfully' }),
    };
  } catch (error) {
    console.error('Error deleting stock adjustment:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
