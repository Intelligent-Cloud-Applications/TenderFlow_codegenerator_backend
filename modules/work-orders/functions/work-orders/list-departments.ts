import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  formatOffsetListResponse,
  HEADERS_JSON,
  matchesOperationLocation,
  parseListQuery,
  parseOptionalSingleLoc,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { pickCoalesced } from '../../../shared/field-schema';
import { pickCanonicalStageLabel, resolveWorkOrderDepartment, resolveWorkOrderDivision, stageLabelKey } from '../../../shared/stage-labels';
import { isDivisionSheetRecord } from '../../../shared/division-sheet';
const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME =
  process.env.STAGE === 'prod' ? process.env.WORK_ORDERS_TABLE : process.env.BETA_WORK_ORDERS_TABLE;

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

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const cleaned = value.replace(/[^0-9.-]/g, '');
    const n = Number.parseFloat(cleaned);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

type WorkOrderLike = {
  institutionId?: string;
  operationLocation?: string;
  deptName?: string;
  division?: string;
  woValue?: unknown;
  created_at?: string;
  woDate?: string;
  [key: string]: unknown;
};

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

function matchesDate(wo: WorkOrderLike, fromDate?: string, toDate?: string): boolean {
  const ca = String(wo.created_at ?? wo.woDate ?? '');
  if (!fromDate && !toDate) return true;
  if (!ca) return true;
  if (fromDate && ca < fromDate) return false;
  if (toDate && ca > toDate) return false;
  return true;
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

    const filtered = items.filter((wo) => {
      if (!matchesOperationLocation(wo as Record<string, unknown>, loc)) return false;
      if (!matchesDate(wo, list.fromDate, list.toDate)) return false;
      const dept = resolveWorkOrderDepartment(wo as Record<string, unknown>);
      if (!dept) return false;
      if (!search) return true;
      return dept.toLowerCase().includes(search);
    });

    const byDept = new Map<
      string,
      { labels: Set<string>; divisions: Map<string, string>; workOrderCount: number; totalValue: number }
    >();

    for (const wo of filtered) {
      if (isDivisionSheetRecord(wo.work_order_number)) continue;
      const deptName = resolveWorkOrderDepartment(wo as Record<string, unknown>);
      if (!deptName) continue;
      const division = resolveWorkOrderDivision(wo as Record<string, unknown>);
      const woValue = toNumber(pickCoalesced(wo as Record<string, unknown>, 'work_order_value'));
      const deptKey = stageLabelKey(deptName);

      const existing =
        byDept.get(deptKey) ??
        { labels: new Set<string>(), divisions: new Map<string, string>(), workOrderCount: 0, totalValue: 0 };

      existing.labels.add(deptName);
      const divisionKey = stageLabelKey(division);
      if (!existing.divisions.has(divisionKey)) {
        existing.divisions.set(divisionKey, division);
      }
      existing.workOrderCount += 1;
      existing.totalValue += woValue;
      byDept.set(deptKey, existing);
    }

    const rows = Array.from(byDept.values())
      .map((d) => ({
        deptName: pickCanonicalStageLabel(d.labels),
        divisionCount: d.divisions.size,
        workOrderCount: d.workOrderCount,
        totalValue: d.totalValue,
      }))
      .sort((a, b) => a.deptName.localeCompare(b.deptName));

    const payload = JSON.parse(formatOffsetListResponse(rows, list)) as Record<string, unknown>;
    payload.message = 'Departments fetched successfully';

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify(payload),
    };
  } catch (error) {
    return handleApiError(error, event, 'work-orders/list-departments');
  }
};
