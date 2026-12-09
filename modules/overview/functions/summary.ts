/** `GET /overview/summary`: every number on the overview page in one response. */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleApiError } from '../../shared/api-errors';
import { LOW_STOCK_THRESHOLD, OVERVIEW_LIST_MAX, roundMoney } from '../../inventory/functions/dashboard/overview-shared';
import { DETAIL_STATUSES, countGroups, createDatasets, type DetailType } from '../lib/datasets';
import { parseScope, respond } from '../lib/request';

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const scope = parseScope(event);
    if (scope.ok === false) return scope.response;
    const datasets = createDatasets(scope.institutionId, scope.loc, scope.period);
    const failed: string[] = [];

    /** A section that cannot be read is returned as null, never as zero. */
    const section = <T>(name: string, load: () => Promise<T>): Promise<T | null> =>
      load().catch((error) => {
        console.error(`[overview/summary] ${name} failed`, error);
        failed.push(name);
        return null;
      });
    const counts = (type: DetailType) => section(type, async () =>
      countGroups(await datasets[type](), DETAIL_STATUSES[type]));

    const [
      workOrders, items, purchaseOrders, requisitions, challans, returns, staff, vendors, stores, organisation,
    ] = await Promise.all([
      section('work-orders', async () => {
        const rows = await datasets['work-orders']();
        const sum = (field: 'value' | 'billingAmount') => roundMoney(rows
          .filter((row) => row.groups.includes('verified'))
          .reduce((total, row) => total + row[field], 0));
        return {
          ...countGroups(rows, DETAIL_STATUSES['work-orders']),
          value: sum('value'),
          billingValue: sum('billingAmount'),
        };
      }),
      section('items', async () => {
        const rows = await datasets.items();
        const low = rows
          .filter((row) => row.groups.includes('lowStock'))
          .sort((a, b) => a.stock - b.stock || a.name.localeCompare(b.name));
        return {
          total: rows.length,
          lowStock: low.length,
          lowStockThreshold: LOW_STOCK_THRESHOLD,
          alerts: low.slice(0, OVERVIEW_LIST_MAX).map(({ id, name, unit, stock }) => ({ id, name, unit, stock })),
        };
      }),
      counts('purchase-orders'),
      counts('requisitions'),
      counts('challans'),
      counts('returns'),
      counts('staff'),
      counts('vendors'),
      counts('stores'),
      section('organisation', async () => {
        const { departments, divisions, subDivisions, breakdown } = await datasets.organisation();
        return {
          departments: departments.length,
          divisions: divisions.length,
          subDivisions: subDivisions.length,
          breakdown,
        };
      }),
    ]);

    return respond(200, {
      institutionId: scope.institutionId,
      location: scope.loc,
      generatedAt: new Date().toISOString(),
      period: scope.period ?? null,
      failed,
      workOrders,
      items,
      purchaseOrders,
      requisitions,
      challans,
      returns,
      staff,
      vendors,
      stores,
      organisation,
    });
  } catch (error) {
    return handleApiError(error, event, 'overview/summary');
  }
};
