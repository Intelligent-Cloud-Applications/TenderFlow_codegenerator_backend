import { PutObjectCommand } from '@aws-sdk/client-s3';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { requireManage, resolveActor } from '../../lib/auth';
import { docClient, documentsBucket, s3Client, TABLES, uploadMaxBytes, urlTtlSeconds } from '../../lib/config';
import { documentKey } from '../../lib/documents';
import { handler, HttpError, ok, parse, parseBody, pathParam } from '../../lib/http';
import { newId } from '../../lib/keys';
import { getCluster } from '../../lib/repo';
import { UploadUrlSchema } from '../../lib/schemas';

/**
 * POST /clusters/{clusterId}/documents/upload-url — step 1 of an upload.
 * The browser PUTs the file to `upload_url`, then calls POST /clusters/{clusterId}/documents.
 */
export const main = handler('clusters/document-upload-url', async (event) => {
  const clusterId = pathParam(event, 'clusterId');
  const input = parse(UploadUrlSchema, parseBody(event));
  const { institutionId } = input;
  const actor = await resolveActor(event, institutionId);
  requireManage(actor);

  const bucket = documentsBucket();
  if (!bucket) throw new HttpError(500, 'Documents bucket is not configured');
  if (input.size > uploadMaxBytes()) {
    throw new HttpError(400, `File is too large (max ${Math.round(uploadMaxBytes() / 1024 / 1024)} MB)`);
  }

  const cluster = await getCluster(institutionId, clusterId);
  const documentId = newId('DOC');
  const mimeType = input.mime_type || 'application/octet-stream';
  const s3Key = documentKey(institutionId, String(cluster.work_order_number), clusterId, documentId, input.file_name);
  const now = new Date().toISOString();

  await docClient.send(
    new PutCommand({
      TableName: TABLES.documents,
      Item: {
        cluster_id: clusterId,
        document_id: documentId,
        institutionId,
        work_order_number: cluster.work_order_number,
        doc_type: input.doc_type,
        file_name: input.file_name,
        mime_type: mimeType,
        size: input.size,
        s3_key: s3Key,
        status: 'pending',
        uploaded_by: actor.label,
        created_at: now,
      },
    }),
  );

  const expiresIn = urlTtlSeconds();
  const uploadUrl = await getSignedUrl(
    s3Client,
    new PutObjectCommand({ Bucket: bucket, Key: s3Key, ContentType: mimeType }),
    { expiresIn },
  );

  return ok({ document_id: documentId, upload_url: uploadUrl, s3_key: s3Key, expires_in: expiresIn, headers: { 'Content-Type': mimeType } }, 201);
});
