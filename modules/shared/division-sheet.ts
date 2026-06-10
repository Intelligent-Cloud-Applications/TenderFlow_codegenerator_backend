import { stageLabelKey } from './stage-labels';

export const DIVISION_SHEET_PREFIX = '__DIVISION_SHEET__#';

export function buildDivisionSheetKey(department: string, division: string): string {
  return `${DIVISION_SHEET_PREFIX}${stageLabelKey(department)}#${stageLabelKey(division)}`;
}

export function isDivisionSheetRecord(workOrderNumber: unknown): boolean {
  return String(workOrderNumber || '').startsWith(DIVISION_SHEET_PREFIX);
}

export function parseDivisionSheetKey(workOrderNumber: string): { departmentKey: string; divisionKey: string } | null {
  if (!isDivisionSheetRecord(workOrderNumber)) return null;
  const parts = workOrderNumber.slice(DIVISION_SHEET_PREFIX.length).split('#');
  if (parts.length < 2) return null;
  return { departmentKey: parts[0], divisionKey: parts.slice(1).join('#') };
}
