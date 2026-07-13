import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  BatchGetCommand,
  PutCommand,
  TransactWriteCommand,
  TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { coalesceToSnakeCase, pickCoalesced } from '../../../shared/field-schema';
import { buildStoreStockDeltaUpdate } from '../../store-stock-mutation';
import { resolveStoreIdForInstitution } from '../../store-resolution';

const docClient = inventoryDocClient;

const ITEMS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

const ACTIONS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

const BATCH_GET_KEYS = 100;
/** Leave room under DynamoDB 100-op transact limit. */
const MAX_STOCK_UPDATES_PER_TRANSACT = 25;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

type PurchaseLineInput = {
  item_id: string;
  qty: number;
  rate: number;
  amount: number;
  remark: string;
  group_id?: string;
  group_name?: string;
  group_amount?: number;
};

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

function toFiniteNumber(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parsePurchaseLines(raw: unknown): PurchaseLineInput[] | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: 'items must be a non-empty array' };
  }

  const lines: PurchaseLineInput[] = [];
  for (const [index, row] of raw.entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      return { error: `items[${index}] must be an object` };
    }
    const rec = row as Record<string, unknown>;
    const item_id = String(rec.item_id ?? rec.itemId ?? '').trim();
    if (!item_id) {
      return { error: `items[${index}].item_id is required` };
    }
    const qty = toFiniteNumber(rec.qty ?? rec.quantity ?? rec.adjusted_qty, 0);
    if (qty <= 0) {
      return { error: `items[${index}].qty must be greater than 0` };
    }
    const rate = Math.max(0, toFiniteNumber(rec.rate, 0));
    const amountRaw = toFiniteNumber(rec.amount, Number.NaN);
    const amount = Number.isFinite(amountRaw) && amountRaw >= 0 ? amountRaw : qty * rate;
    const group_id = String(rec.group_id ?? rec.groupId ?? '').trim() || undefined;
    const group_name = String(rec.group_name ?? rec.groupName ?? '').trim() || undefined;
    const groupAmountRaw = toFiniteNumber(rec.group_amount ?? rec.groupAmount, Number.NaN);
    const group_amount =
      group_id && Number.isFinite(groupAmountRaw) && groupAmountRaw > 0
        ? groupAmountRaw
        : undefined;

    lines.push({
      item_id,
      qty,
      rate,
      amount,
      remark: String(rec.remark ?? rec.remarks ?? '').trim(),
      group_id,
      group_name,
      group_amount,
    });
  }

  return lines;
}

async function batchGetItems(
  institutionId: string,
  itemIds: string[],
): Promise<Map<string, Record<string, unknown>>> {
  const table = ITEMS_TABLE!;
  const out = new Map<string, Record<string, unknown>>();
  const unique = Array.from(new Set(itemIds.map((id) => id.trim()).filter(Boolean)));

  for (let i = 0; i < unique.length; i += BATCH_GET_KEYS) {
    const slice = unique.slice(i, i + BATCH_GET_KEYS);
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
      const id = String(row.item_id ?? '').trim();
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
      for (const row of res2.Responses?.[table] ?? []) {
        const id = String(row.item_id ?? '').trim();
        if (id) out.set(id, row as Record<string, unknown>);
      }
    }
  }

  return out;
}

async function runStockUpdateBatches(
  updates: NonNullable<TransactWriteCommandInput['TransactItems']>,
): Promise<void> {
  for (let i = 0; i < updates.length; i += MAX_STOCK_UPDATES_PER_TRANSACT) {
    const slice = updates.slice(i, i + MAX_STOCK_UPDATES_PER_TRANSACT);
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: slice,
      }),
    );
  }
}

/**
 * POST /purchase-entries
 *
 * Single endpoint for stock purchase entry:
 * - creates purchase_entry action rows for each line (including group members)
 * - applies inward stock updates for every item_id (looked up from DynamoDB)
 */
