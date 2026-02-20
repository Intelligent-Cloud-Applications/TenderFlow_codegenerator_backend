# Modules Structure

This directory contains the modular organization of the TenderFlow backend functions.

## Directory Structure

```
modules/
├── work-orders/
│   └── functions/
│       ├── work-orders/
│       │   ├── create.ts
│       │   ├── get.ts
│       │   ├── update.ts
│       │   └── delete.ts
│       └── boqs/
│           ├── create.ts
│           ├── get.ts
│           └── update.ts
│
├── procurement/
│   └── functions/
│       ├── purchase-orders/
│       │   ├── create.ts
│       │   ├── get.ts
│       │   └── update.ts
│       ├── vendors/
│       │   ├── create.ts
│       │   ├── get.ts
│       │   └── update.ts
│       └── bills/
│           ├── create.ts
│           ├── get.ts
│           └── update.ts
│
└── inventory/
    └── functions/
        ├── items/
        │   ├── create.ts
        │   ├── get.ts
        │   └── update.ts
        ├── stocks/
        │   ├── create.ts
        │   ├── get.ts
        │   └── update.ts
        └── dashboard/
            ├── get.ts
            └── financial-summary.ts
```

## Module Organization

### 1. Work Orders Module (`modules/work-orders/`)
- **Purpose:** Core work order and BOQ management
- **Functions:**
  - Work Orders: CRUD operations
  - BOQs: Create, read, update operations
- **Serverless Config:** `serverless-work-orders.yml`

### 2. Procurement Module (`modules/procurement/`)
- **Purpose:** Purchase orders, vendors, and bills management
- **Functions:**
  - Purchase Orders: CRUD operations
  - Vendors: CRUD operations
  - Bills: CRUD operations
- **Serverless Config:** `serverless-procurement.yml`

### 3. Inventory Module (`modules/inventory/`)
- **Purpose:** Items, stocks, and dashboard/reporting
- **Functions:**
  - Items: CRUD operations
  - Stocks: CRUD operations
  - Dashboard: Analytics and reporting
- **Serverless Config:** `serverless-inventory.yml`

## Benefits

✅ **Better Organization** - Related functions grouped together
✅ **Easier Navigation** - Clear module boundaries
✅ **Independent Development** - Teams can work on separate modules
✅ **Faster Deployments** - Deploy only what changed
✅ **Clearer Dependencies** - Module relationships are explicit

## Adding New Functions

When adding new functions to a module:

1. Create the function file in the appropriate module folder
2. Update the corresponding `serverless-{module}.yml` file
3. Follow the existing naming conventions
4. Ensure proper error handling and CORS headers

## Migration Notes

The original `functions/` directory is kept for reference. All active development should use the `modules/` structure.
