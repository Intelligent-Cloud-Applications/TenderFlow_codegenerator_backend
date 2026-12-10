/**
 * One loader per overview figure. The summary counts these rows and the details
 * pop-ups list them, so a count and its list always follow the same rules.
 * Drafts are left out everywhere.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../inventory/dynamo-client';
import { challanStatus, isDraft } from '../../inventory/functions/issues/records';
import {
  ITEMS_TABLE,
  LOW_STOCK_THRESHOLD,
  PURCHASE_ORDERS_TABLE,
  STOCK_REQUISITION_TABLE,
  STOCK_RETURN_TABLE,
  WORK_ORDERS_TABLE,
  isPendingNotVerifiedStatus,
  isVerifiedWorkOrderStatus,
  normalizeStatusKey,
  parseOverviewDateKey,
  resolveCompletionBucket,
  resolveLocationStockQty,
  resolveWorkOrderProjectedValue,
  toNumber,
} from '../../inventory/functions/dashboard/overview-shared';
import { STOCK_ISSUE_TABLE } from '../../inventory/functions/dashboard/overview-extended';
import { profileDocClient } from '../../../functions/profile/dynamo-client';
import { isDivisionSheetRecord } from '../../shared/division-sheet';
import { matchesOperationLocation, readOperationLocation } from '../../shared/list-params';
import { stageLabelKey } from '../../shared/stage-labels';

type Row = Record<string, unknown>;

/** A listed record: `groups` are the status filters it belongs to, besides "all". */
export type OverviewRecord = {
  id: string;
  groups: string[];
  [field: string]: unknown;
};

const isProd = process.env.STAGE === 'prod';
const VENDORS_TABLE = isProd ? process.env.VENDORS_TABLE : process.env.BETA_VENDORS_TABLE;
const STORES_TABLE = isProd ? process.env.STORE_MANAGEMENT_TABLE : process.env.BETA_STORE_MANAGEMENT_TABLE;
const PROFILE_TABLE = isProd ? process.env.PROFILE_TABLE : process.env.BETA_PROFILE_TABLE;

/** Vendors live in the Lambda's own region, as in the vendor list function. */
const localDocClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const text = (...values: unknown[]): string => {
  for (const value of values) {
    const found = String(value ?? '').trim();
    if (found) return found;
  }
  return '';
};

/** Reads every row of one institution, fetching only `fields`. */
const WO_BILLS_TABLE = process.env.STAGE === 'prod' ? process.env.WO_BILLS_TABLE : process.env.BETA_WO_BILLS_TABLE;

async function readAll(
  client: DynamoDBDocumentClient,
  table: string | undefined,
  institutionId: string,
  fields: string[],
  partitionKey = 'institutionId',
): Promise<Row[]> {
  if (!table) throw new Error('Table is not configured');
  const names: Record<string, string> = { '#pk': partitionKey };
  const projection = fields.map((field, index) => {
    names[`#f${index}`] = field;
    return `#f${index}`;
  });
  const rows: Row[] = [];
  let key: Row | undefined;
  do {
    const page = await client.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: '#pk = :i',
      ExpressionAttributeValues: { ':i': institutionId },
      ExpressionAttributeNames: names,
      ProjectionExpression: projection.join(', '),
      ExclusiveStartKey: key,
    }));
    rows.push(...((page.Items ?? []) as Row[]));
    key = page.LastEvaluatedKey as Row | undefined;
  } while (key);
  return rows;
}

const sortKeyOf = (...values: unknown[]) => parseOverviewDateKey(text(...values)) ?? '';

/** Newest first, then by id from the highest. */
function newestFirst<T extends OverviewRecord & { sortDate: string }>(rows: T[]): T[] {
  return rows.sort((a, b) => b.sortDate.localeCompare(a.sortDate)
    || b.id.localeCompare(a.id, undefined, { numeric: true }));
}

const byName = (a: OverviewRecord, b: OverviewRecord) =>
  String(a.name).localeCompare(String(b.name), undefined, { numeric: true }) || a.id.localeCompare(b.id);

const STATUS_FIELDS = ['status', 'is_draft', 'isDraft'];
const LOCATION_FIELDS = ['operation_location', 'operationLocation', 'warehouse_location', 'warehouseLocation'];

/** Records at the location, without drafts. */
function publishedAt(rows: Row[], loc: string): Row[] {
  return rows.filter((row) => matchesOperationLocation(row, loc) && !isDraft(row));
}

