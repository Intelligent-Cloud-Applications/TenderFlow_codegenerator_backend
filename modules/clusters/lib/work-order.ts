import { BatchGetCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { normalizeWorkOrderStatus } from '../../shared/work-order-status';
import { docClient, TABLES } from './config';
import { HttpError } from './http';
import { roundMoney } from './money';

export interface WorkOrderInfo {
  workOrderNumber: string;
  departmentName: string;
  division: string;
  projectType: string;
  status: string;
  /** Gross when GST is included, net otherwise — same as the frontend `getWorkOrderListAmount`. */
  value: number;
  gstIncluded: boolean;
}

export interface BoqInfo {
  boqId: string;
  slNo: string;
  itemCode: string;
  description: string;
  unit: string;
  rate: number;
  qty: number;
}

const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v).trim());
const num = (v: unknown): number => Number(v) || 0;

export function toWorkOrderInfo(item: Record<string, unknown>): WorkOrderInfo {
  const gstIncluded = item.is_gst_included !== false;
  const net = roundMoney(num(item.work_order_value ?? item.woValue));
  const gross = roundMoney(num(item.gross_value ?? item.grossValue));
  return {
    workOrderNumber: str(item.work_order_number ?? item.woNumber),
    departmentName: str(item.department_name ?? item.deptName),
    division: str(item.division ?? item.division_name ?? item.divisionName),
    projectType: str(item.project_type ?? item.projectType),
    status: str(item.status),
    value: gstIncluded ? (gross > 0 ? gross : net) : net,
    gstIncluded,
  };
}

export async function getWorkOrder(institutionId: string, workOrderNumber: string): Promise<WorkOrderInfo> {
  const result = await docClient.send(
    new GetCommand({ TableName: TABLES.workOrders, Key: { institutionId, work_order_number: workOrderNumber } }),
  );
  if (!result.Item) throw new HttpError(404, `Work order ${workOrderNumber} not found`);
  return toWorkOrderInfo(result.Item as Record<string, unknown>);
}

export function assertOperable(wo: WorkOrderInfo): void {
  if (normalizeWorkOrderStatus(wo.status) === 'completed') {
    throw new HttpError(409, `Work order ${wo.workOrderNumber} is completed; clusters can no longer be changed`);
  }
}

export const isBorewellProject = (projectType: string | undefined): boolean =>
  String(projectType || '').toUpperCase().includes('BOREWELL');

/** Loads BOQ lines by id and checks they belong to the work order. */
export async function getBoqItems(
  institutionId: string,
  workOrderNumber: string,
  boqIds: string[],
  options: { allowMissing?: boolean } = {},
): Promise<Map<string, BoqInfo>> {
  const unique = [...new Set(boqIds)];
  const found = new Map<string, BoqInfo>();
  for (let i = 0; i < unique.length; i += 100) {
    let keys: Record<string, unknown>[] | undefined = unique
      .slice(i, i + 100)
      .map((boq_id) => ({ institutionId, boq_id }));
    for (let attempt = 0; keys && keys.length && attempt < 5; attempt++) {
      const result = await docClient.send(
        new BatchGetCommand({ RequestItems: { [TABLES.boqItems]: { Keys: keys } } }),
      );
      for (const raw of result.Responses?.[TABLES.boqItems] ?? []) {
        const item = raw as Record<string, unknown>;
        const itemWo = str(item.work_order_number ?? item.woNumber);
        if (itemWo && itemWo !== workOrderNumber) continue;
        const boqId = str(item.boq_id);
        found.set(boqId, {
          boqId,
          slNo: str(item.sl_no ?? item.serialNumber),
          itemCode: str(item.item_id ?? item.group_id),
          description: str(item.item_description ?? item.itemDescription ?? item.description),
          unit: str(item.unit),
          rate: num(item.rate ?? item.item_rate ?? item.itemRate),
          qty: num(item.quantity ?? item.qty),
        });
      }
      keys = result.UnprocessedKeys?.[TABLES.boqItems]?.Keys as Record<string, unknown>[] | undefined;
    }
  }
  const missing = unique.filter((id) => !found.has(id));
  if (missing.length && !options.allowMissing) {
    throw new HttpError(400, `BOQ item(s) not found on work order ${workOrderNumber}: ${missing.slice(0, 5).join(', ')}`);
  }
  return found;
}
