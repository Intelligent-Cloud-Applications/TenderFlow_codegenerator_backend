/** The item's supply type; items saved without one go by their code (TPW… is TATA). */
export function itemSupplyType(item: Record<string, unknown>): 'PEW' | 'TATA' {
  const saved = String(item.supply_type ?? '').toUpperCase();
  if (saved === 'PEW' || saved === 'TATA') return saved;
  return /^TPW/i.test(String(item.item_code || item.item_id || '')) ? 'TATA' : 'PEW';
}
