import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  buildOperationLocationFilter,
  formatListResponse,
  MAX_PAGE_LIMIT,
  formatOffsetListResponse,
  HEADERS_JSON,
  matchesOperationLocation,
  mergeFilterExpressions,
  parseListQuery,
  parseOptionalSingleLoc,
  queryByInstitution,
  readOperationLocation,
  scanTable,
  sortRecordsByDateDesc,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { divisionsMatch, equalsStageLabel } from '../../../shared/stage-labels';
import { isDivisionSheetRecord } from '../../../shared/division-sheet';
import { resolveWorkOrdersTable, workOrdersDocClient } from '../../dynamo-client';

const docClient = workOrdersDocClient;

const TABLE_NAME = resolveWorkOrdersTable(process.env.WORK_ORDERS_TABLE, process.env.BETA_WORK_ORDERS_TABLE);

const SEARCH_FIELDS = [
  'woNumber',
  'work_order_number',
  'contractorName',
  'contractor_name',
  'projectType',
  'project_type',
  'location',
  'status',
  'deptName',
  'department_name',
  'division',
  'sub_division',
];

const LOG = '[work-orders/get]';

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

async function queryAllByInstitution(institutionId: string): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let key: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME!,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId },
        ExclusiveStartKey: key,
      }),
    );
    items.push(...((page.Items ?? []) as Record<string, unknown>[]));
    key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);
  return items;
}

