import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import {
  buildCreatedAtFilter,
  formatListResponse,
  HEADERS_JSON,
  itemMatchesCaseInsensitiveSearch,
  mergeFilterExpressions,
  parseListQuery,
  queryByInstitution,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

/** `item_id` is the table sort key — it cannot be used in a FilterExpression. Use `item_id_prefix` for id prefix search. */
const SEARCH_FIELDS = ['category', 'unit', 'item_name', 'name'];

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId || event.queryStringParameters?.institutionId;
    const itemId = event.pathParameters?.itemId || event.queryStringParameters?.item_id;

    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    if (institutionId && itemId) {
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          institutionId,
          item_id: itemId,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Item not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify(result.Item),
      };
    }

    const list = parseListQuery(event);
    const qs = event.queryStringParameters ?? {};
    const itemIdPrefix =
      typeof qs.item_id_prefix === 'string'
        ? qs.item_id_prefix.trim()
        : typeof qs.itemIdPrefix === 'string'
          ? qs.itemIdPrefix.trim()
          : '';

    if (itemIdPrefix) {
      const dateF = buildCreatedAtFilter(list.fromDate, list.toDate, 'created_at');
      const merged = mergeFilterExpressions(dateF);
      const searchTrim = list.search?.trim();
      const useCiSearch = Boolean(searchTrim);

      const collected: Record<string, unknown>[] = [];
      let lastKey: Record<string, unknown> | undefined = list.exclusiveStartKey;
      let iterations = 0;
      const batchLimit = 500;

      while (collected.length < list.limit && iterations < 50) {
        const result = await docClient.send(
          new QueryCommand({
            TableName: TABLE_NAME!,
            KeyConditionExpression: 'institutionId = :i AND begins_with(item_id, :pfx)',
            ExpressionAttributeValues: {
              ':i': institutionId,
              ':pfx': itemIdPrefix,
              ...merged.ExpressionAttributeValues,
            },
            ...(merged.FilterExpression
              ? {
                  FilterExpression: merged.FilterExpression,
                  ExpressionAttributeNames: merged.ExpressionAttributeNames,
                }
              : {}),
            Limit: batchLimit,
            ExclusiveStartKey: lastKey,
          }),
        );
        const batch = (result.Items ?? []) as Record<string, unknown>[];
        for (const it of batch) {
          if (useCiSearch && !itemMatchesCaseInsensitiveSearch(it, searchTrim, SEARCH_FIELDS)) {
            continue;
          }
          collected.push(it);
          if (collected.length >= list.limit) break;
        }
        lastKey = result.LastEvaluatedKey;
        iterations++;
        if (!lastKey) break;
        if (collected.length >= list.limit) break;
      }

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: formatListResponse(collected, lastKey, list),
      };
    }

    const result = await queryByInstitution(docClient, TABLE_NAME!, institutionId, list, {
      searchFields: SEARCH_FIELDS,
    });

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
    };
  } catch (error) {
    return handleApiError(error, event, 'items/get');
  }
};
