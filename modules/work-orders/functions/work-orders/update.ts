import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import { stripCounterFields } from '../../../shared/work-order-counters';
import { coalesceToSnakeCase } from '../../../shared/field-schema';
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
  'Cache-Control': 'no-store',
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

function normalizeKeySegment(value: string): string {
  return stripWrappingQuotes(value).trim();
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const rawInstitutionId =
      event.pathParameters?.institutionId ?? event.queryStringParameters?.institutionId;
    const rawWorkOrderNumber =
      event.pathParameters?.workOrderNumber ??
      event.queryStringParameters?.workOrderNumber ??
      event.queryStringParameters?.work_order_number ??
      event.queryStringParameters?.woNumber;

    let institutionId: string | undefined;
    let workOrderNumber: string | undefined;
    try {
      institutionId = rawInstitutionId
        ? normalizeKeySegment(decodeURIComponent(rawInstitutionId))
        : undefined;
      workOrderNumber = rawWorkOrderNumber
        ? normalizeKeySegment(decodeURIComponent(rawWorkOrderNumber))
        : undefined;
    } catch {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Invalid URL-encoded path or query parameters' }),
      };
    }

    if (!institutionId || !workOrderNumber) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({
          error: 'institutionId and work order id are required (path or query: workOrderNumber / work_order_number / woNumber)',
        }),
      };
    }

    if (!event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const existing = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: { institutionId, work_order_number: workOrderNumber },
      }),
    );

    if (!existing.Item) {
      return {
        statusCode: 404,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Work order not found' }),
      };
    }

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    // Apply only the incoming fields onto the stored row. Coalescing the whole
    // stored item rewrites aliases (for example `date` over `wo_date`) and can
    // put the previous values back.
    const incoming = stripCounterFields(coalesceToSnakeCase(parsed, { deep: true }));
    // Document entries carry id/name/url keys that the alias map would rename (id -> item_id, …); keep them as sent.
    if (Array.isArray(parsed.additional_documents)) incoming.additional_documents = parsed.additional_documents;
    const workOrder: Record<string, unknown> = {
      ...(existing.Item as Record<string, unknown>),
      ...incoming,
      institutionId,
      work_order_number: workOrderNumber,
      updated_at: new Date().toISOString(),
    };

    // Preserve created_at from the existing row when present
    const existingCreatedAt = (existing.Item as Record<string, unknown>).created_at;
    if (existingCreatedAt != null && workOrder.created_at == null) {
      workOrder.created_at = existingCreatedAt;
    }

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

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: workOrder,
      }),
    );

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        message: 'Work Order updated successfully',
        data: workOrder,
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'work-orders/update');
  }
};
