import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
    BatchGetCommand,
    PutCommand,
    TransactWriteCommand,
    TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { randomUUID } from 'crypto';
import { handleApiError } from '../../../shared/api-errors';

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
    const raw =
        data.operationLocation
        ?? data.warehouse_location
        ?? data.warehouseLocation;
    const s = typeof raw === 'string' ? raw.trim() : '';
    return s || undefined;
}

function resolveStoreIdFromPayload(data: Record<string, unknown>): string | undefined {
    const raw = data.storeId ?? data.store_id ?? data.store ?? data.vendor ?? data.vendorId;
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

function adjustLocations(
    locations: unknown,
    warehouseId: string,
    decrement: number,
): unknown[] | undefined {
    if (!Array.isArray(locations)) return undefined;
    const wid = String(warehouseId).trim();
    return locations.map((loc) => {
        if (!loc || typeof loc !== 'object') return loc;
        const o = loc as Record<string, unknown>;
        const id = String(o.warehouseId ?? o.location ?? o.warehouse ?? '').trim();
        if (id && id === wid) {
            const q = Number(o.qty ?? 0) || 0;
            return { ...o, qty: Math.max(0, q - decrement) };
        }
        return loc;
    });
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
} {
    const { item, institutionId, itemId, warehouseId, storeId, qty, now } = params;
    const warehouseField = resolveWarehouseStockField(warehouseId);
    const otherField: 'bhubaneshwar' | 'bhwanipatna' =
        warehouseField === 'bhubaneshwar' ? 'bhwanipatna' : 'bhubaneshwar';

    const wfValue = item[warehouseField];
    let currentWf: number;
    let mode: 'nested' | 'flat' = 'flat';

    if (storeId && wfValue !== null && typeof wfValue === 'object') {
        mode = 'nested';
        currentWf = Number((wfValue as Record<string, unknown>)[storeId] ?? 0) || 0;
    } else {
        mode = 'flat';
        currentWf = Number(wfValue ?? 0) || 0;
    }

    if (currentWf < qty) {
        throw new Error(
            `INSUFFICIENT_STOCK:${itemId}:${qty}:${currentWf}:${warehouseField}`,
        );
    }

    const nextWf = currentWf - qty;

    function getSum(val: unknown): number {
        if (val !== null && typeof val === 'object') {
            return Object.values(val).reduce((acc, v) => acc + (Number(v) || 0), 0) as number;
        }
        return Number(val ?? 0) || 0;
    }

    const currentWfSum = getSum(item[warehouseField]);
    const otherSum = getSum(item[otherField]);
    const nextWfSum = currentWfSum - currentWf + nextWf;
    const newTotal = nextWfSum + otherSum;

    const newLocations = adjustLocations(item.locations, warehouseId, qty);

    const ean: Record<string, string> = {
        '#updated_at': 'updated_at',
        '#item_qty': 'item_qty',
        '#qty': 'qty',
    };
    const eav: Record<string, unknown> = {
        ':now': now,
        ':iq': newTotal,
        ':q': newTotal,
    };

    let updateExpr = 'SET #updated_at = :now, #item_qty = :iq, #qty = :q';
    let conditionExpression = '';

    if (mode === 'nested') {
        ean['#wf'] = warehouseField;
        ean['#sid'] = storeId!;
        eav[':wf'] = nextWf;
        eav[':oldWf'] = currentWf;
        updateExpr += ', #wf.#sid = :wf';
        conditionExpression = '#wf.#sid = :oldWf';
    } else {
        ean['#wf'] = warehouseField;
        eav[':wf'] = nextWf;
        eav[':oldWf'] = currentWf;
        updateExpr += ', #wf = :wf';
        conditionExpression = '#wf = :oldWf';
    }

    if (newLocations !== undefined) {
        ean['#locs'] = 'locations';
        eav[':locs'] = newLocations;
        updateExpr += ', #locs = :locs';
    }

    return {
        transactItem: {
            Update: {
                TableName: ITEMS_TABLE!,
                Key: { institutionId, item_id: itemId },
                UpdateExpression: updateExpr,
                ExpressionAttributeNames: ean,
                ExpressionAttributeValues: eav,
                ConditionExpression: conditionExpression,
            },
        },
        newTotalQty: newTotal,
    };
}

/** Human-readable warehouse name for action `details` (optional body overrides). */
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
}): Promise<void> {
    const { data, institutionId, warehouseId, issue_id, now, newTotalQtyByItemId } = params;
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
            const rowStoreId = m.storeId ?? m.store_id ?? m.store;
            const finalStoreId = rowStoreId ?? params.storeId;
            const action_id = `${Date.now()}`;

            const action: Record<string, unknown> = {
                institutionId,
                action_id,
                action_type: 'issue_item',
                itemId,
                action_status: 'Completed',
                details: `Item issued from ${labelOverride} for challan ${challanNo}`,
                work_order_id: workOrderNumber,
                adjQty: qtyIssued,
                adjFlow: 'outward',
                operationLocation: warehouseId,
                ...(finalStoreId !== undefined ? { storeId: finalStoreId } : {}),
                action_details: {
                    item_id: itemId,
                    work_order_number: workOrderNumber,
                    challan_no: challanNo,
                    qty_issued: qtyIssued,
                    rate: m.rate,
                    amount: m.amount,
                    site_name: m.site_name,
                    warehouseId,
                    warehouse_location: warehouseId,
                    operationLocation: warehouseId,
                    ...(siteName ? { site_name: siteName, requesting_location: siteName, issued_location: siteName } : {}),
                    ...(finalStoreId !== undefined ? { storeId: finalStoreId } : {}),
                    new_total_qty: newTotalQty,
                    adjQty: qtyIssued,
                },
                created_at: now,
                updated_at: new Date().toISOString(),
            };

            if (actionBy !== undefined && actionBy !== null && String(actionBy).trim() !== '') {
                action.actionBy = String(actionBy).trim();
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

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    try {
        if (!event.body) {
            return {
                statusCode: 400,
                headers: HEADERS,
                body: JSON.stringify({ error: 'Request body is required' }),
            };
        }

        const data = JSON.parse(event.body) as Record<string, unknown>;
        if (!data.institutionId) {
            return {
                statusCode: 400,
                headers: HEADERS,
                body: JSON.stringify({ error: 'institutionId is required' }),
            };
        }

        const institutionId = String(data.institutionId).trim();
        const issue_id = String(
            data.issue_id
            ?? data.challan_id
            ?? data.challanId
            ?? data.challanNo
            ?? `ISS-${randomUUID()}`,
        );
        const now = new Date().toISOString();
        const statusRaw = String(data.status ?? 'pending').trim().toLowerCase();
        const isDraft = statusRaw === 'draft' || data.is_draft === true || data.isDraft === true;
        const item = {
            ...data,
            institutionId,
            issue_id,
            challan_id: String(data.challan_id ?? data.challanId ?? data.challanNo ?? issue_id),
            status: isDraft ? 'draft' : (data.status ?? 'pending'),
            is_draft: isDraft,
            created_at: data.created_at ?? now,
            updated_at: now,
        };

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

        const storeId = resolveStoreIdFromPayload(data);

        console.log("WarehouseId: ", warehouseId);
        console.log("StoreId: ", storeId);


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

        console.log("Items: ", existing);
        



        const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
            {
                Put: {
                    TableName: ISSUE_TABLE!,
                    Item: item,
                },
            },
        ];

        const newTotalQtyByItemId = new Map<string, number>();

        try {
            console.log("Aggregated: ", aggregated);

            for (const { item_id: iid, qty } of aggregated) {
                const row = existing.get(iid)!;
                const built = buildItemStockUpdate({
                    item: row,
                    institutionId,
                    itemId: iid,
                    warehouseId,
                    storeId,
                    qty,
                    now,
                });
                transactItems.push(built.transactItem);
                newTotalQtyByItemId.set(iid, built.newTotalQty);
            }
           
        } catch (e) {
            console.log("Error: ", e);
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

        try {
            await putIssueItemActions({
                data,
                institutionId,
                warehouseId,
                storeId,
                issue_id,
                now,
                newTotalQtyByItemId,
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
