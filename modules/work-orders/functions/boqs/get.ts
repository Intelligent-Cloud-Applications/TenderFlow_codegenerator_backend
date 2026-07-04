import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  formatListResponse,
  HEADERS_JSON,
  parseListQuery,
  queryByInstitution,
  scanTable,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.BOQ_ITEMS_TABLE
  : process.env.BETA_BOQ_ITEMS_TABLE;

const SEARCH_FIELDS = ['boq_id', 'boqNumber', 'woNumber', 'work_order_number', 'itemDescription', 'item_description'];

const HEADERS = HEADERS_JSON;

/** boq_id sort keys may use slashes (UI) or hyphens (seed); try both prefix forms. */
function boqIdPrefixesForWorkOrder(workOrderNumber: string): string[] {
  const wo = workOrderNumber.trim();
  if (!wo) return [];
  const hyphenated = wo.replace(/\//g, '-');
  const keys = wo === hyphenated ? [wo] : [wo, hyphenated];
  const prefixes = new Set<string>();
  for (const key of keys) {
    prefixes.add(`${key}-`);
    prefixes.add(`BOQ-${key}-`);
  }
  return [...prefixes];
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const boqId = event.pathParameters?.boqId;
    const workOrderNumber = event.pathParameters?.workOrderNumber
      ? decodeURIComponent(event.pathParameters.workOrderNumber)
      : undefined;

    if (institutionId && boqId) {
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          institutionId,
          boq_id: boqId,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS,
          body: JSON.stringify({ error: 'BOQ not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: HEADERS,
        body: JSON.stringify(result.Item),
      };
    }

    const list = parseListQuery(event);

    // List BOQs for a specific work order — use sort-key prefix (boq_id is the table sort key;
    // begins_with on boq_id must be in KeyConditionExpression, not FilterExpression).
    if (institutionId && workOrderNumber) {
      const queryByPrefix = (prefix: string) => docClient.send(new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'institutionId = :i AND begins_with(boq_id, :woPrefix)',
        ExpressionAttributeValues: {
          ':i': institutionId,
          ':woPrefix': prefix,
        },
        Limit: list.limit,
        ExclusiveStartKey: list.exclusiveStartKey,
      }));

      let res: Awaited<ReturnType<typeof queryByPrefix>> | undefined;
      let items: Record<string, unknown>[] = [];

      for (const prefix of boqIdPrefixesForWorkOrder(workOrderNumber)) {
        if (items.length > 0) break;
        res = await queryByPrefix(prefix);
        items = (res.Items ?? []) as Record<string, unknown>[];
      }

      if (items.length === 0 && !list.exclusiveStartKey) {
        res = await docClient.send(new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'institutionId = :i',
          FilterExpression: 'work_order_number = :wo OR woNumber = :wo',
          ExpressionAttributeValues: {
            ':i': institutionId,
            ':wo': workOrderNumber,
          },
          Limit: list.limit,
          ExclusiveStartKey: list.exclusiveStartKey,
        }));
        items = (res.Items ?? []) as Record<string, unknown>[];
      }

      return {
        statusCode: 200,
        headers: HEADERS,
        body: formatListResponse(items, res?.LastEvaluatedKey, list),
      };
    }

    if (institutionId) {
      const result = await queryByInstitution(docClient, TABLE_NAME!, institutionId, list, {
        searchFields: SEARCH_FIELDS,
      });
      return {
        statusCode: 200,
        headers: HEADERS,
        body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
      };
    }

    const result = await scanTable(docClient, TABLE_NAME!, list, {
      searchFields: SEARCH_FIELDS,
    });
    return {
      statusCode: 200,
      headers: HEADERS,
      body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
    };
  } catch (error) {
    return handleApiError(error, event, 'boqs/get');
  }
};
