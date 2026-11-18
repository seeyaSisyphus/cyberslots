import { describe, expect, it } from 'vitest';
import { countLineDiff, editChangeCounts } from './editChangeCounts';

describe('editChangeCounts', () => {
  it('优先采信直接上报的 additions / deletions', () => {
    expect(editChangeCounts({ additions: 12 })).toEqual({ adds: 12, dels: 0 });
    expect(editChangeCounts({ deletions: 5 })).toEqual({ adds: 0, dels: 5 });
    expect(editChangeCounts({ additions: 0, deletions: 0, patch: '+a\n-b' })).toEqual({ adds: 0, dels: 0 });
  });

  it('无明确计数时从 unified patch 统计 +/- 并跳过文件头 +++ / ---', () => {
    const patch = ['--- a/foo.ts', '+++ b/foo.ts', '@@ -1,3 +1,4 @@', ' keep', '-old1', '+new1', '+new2'].join('\n');
    expect(editChangeCounts({ patch })).toEqual({ adds: 2, dels: 1 });
  });

  it('仅 diff.oldText / newText 时走 LCS 行统计，超过 2000 行返回 null', () => {
    expect(editChangeCounts({ diff: { oldText: 'a\nb\nc', newText: 'a\nx\nc\nd' } })).toEqual({ adds: 2, dels: 1 });
    expect(editChangeCounts({ diff: { newText: 'one\ntwo' } })).toEqual({ adds: 2, dels: 0 });
    const big = Array.from({ length: 2001 }, (_, i) => `line ${i}`).join('\n');
    expect(countLineDiff(big, 'x')).toBeNull();
  });

  it('空输入或缺少有效源返回 null', () => {
    expect(editChangeCounts(undefined)).toBeNull();
    expect(editChangeCounts({})).toBeNull();
  });
});
