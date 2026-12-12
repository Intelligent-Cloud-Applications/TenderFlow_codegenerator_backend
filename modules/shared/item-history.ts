/**
 * An item code can be deleted and used again. The actions of the deleted item stay in the table,
 * so an item's history starts at its latest `create_item` action.
 */
type Row = Record<string, unknown>;

function actionMs(row: Row): number {
  const id = String(row.action_id ?? '').trim();
  if (/^\d{13}$/.test(id)) return Number(id);
  return new Date(String(row.created_at ?? row.createdAt ?? '')).getTime() || 0;
}

function actionItemId(row: Row): string {
  let details: unknown = row.action_details ?? row.actionDetails;
  if (typeof details === 'string') {
    try { details = JSON.parse(details); } catch { details = undefined; }
  }
  const d = (details && typeof details === 'object' ? details : {}) as Row;
  return String(row.item_id ?? row.itemId ?? d.item_id ?? d.itemId ?? '').trim();
}

/** item id -> time its current record was created, for items that have a `create_item` action. */
export function itemHistoryStarts(rows: Row[]): Map<string, number> {
  const starts = new Map<string, number>();
  for (const row of rows) {
    if (String(row.action_type ?? '') !== 'create_item') continue;
    const itemId = actionItemId(row);
    const ms = actionMs(row);
    if (itemId && ms > (starts.get(itemId) ?? 0)) starts.set(itemId, ms);
  }
  return starts;
}

/** True when the action happened before the current record of the item existed. */
export function isFromEarlierItem(starts: Map<string, number>, itemId: string, row: Row): boolean {
  const start = starts.get(itemId);
  const ms = actionMs(row);
  return start !== undefined && ms > 0 && ms < start;
}
