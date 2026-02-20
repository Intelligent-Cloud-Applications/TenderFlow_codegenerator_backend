import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, ScanCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_BOQS_TABLE 
  : process.env.BETA_TENDERFLOW_BOQS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const id = event.pathParameters?.id;
    const workOrderId = event.pathParameters?.workOrderId;

    if (id) {
      // Get single BOQ
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: { id },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
          body: JSON.stringify({ error: 'BOQ not found' }),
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
    } else if (workOrderId) {
      // Get BOQs by work order ID
      const result = await docClient.send(new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: 'workOrderId-index', // Assuming GSI exists
        KeyConditionExpression: 'workOrderId = :workOrderId',
        ExpressionAttributeValues: {
          ':workOrderId': workOrderId,
        },
      }));

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify(result.Items || []),
      };
    } else {
      // Get all BOQs
      const result = await docClient.send(new ScanCommand({
        TableName: TABLE_NAME,
      }));

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify(result.Items || []),
      };
    }
  } catch (error) {
    console.error('Error getting BOQ:', error);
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
