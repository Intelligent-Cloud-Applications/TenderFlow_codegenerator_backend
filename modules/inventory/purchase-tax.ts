/** Per-line GST fields stored on purchase_entry actions (taxable value = line amount). */
export type PurchaseLineTax = {
  hsn_code?: string;
  igst_rate?: number;
  igst_amount?: number;
  total_tax_amount?: number;
};

function toFinite(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Read tax fields from an incoming line; IGST amount is derived from amount × rate when a rate is given. */
export function parseLineTax(rec: Record<string, unknown>, amount: number): PurchaseLineTax {
  const hsn_code = String(rec.hsn_code ?? rec.hsnCode ?? '').trim() || undefined;
  const rate = toFinite(rec.igst_rate ?? rec.igstRate ?? rec.gst_rate);
  if (rate === undefined || rate < 0) {
    return hsn_code ? { hsn_code } : {};
  }
  const igst_amount = roundMoney((amount * rate) / 100);
  return {
    ...(hsn_code ? { hsn_code } : {}),
    igst_rate: rate,
    igst_amount,
    total_tax_amount: igst_amount,
  };
}

/** Read tax fields back from a stored action's details. */
export function readLineTax(details: Record<string, unknown>): PurchaseLineTax {
  const hsn_code = String(details.hsn_code ?? '').trim() || undefined;
  const igst_rate = toFinite(details.igst_rate);
  const igst_amount = toFinite(details.igst_amount);
  const total_tax_amount = toFinite(details.total_tax_amount) ?? igst_amount;
  return {
    ...(hsn_code ? { hsn_code } : {}),
    ...(igst_rate !== undefined ? { igst_rate } : {}),
    ...(igst_amount !== undefined ? { igst_amount } : {}),
    ...(total_tax_amount !== undefined ? { total_tax_amount } : {}),
  };
}

export function lineTaxDetails(line: PurchaseLineTax): Record<string, unknown> {
  return {
    ...(line.hsn_code ? { hsn_code: line.hsn_code } : {}),
    ...(line.igst_rate !== undefined ? { igst_rate: line.igst_rate } : {}),
    ...(line.igst_amount !== undefined ? { igst_amount: line.igst_amount } : {}),
    ...(line.total_tax_amount !== undefined ? { total_tax_amount: line.total_tax_amount } : {}),
  };
}
