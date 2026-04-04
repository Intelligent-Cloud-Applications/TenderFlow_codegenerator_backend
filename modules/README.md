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
│       ├── boqs/
│       │   ├── create.ts
│       │   ├── get.ts
│       │   └── update.ts
│       ├── purchase-orders/
│       │   ├── create.ts
│       │   ├── get.ts
│       │   ├── update.ts
│       │   ├── delete.ts
│       │   └── approve.ts
│       └── vendors/
│           └── ...
│
└── inventory/
    └── functions/
        ├── items/
        ├── stocks/
        ├── dashboard/
        └── ...
```

## Module Organization

### 1. Work Orders Module (`modules/work-orders/`)

- **Purpose:** Work orders, BOQs, purchase orders, vendors, actions, uploads, OCR, profile helpers, etc.
- **Serverless Config:** `serverless-work-orders.yml`

### 2. Inventory Module (`modules/inventory/`)

- **Purpose:** Items, stocks, requisitions, reconciliations, stock issues/returns/adjustments, dashboard/reporting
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
2. Update `serverless-work-orders.yml` or `serverless-inventory.yml`
3. Follow the existing naming conventions
4. Ensure proper error handling and CORS headers

## Migration Notes

The original `functions/` directory is kept for reference. All active development should use the `modules/` structure.
