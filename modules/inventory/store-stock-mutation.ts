type WarehouseField = 'bhubaneshwar' | 'bhwanipatna';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeStoreKey(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

function resolveMapKey(map: Record<string, unknown>, storeId: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(map, storeId)) return storeId;
  const target = normalizeStoreKey(storeId);
  return Object.keys(map).find((key) => normalizeStoreKey(key) === target);
}

export function readPerStoreQuantityMap(value: unknown): Record<string, number> {
  if (!isRecord(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value)) {
    const qty = Number(raw);
    if (Number.isFinite(qty)) out[key] = qty;
  }
  return out;
}

function sumMap(map: Record<string, number>): number {
  return Object.values(map).reduce((sum, qty) => sum + qty, 0);
}

function solePositiveKey(map: Record<string, number>): string | undefined {
  const keys = Object.keys(map).filter((key) => (map[key] ?? 0) > 0);
  return keys.length === 1 ? keys[0] : undefined;
}

/**
 * Some rows keep a store's stock under an old key that is not its store id; the sole key with stock
 * stands for the requested store then. A key that is another store (a generated store id, or one
 * listed next to the requested store) never does.
 */
function soleAliasKey(
  item: Record<string, unknown>,
  map: Record<string, number>,
  storeId: string,
): string | undefined {
  const key = solePositiveKey(map);
  if (!key || normalizeStoreKey(key) === normalizeStoreKey(storeId)) return key;
  if (/^str-/i.test(key)) return undefined;
  const listedSeparately = [item.location, item.bhubaneshwar, item.bhwanipatna, item.storeStocks].some(
    (value) => isRecord(value) && resolveMapKey(value, key) !== undefined && resolveMapKey(value, storeId) !== undefined,
  );
  return listedSeparately ? undefined : key;
}

function readWarehouseQuantityMap(
  item: Record<string, unknown>,
  warehouseField: WarehouseField,
): Record<string, number> {
  const primary = readPerStoreQuantityMap(item[warehouseField]);
  if (Object.keys(primary).length > 0) return primary;

  if (warehouseField === 'bhwanipatna') {
    return readPerStoreQuantityMap(item.bhawanipatna);
  }
  return readPerStoreQuantityMap(item.bhubaneswar);
}

function readFromStoreStocks(
  item: Record<string, unknown>,
  storeId: string,
  warehouseField: WarehouseField,
): number | null {
  if (!isRecord(item.storeStocks)) return null;

  const storeKey = resolveMapKey(item.storeStocks as Record<string, unknown>, storeId);
  if (!storeKey) return null;

  const row = (item.storeStocks as Record<string, unknown>)[storeKey];
  if (!isRecord(row)) return null;

  const warehouseQty = Number(row[warehouseField]);
  if (Number.isFinite(warehouseQty)) return warehouseQty;

  const bhubaneshwar = Number(row.bhubaneshwar ?? 0) || 0;
  const bhwanipatna = Number(row.bhwanipatna ?? row.bhawanipatna ?? 0) || 0;
  return bhubaneshwar + bhwanipatna;
}

