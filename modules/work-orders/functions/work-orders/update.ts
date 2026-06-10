import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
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

/** Normalize PK/SK segments after decode (trim; drop accidental whitespace-only). */
function normalizeKeySegment(value: string): string {
  return stripWrappingQuotes(value).trim();
}

/**
 * Table key schema (WORK_ORDERS): PK `institutionId` (S), SK `work_order_number` (S).
 * `woNumber` on items is a non-key copy of the WO id for APIs — do not use it as the DynamoDB key.
 */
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

    const updateData = JSON.parse(event.body) as {
      status?: WorkOrderStatus;
      [key: string]: unknown;
    };

    if (updateData.status) {
      const normalizedStatus = normalizeWorkOrderStatus(updateData.status);
      if (!normalizedStatus) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: workOrderStatusErrorMessage() }),
        };
      }
      updateData.status = normalizedStatus;
    }
    
    // Build update expression
    const updateExpressions: string[] = [];
    const expressionAttributeNames: Record<string, string> = {};
    const expressionAttributeValues: Record<string, any> = {};

    Object.keys(updateData).forEach((key) => {
      if (
        key !== 'id' &&
        key !== 'createdAt' &&
        key !== 'institutionId' &&
        key !== 'woNumber' &&
        key !== 'work_order_number' &&
        key !== 'workOrderNumber' &&
        key !== 'created_at' &&
        key !== 'updated_at'
      ) {
        updateExpressions.push(`#${key} = :${key}`);
        expressionAttributeNames[`#${key}`] = key;
        expressionAttributeValues[`:${key}`] = updateData[key];
      }
    });

    updateExpressions.push('#updated_at = :updated_at');
    expressionAttributeNames['#updated_at'] = 'updated_at';
    expressionAttributeValues[':updated_at'] = new Date().toISOString();

    // Keep duplicate `woNumber` attribute in sync with SK (clients often read `woNumber`).
    updateExpressions.push('#woNumber = :woNumberSync');
    expressionAttributeNames['#woNumber'] = 'woNumber';
    expressionAttributeValues[':woNumberSync'] = workOrderNumber;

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
          woNumber: workOrderNumber,
          woDate: (result.Attributes as any)?.woDate,
        },
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'work-orders/update');
  }
};
