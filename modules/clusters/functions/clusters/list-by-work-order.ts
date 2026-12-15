import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { resolveActor } from '../../lib/auth';
import { docClient, TABLES } from '../../lib/config';
import { decodeCursor, encodeCursor, handler, ok, parseLimit, requireQuery } from '../../lib/http';
import { instWo } from '../../lib/keys';
import { toApiCluster, withListDetails, type Row } from '../../lib/repo';

/** GET /clusters?institutionId&work_order_number[&limit&cursor] — newest first. */
export const main = handler('clusters/list-by-work-order', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const workOrderNumber = requireQuery(event, 'work_order_number');
  await resolveActor(event, institutionId);

  const page = await docClient.send(
    new QueryCommand({
      TableName: TABLES.clusters,
      IndexName: 'inst_wo-sort_date-index',
      KeyConditionExpression: 'inst_wo = :k',
      ExpressionAttributeValues: { ':k': instWo(institutionId, workOrderNumber) },
      ScanIndexForward: false,
      Limit: parseLimit(event, 200, 500),
      ExclusiveStartKey: decodeCursor(event),
    }),
  );

  return ok({
    items: (await withListDetails((page.Items ?? []) as Row[])).map((item) => toApiCluster(item)),
    next_cursor: encodeCursor(page.LastEvaluatedKey as Record<string, unknown> | undefined),
  });
});
