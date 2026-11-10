import { describe, expect, it } from 'vitest';

import { PendingToolCards } from './pendingToolCards';

describe('PendingToolCards', () => {
  it('终态纯文本合并开卡 diff/locations，不丢结构化字段', () => {
    const cards = new PendingToolCards();
    cards.open('edit-1', {
      content: { diff: { path: 'src/a.ts', oldText: 'a', newText: 'b' }, command: 'apply' },
      locations: ['src/a.ts'],
    });

    const settled = cards.settle('edit-1', { text: 'updated' });

    expect(settled.content).toMatchObject({
      text: 'updated',
      command: 'apply',
      diff: { path: 'src/a.ts', oldText: 'a', newText: 'b' },
    });
    expect(settled.locations).toEqual(['src/a.ts']);
  });

  it('终态显式 locations 覆盖缓存；无缓存时从零构造', () => {
    const cards = new PendingToolCards();
    cards.open('edit-2', { locations: ['old.ts'] });
    expect(cards.settle('edit-2', { text: 'done' }, ['new.ts']).locations).toEqual(['new.ts']);
    expect(cards.settle('other', { text: 'plain' })).toEqual({ content: { text: 'plain' } });
  });

  it('空 id 不登记，clear 后不再合并', () => {
    const cards = new PendingToolCards();
    cards.open('', { locations: ['ignored.ts'] });
    cards.open('edit-3', { locations: ['a.ts'] });
    cards.clear();

    expect(cards.settle('edit-3', { text: 'after clear' })).toEqual({
      content: { text: 'after clear' },
    });
  });
});
