import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.WORK_ORDERS_TABLE 
  : process.env.BETA_WORK_ORDERS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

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

function toInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : undefined;
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const workOrderNumber = event.pathParameters?.workOrderNumber;
    const deptName = event.pathParameters?.deptName;
    const division = event.pathParameters?.division;

    const institutionIdQueryRaw = event.queryStringParameters?.institutionId;
    const institutionIdQuery = institutionIdQueryRaw
      ? stripWrappingQuotes(institutionIdQueryRaw)
      : undefined;

    if (institutionId && workOrderNumber) {
      // Get single work order using composite key
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: { 
          institutionId,
          work_order_number: workOrderNumber,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS,
          body: JSON.stringify({ error: 'Work order not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: HEADERS,
        body: JSON.stringify(result.Item),
      };
    } else {
      // Get all work orders
      const result = await docClient.send(new ScanCommand({
        TableName: TABLE_NAME,
      }));

      // Filter by institutionId if provided
      let items = result.Items || [];

      const institutionFilter = institutionIdQuery ?? institutionId;
      if (institutionFilter) {
        items = items.filter((item: any) => item.institutionId === institutionFilter);
      }

      // Filter by deptName/division when using /list-work-orders/{deptName}/{division}
      if (deptName) {
        items = items.filter((item: any) => item.deptName === deptName);
      }
      if (division) {
        items = items.filter((item: any) => item.division === division);
      }

      // Basic pagination: ?limit=50&page=1
      const limit = toInt(event.queryStringParameters?.limit) ?? 50;
      const page = toInt(event.queryStringParameters?.page) ?? 1;
      const safeLimit = Math.min(Math.max(limit, 1), 200);
      const safePage = Math.max(page, 1);
      const start = (safePage - 1) * safeLimit;
      const pagedItems = items.slice(start, start + safeLimit);

      const totalWorkOrders = items.length;
      const totalPages = Math.max(1, Math.ceil(totalWorkOrders / safeLimit));

      const isListRoute = Boolean(deptName || division);
      const dataForResponse = pagedItems.map((item: any) => ({
        contractorName: item.contractorName,
        projectType: item.projectType,
        location: item.location,
        status: item.status,
        woNumber: item.woNumber ?? item.work_order_number ?? item.workOrderNumber,
        woValue: item.woValue,
        date: item.woDate ?? item.date,
        completionDate: item.completionDate,
      }));

      return {
        statusCode: 200,
        headers: HEADERS,
        body: JSON.stringify(
          isListRoute
            ? {
                message: 'Work Orders fetched successfully',
                data: dataForResponse,
                page: safePage,
                limit: safeLimit,
                totalPages,
                totalWorkOrders,
              }
            : {
                data: pagedItems,
                page: safePage,
                limit: safeLimit,
                totalPages,
                totalWorkOrders,
              }
        ),
      };
    }
  } catch (error) {
    console.error('Error getting work order:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
