/**
 * `GET /overview/reports?institutionId=&loc=` lists a location's stored monthly reports, newest first.
 * Add `month=YYYY-MM` for one report, or `year=YYYY` for one year.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleApiError } from '../../shared/api-errors';
import { MONTH_KEY, getReport, listReports } from '../lib/reports-store';
import { parseScope, respond } from '../lib/request';

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const scope = parseScope(event);
    if (scope.ok === false) return scope.response;

    const month = event.queryStringParameters?.month?.trim();
    if (month) {
      if (!MONTH_KEY.test(month)) return respond(400, { error: 'month must be YYYY-MM' });
      const report = await getReport(scope.institutionId, month, scope.loc);
      return report ? respond(200, report) : respond(404, { error: `No report stored for ${month}` });
    }

    const year = event.queryStringParameters?.year?.trim() ?? '';
    if (year && !/^\d{4}$/.test(year)) return respond(400, { error: 'year must be YYYY' });
    return respond(200, { items: await listReports(scope.institutionId, scope.loc, year) });
  } catch (error) {
    return handleApiError(error, event, 'overview/reports');
  }
};
