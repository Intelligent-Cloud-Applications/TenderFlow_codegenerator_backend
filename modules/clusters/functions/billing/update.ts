import { requireManage, requireSuperAdmin, resolveActor } from '../../lib/auth';
import { TABLES } from '../../lib/config';
import { handler, ok, parse, parseBody, pathParam } from '../../lib/http';
import { roundMoney, toPaise } from '../../lib/money';
import { audit, getCluster, summaryItem, toApiCluster } from '../../lib/repo';
import { BillingSchema } from '../../lib/schemas';
import { runTransactions } from '../../lib/tx';

/**
 * PUT /clusters/{clusterId}/billing — manually entered billed amount (separate from the
 * calculated material cost). First entry: cluster managers; changing a saved bill: Super Admin.
 */
export const main = handler('clusters/billing-update', async (event) => {
  const clusterId = pathParam(event, 'clusterId');
  const input = parse(BillingSchema, parseBody(event));
  const { institutionId } = input;
  const actor = await resolveActor(event, institutionId);

  const cluster = await getCluster(institutionId, clusterId);
  if (cluster.billing) requireSuperAdmin(actor, 'change a saved bill');
  else requireManage(actor);

  const now = new Date().toISOString();
  const billedAmount = roundMoney(input.billed_amount);
  const billing = {
    billed_amount: billedAmount,
    bill_number: input.bill_number ?? '',
    bill_date: input.bill_date ?? '',
    remarks: input.remarks ?? '',
    updated_at: now,
    updated_by: actor.label,
  };
  const previous = Number(cluster.billed_amount) || 0;
  const version = Number(cluster.version) || 0;
  const workOrderNumber = String(cluster.work_order_number);

  await runTransactions(
    [],
    [
      {
        item: {
          Update: {
            TableName: TABLES.clusters,
            Key: { institutionId, cluster_id: clusterId },
            UpdateExpression:
              'SET billing = :billing, billed_amount = :amount, updated_at = :now, updated_by = :by, #version = :next',
            ConditionExpression: '#version = :version',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: {
              ':billing': billing,
              ':amount': billedAmount,
              ':now': now,
              ':by': actor.label,
              ':version': version,
              ':next': version + 1,
            },
          },
        },
        reason: 'This cluster was changed by someone else. Reload and try again.',
      },
      summaryItem(institutionId, workOrderNumber, {}, { billedPaise: toPaise(billedAmount) - toPaise(previous) }, now),
    ],
  );

  await audit(institutionId, actor, 'update_ClusterBilling', workOrderNumber, `Billed amount for cluster ${cluster.name} set to ${billedAmount}`, {
    cluster_id: clusterId,
    previous_billed_amount: previous,
    billed_amount: billedAmount,
    bill_number: billing.bill_number,
  });

  return ok({
    cluster: toApiCluster({ ...cluster, billing, billed_amount: billedAmount, updated_at: now, updated_by: actor.label, version: version + 1 }),
  });
});
