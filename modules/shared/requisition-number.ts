import {
  formatDocumentNumber,
  isStructuredDocumentNumber,
  nextDocumentNumberFromLatest,
  parseDocumentNumber,
  parseYearFromDate,
  readParsedDocumentNumber,
  sortRecordsByLatest,
  type ParsedDocumentNumber,
} from './document-number';

export type { ParsedDocumentNumber };

export {
  parseYearFromDate,
  formatDocumentNumber,
  isStructuredDocumentNumber,
  nextDocumentNumberFromLatest,
  parseDocumentNumber,
  readParsedDocumentNumber,
  sortRecordsByLatest,
};

const REQ_PREFIX = 'REQ';
const REQ_ID_FIELDS = ['requisition_id', 'requisition_number', 'requisition_no'] as const;
const REQ_DATE_FIELDS = ['created_at', 'requisition_date'] as const;

export function parseRequisitionNumber(value: unknown): ParsedDocumentNumber | null {
  return parseDocumentNumber(REQ_PREFIX, value);
}

export function formatRequisitionNumber(year: number, seq: number): string {
  return formatDocumentNumber(REQ_PREFIX, year, seq);
}

/** @deprecated Use {@link parseRequisitionNumber}. */
export function parseSequentialRequisitionNumber(value: unknown): number | null {
  return parseRequisitionNumber(value)?.seq ?? null;
}

/** @deprecated Use {@link formatRequisitionNumber}. */
export function formatSequentialRequisitionNumber(seq: number, year?: number): string {
  return formatRequisitionNumber(year ?? new Date().getFullYear(), seq);
}

export function sortRequisitionsByLatest(items: Record<string, unknown>[]): Record<string, unknown>[] {
  return sortRecordsByLatest(items, REQ_DATE_FIELDS);
}

export function nextSequentialRequisitionNumberFromLatest(
  items: Iterable<Record<string, unknown>>,
  year: number = new Date().getFullYear(),
): string {
  return nextDocumentNumberFromLatest(REQ_PREFIX, items, year, REQ_ID_FIELDS, REQ_DATE_FIELDS);
}

/** @deprecated Use {@link nextSequentialRequisitionNumberFromLatest}. */
export function nextSequentialRequisitionNumber(
  items: Iterable<Record<string, unknown>>,
  year?: number,
): string {
  return nextSequentialRequisitionNumberFromLatest(items, year);
}

export function isStructuredRequisitionNumber(value: unknown): boolean {
  return isStructuredDocumentNumber(REQ_PREFIX, value);
}

const PO_PREFIX = 'PO';
const PO_ID_FIELDS = ['po_number'] as const;
const PO_DATE_FIELDS = ['created_at', 'po_date'] as const;

export function parsePurchaseOrderNumber(value: unknown): ParsedDocumentNumber | null {
  return parseDocumentNumber(PO_PREFIX, value);
}

export function formatPurchaseOrderNumber(year: number, seq: number): string {
  return formatDocumentNumber(PO_PREFIX, year, seq);
}

export function sortPurchaseOrdersByLatest(items: Record<string, unknown>[]): Record<string, unknown>[] {
  return sortRecordsByLatest(items, PO_DATE_FIELDS);
}

export function nextPurchaseOrderNumberFromLatest(
  items: Iterable<Record<string, unknown>>,
  year: number = new Date().getFullYear(),
): string {
  return nextDocumentNumberFromLatest(PO_PREFIX, items, year, PO_ID_FIELDS, PO_DATE_FIELDS);
}

export function isStructuredPurchaseOrderNumber(value: unknown): boolean {
  return isStructuredDocumentNumber(PO_PREFIX, value);
}

const CHL_PREFIX = 'CHL';
const CHL_ID_FIELDS = ['issue_id', 'challan_id', 'challan_no'] as const;
const CHL_DATE_FIELDS = ['created_at', 'issue_date', 'date'] as const;

export function parseIssueChallanNumber(value: unknown): ParsedDocumentNumber | null {
  return parseDocumentNumber(CHL_PREFIX, value);
}

export function formatIssueChallanNumber(year: number, seq: number): string {
  return formatDocumentNumber(CHL_PREFIX, year, seq);
}

export function sortIssueChallansByLatest(items: Record<string, unknown>[]): Record<string, unknown>[] {
  return sortRecordsByLatest(items, CHL_DATE_FIELDS);
}

export function nextIssueChallanNumberFromLatest(
  items: Iterable<Record<string, unknown>>,
  year: number = new Date().getFullYear(),
): string {
  return nextDocumentNumberFromLatest(CHL_PREFIX, items, year, CHL_ID_FIELDS, CHL_DATE_FIELDS);
}

export function isStructuredIssueChallanNumber(value: unknown): boolean {
  return isStructuredDocumentNumber(CHL_PREFIX, value);
}

const RET_PREFIX = 'RET';
const RET_ID_FIELDS = ['return_id', 'return_no'] as const;
const RET_DATE_FIELDS = ['created_at', 'return_date'] as const;

export function parseStockReturnNumber(value: unknown): ParsedDocumentNumber | null {
  return parseDocumentNumber(RET_PREFIX, value);
}

export function formatStockReturnNumber(year: number, seq: number): string {
  return formatDocumentNumber(RET_PREFIX, year, seq);
}

export function sortStockReturnsByLatest(items: Record<string, unknown>[]): Record<string, unknown>[] {
  return sortRecordsByLatest(items, RET_DATE_FIELDS);
}

export function nextStockReturnNumberFromLatest(
  items: Iterable<Record<string, unknown>>,
  year: number = new Date().getFullYear(),
): string {
  return nextDocumentNumberFromLatest(RET_PREFIX, items, year, RET_ID_FIELDS, RET_DATE_FIELDS);
}

export function isStructuredStockReturnNumber(value: unknown): boolean {
  return isStructuredDocumentNumber(RET_PREFIX, value);
}