function statusGroup(row: Row, groups: Record<string, string[]>): string[] {
  const key = normalizeStatusKey(row.status);
  return [Object.keys(groups).find((name) => groups[name].includes(key)) ?? 'other'];
}

type Group = { id: string; groups: string[]; name: string; count: number; department?: string; division?: string };

export function createDatasets(institutionId: string, loc: string, period?: { from: string; to: string }) {
  /** Keeps records dated inside the period; undated records are left out while a period is chosen. */
  const inPeriod = <T extends { sortDate: string }>(rows: T[]): T[] => (period
    ? rows.filter((row) => row.sortDate >= period.from && row.sortDate <= period.to)
    : rows);
  const cache = new Map<string, Promise<unknown>>();
  /** Each table is read once per request, however many figures use it. */
  function once<T>(name: string, load: () => Promise<T>): Promise<T> {
    let found = cache.get(name) as Promise<T> | undefined;
    if (!found) {
      found = load();
      cache.set(name, found);
    }
    return found;
  }
  const inventory = (table: string | undefined, fields: string[]) =>
    readAll(inventoryDocClient, table, institutionId, fields);

  /** Saved RA / final bills per work order (drafts left out); these replace the older billing_amount field. */
  const billedByBills = () => once('bills', async () => {
    const map = new Map<string, number>();
    if (!WO_BILLS_TABLE) return map;
    const rows = await inventory(WO_BILLS_TABLE, ['bill_id', 'work_order_number', 'status', 'net_payable']).catch(() => [] as Row[]);
    for (const row of rows) {
      if (!text(row.bill_id).startsWith('BILL') || text(row.status) === 'draft') continue;
      const wo = text(row.work_order_number);
      map.set(wo, (map.get(wo) ?? 0) + toNumber(row.net_payable));
    }
    return map;
  });

  const workOrders = () => once('work-orders', async () => {
    const bills = await billedByBills();
    return inPeriod(newestFirst((await inventory(WORK_ORDERS_TABLE, [
    'work_order_number', 'wo_date', 'department_name', 'division', 'sub_division', 'status', 'is_draft',
    'work_order_value', 'gross_value', 'cgst', 'sgst', 'is_gst_included', 'billing_amount', 'created_at',
    ...LOCATION_FIELDS,
  ]))
    .filter((row) => !isDivisionSheetRecord(row.work_order_number))
    .filter((row) => matchesOperationLocation(row, loc) && !isDraft(row) && text(row.work_order_number))
    .map((row) => {
      const verified = isVerifiedWorkOrderStatus(row.status);
      const billingAmount = bills.has(text(row.work_order_number))
        ? Math.round((bills.get(text(row.work_order_number)) ?? 0) * 100) / 100
        : toNumber(row.billing_amount);
      const stage = verified ? resolveCompletionBucket(row.status) : null;
      const groups: string[] = [
        verified ? 'verified' : isPendingNotVerifiedStatus(row.status) ? 'pending' : 'other',
      ];
      if (stage) groups.push(stage);
      if (verified && billingAmount > 0) groups.push('billed');
      return {
        id: text(row.work_order_number),
        groups,
        sortDate: sortKeyOf(row.wo_date, row.created_at),
        date: text(row.wo_date),
        department: text(row.department_name),
        division: text(row.division),
        subDivision: text(row.sub_division),
        status: text(row.status) || 'pending',
        value: resolveWorkOrderProjectedValue(row),
        billingAmount,
      };
    })));
  });

  const items = () => once('items', async () => (await inventory(ITEMS_TABLE, [
    'item_id', 'item_name', 'unit', 'location', 'locations', 'bhubaneshwar', 'bhwanipatna',
    'bhubaneshwarMap', 'bhwanipatnaMap', 'bhubaneswar', 'bhawanipatna',
  ]))
    .map((row) => {
      const stock = resolveLocationStockQty(row, loc);
      return {
        id: text(row.item_id),
        groups: stock < LOW_STOCK_THRESHOLD ? ['lowStock'] : [],
        name: text(row.item_name),
        unit: text(row.unit),
        stock,
      };
    })
    .sort(byName));

  const purchaseOrders = () => once('purchase-orders', async () => {
    const [rows, orders] = await Promise.all([
      inventory(PURCHASE_ORDERS_TABLE, [
        'po_number', 'po_date', 'work_order_number', 'vendor_name', 'total_amount', 'created_at',
        ...STATUS_FIELDS, ...LOCATION_FIELDS,
      ]),
      workOrders(),
    ]);
    const known = new Set(orders.map((order) => order.id));
    // A purchase order belongs here by its own location or through its work order.
    return inPeriod(newestFirst(rows
      .filter((row) => !isDraft(row)
        && (matchesOperationLocation(row, loc) || known.has(text(row.work_order_number))))
      .map((row) => ({
        id: text(row.po_number),
        groups: statusGroup(row, {
          pending: ['', 'pending', 'submitted'],
          verified: ['approved', 'verified', 'completed'],
        }),
        sortDate: sortKeyOf(row.po_date, row.created_at),
        date: text(row.po_date, row.created_at),
        workOrderNo: text(row.work_order_number),
        vendor: text(row.vendor_name),
        amount: toNumber(row.total_amount),
        status: text(row.status) || 'pending',
      }))));
  });

  const requisitions = () => once('requisitions', async () => inPeriod(newestFirst(publishedAt(
    await inventory(STOCK_REQUISITION_TABLE, [
      'requisition_id', 'requisition_date', 'linked_work_order', 'site_name', 'created_at',
      ...STATUS_FIELDS, ...LOCATION_FIELDS,
    ]),
    loc,
  ).map((row) => ({
    id: text(row.requisition_id),
    // A verified requisition moves on to an issue status once a challan is raised.
    groups: statusGroup(row, {
      notVerified: ['', 'pending'],
      verified: ['verified', 'approved', 'issued', 'partiallyissued'],
    }),
    sortDate: sortKeyOf(row.requisition_date, row.created_at),
    date: text(row.requisition_date, row.created_at),
    workOrderNo: text(row.linked_work_order),
    site: text(row.site_name),
    status: text(row.status) || 'pending',
  })))));

  const challans = () => once('challans', async () => inPeriod(newestFirst(publishedAt(
    await inventory(STOCK_ISSUE_TABLE, [
      'issue_id', 'challan_id', 'challan_no', 'issue_date', 'date', 'work_order_number', 'site_name',
      'materials', 'created_at', ...STATUS_FIELDS, ...LOCATION_FIELDS,
    ]),
    loc,
  ).map((row) => {
    // Same rule as the Challan Records page, which also looks at the line quantities.
    const status = challanStatus(row);
    return {
      id: text(row.challan_no, row.challan_id, row.issue_id),
      groups: [status === 'issued' ? 'issued' : status === 'partially_issued' ? 'partiallyIssued' : 'other'],
      sortDate: sortKeyOf(row.issue_date, row.date, row.created_at),
      date: text(row.issue_date, row.date, row.created_at),
      workOrderNo: text(row.work_order_number),
      site: text(row.site_name),
      status,
    };
  }))));

  const returns = () => once('returns', async () => inPeriod(newestFirst(publishedAt(
    await inventory(STOCK_RETURN_TABLE, [
      'return_id', 'return_date', 'work_order_number', 'returned_from', 'created_at',
      ...STATUS_FIELDS, ...LOCATION_FIELDS,
    ]),
    loc,
  ).map((row) => ({
    id: text(row.return_id),
    groups: statusGroup(row, { pending: ['', 'pending'], completed: ['completed', 'returned'] }),
    sortDate: sortKeyOf(row.return_date, row.created_at),
    date: text(row.return_date, row.created_at),
    workOrderNo: text(row.work_order_number),
    site: text(row.returned_from),
    status: text(row.status) || 'pending',
  })))));

  /** Staff, vendors and items are shared by all locations. Only name and role leave the server. */
  const staff = () => once('staff', async () => (await readAll(
    profileDocClient, PROFILE_TABLE, institutionId, ['cognitoId', 'name', 'userName', 'role'], 'institution',
  ))
    .map((row) => ({
      id: text(row.cognitoId),
      groups: [text(row.role).toLowerCase().replace(/[\s_-]+/g, '')],
      name: text(row.name, row.userName) || 'Unnamed user',
      role: text(row.role),
    }))
    .sort(byName));

  const vendors = () => once('vendors', async () => (await readAll(
    localDocClient, VENDORS_TABLE, institutionId,
    ['vendor_id', 'vendor_name', 'company_name', 'address', 'vendor_address', 'office_address'],
  ))
    .map((row) => ({
      id: text(row.vendor_id),
      groups: [] as string[],
      name: text(row.vendor_name, row.company_name),
      address: text(row.address, row.vendor_address, row.office_address),
    }))
    .filter((row) => row.name)
    .sort(byName));

  const stores = () => once('stores', async () => (await inventory(STORES_TABLE, [
    'store_id', 'store_name', 'storeName', 'name', 'address', ...LOCATION_FIELDS,
  ]))
    // A store without a location is shown everywhere.
    .filter((row) => !readOperationLocation(row) || matchesOperationLocation(row, loc))
    .map((row) => ({
      id: text(row.store_id),
      groups: [] as string[],
      name: text(row.store_name, row.storeName, row.name, row.store_id),
      address: text(row.address),
    }))
    .sort(byName));

  /** Departments, divisions and sub-divisions that appear on the work orders. */
  const organisation = () => once('organisation', async () => {
    const departments = new Map<string, Group>();
    const divisionsByDepartment = new Map<string, Map<string, Group>>();
    const divisions = new Map<string, Group>();
    const subDivisions = new Map<string, Group>();
    const bump = (map: Map<string, Group>, id: string, fields: Pick<Group, 'name' | 'department' | 'division'>) => {
      const group = map.get(id) ?? { id, groups: [], count: 0, ...fields };
      group.count += 1;
      map.set(id, group);
    };

    for (const order of await workOrders()) {
      const departmentName = order.department || 'N/A';
      const divisionName = order.division || 'N/A';
      const departmentKey = stageLabelKey(departmentName);
      const divisionKey = `${departmentKey}|${stageLabelKey(divisionName)}`;

      bump(departments, departmentKey, { name: departmentName });
      const own = divisionsByDepartment.get(departmentKey) ?? new Map<string, Group>();
      divisionsByDepartment.set(departmentKey, own);
      bump(own, divisionKey, { name: divisionName });

      if (divisionName === 'N/A') continue;
      bump(divisions, divisionKey, { name: divisionName, department: departmentName });
      if (order.subDivision) {
        bump(subDivisions, `${divisionKey}|${stageLabelKey(order.subDivision)}`, {
          name: order.subDivision, department: departmentName, division: divisionName,
        });
      }
    }

    const byCount = (a: Group, b: Group) => b.count - a.count || a.name.localeCompare(b.name);
    const ordered = [...departments.values()].sort(byCount);
    return {
      departments: ordered.filter((department) => department.id !== 'n/a'),
      divisions: [...divisions.values()].sort(byCount),
      subDivisions: [...subDivisions.values()].sort(byCount),
      breakdown: ordered.map((department) => ({
        name: department.name,
        count: department.count,
        divisions: [...(divisionsByDepartment.get(department.id)?.values() ?? [])]
          .sort(byCount)
          .map(({ name, count }) => ({ name, count })),
      })),
    };
  });

  return {
    'work-orders': workOrders,
    items,
    'purchase-orders': purchaseOrders,
    requisitions,
    challans,
    returns,
    staff,
    vendors,
    stores,
    departments: async () => (await organisation()).departments,
    divisions: async () => (await organisation()).divisions,
    'sub-divisions': async () => (await organisation()).subDivisions,
    organisation,
  };
}

export type DetailType = Exclude<keyof ReturnType<typeof createDatasets>, 'organisation'>;

/** Status filters each type accepts. */
export const DETAIL_STATUSES: Record<DetailType, string[]> = {
  'work-orders': ['verified', 'pending', 'notStarted', 'inProgress', 'completed', 'billed', 'other'],
  items: ['lowStock'],
  'purchase-orders': ['verified', 'pending', 'other'],
  requisitions: ['verified', 'notVerified', 'other'],
  challans: ['issued', 'partiallyIssued', 'other'],
  returns: ['completed', 'pending', 'other'],
  staff: ['operator', 'storemanager', 'admin', 'superadmin'],
  vendors: [],
  stores: [],
  departments: [],
  divisions: [],
  'sub-divisions': [],
};

/** `{ total, <status>: n, ... }` for the given status filters. */
export function countGroups(rows: { groups: string[] }[], groups: string[]): Record<string, number> {
  const counts: Record<string, number> = { total: rows.length };
  for (const group of groups) counts[group] = 0;
  for (const row of rows) {
    for (const group of row.groups) {
      if (group !== 'total' && group in counts) counts[group] += 1;
    }
  }
  return counts;
}
