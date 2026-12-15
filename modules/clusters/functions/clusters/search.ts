import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { resolveActor } from '../../lib/auth';
import { CLUSTER_STATUSES, docClient, TABLES } from '../../lib/config';
import { decodeCursor, encodeCursor, handler, HttpError, ok, parseLimit, queryParam, requireQuery } from '../../lib/http';
import { instDept, instDiv } from '../../lib/keys';
import { toApiCluster, withListDetails, type Row } from '../../lib/repo';

/**
 * GET /clusters/search?institutionId[&department&division&status&limit&cursor]
 * Date-wise (newest first) list across work orders for the Roll-up infinite scroll.
 */
export const main = handler('clusters/search', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const department = queryParam(event, 'department');
  const division = queryParam(event, 'division');
  const status = queryParam(event, 'status');
  if (division && !department) throw new HttpError(400, 'department is required when filtering by division');
  if (status && !(CLUSTER_STATUSES as readonly string[]).includes(status)) throw new HttpError(400, 'Invalid status');
  await resolveActor(event, institutionId);

  const [indexName, keyAttr, keyValue] = division
    ? ['inst_div-sort_date-index', 'inst_div', instDiv(institutionId, department!, division)]
    : department
      ? ['inst_dept-sort_date-index', 'inst_dept', instDept(institutionId, department)]
      : ['institutionId-sort_date-index', 'institutionId', institutionId];

  const page = await docClient.send(
    new QueryCommand({
      TableName: TABLES.clusters,
      IndexName: indexName,
      KeyConditionExpression: '#k = :k',
      FilterExpression: status ? '#s = :s' : undefined,
      ExpressionAttributeNames: status ? { '#k': keyAttr, '#s': 'status' } : { '#k': keyAttr },
      ExpressionAttributeValues: status ? { ':k': keyValue, ':s': status } : { ':k': keyValue },
      ScanIndexForward: false,
      Limit: parseLimit(event, 30, 100),
      ExclusiveStartKey: decodeCursor(event),
    }),
  );

  return ok({
    items: (await withListDetails((page.Items ?? []) as Row[])).map((item) => toApiCluster(item)),
    next_cursor: encodeCursor(page.LastEvaluatedKey as Record<string, unknown> | undefined),
  });
});
