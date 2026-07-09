/**
 * Seed snake_case beta data for multiple departments × multiple divisions.
 * Uses production-style IDs and names (no "seed" placeholders).
 * Run: npm run beta:seed:confirm
 */
import { BETA_TABLES, INSTITUTION_ID } from './lib/beta-tables';
import { batchPut, createDocClient, nowIso, scanAll } from './lib/dynamo-helpers';
import { argValue, isConfirmed } from './lib/parse-args';
import type { SeedItem } from './lib/seed-beta-types';
import {
  CREATED_BY,
  DRIVER_NAMES,
  GROUP_NAMES,
  SUPERVISOR_NAMES,
  VENDOR_PROFILES,
  formatRequisitionId,
  formatChallanId,
  formatReturnId,
  challanTimestamps,
  returnTimestamps,
  groupWorkOrderNo,
  numericWoNumber,
  pad2,
  pad3,
  pickAt,
  requisitionTimestamps,
} from './lib/seed-realistic-constants';
import { buildVisualizationBulkData, ANGUL_EXTRA_RETURN_COUNT, BULK_ISSUE_COUNT, BULK_REQ_COUNT, BULK_RETURN_COUNT, BULK_WO_COUNT } from './lib/seed-visualization-bulk';

/** Division + bulk requisition count (for date spreading). */
const TOTAL_REQUISITIONS = 10 + BULK_REQ_COUNT;
/** Division (~10) + bulk issue challans. */
const TOTAL_CHALLANS = 10 + BULK_ISSUE_COUNT;
/** Division (~12) + bulk returns + Angul site extras. */
const TOTAL_RETURNS = 12 + BULK_RETURN_COUNT + ANGUL_EXTRA_RETURN_COUNT;

const WO_STATUSES = [
  'draft',
  'pending',
  'boqPending',
  'verified',
  'inProgress',
  'notStarted',
  'completed',
] as const;

type WoStatus = (typeof WO_STATUSES)[number];

interface DivisionPlan {
  division: string;
  slug: string;
  statuses: WoStatus[];
  full_chain: boolean;
  partial_chain: boolean;
}

interface DeptProfile {
  code: string;
  department_name: string;
  scheme_name: string;
  block_name: string;
  location: string;
  site_name: string;
  requesting_location: string;
  operation_location: string;
  store_main: string;
  store_other: string;
  contractor_name: string;
  project_type: string;
  /** Base numeric WO number (prod style: 3094, 3150, etc.) */
  wo_number_base: number;
  group_id: string;
  group_name: string;
  divisions: DivisionPlan[];
  vendors: {
    draft: { id: string; name: string };
    pending: { id: string; name: string };
    approved: { id: string; name: string };
  };
}

