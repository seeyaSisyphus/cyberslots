import { describe, expect, it } from 'vitest';

import { buildRows, computeLineDiff, foldRows, splitLines } from '@shared/diffRows';
import { escapeHtml } from '@shared/text';
import { splitHighlightLines, visualCols } from './sourcePreview';

describe('diffRows 移动端复用', () => {
  it('CRLF/CR/LF 行尾归一化', () => {
    expect(splitLines('a\r\nb\rc\nd')).toEqual(['a', 'b', 'c', 'd']);
  });

  it('新增文件全 add，删除文件全 del', () => {
    expect(buildRows(null, 'a\nb')).toEqual([
      { t: 'add', text: 'a', newN: 1 },
      { t: 'add', text: 'b', newN: 2 },
    ]);
    expect(buildRows('a\nb', null)).toEqual([
      { t: 'del', text: 'a', oldN: 1 },
      { t: 'del', text: 'b', oldN: 2 },
    ]);
  });

  it('纯删除块 gutter 挂到块后第一个新行/文件尾', () => {
    // 相邻 del+add 合并为 mod（琥珀），不产生红色纯删除标记。
    const mod = computeLineDiff('a\nb\nc', 'x\nc');
    expect(mod.dels.size).toBe(0);
    expect(mod.rows.get(1)).toBe('mod');
    // 纯删除：红条挂到删除块后的第一个新行。
    const d = computeLineDiff('a\nb\nc\nd', 'a\nc\nd');
    expect(d.dels.has(2)).toBe(true);
    // 文件尾删除：红条挂到最后一行。
    const tail = computeLineDiff('a\nb\nc', 'a\nb');
    expect(tail.dels.has(2)).toBe(true);
  });

  it('foldRows 折叠长未改动区且保留首尾 gap', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const after = before.replace('l10', 'L10');
    const rows = buildRows(before, after);
    const segs = foldRows(rows, 1);
    expect(segs[0]?.t).toBe('gap');
    expect(segs.some((s) => s.t === 'hunk')).toBe(true);
    expect(segs[segs.length - 1]?.t).toBe('gap');
  });
});

describe('sourcePreview 高亮行切分', () => {
  it('highlight HTML 跨行 token 每行自平衡', () => {
    const rows = splitHighlightLines('<span class="x">a\nb</span>');
    expect(rows).toEqual(['<span class="x">a</span>', '<span class="x">b</span>']);
  });

  it('escapeHtml 防止纯文本注入', () => {
    expect(escapeHtml('<img src=x onerror=1>&')).toBe('&lt;img src=x onerror=1&gt;&amp;');
  });

  it('visualCols 将 tab 对齐到 2 列', () => {
    expect(visualCols('\tx')).toBe(3);
  });
});
