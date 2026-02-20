# Deployment Guide

This project uses a modular serverless architecture with 3 separate serverless.yml files for better organization and faster deployments.

## Module Structure

The project is organized into 3 modules, each with its own folder structure and serverless configuration:

### 1. **Work Orders Module** (`modules/work-orders/`)
- **Config:** `serverless-work-orders.yml`
- **Functions:**
  - Work Orders Management (create, get, update, delete)
  - BOQ (Bill of Quantities) Management (create, get, update)
- **Endpoints:** 7 API endpoints
- **Location:** `modules/work-orders/functions/`

### 2. **Procurement Module** (`modules/procurement/`)
- **Config:** `serverless-procurement.yml`
- **Functions:**
  - Purchase Orders Management (create, get, update)
  - Vendor Management (create, get, update)
  - Bills Management (create, get, update)
- **Endpoints:** 10 API endpoints
- **Location:** `modules/procurement/functions/`

### 3. **Inventory Module** (`modules/inventory/`)
- **Config:** `serverless-inventory.yml`
- **Functions:**
  - Items Management (create, get, update)
  - Stocks Management (create, get, update)
  - Dashboard & Reporting (get, financial-summary)
- **Endpoints:** 8 API endpoints
- **Location:** `modules/inventory/functions/`

## Deployment Methods

### Method 1: Using npm scripts (Recommended)

#### Deploy All Modules
```bash
# Deploy all modules to dev
npm run deploy:all:dev

# Deploy all modules to prod
npm run deploy:all:prod
```

#### Deploy Individual Modules
```bash
# Work Orders Module
npm run deploy:work-orders:dev
npm run deploy:work-orders:prod

# Procurement Module
npm run deploy:procurement:dev
npm run deploy:procurement:prod

# Inventory Module
npm run deploy:inventory:dev
npm run deploy:inventory:prod
```

### Method 2: Using Deployment Scripts

#### Windows (PowerShell)
```powershell
# Deploy all modules to dev
.\deploy.ps1 all dev

# Deploy all modules to prod
.\deploy.ps1 all prod

# Deploy specific module
.\deploy.ps1 work-orders dev
.\deploy.ps1 procurement prod
.\deploy.ps1 inventory dev
```

#### Linux/Mac (Bash)
```bash
# Make script executable (first time only)
chmod +x deploy.sh

# Deploy all modules to dev
./deploy.sh all dev

# Deploy all modules to prod
./deploy.sh all prod

# Deploy specific module
./deploy.sh work-orders dev
./deploy.sh procurement prod
./deploy.sh inventory dev
```

### Method 3: Direct Serverless Commands

```bash
# Deploy work-orders module
npx serverless deploy --config serverless-work-orders.yml --stage dev

# Deploy procurement module
npx serverless deploy --config serverless-procurement.yml --stage dev

# Deploy inventory module
npx serverless deploy --config serverless-inventory.yml --stage dev
```

## Removal

To remove deployed services:

```bash
# Remove all modules
npm run remove:all

# Remove individual modules
npm run remove:work-orders
npm run remove:procurement
npm run remove:inventory
```

Or using direct commands:
```bash
npx serverless remove --config serverless-work-orders.yml
npx serverless remove --config serverless-procurement.yml
npx serverless remove --config serverless-inventory.yml
```

## Environment Variables

Make sure to set all required environment variables in your `.env` file:

```env
# Stage
STAGE=dev

# Tables - Work Orders
WORK_ORDERS_TABLE=work-orders-dev
BETA_WORK_ORDERS_TABLE=work-orders-dev

# Tables - BOQ
BOQ_ITEMS_TABLE=boq-items-dev
BETA_BOQ_ITEMS_TABLE=boq-items-dev

# Tables - Procurement
PURCHASE_ORDERS_TABLE=purchase-orders-dev
BETA_PURCHASE_ORDERS_TABLE=purchase-orders-dev
BILLS_TABLE=bills-dev
BETA_BILLS_TABLE=bills-dev
VENDORS_TABLE=vendors-dev
BETA_VENDORS_TABLE=vendors-dev

# Tables - Inventory
ITEMS_TABLE=items-dev
BETA_ITEMS_TABLE=items-dev
STOCKS_TABLE=stocks-dev
BETA_STOCKS_TABLE=stocks-dev

# Cognito
COGNITO_USER_POOL_ID=your-pool-id
BETA_COGNITO_USER_POOL_ID=your-pool-id
COGNITO_CLIENT_ID=your-client-id
BETA_COGNITO_CLIENT_ID=your-client-id
COGNITO_IDENTITY_POOL_ID=your-identity-pool-id
BETA_COGNITO_IDENTITY_POOL_ID=your-identity-pool-id
```

## Deployment Order

When deploying for the first time, deploy in this order:

1. **Work Orders** (foundation)
2. **Procurement** (depends on work orders)
3. **Inventory** (depends on work orders and procurement for dashboard)

For updates, you can deploy modules independently.

## Benefits of Modular Structure

✅ **Faster Deployments** - Only deploy what changed
✅ **Better Organization** - Related functions grouped together
✅ **Independent Scaling** - Scale modules separately
✅ **Easier Maintenance** - Smaller, focused configuration files
✅ **Parallel Development** - Teams can work on different modules

## Troubleshooting

### Error: Cannot find module
- Make sure all TypeScript files are in the `functions/` directory
- Run `npm install` to ensure all dependencies are installed

### Error: Table not found
- Verify environment variables are set correctly
- Check that DynamoDB tables exist in your AWS account

### Deployment fails
- Check AWS credentials are configured
- Verify IAM permissions
- Check CloudWatch logs for detailed errors
