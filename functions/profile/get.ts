import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../modules/shared/api-errors';
import { HEADERS_JSON } from '../../modules/shared/list-params';
import { profileDocClient, profileDynamoRegionLabel } from './dynamo-client';

const docClient = profileDocClient;

const tableName = () =>
  process.env.STAGE === 'prod' ? process.env.PROFILE_TABLE! : process.env.BETA_PROFILE_TABLE!;

/**
 * Value for DynamoDB `cognitoId` from API Gateway request context (not query string).
 *
 * Profile rows may store **Cognito Identity Pool id** (`us-east-2:uuid`) — use that when the
 * caller uses IAM + Cognito Identity (`identity.cognitoIdentityId`). Otherwise use User Pool `sub`.
 */
export function cognitoSubFromRequestContext(event: APIGatewayProxyEvent): string | undefined {
  const rc = event.requestContext as unknown as {
    authorizer?: {
      claims?: Record<string, string>;
      jwt?: { claims?: Record<string, string> };
      sub?: string;
      principalId?: string;
    };
    identity?: {
      cognitoIdentityId?: string | null;
      cognitoAuthenticationProvider?: string | null;
    };
  };

  // IAM + Cognito Identity Pool — matches stored keys like "us-east-2:d6b67830-..."
  const identityId = rc.identity?.cognitoIdentityId;
  if (identityId && String(identityId).trim()) {
    return String(identityId).trim();
  }

  const claims = rc.authorizer?.claims ?? rc.authorizer?.jwt?.claims;
  if (claims?.sub) return String(claims.sub).trim();
  if (claims?.['cognito:username']) return String(claims['cognito:username']).trim();

  if (rc.authorizer?.sub) return String(rc.authorizer.sub).trim();

  const provider = rc.identity?.cognitoAuthenticationProvider;
  if (provider?.includes('CognitoSignIn:')) {
    const sub = provider.split('CognitoSignIn:')[1]?.trim();
    if (sub) return sub;
  }

  return undefined;
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const reqId = event.requestContext?.requestId ?? 'local';
  const stage = process.env.STAGE ?? 'unset';
  const resolvedTable = tableName();
  const tableFromEnv =
    stage === 'prod' ? process.env.PROFILE_TABLE : process.env.BETA_PROFILE_TABLE;

  const cognitoId = cognitoSubFromRequestContext(event);

  console.info('[profile/get] start', {
    requestId: reqId,
    httpMethod: event.httpMethod,
    path: event.path,
    resource: event.resource,
    stageEnv: stage,
    dynamoRegion: profileDynamoRegionLabel,
    profileTable: resolvedTable,
    profileTableEnvSet: !!tableFromEnv,
    hasCognitoSubFromContext: !!cognitoId,
  });

  try {
    const institutionId = event.pathParameters?.institutionId;

    if (!institutionId) {
      console.warn('[profile/get] missing institutionId', { requestId: reqId });
      return { statusCode: 400, headers: HEADERS_JSON, body: JSON.stringify({ error: 'institutionId is required' }) };
    }

    if (!cognitoId) {
      console.warn('[profile/get] no Cognito sub in request context — use Cognito User Pool authorizer or Cognito Identity credentials');
      return {
        statusCode: 401,
        headers: HEADERS_JSON,
        body: JSON.stringify({
          error: 'Unauthorized',
          message: 'Caller Cognito id not found on the request. Use a Cognito User Pool authorizer or signed requests with Cognito Identity.',
        }),
      };
    }

    console.info('[profile/get] single profile for caller', {
      requestId: reqId,
      institutionId,
      cognitoIdPrefix: `${cognitoId.slice(0, 8)}…`,
      table: resolvedTable,
    });

    const result = await docClient.send(
      new GetCommand({
        TableName: tableName(),
        Key: { institution: institutionId, cognitoId },
      }),
    );

    console.info('[profile/get] GetItem result', {
      requestId: reqId,
      found: !!result.Item,
    });

    if (!result.Item) {
      return { statusCode: 404, headers: HEADERS_JSON, body: JSON.stringify({ error: 'Profile not found' }) };
    }

    return { statusCode: 200, headers: HEADERS_JSON, body: JSON.stringify(result.Item) };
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
