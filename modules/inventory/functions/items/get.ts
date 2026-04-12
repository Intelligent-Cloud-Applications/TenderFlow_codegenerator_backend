import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import type { QueryCommandOutput } from '@aws-sdk/lib-dynamodb';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import {
  buildCreatedAtFilter,
  countByInstitution,
  formatListResponse,
  HEADERS_JSON,
  ITEM_NAME_INDEX_NAME,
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

/** Total rows matching `begins_with(item_id)` + date filter (+ optional case-insensitive search). */
async function countItemsWithIdPrefix(
  institutionId: string,
  itemIdPrefix: string,
  dateF: ReturnType<typeof buildCreatedAtFilter>,
  searchTrim: string | undefined,
): Promise<number> {
  const merged = mergeFilterExpressions(dateF);
  const useCiSearch = Boolean(searchTrim?.trim());

  if (useCiSearch) {
    let total = 0;
    let lastKey: Record<string, unknown> | undefined = undefined;
    for (;;) {
      const page: QueryCommandOutput = await docClient.send(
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
          Limit: 500,
          ExclusiveStartKey: lastKey,
        }),
      );
      for (const it of page.Items ?? []) {
        if (itemMatchesCaseInsensitiveSearch(it as Record<string, unknown>, searchTrim, SEARCH_FIELDS)) {
          total++;
        }
      }
      lastKey = page.LastEvaluatedKey;
      if (!lastKey) break;
    }
    return total;
  }

  let total = 0;
  let lastKey: Record<string, unknown> | undefined = undefined;
  for (;;) {
    const page: QueryCommandOutput = await docClient.send(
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
        Select: 'COUNT',
        Limit: 500,
        ExclusiveStartKey: lastKey,
      }),
    );
    total += page.Count ?? 0;
    lastKey = page.LastEvaluatedKey;
    if (!lastKey) break;
  }
  return total;
}

/** Exact `item_name` lookup via GSI (avoids scanning the whole institution partition). */
async function queryItemsByItemNameGsi(
  institutionId: string,
  itemName: string,
  list: ReturnType<typeof parseListQuery>,
): Promise<{ Items: Record<string, unknown>[]; LastEvaluatedKey?: Record<string, unknown> }> {
  const dateF = buildCreatedAtFilter(list.fromDate, list.toDate, 'created_at');
  const instF = {
    FilterExpression: 'institutionId = :inst',
    ExpressionAttributeValues: { ':inst': institutionId },
  };
  const merged = mergeFilterExpressions(instF, dateF);

  const res = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME!,
      IndexName: ITEM_NAME_INDEX_NAME,
      KeyConditionExpression: 'item_name = :n',
      ExpressionAttributeValues: {
        ':n': itemName,
        ...merged.ExpressionAttributeValues,
      },
      ...(merged.FilterExpression
        ? {
            FilterExpression: merged.FilterExpression,
            ExpressionAttributeNames: merged.ExpressionAttributeNames,
          }
        : {}),
      Limit: list.limit,
      ExclusiveStartKey: list.exclusiveStartKey,
    }),
  );

  return {
    Items: (res.Items ?? []) as Record<string, unknown>[],
    LastEvaluatedKey: res.LastEvaluatedKey,
  };
}

async function countItemsByItemNameGsi(
  institutionId: string,
  itemName: string,
  list: ReturnType<typeof parseListQuery>,
): Promise<number> {
  const dateF = buildCreatedAtFilter(list.fromDate, list.toDate, 'created_at');
  const instF = {
    FilterExpression: 'institutionId = :inst',
    ExpressionAttributeValues: { ':inst': institutionId },
  };
  const merged = mergeFilterExpressions(instF, dateF);

  let total = 0;
  let lastKey: Record<string, unknown> | undefined = undefined;
  for (;;) {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME!,
        IndexName: ITEM_NAME_INDEX_NAME,
        KeyConditionExpression: 'item_name = :n',
        ExpressionAttributeValues: {
          ':n': itemName,
          ...merged.ExpressionAttributeValues,
        },
        ...(merged.FilterExpression
          ? {
              FilterExpression: merged.FilterExpression,
              ExpressionAttributeNames: merged.ExpressionAttributeNames,
            }
          : {}),
        Select: 'COUNT',
        Limit: 500,
        ExclusiveStartKey: lastKey,
      }),
    );
    total += res.Count ?? 0;
    lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    if (!lastKey) break;
  }
  return total;
}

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

      const listPromise = (async () => {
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
        return { collected, lastKey };
      })();

      const totalPromise = countItemsWithIdPrefix(institutionId, itemIdPrefix, dateF, searchTrim);

      const [{ collected, lastKey }, total] = await Promise.all([listPromise, totalPromise]);

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: formatListResponse(collected, lastKey, list, total),
      };
    }

    const exactItemName =
      typeof qs.item_name === 'string'
        ? qs.item_name.trim()
        : typeof qs.itemName === 'string'
          ? qs.itemName.trim()
          : '';

    if (exactItemName) {
      const [result, total] = await Promise.all([
        queryItemsByItemNameGsi(institutionId, exactItemName, list),
        countItemsByItemNameGsi(institutionId, exactItemName, list),
      ]);
      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list, total),
      };
    }

    const [result, total] = await Promise.all([
      queryByInstitution(docClient, TABLE_NAME!, institutionId, list, {
        searchFields: SEARCH_FIELDS,
      }),
      countByInstitution(docClient, TABLE_NAME!, institutionId, list, {
        searchFields: SEARCH_FIELDS,
      }),
    ]);

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list, total),
    };
  } catch (error) {
    return handleApiError(error, event, 'items/get');
  }
};