function decodePathParam(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const reqId = event.requestContext?.requestId;
    console.log(LOG, 'request', {
      requestId: reqId,
      path: event.path,
      resource: event.resource,
      httpMethod: event.httpMethod,
      pathParameters: event.pathParameters,
      queryKeys: event.queryStringParameters ? Object.keys(event.queryStringParameters) : [],
    });

    const locParsed = parseOptionalSingleLoc(event);
    if (!locParsed.ok) {
      console.warn(LOG, 'loc rejected', locParsed.error);
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: locParsed.error }),
      };
    }
    const { loc } = locParsed;
    if (loc) {
      console.log(LOG, 'loc ok', { loc });
    } else {
      console.log(LOG, 'loc skipped (optional)');
    }

    const rawInstitutionId = event.pathParameters?.institutionId;
    const rawWorkOrderNumber = event.pathParameters?.workOrderNumber;
    const deptName = event.pathParameters?.deptName;
    const division = event.pathParameters?.division;

    const institutionIdQueryRaw = event.queryStringParameters?.institutionId;
    const rawInstitutionIdQuery = institutionIdQueryRaw ? stripWrappingQuotes(institutionIdQueryRaw) : undefined;

    let institutionId: string | undefined;
    let workOrderNumber: string | undefined;
    let institutionIdQuery: string | undefined;
    try {
      institutionId = rawInstitutionId ? stripWrappingQuotes(decodeURIComponent(rawInstitutionId)) : undefined;
      workOrderNumber = rawWorkOrderNumber
        ? stripWrappingQuotes(decodeURIComponent(rawWorkOrderNumber))
        : undefined;
      institutionIdQuery = rawInstitutionIdQuery
        ? stripWrappingQuotes(decodeURIComponent(rawInstitutionIdQuery))
        : undefined;
    } catch (e) {
      console.warn(LOG, 'decode path/query failed', e);
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'Invalid URL-encoded path/query parameters' }),
      };
    }

    console.log(LOG, 'parsed', {
      institutionId,
      workOrderNumber,
      institutionIdQuery,
      deptName,
      division,
      tableName: TABLE_NAME,
    });

    if (institutionId && workOrderNumber) {
      console.log(LOG, 'branch single GetCommand', {
        key: { institutionId, work_order_number: workOrderNumber },
        expectedLoc: loc,
      });
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME!,
        Key: {
          institutionId,
          work_order_number: workOrderNumber,
        },
      }));

      if (!result.Item) {
        console.warn(LOG, 'GetCommand empty item', {
          institutionId,
          work_order_number: workOrderNumber,
        });
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Work order not found' }),
        };
      }

      const itemLoc = readOperationLocation(result.Item as Record<string, unknown>);
      if (loc && itemLoc && itemLoc !== loc) {
        console.warn(LOG, 'operationLocation mismatch on direct get (returning item anyway)', {
          requestLoc: loc,
          itemOperationLocation: itemLoc,
          work_order_number: workOrderNumber,
        });
      }

      console.log(LOG, 'single get ok', { work_order_number: workOrderNumber });
      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify(result.Item),
      };
    }

    const list = parseListQuery(event);
    const institutionFilter = institutionIdQuery ?? institutionId;
    const decodedDept = decodePathParam(deptName);
    const decodedDivision = decodePathParam(division);
    const isListRoute = Boolean(decodedDept || decodedDivision);

    console.log(LOG, 'branch list', {
      institutionFilter: institutionFilter ?? '(none — will scan)',
      listLimit: list.limit,
      hasNextToken: Boolean(list.exclusiveStartKey),
      search: list.search,
      fromDate: list.fromDate,
      toDate: list.toDate,
      isListRoute,
    });

    if (isListRoute && institutionFilter) {
      const allItems = await queryAllByInstitution(institutionFilter);
      const scopedItems = allItems.filter((item) => {
        if (isDivisionSheetRecord(item.work_order_number ?? item.woNumber)) return false;
        if (!matchesOperationLocation(item, loc)) return false;
        const itemDept = String(item.deptName ?? item.department_name ?? '').trim();
        const itemDivision = String(item.division ?? item.division_name ?? item.divisionName ?? '').trim();
        if (decodedDept && !equalsStageLabel(itemDept, decodedDept)) return false;
        if (decodedDivision && !equalsStageLabel(itemDivision, decodedDivision) && !divisionsMatch(itemDivision, decodedDivision)) return false;
        return true;
      });

      console.log(LOG, 'stage list result', {
        itemCount: scopedItems.length,
        department: decodedDept,
        division: decodedDivision,
      });

      const sortedScopedItems = sortRecordsByDateDesc(
        scopedItems,
        ['wo_date', 'woDate', 'created_at', 'createdAt'],
        (a, b) => String(b.work_order_number ?? b.woNumber ?? '').localeCompare(
          String(a.work_order_number ?? a.woNumber ?? ''),
        ),
      );

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: (() => {
          const payload = JSON.parse(formatOffsetListResponse(sortedScopedItems, list)) as Record<string, unknown>;
          payload.message = 'Work Orders fetched successfully';
          return JSON.stringify(payload);
        })(),
      };
    }

    const routeExtra = mergeFilterExpressions(
      loc ? buildOperationLocationFilter(loc) : undefined,
    );

    const extra = routeExtra;
    if (extra.FilterExpression) {
      console.log(LOG, 'merged FilterExpression', {
        filter: extra.FilterExpression,
        hasNames: Boolean(extra.ExpressionAttributeNames),
      });
    }

    if (list.all && institutionFilter) {
      const collected: Record<string, unknown>[] = [];
      let lastKey: Record<string, unknown> | undefined;
      do {
        const page = await queryByInstitution(
          docClient,
          TABLE_NAME!,
          institutionFilter,
          { ...list, limit: MAX_PAGE_LIMIT, exclusiveStartKey: lastKey },
          { searchFields: SEARCH_FIELDS, extra },
        );
        collected.push(...((page.Items ?? []) as Record<string, unknown>[]));
        lastKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
      } while (lastKey);

      const everyWorkOrder = sortRecordsByDateDesc(
        collected.filter((item) => !isDivisionSheetRecord(item.work_order_number ?? item.woNumber)),
        ['wo_date', 'woDate', 'created_at', 'createdAt'],
        (a, b) => String(b.work_order_number ?? b.woNumber ?? '').localeCompare(
          String(a.work_order_number ?? a.woNumber ?? ''),
        ),
      );

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: formatOffsetListResponse(everyWorkOrder, list),
      };
    }

    const result = institutionFilter
      ? await queryByInstitution(docClient, TABLE_NAME!, institutionFilter, list, {
          searchFields: SEARCH_FIELDS,
          extra,
        })
      : await scanTable(docClient, TABLE_NAME!, list, {
          searchFields: SEARCH_FIELDS,
          extra,
        });

    const rawItems = result.Items ?? [];
    const items = sortRecordsByDateDesc(
      rawItems.filter(
        (item: Record<string, unknown>) => !isDivisionSheetRecord(item.work_order_number ?? item.woNumber),
      ),
      ['wo_date', 'woDate', 'created_at', 'createdAt'],
      (a, b) => String(b.work_order_number ?? b.woNumber ?? '').localeCompare(
        String(a.work_order_number ?? a.woNumber ?? ''),
      ),
    );
    console.log(LOG, 'dynamo list result', {
      mode: institutionFilter ? 'queryByInstitution' : 'scanTable',
      itemCount: items.length,
      hasMore: Boolean(result.LastEvaluatedKey),
    });

    const payload = JSON.parse(formatListResponse(items, result.LastEvaluatedKey, list)) as Record<
      string,
      unknown
    >;

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify(payload),
    };
  } catch (error) {
    console.error(LOG, 'unhandled error', error);
    return handleApiError(error, event, 'work-orders/get');
  }
};
