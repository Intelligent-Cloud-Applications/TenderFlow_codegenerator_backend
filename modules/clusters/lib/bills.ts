import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { docClient, TABLES } from './config';
import { HttpError } from './http';
import { roundMoney, roundQty } from './money';
import { queryAll, type Row } from './repo';
import type { BillHeaderInput } from './schemas';
import type { BoqInfo } from './work-order';

/**
 * Bills live in one table: institutionId + bill_id, numbered RA-1, RA-2 … per work order
 * (`SEQ#<wo>#<n>` rows reserve the numbers). A bill covers one or more clusters of the work order
 * (`cluster_ids`), or the whole work order when it has no clusters (`cluster_ids` empty).
 * Lines are per cluster + BOQ item; "previous" figures come from the latest earlier bill of that cluster.
 */
export const isBillId = (value: unknown): boolean => typeof value === 'string' && value.startsWith('BILL_');
export const seqMarkerId = (workOrderNumber: string, seq: number): string =>
  `SEQ#${workOrderNumber}#${String(seq).padStart(4, '0')}`;

export const billClusterIds = (row: Row): string[] =>
  Array.isArray(row.cluster_ids) ? row.cluster_ids.map(String) : row.cluster_id ? [String(row.cluster_id)] : [];

/** Whole-work-order bills have no clusters and share one history (key ''). */
const scopeKeys = (row: Row): string[] => {
  const ids = billClusterIds(row);
  return ids.length ? ids : [''];
};

export const lineKey = (clusterId: string, boqId: string): string => `${clusterId}#${boqId}`;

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

/** Clusters (or '' for the whole work order) already closed by a final bill. */
export function finalizedScopes(bills: Row[]): Set<string> {
  const done = new Set<string>();
  for (const bill of bills) if (bill.is_final && bill.status !== 'draft') for (const key of scopeKeys(bill)) done.add(key);
  return done;
}

/** True when a bill after `bill` covers any of its clusters — then `bill` can no longer change. */
export function hasLaterBill(bills: Row[], bill: Row): boolean {
  const keys = new Set(scopeKeys(bill));
  return bills.some((b) => Number(b.bill_seq) > Number(bill.bill_seq) && scopeKeys(b).some((k) => keys.has(k)));
}

interface PrevLine {
  qty: number;
  amount: number;
}

/** Up-to-date figures per cluster + BOQ line from the latest bill before `beforeSeq` covering each scope. */
function previousLines(bills: Row[], scopes: string[], beforeSeq: number): Map<string, PrevLine> {
  const result = new Map<string, PrevLine>();
  for (const scope of scopes) {
    const prev = [...bills]
      .filter((b) => Number(b.bill_seq) < beforeSeq && scopeKeys(b).includes(scope))
      .sort((a, b) => Number(b.bill_seq) - Number(a.bill_seq))[0];
    for (const line of (prev?.lines as Row[] | undefined) ?? []) {
      const cid = String(line.cluster_id ?? '');
      if (cid !== scope) continue;
      result.set(lineKey(cid, String(line.boq_id)), {
        qty: Number(line.qty_upto_date) || 0,
        amount: Number(line.amount_upto_date) || 0,
      });
    }
  }
  return result;
}

export interface ClusterInfo {
  name: string;
  village: string;
  /** Allocated qty per BOQ line. */
  allocated: Map<string, number>;
}

/** Builds the stored bill body: lines per cluster with up-to-date / since-previous figures, and the totals. */
/** Lines for work outside the BOQ use ids like "EXTRA-<random>". */
export const isExtraLineId = (boqId: string) => boqId.startsWith('EXTRA-');

