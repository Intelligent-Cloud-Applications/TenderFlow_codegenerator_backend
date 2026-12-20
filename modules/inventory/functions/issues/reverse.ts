import { BatchGetCommand, DeleteCommand, QueryCommand, TransactWriteCommand, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { buildStoreStockDeltaUpdate } from '../../store-stock-mutation';
import { resolveStockWarehouseId, resolveStoreIdForInstitution } from '../../store-resolution';
import { resolveWarehouseStockField } from '../purchase-entries/create';

const ITEMS_TABLE = process.env.STAGE === 'prod' ? process.env.ITEMS_TABLE : process.env.BETA_ITEMS_TABLE;
const ACTIONS_TABLE = process.env.STAGE === 'prod' ? process.env.ACTIONS_TABLE : process.env.BETA_ACTIONS_TABLE;

/**
 * Deletes a challan and puts its issued quantities back into the store, in one transaction.
 * Returns an error message when it cannot, without changing anything.
 */
export async function deleteChallanAndRestock(
  table: string,
  institutionId: string,
  issueId: string,
  challan: Record<string, unknown>,
): Promise<string | null> {
  const quantities = new Map<string, number>();
  const isDraft = String(challan.status ?? '').trim().toLowerCase() === 'draft' || challan.is_draft === true;
  for (const raw of !isDraft && Array.isArray(challan.materials) ? challan.materials : []) {
    const m = (raw ?? {}) as Record<string, unknown>;
    const itemId = String(m.item_id ?? m.itemId ?? '').trim();
    const qty = Number(m.qty_issued ?? m.qtyIssued);
    if (itemId && Number.isFinite(qty) && qty > 0) quantities.set(itemId, (quantities.get(itemId) ?? 0) + qty);
  }

  const now = new Date().toISOString();
  const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
    // The condition stops a second request from restocking twice.
    { Delete: { TableName: table, Key: { institutionId, issue_id: issueId }, ConditionExpression: 'attribute_exists(issue_id)' } },
  ];

  if (quantities.size > 0) {
    const warehouseId = String(challan.operation_location ?? challan.warehouse_location ?? '').trim();
    if (!warehouseId) return 'This challan has no warehouse, so stock cannot be put back.';
    const storeId = (await resolveStoreIdForInstitution(institutionId, challan))
      ?? (String(challan.store_id ?? challan.storeId ?? '').trim() || undefined);
    const stockWarehouseId = await resolveStockWarehouseId(institutionId, storeId, warehouseId);
    const ids = [...quantities.keys()];
    const items = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < ids.length; i += 100) {
      const res = await inventoryDocClient.send(new BatchGetCommand({
        RequestItems: { [ITEMS_TABLE!]: { Keys: ids.slice(i, i + 100).map((item_id) => ({ institutionId, item_id })) } },
      }));
      for (const row of res.Responses?.[ITEMS_TABLE!] ?? []) items.set(String(row.item_id), row);
    }
    for (const [itemId, qty] of quantities) {
      const item = items.get(itemId);
      if (!item) return `Inventory item not found: ${itemId}`;
      transactItems.push(buildStoreStockDeltaUpdate({
        item,
        institutionId,
        itemId,
        warehouseField: resolveWarehouseStockField(stockWarehouseId),
        storeId,
        delta: qty,
        now,
        itemsTable: ITEMS_TABLE!,
      }).transactItem);
    }
  }

  // DynamoDB takes at most 100 writes in one transaction.
  for (let i = 0; i < transactItems.length; i += 100) {
    await inventoryDocClient.send(new TransactWriteCommand({ TransactItems: transactItems.slice(i, i + 100) }));
  }
  return null;
}

/** Removes the issue rows closing stock reads for this challan. */
export async function removeChallanLedgerRows(institutionId: string, issueId: string): Promise<void> {
  if (!ACTIONS_TABLE) return;
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await inventoryDocClient.send(new QueryCommand({
      TableName: ACTIONS_TABLE,
      KeyConditionExpression: 'institutionId = :i',
      FilterExpression: 'action_type IN (:line, :head) AND (source_id = :id OR action_details.challan_no = :id OR action_details.challan_id = :id)',
      ExpressionAttributeValues: { ':i': institutionId, ':line': 'issue_item', ':head': 'create_Issue', ':id': issueId },
      ExclusiveStartKey: startKey,
    }));
    for (const row of page.Items ?? []) {
      await inventoryDocClient.send(new DeleteCommand({ TableName: ACTIONS_TABLE, Key: { institutionId, action_id: row.action_id } }));
    }
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);
}
