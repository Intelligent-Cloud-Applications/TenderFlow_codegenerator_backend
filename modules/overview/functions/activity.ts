/** `GET /overview/activity`: latest actions. Separate because it reads the whole action log. */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleApiError } from '../../shared/api-errors';
import { loadRecentActivity } from '../../inventory/functions/dashboard/overview-extended';
import { respond } from '../lib/request';

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.queryStringParameters?.institutionId?.trim();
    if (!institutionId) return respond(400, { error: 'institutionId query parameter is required' });
    return respond(200, { institutionId, entries: await loadRecentActivity(institutionId) });
  } catch (error) {
    return handleApiError(error, event, 'overview/activity');
  }
};
