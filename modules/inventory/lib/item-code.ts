import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../dynamo-client';

/** True when another item already uses this code (or has it as its id), ignoring case. */
export async function isItemCodeTaken(
  tableName: string,
  institutionId: string,
  code: string,
  excludeItemId?: string,
): Promise<boolean> {
  const wanted = code.trim().toLowerCase();
  let startKey: Record<string, unknown> | undefined;
  do {
    const res = await inventoryDocClient.send(new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: 'institutionId = :i',
      ExpressionAttributeValues: { ':i': institutionId },
      ProjectionExpression: 'item_id, item_code',
      ExclusiveStartKey: startKey,
    }));
    const hit = (res.Items ?? []).some((row) =>
      row.item_id !== excludeItemId
      && [row.item_code, row.item_id].some((v) => String(v ?? '').trim().toLowerCase() === wanted));
    if (hit) return true;
    startKey = res.LastEvaluatedKey;
  } while (startKey);
  return false;
}
