import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleApiError } from '../../../shared/api-errors';
import { parseListQuery, parseRequiredSingleLoc } from '../../../shared/list-params';
import {
  HEADERS_JSON,
  isVerifiedWorkOrderStatus,
  loadScopedWorkOrders,
  parseOverviewLimit,
} from './overview-shared';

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
    const limit = parseOverviewLimit(event.queryStringParameters?.limit);

    const allWorkOrders = (await loadScopedWorkOrders(institutionId, loc, {
      fromDate: list.fromDate,
      toDate: list.toDate,
    })).filter((wo) => isVerifiedWorkOrderStatus(wo.status));
    const workOrders = allWorkOrders.slice(0, limit);

    const payload = {
      institutionId,
      location: loc,
      total: allWorkOrders.length,
      limit,
      workOrders,
    };

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify(payload),
    };
  } catch (error) {
    return handleApiError(error, event, 'dashboard/overview-work-orders');
  }
};
