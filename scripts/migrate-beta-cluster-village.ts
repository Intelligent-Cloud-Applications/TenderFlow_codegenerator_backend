/**
 * Non-destructive Beta backfill: copy cluster name into village when village is empty.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const TABLE = process.env.BETA_CLUSTERS_TABLE || 'beta_tenderflow_clusters';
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
      const village = String(item.village ?? '').trim();
      const name = String(item.name ?? '').trim();
      if (village || !name) continue;
      await client.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: { institutionId, cluster_id: item.cluster_id },
          UpdateExpression: 'SET village = :v, village_migrated_at = :now',
          ExpressionAttributeValues: {
            ':v': name,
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
