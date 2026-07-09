import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleApiError } from '../../../shared/api-errors';
import { parseRequiredSingleLoc } from '../../../shared/list-params';
import {
  HEADERS_JSON,
  loadStockAlerts,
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
    const limit = parseOverviewLimit(event.queryStringParameters?.limit);

    const allAlerts = await loadStockAlerts(institutionId, loc);
    const stockAlerts = allAlerts.slice(0, limit);

    const payload = {
      institutionId,
      location: loc,
      total: allAlerts.length,
      limit,
      stockAlerts,
    };

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify(payload),
    };
  } catch (error) {
    return handleApiError(error, event, 'dashboard/overview-stock-alerts');
  }
};
