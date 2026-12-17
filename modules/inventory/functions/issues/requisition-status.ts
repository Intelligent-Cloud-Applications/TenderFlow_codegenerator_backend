import { GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';

type Row = Record<string, unknown>;

const isProd = () => process.env.STAGE === 'prod';
const text = (v: unknown) => String(v ?? '').trim();
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const lines = (v: unknown) => (Array.isArray(v) ? (v as Row[]) : []);

/** Status a requisition should have, given the challans still issued against it. */
export function deriveRequisitionStatus(items: Row[], challans: Row[]): 'verified' | 'partially_issued' | 'issued' {
  const issued = new Map<string, number>();
  for (const challan of challans) {
    const status = text(challan.status).toLowerCase();
    if (challan.is_draft === true || status.includes('draft') || status.includes('cancel')) continue;
    for (const m of lines(challan.materials)) {
      const id = text(m.item_id ?? m.itemId);
      const qty = num(m.qty_issued ?? m.qtyIssued);
      if (id && qty > 0) issued.set(id, (issued.get(id) ?? 0) + qty);
    }
  }
  if (issued.size === 0) return 'verified';

  const requested = new Map<string, number>();
  for (const item of items) {
    const id = text(item.item_id ?? item.itemId);
    if (id) requested.set(id, (requested.get(id) ?? 0) + num(item.req_qty ?? item.qty ?? item.requested_qty));
  }
  const short = [...requested].some(([id, qty]) => (issued.get(id) ?? 0) + 1e-9 < qty);
  return short ? 'partially_issued' : 'issued';
}

/** After a challan is removed, takes its quantities off the requisition's issue status. */
export async function syncRequisitionIssueStatus(institutionId: string, challan: Row | undefined): Promise<void> {
  const requisitionId = text(challan?.requisition_id);
  const reqTable = isProd() ? process.env.STOCK_REQUISITION_TABLE : process.env.BETA_STOCK_REQUISITION_TABLE;
  const issueTable = isProd() ? process.env.STOCK_ISSUE_TABLE : process.env.BETA_STOCK_ISSUE_TABLE;
  if (!requisitionId || !reqTable || !issueTable) return;

  const key = { institutionId, requisition_id: requisitionId };
  const requisition = (await inventoryDocClient.send(new GetCommand({ TableName: reqTable, Key: key }))).Item as Row | undefined;
  // Only an issued requisition is moved back; a pending or rejected one is left alone.
  if (!requisition || !text(requisition.status).toLowerCase().includes('issued')) return;

  const challans: Row[] = [];
  let startKey: Row | undefined;
  do {
    const page = await inventoryDocClient.send(new QueryCommand({
      TableName: issueTable,
      KeyConditionExpression: 'institutionId = :i',
      FilterExpression: 'requisition_id = :r',
      ExpressionAttributeValues: { ':i': institutionId, ':r': requisitionId },
      ExclusiveStartKey: startKey,
      ConsistentRead: true,
    }));
    challans.push(...((page.Items ?? []) as Row[]));
    startKey = page.LastEvaluatedKey as Row | undefined;
  } while (startKey);

  const next = deriveRequisitionStatus(lines(requisition.items), challans);
  if (next === text(requisition.status)) return;
  await inventoryDocClient.send(new UpdateCommand({
    TableName: reqTable,
    Key: key,
    UpdateExpression: 'SET #s = :s, updated_at = :t',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':s': next, ':t': new Date().toISOString() },
  }));
}
