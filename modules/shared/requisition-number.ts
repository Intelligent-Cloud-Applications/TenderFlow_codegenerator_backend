/** `REQ/2026/001` */
const REQ_YEAR_SEQ_RE = /^REQ\/(\d{4})\/(\d+)$/i;

export type ParsedRequisitionNumber = {
  year: number;
  seq: number;
};

export function parseYearFromDate(dateStr?: string): number {
  const raw = String(dateStr ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    const year = parseInt(raw.slice(0, 4), 10);
    if (Number.isFinite(year) && year >= 2000 && year <= 2100) return year;
  }
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return new Date(parsed).getFullYear();
  return new Date().getFullYear();
}

export function parseRequisitionNumber(value: unknown): ParsedRequisitionNumber | null {
  const m = String(value ?? '').trim().match(REQ_YEAR_SEQ_RE);
  if (!m) return null;
  const year = parseInt(m[1], 10);
  const seq = parseInt(m[2], 10);
  if (!Number.isFinite(year) || !Number.isFinite(seq) || seq <= 0) return null;
  return { year, seq };
}

/** @deprecated Use {@link parseRequisitionNumber}. */
export function parseSequentialRequisitionNumber(value: unknown): number | null {
  return parseRequisitionNumber(value)?.seq ?? null;
}

export function formatRequisitionNumber(year: number, seq: number): string {
  const safeYear = Math.max(2000, Math.min(2100, Math.floor(year)));
  const safeSeq = Math.max(1, Math.floor(seq));
  return `REQ/${safeYear}/${String(safeSeq).padStart(3, '0')}`;
}

/** @deprecated Use {@link formatRequisitionNumber}. */
export function formatSequentialRequisitionNumber(seq: number, year?: number): string {
  return formatRequisitionNumber(year ?? new Date().getFullYear(), seq);
}

const NUMBER_FIELDS = ['requisition_id', 'requisition_number', 'requisition_no'] as const;

function requisitionCreatedAtTs(item: Record<string, unknown>): number {
  const created = Date.parse(String(item.created_at ?? ''));
  if (Number.isFinite(created)) return created;
  const reqDate = Date.parse(String(item.requisition_date ?? ''));
  if (Number.isFinite(reqDate)) return reqDate;
  return 0;
}

/** Newest requisition first (same order as the list page). */
export function sortRequisitionsByLatest(items: Record<string, unknown>[]): Record<string, unknown>[] {
  return [...items].sort((a, b) => requisitionCreatedAtTs(b) - requisitionCreatedAtTs(a));
}

function readParsedRequisitionNumber(item: Record<string, unknown>): ParsedRequisitionNumber | null {
  for (const field of NUMBER_FIELDS) {
    const parsed = parseRequisitionNumber(item[field]);
    if (parsed) return parsed;
  }
  return null;
}

/** Next `REQ/YYYY/001` from the latest requisition for the given year. */
export function nextSequentialRequisitionNumberFromLatest(
  items: Iterable<Record<string, unknown>>,
  year: number = new Date().getFullYear(),
): string {
  const sorted = sortRequisitionsByLatest(Array.from(items));
  for (const item of sorted) {
    const parsed = readParsedRequisitionNumber(item);
    if (parsed && parsed.year === year) {
      return formatRequisitionNumber(year, parsed.seq + 1);
    }
  }
  return formatRequisitionNumber(year, 1);
}

/** @deprecated Use {@link nextSequentialRequisitionNumberFromLatest}. */
export function nextSequentialRequisitionNumber(
  items: Iterable<Record<string, unknown>>,
  year?: number,
): string {
  return nextSequentialRequisitionNumberFromLatest(items, year);
}

export function isStructuredRequisitionNumber(value: unknown): boolean {
  return parseRequisitionNumber(value) !== null;
}
