import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { pickCoalesced } from '../../../shared/field-schema';
import { isDivisionSheetRecord } from '../../../shared/division-sheet';
import { queryAllByInstitution } from '../../../shared/institution-query';
import { HEADERS_JSON, matchesOperationLocation, parseOptionalSingleLoc } from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import {
  buildWorkOrderFieldOptions,
  getInstitutionWorkOrderFieldOptions,
} from '../../../shared/work-order-field-index';
import { resolveWorkOrdersTable, workOrdersDocClient } from '../../dynamo-client';

const docClient = workOrdersDocClient;
const TABLE_NAME = resolveWorkOrdersTable(process.env.WORK_ORDERS_TABLE, process.env.BETA_WORK_ORDERS_TABLE);

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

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

    const institutionIdRaw = event.queryStringParameters?.institutionId;
    const institutionId = institutionIdRaw ? stripWrappingQuotes(institutionIdRaw) : undefined;

    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId (query param) is required' }),
      };
    }

    let options;
    if (locParsed.loc) {
      const records = await queryAllByInstitution(docClient, TABLE_NAME, institutionId);
      const scoped = records.filter((row) => {
        if (!matchesOperationLocation(row, locParsed.loc)) return false;
        const woNumber = String(pickCoalesced(row, 'work_order_number') ?? '').trim();
        return Boolean(woNumber) && !isDivisionSheetRecord(woNumber);
      });
      options = buildWorkOrderFieldOptions(scoped);
    } else {
      options = await getInstitutionWorkOrderFieldOptions(docClient, TABLE_NAME, institutionId);
    }

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify({
        ...options,
        message: 'Work order field options fetched successfully',
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'work-orders/list-field-options');
  }
};
