const TEMP_DRAFT_PREFIX = 'temp-';

const LEGACY_TEMP_DRAFT_PREFIXES = [
  'req-draft-',
  'return-draft-',
  'po-draft-',
  'chl-draft-',
  'ret-draft-',
  'draft-',
] as const;

export function isTemporaryDraftDocumentNumber(value: unknown): boolean {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized) return false;
  if (normalized.startsWith(TEMP_DRAFT_PREFIX)) return true;
  return LEGACY_TEMP_DRAFT_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function createTemporaryDraftDocumentNumber(now: number = Date.now()): string {
  return `${TEMP_DRAFT_PREFIX}${now}`;
}

export function resolveTemporaryDraftDocumentNumber(
  requested: string,
  existing: Record<string, unknown>[],
  idFields: readonly string[],
  now: number = Date.now(),
): string {
  const taken = new Set(
    existing.flatMap((row) =>
      idFields.map((field) => String(row[field] ?? '').trim()).filter(Boolean),
    ),
  );
  const trimmed = String(requested ?? '').trim();
  if (trimmed && isTemporaryDraftDocumentNumber(trimmed) && !taken.has(trimmed)) {
    return trimmed;
  }

  let candidate = createTemporaryDraftDocumentNumber(now);
  let attempt = 0;
  while (taken.has(candidate) && attempt < 20) {
    attempt += 1;
    candidate = createTemporaryDraftDocumentNumber(now + attempt);
  }
  return candidate;
}

export function isDraftStatusRecord(row: Record<string, unknown>): boolean {
  if (row.is_draft === true || row.isDraft === true) return true;
  return String(row.status ?? '').trim().toLowerCase().includes('draft');
}
