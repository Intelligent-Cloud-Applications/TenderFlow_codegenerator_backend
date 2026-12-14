import { itemSupplyType } from '../../../shared/supply-type';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import type { QueryCommandOutput } from '@aws-sdk/lib-dynamodb';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import {
  buildCreatedAtFilter,
  countByInstitution,
  formatListResponse,
  formatOffsetListResponse,
  HEADERS_JSON,
  INSTITUTION_ITEM_CODE_INDEX_NAME,
  ITEM_NAME_INDEX_NAME,
  itemMatchesCaseInsensitivePrefix,
  itemMatchesCaseInsensitiveSearch,
  mergeFilterExpressions,
  parseListQuery,
  queryByInstitution,
  queryItemsByCodeByInstitution,
  searchPrefersSubstringMatch,
} from '../../../shared/list-params';
import { queryAllByInstitution } from '../../../shared/institution-query';
import { getInstitutionItemCategoryFilterOptions } from '../../../shared/item-category-index';
import { handleApiError } from '../../../shared/api-errors';
const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

/** `item_id` is the table sort key — it cannot be used in a FilterExpression. Use `item_id_prefix` for id prefix search. */
const SEARCH_FIELDS = ['category', 'sub_category', 'unit', 'item_name', 'name', 'item_code', 'item_id'];

/** Typeahead on `/search`: match start of name, code, category, or sub-category (case-insensitive). */
const NAME_PREFIX_FIELDS = ['item_name', 'name', 'item_code', 'item_id', 'category', 'sub_category'] as const;

/** Avoid scanning the partition for single-character typeahead. */
const ITEM_SEARCH_PREFIX_MIN_LEN = 2;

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

async function queryItemsByInstitutionNamePrefix(
  institutionId: string,
  prefix: string,
  list: ReturnType<typeof parseListQuery>,
): Promise<{ Items: Record<string, unknown>[]; LastEvaluatedKey?: Record<string, unknown> }> {
  const dateF = buildCreatedAtFilter(list.fromDate, list.toDate, 'created_at');
  const merged = mergeFilterExpressions(dateF);
  const nameFields = [...NAME_PREFIX_FIELDS];

  const collected: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined = list.exclusiveStartKey;
  let iterations = 0;
  const batchLimit = 500;

  while (collected.length < list.limit && iterations < 50) {
    const result = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME!,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: {
          ':i': institutionId,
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
      if (!itemMatchesCaseInsensitivePrefix(it, prefix, nameFields)) continue;
      collected.push(it);
      if (collected.length >= list.limit) break;
    }
    lastKey = result.LastEvaluatedKey;
    iterations++;
    if (!lastKey) break;
    if (collected.length >= list.limit) break;
  }

  return {
    Items: collected.slice(0, list.limit),
    LastEvaluatedKey: lastKey,
  };
}

