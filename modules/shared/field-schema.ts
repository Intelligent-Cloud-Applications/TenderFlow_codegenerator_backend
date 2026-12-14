/**
 * Canonical DynamoDB field naming: snake_case everywhere except `institutionId`.
 * Accept camelCase / legacy aliases on input; persist snake_case only on write.
 */

/** Keys that must never be renamed or stripped. */
export const PRESERVE_KEYS = new Set(['institutionId']);

/** snake_case canonical key → alternate input keys (camelCase + legacy aliases). */
export const SNAKE_FIELD_ALIASES: Record<string, readonly string[]> = {
  work_order_number: ['woNumber', 'woNum', 'workOrderNumber', 'work_order_id', 'workOrderNo'],
  department_name: ['deptName'],
  sub_division: ['subDivision', 'subdivision', 'sub_div'],
  contractor_name: ['contractorName'],
  project_type: ['projectType'],
  project_name: ['projectName'],
  block_name: ['blockName'],
  scheme_name: ['scheme', 'schemeName'],
  wo_date: ['woDate'],
  tender_notice_number: ['tenderNoticeNumber'],
  completion_date: ['completionDate'],
  tender_value: ['tenderValue'],
  tender_quote: ['tenderQuote'],
  work_order_value: ['woValue'],
  gross_value: ['grossValue'],
  document_url: ['supportingDocument', 'documentUrl'],
  boq_headers: ['boqHeaders'],
  group_name: ['groupName'],
  group_work_order_no: ['groupWorkOrderNo', 'group_work_order_number'],
  vehicle_no: ['vehicleNo'],
  sheet_link: ['sheetLink'],
  sheet_name: ['sheetName'],
  rc_number: ['rcNumber', 'rc_no', 'rcNo'],
  wbs_element: ['wbsElement'],
  billing_amount: ['billingAmount'],
  created_by: ['createdBy'],
  created_at: ['createdAt'],
  updated_at: ['updatedAt'],
  operation_location: ['operationLocation', 'warehouse_location', 'warehouseLocation', 'warehouseId', 'wareHouseId'],

  boq_id: ['boqNumber'],
  boq_type: ['boqType'],
  boq_date: ['boqDate'],
  item_id: ['itemId', 'id'],
  item_description: ['itemDescription', 'description'],
  item_name: ['itemName', 'name'],
  item_code: ['itemCode'],
  product_id: ['productId'],
  quantity: ['qty'],
  sl_no: ['serialNumber', 'slNo'],
  ocr_fields: ['ocrFields'],
  selection_type: ['selectionType'],
  group_id: ['groupId'],
  group_item_details: ['groupItemDetails', 'group_items', 'groupItems', 'expanded_items', 'expandedItems'],

  po_number: ['poNumber'],
  vendor_name: ['vendorName'],
  total_amount: ['totalAmount'],
  contact_number: ['contactNumber'],
  gst_number: ['gstNumber'],
  po_date: ['poDate'],
  expected_delivery_date: ['delivery_expected_by', 'expectedDeliveryDate'],
  delivery_expected_by: ['expected_delivery_date', 'expectedDeliveryDate'],
  vendor_address: ['address'],

  item_qty: ['itemQty'],
  item_unit: ['itemUnit', 'uom'],
  item_rate: ['itemRate'],
  sub_category: ['subCategory'],
  supply_type: ['supplyType'],

  issue_id: ['issueId'],
  issue_date: ['issueDate', 'date'],
  issue_type: ['issueType'],
  purpose: ['Purpose', 'issue_purpose', 'issuePurpose'],
  issued_to: ['issuedTo'],
  authorised_by: ['authorisedBy', 'authorizedBy', 'authorized_by'],
  cluster_id: ['clusterId'],
  cluster_name: ['clusterName'],
  challan_id: ['challanId', 'challanNo'],
  is_draft: ['isDraft'],
  site_name: ['siteName', 'requesting_location', 'requestingLocation'],
  store_id: ['storeId', 'store', 'vendor', 'vendorId'],
  supervisor_name: ['supervisorName'],
  driver_name: ['driverName'],
  way_bill_no: ['wayBillNo'],
  requisition_no: ['requisitionNo', 'requisition_number'],
  qty_issued: ['qtyIssued'],
  qty_returned: ['qtyReturned'],

  requisition_id: ['requisitionId', 'requisition_number'],
  requisition_date: ['requisitionDate'],
  required_by_date: ['requiredByDate'],
  project_manager_name: ['projectManagerName'],
  project_task_scope: ['projectTaskScope'],
  linked_work_order: ['linkedWorkOrder'],
  boq_qty: ['boqQty'],
  current_po_qty: ['currentPoQty'],

  adjustment_id: ['adjustmentId'],
  invoice_number: ['invoiceNumber'],
  invoice_date: ['invoiceDate'],
  receive_date: ['receiveDate'],
  attachment_url: ['attachmentUrl'],
  attachment_name: ['attachmentName'],
  current_qty: ['currentQty'],
  new_qty: ['newQty'],
  adjusted_qty: ['delta', 'adjQty'],

  action_details: ['actionDetails'],
  action_type: ['actionType'],
  action_status: ['actionStatus'],
  action_by: ['actionBy', 'action_by_user'],
  adj_flow: ['adjFlow'],

  return_id: ['returnId'],
  returned_from: ['returnedFrom'],

  store_name: ['storeName'],
  record_type: ['recordType'],
  vendor_id: ['vendorId'],
  reconciliation_id: ['reconciliationId'],
  warehouse_label: ['warehouseLabel'],
  stock_id: ['stockId'],
  cognito_id: ['cognitoId'],
  approved_by: ['approvedBy'],
  approved_at: ['approvedAt'],
  email_id: ['emailId'],
  phone_number: ['phoneNumber', 'phone'],
  profile_picture: ['profilePicture'],
  default_size: ['defaultSize'],
};

