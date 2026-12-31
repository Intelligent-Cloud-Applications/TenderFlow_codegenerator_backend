import { BatchGetCommand, DeleteCommand, PutCommand, QueryCommand, TransactWriteCommand, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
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

type Row = Record<string, any>;

/** The issue rows closing stock reads for this challan. */
async function loadChallanLedgerRows(institutionId: string, issueId: string): Promise<Row[]> {
  const rows: Row[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await inventoryDocClient.send(new QueryCommand({
      TableName: ACTIONS_TABLE!,
      KeyConditionExpression: 'institutionId = :i',
      FilterExpression: 'action_type IN (:line, :head) AND (source_id = :id OR action_details.challan_no = :id OR action_details.challan_id = :id OR challan_id = :id)',
      ExpressionAttributeValues: { ':i': institutionId, ':line': 'issue_item', ':head': 'create_Issue', ':id': issueId },
      ExclusiveStartKey: startKey,
    }));
    rows.push(...((page.Items ?? []) as Row[]));
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);
  return rows;
}

/**
 * After an edit, makes the challan's issue rows state the new quantities, so closing stock and the
 * passbook count each item once at its current quantity instead of adding the edit as a new issue.
 */
export async function realignChallanLedgerRows(
  institutionId: string,
  issueId: string,
  quantities: Map<string, number>,
  changedIds: string[],
  materials: unknown = [],
): Promise<void> {
  if (!ACTIONS_TABLE || changedIds.length === 0) return;
  const rows = await loadChallanLedgerRows(institutionId, issueId);
  const lines = rows.filter((r) => r.action_type === 'issue_item')
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  if (lines.length === 0) return;
  const itemOf = (r: Row) => String(r.item_id ?? r.itemId ?? r.action_details?.item_id ?? '').trim();
  const put = (Item: Row) => inventoryDocClient.send(new PutCommand({ TableName: ACTIONS_TABLE!, Item }));
  const remove = (r: Row) => inventoryDocClient.send(new DeleteCommand({ TableName: ACTIONS_TABLE!, Key: { institutionId, action_id: r.action_id } }));

  for (const itemId of changedIds) {
    const total = quantities.get(itemId) ?? 0;
    const own = lines.filter((r) => itemOf(r) === itemId);
    if (total <= 0) {
      for (const r of own) await remove(r);
      continue;
    }
    const [first, ...extra] = own;
    const base = first ?? lines[0];
    const before = own.reduce((sum, r) => sum + (Number(r.adjusted_qty) || 0), 0);
    const details: Row = { ...base.action_details, item_id: itemId, qty_issued: total, adjusted_qty: total };
    // Rate and amount come from the challan's own lines, never from the row used as a template.
    const mine = (Array.isArray(materials) ? (materials as Row[]) : []).filter((m) => String(m.item_id ?? m.itemId ?? '').trim() === itemId);
    if (!first) {
      delete details.rate;
      delete details.amount;
    }
    if (mine.length > 0) {
      details.rate = mine[0].rate;
      details.amount = mine.reduce((sum, m) => sum + (Number(m.amount) || 0), 0);
    }
    // Balances recorded on the row move by the same difference. A new item has no earlier balance.
    for (const key of ['new_total_qty', 'store_new_total_qty']) {
      if (!first) delete details[key];
      else if (typeof details[key] === 'number') details[key] -= total - before;
    }
    await put({
      ...base,
      ...(first ? {} : { action_id: `${base.action_id}-${itemId}` }),
      item_id: itemId,
      adjusted_qty: total,
      action_details: details,
      updated_at: new Date().toISOString(),
    });
    for (const r of extra) await remove(r);
  }

  // Challan summary rows repeat the quantities; matching figures keep them from being counted again.
  for (const head of rows.filter((r) => r.action_type === 'create_Issue')) {
    const materials: Row[] = Array.isArray(head.action_details?.materials) ? head.action_details.materials : [];
    const done = new Set<string>();
    const next = materials.flatMap((m) => {
      const itemId = String(m.item_id ?? m.itemId ?? '').trim();
      if (!changedIds.includes(itemId)) return [m];
      const total = quantities.get(itemId) ?? 0;
      if (total <= 0 || done.has(itemId)) return [];
      done.add(itemId);
      return [{ ...m, qty_issued: total }];
    });
    await put({ ...head, action_details: { ...head.action_details, materials: next } });
  }
}

/** Removes the issue rows closing stock reads for this challan. */
export async function removeChallanLedgerRows(institutionId: string, issueId: string): Promise<void> {
  if (!ACTIONS_TABLE) return;
  for (const row of await loadChallanLedgerRows(institutionId, issueId)) {
    await inventoryDocClient.send(new DeleteCommand({ TableName: ACTIONS_TABLE, Key: { institutionId, action_id: row.action_id } }));
  }
}
