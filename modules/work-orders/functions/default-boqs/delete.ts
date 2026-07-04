import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import {
  DEFAULT_BOQ_HEADERS,
  buildDefaultBoqId,
  defaultBoqTableName,
  normalizeWorkOrderType,
  parseNum,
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

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionIdRaw =
      event.pathParameters?.institutionId ?? event.queryStringParameters?.institutionId;
    const institutionId = institutionIdRaw ? stripQuotes(institutionIdRaw) : undefined;
    const workOrderType = normalizeWorkOrderType(
      decodeURIComponent(event.pathParameters?.workOrderType ?? ''),
    );
    const slNo = Math.trunc(parseNum(event.pathParameters?.slNo));

    if (!institutionId || !workOrderType || !slNo) {
      return {
        statusCode: 400,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'institutionId, workOrderType and slNo are required' }),
      };
    }

    const defaultBoqId = buildDefaultBoqId(workOrderType, slNo);
    await docClient.send(
      new DeleteCommand({
        TableName: defaultBoqTableName(),
        Key: { institutionId, default_boq_id: defaultBoqId },
        ConditionExpression: 'attribute_exists(default_boq_id)',
      }),
    );

    return {
      statusCode: 200,
      headers: DEFAULT_BOQ_HEADERS,
      body: JSON.stringify({
        message: 'Default BOQ item deleted',
        default_boq_id: defaultBoqId,
      }),
    };
  } catch (error) {
    const err = error as { name?: string };
    if (err.name === 'ConditionalCheckFailedException') {
      return {
        statusCode: 404,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'Default BOQ item not found' }),
      };
    }
    return handleApiError(error, event, 'default-boqs/delete');
  }
};
