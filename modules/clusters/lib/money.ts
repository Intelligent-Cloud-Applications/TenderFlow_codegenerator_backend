export const CGST_RATE = 9;
export const SGST_RATE = 9;

export const roundMoney = (n: number): number => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
export const roundQty = (n: number): number => Math.round((Number(n) + Number.EPSILON) * 1000) / 1000;

/** Totals rows keep integer milli-units / paise so DynamoDB `ADD` never drifts. */
export const toMilli = (qty: number): number => Math.round(Number(qty) * 1000);
export const fromMilli = (milli: unknown): number => (Number(milli) || 0) / 1000;
export const toPaise = (amount: number): number => Math.round(Number(amount) * 100);
export const fromPaise = (paise: unknown): number => (Number(paise) || 0) / 100;

export interface MaterialCost {
  subtotal: number;
  cgst: number;
  sgst: number;
  total: number;
}

/** Same formula as the frontend `getClusterMaterialCost`: Σ executed × rate (+ CGST + SGST). */
export function materialCost(lines: { executed_qty?: number; rate?: number }[], gstIncluded: boolean): MaterialCost {
  const subtotal = roundMoney(lines.reduce((sum, l) => sum + (Number(l.executed_qty) || 0) * (Number(l.rate) || 0), 0));
  const cgst = gstIncluded ? roundMoney((subtotal * CGST_RATE) / 100) : 0;
  const sgst = gstIncluded ? roundMoney((subtotal * SGST_RATE) / 100) : 0;
  return { subtotal, cgst, sgst, total: roundMoney(subtotal + cgst + sgst) };
}

export interface ExecutionTotals {
  allocatedQty: number;
  executedQty: number;
  allocatedValue: number;
  executedPct: number;
}

export function executionTotals(lines: { allocated_qty?: number; executed_qty?: number; rate?: number }[]): ExecutionTotals {
  let allocatedQty = 0;
  let executedQty = 0;
  let allocatedValue = 0;
  for (const l of lines) {
    const allocated = Number(l.allocated_qty) || 0;
    allocatedQty += allocated;
    executedQty += Number(l.executed_qty) || 0;
    allocatedValue += allocated * (Number(l.rate) || 0);
  }
  return {
    allocatedQty: roundQty(allocatedQty),
    executedQty: roundQty(executedQty),
    allocatedValue: roundMoney(allocatedValue),
    executedPct: allocatedQty > 0 ? Math.round((executedQty / allocatedQty) * 10000) / 100 : 0,
  };
}
