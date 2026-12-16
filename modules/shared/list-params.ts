import type { APIGatewayProxyEvent } from 'aws-lambda';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

/** Default page size for all list GET endpoints */
export const DEFAULT_PAGE_LIMIT = 100;
export const MAX_PAGE_LIMIT = 100;
/** Default page size for `GET .../search` routes (debounced typeahead) when `limit` is omitted */
export const SEARCH_ROUTE_DEFAULT_LIMIT = 20;

/** True when the request targets a dedicated `/search` HTTP route (see serverless yml). */
export function isSearchRouteEvent(event: APIGatewayProxyEvent): boolean {
  const path = event.path ?? event.requestContext?.path ?? '';
  const resource = (event as { resource?: string }).resource ?? '';
  return path.includes('/search') || resource.includes('/search');
}

export type ParsedListQuery = {
  /** Return every matching row in one response, for exports. */
  all?: boolean;
  limit: number;
  /** Cursor for DynamoDB Query/Scan (partition + sort key) */
  exclusiveStartKey?: Record<string, unknown>;
  /** Cursor for in-memory / aggregated pagination (`nextToken` = `{ "offset": number }`) */
  offset?: number;
  /** Request used a dedicated `GET .../search` route (smaller default limit for debouncing) */
  isSearchRoute?: boolean;
  fromDate?: string;
  toDate?: string;
  search?: string;
};

const HEADERS_JSON = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export { HEADERS_JSON };

/** DynamoDB attribute used for site / warehouse location on inventory and related records */
export const OPERATION_LOCATION_ATTR = 'operationLocation';
export const OPERATION_LOCATION_SNAKE_ATTR = 'operation_location';

/** Read warehouse/site id from a persisted row (snake_case or legacy camelCase). */
export function readOperationLocation(item: Record<string, unknown>): string | undefined {
  const value = item[OPERATION_LOCATION_SNAKE_ATTR]
    ?? item[OPERATION_LOCATION_ATTR]
    ?? item.warehouse_location
    ?? item.warehouseLocation;
  if (value === undefined || value === null) return undefined;
  const normalized = String(value).trim();
  return normalized || undefined;
}

/** True when `loc` is unset or matches the row's operation location (snake or camelCase). */
export function matchesOperationLocation(item: Record<string, unknown>, loc?: string): boolean {
  if (!loc || loc === 'all') return true; // 'all' = every location
  return readOperationLocation(item) === loc;
}

export function parseRequiredSingleLoc(event: APIGatewayProxyEvent):
  | { ok: true; loc: string }
  | { ok: false; error: string } {
  const parsed = parseOptionalSingleLoc(event);
  if (!parsed.ok) return parsed;
  if (!parsed.loc) {
    return { ok: false, error: 'loc query parameter is required' };
  }
  return { ok: true, loc: parsed.loc };
}

/**
 * Like {@link parseRequiredSingleLoc}, but returns `loc: undefined` if the query parameter
 * is missing, instead of returning an error.
 */
export function parseOptionalSingleLoc(event: APIGatewayProxyEvent):
  | { ok: true; loc: string | undefined }
  | { ok: false; error: string } {
  const multi = event.multiValueQueryStringParameters?.loc;
  if (multi && multi.length > 1) {
    return { ok: false, error: 'Exactly one loc query parameter is allowed; multiple loc values are not supported' };
  }
  const raw = event.queryStringParameters?.loc;
  if (raw === undefined || raw === null) {
    return { ok: true, loc: undefined };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(String(raw).trim());
  } catch {
    return { ok: false, error: 'Invalid URL-encoded loc query parameter' };
  }
  if (!decoded) {
    return { ok: true, loc: undefined };
  }
  const parts = decoded
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length > 1) {
    return { ok: false, error: 'Exactly one loc value is allowed; multiple locations are not supported' };
  }
  return { ok: true, loc: parts[0] ?? decoded };
}

/** FilterExpression: single operation location (snake_case or legacy camelCase attribute). */
export function buildOperationLocationFilter(loc: string): ExtraFilter {
  return {
    FilterExpression: '(#opLocSnake = :opLoc OR #opLocCamel = :opLoc)',
    ExpressionAttributeNames: {
      '#opLocSnake': OPERATION_LOCATION_SNAKE_ATTR,
      '#opLocCamel': OPERATION_LOCATION_ATTR,
    },
    ExpressionAttributeValues: { ':opLoc': loc },
  };
}

export function parseListQuery(event: APIGatewayProxyEvent): ParsedListQuery {
  const q = event.queryStringParameters ?? {};
  const searchRoute = isSearchRouteEvent(event);
  let limit = searchRoute ? SEARCH_ROUTE_DEFAULT_LIMIT : DEFAULT_PAGE_LIMIT;
  if (q.limit) {
    const n = parseInt(q.limit, 10);
    if (Number.isFinite(n) && n >= 1) {
      limit = Math.min(n, MAX_PAGE_LIMIT);
    }
  }

  let exclusiveStartKey: Record<string, unknown> | undefined;
  let offset: number | undefined;
  if (q.nextToken) {
    try {
      const json = Buffer.from(q.nextToken, 'base64url').toString('utf8');
      const parsed = JSON.parse(json) as Record<string, unknown>;
      if (typeof parsed.offset === 'number' && parsed.offset >= 0) {
        offset = parsed.offset;
      } else if (Object.keys(parsed).length > 0) {
        exclusiveStartKey = parsed;
      }
    } catch {
      exclusiveStartKey = undefined;
    }
  }

  const fromDate = q.fromDate || q.startDate || q.dateFrom;
  const toDate = q.toDate || q.endDate || q.dateTo;
  const rawSearch = q.q ?? q.search ?? q.query;
  const search = decodeQueryParam(rawSearch)?.trim() || undefined;

  return {
    limit,
    all: q.all === 'true' || q.all === '1',
    exclusiveStartKey,
    offset,
    isSearchRoute: searchRoute,
    fromDate: fromDate || undefined,
    toDate: toDate || undefined,
    search,
  };
}

