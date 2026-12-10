import { allocationGroup, type LineContext, type LineSnapshot } from '../../lib/allocations';
import { requireManage, resolveActor } from '../../lib/auth';
import { normalizeDetails } from '../../lib/cluster-record';
import { docClient, TABLES } from '../../lib/config';
import { handler, ok, parse, parseBody } from '../../lib/http';
import { instDept, instDiv, instWo, nameMarkerKey, newId, sortDate } from '../../lib/keys';
import { executionTotals, roundQty } from '../../lib/money';
import {
  assertUniqueRegNos,
  audit,
  deleteAllRows,
  listBeneficiaryRows,
  replaceBeneficiaries,
  summaryItem,
  toApiCluster,
} from '../../lib/repo';
import { CreateClusterSchema } from '../../lib/schemas';
import { runTransactions, type TxGroup } from '../../lib/tx';
import { assertOperable, getBoqItems, getWorkOrder } from '../../lib/work-order';
import { adjustWorkOrderCounter } from '../../../shared/work-order-counters';

export const main = handler('clusters/create', async (event) => {
  const input = parse(CreateClusterSchema, parseBody(event));
  const { institutionId } = input;
  const actor = await resolveActor(event, institutionId);
  requireManage(actor);

  const wo = await getWorkOrder(institutionId, input.work_order_number);
  assertOperable(wo);
  const beneficiaries = input.beneficiaries ?? [];
  assertUniqueRegNos(beneficiaries);

  const requested = new Map<string, number>();
  for (const line of input.boq_lines) {
    requested.set(line.boq_id, roundQty((requested.get(line.boq_id) ?? 0) + line.allocated_qty));
  }
  const boq = await getBoqItems(institutionId, wo.workOrderNumber, [...requested.keys()]);

  const clusterId = newId('CL');
  const now = new Date().toISOString();
  const ctx: LineContext = { institutionId, workOrderNumber: wo.workOrderNumber, clusterId, actorLabel: actor.label, now };

  const lines = [...requested].map(([boqId, qty]) => {
    const b = boq.get(boqId)!;
    const snapshot: LineSnapshot = {
      boqId,
      slNo: b.slNo,
      itemCode: b.itemCode,
      description: b.description,
      unit: b.unit,
      rate: b.rate,
      woQty: b.qty,
    };
    return { snapshot, qty };
  });
  const groups = lines
    .map(({ snapshot, qty }) =>
      allocationGroup(ctx, { line: snapshot, exists: false, prevAllocated: 0, nextAllocated: qty, executed: 0 }),
    )
    .filter((g): g is TxGroup => g !== null);

  const details = normalizeDetails(input);
  const status = input.status ?? 'requested';
  const totals = executionTotals(lines.map((l) => ({ allocated_qty: l.qty, executed_qty: 0, rate: l.snapshot.rate })));
  const surveyDate = String(details.survey_date ?? '');
  const item: Record<string, unknown> = {
    institutionId,
    cluster_id: clusterId,
    work_order_number: wo.workOrderNumber,
    inst_wo: instWo(institutionId, wo.workOrderNumber),
    department_name: wo.departmentName,
    division: wo.division,
    inst_dept: instDept(institutionId, wo.departmentName),
    inst_div: instDiv(institutionId, wo.departmentName, wo.division),
    project_type: wo.projectType,
    gst_included: wo.gstIncluded,
    code: '',
    subdivision: '',
    section: '',
    gram_panchayat: '',
    village: '',
    feeder: '',
    surveyed_by: '',
    survey_date: '',
    remarks: '',
    scope_items: [],
    ...details,
    status,
    name_lower: String(details.name).toLowerCase(),
    sort_date: sortDate(surveyDate, now, clusterId),
    beneficiary_count: beneficiaries.length,
    document_count: 0,
    allocated_value: totals.allocatedValue,
    material_cost: 0,
    executed_pct: 0,
    created_at: now,
    created_by: actor.label,
    updated_at: now,
    updated_by: actor.label,
    version: 1,
  };

  if (beneficiaries.length) await replaceBeneficiaries(institutionId, clusterId, beneficiaries);
  try {
    await runTransactions(groups, [
      {
        item: {
          Put: {
            TableName: TABLES.clusters,
            Item: { institutionId, cluster_id: nameMarkerKey(wo.workOrderNumber, String(details.name)), target_cluster_id: clusterId },
            ConditionExpression: 'attribute_not_exists(cluster_id)',
          },
        },
        reason: `A cluster named "${details.name}" already exists on this work order.`,
      },
      {
        item: { Put: { TableName: TABLES.clusters, Item: item, ConditionExpression: 'attribute_not_exists(cluster_id)' } },
        reason: 'Cluster could not be created. Please retry.',
      },
      summaryItem(
        institutionId,
        wo.workOrderNumber,
        { departmentName: wo.departmentName, division: wo.division, projectType: wo.projectType, value: wo.value, gstIncluded: wo.gstIncluded },
        { clusters: 1, status: { [status]: 1 } },
        now,
      ),
    ]);
  } catch (error) {
    if (beneficiaries.length) {
      const rows = await listBeneficiaryRows(clusterId).catch(() => []);
      await deleteAllRows(TABLES.beneficiaries, rows, (r) => ({ cluster_id: clusterId, beneficiary_key: r.beneficiary_key })).catch(() => undefined);
    }
    throw error;
  }

  await adjustWorkOrderCounter(docClient, institutionId, wo.workOrderNumber, 'clusters_count', 1);

  await audit(institutionId, actor, 'create_Cluster', wo.workOrderNumber, `Cluster ${details.name} created`, {
    cluster_id: clusterId,
    boq_lines: lines.length,
  });

  return ok(
    {
      cluster: toApiCluster(item, {
        boq_lines: lines.map(({ snapshot, qty }) => ({
          boq_id: snapshot.boqId,
          sl_no: snapshot.slNo,
          item_code: snapshot.itemCode,
          description: snapshot.description,
          unit: snapshot.unit,
          rate: snapshot.rate,
          allocated_qty: qty,
          executed_qty: 0,
        })),
        beneficiaries: beneficiaries.map((b) => ({ name: b.name.toUpperCase(), reg_no: (b.reg_no ?? '').toUpperCase() })),
        documents: [],
      }),
    },
    201,
  );
});
