import { allocationGroup, type AllocationChange, type LineContext, type LineSnapshot } from '../../lib/allocations';
import { requireSuperAdmin, resolveActor } from '../../lib/auth';
import { TABLES } from '../../lib/config';
import { handler, HttpError, ok, parse, parseBody, pathParam } from '../../lib/http';
import { executionTotals, roundQty } from '../../lib/money';
import { audit, getCluster, listClusterLines, toApiCluster, type Row } from '../../lib/repo';
import { AllocationSchema } from '../../lib/schemas';
import { runTransactions, type TxGroup } from '../../lib/tx';
import { assertOperable, getBoqItems, getWorkOrder } from '../../lib/work-order';

/**
 * PUT /clusters/{clusterId}/allocation — replace the cluster's BOQ allocation (Super Admin).
 * Every BOQ total is guarded so the sum across clusters never exceeds the work order qty.
 */
export const main = handler('clusters/allocation-update', async (event) => {
  const clusterId = pathParam(event, 'clusterId');
  const input = parse(AllocationSchema, parseBody(event));
  const { institutionId } = input;
  const actor = await resolveActor(event, institutionId);
  requireSuperAdmin(actor, 'change cluster allocation');

  const cluster = await getCluster(institutionId, clusterId);
  const version = Number(cluster.version) || 0;
  if (input.version !== undefined && input.version !== version) {
    throw new HttpError(409, 'This cluster was changed by someone else. Reload and try again.');
  }
  const workOrderNumber = String(cluster.work_order_number);
  assertOperable(await getWorkOrder(institutionId, workOrderNumber));

  const desired = new Map<string, number>();
  for (const line of input.lines) desired.set(line.boq_id, roundQty((desired.get(line.boq_id) ?? 0) + line.allocated_qty));
  if (![...desired.values()].some((qty) => qty > 0)) {
    throw new HttpError(400, 'A cluster must keep at least one allocated BOQ item. Delete the cluster instead.');
  }

  const current = new Map((await listClusterLines(clusterId)).map((row) => [String(row.boq_id), row]));
  const allIds = [...new Set([...current.keys(), ...desired.keys()])];
  const boq = await getBoqItems(institutionId, workOrderNumber, allIds, { allowMissing: true });

  const now = new Date().toISOString();
  const ctx: LineContext = { institutionId, workOrderNumber, clusterId, actorLabel: actor.label, now };
  const nextLines: Row[] = [];
  const groups: TxGroup[] = [];

  for (const boqId of allIds) {
    const existing = current.get(boqId);
    const b = boq.get(boqId);
    const nextAllocated = desired.get(boqId) ?? 0;
    if (!existing && !b) throw new HttpError(400, `BOQ item ${boqId} not found on work order ${workOrderNumber}`);
    const line: LineSnapshot = existing
      ? {
          boqId,
          slNo: String(existing.sl_no ?? b?.slNo ?? ''),
          itemCode: String(existing.item_code ?? b?.itemCode ?? ''),
          description: String(existing.description ?? b?.description ?? ''),
          unit: String(existing.unit ?? b?.unit ?? ''),
          rate: Number(existing.rate) || 0,
          woQty: b ? b.qty : null,
        }
      : { boqId, slNo: b!.slNo, itemCode: b!.itemCode, description: b!.description, unit: b!.unit, rate: b!.rate, woQty: b!.qty };
    const change: AllocationChange = {
      line,
      exists: Boolean(existing),
      prevAllocated: Number(existing?.allocated_qty) || 0,
      nextAllocated,
      executed: Number(existing?.executed_qty) || 0,
    };
    const group = allocationGroup(ctx, change);
    if (group) groups.push(group);
    if (nextAllocated > 0) {
      nextLines.push({
        boq_id: boqId,
        sl_no: line.slNo,
        item_code: line.itemCode,
        description: line.description,
        unit: line.unit,
        rate: line.rate,
        allocated_qty: nextAllocated,
        executed_qty: change.executed,
      });
    }
  }

  if (!groups.length) return ok({ cluster: toApiCluster(cluster, { boq_lines: nextLines }), changed: false });

  const totals = executionTotals(nextLines);
  await runTransactions(groups, [
    {
      item: {
        Update: {
          TableName: TABLES.clusters,
          Key: { institutionId, cluster_id: clusterId },
          UpdateExpression:
            'SET allocated_value = :av, executed_pct = :pct, updated_at = :now, updated_by = :by, #version = :next',
          ConditionExpression: '#version = :version',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: {
            ':av': totals.allocatedValue,
            ':pct': totals.executedPct,
            ':now': now,
            ':by': actor.label,
            ':version': version,
            ':next': version + 1,
          },
        },
      },
      reason: 'This cluster was changed by someone else. Reload and try again.',
    },
  ]);

  await audit(institutionId, actor, 'update_ClusterAllocation', workOrderNumber, `Allocation of cluster ${cluster.name} updated`, {
    cluster_id: clusterId,
    changed_lines: groups.length,
  });

  return ok({
    cluster: toApiCluster(
      { ...cluster, allocated_value: totals.allocatedValue, executed_pct: totals.executedPct, updated_at: now, updated_by: actor.label, version: version + 1 },
      { boq_lines: nextLines },
    ),
    changed: true,
  });
});