export function encodeNextToken(key?: Record<string, unknown>): string | undefined {
  if (!key || Object.keys(key).length === 0) return undefined;
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}

export function buildCreatedAtFilter(
  fromDate?: string,
  toDate?: string,
  attrName = 'created_at',
): {
  FilterExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
} {
  if (!fromDate && !toDate) return {};
  const names: Record<string, string> = { '#dt': attrName };
  const values: Record<string, unknown> = {};
  let fe: string;
  if (fromDate && toDate) {
    values[':fd'] = fromDate;
    values[':td'] = toDate;
    fe = '#dt BETWEEN :fd AND :td';
  } else if (fromDate) {
    values[':fd'] = fromDate;
    fe = '#dt >= :fd';
  } else {
    values[':td'] = toDate!;
    fe = '#dt <= :td';
  }
  return { FilterExpression: fe, ExpressionAttributeNames: names, ExpressionAttributeValues: values };
}

/**
 * Normalize text for case-insensitive search/compare.
 * Collapses whitespace and removes spaces around `(`, `)`, and `&` so
 * `disc( 45` and `disc ( 45` match the same stored name.
 */
export function normalizeTextForSearch(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[()[\]{},./\\|&_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeQueryParam(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  try {
    return decodeURIComponent(trimmed.replace(/\+/g, ' '));
  } catch {
    return trimmed.replace(/\+/g, ' ');
  }
}

/** DynamoDB `contains()` on string attributes (case-sensitive). */
export function buildSearchContainsFilter(
  search: string | undefined,
  fieldNames: string[],
): {
  FilterExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
} {
  if (!search || fieldNames.length === 0) return {};
  const names: Record<string, string> = {};
  const parts: string[] = [];
  fieldNames.forEach((f, i) => {
    const nk = `#s${i}`;
    names[nk] = f;
    parts.push(`contains(${nk}, :q)`);
  });
  return {
    FilterExpression: `(${parts.join(' OR ')})`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: { ':q': search },
  };
}

/** DynamoDB cannot do case-insensitive `contains`; use this for in-memory filtering after Query/Scan. */
export function itemMatchesCaseInsensitiveSearch(
  item: Record<string, unknown>,
  search: string | undefined,
  fieldNames: string[],
): boolean {
  const q = normalizeTextForSearch(search ?? '');
  if (!q) return true;
  if (fieldNames.length === 0) return true;
  return fieldNames.some((f) => normalizeTextForSearch(String(item[f] ?? '')).includes(q));
}

/** Prefix match on string fields, case-insensitive (for typeahead on `item_name` / `name`). */
export function itemMatchesCaseInsensitivePrefix(
  item: Record<string, unknown>,
  prefix: string | undefined,
  fieldNames: string[],
): boolean {
  const p = normalizeTextForSearch(prefix ?? '');
  if (!p) return true;
  if (fieldNames.length === 0) return true;
  return fieldNames.some((f) => normalizeTextForSearch(String(item[f] ?? '')).startsWith(p));
}

/** Long or punctuation-heavy queries should use substring match, not typeahead prefix. */
export function searchPrefersSubstringMatch(search: string | undefined): boolean {
  const s = search?.trim() ?? '';
  if (s.length >= 10) return true;
  return /[()&]/.test(s);
}

export function mergeFilterExpressions(
  ...parts: Array<
    | {
        FilterExpression?: string;
        ExpressionAttributeNames?: Record<string, string>;
        ExpressionAttributeValues?: Record<string, unknown>;
      }
    | undefined
  >
): {
  FilterExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
} {
  const wrap = (expr: string) => {
    const t = expr.trim();
    // If it's already wrapped like "(a OR b)" avoid double-parens "((a OR b))"
    if (t.startsWith('(') && t.endsWith(')')) return t;
    return `(${t})`;
  };

  const filters: string[] = [];
  let names: Record<string, string> = {};
  let values: Record<string, unknown> = {};
  for (const p of parts) {
    if (!p?.FilterExpression) continue;
    filters.push(wrap(p.FilterExpression));
    if (p.ExpressionAttributeNames) names = { ...names, ...p.ExpressionAttributeNames };
    if (p.ExpressionAttributeValues) values = { ...values, ...p.ExpressionAttributeValues };
  }
  if (filters.length === 0) return {};
  return {
    FilterExpression: filters.join(' AND '),
    ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
    ExpressionAttributeValues: values,
  };
}

export function formatListResponse(
  items: unknown[],
  lastEvaluatedKey: Record<string, unknown> | undefined,
  list: ParsedListQuery,
  /** Total rows matching the same filters (not just this page). Omit when unknown. */
  total?: number,
  filterOptions?: Record<string, unknown>,
): string {
  return JSON.stringify({
    items,
    count: items.length,
    limit: list.limit,
    nextToken: encodeNextToken(lastEvaluatedKey),
    hasMore: !!lastEvaluatedKey,
    ...(typeof total === 'number' ? { total } : {}),
    ...(filterOptions ? { filter_options: filterOptions } : {}),
    filters: {
      ...(list.isSearchRoute && { searchRoute: true }),
      ...(list.fromDate && { fromDate: list.fromDate }),
      ...(list.toDate && { toDate: list.toDate }),
      ...(list.search && { search: list.search }),
    },
  });
}

/** Lambda responses are capped at 6 MB, so leave room for the rest of the body. */
const MAX_ALL_ROWS_BYTES = 5 * 1024 * 1024;

/** For `all=true`: every row from `start`, or as many as one response can carry. */
function rowsWithinResponseLimit(rows: unknown[], start: number): unknown[] {
  let bytes = 0;
  let end = start;
  while (end < rows.length) {
    bytes += Buffer.byteLength(JSON.stringify(rows[end]), 'utf8') + 1;
    if (bytes > MAX_ALL_ROWS_BYTES && end > start) break;
    end += 1;
  }
  return rows.slice(start, end);
}

/** Paginate a pre-sorted array using `list.offset` and `list.limit`; `nextToken` encodes `{ offset }`. */
export function formatOffsetListResponse(
  allRows: unknown[],
  list: ParsedListQuery,
  filterOptions?: Record<string, unknown>,
  extraFields?: Record<string, unknown>,
): string {
  const start = list.offset ?? 0;
  const page = list.all ? rowsWithinResponseLimit(allRows, start) : allRows.slice(start, start + list.limit);
  const nextOffset = start + page.length;
  const hasMore = nextOffset < allRows.length;
  return JSON.stringify({
    items: page,
    count: page.length,
    limit: list.limit,
    nextToken: hasMore ? encodeNextToken({ offset: nextOffset }) : undefined,
    hasMore,
    total: allRows.length,
    ...extraFields,
    ...(filterOptions ? { filter_options: filterOptions } : {}),
    filters: {
      ...(list.isSearchRoute && { searchRoute: true }),
      ...(list.fromDate && { fromDate: list.fromDate }),
      ...(list.toDate && { toDate: list.toDate }),
      ...(list.search && { search: list.search }),
    },
  });
}

export type ExtraFilter = {
  FilterExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
};

/**
 * With Query/Scan + FilterExpression, DynamoDB evaluates at most `Limit` items before filtering.
 * A low limit often returns zero matches even when matching rows exist later in partition order.
 * When doing substring `search`, raise the per-request read cap (capped at 1000).
 */
export function effectiveReadLimitForTextSearch(list: ParsedListQuery, hasSearch: boolean): number {
  if (!hasSearch) return list.limit;
  return Math.min(1000, Math.max(200, list.limit * 50));
}

/** Result shape for `queryByInstitution` / `scanTable` (avoids `DocumentClient.send` typing union with `void`). */
export type ListQueryResult = {
  Items: Record<string, unknown>[];
  LastEvaluatedKey?: Record<string, unknown>;
};

export async function queryByInstitution(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
  list: ParsedListQuery,
  options?: {
    /** Partition key attribute name (default `institutionId`; profile table uses `institution`) */
    partitionKey?: string;
    dateAttribute?: string;
    searchFields?: string[];
    extra?: ExtraFilter;
  },
): Promise<ListQueryResult> {
  const pk = options?.partitionKey ?? 'institutionId';
  const dateF = buildCreatedAtFilter(list.fromDate, list.toDate, options?.dateAttribute ?? 'created_at');
  const fields = options?.searchFields ?? [];
  const searchTrim = list.search?.trim();
  /** Case-insensitive search: filter in Lambda (DynamoDB `contains` is case-sensitive). */
  const useCaseInsensitiveSearch = Boolean(searchTrim && fields.length > 0);

  if (useCaseInsensitiveSearch) {
    const merged = mergeFilterExpressions(dateF, options?.extra);
    const collected: Record<string, unknown>[] = [];
    let lastKey: Record<string, unknown> | undefined = list.exclusiveStartKey;
    let iterations = 0;
    const batchLimit = 500;
    const maxIterations = 200;

    while (collected.length < list.limit && iterations < maxIterations) {
      const base: ConstructorParameters<typeof QueryCommand>[0] = {
        TableName: tableName,
        KeyConditionExpression: `${pk} = :i`,
        ExpressionAttributeValues: {
          ':i': institutionId,
          ...merged.ExpressionAttributeValues,
        },
        Limit: batchLimit,
        ExclusiveStartKey: lastKey,
      };
      if (merged.FilterExpression) {
        base.FilterExpression = merged.FilterExpression;
        if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
          base.ExpressionAttributeNames = merged.ExpressionAttributeNames;
        }
      }
      const res = await docClient.send(new QueryCommand(base));
      const batch = (res.Items ?? []) as Record<string, unknown>[];
      for (const it of batch) {
        if (itemMatchesCaseInsensitiveSearch(it, searchTrim, fields)) {
          collected.push(it);
          if (collected.length >= list.limit) break;
        }
      }
      lastKey = res.LastEvaluatedKey;
      iterations++;
      if (!lastKey) break;
      if (collected.length >= list.limit) break;
    }

    return {
      Items: collected.slice(0, list.limit),
      LastEvaluatedKey: lastKey,
    };
  }

  const searchF = buildSearchContainsFilter(list.search, fields);
  const merged = mergeFilterExpressions(dateF, searchF, options?.extra);
  const hasTextSearch = Boolean(list.search?.trim());

  const base: ConstructorParameters<typeof QueryCommand>[0] = {
    TableName: tableName,
    KeyConditionExpression: `${pk} = :i`,
    ExpressionAttributeValues: {
      ':i': institutionId,
      ...merged.ExpressionAttributeValues,
    },
    Limit: effectiveReadLimitForTextSearch(list, hasTextSearch && Boolean(searchF.FilterExpression)),
    ExclusiveStartKey: list.exclusiveStartKey,
  };
  if (merged.FilterExpression) {
    base.FilterExpression = merged.FilterExpression;
    if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
      base.ExpressionAttributeNames = merged.ExpressionAttributeNames;
    }
  }
  const res = await docClient.send(new QueryCommand(base));
  return {
    Items: (res.Items ?? []) as Record<string, unknown>[],
    LastEvaluatedKey: res.LastEvaluatedKey,
  };
}

