import { resolveActor } from '../../lib/auth';
import { handler, ok, pathParam, requireQuery } from '../../lib/http';
import { getCluster, listDocuments, toApiDocument } from '../../lib/repo';

/** GET /clusters/{clusterId}/documents?institutionId — uploaded documents, newest first. */
export const main = handler('clusters/document-list', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const clusterId = pathParam(event, 'clusterId');
  await resolveActor(event, institutionId);
  await getCluster(institutionId, clusterId);

  const documents = await listDocuments(clusterId);
  return ok({ items: documents.map(toApiDocument).reverse() });
});
