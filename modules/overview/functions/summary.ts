/** `GET /overview/summary`: every number on the overview page in one response. */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleApiError } from '../../shared/api-errors';
import { buildOverviewSummary } from '../lib/summary-builder';
import { parseScope, respond } from '../lib/request';

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const scope = parseScope(event);
    if (scope.ok === false) return scope.response;
    return respond(200, await buildOverviewSummary(scope.institutionId, scope.loc, scope.period));
  } catch (error) {
    return handleApiError(error, event, 'overview/summary');
  }
};