/** GSI on the actions table: partition key `action_type` (must match DynamoDB index name). */
export const ACTION_TYPE_INDEX_NAME = 'actiontype';

/** GSI on the actions table: partition key `work_order_id` (must match DynamoDB index name). */
export const WORK_ORDER_ID_INDEX_NAME = 'work_order_id';

/** GSI on the actions table: partition key `itemId` (must match DynamoDB index name). */
export const ITEM_ID_INDEX_NAME = 'itemId_Index';

/** Dev beta table may use `ItemId_Index` (different casing). */
export const ITEM_ID_INDEX_FALLBACK_NAMES = ['itemId_Index', 'ItemId_Index'] as const;

function isMissingDynamoIndexError(error: unknown): boolean {
  const name = (error as { name?: string })?.name ?? '';
  const message = String((error as Error)?.message ?? error ?? '');
  return name === 'ValidationException' && message.toLowerCase().includes('index');
}

function uniqueIndexNames(names: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const name = String(raw || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** GSI on the items table: partition key `item_name` (must match DynamoDB index name). */
export const ITEM_NAME_INDEX_NAME = 'item_name';

/**
 * GSI on the items table for fast A–Z paging within an institution:
 * HASH `institutionId`, RANGE `item_name` (must match DynamoDB index name).
 */
export const INSTITUTION_ITEM_NAME_INDEX_NAME = 'institutionId-item_name';

/**
 * GSI on the items table for fast code-order paging within an institution:
 * HASH `institutionId`, RANGE `item_code` (must match DynamoDB index name).
 */
export const INSTITUTION_ITEM_CODE_INDEX_NAME = 'institutionId-item_code';

/** Build ExclusiveStartKey from the last returned item so fill-loop filters do not skip siblings in the same DynamoDB page. */
function buildInstitutionIndexExclusiveStartKey(
  item: Record<string, unknown>,
  indexName: string,
): Record<string, unknown> | undefined {
  const institutionId = item.institutionId ?? item.institution_id;
  const itemId = item.item_id ?? item.itemId;
  if (institutionId == null || itemId == null || String(itemId).trim() === '') {
    return undefined;
  }

  const key: Record<string, unknown> = {
    institutionId,
    item_id: itemId,
  };

  if (indexName === INSTITUTION_ITEM_CODE_INDEX_NAME) {
    const code = item.item_code ?? item.itemCode ?? itemId;
    if (code == null || String(code).trim() === '') return undefined;
    key.item_code = code;
    return key;
  }

  if (indexName === INSTITUTION_ITEM_NAME_INDEX_NAME) {
    const name = item.item_name ?? item.itemName ?? item.name;
    if (name == null || String(name).trim() === '') return undefined;
    key.item_name = name;
    return key;
  }

  return undefined;
}

/**
 * Query items for an institution in `item_name` order via {@link INSTITUTION_ITEM_NAME_INDEX_NAME}.
 * Uses DynamoDB cursors (`ExclusiveStartKey`) — O(page size), not O(catalog size).
 */
export async function queryItemsAlphabeticalByInstitution(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
  list: ParsedListQuery,
  options?: {
    indexName?: string;
    category?: string;
    searchFields?: string[];
    extra?: ExtraFilter;
    /** Extra in-memory filter (forces a fill loop until `list.limit` matches or the index is exhausted). */
    itemMatches?: (item: Record<string, unknown>) => boolean;
  },
): Promise<ListQueryResult> {
  const indexName = options?.indexName ?? INSTITUTION_ITEM_NAME_INDEX_NAME;
  const dateF = buildCreatedAtFilter(list.fromDate, list.toDate, 'created_at');
  const merged = mergeFilterExpressions(dateF, options?.extra);
  const fields = options?.searchFields ?? [];
  const searchTrim = list.search?.trim();
  const useCiSearch = Boolean(searchTrim && fields.length > 0);
  const itemMatches = options?.itemMatches;
  const needsFillLoop = useCiSearch || Boolean(merged.FilterExpression) || Boolean(itemMatches);

  const collected: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined = list.exclusiveStartKey;
  let iterations = 0;
  const maxIterations = needsFillLoop ? 50 : 1;
  const batchLimit = needsFillLoop ? 500 : list.limit;
  let stoppedMidBatch = false;

  while (collected.length < list.limit && iterations < maxIterations) {
    const base: ConstructorParameters<typeof QueryCommand>[0] = {
      TableName: tableName,
      IndexName: indexName,
      KeyConditionExpression: 'institutionId = :i',
      ExpressionAttributeValues: {
        ':i': institutionId,
        ...merged.ExpressionAttributeValues,
      },
      Limit: batchLimit,
      ExclusiveStartKey: lastKey,
      ScanIndexForward: true,
    };
    if (merged.FilterExpression) {
      base.FilterExpression = merged.FilterExpression;
      if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
        base.ExpressionAttributeNames = merged.ExpressionAttributeNames;
      }
    }

    const res = await docClient.send(new QueryCommand(base));
    const batch = (res.Items ?? []) as Record<string, unknown>[];
    stoppedMidBatch = false;
    for (const it of batch) {
      if (useCiSearch && !itemMatchesCaseInsensitiveSearch(it, searchTrim, fields)) {
        continue;
      }
      if (itemMatches && !itemMatches(it)) {
        continue;
      }
      collected.push(it);
      if (collected.length >= list.limit) {
        // Resume after this match — DynamoDB's LastEvaluatedKey is the batch end and
        // would skip remaining matches in the same page.
        lastKey = buildInstitutionIndexExclusiveStartKey(it, indexName) ?? res.LastEvaluatedKey;
        stoppedMidBatch = true;
        break;
      }
    }
    if (!stoppedMidBatch) {
      lastKey = res.LastEvaluatedKey;
    }
    iterations++;
    if (!lastKey) break;
    if (!needsFillLoop) break;
    if (collected.length >= list.limit) break;
  }

  return {
    Items: collected.slice(0, list.limit),
    LastEvaluatedKey: lastKey,
  };
}

/**
 * Query items for an institution in `item_code` order via {@link INSTITUTION_ITEM_CODE_INDEX_NAME}.
 * Same fill-loop / search behavior as {@link queryItemsAlphabeticalByInstitution}.
 */
export async function queryItemsByCodeByInstitution(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
  list: ParsedListQuery,
  options?: {
    indexName?: string;
    category?: string;
    searchFields?: string[];
    extra?: ExtraFilter;
    itemMatches?: (item: Record<string, unknown>) => boolean;
  },
): Promise<ListQueryResult> {
  return queryItemsAlphabeticalByInstitution(docClient, tableName, institutionId, list, {
    ...options,
    indexName: options?.indexName ?? INSTITUTION_ITEM_CODE_INDEX_NAME,
  });
}

/**
 * Query actions by `action_type` via the global secondary index (replaces Scan / main-table Query
 * with a filter on `action_type`). When `institutionId` is set, it is applied as a FilterExpression.
 */
export async function queryByActionType(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  actionType: string,
  list: ParsedListQuery,
  options?: {
    dateAttribute?: string;
    searchFields?: string[];
    extra?: ExtraFilter;
    institutionId?: string;
    /** Override default {@link ACTION_TYPE_INDEX_NAME} */
    indexName?: string;
  },
): Promise<ListQueryResult> {
  const indexName = options?.indexName ?? ACTION_TYPE_INDEX_NAME;
  const dateF = buildCreatedAtFilter(list.fromDate, list.toDate, options?.dateAttribute ?? 'created_at');
  const instF: ExtraFilter | undefined = options?.institutionId
    ? {
        FilterExpression: 'institutionId = :instId',
        ExpressionAttributeValues: { ':instId': options.institutionId },
      }
    : undefined;
  const fields = options?.searchFields ?? [];
  const searchTrim = list.search?.trim();
  const useCaseInsensitiveSearch = Boolean(searchTrim && fields.length > 0);

  if (useCaseInsensitiveSearch) {
    const merged = mergeFilterExpressions(dateF, instF, options?.extra);
    const collected: Record<string, unknown>[] = [];
    let lastKey: Record<string, unknown> | undefined = list.exclusiveStartKey;
    let iterations = 0;
    const batchLimit = 500;

    while (collected.length < list.limit && iterations < 50) {
      const base: ConstructorParameters<typeof QueryCommand>[0] = {
        TableName: tableName,
        IndexName: indexName,
        KeyConditionExpression: 'action_type = :at',
        ExpressionAttributeValues: {
          ':at': actionType,
          ...merged.ExpressionAttributeValues,
        },
        Limit: batchLimit,
        ExclusiveStartKey: lastKey,
      };
      if (merged.FilterExpression) {
        base.FilterExpression = merged.FilterExpression;
        if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
          base.ExpressionAttributeNames = merged.ExpressionAttributeNames;
        }
      }
      const res = await docClient.send(new QueryCommand(base));
      const batch = (res.Items ?? []) as Record<string, unknown>[];
      for (const it of batch) {
        if (itemMatchesCaseInsensitiveSearch(it, searchTrim, fields)) {
          collected.push(it);
          if (collected.length >= list.limit) break;
        }
      }
      lastKey = res.LastEvaluatedKey;
      iterations++;
      if (!lastKey) break;
      if (collected.length >= list.limit) break;
    }

    return {
      Items: collected.slice(0, list.limit),
      LastEvaluatedKey: lastKey,
    };
  }

  const searchF = buildSearchContainsFilter(list.search, fields);
  const merged = mergeFilterExpressions(dateF, searchF, instF, options?.extra);
  const hasTextSearch = Boolean(list.search?.trim());

  const base: ConstructorParameters<typeof QueryCommand>[0] = {
    TableName: tableName,
    IndexName: indexName,
    KeyConditionExpression: 'action_type = :at',
    ExpressionAttributeValues: {
      ':at': actionType,
      ...merged.ExpressionAttributeValues,
    },
    Limit: effectiveReadLimitForTextSearch(list, hasTextSearch && Boolean(searchF.FilterExpression)),
    ExclusiveStartKey: list.exclusiveStartKey,
  };
  if (merged.FilterExpression) {
    base.FilterExpression = merged.FilterExpression;
    if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
      base.ExpressionAttributeNames = merged.ExpressionAttributeNames;
    }
  }
  const res = await docClient.send(new QueryCommand(base));
  return {
    Items: (res.Items ?? []) as Record<string, unknown>[],
    LastEvaluatedKey: res.LastEvaluatedKey,
  };
}

