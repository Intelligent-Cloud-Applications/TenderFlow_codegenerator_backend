import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleApiError } from '../../../shared/api-errors';
import { parseRequiredSingleLoc } from '../../../shared/list-params';
import {
  HEADERS_JSON,
  loadScopedWorkOrders,
  loadStockAlerts,
  loadAllForInstitution,
  ITEMS_TABLE,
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

    const [allWorkOrders, stockAlerts, itemRows] = await Promise.all([
      loadScopedWorkOrders(institutionId, loc),
      loadStockAlerts(institutionId, loc),
      loadAllForInstitution(ITEMS_TABLE!, institutionId),
    ]);

    const totalProjectedValue = allWorkOrders.reduce(
      (sum, wo) => sum + wo.work_order_value,
      0,
    );

    const payload = {
      institutionId,
      location: loc,
      summary: {
        totalWorkOrders: allWorkOrders.length,
        totalInventoryItems: itemRows.length,
        criticalStockAlerts: stockAlerts.length,
        totalProjectedValue,
      },
    };

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify(payload),
    };
  } catch (error) {
    return handleApiError(error, event, 'dashboard/overview-statistics');
  }
};
