/**
 * Challan Records page: `GET /stock-issues/{institutionId}?view=records`.
 * Filters, sorts and totals every published challan, then returns one page.
 * Status, site and search rules match what the page shows.
 */
import { BatchGetCommand, QueryCommand, type QueryCommandInput } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import {
  formatOffsetListResponse,
  type ExtraFilter,
  type ParsedListQuery,
} from '../../../shared/list-params';

type Row = Record<string, unknown>;

const isProd = process.env.STAGE === 'prod';
const WORK_ORDERS_TABLE = isProd ? process.env.WORK_ORDERS_TABLE : process.env.BETA_WORK_ORDERS_TABLE;
const REQUISITION_TABLE = isProd
  ? process.env.STOCK_REQUISITION_TABLE
  : process.env.BETA_STOCK_REQUISITION_TABLE;
const CLUSTERS_TABLE = isProd ? process.env.CLUSTERS_TABLE : process.env.BETA_CLUSTERS_TABLE;

const text = (...values: unknown[]): string => {
  const found = values.find((value) => value !== undefined && value !== null && value !== '');
  return found === undefined ? '' : String(found).trim();
};
const toNumber = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const materialsOf = (row: Row): Row[] => (Array.isArray(row.materials) ? (row.materials as Row[]) : []);

async function queryAll(input: QueryCommandInput): Promise<Row[]> {
  const items: Row[] = [];
  let key: Row | undefined;
  do {
    const page = await inventoryDocClient.send(new QueryCommand({ ...input, ExclusiveStartKey: key }));
    items.push(...((page.Items ?? []) as Row[]));
    key = page.LastEvaluatedKey as Row | undefined;
  } while (key);
  return items;
}

function byInstitution(table: string, institutionId: string, extra?: ExtraFilter): QueryCommandInput {
  return {
    TableName: table,
    KeyConditionExpression: 'institutionId = :i',
    ExpressionAttributeValues: { ':i': institutionId, ...extra?.ExpressionAttributeValues },
    ...(extra?.FilterExpression ? { FilterExpression: extra.FilterExpression } : {}),
    ...(extra?.ExpressionAttributeNames && Object.keys(extra.ExpressionAttributeNames).length > 0
      ? { ExpressionAttributeNames: extra.ExpressionAttributeNames }
      : {}),
  };
}

export function isDraft(row: Row): boolean {
  if (row.is_draft === true || row.isDraft === true) return true;
  return text(row.status).toLowerCase().includes('draft');
}

function normalizeStatus(status: unknown): string {
  const raw = text(status).toLowerCase();
  if (raw === 'issued') return 'issued';
  if (raw === 'cancelled' || raw === 'canceled') return 'cancelled';
  if (raw === 'partially_issued' || raw === 'partially issued') return 'partially_issued';
  return 'pending';
}

/** Requested quantities on the lines decide the status; otherwise the stored one is kept. */
function deriveStatus(materials: Row[], fallback: string): string {
  let hasRequestedQty = false;
  for (const material of materials) {
    const issued = toNumber(material.qty_issued ?? material.qty ?? 0);
    const requested = toNumber(material.req_qty ?? material.requested_qty ?? material.required_qty);
    if (requested > 0) {
      hasRequestedQty = true;
      if (issued < requested) return 'partially_issued';
    }
  }
  return hasRequestedQty ? 'issued' : fallback;
}

export function challanStatus(row: Row): string {
  const stored = normalizeStatus(row.status);
  const materials = materialsOf(row);
  const first = stored === 'cancelled' ? stored : deriveStatus(materials, stored);
  return deriveStatus(materials, first);
}

function issueType(row: Row, requisitionNo: string, workOrderNumber: string): string {
  const explicit = text(row.issue_type, row.issueType).toLowerCase().replace(/[\s-]+/g, '_');
  if (['work_order', 'workorder', 'wo'].includes(explicit)) return 'work_order';
  if (explicit === 'requisition' || explicit === 'req') return 'requisition';
  if (explicit === 'manual') return 'manual';
  if (requisitionNo && requisitionNo !== '-') return 'requisition';
  return workOrderNumber && workOrderNumber !== '-' ? 'work_order' : 'manual';
}

type Cluster = { id: string; name: string; village: string; workOrderNumber: string };

const clusterLabel = (cluster: Cluster | undefined, fallback = ''): string =>
  (cluster?.village || cluster?.name || fallback).trim();

function villageLabel(clusterId: string, clusterName: string, clusters: Cluster[]): string {
  const key = clusterName.toLowerCase();
  const match = clusters.find((cluster) => {
    if (clusterId && cluster.id === clusterId) return true;
    if (!key) return false;
    return clusterLabel(cluster).toLowerCase() === key || cluster.name.toLowerCase() === key;
  });
  return clusterLabel(match, clusterName);
}

