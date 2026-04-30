import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import {
  formatListResponse,
  HEADERS_JSON,
  parseListQuery,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STORE_MANAGEMENT_TABLE
  : process.env.BETA_STORE_MANAGEMENT_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId
      ? decodeURIComponent(event.pathParameters.institutionId)
      : event.queryStringParameters?.institutionId;

    const storeId = event.pathParameters?.storeId
      ? decodeURIComponent(event.pathParameters.storeId)
      : undefined;

    if (institutionId && storeId) {
      const res = await docClient.send(
        new GetCommand({
          TableName: TABLE_NAME!,
          Key: { institutionId, store_id: storeId },
        }),
      );
      if (!res.Item) {
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Store not found' }),
        };
      }
      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify(res.Item),
      };
    }

    if (!institutionId?.trim()) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    const list = parseListQuery(event);
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME!,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId.trim() },
        Limit: list.limit,
        ExclusiveStartKey: list.exclusiveStartKey,
      }),
    );

    const items = (res.Items ?? []) as Record<string, unknown>[];
    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatListResponse(items, res.LastEvaluatedKey, list),
    };
  } catch (error) {
    return handleApiError(error, event, 'stores/get');
  }
};
