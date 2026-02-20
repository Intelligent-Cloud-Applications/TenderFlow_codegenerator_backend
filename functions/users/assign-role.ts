import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const USERS_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_USERS_TABLE 
  : process.env.BETA_TENDERFLOW_USERS_TABLE;

const ROLES_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_ROLES_TABLE 
  : process.env.BETA_TENDERFLOW_ROLES_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const id = event.pathParameters?.id;

    if (!id || !event.body) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'User ID and request body are required' }),
      };
    }

    const { roleId } = JSON.parse(event.body);

    if (!roleId) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'Role ID is required' }),
      };
    }

    // Verify role exists
    const roleResult = await docClient.send(new GetCommand({
      TableName: ROLES_TABLE,
      Key: { id: roleId },
    }));

    if (!roleResult.Item) {
      return {
        statusCode: 404,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'Role not found' }),
      };
    }

    // Get user
    const userResult = await docClient.send(new GetCommand({
      TableName: USERS_TABLE,
      Key: { id },
    }));

    if (!userResult.Item) {
      return {
        statusCode: 404,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'User not found' }),
      };
    }

    // Update user with role
    const result = await docClient.send(new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { id },
      UpdateExpression: 'SET #roleId = :roleId, #roleName = :roleName, #updatedAt = :updatedAt',
      ExpressionAttributeNames: {
        '#roleId': 'roleId',
        '#roleName': 'roleName',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':roleId': roleId,
        ':roleName': roleResult.Item.name,
        ':updatedAt': new Date().toISOString(),
      },
      ReturnValues: 'ALL_NEW',
    }));

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify(result.Attributes),
    };
  } catch (error) {
    console.error('Error assigning role:', error);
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
