# TenderFlow — Backend & System Documentation

> **Government Infrastructure Project Management System**  
> Multi-tenant backend powered by AWS Serverless (Lambda, DynamoDB, API Gateway, Cognito, S3, Textract).

---

## Table of Contents
- [1. Backend Architecture](#1-backend-architecture)
- [2. Complete API Endpoints (All 20 Categories)](#2-complete-api-endpoints)
- [3. Database Schema (All 16 DynamoDB Tables)](#3-database-schema-all-16-dynamodb-tables)
- [4. Frontend Integration & Permissions](#4-frontend-integration--permissions)
- [5. AWS Services & Dependencies](#5-aws-services--dependencies)

---

## 1. Backend Architecture

Framework: **Serverless Framework v3**  
Runtime: **Node.js 20.x (Lambda)**  
Language: **TypeScript (compiled with esbuild)**  
Validation: **Zod schemas (strict snake_case enforcement on writes)**  

Two separate Serverless stacks:
1. `tenderflow-work-orders` (`serverless-work-orders.yml`)
2. `tenderflow-inventory` (`serverless-inventory.yml`)

Deployment stages: `prod` (`us-east-1`) | `dev` (`us-east-2`)

```
backend/
├── modules/
│   ├── work-orders/               # Work orders stack
│   │   └── functions/
│   │       ├── work-orders/       # CRUD, hierarchical search, division sheets, picker
│   │       ├── boqs/              # CRUD, group quantity synchronization
│   │       ├── default-boqs/      # Templates per project type (RL, etc.)
│   │       ├── purchase-orders/   # CRUD, shortage needs engine, approval workflow
│   │       ├── vendors/           # Vendor database & terms
│   │       ├── actions/           # System audit logging & stock movement ledger
│   │       └── public/            # Echo / health check
│   ├── inventory/                 # Inventory stack
│   │   └── functions/
│   │       ├── items/             # Catalog, store-scoped catalog, batch group allocation
│   │       ├── items-group/       # Item group sets & default sizing
│   │       ├── stocks/            # Warehouse stock balances
│   │       ├── stores/            # Warehouse / store locations
│   │       ├── requisitions/      # Material requisitions against work orders
│   │       ├── reconciliations/   # Stock reconciliation and variance reports
│   │       ├── issues/            # Stock issue challans & dispatch gate-passes
│   │       ├── returns/           # Material returns from site
│   │       ├── adjustments/       # Inward stock adjustments & receipts
│   │       ├── purchase-entries/  # Purchase action logging + stock addition
│   │       ├── purchase-invoices/ # Invoice recording
│   │       └── dashboard/         # Aggregated KPI & financial overview metrics
│   └── shared/                    # Cross-module shared utilities
│       ├── schemas/               # Zod validation schemas
│       ├── field-schema.ts        # Field alias map + snake_case coalescing
│       ├── list-params.ts         # Pagination, search, filtering
│       ├── document-number.ts     # Auto-generated document numbers
│       ├── requisition-detail.ts  # Requisition detail logic
│       ├── purchase-order-needs.ts# PO shortage calculation
│       ├── material-reconciliation-report.ts # Reconciliation reporting
│       └── purge-work-order.ts    # Cascade delete work orders
└── functions/
    └── profile/                   # User profile + staff management handlers
```

---

## 2. Complete API Endpoints

### 2.1 Work Order Management
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/work-orders` | Create a work order |
| `GET` | `/work-orders` | List all work orders |
| `GET` | `/work-orders/search` | Search work orders |
| `GET` | `/work-orders/{institutionId}/{workOrderNumber}` | Get single work order |
| `GET` | `/list-work-orders/{deptName}/{division}` | List by dept + division |
| `GET` | `/wo/list-work-orders` | List departments |
| `GET` | `/wo/list-work-orders/search` | Search departments |
| `GET` | `/wo/list-work-orders/{deptName}` | List divisions under dept |
| `GET` | `/wo/list-work-orders/{deptName}/search` | Search divisions |
| `GET` | `/wo/division-sheet/{deptName}/{divisionName}` | Get division sheet link |
| `PUT` | `/wo/division-sheet/{deptName}/{divisionName}` | Set division sheet link |
| `GET` | `/work-orders/picker` | Lightweight WO list for dropdowns |
| `GET` | `/work-orders/field-options` | Distinct field values for autocomplete |
| `PUT` | `/work-orders/{institutionId}/{workOrderNumber}` | Update a work order |
| `DELETE` | `/work-orders/{institutionId}/{workOrderNumber}` | Delete a work order |
| `DELETE` | `/work-orders/{institutionId}/{workOrderNumber}/purge` | Purge WO + cascade delete all related data |

### 2.2 BOQ Management
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/boqs` | Create BOQ item |
| `GET` | `/boqs` | List all BOQ items |
| `GET` | `/boqs/{institutionId}/search` | Search BOQ items |
| `GET` | `/boqs/{institutionId}/{boqId}` | Get single BOQ item |
| `GET` | `/work-orders/{institutionId}/{workOrderNumber}/boqs` | List BOQs for a work order |
| `GET` | `/work-orders/{institutionId}/{workOrderNumber}/boqs/search` | Search BOQs for a WO |
| `PUT` | `/boqs/{institutionId}/{boqId}` | Update BOQ item |
| `DELETE` | `/boqs/{institutionId}/{boqId}` | Delete BOQ item |
| `POST` | `/boqs/{institutionId}/sync-group-quantities` | Sync group item quantities |

### 2.3 Default BOQ Templates
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/default-boqs/{institutionId}` | List all default BOQs |
| `GET` | `/default-boqs/{institutionId}/{workOrderType}` | List by work order type |
| `GET` | `/default-boqs/{institutionId}/{workOrderType}/{slNo}` | Get single default BOQ |
| `POST` | `/default-boqs` | Create default BOQ entry |
| `PUT` | `/default-boqs/{institutionId}/{workOrderType}` | Replace entire type template |
| `PUT` | `/default-boqs/{institutionId}/{workOrderType}/{slNo}` | Update single line |
| `DELETE` | `/default-boqs/{institutionId}/{workOrderType}/{slNo}` | Delete single line |

### 2.4 Purchase Order Management
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/purchase-orders` | Create purchase order |
| `GET` | `/purchase-orders` | List all purchase orders |
| `GET` | `/purchase-orders/{institutionId}/search` | Search purchase orders |
| `GET` | `/purchase-orders/{institutionId}/{poNumber}` | Get single purchase order |
| `GET` | `/purchase-orders/{institutionId}/needs` | Material needs / shortage list |
| `PUT` | `/purchase-orders/{institutionId}/{poNumber}` | Update purchase order |
| `DELETE` | `/purchase-orders/{institutionId}/{poNumber}` | Delete purchase order |
| `POST` | `/purchase-orders/{institutionId}/{poNumber}/approve` | Approve purchase order |

### 2.5 Vendor Management
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/vendors` | Create vendor |
| `GET` | `/vendors` | List all vendors |
| `GET` | `/vendors/{institutionId}` | List vendors for institution |
| `GET` | `/vendors/{institutionId}/search` | Search vendors |
| `GET` | `/vendors/{institutionId}/{vendorId}` | Get single vendor |
| `PUT` | `/vendors/{institutionId}/{vendorId}` | Update vendor |
| `DELETE` | `/vendors/{institutionId}/{vendorId}` | Delete vendor |

### 2.6 Actions / Audit Trail
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/actions` | Log an action |
| `GET` | `/actions` | List all actions |
| `GET` | `/actions/{institutionId}` | List actions for institution |
| `GET` | `/actions/{institutionId}/search` | Search actions |
| `GET` | `/actions/{institutionId}/{actionId}` | Get single action |
| `GET` | `/actions/{institutionId}/items/{itemId}` | Actions for a specific item |
| `GET` | `/actions/{institutionId}/items/{itemId}/search` | Search item actions |
| `GET` | `/actions/{institutionId}/item-movement-summary` | Item movement summary report |
| `GET` | `/actions/{institutionId}/items/{itemId}/passbook` | Item passbook (stock ledger) |
| `PUT` | `/actions/{institutionId}/{actionId}` | Update action |
| `DELETE` | `/actions/{institutionId}/{actionId}` | Delete action |

### 2.7 Items / Inventory Catalog
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/items` | Create item |
| `GET` | `/items` | List all items |
| `GET` | `/items/{institutionId}` | List items for institution |
| `GET` | `/items/{institutionId}/search` | Search items |
| `GET` | `/items/{institutionId}/{itemId}` | Get single item |
| `GET` | `/items/{institutionId}/catalog-lite` | Lightweight catalog (id+name) |
| `GET` | `/items/{institutionId}/store-catalog` | Store-scoped catalog |
| `GET` | `/items/{institutionId}/field-options` | Distinct field values for filters |
| `PUT` | `/items/{institutionId}/{itemId}` | Update item |
| `DELETE` | `/items/{institutionId}/{itemId}` | Delete item |
| `POST` | `/items/batch-group-allocations` | Batch update group allocations |

### 2.8 Item Groups
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/items-groups` | Create item group |
| `GET` | `/items-groups` | List all groups |
| `GET` | `/items-groups/{institutionId}` | List groups for institution |
| `GET` | `/items-groups/{institutionId}/search` | Search groups |
| `GET` | `/items-groups/{institutionId}/{groupId}` | Get single group |
| `PUT` | `/items-groups/{institutionId}/{groupId}` | Update group |
| `DELETE` | `/items-groups/{institutionId}/{groupId}` | Delete group |

### 2.9 Stocks
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/stocks` | Create stock record |
| `GET` | `/stocks` | List all stocks |
| `GET` | `/stocks/{institutionId}` | List stocks for institution |
| `GET` | `/stocks/{institutionId}/search` | Search stocks |
| `GET` | `/stocks/{institutionId}/{stockId}` | Get single stock |
| `GET` | `/items/{institutionId}/{itemId}/stocks` | Stocks for a specific item |
| `GET` | `/items/{institutionId}/{itemId}/stocks/search` | Search stocks for item |
| `PUT` | `/stocks/{institutionId}/{stockId}` | Update stock |
| `DELETE` | `/stocks/{institutionId}/{stockId}` | Delete stock |

### 2.10 Stores / Warehouses
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/stores` | Create store |
| `GET` | `/stores/{institutionId}` | List stores for institution |
| `GET` | `/stores/{institutionId}/{storeId}` | Get single store |
| `PUT` | `/stores/{institutionId}/{storeId}` | Update store |
| `DELETE` | `/stores/{institutionId}/{storeId}` | Delete store |

### 2.11 Stock Requisitions
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/requisitions` | Create requisition |
| `GET` | `/requisitions` | List all requisitions |
| `GET` | `/requisitions/{institutionId}` | List for institution |
| `GET` | `/requisitions/{institutionId}/search` | Search requisitions |
| `GET` | `/requisitions/{institutionId}/{requisitionId}` | Get single requisition |
| `GET` | `/requisitions/{institutionId}/by-id` | Get by composite ID |
| `GET` | `/requisitions/{institutionId}/field-options` | Distinct field values |
| `PUT` | `/requisitions/{institutionId}/{requisitionId}` | Update requisition |
| `PUT` | `/requisitions/{institutionId}/by-id` | Update by composite ID |
| `DELETE` | `/requisitions/{institutionId}/{requisitionId}` | Delete requisition |
| `DELETE` | `/requisitions/{institutionId}/by-id` | Delete by composite ID |

### 2.12 Reconciliations
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/reconciliations` | Create reconciliation |
| `GET` | `/reconciliations` | List all reconciliations |
| `GET` | `/reconciliations/{institutionId}` | List for institution |
| `GET` | `/reconciliations/{institutionId}/search` | Search reconciliations |
| `GET` | `/reconciliations/{institutionId}/{reconciliationId}` | Get single reconciliation |
| `GET` | `/reconciliations/{institutionId}/report` | Reconciliation report |
| `PUT` | `/reconciliations/{institutionId}/{reconciliationId}` | Update reconciliation |
| `DELETE` | `/reconciliations/{institutionId}/{reconciliationId}` | Delete reconciliation |

### 2.13 Stock Issues (Issue Challans)
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/stock-issues` | Create stock issue |
| `GET` | `/stock-issues` | List all issues |
| `GET` | `/stock-issues/{institutionId}` | List for institution |
| `GET` | `/stock-issues/{institutionId}/search` | Search issues |
| `GET` | `/stock-issues/{institutionId}/{issueId}` | Get single issue |
| `GET` | `/stock-issues/{institutionId}/by-id` | Get by composite ID |
| `PUT` | `/stock-issues/{institutionId}/{issueId}` | Update issue |
| `PUT` | `/stock-issues/{institutionId}/by-id` | Update by composite ID |
| `DELETE` | `/stock-issues/{institutionId}/{issueId}` | Delete issue |
| `DELETE` | `/stock-issues/{institutionId}/by-id` | Delete by composite ID |
| `DELETE` | `/stock-issues/{institutionId}` | Delete by institution |

### 2.14 Stock Returns
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/stock-returns` | Create stock return |
| `GET` | `/stock-returns` | List all returns |
| `GET` | `/stock-returns/{institutionId}` | List for institution |
| `GET` | `/stock-returns/{institutionId}/search` | Search returns |
| `GET` | `/stock-returns/{institutionId}/{returnId}` | Get single return |
| `PUT` | `/stock-returns/{institutionId}/{returnId}` | Update return |
| `DELETE` | `/stock-returns/{institutionId}/{returnId}` | Delete return |

### 2.15 Stock Adjustments
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/stock-adjustments` | Create adjustment |
| `GET` | `/stock-adjustments` | List all adjustments |
| `GET` | `/stock-adjustments/{institutionId}` | List for institution |
| `GET` | `/stock-adjustments/{institutionId}/search` | Search adjustments |
| `GET` | `/stock-adjustments/{institutionId}/{adjustmentId}` | Get single adjustment |
| `PUT` | `/stock-adjustments/{institutionId}/{adjustmentId}` | Update adjustment |
| `DELETE` | `/stock-adjustments/{institutionId}/{adjustmentId}` | Delete adjustment |

### 2.16 Purchase Entries & Invoices
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/purchase-entries` | Create purchase entry (action + stock) |
| `GET` | `/purchase-invoices/{institutionId}` | List purchase invoices |
| `PUT` | `/purchase-invoices/{institutionId}` | Update invoice (by query) |
| `PUT` | `/purchase-invoices/{institutionId}/{invoiceId}` | Update invoice by ID |
| `DELETE` | `/purchase-invoices/{institutionId}` | Delete invoice (by query) |
| `DELETE` | `/purchase-invoices/{institutionId}/{invoiceId}` | Delete invoice by ID |

### 2.17 Dashboard & Overview
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/dashboard` | Dashboard summary |
| `GET` | `/dashboard/financial-summary` | Financial summary |
| `GET` | `/overview/statistics` | Overview statistics |
| `GET` | `/overview/work-orders` | Overview work orders list |
| `GET` | `/overview/stock-alerts` | Stock alert notifications |

### 2.18 Document Upload & OCR
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/work-orders/upload-url` | Get S3 presigned upload URL (WO docs) |
| `POST` | `/work-orders/ocr/extract` | OCR extract from uploaded document |
| `POST` | `/work-orders/ocr/extract-page` | OCR extract single page |
| `POST` | `/inventory/upload-url` | Get S3 presigned upload URL (inventory) |
| `POST` | `/profile/upload-url` | Get S3 presigned upload URL (profile) |

### 2.19 Profile & Staff Management
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/profile/{institutionId}` | Create profile (IAM auth) |
| `GET` | `/profile/{institutionId}` | Get profile |
| `GET` | `/profile/{institutionId}/search` | Search profiles (IAM auth) |
| `PUT` | `/profile/{institutionId}/{cognitoId}` | Update profile |
| `DELETE` | `/profile/{institutionId}/{cognitoId}` | Delete profile |
| `POST` | `/profile/staff/{institutionId}` | Create staff member (Cognito + DB) |
| `PUT` | `/profile/staff/{institutionId}/{cognitoId}` | Update staff member |
| `DELETE` | `/profile/staff/{institutionId}/{cognitoId}` | Delete staff member (Cognito + DB) |
| `GET` | `/profilelist/{institutionId}` | List all profiles |
| `GET` | `/profilelist/{institutionId}/search` | Search profiles |

### 2.20 Public / Utility
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/public/echo` | Echo payload (debugging) |
| `GET` | `/public/echo` | Echo payload (debugging) |

---

## 3. Database Schema (All 16 DynamoDB Tables)

All tables use composite primary keys:
- **Partition Key (PK):** `institutionId` (multi-tenant isolation, except `PROFILE` which uses `institution`)
- **Sort Key (SK):** entity-specific unique identifier

### 3.1 WORK_ORDERS
- **PK:** `institutionId` | **SK:** `work_order_number`
- Fields: `institutionId`, `work_order_number`, `status` (`draft` | `pending` | `boqPending` | `verified` | `inProgress` | `notStarted` | `completed`), `wo_date`, `department_name`, `division`, `contractor_name`, `tender_notice_number`, `tender_value`, `tender_quote`, `work_order_value`, `project_type`, `completion_date`, `cgst`, `sgst`, `gross_value`, `document_url`, `boq_headers`, `location`, `block_name`, `scheme_name`, `group_name`, `group_work_order_number`, `vehicle_no`, `is_gst_included`, `operation_location`, `sheet_link`, `sheet_name`, `rc_number`, `billing_amount`, `amendment_ro_date`, `remarks`, `created_by`, `created_at`, `updated_at`.

### 3.2 BOQ_ITEMS
- **PK:** `institutionId` | **SK:** `boq_id`
- Fields: `institutionId`, `boq_id`, `work_order_number`, `boq_type` (`supply` | `service` | `local_purchase`), `selection_type` (`item` | `group`), `item_id`, `group_id`, `item_description`, `unit`, `quantity`, `rate`, `amount`, `sl_no`, `ocr_fields`, `group_item_details`, `created_at`, `updated_at`.

### 3.3 DEFAULT_BOQ
- **PK:** `institutionId` | **SK:** `default_boq_id` (`{WORK_ORDER_TYPE}#{sl_no}`)
- Fields: `institutionId`, `default_boq_id`, `work_order_type`, `project_type`, `sl_no`, `description_of_items`, `unit`, `qty`, `rate`, `amount`, `boq_type`, `selection_type`, `item_id`, `group_id`, `record_type`, `created_at`, `updated_at`.

### 3.4 PURCHASE_ORDERS
- **PK:** `institutionId` | **SK:** `po_number`
- Fields: `institutionId`, `po_number`, `work_order_number`, `po_date`, `delivery_expected_by`, `expected_delivery_date`, `vendor_name`, `vendor_id`, `gst_number`, `contact_person`, `contact_number`, `vendor_address`, `address`, `terms_and_conditions`, `status` (`draft` | `submitted` | `pending` | `approved` | `cancelled`), `items`, `total_amount`, `created_by`, `email`, `created_at`, `updated_at`.

### 3.5 VENDORS
- **PK:** `institutionId` | **SK:** `vendor_id`
- Fields: `institutionId`, `vendor_id`, `vendor_name`, `gst_number`, `contact_person`, `contact_number`, `vendor_address`, `terms_and_conditions`, `created_at`, `updated_at`.

### 3.6 ITEMS (Inventory Catalog)
- **PK:** `institutionId` | **SK:** `item_id`
- Fields: `institutionId`, `item_id`, `item_code`, `hsn_code`, `gst_rate`, `item_name`, `item_unit`, `item_qty`, `item_rate`, `bhubaneshwar`, `bhwanipatna`, `category`, `sub_category`, `unit`, `qty`, `rate`, `locations`, `groups`.

### 3.7 ITEMS_GROUP
- **PK:** `institutionId` | **SK:** `group_id`
- Fields: `institutionId`, `group_id`, `group_name`, `defaultSize`.

### 3.8 STOCKS
- **PK:** `institutionId` | **SK:** `stock_id`
- Fields: `institutionId`, `stock_id`, `product_id`, `quantity`, `added_by`, `verified_by`, `work_order_number`, `project_task_scope`, `requesting_location`, `required_by_date`, `action`, `item_name`, `unit`, `status` (`pending` | `verified` | `issued`), `rate`, `amount`.

### 3.9 ACTIONS (Audit Trail)
- **PK:** `institutionId` | **SK:** `action_id`
- Fields: `institutionId`, `action_id`, `action_type`, `created_at`, `updated_at`.
- Actions: `Create_WO`, `Verify_WO`, `Update_WO`, `delete_WO`, `Create_PO`, `Verify_PO`, `Update_PO`, `delete_PO`, `Create_item`, `update_item`, `delete_item`, `Create_Requisition`, `Update_Requisition`, `Verify_Requisition`, `Delete_Requisition`, `Create_Reconciliation`, `Update_Reconciliation`, `Verify_Reconciliation`, `Delete_Reconciliation`, `Create_Issue`, `Update_Issue`, `Verify_Issue`, `Delete_Issue`.

### 3.10 STOCK_REQUISITION
- **PK:** `institutionId` | **SK:** `requisition_id`
- Fields: `institutionId`, `requisition_id`, `linked_work_order`, `project_task_scope`, `requesting_location`, `required_by_date`, `status` (`pending` | `verified` | `issued`), `items`, `requisition_number`, `requisition_date`, `group_name`, `supervisor_name`, `project_manager_name`, `block_name`, `scheme_name`.

### 3.11 STOCK_ISSUE (Issue Challans)
- **PK:** `institutionId` | **SK:** `issue_id`
- Fields: `institutionId`, `issue_id`, `challan_no`, `work_order`, `site_name`, `date`, `status` (`Draft` | `Issued` | `Pending` | `Cancelled`), `materials`, `supervisor_name`, `vehicle_no`, `driver_name`, `group_name`, `scheme_name`, `block_name`, `way_bill_no`, `requisition_no`.

### 3.12 STOCK_RETURN
- **PK:** `institutionId` | **SK:** `return_id`
- Fields: `institutionId`, `return_id`, `work_order_no`, `returned_from`, `date`, `status`, `materials`, `warehouse_location`, `store_id`, `remarks`, `group_name`, `vehicle_no`, `supervisor_name`, `department_name`, `division`.

### 3.13 STOCK_ADJUSTMENT
- **PK:** `institutionId` | **SK:** `adjustment_id`
- Fields: `institutionId`, `adjustment_id`, `date`, `warehouse_location`, `authorised_by`, `status`, `remarks`, `items`.

### 3.14 RECONCILIATION
- **PK:** `institutionId` | **SK:** `reconciliation_id`
- Fields: `institutionId`, `reconciliation_id`, `work_order`, `store`, `date`, `status`, `conducted_by`, `items`.

### 3.15 STORE_MANAGEMENT
- **PK:** `institutionId` | **SK:** `store_id`
- Fields: `institutionId`, `store_id`, `store_name`, `status` (`active` | `inactive`), `address`, `wareHouseId`, `operation_location`, `name`.

### 3.16 PROFILE
- **PK:** `institution` | **SK:** `cognitoId`
- Fields: `institution`, `cognitoId`, `name`, `email`, `access`, `location`.

---

## 4. Frontend Integration & Permissions

### API Gateways
1. `TenderFlowWorkPlanningAPI` → Work Orders, BOQs, Default BOQs, POs, Vendors, Actions
2. `TenderFlowInventoryAPI` → Items, Groups, Stocks, Stores, Requisitions, Issues, Returns, Adjustments, Reconciliations

### Permissions
`dashboard`, `work_order_create`, `work_order_list`, `purchase_order_create`, `purchase_order_list`, `verification_queue`, `default_boq`, `vendor_management`, `manage_items`, `item_groups`, `stock_requisition_create`, `requisition_list`, `verification`, `stock_issue_challan_create`, `issue_challan_list`, `stock_reconciliation`, `stock_return_list`, `reconciliation_report`, `stock_adjustments`, `closing_stock`, `staff_management`, `store_management`, `*` (Superadmin).

---

## 5. AWS Services & Dependencies

- **AWS Lambda** (Node.js 20.x TypeScript)
- **Amazon DynamoDB** (multi-tenant)
- **Amazon API Gateway** (REST, CORS)
- **Amazon Cognito** (User Pools & Identity Pools)
- **Amazon S3** (document storage)
- **Amazon Textract** (OCR for BOQ tables)
- **Dependencies:** `@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb`, `@aws-sdk/client-cognito-identity-provider`, `@aws-sdk/client-s3`, `@aws-sdk/client-textract`, `zod`, `serverless`, `serverless-esbuild`, `jimp`.
