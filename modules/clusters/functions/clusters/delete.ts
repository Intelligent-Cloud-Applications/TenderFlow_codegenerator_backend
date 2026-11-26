import { DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { releaseLineGroup, type LineContext } from '../../lib/allocations';
import { requireSuperAdmin, resolveActor } from '../../lib/auth';
import { docClient, documentsBucket, s3Client, TABLES, type ClusterStatus } from '../../lib/config';
import { handler, HttpError, ok, pathParam, queryParam, requireQuery } from '../../lib/http';
import { nameMarkerKey } from '../../lib/keys';
import { toPaise } from '../../lib/money';
import {
  audit,
  deleteAllRows,
  getCluster,
  listBeneficiaryRows,
  listClusterLines,
  listDocuments,
  summaryItem,
} from '../../lib/repo';
import { runTransactions } from '../../lib/tx';
import { adjustWorkOrderCounter } from '../../../shared/work-order-counters';

/**
 * DELETE /clusters/{clusterId}?institutionId[&confirm_name]
 * Releases the BOQ allocation and removes documents + beneficiaries. When execution has
 * started, `confirm_name` must match the cluster name.
 */
export const main = handler('clusters/delete', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const clusterId = pathParam(event, 'clusterId');
  const actor = await resolveActor(event, institutionId);
  requireSuperAdmin(actor, 'delete clusters');

  const cluster = await getCluster(institutionId, clusterId);
  const lines = await listClusterLines(clusterId);
  const name = String(cluster.name ?? '');
  const executionStarted = lines.some((l) => Number(l.executed_qty) > 0);
  if (executionStarted && (queryParam(event, 'confirm_name') ?? '').toLowerCase() !== name.toLowerCase()) {
    throw new HttpError(400, `This cluster has executed quantity. Pass confirm_name="${name}" to delete it.`);
  }

  const workOrderNumber = String(cluster.work_order_number);
  const now = new Date().toISOString();
  const ctx: LineContext = { institutionId, workOrderNumber, clusterId, actorLabel: actor.label, now };
  const status = String(cluster.status) as ClusterStatus;

  await runTransactions(
    lines.map((row) => releaseLineGroup(ctx, row)),
    [
      {
        item: {
          Delete: {
            TableName: TABLES.clusters,
            Key: { institutionId, cluster_id: clusterId },
            ConditionExpression: '#version = :version',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':version': Number(cluster.version) || 0 },
          },
        },
        reason: 'This cluster was changed by someone else. Reload and try again.',
      },
      {
        item: { Delete: { TableName: TABLES.clusters, Key: { institutionId, cluster_id: nameMarkerKey(workOrderNumber, name) } } },
        reason: 'Cluster could not be deleted. Please retry.',
      },
      summaryItem(
        institutionId,
        workOrderNumber,
        {},
        {
          clusters: -1,
          status: { [status]: -1 } as Record<ClusterStatus, number>,
          materialPaise: -toPaise(Number(cluster.material_cost) || 0),
          billedPaise: -toPaise(Number(cluster.billed_amount) || 0),
        },
        now,
      ),
    ],
  );

  await adjustWorkOrderCounter(docClient, institutionId, workOrderNumber, 'clusters_count', -1);

  const [documents, beneficiaries] = await Promise.all([
    listDocuments(clusterId, true),
    listBeneficiaryRows(clusterId),
  ]);
  try {
    const keys = documents.map((d) => ({ Key: String(d.s3_key) })).filter((k) => k.Key);
    for (let i = 0; i < keys.length; i += 1000) {
      await s3Client.send(new DeleteObjectsCommand({ Bucket: documentsBucket(), Delete: { Objects: keys.slice(i, i + 1000), Quiet: true } }));
    }
    await deleteAllRows(TABLES.documents, documents, (r) => ({ cluster_id: clusterId, document_id: r.document_id }));
    await deleteAllRows(TABLES.beneficiaries, beneficiaries, (r) => ({ cluster_id: clusterId, beneficiary_key: r.beneficiary_key }));
  } catch (error) {
    console.error('[clusters/delete] cleanup of documents/beneficiaries failed', { clusterId, error });
  }

  await audit(institutionId, actor, 'delete_Cluster', workOrderNumber, `Cluster ${name} deleted`, {
    cluster_id: clusterId,
    execution_started: executionStarted,
    released_lines: lines.length,
  });

  return ok({ deleted: true, cluster_id: clusterId });
});
