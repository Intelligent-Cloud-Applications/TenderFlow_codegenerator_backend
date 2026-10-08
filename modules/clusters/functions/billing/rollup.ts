import { resolveActor } from '../../lib/auth';
import { TABLES } from '../../lib/config';
import { handler, ok, queryParam, requireQuery } from '../../lib/http';
import { deptLabel, divLabel } from '../../lib/keys';
import { fromPaise, roundMoney } from '../../lib/money';
import { queryAll } from '../../lib/repo';

interface RollupNode {
  key: string;
  label: string;
  cluster_count: number;
  planned: number;
  in_progress: number;
  completed: number;
  value: number;
  material_cost: number;
  billed: number;
  balance: number;
}

const emptyNode = (key: string, label: string): RollupNode => ({
  key,
  label,
  cluster_count: 0,
  planned: 0,
  in_progress: 0,
  completed: 0,
  value: 0,
  material_cost: 0,
  billed: 0,
  balance: 0,
});

function addInto(target: RollupNode, source: RollupNode): void {
  target.cluster_count += source.cluster_count;
  target.planned += source.planned;
  target.in_progress += source.in_progress;
  target.completed += source.completed;
  target.value = roundMoney(target.value + source.value);
  target.material_cost = roundMoney(target.material_cost + source.material_cost);
  target.billed = roundMoney(target.billed + source.billed);
  target.balance = roundMoney(target.balance + source.balance);
}

/**
 * GET /clusters/rollup?institutionId[&department&division]
 * Reads one summary row per work order (not every cluster), so it stays fast at any size.
 */
export const main = handler('clusters/rollup', async (event) => {
  const institutionId = requireQuery(event, 'institutionId');
  const department = queryParam(event, 'department');
  const division = queryParam(event, 'division');
  await resolveActor(event, institutionId);

  const rows = await queryAll({
    TableName: TABLES.summaries,
    KeyConditionExpression: 'institutionId = :i',
    FilterExpression: 'cluster_count > :zero',
    ExpressionAttributeValues: { ':i': institutionId, ':zero': 0 },
  });

  const departments = new Map<string, RollupNode & { divisions: Map<string, RollupNode & { work_orders: RollupNode[] }> }>();
  const totals = emptyNode('total', 'Total');

  for (const row of rows) {
    const dept = deptLabel(String(row.department_name ?? ''));
    const div = divLabel(String(row.division ?? ''));
    if (department && dept !== department) continue;
    if (division && div !== division) continue;

    const value = roundMoney(Number(row.wo_value) || 0);
    const billed = roundMoney(fromPaise(row.billed_paise));
    const wo: RollupNode = {
      key: String(row.work_order_number),
      label: String(row.work_order_number),
      cluster_count: Number(row.cluster_count) || 0,
      planned: Number(row.status_planned) || 0,
      in_progress: Number(row.status_in_progress) || 0,
      completed: Number(row.status_completed) || 0,
      value,
      material_cost: roundMoney(fromPaise(row.material_cost_paise)),
      billed,
      balance: roundMoney(value - billed),
    };

    let deptNode = departments.get(dept);
    if (!deptNode) {
      deptNode = { ...emptyNode(dept, dept), divisions: new Map() };
      departments.set(dept, deptNode);
    }
    let divNode = deptNode.divisions.get(div);
    if (!divNode) {
      divNode = { ...emptyNode(`${dept}/${div}`, div), work_orders: [] };
      deptNode.divisions.set(div, divNode);
    }
    divNode.work_orders.push(wo);
    addInto(divNode, wo);
    addInto(deptNode, wo);
    addInto(totals, wo);
  }

  const byLabel = (a: RollupNode, b: RollupNode) => a.label.localeCompare(b.label);
  return ok({
    totals,
    departments: [...departments.values()].sort(byLabel).map(({ divisions, ...dept }) => ({
      ...dept,
      divisions: [...divisions.values()].sort(byLabel).map((div) => ({ ...div, work_orders: div.work_orders.sort(byLabel) })),
    })),
  });
});
