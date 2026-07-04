import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import {
  buildUpdateExpressionParts,
  prepareUpdatePayload,
} from '../../../shared/field-schema';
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

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const updateData = prepareUpdatePayload(parsed);

    if (updateData.status) {
      const normalizedStatus = normalizeWorkOrderStatus(updateData.status as WorkOrderStatus);
      if (!normalizedStatus) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: workOrderStatusErrorMessage() }),
        };
      }
      updateData.status = normalizedStatus;
    }

    const { updateExpressions, expressionAttributeNames, expressionAttributeValues } =
      buildUpdateExpressionParts(updateData);

    updateExpressions.push('#updated_at = :updated_at');
    expressionAttributeNames['#updated_at'] = 'updated_at';
    expressionAttributeValues[':updated_at'] = new Date().toISOString();

    const result = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          institutionId,
          work_order_number: workOrderNumber,
        },
        UpdateExpression: `SET ${updateExpressions.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      }),
    );

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        message: 'Work Order updated successfully',
        data: {
          work_order_number: workOrderNumber,
          wo_date: (result.Attributes as Record<string, unknown>)?.wo_date,
        },
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'work-orders/update');
  }
};
