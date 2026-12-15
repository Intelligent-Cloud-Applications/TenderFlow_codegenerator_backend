import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  TransactWriteCommand,
  BatchGetCommand,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { applyClusterLink } from '../../cluster-link';
import { handleApiError } from '../../../shared/api-errors';
import { syncRecordCounter } from '../../../shared/work-order-counters';
import {
  buildUpdateExpressionParts,
  prepareUpdatePayload,
} from '../../../shared/field-schema';
import { buildStoreStockDeltaUpdate } from '../../store-stock-mutation';
import { putReturnItemActions } from './create';
import { returnLedgerRows, returnStockApplied } from './shared';
import { resolveStoreIdForInstitution } from '../../store-resolution';
import { callerRole, isSuperAdminRole } from '../../issue-type';
import { randomUUID } from 'crypto';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_RETURN_TABLE
  : process.env.BETA_STOCK_RETURN_TABLE;

const ITEMS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

const ACTIONS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

const EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Header fields a return edit may change. */
const EDITABLE_RETURN_FIELDS = [
  'return_date', 'returned_from', 'site_name', 'cluster_name', 'department_name', 'division',
  'group_name', 'group_work_order_no', 'vehicle_no', 'driver_name', 'supervisor_name', 'scheme_name',
  'block_name', 'way_bill_no', 'received_by', 'received_date', 'return_reason', 'reference_challan',
] as const;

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

function aggregateReturnQuantities(materials: unknown): { item_id: string; qty: number }[] {
  if (!Array.isArray(materials)) return [];
  const byId = new Map<string, number>();
  for (const row of materials) {
    if (!row || typeof row !== 'object') continue;
    const m = row as Record<string, unknown>;
    const itemId = String(m.item_id ?? m.itemId ?? '').trim();
    if (!itemId) continue;
    const qtyRaw = m.qty_returned ?? m.qtyReturned ?? m.qty;
    const qty = typeof qtyRaw === 'number' ? qtyRaw : Number(qtyRaw);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    byId.set(itemId, (byId.get(itemId) ?? 0) + qty);
  }
  return [...byId.entries()].map(([item_id, qty]) => ({ item_id, qty }));
}

async function batchGetItems(
  institutionId: string,
  itemIds: string[],
): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < itemIds.length; i += 100) {
    const chunk = itemIds.slice(i, i + 100);
    const res = await docClient.send(
      new BatchGetCommand({
        RequestItems: {
          [ITEMS_TABLE!]: {
            Keys: chunk.map((item_id) => ({ institutionId, item_id })),
          },
        },
      }),
    );
    for (const row of res.Responses?.[ITEMS_TABLE!] ?? []) {
      out.set(String(row.item_id), row as Record<string, unknown>);
    }
  }
  return out;
}