export function readStoreAvailableQty(
  item: Record<string, unknown>,
  warehouseField: WarehouseField,
  storeId?: string,
): number {
  const trimmedStoreId = String(storeId ?? '').trim();

  if (trimmedStoreId) {
    const locationMap = readPerStoreQuantityMap(item.location);
    const locationKey = resolveMapKey(locationMap, trimmedStoreId);
    if (locationKey !== undefined) return locationMap[locationKey] ?? 0;

    const warehouseMap = readWarehouseQuantityMap(item, warehouseField);
    const warehouseKey = resolveMapKey(warehouseMap, trimmedStoreId);
    if (warehouseKey !== undefined) return warehouseMap[warehouseKey] ?? 0;

    const fromStoreStocks = readFromStoreStocks(item, trimmedStoreId, warehouseField);
    if (fromStoreStocks !== null) return fromStoreStocks;

    if (Array.isArray(item.locations)) {
      const target = normalizeStoreKey(trimmedStoreId);
      for (const row of item.locations) {
        if (!isRecord(row)) continue;
        const id = normalizeStoreKey(row.warehouseId ?? row.location ?? row.warehouse);
        if (id === target) return Number(row.qty) || 0;
      }
    }

    // Stock is often stored under one location key that does not equal the store id.
    const soleLocation = soleAliasKey(item, locationMap, trimmedStoreId);
    if (soleLocation) return locationMap[soleLocation] ?? 0;
    const soleWarehouse = soleAliasKey(item, warehouseMap, trimmedStoreId);
    if (soleWarehouse) return warehouseMap[soleWarehouse] ?? 0;
    const scalar = Number(item[warehouseField] ?? item[warehouseField === 'bhwanipatna' ? 'bhawanipatna' : 'bhubaneswar'] ?? 0);
    if (Number.isFinite(scalar) && scalar > 0) return scalar;

    // Legacy rows keep on-hand qty only on item_qty / qty, with no per-store map.
    if (sumMap(locationMap) === 0 && sumMap(warehouseMap) === 0) {
      const explicit = Number(item.item_qty ?? item.qty ?? 0);
      if (Number.isFinite(explicit) && explicit > 0) return explicit;
    }
    return 0;
  }

  const warehouseMap = readWarehouseQuantityMap(item, warehouseField);
  if (Object.keys(warehouseMap).length > 0) return sumMap(warehouseMap);

  const locationMap = readPerStoreQuantityMap(item.location);
  if (Object.keys(locationMap).length > 0) return sumMap(locationMap);

  const scalar = Number(item[warehouseField] ?? item[warehouseField === 'bhwanipatna' ? 'bhawanipatna' : 'bhubaneswar'] ?? 0);
  return Number.isFinite(scalar) ? scalar : 0;
}

function buildLocationsArray(
  location: Record<string, number>,
  previous: unknown,
): Array<Record<string, unknown>> {
  const entries = Object.entries(location);
  if (entries.length === 0) {
    return Array.isArray(previous)
      ? previous.filter((row) => isRecord(row))
      : [];
  }

  return entries.map(([warehouseId, qty]) => ({ warehouseId, qty }));
}

function computeTotalQty(
  bhubaneshwar: Record<string, number>,
  bhwanipatna: Record<string, number>,
  location: Record<string, number>,
): number {
  const warehouseSum = sumMap(bhubaneshwar) + sumMap(bhwanipatna);
  if (warehouseSum > 0) return warehouseSum;
  return sumMap(location);
}

