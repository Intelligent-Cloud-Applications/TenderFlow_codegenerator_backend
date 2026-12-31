import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { withClusterStatusSync } from '../../cluster-status';
import {
  BatchGetCommand,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { randomUUID } from 'crypto';
import { inventoryDocClient } from '../../dynamo-client';
import { applyClusterLink } from '../../cluster-link';
import { handleApiError } from '../../../shared/api-errors';
import { syncRecordCounter } from '../../../shared/work-order-counters';
import { coalesceToSnakeCase, pickCoalesced } from '../../../shared/field-schema';
import { buildStoreStockDeltaUpdate } from '../../store-stock-mutation';
import { resolveStockWarehouseId, resolveStoreIdForInstitution } from '../../store-resolution';
import {
  callerRole,
  inferIssueType,
  isSuperAdminRole,
  validateIssueTypeFields,
} from '../../issue-type';
import { realignChallanLedgerRows } from './reverse';
import { resolveIssueKeys } from './params';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_ISSUE_TABLE
  : process.env.BETA_STOCK_ISSUE_TABLE;

const ITEMS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

const ACTIONS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

const BATCH_GET_KEYS = 100;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

function resolveWarehouseStockField(warehouseId: string): 'bhubaneshwar' | 'bhwanipatna' {
  const n = String(warehouseId ?? '').trim().toLowerCase();
  if (n === 'bwp1' || n.includes('bwp') || n.includes('bhawan') || n.includes('bhwanipatna')) {
    return 'bhwanipatna';
  }
  return 'bhubaneshwar';
}

function resolveWarehouseId(data: Record<string, unknown>): string {
  const raw = pickCoalesced(data, 'operation_location');
  return typeof raw === 'string' ? raw.trim() : '';
}

function resolveStoreIdFromPayload(data: Record<string, unknown>): string | undefined {
  const raw = pickCoalesced(data, 'store_id');
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s || undefined;
}

function aggregateIssueQuantities(materials: unknown): Map<string, number> {
  const byId = new Map<string, number>();
  if (!Array.isArray(materials)) return byId;
  for (const row of materials) {
    if (!row || typeof row !== 'object') continue;
    const m = row as Record<string, unknown>;
    const qtyRaw = m.qty_issued ?? m.qtyIssued ?? m.qty;
    const qty = typeof qtyRaw === 'number' ? qtyRaw : Number(qtyRaw);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const itemId = String(m.item_id ?? m.itemId ?? '').trim();
    if (!itemId) continue;
    byId.set(itemId, (byId.get(itemId) ?? 0) + qty);
  }
  return byId;
}

async function batchGetItems(
  institutionId: string,
  itemIds: string[],
): Promise<Map<string, Record<string, unknown>>> {
  const table = ITEMS_TABLE!;
  const out = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < itemIds.length; i += BATCH_GET_KEYS) {
    const slice = itemIds.slice(i, i + BATCH_GET_KEYS);
    const res = await docClient.send(
      new BatchGetCommand({
        RequestItems: {
          [table]: { Keys: slice.map((item_id) => ({ institutionId, item_id })) },
        },
      }),
    );
    for (const row of res.Responses?.[table] ?? []) {
      const id = row.item_id as string | undefined;
      if (id) out.set(id, row as Record<string, unknown>);
    }
  }
  return out;
}

