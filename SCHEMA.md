# Database Schema

Based on the actual database schema, here are the table structures:

## Tables

### 1. WORK_ORDERS
- **Primary Key (PK):** `institutionId`
- **Sort Key (SK):** `work_order_number`
- **Fields:**
  - institutionId (PK)
  - work_order_number (SK)
  - wo_date
  - department_name
  - contractor_name
  - tender_notice_number
  - tender_value
  - work_order_value
  - project_type
  - completion_date
  - cgst
  - sgst
  - gross_value
  - created_at
  - updated_at
  - boq_headers

### 2. BOQ_ITEMS
- **Primary Key (PK):** `institutionId`
- **Sort Key (SK):** `boq_id`
- **Fields:**
  - institutionId (PK)
  - boq_id (SK)
  - item_description
  - unit
  - quantity
  - rate
  - amount
  - work_order_number (FK)

### 2b. DEFAULT_BOQ (beta template BOQ by work order type)
- **Primary Key (PK):** `institutionId`
- **Sort Key (SK):** `default_boq_id` (format `{WORK_ORDER_TYPE}#{sl_no}`, e.g. `RL#00001`)
- **Fields:**
  - institutionId (PK)
  - default_boq_id (SK)
  - work_order_type / project_type (e.g. `RL`)
  - sl_no
  - description_of_items
  - unit
  - qty
  - rate
  - amount
  - boq_type (`service` | `supply` | `local_purchase`; default `service`)
  - selection_type (`item` | `group`; used when `boq_type` is `supply`)
  - item_id (inventory item; supply + item selection)
  - group_id (item group; supply + group selection)
  - record_type (`default_boq_template`)
  - created_at
  - updated_at

### 3. BILLS
- **Primary Key (PK):** `institutionId`
- **Sort Key (SK):** `bill_number`
- **Fields:**
  - institutionId (PK)
  - work_order_id (FK)
  - vendor_id (FK)
  - bill_number (SK)
  - bill_date
  - subtotal
  - cgst
  - sgst
  - total_amount
  - status
  - created_at

### 4. PURCHASE_ORDERS
- **Primary Key (PK):** `institutionId`
- **Sort Key (SK):** `po_number`
- **Fields:**
  - institutionId (PK)
  - po_number (SK)
  - work_order_id (FK)
  - vendor_id (FK)
  - po_date
  - expected_delivery_date
  - created_at

### 5. VENDORS
- **Primary Key (PK):** `institutionId`
- **Sort Key (SK):** `vendor_name`
- **Fields:**
  - institutionId (PK)
  - vendor_name (SK)
  - contact_number
  - email
  - address
  - gst_number
  - created_at

### 6. ITEMS
- **Primary Key (PK):** `institutionId`
- **Sort Key (SK):** `item_id`
- **Fields:**
  - institutionId (PK)
  - item_id (SK)
  - rate
  - amount

### 7. STOCKS
- **Primary Key (PK):** `institutionId`
- **Sort Key (SK):** `stock_id` (or composite with product_id)
- **Fields:**
  - institutionId
  - stock_id
  - product_id
  - quantity
  - added_by
  - verified_by

### 8. ACTIONS
- **Primary Key (PK):** `institutionId`
- **Sort Key (SK):** `action_id`
- **Fields:**
  - institutionId (PK)
  - action_id (SK)
  - action_type (required, validated against allowed values)
  - created_at
  - updated_at
  - (other fields from frontend)
- **Allowed action_type values:**
  - Work Orders: `Create_WO`, `Verify_WO`, `Update_WO`, `delete_WO`
  - Purchase Orders: `Create_PO`, `Verify_PO`, `Update_PO`, `delete_PO`
  - Items: `Create_item`, `update_item`, `delete_item`
  - Requisitions: `Create_Requisition`, `Update_Requisition`, `Verify_Requisition`, `Delete_Requisition`
  - Reconciliations: `Create_Reconciliation`, `Update_Reconciliation`, `Verify_Reconciliation`, `Delete_Reconciliation`
  - Issues: `Create_Issue`, `Update_Issue`, `Verify_Issue`, `Delete_Issue`

## Access Patterns

All tables use composite keys with `institutionId` as the partition key. This allows:
- Querying all records for an institution
- Getting specific records using both keys
- Filtering by institution for multi-tenant support
