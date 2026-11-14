/**
 * Non-destructive Beta backfill: set issue_type on historical stock issues.
 * Infers requisition / work_order / manual from existing fields.
 *
 * Usage (from backend folder, STAGE=dev):
 *   npx ts-node scripts/migrate-beta-issue-types.ts
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { inferIssueType } from '../modules/inventory/issue-type';

const TABLE = process.env.BETA_STOCK_ISSUE_TABLE || 'beta_tenderflow_stock_issue';
const REGION = process.env.AWS_REGION || 'us-east-2';

async function main() {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));
  const institutionId = process.env.INSTITUTION_ID || 'PABITRA001';
  let key: Record<string, unknown> | undefined;
  let scanned = 0;
  let updated = 0;

  do {
    const page = await client.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId },
        ExclusiveStartKey: key,
      }),
    );
    for (const item of page.Items ?? []) {
      scanned += 1;
      const record = item as Record<string, unknown>;
      const nextType = inferIssueType(record);
      const current = String(record.issue_type ?? '').trim();
      if (current === nextType) continue;
      await client.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: { institutionId, issue_id: record.issue_id },
          UpdateExpression: 'SET issue_type = :t, issue_type_migrated_at = :now',
          ExpressionAttributeValues: {
            ':t': nextType,
            ':now': new Date().toISOString(),
          },
        }),
      );
      updated += 1;
    }
    key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);

  console.log(JSON.stringify({ table: TABLE, institutionId, scanned, updated }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