function siteLabel(siteName: string, clusterName: string, workOrder: string, clusters: Cluster[]): string {
  const siteKey = siteName.toLowerCase();
  const clusterKey = clusterName.toLowerCase();
  const match = clusters.find((cluster) => {
    const name = cluster.name.toLowerCase();
    const village = cluster.village.toLowerCase();
    const nameMatches = (clusterKey && (name === clusterKey || village === clusterKey))
      || (siteKey && siteKey !== '-' && (name === siteKey || village === siteKey));
    if (!nameMatches) return false;
    return !workOrder || !cluster.workOrderNumber || cluster.workOrderNumber === workOrder;
  });
  if (match?.village) return match.village;
  if (clusterKey && siteKey === clusterKey) return '-';
  return siteName || '-';
}

/** `yyyy-mm-dd` from ISO, `dd/mm/yyyy` or any parsable date. */
function dateKey(value: unknown): string {
  const raw = text(value);
  if (!raw) return '';
  const iso = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const dmy = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString().slice(0, 10);
}

const filterLabel = (value: unknown): string => {
  const label = text(value).toUpperCase();
  return label === '-' ? '' : label;
};

function describe(item: Row, workOrders: Map<string, Row>, clusters: Cluster[]) {
  const challanNo = text(item.challan_id, item.issue_id, item.challanNo);
  const workOrderNumber = text(item.work_order_number, item.workOrder, item.work_order_id);
  const workOrder = workOrders.get(workOrderNumber);
  const requisitionNo = text(
    item.requisition_no, item.requisitionNo, item.requisition_number, item.requisition_id,
  );
  const clusterId = text(item.cluster_id, item.clusterId);
  const clusterName = text(item.cluster_name, item.clusterName);
  const siteName = text(item.site_name, item.siteName) || '-';
  const village = villageLabel(clusterId, clusterName, clusters);
  const materials = materialsOf(item);
  const amount = materials.reduce((sum, material) => {
    const qty = toNumber(material.qty_issued ?? material.qty ?? 0);
    const stored = Number(material.amount);
    return sum + (Number.isFinite(stored) ? stored : qty * toNumber(material.rate));
  }, 0);
  const date = text(item.issue_date, item.date, item.created_at, item.wo_date, item.updated_at);

  return {
    item,
    challanNo,
    requisitionNo,
    amount,
    status: challanStatus(item),
    issueType: issueType(item, requisitionNo, workOrderNumber),
    purpose: text(item.purpose),
    date: dateKey(date),
    createdAt: Date.parse(text(item.created_at, item.updated_at, item.issue_date)) || 0,
    sequence: Number(challanNo.match(/(\d+)\s*$/)?.[1] ?? 0),
    parts: {
      department: filterLabel(workOrder?.department_name ?? workOrder?.dept_name),
      division: filterLabel(workOrder?.division ?? workOrder?.division_name),
      workOrder: workOrderNumber === '-' ? '' : workOrderNumber,
      site: filterLabel(village || siteLabel(siteName, clusterName, workOrderNumber, clusters)),
      subContractor: filterLabel(item.group_name ?? item.groupName),
    },
    searchText: [
      challanNo, workOrderNumber, siteName, village, requisitionNo, text(item.purpose),
      text(item.authorised_by, item.authorisedBy, item.authorized_by),
    ].join('\n').toLowerCase(),
  };
}

type Described = ReturnType<typeof describe>;

async function loadWorkOrders(institutionId: string): Promise<Map<string, Row>> {
  const rows = await queryAll(byInstitution(WORK_ORDERS_TABLE!, institutionId));
  return new Map(rows.map((row) => [text(row.work_order_number), row]));
}

/** Cluster names only decorate the list, so a failed read must not break it. */
async function loadClusters(institutionId: string): Promise<Cluster[]> {
  if (!CLUSTERS_TABLE) return [];
  try {
    const rows = await queryAll(byInstitution(CLUSTERS_TABLE, institutionId));
    return rows
      .filter((row) => text(row.cluster_id).startsWith('CL_'))
      .map((row) => ({
        id: text(row.cluster_id),
        name: text(row.name),
        village: text(row.village),
        workOrderNumber: text(row.work_order_number),
      }));
  } catch (error) {
    console.error('[issues/records] cluster read failed', error);
    return [];
  }
}

