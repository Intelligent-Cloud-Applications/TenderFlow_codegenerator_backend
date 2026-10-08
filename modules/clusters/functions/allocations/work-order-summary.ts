import { summarizeWorkOrderRows } from '../../lib/allocations';
import { resolveActor } from '../../lib/auth';
import { TABLES } from '../../lib/config';
import { handler, ok, pathParam, requireQuery } from '../../lib/http';
import { instWo } from '../../lib/keys';
import { queryAll } from '../../lib/repo';

/** GET /clusters/allocation/{workOrderNumber}?institutionId — per-BOQ allocated / executed / balance. */
export const main = handler('clusters/work-order-allocation', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const workOrderNumber = pathParam(event, 'workOrderNumber');
  await resolveActor(event, institutionId);

  const rows = await queryAll({
    TableName: TABLES.allocations,
    KeyConditionExpression: 'inst_wo = :k',
    ExpressionAttributeValues: { ':k': instWo(institutionId, workOrderNumber) },
  });

  return ok({ work_order_number: workOrderNumber, lines: summarizeWorkOrderRows(rows) });
});
