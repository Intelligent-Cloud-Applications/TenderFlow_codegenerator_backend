import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from './dynamo-client';

/**
 * Makes the latest purchase rate (before GST) the item's rate, so Items Management shows it.
 * Lines without a rate leave the item as it is; the last line wins when an item repeats.
 */
export async function applyPurchaseRates(
  itemsTable: string,
  institutionId: string,
  lines: { item_id: string; rate: number }[],
): Promise<void> {
  const rates = new Map<string, number>();
  for (const line of lines) {
    if (line.rate > 0) rates.set(line.item_id, line.rate);
  }

  const now = new Date().toISOString();
  await Promise.all(
    Array.from(rates, ([item_id, rate]) =>
      inventoryDocClient.send(
        new UpdateCommand({
          TableName: itemsTable,
          Key: { institutionId, item_id },
          UpdateExpression: 'SET item_rate = :rate, updated_at = :now',
          ConditionExpression: 'attribute_exists(item_id)',
          ExpressionAttributeValues: { ':rate': rate, ':now': now },
        }),
      ),
    ),
  );
}