export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }
    if (!ITEMS_TABLE || !ACTIONS_TABLE) {
      return {
        statusCode: 500,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Required DynamoDB table environment variables are not configured' }),
      };
    }

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const data = coalesceToSnakeCase(parsed, { deep: true });
    const institutionId = String(data.institutionId ?? '').trim();
    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    const linesResult = parsePurchaseLines(data.items ?? data.materials);
    if ('error' in linesResult) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: linesResult.error }),
      };
    }
    const lines = linesResult;

    const storeId =
      (await resolveStoreIdForInstitution(institutionId, data))
      || String(pickCoalesced(data, 'store_id') ?? '').trim();
    if (!storeId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Please select a store' }),
      };
    }

    const warehouseId = String(
      pickCoalesced(data, 'operation_location')
      ?? data.warehouse_id
      ?? data.warehouseId
      ?? '',
    ).trim() || 'bwp1';
    const storeName = String(data.store_name ?? data.storeName ?? storeId).trim() || storeId;

    const invoice_number = String(
      pickCoalesced(data, 'invoice_number') ?? data.invoiceNumber ?? '',
    ).trim();
    const invoice_date = String(
      pickCoalesced(data, 'invoice_date') ?? data.invoiceDate ?? '',
    ).trim();
    const receive_date = String(
      pickCoalesced(data, 'receive_date') ?? data.receiveDate ?? '',
    ).trim();
    const vendor_name = String(
      pickCoalesced(data, 'vendor_name') ?? data.vendorName ?? '',
    ).trim();
    const address = String(data.address ?? '').trim();
    const gst_number = String(
      pickCoalesced(data, 'gst_number') ?? data.gstNumber ?? '',
    ).trim();
    const contact_number = String(
      pickCoalesced(data, 'contact_number') ?? data.contactNumber ?? data.phoneNumber ?? '',
    ).trim();
    const action_by = String(
      pickCoalesced(data, 'action_by') ?? data.actionBy ?? 'unknown',
    ).trim() || 'unknown';

    if (!invoice_number) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Invoice number is required' }),
      };
    }
    if (!invoice_date) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Invoice date is required' }),
      };
    }
    if (!vendor_name) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Please select or enter a vendor' }),
      };
    }

    const itemIds = lines.map((line) => line.item_id);
    const itemsById = await batchGetItems(institutionId, itemIds);
    const missing = Array.from(new Set(itemIds)).filter((id) => !itemsById.has(id));
    if (missing.length > 0) {
      return {
        statusCode: 404,
        headers: HEADERS,
        body: JSON.stringify({
          error: 'One or more items were not found',
          missing_item_ids: missing,
        }),
      };
    }

    // Aggregate inward qty per item for a single stock update each.
    const stockDeltaByItem = new Map<string, number>();
    for (const line of lines) {
      stockDeltaByItem.set(line.item_id, (stockDeltaByItem.get(line.item_id) ?? 0) + line.qty);
    }

    const now = new Date().toISOString();
    const warehouseField = resolveWarehouseStockField(warehouseId);
    const stockUpdates: NonNullable<TransactWriteCommandInput['TransactItems']> = [];
    const newTotalQtyByItemId = new Map<string, number>();
    const newStoreQtyByItemId = new Map<string, number>();

    for (const [item_id, delta] of stockDeltaByItem.entries()) {
      const item = itemsById.get(item_id)!;
      const built = buildStoreStockDeltaUpdate({
        item,
        institutionId,
        itemId: item_id,
        warehouseField,
        storeId,
        delta,
        now,
        itemsTable: ITEMS_TABLE!,
      });
      stockUpdates.push(built.transactItem);
      newTotalQtyByItemId.set(item_id, built.newTotalQty);
      if (built.newStoreQty != null) {
        newStoreQtyByItemId.set(item_id, built.newStoreQty);
      }
    }

    await runStockUpdateBatches(stockUpdates);

    const actions: Record<string, unknown>[] = [];
    for (const [index, line] of lines.entries()) {
      const action_id = `PE-${Date.now()}-${index}-${randomUUID().slice(0, 8)}`;
      const new_total_qty = newTotalQtyByItemId.get(line.item_id) ?? 0;
      const remarksText = line.remark;
      const purchaseDetails = `Item Purchased from [${vendor_name}] at store [${storeName}]${
        remarksText ? ` — ${remarksText}` : ''
      }`;

      const action: Record<string, unknown> = {
        institutionId,
        action_id,
        action_type: 'purchase_entry',
        action_status: 'Completed',
        action_by,
        adj_flow: 'inward',
        adjusted_qty: line.qty,
        amount: line.amount,
        rate: line.rate,
        item_id: line.item_id,
        itemId: line.item_id,
        store_id: storeId,
        operation_location: warehouseId,
        details: purchaseDetails,
        created_at: now,
        updated_at: now,
        action_details: {
          adjusted_qty: line.qty,
          amount: line.amount,
          rate: line.rate,
          item_id: line.item_id,
          new_total_qty,
          store_id: storeId,
          warehouse_id: warehouseId,
          remarks: remarksText,
          ...(line.group_id
            ? {
                group_id: line.group_id,
                group_name: line.group_name,
                group_amount: line.group_amount,
              }
            : {}),
          purchase_details: {
            invoice_number,
            invoice_date,
            vendor_name,
            receive_date: receive_date || invoice_date,
            address,
            ...(gst_number ? { gst_number } : {}),
            ...(contact_number ? { contact_number } : {}),
            remarks: remarksText,
            ...(line.group_id
              ? {
                  group_id: line.group_id,
                  group_name: line.group_name,
                  group_amount: line.group_amount,
                }
              : {}),
          },
        },
      };

      await docClient.send(
        new PutCommand({
          TableName: ACTIONS_TABLE!,
          Item: action,
        }),
      );
      actions.push(action);
    }

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify({
        message: 'Purchase entry recorded successfully',
        institutionId,
        invoice_number,
        vendor_name,
        store_id: storeId,
        item_count: lines.length,
        stock_updates: Array.from(stockDeltaByItem.entries()).map(([item_id, qty]) => ({
          item_id,
          inward_qty: qty,
          new_total_qty: newTotalQtyByItemId.get(item_id) ?? null,
          new_store_qty: newStoreQtyByItemId.get(item_id) ?? null,
        })),
        actions,
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'purchase-entries/create');
  }
};
