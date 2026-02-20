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
- **Sort Key (SK):** `boq_header_id`
- **Fields:**
  - institutionId (PK)
  - boq_header_id (SK)
  - item_description
  - unit
  - quantity
  - rate
  - amount
  - work_order_number (FK)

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
- **Sort Key (SK):** `product_id`
- **Fields:**
  - institutionId (PK)
  - product_id (SK)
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

## Access Patterns

All tables use composite keys with `institutionId` as the partition key. This allows:
- Querying all records for an institution
- Getting specific records using both keys
- Filtering by institution for multi-tenant support
