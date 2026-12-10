import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import { stripCounterFields } from '../../../shared/work-order-counters';
import { prepareCreateRecord, validationErrorResponse } from '../../../shared/schemas';
import {
  normalizeWorkOrderStatus,
  workOrderStatusErrorMessage,
  type WorkOrderStatus,
} from '../../../shared/work-order-status';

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

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const institutionIdRaw = event.queryStringParameters?.institutionId;
    const institutionId = institutionIdRaw ? stripWrappingQuotes(institutionIdRaw) : undefined;

    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId (query param) is required' }),
      };
    }

    const parsed = JSON.parse(event.body) as Record<string, unknown>;

    const woNumRaw = parsed.work_order_number ?? parsed.woNumber;
    const woNum = String(woNumRaw ?? '').trim();
    if (!woNum) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'work_order_number (or woNumber) is required' }),
      };
    }

    const prep = prepareCreateRecord('work_orders', {
      ...stripCounterFields(parsed),
      institutionId,
      work_order_number: woNum,
    });
    if (!prep.ok) {
      return { ...validationErrorResponse(prep), headers: HEADERS };
    }
    const workOrder = prep.data;

    if (workOrder.status) {
      const normalizedStatus = normalizeWorkOrderStatus(workOrder.status as WorkOrderStatus);
      if (!normalizedStatus) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: workOrderStatusErrorMessage() }),
        };
      }
      workOrder.status = normalizedStatus;
    }

    const now = new Date().toISOString();
    const item: Record<string, unknown> = {
      ...workOrder,
      institutionId,
      work_order_number: woNum,
      created_at: (workOrder.created_at as string | undefined) || now,
      updated_at: now,
    };

    await docClient.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: item,
    }));

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify({
        message: 'Work Order created successfully',
        data: {
          work_order_number: item.work_order_number,
          wo_date: item.wo_date,
        },
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'work-orders/create');
  }
};
