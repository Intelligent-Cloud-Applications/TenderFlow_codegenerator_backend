import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { resolveActor } from '../../lib/auth';
import { documentsBucket, s3Client, urlTtlSeconds } from '../../lib/config';
import { contentDisposition, getDocument } from '../../lib/documents';
import { handler, HttpError, ok, pathParam, queryParam, requireQuery } from '../../lib/http';

/** GET /clusters/{clusterId}/documents/{documentId}/url?institutionId[&download=1] — presigned view/download URL. */
export const main = handler('clusters/document-url', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const clusterId = pathParam(event, 'clusterId');
  const documentId = pathParam(event, 'documentId');
  await resolveActor(event, institutionId);

  const doc = await getDocument(clusterId, documentId);
  if (doc.institutionId !== institutionId || doc.status !== 'uploaded') throw new HttpError(404, 'Document not found');

  const download = ['1', 'true', 'yes'].includes(String(queryParam(event, 'download') ?? '').toLowerCase());
  const expiresIn = urlTtlSeconds();
  const url = await getSignedUrl(
    s3Client,
    new GetObjectCommand({
      Bucket: documentsBucket(),
      Key: String(doc.s3_key),
      ResponseContentDisposition: contentDisposition(String(doc.file_name), download),
      ResponseContentType: String(doc.mime_type || 'application/octet-stream'),
    }),
    { expiresIn },
  );

  return ok({ url, expires_in: expiresIn, file_name: doc.file_name, mime_type: doc.mime_type });
});
