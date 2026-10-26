import { describe, expect, it } from 'vitest';

import { dshToolCardParts } from './dshFileEdit';

describe('dshFileEdit · str_replace_editor view', () => {
  it('view 必须带文件路径 locations（否则文件卡丢失位置）', () => {
    const parts = dshToolCardParts(
      'str_replace_editor',
      JSON.stringify({ command: 'view', path: '/repo/src/a.ts' }),
      'edit',
    );
    expect(parts.toolKind).toBe('read');
    expect(parts.locations).toEqual(['/repo/src/a.ts']);
    expect(parts.content?.diff).toBeUndefined();
  });
});
