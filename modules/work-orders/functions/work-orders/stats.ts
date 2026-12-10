import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { HEADERS_JSON } from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { COUNTER_FIELDS, counterWorkOrders, type RecordKind, type WorkOrderCounterType } from '../../../shared/work-order-counters';
import { resolveWorkOrdersTable, workOrdersDocClient } from '../../dynamo-client';

const docClient = workOrdersDocClient;

const REQUISITIONS_TABLE_NAME =
  process.env.STAGE === 'prod'
    ? process.env.STOCK_REQUISITION_TABLE
    : process.env.BETA_STOCK_REQUISITION_TABLE || process.env.STOCK_REQUISITION_TABLE;

const STOCK_ISSUE_TABLE_NAME =
  process.env.STAGE === 'prod'
    ? process.env.STOCK_ISSUE_TABLE
    : process.env.BETA_STOCK_ISSUE_TABLE || process.env.STOCK_ISSUE_TABLE;

const STOCK_RETURN_TABLE_NAME =
  process.env.STAGE === 'prod'
    ? process.env.STOCK_RETURN_TABLE
    : process.env.BETA_STOCK_RETURN_TABLE || process.env.STOCK_RETURN_TABLE;

const WORK_ORDERS_TABLE_NAME = resolveWorkOrdersTable(
  process.env.WORK_ORDERS_TABLE,
  process.env.BETA_WORK_ORDERS_TABLE,
);

const CLUSTERS_TABLE_NAME = resolveWorkOrdersTable(
  process.env.CLUSTERS_TABLE,
  process.env.BETA_CLUSTERS_TABLE,
);

type Counts = Record<WorkOrderCounterType, number>;

function respond(workOrderNumber: string, counts: Counts): APIGatewayProxyResult {
  return {
    statusCode: 200,
    headers: HEADERS_JSON,
    body: JSON.stringify({
      workOrderNumber,
      requisitions: Math.max(0, counts.requisitions_count),
      challans: Math.max(0, counts.challans_count),
      returns: Math.max(0, counts.returns_count),
      clusters: Math.max(0, counts.clusters_count),
    }),
  };
}

async function queryInstitution(tableName: string, institutionId: string): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'institutionId = :inst',
        ExpressionAttributeValues: { ':inst': institutionId },
        ExclusiveStartKey: lastKey,
      }),
    );
    items.push(...((page.Items ?? []) as Record<string, unknown>[]));
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);
  return items;
}

async function countRecords(
  tableName: string | undefined,
  kind: RecordKind,
  institutionId: string,
  workOrderNumber: string,
): Promise<number> {
  if (!tableName) return 0;
  const rows = await queryInstitution(tableName, institutionId);
  return rows.filter((row) => counterWorkOrders(kind, row).has(workOrderNumber)).length;
}

/** Cluster rows only (`CL_` ids); name-marker rows share the table. */
async function countClusters(institutionId: string, workOrderNumber: string): Promise<number> {
  if (!CLUSTERS_TABLE_NAME) return 0;
  const rows = await queryInstitution(CLUSTERS_TABLE_NAME, institutionId);
  return rows.filter(
    (row) => String(row.cluster_id ?? '').startsWith('CL_') && String(row.work_order_number ?? '') === workOrderNumber,
  ).length;
}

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
    const rawInstitutionId = event.pathParameters?.institutionId;
    const rawWorkOrderNumber = event.pathParameters?.workOrderNumber;

    if (!rawInstitutionId || !rawWorkOrderNumber) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'Missing institutionId or workOrderNumber in path parameters' }),
      };
    }

    const institutionId = stripWrappingQuotes(decodeURIComponent(rawInstitutionId));
    const workOrderNumber = stripWrappingQuotes(decodeURIComponent(rawWorkOrderNumber));
    const key = { institutionId, work_order_number: workOrderNumber };
    const woItem = (await docClient.send(new GetCommand({ TableName: WORK_ORDERS_TABLE_NAME, Key: key }))).Item;

    // Fast path: counters are already maintained on the work order row.
    if (woItem && COUNTER_FIELDS.every((field) => typeof woItem[field] === 'number')) {
      return respond(workOrderNumber, woItem as unknown as Counts);
    }

    // Backfill: count the live records once.
    const [requisitions, challans, returns, clusters] = await Promise.all([
      countRecords(REQUISITIONS_TABLE_NAME, 'requisition', institutionId, workOrderNumber),
      countRecords(STOCK_ISSUE_TABLE_NAME, 'challan', institutionId, workOrderNumber),
      countRecords(STOCK_RETURN_TABLE_NAME, 'return', institutionId, workOrderNumber),
      countClusters(institutionId, workOrderNumber),
    ]);
    const counts: Counts = {
      requisitions_count: requisitions,
      challans_count: challans,
      returns_count: returns,
      clusters_count: clusters,
    };

    // Save only when every source was counted, and never create a missing work order.
    const complete = Boolean(
      REQUISITIONS_TABLE_NAME && STOCK_ISSUE_TABLE_NAME && STOCK_RETURN_TABLE_NAME && CLUSTERS_TABLE_NAME,
    );
    if (woItem && complete) {
      try {
        const saved = await docClient.send(
          new UpdateCommand({
            TableName: WORK_ORDERS_TABLE_NAME,
            Key: key,
            // if_not_exists keeps a counter that is already being maintained.
            UpdateExpression: `SET ${COUNTER_FIELDS.map((f) => `${f} = if_not_exists(${f}, :${f})`).join(', ')}`,
            ConditionExpression: 'attribute_exists(work_order_number)',
            ExpressionAttributeValues: Object.fromEntries(COUNTER_FIELDS.map((f) => [`:${f}`, counts[f]])),
            ReturnValues: 'ALL_NEW',
          }),
        );
        return respond(workOrderNumber, saved.Attributes as unknown as Counts);
      } catch (backfillError) {
        console.error('[work-orders/stats] counter backfill failed', backfillError);
      }
    }

    return respond(workOrderNumber, counts);
  } catch (error) {
    return handleApiError(error, event, 'work-orders/stats');
  }
};