/** Requisition details for the returned rows only. */
async function loadRequisitions(institutionId: string, ids: string[]): Promise<Map<string, Row>> {
  const found = new Map<string, Row>();
  const wanted = [...new Set(ids.filter((id) => id && id !== '-'))];
  for (let start = 0; start < wanted.length; start += 100) {
    let keys: Row[] | undefined = wanted
      .slice(start, start + 100)
      .map((id) => ({ institutionId, requisition_id: id }));
    for (let attempt = 0; keys?.length && attempt < 5; attempt += 1) {
      const result = await inventoryDocClient.send(
        new BatchGetCommand({ RequestItems: { [REQUISITION_TABLE!]: { Keys: keys } } }),
      );
      for (const row of (result.Responses?.[REQUISITION_TABLE!] ?? []) as Row[]) {
        found.set(text(row.requisition_id), row);
      }
      keys = result.UnprocessedKeys?.[REQUISITION_TABLE!]?.Keys as Row[] | undefined;
    }
  }
  return found;
}

function matches(row: Described, query: Record<string, string | undefined>, list: ParsedListQuery): boolean {
  const wanted = (key: string) => text(query[key]);
  for (const key of ['department', 'division', 'site', 'subContractor'] as const) {
    const value = wanted(key).toUpperCase();
    if (value && row.parts[key] !== value) return false;
  }
  if (wanted('workOrder') && row.parts.workOrder !== wanted('workOrder')) return false;
  if (wanted('issueType') && row.issueType !== wanted('issueType')) return false;
  if (wanted('purpose') && row.purpose !== wanted('purpose')) return false;
  if (wanted('challanNo') && row.challanNo.toLowerCase() !== wanted('challanNo').toLowerCase()) return false;
  if (list.fromDate && (!row.date || row.date < dateKey(list.fromDate))) return false;
  if (list.toDate && (!row.date || row.date > dateKey(list.toDate))) return false;
  if (list.search && !row.searchText.includes(list.search.toLowerCase())) return false;
  return true;
}

export async function buildChallanRecordsResponse(options: {
  issueTable: string;
  institutionId: string;
  query: Record<string, string | undefined>;
  list: ParsedListQuery;
  locationFilter?: ExtraFilter;
}): Promise<string> {
  const { issueTable, institutionId, query, list, locationFilter } = options;
  const [issues, workOrders, clusters] = await Promise.all([
    queryAll(byInstitution(issueTable, institutionId, locationFilter)),
    loadWorkOrders(institutionId),
    loadClusters(institutionId),
  ]);

  const published = issues
    .filter((item) => !isDraft(item))
    .map((item) => describe(item, workOrders, clusters))
    .filter((row) => row.challanNo);

  // Card totals ignore the status filter, so every status count stays available.
  const matching = published.filter((row) => matches(row, query, list));
  const stats = {
    total: matching.length,
    issued: matching.filter((row) => row.status === 'issued').length,
    partiallyIssued: matching.filter((row) => row.status === 'partially_issued').length,
    totalAmount: Number(matching.reduce((sum, row) => sum + row.amount, 0).toFixed(2)),
  };

  const status = text(query.status).toLowerCase();
  const scoped = matching
    .filter((row) => !status || status === 'all' || row.status === status)
    .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt || b.sequence - a.sequence);

  // Dropdown values cover all challans, so they do not shrink as pages load.
  const combos = new Map(published.map((row) => [JSON.stringify(row.parts), row.parts]));
  const purposes = [...new Set(
    published.filter((row) => row.issueType === 'manual' && row.purpose).map((row) => row.purpose),
  )];

  const body = JSON.parse(formatOffsetListResponse(scoped, list, undefined, { stats })) as {
    items: Described[];
  };
  const requisitions = await loadRequisitions(
    institutionId,
    body.items.map((row) => row.requisitionNo),
  );

  return JSON.stringify({
    ...body,
    items: body.items.map(({ item, requisitionNo }) => {
      const workOrder = workOrders.get(text(item.work_order_number, item.workOrder, item.work_order_id));
      const requisition = requisitions.get(requisitionNo);
      return {
        ...item,
        work_order_info: workOrder && {
          department_name: text(workOrder.department_name, workOrder.dept_name),
          division: text(workOrder.division, workOrder.division_name),
          location: text(workOrder.location),
          wo_date: text(workOrder.wo_date),
          scheme_name: text(workOrder.scheme_name),
          project_name: text(workOrder.project_name),
        },
        requisition_info: requisition && {
          requisition_date: text(requisition.requisition_date),
          created_by: text(requisition.created_by),
          verified_by: text(requisition.verified_by),
          verified_at: text(requisition.verified_at),
        },
      };
    }),
    ...(list.offset ? {} : { facets: { combos: [...combos.values()], purposes } }),
  });
}
