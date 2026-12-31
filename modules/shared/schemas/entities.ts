import { BOQ_TYPES } from '../boq-types';
import { z } from 'zod';

/** Partition key — always camelCase by convention. */
export const institutionId = z.string().min(1);

export const isoTimestamp = z.string().min(1);

export const optionalString = z.string().optional();
export const optionalNumber = z.number().optional();
export const optionalBoolean = z.boolean().optional();

export const jsonObject = z.record(z.string(), z.unknown());
export const jsonArray = z.array(z.unknown());

/**
 * Work order write schema (derived from beta_tenderflow_work_orders inventory).
 * PK: institutionId | SK: work_order_number
 */
export const WorkOrderWriteSchema = z.object({
  institutionId,
  work_order_number: z.string().min(1),
  status: optionalString,
  wo_date: optionalString,
  department_name: optionalString,
  division: optionalString,
  sub_division: optionalString,
  department_id: optionalString,
  division_id: optionalString,
  sub_division_id: optionalString,
  contractor_name: optionalString,
  tender_notice_number: optionalString,
  tender_value: optionalNumber,
  tender_quote: optionalNumber,
  work_order_value: optionalNumber,
  project_type: optionalString,
  project_name: optionalString,
  completion_date: optionalString,
  gst_percent: optionalNumber,
  cgst: optionalNumber,
  sgst: optionalNumber,
  gross_value: optionalNumber,
  is_gst_included: optionalBoolean,
  document_url: optionalString,
  /** Extra named documents (checklists, approvals, …) attached to the work order. */
  additional_documents: z.array(z.object({
    id: z.string(),
    name: z.string(),
    url: z.string(),
    file_name: optionalString,
    uploaded_at: optionalString,
    uploaded_by: optionalString,
  })).optional(),
  boq_headers: z.array(z.string()).optional(),
  location: optionalString,
  block_name: optionalString,
  scheme_name: optionalString,
  group_name: optionalString,
  group_work_order_number: optionalString,
  vehicle_no: optionalString,
  sheet_link: optionalString,
  /** Optional display name for a division Google Sheet (division_sheet records). */
  sheet_name: optionalString,
  /** TPWODL rate-contract number (optional for other project types). */
  rc_number: optionalString,
  /** SAP WBS element (Tata Power discom work orders). */
  wbs_element: optionalString,
  /** Manually entered billing amount (TPWODL); balance = work_order_value/gross − billing. */
  billing_amount: optionalNumber,
  amendment_ro_date: optionalString,
  remarks: optionalString,
  operation_location: optionalString,
  record_type: optionalString,
  created_by: optionalString,
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).strict();

/** BOQ line write schema. PK: institutionId | SK: boq_id */
export const BoqItemWriteSchema = z.object({
  institutionId,
  boq_id: z.string().min(1),
  work_order_number: z.string().min(1),
  boq_type: z.enum(BOQ_TYPES),
  item_description: optionalString,
  unit: optionalString,
  quantity: optionalNumber,
  rate: optionalNumber,
  amount: optionalNumber,
  sl_no: optionalString,
  item_id: optionalString,
  group_id: optionalString,
  group_item_details: jsonArray.optional(),
  ocr_fields: jsonObject.optional(),
  selection_type: optionalString,
  boq_date: optionalString,
  status: optionalString,
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).strict();

/** Purchase order write schema. PK: institutionId | SK: po_number */
export const PurchaseOrderWriteSchema = z.object({
  institutionId,
  po_number: z.string().min(1),
  department_name: optionalString,
  division: optionalString,
  sub_division: optionalString,
  department_id: optionalString,
  division_id: optionalString,
  sub_division_id: optionalString,
  work_order_number: optionalString,
  vendor_id: optionalString,
  vendor_name: optionalString,
  vendor_address: optionalString,
  contact_person: optionalString,
  contact_number: optionalString,
  address: optionalString,
  gst_number: optionalString,
  terms_and_conditions: optionalString,
  email: optionalString,
  po_date: optionalString,
  expected_delivery_date: optionalString,
  delivery_expected_by: optionalString,
  operation_location: optionalString,
  created_by: optionalString,
  status: optionalString,
  total_amount: optionalNumber,
  gst_percent: optionalNumber,
  is_gst_included: optionalBoolean,
  items: jsonArray.optional(),
  notes: optionalString,
  approved_by: optionalString,
  approved_at: optionalString,
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).strict();

/** Vendor write schema. PK: institutionId | SK: vendor_id */
export const VendorWriteSchema = z.object({
  institutionId,
  vendor_id: z.string().min(1),
  vendor_name: optionalString,
  contact_number: optionalString,
  email: optionalString,
  address: optionalString,
  gst_number: optionalString,
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).strict();

/** Inventory item write schema. PK: institutionId | SK: item_id */
export const ItemWriteSchema = z.object({
  institutionId,
  item_id: z.string().min(1),
  item_code: optionalString,
  /** HSN/SAC code printed on vendor invoices. */
  hsn_code: optionalString,
  /** Default IGST rate (%) used on purchase entry lines. */
  gst_rate: optionalNumber,
  item_name: optionalString,
  item_unit: optionalString,
  item_rate: optionalNumber,
  item_qty: optionalNumber,
  unit: optionalString,
  rate: optionalNumber,
  category: optionalString,
  sub_category: optionalString,
  supply_type: z.enum(['PEW', 'TATA']).optional(),
  location: jsonObject.optional(),
  bhubaneshwar: jsonObject.optional(),
  bhwanipatna: jsonObject.optional(),
  storeStocks: jsonObject.optional(),
  groups: jsonArray.optional(),
  group_allocations: jsonArray.optional(),
  locations: jsonArray.optional(),
  operation_location: optionalString,
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).strict();

/** Item group write schema. PK: institutionId | SK: group_id */
export const ItemGroupWriteSchema = z.object({
  institutionId,
  group_id: z.string().min(1),
  name: optionalString,
  group_name: optionalString,
  description: optionalString,
  sort_order: optionalNumber,
  default_size: optionalString,
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).strict();

/** Stock ledger write schema. */
export const StockWriteSchema = z.object({
  institutionId,
  stock_id: z.string().min(1),
  product_id: z.string().min(1),
  quantity: optionalNumber,
  added_by: optionalString,
  verified_by: optionalString,
}).strict();

/** Action audit write schema. PK: institutionId | SK: action_id */
export const ActionWriteSchema = z.object({
  institutionId,
  action_id: z.string().min(1),
  action_type: z.string().min(1),
  action_status: optionalString,
  action_by: optionalString,
  action_details: jsonObject.optional(),
  details: optionalString,
  item_id: optionalString,
  work_order_number: optionalString,
  adjusted_qty: optionalNumber,
  adj_flow: optionalString,
  operation_location: optionalString,
  store_id: optionalString,
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).strict();

/** Stock requisition write schema. */
export const StockRequisitionWriteSchema = z.object({
  institutionId,
  requisition_id: z.string().min(1),
  status: optionalString,
  linked_work_order: optionalString,
  block_name: optionalString,
  division: optionalString,
  division_id: optionalString,
  group_name: optionalString,
  scheme_name: optionalString,
  project_name: optionalString,
  project_location: optionalString,
  supervisor_name: optionalString,
  asst_manager_name: optionalString,
  created_by: optionalString,
  verified_by: optionalString,
  verified_at: optionalString,
  project_manager_name: optionalString,
  group_work_order_no: optionalString,
  requesting_location: optionalString,
  site_name: optionalString,
  operation_location: optionalString,
  requisition_date: optionalString,
  required_by_date: optionalString,
  project_task_scope: optionalString,
  document_url: optionalString,
  /** All attachments when there is more than one; `document_url` stays the first. */
  documents: jsonArray.optional(),
  materials: jsonArray.optional(),
  items: jsonArray.optional(),
  total_amount: optionalNumber,
  cluster_id: optionalString,
  cluster_name: optionalString,
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).strict();

/** Stock issue (challan) write schema. */
export const StockIssueWriteSchema = z.object({
  institutionId,
  issue_id: z.string().min(1),
  challan_id: optionalString,
  status: optionalString,
  is_draft: optionalBoolean,
  date: optionalString,
  work_order_number: optionalString,
  block_name: optionalString,
  scheme_name: optionalString,
  group_name: optionalString,
  site_name: optionalString,
  supervisor_name: optionalString,
  driver_name: optionalString,
  vehicle_no: optionalString,
  way_bill_no: optionalString,
  requisition_no: optionalString,
  requisition_id: optionalString,
  group_work_order_no: optionalString,
  operation_location: optionalString,
  warehouse_location: optionalString,
  warehouse_label: optionalString,
  store_id: optionalString,
  store_name: optionalString,
  action_by: optionalString,
  issued_by: optionalString,
  materials: jsonArray.optional(),
  cluster_id: optionalString,
  cluster_name: optionalString,
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).strict();

/** Stock return write schema. */
export const StockReturnWriteSchema = z.object({
  institutionId,
  return_id: z.string().min(1),
  status: optionalString,
  work_order_number: optionalString,
  returned_from: optionalString,
  department_name: optionalString,
  division: optionalString,
  operation_location: optionalString,
  warehouse_label: optionalString,
  store_id: optionalString,
  materials: jsonArray.optional(),
  cluster_id: optionalString,
  cluster_name: optionalString,
  /** 'manual' for returns created without an issue challan; 'issue' (default) otherwise. */
  return_type: optionalString,
  return_date: optionalString,
  return_reason: optionalString,
  remarks: optionalString,
  reference_challan: optionalString,
  challan_id: optionalString,
  sub_division: optionalString,
  department_id: optionalString,
  division_id: optionalString,
  sub_division_id: optionalString,
  created_by: optionalString,
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).strict();

/** Stock adjustment write schema. */
export const StockAdjustmentWriteSchema = z.object({
  institutionId,
  adjustment_id: z.string().min(1),
  status: optionalString,
  entry_type: optionalString,
  store_id: optionalString,
  invoice_number: optionalString,
  invoice_date: optionalString,
  receive_date: optionalString,
  vendor_name: optionalString,
  materials: jsonArray.optional(),
  items: jsonArray.optional(),
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).strict();

/** Reconciliation write schema. */
export const ReconciliationWriteSchema = z.object({
  institutionId,
  reconciliation_id: z.string().min(1),
  status: optionalString,
  materials: jsonArray.optional(),
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).strict();

/** Store registry write schema. */
export const StoreWriteSchema = z.object({
  institutionId,
  store_id: z.string().min(1),
  name: optionalString,
  active: optionalBoolean,
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).strict();

/** Profile table uses institution + cognitoId as keys (legacy SK casing). */
export const ProfileWriteSchema = z.object({
  institution: z.string().min(1),
  cognitoId: z.string().min(1),
  email_id: optionalString,
  username: optionalString,
  role: optionalString,
  created_at: isoTimestamp.optional(),
  updated_at: isoTimestamp.optional(),
}).passthrough();

export type SchemaEntity =
  | 'work_orders'
  | 'boq_items'
  | 'purchase_orders'
  | 'vendors'
  | 'items'
  | 'items_group'
  | 'stocks'
  | 'actions'
  | 'profile'
  | 'stock_requisition'
  | 'reconciliation'
  | 'stock_issue'
  | 'stock_return'
  | 'stock_adjustment'
  | 'store_management';

export const WRITE_SCHEMAS: Record<SchemaEntity, z.ZodTypeAny> = {
  work_orders: WorkOrderWriteSchema,
  boq_items: BoqItemWriteSchema,
  purchase_orders: PurchaseOrderWriteSchema,
  vendors: VendorWriteSchema,
  items: ItemWriteSchema,
  items_group: ItemGroupWriteSchema,
  stocks: StockWriteSchema,
  actions: ActionWriteSchema,
  profile: ProfileWriteSchema,
  stock_requisition: StockRequisitionWriteSchema,
  reconciliation: ReconciliationWriteSchema,
  stock_issue: StockIssueWriteSchema,
  stock_return: StockReturnWriteSchema,
  stock_adjustment: StockAdjustmentWriteSchema,
  store_management: StoreWriteSchema,
};
