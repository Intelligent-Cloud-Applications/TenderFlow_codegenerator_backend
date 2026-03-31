import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME =
  process.env.STAGE === 'prod' ? process.env.WORK_ORDERS_TABLE : process.env.BETA_WORK_ORDERS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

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

function toInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : undefined;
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
  deptName?: string;
  division?: string;
  contractorName?: string;
  woValue?: unknown;
  [key: string]: unknown;
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const deptNameRaw = event.pathParameters?.deptName;
    const deptName = deptNameRaw ? decodeURIComponent(deptNameRaw) : undefined;

    if (!deptName) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'deptName (path param) is required' }),
      };
    }

    const institutionIdRaw = event.queryStringParameters?.institutionId;
    const institutionId = institutionIdRaw ? stripWrappingQuotes(institutionIdRaw) : undefined;

    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId (query param) is required' }),
      };
    }

    const queryRaw = event.queryStringParameters?.query;
    const query = queryRaw ? stripWrappingQuotes(queryRaw).toLowerCase() : '';

    const limit = toInt(event.queryStringParameters?.limit) ?? 10;
    const page = toInt(event.queryStringParameters?.page) ?? 1;
    const safeLimit = Math.min(Math.max(limit, 1), 200);
    const safePage = Math.max(page, 1);

    const scan = await docClient.send(
      new ScanCommand({
        TableName: TABLE_NAME,
      })
    );

    const items = (scan.Items || []) as WorkOrderLike[];

    const filtered = items.filter((wo) => {
      if (wo.institutionId !== institutionId) return false;
      if ((wo.deptName ?? '').toString() !== deptName) return false;
      const division = (wo.division ?? '').toString();
      if (!division) return false;
      if (!query) return true;
      return division.toLowerCase().includes(query);
    });

    const byDivision = new Map<
      string,
      { division: string; workOrderCount: number; contractors: Set<string>; totalValue: number }
    >();

    for (const wo of filtered) {
      const division = (wo.division ?? '').toString();
      if (!division) continue;
      const contractor = (wo.contractorName ?? '').toString();
      const woValue = toNumber(wo.woValue);

      const existing =
        byDivision.get(division) ??
        { division, workOrderCount: 0, contractors: new Set<string>(), totalValue: 0 };

      existing.workOrderCount += 1;
      if (contractor) existing.contractors.add(contractor);
      existing.totalValue += woValue;
      byDivision.set(division, existing);
    }

    const rows = Array.from(byDivision.values())
      .map((d) => ({
        division: d.division,
        workOrderCount: d.workOrderCount,
        contractorCount: d.contractors.size,
        totalValue: d.totalValue,
      }))
      .sort((a, b) => a.division.localeCompare(b.division));

    const start = (safePage - 1) * safeLimit;
    const paged = rows.slice(start, start + safeLimit);

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        message: 'Divisions fetched successfully',
        data: paged,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.max(1, Math.ceil(rows.length / safeLimit)),
        totalWorkOrders: filtered.length,
      }),
    };
  } catch (error) {
    console.error('Error listing divisions:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};