/** Edit the returned quantities of a saved return (within 24 hours, Super Admin any time) and move stock by the difference. */
async function editReturnQuantities(
  event: APIGatewayProxyEvent,
  institutionId: string,
  returnId: string,
  existing: Record<string, unknown>,
  parsedBody: Record<string, unknown>,
): Promise<APIGatewayProxyResult> {
  const respond = (statusCode: number, body: unknown): APIGatewayProxyResult => ({
    statusCode,
    headers: HEADERS,
    body: JSON.stringify(body),
  });

  if (!isSuperAdminRole(callerRole(event as never))) {
    const createdMs = Date.parse(String(existing.created_at ?? ''));
    if (!Number.isFinite(createdMs) || Date.now() - createdMs > EDIT_WINDOW_MS) {
      return respond(403, { error: 'A return can be edited only within 24 hours of creation (Super Admin can always edit).' });
    }
  }
  const status = String(existing.status ?? '').trim().toLowerCase();
  if (status === 'cancelled' || status === 'canceled' || status === 'draft') {
    return respond(400, { error: 'Only a saved return can be edited.' });
  }

  const wanted = new Map<string, number>();
  const conditions = new Map<string, string>();
  // edit_items replaces the whole item list (items can be added or removed); edit_quantities only changes quantities.
  const replaceAll = Array.isArray(parsedBody.edit_items);
  const incomingRows = (replaceAll ? parsedBody.edit_items : parsedBody.edit_quantities) as unknown[];
  const desiredRows: Record<string, unknown>[] = [];
  for (const raw of incomingRows) {
    const row = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const itemId = String(row.item_id ?? '').trim();
    const qty = Number(row.qty);
    if (!itemId || !Number.isFinite(qty) || qty <= 0) {
      return respond(400, { error: 'Every item needs a quantity above 0.' });
    }
    if (wanted.has(itemId)) return respond(400, { error: 'An item is listed twice. Combine the quantities.' });
    wanted.set(itemId, qty);
    desiredRows.push(row);
    if (typeof row.condition === 'string') conditions.set(itemId, row.condition);
  }
  if (replaceAll && desiredRows.length === 0) return respond(400, { error: 'A return needs at least one item.' });

  const oldMaterials = Array.isArray(existing.materials) ? (existing.materials as Record<string, unknown>[]) : [];
  const oldQty = new Map<string, number>();
  for (const { item_id, qty } of aggregateReturnQuantities(oldMaterials)) oldQty.set(item_id, qty);

  // Where an item appears more than once, the edited quantity goes on its first row and the rest are zeroed out.
  const seen = new Set<string>();
  const addedMaterials: Record<string, unknown>[] = [];
  const keptMaterials = oldMaterials.map((m) => {
    const itemId = String(m.item_id ?? m.itemId ?? '').trim();
    if (!wanted.has(itemId)) return m;
    const first = !seen.has(itemId);
    seen.add(itemId);
    if (!first) return null;
    const qty = wanted.get(itemId)!;
    const rate = Number(m.rate ?? 0) || 0;
    return { ...m, ...(conditions.has(itemId) ? { condition: conditions.get(itemId) } : {}), qty_returned: qty, ...(m.qtyReturned !== undefined ? { qtyReturned: qty } : {}), amount: Math.round(qty * rate * 100) / 100 };
  }).filter(Boolean) as Record<string, unknown>[];

  let newMaterials = keptMaterials;
  if (replaceAll) {
    // Same order as the edited list; items missing from it are removed, new ones are added.
    const byId = new Map<string, Record<string, unknown>>();
    for (const m of keptMaterials) {
      const id = String(m.item_id ?? m.itemId ?? '').trim();
      if (!byId.has(id)) byId.set(id, m);
    }
    newMaterials = desiredRows.map((row) => {
      const itemId = String(row.item_id).trim();
      const found = byId.get(itemId);
      if (found) return found;
      const qty = Number(row.qty);
      const rate = Number(row.rate ?? 0) || 0;
      const fresh: Record<string, unknown> = {
        item_id: itemId,
        item_code: String(row.item_code ?? itemId),
        item_name: String(row.item_name ?? ''),
        unit: String(row.unit ?? ''),
        qty_returned: qty,
        reason: String(row.reason ?? existing.return_reason ?? ''),
        condition: String(row.condition ?? 'Good'),
        rate,
        amount: Math.round(qty * rate * 100) / 100,
      };
      addedMaterials.push(fresh);
      return fresh;
    });
  }

  const deltaIds = new Set<string>([...wanted.keys(), ...(replaceAll ? oldQty.keys() : [])]);
  const deltas = [...deltaIds]
    .map((itemId) => {
      const after = wanted.get(itemId) ?? 0;
      return { itemId, before: oldQty.get(itemId) ?? 0, after, delta: after - (oldQty.get(itemId) ?? 0) };
    })
    .filter((d) => d.delta !== 0);

  // Header fields the user changed.
  const fieldChanges: Record<string, string> = {};
  const incoming = (parsedBody.edit_fields && typeof parsedBody.edit_fields === 'object'
    ? parsedBody.edit_fields : {}) as Record<string, unknown>;
  for (const key of EDITABLE_RETURN_FIELDS) {
    if (typeof incoming[key] !== 'string') continue;
    const value = (incoming[key] as string).trim();
    if (value !== String(existing[key] ?? '').trim()) fieldChanges[key] = value;
  }
  const conditionsChanged = oldMaterials.some((m) => {
    const id = String(m.item_id ?? m.itemId ?? '').trim();
    return conditions.has(id) && conditions.get(id) !== String(m.condition ?? 'Good');
  });

  // Nothing changed: no stock movement, no ledger or audit rows.
  const remarksChanged = typeof parsedBody.remarks === 'string'
    && parsedBody.remarks !== String(existing.general_remarks ?? existing.remarks ?? '');
  if (deltas.length === 0 && !remarksChanged && !conditionsChanged && Object.keys(fieldChanges).length === 0) {
    return respond(200, existing);
  }

  const now = new Date().toISOString();
  const editedBy = String(parsedBody.action_by ?? parsedBody.edited_by ?? callerRole(event as never)).trim();
  const next: Record<string, unknown> = {
    ...existing,
    ...fieldChanges,
    materials: newMaterials,
    stock_applied: returnStockApplied(existing),
    ...(typeof parsedBody.remarks === 'string' ? { remarks: parsedBody.remarks, general_remarks: parsedBody.remarks } : {}),
    edited: true,
    edited_at: now,
    edited_by: editedBy,
    updated_at: now,
  };

  const warehouseId = String(existing.operation_location ?? existing.warehouse_location ?? '').trim();
  const storeId = (await resolveStoreIdForInstitution(institutionId, existing))
    ?? (String(existing.store_id ?? existing.storeId ?? '').trim() || undefined);
  const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
    { Put: { TableName: TABLE_NAME!, Item: next } },
  ];

  if (deltas.length > 0 && returnStockApplied(existing)) {
    if (!warehouseId) return respond(400, { error: 'This return has no warehouse, so stock cannot be adjusted.' });
    const items = await batchGetItems(institutionId, deltas.map((d) => d.itemId));
    try {
      for (const d of deltas) {
        const row = items.get(d.itemId);
        if (!row) return respond(400, { error: `Inventory item not found: ${d.itemId}` });
        transactItems.push(buildStoreStockDeltaUpdate({
          item: row,
          institutionId,
          itemId: d.itemId,
          warehouseField: resolveWarehouseStockField(warehouseId),
          storeId,
          delta: d.delta,
          now,
          itemsTable: ITEMS_TABLE!,
        }).transactItem);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.startsWith('INSUFFICIENT_STOCK:')) {
        const parts = msg.split(':');
        return respond(409, {
          error: `Not enough stock to reduce this return (${parts[3] || 0} available, ${parts[2] || 0} needed).`,
          code: 'INSUFFICIENT_STOCK',
          item_id: parts[1],
        });
      }
      throw e;
    }
  }

  await docClient.send(new TransactWriteCommand({ TransactItems: transactItems }));

  if (ACTIONS_TABLE && deltas.length > 0) {
    try {
      // Keep the inward rows of this return in step with the new quantities.
      const ledger = await returnLedgerRows(institutionId, returnId);
      const rows = ledger.filter((row) => row.action_type === 'return_item');
      // The header lists the same materials; the passbook hides it only while the quantities match.
      for (const head of ledger.filter((row) => row.action_type === 'create_Reconciliation')) {
        await docClient.send(new UpdateCommand({
          TableName: ACTIONS_TABLE,
          Key: { institutionId, action_id: head.action_id as string },
          UpdateExpression: 'SET action_details.materials = :m, updated_at = :u',
          ExpressionAttributeValues: { ':m': newMaterials, ':u': now },
        }));
      }
      const done = new Set<string>();
      if (addedMaterials.length > 0 && warehouseId) {
        await putReturnItemActions({
          data: { ...next, materials: addedMaterials },
          institutionId,
          warehouseId,
          storeId,
          return_id: returnId,
          now,
          newTotalQtyByItemId: new Map(),
          newStoreQtyByItemId: new Map(),
        });
      }
      for (const row of rows) {
        const itemId = String(row.item_id ?? '').trim();
        const d = deltas.find((x) => x.itemId === itemId);
        if (!d) continue;
        const qty = done.has(itemId) ? 0 : d.after;
        done.add(itemId);
        await docClient.send(new UpdateCommand({
          TableName: ACTIONS_TABLE,
          Key: { institutionId, action_id: row.action_id as string },
          UpdateExpression: 'SET adjusted_qty = :q, action_details.qty_returned = :q, action_details.adjusted_qty = :q, updated_at = :u',
          ExpressionAttributeValues: { ':q': qty, ':u': now },
        }));
      }
    } catch (ledgerErr) {
      console.error('[returns/update] ledger sync failed after edit', ledgerErr);
    }
  }

  if (ACTIONS_TABLE) {
    try {
      await docClient.send(new PutCommand({
        TableName: ACTIONS_TABLE,
        Item: {
          institutionId,
          action_id: `AUD-${Date.now()}-${randomUUID().slice(0, 8)}`,
          action_type: 'stock_audit',
          source_type: 'return',
          source_id: returnId,
          action_status: 'Completed',
          action_by: editedBy || 'unknown',
          adj_flow: 'none',
          adjusted_qty: 0,
          details: `Edited return ${returnId}: ${deltas.map((d) => `${d.itemId} ${d.before} -> ${d.after}`).join(', ') || 'no quantity change'}${Object.keys(fieldChanges).length ? ` (fields: ${Object.keys(fieldChanges).join(', ')})` : ''}`,
          created_at: now,
          updated_at: now,
          action_details: { audit_event: 'edited', source_ref: returnId, source_action_type: 'return', changes: deltas, performed_by: editedBy || 'unknown', performed_at: now },
        },
      }));
    } catch (auditErr) {
      console.error('[returns/update] audit write failed after edit', auditErr);
    }
  }

  return respond(200, next);
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const returnIdRaw = event.pathParameters?.returnId;
    const returnId = returnIdRaw
      ? (() => {
          try {
            return decodeURIComponent(String(returnIdRaw).trim());
          } catch {
            return String(returnIdRaw).trim();
          }
        })()
      : undefined;

    if (!institutionId || !returnId || !event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId, returnId and body are required' }),
      };
    }

    const parsedBody = JSON.parse(event.body) as Record<string, unknown>;
    const existingRes = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME!,
        Key: { institutionId, return_id: returnId },
      }),
    );
    const existing = (existingRes.Item ?? {}) as Record<string, unknown>;
    if (!existingRes.Item) {
      return {
        statusCode: 404,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Return record not found' }),
      };
    }

    if (Array.isArray(parsedBody.edit_quantities) || Array.isArray(parsedBody.edit_items)) {
      return await editReturnQuantities(event, institutionId, returnId, existing, parsedBody);
    }

    const updateData = prepareUpdatePayload(parsedBody);
    if ('cluster_id' in updateData) {
      const linked: Record<string, unknown> = { work_order_number: existing.work_order_number, ...updateData };
      const link = await applyClusterLink(institutionId, linked);
      if (!link.ok) {
        return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: link.error }) };
      }
      updateData.cluster_id = linked.cluster_id ?? '';
      updateData.cluster_name = linked.cluster_name ?? '';
    }
    const oldStatus = String(existing.status ?? '').trim().toLowerCase();
    const newStatus = String(updateData.status ?? existing.status ?? '').trim().toLowerCase();
    const wasDraft = oldStatus === 'draft';
    const isFinal = newStatus !== 'draft' && newStatus !== '';
    const stockAlreadyApplied = returnStockApplied(existing);
    const shouldApplyStock = !stockAlreadyApplied && (
      (wasDraft && isFinal)
      || parsedBody.apply_stock === true
      || parsedBody.applyStock === true
    );

    const mergedRecord: Record<string, unknown> = {
      ...existing,
      ...updateData,
      institutionId,
      return_id: returnId,
    };

    if (shouldApplyStock) {
      const aggregated = aggregateReturnQuantities(mergedRecord.materials);
      if (aggregated.length > 0) {
        const warehouseId = String(
          mergedRecord.operation_location
          ?? mergedRecord.warehouse_location
          ?? mergedRecord.warehouseLocation
          ?? '',
        ).trim();
        if (!warehouseId) {
          return {
            statusCode: 400,
            headers: HEADERS,
            body: JSON.stringify({
              error: 'operationLocation or warehouse_location is required when finalizing a return',
            }),
          };
        }

        const storeIdRaw = await resolveStoreIdForInstitution(institutionId, mergedRecord)
          ?? String(mergedRecord.store_id ?? mergedRecord.storeId ?? '').trim();
        const storeId = storeIdRaw || undefined;
        const itemIds = aggregated.map((a) => a.item_id);
        const items = await batchGetItems(institutionId, itemIds);
        for (const id of itemIds) {
          if (!items.has(id)) {
            return {
              statusCode: 400,
              headers: HEADERS,
              body: JSON.stringify({ error: `Inventory item not found: ${id}` }),
            };
          }
        }

        const now = new Date().toISOString();
        const warehouseField = resolveWarehouseStockField(warehouseId);
        const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
          {
            Put: {
              TableName: TABLE_NAME!,
              Item: {
                ...mergedRecord,
                stock_applied: true,
                is_draft: false,
                updated_at: now,
              },
            },
          },
        ];

        for (const { item_id: iid, qty } of aggregated) {
          const row = items.get(iid)!;
          const built = buildStoreStockDeltaUpdate({
            item: row,
            institutionId,
            itemId: iid,
            warehouseField,
            storeId,
            delta: qty,
            now,
            itemsTable: ITEMS_TABLE!,
          });
          transactItems.push(built.transactItem);
        }

        await docClient.send(new TransactWriteCommand({ TransactItems: transactItems }));
        await syncRecordCounter(docClient, institutionId, 'return', existing, { ...mergedRecord, is_draft: false });

        try {
          await putReturnItemActions({
            data: mergedRecord,
            institutionId,
            warehouseId,
            storeId,
            return_id: returnId,
            now,
            newTotalQtyByItemId: new Map(),
            newStoreQtyByItemId: new Map(),
          });
        } catch (actionErr) {
          console.error('[returns/update] return_item action writes failed after successful return', actionErr);
        }

        return {
          statusCode: 200,
          headers: HEADERS,
          body: JSON.stringify({
            ...mergedRecord,
            stock_applied: true,
            is_draft: false,
            updated_at: now,
          }),
        };
      }
    }

    const { updateExpressions, expressionAttributeNames, expressionAttributeValues } =
      buildUpdateExpressionParts(updateData);

    if (updateExpressions.length === 0) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'No valid fields to update' }),
      };
    }

    updateExpressions.push('#updated_at = :updated_at');
    expressionAttributeNames['#updated_at'] = 'updated_at';
    expressionAttributeValues[':updated_at'] = new Date().toISOString();

    const result = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME!,
        Key: { institutionId, return_id: returnId },
        UpdateExpression: `SET ${updateExpressions.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      }),
    );

    await syncRecordCounter(docClient, institutionId, 'return', existing, result.Attributes);

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify(result.Attributes),
    };
  } catch (error) {
    return handleApiError(error, event, 'returns/update');
  }
};
