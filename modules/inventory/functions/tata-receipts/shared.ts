import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { ACTION_TYPE_INDEX_NAME } from '../../../shared/list-params';

export const TATA_RECEIPT_ACTION_TYPE = 'tata_receipt';

export const ACTIONS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

export const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

/** All TATA receipt line actions for one institution. */
export async function loadTataReceiptActions(institutionId: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const page = await inventoryDocClient.send(
      new QueryCommand({
        TableName: ACTIONS_TABLE!,
        IndexName: ACTION_TYPE_INDEX_NAME,
        KeyConditionExpression: 'action_type = :at',
        FilterExpression: 'institutionId = :instId',
        ExpressionAttributeValues: { ':at': TATA_RECEIPT_ACTION_TYPE, ':instId': institutionId },
        ExclusiveStartKey: lastKey,
      }),
    );
    out.push(...((page.Items ?? []) as Record<string, unknown>[]));
    lastKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (lastKey);
  return out;
}
