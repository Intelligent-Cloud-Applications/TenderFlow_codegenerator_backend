import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleApiError } from '../../../shared/api-errors';
import { matchesOperationLocation, parseListQuery, parseRequiredSingleLoc } from '../../../shared/list-params';
import {
  HEADERS_JSON,
  loadScopedWorkOrders,
  loadStockAlerts,
  loadAllForInstitution,
  ITEMS_TABLE,
  PURCHASE_ORDERS_TABLE,
  STOCK_REQUISITION_TABLE,
  STOCK_RETURN_TABLE,
  resolveLocationStockQty,
  resolveCompletionBucket,
  isOngoingProjectStatus,
  isPendingNotVerifiedStatus,
  isVerifiedWorkOrderStatus,
  isClosedWorkOrderStatus,
  countByLabel,
  hasLinkedWorkOrder,
  toNumber,
} from './overview-shared';
import {
  STOCK_ISSUE_TABLE,
  loadRecentActivity,
  summarizeChallans,
  summarizePurchaseOrders,
  summarizeRequisitions,
  summarizeReturns,
  summarizeWorkOrders,
} from './overview-extended';

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.queryStringParameters?.institutionId?.trim();
    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId query parameter is required' }),
      };
    }

    const locParsed = parseRequiredSingleLoc(event);
    if (!locParsed.ok) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: locParsed.error }),
      };
    }
    const { loc } = locParsed;
    const list = parseListQuery(event);

    const [
      allWorkOrders,
      stockAlerts,
      itemRows,
      purchaseOrderRows,
      requisitionRows,
      returnRows,
      challanRows,
      recentActivity,
    ] =
      await Promise.all([
        loadScopedWorkOrders(institutionId, loc, {
          fromDate: list.fromDate,
          toDate: list.toDate,
        }),
        loadStockAlerts(institutionId, loc),
        loadAllForInstitution(ITEMS_TABLE!, institutionId),
        PURCHASE_ORDERS_TABLE
          ? loadAllForInstitution(PURCHASE_ORDERS_TABLE, institutionId)
          : Promise.resolve([] as Record<string, unknown>[]),
        STOCK_REQUISITION_TABLE
          ? loadAllForInstitution(STOCK_REQUISITION_TABLE, institutionId)
          : Promise.resolve([] as Record<string, unknown>[]),
        STOCK_RETURN_TABLE
          ? loadAllForInstitution(STOCK_RETURN_TABLE, institutionId)
          : Promise.resolve([] as Record<string, unknown>[]),
        STOCK_ISSUE_TABLE
          ? loadAllForInstitution(STOCK_ISSUE_TABLE, institutionId)
          : Promise.resolve(null),
        // A failed activity read must not blank the whole overview; null means "unavailable".
        loadRecentActivity(institutionId).catch((error) => {
          console.error('[dashboard/overview-statistics] recent activity failed', error);
          return null;
        }),
      ]);

    const verifiedWorkOrders = allWorkOrders.filter((wo) => isVerifiedWorkOrderStatus(wo.status));

    let completionNotStarted = 0;
    let completionInProgress = 0;
    let completionCompleted = 0;
    let pendingNotVerified = 0;
    let closedCount = 0;
    let ongoingProjects = 0;
    let projectedValue = 0;
    let billingValue = 0;

    for (const wo of allWorkOrders) {
      if (isPendingNotVerifiedStatus(wo.status)) pendingNotVerified += 1;
    }

    for (const wo of verifiedWorkOrders) {
      const bucket = resolveCompletionBucket(wo.status);
      if (bucket === 'notStarted') completionNotStarted += 1;
      else if (bucket === 'inProgress') completionInProgress += 1;
      else if (bucket === 'completed') completionCompleted += 1;

      if (isClosedWorkOrderStatus(wo.status)) closedCount += 1;
      if (isOngoingProjectStatus(wo.status)) ongoingProjects += 1;

      projectedValue += toNumber(wo.projected_value ?? wo.work_order_value);
      billingValue += toNumber(wo.billing_amount);
    }

    projectedValue = Math.round((projectedValue + Number.EPSILON) * 100) / 100;
    billingValue = Math.round((billingValue + Number.EPSILON) * 100) / 100;

    const workOrdersByDepartment = countByLabel(
      verifiedWorkOrders.map((wo) => ({ name: wo.department_name || 'N/A' })),
    );
    const workOrdersByDivision = countByLabel(
      verifiedWorkOrders.map((wo) => ({ name: wo.division || 'N/A' })),
    );

    const scopedWoNumbers = new Set(verifiedWorkOrders.map((wo) => wo.work_order_number));

    const totalPurchaseOrdersAgainstWO = purchaseOrderRows.filter((row) => {
      if (!hasLinkedWorkOrder(row)) return false;
      if (matchesOperationLocation(row, loc)) return true;
      const woNumber = String(
        row.work_order_number
        ?? row.workOrderNumber
        ?? row.work_order_no
        ?? row.workOrderNo
        ?? row.linked_work_order
        ?? row.linkedWorkOrder
        ?? row.woNumber
        ?? '',
      ).trim();
      return Boolean(woNumber) && scopedWoNumbers.has(woNumber);
    }).length;

    const scopedRequisitions = requisitionRows.filter((row) => matchesOperationLocation(row, loc));
    const scopedReturns = returnRows.filter((row) => matchesOperationLocation(row, loc));

    const workOrderSummary = summarizeWorkOrders(allWorkOrders);
    const allScopedWoNumbers = new Set(allWorkOrders.map((wo) => wo.work_order_number));
    // Unlike totalPurchaseOrdersAgainstWO, this includes drafts and POs on unverified work orders.
    const scopedPurchaseOrders = purchaseOrderRows.filter((row) => (
      matchesOperationLocation(row, loc)
      || allScopedWoNumbers.has(String(row.work_order_number ?? row.woNumber ?? '').trim())
    ));

    const extended = {
      workOrders: workOrderSummary.counts,
      totalDepartments: workOrderSummary.totalDepartments,
      totalDivisions: workOrderSummary.totalDivisions,
      totalSubDivisions: workOrderSummary.totalSubDivisions,
      departmentBreakdown: workOrderSummary.departmentBreakdown,
      billingRecordedCount: verifiedWorkOrders.filter((wo) => wo.billing_amount > 0).length,
      purchaseOrders: summarizePurchaseOrders(scopedPurchaseOrders),
      requisitions: summarizeRequisitions(scopedRequisitions),
      challans: challanRows
        ? summarizeChallans(challanRows.filter((row) => matchesOperationLocation(row, loc)))
        : null,
      returns: summarizeReturns(scopedReturns),
      recentActivity,
    };

    const currentStock = itemRows.reduce(
      (sum, row) => sum + resolveLocationStockQty(row, loc),
      0,
    );

    const payload = {
      institutionId,
      location: loc,
      summary: {
        totalWorkOrders: verifiedWorkOrders.length,
        totalInventoryItems: itemRows.length,
        criticalStockAlerts: stockAlerts.length,
        totalProjectedValue: projectedValue,
        projectedValue,
        billingValue,
        workOrdersByDepartment,
        workOrdersByDivision,
        completionNotStarted,
        completionInProgress,
        completionCompleted,
        pendingNotVerified,
        closedCount,
        ongoingProjects,
        totalPurchaseOrdersAgainstWO,
        totalRequisitions: scopedRequisitions.length,
        totalMaterialReturns: scopedReturns.length,
        currentStock,
      },
      extended,
    };

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify(payload),
    };
  } catch (error) {
    return handleApiError(error, event, 'dashboard/overview-statistics');
  }
};
