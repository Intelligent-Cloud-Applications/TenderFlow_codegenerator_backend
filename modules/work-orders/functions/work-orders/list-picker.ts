import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  formatOffsetListResponse,
  HEADERS_JSON,
  matchesOperationLocation,
  parseListQuery,
  parseOptionalSingleLoc,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { pickCoalesced } from '../../../shared/field-schema';
import {
  resolveWorkOrderDepartment,
  resolveWorkOrderDivision,
} from '../../../shared/stage-labels';
import { isDivisionSheetRecord } from '../../../shared/division-sheet';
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

type WorkOrderLike = Record<string, unknown>;

async function queryAllByInstitution(institutionId: string): Promise<WorkOrderLike[]> {
  const items: WorkOrderLike[] = [];
  let key: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME!,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId },
        ExclusiveStartKey: key,
      }),
    );
    items.push(...((page.Items ?? []) as WorkOrderLike[]));
    key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);
  return items;
}

function toPickerRow(wo: WorkOrderLike): Record<string, string> {
  const workOrderNumber = String(
    pickCoalesced(wo, 'work_order_number') ?? wo.woNumber ?? '',
  ).trim();

  return {
    work_order_number: workOrderNumber,
    department_name: resolveWorkOrderDepartment(wo),
    division: resolveWorkOrderDivision(wo),
    contractor_name: String(pickCoalesced(wo, 'contractor_name') ?? '').trim(),
    completion_date: String(pickCoalesced(wo, 'completion_date') ?? wo.completionDate ?? '').trim(),
    project_type: String(pickCoalesced(wo, 'project_type') ?? wo.projectType ?? '').trim(),
    project_name: String(pickCoalesced(wo, 'project_name') ?? wo.projectName ?? '').trim(),
    scheme_name: String(pickCoalesced(wo, 'scheme_name') ?? wo.schemeName ?? '').trim(),
    status: String(pickCoalesced(wo, 'status') ?? 'pending').trim(),
  };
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
    const { loc } = locParsed;

    const institutionIdRaw = event.queryStringParameters?.institutionId;
    const institutionId = institutionIdRaw ? stripWrappingQuotes(institutionIdRaw) : undefined;

    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId (query param) is required' }),
      };
    }

    const list = parseListQuery(event);
    const search = (list.search ?? '').toLowerCase();

    const items = await queryAllByInstitution(institutionId);

    const rows = items
      .filter((wo) => {
        const woNumber = String(pickCoalesced(wo, 'work_order_number') ?? wo.woNumber ?? '').trim();
        if (!woNumber || isDivisionSheetRecord(woNumber)) return false;
        if (!matchesOperationLocation(wo, loc)) return false;
        if (!search) return true;

        const picker = toPickerRow(wo);
        const haystack = [
          picker.work_order_number,
          picker.department_name,
          picker.division,
          picker.contractor_name,
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(search);
      })
      .map(toPickerRow)
      .sort((a, b) => a.work_order_number.localeCompare(b.work_order_number));

    const payload = JSON.parse(formatOffsetListResponse(rows, list)) as Record<string, unknown>;
    payload.message = 'Work order picker options fetched successfully';

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify(payload),
    };
  } catch (error) {
    return handleApiError(error, event, 'work-orders/list-picker');
  }
};
