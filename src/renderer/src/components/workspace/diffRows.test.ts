import { describe, expect, it } from 'vitest';

import { alignRows, buildRows, foldRows, type Row } from './diffRows';

/** 连续 ctx 行（oldN/newN 同步递增，便于断言内容）。 */
const ctx = (n: number, start = 1): Row[] =>
  Array.from({ length: n }, (_, i) => ({ t: 'ctx' as const, text: `c${start + i}`, oldN: start + i, newN: start + i }));
const del = (text: string): Row => ({ t: 'del', text, oldN: 1 });
const add = (text: string): Row => ({ t: 'add', text, newN: 1 });

describe('foldRows', () => {
  it('空行序列 → 空段', () => {
    expect(foldRows([])).toEqual([]);
  });

  it('无改动行 → 单 hunk 不折叠（保持原有平铺行为）', () => {
    const rows = ctx(50);
    const segs = foldRows(rows);
    expect(segs).toHaveLength(1);
    expect(segs[0]!.t).toBe('hunk');
    expect(segs[0]!.rows).toHaveLength(50);
  });

  it('两个相距遥远的改动 → hunk / gap / hunk，各带 3 行上下文', () => {
    // 改动索引 10 与 31（间隔 20 行 ctx）
    const rows = [...ctx(10), del('d1'), ...ctx(20, 11), add('a1'), ...ctx(10, 31)];
    const segs = foldRows(rows);
    expect(segs.map((s) => s.t)).toEqual(['gap', 'hunk', 'gap', 'hunk', 'gap']);
    expect(segs[0]!.rows).toHaveLength(7); // 头部 10 ctx - 3 上下文
    expect(segs[1]!.rows.map((r) => r.t)).toEqual(['ctx', 'ctx', 'ctx', 'del', 'ctx', 'ctx', 'ctx']);
    expect(segs[2]!.rows).toHaveLength(14); // 20 ctx - 两端各 3
    expect(segs[3]!.rows.map((r) => r.t)).toEqual(['ctx', 'ctx', 'ctx', 'add', 'ctx', 'ctx', 'ctx']);
    expect(segs[4]!.rows).toHaveLength(7); // 尾部 10 ctx - 3 上下文
  });

  it('间隔 ≤ 2*context 的相邻改动块合并为一个 hunk', () => {
    // 改动索引 10 与 17（间隔 6 行 ctx = 2*3）
    const rows = [...ctx(10), del('d1'), ...ctx(6, 11), add('a1'), ...ctx(10, 17)];
    const segs = foldRows(rows);
    expect(segs.map((s) => s.t)).toEqual(['gap', 'hunk', 'gap']);
    expect(segs[1]!.rows.map((r) => r.t)).toEqual([
      'ctx', 'ctx', 'ctx', 'del',
      'ctx', 'ctx', 'ctx', 'ctx', 'ctx', 'ctx',
      'add', 'ctx', 'ctx', 'ctx',
    ]);
  });

  it('间隔 2*context+1 行 → 不合并', () => {
    // 改动索引 10 与 18（间隔 7 行 ctx）
    const rows = [...ctx(10), del('d1'), ...ctx(7, 11), add('a1'), ...ctx(10, 18)];
    const segs = foldRows(rows);
    expect(segs.map((s) => s.t)).toEqual(['gap', 'hunk', 'gap', 'hunk', 'gap']);
    expect(segs[2]!.rows).toHaveLength(1); // 7 - 3 - 3
  });

  it('文件头改动无 leading gap，文件尾改动无 trailing gap', () => {
    const rows = [del('d1'), ...ctx(20, 1), add('a1')];
    const segs = foldRows(rows);
    expect(segs.map((s) => s.t)).toEqual(['hunk', 'gap', 'hunk']);
    expect(segs[0]!.rows.map((r) => r.t)).toEqual(['del', 'ctx', 'ctx', 'ctx']);
    expect(segs[2]!.rows.map((r) => r.t)).toEqual(['ctx', 'ctx', 'ctx', 'add']);
  });

  it('buildRows 集成：100 行文件改 1 行 → 三段，折叠掉 93 行未改动', () => {
    const before = Array.from({ length: 100 }, (_, i) => `L${i + 1}`).join('\n');
    const after = Array.from({ length: 100 }, (_, i) => (i === 49 ? 'L50 changed' : `L${i + 1}`)).join('\n');
    const segs = foldRows(buildRows(before, after));
    expect(segs.map((s) => s.t)).toEqual(['gap', 'hunk', 'gap']);
    expect(segs[0]!.rows).toHaveLength(46);
    expect(segs[1]!.rows.map((r) => r.t)).toEqual(['ctx', 'ctx', 'ctx', 'del', 'add', 'ctx', 'ctx', 'ctx']);
    expect(segs[1]!.rows[3]!.text).toBe('L50');
    expect(segs[1]!.rows[4]!.text).toBe('L50 changed');
    expect(segs[2]!.rows).toHaveLength(47);
  });
});

