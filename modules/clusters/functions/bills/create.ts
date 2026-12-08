import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { requireManage, resolveActor } from '../../lib/auth';
import { computeBill, finalizedScopes, listBillRows, seqMarkerId, toApiBill, isExtraLineId } from '../../lib/bills';
import { resolveBillClusters } from '../../lib/bill-scope';
import { docClient, TABLES } from '../../lib/config';
import { handler, HttpError, ok, parse, parseBody } from '../../lib/http';
import { newId } from '../../lib/keys';
import { audit } from '../../lib/repo';
import { CreateBillSchema } from '../../lib/schemas';
import { getBoqItems, getWorkOrder } from '../../lib/work-order';

/** POST /bills — next RA / final bill of a work order, for one or many of its clusters (or the whole WO). */
export const main = handler('bills/create', async (event) => {
  const input = parse(CreateBillSchema, parseBody(event));
  const { institutionId, work_order_number: workOrderNumber } = input;
  const actor = await resolveActor(event, institutionId);
  requireManage(actor);

  await getWorkOrder(institutionId, workOrderNumber);
  const clusters = await resolveBillClusters(institutionId, workOrderNumber, input.cluster_ids ?? []);
  const bills = await listBillRows(institutionId, workOrderNumber);

  const closed = finalizedScopes(bills);
  const closedNames = (clusters.size ? [...clusters.keys()] : ['']).filter((k) => closed.has(k));
  if (closedNames.length) {
    const names = closedNames.map((k) => clusters.get(k)?.name || 'this work order').slice(0, 5).join(', ');
    throw new HttpError(409, `A final bill already exists for ${names}`);
  }

  const seq = (Number(bills[bills.length - 1]?.bill_seq) || 0) + 1;
  const boq = await getBoqItems(institutionId, workOrderNumber, input.lines.map((l) => l.boq_id).filter((id) => !isExtraLineId(id)));
  const { cluster_ids: _c, ...header } = input;
  const body = computeBill(header, boq, bills, seq, clusters);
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

  await audit(
    institutionId,
    actor,
    'create_WorkOrderBill',
    workOrderNumber,
    `Bill RA-${seq}${body.is_final ? ' (final)' : ''} for ${clusters.size ? `${clusters.size} cluster(s)` : 'the work order'}: ${body.net_payable}`,
    { bill_id: bill.bill_id, cluster_ids: body.cluster_ids, grand_total: body.grand_total, net_payable: body.net_payable },
  );
  return ok({ bill: toApiBill(bill) }, 201);
});
