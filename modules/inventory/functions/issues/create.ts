import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { withClusterStatusSync } from '../../cluster-status';
import {
    BatchGetCommand,
    PutCommand,
    QueryCommand,
    TransactWriteCommand,
    TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { applyClusterLink } from '../../cluster-link';
import { randomUUID } from 'crypto';
import { handleApiError } from '../../../shared/api-errors';
import { syncRecordCounter } from '../../../shared/work-order-counters';
import { coalesceToSnakeCase, pickCoalesced } from '../../../shared/field-schema';
import { parseYearFromDate, resolveDocumentNumber } from '../../../shared/document-number';
import { isTemporaryDraftDocumentNumber, resolveTemporaryDraftDocumentNumber } from '../../../shared/temp-draft-id';
import { buildStoreStockDeltaUpdate } from '../../store-stock-mutation';
import { resolveStockWarehouseId, resolveStoreIdForInstitution } from '../../store-resolution';
import { inferIssueType, validateIssueTypeFields } from '../../issue-type';

const docClient = inventoryDocClient;

const ISSUE_TABLE = process.env.STAGE === 'prod'
    ? process.env.STOCK_ISSUE_TABLE
    : process.env.BETA_STOCK_ISSUE_TABLE;

const ITEMS_TABLE = process.env.STAGE === 'prod'
    ? process.env.ITEMS_TABLE
    : process.env.BETA_ITEMS_TABLE;

const ACTIONS_TABLE = process.env.STAGE === 'prod'
    ? process.env.ACTIONS_TABLE
    : process.env.BETA_ACTIONS_TABLE;

/** DynamoDB transact limit is 100 operations (issue put + item updates). */
const MAX_TRANSACT_OPERATIONS = 100;
const BATCH_GET_KEYS = 100;

const HEADERS = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
};

async function queryAllIssuesForInstitution(institutionId: string): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let key: Record<string, unknown> | undefined;

    do {
        const page = await docClient.send(
            new QueryCommand({
                TableName: ISSUE_TABLE!,
                KeyConditionExpression: 'institutionId = :i',
                ExpressionAttributeValues: { ':i': institutionId },
                ExclusiveStartKey: key,
            }),
        );
        items.push(...((page.Items ?? []) as Record<string, unknown>[]));
        key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (key);

    return items;
}

/** Aligns with frontend `resolveWarehouseField` / warehouse codes (bhu1 → Bhubaneswar stock field). */
function resolveWarehouseStockField(warehouseId: string): 'bhubaneshwar' | 'bhwanipatna' {
    const n = String(warehouseId ?? '').trim().toLowerCase();
    if (
        n === 'bwp1'
        || n.includes('bwp')
        || n.includes('bhawan')
        || n.includes('bhwanipatna')
    ) {
        return 'bhwanipatna';
    }
    return 'bhubaneshwar';
}

function resolveWarehouseIdFromPayload(data: Record<string, unknown>): string | undefined {
    const raw = pickCoalesced(data, 'operation_location');
    const s = typeof raw === 'string' ? raw.trim() : '';
    return s || undefined;
}

function resolveStoreIdFromPayload(data: Record<string, unknown>): string | undefined {
    const raw = pickCoalesced(data, 'store_id');
    const s = typeof raw === 'string' ? raw.trim() : '';
    return s || undefined;
}

function aggregateIssueQuantities(
    materials: unknown,
): { item_id: string; qty: number }[] | { error: string } {
    if (!Array.isArray(materials)) return [];
    const byId = new Map<string, number>();
    for (const row of materials) {
        if (!row || typeof row !== 'object') continue;
        const m = row as Record<string, unknown>;
        const qtyRaw = m.qty_issued ?? m.qtyIssued;
        const qty = typeof qtyRaw === 'number' ? qtyRaw : Number(qtyRaw);
        if (!Number.isFinite(qty) || qty <= 0) continue;
        const itemId = String(m.item_id ?? m.itemId ?? '').trim();
        if (!itemId) {
            return { error: 'item_id is required for each material line with qty_issued > 0' };
        }
        byId.set(itemId, (byId.get(itemId) ?? 0) + qty);
    }
    return Array.from(byId.entries()).map(([item_id, qty]) => ({ item_id, qty }));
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
                    [table]: {
                        Keys: slice.map((item_id) => ({ institutionId, item_id })),
                    },
                },
            }),
        );
        const rows = res.Responses?.[table] ?? [];
        for (const row of rows) {
            const id = row.item_id as string | undefined;
            if (id) out.set(id, row as Record<string, unknown>);
        }
        const unprocessed = res.UnprocessedKeys?.[table]?.Keys;
        if (unprocessed?.length) {
            const res2 = await docClient.send(
                new BatchGetCommand({
                    RequestItems: {
                        [table]: { Keys: unprocessed as { institutionId: string; item_id: string }[] },
                    },
                }),
            );
            const rows2 = res2.Responses?.[table] ?? [];
            for (const row of rows2) {
                const id = row.item_id as string | undefined;
                if (id) out.set(id, row as Record<string, unknown>);
            }
        }
    }
    return out;
}