/**
 * Query actions by `work_order_id` via the global secondary index. When `institutionId` is set,
 * it is applied as a FilterExpression.
 */
export async function queryByWorkOrderId(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  workOrderId: string,
  list: ParsedListQuery,
  options?: {
    dateAttribute?: string;
    searchFields?: string[];
    extra?: ExtraFilter;
    institutionId?: string;
    indexName?: string;
  },
): Promise<ListQueryResult> {
  const indexName = options?.indexName ?? WORK_ORDER_ID_INDEX_NAME;
  const dateF = buildCreatedAtFilter(list.fromDate, list.toDate, options?.dateAttribute ?? 'created_at');
  const instF: ExtraFilter | undefined = options?.institutionId
    ? {
        FilterExpression: 'institutionId = :instId',
        ExpressionAttributeValues: { ':instId': options.institutionId },
      }
    : undefined;
  const fields = options?.searchFields ?? [];
  const searchTrim = list.search?.trim();
  const useCaseInsensitiveSearch = Boolean(searchTrim && fields.length > 0);

  if (useCaseInsensitiveSearch) {
    const merged = mergeFilterExpressions(dateF, instF, options?.extra);
    const collected: Record<string, unknown>[] = [];
    let lastKey: Record<string, unknown> | undefined = list.exclusiveStartKey;
    let iterations = 0;
    const batchLimit = 500;

    while (collected.length < list.limit && iterations < 50) {
      const base: ConstructorParameters<typeof QueryCommand>[0] = {
        TableName: tableName,
        IndexName: indexName,
        KeyConditionExpression: 'work_order_id = :woid',
        ExpressionAttributeValues: {
          ':woid': workOrderId,
          ...merged.ExpressionAttributeValues,
        },
        Limit: batchLimit,
        ExclusiveStartKey: lastKey,
      };
      if (merged.FilterExpression) {
        base.FilterExpression = merged.FilterExpression;
        if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
          base.ExpressionAttributeNames = merged.ExpressionAttributeNames;
        }
      }
      const res = await docClient.send(new QueryCommand(base));
      const batch = (res.Items ?? []) as Record<string, unknown>[];
      for (const it of batch) {
        if (itemMatchesCaseInsensitiveSearch(it, searchTrim, fields)) {
          collected.push(it);
          if (collected.length >= list.limit) break;
        }
      }
      lastKey = res.LastEvaluatedKey;
      iterations++;
      if (!lastKey) break;
      if (collected.length >= list.limit) break;
    }

    return {
      Items: collected.slice(0, list.limit),
      LastEvaluatedKey: lastKey,
    };
  }

  const searchF = buildSearchContainsFilter(list.search, fields);
  const merged = mergeFilterExpressions(dateF, searchF, instF, options?.extra);
  const hasTextSearch = Boolean(list.search?.trim());

  const base: ConstructorParameters<typeof QueryCommand>[0] = {
    TableName: tableName,
    IndexName: indexName,
    KeyConditionExpression: 'work_order_id = :woid',
    ExpressionAttributeValues: {
      ':woid': workOrderId,
      ...merged.ExpressionAttributeValues,
    },
    Limit: effectiveReadLimitForTextSearch(list, hasTextSearch && Boolean(searchF.FilterExpression)),
    ExclusiveStartKey: list.exclusiveStartKey,
  };
  if (merged.FilterExpression) {
    base.FilterExpression = merged.FilterExpression;
    if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
      base.ExpressionAttributeNames = merged.ExpressionAttributeNames;
    }
  }
  const res = await docClient.send(new QueryCommand(base));
  return {
    Items: (res.Items ?? []) as Record<string, unknown>[],
    LastEvaluatedKey: res.LastEvaluatedKey,
  };
}

