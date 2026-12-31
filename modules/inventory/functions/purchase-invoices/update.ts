import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  BatchGetCommand,
  DeleteCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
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
import { coalesceToSnakeCase, pickCoalesced } from '../../../shared/field-schema';
import { buildStoreStockDeltaUpdate } from '../../store-stock-mutation';
import { writeAudit } from '../stock-entries/shared';
import { applyPurchaseRates } from '../../item-rate';
import { callerRole, isSuperAdminRole } from '../../issue-type';
import { lineTaxDetails, parseLineTax, roundMoney, type PurchaseLineTax } from '../../purchase-tax';

const docClient = inventoryDocClient;

const ITEMS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

const ACTIONS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

const BATCH_GET_KEYS = 100;
const MAX_STOCK_UPDATES_PER_TRANSACT = 25;

type LineInput = PurchaseLineTax & {
  item_id: string;
  qty: number;
  rate: number;
  amount: number;
  remark: string;
  group_id?: string;
  group_name?: string;
  group_amount?: number;
};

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

function normalizeInvoiceNumber(value: unknown): string {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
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
  rate: number;
  amount: number;
  remark: string;
  group_id?: string;
  group_name?: string;
  group_amount?: number;
  vendor_name: string;
  invoice_number: string;
  invoice_date: string;
  receive_date: string;
  gst_number: string;
  contact_number: string;
  address: string;
  attachment_url: string;
  attachment_name: string;
  created_at: string;
  store_id: string;
  warehouse_id: string;
  store_name: string;
  action_id: string;
} {
  const details = parseActionDetailsRecord(action.action_details ?? action.actionDetails);
  const purchaseDetails = readNestedRecord(details.purchase_details ?? details.purchaseDetails);
  const created_at = String(action.created_at ?? action.createdAt ?? '').trim();
  const invoice_date = String(
    purchaseDetails.invoice_date ?? purchaseDetails.invoiceDate ?? '',
  ).trim();
  const qty = toNumber(
    action.adjusted_qty ?? action.adj_qty ?? details.adjusted_qty ?? details.qty ?? details.quantity,
    0,
  );
  const rate = toNumber(details.rate ?? action.rate, 0);
  const explicitAmount = toNumber(details.amount ?? action.amount, Number.NaN);

  return {
    item_id: String(
      action.item_id ?? action.itemId ?? details.item_id ?? details.itemId ?? '',
    ).trim(),
    qty,
    rate,
    amount: Number.isFinite(explicitAmount) && explicitAmount > 0 ? explicitAmount : qty * rate,
    remark: String(purchaseDetails.remarks ?? details.remarks ?? action.remarks ?? '').trim(),
    group_id: String(
      details.group_id ?? details.groupId ?? purchaseDetails.group_id ?? '',
    ).trim() || undefined,
    group_name: String(
      details.group_name ?? details.groupName ?? purchaseDetails.group_name ?? '',
    ).trim() || undefined,
    group_amount: toNumber(details.group_amount ?? purchaseDetails.group_amount, 0) || undefined,
    vendor_name: String(
      purchaseDetails.vendor_name ?? purchaseDetails.vendorName ?? details.vendor_name ?? 'Unknown Vendor',
    ).trim(),
    invoice_number: String(
      purchaseDetails.invoice_number ?? purchaseDetails.invoiceNumber ?? details.invoice_number ?? '—',
    ).trim(),
    invoice_date,
    receive_date: String(
      purchaseDetails.receive_date ?? purchaseDetails.receiveDate ?? '',
    ).trim(),
    gst_number: String(
      purchaseDetails.gst_number ?? purchaseDetails.gstNumber ?? details.gst_number ?? '',
    ).trim(),
    contact_number: String(
      purchaseDetails.contact_number ?? purchaseDetails.contactNumber ?? purchaseDetails.phone_number ?? '',
    ).trim(),
    address: String(purchaseDetails.address ?? details.address ?? '').trim(),
    attachment_url: String(
      purchaseDetails.attachment_url
      ?? purchaseDetails.attachmentUrl
      ?? purchaseDetails.document_url
      ?? details.attachment_url
      ?? details.document_url
      ?? '',
    ).trim(),
    attachment_name: String(
      purchaseDetails.attachment_name
      ?? purchaseDetails.attachmentName
      ?? purchaseDetails.document_name
      ?? '',
    ).trim(),
    created_at,
    store_id: String(
      action.store_id ?? action.storeId ?? details.store_id ?? details.storeId ?? '',
    ).trim(),
    warehouse_id: String(
      action.operation_location
      ?? action.operationLocation
      ?? details.warehouse_id
      ?? details.warehouseId
      ?? '',
    ).trim() || 'bwp1',
    store_name: String(action.store_name ?? details.store_name ?? '').trim(),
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

function parseLineInputs(raw: unknown): LineInput[] | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: 'items must be a non-empty array' };
  }
  const lines: LineInput[] = [];
  for (const [index, row] of raw.entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      return { error: `items[${index}] must be an object` };
    }
    const rec = row as Record<string, unknown>;
    const item_id = String(rec.item_id ?? rec.itemId ?? '').trim();
    if (!item_id) return { error: `items[${index}].item_id is required` };
    const qty = toNumber(rec.qty ?? rec.quantity ?? rec.adjusted_qty, 0);
    if (qty <= 0) return { error: `items[${index}].qty must be greater than 0` };
    const rate = Math.max(0, toNumber(rec.rate, 0));
    const amountRaw = toNumber(rec.amount, Number.NaN);
    const group_id = String(rec.group_id ?? rec.groupId ?? '').trim() || undefined;
    const group_name = String(rec.group_name ?? rec.groupName ?? '').trim() || undefined;
    const groupAmountRaw = toNumber(rec.group_amount ?? rec.groupAmount, Number.NaN);
    const amount = Number.isFinite(amountRaw) && amountRaw >= 0 ? amountRaw : qty * rate;
    lines.push({
      item_id,
      qty,
      rate,
      amount,
      remark: String(rec.remark ?? rec.remarks ?? '').trim(),
      group_id,
      group_name,
      group_amount:
        group_id && Number.isFinite(groupAmountRaw) && groupAmountRaw > 0
          ? groupAmountRaw
          : undefined,
      ...parseLineTax(rec, amount),
    });
  }
  return lines;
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
    const res = await docClient.send(new QueryCommand(base));
    items.push(...((res.Items ?? []) as Record<string, unknown>[]));
    lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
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

