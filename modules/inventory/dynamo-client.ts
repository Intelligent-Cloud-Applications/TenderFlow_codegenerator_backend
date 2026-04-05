import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

/**
 * Inventory Lambdas must query DynamoDB in the same region as the tables.
 * Matches `serverless-inventory.yml` `custom.regions`: prod → us-east-1, else → us-east-2.
 * Override with `INVENTORY_DYNAMODB_REGION` if needed.
 */
export function inventoryDynamoRegion(): string {
  const override = process.env.INVENTORY_DYNAMODB_REGION?.trim();
  if (override) return override;
  return process.env.STAGE?.toLowerCase() === 'prod' ? 'us-east-1' : 'us-east-2';
}

const region = inventoryDynamoRegion();

export const inventoryDocClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));

export const inventoryDynamoRegionLabel = region;