/**
 * Query actions by `itemId` via the global secondary index (`itemId_Index`). When `institutionId`
 * is set, it is applied as a FilterExpression (same pattern as {@link queryByActionType}).
 */
async function queryByItemIdViaIndex(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  itemId: string,
  list: ParsedListQuery,
  indexName: string,
  options?: {
    dateAttribute?: string;
    searchFields?: string[];
    extra?: ExtraFilter;
    institutionId?: string;
  },
): Promise<ListQueryResult> {
  const dateF = buildCreatedAtFilter(list.fromDate, list.toDate, options?.dateAttribute ?? 'created_at');
  const instF: ExtraFilter | undefined = options?.institutionId
    ? {
        FilterExpression: 'institutionId = :instId',
        ExpressionAttributeValues: { ':instId': options.institutionId },
      }
    : undefined;
  const fields = options?.searchFields ?? [];
  const searchTrim = list.search?.trim();
  const useCaseInsensitiveSearch = Boolean(searchTrim && fields.length > 0);

  if (useCaseInsensitiveSearch) {
    const merged = mergeFilterExpressions(dateF, instF, options?.extra);
    const collected: Record<string, unknown>[] = [];
    let lastKey: Record<string, unknown> | undefined = list.exclusiveStartKey;
    let iterations = 0;
    const batchLimit = 500;

    while (collected.length < list.limit && iterations < 50) {
      const base: ConstructorParameters<typeof QueryCommand>[0] = {
        TableName: tableName,
        IndexName: indexName,
        KeyConditionExpression: 'itemId = :iid',
        ExpressionAttributeValues: {
          ':iid': itemId,
          ...merged.ExpressionAttributeValues,
        },
        Limit: batchLimit,
        ExclusiveStartKey: lastKey,
      };
      if (merged.FilterExpression) {
        base.FilterExpression = merged.FilterExpression;
        if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
          base.ExpressionAttributeNames = merged.ExpressionAttributeNames;
        }
      }
      const res = await docClient.send(new QueryCommand(base));
      const batch = (res.Items ?? []) as Record<string, unknown>[];
      for (const it of batch) {
        if (itemMatchesCaseInsensitiveSearch(it, searchTrim, fields)) {
          collected.push(it);
          if (collected.length >= list.limit) break;
        }
      }
      lastKey = res.LastEvaluatedKey;
      iterations++;
      if (!lastKey) break;
      if (collected.length >= list.limit) break;
    }

    return {
      Items: collected.slice(0, list.limit),
      LastEvaluatedKey: lastKey,
    };
  }

  const searchF = buildSearchContainsFilter(list.search, fields);
  const merged = mergeFilterExpressions(dateF, searchF, instF, options?.extra);
  const hasTextSearch = Boolean(list.search?.trim());

  const base: ConstructorParameters<typeof QueryCommand>[0] = {
    TableName: tableName,
    IndexName: indexName,
    KeyConditionExpression: 'itemId = :iid',
    ExpressionAttributeValues: {
      ':iid': itemId,
      ...merged.ExpressionAttributeValues,
    },
    Limit: effectiveReadLimitForTextSearch(list, hasTextSearch && Boolean(searchF.FilterExpression)),
    ExclusiveStartKey: list.exclusiveStartKey,
  };
  if (merged.FilterExpression) {
    base.FilterExpression = merged.FilterExpression;
    if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
      base.ExpressionAttributeNames = merged.ExpressionAttributeNames;
    }
  }
  const res = await docClient.send(new QueryCommand(base));
  return {
    Items: (res.Items ?? []) as Record<string, unknown>[],
    LastEvaluatedKey: res.LastEvaluatedKey,
  };
}

