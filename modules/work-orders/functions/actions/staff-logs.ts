/**
 * `GET /logs/staff?institutionId=&cognitoId=&staffName=&limit=30&offset=0&order=desc`:
 * one person's actions, a page at a time, with totals over all of them.
 */
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { HEADERS_JSON } from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { readActions } from './work-order-log';
import { readPageParams, sortAndPage } from './log-page';

type Row = Record<string, unknown>;

const text = (...values: unknown[]): string => {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
};
const objectOf = (value: unknown): Row => (value && typeof value === 'object' ? (value as Row) : {});

/** `actors` holds the person's id and name, lower-cased. */
export function entriesForStaff(rows: Row[], actors: Set<string>) {
  return rows
    .filter((row) => {
      const nested = objectOf(row.action_details);
      return [row.action_by, row.actionBy, row.cognitoId, row.cognito_id, row.user_name, nested.action_by, nested.actionBy]
        .some((value) => actors.has(text(value).toLowerCase()));
    })
    .map((row) => {
      const nested = objectOf(row.action_details);
      return {
        id: text(row.action_id),
        type: text(row.action_type),
        details: text(row.details, nested.remarks, nested.description),
        createdAt: text(row.created_at),
        reference: text(
          row.work_order_number, row.woNumber, nested.work_order_number, nested.po_number, nested.challan_id,
          row.challan_id, row.source_id,
        ),
      };
    });
}

export function summarizeEntries(entries: { type: string; createdAt: string }[]) {
  let lastAt = '';
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.createdAt > lastAt) lastAt = entry.createdAt;
    if (entry.type) counts.set(entry.type, (counts.get(entry.type) ?? 0) + 1);
  }
  const top = Array.from(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return { total: entries.length, last_at: lastAt || null, top_action: top?.[0] ?? null };
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const q = event.queryStringParameters ?? {};
    const institutionId = q.institutionId?.trim();
    const cognitoId = q.cognitoId?.trim();
    if (!institutionId || !cognitoId) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId and cognitoId query parameters are required' }),
      };
    }

    const actors = new Set([cognitoId, q.staffName ?? ''].map((value) => value.trim().toLowerCase()).filter(Boolean));
    const entries = entriesForStaff(await readActions(institutionId), actors);

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify({ summary: summarizeEntries(entries), ...sortAndPage(entries, readPageParams(event)) }),
    };
  } catch (error) {
    return handleApiError(error, event, 'actions/staff-logs');
  }
};