function buildItemStockUpdate(params: {
    item: Record<string, unknown>;
    institutionId: string;
    itemId: string;
    warehouseId: string;
    storeId?: string;
    qty: number;
    now: string;
}): {
    transactItem: NonNullable<TransactWriteCommandInput['TransactItems']>[number];
    newTotalQty: number;
    newStoreQty?: number;
} {
    const warehouseField = resolveWarehouseStockField(params.warehouseId);
    const built = buildStoreStockDeltaUpdate({
        item: params.item,
        institutionId: params.institutionId,
        itemId: params.itemId,
        warehouseField,
        storeId: params.storeId,
        delta: -params.qty,
        now: params.now,
        itemsTable: ITEMS_TABLE!,
    });

    return {
        transactItem: built.transactItem,
        newTotalQty: built.newTotalQty,
        newStoreQty: built.newStoreQty,
    };
}

function defaultWarehouseLabel(warehouseId: string): string {
    const n = String(warehouseId ?? '').trim().toLowerCase();
    if (n === 'bwp1' || n.includes('bwp')) return 'Bhawanipatna';
    if (n === 'bhu1') return 'Bhubaneswar';
    return String(warehouseId).trim() || 'warehouse';
}

async function putIssueItemActions(params: {
    data: Record<string, unknown>;
    institutionId: string;
    warehouseId: string;
    storeId?: string;
    issue_id: string;
    now: string;
    newTotalQtyByItemId: Map<string, number>;
    newStoreQtyByItemId: Map<string, number>;
}): Promise<void> {
    const { data, institutionId, warehouseId, issue_id, now, newTotalQtyByItemId, newStoreQtyByItemId } = params;
    const table = ACTIONS_TABLE;
    if (!table) {
        console.warn('[issues/create] ACTIONS_TABLE not configured; skipping issue_item actions');
        return;
    }

    const materials = data.materials;
    if (!Array.isArray(materials)) return;

    const labelOverride =
        (typeof data.warehouse_label === 'string' && data.warehouse_label.trim())
            ? data.warehouse_label.trim()
            : (typeof data.warehouseLabel === 'string' && data.warehouseLabel.trim())
                ? data.warehouseLabel.trim()
                : defaultWarehouseLabel(warehouseId);

    const challanNo = String(
        data.challan_id ?? data.challanId ?? issue_id,
    );
    const siteNameRaw =
        data.site_name ?? data.siteName ?? data.requesting_location ?? data.requestingLocation;
    const siteName = typeof siteNameRaw === 'string' ? siteNameRaw.trim() : '';
    const workOrderNumber = String(
        data.work_order_number ?? data.workOrderNumber ?? '',
    );
    const actionBy =
        data.actionBy ?? data.action_by ?? data.action_by_user;

    const lines: Record<string, unknown>[] = [];
    for (const row of materials) {
        if (!row || typeof row !== 'object') continue;
        const m = row as Record<string, unknown>;
        const qtyRaw = m.qty_issued ?? m.qtyIssued;
        const qtyIssued = typeof qtyRaw === 'number' ? qtyRaw : Number(qtyRaw);
        if (!Number.isFinite(qtyIssued) || qtyIssued <= 0) continue;
        const itemId = String(m.item_id ?? m.itemId ?? '').trim();
        if (!itemId) continue;
        lines.push(m);
    }

    if (lines.length === 0) return;

    await Promise.all(
        lines.map(async (m, idx) => {
            const itemId = String(m.item_id ?? m.itemId ?? '').trim();
            const qtyRaw = m.qty_issued ?? m.qtyIssued;
            const qtyIssued = typeof qtyRaw === 'number' ? qtyRaw : Number(qtyRaw);
            const newTotalQty = newTotalQtyByItemId.get(itemId) ?? 0;
            const newStoreQty = newStoreQtyByItemId.get(itemId);
            const rowStoreId = m.store_id ?? m.storeId ?? m.store;
            const finalStoreId = rowStoreId ?? params.storeId;
            const action_id = `${Date.now()}-${idx}-${randomUUID()}`;
            const balanceAfterIssue =
                finalStoreId !== undefined && newStoreQty !== undefined
                    ? newStoreQty
                    : newTotalQty;

            const action: Record<string, unknown> = {
                institutionId,
                action_id,
                action_type: 'issue_item',
                source_type: inferIssueType(data),
                source_id: issue_id,
                item_id: itemId,
                action_status: 'Completed',
                details: `Item issued from ${labelOverride} for challan ${challanNo}`,
                work_order_number: workOrderNumber,
                adjusted_qty: qtyIssued,
                adj_flow: 'outward',
                operation_location: warehouseId,
                ...(finalStoreId !== undefined ? { store_id: finalStoreId } : {}),
                action_details: {
                    item_id: itemId,
                    work_order_number: workOrderNumber,
                    challan_no: challanNo,
                    qty_issued: qtyIssued,
                    rate: m.rate,
                    amount: m.amount,
                    site_name: m.site_name,
                    operation_location: warehouseId,
                    issue_type: inferIssueType(data),
                    ...(siteName ? { site_name: siteName, requesting_location: siteName, issued_location: siteName } : {}),
                    ...(finalStoreId !== undefined ? { store_id: finalStoreId } : {}),
                    new_total_qty: balanceAfterIssue,
                    ...(newStoreQty !== undefined ? { store_new_total_qty: newStoreQty } : {}),
                    adjusted_qty: qtyIssued,
                },
                created_at: now,
                updated_at: new Date().toISOString(),
            };

            if (actionBy !== undefined && actionBy !== null && String(actionBy).trim() !== '') {
                action.action_by = String(actionBy).trim();
            }

            await docClient.send(
                new PutCommand({
                    TableName: table,
                    Item: action,
                }),
            );
        }),
    );
}

