import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { profileDocClient } from './dynamo-client';
import { handleApiError } from '../../modules/shared/api-errors';
import { coalesceToSnakeCase, pickCoalesced } from '../../modules/shared/field-schema';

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

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const data = coalesceToSnakeCase(parsed);
    const cognitoId = String(pickCoalesced(parsed, 'cognito_id') ?? parsed.cognitoId ?? '');
    if (!cognitoId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'cognito_id (or cognitoId) is required in body' }),
      };
    }

    const now = new Date().toISOString();
    const item: Record<string, unknown> = {
      ...data,
      institution: institutionId,
      cognitoId,
      created_at: (data.created_at as string) ?? now,
      updated_at: now,
    };

    delete item.institutionId;
    delete item.cognito_id;

    await docClient.send(new PutCommand({ TableName: tableName(), Item: item }));

    return { statusCode: 201, headers: HEADERS, body: JSON.stringify(item) };
  } catch (error) {
    return handleApiError(error, event, 'profile/create');
  }
};
