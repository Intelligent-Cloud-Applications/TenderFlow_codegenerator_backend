import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import {
  encodeNextToken,
  formatOffsetListResponse,
  HEADERS_JSON,
  matchesOperationLocation,
  parseListQuery,
  parseOptionalSingleLoc,
} from '../../../shared/list-params';
import {
  buildSiteReconciliationReport,
  buildWorkOrderReconciliationSummaries,
  matchReconciliationWorkOrders,
  type ReconciliationRecords,
  type WorkOrderMeta,
  matchesCluster,
  listGroupFiltersForWorkOrderSite,
  listSitesForWorkOrder,
  listWorkOrdersFromRecords,
  loadBoqLookupForWorkOrders,
  materialReconciliationTableNames,
  queryAllByInstitution,
  type SiteReconciliationItemRow,
} from '../../../shared/material-reconciliation-report';

const docClient = inventoryDocClient;
const DEFAULT_REPORT_LIMIT = 30;

function parseReportLimit(event: APIGatewayProxyEvent): number {
  const raw = event.queryStringParameters?.limit;
  if (!raw) return DEFAULT_REPORT_LIMIT;
  const parsed = parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_REPORT_LIMIT;
  return Math.min(parsed, 100);
}

function summarizeSiteItems(items: SiteReconciliationItemRow[]) {
  return items.reduce(
    (acc, row) => {
      acc.total_req += row.total_req;
      acc.already_issued += row.total_issue_qty;
      acc.total_return += row.total_return;
      acc.balance_qty += row.balance_qty;
      acc.total_amount += row.total_amount;
      acc.balance_amount += (Number(row.balance_qty) || 0) * (Number(row.unit_rate) || 0);
      acc.return_amount += (Number(row.total_return) || 0) * (Number(row.unit_rate) || 0);
      return acc;
    },
    { total_req: 0, already_issued: 0, total_return: 0, balance_qty: 0, total_amount: 0, balance_amount: 0, return_amount: 0 },
  );
}

function emptyReportBody(input: {
  limit: number;
  requiresWorkOrder: boolean;
  requiresSite: boolean;
  workOrders: string[];
  sites: string[];
  groupNames?: string[];
  groupWorkOrderNos?: string[];
  loc?: string;
  workOrder?: string;
  groupName?: string;
  groupWorkOrderNo?: string;
}) {
  return {
    items: [],
    requisitions: [],
    challans: [],
    returns: [],
    meta: null,
    count: 0,
    limit: input.limit,
    total: 0,
    hasMore: false,
    requires_work_order: input.requiresWorkOrder,
    requires_site: input.requiresSite,
    summary: { total_req: 0, already_issued: 0, total_return: 0, balance_qty: 0, total_amount: 0, balance_amount: 0, return_amount: 0 },
    filter_options: {
      work_orders: input.workOrders,
      sites: input.sites,
      group_names: input.groupNames ?? [],
      group_work_order_nos: input.groupWorkOrderNos ?? [],
    },
    filters: {
      ...(input.workOrder ? { work_order: input.workOrder } : {}),
      ...(input.groupName ? { group_name: input.groupName } : {}),
      ...(input.groupWorkOrderNo ? { group_work_order_no: input.groupWorkOrderNo } : {}),
      ...(input.loc ? { loc: input.loc } : {}),
    },
  };
}