function buildPurchaseAction(params: {
  institutionId: string;
  action_id: string;
  created_at: string;
  updated_at: string;
  action_by: string;
  store_id: string;
  store_name: string;
  warehouse_id: string;
  invoice_number: string;
  invoice_date: string;
  receive_date: string;
  vendor_name: string;
  address: string;
  gst_number: string;
  contact_number: string;
  attachment_url: string;
  attachment_name: string;
  line: LineInput;
  new_total_qty: number;
}): Record<string, unknown> {
  const {
    institutionId, action_id, created_at, updated_at, action_by,
    store_id, store_name, warehouse_id, invoice_number, invoice_date,
    receive_date, vendor_name, address, gst_number, contact_number,
    attachment_url, attachment_name, line, new_total_qty,
  } = params;
  const remarksText = line.remark;
  return {
    institutionId,
    action_id,
    action_type: 'purchase_entry',
    source_type: 'receipt',
    source_id: invoice_number,
    action_status: 'Completed',
    action_by,
    adj_flow: 'inward',
    adjusted_qty: line.qty,
    amount: line.amount,
    rate: line.rate,
    item_id: line.item_id,
    itemId: line.item_id,
    store_id,
    operation_location: warehouse_id,
    details: `Item Purchased from [${vendor_name}] at store [${store_name || store_id}]${
      remarksText ? ` — ${remarksText}` : ''
    }`,
    created_at,
    updated_at,
    action_details: {
      adjusted_qty: line.qty,
      amount: line.amount,
      rate: line.rate,
      item_id: line.item_id,
      new_total_qty,
      store_id,
      warehouse_id,
      remarks: remarksText,
      ...lineTaxDetails(line),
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
        ...(attachment_url ? { attachment_url } : {}),
        ...(attachment_url && attachment_name ? { attachment_name } : {}),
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
}

/**
 * PUT /purchase-invoices/{institutionId}?invoiceId=vendor::invoice::date
 * Super-admin invoice edit: header fields + line qty/rate + add/remove items.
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

    if (!event.body) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const data = coalesceToSnakeCase(JSON.parse(event.body) as Record<string, unknown>, { deep: true });
    const linesResult = parseLineInputs(data.items ?? data.materials);
    if ('error' in linesResult) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: linesResult.error }),
      };
    }
    const newLines = linesResult;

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

    const first = readPurchaseLine(matching[0]);
    const invoice_number = String(
      pickCoalesced(data, 'invoice_number') ?? data.invoiceNumber ?? first.invoice_number,
    ).trim() || first.invoice_number;
    const invoice_date = String(
      pickCoalesced(data, 'invoice_date') ?? data.invoiceDate ?? first.invoice_date,
    ).trim() || first.invoice_date;
    const receive_date = String(
      pickCoalesced(data, 'receive_date') ?? data.receiveDate ?? first.receive_date,
    ).trim() || first.receive_date;
    const vendor_name = String(
      pickCoalesced(data, 'vendor_name') ?? data.vendorName ?? first.vendor_name,
    ).trim() || first.vendor_name;
    const gst_number = String(
      pickCoalesced(data, 'gst_number') ?? data.gstNumber ?? first.gst_number,
    ).trim();
    const contact_number = String(
      pickCoalesced(data, 'contact_number') ?? data.contactNumber ?? data.phoneNumber ?? first.contact_number,
    ).trim();
    const address = String(data.address ?? first.address).trim();
    const hasAttachmentField = Object.prototype.hasOwnProperty.call(data, 'attachment_url')
      || Object.prototype.hasOwnProperty.call(data, 'attachmentUrl')
      || Object.prototype.hasOwnProperty.call(data, 'document_url')
      || Object.prototype.hasOwnProperty.call(data, 'documentUrl');
    const incomingAttachmentUrl = String(
      pickCoalesced(data, 'attachment_url')
      ?? data.attachmentUrl
      ?? data.document_url
      ?? data.documentUrl
      ?? '',
    ).trim();
    const incomingAttachmentName = String(
      pickCoalesced(data, 'attachment_name')
      ?? data.attachmentName
      ?? data.document_name
      ?? data.documentName
      ?? '',
    ).trim();
    const attachment_url = hasAttachmentField ? incomingAttachmentUrl : first.attachment_url;
    const attachment_name = hasAttachmentField
      ? (incomingAttachmentName || (incomingAttachmentUrl ? first.attachment_name : ''))
      : first.attachment_name;
    const action_by = String(
      pickCoalesced(data, 'action_by') ?? data.actionBy ?? 'unknown',
    ).trim() || 'unknown';
    const store_id = first.store_id;
    const warehouse_id = first.warehouse_id || 'bwp1';
    const store_name = first.store_name || store_id;

    if (!invoice_number) {
      return { statusCode: 400, headers: HEADERS_JSON, body: JSON.stringify({ error: 'Invoice number is required' }) };
    }
    if (!vendor_name) {
      return { statusCode: 400, headers: HEADERS_JSON, body: JSON.stringify({ error: 'Vendor is required' }) };
    }

    const wantedInvoiceNumber = normalizeInvoiceNumber(invoice_number);
    const wantedVendor = vendor_name.trim().toLowerCase();
    const duplicateInvoice = actions.some((action) => {
      const line = readPurchaseLine(action);
      if (!line.item_id) return false;
      if (invoiceGroupingKey(line) === invoiceId) return false;
      return normalizeInvoiceNumber(line.invoice_number) === wantedInvoiceNumber
        && String(line.vendor_name || '').trim().toLowerCase() === wantedVendor;
    });
    if (duplicateInvoice) {
      return {
        statusCode: 409,
        headers: HEADERS_JSON,
        body: JSON.stringify({
          error: `Invoice number ${invoice_number} is already recorded. Duplicate invoice numbers are not allowed.`,
          code: 'DUPLICATE_INVOICE_NUMBER',
          invoice_number,
        }),
      };
    }

    // Super Admin can always edit; everyone else only within 24 hours of the invoice being recorded.
    if (!isSuperAdminRole(callerRole(event as never))) {
      const createdMs = Math.min(...matching.map((action) => Date.parse(String(action.created_at ?? action.createdAt ?? '')) || 0));
      if (!createdMs || Date.now() - createdMs > 24 * 60 * 60 * 1000) {
        return { statusCode: 403, headers: HEADERS_JSON, body: JSON.stringify({ error: 'A stock receipt can be edited only within 24 hours of creation (Super Admin can always edit).' }) };
      }
    }

    const oldQtyByItem = new Map<string, number>();
    const keepActionByItem = new Map<string, Record<string, unknown>>();
    const extraActionIds: string[] = [];
    for (const action of matching) {
      const line = readPurchaseLine(action);
      if (!line.item_id) continue;
      oldQtyByItem.set(line.item_id, (oldQtyByItem.get(line.item_id) ?? 0) + line.qty);
      if (!keepActionByItem.has(line.item_id) && line.action_id) {
        keepActionByItem.set(line.item_id, action);
      } else if (line.action_id) {
        extraActionIds.push(line.action_id);
      }
    }

    const newQtyByItem = new Map<string, number>();
    const newLineByItem = new Map<string, LineInput>();
    for (const line of newLines) {
      newQtyByItem.set(line.item_id, (newQtyByItem.get(line.item_id) ?? 0) + line.qty);
      const existing = newLineByItem.get(line.item_id);
      if (existing) {
        existing.qty += line.qty;
        existing.amount += line.amount;
        if (line.igst_amount !== undefined) {
          existing.igst_amount = roundMoney((existing.igst_amount ?? 0) + line.igst_amount);
          existing.total_tax_amount = existing.igst_amount;
        }
      } else {
        newLineByItem.set(line.item_id, { ...line });
      }
    }

    const stockDeltaByItem = new Map<string, number>();
    const allItemIds = new Set([...oldQtyByItem.keys(), ...newQtyByItem.keys()]);
    for (const item_id of allItemIds) {
      const delta = (newQtyByItem.get(item_id) ?? 0) - (oldQtyByItem.get(item_id) ?? 0);
      if (delta !== 0) stockDeltaByItem.set(item_id, delta);
    }

    const itemsById = await batchGetItems(institutionId, Array.from(allItemIds));
    const missing = Array.from(allItemIds).filter((id) => !itemsById.has(id));
    if (missing.length > 0) {
      return {
        statusCode: 404,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'One or more items were not found', missing_item_ids: missing }),
      };
    }

    const now = new Date().toISOString();
    const warehouseField = resolveWarehouseStockField(warehouse_id);
    const stockUpdates: NonNullable<TransactWriteCommandInput['TransactItems']> = [];
    const newTotalQtyByItemId = new Map<string, number>();

    for (const [item_id, delta] of stockDeltaByItem.entries()) {
      const item = itemsById.get(item_id)!;
      try {
        const built = buildStoreStockDeltaUpdate({
          item,
          institutionId,
          itemId: item_id,
          warehouseField,
          storeId: store_id,
          delta,
          now,
          itemsTable: ITEMS_TABLE!,
        });
        stockUpdates.push(built.transactItem);
        newTotalQtyByItemId.set(item_id, built.newTotalQty);
        const values = (built.transactItem.Update?.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
        itemsById.set(item_id, {
          ...item,
          item_qty: values[':item_qty'],
          qty: values[':qty'],
          location: values[':location'],
          bhubaneshwar: values[':bhubaneshwar'],
          bhwanipatna: values[':bhwanipatna'],
          locations: values[':locations'],
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.startsWith('INSUFFICIENT_STOCK:')) {
          const parts = message.split(':');
          return {
            statusCode: 409,
            headers: HEADERS_JSON,
            body: JSON.stringify({
              error: `Cannot save this invoice. Item ${parts[1] || item_id} no longer has enough stock to reduce qty.`,
              code: 'INSUFFICIENT_STOCK',
              item_id: parts[1] || item_id,
            }),
          };
        }
        throw error;
      }
    }

    if (stockUpdates.length > 0) {
      await runStockUpdateBatches(stockUpdates);
    }

    // Only new lines and corrected rates move the item rate; re-saving an old invoice must not.
    const oldRateByItem = new Map(matching.map((action) => {
      const line = readPurchaseLine(action);
      return [line.item_id, line.rate] as const;
    }));
    await applyPurchaseRates(
      ITEMS_TABLE!,
      institutionId,
      newLines.filter((line) => oldRateByItem.get(line.item_id) !== line.rate),
    );

    const keptIds = new Set<string>();
    for (const [item_id, line] of newLineByItem.entries()) {
      const existing = keepActionByItem.get(item_id);
      const action_id = existing
        ? String(existing.action_id ?? existing.actionId ?? '').trim()
        : `PE-${Date.now()}-${randomUUID().slice(0, 8)}`;
      const created_at = existing
        ? String(existing.created_at ?? existing.createdAt ?? now)
        : now;
      const new_total_qty = newTotalQtyByItemId.get(item_id)
        ?? toNumber(itemsById.get(item_id)?.item_qty, 0);
      const action = buildPurchaseAction({
        institutionId,
        action_id,
        created_at,
        updated_at: now,
        action_by,
        store_id,
        store_name,
        warehouse_id,
        invoice_number,
        invoice_date,
        receive_date,
        vendor_name,
        address,
        gst_number,
        contact_number,
        attachment_url,
        attachment_name,
        line,
        new_total_qty,
      });
      await docClient.send(new PutCommand({ TableName: ACTIONS_TABLE!, Item: action }));
      keptIds.add(action_id);
    }

    for (const action of matching) {
      const actionId = String(action.action_id ?? action.actionId ?? '').trim();
      if (!actionId || keptIds.has(actionId)) continue;
      await docClient.send(
        new DeleteCommand({
          TableName: ACTIONS_TABLE!,
          Key: { institutionId, action_id: actionId },
        }),
      );
    }
    for (const actionId of extraActionIds) {
      if (!actionId || keptIds.has(actionId)) continue;
      await docClient.send(
        new DeleteCommand({
          TableName: ACTIONS_TABLE!,
          Key: { institutionId, action_id: actionId },
        }),
      );
    }

    const created_at = matching
      .map((row) => String(row.created_at ?? row.createdAt ?? ''))
      .filter(Boolean)
      .sort()[0] || now;
    const newInvoiceId = `${vendor_name}::${invoice_number}::${invoice_date || formatDisplayDate(created_at)}`;

    if (ACTIONS_TABLE) {
      try {
        await docClient.send(
          new PutCommand({
            TableName: ACTIONS_TABLE,
            Item: {
              institutionId,
              action_id: `PE-EDIT-${Date.now()}-${randomUUID().slice(0, 8)}`,
              action_type: 'receipt_edit',
              source_type: 'receipt',
              source_id: invoice_number,
              action_status: 'Completed',
              adj_flow: 'adjustment',
              details: `Purchase invoice ${invoice_number} edited`,
              action_by,
              action_details: {
                old_qty_by_item: Object.fromEntries(oldQtyByItem),
                new_qty_by_item: Object.fromEntries(newQtyByItem),
                user: action_by,
                time: now,
              },
              created_at: now,
              updated_at: now,
            },
          }),
        );
      } catch (auditErr) {
        console.error('[purchase-invoices/update] audit write failed', auditErr);
      }
    }

    // Per-item audit rows so the change shows in each item's passbook / closing stock details.
    const storeByItem = new Map<string, { storeId: string; warehouseId: string }>();
    for (const action of matching) {
      const line = readPurchaseLine(action);
      if (line.item_id && !storeByItem.has(line.item_id)) {
        storeByItem.set(line.item_id, { storeId: line.store_id, warehouseId: line.warehouse_id });
      }
    }
    for (const item_id of allItemIds) {
      const before = oldQtyByItem.get(item_id) ?? 0;
      const after = newQtyByItem.get(item_id) ?? 0;
      if (before === after) continue;
      const loc = storeByItem.get(item_id);
      try {
        await writeAudit({
          institutionId,
          event: after === 0 ? 'deleted' : 'edited',
          facts: {
            actionType: 'purchase_entry',
            itemId: item_id,
            storeId: loc?.storeId ?? '',
            warehouseId: loc?.warehouseId ?? 'bwp1',
            flow: 'inward',
            qty: before,
            sourceRef: invoice_number,
          },
          qtyBefore: before,
          qtyAfter: after,
          by: action_by,
          reason: '',
          sourceActionId: invoiceId,
          now,
        });
      } catch (auditErr) {
        console.error('[purchase-invoices/update] item audit write failed', auditErr);
      }
    }

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify({
        message: 'Purchase invoice updated',
        institutionId,
        invoice_id: newInvoiceId,
        previous_invoice_id: invoiceId,
        item_count: newLineByItem.size,
        total_qty: Array.from(newQtyByItem.values()).reduce((sum, qty) => sum + qty, 0),
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'purchase-invoices/update');
  }
};
