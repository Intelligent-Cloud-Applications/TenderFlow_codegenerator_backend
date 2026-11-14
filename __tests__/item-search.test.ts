function normalizeItemSearch(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[()[\]{},./\\|_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function itemSearchMatches(haystack: unknown, query: unknown): boolean {
  const q = normalizeItemSearch(query);
  if (!q) return true;
  const text = normalizeItemSearch(haystack);
  return q.split(' ').every((word) => text.includes(word));
}

describe('PSC Pole search regression', () => {
  const item = 'PSC Pole (8 mtr, 200 kg)';

  it('matches queries that omit brackets and commas', () => {
    expect(itemSearchMatches(item, 'psc pole 8 mtr')).toBe(true);
    expect(itemSearchMatches(item, 'PSC Pole (8 mtr, 200 kg)')).toBe(true);
    expect(itemSearchMatches(item, '8 mtr 200 kg')).toBe(true);
  });

  it('does not match unrelated items', () => {
    expect(itemSearchMatches(item, 'rs joist')).toBe(false);
  });
});
