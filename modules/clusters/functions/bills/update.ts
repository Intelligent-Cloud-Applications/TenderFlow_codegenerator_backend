import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { requireManage, resolveActor } from '../../lib/auth';
import { billClusterIds, computeBill, getBillRow, hasLaterBill, listBillRows, toApiBill, isExtraLineId } from '../../lib/bills';
import { resolveBillClusters } from '../../lib/bill-scope';
import { docClient, TABLES } from '../../lib/config';
import { handler, HttpError, ok, parse, parseBody, pathParam } from '../../lib/http';
import { audit } from '../../lib/repo';
import { UpdateBillSchema } from '../../lib/schemas';
import { getBoqItems } from '../../lib/work-order';

/** PUT /bills/{billId} — the bill's clusters stay fixed; blocked once a later bill covers any of them. */
export const main = handler('bills/update', async (event) => {
  const billId = pathParam(event, 'billId');
  const input = parse(UpdateBillSchema, parseBody(event));
  const { institutionId } = input;
  const actor = await resolveActor(event, institutionId);
  requireManage(actor);

  const current = await getBillRow(institutionId, billId);
  const workOrderNumber = String(current.work_order_number);
  const bills = await listBillRows(institutionId, workOrderNumber);
  if (hasLaterBill(bills, current)) throw new HttpError(409, 'A later bill covers these clusters, so this bill can no longer be edited');
  if (Number(current.version) !== input.version) throw new HttpError(409, 'This bill was changed by someone else. Reload and try again.');

  const clusters = await resolveBillClusters(institutionId, workOrderNumber, billClusterIds(current));
  const boq = await getBoqItems(institutionId, workOrderNumber, input.lines.map((l) => l.boq_id).filter((id) => !isExtraLineId(id)));
  const body = computeBill(input, boq, bills, Number(current.bill_seq), clusters);
  const now = new Date().toISOString();
  const next = { ...current, ...body, updated_at: now, updated_by: actor.label, version: input.version + 1 };

  try {
    await docClient.send(
      new PutCommand({
        TableName: TABLES.bills,
        Item: next,
        ConditionExpression: '#v = :v',
        ExpressionAttributeNames: { '#v': 'version' },
        ExpressionAttributeValues: { ':v': input.version },
      }),
    );
  } catch (error) {
    if ((error as { name?: string })?.name === 'ConditionalCheckFailedException') {
      throw new HttpError(409, 'This bill was changed by someone else. Reload and try again.');
    }
    throw error;
  }

  await audit(institutionId, actor, 'update_WorkOrderBill', workOrderNumber, `Bill RA-${current.bill_seq} updated: ${body.net_payable}`, {
    bill_id: billId,
    previous_net_payable: current.net_payable,
    net_payable: body.net_payable,
  });
  return ok({ bill: toApiBill(next) });
});
