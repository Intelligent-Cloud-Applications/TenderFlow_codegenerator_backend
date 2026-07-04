import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  formatListResponse,
  HEADERS_JSON,
  parseListQuery,
  queryByInstitution,
} from '../../modules/shared/list-params';
import { handleApiError } from '../../modules/shared/api-errors';
import { profileDocClient } from './dynamo-client';

const docClient = profileDocClient;

const tableName = () =>
  process.env.STAGE === 'prod' ? process.env.PROFILE_TABLE! : process.env.BETA_PROFILE_TABLE!;

const SEARCH_FIELDS = ['cognitoId', 'name', 'item_name', 'email', 'email_id', 'role', 'phone', 'phone_number', 'department'];

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    if (!institutionId) {
      return { statusCode: 400, headers: HEADERS_JSON, body: JSON.stringify({ error: 'institutionId is required' }) };
    }

    const list = parseListQuery(event);
    const result = await queryByInstitution(docClient, tableName(), institutionId, list, {
      partitionKey: 'institution',
      searchFields: SEARCH_FIELDS,
    });

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
    };
  } catch (error) {
    return handleApiError(error, event, 'profile/list');
  }
};
