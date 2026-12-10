// One-off: recompute cluster statuses for every institution. Usage: STAGE=dev npx tsx --env-file=.env scripts/sync-cluster-statuses.ts
import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../modules/inventory/dynamo-client';
import { syncClusterStatuses } from '../modules/inventory/cluster-status';

const table = process.env.STAGE === 'prod' ? process.env.CLUSTERS_TABLE : (process.env.BETA_CLUSTERS_TABLE || 'beta_tenderflow_clusters');
async function run() {
const ids = new Set<string>();
let key: Record<string, unknown> | undefined;
do {
  const page = await inventoryDocClient.send(new ScanCommand({ TableName: table, ProjectionExpression: 'institutionId', ExclusiveStartKey: key }));
  (page.Items ?? []).forEach((i) => ids.add(String(i.institutionId)));
  key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
} while (key);
for (const id of ids) { await syncClusterStatuses(id); console.log('synced', id); }
}
run().catch((e) => { console.error(e); process.exit(1); });
