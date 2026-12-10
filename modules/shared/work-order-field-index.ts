import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { pickCoalesced } from './field-schema';
import { isDivisionSheetRecord } from './division-sheet';
import { queryAllByInstitution } from './institution-query';
import {
  pickCanonicalStageLabel,
  resolveWorkOrderDepartment,
  resolveWorkOrderDivision,
  stageLabelKey,
} from './stage-labels';

export type WorkOrderFieldOptions = {
  departments: string[];
  divisions: string[];
  divisions_by_department: Record<string, string[]>;
  contractors: string[];
  project_types: string[];
  project_names: string[];
  locations: string[];
  block_names: string[];
  scheme_names: string[];
  sub_divisions: string[];
};

function readTrimmed(record: Record<string, unknown>, snakeKey: string): string {
  return String(pickCoalesced(record, snakeKey) ?? '').trim();
}

function uniqueSorted(values: Iterable<string>): string[] {
  return Array.from(new Set(Array.from(values).filter(Boolean))).sort((a, b) => a.localeCompare(b));
}

export function buildWorkOrderFieldOptions(records: Record<string, unknown>[]): WorkOrderFieldOptions {
  const departmentLabels = new Map<string, Set<string>>();
  const divisionsByDept = new Map<string, Map<string, string>>();
  const contractors = new Set<string>();
  const projectTypes = new Set<string>();
  const projectNames = new Set<string>();
  const locations = new Set<string>();
  const blockNames = new Set<string>();
  const schemeNames = new Set<string>();
  const subDivisions = new Set<string>();

  for (const wo of records) {
    const woNumber = readTrimmed(wo, 'work_order_number');
    if (!woNumber || isDivisionSheetRecord(woNumber)) continue;

    const deptName = resolveWorkOrderDepartment(wo);
    if (deptName) {
      const deptKey = stageLabelKey(deptName);
      if (!departmentLabels.has(deptKey)) departmentLabels.set(deptKey, new Set());
      departmentLabels.get(deptKey)!.add(deptName);

      const division = resolveWorkOrderDivision(wo);
      if (division && division !== 'Unknown Division') {
        if (!divisionsByDept.has(deptKey)) divisionsByDept.set(deptKey, new Map());
        const divisionKey = stageLabelKey(division);
        if (!divisionsByDept.get(deptKey)!.has(divisionKey)) {
          divisionsByDept.get(deptKey)!.set(divisionKey, division);
        }
      }
    }

    const contractor = readTrimmed(wo, 'contractor_name');
    if (contractor) contractors.add(contractor);

    const projectType = readTrimmed(wo, 'project_type');
    if (projectType) projectTypes.add(projectType);

    const projectName = readTrimmed(wo, 'project_name');
    if (projectName) projectNames.add(projectName);

    const location = readTrimmed(wo, 'location')
      || readTrimmed(wo, 'site_name')
      || readTrimmed(wo, 'requesting_location');
    if (location) locations.add(location);

    const blockName = readTrimmed(wo, 'block_name');
    if (blockName) blockNames.add(blockName);

    const schemeName = readTrimmed(wo, 'scheme_name');
    if (schemeName) schemeNames.add(schemeName);

    const subDivision = readTrimmed(wo, 'sub_division');
    if (subDivision) subDivisions.add(subDivision);
  }

  const departments = Array.from(departmentLabels.values())
    .map((labels) => pickCanonicalStageLabel(labels))
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));

  const divisions_by_department: Record<string, string[]> = {};
  const allDivisions = new Set<string>();

  for (const [deptKey, divisionMap] of divisionsByDept) {
    const deptLabel = pickCanonicalStageLabel(departmentLabels.get(deptKey) ?? []);
    if (!deptLabel) continue;
    const divisions = Array.from(divisionMap.values()).sort((a, b) => a.localeCompare(b));
    divisions_by_department[deptLabel] = divisions;
    for (const division of divisions) allDivisions.add(division);
  }

  return {
    departments,
    divisions: uniqueSorted(allDivisions),
    divisions_by_department,
    contractors: uniqueSorted(contractors),
    project_types: uniqueSorted(projectTypes),
    project_names: uniqueSorted(projectNames),
    locations: uniqueSorted(locations),
    block_names: uniqueSorted(blockNames),
    scheme_names: uniqueSorted(schemeNames),
    sub_divisions: uniqueSorted(subDivisions),
  };
}

const fieldOptionsCache = new Map<string, { at: number; data: WorkOrderFieldOptions }>();
const FIELD_OPTIONS_CACHE_TTL_MS = 5 * 60 * 1000;

export async function getInstitutionWorkOrderFieldOptions(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
): Promise<WorkOrderFieldOptions> {
  const cacheKey = `${tableName}::${institutionId}`;
  const cached = fieldOptionsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < FIELD_OPTIONS_CACHE_TTL_MS) {
    return cached.data;
  }

  const records = await queryAllByInstitution(docClient, tableName, institutionId);
  const data = buildWorkOrderFieldOptions(records);
  fieldOptionsCache.set(cacheKey, { at: Date.now(), data });
  return data;
}
