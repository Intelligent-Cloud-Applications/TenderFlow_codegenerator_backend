import { QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

const QUERY_PAGE_SIZE = 500;
const MAX_QUERY_PAGES = 500;

export type GroupTemplateLine = {
  item_id: string;
  item_description: string;
  unit: string;
  qty: number;
  sl_no: number;
};

export type ScaledGroupDetail = {
  item_id: string;
  item_description: string;
  unit: string;
  qty: number;
};

function toNonNegativeNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

function roundScaledQty(value: number): number {
  return Number(value.toFixed(4));
}

function normalizeGroupEntryId(entry: Record<string, unknown>): string {
  return String(entry.groupId ?? entry.group_id ?? entry.id ?? '').trim();
}

function resolveGroupQtyFromMembership(
  item: Record<string, unknown>,
  groupId: string,
): number | undefined {
  for (const listKey of ['groups', 'group_allocations'] as const) {
    const list = item[listKey];
    if (!Array.isArray(list)) continue;

    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const row = raw as Record<string, unknown>;
      if (normalizeGroupEntryId(row) !== groupId) continue;

      const parsed = toNonNegativeNumber(row.qty ?? row.quantity ?? row.group_qty);
      return parsed;
    }
  }
  return undefined;
}

async function queryAllByInstitution(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
): Promise<Record<string, unknown>[]> {
  const collected: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;
  let pages = 0;

  while (pages < MAX_QUERY_PAGES) {
    const res = await docClient.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'institutionId = :inst',
        ExpressionAttributeValues: { ':inst': institutionId },
        Limit: QUERY_PAGE_SIZE,
        ExclusiveStartKey: lastKey,
      }),
    );
    collected.push(...((res.Items ?? []) as Record<string, unknown>[]));
    lastKey = res.LastEvaluatedKey;
    pages += 1;
    if (!lastKey) break;
  }

  return collected;
}

/** Per-unit (qty = 1 group) lines from inventory items linked to the group. */
export async function loadGroupTemplateLines(
  docClient: DynamoDBDocumentClient,
  itemsTable: string,
  institutionId: string,
  groupId: string,
): Promise<GroupTemplateLine[]> {
  const gid = groupId.trim();
  if (!gid) return [];

  const rows = await queryAllByInstitution(docClient, itemsTable, institutionId);
  const lines: GroupTemplateLine[] = [];

  for (const raw of rows) {
    if (!itemHasGroupId(raw, gid)) continue;

    const perUnitQty = resolveGroupQtyFromMembership(raw, gid);
    if (perUnitQty === undefined || perUnitQty <= 0) continue;

    const item_id = String(raw.item_id ?? raw.itemId ?? '').trim();
    if (!item_id) continue;

    const membership = findGroupMembership(raw, gid);

    const sl_no = toNonNegativeNumber(
      membership?.sl_no ?? lines.length + 1,
    ) || lines.length + 1;

    lines.push({
      item_id,
      item_description: String(
        raw.item_name ?? raw.itemName ?? raw.item_description ?? raw.description ?? item_id,
      ).trim(),
      unit: String(raw.item_unit ?? raw.itemUnit ?? raw.unit ?? 'Nos').trim() || 'Nos',
      qty: perUnitQty,
      sl_no: sl_no || lines.length + 1,
    });
  }

  lines.sort((a, b) => a.sl_no - b.sl_no);
  return lines;
}

function listContainsGroupId(list: unknown, groupId: string): boolean {
  if (!Array.isArray(list)) return false;
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    if (normalizeGroupEntryId(entry as Record<string, unknown>) === groupId) return true;
  }
  return false;
}

function itemHasGroupId(item: Record<string, unknown>, groupId: string): boolean {
  if (listContainsGroupId(item.groups, groupId)) return true;
  if (listContainsGroupId(item.group_allocations, groupId)) return true;
  const single = String(item.group_id ?? item.groupId ?? '').trim();
  return single === groupId;
}

function findGroupMembership(
  item: Record<string, unknown>,
  groupId: string,
): Record<string, unknown> | undefined {
  for (const listKey of ['groups', 'group_allocations'] as const) {
    const list = item[listKey];
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const row = raw as Record<string, unknown>;
      if (normalizeGroupEntryId(row) === groupId) return row;
    }
  }
  return undefined;
}

