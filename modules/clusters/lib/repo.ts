import {
  BatchGetCommand,
  BatchWriteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  type QueryCommandInput,
} from '@aws-sdk/lib-dynamodb';
import type { Actor } from './auth';
import { docClient, TABLES, type ClusterStatus } from './config';
import { HttpError } from './http';
import { beneficiaryKey, isClusterId, newId } from './keys';
import type { BeneficiaryInput } from './schemas';
import type { TxItem } from './tx';

export type Row = Record<string, unknown>;

/** The list indexes don't project these, so read them from the table (100 keys per batch). */
export async function withListDetails(rows: Row[]): Promise<Row[]> {
  const details = new Map<unknown, Row>();
  for (let i = 0; i < rows.length; i += 100) {
    let request: Record<string, any> | undefined = {
      [TABLES.clusters]: {
        Keys: rows.slice(i, i + 100).map((r) => ({ institutionId: r.institutionId, cluster_id: r.cluster_id })),
        ProjectionExpression: 'cluster_id, gram_panchayat, start_date, target_date',
      },
    };
    while (request && Object.keys(request).length) {
      const res: any = await docClient.send(new BatchGetCommand({ RequestItems: request }));
      for (const item of (res.Responses?.[TABLES.clusters] ?? []) as Row[]) details.set(item.cluster_id, item);
      request = res.UnprocessedKeys;
    }
  }
  return rows.map((r) => ({ ...r, ...details.get(r.cluster_id) }));
}

export async function queryAll(input: QueryCommandInput): Promise<Row[]> {
  const rows: Row[] = [];
  let key: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(new QueryCommand({ ...input, ExclusiveStartKey: key }));
    rows.push(...((page.Items ?? []) as Row[]));
    key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);
  return rows;
}

export async function batchWrite(table: string, requests: Record<string, unknown>[]): Promise<void> {
  for (let i = 0; i < requests.length; i += 25) {
    let pending = requests.slice(i, i + 25);
    for (let attempt = 0; pending.length && attempt < 8; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
      const result = await docClient.send(new BatchWriteCommand({ RequestItems: { [table]: pending } }));
      pending = (result.UnprocessedItems?.[table] ?? []) as Record<string, unknown>[];
    }
    if (pending.length) throw new HttpError(503, 'Storage is busy, please retry');
  }
}

export async function getCluster(institutionId: string, clusterId: string): Promise<Row> {
  const result = await docClient.send(
    new GetCommand({ TableName: TABLES.clusters, Key: { institutionId, cluster_id: clusterId }, ConsistentRead: true }),
  );
  if (!result.Item || !isClusterId(result.Item.cluster_id)) throw new HttpError(404, 'Cluster not found');
  return result.Item as Row;
}

export const listClusterLines = (clusterId: string): Promise<Row[]> =>
  queryAll({
    TableName: TABLES.allocations,
    IndexName: 'cluster_id-boq_id-index',
    KeyConditionExpression: 'cluster_id = :c',
    ExpressionAttributeValues: { ':c': clusterId },
  });

export async function listDocuments(clusterId: string, includePending = false): Promise<Row[]> {
  const rows = await queryAll({
    TableName: TABLES.documents,
    KeyConditionExpression: 'cluster_id = :c',
    ExpressionAttributeValues: { ':c': clusterId },
  });
  return includePending ? rows : rows.filter((r) => r.status === 'uploaded');
}

export const listBeneficiaryRows = (clusterId: string): Promise<Row[]> =>
  queryAll({
    TableName: TABLES.beneficiaries,
    KeyConditionExpression: 'cluster_id = :c',
    ExpressionAttributeValues: { ':c': clusterId },
  });

export function assertUniqueRegNos(beneficiaries: BeneficiaryInput[]): void {
  const seen = new Set<string>();
  for (const b of beneficiaries) {
    const reg = (b.reg_no ?? '').trim().toUpperCase();
    if (!reg) continue;
    if (seen.has(reg)) throw new HttpError(400, `Duplicate beneficiary registration no. ${reg}`);
    seen.add(reg);
  }
}

/** Replaces all beneficiary rows of a cluster (kept out of the cluster item to keep it small). */
export async function replaceBeneficiaries(
  institutionId: string,
  clusterId: string,
  beneficiaries: BeneficiaryInput[],
): Promise<void> {
  const existing = await listBeneficiaryRows(clusterId);
  const nextKeys = new Set(beneficiaries.map((_, i) => beneficiaryKey(i)));
  const deletes = existing
    .filter((row) => !nextKeys.has(String(row.beneficiary_key)))
    .map((row) => ({ DeleteRequest: { Key: { cluster_id: clusterId, beneficiary_key: row.beneficiary_key } } }));
  const puts = beneficiaries.map((b, i) => ({
    PutRequest: {
      Item: {
        cluster_id: clusterId,
        beneficiary_key: beneficiaryKey(i),
        institutionId,
        name: b.name.trim().toUpperCase(),
        reg_no: (b.reg_no ?? '').trim().toUpperCase(),
      },
    },
  }));
  await batchWrite(TABLES.beneficiaries, [...puts, ...deletes]);
}

