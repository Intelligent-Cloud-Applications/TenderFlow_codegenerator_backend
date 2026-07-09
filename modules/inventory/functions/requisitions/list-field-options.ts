import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { queryAllByInstitution } from '../../../shared/institution-query';
import { HEADERS_JSON, matchesOperationLocation, parseOptionalSingleLoc } from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import {
  buildRequisitionFieldOptions,
  getInstitutionRequisitionFieldOptions,
} from '../../../shared/requisition-field-index';
import { inventoryDocClient } from '../../dynamo-client';

const docClient = inventoryDocClient;

const REQUISITION_TABLE = process.env.STAGE === 'prod'
  ? process.env.STOCK_REQUISITION_TABLE
  : process.env.BETA_STOCK_REQUISITION_TABLE;

const STOCK_ISSUE_TABLE = process.env.STAGE === 'prod'
  ? process.env.STOCK_ISSUE_TABLE
  : process.env.BETA_STOCK_ISSUE_TABLE;

const WORK_ORDERS_TABLE = process.env.STAGE === 'prod'
  ? process.env.WORK_ORDERS_TABLE
  : process.env.BETA_WORK_ORDERS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const locParsed = parseOptionalSingleLoc(event);
    if (!locParsed.ok) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: locParsed.error }),
      };
    }

    const institutionId = event.pathParameters?.institutionId?.trim();
    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId (path param) is required' }),
      };
    }

    let options;
    if (locParsed.loc) {
      const [requisitions, stockIssues, workOrders] = await Promise.all([
        queryAllByInstitution(docClient, String(REQUISITION_TABLE), institutionId),
        queryAllByInstitution(docClient, String(STOCK_ISSUE_TABLE), institutionId),
        queryAllByInstitution(docClient, String(WORK_ORDERS_TABLE), institutionId),
      ]);

      const filterByLoc = (row: Record<string, unknown>) =>
        matchesOperationLocation(row, locParsed.loc);

      options = buildRequisitionFieldOptions(
        requisitions.filter(filterByLoc),
        stockIssues.filter(filterByLoc),
        workOrders.filter(filterByLoc),
      );
    } else {
      options = await getInstitutionRequisitionFieldOptions(
        docClient,
        String(REQUISITION_TABLE),
        String(STOCK_ISSUE_TABLE),
        String(WORK_ORDERS_TABLE),
        institutionId,
      );
    }

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify({
        ...options,
        message: 'Requisition field options fetched successfully',
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'requisitions/list-field-options');
  }
};
