import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  formatListResponse,
  HEADERS_JSON,
  parseListQuery,
  queryByInstitution,
} from '../../modules/shared/list-params';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const tableName = () =>
  process.env.STAGE === 'prod' ? process.env.PROFILE_TABLE! : process.env.BETA_PROFILE_TABLE!;

const SEARCH_FIELDS = ['cognitoId', 'name', 'email', 'role', 'phone', 'department'];

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const cognitoId = event.queryStringParameters?.cognitoId;

    if (!institutionId) {
      return { statusCode: 400, headers: HEADERS_JSON, body: JSON.stringify({ error: 'institutionId is required' }) };
    }

    if (cognitoId) {
      const result = await docClient.send(
        new GetCommand({
          TableName: tableName(),
          Key: { institutionId, cognitoId },
        }),
      );
      if (!result.Item) {
        return { statusCode: 404, headers: HEADERS_JSON, body: JSON.stringify({ error: 'Profile not found' }) };
      }
      return { statusCode: 200, headers: HEADERS_JSON, body: JSON.stringify(result.Item) };
    }

    const list = parseListQuery(event);
    const listed = await queryByInstitution(docClient, tableName(), institutionId, list, {
      searchFields: SEARCH_FIELDS,
    });
    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatListResponse(listed.Items ?? [], listed.LastEvaluatedKey, list),
    };
  } catch (error) {
    console.error('profile get', error);
    return { statusCode: 500, headers: HEADERS_JSON, body: JSON.stringify({ error: 'Internal server error' }) };
  }
};
