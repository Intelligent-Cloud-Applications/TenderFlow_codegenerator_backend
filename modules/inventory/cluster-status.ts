import { QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { inventoryDocClient } from './dynamo-client';

/**
 * Cluster status follows its material flow:
 *   requested        – nothing issued yet
 *   partially_issued – something issued, less than requested
 *   issued           – everything requested has been issued
 * Requested = qty on the cluster's requisitions; issued = qty on the cluster's issue challans.
 */
type Row = Record<string, unknown>;
const isProd = () => process.env.STAGE?.toLowerCase() === 'prod';
const table = (prod: string, beta: string) => String((isProd() ? process.env[prod] : process.env[beta]) ?? '').trim();
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const text = (v: unknown) => String(v ?? '').trim();

function inactive(row: Row): boolean {
  const s = text(row.status).toLowerCase();
  return row.is_draft === true || s.includes('draft') || s.includes('cancel') || s.includes('reject');
}

async function queryAll(tableName: string, institutionId: string): Promise<Row[]> {
  const out: Row[] = [];
  let key: Row | undefined;
  do {
    const page = await inventoryDocClient.send(new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: 'institutionId = :i',
      ExpressionAttributeValues: { ':i': institutionId },
      ExclusiveStartKey: key,
    }));
    out.push(...((page.Items ?? []) as Row[]));
    key = page.LastEvaluatedKey as Row | undefined;
  } while (key);
  return out;
}

export function deriveClusterStatus(requested: number, issued: number): 'requested' | 'issued' | 'partially_issued' {
  if (issued <= 0) return 'requested';
  if (requested > 0 && issued + 1e-9 < requested) return 'partially_issued';
  return 'issued';
}

/** Recomputes the status of every cluster of the institution and saves the ones that changed. */
export async function syncClusterStatuses(institutionId: string): Promise<void> {
  const reqTable = table('STOCK_REQUISITION_TABLE', 'BETA_STOCK_REQUISITION_TABLE');
  const issueTable = table('STOCK_ISSUE_TABLE', 'BETA_STOCK_ISSUE_TABLE');
  const clusterTable = table('CLUSTERS_TABLE', 'BETA_CLUSTERS_TABLE');
  if (!institutionId || !reqTable || !issueTable || !clusterTable) return;

  const [requisitions, issues, clusters] = await Promise.all([
    queryAll(reqTable, institutionId),
    queryAll(issueTable, institutionId),
    queryAll(clusterTable, institutionId),
  ]);

  const requested = new Map<string, number>();
  for (const r of requisitions) {
    const id = text(r.cluster_id);
    if (!id || inactive(r)) continue;
    const lines = Array.isArray(r.items) ? (r.items as Row[]) : [];
    const qty = lines.reduce((sum, l) => sum + num(l.qty ?? l.req_qty ?? l.requested_qty), 0);
    requested.set(id, (requested.get(id) ?? 0) + qty);
  }
  const issued = new Map<string, number>();
  for (const c of issues) {
    const id = text(c.cluster_id);
    if (!id || inactive(c)) continue;
    const lines = Array.isArray(c.materials) ? (c.materials as Row[]) : [];
    const qty = lines.reduce((sum, l) => sum + num(l.qty_issued ?? l.qty), 0);
    issued.set(id, (issued.get(id) ?? 0) + qty);
  }

  await promoteWorkOrdersInProgress(institutionId, [...requisitions, ...issues]);

  for (const cluster of clusters) {
    const id = text(cluster.cluster_id);
    if (!id) continue;
    const next = deriveClusterStatus(requested.get(id) ?? 0, issued.get(id) ?? 0);
    if (text(cluster.status) === next) continue;
    try {
      await inventoryDocClient.send(new UpdateCommand({
        TableName: clusterTable,
        Key: { institutionId, cluster_id: id },
        UpdateExpression: 'SET #s = :s, status_updated_at = :t',
        ConditionExpression: 'attribute_exists(cluster_id)',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':s': next, ':t': new Date().toISOString() },
      }));
    } catch (error) {
      console.warn('cluster status sync failed', id, error);
    }
  }
}

/**
 * A verified / not-started work order moves to In-Progress once it has an active
 * requisition or issue challan. Later stages (inProgress, completed) are never touched.
 */
async function promoteWorkOrdersInProgress(institutionId: string, rows: Row[]): Promise<void> {
  const woTable = table('WORK_ORDERS_TABLE', 'BETA_WORK_ORDERS_TABLE');
  if (!woTable) return;
  const numbers = new Set<string>();
  for (const r of rows) {
    const wo = text(r.work_order_number);
    if (wo && !inactive(r)) numbers.add(wo);
  }
  for (const wo of numbers) {
    try {
      await inventoryDocClient.send(new UpdateCommand({
        TableName: woTable,
        Key: { institutionId, work_order_number: wo },
        UpdateExpression: 'SET #s = :next, status_updated_at = :t',
        ConditionExpression: 'attribute_exists(work_order_number) AND #s IN (:v, :ns)',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':next': 'inProgress', ':v': 'verified', ':ns': 'notStarted', ':t': new Date().toISOString() },
      }));
    } catch (error) {
      if ((error as { name?: string })?.name !== 'ConditionalCheckFailedException') {
        console.warn('work order status promote failed', wo, error);
      }
    }
  }
}

function institutionOf(event: APIGatewayProxyEvent): string {
  const fromPath = text(event.pathParameters?.institutionId);
  if (fromPath) return fromPath;
  const fromQuery = text(event.queryStringParameters?.institutionId);
  if (fromQuery) return fromQuery;
  try {
    const body = event.body ? JSON.parse(event.body) : {};
    return text(body.institutionId ?? body.institution_id);
  } catch {
    return '';
  }
}

/** Wraps a write handler: after a successful write, refreshes the institution's cluster statuses. */
export function withClusterStatusSync(
  handler: (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>,
) {
  return async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    const result = await handler(event);
    if (result.statusCode < 300) {
      try {
        await syncClusterStatuses(institutionOf(event));
      } catch (error) {
        console.warn('cluster status sync skipped', error);
      }
    }
    return result;
  };
}
