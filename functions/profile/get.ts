import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  formatListResponse,
  HEADERS_JSON,
  parseListQuery,
  queryByInstitution,
} from '../../modules/shared/list-params';
import { profileDocClient, profileDynamoRegionLabel } from './dynamo-client';

const docClient = profileDocClient;

const tableName = () =>
  process.env.STAGE === 'prod' ? process.env.PROFILE_TABLE! : process.env.BETA_PROFILE_TABLE!;

const SEARCH_FIELDS = ['cognitoId', 'name', 'email', 'role', 'phone', 'department'];

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const reqId = event.requestContext?.requestId ?? 'local';
  const stage = process.env.STAGE ?? 'unset';
  const resolvedTable = tableName();
  const tableFromEnv =
    stage === 'prod' ? process.env.PROFILE_TABLE : process.env.BETA_PROFILE_TABLE;

  console.info('[profile/get] start', {
    requestId: reqId,
    httpMethod: event.httpMethod,
    path: event.path,
    resource: event.resource,
    stageEnv: stage,
    dynamoRegion: profileDynamoRegionLabel,
    profileTable: resolvedTable,
    profileTableEnvSet: !!tableFromEnv,
  });

  try {
    const institutionId = event.pathParameters?.institutionId;
    const cognitoId = event.queryStringParameters?.cognitoId;

    if (!institutionId) {
      console.warn('[profile/get] missing institutionId', { requestId: reqId });
      return { statusCode: 400, headers: HEADERS_JSON, body: JSON.stringify({ error: 'institutionId is required' }) };
    }

    if (cognitoId) {
      console.info('[profile/get] single profile by cognitoId', {
        requestId: reqId,
        institutionId,
        cognitoIdPrefix: `${String(cognitoId).slice(0, 8)}…`,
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
    }

    const list = parseListQuery(event);
    console.info('[profile/get] list by institution', {
      requestId: reqId,
      institutionId,
      limit: list.limit,
      hasSearch: !!list.search,
      hasDateFilter: !!(list.fromDate || list.toDate),
      partitionKey: 'institution',
      table: resolvedTable,
    });
    const listed = await queryByInstitution(docClient, tableName(), institutionId, list, {
      partitionKey: 'institution',
      searchFields: SEARCH_FIELDS,
    });
    const items = listed.Items ?? [];
    console.info('[profile/get] Query result', {
      requestId: reqId,
      itemCount: items.length,
      hasMore: !!listed.LastEvaluatedKey,
    });
    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatListResponse(items, listed.LastEvaluatedKey, list),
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
        '[profile/get] hint: Table name must exist in the client region. Non-prod STAGE uses DynamoDB region us-east-2; prod uses Lambda AWS_REGION. Env table empty?',
        !tableFromEnv,
      );
    }
    return { statusCode: 500, headers: HEADERS_JSON, body: JSON.stringify({ error: 'Internal server error' }) };
  }
};
