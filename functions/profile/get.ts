import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../modules/shared/api-errors';
import { HEADERS_JSON } from '../../modules/shared/list-params';
import { profileDocClient, profileDynamoRegionLabel } from './dynamo-client';
import { extractBearerToken, resolveIdentityIdFromIdToken } from './cognito-identity';

const docClient = profileDocClient;

const tableName = () =>
  process.env.STAGE === 'prod' ? process.env.PROFILE_TABLE! : process.env.BETA_PROFILE_TABLE!;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const reqId = event.requestContext?.requestId ?? 'local';
  const stage = process.env.STAGE ?? 'unset';
  const resolvedTable = tableName();
  const tableFromEnv =
    stage === 'prod' ? process.env.PROFILE_TABLE : process.env.BETA_PROFILE_TABLE;
    console.log('tableFromEnv', tableFromEnv);
    console.log('resolvedTable', resolvedTable);
  const rc = event.requestContext as unknown as { identity?: { cognitoIdentityId?: string | null } };
  let cognitoId = rc.identity?.cognitoIdentityId ? String(rc.identity.cognitoIdentityId).trim() : undefined;

  if (!cognitoId) {
    const idToken = extractBearerToken(event);
    if (idToken) {
      cognitoId = await resolveIdentityIdFromIdToken(idToken);
    }
  }

  console.log('cognitoId', cognitoId);
  console.info('[profile/get] start', {
    requestId: reqId,
    httpMethod: event.httpMethod,
    path: event.path,
    resource: event.resource,
    stageEnv: stage,
    dynamoRegion: profileDynamoRegionLabel,
    profileTable: resolvedTable,
    profileTableEnvSet: !!tableFromEnv,
    hasCognitoIdentityId: !!cognitoId,
  });

  try {
    const institutionId = event.pathParameters?.institutionId;

    if (!institutionId) {
      console.warn('[profile/get] missing institutionId', { requestId: reqId });
      return { statusCode: 400, headers: HEADERS_JSON, body: JSON.stringify({ error: 'institutionId is required' }) };
    }

    if (!cognitoId) {
      console.warn('[profile/get] no cognitoIdentityId in request context', { requestId: reqId });
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({
          error: 'Missing required parameters: institutionId or cognitoId',
        }),
      };
    }

    const result = await docClient.send(
      new GetCommand({
        TableName: tableName(),
        Key: { institution: institutionId, cognitoId },
      }),
    );
    const item = result.Item as Record<string, unknown> | undefined;

    if (!item) {
      return { statusCode: 404, headers: HEADERS_JSON, body: JSON.stringify({ error: 'Profile not found' }) };
    }

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify({
        message: 'Admin user data retrieved successfully',
        user: item,
      }),
    };
  } catch (error) {
    const err = error as Error & { name?: string; __type?: string };
    console.error('[profile/get] error', {
      requestId: reqId,
      name: err.name,
      message: err.message,
      type: err.__type,
      table: resolvedTable,
      dynamoRegion: profileDynamoRegionLabel,
      stageEnv: stage,
    });
    console.error('[profile/get] stack', err.stack ?? error);
    if (err.name === 'ResourceNotFoundException' || String(err.__type).includes('ResourceNotFoundException')) {
      console.error(
        '[profile/get] hint: Table must exist in the resolved DynamoDB region (default: prod=us-east-1, non-prod=us-east-2; override PROFILE_DYNAMODB_REGION). Env table name empty?',
        !tableFromEnv,
      );
    }
    return handleApiError(error, event, 'profile/get');
  }
};