export function scaleGroupDetails(
  template: GroupTemplateLine[],
  groupMultiplier: number,
): ScaledGroupDetail[] {
  const multiplier = toNonNegativeNumber(groupMultiplier);
  return template.map((line) => ({
    item_id: line.item_id,
    item_description: line.item_description,
    unit: line.unit,
    qty: roundScaledQty(line.qty * multiplier),
  }));
}

export function resolveBoqGroupId(boq: Record<string, unknown>): string {
  return String(boq.groupId ?? boq.group_id ?? '').trim();
}

export function resolveBoqGroupMultiplier(boq: Record<string, unknown>): number {
  return toNonNegativeNumber(boq.qty ?? boq.quantity);
}

export function isGroupBoqRow(boq: Record<string, unknown>): boolean {
  const groupId = resolveBoqGroupId(boq);
  if (groupId) return true;
  return String(boq.selection_type ?? '').trim().toLowerCase() === 'group';
}

export type SyncBoqGroupQuantitiesOptions = {
  institutionId: string;
  groupId?: string;
  workOrderNumber?: string;
  dryRun?: boolean;
};

export type SyncBoqGroupQuantitiesResult = {
  institutionId: string;
  workOrderNumber?: string;
  dryRun: boolean;
  /** Group ids discovered from BOQ rows in scope (before optional groupId filter) */
  groupIdsFound: string[];
  /** Items fetched from inventory for each group (per-unit qty before BOQ multiplier) */
  groupsLoaded: Array<{
    groupId: string;
    perUnitItems: GroupTemplateLine[];
    boqLines: string[];
  }>;
  scanned: number;
  matched: number;
  updated: number;
  skipped: number;
  errors: Array<{ boq_id: string; reason: string }>;
  updates: Array<{
    boq_id: string;
    groupId: string;
    groupMultiplier: number;
    itemCount: number;
    amount?: number;
    /** Scaled lines written to BOQ groupItemDetails / group_item_details */
    groupItemDetails: ScaledGroupDetail[];
    group_item_details: ScaledGroupDetail[];
  }>;
};

function resolveBoqWorkOrder(boq: Record<string, unknown>): string {
  return String(boq.work_order_number ?? boq.woNumber ?? '').trim();
}

function resolveBoqId(boq: Record<string, unknown>): string {
  return String(boq.boq_id ?? boq.boqNumber ?? '').trim();
}

async function applyBoqGroupUpdate(
  docClient: DynamoDBDocumentClient,
  boqTable: string,
  institutionId: string,
  boqId: string,
  groupId: string,
  scaledDetails: ScaledGroupDetail[],
  amount: number | undefined,
): Promise<void> {
  const updateNames: Record<string, string> = {
    '#gid': 'groupId',
    '#gidSnake': 'group_id',
    '#detailsCamel': 'groupItemDetails',
    '#detailsSnake': 'group_item_details',
    '#updated_at': 'updated_at',
  };
  const updateValues: Record<string, unknown> = {
    ':gid': groupId,
    ':details': scaledDetails,
    ':updated_at': new Date().toISOString(),
  };

  let updateExpression =
    'SET #detailsCamel = :details, #detailsSnake = :details, #gid = :gid, #gidSnake = :gid, #updated_at = :updated_at';

  if (amount !== undefined) {
    updateNames['#amount'] = 'amount';
    updateValues[':amount'] = amount;
    updateExpression += ', #amount = :amount';
  }

  await docClient.send(
    new UpdateCommand({
      TableName: boqTable,
      Key: { institutionId, boq_id: boqId },
      UpdateExpression: updateExpression,
      ExpressionAttributeNames: updateNames,
      ExpressionAttributeValues: updateValues,
    }),
  );
}

