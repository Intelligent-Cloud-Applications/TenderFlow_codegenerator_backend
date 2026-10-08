import { randomBytes } from 'crypto';
import { UNASSIGNED_DEPARTMENT, UNASSIGNED_DIVISION } from './config';

/** Time-ordered id: `<prefix>_<ms base36><random>` — sorts by creation time. */
export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36).padStart(9, '0')}${randomBytes(5).toString('hex')}`;
}

export const deptLabel = (department: string | undefined): string => department?.trim() || UNASSIGNED_DEPARTMENT;
export const divLabel = (division: string | undefined): string => division?.trim() || UNASSIGNED_DIVISION;

export const instWo = (institutionId: string, workOrderNumber: string): string => `${institutionId}#${workOrderNumber}`;
export const instDept = (institutionId: string, department: string): string => `${institutionId}#${deptLabel(department)}`;
export const instDiv = (institutionId: string, department: string, division: string): string =>
  `${institutionId}#${deptLabel(department)}#${divLabel(division)}`;

/** Newest-first index key: survey date (or created date), then created timestamp, then id. */
export const sortDate = (surveyDate: string | undefined, createdAt: string, clusterId: string): string =>
  `${surveyDate || createdAt.slice(0, 10)}#${createdAt}#${clusterId}`;

/** Clusters-table helper items (no GSI attributes, so they never appear in list indexes). */
export const nameMarkerKey = (workOrderNumber: string, name: string): string =>
  `NAME#${workOrderNumber}#${name.trim().toLowerCase()}`;
export const DOC_TYPES_KEY = 'META#DOC_TYPES';

export const lineKey = (boqId: string, clusterId: string): string => `${boqId}#${clusterId}`;
export const totalKey = (boqId: string): string => `${boqId}#TOTAL`;

export const beneficiaryKey = (index: number): string => `B#${String(index + 1).padStart(5, '0')}`;

export const isClusterId = (value: unknown): boolean => typeof value === 'string' && value.startsWith('CL_');