/** The "by work order" screen: card totals and the paged list are separate requests. */
async function workOrderOverview(
  view: 'stats' | 'work-orders',
  institutionId: string,
  records: ReconciliationRecords,
  allWorkOrders: string[],
  list: ReturnType<typeof parseListQuery>,
  q: NonNullable<APIGatewayProxyEvent['queryStringParameters']>,
): Promise<APIGatewayProxyResult> {
  const workOrderRows = await queryAllByInstitution(
    docClient,
    materialReconciliationTableNames().workOrders,
    institutionId,
  );
  const metaByWorkOrder = new Map<string, WorkOrderMeta>(
    workOrderRows.map((row) => [
      String(row.work_order_number ?? '').trim(),
      {
        department: String(row.department_name ?? '').trim(),
        division: String(row.division ?? '').trim(),
        scheme: String(row.scheme_name ?? '').trim(),
      },
    ]),
  );

  const matched = matchReconciliationWorkOrders(records, metaByWorkOrder, {
    search: list.search,
    department: String(q.department ?? '').trim() || undefined,
    division: String(q.division ?? '').trim() || undefined,
    workOrder: String(q.workOrder ?? q.work_order ?? '').trim() || undefined,
    fromDate: list.fromDate,
    toDate: list.toDate,
  });

  const offset = list.offset ?? 0;
  const selected = view === 'stats' ? matched : matched.slice(offset, offset + list.limit);
  const { rateByWoItem } = await loadBoqLookupForWorkOrders(
    docClient,
    institutionId,
    selected.map((entry) => entry.work_order),
  );
  const summaries = buildWorkOrderReconciliationSummaries(selected, rateByWoItem);

  if (view === 'stats') {
    const sites = summaries.flatMap((summary) => summary.sites);
    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify({
        stats: {
          work_orders: summaries.length,
          sites: sites.length,
          challans: sites.reduce((sum, site) => sum + site.challan_count, 0),
          returns: sites.reduce((sum, site) => sum + site.return_count, 0),
          total_amount: Math.round(sites.reduce((sum, site) => sum + site.total_amount, 0) * 100) / 100,
        },
      }),
    };
  }

  const nextOffset = offset + selected.length;
  const hasMore = nextOffset < matched.length;
  return {
    statusCode: 200,
    headers: HEADERS_JSON,
    body: JSON.stringify({
      items: summaries.map((summary) => ({
        ...summary,
        department: metaByWorkOrder.get(summary.work_order)?.department ?? '',
        division: metaByWorkOrder.get(summary.work_order)?.division ?? '',
        scheme: metaByWorkOrder.get(summary.work_order)?.scheme
          || summary.sites.find((site) => site.scheme_name)?.scheme_name
          || '',
      })),
      total: matched.length,
      hasMore,
      nextToken: hasMore ? encodeNextToken({ offset: nextOffset }) : undefined,
      // Dropdown choices cover every work order with records, not just this page.
      filter_options: {
        work_orders: allWorkOrders.map((workOrder) => ({
          work_order: workOrder,
          department: metaByWorkOrder.get(workOrder)?.department ?? '',
          division: metaByWorkOrder.get(workOrder)?.division ?? '',
        })),
      },
    }),
  };
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = String(event.pathParameters?.institutionId || '').trim();
    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    const locParsed = parseOptionalSingleLoc(event);
    if (!locParsed.ok) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: locParsed.error }),
      };
    }
    const { loc } = locParsed;

    const list = parseListQuery(event);
    list.limit = parseReportLimit(event);

    const q = event.queryStringParameters ?? {};
    const workOrder = String(q.workOrder ?? q.work_order ?? '').trim() || undefined;
    const siteName = String(q.site ?? q.site_name ?? q.siteName ?? '').trim() || undefined;
    // allSites=true combines every site of the work order into one row per item.
    const allSites = ['1', 'true', 'yes'].includes(String(q.allSites ?? q.all_sites ?? '').trim().toLowerCase());
    const groupName = String(q.groupName ?? q.group_name ?? '').trim() || undefined;
    const groupWorkOrderNo = String(
      q.groupWorkOrderNo ?? q.group_work_order_no ?? q.groupWorkOrder ?? '',
    ).trim() || undefined;
    const clusterId = String(q.clusterId ?? q.cluster_id ?? '').trim() || undefined;
    const clusterName = String(q.clusterName ?? q.cluster_name ?? '').trim() || undefined;

    const tables = materialReconciliationTableNames();
    const [requisitions, issues, returns] = await Promise.all([
      queryAllByInstitution(docClient, tables.requisitions, institutionId),
      queryAllByInstitution(docClient, tables.issues, institutionId),
      queryAllByInstitution(docClient, tables.returns, institutionId),
    ]);

    const scopedRequisitions = loc
      ? requisitions.filter((row) => matchesOperationLocation(row, loc))
      : requisitions;
    const scopedIssues = loc
      ? issues.filter((row) => matchesOperationLocation(row, loc))
      : issues;
    const scopedReturns = loc
      ? returns.filter((row) => matchesOperationLocation(row, loc))
      : returns;

    const allWorkOrders = listWorkOrdersFromRecords(scopedRequisitions, scopedIssues, scopedReturns);

    const view = String(q.view ?? '').trim().toLowerCase();
    if (view === 'stats' || view === 'work-orders') {
      return await workOrderOverview(view, institutionId, {
        requisitions: scopedRequisitions,
        issues: scopedIssues,
        returns: scopedReturns,
      }, allWorkOrders, list, q);
    }

    if (!workOrder) {
      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify(emptyReportBody({
          limit: list.limit,
          requiresWorkOrder: true,
          requiresSite: false,
          workOrders: allWorkOrders,
          sites: [],
          loc,
        })),
      };
    }

    const clusterRequisitions = clusterId || clusterName
      ? scopedRequisitions.filter((row) => matchesCluster(row, clusterId, clusterName, scopedRequisitions))
      : scopedRequisitions;
    const clusterIssues = clusterId || clusterName
      ? scopedIssues.filter((row) => matchesCluster(row, clusterId, clusterName, scopedRequisitions))
      : scopedIssues;
    const clusterReturns = clusterId || clusterName
      ? scopedReturns.filter((row) => matchesCluster(row, clusterId, clusterName, scopedRequisitions))
      : scopedReturns;

    const sitesForWorkOrder = listSitesForWorkOrder(
      workOrder,
      clusterRequisitions,
      clusterIssues,
      clusterReturns,
    );

    if (!siteName && !allSites) {
      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify(emptyReportBody({
          limit: list.limit,
          requiresWorkOrder: false,
          requiresSite: true,
          workOrders: allWorkOrders,
          sites: sitesForWorkOrder,
          loc,
          workOrder,
        })),
      };
    }

    const groupFilters = listGroupFiltersForWorkOrderSite(
      workOrder,
      siteName ?? '',
      clusterRequisitions,
      clusterIssues,
      clusterReturns,
    );

    const { qtyByWoItem, metaByWoItem, rateByWoItem } = await loadBoqLookupForWorkOrders(
      docClient,
      institutionId,
      [workOrder],
    );

    const siteReport = buildSiteReconciliationReport({
      siteName: siteName ?? '',
      workOrder,
      clusterId,
      clusterName,
      groupName,
      groupWorkOrderNo,
      requisitions: scopedRequisitions,
      issues: scopedIssues,
      returns: scopedReturns,
      boqQtyByWoItem: qtyByWoItem,
      boqMetaByWoItem: metaByWoItem,
      boqRateByWoItem: rateByWoItem,
      search: list.search,
    });

    const summary = summarizeSiteItems(siteReport.items);
    const pageBody = formatOffsetListResponse(siteReport.items, list);
    const page = JSON.parse(pageBody) as Record<string, unknown>;
    const offset = list.offset ?? 0;
    const pageItems = Array.isArray(page.items)
      ? (page.items as SiteReconciliationItemRow[]).map((row, index) => ({
        ...row,
        sl_no: offset + index + 1,
      }))
      : [];

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify({
        ...page,
        items: pageItems,
        requisitions: siteReport.requisitions,
        challans: siteReport.challans,
        returns: siteReport.returns,
        meta: siteReport.meta,
        requires_work_order: false,
        requires_site: false,
        summary,
        filter_options: {
          work_orders: allWorkOrders,
          sites: sitesForWorkOrder,
          group_names: groupFilters.group_names,
          group_work_order_nos: groupFilters.group_work_order_nos,
        },
        filters: {
          ...(siteName ? { site_name: siteName } : { all_sites: true }),
          work_order: workOrder,
          ...(clusterId ? { cluster_id: clusterId } : {}),
          ...(clusterName ? { cluster_name: clusterName } : {}),
          ...(groupName ? { group_name: groupName } : {}),
          ...(groupWorkOrderNo ? { group_work_order_no: groupWorkOrderNo } : {}),
          ...(list.search ? { search: list.search } : {}),
          ...(loc ? { loc } : {}),
        },
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'reconciliations/report');
  }
};

