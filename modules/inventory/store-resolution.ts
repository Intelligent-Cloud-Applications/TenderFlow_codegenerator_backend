import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from './dynamo-client';
import { pickCoalesced } from '../shared/field-schema';
import { normalizeStoreKey } from './store-stock-mutation';

const STORE_TABLE = process.env.STAGE === 'prod'
  ? process.env.STORE_MANAGEMENT_TABLE
  : process.env.BETA_STORE_MANAGEMENT_TABLE;

type StoreRow = {
  store_id?: string;
  store_name?: string;
  storeName?: string;
  name?: string;
  operation_location?: string;
  wareHouseId?: string;
  warehouseId?: string;
  warehouse_id?: string;
};

function storeNameCandidates(store: StoreRow): string[] {
  return [store.store_name, store.storeName, store.name]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map((value) => normalizeStoreKey(value));
}

async function queryStores(institutionId: string): Promise<StoreRow[]> {
  if (!STORE_TABLE) return [];
  const res = await inventoryDocClient.send(
    new QueryCommand({
      TableName: STORE_TABLE,
      KeyConditionExpression: 'institutionId = :i',
      ExpressionAttributeValues: { ':i': institutionId.trim() },
    }),
  );
  return (res.Items ?? []) as StoreRow[];
}

/**
 * Warehouse whose stock a store's quantity sits in. A challan may issue from another warehouse's
 * store: its records stay with the challan's warehouse, the stock moves in the store's.
 */
export async function resolveStockWarehouseId(
  institutionId: string,
  storeId: string | undefined,
  fallback: string,
): Promise<string> {
  if (!storeId) return fallback;
  const store = (await queryStores(institutionId)).find(
    (row) => normalizeStoreKey(row.store_id) === normalizeStoreKey(storeId),
  );
  const own = store?.operation_location || store?.wareHouseId || store?.warehouseId || store?.warehouse_id;
  return String(own ?? '').trim() || fallback;
}

export async function resolveStoreIdForInstitution(
  institutionId: string,
  data: Record<string, unknown>,
): Promise<string | undefined> {
  const rawId = pickCoalesced(data, 'store_id');
  const rawName = pickCoalesced(data, 'store_name');
  const candidateId = typeof rawId === 'string' ? rawId.trim() : '';
  const candidateName = typeof rawName === 'string' ? rawName.trim() : '';

  if (!candidateId && !candidateName) return undefined;

  const stores = await queryStores(institutionId);
  if (stores.length === 0) return candidateId || undefined;

  if (candidateId) {
    const byId = stores.find(
      (store) => normalizeStoreKey(store.store_id) === normalizeStoreKey(candidateId),
    );
    if (byId?.store_id) return String(byId.store_id).trim();

    const normalizedId = normalizeStoreKey(candidateId);
    const byNameAsId = stores.find((store) => storeNameCandidates(store).includes(normalizedId));
    if (byNameAsId?.store_id) return String(byNameAsId.store_id).trim();
  }

  if (candidateName) {
    const normalizedName = normalizeStoreKey(candidateName);
    const byName = stores.find((store) => storeNameCandidates(store).includes(normalizedName));
    if (byName?.store_id) return String(byName.store_id).trim();
  }

  return candidateId || undefined;
}
