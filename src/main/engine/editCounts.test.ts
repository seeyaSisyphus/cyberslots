import { describe, expect, it } from 'vitest';
import type { ToolCallContent } from '@shared/types';
import { countEditLines, EDIT_COUNT_MAX_LINES, fillEditCounts } from './editCounts';

describe('editCounts · 编辑卡行数补算', () => {
  it('片段对：统计真实增删行', () => {
    expect(countEditLines('a\nb\nc', 'a\nx\nc\nd')).toEqual({ adds: 2, dels: 1 });
  });

  it('全新增（新建文件全文）：oldText 为空时全部计 adds', () => {
    expect(countEditLines('', 'a\nb')).toEqual({ adds: 2, dels: 0 });
  });

  it('CRLF 归一化：不与 LF 版本误判全量增删', () => {
    expect(countEditLines('a\r\nb\r\n', 'a\nb\nc\n')).toEqual({ adds: 1, dels: 0 });
  });

  it('无差异返回 0/0', () => {
    expect(countEditLines('same\nlines', 'same\nlines')).toEqual({ adds: 0, dels: 0 });
  });

  it('超上限返回 null 不乱报数', () => {
    const big = Array.from({ length: EDIT_COUNT_MAX_LINES + 1 }, (_, i) => `l${i}`).join('\n');
    expect(countEditLines(big, 'x')).toBeNull();
  });

  it('fillEditCounts：有 diff 无行数时回填', () => {
    const c: ToolCallContent = { diff: { path: 'a.ts', oldText: 'a\nb', newText: 'a\nx\nc' } };
    fillEditCounts(c);
    expect(c.additions).toBe(2);
    expect(c.deletions).toBe(1);
  });

  it('fillEditCounts：引擎已上报行数时不覆盖', () => {
    const c: ToolCallContent = { additions: 100, diff: { path: 'a.ts', oldText: 'a', newText: 'a\nb' } };
    fillEditCounts(c);
    expect(c.additions).toBe(100);
    expect(c.deletions).toBeUndefined();
  });

  it('fillEditCounts：无 diff 或超限时不填', () => {
    const noDiff: ToolCallContent = { text: 'done' };
    fillEditCounts(noDiff);
    expect(noDiff.additions).toBeUndefined();
    const big = Array.from({ length: EDIT_COUNT_MAX_LINES + 1 }, (_, i) => `l${i}`).join('\n');
    const over: ToolCallContent = { diff: { path: 'a.ts', oldText: big, newText: '' } };
    fillEditCounts(over);
    expect(over.additions).toBeUndefined();
  });
});
