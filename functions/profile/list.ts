import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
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
    if (!institutionId) {
      return { statusCode: 400, headers: HEADERS_JSON, body: JSON.stringify({ error: 'institutionId is required' }) };
    }

    const list = parseListQuery(event);
    const result = await queryByInstitution(docClient, tableName(), institutionId, list, {
      searchFields: SEARCH_FIELDS,
    });

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
    };
  } catch (error) {
    console.error('profile list', error);
    return { statusCode: 500, headers: HEADERS_JSON, body: JSON.stringify({ error: 'Internal server error' }) };
  }
};
