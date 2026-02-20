# GitHub Actions Workflows

This repository includes automated CI/CD workflows for deploying the TenderFlow backend.

## Workflows

### 1. Deploy Workflow (`.github/workflows/deploy.yml`)

Automatically deploys to AWS Lambda based on branch:
- **develop branch** → Deploys to `dev` stage (us-east-2)
- **main branch** → Deploys to `prod` stage (us-east-1)
- **Manual trigger** → Allows manual deployment to any stage

### 2. PR Checks Workflow (`.github/workflows/pr-checks.yml`)

Runs quality checks on pull requests:
- TypeScript type checking
- Serverless configuration validation
- Security scanning (npm audit)
- Secret detection

## Setup

### Required GitHub Secrets

Add the following secrets in your GitHub repository settings (Settings → Secrets and variables → Actions):

#### AWS Credentials
- `AWS_ACCESS_KEY_ID` - AWS access key with deployment permissions
- `AWS_SECRET_ACCESS_KEY` - AWS secret access key

#### Development Environment Variables
- `DEV_TENDERFLOW_WORK_ORDERS_TABLE`
- `DEV_TENDERFLOW_BOQS_TABLE`
- `DEV_TENDERFLOW_PURCHASE_ORDERS_TABLE`
- `DEV_TENDERFLOW_VENDORS_TABLE`
- `DEV_TENDERFLOW_INVOICES_TABLE`
- `DEV_TENDERFLOW_INVENTORY_TABLE`
- `DEV_TENDERFLOW_STOCKS_TABLE`
- `DEV_TENDERFLOW_CHALLANS_TABLE`
- `DEV_TENDERFLOW_WAY_BILLS_TABLE`
- `DEV_TENDERFLOW_TASKS_TABLE`
- `DEV_TENDERFLOW_MATERIAL_CONSUMPTION_TABLE`
- `DEV_TENDERFLOW_STOCK_RECONCILIATION_TABLE`
- `DEV_TENDERFLOW_USERS_TABLE`
- `DEV_TENDERFLOW_ROLES_TABLE`
- `DEV_TENDERFLOW_AUDIT_LOGS_TABLE`
- `DEV_COGNITO_USER_POOL_ID`
- `DEV_COGNITO_CLIENT_ID`
- `DEV_COGNITO_IDENTITY_POOL_ID`

#### Production Environment Variables
- `PROD_TENDERFLOW_WORK_ORDERS_TABLE`
- `PROD_TENDERFLOW_BOQS_TABLE`
- `PROD_TENDERFLOW_PURCHASE_ORDERS_TABLE`
- `PROD_TENDERFLOW_VENDORS_TABLE`
- `PROD_TENDERFLOW_INVOICES_TABLE`
- `PROD_TENDERFLOW_INVENTORY_TABLE`
- `PROD_TENDERFLOW_STOCKS_TABLE`
- `PROD_TENDERFLOW_CHALLANS_TABLE`
- `PROD_TENDERFLOW_WAY_BILLS_TABLE`
- `PROD_TENDERFLOW_TASKS_TABLE`
- `PROD_TENDERFLOW_MATERIAL_CONSUMPTION_TABLE`
- `PROD_TENDERFLOW_STOCK_RECONCILIATION_TABLE`
- `PROD_TENDERFLOW_USERS_TABLE`
- `PROD_TENDERFLOW_ROLES_TABLE`
- `PROD_TENDERFLOW_AUDIT_LOGS_TABLE`
- `PROD_COGNITO_USER_POOL_ID`
- `PROD_COGNITO_CLIENT_ID`
- `PROD_COGNITO_IDENTITY_POOL_ID`

## Usage

### Automatic Deployment

1. **Development**: Push to `develop` branch → Auto-deploys to dev
2. **Production**: Push to `main` branch → Auto-deploys to prod

### Manual Deployment

1. Go to Actions tab in GitHub
2. Select "Deploy to AWS" workflow
3. Click "Run workflow"
4. Choose the stage (dev/prod)
5. Click "Run workflow"

### Viewing Deployments

- Check the Actions tab for deployment status
- View logs for each deployment step
- Monitor deployment URLs in the workflow summary

## Workflow Features

- ✅ Automatic linting and type checking
- ✅ Parallel job execution for faster builds
- ✅ Environment-specific deployments
- ✅ Security scanning
- ✅ Manual deployment option
- ✅ Deployment status tracking
