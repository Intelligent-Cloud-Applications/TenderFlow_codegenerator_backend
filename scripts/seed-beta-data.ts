/**
 * Seed snake_case test data for multiple departments × multiple divisions.
 * Each primary division gets ALL work-order statuses; secondary divisions get focused subsets.
 * Run: npm run beta:seed:confirm
 */
import { BETA_TABLES, INSTITUTION_ID } from './lib/beta-tables';
import { batchPut, createDocClient, nowIso, scanAll } from './lib/dynamo-helpers';
import { argValue, isConfirmed } from './lib/parse-args';

const CREATED_BY = 'seed-script';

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

interface SeedItem {
  item_id: string;
  item_name: string;
  item_unit: string;
  item_rate: number;
  item_qty: number;
  category: string;
}

interface DivisionPlan {
  /** e.g. RE-DIV-1 */
  division: string;
  /** Short slug for IDs: D1 */
  slug: string;
  /** Work-order statuses to create in this division */
  statuses: WoStatus[];
  /** verified WO gets BOQ + PO + requisition + challan + return + adjustments */
  full_chain: boolean;
  /** verified WO gets BOQ + one pending PO + one verified req only */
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
  wo_prefix: string;
  id_prefix: string;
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
    code: 'RE',
    department_name: 'Rural Electrification',
    scheme_name: 'SEED RDSS Scheme',
    block_name: 'RE Block A',
    location: 'Bhawanipatna Block',
    site_name: 'Bhawanipatna Site',
    requesting_location: 'Bhawanipatna',
    operation_location: 'bwp1',
    store_main: 'BWP20LU',
    store_other: 'BWPOTHH',
    contractor_name: 'RE Seed Contractor Ltd',
    project_type: 'RDSS',
    wo_prefix: 'SEED/RE',
    id_prefix: 'SEED-RE',
    group_id: 'SEED-RE-GRP-001',
    group_name: 'RE Street Light Kit',
    divisions: [
      {
        division: 'RE-DIV-1',
        slug: 'D1',
        statuses: [...WO_STATUSES],
        full_chain: true,
        partial_chain: false,
      },
      {
        division: 'RE-DIV-2',
        slug: 'D2',
        statuses: ['verified', 'inProgress', 'completed'],
        full_chain: false,
        partial_chain: true,
      },
      {
        division: 'RE-DIV-3',
        slug: 'D3',
        statuses: ['draft', 'pending', 'boqPending', 'notStarted'],
        full_chain: false,
        partial_chain: false,
      },
    ],
    vendors: {
      draft: { id: 'SEED-RE-VENDOR-001', name: 'RE Seed Electricals' },
      pending: { id: 'SEED-RE-VENDOR-002', name: 'RE Seed Civil Supplies' },
      approved: { id: 'SEED-RE-VENDOR-003', name: 'RE Seed Hardware Mart' },
    },
  },
  {
    code: 'UI',
    department_name: 'Urban Infrastructure',
    scheme_name: 'SEED Urban Roads Scheme',
    block_name: 'UI Block B',
    location: 'Bhubaneswar Zone',
    site_name: 'Bhubaneswar Site',
    requesting_location: 'Bhubaneswar',
    operation_location: 'bhu1',
    store_main: 'BHU1ZR4',
    store_other: 'SEED-BHU-STORE-2',
    contractor_name: 'UI Seed Contractor Ltd',
    project_type: 'Urban Roads',
    wo_prefix: 'SEED/UI',
    id_prefix: 'SEED-UI',
    group_id: 'SEED-UI-GRP-001',
    group_name: 'UI Road Furniture Kit',
    divisions: [
      {
        division: 'UI-DIV-1',
        slug: 'D1',
        statuses: [...WO_STATUSES],
        full_chain: true,
        partial_chain: false,
      },
      {
        division: 'UI-DIV-2',
        slug: 'D2',
        statuses: ['verified', 'inProgress', 'completed'],
        full_chain: false,
        partial_chain: true,
      },
      {
        division: 'UI-DIV-3',
        slug: 'D3',
        statuses: ['draft', 'pending', 'boqPending', 'notStarted'],
        full_chain: false,
        partial_chain: false,
      },
    ],
    vendors: {
      draft: { id: 'SEED-UI-VENDOR-001', name: 'UI Seed Asphalt Co' },
      pending: { id: 'SEED-UI-VENDOR-002', name: 'UI Seed Concrete Ltd' },
      approved: { id: 'SEED-UI-VENDOR-003', name: 'UI Seed Signage Works' },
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

function statusSlug(status: WoStatus): string {
  const map: Record<WoStatus, string> = {
    draft: 'DRAFT',
    pending: 'PENDING',
    boqPending: 'BOQ-PENDING',
    verified: 'VERIFIED',
    inProgress: 'IN-PROGRESS',
    notStarted: 'NOT-STARTED',
    completed: 'COMPLETED',
  };
  return map[status];
}

function woNumber(dept: DeptProfile, div: DivisionPlan, status: WoStatus): string {
  return `${dept.wo_prefix}/${div.slug}/WO-${statusSlug(status)}`;
}

function entityPrefix(dept: DeptProfile, div: DivisionPlan): string {
  return `${dept.id_prefix}-${div.slug}`;
}

function woRow(
  i: string,
  dept: DeptProfile,
  div: DivisionPlan,
  status: WoStatus,
  ts: string,
) {
  const wo = woNumber(dept, div, status);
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
    tender_notice_number: `TN-${dept.code}-${div.slug}-2026`,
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
    boq_id: `${wo.replace(/\//g, '-')}-${idx}`,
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
    reason: qty > 0 ? 'Excess material' : '',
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
): SeedAccumulator {
  const p = entityPrefix(dept, div);
  const verifiedWo = woNumber(dept, div, 'verified');
  const boqPendingWo = woNumber(dept, div, 'boqPending');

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

  if (div.full_chain) {
    acc.purchaseOrders.push(
      {
        institutionId: i, po_number: `${p}-PO-DRAFT`, work_order_number: verifiedWo,
        vendor_name: dept.vendors.draft.name, vendor_id: dept.vendors.draft.id,
        po_date: '2026-06-08', expected_delivery_date: '2026-07-15', status: 'draft',
        total_amount: 0, items: [], operation_location: dept.operation_location,
        created_by: CREATED_BY, created_at: ts, updated_at: ts,
      },
      {
        institutionId: i, po_number: `${p}-PO-PENDING`, work_order_number: verifiedWo,
        vendor_name: dept.vendors.pending.name, vendor_id: dept.vendors.pending.id,
        po_date: '2026-06-10', expected_delivery_date: '2026-07-01', status: 'pending',
        total_amount: poItems.reduce((s, r) => s + Number(r.amount), 0), items: poItems,
        operation_location: dept.operation_location, created_by: CREATED_BY, created_at: ts, updated_at: ts,
      },
      {
        institutionId: i, po_number: `${p}-PO-APPROVED`, work_order_number: verifiedWo,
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
      supervisor_name: `${dept.code} Supervisor ${div.slug}`,
      group_name: dept.group_name,
      group_work_order_no: '',
      requesting_location: dept.requesting_location,
      site_name: dept.site_name,
      requisition_date: '2026-06-15',
      required_by_date: '2026-06-20',
      operation_location: dept.operation_location,
    };

    acc.requisitions.push(
      { institutionId: i, requisition_id: `${p}-REQ-DRAFT`, status: 'draft', ...reqBase, items: [reqMat(items[0], 5)], created_at: ts, updated_at: ts },
      { institutionId: i, requisition_id: `${p}-REQ-PENDING`, status: 'pending', ...reqBase, items: [reqMat(items[1], 8)], created_at: ts, updated_at: ts },
      { institutionId: i, requisition_id: `${p}-REQ-VERIFIED`, status: 'verified', ...reqBase, items: [reqMat(items[2], 10)], created_at: ts, updated_at: ts },
      { institutionId: i, requisition_id: `${p}-REQ-PARTIAL`, status: 'partially_issued', ...reqBase, items: [reqMat(items[3], 20)], created_at: ts, updated_at: ts },
    );

    const issueBase = {
      work_order_number: verifiedWo,
      block_name: dept.block_name,
      scheme_name: dept.scheme_name,
      site_name: dept.site_name,
      supervisor_name: `${dept.code} Supervisor ${div.slug}`,
      operation_location: dept.operation_location,
      warehouse_location: dept.operation_location,
      store_id: dept.store_main,
      date: '2026-06-16',
    };

    acc.issues.push(
      { institutionId: i, issue_id: `${p}-CHL-DRAFT`, challan_id: `${p}-CHL-DRAFT`, status: 'Draft', is_draft: true, requisition_no: `${p}-REQ-VERIFIED`, ...issueBase, materials: [issueMat(items[2], 10, 0, 10)], created_at: ts, updated_at: ts },
      { institutionId: i, issue_id: `${p}-CHL-ISSUED`, challan_id: `${p}-CHL-ISSUED`, status: 'Issued', is_draft: false, requisition_no: `${p}-REQ-VERIFIED`, ...issueBase, materials: [issueMat(items[2], 10, 10)], created_at: ts, updated_at: ts },
      { institutionId: i, issue_id: `${p}-CHL-PARTIAL`, challan_id: `${p}-CHL-PARTIAL`, status: 'partially_issued', is_draft: false, requisition_no: `${p}-REQ-PARTIAL`, ...issueBase, materials: [issueMat(items[3], 20, 8)], created_at: ts, updated_at: ts },
      { institutionId: i, issue_id: `${p}-CHL-CANCELLED`, challan_id: `${p}-CHL-CANCELLED`, status: 'Cancelled', is_draft: false, requisition_no: `${p}-REQ-PENDING`, ...issueBase, materials: [issueMat(items[4], 8, 0)], created_at: ts, updated_at: ts },
    );

    const returnBase = {
      work_order_number: verifiedWo,
      returned_from: dept.site_name,
      warehouse_location: dept.operation_location,
      store_id: dept.store_main,
      return_date: '2026-06-17',
      group_name: dept.group_name,
    };

    acc.returns.push(
      { institutionId: i, return_id: `${p}-RET-DRAFT`, status: 'draft', ...returnBase, materials: [returnMat(items[2], 0)], created_at: ts, updated_at: ts },
      { institutionId: i, return_id: `${p}-RET-PENDING`, status: 'pending', ...returnBase, materials: [returnMat(items[3], 0)], created_at: ts, updated_at: ts },
      { institutionId: i, return_id: `${p}-RET-DONE`, status: 'Returned', ...returnBase, materials: [returnMat(items[2], 2)], created_at: ts, updated_at: ts },
      { institutionId: i, return_id: `${p}-RET-CANCELLED`, status: 'Cancelled', ...returnBase, materials: [returnMat(items[4], 0)], created_at: ts, updated_at: ts },
    );

    acc.adjustments.push(
      {
        institutionId: i, adjustment_id: `${p}-ADJ-DRAFT`, status: 'draft', entry_type: 'adjustment',
        adjustment_date: '2026-06-18', store_id: dept.store_main, operation_location: dept.operation_location,
        items: [{ item_id: items[5].item_id, item_name: items[5].item_name, unit: items[5].item_unit, current_qty: 20, new_qty: 25, adjusted_qty: 5, direction: 'Inward', reason: 'Draft', category: items[5].category }],
        created_at: ts, updated_at: ts,
      },
      {
        institutionId: i, adjustment_id: `${p}-ADJ-PENDING`, status: 'pending', entry_type: 'adjustment',
        adjustment_date: '2026-06-18', store_id: dept.store_other, operation_location: dept.operation_location,
        items: [{ item_id: items[6].item_id, item_name: items[6].item_name, unit: items[6].item_unit, current_qty: 30, new_qty: 28, adjusted_qty: 2, direction: 'Outward', reason: 'Pending', category: items[6].category }],
        created_at: ts, updated_at: ts,
      },
      {
        institutionId: i, adjustment_id: `${p}-ADJ-COMPLETED`, status: 'completed', entry_type: 'adjustment',
        adjustment_date: '2026-06-19', store_id: dept.store_main, operation_location: dept.operation_location,
        items: [{ item_id: items[0].item_id, item_name: items[0].item_name, unit: items[0].item_unit, current_qty: 35, new_qty: 40, adjusted_qty: 5, direction: 'Inward', reason: 'Done', category: items[0].category }],
        created_at: ts, updated_at: ts,
      },
      {
        institutionId: i, adjustment_id: `${p}-ADJ-PURCHASE`, status: 'completed', entry_type: 'purchase',
        invoice_number: `INV-${p}`, invoice_date: '2026-06-19', receive_date: '2026-06-19',
        vendor_name: dept.vendors.draft.name, address: dept.location, store_id: dept.store_main,
        operation_location: dept.operation_location,
        items: [{ item_id: items[7]?.item_id || items[0].item_id, item_name: items[7]?.item_name || items[0].item_name, unit: items[7]?.item_unit || items[0].item_unit, qty: 5, rate: items[7]?.item_rate || items[0].item_rate, amount: (items[7]?.item_rate || items[0].item_rate) * 5 }],
        created_at: ts, updated_at: ts,
      },
    );
  } else if (div.partial_chain) {
    acc.purchaseOrders.push({
      institutionId: i, po_number: `${p}-PO-PENDING`, work_order_number: verifiedWo,
      vendor_name: dept.vendors.pending.name, vendor_id: dept.vendors.pending.id,
      po_date: '2026-06-10', expected_delivery_date: '2026-07-01', status: 'pending',
      total_amount: poItems[0]?.amount ?? 5000, items: poItems.slice(0, 1),
      operation_location: dept.operation_location, created_by: CREATED_BY, created_at: ts, updated_at: ts,
    });

    acc.requisitions.push({
      institutionId: i, requisition_id: `${p}-REQ-VERIFIED`, status: 'verified',
      linked_work_order: verifiedWo, block_name: dept.block_name, scheme_name: dept.scheme_name,
      division: div.division, supervisor_name: `${dept.code} Supervisor ${div.slug}`,
      group_name: dept.group_name, group_work_order_no: '',
      requesting_location: dept.requesting_location, site_name: dept.site_name,
      requisition_date: '2026-06-15', required_by_date: '2026-06-20',
      operation_location: dept.operation_location,
      items: [reqMat(items[0], 10)], created_at: ts, updated_at: ts,
    });

    acc.issues.push({
      institutionId: i, issue_id: `${p}-CHL-ISSUED`, challan_id: `${p}-CHL-ISSUED`,
      status: 'Issued', is_draft: false, requisition_no: `${p}-REQ-VERIFIED`,
      work_order_number: verifiedWo, block_name: dept.block_name, scheme_name: dept.scheme_name,
      site_name: dept.site_name, supervisor_name: `${dept.code} Supervisor ${div.slug}`,
      operation_location: dept.operation_location, warehouse_location: dept.operation_location,
      store_id: dept.store_main, date: '2026-06-16',
      materials: [issueMat(items[0], 10, 10)], created_at: ts, updated_at: ts,
    });
  }

  acc.actions.push({
    institutionId: i,
    action_id: `SEED-ACT-${actionSeq.n++}`,
    action_type: 'create_work_order',
    action_status: 'Completed',
    action_by: CREATED_BY,
    work_order_number: verifiedWo,
    details: `${dept.department_name} / ${div.division} seed`,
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
    { institutionId: i, store_id: 'BWP20LU', name: 'BWP20LU', store_name: 'Bhawanipatna Main Store', status: 'active', active: true, address: 'Bhawanipatna', operation_location: 'bwp1', created_at: ts, updated_at: ts },
    { institutionId: i, store_id: 'BWPOTHH', name: 'BWPOTHH', store_name: 'Bhawanipatna Other Store', status: 'active', active: true, operation_location: 'bwp1', created_at: ts, updated_at: ts },
    { institutionId: i, store_id: 'BHU1ZR4', name: 'BHU1ZR4', store_name: 'Bhubaneswar Main Store', status: 'active', active: true, operation_location: 'bhu1', created_at: ts, updated_at: ts },
    { institutionId: i, store_id: 'SEED-BHU-STORE-2', name: 'SEED-BHU-STORE-2', store_name: 'Bhubaneswar Secondary Store', status: 'active', active: true, operation_location: 'bhu1', created_at: ts, updated_at: ts },
  ];
  await batchPut(docClient, table('store_management').tableName, stores);

  const merged: SeedAccumulator = {
    workOrders: [], boqRows: [], purchaseOrders: [], requisitions: [],
    issues: [], returns: [], adjustments: [], actions: [],
  };
  const allVendors: Record<string, unknown>[] = [];
  const allGroups: Record<string, unknown>[] = [];
  const actionSeq = { n: Date.now() };
  let itemOffset = 0;

  console.log(`Seeding ${institution}\n`);

  for (const dept of DEPARTMENTS) {
    allVendors.push(...Object.values(dept.vendors).map((v) => ({
      institutionId: i, vendor_id: v.id, vendor_name: v.name,
      contact_number: '9876543210', email: `${dept.code.toLowerCase()}@seed.local`,
      address: dept.location, gst_number: `21${dept.code}AAA0000A1Z5`, created_at: ts, updated_at: ts,
    })));
    allGroups.push({
      institutionId: i, group_id: dept.group_id, group_name: dept.group_name, name: dept.group_name,
      description: `${dept.department_name} test group`, sort_order: 0, default_size: '1 NOS', created_at: ts, updated_at: ts,
    });

    console.log(`【${dept.department_name}】 warehouse ${dept.operation_location}`);

    for (const div of dept.divisions) {
      const items = await pickItems(docClient, institution, itemOffset, 8);
      itemOffset += 4;
      const bundle = buildDivisionData(i, dept, div, items, ts, actionSeq);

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
Done: ${merged.workOrders.length} work orders across ${DEPARTMENTS.length} departments × 3 divisions each.

Per division:
  DIV-1 → 7 statuses + full PO/req/challan/return/adj chain
  DIV-2 → verified + inProgress + completed + partial chain
  DIV-3 → draft + pending + boqPending + notStarted + BOQ on boqPending only

Example verified WO: SEED/RE/D1/WO-VERIFIED (Rural / RE-DIV-1)
Example verified WO: SEED/UI/D1/WO-VERIFIED (Urban / UI-DIV-1)

Select department → division → all status filter cards should show counts.
`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