export function buildStoreStockDeltaUpdate(params: {
  item: Record<string, unknown>;
  institutionId: string;
  itemId: string;
  warehouseField: WarehouseField;
  storeId?: string;
  delta: number;
  now: string;
  itemsTable: string;
}): {
  transactItem: {
    Update: {
      TableName: string;
      Key: { institutionId: string; item_id: string };
      UpdateExpression: string;
      ExpressionAttributeNames: Record<string, string>;
      ExpressionAttributeValues: Record<string, unknown>;
    };
  };
  newTotalQty: number;
  newStoreQty?: number;
  currentStoreQty: number;
} {
  const { item, institutionId, itemId, warehouseField, storeId, delta, now, itemsTable } = params;
  const trimmedStoreId = String(storeId ?? '').trim();
  const currentStoreQty = readStoreAvailableQty(item, warehouseField, trimmedStoreId || undefined);
  const nextStoreQty = currentStoreQty + delta;

  if (nextStoreQty < 0) {
    throw new Error(
      `INSUFFICIENT_STOCK:${itemId}:${Math.abs(delta)}:${currentStoreQty}:${warehouseField}`,
    );
  }

  const location = readPerStoreQuantityMap(item.location);
  let bhubaneshwar = readWarehouseQuantityMap(item, 'bhubaneshwar');
  let bhwanipatna = readWarehouseQuantityMap(item, 'bhwanipatna');
  let scalarWarehouseValue: number | undefined;

  if (trimmedStoreId) {
    const matchedLocation = resolveMapKey(location, trimmedStoreId);
    const locationKey = matchedLocation ?? soleAliasKey(item, location, trimmedStoreId) ?? trimmedStoreId;
    location[locationKey] = matchedLocation || locationKey === trimmedStoreId
      ? nextStoreQty
      : Math.max(0, (location[locationKey] ?? 0) + delta);

    const warehouseMap = warehouseField === 'bhubaneshwar' ? bhubaneshwar : bhwanipatna;
    const matchedWarehouse = resolveMapKey(warehouseMap, trimmedStoreId);
    const warehouseKey = matchedWarehouse ?? soleAliasKey(item, warehouseMap, trimmedStoreId) ?? trimmedStoreId;
    const nextWarehouseQty = matchedWarehouse || warehouseKey === trimmedStoreId
      ? nextStoreQty
      : Math.max(0, (warehouseMap[warehouseKey] ?? 0) + delta);
    if (warehouseField === 'bhubaneshwar') bhubaneshwar[warehouseKey] = nextWarehouseQty;
    else bhwanipatna[warehouseKey] = nextWarehouseQty;
  } else if (Object.keys(readPerStoreQuantityMap(item[warehouseField])).length > 0) {
    const warehouseMap = { ...readPerStoreQuantityMap(item[warehouseField]) };
    const currentSum = sumMap(warehouseMap);
    const nextSum = currentSum + delta;
    if (nextSum < 0) {
      throw new Error(
        `INSUFFICIENT_STOCK:${itemId}:${Math.abs(delta)}:${currentSum}:${warehouseField}`,
      );
    }
    for (const key of Object.keys(warehouseMap)) {
      const share = currentSum > 0 ? warehouseMap[key] / currentSum : 0;
      warehouseMap[key] = Math.max(0, warehouseMap[key] + delta * share);
    }
    if (warehouseField === 'bhubaneshwar') bhubaneshwar = warehouseMap;
    else bhwanipatna = warehouseMap;
  } else {
    const currentScalar = Number(item[warehouseField] ?? 0) || 0;
    const nextScalar = currentScalar + delta;
    if (nextScalar < 0) {
      throw new Error(
        `INSUFFICIENT_STOCK:${itemId}:${Math.abs(delta)}:${currentScalar}:${warehouseField}`,
      );
    }
    scalarWarehouseValue = nextScalar;
  }

  const newTotalQty = scalarWarehouseValue !== undefined
    ? scalarWarehouseValue + sumMap(warehouseField === 'bhubaneshwar' ? bhwanipatna : bhubaneshwar)
    : computeTotalQty(bhubaneshwar, bhwanipatna, location);
  const locations = buildLocationsArray(location, item.locations);

  const ean: Record<string, string> = {
    '#updated_at': 'updated_at',
    '#item_qty': 'item_qty',
    '#qty': 'qty',
    '#location': 'location',
    '#bhubaneshwar': 'bhubaneshwar',
    '#bhwanipatna': 'bhwanipatna',
    '#locations': 'locations',
  };
  const eav: Record<string, unknown> = {
    ':now': now,
    ':item_qty': newTotalQty,
    ':qty': newTotalQty,
    ':location': location,
    ':bhubaneshwar':
      scalarWarehouseValue !== undefined && warehouseField === 'bhubaneshwar'
        ? scalarWarehouseValue
        : (Object.keys(bhubaneshwar).length > 0 ? bhubaneshwar : item.bhubaneshwar ?? {}),
    ':bhwanipatna':
      scalarWarehouseValue !== undefined && warehouseField === 'bhwanipatna'
        ? scalarWarehouseValue
        : (Object.keys(bhwanipatna).length > 0 ? bhwanipatna : item.bhwanipatna ?? {}),
    ':locations': locations,
  };

  return {
    currentStoreQty,
    newStoreQty: trimmedStoreId ? nextStoreQty : undefined,
    newTotalQty,
    transactItem: {
      Update: {
        TableName: itemsTable,
        Key: { institutionId, item_id: itemId },
        UpdateExpression:
          'SET #updated_at = :now, #item_qty = :item_qty, #qty = :qty, #location = :location, #bhubaneshwar = :bhubaneshwar, #bhwanipatna = :bhwanipatna, #locations = :locations',
        ExpressionAttributeNames: ean,
        ExpressionAttributeValues: eav,
      },
    },
  };
}
