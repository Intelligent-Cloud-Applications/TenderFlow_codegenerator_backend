import { executedGroup, type LineContext } from '../../lib/allocations';
import { requireManage, resolveActor } from '../../lib/auth';
import { TABLES } from '../../lib/config';
import { handler, HttpError, ok, parse, parseBody, pathParam } from '../../lib/http';
import { executionTotals, materialCost, roundQty, toPaise } from '../../lib/money';
import { audit, getCluster, listClusterLines, summaryItem, toApiCluster, toApiLine, type Row } from '../../lib/repo';
import { ExecutedSchema } from '../../lib/schemas';
import { runTransactions, type TxGroup } from '../../lib/tx';

/** PUT /clusters/{clusterId}/executed — record executed (as-built) qty; recomputes material cost. */
export const main = handler('clusters/executed-update', async (event) => {
  const clusterId = pathParam(event, 'clusterId');
  const input = parse(ExecutedSchema, parseBody(event));
  const { institutionId } = input;
  const actor = await resolveActor(event, institutionId);
  requireManage(actor);

  const cluster = await getCluster(institutionId, clusterId);
  const workOrderNumber = String(cluster.work_order_number);
  const rows = await listClusterLines(clusterId);
  const byBoq = new Map(rows.map((row) => [String(row.boq_id), row]));

  const next = new Map<string, number>();
  for (const line of input.lines) {
    const row = byBoq.get(line.boq_id);
    if (!row) throw new HttpError(400, `BOQ item ${line.boq_id} is not allocated to this cluster`);
    const allocated = Number(row.allocated_qty) || 0;
    const executed = roundQty(line.executed_qty);
    if (executed > allocated + 1e-9) {
      throw new HttpError(400, `Executed qty for "${row.description || line.boq_id}" can't exceed allocated qty (${allocated}).`);
    }
    next.set(line.boq_id, executed);
  }

  const now = new Date().toISOString();
  const ctx: LineContext = { institutionId, workOrderNumber, clusterId, actorLabel: actor.label, now };
  const groups = [...next]
    .map(([boqId, executed]) => executedGroup(ctx, byBoq.get(boqId)!, executed))
    .filter((g): g is TxGroup => g !== null);

  const nextRows: Row[] = rows.map((row) =>
    next.has(String(row.boq_id)) ? { ...row, executed_qty: next.get(String(row.boq_id)) } : row,
  );
  if (!groups.length) {
    return ok({ cluster: toApiCluster(cluster, { boq_lines: nextRows.map(toApiLine) }), changed: false });
  }

  const gstIncluded = cluster.gst_included !== false;
  const cost = materialCost(nextRows as { executed_qty?: number; rate?: number }[], gstIncluded);
  const totals = executionTotals(nextRows as { allocated_qty?: number; executed_qty?: number; rate?: number }[]);
  const version = Number(cluster.version) || 0;
  const costDeltaPaise = toPaise(cost.total) - toPaise(Number(cluster.material_cost) || 0);

  await runTransactions(groups, [
    {
      item: {
        Update: {
          TableName: TABLES.clusters,
          Key: { institutionId, cluster_id: clusterId },
          UpdateExpression:
            'SET material_cost = :mc, executed_pct = :pct, updated_at = :now, updated_by = :by, #version = :next',
          ConditionExpression: '#version = :version',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: {
            ':mc': cost.total,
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
    summaryItem(institutionId, workOrderNumber, {}, { materialPaise: costDeltaPaise }, now),
  ]);

  await audit(institutionId, actor, 'update_ClusterExecuted', workOrderNumber, `Executed qty updated for cluster ${cluster.name}`, {
    cluster_id: clusterId,
    changed_lines: groups.length,
    material_cost: cost.total,
  });

  return ok({
    cluster: toApiCluster(
      { ...cluster, material_cost: cost.total, executed_pct: totals.executedPct, updated_at: now, updated_by: actor.label, version: version + 1 },
      { boq_lines: nextRows.map(toApiLine), material_cost_breakdown: cost },
    ),
    changed: true,
  });
});
