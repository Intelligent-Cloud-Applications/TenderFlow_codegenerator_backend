export const BOQ_TYPES = ['supply', 'service', 'local_purchase', 'pew_supply', 'tata_supply'] as const;
export type BoqType = (typeof BOQ_TYPES)[number];

/** Supply-style rows are item/group linked and count in stock, requisition and PO-need calculations. */
export function isSupplyBoqType(value: unknown): boolean {
  const type = String(value ?? '').trim().toLowerCase();
  return type === 'supply' || type === 'pew_supply' || type === 'tata_supply';
}

/** Accepts "PEW SUPPLY", "pew-supply", "pew_supply" etc. Falls back for unknown values. */
export function normalizeBoqType(value: unknown, fallback: BoqType = 'supply'): BoqType {
  const type = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return (BOQ_TYPES as readonly string[]).includes(type) ? (type as BoqType) : fallback;
}
