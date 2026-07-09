/**
 * Bulk WO / requisition / issue / return data for beta visualization (50 each).
 * 50 work orders across 4 departments; each dept has 10 ALL-CAPS sites.
 */
import type { SeedItem } from './seed-beta-types';
import {
  CREATED_BY,
  DRIVER_NAMES,
  GROUP_NAMES,
  SUPERVISOR_NAMES,
  challanTimestamps,
  formatChallanId,
  formatReturnId,
  formatRequisitionId,
  groupWorkOrderNo,
  pad3,
  pickAt,
  requisitionTimestamps,
  returnAtDate,
  returnTimestamps,
  vehicleNo,
} from './seed-realistic-constants';

export const BULK_REQ_COUNT = 50;
export const BULK_ISSUE_COUNT = 50;
export const BULK_RETURN_COUNT = 50;
export const BULK_WO_COUNT = 50;
/** Extra returns for ANGUL STEEL TOWN FEEDER SITE (spread dates, WO-011 + WO-031). */
export const ANGUL_EXTRA_RETURN_COUNT = 8;

export const ANGUL_STEEL_TOWN_SITE = 'ANGUL STEEL TOWN FEEDER SITE';

const WO_STATUSES_BULK = ['verified', 'verified', 'verified', 'inProgress', 'completed', 'draft', 'pending', 'boqPending'] as const;

export interface VisualizationDept {
  code: string;
  department_name: string;
  scheme_name: string;
  block_name: string;
  location: string;
  operation_location: string;
  store_main: string;
  contractor_name: string;
  project_type: string;
  wo_prefix: string;
  id_prefix: string;
  group_name: string;
  division: string;
  sites: string[];
  master_wo: string;
}

