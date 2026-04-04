import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, DeleteCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_RETURN_TABLE
  : process.env.BETA_STOCK_RETURN_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const returnId = event.pathParameters?.returnId;

    if (!institutionId || !returnId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and returnId are required' }),
      };
    }

    await docClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME!,
        Key: {
          institutionId,
          return_id: returnId,
        },
      }),
    );

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({ message: 'Stock return deleted successfully' }),
    };
  } catch (error) {
    console.error('Error deleting stock return:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