const DEPARTMENTS: DeptProfile[] = [
  {
    code: '27',
    department_name: 'OLIC',
    scheme_name: 'OLIC BOREWELL',
    block_name: 'BELPADA,KHAPRAKHOL,PATNAGARH',
    location: 'KALAHANDI DISTRICT',
    site_name: 'BALANGIR',
    requesting_location: 'BHAWANIPATNA',
    operation_location: 'bwp1',
    store_main: 'BWP6YVH',
    store_other: 'BWP20LU',
    contractor_name: 'PABITRA ELECTRICALS PVT LTD',
    project_type: 'OLIC',
    wo_number_base: 3080,
    group_id: 'GRP-OLIC-001',
    group_name: 'BENUDHARA',
    divisions: [
      {
        division: 'OLIC-DIV-1',
        slug: '01',
        statuses: [...WO_STATUSES],
        full_chain: true,
        partial_chain: false,
      },
      {
        division: 'OLIC-DIV-2',
        slug: '02',
        statuses: ['verified', 'inProgress', 'completed'],
        full_chain: false,
        partial_chain: true,
      },
      {
        division: 'OLIC-DIV-3',
        slug: '03',
        statuses: ['draft', 'pending', 'boqPending', 'notStarted'],
        full_chain: false,
        partial_chain: false,
      },
    ],
    vendors: {
      draft: { id: VENDOR_PROFILES[0].id, name: VENDOR_PROFILES[0].name },
      pending: { id: VENDOR_PROFILES[1].id, name: VENDOR_PROFILES[1].name },
      approved: { id: VENDOR_PROFILES[2].id, name: VENDOR_PROFILES[2].name },
    },
  },
  {
    code: '28',
    department_name: 'OLIC/RL',
    scheme_name: 'OLIC/RL',
    block_name: 'TH.RAMPUR KALAHANDI',
    location: 'KALAHANDI DISTRICT',
    site_name: 'ADRI',
    requesting_location: 'TH-RAMPUR',
    operation_location: 'bwp1',
    store_main: 'BWP6YVH',
    store_other: 'BWPOTHH',
    contractor_name: 'PABITRA ELECTRICALS PVT LTD',
    project_type: 'OLIC/RL',
    wo_number_base: 3160,
    group_id: 'GRP-OLICRL-001',
    group_name: 'UPENDRA NAIK',
    divisions: [
      {
        division: 'OLICRL-DIV-1',
        slug: '01',
        statuses: [...WO_STATUSES],
        full_chain: true,
        partial_chain: false,
      },
      {
        division: 'OLICRL-DIV-2',
        slug: '02',
        statuses: ['verified', 'inProgress', 'completed'],
        full_chain: false,
        partial_chain: true,
      },
      {
        division: 'OLICRL-DIV-3',
        slug: '03',
        statuses: ['draft', 'pending', 'boqPending', 'notStarted'],
        full_chain: false,
        partial_chain: false,
      },
    ],
    vendors: {
      draft: { id: VENDOR_PROFILES[3].id, name: VENDOR_PROFILES[3].name },
      pending: { id: VENDOR_PROFILES[4].id, name: VENDOR_PROFILES[4].name },
      approved: { id: VENDOR_PROFILES[5].id, name: VENDOR_PROFILES[5].name },
    },
  },
];

function parseArgs() {
  const args = process.argv.slice(2);
  return {
    confirm: isConfirmed(args),
    institution: argValue(args, '--institution', INSTITUTION_ID),
  };
}

async function pickItems(
  docClient: ReturnType<typeof createDocClient>,
  institution: string,
  offset: number,
  count: number,
): Promise<SeedItem[]> {
  const itemsTable = BETA_TABLES.find((t) => t.entity === 'items')!.tableName;
  const rows = await scanAll(docClient, itemsTable, institution);
  const withStock = rows
    .filter((r) => Number(r.item_qty ?? 0) > 0)
    .sort((a, b) => Number(b.item_qty ?? 0) - Number(a.item_qty ?? 0));
  const pool = withStock.length >= offset + count ? withStock : rows;
  const picked = pool.slice(offset, offset + count).map((r) => ({
    item_id: String(r.item_id),
    item_name: String(r.item_name || 'Unknown item'),
    item_unit: String(r.item_unit || r.unit || 'Nos'),
    item_rate: Number(r.item_rate ?? r.rate ?? 100) || 100,
    item_qty: Number(r.item_qty ?? 0),
    category: String(r.category || ''),
  }));
  if (picked.length === 0) {
    throw new Error(`No items for ${institution} at offset ${offset}`);
  }
  return picked;
}

function woNumber(dept: DeptProfile, div: DivisionPlan, status: WoStatus): string {
  const divIdx = dept.divisions.indexOf(div);
  const statusIdx = div.statuses.indexOf(status);
  const offset = divIdx * 20 + statusIdx + 1;
  return numericWoNumber(dept.wo_number_base, offset);
}

function woRow(
  i: string,
  dept: DeptProfile,
  div: DivisionPlan,
  status: WoStatus,
  ts: string,
) {
  const wo = woNumber(dept, div, status);
  const divIdx = dept.divisions.indexOf(div);
  return {
    institutionId: i,
    work_order_number: wo,
    status,
    department_name: dept.department_name,
    division: div.division,
    contractor_name: dept.contractor_name,
    project_type: dept.project_type,
    location: dept.location,
    block_name: dept.block_name,
    scheme_name: dept.scheme_name,
    wo_date: '2026-06-01',
    tender_notice_number: `TN-${dept.code}-${pad2(divIdx + 1)}-2026`,
    completion_date: status === 'completed' ? '2026-05-30' : '2026-12-31',
    tender_value: 5000000,
    tender_quote: 4800000,
    work_order_value: 4500000,
    cgst: 9,
    sgst: 9,
    gross_value: 5310000,
    is_gst_included: true,
    operation_location: dept.operation_location,
    created_by: CREATED_BY,
    created_at: ts,
    updated_at: ts,
  };
}

