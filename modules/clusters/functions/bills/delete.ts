import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { requireManage, requireSuperAdmin, resolveActor } from '../../lib/auth';
import { getBillRow, hasLaterBill, listBillRows, seqMarkerId } from '../../lib/bills';
import { docClient, TABLES } from '../../lib/config';
import { handler, HttpError, ok, pathParam, requireQuery } from '../../lib/http';
import { audit } from '../../lib/repo';

/** DELETE /bills/{billId}?institutionId — drafts: anyone who can bill; saved bills: Super Admin. Blocked once a later bill covers any of its clusters. */
export const main = handler('bills/delete', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const billId = pathParam(event, 'billId');
  const actor = await resolveActor(event, institutionId);
  const bill = await getBillRow(institutionId, billId);
  if (bill.status === 'draft') requireManage(actor);
  else requireSuperAdmin(actor, 'delete a bill');
  const workOrderNumber = String(bill.work_order_number);
  const bills = await listBillRows(institutionId, workOrderNumber);
  if (hasLaterBill(bills, bill)) throw new HttpError(409, 'A later bill covers these clusters, so this bill can no longer be deleted');

  await docClient.send(
    new TransactWriteCommand({
      TransactItems: [
        { Delete: { TableName: TABLES.bills, Key: { institutionId, bill_id: billId } } },
        { Delete: { TableName: TABLES.bills, Key: { institutionId, bill_id: seqMarkerId(workOrderNumber, Number(bill.bill_seq)) } } },
      ],
    }),
  );
  await audit(institutionId, actor, 'delete_WorkOrderBill', workOrderNumber, `Bill RA-${bill.bill_seq} deleted`, { bill_id: billId });
  return ok({ deleted: true });
});