async function countItemsByInstitutionNamePrefix(
  institutionId: string,
  prefix: string,
  list: ReturnType<typeof parseListQuery>,
): Promise<number> {
  const dateF = buildCreatedAtFilter(list.fromDate, list.toDate, 'created_at');
  const merged = mergeFilterExpressions(dateF);
  const nameFields = [...NAME_PREFIX_FIELDS];

  let total = 0;
  let lastKey: Record<string, unknown> | undefined = undefined;
  const batchLimit = 500;

  for (;;) {
    const page: QueryCommandOutput = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME!,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: {
          ':i': institutionId,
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
    const batch = (page.Items ?? []) as Record<string, unknown>[];
    for (const it of batch) {
      if (itemMatchesCaseInsensitivePrefix(it, prefix, nameFields)) total++;
    }
    lastKey = page.LastEvaluatedKey;
    if (!lastKey) break;
  }
  return total;
}

async function loadCategoryFilterOptions(
  institutionId: string,
  include: boolean,
): Promise<Record<string, unknown> | undefined> {
  if (!include || !TABLE_NAME) return undefined;
  try {
    const options = await getInstitutionItemCategoryFilterOptions(
      docClient,
      TABLE_NAME,
      institutionId,
    );
    return options as unknown as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function respondList(
  institutionId: string,
  items: unknown[],
  lastEvaluatedKey: Record<string, unknown> | undefined,
  list: ReturnType<typeof parseListQuery>,
  total?: number,
): Promise<APIGatewayProxyResult> {
  const filterOptions = await loadCategoryFilterOptions(
    institutionId,
    !list.exclusiveStartKey,
  );
  return {
    statusCode: 200,
    headers: HEADERS_JSON,
    body: formatListResponse(items, lastEvaluatedKey, list, total, filterOptions),
  };
}

function itemSortCode(item: Record<string, unknown>): string {
  return String(item.item_code ?? item.item_id ?? '').trim();
}

function itemSortName(item: Record<string, unknown>): string {
  return String(item.item_name ?? item.name ?? '').trim();
}

function sortItemsByCode(items: Record<string, unknown>[]): Record<string, unknown>[] {
  return [...items].sort((a, b) => {
    const byCode = itemSortCode(a).localeCompare(itemSortCode(b), undefined, {
      sensitivity: 'base',
      numeric: true,
    });
    if (byCode !== 0) return byCode;
    return itemSortName(a).localeCompare(itemSortName(b), undefined, {
      sensitivity: 'base',
      numeric: true,
    });
  });
}

function normalizeFilterText(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function itemMatchesCategory(item: Record<string, unknown>, category: string): boolean {
  const wanted = normalizeFilterText(category);
  if (!wanted) return true;
  const value = normalizeFilterText(
    item.category ?? item.item_category ?? item.category_name ?? '',
  );
  return value === wanted;
}

function itemMatchesSubCategory(item: Record<string, unknown>, subCategory: string): boolean {
  const wanted = normalizeFilterText(subCategory);
  if (!wanted) return true;
  const value = normalizeFilterText(
    item.sub_category ?? item.subcategory ?? item.item_sub_category ?? '',
  );
  return value === wanted;
}

function itemMatchesCategoryFilters(
  item: Record<string, unknown>,
  category?: string,
  subCategory?: string,
): boolean {
  return itemMatchesCategory(item, category ?? '') && itemMatchesSubCategory(item, subCategory ?? '');
}

function itemMatchesCreatedAtRange(
  item: Record<string, unknown>,
  fromDate?: string,
  toDate?: string,
): boolean {
  if (!fromDate && !toDate) return true;
  const raw = String(item.created_at ?? item.createdAt ?? '').trim();
  if (!raw) return !fromDate;
  if (fromDate && raw < fromDate) return false;
  if (toDate && raw > toDate) return false;
  return true;
}

function isMissingCodeIndexError(error: unknown): boolean {
  const name = (error as { name?: string })?.name ?? '';
  const message = String((error as Error)?.message ?? error ?? '').toLowerCase();
  if (name === 'ValidationException' && message.includes('index')) return true;
  if (name === 'ResourceNotFoundException' && message.includes('index')) return true;
  if (
    (message.includes('institutionid-item_code') || message.includes('institutionid-item_name'))
    && (message.includes('creating') || message.includes('backfilling'))
  ) {
    return true;
  }
  return false;
}

/** Slow fallback: load partition, sort by item_code / item_id, offset-page. */
async function respondCodeOrderedListMemory(
  institutionId: string,
  list: ReturnType<typeof parseListQuery>,
  category?: string,
  subCategory?: string,
  supplyType?: string,
): Promise<APIGatewayProxyResult> {
  let all = await queryAllByInstitution(docClient, TABLE_NAME!, institutionId);

  if (list.fromDate || list.toDate) {
    all = all.filter((item) => itemMatchesCreatedAtRange(item, list.fromDate, list.toDate));
  }
  if (category?.trim() || subCategory?.trim()) {
    all = all.filter((item) => itemMatchesCategoryFilters(item, category, subCategory));
  }
  if (supplyType) {
    all = all.filter((item) => itemSupplyType(item) === supplyType);
  }
  const searchTrim = list.search?.trim();
  if (searchTrim) {
    all = all.filter((item) =>
      itemMatchesCaseInsensitiveSearch(item, searchTrim, SEARCH_FIELDS),
    );
  }

  const sorted = sortItemsByCode(all);
  const isFirstPage = (list.offset ?? 0) === 0 && !list.exclusiveStartKey;
  const filterOptions = await loadCategoryFilterOptions(institutionId, isFirstPage);

  return {
    statusCode: 200,
    headers: HEADERS_JSON,
    body: formatOffsetListResponse(sorted, list, filterOptions),
  };
}

/**
 * Default Manage Items list: code-order pages via GSI `institutionId-item_code`.
 * Falls back to main-table `item_id` order (beta codes), then in-memory code sort.
 *
 * Category / sub-category filters always use the memory+offset path. The GSI fill-loop
 * cursor is the DynamoDB page end, so mid-page matches after `limit` are skipped forever —
 * that dropped whole Electrical (and other) sub-groups from Manage Items / Closing Stock.
 */
async function respondCodeOrderedList(
  institutionId: string,
  list: ReturnType<typeof parseListQuery>,
  category?: string,
  subCategory?: string,
  supplyType?: string,
): Promise<APIGatewayProxyResult> {
  const hasCategoryFilters = Boolean(category?.trim() || subCategory?.trim() || supplyType);
  if (typeof list.offset === 'number' || hasCategoryFilters) {
    return respondCodeOrderedListMemory(institutionId, list, category, subCategory, supplyType);
  }

  const listOptions = {
    searchFields: list.search?.trim() ? SEARCH_FIELDS : undefined,
  };

  try {
    // Total across all pages (first page only; the client keeps it while paging).
    const totalPromise = list.exclusiveStartKey
      ? Promise.resolve<number | undefined>(undefined)
      : countByInstitution(docClient, TABLE_NAME!, institutionId, list, {
        searchFields: listOptions.searchFields,
      });
    const [result, total] = await Promise.all([
      queryItemsByCodeByInstitution(
        docClient,
        TABLE_NAME!,
        institutionId,
        list,
        {
          indexName: INSTITUTION_ITEM_CODE_INDEX_NAME,
          ...listOptions,
        },
      ),
      totalPromise,
    ]);

    return respondList(
      institutionId,
      result.Items ?? [],
      result.LastEvaluatedKey,
      list,
      total,
    );
  } catch (error) {
    if (!isMissingCodeIndexError(error)) throw error;
  }

  // Main table RANGE is item_id — already code-ordered when item_id === Excel CODE.
  try {
    const [result, total] = await Promise.all([
      queryByInstitution(docClient, TABLE_NAME!, institutionId, list, {
        searchFields: listOptions.searchFields,
      }),
      list.exclusiveStartKey
        ? Promise.resolve<number | undefined>(undefined)
        : countByInstitution(docClient, TABLE_NAME!, institutionId, list, {
          searchFields: listOptions.searchFields,
        }),
    ]);
    return respondList(institutionId, result.Items ?? [], result.LastEvaluatedKey, list, total);
  } catch {
    return respondCodeOrderedListMemory(institutionId, list, category, subCategory);
  }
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

      return respondList(institutionId, collected, lastKey, list, total);
    }

    const itemNameFromParams =
      typeof qs.item_name === 'string'
        ? qs.item_name.trim()
        : typeof qs.itemName === 'string'
          ? qs.itemName.trim()
          : '';

    const searchTrim = list.search?.trim() ?? '';

    if (list.isSearchRoute) {
      const rawPrefix = (searchTrim || itemNameFromParams).trim();
      if (rawPrefix.length > 0 && rawPrefix.length < ITEM_SEARCH_PREFIX_MIN_LEN) {
        return respondList(institutionId, [], undefined, list, 0);
      }
      if (rawPrefix.length >= ITEM_SEARCH_PREFIX_MIN_LEN) {
        if (searchPrefersSubstringMatch(rawPrefix)) {
          const [result, total] = await Promise.all([
            queryByInstitution(docClient, TABLE_NAME!, institutionId, list, {
              searchFields: SEARCH_FIELDS,
            }),
            countByInstitution(docClient, TABLE_NAME!, institutionId, list, {
              searchFields: SEARCH_FIELDS,
            }),
          ]);
          return respondList(
            institutionId,
            result.Items ?? [],
            result.LastEvaluatedKey,
            list,
            total,
          );
        }
        const [result, total] = await Promise.all([
          queryItemsByInstitutionNamePrefix(institutionId, rawPrefix, list),
          countItemsByInstitutionNamePrefix(institutionId, rawPrefix, list),
        ]);
        return respondList(
          institutionId,
          result.Items ?? [],
          result.LastEvaluatedKey,
          list,
          total,
        );
      }
    }

    if (itemNameFromParams) {
      const [result, total] = await Promise.all([
        queryItemsByItemNameGsi(institutionId, itemNameFromParams, list),
        countItemsByItemNameGsi(institutionId, itemNameFromParams, list),
      ]);
      return respondList(
        institutionId,
        result.Items ?? [],
        result.LastEvaluatedKey,
        list,
        total,
      );
    }

    const categoryFilter =
      typeof qs.category === 'string'
        ? qs.category.trim()
        : typeof qs.item_category === 'string'
          ? qs.item_category.trim()
          : '';
    const subCategoryFilter =
      typeof qs.sub_category === 'string'
        ? qs.sub_category.trim()
        : typeof qs.subCategory === 'string'
          ? qs.subCategory.trim()
          : typeof qs.item_sub_category === 'string'
            ? qs.item_sub_category.trim()
            : '';

    return respondCodeOrderedList(
      institutionId,
      list,
      categoryFilter || undefined,
      subCategoryFilter || undefined,
      qs.supply_type === 'PEW' || qs.supply_type === 'TATA' ? qs.supply_type : undefined,
    );
  } catch (error) {
    return handleApiError(error, event, 'items/get');
  }
};
