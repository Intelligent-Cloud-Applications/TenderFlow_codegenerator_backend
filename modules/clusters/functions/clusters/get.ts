import { resolveActor } from '../../lib/auth';
import { handler, ok, pathParam, requireQuery } from '../../lib/http';
import {
  getCluster,
  listBeneficiaryRows,
  listClusterLines,
  listDocuments,
  toApiBeneficiary,
  toApiCluster,
  toApiDocument,
  toApiLine,
} from '../../lib/repo';

/** GET /clusters/{clusterId}?institutionId — cluster with BOQ lines, documents and beneficiaries. */
export const main = handler('clusters/get', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const clusterId = pathParam(event, 'clusterId');
  await resolveActor(event, institutionId);

  const cluster = await getCluster(institutionId, clusterId);
  const [lines, documents, beneficiaries] = await Promise.all([
    listClusterLines(clusterId),
    listDocuments(clusterId),
    listBeneficiaryRows(clusterId),
  ]);

  return ok({
    cluster: toApiCluster(cluster, {
      boq_lines: lines.map(toApiLine).sort((a, b) =>
        String(a.sl_no).localeCompare(String(b.sl_no), undefined, { numeric: true }),
      ),
      documents: documents.map(toApiDocument),
      beneficiaries: beneficiaries.map(toApiBeneficiary),
    }),
  });
});
