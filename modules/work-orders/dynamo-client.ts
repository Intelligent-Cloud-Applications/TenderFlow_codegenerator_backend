import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

/**
 * Work-order Lambdas must query DynamoDB in the same region as the tables.
 * Matches `serverless-work-orders.yml` `custom.regions`: prod → us-east-1, else → us-east-2.
 * Override with `WORK_ORDERS_DYNAMODB_REGION` if needed.
 */
export function workOrdersDynamoRegion(): string {
  const override = process.env.WORK_ORDERS_DYNAMODB_REGION?.trim();
  if (override) return override;
  return process.env.STAGE?.toLowerCase() === 'prod' ? 'us-east-1' : 'us-east-2';
}

const region = workOrdersDynamoRegion();

export const workOrdersDocClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));

export const workOrdersDynamoRegionLabel = region;

export function isProdStage(): boolean {
  return process.env.STAGE?.toLowerCase() === 'prod';
}

export function resolveWorkOrdersTable(prodTable: string | undefined, betaTable: string | undefined): string {
  return isProdStage() ? String(prodTable || '') : String(betaTable || prodTable || '');
}
