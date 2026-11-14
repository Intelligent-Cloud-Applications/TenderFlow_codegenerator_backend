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

function parseBoqSlNo(item: Record<string, unknown>): number {
  const raw = item.sl_no ?? item.serialNumber ?? item.slNo;
  if (raw != null && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isFinite(n)) return n;
  }
  const boqId = String(item.boq_id ?? item.boqId ?? '').trim();
  const match = boqId.match(/-(\d+)\s*$/);
  if (match) {
    const n = Number(match[1]);
    if (Number.isFinite(n)) return n;
  }
  return Number.POSITIVE_INFINITY;
}

/** Numeric sl_no order (1,2,…9,10) — DynamoDB boq_id order is lexicographic (1,10,11,2…). */
function sortBoqItemsBySlNo(items: Record<string, unknown>[]): Record<string, unknown>[] {
  return [...items].sort((a, b) => {
    const bySl = parseBoqSlNo(a) - parseBoqSlNo(b);
    if (bySl !== 0) return bySl;
    return String(a.boq_id ?? '').localeCompare(String(b.boq_id ?? ''), undefined, {
      numeric: true,
      sensitivity: 'base',
    });
  });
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
      const queryByPrefix = (prefix: string, exclusiveStartKey?: Record<string, unknown>) =>
        docClient.send(new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'institutionId = :i AND begins_with(boq_id, :woPrefix)',
          ExpressionAttributeValues: {
            ':i': institutionId,
            ':woPrefix': prefix,
          },
          ExclusiveStartKey: exclusiveStartKey,
        }));

      const byId = new Map<string, Record<string, unknown>>();
      const addItems = (rows: Record<string, unknown>[]) => {
        for (const row of rows) {
          const id = String(row.boq_id ?? row.boqId ?? '').trim();
          byId.set(id || JSON.stringify(row), row);
        }
      };

      // Older lines use WO-02-… ids. Newly added lines use BOQ-WO/02-… ids.
      // Keep every prefix match; stopping at the first hit hides the other set.
      for (const prefix of boqIdPrefixesForWorkOrder(workOrderNumber)) {
        let lastKey: Record<string, unknown> | undefined;
        for (;;) {
          const page = await queryByPrefix(prefix, lastKey);
          addItems((page.Items ?? []) as Record<string, unknown>[]);
          lastKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
          if (!lastKey) break;
        }
      }

      let lastKey: Record<string, unknown> | undefined;
      for (;;) {
        const page = await docClient.send(new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'institutionId = :i',
          FilterExpression: 'work_order_number = :wo OR woNumber = :wo',
          ExpressionAttributeValues: {
            ':i': institutionId,
            ':wo': workOrderNumber,
          },
          ExclusiveStartKey: lastKey,
        }));
        addItems((page.Items ?? []) as Record<string, unknown>[]);
        lastKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
        if (!lastKey) break;
      }

      const items = [...byId.values()];

      const sorted = sortBoqItemsBySlNo(items);
      // Work-order BOQ lists are small; return the full ordered set (ignore DynamoDB page cursors).
      return {
        statusCode: 200,
        headers: HEADERS,
        body: formatListResponse(sorted, undefined, { ...list, limit: Math.max(list.limit, sorted.length || list.limit) }),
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