export async function deleteAllRows(table: string, rows: Row[], keyOf: (row: Row) => Record<string, unknown>): Promise<void> {
  await batchWrite(table, rows.map((row) => ({ DeleteRequest: { Key: keyOf(row) } })));
}

export interface SummaryDelta {
  clusters?: number;
  status?: Partial<Record<ClusterStatus, number>>;
  materialPaise?: number;
  billedPaise?: number;
}

export interface SummaryContext {
  departmentName?: string;
  division?: string;
  projectType?: string;
  value?: number;
  gstIncluded?: boolean;
}

/** Per-work-order roll-up row, updated in the same transaction as the cluster change. */
export function summaryItem(
  institutionId: string,
  workOrderNumber: string,
  ctx: SummaryContext,
  delta: SummaryDelta,
  now: string,
): TxItem {
  const names: Record<string, string> = { '#u': 'updated_at' };
  const values: Record<string, unknown> = { ':now': now };
  const sets = ['#u = :now'];
  const setField = (attr: string, value: unknown) => {
    if (value === undefined) return;
    names[`#${attr}`] = attr;
    values[`:${attr}`] = value;
    sets.push(`#${attr} = :${attr}`);
  };
  setField('department_name', ctx.departmentName);
  setField('division', ctx.division);
  setField('project_type', ctx.projectType);
  setField('wo_value', ctx.value);
  setField('gst_included', ctx.gstIncluded);

  const adds: [string, number][] = [
    ['cluster_count', delta.clusters ?? 0],
    ['status_planned', delta.status?.planned ?? 0],
    ['status_in_progress', delta.status?.in_progress ?? 0],
    ['status_completed', delta.status?.completed ?? 0],
    ['material_cost_paise', delta.materialPaise ?? 0],
    ['billed_paise', delta.billedPaise ?? 0],
  ];
  const addParts = adds.map(([attr, value]) => {
    names[`#${attr}`] = attr;
    values[`:${attr}`] = value;
    return `#${attr} :${attr}`;
  });

  return {
    item: {
      Update: {
        TableName: TABLES.summaries,
        Key: { institutionId, work_order_number: workOrderNumber },
        UpdateExpression: `SET ${sets.join(', ')} ADD ${addParts.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      },
    },
    reason: 'Work order totals could not be updated. Please retry.',
  };
}

/** `SET a = :a, …` for plain attribute assignments (names are always aliased). */
export function setClause(fields: Record<string, unknown>, prefix = 's'): {
  clause: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
} {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const parts = Object.entries(fields).map(([attr, value], i) => {
    names[`#${prefix}${i}`] = attr;
    values[`:${prefix}${i}`] = value;
    return `#${prefix}${i} = :${prefix}${i}`;
  });
  return { clause: parts.join(', '), names, values };
}

const INTERNAL_KEYS = new Set(['inst_wo', 'inst_dept', 'inst_div', 'sort_date', 'name_lower']);

export function toApiCluster(item: Row, extras: Record<string, unknown> = {}): Row {
  const out: Row = {};
  for (const [key, value] of Object.entries(item)) if (!INTERNAL_KEYS.has(key)) out[key] = value;
  return { ...out, ...extras };
}

export function toApiLine(row: Row): Row {
  return {
    boq_id: row.boq_id,
    sl_no: row.sl_no ?? '',
    item_code: row.item_code ?? '',
    description: row.description ?? '',
    unit: row.unit ?? '',
    rate: Number(row.rate) || 0,
    allocated_qty: Number(row.allocated_qty) || 0,
    executed_qty: Number(row.executed_qty) || 0,
  };
}

export function toApiDocument(row: Row): Row {
  return {
    document_id: row.document_id,
    doc_type: row.doc_type,
    file_name: row.file_name,
    mime_type: row.mime_type,
    size: Number(row.size) || 0,
    uploaded_at: row.uploaded_at,
    uploaded_by: row.uploaded_by,
  };
}

export const toApiBeneficiary = (row: Row): Row => ({ name: row.name ?? '', reg_no: row.reg_no ?? '' });

export async function audit(
  institutionId: string,
  actor: Actor,
  actionType: string,
  workOrderNumber: string,
  details: string,
  actionDetails: Record<string, unknown> = {},
): Promise<void> {
  if (!TABLES.actions) return;
  const now = new Date().toISOString();
  try {
    await docClient.send(
      new PutCommand({
        TableName: TABLES.actions,
        Item: {
          institutionId,
          action_id: newId('ACT'),
          action_type: actionType,
          action_status: 'Completed',
          action_by: actor.id,
          work_order_number: workOrderNumber,
          details,
          action_details: { ...actionDetails, by: actor.label },
          created_at: now,
          updated_at: now,
        },
      }),
    );
  } catch (error) {
    console.error('[clusters/audit] failed', actionType, error);
  }
}
