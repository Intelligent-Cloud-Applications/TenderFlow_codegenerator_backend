import { TransactWriteCommand, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { docClient } from './config';
import { HttpError } from './http';

export type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** One transaction item plus the user-facing message if its condition fails. */
export interface TxItem {
  item: TransactItem;
  reason: string;
}

/** Items that must commit together (e.g. a BOQ line row + its total row) and how to reverse them. */
export interface TxGroup {
  items: TxItem[];
  undo: () => Promise<void>;
}

const MAX_ITEMS = 100;

interface CancellationReason {
  Code?: string;
}

function toHttpError(error: unknown, items: TxItem[]): unknown {
  const err = error as { name?: string; CancellationReasons?: CancellationReason[] };
  if (err?.name !== 'TransactionCanceledException') return error;
  const reasons = err.CancellationReasons ?? [];
  const failedIndex = reasons.findIndex((r) => r.Code === 'ConditionalCheckFailed');
  if (failedIndex >= 0 && items[failedIndex]) return new HttpError(409, items[failedIndex].reason);
  if (reasons.some((r) => r.Code === 'TransactionConflict')) {
    return new HttpError(409, 'Another update to this cluster is in progress. Please retry.');
  }
  return new HttpError(409, 'The change could not be saved. Please reload and try again.');
}

/**
 * Commits groups in as few transactions as possible (≤100 items each). `finalItems` (cluster
 * record, summary, markers) ride in the last transaction so the cluster only changes once every
 * line is in. If a later transaction fails, earlier ones are reversed with their `undo`.
 */
export async function runTransactions(groups: TxGroup[], finalItems: TxItem[] = []): Promise<void> {
  if (finalItems.length > MAX_ITEMS) throw new Error('Too many final transaction items');
  const capacity = MAX_ITEMS - finalItems.length;
  const batches: TxGroup[][] = [];
  let current: TxGroup[] = [];
  let size = 0;
  for (const group of groups) {
    if (group.items.length > capacity) throw new Error('Transaction group too large');
    if (size + group.items.length > capacity) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(group);
    size += group.items.length;
  }
  batches.push(current);

  const applied: TxGroup[] = [];
  for (let i = 0; i < batches.length; i++) {
    const items = batches[i].flatMap((g) => g.items);
    if (i === batches.length - 1) items.push(...finalItems);
    if (items.length === 0) continue;
    try {
      await docClient.send(new TransactWriteCommand({ TransactItems: items.map((t) => t.item) }));
      applied.push(...batches[i]);
    } catch (error) {
      for (const group of applied.reverse()) {
        try {
          await group.undo();
        } catch (undoError) {
          console.error('[clusters/tx] undo failed — manual check needed', undoError);
        }
      }
      throw toHttpError(error, items);
    }
  }
}
