import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { DeleteCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { docClient, documentsBucket, s3Client, TABLES } from '../../lib/config';

const KEEP_MS = 15 * 24 * 60 * 60 * 1000;

function isRecording(docType: unknown): boolean {
  return String(docType || '').trim().toLowerCase() === 'recording';
}

function isOlderThanKeepWindow(item: Record<string, unknown>, cutoffIso: string): boolean {
  const stamp = String(item.uploaded_at || item.created_at || '').trim();
  return Boolean(stamp) && stamp < cutoffIso;
}

/** EventBridge: every 3 days, drop Recording documents older than 15 days. */
export async function main(): Promise<{ scanned: number; deleted: number }> {
  const cutoffIso = new Date(Date.now() - KEEP_MS).toISOString();
  let scanned = 0;
  let deleted = 0;
  let cursor: Record<string, unknown> | undefined;

  do {
    const page = await docClient.send(
      new ScanCommand({
        TableName: TABLES.documents,
        ExclusiveStartKey: cursor,
      }),
    );
    const items = (page.Items ?? []) as Record<string, unknown>[];
    scanned += items.length;

    for (const item of items) {
      if (!isRecording(item.doc_type) || !isOlderThanKeepWindow(item, cutoffIso)) continue;
      const clusterId = String(item.cluster_id || '');
      const documentId = String(item.document_id || '');
      const institutionId = String(item.institutionId || '');
      if (!clusterId || !documentId) continue;

      if (item.s3_key) {
        await s3Client
          .send(new DeleteObjectCommand({ Bucket: documentsBucket(), Key: String(item.s3_key) }))
          .catch((error) => console.error('[purge-expired-recordings] S3 delete failed', { key: item.s3_key, error }));
      }

      await docClient.send(
        new DeleteCommand({
          TableName: TABLES.documents,
          Key: { cluster_id: clusterId, document_id: documentId },
        }),
      );

      if (item.status === 'uploaded' && institutionId) {
        await docClient
          .send(
            new UpdateCommand({
              TableName: TABLES.clusters,
              Key: { institutionId, cluster_id: clusterId },
              UpdateExpression: 'ADD document_count :minus',
              ConditionExpression: 'attribute_exists(cluster_id)',
              ExpressionAttributeValues: { ':minus': -1 },
            }),
          )
          .catch(() => undefined);
      }
      deleted += 1;
    }

    cursor = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (cursor);

  console.info('[purge-expired-recordings]', { scanned, deleted, cutoffIso });
  return { scanned, deleted };
}
