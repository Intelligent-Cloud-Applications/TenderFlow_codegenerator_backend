import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import {
  purgeWorkOrderData,
  resolvePurgeWorkOrderTables,
} from '../../../shared/purge-work-order';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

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

function decodePathSegment(value: string | undefined): string | undefined {
  if (value == null) return undefined;
  try {
    return stripWrappingQuotes(decodeURIComponent(String(value).trim()));
  } catch {
    return stripWrappingQuotes(String(value).trim());
  }
}

/**
 * DELETE /work-orders/{institutionId}/{workOrderNumber}
 *
 * Permanently purges the work order and all related records (BOQ, POs, actions,
 * requisitions, reconciliations, stock issues/returns, and clusters).
 */
export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = decodePathSegment(event.pathParameters?.institutionId);
    const workOrderNumber = decodePathSegment(event.pathParameters?.workOrderNumber);

    if (!institutionId || !workOrderNumber) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and work_order_number are required' }),
      };
    }

    const isProd = process.env.STAGE === 'prod';
    const tables = resolvePurgeWorkOrderTables(isProd);
    if (!tables) {
      return {
        statusCode: 500,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Required DynamoDB table environment variables are not configured' }),
      };
    }

    const result = await purgeWorkOrderData(
      docClient,
      institutionId,
      workOrderNumber,
      tables,
    );

    if (result.totalDeleted === 0) {
      return {
        statusCode: 404,
        headers: HEADERS,
        body: JSON.stringify({
          error: 'No records found for this work order in any related table',
          workOrderNumber,
          institutionId,
          workOrderFound: result.workOrderFound,
          deleted: result.deleted,
        }),
      };
    }

    const message = result.workOrderFound
      ? 'Work order and related data purged successfully'
      : 'Related data purged successfully (work order row was not in work orders table)';

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        message,
        ...result,
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'work-orders/delete');
  }
};