async function queryByItemIdViaInstitution(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  itemId: string,
  list: ParsedListQuery,
  options?: {
    dateAttribute?: string;
    searchFields?: string[];
    extra?: ExtraFilter;
    institutionId?: string;
  },
): Promise<ListQueryResult> {
  const institutionId = String(options?.institutionId || '').trim();
  if (!institutionId) {
    return { Items: [], LastEvaluatedKey: undefined };
  }

  const itemF: ExtraFilter = {
    FilterExpression: '(itemId = :itemIdValue OR item_id = :itemIdValue)',
    ExpressionAttributeValues: { ':itemIdValue': itemId },
  };

  return queryByInstitution(docClient, tableName, institutionId, list, {
    dateAttribute: options?.dateAttribute,
    searchFields: options?.searchFields,
    extra: mergeFilterExpressions(itemF, options?.extra),
  });
}

function isItemIdIndexCursor(key?: Record<string, unknown>): boolean {
  if (!key) return false;
  return 'itemId' in key || 'ItemId' in key;
}

function isInstitutionTableCursor(key?: Record<string, unknown>): boolean {
  if (!key) return false;
  return 'institutionId' in key && !isItemIdIndexCursor(key);
}

export async function queryByItemId(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  itemId: string,
  list: ParsedListQuery,
  options?: {
    dateAttribute?: string;
    searchFields?: string[];
    extra?: ExtraFilter;
    institutionId?: string;
    indexName?: string;
  },
): Promise<ListQueryResult> {
  const cursor = list.exclusiveStartKey;
  const hasCursor = Boolean(cursor && Object.keys(cursor).length > 0);

  if (hasCursor && isInstitutionTableCursor(cursor)) {
    if (!options?.institutionId) {
      return { Items: [], LastEvaluatedKey: undefined };
    }
    return queryByItemIdViaInstitution(docClient, tableName, itemId, list, options);
  }

  const indexCandidates = uniqueIndexNames([
    options?.indexName,
    process.env.ITEM_ID_INDEX_NAME,
    ...ITEM_ID_INDEX_FALLBACK_NAMES,
  ]);

  let indexResult: ListQueryResult = { Items: [], LastEvaluatedKey: undefined };
  let lastError: unknown;
  for (const indexName of indexCandidates) {
    try {
      indexResult = await queryByItemIdViaIndex(docClient, tableName, itemId, list, indexName, options);
      break;
    } catch (error) {
      if (!isMissingDynamoIndexError(error)) {
        throw error;
      }
      lastError = error;
    }
  }

  if (!options?.institutionId) {
    if (indexResult.Items.length === 0 && lastError) {
      try {
        return await queryByItemIdViaInstitution(docClient, tableName, itemId, list, options);
      } catch (error) {
        console.warn('[queryByItemId] index query failed; institution fallback also failed', {
          itemId,
          indexCandidates,
          indexError: String((lastError as Error)?.message ?? lastError),
          fallbackError: String((error as Error)?.message ?? error),
        });
        throw error;
      }
    }
    return indexResult;
  }

  if (hasCursor || indexResult.LastEvaluatedKey) {
    return indexResult;
  }

  try {
    const instResult = await queryByItemIdViaInstitution(docClient, tableName, itemId, list, options);
    const seen = new Set<string>();
    const merged: Record<string, unknown>[] = [];
    for (const row of [...indexResult.Items, ...instResult.Items]) {
      const key = String(row.action_id ?? row.actionId ?? JSON.stringify(row));
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(row);
      if (merged.length >= list.limit) break;
    }
    return {
      Items: merged,
      LastEvaluatedKey: indexResult.LastEvaluatedKey ?? instResult.LastEvaluatedKey,
    };
  } catch (error) {
    if (indexResult.Items.length > 0) {
      return indexResult;
    }
    if (lastError) {
      console.warn('[queryByItemId] institution merge failed', {
        itemId,
        institutionId: options.institutionId,
        indexError: String((lastError as Error)?.message ?? lastError),
        fallbackError: String((error as Error)?.message ?? error),
      });
      throw error;
    }
    throw error;
  }
}

