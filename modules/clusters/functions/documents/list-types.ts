import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { resolveActor } from '../../lib/auth';
import { DEFAULT_DOCUMENT_TYPES, docClient, TABLES } from '../../lib/config';
import { handler, ok, requireQuery } from '../../lib/http';
import { DOC_TYPES_KEY } from '../../lib/keys';

/** GET /clusters/document-types?institutionId — default types + custom types used by the institution. */
export const main = handler('clusters/document-types', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  await resolveActor(event, institutionId);

  const result = await docClient.send(
    new GetCommand({ TableName: TABLES.clusters, Key: { institutionId, cluster_id: DOC_TYPES_KEY } }),
  );
  const stored = result.Item?.doc_types;
  const custom = stored instanceof Set ? [...stored].map(String) : Array.isArray(stored) ? stored.map(String) : [];
  const defaults = [...DEFAULT_DOCUMENT_TYPES] as string[];

  return ok({
    defaults,
    custom: custom.filter((t) => !defaults.includes(t)).sort((a, b) => a.localeCompare(b)),
  });
});