const mainHandler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const { institutionId, issueId } = resolveIssueKeys(event);
    if (!institutionId || !issueId || !event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId, issueId and body are required' }),
      };
    }

    const updateData = coalesceToSnakeCase(JSON.parse(event.body) as Record<string, unknown>, { deep: true });
    const existingRes = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME!,
        Key: { institutionId, issue_id: issueId },
      }),
    );
    const existing = existingRes.Item as Record<string, unknown> | undefined;
    if (!existing) {
      return {
        statusCode: 404,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Issue challan not found' }),
      };
    }

    // Super Admin can always edit; everyone else only within 24 hours of creation.
    if (!isSuperAdminRole(callerRole(event))) {
      const createdMs = Date.parse(String(existing.created_at ?? ''));
      if (!Number.isFinite(createdMs) || Date.now() - createdMs > 24 * 60 * 60 * 1000) {
        return {
          statusCode: 403,
          headers: HEADERS,
          body: JSON.stringify({ error: 'An issue challan can be edited only within 24 hours of creation (Super Admin can always edit).' }),
        };
      }
    }

    const next = {
      ...existing,
      ...updateData,
      institutionId,
      issue_id: issueId,
    };
    next.issue_type = inferIssueType(next);
    const typeError = validateIssueTypeFields(next);
    if (typeError) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: typeError }) };
    }

    const link = await applyClusterLink(institutionId, next);
    if (!link.ok) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: link.error }) };
    }

    const now = new Date().toISOString();
    const editedBy = String(
      updateData.action_by ?? updateData.edited_by ?? updateData.user_name ?? callerRole(event),
    ).trim();
    next.edited = true;
    next.edited_at = now;
    next.edited_by = editedBy;
    next.updated_at = now;

    const oldQty = aggregateIssueQuantities(existing.materials);
    const newQty = Object.prototype.hasOwnProperty.call(updateData, 'materials')
      ? aggregateIssueQuantities(updateData.materials)
      : oldQty;
    const net = new Map<string, number>();
    for (const [itemId, qty] of oldQty) net.set(itemId, (net.get(itemId) ?? 0) - qty);
    for (const [itemId, qty] of newQty) net.set(itemId, (net.get(itemId) ?? 0) + qty);

    const warehouseId = resolveWarehouseId(next) || resolveWarehouseId(existing);
    const storeId = await resolveStoreIdForInstitution(institutionId, next)
      ?? resolveStoreIdFromPayload(next)
      ?? resolveStoreIdFromPayload(existing);

    const stockWarehouseId = await resolveStockWarehouseId(institutionId, storeId, warehouseId ?? '');
    const changedIds = [...net.entries()].filter(([, qty]) => qty !== 0).map(([id]) => id);
    const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [];

    if (changedIds.length > 0) {
      if (!warehouseId) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: 'operationLocation or warehouse_location is required when materials change.' }),
        };
      }
      const items = await batchGetItems(institutionId, changedIds);
      try {
        for (const itemId of changedIds) {
          const row = items.get(itemId);
          if (!row) {
            return {
              statusCode: 400,
              headers: HEADERS,
              body: JSON.stringify({ error: `Inventory item not found: ${itemId}` }),
            };
          }
          const deltaQty = net.get(itemId) ?? 0;
          const built = buildStoreStockDeltaUpdate({
            item: row,
            institutionId,
            itemId,
            warehouseField: resolveWarehouseStockField(stockWarehouseId),
            storeId,
            delta: -deltaQty,
            now,
            itemsTable: ITEMS_TABLE!,
          });
          transactItems.push(built.transactItem);
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.startsWith('INSUFFICIENT_STOCK:')) {
          const parts = msg.split(':');
          return {
            statusCode: 400,
            headers: HEADERS,
            body: JSON.stringify({
              error: 'Insufficient stock at warehouse for one or more items',
              item_id: parts[1],
              qty_required: Number(parts[2]),
              qty_available: Number(parts[3]),
              warehouse_field: parts[4],
            }),
          };
        }
        throw e;
      }
    }

    transactItems.unshift({
      Put: {
        TableName: TABLE_NAME!,
        Item: next,
      },
    });

    await docClient.send(new TransactWriteCommand({ TransactItems: transactItems }));
    await syncRecordCounter(docClient, institutionId, 'challan', existing, next);

    try {
      await realignChallanLedgerRows(institutionId, issueId, newQty, changedIds, next.materials);
    } catch (ledgerErr) {
      console.error('[issues/update] issue history not updated after edit', ledgerErr);
    }

    if (ACTIONS_TABLE) {
      try {
        await docClient.send(
          new PutCommand({
            TableName: ACTIONS_TABLE,
            Item: {
              institutionId,
              action_id: `${Date.now()}-${randomUUID()}`,
              action_type: 'issue_edit',
              source_type: next.issue_type,
              source_id: issueId,
              action_status: 'Completed',
              adj_flow: 'adjustment',
              details: `Issue challan ${issueId} edited`,
              action_by: editedBy,
              action_details: {
                old_values: existing,
                new_values: next,
                user: editedBy,
                time: now,
              },
              created_at: now,
              updated_at: now,
            },
          }),
        );
      } catch (auditErr) {
        console.error('[issues/update] audit write failed after successful edit', auditErr);
      }
    }

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify(next),
    };
  } catch (error) {
    if (error instanceof TransactionCanceledException) {
      return {
        statusCode: 409,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Stock update conflict. Retry the edit.' }),
      };
    }
    return handleApiError(error, event, 'issues/update');
  }
};

/** Cluster status follows requisitions and challans. */
export const main = withClusterStatusSync(mainHandler);
