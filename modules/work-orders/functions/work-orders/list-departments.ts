import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  formatOffsetListResponse,
  HEADERS_JSON,
  parseListQuery,
  parseOptionalSingleLoc,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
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
      if (loc && String(wo.operationLocation ?? '').trim() !== loc) return false;
      if (!matchesDate(wo, list.fromDate, list.toDate)) return false;
      const dept = (wo.deptName ?? '').toString();
      if (!dept) return false;
      if (!search) return true;
      return dept.toLowerCase().includes(search);
    });

    const byDept = new Map<
      string,
      { deptName: string; divisions: Set<string>; workOrderCount: number; totalValue: number }
    >();

    for (const wo of filtered) {
      const deptName = (wo.deptName ?? '').toString();
      if (!deptName) continue;
      const division = (wo.division ?? '').toString();
      const woValue = toNumber(wo.woValue);

      const existing =
        byDept.get(deptName) ??
        { deptName, divisions: new Set<string>(), workOrderCount: 0, totalValue: 0 };

      if (division) existing.divisions.add(division);
      existing.workOrderCount += 1;
      existing.totalValue += woValue;
      byDept.set(deptName, existing);
    }

    const rows = Array.from(byDept.values())
      .map((d) => ({
        deptName: d.deptName,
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
