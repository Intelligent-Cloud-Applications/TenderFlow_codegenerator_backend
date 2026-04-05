import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

/**
 * Profile tables: beta/staging data is in us-east-2; prod uses the Lambda runtime region
 * (set by AWS — no extra env var). This avoids ResourceNotFound when the API stage (STAGE)
 * points at beta table names but the function runs in a different region than the table.
 */
export function profileDynamoRegion(): string | undefined {
  return process.env.STAGE === 'prod' ? undefined : 'us-east-2';
}

const region = profileDynamoRegion();
export const profileDocClient = DynamoDBDocumentClient.from(
  new DynamoDBClient(region ? { region } : {}),
);

/** For logs / debugging */
export const profileDynamoRegionLabel = region ?? 'lambda-runtime (AWS_REGION)';
