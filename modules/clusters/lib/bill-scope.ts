import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { ClusterInfo } from './bills';
import { docClient, TABLES } from './config';
import { HttpError } from './http';
import { instWo } from './keys';
import { getCluster, listClusterLines } from './repo';

async function workOrderHasClusters(institutionId: string, workOrderNumber: string): Promise<boolean> {
  const page = await docClient.send(
    new QueryCommand({
      TableName: TABLES.clusters,
      IndexName: 'inst_wo-sort_date-index',
      KeyConditionExpression: 'inst_wo = :k',
      ExpressionAttributeValues: { ':k': instWo(institutionId, workOrderNumber) },
      Limit: 1,
    }),
  );
  return (page.Items?.length ?? 0) > 0;
}

/**
 * Clusters a bill covers, with their allocated BOQ qty. Work orders with clusters must name at least one;
 * work orders without clusters are billed as a whole (empty map).
 */
export async function resolveBillClusters(
  institutionId: string,
  workOrderNumber: string,
  clusterIds: string[],
): Promise<Map<string, ClusterInfo>> {
  const unique = [...new Set(clusterIds)];
  const result = new Map<string, ClusterInfo>();
  if (!unique.length) {
    if (await workOrderHasClusters(institutionId, workOrderNumber)) {
      throw new HttpError(400, 'This work order has clusters. Select the cluster(s) to bill.');
    }
    return result;
  }

  const loaded = await Promise.all(
    unique.map(async (id) => {
      const [cluster, lines] = await Promise.all([getCluster(institutionId, id), listClusterLines(id)]);
      return { id, cluster, lines };
    }),
  );
  for (const { id, cluster, lines } of loaded) {
    if (String(cluster.work_order_number) !== workOrderNumber) {
      throw new HttpError(400, `Cluster ${String(cluster.name ?? id)} belongs to another work order`);
    }
    const allocated = new Map<string, number>();
    for (const line of lines) allocated.set(String(line.boq_id), Number(line.allocated_qty) || 0);
    result.set(id, { name: String(cluster.name ?? ''), village: String(cluster.village ?? ''), allocated });
  }
  return result;
}