const mainHandler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    try {
        if (!event.body) {
            return {
                statusCode: 400,
                headers: HEADERS,
                body: JSON.stringify({ error: 'Request body is required' }),
            };
        }

        const data = coalesceToSnakeCase(JSON.parse(event.body) as Record<string, unknown>, { deep: true });
        if (!data.institutionId) {
            return {
                statusCode: 400,
                headers: HEADERS,
                body: JSON.stringify({ error: 'institutionId is required' }),
            };
        }

        const institutionId = String(data.institutionId).trim();
        const issueType = inferIssueType(data);
        data.issue_type = issueType;
        if (!String(data.purpose ?? "").trim()) {
            const purposeFallback = String(
                data.issue_purpose ?? data.Purpose ?? data.issuePurpose ?? "",
            ).trim();
            if (purposeFallback) data.purpose = purposeFallback;
        }
        const typeError = validateIssueTypeFields(data);
        if (typeError) {
            return {
                statusCode: 400,
                headers: HEADERS,
                body: JSON.stringify({ error: typeError }),
            };
        }
        const year = parseYearFromDate(String(data.issue_date ?? data.date ?? ''));
        const existingIssues = await queryAllIssuesForInstitution(institutionId);
        const statusRaw = String(data.status ?? 'pending').trim().toLowerCase();
        const isDraft = statusRaw === 'draft' || data.is_draft === true;
        const requestedIssueId = String(
            data.issue_id
            ?? data.challan_id
            ?? data.challan_no
            ?? '',
        ).trim();
        const issue_id = isDraft && requestedIssueId && !isTemporaryDraftDocumentNumber(requestedIssueId)
            ? requestedIssueId
            : isDraft
            ? resolveTemporaryDraftDocumentNumber(
                requestedIssueId,
                existingIssues,
                ['issue_id', 'challan_id', 'challan_no'],
            )
            : await resolveDocumentNumber({
                prefix: 'CHL',
                institutionId,
                requested: requestedIssueId,
                year,
                existing: existingIssues,
                idFields: ['issue_id', 'challan_id', 'challan_no'],
                dateFields: ['created_at', 'issue_date', 'date'],
            });
        const now = new Date().toISOString();
        const issueDate = String(data.issue_date ?? data.date ?? '').trim().slice(0, 10);
        const item = {
            ...data,
            ...(issueDate ? { date: issueDate, issue_date: issueDate } : {}),
            institutionId,
            issue_id,
            challan_id: issue_id,
            challan_no: issue_id,
            status: isDraft ? 'draft' : (data.status ?? 'pending'),
            is_draft: isDraft,
            created_at: data.created_at ?? now,
            updated_at: now,
        };
        // A create can overwrite a saved draft that reuses its number.
        const previousRecord = existingIssues.find((row) => String(row.issue_id ?? '') === issue_id);
        const link = await applyClusterLink(institutionId, item);
        if (!link.ok) {
            return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: link.error }) };
        }

        const aggregated = isDraft ? [] : aggregateIssueQuantities(data.materials);
        if ('error' in aggregated) {
            return {
                statusCode: 400,
                headers: HEADERS,
                body: JSON.stringify({ error: aggregated.error }),
            };
        }

        // Draft saves and zero-qty challans persist without deducting inventory.
        if (isDraft || aggregated.length === 0) {
            await docClient.send(
                new PutCommand({
                    TableName: ISSUE_TABLE!,
                    Item: item,
                }),
            );
            await syncRecordCounter(docClient, institutionId, 'challan', previousRecord, item);
            return {
                statusCode: 201,
                headers: HEADERS,
                body: JSON.stringify(item),
            };
        }

        const warehouseId = resolveWarehouseIdFromPayload(data);
        if (!warehouseId) {
            return {
                statusCode: 400,
                headers: HEADERS,
                body: JSON.stringify({
                    error:
                        'operationLocation or warehouse_location is required when materials include qty_issued',
                }),
            };
        }

        const storeId = await resolveStoreIdForInstitution(institutionId, data)
            ?? resolveStoreIdFromPayload(data);

        const stockWarehouseId = await resolveStockWarehouseId(institutionId, storeId, warehouseId);
        const itemIds = aggregated.map((a) => a.item_id);
        const existing = await batchGetItems(institutionId, itemIds);
        for (const id of itemIds) {
            if (!existing.has(id)) {
                return {
                    statusCode: 400,
                    headers: HEADERS,
                    body: JSON.stringify({ error: `Inventory item not found: ${id}` }),
                };
            }
        }

        const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
            {
                Put: {
                    TableName: ISSUE_TABLE!,
                    Item: item,
                },
            },
        ];

        const newTotalQtyByItemId = new Map<string, number>();
        const newStoreQtyByItemId = new Map<string, number>();

        try {
            for (const { item_id: iid, qty } of aggregated) {
                const row = existing.get(iid)!;
                const built = buildItemStockUpdate({
                    item: row,
                    institutionId,
                    itemId: iid,
                    warehouseId: stockWarehouseId,
                    storeId,
                    qty,
                    now,
                });
                transactItems.push(built.transactItem);
                newTotalQtyByItemId.set(iid, built.newTotalQty);
                if (built.newStoreQty !== undefined) {
                    newStoreQtyByItemId.set(iid, built.newStoreQty);
                }
            }
           
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            if (msg.startsWith('INSUFFICIENT_STOCK:')) {
                const parts = msg.split(':');
                const need = parts[2];
                const have = parts[3];
                const field = parts[4];
                return {
                    statusCode: 400,
                    headers: HEADERS,
                    body: JSON.stringify({
                        error: 'Insufficient stock at warehouse for one or more items',
                        item_id: parts[1],
                        qty_required: Number(need),
                        qty_available: Number(have),
                        warehouse_field: field,
                    }),
                };
            }
            throw e;
        }

        await docClient.send(
            new TransactWriteCommand({
                TransactItems: transactItems,
            }),
        );
        await syncRecordCounter(docClient, institutionId, 'challan', previousRecord, item);

        try {
            await putIssueItemActions({
                data,
                institutionId,
                warehouseId,
                storeId,
                issue_id,
                now,
                newTotalQtyByItemId,
                newStoreQtyByItemId,
            });
        } catch (actionErr) {
            console.error('[issues/create] issue_item action writes failed after successful issue', actionErr);
        }

        return {
            statusCode: 201,
            headers: HEADERS,
            body: JSON.stringify(item),
        };
    } catch (error) {
        if (error instanceof TransactionCanceledException) {
            return {
                statusCode: 409,
                headers: HEADERS,
                body: JSON.stringify({
                    error:
                        'Could not complete issue (transaction cancelled). Another update may have changed inventory; retry.',
                    detail: error.message,
                }),
            };
        }
        return handleApiError(error, event, 'issues/create');
    }
};

/** Cluster status follows requisitions and challans. */
export const main = withClusterStatusSync(mainHandler);
