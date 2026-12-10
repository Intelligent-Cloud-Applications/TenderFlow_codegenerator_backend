import { requireSuperAdmin, resolveActor } from '../../lib/auth';
import { normalizeDetails } from '../../lib/cluster-record';
import { TABLES, type ClusterStatus } from '../../lib/config';
import { handler, HttpError, ok, parse, parseBody, pathParam } from '../../lib/http';
import { nameMarkerKey, sortDate } from '../../lib/keys';
import {
  assertUniqueRegNos,
  audit,
  getCluster,
  replaceBeneficiaries,
  setClause,
  summaryItem,
  toApiCluster,
} from '../../lib/repo';
import { UpdateClusterSchema } from '../../lib/schemas';
import { runTransactions, type TxItem } from '../../lib/tx';

/** PUT /clusters/{clusterId} — edit details, scope and beneficiaries (Super Admin). */
export const main = handler('clusters/update', async (event) => {
  const clusterId = pathParam(event, 'clusterId');
  const input = parse(UpdateClusterSchema, parseBody(event));
  const { institutionId } = input;
  const actor = await resolveActor(event, institutionId);
  requireSuperAdmin(actor, 'edit clusters');

  const cluster = await getCluster(institutionId, clusterId);
  const version = Number(cluster.version) || 0;
  if (input.version !== undefined && input.version !== version) {
    throw new HttpError(409, 'This cluster was changed by someone else. Reload and try again.');
  }
  if (input.beneficiaries) assertUniqueRegNos(input.beneficiaries);

  const workOrderNumber = String(cluster.work_order_number);
  const now = new Date().toISOString();
  const details = normalizeDetails(input);
  // Status is computed from requisitions and issue challans (inventory cluster-status sync).
  delete details.status;
  const fields: Record<string, unknown> = { ...details, updated_at: now, updated_by: actor.label };
  if (input.beneficiaries) fields.beneficiary_count = input.beneficiaries.length;
  if (details.survey_date !== undefined) {
    fields.sort_date = sortDate(String(details.survey_date), String(cluster.created_at), clusterId);
  }

  const finalItems: TxItem[] = [];
  const oldName = String(cluster.name ?? '');
  const newName = details.name !== undefined ? String(details.name) : oldName;
  if (newName.toLowerCase() !== oldName.toLowerCase()) {
    fields.name_lower = newName.toLowerCase();
    finalItems.push(
      {
        item: {
          Put: {
            TableName: TABLES.clusters,
            Item: { institutionId, cluster_id: nameMarkerKey(workOrderNumber, newName), target_cluster_id: clusterId },
            ConditionExpression: 'attribute_not_exists(cluster_id)',
          },
        },
        reason: `A cluster named "${newName}" already exists on this work order.`,
      },
      {
        item: { Delete: { TableName: TABLES.clusters, Key: { institutionId, cluster_id: nameMarkerKey(workOrderNumber, oldName) } } },
        reason: 'Cluster name could not be changed. Please retry.',
      },
    );
  }

  const oldStatus = String(cluster.status) as ClusterStatus;
  const newStatus = (details.status as ClusterStatus | undefined) ?? oldStatus;
  if (newStatus !== oldStatus) {
    finalItems.push(
      summaryItem(institutionId, workOrderNumber, {}, { status: { [oldStatus]: -1, [newStatus]: 1 } as Record<ClusterStatus, number> }, now),
    );
  }

  const set = setClause(fields);
  finalItems.push({
    item: {
      Update: {
        TableName: TABLES.clusters,
        Key: { institutionId, cluster_id: clusterId },
        UpdateExpression: `SET ${set.clause}, #version = :nextVersion`,
        ConditionExpression: '#version = :version',
        ExpressionAttributeNames: { ...set.names, '#version': 'version' },
        ExpressionAttributeValues: { ...set.values, ':version': version, ':nextVersion': version + 1 },
      },
    },
    reason: 'This cluster was changed by someone else. Reload and try again.',
  });

  await runTransactions([], finalItems);
  if (input.beneficiaries) await replaceBeneficiaries(institutionId, clusterId, input.beneficiaries);

  await audit(institutionId, actor, 'update_Cluster', workOrderNumber, `Cluster ${newName} updated`, {
    cluster_id: clusterId,
    fields: Object.keys(details),
  });

  return ok({ cluster: toApiCluster({ ...cluster, ...fields, version: version + 1 }) });
});