/**
 * Total number of rows for `institutionId` matching the same filters as `queryByInstitution`
 * (used for list `total` — may scan the full partition when case-insensitive search is active).
 */
export async function countByInstitution(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
  list: ParsedListQuery,
  options?: {
    partitionKey?: string;
    dateAttribute?: string;
    searchFields?: string[];
    extra?: ExtraFilter;
  },
): Promise<number> {
  const pk = options?.partitionKey ?? 'institutionId';
  const dateF = buildCreatedAtFilter(list.fromDate, list.toDate, options?.dateAttribute ?? 'created_at');
  const fields = options?.searchFields ?? [];
  const searchTrim = list.search?.trim();
  const useCaseInsensitiveSearch = Boolean(searchTrim && fields.length > 0);

  if (useCaseInsensitiveSearch) {
    const merged = mergeFilterExpressions(dateF, options?.extra);
    let total = 0;
    let lastKey: Record<string, unknown> | undefined = undefined;
    const batchLimit = 500;

    for (;;) {
      const base: ConstructorParameters<typeof QueryCommand>[0] = {
        TableName: tableName,
        KeyConditionExpression: `${pk} = :i`,
        ExpressionAttributeValues: {
          ':i': institutionId,
          ...merged.ExpressionAttributeValues,
        },
        Limit: batchLimit,
        ExclusiveStartKey: lastKey,
      };
      if (merged.FilterExpression) {
        base.FilterExpression = merged.FilterExpression;
        if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
          base.ExpressionAttributeNames = merged.ExpressionAttributeNames;
        }
      }
      const res = await docClient.send(new QueryCommand(base));
      const batch = (res.Items ?? []) as Record<string, unknown>[];
      for (const it of batch) {
        if (itemMatchesCaseInsensitiveSearch(it, searchTrim, fields)) {
          total++;
        }
      }
      lastKey = res.LastEvaluatedKey;
      if (!lastKey) break;
    }
    return total;
  }

  const searchF = buildSearchContainsFilter(list.search, fields);
  const merged = mergeFilterExpressions(dateF, searchF, options?.extra);
  let total = 0;
  let lastKey: Record<string, unknown> | undefined = undefined;

  for (;;) {
    const base: ConstructorParameters<typeof QueryCommand>[0] = {
      TableName: tableName,
      KeyConditionExpression: `${pk} = :i`,
      ExpressionAttributeValues: {
        ':i': institutionId,
        ...merged.ExpressionAttributeValues,
      },
      Select: 'COUNT',
      Limit: 500,
      ExclusiveStartKey: lastKey,
    };
    if (merged.FilterExpression) {
      base.FilterExpression = merged.FilterExpression;
      if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
        base.ExpressionAttributeNames = merged.ExpressionAttributeNames;
      }
    }
    const res = await docClient.send(new QueryCommand(base));
    total += res.Count ?? 0;
    lastKey = res.LastEvaluatedKey;
    if (!lastKey) break;
  }
  return total;
}

