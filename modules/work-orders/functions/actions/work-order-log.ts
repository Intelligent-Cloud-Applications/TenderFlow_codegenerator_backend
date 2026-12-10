/**
 * `GET /work-order-log?institutionId=&workOrderNumber=`: every logged action of one work order,
 * newest first, in a single response.
 */
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { HEADERS_JSON } from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { resolveWorkOrdersTable, workOrdersDocClient } from '../../dynamo-client';

type Row = Record<string, unknown>;

const TABLE_NAME = resolveWorkOrdersTable(process.env.ACTIONS_TABLE, process.env.BETA_ACTIONS_TABLE);

/** `action_details` can hold whole documents, so only the fields used here are read. */
const NESTED_FIELDS = [
  'work_order_number', 'workOrderNo', 'linked_work_order', 'challan_id', 'challan_no',
  'action_by', 'actionBy', 'user', 'by', 'po_number', 'remarks', 'description',
];
const TOP_FIELDS = [
  'action_id', 'action_type', 'details', 'created_at', 'action_by', 'actionBy',
  'work_order_number', 'woNumber', 'source_id', 'challan_id', 'user_name', 'cognitoId', 'cognito_id',
];

function projection() {
  const names: Record<string, string> = { '#ad': 'action_details', '#old': 'old_values', '#new': 'new_values' };
  const paths = TOP_FIELDS.map((field, index) => {
    names[`#t${index}`] = field;
    return `#t${index}`;
  });
  NESTED_FIELDS.forEach((field, index) => {
    names[`#n${index}`] = field;
    paths.push(`#ad.#n${index}`);
  });
  const workOrder = `#n${NESTED_FIELDS.indexOf('work_order_number')}`;
  paths.push(`#ad.#old.${workOrder}`, `#ad.#new.${workOrder}`);
  return { ProjectionExpression: paths.join(', '), ExpressionAttributeNames: names };
}

export async function readActions(institutionId: string): Promise<Row[]> {
  const rows: Row[] = [];
  let key: Row | undefined;
  do {
    const page = await workOrdersDocClient.send(new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'institutionId = :i',
      ExpressionAttributeValues: { ':i': institutionId },
      ...projection(),
      ExclusiveStartKey: key,
    }));
    rows.push(...((page.Items ?? []) as Row[]));
    key = page.LastEvaluatedKey as Row | undefined;
  } while (key);
  return rows;
}

const text = (...values: unknown[]): string => {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
};
const objectOf = (value: unknown): Row => (value && typeof value === 'object' ? (value as Row) : {});

export function entriesForWorkOrder(rows: Row[], workOrderNumber: string) {
  const namedBy = (row: Row): string[] => {
    const nested = objectOf(row.action_details);
    return [
      row.work_order_number, row.woNumber,
      nested.work_order_number, nested.workOrderNo, nested.linked_work_order,
      objectOf(nested.new_values).work_order_number, objectOf(nested.old_values).work_order_number,
    ].map((value) => text(value)).filter(Boolean);
  };
  const named = rows.filter((row) => namedBy(row).includes(workOrderNumber));

  // A challan edit or cancellation may only name the challan.
  const challans = new Set(named
    .map((row) => {
      const nested = objectOf(row.action_details);
      return text(row.challan_id, nested.challan_id, nested.challan_no);
    })
    .filter(Boolean));
  const byChallan = rows.filter((row) => ['issue_edit', 'issue_cancel'].includes(text(row.action_type))
    && namedBy(row).length === 0
    && challans.has(text(row.source_id)));

  return [...named, ...byChallan]
    .map((row) => {
      const nested = objectOf(row.action_details);
      return {
        id: text(row.action_id),
        type: text(row.action_type),
        details: text(row.details),
        createdAt: text(row.created_at),
        actionBy: text(row.action_by, row.actionBy, nested.action_by, nested.actionBy, nested.user, nested.by),
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.queryStringParameters?.institutionId?.trim();
    const workOrderNumber = event.queryStringParameters?.workOrderNumber?.trim();
    if (!institutionId || !workOrderNumber) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId and workOrderNumber query parameters are required' }),
      };
    }
    const entries = entriesForWorkOrder(await readActions(institutionId), workOrderNumber);
    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify({ workOrderNumber, total: entries.length, entries }),
    };
  } catch (error) {
    return handleApiError(error, event, 'actions/work-order-log');
  }
};
