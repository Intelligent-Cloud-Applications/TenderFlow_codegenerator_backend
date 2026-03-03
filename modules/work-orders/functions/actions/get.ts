import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.ACTIONS_TABLE 
  : process.env.BETA_ACTIONS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const actionId = event.pathParameters?.actionId;
    const actionType = event.queryStringParameters?.action_type;

    // Get single action by institutionId and actionId
    if (institutionId && actionId) {
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: { 
          institutionId,
          action_id: actionId,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
          body: JSON.stringify({ error: 'Action not found' }),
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
    // Get all actions for an institution (using Query - more efficient)
    else if (institutionId) {
      const result = await docClient.send(new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'institutionId = :institutionId',
        ...(actionType && {
          FilterExpression: 'action_type = :actionType',
        }),
        ExpressionAttributeValues: {
          ':institutionId': institutionId,
          ...(actionType && { ':actionType': actionType }),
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
          actions: result.Items || [],
        }),
      };
    }
    // Get all actions (scan - use sparingly)
    else {
      const result = await docClient.send(new ScanCommand({
        TableName: TABLE_NAME,
        ...(actionType && {
          FilterExpression: 'action_type = :actionType',
          ExpressionAttributeValues: {
            ':actionType': actionType,
          },
        }),
      }));

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({
          count: result.Items?.length || 0,
          actions: result.Items || [],
        }),
      };
    }
  } catch (error) {
    console.error('Error getting actions:', error);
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