const ALIAS_TO_CANONICAL = new Map<string, string>();
for (const [canonical, aliases] of Object.entries(SNAKE_FIELD_ALIASES)) {
  for (const alias of aliases) {
    ALIAS_TO_CANONICAL.set(alias, canonical);
  }
}

/** Object keys normalized recursively when `{ deep: true }`. */
const DEEP_OBJECT_KEYS = new Set([
  'materials',
  'items',
  'action_details',
  'group_item_details',
  'group_allocations',
]);

/** Single-word keys allowed through without an underscore (not aliases). */
const PASSTHROUGH_SCALAR_KEYS = new Set([
  'status',
  'division',
  'location',
  'email',
  'gst_percent',
  'cgst',
  'sgst',
  'rate',
  'unit',
  'amount',
  'category',
  'details',
  'notes',
  'remarks',
  'materials',
  'items',
  'groups',
  'group_allocations',
  'storeStocks',
  'location',
  'bhubaneshwar',
  'bhwanipatna',
  'is_gst_included',
  'entry_type',
  'institution',
  'role',
  'name',
  'phone',
  'address',
  'gst',
  'pan',
  'bank',
  'ifsc',
  'account',
  'level',
  'permissions',
  'modules',
  'features',
  'access',
  'password',
  'username',
  'label',
  'type',
  'value',
  'metadata',
  'source',
  'destination',
  'reason',
  'purpose',
  'reference',
  'comment',
  'comments',
  'priority',
  'title',
  'description',
  'version',
  'active',
  'enabled',
  'disabled',
  'deleted',
  'verified',
  'approved',
  'rejected',
  'pending',
  'draft',
  'submitted',
  'completed',
  'cancelled',
  'total',
  'subtotal',
  'discount',
  'tax',
  'currency',
  'country',
  'state',
  'city',
  'pincode',
  'zip',
  'pin',
  'code',
  'sku',
  'barcode',
  'hsn',
  'sac',
]);

