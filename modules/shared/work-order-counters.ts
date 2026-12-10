import { UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

/**
 * Pre-aggregated record counts stored on the work order row.
 *
 * A counter exists only after `work-orders/stats` has computed it once. Until then
 * adjustments are skipped, so a legacy row is never seeded with a partial count.
 * The same `counterWorkOrders` rule drives both the backfill and the increments.
 */
export type RecordKind = 'requisition' | 'challan' | 'return';

export const COUNTER_FIELDS = [
  'requisitions_count',
  'challans_count',
  'returns_count',
  'clusters_count',
] as const;

export type WorkOrderCounterType = (typeof COUNTER_FIELDS)[number];

const COUNTER_BY_KIND: Record<RecordKind, WorkOrderCounterType> = {
  requisition: 'requisitions_count',
  challan: 'challans_count',
  return: 'returns_count',
};

const WORK_ORDER_FIELDS: Record<RecordKind, string[]> = {
  requisition: ['linked_work_order', 'work_order_number', 'work_order_no'],
  challan: ['work_order_number', 'work_order_no', 'linked_work_order', 'group_work_order_no'],
  return: ['work_order_number', 'work_order_no', 'linked_work_order'],
};

type Row = Record<string, unknown> | null | undefined;

/** Work orders a record counts towards. Empty for missing, cancelled and draft records. */
export function counterWorkOrders(kind: RecordKind, record: Row): Set<string> {
  const out = new Set<string>();
  if (!record) return out;
  const status = String(record.status ?? '').trim().toLowerCase();
  if (status === 'cancelled' || status === 'canceled') return out;
  // Draft challans and returns are excluded; requisitions keep counting drafts, as stats always has.
  if (kind !== 'requisition' && (status === 'draft' || record.is_draft === true)) return out;
  for (const field of WORK_ORDER_FIELDS[kind]) {
    const value = String(record[field] ?? '').trim();
    if (value) out.add(value);
  }
  return out;
}

function workOrdersTable(): string {
  const prod = process.env.WORK_ORDERS_TABLE;
  const beta = process.env.BETA_WORK_ORDERS_TABLE;
  return String((process.env.STAGE?.toLowerCase() === 'prod' ? prod : beta || prod) || '');
}

/** Atomic increment. Never throws: a failed counter must not fail the saved record. */
export async function adjustWorkOrderCounter(
  docClient: DynamoDBDocumentClient,
  institutionId: string,
  workOrderNumber: string,
  counterField: WorkOrderCounterType,
  delta: 1 | -1,
): Promise<void> {
  const inst = String(institutionId || '').trim();
  const wo = String(workOrderNumber || '').trim();
  const table = workOrdersTable();
  if (!inst || !wo || !table) return;

  try {
    await docClient.send(
      new UpdateCommand({
        TableName: table,
        Key: { institutionId: inst, work_order_number: wo },
        UpdateExpression: 'ADD #counter :delta',
        ConditionExpression: 'attribute_exists(#counter)',
        ExpressionAttributeNames: { '#counter': counterField },
        ExpressionAttributeValues: { ':delta': delta },
      }),
    );
  } catch (error) {
    // Expected when the work order is not backfilled yet or does not exist.
    if ((error as { name?: string }).name === 'ConditionalCheckFailedException') return;
    console.error(`[adjustWorkOrderCounter] ${counterField} failed for work order "${wo}"`, error);
  }
}

/** Applies the difference between a record before and after a write (pass undefined for none). */
export async function syncRecordCounter(
  docClient: DynamoDBDocumentClient,
  institutionId: string,
  kind: RecordKind,
  before: Row,
  after: Row,
): Promise<void> {
  const prev = counterWorkOrders(kind, before);
  const next = counterWorkOrders(kind, after);
  const field = COUNTER_BY_KIND[kind];
  await Promise.all([
    ...[...next]
      .filter((wo) => !prev.has(wo))
      .map((wo) => adjustWorkOrderCounter(docClient, institutionId, wo, field, 1)),
    ...[...prev]
      .filter((wo) => !next.has(wo))
      .map((wo) => adjustWorkOrderCounter(docClient, institutionId, wo, field, -1)),
  ]);
}

/** Counter attributes are server-owned; drop them from client write payloads. */
export function stripCounterFields(payload: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...payload };
  for (const field of COUNTER_FIELDS) delete copy[field];
  return copy;
}
