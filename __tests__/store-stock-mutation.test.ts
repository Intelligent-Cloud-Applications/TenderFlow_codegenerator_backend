import { buildStoreStockDeltaUpdate } from '../modules/inventory/store-stock-mutation';

function apply(item: Record<string, unknown>, storeId: string, delta: number) {
  const built = buildStoreStockDeltaUpdate({
    item, institutionId: 'I', itemId: 'X', warehouseField: 'bhwanipatna',
    storeId, delta, now: 'now', itemsTable: 't',
  });
  const v = built.transactItem.Update.ExpressionAttributeValues as Record<string, any>;
  return { location: v[':location'], warehouse: v[':bhwanipatna'], total: v[':item_qty'] };
}

describe('store stock delta', () => {
  it('does not also credit another store when the target has no warehouse entry', () => {
    const out = apply({ location: { pab: 0, tpw: 78 }, bhwanipatna: { tpw: 78 } }, 'pab', 2);
    expect(out.location).toEqual({ pab: 2, tpw: 78 });
    expect(out.warehouse).toEqual({ pab: 2, tpw: 78 });
    expect(out.total).toBe(80);
  });

  it('adds to a store the item has never been in', () => {
    const out = apply({ location: { 'STR-a': 78 }, bhwanipatna: { 'STR-a': 78 } }, 'STR-b', 2);
    expect(out.location).toEqual({ 'STR-a': 78, 'STR-b': 2 });
    expect(out.total).toBe(80);
  });

  it('cannot issue another store\'s stock', () => {
    expect(() => apply({ location: { 'STR-a': 78 } }, 'STR-b', -1)).toThrow('INSUFFICIENT_STOCK');
  });

  it('keeps a legacy alias key in step with the store', () => {
    const out = apply({ location: { pab: 50 }, bhwanipatna: { 'Old Store': 50 } }, 'pab', 10);
    expect(out.warehouse).toEqual({ 'Old Store': 60 });
    expect(out.total).toBe(60);
  });
});
