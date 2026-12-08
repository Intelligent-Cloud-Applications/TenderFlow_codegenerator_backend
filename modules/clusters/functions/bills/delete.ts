import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { requireSuperAdmin, resolveActor } from '../../lib/auth';
import { getBillRow, listBillRows, seqMarkerId } from '../../lib/bills';
import { docClient, TABLES } from '../../lib/config';
import { handler, HttpError, ok, pathParam, requireQuery } from '../../lib/http';
import { audit } from '../../lib/repo';

/** DELETE /bills/{billId}?institutionId — Super Admin, latest bill only. */
export const main = handler('bills/delete', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const billId = pathParam(event, 'billId');
  const actor = await resolveActor(event, institutionId);
  requireSuperAdmin(actor, 'delete a bill');

  const bill = await getBillRow(institutionId, billId);
  const workOrderNumber = String(bill.work_order_number);
  const bills = await listBillRows(institutionId, workOrderNumber);
  if (bills[bills.length - 1]?.bill_id !== billId) throw new HttpError(409, 'Only the latest bill of a work order can be deleted');

  await docClient.send(
    new TransactWriteCommand({
      TransactItems: [
        { Delete: { TableName: TABLES.bills, Key: { institutionId, bill_id: billId } } },
        { Delete: { TableName: TABLES.bills, Key: { institutionId, bill_id: seqMarkerId(workOrderNumber, Number(bill.bill_seq)) } } },
      ],
    }),
  );
  await audit(institutionId, actor, 'delete_WorkOrderBill', workOrderNumber, `Bill ${bill.bill_seq} deleted`, { bill_id: billId });
  return ok({ deleted: true });
});
