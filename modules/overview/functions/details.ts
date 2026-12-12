/** `GET /overview/details?type=&status=&limit=&nextToken=` (work orders also take `department` and `division`): the records behind one count. */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleApiError } from '../../shared/api-errors';
import { parseListQuery } from '../../shared/list-params';
import { stageLabelKey } from '../../shared/stage-labels';
import { DETAIL_STATUSES, createDatasets, type DetailType } from '../lib/datasets';
import { parseScope, respond } from '../lib/request';

const PAGE_SIZE = 20;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const scope = parseScope(event);
    if (scope.ok === false) return scope.response;

    const type = String(event.queryStringParameters?.type ?? '') as DetailType;
    if (!Object.prototype.hasOwnProperty.call(DETAIL_STATUSES, type)) {
      return respond(400, { error: `type must be one of: ${Object.keys(DETAIL_STATUSES).join(', ')}` });
    }
    const status = String(event.queryStringParameters?.status ?? '') || 'all';
    if (status !== 'all' && !DETAIL_STATUSES[type].includes(status)) {
      return respond(400, { error: `Unknown status "${status}" for ${type}` });
    }

    const list = parseListQuery(event);
    const limit = event.queryStringParameters?.limit ? list.limit : PAGE_SIZE;
    const offset = list.offset ?? 0;

    const rows: Array<{ groups: string[]; sortDate?: string }> =
      await createDatasets(scope.institutionId, scope.loc, scope.period)[type]();
    const byStatus = status === 'all' ? rows : rows.filter((row) => row.groups.includes(status));
    // Work orders of one department (and division), from the department breakdown.
    const department = String(event.queryStringParameters?.department ?? '').trim() ? stageLabelKey(String(event.queryStringParameters?.department)) : '';
    const division = String(event.queryStringParameters?.division ?? '').trim() ? stageLabelKey(String(event.queryStringParameters?.division)) : '';
    const matching = type === 'work-orders' && (department || division)
      ? byStatus.filter((row) => {
        const record = row as unknown as { department?: string; division?: string };
        // Same grouping as the department breakdown: a blank name counts as "N/A".
        return (!department || stageLabelKey(record.department || 'N/A') === department)
          && (!division || stageLabelKey(record.division || 'N/A') === division);
      })
      : byStatus;
    const items = matching.slice(offset, offset + limit)
      .map(({ groups: _groups, sortDate: _sortDate, ...record }) => record);
    const next = offset + items.length;

    return respond(200, {
      type,
      status,
      total: matching.length,
      items,
      nextToken: next < matching.length
        ? Buffer.from(JSON.stringify({ offset: next }), 'utf8').toString('base64url')
        : undefined,
    });
  } catch (error) {
    return handleApiError(error, event, 'overview/details');
  }
};
