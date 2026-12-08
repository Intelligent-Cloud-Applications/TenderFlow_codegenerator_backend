import { resolveActor } from '../../lib/auth';
import { getBillRow, toApiBill } from '../../lib/bills';
import { handler, ok, pathParam, requireQuery } from '../../lib/http';

/** GET /bills/{billId}?institutionId */
export const main = handler('bills/get', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const billId = pathParam(event, 'billId');
  await resolveActor(event, institutionId);
  return ok({ bill: toApiBill(await getBillRow(institutionId, billId)) });
});
