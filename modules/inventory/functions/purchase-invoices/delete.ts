import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  BatchGetCommand,
  DeleteCommand,
  QueryCommand,
  TransactWriteCommand,
  TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import {
  ACTION_TYPE_INDEX_NAME,
  HEADERS_JSON,
  buildOperationLocationFilter,
  matchesOperationLocation,
  mergeFilterExpressions,
  parseOptionalSingleLoc,
  type ExtraFilter,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { buildStoreStockDeltaUpdate } from '../../store-stock-mutation';
import { writeAudit } from '../stock-entries/shared';

const docClient = inventoryDocClient;

const ITEMS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

const ACTIONS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

const BATCH_GET_KEYS = 100;
const MAX_STOCK_UPDATES_PER_TRANSACT = 25;

function parseActionDetailsRecord(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  return {};
}

function readNestedRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function toNumber(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function formatDisplayDate(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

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

function readQueryValue(
  q: Record<string, string | undefined>,
  ...keys: string[]
): string {
  for (const key of keys) {
    const value = q[key]?.trim();
    if (value) return value;
  }
  return '';
}

function readPurchaseLine(action: Record<string, unknown>): {
  item_id: string;
  qty: number;
  vendor_name: string;
  invoice_number: string;
  invoice_date: string;
  created_at: string;
  store_id: string;
  warehouse_id: string;
  action_id: string;
} {
  const details = parseActionDetailsRecord(action.action_details ?? action.actionDetails);
  const purchaseDetails = readNestedRecord(details.purchase_details ?? details.purchaseDetails);
  const created_at = String(action.created_at ?? action.createdAt ?? '').trim();
  const invoice_date = String(
    purchaseDetails.invoice_date
    ?? purchaseDetails.invoiceDate
    ?? '',
  ).trim();

  return {
    item_id: String(
      action.item_id
      ?? action.itemId
      ?? details.item_id
      ?? details.itemId
      ?? '',
    ).trim(),
    qty: toNumber(
      action.adjusted_qty
      ?? action.adj_qty
      ?? details.adjusted_qty
      ?? details.qty
      ?? details.quantity,
      0,
    ),
    vendor_name: String(
      purchaseDetails.vendor_name
      ?? purchaseDetails.vendorName
      ?? details.vendor_name
      ?? details.vendorName
      ?? 'Unknown Vendor',
    ).trim(),
    invoice_number: String(
      purchaseDetails.invoice_number
      ?? purchaseDetails.invoiceNumber
      ?? details.invoice_number
      ?? details.invoiceNumber
      ?? '—',
    ).trim(),
    invoice_date,
    created_at,
    store_id: String(
      action.store_id
      ?? action.storeId
      ?? details.store_id
      ?? details.storeId
      ?? '',
    ).trim(),
    warehouse_id: String(
      action.operation_location
      ?? action.operationLocation
      ?? details.warehouse_id
      ?? details.warehouseId
      ?? '',
    ).trim() || 'bwp1',
    action_id: String(action.action_id ?? action.actionId ?? '').trim(),
  };
}

function invoiceGroupingKey(line: {
  vendor_name: string;
  invoice_number: string;
  invoice_date: string;
  created_at: string;
}): string {
  const purchaseDateLabel = formatDisplayDate(line.created_at);
  return `${line.vendor_name}::${line.invoice_number}::${line.invoice_date || purchaseDateLabel}`;
}

async function queryAllPurchaseEntryActions(
  institutionId: string,
  extra?: ExtraFilter,
): Promise<Record<string, unknown>[]> {
  const table = ACTIONS_TABLE!;
  const instFilter: ExtraFilter = {
    FilterExpression: 'institutionId = :instId',
    ExpressionAttributeValues: { ':instId': institutionId },
  };
  const merged = mergeFilterExpressions(instFilter, extra);

  const items: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    const base: ConstructorParameters<typeof QueryCommand>[0] = {
      TableName: table,
      IndexName: ACTION_TYPE_INDEX_NAME,
      KeyConditionExpression: 'action_type = :at',
      ExpressionAttributeValues: {
        ':at': 'purchase_entry',
        ...merged.ExpressionAttributeValues,
      },
      ExclusiveStartKey: lastKey,
      Limit: 500,
    };

    if (merged.FilterExpression) {
      base.FilterExpression = merged.FilterExpression;
      if (merged.ExpressionAttributeNames && Object.keys(merged.ExpressionAttributeNames).length > 0) {
        base.ExpressionAttributeNames = merged.ExpressionAttributeNames;
      }
    }

    const page = await docClient.send(new QueryCommand(base));
    items.push(...((page.Items ?? []) as Record<string, unknown>[]));
    lastKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (lastKey);

  return items;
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
    for (const row of res.Responses?.[table] ?? []) {
      const id = String(row.item_id ?? '').trim();
      if (id) out.set(id, row as Record<string, unknown>);
    }
  }

  return out;
}

async function runStockUpdateBatches(
  updates: NonNullable<TransactWriteCommandInput['TransactItems']>,
): Promise<void> {
  for (let i = 0; i < updates.length; i += MAX_STOCK_UPDATES_PER_TRANSACT) {
    const slice = updates.slice(i, i + MAX_STOCK_UPDATES_PER_TRANSACT);
    await docClient.send(new TransactWriteCommand({ TransactItems: slice }));
  }
}

/**
 * DELETE /purchase-invoices/{institutionId}?invoiceId=vendor::invoice::date
 *
 * Reverses inward stock for the grouped purchase invoice, then deletes its action rows.
 */
export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const locParsed = parseOptionalSingleLoc(event);
    if (!locParsed.ok) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: locParsed.error }),
      };
    }
    const { loc } = locParsed;

    const institutionId = event.pathParameters?.institutionId
      ? decodeURIComponent(event.pathParameters.institutionId).trim()
      : '';
    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    const q = event.queryStringParameters ?? {};
    let invoiceId = readQueryValue(q, 'invoiceId', 'invoice_id', 'id');
    if (!invoiceId && event.pathParameters?.invoiceId) {
      invoiceId = decodeURIComponent(event.pathParameters.invoiceId).trim();
    }
    if (!invoiceId) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'invoiceId is required' }),
      };
    }

    if (!ACTIONS_TABLE || !ITEMS_TABLE) {
      return {
        statusCode: 500,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'Required DynamoDB table environment variables are not configured' }),
      };
    }

    const locFilter = loc ? buildOperationLocationFilter(loc) : undefined;
    let actions = await queryAllPurchaseEntryActions(
      institutionId,
      locFilter?.FilterExpression ? locFilter : undefined,
    );
    if (loc) {
      actions = actions.filter((row) => matchesOperationLocation(row, loc));
    }

    const matching = actions.filter((action) => {
      const line = readPurchaseLine(action);
      return Boolean(line.item_id) && invoiceGroupingKey(line) === invoiceId;
    });

    if (matching.length === 0) {
      return {
        statusCode: 404,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'Purchase invoice not found' }),
      };
    }

    const stockDeltaByKey = new Map<string, {
      item_id: string;
      store_id: string;
      warehouse_id: string;
      qty: number;
    }>();

    for (const action of matching) {
      const line = readPurchaseLine(action);
      if (!line.item_id || line.qty <= 0) continue;
      const key = `${line.item_id}::${line.store_id}::${line.warehouse_id}`;
      const existing = stockDeltaByKey.get(key);
      if (existing) {
        existing.qty += line.qty;
      } else {
        stockDeltaByKey.set(key, {
          item_id: line.item_id,
          store_id: line.store_id,
          warehouse_id: line.warehouse_id,
          qty: line.qty,
        });
      }
    }

    const itemIds = Array.from(stockDeltaByKey.values()).map((row) => row.item_id);
    const itemsById = await batchGetItems(institutionId, itemIds);
    const missing = Array.from(new Set(itemIds)).filter((id) => !itemsById.has(id));
    if (missing.length > 0) {
      return {
        statusCode: 404,
        headers: HEADERS_JSON,
        body: JSON.stringify({
          error: 'One or more items were not found',
          missing_item_ids: missing,
        }),
      };
    }

    const now = new Date().toISOString();
    const stockUpdateByItemId = new Map<string, NonNullable<TransactWriteCommandInput['TransactItems']>[number]>();

    for (const row of stockDeltaByKey.values()) {
      const item = itemsById.get(row.item_id)!;
      const warehouseField = resolveWarehouseStockField(row.warehouse_id);
      try {
        const built = buildStoreStockDeltaUpdate({
          item,
          institutionId,
          itemId: row.item_id,
          warehouseField,
          storeId: row.store_id,
          delta: -row.qty,
          now,
          itemsTable: ITEMS_TABLE!,
        });
        const values = built.transactItem.Update.ExpressionAttributeValues;
        itemsById.set(row.item_id, {
          ...item,
          item_qty: values[':item_qty'],
          qty: values[':qty'],
          location: values[':location'],
          bhubaneshwar: values[':bhubaneshwar'],
          bhwanipatna: values[':bhwanipatna'],
          locations: values[':locations'],
        });
        stockUpdateByItemId.set(row.item_id, built.transactItem);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.startsWith('INSUFFICIENT_STOCK:')) {
          const parts = message.split(':');
          const itemId = parts[1] || row.item_id;
          const needed = parts[2] || String(row.qty);
          const available = parts[3] || '0';
          return {
            statusCode: 409,
            headers: HEADERS_JSON,
            body: JSON.stringify({
              error: `Cannot delete this purchase. Item ${itemId} no longer has enough stock (${available} available, ${needed} to reverse). Return or adjust stock first.`,
              code: 'INSUFFICIENT_STOCK',
              item_id: itemId,
            }),
          };
        }
        throw error;
      }
    }

    const stockUpdates = Array.from(stockUpdateByItemId.values());
    if (stockUpdates.length > 0) {
      await runStockUpdateBatches(stockUpdates);
    }

    const deletedActionIds: string[] = [];
    for (const action of matching) {
      const actionId = String(action.action_id ?? action.actionId ?? '').trim();
      if (!actionId) continue;
      await docClient.send(
        new DeleteCommand({
          TableName: ACTIONS_TABLE!,
          Key: { institutionId, action_id: actionId },
        }),
      );
      deletedActionIds.push(actionId);
    }

    const actionBy = readQueryValue(q, 'action_by', 'actionBy') || 'unknown';
    const reason = readQueryValue(q, 'reason');
    const auditNow = new Date().toISOString();
    for (const row of stockDeltaByKey.values()) {
      const invoiceNumber = readPurchaseLine(matching[0]).invoice_number;
      try {
        await writeAudit({
          institutionId,
          event: 'deleted',
          facts: {
            actionType: 'purchase_entry',
            itemId: row.item_id,
            storeId: row.store_id,
            warehouseId: row.warehouse_id,
            flow: 'inward',
            qty: row.qty,
            sourceRef: invoiceNumber,
          },
          qtyBefore: row.qty,
          qtyAfter: 0,
          by: actionBy,
          reason,
          sourceActionId: invoiceId,
          now: auditNow,
        });
      } catch (auditErr) {
        console.error('[purchase-invoices/delete] audit write failed', auditErr);
      }
    }

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify({
        message: 'Purchase invoice deleted',
        institutionId,
        invoice_id: invoiceId,
        deleted_action_count: deletedActionIds.length,
        reversed_item_count: stockDeltaByKey.size,
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'purchase-invoices/delete');
  }
};