export function computeBill(
  input: BillHeaderInput,
  boq: Map<string, BoqInfo>,
  bills: Row[],
  beforeSeq: number,
  clusters: Map<string, ClusterInfo>,
) {
  const clusterIds = [...clusters.keys()];
  const scopes = clusterIds.length ? clusterIds : [''];
  const prevLines = previousLines(bills, scopes, beforeSeq);

  const seen = new Set<string>();
  const lines = input.lines.map((line, index) => {
    const cid = line.cluster_id ?? '';
    if (clusterIds.length && !clusters.has(cid)) throw new HttpError(400, `Line ${index + 1}: pick one of the bill's clusters`);
    if (!clusterIds.length && cid) throw new HttpError(400, 'This work order has no clusters; lines cannot name a cluster');
    const cluster = clusters.get(cid);
    const extra = isExtraLineId(line.boq_id);
    if (extra && (!line.description || line.rate === undefined)) {
      throw new HttpError(400, `Line ${index + 1}: an extra item needs a name and a rate`);
    }
    if (!extra && cluster && !cluster.allocated.has(line.boq_id)) {
      throw new HttpError(400, `BOQ item ${line.boq_id} is not allocated to cluster ${cluster.name}`);
    }
    const key = lineKey(cid, line.boq_id);
    if (seen.has(key)) throw new HttpError(400, `BOQ item ${line.boq_id} is listed twice${cluster ? ` for ${cluster.name}` : ''}`);
    seen.add(key);

    const boqInfo = boq.get(line.boq_id);
    if (!extra && !boqInfo) throw new HttpError(400, `BOQ item ${line.boq_id} is not on this work order`);
    const info = extra
      ? { slNo: '', itemCode: '', description: line.description ?? '', unit: line.unit ?? '', rate: line.rate ?? 0, qty: 0 }
      : boqInfo!;
    const qty = roundQty(line.qty_upto_date);
    const prev = prevLines.get(key) ?? { qty: 0, amount: 0 };
    if (qty < prev.qty) {
      throw new HttpError(
        400,
        `Up-to-date qty for "${info.description.slice(0, 60)}"${cluster ? ` (${cluster.name})` : ''} cannot be below the previous bill (${prev.qty})`,
      );
    }
    const amount = roundMoney(qty * info.rate);
    return {
      line_no: index + 1,
      cluster_id: cid,
      cluster_name: cluster?.name ?? '',
      boq_id: line.boq_id,
      sl_no: info.slNo,
      item_code: info.itemCode,
      description: info.description,
      unit: info.unit,
      rate: info.rate,
      wo_qty: extra ? 0 : cluster ? cluster.allocated.get(line.boq_id) ?? 0 : info.qty,
      extra,
      group: extra ? line.group ?? '' : '',
      qty_upto_date: qty,
      amount_upto_date: amount,
      qty_previous: prev.qty,
      qty_since_previous: roundQty(qty - prev.qty),
      amount_since_previous: roundMoney(amount - prev.amount),
      remarks: line.remarks ?? '',
    };
  });

  // Lines billed earlier but left out now would silently drop from the up-to-date figures.
  for (const [key, prev] of prevLines) {
    if (!seen.has(key) && prev.qty > 0) {
      const cut = key.indexOf('#');
      const cid = key.slice(0, cut);
      const boqId = key.slice(cut + 1);
      const name = clusters.get(cid)?.name;
      throw new HttpError(400, `BOQ item ${boqId}${name ? ` of ${name}` : ''} was billed earlier and must stay on this bill`);
    }
  }

  const rebateMode = input.rebate_mode ?? 'less';
  const rebatePercent = input.rebate_percent ?? 0;
  const adjust = (amount: number) =>
    roundMoney(rebateMode === 'less' ? amount - (amount * rebatePercent) / 100 : amount + (amount * rebatePercent) / 100);

  const subtotal = roundMoney(lines.reduce((s, l) => s + l.amount_upto_date, 0));
  const previousSubtotal = roundMoney(lines.reduce((s, l) => s + (l.amount_upto_date - l.amount_since_previous), 0));
  const rebateAmount = roundMoney((subtotal * rebatePercent) / 100);
  const afterRebate = adjust(subtotal);
  const charges = (input.charges ?? []).map((c) => ({ label: c.label, amount: roundMoney(c.amount) }));
  const chargesTotal = roundMoney(charges.reduce((s, c) => s + c.amount, 0));
  const grandTotal = roundMoney(afterRebate + chargesTotal);
  // Charges belong to this bill only; the work value is cumulative, so only its increase is payable.
  const netPayable = roundMoney(afterRebate - adjust(previousSubtotal) + chargesTotal);

  return {
    is_final: input.is_final === true,
    status: input.status === 'draft' ? 'draft' : 'submitted',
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
    cluster_ids: clusterIds,
    clusters: clusterIds.map((id) => ({ cluster_id: id, name: clusters.get(id)!.name, village: clusters.get(id)!.village })),
    lines,
    subtotal,
    rebate_mode: rebateMode,
    rebate_percent: rebatePercent,
    rebate_amount: rebateAmount,
    after_rebate: afterRebate,
    charges,
    charges_total: chargesTotal,
    grand_total: grandTotal,
    previous_grand_total: roundMoney(grandTotal - netPayable),
    net_payable: netPayable,
  };
}

export function toApiBill(row: Row, withLines = true): Row {
  const { institutionId: _i, ...rest } = row;
  const base: Row = { ...rest, cluster_ids: billClusterIds(row) };
  if (!withLines) {
    const { lines: _l, ...summary } = base;
    return { ...summary, line_count: Array.isArray(row.lines) ? row.lines.length : 0 };
  }
  return base;
}
