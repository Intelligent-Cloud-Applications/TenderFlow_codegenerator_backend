import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import { HEADERS_JSON } from '../../../shared/list-params';
import {
  DEFAULT_BOQ_HEADERS,
  buildDefaultBoqId,
  defaultBoqTableName,
  normalizeWorkOrderType,
  parseNum,
  queryAllDefaultBoq,
  queryDefaultBoqByType,
  formatDefaultBoqRecord,
} from '../../default-boq-shared';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function collectWorkOrderTypes(rows: Record<string, unknown>[]): string[] {
  const types = new Set<string>();
  for (const row of rows) {
    const type = normalizeWorkOrderType(row.work_order_type ?? row.project_type);
    if (type) types.add(type);
  }
  return [...types].sort();
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionIdRaw =
      event.pathParameters?.institutionId ?? event.queryStringParameters?.institutionId;
    const institutionId = institutionIdRaw ? stripQuotes(institutionIdRaw) : undefined;

    if (!institutionId) {
      return {
        statusCode: 400,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    const pathType = event.pathParameters?.workOrderType
      ? decodeURIComponent(event.pathParameters.workOrderType)
      : undefined;
    const queryType = event.queryStringParameters?.workOrderType
      ?? event.queryStringParameters?.work_order_type
      ?? event.queryStringParameters?.projectType;
    const slNoRaw = event.pathParameters?.slNo ?? event.queryStringParameters?.slNo;

    const workOrderType = normalizeWorkOrderType(pathType ?? queryType ?? '');

    if (workOrderType && slNoRaw) {
      const slNo = parseNum(slNoRaw);
      const defaultBoqId = buildDefaultBoqId(workOrderType, slNo);
      const result = await docClient.send(
        new GetCommand({
          TableName: defaultBoqTableName(),
          Key: { institutionId, default_boq_id: defaultBoqId },
        }),
      );

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: DEFAULT_BOQ_HEADERS,
          body: JSON.stringify({ error: 'Default BOQ item not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify(formatDefaultBoqRecord(result.Item as Record<string, unknown>)),
      };
    }

    const rawItems = workOrderType
      ? await queryDefaultBoqByType(institutionId, workOrderType)
      : await queryAllDefaultBoq(institutionId);
    const items = rawItems.map((row) => formatDefaultBoqRecord(row));

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify({
        items,
        count: items.length,
        institutionId,
        work_order_type: workOrderType || undefined,
        workOrderTypes: collectWorkOrderTypes(items),
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'default-boqs/list');
  }
};
