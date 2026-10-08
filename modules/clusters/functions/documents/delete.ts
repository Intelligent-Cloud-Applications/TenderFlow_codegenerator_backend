import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { requireSuperAdmin, resolveActor } from '../../lib/auth';
import { documentsBucket, s3Client, TABLES } from '../../lib/config';
import { getDocument } from '../../lib/documents';
import { handler, HttpError, ok, pathParam, requireQuery } from '../../lib/http';
import { audit } from '../../lib/repo';
import { runTransactions, type TxItem } from '../../lib/tx';

/** DELETE /clusters/{clusterId}/documents/{documentId}?institutionId — Super Admin only. */
export const main = handler('clusters/document-delete', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const clusterId = pathParam(event, 'clusterId');
  const documentId = pathParam(event, 'documentId');
  const actor = await resolveActor(event, institutionId);
  requireSuperAdmin(actor, 'delete cluster documents');

  const doc = await getDocument(clusterId, documentId);
  if (doc.institutionId !== institutionId) throw new HttpError(404, 'Document not found');
  const now = new Date().toISOString();

  const items: TxItem[] = [
    {
      item: {
        Delete: {
          TableName: TABLES.documents,
          Key: { cluster_id: clusterId, document_id: documentId },
          ConditionExpression: 'attribute_exists(document_id)',
        },
      },
      reason: 'Document was already deleted.',
    },
  ];
  if (doc.status === 'uploaded') {
    items.push({
      item: {
        Update: {
          TableName: TABLES.clusters,
          Key: { institutionId, cluster_id: clusterId },
          UpdateExpression: 'SET updated_at = :now ADD document_count :minus',
          ConditionExpression: 'attribute_exists(cluster_id)',
          ExpressionAttributeValues: { ':now': now, ':minus': -1 },
        },
      },
      reason: 'Cluster not found',
    });
  }
  await runTransactions([], items);

  await s3Client
    .send(new DeleteObjectCommand({ Bucket: documentsBucket(), Key: String(doc.s3_key) }))
    .catch((error) => console.error('[clusters/document-delete] S3 delete failed', { key: doc.s3_key, error }));

  await audit(institutionId, actor, 'delete_ClusterDocument', String(doc.work_order_number), `${doc.doc_type} deleted: ${doc.file_name}`, {
    cluster_id: clusterId,
    document_id: documentId,
  });

  return ok({ deleted: true, document_id: documentId });
});
