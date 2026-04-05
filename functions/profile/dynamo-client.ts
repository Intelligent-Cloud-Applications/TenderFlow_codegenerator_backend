import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

/**
 * Profile DynamoDB region must match where the table exists — not necessarily `AWS_REGION`
 * (e.g. `.env` has STAGE=prod while the dev stack runs in us-east-2).
 *
 * Defaults align with `serverless-work-orders.yml` `custom.regions`: prod → us-east-1, else → us-east-2.
 * Override: set `PROFILE_DYNAMODB_REGION` on the Lambda (or in `.env` + deploy) if your tables differ.
 */
export function profileDynamoRegion(): string {
  const override = process.env.PROFILE_DYNAMODB_REGION?.trim();
  if (override) return override;
  const stage = process.env.STAGE?.toLowerCase();
  return stage === 'prod' ? 'us-east-1' : 'us-east-2';
}

const region = profileDynamoRegion();

export const profileDocClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));

/** Resolved region string for logs */
export const profileDynamoRegionLabel = region;
