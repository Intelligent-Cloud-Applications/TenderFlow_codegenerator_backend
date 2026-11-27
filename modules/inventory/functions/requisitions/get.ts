import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import {
  buildCreatedAtFilter,
  buildOperationLocationFilter,
  formatOffsetListResponse,
  HEADERS_JSON,
  itemMatchesCaseInsensitiveSearch,
  matchesOperationLocation,
  mergeFilterExpressions,
  parseListQuery,
  parseOptionalSingleLoc,
  readOperationLocation,
  scanTable,
  type ExtraFilter,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { enrichRequisitionDetail } from '../../../shared/requisition-detail';
import { resolveRequisitionKeys } from './params';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_REQUISITION_TABLE
  : process.env.BETA_STOCK_REQUISITION_TABLE;

const WORK_ORDERS_TABLE = process.env.STAGE === 'prod'
  ? process.env.WORK_ORDERS_TABLE
  : process.env.BETA_WORK_ORDERS_TABLE;

const SEARCH_FIELDS = [
  'requisition_id',
  'requisition_number',
  'requisition_no',
  'status',
  'linked_work_order',
  'group_name',
  'requesting_location',
  'site_name',
];

function readQueryFilter(
  q: Record<string, string | undefined>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = q[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function isDraftRequisition(item: Record<string, unknown>): boolean {
  return String(item.status ?? '').toLowerCase().includes('draft');
}

function requisitionSortTs(item: Record<string, unknown>): number {
  const created = Date.parse(String(item.created_at ?? ''));
  if (Number.isFinite(created)) return created;
  const reqDate = Date.parse(String(item.requisition_date ?? item.requisitionDate ?? ''));
  if (Number.isFinite(reqDate)) return reqDate;
  return 0;
}

function requisitionDateTs(item: Record<string, unknown>): number {
  const reqDate = Date.parse(String(item.requisition_date ?? item.requisitionDate ?? ''));
  if (Number.isFinite(reqDate)) return reqDate;
  return requisitionSortTs(item);
}

function requisitionSeq(item: Record<string, unknown>): number {
  for (const field of ['requisition_id', 'requisition_number', 'requisition_no']) {
    const parsed = String(item[field] ?? '').trim().match(/^REQ\/(\d{4})\/(\d+)$/i);
    if (parsed) return parseInt(parsed[2], 10) || 0;
  }
  return 0;
}

function compareRequisitions(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): number {
  const dateDiff = requisitionDateTs(b) - requisitionDateTs(a);
  if (dateDiff !== 0) return dateDiff;

  const seqDiff = requisitionSeq(b) - requisitionSeq(a);
  if (seqDiff !== 0) return seqDiff;

  return requisitionSortTs(b) - requisitionSortTs(a);
}

function normalizeStatusFilter(status?: string): string | undefined {
  const raw = String(status ?? '').toLowerCase().replace(/_/g, ' ').trim();
  if (!raw || raw === 'all') return undefined;
  if (raw === 'pending') return 'pending';
  if (raw === 'verified') return 'verified';
  if (raw === 'issued') return 'issued';
  if (raw === 'partially issued' || raw === 'partially_issued') return 'partially_issued';
  // Legacy: treat loose "verified/issued" wording as verified for general list filters
  if (raw.includes('verified')) return 'verified';
  if (raw.includes('pending')) return 'pending';
  return raw.replace(/\s+/g, '_');
}

function normalizeItemStatus(item: Record<string, unknown>): string {
  return String(item.status ?? 'pending').toLowerCase().replace(/_/g, ' ').trim();
}

function isVerificationQueueStatus(item: Record<string, unknown>): boolean {
  const raw = normalizeItemStatus(item);
  return raw === 'pending' || raw === 'verified';
}

function matchesStatusFilter(
  item: Record<string, unknown>,
  statusFilter?: string,
  options?: { exact?: boolean },
): boolean {
  if (!statusFilter) return true;
  const raw = normalizeItemStatus(item);
  const exact = Boolean(options?.exact);

  if (exact) {
    if (statusFilter === 'pending') return raw === 'pending';
    if (statusFilter === 'verified') return raw === 'verified';
    if (statusFilter === 'partially_issued') return raw === 'partially issued';
    if (statusFilter === 'issued') return raw === 'issued';
    return raw === statusFilter.replace(/_/g, ' ');
  }

  if (statusFilter === 'verified') return raw.includes('verified') || raw.includes('issued');
  if (statusFilter === 'pending') {
    return !raw.includes('verified') && !raw.includes('issued');
  }
  if (statusFilter === 'partially_issued') return raw === 'partially issued';
  if (statusFilter === 'issued') return raw === 'issued';
  return raw.includes(statusFilter.replace(/_/g, ' '));
}

/** Issue progress: `not_issued` covers pending and verified requisitions. */
function matchesIssueStatus(item: Record<string, unknown>, issueStatus?: string): boolean {
  if (!issueStatus || issueStatus === 'all') return true;
  const raw = normalizeItemStatus(item);
  if (issueStatus === 'issued') return raw === 'issued';
  if (issueStatus === 'partially_issued') return raw === 'partially issued';
  if (issueStatus === 'not_issued') return raw !== 'issued' && raw !== 'partially issued';
  return true;
}

/** Totals over every matching requisition, not only the returned page. */
function buildRequisitionStats(rows: Record<string, unknown>[]) {
  let verified = 0;
  let totalQty = 0;
  let totalAmount = 0;

  for (const row of rows) {
    if (matchesStatusFilter(row, 'verified')) verified += 1;
    const lines = Array.isArray(row.items) ? (row.items as Record<string, unknown>[]) : [];
    for (const line of lines) {
      totalQty += Number(line.req_qty) || 0;
      totalAmount += Number(line.amount) || 0;
    }
  }

  return {
    total: rows.length,
    pending: rows.length - verified,
    verified,
    totalQty: Number(totalQty.toFixed(2)),
    totalAmount: Number(totalAmount.toFixed(2)),
  };
}

/** Requisitions do not store a department, so it comes from the linked work order. */
async function workOrderNumbersInDepartment(
  institutionId: string,
  department: string,
): Promise<Set<string>> {
  const wanted = department.toLowerCase();
  const numbers = new Set<string>();
  let key: Record<string, unknown> | undefined;

  do {
    const page = await docClient.send(
      new QueryCommand({
        TableName: WORK_ORDERS_TABLE!,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId },
        ExclusiveStartKey: key,
      }),
    );
    for (const row of (page.Items ?? []) as Record<string, unknown>[]) {
      const name = String(row.department_name ?? row.dept_name ?? '').trim().toLowerCase();
      if (name === wanted) numbers.add(String(row.work_order_number ?? '').trim());
    }
    key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);

  numbers.delete('');
  return numbers;
}

async function queryAllByInstitution(
  institutionId: string,
  extra?: ExtraFilter,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let key: Record<string, unknown> | undefined;

  do {
    const base: ConstructorParameters<typeof QueryCommand>[0] = {
      TableName: TABLE_NAME!,
      KeyConditionExpression: 'institutionId = :i',
      ExpressionAttributeValues: {
        ':i': institutionId,
        ...extra?.ExpressionAttributeValues,
      },
      ExclusiveStartKey: key,
    };
    if (extra?.FilterExpression) {
      base.FilterExpression = extra.FilterExpression;
      if (extra.ExpressionAttributeNames && Object.keys(extra.ExpressionAttributeNames).length > 0) {
        base.ExpressionAttributeNames = extra.ExpressionAttributeNames;
      }
    }

    const page = await docClient.send(new QueryCommand(base));
    items.push(...((page.Items ?? []) as Record<string, unknown>[]));
    key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);

  return items;
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const locParsed = parseOptionalSingleLoc(event);
    if (!locParsed.ok) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: locParsed.error }),
      };
    }
    const { loc } = locParsed;

    const { institutionId, requisitionId } = resolveRequisitionKeys(event);

    if (institutionId && requisitionId) {
      const result = await docClient.send(
        new GetCommand({
          TableName: TABLE_NAME!,
          Key: {
            institutionId,
            requisition_id: requisitionId,
          },
        }),
      );

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Requisition not found' }),
        };
      }

      const itemLoc = readOperationLocation(result.Item as Record<string, unknown>);
      if (loc && itemLoc !== loc) {
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Requisition not found' }),
        };
      }

      const item = result.Item as Record<string, unknown>;

      const body = await enrichRequisitionDetail(docClient, institutionId, item);

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify(body),
      };
    }

    const list = parseListQuery(event);
    const q = event.queryStringParameters ?? {};
    const forNumbering = q.numbering === '1' || q.numbering === 'true';
    const locFilter = forNumbering ? undefined : (loc ? buildOperationLocationFilter(loc) : undefined);
    const workOrderFilter = readQueryFilter(q, 'workOrder', 'linkedWorkOrder', 'linked_work_order');
    const groupFilter = readQueryFilter(q, 'groupName', 'group', 'group_name');
    const divisionFilter = readQueryFilter(q, 'division');
    const departmentFilter = readQueryFilter(q, 'department');
    const subWorkOrderFilter = readQueryFilter(q, 'groupWorkOrderNo', 'group_work_order_no');
    const issueStatusFilter = readQueryFilter(q, 'issueStatus', 'issue_status');
    const statusFilter = normalizeStatusFilter(readQueryFilter(q, 'status'));
    const purpose = String(readQueryFilter(q, 'purpose') ?? '').toLowerCase().trim();
    const verificationQueue = purpose === 'verification';

    if (institutionId) {
      const dateFilter = buildCreatedAtFilter(list.fromDate, list.toDate, 'requisition_date');
      const allItems = await queryAllByInstitution(
        institutionId,
        mergeFilterExpressions(locFilter, dateFilter),
      );

      const departmentWorkOrders = departmentFilter
        ? await workOrderNumbersInDepartment(institutionId, departmentFilter)
        : undefined;

      const matching = allItems
        .filter((item) => {
          if (!forNumbering && !matchesOperationLocation(item, loc)) return false;
          if (!forNumbering && isDraftRequisition(item)) return false;
          if (verificationQueue && !isVerificationQueueStatus(item)) return false;
          if (workOrderFilter && String(item.linked_work_order ?? '').trim() !== workOrderFilter) {
            return false;
          }
          if (
            departmentWorkOrders
            && !departmentWorkOrders.has(String(item.linked_work_order ?? '').trim())
          ) {
            return false;
          }
          if (groupFilter && String(item.group_name ?? '').trim() !== groupFilter) {
            return false;
          }
          if (subWorkOrderFilter && String(item.group_work_order_no ?? '').trim() !== subWorkOrderFilter) {
            return false;
          }
          if (
            divisionFilter
            && String(item.division ?? '').trim().toLowerCase() !== divisionFilter.toLowerCase()
          ) {
            return false;
          }
          if (
            list.search
            && !itemMatchesCaseInsensitiveSearch(item, list.search, SEARCH_FIELDS)
          ) {
            return false;
          }
          return true;
        });

      // Stats ignore the status filter, so every status count stays available.
      const stats = buildRequisitionStats(matching);
      const scoped = matching
        .filter((item) => matchesStatusFilter(item, statusFilter, { exact: verificationQueue }))
        .filter((item) => matchesIssueStatus(item, issueStatusFilter))
        .sort(compareRequisitions);

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: formatOffsetListResponse(scoped, list, undefined, { stats }),
      };
    }

    const result = await scanTable(docClient, TABLE_NAME!, list, {
      dateAttribute: 'requisition_date',
      searchFields: SEARCH_FIELDS,
      extra: locFilter,
    });

    const items = (result.Items ?? [])
      .filter((item) => !isDraftRequisition(item))
      .sort(compareRequisitions);

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatOffsetListResponse(items, list),
    };
  } catch (error) {
    return handleApiError(error, event, 'requisitions/get');
  }
};
