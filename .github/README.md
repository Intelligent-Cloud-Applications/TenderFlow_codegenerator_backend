# GitHub Actions Workflows

Automated CI/CD for the TenderFlow Codegenerator Backend.

## Workflows

### Deploy Backend (`.github/workflows/deploy.yml`)

Deploys the existing Serverless stacks **without renaming services or changing API endpoints**:

| Branch / trigger | Serverless stage | AWS region | Deploy command |
|------------------|------------------|------------|----------------|
| `dev` | `dev` (beta) | `us-east-2` | `npm run deploy:dev` |
| `prod` | `prod` | `us-east-1` | `npm run deploy:prod` |
| Manual (`workflow_dispatch`) | chosen stage | per stage | same as above |

Each deploy runs:

1. `serverless deploy --config serverless-work-orders.yml --stage <stage>`
2. `serverless deploy --config serverless-inventory.yml --stage <stage>`

Service names stay `tenderflow-work-orders-<stage>` and `tenderflow-inventory-<stage>`.

### PR Checks (`.github/workflows/pr-checks.yml`)

Runs on pull requests to `dev` and `prod`:

- TypeScript type check
- Serverless config validation (`serverless print` for both stacks)
- npm audit and basic secret scan

## GitHub setup

### Environment

Create a GitHub Actions environment named **`AWS`** (Settings → Environments).

### Required secrets (in the `AWS` environment)

| Secret | Description |
|--------|-------------|
| `AWS_ACCESS_KEY_ID` | IAM user/role access key with Lambda, API Gateway, CloudFormation, S3, IAM deploy permissions |
| `AWS_SECRET_ACCESS_KEY` | Matching secret key |
| `BACKEND_ENV` | Full contents of your local `.env` file (table names, Cognito IDs, buckets, etc.) |

**Important:** Do **not** rely on `STAGE` inside `BACKEND_ENV`. The workflow sets the stage via `--stage dev` or `--stage prod`. Serverless is configured to ignore `STAGE` from dotenv so beta never accidentally uses prod Cognito/tables.

Copy your `.env` into the `BACKEND_ENV` secret:

```bash
# From TenderFlow_codegenerator_backend/
cat .env
```

Paste the output into the GitHub secret. Do not commit `.env` or `.env.local`.

## Usage

### Automatic

- Push to **`dev`** → deploys beta (`us-east-2`)
- Push to **`prod`** → deploys production (`us-east-1`)

### Manual

1. Actions → **Deploy Backend**
2. **Run workflow**
3. Choose `dev` or `prod`

## Notes

- Beta API base URLs (unchanged): work-orders `va1k3623ik.execute-api.us-east-2.amazonaws.com/dev`, inventory `93mypoeqhb.execute-api.us-east-2.amazonaws.com/dev`
- Production uses `us-east-1` with `--stage prod`
- First-time setup: ensure the `AWS` environment exists and all three secrets are set before pushing
