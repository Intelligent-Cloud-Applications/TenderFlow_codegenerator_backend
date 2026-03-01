import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.STOCKS_TABLE 
  : process.env.BETA_STOCKS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const stockId = event.pathParameters?.stockId;
    const itemId = event.pathParameters?.itemId; // For /items/{institutionId}/{itemId}/stocks path
    const productId = event.queryStringParameters?.productId;

    // Get single stock by institutionId and stockId
    if (institutionId && stockId) {
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: { 
          institutionId,
          stock_id: stockId,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
          body: JSON.stringify({ error: 'Stock not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify(result.Item),
      };
    }
    // Get stocks for a specific item (from /items/{institutionId}/{itemId}/stocks path)
    else if (institutionId && itemId) {
      const result = await docClient.send(new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'institutionId = :institutionId',
        FilterExpression: 'product_id = :itemId',
        ExpressionAttributeValues: {
          ':institutionId': institutionId,
          ':itemId': itemId,
        },
      }));

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({
          institutionId,
          itemId,
          count: result.Items?.length || 0,
          stocks: result.Items || [],
        }),
      };
    }
    // Get all stocks for an institution (using Query - more efficient)
    else if (institutionId) {
      const result = await docClient.send(new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'institutionId = :institutionId',
        ...(productId && {
          FilterExpression: 'product_id = :productId',
        }),
        ExpressionAttributeValues: {
          ':institutionId': institutionId,
          ...(productId && { ':productId': productId }),
        },
      }));

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({
          institutionId,
          count: result.Items?.length || 0,
          stocks: result.Items || [],
        }),
      };
    }
    // Get all stocks (scan - use sparingly)
    else {
      const result = await docClient.send(new ScanCommand({
        TableName: TABLE_NAME,
      }));

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({
          count: result.Items?.length || 0,
          stocks: result.Items || [],
        }),
      };
    }
  } catch (error) {
    console.error('Error getting stock:', error);
    return {
      statusCode: 500,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
