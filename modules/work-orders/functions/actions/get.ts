import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  formatListResponse,
  HEADERS_JSON,
  mergeFilterExpressions,
  parseListQuery,
  queryByActionType,
  queryByInstitution,
  queryByItemId,
  queryByWorkOrderId,
  scanTable,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

const SEARCH_FIELDS = [
  'action_id',
  'action_type',
  'status',
  'work_order_number',
  'woNumber',
  'item_id',
  'itemId',
];

const HEADERS = HEADERS_JSON;

function parseActionDetailsRecord(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  return {};
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

/**
 * Clients often read only `action_details`. Copy warehouse / site from top-level attributes and
 * set `issued_location` (site / requesting location when present, otherwise issuing warehouse).
 */
function enrichActionItemForResponse(item: Record<string, unknown>): Record<string, unknown> {
  const type = String(item.action_type ?? '');
  if (type !== 'issue_item') return item;

  const details = parseActionDetailsRecord(item.action_details);
  const warehouseLoc = firstNonEmptyString(
    details.operationLocation,
    details.operation_location,
    details.warehouse_location,
    details.warehouseLocation,
    details.warehouseId,
    details.warehouse_id,
    item.operationLocation,
    item.operation_location,
    item.warehouse_location,
  );
  const siteOrTo = firstNonEmptyString(
    details.site_name,
    details.siteName,
    details.requesting_location,
    details.requestingLocation,
    item.site_name,
    item.siteName,
    item.requesting_location,
  );
  const issuedLocation =
    firstNonEmptyString(details.issued_location, details.issuedLocation) ?? siteOrTo ?? warehouseLoc;

  const merged: Record<string, unknown> = { ...details };
  if (warehouseLoc !== undefined) {
    if (merged.operationLocation === undefined) merged.operationLocation = warehouseLoc;
    if (merged.warehouse_location === undefined && merged.warehouseLocation === undefined) {
      merged.warehouse_location = warehouseLoc;
    }
    if (merged.warehouseId === undefined && merged.warehouse_id === undefined) {
      merged.warehouseId = warehouseLoc;
    }
  }
  if (siteOrTo !== undefined) {
    if (merged.site_name === undefined && merged.siteName === undefined) merged.site_name = siteOrTo;
    if (merged.requesting_location === undefined && merged.requestingLocation === undefined) {
      merged.requesting_location = siteOrTo;
    }
  }
  if (issuedLocation !== undefined) {
    merged.issued_location = issuedLocation;
  }

  return { ...item, action_details: merged };
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const actionId = event.pathParameters?.actionId;
    /** `GET .../actions/{institutionId}/items/{itemId}` — list all action logs for that inventory item */
    const itemIdFromPath = event.pathParameters?.itemId;
    const q = event.queryStringParameters ?? {};
    const actionType = q.action_type ?? q.actype ?? q.actionType;
    // Query param is `item_id`; DynamoDB attribute on actions is `itemId` (also may appear under `action_details.item_id`).
    const itemIdFromQuery = q.item_id ?? q.itemId;
    const woNumber =
      q.work_order_number ?? q.workOrderNumber ?? q.woNumber ?? q.wonumber;
    const workOrderIdRaw = q.work_order_id ?? q.workOrderId ?? q.wo_id ?? q.woId;
    const workOrderId =
      typeof workOrderIdRaw === 'string' ? workOrderIdRaw.trim() : '';

    if (institutionId && actionId) {
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          institutionId,
          action_id: actionId,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS,
          body: JSON.stringify({ error: 'Action not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: HEADERS,
        body: JSON.stringify(enrichActionItemForResponse(result.Item as Record<string, unknown>)),
      };
    }

    const list = parseListQuery(event);

    const itemIdFromPathDecoded = itemIdFromPath
      ? (() => {
          try {
            return decodeURIComponent(String(itemIdFromPath).trim());
          } catch {
            return String(itemIdFromPath).trim();
          }
        })()
      : undefined;
    const resolvedItemId =
      itemIdFromPathDecoded ??
      (itemIdFromQuery != null ? String(itemIdFromQuery).trim() : undefined);
    const itemIdFilter = resolvedItemId
      ? {
          FilterExpression:
            '(itemId = :itemIdValue OR action_details.item_id = :itemIdValue)',
          ExpressionAttributeValues: { ':itemIdValue': resolvedItemId },
        }
      : undefined;

    const woFilter = woNumber
      ? {
          FilterExpression: '(work_order_number = :won OR woNumber = :won)',
          ExpressionAttributeValues: { ':won': woNumber },
        }
      : undefined;

    const actionTypeFilter = actionType
      ? {
          FilterExpression: 'action_type = :at',
          ExpressionAttributeValues: { ':at': actionType },
        }
      : undefined;

    const extraForActionType = mergeFilterExpressions(itemIdFilter, woFilter);
    const extra =
      extraForActionType.FilterExpression ? extraForActionType : undefined;

    const extraForWorkOrderId = mergeFilterExpressions(itemIdFilter, woFilter, actionTypeFilter);
    const extraWo =
      extraForWorkOrderId.FilterExpression ? extraForWorkOrderId : undefined;

    const workOrderIdFilter = workOrderId
      ? {
          FilterExpression: 'work_order_id = :woidItemIdx',
          ExpressionAttributeValues: { ':woidItemIdx': workOrderId },
        }
      : undefined;

    if (institutionId && resolvedItemId) {
      const extraForItemIdx = mergeFilterExpressions(woFilter, actionTypeFilter, workOrderIdFilter);
      const result = await queryByItemId(docClient, TABLE_NAME!, resolvedItemId, list, {
        searchFields: SEARCH_FIELDS,
        ...(extraForItemIdx.FilterExpression ? { extra: extraForItemIdx } : {}),
        institutionId,
      });
      const items = (result.Items ?? []).map((row) =>
        enrichActionItemForResponse(row as Record<string, unknown>),
      );
      return {
        statusCode: 200,
        headers: HEADERS,
        body: formatListResponse(items, result.LastEvaluatedKey, list),
      };
    }

    if (workOrderId) {
      const result = await queryByWorkOrderId(docClient, TABLE_NAME!, workOrderId, list, {
        searchFields: SEARCH_FIELDS,
        extra: extraWo,
        ...(institutionId ? { institutionId } : {}),
      });
      const items = (result.Items ?? []).map((row) =>
        enrichActionItemForResponse(row as Record<string, unknown>),
      );
      return {
        statusCode: 200,
        headers: HEADERS,
        body: formatListResponse(items, result.LastEvaluatedKey, list),
      };
    }

    if (actionType) {
      const result = await queryByActionType(docClient, TABLE_NAME!, actionType, list, {
        searchFields: SEARCH_FIELDS,
        extra,
        ...(institutionId ? { institutionId } : {}),
      });
      const items = (result.Items ?? []).map((row) =>
        enrichActionItemForResponse(row as Record<string, unknown>),
      );
      return {
        statusCode: 200,
        headers: HEADERS,
        body: formatListResponse(items, result.LastEvaluatedKey, list),
      };
    }

    if (institutionId) {
      const result = await queryByInstitution(docClient, TABLE_NAME!, institutionId, list, {
        searchFields: SEARCH_FIELDS,
        extra,
      });
      const items = (result.Items ?? []).map((row) =>
        enrichActionItemForResponse(row as Record<string, unknown>),
      );
      return {
        statusCode: 200,
        headers: HEADERS,
        body: formatListResponse(items, result.LastEvaluatedKey, list),
      };
    }

    const result = await scanTable(docClient, TABLE_NAME!, list, {
      searchFields: SEARCH_FIELDS,
      extra,
    });
    const items = (result.Items ?? []).map((row) =>
      enrichActionItemForResponse(row as Record<string, unknown>),
    );
    return {
      statusCode: 200,
      headers: HEADERS,
      body: formatListResponse(items, result.LastEvaluatedKey, list),
    };
  } catch (error) {
    return handleApiError(error, event, 'actions/get');
  }
};