/** Keys never updated via generic update handlers. */
export const UPDATE_IMMUTABLE_KEYS = new Set([
  'institutionId',
  'id',
  'created_at',
  'createdAt',
  'updated_at',
  'work_order_number',
  'woNumber',
  'workOrderNumber',
  'po_number',
  'poNumber',
  'boq_id',
  'boqNumber',
  'item_id',
  'itemId',
  'issue_id',
  'issueId',
  'challan_id',
  'challanId',
  'requisition_id',
  'requisitionId',
  'return_id',
  'returnId',
  'adjustment_id',
  'adjustmentId',
  'action_id',
  'actionId',
  'store_id',
  'group_id',
  'groupId',
]);

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

export function pickCoalesced(body: Record<string, unknown>, snakeKey: string): unknown {
  if (!isBlank(body[snakeKey])) return body[snakeKey];
  const aliases = SNAKE_FIELD_ALIASES[snakeKey];
  if (!aliases) return undefined;
  for (const alias of aliases) {
    if (!isBlank(body[alias])) return body[alias];
  }
  return undefined;
}

function isAliasKey(key: string): boolean {
  return ALIAS_TO_CANONICAL.has(key);
}

function shouldPassthrough(key: string): boolean {
  if (PRESERVE_KEYS.has(key)) return true;
  if (key.includes('_')) return true;
  if (PASSTHROUGH_SCALAR_KEYS.has(key)) return true;
  return false;
}

function normalizeValue(value: unknown, deep: boolean, key?: string): unknown {
  if (!deep) return value;
  if (Array.isArray(value)) {
    return value.map((entry) =>
      entry && typeof entry === 'object' && !Array.isArray(entry)
        ? coalesceToSnakeCase(entry as Record<string, unknown>, { deep: true })
        : entry,
    );
  }
  if (value && typeof value === 'object' && key && DEEP_OBJECT_KEYS.has(key)) {
    return coalesceToSnakeCase(value as Record<string, unknown>, { deep: true });
  }
  return value;
}

/**
 * Merge camelCase / legacy aliases into snake_case-only record for DynamoDB writes.
 */
export function coalesceToSnakeCase(
  body: Record<string, unknown>,
  options?: { deep?: boolean },
): Record<string, unknown> {
  const deep = options?.deep ?? false;
  const out: Record<string, unknown> = {};

  if (body.institutionId !== undefined) {
    out.institutionId = body.institutionId;
  }

  for (const snakeKey of Object.keys(SNAKE_FIELD_ALIASES)) {
    const val = pickCoalesced(body, snakeKey);
    if (val !== undefined) {
      out[snakeKey] = normalizeValue(val, deep, snakeKey);
    }
  }

  for (const [key, rawVal] of Object.entries(body)) {
    if (PRESERVE_KEYS.has(key)) continue;
    if (key in out) continue;
    if (isAliasKey(key)) continue;
    if (!shouldPassthrough(key)) continue;
    out[key] = normalizeValue(rawVal, deep, key);
  }

  return out;
}

/** Prepare update payload: snake_case only, immutable keys removed. */
export function prepareUpdatePayload(
  body: Record<string, unknown>,
  extraSkipKeys: readonly string[] = [],
): Record<string, unknown> {
  const skip = new Set([...UPDATE_IMMUTABLE_KEYS, ...extraSkipKeys]);
  const coalesced = coalesceToSnakeCase(body, { deep: true });
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(coalesced)) {
    if (skip.has(key)) continue;
    out[key] = val;
  }
  return out;
}

/** Build DynamoDB SET expression fields from normalized update payload. */
export function buildUpdateExpressionParts(
  updateData: Record<string, unknown>,
): {
  updateExpressions: string[];
  expressionAttributeNames: Record<string, string>;
  expressionAttributeValues: Record<string, unknown>;
} {
  const updateExpressions: string[] = [];
  const expressionAttributeNames: Record<string, string> = {};
  const expressionAttributeValues: Record<string, unknown> = {};

  for (const key of Object.keys(updateData)) {
    updateExpressions.push(`#${key} = :${key}`);
    expressionAttributeNames[`#${key}`] = key;
    expressionAttributeValues[`:${key}`] = updateData[key];
  }

  return { updateExpressions, expressionAttributeNames, expressionAttributeValues };
}
