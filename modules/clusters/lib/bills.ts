import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { docClient, TABLES } from './config';
import { HttpError } from './http';
import { roundMoney, roundQty } from './money';
import { queryAll, type Row } from './repo';
import type { BillHeaderInput } from './schemas';
import type { BoqInfo } from './work-order';

/** Bills live in one table: institutionId + bill_id. `SEQ#<wo>#<n>` rows reserve a bill number per work order. */
export const isBillId = (value: unknown): boolean => typeof value === 'string' && value.startsWith('BILL_');
export const seqMarkerId = (workOrderNumber: string, seq: number): string =>
  `SEQ#${workOrderNumber}#${String(seq).padStart(4, '0')}`;

export async function listBillRows(institutionId: string, workOrderNumber?: string): Promise<Row[]> {
  const rows = await queryAll({
    TableName: TABLES.bills,
    KeyConditionExpression: 'institutionId = :i AND begins_with(bill_id, :p)',
    ExpressionAttributeValues: { ':i': institutionId, ':p': 'BILL_' },
  });
  const filtered = workOrderNumber ? rows.filter((r) => String(r.work_order_number) === workOrderNumber) : rows;
  return filtered.sort((a, b) => Number(a.bill_seq) - Number(b.bill_seq));
}

export async function getBillRow(institutionId: string, billId: string): Promise<Row> {
  const result = await docClient.send(
    new GetCommand({ TableName: TABLES.bills, Key: { institutionId, bill_id: billId }, ConsistentRead: true }),
  );
  if (!result.Item || !isBillId(result.Item.bill_id)) throw new HttpError(404, 'Bill not found');
  return result.Item as Row;
}

interface PrevLine {
  qty: number;
  amount: number;
}

/** Builds the stored bill body: lines with up-to-date / since-previous figures and the totals block. */
export function computeBill(input: BillHeaderInput, boq: Map<string, BoqInfo>, previous: Row | undefined) {
  const prevLines = new Map<string, PrevLine>();
  for (const line of (previous?.lines as Row[] | undefined) ?? []) {
    prevLines.set(String(line.boq_id), { qty: Number(line.qty_upto_date) || 0, amount: Number(line.amount_upto_date) || 0 });
  }

  const seen = new Set<string>();
  const lines = input.lines.map((line, index) => {
    if (seen.has(line.boq_id)) throw new HttpError(400, `BOQ item ${line.boq_id} is listed twice`);
    seen.add(line.boq_id);
    const info = boq.get(line.boq_id)!;
    const qty = roundQty(line.qty_upto_date);
    const prev = prevLines.get(line.boq_id) ?? { qty: 0, amount: 0 };
    if (qty < prev.qty) {
      throw new HttpError(400, `Up-to-date qty for "${info.description.slice(0, 60)}" cannot be below the previous bill (${prev.qty})`);
    }
    const amount = roundMoney(qty * info.rate);
    return {
      line_no: index + 1,
      boq_id: line.boq_id,
      sl_no: info.slNo,
      item_code: info.itemCode,
      description: info.description,
      unit: info.unit,
      rate: info.rate,
      wo_qty: info.qty,
      qty_upto_date: qty,
      amount_upto_date: amount,
      qty_previous: prev.qty,
      qty_since_previous: roundQty(qty - prev.qty),
      amount_since_previous: roundMoney(amount - prev.amount),
      remarks: line.remarks ?? '',
    };
  });

  // Lines billed earlier but left out now would silently drop from the up-to-date figures.
  for (const [boqId, prev] of prevLines) {
    if (!seen.has(boqId) && prev.qty > 0) {
      throw new HttpError(400, `BOQ item ${boqId} was billed earlier and must stay on this bill`);
    }
  }

  const subtotal = roundMoney(lines.reduce((s, l) => s + l.amount_upto_date, 0));
  const rebateMode = input.rebate_mode ?? 'less';
  const rebatePercent = input.rebate_percent ?? 0;
  const rebateAmount = roundMoney((subtotal * rebatePercent) / 100);
  const afterRebate = roundMoney(rebateMode === 'less' ? subtotal - rebateAmount : subtotal + rebateAmount);
  const charges = (input.charges ?? []).map((c) => ({ label: c.label, amount: roundMoney(c.amount) }));
  const chargesTotal = roundMoney(charges.reduce((s, c) => s + c.amount, 0));
  const grandTotal = roundMoney(afterRebate + chargesTotal);
  const previousGrandTotal = roundMoney(Number(previous?.grand_total) || 0);

  return {
    is_final: input.is_final === true,
    bill_date: input.bill_date ?? '',
    division: input.division ?? '',
    sub_division: input.sub_division ?? '',
    contractor_name: input.contractor_name ?? '',
    name_of_work: input.name_of_work ?? '',
    agreement_no: input.agreement_no ?? '',
    cash_book_voucher_no: input.cash_book_voucher_no ?? '',
    commence_date: input.commence_date ?? '',
    completion_date: input.completion_date ?? '',
    actual_completion_date: input.actual_completion_date ?? '',
    handover_date: input.handover_date ?? '',
    measurement_date: input.measurement_date ?? '',
    measurement_book_no: input.measurement_book_no ?? '',
    remarks: input.remarks ?? '',
    lines,
    subtotal,
    rebate_mode: rebateMode,
    rebate_percent: rebatePercent,
    rebate_amount: rebateAmount,
    after_rebate: afterRebate,
    charges,
    charges_total: chargesTotal,
    grand_total: grandTotal,
    previous_grand_total: previousGrandTotal,
    net_payable: roundMoney(grandTotal - previousGrandTotal),
  };
}

export function toApiBill(row: Row, withLines = true): Row {
  const { institutionId: _i, ...rest } = row;
  if (!withLines) {
    const { lines: _l, ...summary } = rest;
    return { ...summary, line_count: Array.isArray(row.lines) ? row.lines.length : 0 };
  }
  return rest;
}
