import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  buildOperationLocationFilter,
  formatListResponse,
  HEADERS_JSON,
  mergeFilterExpressions,
  parseListQuery,
  parseOptionalSingleLoc,
  queryByInstitution,
  readOperationLocation,
  scanTable,
  sortRecordsByDateDesc,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.PURCHASE_ORDERS_TABLE
  : process.env.BETA_PURCHASE_ORDERS_TABLE;

const SEARCH_FIELDS = ['po_number', 'work_order_number', 'vendor_name', 'status'];

const HEADERS = HEADERS_JSON;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const locParsed = parseOptionalSingleLoc(event);
    if (!locParsed.ok) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: locParsed.error }),
      };
    }
    const { loc } = locParsed;

    const institutionId =
      event.pathParameters?.institutionId
      ?? event.queryStringParameters?.institutionId;
    let poNumber = event.pathParameters?.poNumber;
    if (poNumber) {
      try {
        poNumber = decodeURIComponent(poNumber);
        if (poNumber.includes('%')) {
          poNumber = decodeURIComponent(poNumber);
        }
      } catch (e) {
        console.warn('Failed to fully decode poNumber:', e);
      }
    }

    let workOrderNumber = event.queryStringParameters?.work_order_number;
    if (workOrderNumber) {
      try {
        workOrderNumber = decodeURIComponent(workOrderNumber);
        if (workOrderNumber.includes('%')) {
          workOrderNumber = decodeURIComponent(workOrderNumber);
        }
      } catch (e) {
        console.warn('Failed to fully decode workOrderNumber:', e);
      }
    }

    if (institutionId && poNumber) {
      const result = await docClient.send(
        new GetCommand({
          TableName: TABLE_NAME,
          Key: {
            institutionId,
            po_number: poNumber,
          },
        }),
      );

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS,
          body: JSON.stringify({ error: 'Purchase order not found' }),
        };
      }

      const itemLoc = readOperationLocation(result.Item as Record<string, unknown>);
      if (loc && itemLoc && itemLoc !== loc) {
        return {
          statusCode: 404,
          headers: HEADERS,
          body: JSON.stringify({ error: 'Purchase order not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: HEADERS,
        body: JSON.stringify(result.Item),
      };
    }

    const list = parseListQuery(event);
    const workOrderFilter =
      workOrderNumber && institutionId
        ? {
            FilterExpression: 'work_order_number = :won',
            ExpressionAttributeValues: { ':won': workOrderNumber },
          }
        : undefined;

    const locationExtra = mergeFilterExpressions(
      loc ? buildOperationLocationFilter(loc) : undefined,
      workOrderFilter
    );

    const sortPurchaseOrders = (rows: Record<string, unknown>[]) =>
      sortRecordsByDateDesc(
        rows,
        ['po_date', 'poDate', 'created_at', 'createdAt'],
        (a, b) => String(b.po_number ?? '').localeCompare(String(a.po_number ?? '')),
      );

    if (institutionId) {
      const result = await queryByInstitution(docClient, TABLE_NAME!, institutionId, list, {
        searchFields: SEARCH_FIELDS,
        extra: locationExtra,
      });
      return {
        statusCode: 200,
        headers: HEADERS,
        body: formatListResponse(
          sortPurchaseOrders(result.Items ?? []),
          result.LastEvaluatedKey,
          list,
        ),
      };
    }

    const result = await scanTable(docClient, TABLE_NAME!, list, {
      searchFields: SEARCH_FIELDS,
      extra: locationExtra,
    });
    return {
      statusCode: 200,
      headers: HEADERS,
      body: formatListResponse(
        sortPurchaseOrders(result.Items ?? []),
        result.LastEvaluatedKey,
        list,
      ),
    };
  } catch (error) {
    return handleApiError(error, event, 'purchase-orders/get');
  }
};