function boqLine(i: string, wo: string, idx: number, item: SeedItem, ts: string) {
  const qty = 100;
  const rate = item.item_rate;
  return {
    institutionId: i,
    boq_id: `${wo}-BOQ-${pad2(idx)}`,
    work_order_number: wo,
    boq_type: 'supply' as const,
    sl_no: String(idx),
    item_id: item.item_id,
    item_description: item.item_name,
    unit: item.item_unit,
    quantity: qty,
    rate,
    amount: qty * rate,
    selection_type: 'item',
    status: 'active',
    created_at: ts,
    updated_at: ts,
  };
}

function reqMat(item: SeedItem, reqQty: number) {
  return {
    item_id: item.item_id,
    description: item.item_name,
    unit: item.item_unit,
    rate: item.item_rate,
    req_qty: reqQty,
    boq_qty: 100,
    stock_avail: item.item_qty,
    amount: item.item_rate * reqQty,
  };
}

function issueMat(item: SeedItem, reqQty: number, issued: number, draftQty?: number) {
  return {
    item_id: item.item_id,
    item_name: item.item_name,
    unit: item.item_unit,
    rate: item.item_rate,
    req_qty: reqQty,
    qty_issued: issued,
    ...(draftQty !== undefined ? { draft_qty_issued: draftQty } : {}),
    amount: item.item_rate * issued,
    remarks: '',
  };
}

function returnMat(item: SeedItem, qty: number) {
  return {
    item_id: item.item_id,
    item_name: item.item_name,
    unit: item.item_unit,
    rate: item.item_rate,
    qty_returned: qty,
    condition: 'Good',
    reason: qty > 0 ? 'Excess material at site' : '',
    amount: item.item_rate * qty,
  };
}

interface SeedAccumulator {
  workOrders: Record<string, unknown>[];
  boqRows: Record<string, unknown>[];
  purchaseOrders: Record<string, unknown>[];
  requisitions: Record<string, unknown>[];
  issues: Record<string, unknown>[];
  returns: Record<string, unknown>[];
  adjustments: Record<string, unknown>[];
  actions: Record<string, unknown>[];
}

