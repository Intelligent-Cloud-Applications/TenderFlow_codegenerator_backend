import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { requireManage, resolveActor } from '../../lib/auth';
import { computeBill, getBillRow, listBillRows, toApiBill } from '../../lib/bills';
import { docClient, TABLES } from '../../lib/config';
import { handler, HttpError, ok, parse, parseBody, pathParam } from '../../lib/http';
import { audit } from '../../lib/repo';
import { UpdateBillSchema } from '../../lib/schemas';
import { getBoqItems } from '../../lib/work-order';

/** PUT /bills/{billId} — only the latest bill of a work order can change (later bills build on it). */
export const main = handler('bills/update', async (event) => {
  const billId = pathParam(event, 'billId');
  const input = parse(UpdateBillSchema, parseBody(event));
  const { institutionId } = input;
  const actor = await resolveActor(event, institutionId);
  requireManage(actor);

  const current = await getBillRow(institutionId, billId);
  const workOrderNumber = String(current.work_order_number);
  const bills = await listBillRows(institutionId, workOrderNumber);
  const index = bills.findIndex((b) => b.bill_id === billId);
  if (index !== bills.length - 1) throw new HttpError(409, 'Only the latest bill of a work order can be edited');
  if (Number(current.version) !== input.version) throw new HttpError(409, 'This bill was changed by someone else. Reload and try again.');

  const boq = await getBoqItems(institutionId, workOrderNumber, input.lines.map((l) => l.boq_id), { allowMissing: false });
  const body = computeBill(input, boq, index > 0 ? bills[index - 1] : undefined);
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

  await audit(institutionId, actor, 'update_WorkOrderBill', workOrderNumber, `Bill ${current.bill_seq} updated to ${body.grand_total}`, {
    bill_id: billId,
    previous_grand_total: current.grand_total,
    grand_total: body.grand_total,
  });
  return ok({ bill: toApiBill(next) });
});
