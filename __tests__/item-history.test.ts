import { isFromEarlierItem, itemHistoryStarts } from '../modules/shared/item-history';

const rows = [
  { action_id: '1000000000000', action_type: 'create_item', itemId: 'A' },
  { action_id: '1000000000100', action_type: 'issue_item', item_id: 'A' },
  { action_id: '1000000000200', action_type: 'create_item', action_details: { item_id: 'A' } },
];

describe('item history after a code is reused', () => {
  const starts = itemHistoryStarts(rows);

  it('drops what happened to the deleted item', () => {
    expect(isFromEarlierItem(starts, 'A', rows[0])).toBe(true);
    expect(isFromEarlierItem(starts, 'A', rows[1])).toBe(true);
    expect(isFromEarlierItem(starts, 'A', rows[2])).toBe(false);
  });

  it('keeps everything for an item with no create_item action', () => {
    expect(isFromEarlierItem(starts, 'B', rows[1])).toBe(false);
  });
});
