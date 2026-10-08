import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { docClient, TABLES } from './config';
import { HttpError } from './http';
import type { Row } from './repo';

export async function getDocument(clusterId: string, documentId: string): Promise<Row> {
  const result = await docClient.send(
    new GetCommand({ TableName: TABLES.documents, Key: { cluster_id: clusterId, document_id: documentId }, ConsistentRead: true }),
  );
  if (!result.Item) throw new HttpError(404, 'Document not found');
  return result.Item as Row;
}

export function safeFileName(name: string): string {
  const cleaned = name.replace(/[\\/]+/g, '_').replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, '_');
  return cleaned.slice(-120) || 'file';
}

export function documentKey(institutionId: string, workOrderNumber: string, clusterId: string, documentId: string, fileName: string): string {
  const wo = workOrderNumber.replace(/[^\w.\-]+/g, '_');
  return `clusters/${institutionId}/${wo}/${clusterId}/${documentId}/${safeFileName(fileName)}`;
}

/** RFC 6266 / 5987 Content-Disposition that survives non-ASCII file names. */
export function contentDisposition(fileName: string, download: boolean): string {
  const ascii = fileName.replace(/[^\x20-\x7e]+/g, '_').replace(/"/g, "'");
  return `${download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}