export const VISUALIZATION_DEPARTMENTS: VisualizationDept[] = [
  {
    code: 'RE',
    department_name: 'RURAL ELECTRIFICATION DEPARTMENT',
    scheme_name: 'RDSS PHASE-II SCHEME',
    block_name: 'KHAPRAKHOL BLOCK',
    location: 'KALAHANDI DISTRICT',
    operation_location: 'bwp1',
    store_main: 'BWP20LU',
    contractor_name: 'PABITRA ELECTRICALS PVT LTD',
    project_type: 'RDSS',
    wo_prefix: 'PABITRA/RE',
    id_prefix: 'PABITRA-RE',
    group_name: 'CIVIL GROUP A',
    division: 'RE-DIVISION-1',
    master_wo: 'PABITRA/RE/VIS/WO-MASTER',
    sites: [
      'MATIABHATA-II OLIC/BW SITE (BLOCK-KHAPRAKHOL)',
      'BHAWANIPATNA CENTRAL SUBSTATION SITE',
      'KESINGA DISTRIBUTION FEEDER SITE',
      'DHARAMGARH RURAL FEEDER SITE',
      'NARLA STREET LIGHT CLUSTER SITE',
      'JUNAGARH LT LINE SITE',
      'LANJIGARH INDUSTRIAL FEEDER SITE',
      'TH-RAMPUR VILLAGE FEEDER SITE',
      'KOKSARA AGGREGATION SITE',
      'BISSAMCUTTACK MOUNTAIN FEEDER SITE',
    ],
  },
  {
    code: 'UI',
    department_name: 'URBAN INFRASTRUCTURE DEPARTMENT',
    scheme_name: 'SMART CITY ROADS SCHEME',
    block_name: 'BHUBANESWAR SOUTH BLOCK',
    location: 'KHORDHA DISTRICT',
    operation_location: 'bhu1',
    store_main: 'BHU1ZR4',
    contractor_name: 'PABITRA URBAN WORKS LTD',
    project_type: 'URBAN ROADS',
    wo_prefix: 'PABITRA/UI',
    id_prefix: 'PABITRA-UI',
    group_name: 'ROAD FURNITURE GROUP B',
    division: 'UI-DIVISION-1',
    master_wo: 'PABITRA/UI/VIS/WO-MASTER',
    sites: [
      'BHUBANESWAR NH-16 JUNCTION SITE',
      'PATIA IT PARK FEEDER SITE',
      'KHANDAGIRI HILL ROAD SITE',
      'NANDANKANAN APPROACH ROAD SITE',
      'CUTTACK-PURI HIGHWAY SITE',
      'JAGAMARA SQUARE SITE',
      'DUMDUMA OVERBRIDGE SITE',
      'RASULGARH INDUSTRIAL SITE',
      'Mancheswar RAIL SIDING SITE',
      'BARANG CANAL ROAD SITE',
    ],
  },
  {
    code: 'PD',
    department_name: 'POWER DISTRIBUTION DEPARTMENT',
    scheme_name: 'FEEDER AUGMENTATION SCHEME',
    block_name: 'ANGUL BLOCK',
    location: 'ANGUL DISTRICT',
    operation_location: 'bwp1',
    store_main: 'BWPOTHH',
    contractor_name: 'PABITRA DISTRIBUTION LTD',
    project_type: 'FEEDER UPGRADE',
    wo_prefix: 'PABITRA/PD',
    id_prefix: 'PABITRA-PD',
    group_name: 'FEEDER GROUP C',
    division: 'PD-DIVISION-1',
    master_wo: 'PABITRA/PD/VIS/WO-MASTER',
    sites: [
      'ANGUL STEEL TOWN FEEDER SITE',
      'TALCHER THERMAL COLONY SITE',
      'PAL-LAHARA MINING SITE',
      'ATHMALLIK RURAL FEEDER SITE',
      'BANARPAL INDUSTRIAL SITE',
      'CHHENDIPADA AGGREGATION SITE',
      'KANIHA GRID SUBSTATION SITE',
      'RAIRAKHOL BORDER FEEDER SITE',
      'BOINDA TOWN LT SITE',
      'HINDOL HILLS FEEDER SITE',
    ],
  },
  {
    code: 'TG',
    department_name: 'TRANSMISSION AND GRID DEPARTMENT',
    scheme_name: 'GRID STRENGTHENING SCHEME',
    block_name: 'SAMBALPUR BLOCK',
    location: 'SAMBALPUR DISTRICT',
    operation_location: 'bhu1',
    store_main: 'BHU2ZR5',
    contractor_name: 'PABITRA TRANSMISSION LTD',
    project_type: 'GRID',
    wo_prefix: 'PABITRA/TG',
    id_prefix: 'PABITRA-TG',
    group_name: 'GRID GROUP D',
    division: 'TG-DIVISION-1',
    master_wo: 'PABITRA/TG/VIS/WO-MASTER',
    sites: [
      'SAMBALPUR 132KV GRID SITE',
      'BARGARH TRANSMISSION CORRIDOR SITE',
      'JHARSUGUDA INDUSTRIAL GRID SITE',
      'DEBAGARH LINE TERMINATION SITE',
      'SONEPUR RIVER CROSSING SITE',
      'BURLA HIRAKUD DAM SITE',
      'RENGALI HYDRO FEEDER SITE',
      'PADMAPUR EAST GRID SITE',
      'BIRAMITRAPUR BORDER SITE',
      'LAHUNIPARA FOREST GRID SITE',
    ],
  },
];

const REQ_STATUSES = ['pending', 'verified', 'verified', 'partially_issued', 'issued'] as const;
const ISSUE_STATUSES = ['Issued', 'Issued', 'Issued', 'partially_issued', 'Draft'] as const;
const RETURN_STATUSES = ['Returned', 'Returned', 'Pending', 'Returned', 'Draft'] as const;

function spreadIsoDates(count: number, start: string, end: string): string[] {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  const step = (endMs - startMs) / Math.max(count - 1, 1);
  return Array.from({ length: count }, (_, i) => new Date(startMs + step * i).toISOString());
}

function spreadCalendarDates(count: number, start: string, end: string): string[] {
  const iso = spreadIsoDates(count, start, end);
  return iso.map((d) => d.slice(0, 10));
}

function reqMat(item: SeedItem, reqQty: number, boqQty = 100) {
  return {
    item_id: item.item_id,
    description: item.item_name,
    unit: item.item_unit,
    rate: item.item_rate,
    req_qty: reqQty,
    boq_qty: boqQty,
    stock_avail: item.item_qty,
    amount: item.item_rate * reqQty,
  };
}

