import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.ITEMS_GROUP_TABLE
  : process.env.BETA_ITEMS_GROUP_TABLE;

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

    const data = JSON.parse(event.body) as Record<string, unknown>;
    if (!data.institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    const now = new Date().toISOString();
    const group_id = (data.group_id as string) ?? `GRP-${randomUUID()}`;
    const item = {
      ...data,
      institutionId: data.institutionId as string,
      group_id,
      name: (data.name as string) ?? '',
      description: (data.description as string) ?? '',
      sort_order: typeof data.sort_order === 'number' ? data.sort_order : 0,
      created_at: (data.created_at as string) ?? now,
      updated_at: now,
    };

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME!,
        Item: item,
      }),
    );

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify(item),
    };
  } catch (error) {
    console.error('Error creating item group:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
