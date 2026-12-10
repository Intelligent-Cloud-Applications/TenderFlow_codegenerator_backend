import { resolveActor } from '../../lib/auth';
import { TABLES } from '../../lib/config';
import { handler, ok, queryParam, requireQuery } from '../../lib/http';
import { fromPaise, roundMoney } from '../../lib/money';
import { queryAll } from '../../lib/repo';
import { listBillRows } from '../../lib/bills';
import { pickCoalesced } from '../../../shared/field-schema';
import { divisionsMatch, equalsStageLabel, resolveWorkOrderDepartment, resolveWorkOrderDivision } from '../../../shared/stage-labels';
import { isDivisionSheetRecord } from '../../../shared/division-sheet';
import { matchesOperationLocation } from '../../../shared/list-params';

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Number.parseFloat(value.replace(/[^0-9.-]/g, ''));
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/** Same rule as the work order list: only verified / started / completed orders are listed. */
function isListedStatus(status: unknown): boolean {
  const key = String(status ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  return key === 'verified' || key === 'inprogress' || key === 'completed' || key === 'notstarted';
}

/**
 * GET /clusters/wo-totals?institutionId[&department&division&loc]
 * Totals for the work order list: WO value, gross value and billing value.
 * Billing per work order = sum of its RA/final bills' payable amounts, else the sum of its cluster bills, else the billing amount entered on the work order.
 */
export const main = handler('clusters/wo-totals', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const department = queryParam(event, 'department');
  const division = queryParam(event, 'division');
  const loc = queryParam(event, 'loc');
  await resolveActor(event, institutionId);

  const [workOrders, summaries, bills] = await Promise.all([
    queryAll({
      TableName: TABLES.workOrders,
      KeyConditionExpression: 'institutionId = :i',
      ExpressionAttributeValues: { ':i': institutionId },
    }),
    queryAll({
      TableName: TABLES.summaries,
      KeyConditionExpression: 'institutionId = :i',
      ExpressionAttributeValues: { ':i': institutionId },
    }),
    TABLES.bills ? listBillRows(institutionId).catch(() => []) : Promise.resolve([]),
  ]);

  // Per work order: sum of what each RA / final bill pays (bills can cover one or many clusters).
  const billedByBills = new Map<string, number>();
  for (const bill of bills) {
    if (bill.status === 'draft') continue;
    const wo = String(bill.work_order_number ?? '').trim();
    billedByBills.set(wo, roundMoney((billedByBills.get(wo) ?? 0) + (Number(bill.net_payable) || 0)));
  }

  const clusterBilled = new Map<string, number>();
  for (const row of summaries) {
    const billed = fromPaise(row.billed_paise);
    if (billed > 0) clusterBilled.set(String(row.work_order_number ?? '').trim(), billed);
  }

  let count = 0;
  let value = 0;
  let gross = 0;
  let billing = 0;

  for (const wo of workOrders) {
    const woNumber = String(wo.work_order_number ?? '').trim();
    if (!woNumber || isDivisionSheetRecord(woNumber)) continue;
    if (!isListedStatus(wo.status)) continue;
    if (loc && !matchesOperationLocation(wo, loc)) continue;
    if (department && !equalsStageLabel(resolveWorkOrderDepartment(wo), department)) continue;
    if (division && !divisionsMatch(resolveWorkOrderDivision(wo), division)) continue;

    const net = roundMoney(toNumber(pickCoalesced(wo, 'work_order_value')));
    const grossValue = roundMoney(toNumber(pickCoalesced(wo, 'gross_value')));
    const billed = billedByBills.get(woNumber) ?? clusterBilled.get(woNumber) ?? toNumber(pickCoalesced(wo, 'billing_amount'));

    count += 1;
    value += net;
    gross += grossValue > 0 ? grossValue : net;
    billing += billed;
  }

  return ok({
    work_order_count: count,
    total_value: roundMoney(value),
    total_gross: roundMoney(gross),
    total_billing: roundMoney(billing),
  });
});
