import { resolveActor } from '../../lib/auth';
import { listBillRows, toApiBill } from '../../lib/bills';
import { handler, ok, queryParam, requireQuery } from '../../lib/http';

/** GET /bills?institutionId[&workOrderNumber] — all bills (summaries), or one work order's bills with lines. */
export const main = handler('bills/list', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const workOrderNumber = queryParam(event, 'workOrderNumber');
  await resolveActor(event, institutionId);
  const rows = await listBillRows(institutionId, workOrderNumber);
  return ok({ bills: rows.map((row) => toApiBill(row, Boolean(workOrderNumber))) });
});