function buildDivisionData(
  i: string,
  dept: DeptProfile,
  div: DivisionPlan,
  items: SeedItem[],
  ts: string,
  actionSeq: { n: number },
  challanSeq: { n: number },
  divIndex: number,
  reqSeq: { n: number },
  returnSeq: { n: number },
): SeedAccumulator {
  const verifiedWo = woNumber(dept, div, 'verified');
  const boqPendingWo = woNumber(dept, div, 'boqPending');
  const supervisor = pickAt(SUPERVISOR_NAMES, divIndex);
  const groupName = pickAt(GROUP_NAMES, divIndex);
  const gwoNo = groupWorkOrderNo(divIndex + 1);

  const acc: SeedAccumulator = {
    workOrders: [],
    boqRows: [],
    purchaseOrders: [],
    requisitions: [],
    issues: [],
    returns: [],
    adjustments: [],
    actions: [],
  };

  for (const status of div.statuses) {
    acc.workOrders.push(woRow(i, dept, div, status, ts));
  }

  const boqTargets = div.statuses.includes('verified')
    ? [verifiedWo, ...(div.statuses.includes('inProgress') ? [woNumber(dept, div, 'inProgress')] : [])]
    : div.statuses.includes('boqPending')
      ? [boqPendingWo]
      : [];

  acc.boqRows = boqTargets.flatMap((wo, woIdx) =>
    items.slice(woIdx, woIdx + 2).map((item, idx) => boqLine(i, wo, woIdx * 10 + idx + 1, item, ts)),
  );

  if (!div.full_chain && !div.partial_chain) return acc;

  const verifiedBoq = acc.boqRows.filter((b) => b.work_order_number === verifiedWo);
  const poItems = verifiedBoq.map((b, idx) => ({
    boq_id: b.boq_id,
    item_id: b.item_id,
    description: b.item_description,
    unit: b.unit,
    rate: b.rate,
    boq_qty: b.quantity,
    current_po_qty: idx === 0 ? 50 : 25,
    amount: Number(b.rate) * (idx === 0 ? 50 : 25),
    selected: true,
  }));

  const seqDraft = reqSeq.n++;
  const seqPending = reqSeq.n++;
  const seqVerified = reqSeq.n++;
  const seqPartial = reqSeq.n++;
  const reqDraft = formatRequisitionId(seqDraft);
  const reqPending = formatRequisitionId(seqPending);
  const reqVerified = formatRequisitionId(seqVerified);
  const reqPartial = formatRequisitionId(seqPartial);
  const tsDraft = requisitionTimestamps(seqDraft, TOTAL_REQUISITIONS);
  const tsPending = requisitionTimestamps(seqPending, TOTAL_REQUISITIONS);
  const tsVerified = requisitionTimestamps(seqVerified, TOTAL_REQUISITIONS);
  const tsPartial = requisitionTimestamps(seqPartial, TOTAL_REQUISITIONS);

  if (div.full_chain) {
    acc.purchaseOrders.push(
      {
        institutionId: i, po_number: `PO/2026/${dept.code}${div.slug}-D`, work_order_number: verifiedWo,
        vendor_name: dept.vendors.draft.name, vendor_id: dept.vendors.draft.id,
        po_date: '2026-06-08', expected_delivery_date: '2026-07-15', status: 'draft',
        total_amount: 0, items: [], operation_location: dept.operation_location,
        created_by: CREATED_BY, created_at: ts, updated_at: ts,
      },
      {
        institutionId: i, po_number: `PO/2026/${dept.code}${div.slug}-P`, work_order_number: verifiedWo,
        vendor_name: dept.vendors.pending.name, vendor_id: dept.vendors.pending.id,
        po_date: '2026-06-10', expected_delivery_date: '2026-07-01', status: 'pending',
        total_amount: poItems.reduce((s, r) => s + Number(r.amount), 0), items: poItems,
        operation_location: dept.operation_location, created_by: CREATED_BY, created_at: ts, updated_at: ts,
      },
      {
        institutionId: i, po_number: `PO/2026/${dept.code}${div.slug}-A`, work_order_number: verifiedWo,
        vendor_name: dept.vendors.approved.name, vendor_id: dept.vendors.approved.id,
        po_date: '2026-06-05', expected_delivery_date: '2026-06-25', status: 'approved',
        total_amount: poItems[0]?.amount ?? 5000, items: poItems.slice(0, 1),
        approved_by: CREATED_BY, approved_at: ts, operation_location: dept.operation_location,
        created_by: CREATED_BY, created_at: ts, updated_at: ts,
      },
    );

    const reqBase = {
      linked_work_order: verifiedWo,
      block_name: dept.block_name,
      scheme_name: dept.scheme_name,
      division: div.division,
      supervisor_name: supervisor,
      project_manager_name: 'AMIT SHARMA',
      group_name: groupName,
      group_work_order_no: gwoNo,
      requesting_location: dept.requesting_location,
      site_name: dept.site_name,
      operation_location: dept.operation_location,
    };

    acc.requisitions.push(
      { institutionId: i, requisition_id: reqDraft, status: 'draft', ...reqBase, ...tsDraft, items: [reqMat(items[0], 5)] },
      { institutionId: i, requisition_id: reqPending, status: 'pending', ...reqBase, ...tsPending, items: [reqMat(items[1], 8)] },
      { institutionId: i, requisition_id: reqVerified, status: 'verified', ...reqBase, ...tsVerified, items: [reqMat(items[2], 10)] },
      { institutionId: i, requisition_id: reqPartial, status: 'partially_issued', ...reqBase, ...tsPartial, items: [reqMat(items[3], 20)] },
    );

    const issueBase = {
      work_order_number: verifiedWo,
      block_name: dept.block_name,
      scheme_name: dept.scheme_name,
      site_name: dept.site_name,
      location: dept.site_name,
      supervisor_name: supervisor,
      driver_name: pickAt(DRIVER_NAMES, divIndex),
      group_name: groupName,
      group_work_order_no: gwoNo,
      operation_location: dept.operation_location,
      warehouse_location: dept.operation_location,
      store_id: dept.store_main,
    };

    const chSeq1 = challanSeq.n++;
    const chSeq2 = challanSeq.n++;
    const chSeq3 = challanSeq.n++;
    const chSeq4 = challanSeq.n++;
    const ch1 = formatChallanId(chSeq1);
    const ch2 = formatChallanId(chSeq2);
    const ch3 = formatChallanId(chSeq3);
    const ch4 = formatChallanId(chSeq4);
    const chTs1 = challanTimestamps(chSeq1, TOTAL_CHALLANS);
    const chTs2 = challanTimestamps(chSeq2, TOTAL_CHALLANS);
    const chTs3 = challanTimestamps(chSeq3, TOTAL_CHALLANS);
    const chTs4 = challanTimestamps(chSeq4, TOTAL_CHALLANS);

    acc.issues.push(
      { institutionId: i, issue_id: ch1, challan_id: ch1, challan_no: pad3(chSeq1), status: 'Draft', is_draft: true, requisition_no: reqVerified, requisition_id: reqVerified, ...issueBase, ...chTs1, materials: [issueMat(items[2], 10, 0)] },
      { institutionId: i, issue_id: ch2, challan_id: ch2, challan_no: pad3(chSeq2), status: 'Issued', is_draft: false, requisition_no: reqVerified, requisition_id: reqVerified, ...issueBase, ...chTs2, materials: [issueMat(items[2], 10, 10)] },
      { institutionId: i, issue_id: ch3, challan_id: ch3, challan_no: pad3(chSeq3), status: 'partially_issued', is_draft: false, requisition_no: reqPartial, requisition_id: reqPartial, ...issueBase, ...chTs3, materials: [issueMat(items[3], 20, 8)] },
      { institutionId: i, issue_id: ch4, challan_id: ch4, challan_no: pad3(chSeq4), status: 'Cancelled', is_draft: false, requisition_no: reqPending, requisition_id: reqPending, ...issueBase, ...chTs4, materials: [issueMat(items[4], 8, 0)] },
    );

    const returnBase = {
      work_order_number: verifiedWo,
      returned_from: dept.site_name,
      site_name: dept.site_name,
      warehouse_location: dept.operation_location,
      operation_location: dept.operation_location,
      store_id: dept.store_main,
      group_name: groupName,
      supervisor_name: supervisor,
      block_name: dept.block_name,
      scheme_name: dept.scheme_name,
    };

    const retSeq1 = returnSeq.n++;
    const retSeq2 = returnSeq.n++;
    const retSeq3 = returnSeq.n++;
    const retSeq4 = returnSeq.n++;
    const retTs1 = returnTimestamps(retSeq1, TOTAL_RETURNS);
    const retTs2 = returnTimestamps(retSeq2, TOTAL_RETURNS);
    const retTs3 = returnTimestamps(retSeq3, TOTAL_RETURNS);
    const retTs4 = returnTimestamps(retSeq4, TOTAL_RETURNS);

    acc.returns.push(
      { institutionId: i, return_id: formatReturnId(retSeq1), status: 'draft', ...returnBase, ...retTs1, materials: [returnMat(items[2], 0)] },
      { institutionId: i, return_id: formatReturnId(retSeq2), status: 'pending', ...returnBase, ...retTs2, materials: [returnMat(items[3], 0)] },
      {
        institutionId: i, return_id: formatReturnId(retSeq3), status: 'Returned', ...returnBase, ...retTs3,
        general_remarks: 'RETURNED EXCESS STOCK FROM SITE',
        materials: [returnMat(items[2], 2), returnMat(items[3], 1)],
      },
      { institutionId: i, return_id: formatReturnId(retSeq4), status: 'Cancelled', ...returnBase, ...retTs4, materials: [returnMat(items[4], 0)] },
    );

    acc.adjustments.push(
      {
        institutionId: i, adjustment_id: `ADJ/2026/${dept.code}${div.slug}-01`, status: 'draft', entry_type: 'adjustment',
        adjustment_date: '2026-06-18', store_id: dept.store_main, operation_location: dept.operation_location,
        items: [{ item_id: items[5].item_id, item_name: items[5].item_name, unit: items[5].item_unit, current_qty: 20, new_qty: 25, adjusted_qty: 5, direction: 'Inward', reason: 'Stock correction', category: items[5].category }],
        created_at: ts, updated_at: ts,
      },
      {
        institutionId: i, adjustment_id: `ADJ/2026/${dept.code}${div.slug}-02`, status: 'pending', entry_type: 'adjustment',
        adjustment_date: '2026-06-18', store_id: dept.store_other, operation_location: dept.operation_location,
        items: [{ item_id: items[6].item_id, item_name: items[6].item_name, unit: items[6].item_unit, current_qty: 30, new_qty: 28, adjusted_qty: 2, direction: 'Outward', reason: 'Damaged stock', category: items[6].category }],
        created_at: ts, updated_at: ts,
      },
      {
        institutionId: i, adjustment_id: `ADJ/2026/${dept.code}${div.slug}-03`, status: 'completed', entry_type: 'adjustment',
        adjustment_date: '2026-06-19', store_id: dept.store_main, operation_location: dept.operation_location,
        items: [{ item_id: items[0].item_id, item_name: items[0].item_name, unit: items[0].item_unit, current_qty: 35, new_qty: 40, adjusted_qty: 5, direction: 'Inward', reason: 'Physical verification', category: items[0].category }],
        created_at: ts, updated_at: ts,
      },
      {
        institutionId: i, adjustment_id: `ADJ/2026/${dept.code}${div.slug}-04`, status: 'completed', entry_type: 'purchase',
        invoice_number: `INV/${dept.code}/${div.slug}/2026`, invoice_date: '2026-06-19', receive_date: '2026-06-19',
        vendor_name: dept.vendors.draft.name, address: dept.location, store_id: dept.store_main,
        operation_location: dept.operation_location,
        items: [{ item_id: items[7]?.item_id || items[0].item_id, item_name: items[7]?.item_name || items[0].item_name, unit: items[7]?.item_unit || items[0].item_unit, qty: 5, rate: items[7]?.item_rate || items[0].item_rate, amount: (items[7]?.item_rate || items[0].item_rate) * 5 }],
        created_at: ts, updated_at: ts,
      },
    );
  } else if (div.partial_chain) {
    acc.purchaseOrders.push({
      institutionId: i, po_number: `PO/2026/${dept.code}${div.slug}-P`, work_order_number: verifiedWo,
      vendor_name: dept.vendors.pending.name, vendor_id: dept.vendors.pending.id,
      po_date: '2026-06-10', expected_delivery_date: '2026-07-01', status: 'pending',
      total_amount: poItems[0]?.amount ?? 5000, items: poItems.slice(0, 1),
      operation_location: dept.operation_location, created_by: CREATED_BY, created_at: ts, updated_at: ts,
    });

    const seqPartialReq = reqSeq.n++;
    const reqVerifiedPartial = formatRequisitionId(seqPartialReq);
    const tsReqPartial = requisitionTimestamps(seqPartialReq, TOTAL_REQUISITIONS);
    acc.requisitions.push({
      institutionId: i, requisition_id: reqVerifiedPartial, status: 'verified',
      linked_work_order: verifiedWo, block_name: dept.block_name, scheme_name: dept.scheme_name,
      division: div.division, supervisor_name: supervisor, project_manager_name: 'AMIT SHARMA',
      group_name: groupName, group_work_order_no: gwoNo,
      requesting_location: dept.requesting_location, site_name: dept.site_name,
      ...tsReqPartial,
      operation_location: dept.operation_location,
      items: [reqMat(items[0], 10)],
    });

    const chSeq = challanSeq.n++;
    const ch = formatChallanId(chSeq);
    const chTs = challanTimestamps(chSeq, TOTAL_CHALLANS);
    acc.issues.push({
      institutionId: i, issue_id: ch, challan_id: ch, challan_no: pad3(chSeq),
      status: 'Issued', is_draft: false, requisition_no: reqVerifiedPartial, requisition_id: reqVerifiedPartial,
      work_order_number: verifiedWo, block_name: dept.block_name, scheme_name: dept.scheme_name,
      site_name: dept.site_name, location: dept.site_name, supervisor_name: supervisor,
      driver_name: pickAt(DRIVER_NAMES, divIndex + 2), group_name: groupName, group_work_order_no: gwoNo,
      operation_location: dept.operation_location, warehouse_location: dept.operation_location,
      store_id: dept.store_main, ...chTs,
      materials: [issueMat(items[0], 10, 10)],
    });

    const retSeqA = returnSeq.n++;
    const retSeqB = returnSeq.n++;
    const retTsA = returnTimestamps(retSeqA, TOTAL_RETURNS);
    const retTsB = returnTimestamps(retSeqB, TOTAL_RETURNS);
    acc.returns.push(
      {
        institutionId: i, return_id: formatReturnId(retSeqA), status: 'Returned',
        work_order_number: verifiedWo, returned_from: dept.site_name, site_name: dept.site_name,
        warehouse_location: dept.operation_location, operation_location: dept.operation_location, store_id: dept.store_main,
        group_name: groupName, supervisor_name: supervisor,
        block_name: dept.block_name, scheme_name: dept.scheme_name,
        ...retTsA, general_remarks: 'RETURNED UNUSED MATERIAL',
        materials: [returnMat(items[0], 1)],
      },
      {
        institutionId: i, return_id: formatReturnId(retSeqB), status: 'pending',
        work_order_number: verifiedWo, returned_from: dept.site_name, site_name: dept.site_name,
        warehouse_location: dept.operation_location, operation_location: dept.operation_location, store_id: dept.store_main,
        group_name: groupName, supervisor_name: supervisor,
        block_name: dept.block_name, scheme_name: dept.scheme_name,
        ...retTsB, materials: [returnMat(items[1], 0)],
      },
    );
  }

  acc.actions.push({
    institutionId: i,
    action_id: `ACT-${actionSeq.n++}`,
    action_type: 'create_work_order',
    action_status: 'Completed',
    action_by: CREATED_BY,
    work_order_number: verifiedWo,
    details: `${dept.department_name} / ${div.division} work order created`,
    operation_location: dept.operation_location,
    created_at: ts,
    updated_at: ts,
  });

  return acc;
}

