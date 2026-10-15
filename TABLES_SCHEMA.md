# TenderFlow - Database Tables Schema

## Tables Overview

| # | Table Name | Primary Key (Partition Key) | Sort Key (Partition Key) |
|---|------------|----------------------------|--------------------------|
| 1 | WORK_ORDERS | institutionId | work_order_number |
| 2 | BOQ_ITEMS | institutionId | boq_id |
| 3 | BILLS | institutionId | bill_number |
| 4 | PURCHASE_ORDERS | institutionId | po_number |
| 5 | VENDORS | institutionId | vendor_name |
| 6 | ITEMS | institutionId | item_id |
| 7 | STOCKS | institutionId | stock_id |
| 8 | ACTIONS | institutionId | action_id |
| 9 | EXPENSES | institutionId | expense_id |

---

## Detailed Table Definitions

### 1. WORK_ORDERS
| Key Type | Key Name |
|----------|----------|
| **Primary Key (PK)** | institutionId |
| **Sort Key (SK)** | work_order_number |

---

### 2. BOQ_ITEMS
| Key Type | Key Name |
|----------|----------|
| **Primary Key (PK)** | institutionId |
| **Sort Key (SK)** | boq_id |

---

### 3. BILLS
| Key Type | Key Name |
|----------|----------|
| **Primary Key (PK)** | institutionId |
| **Sort Key (SK)** | bill_number |

---

### 4. PURCHASE_ORDERS
| Key Type | Key Name |
|----------|----------|
| **Primary Key (PK)** | institutionId |
| **Sort Key (SK)** | po_number |

---

### 5. VENDORS
| Key Type | Key Name |
|----------|----------|
| **Primary Key (PK)** | institutionId |
| **Sort Key (SK)** | vendor_name |

---

### 6. ITEMS
| Key Type | Key Name |
|----------|----------|
| **Primary Key (PK)** | institutionId |
| **Sort Key (SK)** | item_id |

---

### 7. STOCKS
| Key Type | Key Name |
|----------|----------|
| **Primary Key (PK)** | institutionId |
| **Sort Key (SK)** | stock_id |

---

### 8. ACTIONS
| Key Type | Key Name |
|----------|----------|
| **Primary Key (PK)** | institutionId |
| **Sort Key (SK)** | action_id |

### 9. EXPENSES
| Key | Attribute |
|-----|-----------|
| **Primary Key (PK)** | institutionId |
| **Sort Key (SK)** | expense_id |
| **Table (prod)** | tenderflow_expenses (us-east-1) |
| **Table (beta)** | beta_tenderflow_expenses (us-east-2) |

---

## Environment Variable Mapping

| Table | Env Variable (Prod) | Env Variable (Beta/Dev) |
|-------|---------------------|-------------------------|
| WORK_ORDERS | WORK_ORDERS_TABLE | BETA_WORK_ORDERS_TABLE |
| BOQ_ITEMS | BOQ_ITEMS_TABLE | BETA_BOQ_ITEMS_TABLE |
| BILLS | BILLS_TABLE | BETA_BILLS_TABLE |
| PURCHASE_ORDERS | PURCHASE_ORDERS_TABLE | BETA_PURCHASE_ORDERS_TABLE |
| VENDORS | VENDORS_TABLE | BETA_VENDORS_TABLE |
| ITEMS | ITEMS_TABLE | BETA_ITEMS_TABLE |
| STOCKS | STOCKS_TABLE | BETA_STOCKS_TABLE |
| ACTIONS | ACTIONS_TABLE | BETA_ACTIONS_TABLE |
| EXPENSES | EXPENSES_TABLE | BETA_EXPENSES_TABLE |

---

## DynamoDB Key Structure

All tables use a **composite primary key**:
- **Partition Key (PK)**: `institutionId` - Used for multi-tenant isolation
- **Sort Key (SK)**: Unique identifier per table (as listed above)

### Example Query Patterns
- **Get single item**: `GetItem` with both PK and SK
- **Get all items for institution**: `Query` with PK only
- **Get specific work order**: `GetItem(Key: { institutionId, work_order_number })`
