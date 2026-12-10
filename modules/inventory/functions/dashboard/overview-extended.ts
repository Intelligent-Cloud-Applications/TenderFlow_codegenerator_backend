import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { stageLabelKey } from '../../../shared/stage-labels';
import {
  isPendingNotVerifiedStatus,
  isVerifiedWorkOrderStatus,
  normalizeStatusKey,
  resolveCompletionBucket,
  toStringValue,
} from './overview-shared';

type Row = Record<string, unknown>;

const RECENT_ACTIVITY_LIMIT = 15;

export const STOCK_ISSUE_TABLE = process.env.STAGE === 'prod'
  ? process.env.STOCK_ISSUE_TABLE
  : process.env.BETA_STOCK_ISSUE_TABLE;

const ACTIONS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

function statusKeyOf(row: Row): string {
  if (row.is_draft === true || row.isDraft === true) return 'draft';
  return normalizeStatusKey(row.status);
}

function countStatuses(rows: Row[], buckets: Record<string, string[]>) {
  const counts: Record<string, number> = { total: rows.length };
  for (const name of Object.keys(buckets)) counts[name] = 0;
  for (const row of rows) {
    const key = statusKeyOf(row);
    for (const [name, keys] of Object.entries(buckets)) {
      if (keys.includes(key)) counts[name] += 1;
    }
  }
  return counts;
}

export function summarizePurchaseOrders(rows: Row[]) {
  return countStatuses(rows, {
    pending: ['', 'pending', 'draft', 'submitted'],
    verified: ['approved', 'verified', 'completed'],
  });
}

export function summarizeRequisitions(rows: Row[]) {
  return countStatuses(rows, {
    notVerified: ['', 'pending', 'draft'],
    // A verified requisition moves on to an issue status once a challan is raised.
    verified: ['verified', 'approved', 'issued', 'partiallyissued'],
  });
}

export function summarizeChallans(rows: Row[]) {
  return countStatuses(rows, {
    partiallyIssued: ['partiallyissued'],
    issued: ['issued'],
  });
}

export function summarizeReturns(rows: Row[]) {
  return countStatuses(rows, {
    pending: ['', 'pending', 'draft'],
    completed: ['completed', 'returned'],
  });
}

export function summarizeWorkOrders(
  rows: Array<{ status: string; department_name: string; division: string; sub_division: string }>,
) {
  const counts = {
    total: rows.length,
    pendingVerification: 0,
    verified: 0,
    completed: 0,
    notStarted: 0,
    inProgress: 0,
  };
  const departments = new Map<string, {
    name: string;
    count: number;
    divisions: Map<string, { name: string; count: number }>;
  }>();
  const divisionKeys = new Set<string>();
  const subDivisionKeys = new Set<string>();

  for (const wo of rows) {
    if (isPendingNotVerifiedStatus(wo.status)) counts.pendingVerification += 1;
    if (isVerifiedWorkOrderStatus(wo.status)) counts.verified += 1;
    const bucket = resolveCompletionBucket(wo.status);
    if (bucket) counts[bucket] += 1;

    const departmentName = wo.department_name || 'N/A';
    const divisionName = wo.division || 'N/A';
    const departmentKey = stageLabelKey(departmentName);
    const divisionKey = stageLabelKey(divisionName);

    let department = departments.get(departmentKey);
    if (!department) {
      department = { name: departmentName, count: 0, divisions: new Map() };
      departments.set(departmentKey, department);
    }
    department.count += 1;

    const division = department.divisions.get(divisionKey) ?? { name: divisionName, count: 0 };
    division.count += 1;
    department.divisions.set(divisionKey, division);

    if (divisionName !== 'N/A') {
      const scopedDivisionKey = `${departmentKey}|${divisionKey}`;
      divisionKeys.add(scopedDivisionKey);
      if (wo.sub_division) {
        subDivisionKeys.add(`${scopedDivisionKey}|${stageLabelKey(wo.sub_division)}`);
      }
    }
  }

  const byCountThenName = (a: { name: string; count: number }, b: { name: string; count: number }) =>
    b.count - a.count || a.name.localeCompare(b.name);

  return {
    counts,
    totalDepartments: Array.from(departments.keys()).filter((key) => key !== 'n/a').length,
    totalDivisions: divisionKeys.size,
    totalSubDivisions: subDivisionKeys.size,
    departmentBreakdown: Array.from(departments.values())
      .map((department) => ({
        name: department.name,
        count: department.count,
        divisions: Array.from(department.divisions.values()).sort(byCountThenName),
      }))
      .sort(byCountThenName),
  };
}

/** Latest audit-log entries. The table has no date index, so read the institution partition and sort. */
export async function loadRecentActivity(institutionId: string) {
  const rows: Row[] = [];
  let key: Record<string, unknown> | undefined;
  do {
    const page = await inventoryDocClient.send(
      new QueryCommand({
        TableName: ACTIONS_TABLE!,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId },
        // action_details can hold whole documents; fetch only what the feed shows.
        ProjectionExpression: '#id, #type, #details, #created, #by, #byCamel, #wo, #woId, #ad.#by, #ad.#byCamel',
        ExpressionAttributeNames: {
          '#id': 'action_id',
          '#type': 'action_type',
          '#details': 'details',
          '#created': 'created_at',
          '#by': 'action_by',
          '#byCamel': 'actionBy',
          '#wo': 'work_order_number',
          '#woId': 'work_order_id',
          '#ad': 'action_details',
        },
        ExclusiveStartKey: key,
      }),
    );
    rows.push(...((page.Items ?? []) as Row[]));
    key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);

  rows.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));

  const seen = new Set<string>();
  const activity: Array<Record<string, string>> = [];
  for (const row of rows) {
    const nested = row.action_details && typeof row.action_details === 'object'
      ? (row.action_details as Row)
      : {};
    const entry = {
      action_id: toStringValue(row.action_id),
      action_type: toStringValue(row.action_type),
      details: typeof row.details === 'string' ? row.details.trim() : '',
      created_at: toStringValue(row.created_at),
      action_by: [row.action_by, row.actionBy, nested.action_by, nested.actionBy]
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .find(Boolean) ?? '',
      work_order_number: toStringValue(row.work_order_number ?? row.work_order_id),
    };
    // Multi-line issues and returns write one identical entry per item.
    const duplicateKey = [
      entry.action_type,
      entry.details,
      entry.action_by,
      entry.created_at.slice(0, 16),
    ].join('|');
    if (seen.has(duplicateKey)) continue;
    seen.add(duplicateKey);
    activity.push(entry);
    if (activity.length === RECENT_ACTIVITY_LIMIT) break;
  }
  return activity;
}
