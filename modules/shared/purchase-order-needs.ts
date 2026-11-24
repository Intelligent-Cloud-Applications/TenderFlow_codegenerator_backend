import { isSupplyBoqType } from './boq-types';
/**
 * Server-side computation for "Work Orders Needing Purchase Order".
 * Mirrors frontend `lib/purchaseOrderNeeds.ts` shortage logic.
 */

export type PoShortageItem = {
  description: string;
  item_id?: string;
  unit: string;
  boqQty: number;
  stockAvail: number;
  storeStocks?: Array<{ storeId: string; storeName: string; qty: number }>;
  prevPoQty: number;
  shortageQty: number;
};

export type WorkOrderPoNeed = {
  workOrderNumber: string;
  departmentName: string;
  division: string;
  status: string;
  contractorName?: string;
  completionDate?: string;
  shortageItems: PoShortageItem[];
};

type StockLookup = {
  byId: Map<string, number>;
  byName: Map<string, number>;
  storeBreakdownById: Map<string, Array<{ storeId: string; storeName: string; qty: number }>>;
};

const EXCLUDED_WO_STATUSES = new Set(['draft', 'boqpending', 'cancelled']);
const OPEN_PO_STATUSES = new Set(['pending', 'submitted']);

function normalizeItemKey(value: unknown): string {
  return String(value || '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

function normalizeText(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase();
}

function normalizeStoreKey(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function toFiniteNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toNestedCollection(entry: unknown): unknown[] {
  if (Array.isArray(entry)) return entry;
  if (typeof entry === 'string') {
    try {
      const parsed = JSON.parse(entry);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === 'object') {
        const record = parsed as Record<string, unknown>;
        const looksLikeSingleDetail =
          'item_id' in record || 'itemId' in record || 'qty' in record || 'quantity' in record;
        return looksLikeSingleDetail ? [record] : Object.values(record);
      }
    } catch {
      return [];
    }
  }
  if (entry && typeof entry === 'object') {
    const record = entry as Record<string, unknown>;
    const looksLikeSingleDetail =
      'item_id' in record || 'itemId' in record || 'qty' in record || 'quantity' in record;
    return looksLikeSingleDetail ? [record] : Object.values(record);
  }
  return [];
}

function getNestedCollections(row: Record<string, unknown>): unknown[][] {
  return [row.group_item_details, row.groupItemDetails, row.items, row.group_items, row.groupItems, row.children]
    .map(toNestedCollection)
    .filter((collection) => collection.length > 0);
}

function isSupplyBoqRow(row: Record<string, unknown>): boolean {
  const boqType = normalizeText(row.boq_type ?? row.boqType);
  if (boqType) return isSupplyBoqType(boqType);
  const hasInventoryLink = Boolean(
    String(row.item_id || row.itemId || row.group_id || row.groupId || '').trim(),
  );
  if (hasInventoryLink) return true;
  return getNestedCollections(row).some((collection) => collection.length > 0);
}

function expandBoqRows(
  rows: Record<string, unknown>[],
  inheritedGroupId?: string,
): Record<string, unknown>[] {
  const expanded: Record<string, unknown>[] = [];

  rows.forEach((row) => {
    const nestedCollections = getNestedCollections(row);
    const hasNestedRows = nestedCollections.some((collection) => collection.length > 0);
    const rowGroupId = typeof row.groupId === 'string' ? String(row.groupId) : '';
    const groupId = String(row.group_id || rowGroupId || inheritedGroupId || '');

    if (hasNestedRows) {
      nestedCollections.forEach((collection) => {
        const childRows = collection.map((entry) => {
          const child = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
          const quantity = toFiniteNumber(
            child.qty ?? child.quantity ?? child.item_qty ?? child.itemQty ?? 0,
          );
          const rate = toFiniteNumber(child.rate ?? child.item_rate ?? child.itemRate ?? row.rate ?? 0);
          return {
            institutionId: String(child.institutionId || child.institution_id || row.institutionId),
            boq_id: String(child.boq_id || child.boqId || row.boq_id),
            work_order_number: String(child.work_order_number || row.work_order_number),
            boq_type: child.boq_type || row.boq_type,
            item_id: String(child.item_id || child.itemId || ''),
            group_id: groupId || undefined,
            item_description: String(
              child.item_description ||
                child.description ||
                child.item_name ||
                child.itemName ||
                child.name ||
                '',
            ),
            unit: String(child.unit || child.uom || row.unit || 'Nos'),
            quantity,
            rate,
            amount: toFiniteNumber(child.amount ?? child.amount_total ?? quantity * rate),
            group_item_details: [],
          };
        });
        expanded.push(...expandBoqRows(childRows, groupId));
      });
      return;
    }

    const rowItemId = String(row.item_id || row.itemId || '').trim();
    if (groupId && !rowItemId) return;

    expanded.push({
      ...row,
      group_id: groupId || row.group_id,
      item_description: String(
        row.item_description ||
          row.description ||
          row.item_name ||
          row.itemName ||
          row.item_id ||
          '',
      ).trim(),
      quantity: toFiniteNumber(row.quantity ?? row.qty ?? row.item_qty ?? row.itemQty ?? 0),
      rate: toFiniteNumber(row.rate ?? row.item_rate ?? row.itemRate ?? 0),
    });
  });

  return expanded;
}

function combineBoqItems(rows: Record<string, unknown>[]): Array<{
  boq_id?: string;
  item_id?: string;
  description: string;
  unit: string;
  boqQty: number;
  rate: number;
}> {
  const aggregate = new Map<
    string,
    { boq_id?: string; item_id?: string; description: string; unit: string; boqQty: number; rate: number }
  >();

  rows.forEach((row) => {
    const itemId = String(row.item_id || row.itemId || '').trim();
    const description = String(
      row.item_description ||
        row.itemDescription ||
        row.description ||
        row.item_name ||
        row.itemName ||
        row.name ||
        itemId ||
        '',
    ).trim();
    const unit = String(row.unit || row.uom || 'Nos').trim() || 'Nos';
    const qty = toFiniteNumber(row.quantity ?? row.qty ?? row.item_qty ?? row.itemQty ?? 0);
    const rate = toFiniteNumber(row.rate ?? row.item_rate ?? row.itemRate ?? 0);
    if (!description && !itemId) return;

    const key = itemId
      ? `id:${itemId}`
      : `desc:${normalizeItemKey(description)}|unit:${normalizeItemKey(unit)}`;

    const existing = aggregate.get(key);
    if (!existing) {
      aggregate.set(key, {
        boq_id: String(row.boq_id || '') || undefined,
        item_id: itemId || undefined,
        description: description || itemId,
        unit,
        boqQty: qty,
        rate,
      });
      return;
    }

    existing.boqQty += qty;
    if (!existing.boq_id && row.boq_id) existing.boq_id = String(row.boq_id);
    if ((!existing.description || existing.description === itemId) && description) {
      existing.description = description;
    }
    if ((!existing.unit || existing.unit === 'Nos') && unit) existing.unit = unit;
    if (existing.rate === 0 && rate > 0) existing.rate = rate;
  });

  return Array.from(aggregate.values());
}

function calculatePrevPoMap(pos: Record<string, unknown>[]): Map<string, number> {
  const map = new Map<string, number>();
  pos.forEach((po) => {
    const status = normalizeText(po.status);
    if (status === 'cancelled' || status.includes('draft')) return;
    const items = Array.isArray(po.items) ? po.items : [];
    items.forEach((rawItem) => {
      const item = (rawItem && typeof rawItem === 'object' ? rawItem : {}) as Record<string, unknown>;
      const itemId = String(item.item_id ?? item.itemId ?? '').trim();
      const desc = String(
        item.item_description ?? item.description ?? item.itemDescription ?? '',
      ).trim();
      const unit = String(item.unit ?? item.uom ?? 'Nos').trim() || 'Nos';
      const key = itemId
        ? `id:${itemId}`
        : `desc:${normalizeItemKey(desc)}|unit:${normalizeItemKey(unit)}`;
      const qty = toFiniteNumber(
        item.current_po_qty ?? item.currentPoQty ?? item.quantity ?? item.qty ?? 0,
      );
      if (qty <= 0) return;
      map.set(key, (map.get(key) || 0) + qty);
    });
  });
  return map;
}

function readStoreQtyFromMap(map: unknown, storeKey: string): number | null {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  const source = map as Record<string, unknown>;
  const normalizedTarget = normalizeStoreKey(storeKey);
  if (Object.prototype.hasOwnProperty.call(source, storeKey)) {
    const qty = Number(source[storeKey]);
    return Number.isFinite(qty) ? qty : 0;
  }
  const matchedKey = Object.keys(source).find((key) => normalizeStoreKey(key) === normalizedTarget);
  if (!matchedKey) return null;
  const qty = Number(source[matchedKey]);
  return Number.isFinite(qty) ? qty : 0;
}

function getStoreStockQty(
  item: Record<string, unknown>,
  storeId: string,
  stores: Record<string, unknown>[],
): number {
  const storeKey = String(storeId || '').trim();
  if (!storeKey) return 0;

  const lookupKeys = new Set<string>([storeKey]);
  const store = stores.find((row) => String(row.store_id || '').trim() === storeKey);
  for (const alias of [store?.storeName, store?.name, storeId]) {
    const trimmed = String(alias || '').trim();
    if (trimmed) lookupKeys.add(trimmed);
  }

  for (const key of lookupKeys) {
    const fromLocation = readStoreQtyFromMap(item.location, key);
    if (fromLocation !== null) return fromLocation;
  }

  for (const key of lookupKeys) {
    for (const field of ['bhubaneshwarMap', 'bhwanipatnaMap', 'bhubaneshwar', 'bhwanipatna']) {
      const qty = readStoreQtyFromMap(item[field], key);
      if (qty !== null) return qty;
    }
  }

  if (Array.isArray(item.locations)) {
    for (const key of lookupKeys) {
      const normalizedTarget = normalizeStoreKey(key);
      const match = (item.locations as Record<string, unknown>[]).find((row) => {
        const candidates = [row?.warehouseId, row?.location, row?.warehouse]
          .filter(Boolean)
          .map((value) => normalizeStoreKey(value));
        return candidates.includes(normalizedTarget);
      });
      if (match) return Number(match.qty) || 0;
    }
  }

  return 0;
}

function buildStockLookupFromEntries(
  entries: Array<{
    item_id: string;
    item_name: string;
    qty: number;
    store_id?: string;
    store_name?: string;
  }>,
): StockLookup {
  const byId = new Map<string, number>();
  const byName = new Map<string, number>();
  const breakdownByStoreId = new Map<
    string,
    Map<string, { storeId: string; storeName: string; qty: number }>
  >();

  entries.forEach((entry) => {
    const id = String(entry.item_id || '').trim();
    const name = normalizeText(entry.item_name);
    const qty = toFiniteNumber(entry.qty);
    const storeId = String(entry.store_id || '').trim();
    const storeName = String(entry.store_name || storeId || 'Store').trim();

    if (id) {
      byId.set(id, (byId.get(id) || 0) + qty);
      if (storeId) {
        const perStore = breakdownByStoreId.get(id) || new Map();
        const existing = perStore.get(storeId);
        if (existing) existing.qty += qty;
        else perStore.set(storeId, { storeId, storeName, qty });
        breakdownByStoreId.set(id, perStore);
      }
    }
    if (name) byName.set(name, (byName.get(name) || 0) + qty);
  });

  const storeBreakdownById = new Map<string, Array<{ storeId: string; storeName: string; qty: number }>>();
  breakdownByStoreId.forEach((perStore, itemId) => {
    storeBreakdownById.set(
      itemId,
      Array.from(perStore.values()).sort((a, b) => a.storeName.localeCompare(b.storeName)),
    );
  });

  return { byId, byName, storeBreakdownById };
}

/** Build stock lookup from inventory items + stores for an optional warehouse id (bhu1 / bwp1). */
export function buildStockLookupFromInventory(
  items: Record<string, unknown>[],
  stores: Record<string, unknown>[],
  warehouseId?: string,
): StockLookup {
  const warehouse = String(warehouseId || '')
    .trim()
    .toLowerCase();
  const scopedStores = stores.filter((store) => {
    if (!warehouse) return true;
    const storeWarehouse = String(
      store.operation_location ?? store.wareHouseId ?? store.warehouseId ?? '',
    )
      .trim()
      .toLowerCase();
    if (!storeWarehouse) return true;
    return storeWarehouse === warehouse;
  });

  if (scopedStores.length === 0) {
    const field = warehouse === 'bwp1' ? 'bhwanipatna' : 'bhubaneshwar';
    const entries = items.map((item) => ({
      item_id: String(item.item_id || '').trim(),
      item_name: String(item.item_name || item.name || '').trim(),
      qty: toFiniteNumber(item[field]),
      store_id: warehouse || '',
      store_name: warehouse === 'bwp1' ? 'Bhawanipatna' : 'Bhubaneswar',
    }));
    return buildStockLookupFromEntries(entries);
  }

  const entries: Array<{
    item_id: string;
    item_name: string;
    qty: number;
    store_id?: string;
    store_name?: string;
  }> = [];

  for (const store of scopedStores) {
    const storeId = String(store.store_id || '').trim();
    if (!storeId) continue;
    const storeName = String(store.storeName || store.name || storeId).trim();
    for (const item of items) {
      const itemId = String(item.item_id || '').trim();
      if (!itemId) continue;
      const qty = getStoreStockQty(item, storeId, stores);
      if (qty <= 0) continue;
      entries.push({
        item_id: itemId,
        item_name: String(item.item_name || item.name || '').trim(),
        qty,
        store_id: storeId,
        store_name: storeName,
      });
    }
  }

  return buildStockLookupFromEntries(entries);
}

function workOrderHasOpenPurchaseOrder(
  workOrderNumber: string,
  purchaseOrders: Record<string, unknown>[],
): boolean {
  const normalizedWo = String(workOrderNumber || '').trim();
  if (!normalizedWo) return false;
  return purchaseOrders.some((po) => {
    if (String(po.work_order_number || '').trim() !== normalizedWo) return false;
    const status = normalizeText(po.status).replace(/\s+/g, '');
    if (!status || status === 'cancelled' || status.includes('draft')) return false;
    return OPEN_PO_STATUSES.has(status);
  });
}

function isEligibleWorkOrderForPoNeed(workOrder: Record<string, unknown>): boolean {
  const status = normalizeText(workOrder.status);
  if (!status) return true;
  return !EXCLUDED_WO_STATUSES.has(status.replace(/\s+/g, ''));
}

function getStockFromLookup(lookup: StockLookup, itemId?: string, itemName?: string): number {
  const normalizedId = String(itemId ?? '').trim();
  const normalizedName = normalizeText(itemName);
  if (normalizedId && lookup.byId.has(normalizedId)) return lookup.byId.get(normalizedId) || 0;
  if (normalizedName && lookup.byName.has(normalizedName)) return lookup.byName.get(normalizedName) || 0;
  return 0;
}

export function computeWorkOrderPoNeeds(params: {
  workOrders: Record<string, unknown>[];
  boqItems: Record<string, unknown>[];
  purchaseOrders: Record<string, unknown>[];
  stockLookup: StockLookup;
}): WorkOrderPoNeed[] {
  const { workOrders, boqItems, purchaseOrders, stockLookup } = params;
  const boqByWorkOrder = new Map<string, Record<string, unknown>[]>();

  boqItems.forEach((row) => {
    const woNumber = String(row.work_order_number || '').trim();
    if (!woNumber) return;
    const existing = boqByWorkOrder.get(woNumber) || [];
    existing.push(row);
    boqByWorkOrder.set(woNumber, existing);
  });

  const needs: WorkOrderPoNeed[] = [];

  workOrders.forEach((workOrder) => {
    if (!isEligibleWorkOrderForPoNeed(workOrder)) return;
    const woNumber = String(workOrder.work_order_number || '').trim();
    if (!woNumber) return;
    if (workOrderHasOpenPurchaseOrder(woNumber, purchaseOrders)) return;

    const woBoqRows = boqByWorkOrder.get(woNumber) || [];
    if (woBoqRows.length === 0) return;

    const flattened = expandBoqRows(woBoqRows).filter(isSupplyBoqRow);
    const combined = combineBoqItems(flattened);
    if (combined.length === 0) return;

    const woPos = purchaseOrders.filter(
      (po) => String(po.work_order_number || '').trim() === woNumber,
    );
    const prevPoMap = calculatePrevPoMap(woPos);
    const shortageItems: PoShortageItem[] = [];

    combined.forEach((item) => {
      const key = item.item_id
        ? `id:${item.item_id}`
        : `desc:${normalizeItemKey(item.description)}|unit:${normalizeItemKey(item.unit)}`;
      const boqQty = item.boqQty;
      const prevPoQty = prevPoMap.get(key) || 0;
      const stockAvail = getStockFromLookup(stockLookup, item.item_id, item.description);
      const storeStocks = item.item_id
        ? stockLookup.storeBreakdownById.get(item.item_id)
        : undefined;
      const pendingBoq = Math.max(0, boqQty - prevPoQty);
      const shortageQty = Math.max(0, pendingBoq - stockAvail);
      if (shortageQty > 0) {
        shortageItems.push({
          description: item.description,
          item_id: item.item_id,
          unit: item.unit,
          boqQty,
          stockAvail,
          storeStocks: storeStocks && storeStocks.length > 0 ? storeStocks : undefined,
          prevPoQty,
          shortageQty,
        });
      }
    });

    if (shortageItems.length === 0) return;

    needs.push({
      workOrderNumber: woNumber,
      departmentName: String(workOrder.department_name || workOrder.departmentName || '-'),
      division: String(workOrder.division || '-'),
      status: String(workOrder.status || 'unknown'),
      contractorName: String(workOrder.contractor_name || workOrder.contractorName || '').trim() || undefined,
      completionDate: String(workOrder.completion_date || workOrder.completionDate || '').trim() || undefined,
      shortageItems: shortageItems.sort((a, b) => b.shortageQty - a.shortageQty),
    });
  });

  return needs.sort((a, b) => {
    const aTotal = a.shortageItems.reduce((sum, item) => sum + item.shortageQty, 0);
    const bTotal = b.shortageItems.reduce((sum, item) => sum + item.shortageQty, 0);
    return bTotal - aTotal;
  });
}
