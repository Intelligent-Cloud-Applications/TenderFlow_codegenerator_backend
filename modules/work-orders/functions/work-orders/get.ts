import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  buildOperationLocationFilter,
  formatListResponse,
  HEADERS_JSON,
  mergeFilterExpressions,
  parseListQuery,
  parseRequiredSingleLoc,
  queryByInstitution,
  scanTable,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.WORK_ORDERS_TABLE
  : process.env.BETA_WORK_ORDERS_TABLE;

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
    const locParsed = parseRequiredSingleLoc(event);
    if (!locParsed.ok) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: locParsed.error }),
      };
    }
    const { loc } = locParsed;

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
    } catch {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'Invalid URL-encoded path/query parameters' }),
      };
    }

    if (institutionId && workOrderNumber) {
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME!,
        Key: {
          institutionId,
          work_order_number: workOrderNumber,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Work order not found' }),
        };
      }

      const itemLoc = result.Item.operationLocation as string | undefined;
      if (itemLoc !== loc) {
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Work order not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify(result.Item),
      };
    }

    const list = parseListQuery(event);
    const institutionFilter = institutionIdQuery ?? institutionId;

    const routeExtra = mergeFilterExpressions(
      buildOperationLocationFilter(loc),
      deptName
        ? {
            FilterExpression: 'deptName = :deptName',
            ExpressionAttributeValues: { ':deptName': deptName },
          }
        : undefined,
      division
        ? {
            FilterExpression: 'division = :division',
            ExpressionAttributeValues: { ':division': division },
          }
        : undefined,
    );

    const extra = routeExtra;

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
    const isListRoute = Boolean(deptName || division);
    const items = isListRoute
      ? rawItems.map((item: Record<string, unknown>) => ({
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
    return handleApiError(error, event, 'work-orders/get');
  }
};
