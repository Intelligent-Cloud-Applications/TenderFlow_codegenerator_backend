import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { HEADERS_JSON, parseRequiredSingleLoc } from '../../shared/list-params';

export const respond = (statusCode: number, body: unknown): APIGatewayProxyResult => ({
  statusCode,
  headers: HEADERS_JSON,
  body: JSON.stringify(body),
});

/** Optional inclusive date range (YYYY-MM-DD) that limits the dated records. */
export type OverviewPeriod = { from: string; to: string };

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

export function parseScope(event: APIGatewayProxyEvent):
  | { ok: true; institutionId: string; loc: string; period?: OverviewPeriod }
  | { ok: false; response: APIGatewayProxyResult } {
  const institutionId = event.queryStringParameters?.institutionId?.trim();
  if (!institutionId) {
    return { ok: false, response: respond(400, { error: 'institutionId query parameter is required' }) };
  }
  const location = parseRequiredSingleLoc(event);
  if (location.ok === false) return { ok: false, response: respond(400, { error: location.error }) };
  const from = event.queryStringParameters?.periodFrom?.trim() ?? '';
  const to = event.queryStringParameters?.periodTo?.trim() ?? '';
  if (from || to) {
    if (!DATE_KEY.test(from) || !DATE_KEY.test(to) || from > to) {
      return { ok: false, response: respond(400, { error: 'periodFrom and periodTo must be YYYY-MM-DD, with periodFrom not after periodTo' }) };
    }
    return { ok: true, institutionId, loc: location.loc, period: { from, to } };
  }
  return { ok: true, institutionId, loc: location.loc };
}