export async function scanTable(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  list: ParsedListQuery,
  options?: {
    dateAttribute?: string;
    searchFields?: string[];
    extra?: ExtraFilter;
  },
): Promise<ListQueryResult> {
  const dateF = buildCreatedAtFilter(list.fromDate, list.toDate, options?.dateAttribute ?? 'created_at');
  const fields = options?.searchFields ?? [];
  const searchTrim = list.search?.trim();
  const useCaseInsensitiveSearch = Boolean(searchTrim && fields.length > 0);

  if (useCaseInsensitiveSearch) {
    const merged = mergeFilterExpressions(dateF, options?.extra);
    const collected: Record<string, unknown>[] = [];
    let lastKey: Record<string, unknown> | undefined = list.exclusiveStartKey;
    let iterations = 0;
    const batchLimit = 500;

    while (collected.length < list.limit && iterations < 50) {
      const scanInput: ConstructorParameters<typeof ScanCommand>[0] = {
        TableName: tableName,
        Limit: batchLimit,
        ExclusiveStartKey: lastKey,
      };
      if (
        merged.ExpressionAttributeValues &&
        Object.keys(merged.ExpressionAttributeValues).length > 0
      ) {
        scanInput.ExpressionAttributeValues = merged.ExpressionAttributeValues;
      }
      if (merged.FilterExpression) {
        scanInput.FilterExpression = merged.FilterExpression;
        if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
          scanInput.ExpressionAttributeNames = merged.ExpressionAttributeNames;
        }
      }
      const res = await docClient.send(new ScanCommand(scanInput));
      const batch = (res.Items ?? []) as Record<string, unknown>[];
      for (const it of batch) {
        if (itemMatchesCaseInsensitiveSearch(it, searchTrim, fields)) {
          collected.push(it);
          if (collected.length >= list.limit) break;
        }
      }
      lastKey = res.LastEvaluatedKey;
      iterations++;
      if (!lastKey) break;
      if (collected.length >= list.limit) break;
    }

    return {
      Items: collected.slice(0, list.limit),
      LastEvaluatedKey: lastKey,
    };
  }

  const searchF = buildSearchContainsFilter(list.search, fields);
  const merged = mergeFilterExpressions(dateF, searchF, options?.extra);
  const hasTextSearch = Boolean(list.search?.trim());

  const scanInput: ConstructorParameters<typeof ScanCommand>[0] = {
    TableName: tableName,
    Limit: effectiveReadLimitForTextSearch(list, hasTextSearch && Boolean(searchF.FilterExpression)),
    ExclusiveStartKey: list.exclusiveStartKey,
  };
  if (
    merged.ExpressionAttributeValues &&
    Object.keys(merged.ExpressionAttributeValues).length > 0
  ) {
    scanInput.ExpressionAttributeValues = merged.ExpressionAttributeValues;
  }
  if (merged.FilterExpression) {
    scanInput.FilterExpression = merged.FilterExpression;
    if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
      scanInput.ExpressionAttributeNames = merged.ExpressionAttributeNames;
    }
  }
  const res = await docClient.send(new ScanCommand(scanInput));
  return {
    Items: (res.Items ?? []) as Record<string, unknown>[],
    LastEvaluatedKey: res.LastEvaluatedKey,
  };
}

/** Parse the first valid date field on a record (ms since epoch, 0 if none). */
export function parseDocumentDateTs(
  item: Record<string, unknown>,
  ...dateFields: string[]
): number {
  for (const field of dateFields) {
    const ts = Date.parse(String(item[field] ?? ''));
    if (Number.isFinite(ts)) return ts;
  }
  return 0;
}

/** Sort list rows newest-first by document date fields, then optional tie-breaker. */
export function sortRecordsByDateDesc<T extends Record<string, unknown>>(
  items: T[],
  dateFields: string[],
  tieBreaker?: (a: T, b: T) => number,
): T[] {
  return [...items].sort((a, b) => {
    const dateDiff = parseDocumentDateTs(b, ...dateFields) - parseDocumentDateTs(a, ...dateFields);
    if (dateDiff !== 0) return dateDiff;
    return tieBreaker ? tieBreaker(a, b) : 0;
  });
}
