import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { profileDocClient } from './dynamo-client';

const docClient = profileDocClient;

const tableName = () =>
  process.env.STAGE === 'prod' ? process.env.PROFILE_TABLE! : process.env.BETA_PROFILE_TABLE!;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    if (!institutionId || !event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and body are required' }),
      };
    }

    const data = JSON.parse(event.body) as Record<string, unknown>;
    const cognitoId = data.cognitoId;
    if (!cognitoId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'cognitoId is required in body' }),
      };
    }

    const now = new Date().toISOString();
    const rest = { ...data } as Record<string, unknown>;
    delete rest.institutionId;
    delete rest.institution;
    const item = {
      ...rest,
      institution: institutionId,
      cognitoId,
      created_at: (data.created_at as string) ?? now,
      updated_at: now,
    };

    await docClient.send(new PutCommand({ TableName: tableName(), Item: item }));

    return { statusCode: 201, headers: HEADERS, body: JSON.stringify(item) };
  } catch (error) {
    console.error('profile create', error);
    return { statusCode: 500, headers: HEADERS, body: JSON.stringify({ error: 'Internal server error' }) };
  }
};