async function main() {
  const { confirm, institution } = parseArgs();
  if (!confirm) {
    console.error('Refusing to seed without --confirm.\nExample: npm run beta:seed:confirm');
    process.exit(1);
  }

  const docClient = createDocClient();
  const ts = nowIso();
  const i = institution;
  const table = (entity: string) => BETA_TABLES.find((t) => t.entity === entity)!;

  const stores = [
    { institutionId: i, store_id: 'BWP6YVH', name: 'BWP6YVH', store_name: 'Pabitra Store', status: 'active', active: true, address: 'Bhawanipatna', operation_location: 'bwp1', created_at: ts, updated_at: ts },
    { institutionId: i, store_id: 'BWP20LU', name: 'BWP20LU', store_name: 'Bhawanipatna Main Store', status: 'active', active: true, address: 'Bhawanipatna', operation_location: 'bwp1', created_at: ts, updated_at: ts },
    { institutionId: i, store_id: 'BWPOTHH', name: 'BWPOTHH', store_name: 'Bhawanipatna Other Store', status: 'active', active: true, operation_location: 'bwp1', created_at: ts, updated_at: ts },
    { institutionId: i, store_id: 'BHU1ZR4', name: 'BHU1ZR4', store_name: 'Bhubaneswar Main Store', status: 'active', active: true, operation_location: 'bhu1', created_at: ts, updated_at: ts },
    { institutionId: i, store_id: 'BHU2ZR5', name: 'BHU2ZR5', store_name: 'Bhubaneswar Grid Store', status: 'active', active: true, operation_location: 'bhu1', created_at: ts, updated_at: ts },
  ];
  await batchPut(docClient, table('store_management').tableName, stores);

  const merged: SeedAccumulator = {
    workOrders: [], boqRows: [], purchaseOrders: [], requisitions: [],
    issues: [], returns: [], adjustments: [], actions: [],
  };
  const allVendors: Record<string, unknown>[] = [];
  const allGroups: Record<string, unknown>[] = [];
  const actionSeq = { n: 10001 };
  const challanSeq = { n: 1 };
  const reqSeq = { n: 1 };
  const returnSeq = { n: 1 };
  let itemOffset = 0;
  let divGlobalIndex = 0;

  const catalogItems = await pickItems(docClient, institution, 0, 24);

  console.log(`Seeding ${institution}\n`);

  for (const dept of DEPARTMENTS) {
    allVendors.push(...Object.values(dept.vendors).map((v) => ({
      institutionId: i, vendor_id: v.id, vendor_name: v.name,
      contact_number: '9876543210', email: `accounts@${v.name.toLowerCase().replace(/\s+/g, '')}.in`,
      address: dept.location, gst_number: `21${dept.code}AAA0000A1Z5`, created_at: ts, updated_at: ts,
    })));
    allGroups.push({
      institutionId: i, group_id: dept.group_id, group_name: dept.group_name, name: dept.group_name,
      description: `${dept.department_name} material group`, sort_order: 0, default_size: '1 NOS', created_at: ts, updated_at: ts,
    });

    console.log(`【${dept.department_name}】 warehouse ${dept.operation_location}`);

    for (const div of dept.divisions) {
      const items = await pickItems(docClient, institution, itemOffset, 8);
      itemOffset += 4;
      const bundle = buildDivisionData(i, dept, div, items, ts, actionSeq, challanSeq, divGlobalIndex++, reqSeq, returnSeq);

      merged.workOrders.push(...bundle.workOrders);
      merged.boqRows.push(...bundle.boqRows);
      merged.purchaseOrders.push(...bundle.purchaseOrders);
      merged.requisitions.push(...bundle.requisitions);
      merged.issues.push(...bundle.issues);
      merged.returns.push(...bundle.returns);
      merged.adjustments.push(...bundle.adjustments);
      merged.actions.push(...bundle.actions);

      console.log(`  ${div.division}: ${bundle.workOrders.length} WOs [${div.statuses.join(', ')}] | BOQ ${bundle.boqRows.length} | PO ${bundle.purchaseOrders.length} | Req ${bundle.requisitions.length}`);
    }
  }

  const bulk = buildVisualizationBulkData(i, catalogItems, ts, challanSeq, reqSeq, returnSeq, TOTAL_REQUISITIONS, TOTAL_CHALLANS, TOTAL_RETURNS);
  merged.workOrders.push(...bulk.workOrders);
  merged.boqRows.push(...bulk.boqRows);
  merged.requisitions.push(...bulk.requisitions);
  merged.issues.push(...bulk.issues);
  merged.returns.push(...bulk.returns);

  console.log(`\nVisualization bulk: ${bulk.workOrders.length} work orders | ${bulk.requisitions.length} requisitions | ${bulk.issues.length} issues | ${bulk.returns.length} returns`);
  console.log(`  4 departments × 10 sites | OLIC-style numeric + formatted IDs`);

  await batchPut(docClient, table('vendors').tableName, allVendors);
  await batchPut(docClient, table('items_group').tableName, allGroups);
  await batchPut(docClient, table('work_orders').tableName, merged.workOrders);
  await batchPut(docClient, table('boq_items').tableName, merged.boqRows);
  await batchPut(docClient, table('purchase_orders').tableName, merged.purchaseOrders);
  await batchPut(docClient, table('stock_requisition').tableName, merged.requisitions);
  await batchPut(docClient, table('stock_issue').tableName, merged.issues);
  await batchPut(docClient, table('stock_return').tableName, merged.returns);
  await batchPut(docClient, table('stock_adjustment').tableName, merged.adjustments);
  await batchPut(docClient, table('actions').tableName, merged.actions);

  console.log(`
Done: ${merged.workOrders.length} work orders across departments + visualization bulk.

Visualization dataset:
  ${BULK_WO_COUNT} work orders | ${BULK_REQ_COUNT} requisitions | ${BULK_ISSUE_COUNT} issue challans | ${BULK_RETURN_COUNT} returns

Example WO: 3094 (OLIC) | PABITRA/RE/2026/WO-001 (bulk)
Example requisition: REQ/2026/001 (oldest) → REQ/2026/060 (latest)
Example challan: CHL/2026/001 (oldest) → CHL/2026/060 (latest)
Example return: RET/2026/001 (oldest) → RET/2026/070 (latest) | Angul site: 8 extra dated returns
`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
