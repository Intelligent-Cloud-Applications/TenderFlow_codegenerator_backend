import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import {
  formatListResponse,
  HEADERS_JSON,
  parseListQuery,
  queryByInstitution,
  scanTable,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
const docClient = inventoryDocClient;

const GROUP_TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.ITEMS_GROUP_TABLE
  : process.env.BETA_ITEMS_GROUP_TABLE;

const ITEMS_TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

const SEARCH_FIELDS = ['group_id', 'name', 'description', 'code'];

const LOG = '[items-group/get]';

/**
 * Item may store group membership as either:
 * - `groups`: [{ groupId, qty }] (common in UI)
 * - `group_allocations`: [{ group_id, quantity }] (batch API)
 */
function listContainsGroupId(list: unknown, groupId: string): boolean {
  if (!Array.isArray(list)) return false;
  for (const entry of list) {
    if (entry && typeof entry === 'object') {
      const o = entry as Record<string, unknown>;
      const gid = o.group_id ?? o.groupId;
      if (gid != null && String(gid) === groupId) return true;
    }
  }
  return false;
}

function itemHasGroupId(item: Record<string, unknown>, groupId: string): boolean {
  if (listContainsGroupId(item.groups, groupId)) return true;
  if (listContainsGroupId(item.group_allocations, groupId)) return true;
  return false;
}

/** First entry keys from `groups` or `group_allocations` for debug */
function sampleGroupListEntryKeys(item: Record<string, unknown>): string[] | undefined {
  const g = item.groups;
  if (Array.isArray(g) && g.length > 0 && g[0] && typeof g[0] === 'object') {
    return Object.keys(g[0] as object);
  }
  const a = item.group_allocations;
  if (Array.isArray(a) && a.length > 0 && a[0] && typeof a[0] === 'object') {
    return Object.keys(a[0] as object);
  }
  return undefined;
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId =
      event.pathParameters?.institutionId || event.queryStringParameters?.institutionId;
    const groupId = event.pathParameters?.groupId;

    if (institutionId && groupId) {
      console.info(LOG, 'resolve group + items', {
        institutionId,                                  
        groupId,
        stage: process.env.STAGE,
        groupTable: GROUP_TABLE_NAME,
        itemsTable: ITEMS_TABLE_NAME,
        path: event.path,
        requestId: event.requestContext?.requestId,
      });

      const groupResult = await docClient.send(
        new GetCommand({
          TableName: GROUP_TABLE_NAME!,
          Key: { institutionId, group_id: groupId },
        }),
      );
      if (!groupResult.Item) {
        console.warn(LOG, 'group not found in items_group table', { institutionId, groupId });
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Item group not found' }),
        };
      }

      console.info(LOG, 'group record loaded', {
        group_id: (groupResult.Item as { group_id?: string }).group_id,
        name: (groupResult.Item as { name?: string }).name,
      });

      const list = parseListQuery(event);
      const collected: Record<string, unknown>[] = [];
      let lastKey: Record<string, unknown> | undefined = list.exclusiveStartKey;
      let iterations = 0;
      const batchLimit = 500;
      let totalRowsScanned = 0;
      let rowsWithGroupsOrAllocations = 0;
      let sampleGroupEntryKeys: string[] | undefined;

      while (collected.length < list.limit && iterations < 50) {
        const res = await docClient.send(
          new QueryCommand({
            TableName: ITEMS_TABLE_NAME!,
            KeyConditionExpression: 'institutionId = :i',
            ExpressionAttributeValues: { ':i': institutionId },
            Limit: batchLimit,
            ExclusiveStartKey: lastKey,
          }),
        );
        const batch = res.Items ?? [];
        totalRowsScanned += batch.length;
        let matchedInBatch = 0;
        for (const it of batch) {
          const row = it as Record<string, unknown>;
          const hasGroups = Array.isArray(row.groups) && row.groups.length > 0;
          const hasAlloc = Array.isArray(row.group_allocations) && row.group_allocations.length > 0;
          if (hasGroups || hasAlloc) {
            rowsWithGroupsOrAllocations++;
            if (!sampleGroupEntryKeys) {
              sampleGroupEntryKeys = sampleGroupListEntryKeys(row);
            }
          }
          if (itemHasGroupId(row, groupId)) {
            collected.push(row);
            matchedInBatch++;
            if (collected.length >= list.limit) break;
          }
        }
        console.info(LOG, 'items query page', {
          iteration: iterations + 1,
          batchSize: batch.length,
          matchedInBatch,
          collectedSoFar: collected.length,
          hasMoreInDynamo: Boolean(res.LastEvaluatedKey),
        });
        lastKey = res.LastEvaluatedKey;
        iterations++;
        if (!lastKey) break;
        if (collected.length >= list.limit) break;
      }

      if (collected.length === 0 && totalRowsScanned > 0) {
        console.warn(LOG, 'no items matched group id on any row', {
          institutionId,
          groupId,
          totalRowsScanned,
          rowsWithGroupsOrAllocations,
          sampleFirstGroupEntryKeys: sampleGroupEntryKeys,
          hint:
            'Items must list this group in `groups: [{ groupId, qty }]` and/or `group_allocations: [{ group_id, quantity }]`',
        });
      }
      if (totalRowsScanned === 0) {
        console.warn(LOG, 'no item rows for institution (empty partition or wrong institutionId)', {
          institutionId,
        });
      }

      const listPayload = JSON.parse(
        formatListResponse(collected, lastKey, list),
      ) as Record<string, unknown>;

      console.info(LOG, 'response summary', {
        itemCount: collected.length,
        totalRowsScanned,
        queryIterations: iterations,
        limit: list.limit,
      });

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify({
          group: groupResult.Item,
          items: listPayload.items,
          count: listPayload.count,
          limit: listPayload.limit,
          nextToken: listPayload.nextToken,
          hasMore: listPayload.hasMore,
          filters: listPayload.filters,
        }),
      };
    }

    const list = parseListQuery(event);
    if (institutionId) {
      const result = await queryByInstitution(docClient, GROUP_TABLE_NAME!, institutionId, list, {
        searchFields: SEARCH_FIELDS,
      });
      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
      };
    }

    const result = await scanTable(docClient, GROUP_TABLE_NAME!, list, {
      searchFields: SEARCH_FIELDS,
    });
    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
    };
  } catch (error) {
    return handleApiError(error, event, 'items-group/get');
  }
};
