/**
 * Beta DynamoDB table registry (us-east-2). Keys used for scan/delete.
 */
import { resolve } from 'path';
import { config } from 'dotenv';

config({ path: resolve(__dirname, '../../.env') });

export const BETA_REGION = 'us-east-2';

/** Prod tables live in us-east-1 and must never be targeted by beta purge/seed scripts. */
export const PROD_REGION = 'us-east-1';

/** Table names allowed for beta purge (must not overlap prod table names). */
export const BETA_TABLE_NAME_PREFIX = 'beta_';

export function assertBetaTableName(tableName: string, entity: string): void {
  const allowed =
    tableName.startsWith(BETA_TABLE_NAME_PREFIX)
    || tableName === 'beta_user_profile'
    || tableName === 'beta_vendors_management';
  if (!allowed) {
    throw new Error(
      `Refusing to purge non-beta table "${tableName}" (${entity}). `
      + `Beta scripts only touch tables prefixed with "${BETA_TABLE_NAME_PREFIX}" in ${BETA_REGION}.`,
    );
  }
}

export const INSTITUTION_ID = process.env.BETA_SEED_INSTITUTION || 'PABITRA001';

export type TableKeySpec =
  | { pk: 'institutionId'; sk: string }
  | { pk: 'institution'; sk: string };