export async function syncBoqGroupQuantities(
  docClient: DynamoDBDocumentClient,
  boqTable: string,
  itemsTable: string,
  options: SyncBoqGroupQuantitiesOptions,
): Promise<SyncBoqGroupQuantitiesResult> {
  const institutionId = options.institutionId.trim();
  const filterGroupId = options.groupId?.trim();
  const filterWo = options.workOrderNumber?.trim();
  const dryRun = Boolean(options.dryRun);

  const allBoqs = await queryAllByInstitution(docClient, boqTable, institutionId);

  // Step 1 — scope BOQs (by work order when provided)
  const scopedBoqs = filterWo
    ? allBoqs.filter((boq) => resolveBoqWorkOrder(boq) === filterWo)
    : allBoqs;

  // Step 2 — keep group BOQ lines and collect distinct group ids from them
  const groupBoqCandidates = scopedBoqs.filter((boq) => {
    if (!isGroupBoqRow(boq)) return false;
    return Boolean(resolveBoqGroupId(boq));
  });

  const discoveredGroupIds = [
    ...new Set(groupBoqCandidates.map((boq) => resolveBoqGroupId(boq)).filter(Boolean)),
  ];

  const targetGroupIds = filterGroupId
    ? discoveredGroupIds.filter((id) => id === filterGroupId)
    : discoveredGroupIds;

  const groupBoqs = filterGroupId
    ? groupBoqCandidates.filter((boq) => resolveBoqGroupId(boq) === filterGroupId)
    : groupBoqCandidates;

  const result: SyncBoqGroupQuantitiesResult = {
    institutionId,
    ...(filterWo ? { workOrderNumber: filterWo } : {}),
    dryRun,
    groupIdsFound: discoveredGroupIds,
    groupsLoaded: [],
    scanned: scopedBoqs.length,
    matched: 0,
    updated: 0,
    skipped: scopedBoqs.length - groupBoqs.length,
    errors: [],
    updates: [],
  };

  if (groupBoqs.length === 0) {
    return result;
  }

  // Step 3 — fetch inventory items for each collected group id
  const templateCache = new Map<string, GroupTemplateLine[]>();
  const boqLinesByGroup = new Map<string, string[]>();

  for (const boq of groupBoqs) {
    const gid = resolveBoqGroupId(boq);
    const bid = resolveBoqId(boq);
    if (!gid || !bid) continue;
    const list = boqLinesByGroup.get(gid) ?? [];
    list.push(bid);
    boqLinesByGroup.set(gid, list);
  }

  await Promise.all(
    targetGroupIds.map(async (groupId) => {
      const template = await loadGroupTemplateLines(docClient, itemsTable, institutionId, groupId);
      templateCache.set(groupId, template);
      result.groupsLoaded.push({
        groupId,
        perUnitItems: template,
        boqLines: boqLinesByGroup.get(groupId) ?? [],
      });
    }),
  );

  // Step 4 — for each group BOQ line: scale item qtys and write to BOQ table
  for (const boq of groupBoqs) {
    const groupId = resolveBoqGroupId(boq);
    const boqId = resolveBoqId(boq);

    if (!boqId) {
      result.errors.push({ boq_id: '(unknown)', reason: 'Missing boq_id' });
      continue;
    }

    const groupMultiplier = resolveBoqGroupMultiplier(boq);
    if (groupMultiplier <= 0) {
      result.errors.push({ boq_id: boqId, reason: 'BOQ group quantity (qty) must be > 0' });
      continue;
    }

    const template = templateCache.get(groupId) ?? [];
    if (template.length === 0) {
      result.errors.push({
        boq_id: boqId,
        reason: `No inventory items found for group ${groupId}`,
      });
      continue;
    }

    result.matched += 1;

    const scaledDetails = scaleGroupDetails(template, groupMultiplier);
    const rate = toNonNegativeNumber(boq.rate);
    const amount = rate > 0 ? roundScaledQty(groupMultiplier * rate) : undefined;

    result.updates.push({
      boq_id: boqId,
      groupId,
      groupMultiplier,
      itemCount: scaledDetails.length,
      groupItemDetails: scaledDetails,
      group_item_details: scaledDetails,
      ...(amount !== undefined ? { amount } : {}),
    });

    if (dryRun) continue;

    await applyBoqGroupUpdate(
      docClient,
      boqTable,
      institutionId,
      boqId,
      groupId,
      scaledDetails,
      amount,
    );

    result.updated += 1;
  }

  return result;
}

export function resolveBoqGroupSyncTables(isProd: boolean): { boqTable: string; itemsTable: string } | null {
  const boqTable = isProd ? process.env.BOQ_ITEMS_TABLE : process.env.BETA_BOQ_ITEMS_TABLE;
  const itemsTable = isProd ? process.env.ITEMS_TABLE : process.env.BETA_ITEMS_TABLE;
  if (!boqTable || !itemsTable) return null;
  return { boqTable, itemsTable };
}
