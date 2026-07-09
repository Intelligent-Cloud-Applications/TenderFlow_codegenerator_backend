/** Production-style names and ID formats for beta seed data (no "seed" placeholders). */

export const CREATED_BY = 'PABITRA ADMIN';

export const SUPERVISOR_NAMES = [
  'SANJAYA MAHANTY',
  'PRADEEP MAJHI',
  'KRUPA SABAR',
  'AMIT SHARMA',
  'SIBA PRADHAN',
  'MANOJ KUMAR SAHOO',
  'RUPESH MOHAPATRA',
  'BISWAJIT DASH',
  'NIRANJAN PATRA',
  'SUBASH CHANDRA SAHOO',
] as const;

export const GROUP_NAMES = [
  'GAYA GOPAL',
  'BENUDHARA',
  'UPENDRA NAIK',
  'MANORANJAN NAYAK',
  'TRILOCHAN SAHOO',
  'BASANTA KUMAR',
  'DINABANDHU SAHOO',
  'RAJESH MOHANTY',
  'PURNIMA DAS',
  'SARAT CHANDRA',
] as const;

export const DRIVER_NAMES = [
  'DEV PUJHARI',
  'KRUPA SABAR',
  'RAMESH KUMAR',
  'SURESH MAJHI',
  'PINTU SAHOO',
  'AJAY KUMAR',
  'BIPLAB MOHANTY',
  'GANESH DAS',
  'HAREKRUSHNA NAYAK',
  'JAGANNATH PATRA',
] as const;

export const VENDOR_PROFILES = [
  { id: 'VENDOR-1774681581619-GU341BC8', name: 'GCEK TRADERS', contact: '432246643', gst: '22ASDCFG0001A1Z5' },
  { id: 'VENDOR-1774683596255-LE10ZP53', name: 'CHHAYA SUPPLIERS', contact: '9438012345', gst: '21AABCU9603R1ZM' },
  { id: 'VENDOR-1774684001000-AB12CD34', name: 'ODISHA ELECTRICALS', contact: '8899123456', gst: '21AACCO1234D1Z8' },
  { id: 'VENDOR-1774685002000-EF56GH78', name: 'KALAHANDI HARDWARE MART', contact: '9776543210', gst: '21AAHCK5678E1Z2' },
  { id: 'VENDOR-1774686003000-IJ90KL12', name: 'BHUBANESWAR CIVIL STORES', contact: '9123456789', gst: '21AABCB9012F1Z3' },
  { id: 'VENDOR-1774687004000-MN34OP56', name: 'SAMBALPUR GRID SUPPLIES', contact: '8987654321', gst: '21AACSG3456G1Z4' },
] as const;

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

export function pickAt<T>(arr: readonly T[], index: number): T {
  return arr[index % arr.length];
}

/** Prod-style numeric work order number. */
export function numericWoNumber(base: number, offset: number): string {
  return String(base + offset);
}

/** Requisition id: REQ/2026/001 — higher seq = more recent. */
export function formatRequisitionId(seq: number): string {
  return `REQ/2026/${pad3(seq)}`;
}

/** @deprecated Use formatRequisitionId */
export function bulkRequisitionId(seq: number): string {
  return formatRequisitionId(seq);
}

/** Spread requisition dates: low seq = older, high seq = newer. */
export function requisitionTimestamps(seq: number, total: number): {
  requisition_date: string;
  required_by_date: string;
  created_at: string;
  updated_at: string;
} {
  const startMs = Date.parse('2026-01-05T08:00:00Z');
  const endMs = Date.parse('2026-06-25T18:00:00Z');
  const t = total <= 1 ? startMs : startMs + ((seq - 1) / (total - 1)) * (endMs - startMs);
  const created = new Date(t).toISOString();
  const day = created.slice(0, 10);
  return {
    requisition_date: day,
    required_by_date: day,
    created_at: created,
    updated_at: created,
  };
}

/** Challan / issue id: CHL/2026/001 — higher seq = more recent. */
export function formatChallanId(seq: number): string {
  return `CHL/2026/${pad3(seq)}`;
}

/** Spread challan dates: low seq = older, high seq = newer. */
export function challanTimestamps(seq: number, total: number): {
  date: string;
  created_at: string;
  updated_at: string;
} {
  const startMs = Date.parse('2026-01-10T09:00:00Z');
  const endMs = Date.parse('2026-06-28T17:00:00Z');
  const t = total <= 1 ? startMs : startMs + ((seq - 1) / (total - 1)) * (endMs - startMs);
  const created = new Date(t).toISOString();
  return {
    date: created.slice(0, 10),
    created_at: created,
    updated_at: created,
  };
}

/** @deprecated Use formatChallanId */
export function numericChallanId(seq: number): string {
  return formatChallanId(seq);
}

/** @deprecated Use formatChallanId */
export function bulkChallanId(seq: number): string {
  return formatChallanId(seq);
}

/** Fixed calendar timestamps for targeted seed rows. */
export function returnAtDate(calendarDate: string, timeUtc = '10:30:00.000Z'): {
  return_date: string;
  created_at: string;
  updated_at: string;
} {
  const created = `${calendarDate}T${timeUtc}`;
  return { return_date: calendarDate, created_at: created, updated_at: created };
}

/** Return id: RET/2026/001 — higher seq = more recent. */
export function formatReturnId(seq: number): string {
  return `RET/2026/${pad3(seq)}`;
}

/** Spread return dates: low seq = older, high seq = newer. */
export function returnTimestamps(seq: number, total: number): {
  return_date: string;
  created_at: string;
  updated_at: string;
} {
  const startMs = Date.parse('2026-01-20T10:00:00Z');
  const endMs = Date.parse('2026-06-30T16:00:00Z');
  const t = total <= 1 ? startMs : startMs + ((seq - 1) / (total - 1)) * (endMs - startMs);
  const created = new Date(t).toISOString();
  const day = created.slice(0, 10);
  return {
    return_date: day,
    created_at: created,
    updated_at: created,
  };
}

/** Group work order number (numeric, prod style). */
export function groupWorkOrderNo(seq: number): string {
  return String(1000 + seq);
}

/** Vehicle registration (Odisha). */
export function vehicleNo(seq: number): string {
  const district = 10 + (seq % 89);
  return `OD-${String(district).padStart(2, '0')}-AB-${pad3(seq)}`;
}
