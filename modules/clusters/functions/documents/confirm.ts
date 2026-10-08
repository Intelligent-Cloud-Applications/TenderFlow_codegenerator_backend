import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { DeleteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { requireManage, resolveActor } from '../../lib/auth';
import { DEFAULT_DOCUMENT_TYPES, docClient, documentsBucket, s3Client, TABLES, uploadMaxBytes } from '../../lib/config';
import { getDocument } from '../../lib/documents';
import { handler, HttpError, ok, parse, parseBody, pathParam } from '../../lib/http';
import { DOC_TYPES_KEY } from '../../lib/keys';
import { audit, toApiDocument } from '../../lib/repo';
import { ConfirmDocumentSchema } from '../../lib/schemas';
import { runTransactions } from '../../lib/tx';

/** POST /clusters/{clusterId}/documents — step 2: confirm the S3 upload and list the document. */
export const main = handler('clusters/document-confirm', async (event) => {
  const clusterId = pathParam(event, 'clusterId');
  const input = parse(ConfirmDocumentSchema, parseBody(event));
  const { institutionId } = input;
  const actor = await resolveActor(event, institutionId);
  requireManage(actor);

  const doc = await getDocument(clusterId, input.document_id);
  if (doc.institutionId !== institutionId) throw new HttpError(404, 'Document not found');
  if (doc.status === 'uploaded') return ok({ document: toApiDocument(doc) });

  let size = Number(doc.size) || 0;
  try {
    const head = await s3Client.send(new HeadObjectCommand({ Bucket: documentsBucket(), Key: String(doc.s3_key) }));
    size = Number(head.ContentLength) || size;
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === 'NotFound' || name === 'NoSuchKey') throw new HttpError(409, 'The file has not been uploaded yet');
    throw error;
  }
  if (size > uploadMaxBytes()) {
    await s3Client.send(new DeleteObjectCommand({ Bucket: documentsBucket(), Key: String(doc.s3_key) }));
    await docClient.send(new DeleteCommand({ TableName: TABLES.documents, Key: { cluster_id: clusterId, document_id: input.document_id } }));
    throw new HttpError(400, 'File is too large');
  }

  const now = new Date().toISOString();
  await runTransactions(
    [],
    [
      {
        item: {
          Update: {
            TableName: TABLES.documents,
            Key: { cluster_id: clusterId, document_id: input.document_id },
            UpdateExpression: 'SET #status = :uploaded, size = :size, uploaded_at = :now',
            ConditionExpression: '#status = :pending',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':uploaded': 'uploaded', ':pending': 'pending', ':size': size, ':now': now },
          },
        },
        reason: 'This document was already confirmed.',
      },
      {
        item: {
          Update: {
            TableName: TABLES.clusters,
            Key: { institutionId, cluster_id: clusterId },
            UpdateExpression: 'SET updated_at = :now ADD document_count :one',
            ConditionExpression: 'attribute_exists(cluster_id)',
            ExpressionAttributeValues: { ':now': now, ':one': 1 },
          },
        },
        reason: 'Cluster not found',
      },
    ],
  );

  const docType = String(doc.doc_type);
  if (!(DEFAULT_DOCUMENT_TYPES as readonly string[]).includes(docType)) {
    await docClient
      .send(
        new UpdateCommand({
          TableName: TABLES.clusters,
          Key: { institutionId, cluster_id: DOC_TYPES_KEY },
          UpdateExpression: 'ADD doc_types :t',
          ExpressionAttributeValues: { ':t': new Set([docType]) },
        }),
      )
      .catch((error) => console.error('[clusters/document-confirm] doc type save failed', error));
  }

  await audit(institutionId, actor, 'upload_ClusterDocument', String(doc.work_order_number), `${docType} uploaded: ${doc.file_name}`, {
    cluster_id: clusterId,
    document_id: input.document_id,
  });

  return ok({ document: toApiDocument({ ...doc, status: 'uploaded', size, uploaded_at: now }) });
});
