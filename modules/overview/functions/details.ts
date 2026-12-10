/** `GET /overview/details?type=&status=&limit=&nextToken=`: the records behind one count. */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleApiError } from '../../shared/api-errors';
import { parseListQuery } from '../../shared/list-params';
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
    const matching = status === 'all' ? rows : rows.filter((row) => row.groups.includes(status));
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