describe('alignRows', () => {
  it('空行序列 → 空对齐行', () => {
    expect(alignRows([])).toEqual([]);
  });

  it('完全相同的文件 → 每个对齐行两侧是同一 ctx 行', () => {
    const aligned = alignRows(buildRows('a\nb\nc', 'a\nb\nc'));
    expect(aligned).toHaveLength(3);
    for (const row of aligned) {
      expect(row.before).toBe(row.after);
      expect(row.before?.t).toBe('ctx');
    }
    expect(aligned.map((r) => r.before?.oldN)).toEqual([1, 2, 3]);
    expect(aligned.map((r) => r.after?.newN)).toEqual([1, 2, 3]);
  });

  it('纯新增块 → 改前侧 null 占位', () => {
    const aligned = alignRows(buildRows('a\nb', 'a\nb\nc'));
    expect(aligned).toHaveLength(3);
    expect(aligned[2]!.before).toBeNull();
    expect(aligned[2]!.after?.t).toBe('add');
    expect(aligned[2]!.after?.text).toBe('c');
  });

  it('纯删除块 → 改后侧 null 占位', () => {
    const aligned = alignRows(buildRows('a\nb\nc', 'a\nc'));
    expect(aligned).toHaveLength(3);
    expect(aligned[1]!.before?.t).toBe('del');
    expect(aligned[1]!.before?.text).toBe('b');
    expect(aligned[1]!.after).toBeNull();
  });

  it('等长替换（改一行）→ del 与 add 落在同一对齐行', () => {
    const aligned = alignRows(buildRows('a\nb', 'a\nc'));
    expect(aligned).toHaveLength(2);
    expect(aligned[1]!.before?.text).toBe('b');
    expect(aligned[1]!.after?.text).toBe('c');
  });

  it('不等长替换（2 删 1 增）→ 短侧补 null', () => {
    const aligned = alignRows(buildRows('a\nb\nc', 'a\nx'));
    expect(aligned).toHaveLength(3);
    expect(aligned[1]!.before?.text).toBe('b');
    expect(aligned[1]!.after?.text).toBe('x');
    expect(aligned[2]!.before?.text).toBe('c');
    expect(aligned[2]!.after).toBeNull();
  });

  it('交错块 [del, add, del] → 两类各自按序收集后配对', () => {
    const aligned = alignRows([del('d1'), add('a1'), del('d2')]);
    expect(aligned).toHaveLength(2);
    expect(aligned[0]!.before?.text).toBe('d1');
    expect(aligned[0]!.after?.text).toBe('a1');
    expect(aligned[1]!.before?.text).toBe('d2');
    expect(aligned[1]!.after).toBeNull();
  });

  it('折叠后按段对齐：hunk 段内配对不影响 ctx 行', () => {
    const rows = [...ctx(4), del('d1'), add('a1'), ...ctx(4, 5)];
    const aligned = alignRows(rows);
    expect(aligned).toHaveLength(9);
    expect(aligned.map((r) => r.before === null)).toEqual([false, false, false, false, false, false, false, false, false]);
    expect(aligned[4]!.before?.t).toBe('del');
    expect(aligned[4]!.after?.t).toBe('add');
  });
});