function issueMat(item: SeedItem, reqQty: number, issued: number) {
  return {
    item_id: item.item_id,
    item_name: item.item_name,
    unit: item.item_unit,
    rate: item.item_rate,
    req_qty: reqQty,
    qty_issued: issued,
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
    reason: qty > 0 ? 'EXCESS MATERIAL AT SITE' : '',
    amount: item.item_rate * qty,
  };
}

function boqLine(institutionId: string, wo: string, idx: number, item: SeedItem, ts: string) {
  const qty = 100 + idx * 10;
  const rate = item.item_rate;
  return {
    institutionId,
    boq_id: `${wo.replace(/\//g, '-')}-BOQ-${pad3(idx)}`,
    work_order_number: wo,
    boq_type: 'supply' as const,
    sl_no: String(idx),
    item_id: item.item_id,
    item_description: item.item_name.toUpperCase(),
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

function woNumberForIndex(n: number, dept: VisualizationDept): string {
  return `${dept.wo_prefix}/2026/WO-${pad3(n + 1)}`;
}

function woRow(
  institutionId: string,
  dept: VisualizationDept,
  woNumber: string,
  status: string,
  woDate: string,
  ts: string,
  createdAt: string,
) {
  const baseValue = 4500000 + (woNumber.length * 1000);
  return {
    institutionId,
    work_order_number: woNumber,
    status,
    department_name: dept.department_name,
    division: dept.division,
    contractor_name: dept.contractor_name,
    project_type: dept.project_type,
    location: dept.location,
    block_name: dept.block_name,
    scheme_name: dept.scheme_name,
    wo_date: woDate,
    tender_notice_number: `TN-${dept.code}-2026-${pad3(parseInt(woNumber.split('-').pop() || '1', 10))}`,
    completion_date: status === 'completed' ? '2026-05-30' : '2026-12-31',
    tender_value: baseValue + 500000,
    tender_quote: baseValue + 300000,
    work_order_value: baseValue,
    cgst: 9,
    sgst: 9,
    gross_value: Math.round(baseValue * 1.18),
    is_gst_included: true,
    operation_location: dept.operation_location,
    created_by: CREATED_BY,
    created_at: createdAt,
    updated_at: createdAt,
  };
}

export interface VisualizationBulkResult {
  workOrders: Record<string, unknown>[];
  boqRows: Record<string, unknown>[];
  requisitions: Record<string, unknown>[];
  issues: Record<string, unknown>[];
  returns: Record<string, unknown>[];
}

export function buildVisualizationBulkData(
  institutionId: string,
  items: SeedItem[],
  ts: string,
  challanSeq?: { n: number },
  reqSeq?: { n: number },
  returnSeq?: { n: number },
  totalRequisitions = BULK_REQ_COUNT,
  totalChallans = BULK_ISSUE_COUNT,
  totalReturns = BULK_RETURN_COUNT,
): VisualizationBulkResult {
  const workOrders: Record<string, unknown>[] = [];
  const boqRows: Record<string, unknown>[] = [];
  const requisitions: Record<string, unknown>[] = [];
  const issues: Record<string, unknown>[] = [];
  const returns: Record<string, unknown>[] = [];

  const woDates = spreadCalendarDates(BULK_WO_COUNT, '2026-01-01', '2026-06-15');
  const woCreated = spreadIsoDates(BULK_WO_COUNT, '2026-01-01T08:00:00Z', '2026-06-15T12:00:00Z');

  const nextReqSeq = () => {
    const seq = reqSeq?.n ?? 1;
    if (reqSeq) reqSeq.n += 1;
    return seq;
  };

  const nextChallanSeq = () => {
    const seq = challanSeq?.n ?? 1;
    if (challanSeq) challanSeq.n += 1;
    return seq;
  };

  const nextReturnSeq = () => {
    const seq = returnSeq?.n ?? 1;
    if (returnSeq) returnSeq.n += 1;
    return seq;
  };

  const woNumbers: string[] = [];

  for (let n = 0; n < BULK_WO_COUNT; n += 1) {
    const dept = VISUALIZATION_DEPARTMENTS[n % VISUALIZATION_DEPARTMENTS.length];
    const woNumber = woNumberForIndex(n, dept);
    const status = WO_STATUSES_BULK[n % WO_STATUSES_BULK.length];
    woNumbers.push(woNumber);

    workOrders.push(woRow(institutionId, dept, woNumber, status, woDates[n], ts, woCreated[n]));

    if (status === 'verified' || status === 'inProgress' || status === 'completed') {
      const deptItems = items.slice(n % 4, (n % 4) + 5);
      const boqItems = deptItems.length > 0 ? deptItems : items.slice(0, Math.min(5, items.length));
      boqRows.push(
        ...boqItems.map((item, idx) => boqLine(institutionId, woNumber, idx + 1, item, ts)),
      );
    }
  }

  const pickItem = (i: number) => items[i % items.length];

  const resolveDeptWo = (n: number) => {
    const dept = VISUALIZATION_DEPARTMENTS[n % VISUALIZATION_DEPARTMENTS.length];
    const woNumber = woNumbers[n] || woNumberForIndex(n, dept);
    return { dept, woNumber };
  };

  for (let n = 0; n < BULK_REQ_COUNT; n += 1) {
    const { dept, woNumber } = resolveDeptWo(n);
    const site = dept.sites[n % dept.sites.length];
    const itemA = pickItem(n);
    const itemB = pickItem(n + 3);
    const reqQtyA = 5 + (n % 12);
    const reqQtyB = 3 + (n % 8);
    const status = REQ_STATUSES[n % REQ_STATUSES.length];

    const seq = nextReqSeq();
    const reqId = formatRequisitionId(seq);
    const reqTs = requisitionTimestamps(seq, totalRequisitions);
    const groupName = pickAt(GROUP_NAMES, n);
    const supervisor = pickAt(SUPERVISOR_NAMES, n);
    const gwoNo = groupWorkOrderNo((n % 10) + 1);

    requisitions.push({
      institutionId,
      requisition_id: reqId,
      status,
      linked_work_order: woNumber,
      block_name: dept.block_name,
      scheme_name: dept.scheme_name,
      division: dept.division,
      supervisor_name: supervisor,
      project_manager_name: 'AMIT SHARMA',
      group_name: groupName,
      group_work_order_no: gwoNo,
      requesting_location: site,
      site_name: site,
      ...reqTs,
      project_task_scope: `MATERIAL REQUISITION FOR ${site}`,
      operation_location: dept.operation_location,
      items: [reqMat(itemA, reqQtyA), reqMat(itemB, reqQtyB)],
    });
  }

  const bulkReqIds: string[] = requisitions.map((r) => String(r.requisition_id));

  for (let n = 0; n < BULK_ISSUE_COUNT; n += 1) {
    const { dept, woNumber } = resolveDeptWo(n);
    const site = dept.sites[n % dept.sites.length];
    const item = pickItem(n + 1);
    const reqQty = 8 + (n % 15);
    const issued = Math.max(1, reqQty - (n % 4));
    const chSeq = nextChallanSeq();
    const issueId = formatChallanId(chSeq);
    const chTs = challanTimestamps(chSeq, totalChallans);
    const status = ISSUE_STATUSES[n % ISSUE_STATUSES.length];
    const isDraft = status === 'Draft';
    const groupName = pickAt(GROUP_NAMES, n + 1);
    const supervisor = pickAt(SUPERVISOR_NAMES, n + 2);

    const linkedReq = bulkReqIds[n] ?? formatRequisitionId(n + 1);

    issues.push({
      institutionId,
      issue_id: issueId,
      challan_id: issueId,
      challan_no: pad3(chSeq),
      status,
      is_draft: isDraft,
      requisition_no: linkedReq,
      requisition_id: linkedReq,
      work_order_number: woNumber,
      block_name: dept.block_name,
      scheme_name: dept.scheme_name,
      site_name: site,
      location: site,
      supervisor_name: supervisor,
      driver_name: pickAt(DRIVER_NAMES, n),
      vehicle_no: vehicleNo(n + 1),
      group_name: groupName,
      group_work_order_no: groupWorkOrderNo((n % 10) + 2),
      operation_location: dept.operation_location,
      warehouse_location: dept.operation_location,
      store_id: dept.store_main,
      ...chTs,
      materials: [issueMat(item, reqQty, isDraft ? 0 : issued)],
    });
  }

  for (let n = 0; n < BULK_RETURN_COUNT; n += 1) {
    const { dept, woNumber } = resolveDeptWo(n);
    const site = dept.sites[n % dept.sites.length];
    const itemIssue = pickItem(n + 1);
    const itemReqA = pickItem(n);
    const reqQty = 8 + (n % 15);
    const issued = Math.max(1, reqQty - (n % 4));
    const status = RETURN_STATUSES[n % RETURN_STATUSES.length];
    const isReturnDraft = status === 'Draft';
    const isReturnPending = status === 'Pending';
    const isReturned = status === 'Returned';
    const returnQtyPrimary = isReturnDraft || isReturnPending
      ? 0
      : Math.max(1, Math.min(issued - 1, 2 + (n % 4)));
    const returnQtySecondary = isReturned ? Math.max(1, 1 + (n % 3)) : 0;
    const retSeq = nextReturnSeq();
    const retTs = returnTimestamps(retSeq, totalReturns);

    const materials = [returnMat(itemIssue, returnQtyPrimary)];
    if (returnQtySecondary > 0 && itemReqA.item_id !== itemIssue.item_id) {
      materials.push(returnMat(itemReqA, returnQtySecondary));
    }

    returns.push({
      institutionId,
      return_id: formatReturnId(retSeq),
      status,
      work_order_number: woNumber,
      returned_from: site,
      site_name: site,
      block_name: dept.block_name,
      scheme_name: dept.scheme_name,
      group_name: pickAt(GROUP_NAMES, n + 3),
      supervisor_name: pickAt(SUPERVISOR_NAMES, n + 4),
      warehouse_location: dept.operation_location,
      operation_location: dept.operation_location,
      store_id: dept.store_main,
      ...retTs,
      general_remarks: materials.some((m) => Number(m.qty_returned) > 0)
        ? 'RETURNED EXCESS STOCK FROM SITE'
        : '',
      materials,
    });
  }

  const angulExtraPlans: Array<{
    woN: number;
    date: string;
    itemN: number;
    qty: number;
    groupIdx: number;
    supervisorIdx: number;
  }> = [
    { woN: 10, date: '2026-02-15', itemN: 11, qty: 3, groupIdx: 1, supervisorIdx: 2 },
    { woN: 10, date: '2026-03-22', itemN: 10, qty: 2, groupIdx: 1, supervisorIdx: 2 },
    { woN: 10, date: '2026-04-18', itemN: 12, qty: 5, groupIdx: 1, supervisorIdx: 2 },
    { woN: 10, date: '2026-05-28', itemN: 13, qty: 1, groupIdx: 1, supervisorIdx: 2 },
    { woN: 10, date: '2026-06-08', itemN: 14, qty: 4, groupIdx: 1, supervisorIdx: 2 },
    { woN: 30, date: '2026-03-05', itemN: 31, qty: 4, groupIdx: 1, supervisorIdx: 2 },
    { woN: 30, date: '2026-04-10', itemN: 30, qty: 2, groupIdx: 1, supervisorIdx: 2 },
    { woN: 30, date: '2026-06-12', itemN: 32, qty: 6, groupIdx: 1, supervisorIdx: 2 },
  ];

  for (const plan of angulExtraPlans) {
    const { dept, woNumber } = resolveDeptWo(plan.woN);
    const site = ANGUL_STEEL_TOWN_SITE;
    if (site !== dept.sites[plan.woN % dept.sites.length]) continue;
    const item = pickItem(plan.itemN);
    const retSeq = nextReturnSeq();
    const retTs = returnAtDate(plan.date);

    returns.push({
      institutionId,
      return_id: formatReturnId(retSeq),
      status: 'Returned',
      work_order_number: woNumber,
      returned_from: site,
      site_name: site,
      block_name: dept.block_name,
      scheme_name: dept.scheme_name,
      group_name: pickAt(GROUP_NAMES, plan.groupIdx),
      supervisor_name: pickAt(SUPERVISOR_NAMES, plan.supervisorIdx),
      warehouse_location: dept.operation_location,
      operation_location: dept.operation_location,
      store_id: dept.store_main,
      ...retTs,
      general_remarks: 'RETURNED EXCESS STOCK FROM ANGUL STEEL TOWN FEEDER SITE',
      materials: [returnMat(item, plan.qty)],
    });
  }

  return { workOrders, boqRows, requisitions, issues, returns };
}
