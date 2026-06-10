import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  buildOperationLocationFilter,
  formatListResponse,
  HEADERS_JSON,
  mergeFilterExpressions,
  parseListQuery,
  parseOptionalSingleLoc,
  queryByInstitution,
  scanTable,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { equalsStageLabel } from '../../../shared/stage-labels';
import { isDivisionSheetRecord } from '../../../shared/division-sheet';
import { resolveWorkOrdersTable, workOrdersDocClient } from '../../dynamo-client';

const docClient = workOrdersDocClient;

const TABLE_NAME = resolveWorkOrdersTable(process.env.WORK_ORDERS_TABLE, process.env.BETA_WORK_ORDERS_TABLE);

const SEARCH_FIELDS = [
  'woNumber',
  'work_order_number',
  'contractorName',
  'projectType',
  'location',
  'status',
  'deptName',
  'division',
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

      const itemLoc = result.Item.operationLocation as string | undefined;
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

    console.log(LOG, 'branch list', {
      institutionFilter: institutionFilter ?? '(none — will scan)',
      listLimit: list.limit,
      hasNextToken: Boolean(list.exclusiveStartKey),
      search: list.search,
      fromDate: list.fromDate,
      toDate: list.toDate,
    });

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
    const scopedItems = deptName || division
      ? rawItems.filter((item: Record<string, unknown>) => {
          if (isDivisionSheetRecord(item.work_order_number ?? item.woNumber)) return false;
          const itemDept = String(item.deptName ?? item.department_name ?? '').trim();
          const itemDivision = String(item.division ?? '').trim();
          if (deptName && !equalsStageLabel(itemDept, decodeURIComponent(deptName))) return false;
          if (division && !equalsStageLabel(itemDivision, decodeURIComponent(division))) return false;
          return true;
        })
      : rawItems.filter((item: Record<string, unknown>) => !isDivisionSheetRecord(item.work_order_number ?? item.woNumber));
    console.log(LOG, 'dynamo list result', {
      mode: institutionFilter ? 'queryByInstitution' : 'scanTable',
      itemCount: scopedItems.length,
      hasMore: Boolean(result.LastEvaluatedKey),
    });
    const isListRoute = Boolean(deptName || division);
    const items = isListRoute
      ? scopedItems.map((item: Record<string, unknown>) => ({
          contractorName: item.contractorName,
          projectType: item.projectType,
          location: item.location,
          status: item.status,
          woNumber: item.woNumber ?? item.work_order_number ?? item.workOrderNumber,
          woValue: item.woValue,
          date: item.woDate ?? item.date,
          completionDate: item.completionDate,
        }))
      : rawItems;

    const payload = JSON.parse(formatListResponse(items, result.LastEvaluatedKey, list)) as Record<
      string,
      unknown
    >;
    if (isListRoute) {
      payload.message = 'Work Orders fetched successfully';
    }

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
