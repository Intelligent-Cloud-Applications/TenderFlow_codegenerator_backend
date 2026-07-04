import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

export const DEFAULT_BOQ_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export function defaultBoqTableName(): string {
  return process.env.STAGE === 'prod'
    ? process.env.DEFAULT_BOQ_TABLE!
    : process.env.BETA_DEFAULT_BOQ_TABLE!;
}

export function normalizeWorkOrderType(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

export function buildDefaultBoqId(workOrderType: string, slNo: number): string {
  return `${normalizeWorkOrderType(workOrderType)}#${String(slNo).padStart(5, '0')}`;
}

export function parseNum(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const n = Number(String(raw ?? '').trim());
  return Number.isFinite(n) ? n : 0;
}

export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export const DEFAULT_BOQ_TYPES = ['supply', 'service', 'local_purchase'] as const;
export type DefaultBoqType = (typeof DEFAULT_BOQ_TYPES)[number];

export function normalizeDefaultBoqType(raw: unknown): DefaultBoqType {
  const value = String(raw ?? 'service').trim().toLowerCase();
  if (value === 'supply' || value === 'local_purchase') return value;
  return 'service';
}

export function normalizeSelectionType(raw: unknown): 'item' | 'group' {
  return String(raw ?? 'item').trim().toLowerCase() === 'group' ? 'group' : 'item';
}

/** Ensures list/API responses include item-type fields with defaults for legacy rows. */
export function formatDefaultBoqRecord(row: Record<string, unknown>): Record<string, unknown> {
  const boqType = normalizeDefaultBoqType(row.boq_type);
  const formatted: Record<string, unknown> = {
    ...row,
    boq_type: boqType,
    selection_type: boqType === 'supply' ? normalizeSelectionType(row.selection_type) : 'item',
  };
  const itemId = String(row.item_id ?? '').trim();
  const groupId = String(row.group_id ?? '').trim();
  if (itemId) formatted.item_id = itemId;
  else delete formatted.item_id;
  if (groupId) formatted.group_id = groupId;
  else delete formatted.group_id;
  return formatted;
}

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client, {
  marshallOptions: { removeUndefinedValues: true },
});

export async function queryDefaultBoqByType(
  institutionId: string,
  workOrderType: string,
): Promise<Record<string, unknown>[]> {
  const prefix = `${normalizeWorkOrderType(workOrderType)}#`;
  const items: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;

  while (true) {
    const res = await docClient.send(
      new QueryCommand({
        TableName: defaultBoqTableName(),
        KeyConditionExpression: 'institutionId = :id AND begins_with(default_boq_id, :pfx)',
        ExpressionAttributeValues: {
          ':id': institutionId,
          ':pfx': prefix,
        },
        ExclusiveStartKey: lastKey,
      }),
    );
    items.push(...((res.Items ?? []) as Record<string, unknown>[]));
    lastKey = res.LastEvaluatedKey;
    if (!lastKey) break;
  }

  return items.sort(
    (a, b) => parseNum(a.sl_no) - parseNum(b.sl_no),
  );
}

export async function queryAllDefaultBoq(
  institutionId: string,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;

  while (true) {
    const res = await docClient.send(
      new QueryCommand({
        TableName: defaultBoqTableName(),
        KeyConditionExpression: 'institutionId = :id',
        ExpressionAttributeValues: { ':id': institutionId },
        ExclusiveStartKey: lastKey,
      }),
    );
    items.push(...((res.Items ?? []) as Record<string, unknown>[]));
    lastKey = res.LastEvaluatedKey;
    if (!lastKey) break;
  }

  return items.sort((a, b) => {
    const typeCmp = String(a.work_order_type ?? '').localeCompare(String(b.work_order_type ?? ''));
    if (typeCmp !== 0) return typeCmp;
    return parseNum(a.sl_no) - parseNum(b.sl_no);
  });
}

export async function resolveNextSlNo(
  institutionId: string,
  workOrderType: string,
): Promise<number> {
  const rows = await queryDefaultBoqByType(institutionId, workOrderType);
  let max = 0;
  for (const row of rows) {
    max = Math.max(max, parseNum(row.sl_no));
  }
  return max + 1;
}
