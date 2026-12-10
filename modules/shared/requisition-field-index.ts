import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { pickCoalesced } from './field-schema';
import { queryAllByInstitution } from './institution-query';
import { buildWorkOrderFieldOptions } from './work-order-field-index';

export type RequisitionFieldOptions = {
  site_names: string[];
  group_names: string[];
  group_work_order_nos: string[];
  supervisor_names: string[];
  project_manager_names: string[];
  block_names: string[];
  scheme_names: string[];
};

function readTrimmed(record: Record<string, unknown>, snakeKey: string): string {
  return String(pickCoalesced(record, snakeKey) ?? '').trim();
}

function readSiteName(record: Record<string, unknown>): string {
  return readTrimmed(record, 'site_name')
    || readTrimmed(record, 'requesting_location')
    || readTrimmed(record, 'location');
}

function uniqueSorted(values: Iterable<string>): string[] {
  return Array.from(new Set(Array.from(values).filter(Boolean))).sort((a, b) => a.localeCompare(b));
}

export function buildRequisitionFieldOptions(
  requisitions: Record<string, unknown>[],
  stockIssues: Record<string, unknown>[],
  workOrders: Record<string, unknown>[],
): RequisitionFieldOptions {
  const siteNames = new Set<string>();
  const groupNames = new Set<string>();
  const groupWorkOrderNos = new Set<string>();
  const supervisorNames = new Set<string>();
  const projectManagerNames = new Set<string>();
  const blockNames = new Set<string>();
  const schemeNames = new Set<string>();

  const collect = (record: Record<string, unknown>) => {
    const site = readSiteName(record);
    if (site) siteNames.add(site);

    const group = readTrimmed(record, 'group_name');
    if (group) groupNames.add(group);

    const supervisor = readTrimmed(record, 'supervisor_name');
    if (supervisor) supervisorNames.add(supervisor);

    const pm = readTrimmed(record, 'project_manager_name');
    if (pm) projectManagerNames.add(pm);

    const block = readTrimmed(record, 'block_name');
    if (block) blockNames.add(block);

    const scheme = readTrimmed(record, 'scheme_name');
    if (scheme) schemeNames.add(scheme);
  };

  for (const record of requisitions) {
    collect(record);
    const groupWorkOrderNo = readTrimmed(record, 'group_work_order_no');
    if (groupWorkOrderNo) groupWorkOrderNos.add(groupWorkOrderNo);
  }
  for (const record of stockIssues) collect(record);

  const woOptions = buildWorkOrderFieldOptions(workOrders);
  for (const location of woOptions.locations) siteNames.add(location);
  for (const block of woOptions.block_names) blockNames.add(block);
  for (const scheme of woOptions.scheme_names) schemeNames.add(scheme);

  for (const wo of workOrders) {
    collect(wo);
  }

  return {
    site_names: uniqueSorted(siteNames),
    group_names: uniqueSorted(groupNames),
    group_work_order_nos: uniqueSorted(groupWorkOrderNos),
    supervisor_names: uniqueSorted(supervisorNames),
    project_manager_names: uniqueSorted(projectManagerNames),
    block_names: uniqueSorted(blockNames),
    scheme_names: uniqueSorted(schemeNames),
  };
}

const fieldOptionsCache = new Map<string, { at: number; data: RequisitionFieldOptions }>();
const FIELD_OPTIONS_CACHE_TTL_MS = 5 * 60 * 1000;

export async function getInstitutionRequisitionFieldOptions(
  docClient: DynamoDBDocumentClient,
  requisitionTable: string,
  stockIssueTable: string,
  workOrdersTable: string,
  institutionId: string,
): Promise<RequisitionFieldOptions> {
  const cacheKey = `${requisitionTable}::${stockIssueTable}::${workOrdersTable}::${institutionId}`;
  const cached = fieldOptionsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < FIELD_OPTIONS_CACHE_TTL_MS) {
    return cached.data;
  }

  const [requisitions, stockIssues, workOrders] = await Promise.all([
    queryAllByInstitution(docClient, requisitionTable, institutionId),
    queryAllByInstitution(docClient, stockIssueTable, institutionId),
    queryAllByInstitution(docClient, workOrdersTable, institutionId),
  ]);

  const data = buildRequisitionFieldOptions(requisitions, stockIssues, workOrders);
  fieldOptionsCache.set(cacheKey, { at: Date.now(), data });
  return data;
}
