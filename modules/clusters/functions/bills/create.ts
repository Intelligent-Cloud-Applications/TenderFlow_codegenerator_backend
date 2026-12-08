import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { requireManage, resolveActor } from '../../lib/auth';
import { computeBill, listBillRows, seqMarkerId, toApiBill } from '../../lib/bills';
import { docClient, TABLES } from '../../lib/config';
import { handler, HttpError, ok, parse, parseBody } from '../../lib/http';
import { newId } from '../../lib/keys';
import { audit } from '../../lib/repo';
import { CreateBillSchema } from '../../lib/schemas';
import { getBoqItems, getWorkOrder } from '../../lib/work-order';

/** POST /bills — next running (RA) or final bill for a work order. */
export const main = handler('bills/create', async (event) => {
  const input = parse(CreateBillSchema, parseBody(event));
  const { institutionId, work_order_number: workOrderNumber } = input;
  const actor = await resolveActor(event, institutionId);
  requireManage(actor);

  await getWorkOrder(institutionId, workOrderNumber);
  const existing = await listBillRows(institutionId, workOrderNumber);
  const previous = existing[existing.length - 1];
  if (previous?.is_final) throw new HttpError(409, 'A final bill already exists for this work order');

  const boq = await getBoqItems(institutionId, workOrderNumber, input.lines.map((l) => l.boq_id));
  const body = computeBill(input, boq, previous);
  const seq = (Number(previous?.bill_seq) || 0) + 1;
  const now = new Date().toISOString();
  const bill = {
    institutionId,
    bill_id: newId('BILL'),
    work_order_number: workOrderNumber,
    bill_seq: seq,
    ...body,
    created_at: now,
    created_by: actor.label,
    updated_at: now,
    updated_by: actor.label,
    version: 1,
  };

  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: TABLES.bills,
              Item: { institutionId, bill_id: seqMarkerId(workOrderNumber, seq), bill_ref: bill.bill_id, created_at: now },
              ConditionExpression: 'attribute_not_exists(bill_id)',
            },
          },
          { Put: { TableName: TABLES.bills, Item: bill } },
        ],
      }),
    );
  } catch (error) {
    if ((error as { name?: string })?.name === 'TransactionCanceledException') {
      throw new HttpError(409, 'Another bill was just saved for this work order. Reload and try again.');
    }
    throw error;
  }

  await audit(institutionId, actor, 'create_WorkOrderBill', workOrderNumber, `Bill ${seq}${body.is_final ? ' (final)' : ''} created for ${body.grand_total}`, {
    bill_id: bill.bill_id,
    grand_total: body.grand_total,
  });
  return ok({ bill: toApiBill(bill) }, 201);
});
