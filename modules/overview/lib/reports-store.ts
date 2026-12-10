/** Monthly overview reports: one item per institution, month and location. */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

/** The table lives in the same region as this stack. */
const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = process.env.OVERVIEW_REPORTS_TABLE;

export const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

const tableName = (): string => {
  if (!TABLE) throw new Error('OVERVIEW_REPORTS_TABLE is not configured');
  return TABLE;
};

/** Sort key: month first, so one location's reports sort by month. */
export const reportKey = (month: string, loc: string) => `${month}#${loc}`;

export type StoredReport = {
  institutionId: string;
  report_key: string;
  month: string;
  location: string;
  from: string;
  to: string;
  storedAt: string;
  summary: Record<string, unknown>;
};

export async function putReport(report: StoredReport): Promise<void> {
  await client.send(new PutCommand({ TableName: tableName(), Item: report }));
}

export async function getReport(institutionId: string, month: string, loc: string): Promise<StoredReport | undefined> {
  const found = await client.send(new GetCommand({
    TableName: tableName(),
    Key: { institutionId, report_key: reportKey(month, loc) },
  }));
  return found.Item as StoredReport | undefined;
}

/** Reports whose month starts with `prefix` (a year such as "2026", or "" for all), newest month first. */
export async function listReports(institutionId: string, loc: string, prefix = ''): Promise<StoredReport[]> {
  const rows: StoredReport[] = [];
  let key: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new QueryCommand({
      TableName: tableName(),
      KeyConditionExpression: prefix
        ? 'institutionId = :i AND begins_with(report_key, :p)'
        : 'institutionId = :i',
      ExpressionAttributeValues: prefix ? { ':i': institutionId, ':p': prefix } : { ':i': institutionId },
      ExclusiveStartKey: key,
    }));
    rows.push(...((page.Items ?? []) as StoredReport[]));
    key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);
  return rows
    .filter((row) => row.location === loc)
    .sort((a, b) => b.month.localeCompare(a.month));
}
