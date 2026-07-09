import {
  isDraftStatusRecord,
  isTemporaryDraftDocumentNumber,
  resolveTemporaryDraftDocumentNumber,
} from './temp-draft-id';

export type ParsedDocumentNumber = {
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

function buildDocumentNumberRegex(prefix: string): RegExp {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}\\/(\\d{4})\\/(\\d+)$`, 'i');
}

export function parseDocumentNumber(prefix: string, value: unknown): ParsedDocumentNumber | null {
  const m = String(value ?? '').trim().match(buildDocumentNumberRegex(prefix));
  if (!m) return null;
  const year = parseInt(m[1], 10);
  const seq = parseInt(m[2], 10);
  if (!Number.isFinite(year) || !Number.isFinite(seq) || seq <= 0) return null;
  return { year, seq };
}

export function formatDocumentNumber(prefix: string, year: number, seq: number): string {
  const safePrefix = String(prefix || '').trim().toUpperCase();
  const safeYear = Math.max(2000, Math.min(2100, Math.floor(year)));
  const safeSeq = Math.max(1, Math.floor(seq));
  return `${safePrefix}/${safeYear}/${String(safeSeq).padStart(3, '0')}`;
}

export function isStructuredDocumentNumber(prefix: string, value: unknown): boolean {
  return parseDocumentNumber(prefix, value) !== null;
}

export function readCreatedAtTs(
  item: Record<string, unknown>,
  dateFields: readonly string[] = ['created_at'],
): number {
  for (const field of dateFields) {
    const created = Date.parse(String(item[field] ?? ''));
    if (Number.isFinite(created)) return created;
  }
  return 0;
}

export function sortRecordsByLatest<T extends Record<string, unknown>>(
  items: T[],
  dateFields: readonly string[] = ['created_at'],
): T[] {
  return [...items].sort((a, b) => readCreatedAtTs(b, dateFields) - readCreatedAtTs(a, dateFields));
}

export function readParsedDocumentNumber(
  prefix: string,
  item: Record<string, unknown>,
  idFields: readonly string[],
): ParsedDocumentNumber | null {
  for (const field of idFields) {
    const parsed = parseDocumentNumber(prefix, item[field]);
    if (parsed) return parsed;
  }
  return null;
}

/** Highest sequence already used for `prefix/YYYY/###` in the given year. */
export function maxDocumentSequenceForYear(
  prefix: string,
  items: Iterable<Record<string, unknown>>,
  year: number,
  idFields: readonly string[],
): number {
  let maxSeq = 0;
  for (const item of items) {
    if (isDraftStatusRecord(item)) continue;
    if (idFields.some((field) => isTemporaryDraftDocumentNumber(item[field]))) continue;
    const parsed = readParsedDocumentNumber(prefix, item, idFields);
    if (parsed && parsed.year === year) {
      maxSeq = Math.max(maxSeq, parsed.seq);
    }
  }
  return maxSeq;
}

export function nextDocumentNumberFromLatest(
  prefix: string,
  items: Iterable<Record<string, unknown>>,
  year: number = new Date().getFullYear(),
  idFields: readonly string[],
  dateFields: readonly string[] = ['created_at'],
): string {
  const maxSeq = maxDocumentSequenceForYear(prefix, items, year, idFields);
  return formatDocumentNumber(prefix, year, maxSeq + 1);
}

export async function resolveDocumentNumber(params: {
  prefix: string;
  institutionId: string;
  requested: string;
  year: number;
  existing: Record<string, unknown>[];
  idFields: readonly string[];
  dateFields?: readonly string[];
}): Promise<string> {
  const {
    prefix,
    requested,
    year,
    existing,
    idFields,
    dateFields = ['created_at'],
  } = params;

  const trimmed = String(requested ?? '').trim();
  if (trimmed && trimmed.toUpperCase() !== 'AUTO') {
    const taken = new Set(
      existing.flatMap((row) =>
        idFields.map((field) => String(row[field] ?? '').trim()).filter(Boolean),
      ),
    );
    if (!taken.has(trimmed)) return trimmed;
    if (isStructuredDocumentNumber(prefix, trimmed)) {
      return nextDocumentNumberFromLatest(prefix, existing, year, idFields, dateFields);
    }
  }

  return nextDocumentNumberFromLatest(prefix, existing, year, idFields, dateFields);
}
