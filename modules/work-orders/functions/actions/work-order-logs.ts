/**
 * `GET /logs/work-order?institutionId=&workOrderNumber=&limit=30&offset=0&order=desc`:
 * one work order's actions, a page at a time.
 *
 * Optional filters: `category`; `q` matches details and the action type. The client knows
 * display names, so it sends the user ids (`actorIds`) and action types (`types`) that match
 * the same search, comma separated.
 */
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { HEADERS_JSON } from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { entriesForWorkOrder, readActions } from './work-order-log';
import { readPageParams, sortAndPage } from './log-page';

type Entry = ReturnType<typeof entriesForWorkOrder>[number];

export function categoryOf(type: string): string {
  const key = type.toLowerCase();
  if (key.includes('cluster')) return 'Cluster';
  if (key.includes('requisition')) return 'Requisition';
  if (key.includes('reconciliation') || key.startsWith('return')) return 'Return';
  if (key.includes('issue')) return 'Challan';
  if (/_po$/.test(key)) return 'Purchase Order';
  if (/_(wo|work_order)$/.test(key)) return 'Work Order';
  return 'Other';
}

const readList = (value: string | undefined) =>
  new Set(String(value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean));

export function filterEntries(entries: Entry[], q: Record<string, string | undefined>): Entry[] {
  const category = q.category?.trim();
  const search = q.q?.trim().toLowerCase();
  const actorIds = readList(q.actorIds);
  const types = readList(q.types);

  return entries.filter((entry) => {
    if (category && categoryOf(entry.type) !== category) return false;
    if (!search) return true;
    return `${entry.details} ${entry.type.replace(/_/g, ' ')}`.toLowerCase().includes(search)
      || actorIds.has(entry.actionBy)
      || types.has(entry.type.toLowerCase());
  });
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const q = event.queryStringParameters ?? {};
    const institutionId = q.institutionId?.trim();
    const workOrderNumber = q.workOrderNumber?.trim();
    if (!institutionId || !workOrderNumber) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId and workOrderNumber query parameters are required' }),
      };
    }

    const all = entriesForWorkOrder(await readActions(institutionId), workOrderNumber);
    const categoryCounts: Record<string, number> = {};
    for (const entry of all) {
      const category = categoryOf(entry.type);
      categoryCounts[category] = (categoryCounts[category] ?? 0) + 1;
    }

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify({
        workOrderNumber,
        all_total: all.length,
        category_counts: categoryCounts,
        ...sortAndPage(filterEntries(all, q), readPageParams(event)),
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'actions/work-order-logs');
  }
};
