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
import { divisionsMatch, equalsStageLabel, pickCanonicalStageLabel, resolveWorkOrderDepartment, resolveWorkOrderDivision, stageLabelKey } from '../../../shared/stage-labels';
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
  contractorName?: string;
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

    const deptNameRaw = event.pathParameters?.deptName;
    const deptName = deptNameRaw ? decodeURIComponent(deptNameRaw) : undefined;

    if (!deptName) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'deptName (path param) is required' }),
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

    const list = parseListQuery(event);
    const search = (list.search ?? '').toLowerCase();

    const items = await queryAllByInstitution(institutionId);

    const sheetLinksByDivisionKey = new Map<string, string>();
    for (const item of items) {
      if (!isDivisionSheetRecord(item.work_order_number)) continue;
      if (!equalsStageLabel(resolveWorkOrderDepartment(item as Record<string, unknown>), deptName)) continue;
      const division = resolveWorkOrderDivision(item as Record<string, unknown>);
      const link = String(item.sheet_link ?? item.sheetLink ?? '').trim();
      if (link) {
        sheetLinksByDivisionKey.set(stageLabelKey(division), link);
      }
    }

    const filtered = items.filter((wo) => {
      if (isDivisionSheetRecord(wo.work_order_number)) return false;
      if (!matchesOperationLocation(wo as Record<string, unknown>, loc)) return false;
      if (!matchesDate(wo, list.fromDate, list.toDate)) return false;
      if (!equalsStageLabel(resolveWorkOrderDepartment(wo as Record<string, unknown>), deptName)) return false;
      const division = resolveWorkOrderDivision(wo as Record<string, unknown>);
      if (!search) return true;
      return division.toLowerCase().includes(search);
    });

    const byDivision = new Map<
      string,
      { labels: Set<string>; workOrderCount: number; contractors: Set<string>; totalValue: number }
    >();

    const resolveDivisionGroupKey = (division: string): string => {
      for (const [key, group] of byDivision.entries()) {
        const canonical = pickCanonicalStageLabel(group.labels);
        if (divisionsMatch(canonical, division)) return key;
      }
      return stageLabelKey(division);
    };

    for (const wo of filtered) {
      const division = resolveWorkOrderDivision(wo as Record<string, unknown>);
      const contractor = String(pickCoalesced(wo as Record<string, unknown>, 'contractor_name') ?? '');
      const woValue = toNumber(pickCoalesced(wo as Record<string, unknown>, 'work_order_value'));
      const divisionKey = resolveDivisionGroupKey(division);

      const existing =
        byDivision.get(divisionKey) ??
        { labels: new Set<string>(), workOrderCount: 0, contractors: new Set<string>(), totalValue: 0 };

      existing.labels.add(division);
      existing.workOrderCount += 1;
      if (contractor) existing.contractors.add(contractor);
      existing.totalValue += woValue;
      byDivision.set(divisionKey, existing);
    }

    const resolveSheetLinkForDivision = (division: string): string => {
      for (const [key, link] of sheetLinksByDivisionKey.entries()) {
        if (divisionsMatch(key, division)) return link;
      }
      return '';
    };

    const rows = Array.from(byDivision.values())
      .map((d) => {
        const division = pickCanonicalStageLabel(d.labels);
        return {
          division,
          workOrderCount: d.workOrderCount,
          contractorCount: d.contractors.size,
          totalValue: d.totalValue,
          sheet_link: resolveSheetLinkForDivision(division),
        };
      })
      .sort((a, b) => a.division.localeCompare(b.division));

    const payload = JSON.parse(formatOffsetListResponse(rows, list)) as Record<string, unknown>;
    payload.message = 'Divisions fetched successfully';

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify(payload),
    };
  } catch (error) {
    return handleApiError(error, event, 'work-orders/list-divisions');
  }
};
