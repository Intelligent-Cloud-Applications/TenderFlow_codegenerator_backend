import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from './dynamo-client';

const BOREWELL = /bore\s*-?\s*well/i;

function clustersTable(): string {
  const name = process.env.STAGE?.toLowerCase() === 'prod'
    ? process.env.CLUSTERS_TABLE
    : process.env.BETA_CLUSTERS_TABLE;
  return name?.trim() ?? '';
}

const isStrict = (): boolean => ['1', 'true', 'yes'].includes(String(process.env.CLUSTER_LINK_STRICT ?? '').toLowerCase());

export type ClusterLinkResult = { ok: true } | { ok: false; error: string };

/**
 * Normalizes `cluster_id` / `cluster_name` on a requisition / issue / return payload (mutates `record`).
 * - Non-Borewell scope (when known): cluster fields are dropped.
 * - Cluster found in the clusters table: name is taken from the record; work order must match.
 * - Cluster not found: kept as sent, unless CLUSTER_LINK_STRICT is on (then rejected).
 */
export async function applyClusterLink(
  institutionId: string,
  record: Record<string, unknown>,
): Promise<ClusterLinkResult> {
  const clusterId = String(record.cluster_id ?? '').trim();
  if (!clusterId) {
    if ('cluster_id' in record || 'cluster_name' in record) {
      record.cluster_id = '';
      record.cluster_name = '';
    }
    return { ok: true };
  }

  const scope = String(record.project_task_scope ?? record.project_type ?? '').trim();
  if (scope && !BOREWELL.test(scope)) {
    delete record.cluster_id;
    delete record.cluster_name;
    return { ok: true };
  }

  record.cluster_id = clusterId;
  record.cluster_name = String(record.cluster_name ?? '').trim();

  const table = clustersTable();
  if (!table) return isStrict() ? { ok: false, error: 'Clusters table is not configured' } : { ok: true };

  let cluster: Record<string, unknown> | undefined;
  try {
    const result = await inventoryDocClient.send(
      new GetCommand({
        TableName: table,
        Key: { institutionId, cluster_id: clusterId },
        ProjectionExpression: '#n, village, work_order_number',
        ExpressionAttributeNames: { '#n': 'name' },
      }),
    );
    cluster = result.Item;
  } catch (error) {
    if ((error as { name?: string }).name !== 'ResourceNotFoundException' || isStrict()) throw error;
    return { ok: true };
  }
  if (!cluster) {
    return isStrict() ? { ok: false, error: `Cluster ${clusterId} not found` } : { ok: true };
  }

  const wo = String(record.work_order_number ?? record.linked_work_order ?? '').trim();
  if (wo && cluster.work_order_number && String(cluster.work_order_number) !== wo) {
    return { ok: false, error: `Cluster ${cluster.name ?? clusterId} belongs to work order ${cluster.work_order_number}, not ${wo}` };
  }
  record.cluster_name = String(cluster.village ?? cluster.name ?? record.cluster_name);
  return { ok: true };
}
