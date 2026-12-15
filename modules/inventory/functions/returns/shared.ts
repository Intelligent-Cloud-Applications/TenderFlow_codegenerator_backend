import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';

const ACTIONS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

/**
 * Whether a return's quantities are in store stock. Returns submitted through create carry no
 * `stock_applied` flag, so a missing flag counts as applied unless the record is a draft.
 */
export function returnStockApplied(record: Record<string, unknown>): boolean {
  if (typeof record.stock_applied === 'boolean') return record.stock_applied;
  const status = String(record.status ?? '').trim().toLowerCase();
  return status !== 'draft' && record.is_draft !== true;
}

/** Ledger rows of one return: the item lines (read by closing stock) and the header (read by the passbook). */
export async function returnLedgerRows(institutionId: string, returnId: string): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await inventoryDocClient.send(new QueryCommand({
      TableName: ACTIONS_TABLE!,
      KeyConditionExpression: 'institutionId = :i',
      FilterExpression: '(action_type = :line AND action_details.challan_no = :id) OR (action_type = :head AND action_details.return_id = :id)',
      ExpressionAttributeValues: { ':i': institutionId, ':line': 'return_item', ':head': 'create_Reconciliation', ':id': returnId },
      ExclusiveStartKey: startKey,
    }));
    rows.push(...((page.Items ?? []) as Record<string, unknown>[]));
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);
  return rows;
}
