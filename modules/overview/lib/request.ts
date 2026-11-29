import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { HEADERS_JSON, parseRequiredSingleLoc } from '../../shared/list-params';

export const respond = (statusCode: number, body: unknown): APIGatewayProxyResult => ({
  statusCode,
  headers: HEADERS_JSON,
  body: JSON.stringify(body),
});

export function parseScope(event: APIGatewayProxyEvent):
  | { ok: true; institutionId: string; loc: string }
  | { ok: false; response: APIGatewayProxyResult } {
  const institutionId = event.queryStringParameters?.institutionId?.trim();
  if (!institutionId) {
    return { ok: false, response: respond(400, { error: 'institutionId query parameter is required' }) };
  }
  const location = parseRequiredSingleLoc(event);
  if (location.ok === false) return { ok: false, response: respond(400, { error: location.error }) };
  return { ok: true, institutionId, loc: location.loc };
}