export interface BetaTableConfig {
  entity: string;
  tableName: string;
  keys: TableKeySpec;
  /** If true, never purged by default */
  preserveOnPurge?: boolean;
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env: ${name}`);
  return v;
}

export const BETA_TABLES: BetaTableConfig[] = [
  { entity: 'work_orders', tableName: env('BETA_WORK_ORDERS_TABLE'), keys: { pk: 'institutionId', sk: 'work_order_number' } },
  { entity: 'boq_items', tableName: env('BETA_BOQ_ITEMS_TABLE'), keys: { pk: 'institutionId', sk: 'boq_id' } },
  { entity: 'purchase_orders', tableName: env('BETA_PURCHASE_ORDERS_TABLE'), keys: { pk: 'institutionId', sk: 'po_number' } },
  { entity: 'vendors', tableName: env('BETA_VENDORS_TABLE'), keys: { pk: 'institutionId', sk: 'vendor_id' } },
  { entity: 'vendors_management', tableName: env('BETA_VENDORS_MANAGEMENT_TABLE'), keys: { pk: 'institutionId', sk: 'vendor_id' } },
  { entity: 'items', tableName: env('BETA_ITEMS_TABLE'), keys: { pk: 'institutionId', sk: 'item_id' }, preserveOnPurge: true },
  { entity: 'items_group', tableName: env('BETA_ITEMS_GROUP_TABLE'), keys: { pk: 'institutionId', sk: 'group_id' } },
  { entity: 'stocks', tableName: env('BETA_STOCKS_TABLE'), keys: { pk: 'institutionId', sk: 'stock_id' } },
  { entity: 'actions', tableName: env('BETA_ACTIONS_TABLE'), keys: { pk: 'institutionId', sk: 'action_id' } },
  { entity: 'profile', tableName: env('BETA_PROFILE_TABLE'), keys: { pk: 'institution', sk: 'cognitoId' } },
  { entity: 'stock_requisition', tableName: env('BETA_STOCK_REQUISITION_TABLE'), keys: { pk: 'institutionId', sk: 'requisition_id' } },
  { entity: 'reconciliation', tableName: env('BETA_RECONCILIATION_TABLE'), keys: { pk: 'institutionId', sk: 'reconciliation_id' } },
  { entity: 'stock_issue', tableName: env('BETA_STOCK_ISSUE_TABLE'), keys: { pk: 'institutionId', sk: 'issue_id' } },
  { entity: 'stock_return', tableName: env('BETA_STOCK_RETURN_TABLE'), keys: { pk: 'institutionId', sk: 'return_id' } },
  { entity: 'stock_adjustment', tableName: env('BETA_STOCK_ADJUSTMENT_TABLE'), keys: { pk: 'institutionId', sk: 'adjustment_id' } },
  { entity: 'store_management', tableName: env('BETA_STORE_MANAGEMENT_TABLE'), keys: { pk: 'institutionId', sk: 'store_id' } },
  { entity: 'default_boq', tableName: env('BETA_DEFAULT_BOQ_TABLE'), keys: { pk: 'institutionId', sk: 'default_boq_id' } },
];

/** Known camelCase ↔ snake_case duplicate pairs from field-schema aliases */
export const DUPLICATE_FIELD_PAIRS: Array<[string, string]> = [
  ['work_order_number', 'woNumber'],
  ['department_name', 'deptName'],
  ['block_name', 'blockName'],
  ['contractor_name', 'contractorName'],
  ['completion_date', 'completionDate'],
  ['wo_date', 'woDate'],
  ['item_id', 'itemId'],
  ['quantity', 'qty'],
  ['store_id', 'storeId'],
  ['action_by', 'actionBy'],
  ['operation_location', 'operationLocation'],
  ['challan_id', 'challanNo'],
  ['group_id', 'groupId'],
  ['item_description', 'itemDescription'],
  ['adjusted_qty', 'adjQty'],
  ['adj_flow', 'adjFlow'],
  ['return_id', 'returnId'],
  ['requisition_id', 'requisitionId'],
];

export function buildKey(item: Record<string, unknown>, keys: TableKeySpec): Record<string, unknown> | null {
  const pkVal = resolveKeyField(item, keys.pk);
  const skVal = resolveKeyField(item, keys.sk);
  if (pkVal === undefined || pkVal === null || skVal === undefined || skVal === null) return null;
  return { [keys.pk]: pkVal, [keys.sk]: skVal };
}

/** Resolve DynamoDB key attribute values, including legacy camelCase duplicates. */
export function resolveKeyField(item: Record<string, unknown>, field: string): unknown {
  const aliases = KEY_FIELD_ALIASES[field] ?? [field];
  for (const key of aliases) {
    const val = item[key];
    if (val !== undefined && val !== null && val !== '') return val;
  }
  return undefined;
}

const KEY_FIELD_ALIASES: Record<string, string[]> = {
  institutionId: ['institutionId', 'institution'],
  institution: ['institution', 'institutionId'],
  work_order_number: ['work_order_number', 'woNumber'],
  boq_id: ['boq_id', 'boqId'],
  po_number: ['po_number', 'poNumber'],
  vendor_id: ['vendor_id', 'vendorId'],
  item_id: ['item_id', 'itemId'],
  group_id: ['group_id', 'groupId'],
  stock_id: ['stock_id', 'stockId'],
  action_id: ['action_id', 'actionId'],
  cognitoId: ['cognitoId', 'cognito_id'],
  requisition_id: ['requisition_id', 'requisitionId'],
  reconciliation_id: ['reconciliation_id', 'reconciliationId'],
  issue_id: ['issue_id', 'issueId', 'challan_id', 'challanId'],
  return_id: ['return_id', 'returnId'],
  adjustment_id: ['adjustment_id', 'adjustmentId'],
  store_id: ['store_id', 'storeId'],
  default_boq_id: ['default_boq_id', 'defaultBoqId'],
  record_id: ['record_id', 'recordId'],
};

export function detectDuplicateFields(rows: Record<string, unknown>[]): Array<{
  snake: string;
  camel: string;
  bothPresentCount: number;
  rowPct: number;
}> {
  const out: Array<{ snake: string; camel: string; bothPresentCount: number; rowPct: number }> = [];
  for (const [snake, camel] of DUPLICATE_FIELD_PAIRS) {
    let both = 0;
    for (const row of rows) {
      const hasSnake = row[snake] !== undefined && row[snake] !== null && row[snake] !== '';
      const hasCamel = row[camel] !== undefined && row[camel] !== null && row[camel] !== '';
      if (hasSnake && hasCamel) both += 1;
    }
    if (both > 0) {
      out.push({
        snake,
        camel,
        bothPresentCount: both,
        rowPct: rows.length ? Math.round((both / rows.length) * 100) : 0,
      });
    }
  }
  return out.sort((a, b) => b.bothPresentCount - a.bothPresentCount);
}
