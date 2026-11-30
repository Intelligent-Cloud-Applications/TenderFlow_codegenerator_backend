import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { BatchGetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import {
  ACTION_TYPE_INDEX_NAME,
  buildOperationLocationFilter,
  formatOffsetListResponse,
  HEADERS_JSON,
  itemMatchesCaseInsensitiveSearch,
  matchesOperationLocation,
  mergeFilterExpressions,
  parseListQuery,
  parseOptionalSingleLoc,
  type ExtraFilter,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { readLineTax, roundMoney, type PurchaseLineTax } from '../../purchase-tax';

const docClient = inventoryDocClient;

const ACTIONS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

const ITEMS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

const BATCH_GET_KEYS = 100;

type PurchaseLine = PurchaseLineTax & {
  item_id: string;
  qty: number;
  rate: number;
  amount: number;
  group_id?: string;
  group_name?: string;
  group_amount?: number;
  remark?: string;
};

type PurchaseInvoice = {
  id: string;
  invoice_number: string;
  invoice_date: string;
  receive_date: string;
  vendor_name: string;
  gst_number: string;
  contact_number: string;
  attachment_url?: string;
  attachment_name?: string;
  purchase_date_label: string;
  created_at: string;
  item_count: number;
  total_qty: number;
  total_amount: number;
  total_tax_amount: number;
  items: PurchaseLine[];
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

function readQueryFilter(
  q: Record<string, string | undefined>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = q[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function toIstDateKey(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw || raw === '—') return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function formatDisplayDate(value: unknown): string {
  return toIstDateKey(value) || '—';
}

function parseSortTs(value: unknown): number {
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Latest purchase entry first, then latest invoice date, then invoice number. */
function compareInvoices(a: PurchaseInvoice, b: PurchaseInvoice): number {
  const entryDiff = parseSortTs(b.created_at) - parseSortTs(a.created_at);
  if (entryDiff !== 0) return entryDiff;
  const invoiceDiff = parseSortTs(b.invoice_date) - parseSortTs(a.invoice_date);
  if (invoiceDiff !== 0) return invoiceDiff;
  return String(b.invoice_number ?? '').localeCompare(String(a.invoice_number ?? ''));
}

function readPurchaseLine(action: Record<string, unknown>): PurchaseLine & {
  vendor_name: string;
  invoice_number: string;
  invoice_date: string;
  receive_date: string;
  gst_number: string;
  contact_number: string;
  attachment_url: string;
  attachment_name: string;
  created_at: string;
} {
  const details = parseActionDetailsRecord(action.action_details ?? action.actionDetails);
  const purchaseDetails = readNestedRecord(details.purchase_details ?? details.purchaseDetails);

  const qty = toNumber(
    action.adjusted_qty
    ?? action.adj_qty
    ?? details.adjusted_qty
    ?? details.qty
    ?? details.quantity,
    0,
  );

  const rate = toNumber(details.rate ?? action.rate, 0);
  const explicitAmount = toNumber(details.amount ?? action.amount, Number.NaN);
  const amount = Number.isFinite(explicitAmount) && explicitAmount > 0 ? explicitAmount : qty * rate;

  const groupAmountRaw = toNumber(
    details.group_amount
    ?? details.groupAmount
    ?? purchaseDetails.group_amount
    ?? purchaseDetails.groupAmount,
    Number.NaN,
  );

  const group_id = String(
    details.group_id
    ?? details.groupId
    ?? purchaseDetails.group_id
    ?? purchaseDetails.groupId
    ?? '',
  ).trim() || undefined;

  return {
    item_id: String(
      action.item_id
      ?? action.itemId
      ?? details.item_id
      ?? details.itemId
      ?? '',
    ).trim(),
    qty,
    rate,
    amount,
    ...readLineTax(details),
    group_id,
    group_name: String(
      details.group_name
      ?? details.groupName
      ?? purchaseDetails.group_name
      ?? purchaseDetails.groupName
      ?? '',
    ).trim() || undefined,
    group_amount:
      group_id && Number.isFinite(groupAmountRaw) && groupAmountRaw > 0
        ? groupAmountRaw
        : undefined,
    remark: String(
      purchaseDetails.remarks
      ?? details.remarks
      ?? action.remarks
      ?? '',
    ).trim() || undefined,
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
    invoice_date: String(
      purchaseDetails.invoice_date
      ?? purchaseDetails.invoiceDate
      ?? '',
    ).trim(),
    receive_date: String(
      purchaseDetails.receive_date
      ?? purchaseDetails.receiveDate
      ?? '',
    ).trim(),
    gst_number: String(
      purchaseDetails.gst_number
      ?? purchaseDetails.gstNumber
      ?? details.gst_number
      ?? details.gstNumber
      ?? '',
    ).trim(),
    contact_number: String(
      purchaseDetails.contact_number
      ?? purchaseDetails.contactNumber
      ?? purchaseDetails.phone_number
      ?? purchaseDetails.phoneNumber
      ?? '',
    ).trim(),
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
    created_at: String(action.created_at ?? action.createdAt ?? '').trim(),
  };
}

function groupActionsIntoInvoices(actions: Record<string, unknown>[]): PurchaseInvoice[] {
  const invoiceMap = new Map<string, PurchaseInvoice & { rawDateMs: number }>();

  actions.forEach((action) => {
    const line = readPurchaseLine(action);
    if (!line.item_id) return;

    const createdMs = Date.parse(line.created_at);
    const purchaseDateLabel = formatDisplayDate(line.created_at);
    const invoiceKey = `${line.vendor_name}::${line.invoice_number}::${line.invoice_date || purchaseDateLabel}`;

    let group = invoiceMap.get(invoiceKey);
    if (!group) {
      group = {
        id: invoiceKey,
        invoice_number: line.invoice_number,
        invoice_date: line.invoice_date,
        receive_date: line.receive_date,
        vendor_name: line.vendor_name,
        gst_number: line.gst_number,
        contact_number: line.contact_number,
        attachment_url: line.attachment_url || undefined,
        attachment_name: line.attachment_name || undefined,
        purchase_date_label: purchaseDateLabel,
        created_at: line.created_at,
        item_count: 0,
        total_qty: 0,
        total_amount: 0,
        total_tax_amount: 0,
        items: [],
        rawDateMs: Number.isFinite(createdMs) ? createdMs : 0,
      };
      invoiceMap.set(invoiceKey, group);
    } else {
      if (Number.isFinite(createdMs) && createdMs < group.rawDateMs) {
        group.rawDateMs = createdMs;
        group.created_at = line.created_at;
        group.purchase_date_label = purchaseDateLabel;
      }
      if (!group.gst_number && line.gst_number) group.gst_number = line.gst_number;
      if (!group.contact_number && line.contact_number) group.contact_number = line.contact_number;
      if (!group.attachment_url && line.attachment_url) {
        group.attachment_url = line.attachment_url;
        group.attachment_name = line.attachment_name || undefined;
      }
    }

    const existingLine = group.items.find((row) => row.item_id === line.item_id);
    if (existingLine) {
      existingLine.qty += line.qty;
      existingLine.amount += line.amount;
      if (line.igst_amount !== undefined) {
        existingLine.igst_amount = roundMoney((existingLine.igst_amount ?? 0) + line.igst_amount);
        existingLine.total_tax_amount = existingLine.igst_amount;
      }
      if (!existingLine.hsn_code && line.hsn_code) existingLine.hsn_code = line.hsn_code;
      if (existingLine.igst_rate === undefined && line.igst_rate !== undefined) existingLine.igst_rate = line.igst_rate;
      if (!existingLine.group_amount && line.group_amount) {
        existingLine.group_amount = line.group_amount;
        existingLine.group_id = line.group_id;
        existingLine.group_name = line.group_name;
      }
    } else {
      group.items.push({
        item_id: line.item_id,
        qty: line.qty,
        rate: line.rate,
        amount: line.amount,
        group_id: line.group_id,
        group_name: line.group_name,
        group_amount: line.group_amount,
        remark: line.remark,
        ...(line.hsn_code ? { hsn_code: line.hsn_code } : {}),
        ...(line.igst_rate !== undefined ? { igst_rate: line.igst_rate } : {}),
        ...(line.igst_amount !== undefined ? { igst_amount: line.igst_amount } : {}),
        ...(line.total_tax_amount !== undefined ? { total_tax_amount: line.total_tax_amount } : {}),
      });
    }
  });

  return Array.from(invoiceMap.values()).map((inv) => {
    const lineTotal = inv.items.reduce((sum, row) => sum + row.amount, 0);
    const groupAmountSeen = new Set<string>();
    let groupTotal = 0;
    inv.items.forEach((row) => {
      if (!row.group_id || !(row.group_amount && row.group_amount > 0)) return;
      const key = `${row.group_id}::${row.group_amount}`;
      if (groupAmountSeen.has(key)) return;
      groupAmountSeen.add(key);
      groupTotal += row.group_amount;
    });

    const { rawDateMs: _rawDateMs, ...rest } = inv;
    return {
      ...rest,
      item_count: inv.items.length,
      total_qty: inv.items.reduce((sum, row) => sum + row.qty, 0),
      total_amount: lineTotal > 0 ? lineTotal : groupTotal,
      total_tax_amount: roundMoney(inv.items.reduce((sum, row) => sum + (row.total_tax_amount ?? 0), 0)),
    };
  });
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

function invoiceDateKeys(invoice: PurchaseInvoice): string[] {
  return [
    toIstDateKey(invoice.created_at),
    invoice.invoice_date ? toIstDateKey(invoice.invoice_date) : '',
    invoice.receive_date ? toIstDateKey(invoice.receive_date) : '',
  ].filter(Boolean);
}

function matchesInvoiceFilters(
  invoice: PurchaseInvoice,
  options: {
    vendor?: string;
    itemQuery?: string;
    invoiceNumber?: string;
    entryDate?: string;
    fromDate?: string;
    toDate?: string;
    search?: string;
  },
): boolean {
  if (options.vendor && invoice.vendor_name !== options.vendor) return false;

  if (options.invoiceNumber) {
    const wanted = options.invoiceNumber.trim().toLowerCase();
    if (!String(invoice.invoice_number || '').toLowerCase().includes(wanted)) return false;
  }

  const keys = invoiceDateKeys(invoice);
  const fromDay = options.fromDate?.trim() || '';
  const toDay = options.toDate?.trim() || '';
  const exactDay = options.entryDate?.trim()
    || (fromDay && !toDay ? fromDay : '')
    || (toDay && !fromDay ? toDay : '')
    || (fromDay && toDay && fromDay === toDay ? fromDay : '');

  if (exactDay) {
    if (!keys.includes(exactDay)) return false;
  } else if (fromDay || toDay) {
    const inRange = keys.some((key) => {
      if (fromDay && key < fromDay) return false;
      if (toDay && key > toDay) return false;
      return true;
    });
    if (!inRange) return false;
  }

  if (options.itemQuery) {
    const q = options.itemQuery.toLowerCase();
    const hasItem = invoice.items.some((line) =>
      line.item_id.toLowerCase().includes(q)
      || String(line.group_name ?? '').toLowerCase().includes(q),
    );
    if (!hasItem) return false;
  }

  if (options.search) {
    const haystack = [
      invoice.invoice_number,
      invoice.vendor_name,
      invoice.gst_number,
      invoice.contact_number,
      ...invoice.items.map((line) => line.item_id),
    ].join(' ').toLowerCase();
    if (!haystack.includes(options.search.toLowerCase())) return false;
  }

  return true;
}

async function loadItemNames(institutionId: string, itemIds: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (!ITEMS_TABLE) return names;

  for (let i = 0; i < itemIds.length; i += BATCH_GET_KEYS) {
    let keys: Record<string, unknown>[] | undefined = itemIds
      .slice(i, i + BATCH_GET_KEYS)
      .map((item_id) => ({ institutionId, item_id }));
    // DynamoDB can return part of a batch; ask again for the rest.
    for (let attempt = 0; keys?.length && attempt < 5; attempt += 1) {
      const res: { Responses?: Record<string, Record<string, unknown>[]>; UnprocessedKeys?: Record<string, { Keys?: Record<string, unknown>[] }> } =
        await docClient.send(new BatchGetCommand({ RequestItems: { [ITEMS_TABLE]: { Keys: keys } } }));
      for (const row of res.Responses?.[ITEMS_TABLE] ?? []) {
        names.set(String(row.item_id ?? ''), String(row.item_name ?? ''));
      }
      keys = res.UnprocessedKeys?.[ITEMS_TABLE]?.Keys;
    }
  }

  return names;
}

/** Invoices with a line whose item name, item id or group name contains the text. */
async function filterByItemText(
  institutionId: string,
  invoices: PurchaseInvoice[],
  text: string,
): Promise<PurchaseInvoice[]> {
  const wanted = text.toLowerCase();
  const itemIds = Array.from(new Set(invoices.flatMap((inv) => inv.items.map((line) => line.item_id))));
  const names = await loadItemNames(institutionId, itemIds);

  return invoices.filter((invoice) => invoice.items.some((line) =>
    [line.item_id, line.group_name, names.get(line.item_id)]
      .some((value) => String(value ?? '').toLowerCase().includes(wanted)),
  ));
}

function matchesKeyword(invoice: PurchaseInvoice, keyword: string): boolean {
  const wanted = keyword.toLowerCase();
  return [invoice.invoice_number, invoice.gst_number, invoice.vendor_name, invoice.contact_number]
    .some((value) => String(value ?? '').toLowerCase().includes(wanted));
}

type InvoiceTotals = { key: string; count: number; qty: number; value: number };

function addToTotals(map: Map<string, InvoiceTotals>, key: string, qty: number, value: number): void {
  const row = map.get(key) ?? { key, count: 0, qty: 0, value: 0 };
  row.count += 1;
  row.qty += qty;
  row.value = roundMoney(row.value + value);
  map.set(key, row);
}

/** Card totals and the date-wise / vendor-wise breakdowns for every matching invoice. */
function buildInvoiceStats(invoices: PurchaseInvoice[]) {
  const byDate = new Map<string, InvoiceTotals>();
  const byVendor = new Map<string, InvoiceTotals>();
  let totalQty = 0;
  let billValue = 0;

  for (const invoice of invoices) {
    const bill = invoice.total_amount + invoice.total_tax_amount;
    totalQty += invoice.total_qty;
    billValue += bill;
    const dateKey = toIstDateKey(invoice.receive_date) || toIstDateKey(invoice.invoice_date) || '-';
    addToTotals(byDate, dateKey, invoice.total_qty, bill);
    addToTotals(byVendor, invoice.vendor_name || 'Unknown', invoice.total_qty, bill);
  }

  return {
    invoices: invoices.length,
    total_qty: totalQty,
    bill_value: roundMoney(billValue),
    vendors: byVendor.size,
    by_date: Array.from(byDate.values()).sort((a, b) => b.key.localeCompare(a.key)),
    by_vendor: Array.from(byVendor.values()).sort((a, b) => a.key.localeCompare(b.key)),
  };
}

/**
 * GET /purchase-invoices/{institutionId}?limit=50&nextToken=...
 *
 * Returns purchase invoices grouped from purchase_entry actions, latest invoice date first.
 * keyword matches invoice number, GSTIN, vendor or phone; itemText matches item or group names.
 * view=stats returns totals for all matching invoices instead of a page.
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

    if (!ACTIONS_TABLE) {
      return {
        statusCode: 500,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'Actions table is not configured' }),
      };
    }

    const list = parseListQuery(event);
    const q = event.queryStringParameters ?? {};
    const vendorFilter = readQueryFilter(q, 'vendorName', 'vendor', 'vendor_name');
    const itemFilter = readQueryFilter(q, 'item', 'itemName', 'item_name');
    const invoiceNumberFilter = readQueryFilter(q, 'invoiceNumber', 'invoice_number', 'invoice');
    const entryDateFilter = readQueryFilter(q, 'entryDate', 'date');
    const keywordFilter = readQueryFilter(q, 'keyword');
    const itemTextFilter = readQueryFilter(q, 'itemText');

    const locFilter = loc ? buildOperationLocationFilter(loc) : undefined;

    let actions = await queryAllPurchaseEntryActions(institutionId, locFilter);

    if (loc) {
      actions = actions.filter((row) => matchesOperationLocation(row, loc));
    }

    if (list.search) {
      actions = actions.filter((row) =>
        itemMatchesCaseInsensitiveSearch(row, list.search, [
          'item_id',
          'itemId',
          'details',
          'action_details',
        ]),
      );
    }

    const grouped = groupActionsIntoInvoices(actions).sort(compareInvoices);

    let filtered = grouped.filter((invoice) =>
      matchesInvoiceFilters(invoice, {
        vendor: vendorFilter,
        itemQuery: itemFilter,
        invoiceNumber: invoiceNumberFilter,
        entryDate: entryDateFilter,
        fromDate: list.fromDate,
        toDate: list.toDate,
        search: list.search,
      }),
    );

    if (keywordFilter) {
      filtered = filtered.filter((invoice) => matchesKeyword(invoice, keywordFilter));
    }
    if (itemTextFilter) {
      filtered = await filterByItemText(institutionId, filtered, itemTextFilter);
    }

    if (q.view === 'stats') {
      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify({ stats: buildInvoiceStats(filtered) }),
      };
    }

    const vendorOptions = Array.from(
      new Set(grouped.map((inv) => inv.vendor_name).filter(Boolean)),
    ).sort((a, b) => a.localeCompare(b));

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatOffsetListResponse(filtered, list, { vendors: vendorOptions }),
    };
  } catch (error) {
    return handleApiError(error, event, 'purchase-invoices/list');
  }
};
