import { DeleteCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { docClient, TABLES } from './config';
import { HttpError } from './http';
import { instWo, lineKey, totalKey } from './keys';
import { fromMilli, roundQty, toMilli } from './money';
import type { Row } from './repo';
import type { TxGroup } from './tx';

export interface LineSnapshot {
  boqId: string;
  slNo: string;
  itemCode: string;
  description: string;
  unit: string;
  rate: number;
  /** Work order BOQ quantity (cap for the sum of all cluster allocations); null when the BOQ line no longer exists. */
  woQty: number | null;
}

export interface AllocationChange {
  line: LineSnapshot;
  exists: boolean;
  prevAllocated: number;
  nextAllocated: number;
  executed: number;
}

export interface LineContext {
  institutionId: string;
  workOrderNumber: string;
  clusterId: string;
  actorLabel: string;
  now: string;
}

const label = (line: LineSnapshot) => line.description || line.boqId;

function totalUpdate(ctx: LineContext, line: LineSnapshot, allocatedDelta: number, guard: boolean) {
  const values: Record<string, unknown> = {
    ':i': ctx.institutionId,
    ':wo': ctx.workOrderNumber,
    ':b': line.boqId,
    ':now': ctx.now,
    ':da': allocatedDelta,
    ':zero': 0,
  };
  const sets = ['institutionId = :i', 'work_order_number = :wo', 'boq_id = :b', 'updated_at = :now'];
  if (line.woQty !== null) {
    values[':woq'] = toMilli(line.woQty);
    sets.push('wo_qty_milli = :woq');
  }
  let condition: string | undefined;
  if (guard && allocatedDelta > 0 && line.woQty !== null) {
    values[':limit'] = toMilli(line.woQty) - allocatedDelta;
    condition = 'attribute_not_exists(allocated_milli) OR allocated_milli <= :limit';
  }
  return {
    TableName: TABLES.allocations,
    Key: { inst_wo: instWo(ctx.institutionId, ctx.workOrderNumber), line_key: totalKey(line.boqId) },
    UpdateExpression: `SET ${sets.join(', ')} ADD allocated_milli :da, executed_milli :zero`,
    ConditionExpression: condition,
    ExpressionAttributeValues: values,
  };
}

function lineRowKey(ctx: LineContext, boqId: string) {
  return { inst_wo: instWo(ctx.institutionId, ctx.workOrderNumber), line_key: lineKey(boqId, ctx.clusterId) };
}

function setLineAllocated(ctx: LineContext, line: LineSnapshot, allocated: number) {
  return {
    TableName: TABLES.allocations,
    Key: lineRowKey(ctx, line.boqId),
    UpdateExpression:
      'SET institutionId = :i, work_order_number = :wo, boq_id = :b, cluster_id = :c, sl_no = :sl, item_code = :code, ' +
      'description = :desc, #unit = :unit, rate = :rate, allocated_qty = :a, ' +
      'executed_qty = if_not_exists(executed_qty, :zero), updated_at = :now, updated_by = :by',
    ConditionExpression: 'attribute_not_exists(executed_qty) OR executed_qty <= :a',
    ExpressionAttributeNames: { '#unit': 'unit' },
    ExpressionAttributeValues: {
      ':i': ctx.institutionId,
      ':wo': ctx.workOrderNumber,
      ':b': line.boqId,
      ':c': ctx.clusterId,
      ':sl': line.slNo,
      ':code': line.itemCode,
      ':desc': line.description,
      ':unit': line.unit,
      ':rate': line.rate,
      ':a': roundQty(allocated),
      ':zero': 0,
      ':now': ctx.now,
      ':by': ctx.actorLabel,
    },
  };
}

/** Builds the transaction group for one allocation change, or null when nothing changes. */
export function allocationGroup(ctx: LineContext, change: AllocationChange): TxGroup | null {
  const { line, exists, prevAllocated, nextAllocated, executed } = change;
  const delta = toMilli(nextAllocated) - toMilli(prevAllocated);
  if (delta === 0 && exists === (nextAllocated > 0)) return null;
  if (nextAllocated + 1e-9 < executed) {
    throw new HttpError(400, `Allocated qty for "${label(line)}" can't be less than its executed qty (${executed}).`);
  }
  if (delta > 0 && line.woQty === null) {
    throw new HttpError(400, `BOQ item "${label(line)}" no longer exists on the work order.`);
  }
  if (delta > 0 && line.woQty !== null && toMilli(line.woQty) - delta < 0) {
    throw new HttpError(409, `Not enough BOQ balance for "${label(line)}" (work order qty ${line.woQty} ${line.unit}).`);
  }

  const items: TxGroup['items'] = [
    {
      item: { Update: totalUpdate(ctx, line, delta, true) },
      reason: `Not enough BOQ balance for "${label(line)}" (work order qty ${line.woQty} ${line.unit}).`,
    },
  ];
  if (nextAllocated > 0) {
    items.push({
      item: { Update: setLineAllocated(ctx, line, nextAllocated) },
      reason: `Allocated qty for "${label(line)}" can't be less than its executed qty.`,
    });
  } else {
    items.push({
      item: {
        Delete: {
          TableName: TABLES.allocations,
          Key: lineRowKey(ctx, line.boqId),
          ConditionExpression: 'attribute_not_exists(executed_qty) OR executed_qty = :zero',
          ExpressionAttributeValues: { ':zero': 0 },
        },
      },
      reason: `"${label(line)}" has executed quantity and can't be removed.`,
    });
  }

  const undo = async () => {
    await docClient.send(new UpdateCommand(totalUpdate(ctx, line, -delta, false)));
    if (prevAllocated > 0) {
      await docClient.send(new UpdateCommand({ ...setLineAllocated(ctx, line, prevAllocated), ConditionExpression: undefined }));
    } else {
      await docClient.send(new DeleteCommand({ TableName: TABLES.allocations, Key: lineRowKey(ctx, line.boqId) }));
    }
  };
  return { items, undo };
}

/** Executed-qty change for one line; the row condition rejects concurrent edits. */
export function executedGroup(ctx: LineContext, row: Row, nextExecuted: number): TxGroup | null {
  const prev = Number(row.executed_qty) || 0;
  const delta = toMilli(nextExecuted) - toMilli(prev);
  if (delta === 0) return null;
  const line: LineSnapshot = {
    boqId: String(row.boq_id),
    slNo: String(row.sl_no ?? ''),
    itemCode: String(row.item_code ?? ''),
    description: String(row.description ?? ''),
    unit: String(row.unit ?? ''),
    rate: Number(row.rate) || 0,
    woQty: null,
  };
  const setExecuted = (value: number, expected: number) => ({
    TableName: TABLES.allocations,
    Key: lineRowKey(ctx, line.boqId),
    UpdateExpression: 'SET executed_qty = :e, updated_at = :now, updated_by = :by',
    ConditionExpression: 'allocated_qty >= :e AND executed_qty = :prev',
    ExpressionAttributeValues: { ':e': roundQty(value), ':prev': expected, ':now': ctx.now, ':by': ctx.actorLabel },
  });
  const executedTotal = (d: number) => ({
    TableName: TABLES.allocations,
    Key: { inst_wo: instWo(ctx.institutionId, ctx.workOrderNumber), line_key: totalKey(line.boqId) },
    UpdateExpression: 'SET updated_at = :now ADD executed_milli :d',
    ExpressionAttributeValues: { ':now': ctx.now, ':d': d },
  });
  return {
    items: [
      { item: { Update: setExecuted(nextExecuted, prev) }, reason: `"${label(line)}" was changed by someone else. Reload and try again.` },
      { item: { Update: executedTotal(delta) }, reason: 'BOQ totals could not be updated. Please retry.' },
    ],
    undo: async () => {
      await docClient.send(new UpdateCommand({ ...setExecuted(prev, roundQty(nextExecuted)), ConditionExpression: undefined }));
      await docClient.send(new UpdateCommand(executedTotal(-delta)));
    },
  };
}

/** Removes one cluster line and releases its allocated / executed qty from the totals. */
export function releaseLineGroup(ctx: LineContext, row: Row): TxGroup {
  const allocatedMilli = toMilli(Number(row.allocated_qty) || 0);
  const executedMilli = toMilli(Number(row.executed_qty) || 0);
  const totalKeyObj = { inst_wo: instWo(ctx.institutionId, ctx.workOrderNumber), line_key: totalKey(String(row.boq_id)) };
  const adjustTotal = (sign: number) => ({
    TableName: TABLES.allocations,
    Key: totalKeyObj,
    UpdateExpression: 'SET updated_at = :now ADD allocated_milli :a, executed_milli :e',
    ExpressionAttributeValues: { ':now': ctx.now, ':a': sign * allocatedMilli, ':e': sign * executedMilli },
  });
  const original = { ...row };
  return {
    items: [
      {
        item: { Delete: { TableName: TABLES.allocations, Key: lineRowKey(ctx, String(row.boq_id)) } },
        reason: 'Cluster BOQ line could not be removed.',
      },
      { item: { Update: adjustTotal(-1) }, reason: 'BOQ totals could not be updated. Please retry.' },
    ],
    undo: async () => {
      await docClient.send(new PutCommand({ TableName: TABLES.allocations, Item: original }));
      await docClient.send(new UpdateCommand(adjustTotal(1)));
    },
  };
}

export interface WorkOrderAllocationRow {
  boq_id: string;
  wo_qty: number;
  allocated_qty: number;
  executed_qty: number;
  balance_qty: number;
  cluster_count: number;
}

/** Folds the allocations partition of a work order into per-BOQ totals. */
export function summarizeWorkOrderRows(rows: Row[]): WorkOrderAllocationRow[] {
  const byBoq = new Map<string, WorkOrderAllocationRow>();
  const ensure = (boqId: string) => {
    let entry = byBoq.get(boqId);
    if (!entry) {
      entry = { boq_id: boqId, wo_qty: 0, allocated_qty: 0, executed_qty: 0, balance_qty: 0, cluster_count: 0 };
      byBoq.set(boqId, entry);
    }
    return entry;
  };
  for (const row of rows) {
    const entry = ensure(String(row.boq_id));
    if (String(row.line_key).endsWith('#TOTAL')) {
      entry.wo_qty = fromMilli(row.wo_qty_milli);
      entry.allocated_qty = fromMilli(row.allocated_milli);
      entry.executed_qty = fromMilli(row.executed_milli);
    } else if (Number(row.allocated_qty) > 0) {
      entry.cluster_count += 1;
    }
  }
  return [...byBoq.values()]
    .map((e) => ({ ...e, balance_qty: roundQty(e.wo_qty - e.allocated_qty) }))
    .filter((e) => e.allocated_qty > 0 || e.cluster_count > 0);
}
