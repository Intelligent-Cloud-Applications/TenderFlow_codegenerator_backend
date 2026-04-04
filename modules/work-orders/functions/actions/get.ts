import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  formatListResponse,
  HEADERS_JSON,
  parseListQuery,
  queryByInstitution,
  scanTable,
} from '../../../shared/list-params';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

const SEARCH_FIELDS = ['action_id', 'action_type', 'status', 'work_order_number'];

const HEADERS = HEADERS_JSON;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const actionId = event.pathParameters?.actionId;
    const actionType = event.queryStringParameters?.action_type;

    if (institutionId && actionId) {
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          institutionId,
          action_id: actionId,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS,
          body: JSON.stringify({ error: 'Action not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: HEADERS,
        body: JSON.stringify(result.Item),
      };
    }

    const list = parseListQuery(event);
    const typeFilter = actionType
      ? {
          FilterExpression: 'action_type = :actionType',
          ExpressionAttributeValues: { ':actionType': actionType },
        }
      : undefined;

    if (institutionId) {
      const result = await queryByInstitution(docClient, TABLE_NAME!, institutionId, list, {
        searchFields: SEARCH_FIELDS,
        extra: typeFilter,
      });
      return {
        statusCode: 200,
        headers: HEADERS,
        body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
      };
    }

    const result = await scanTable(docClient, TABLE_NAME!, list, {
      searchFields: SEARCH_FIELDS,
      extra: typeFilter,
    });
    return {
      statusCode: 200,
      headers: HEADERS,
      body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
    };
  } catch (error) {
    console.error('Error getting actions:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
