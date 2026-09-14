/**
 * 行级 diff 共享真源 src/shared/diffRows.ts 的特征化测试（WS-B 梯队 3.1）。
 *
 * 用例来源（迁移时合并进唯一测试文件）：
 *   - 桌面 components/workspace/diffRows.test.ts（foldRows / alignRows 接线与边界）
 *   - 移动端 components/workspace/sourcePreview.test.ts 的 diffRows 用例
 *   - 本文件补的 32 组边界 golden 矩阵 × 全导出 + 大文件降级/性能用例
 *
 * golden 采用 inline snapshot 且全部走「类型 + 行号 + JSON.stringify(文本)」签名，
 * 保证逐字节可辨（含空格 / tab / 行尾归一化结果）：迁移前先对旧端内实现
 * `vitest -u` 钉死现状输出，再切到共享真源不加 `-u` 复跑，任何一处字节差异都会红。
 * （共享模块本体与旧桌面实现逐字节相同，另有一次性三端 parity 断言兜底。）
 */

import { describe, expect, it } from 'vitest';

import {
  alignRows,
  buildRows,
  computeLineDiff,
  DIFF_MAX_LINES,
  EMPTY_LINE_DIFF,
  foldRows,
  splitLines,
  type AlignedRow,
  type DiffSegment,
  type LineDiff,
  type Row,
} from './diffRows';

/** 连续 ctx 行（oldN/newN 同步递增，便于断言内容）。 */
const ctx = (n: number, start = 1): Row[] =>
  Array.from({ length: n }, (_, i) => ({ t: 'ctx' as const, text: `c${start + i}`, oldN: start + i, newN: start + i }));
const del = (text: string): Row => ({ t: 'del', text, oldN: 1 });
const add = (text: string): Row => ({ t: 'add', text, newN: 1 });

// ------------------------------------------------------------------ 既有用例（合并自双端）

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

  it('移动端既有口径：折叠长未改动区且保留首尾 gap（context = 1）', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const after = before.replace('l10', 'L10');
    const rows = buildRows(before, after);
    const segs = foldRows(rows, 1);
    expect(segs[0]?.t).toBe('gap');
    expect(segs.some((s) => s.t === 'hunk')).toBe(true);
    expect(segs[segs.length - 1]?.t).toBe('gap');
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

describe('splitLines / buildRows / computeLineDiff（移动端既有用例合并）', () => {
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
});

// ------------------------------------------------------------------ 边界 golden 矩阵

type Case = { name: string; before: string | null; after: string | null };

/** 32 组边界：null / 空串 / 单行 / 无末尾换行 / 全增 / 全删 / 纯插入 / 纯删除 /
 *  等长替换 / 长短不齐 / 重复行 / 相邻交换 / CRLF / CR / 混合行尾 / 空行 /
 *  空白差异 / tab 缩进 / 中文 / 日文 / emoji。 */
const CASES: Case[] = [
  { name: '01-null-null', before: null, after: null },
  { name: '02-null-empty', before: null, after: '' },
  { name: '03-empty-null', before: '', after: null },
  { name: '04-empty-empty', before: '', after: '' },
  { name: '05-new-file', before: null, after: 'a\nb\nc' },
  { name: '06-deleted-file', before: 'a\nb\nc', after: '' },
  { name: '07-single-same', before: 'a', after: 'a' },
  { name: '08-single-mod-no-eol', before: 'a', after: 'b' },
  { name: '09-single-mod-eol', before: 'a\n', after: 'b\n' },
  { name: '10-equal-no-trailing-nl', before: 'a\nb', after: 'a\nb' },
  { name: '11-trailing-nl-added', before: 'a\nb', after: 'a\nb\n' },
  { name: '12-trailing-nl-removed', before: 'a\nb\n', after: 'a\nb' },
  { name: '13-crlf-mod', before: 'a\r\nb\r\nc\r\n', after: 'a\r\nB\r\nc\r\n' },
  { name: '14-cr-only-mod', before: 'a\rb\rc', after: 'a\rB\rc' },
  { name: '15-mixed-eol', before: 'a\r\nb\rc\nd', after: 'a\nb\r\nc\rd' },
  { name: '16-insert-head', before: 'b\nc', after: 'a\nb\nc' },
  { name: '17-insert-mid', before: 'a\nc', after: 'a\nb\nc' },
  { name: '18-insert-tail', before: 'a\nb', after: 'a\nb\nc' },
  { name: '19-delete-head', before: 'a\nb\nc', after: 'b\nc' },
  { name: '20-delete-mid', before: 'a\nb\nc', after: 'a\nc' },
  { name: '21-delete-tail', before: 'a\nb\nc', after: 'a\nb' },
  { name: '22-replace-equal-len', before: 'a\nb\nc', after: 'x\ny\nz' },
  { name: '23-replace-uneven', before: 'a\nb\nc', after: 'a\nx' },
  { name: '24-duplicate-lines', before: 'x\nx\nx', after: 'x\nx' },
  { name: '25-swap-adjacent', before: 'a\nb', after: 'b\na' },
  { name: '26-blank-lines', before: '\n\n\n', after: '\n\n' },
  { name: '27-whitespace-only', before: 'a\n ', after: 'a\n' },
  { name: '28-tab-indent', before: '\ta\nb', after: '  a\nb' },
  { name: '29-chinese', before: '你好\n世界', after: '你好\n世界！' },
  { name: '30-emoji', before: '🙂a\nb\nc', after: '🙂a\nc' },
  { name: '31-trailing-space', before: 'a \r\nb ', after: 'a\r\nb' },
  { name: '32-mixed-script', before: '中\r\nEnglish\n日本語', after: '中\nEnglish\n日本語\n' },
];

/** 行签名：类型 + 行号 + 文本（JSON 转义 → 逐字节可辨，含 \t / 空格差异）。 */
const rowSig = (r: Row): string => `${r.t}@${r.oldN ?? '-'}/${r.newN ?? '-'}:${JSON.stringify(r.text)}`;
const rowsSig = (rows: readonly Row[]): string => (rows.length ? rows.map(rowSig).join(' | ') : '(empty)');
const linesSig = (lines: readonly string[]): string => (lines.length ? lines.map((l) => JSON.stringify(l)).join(', ') : '(empty)');
const foldSig = (segs: readonly DiffSegment[]): string =>
  segs.length ? segs.map((s) => `${s.t}[${rowsSig(s.rows)}]`).join(' || ') : '(empty)';
const alignSig = (aligned: readonly AlignedRow[]): string =>
  aligned.length
    ? aligned.map((a) => `${a.before ? rowSig(a.before) : '∅'}⇄${a.after ? rowSig(a.after) : '∅'}`).join(' | ')
    : '(empty)';
const lineDiffSig = (d: LineDiff): string =>
  `rows(${[...d.rows.entries()].map(([n, k]) => `${n}:${k}`).join(',') || '(empty)'}) ` +
  `dels(${[...d.dels].sort((a, b) => a - b).join(',') || '(empty)'})`;

const goldens = <T,>(fn: (c: Case) => T): Record<string, T> =>
  Object.fromEntries(CASES.map((c) => [c.name, fn(c)]));

describe('特征化 golden：32 组边界 × 全导出（迁移前后逐字节一致）', () => {
  it('splitLines', () => {
    expect(goldens((c) => `${linesSig(splitLines(c.before))} / ${linesSig(splitLines(c.after))}`)).toMatchInlineSnapshot(`
      {
        "01-null-null": "(empty) / (empty)",
        "02-null-empty": "(empty) / (empty)",
        "03-empty-null": "(empty) / (empty)",
        "04-empty-empty": "(empty) / (empty)",
        "05-new-file": "(empty) / "a", "b", "c"",
        "06-deleted-file": ""a", "b", "c" / (empty)",
        "07-single-same": ""a" / "a"",
        "08-single-mod-no-eol": ""a" / "b"",
        "09-single-mod-eol": ""a", "" / "b", """,
        "10-equal-no-trailing-nl": ""a", "b" / "a", "b"",
        "11-trailing-nl-added": ""a", "b" / "a", "b", """,
        "12-trailing-nl-removed": ""a", "b", "" / "a", "b"",
        "13-crlf-mod": ""a", "b", "c", "" / "a", "B", "c", """,
        "14-cr-only-mod": ""a", "b", "c" / "a", "B", "c"",
        "15-mixed-eol": ""a", "b", "c", "d" / "a", "b", "c", "d"",
        "16-insert-head": ""b", "c" / "a", "b", "c"",
        "17-insert-mid": ""a", "c" / "a", "b", "c"",
        "18-insert-tail": ""a", "b" / "a", "b", "c"",
        "19-delete-head": ""a", "b", "c" / "b", "c"",
        "20-delete-mid": ""a", "b", "c" / "a", "c"",
        "21-delete-tail": ""a", "b", "c" / "a", "b"",
        "22-replace-equal-len": ""a", "b", "c" / "x", "y", "z"",
        "23-replace-uneven": ""a", "b", "c" / "a", "x"",
        "24-duplicate-lines": ""x", "x", "x" / "x", "x"",
        "25-swap-adjacent": ""a", "b" / "b", "a"",
        "26-blank-lines": """, "", "", "" / "", "", """,
        "27-whitespace-only": ""a", " " / "a", """,
        "28-tab-indent": ""\\ta", "b" / "  a", "b"",
        "29-chinese": ""你好", "世界" / "你好", "世界！"",
        "30-emoji": ""🙂a", "b", "c" / "🙂a", "c"",
        "31-trailing-space": ""a ", "b " / "a", "b"",
        "32-mixed-script": ""中", "English", "日本語" / "中", "English", "日本語", """,
      }
    `);
  });

  it('buildRows', () => {
    expect(goldens((c) => rowsSig(buildRows(c.before, c.after)))).toMatchInlineSnapshot(`
      {
        "01-null-null": "(empty)",
        "02-null-empty": "(empty)",
        "03-empty-null": "(empty)",
        "04-empty-empty": "(empty)",
        "05-new-file": "add@-/1:"a" | add@-/2:"b" | add@-/3:"c"",
        "06-deleted-file": "del@1/-:"a" | del@2/-:"b" | del@3/-:"c"",
        "07-single-same": "ctx@1/1:"a"",
        "08-single-mod-no-eol": "del@1/-:"a" | add@-/1:"b"",
        "09-single-mod-eol": "del@1/-:"a" | add@-/1:"b" | ctx@2/2:""",
        "10-equal-no-trailing-nl": "ctx@1/1:"a" | ctx@2/2:"b"",
        "11-trailing-nl-added": "ctx@1/1:"a" | ctx@2/2:"b" | add@-/3:""",
        "12-trailing-nl-removed": "ctx@1/1:"a" | ctx@2/2:"b" | del@3/-:""",
        "13-crlf-mod": "ctx@1/1:"a" | del@2/-:"b" | add@-/2:"B" | ctx@3/3:"c" | ctx@4/4:""",
        "14-cr-only-mod": "ctx@1/1:"a" | del@2/-:"b" | add@-/2:"B" | ctx@3/3:"c"",
        "15-mixed-eol": "ctx@1/1:"a" | ctx@2/2:"b" | ctx@3/3:"c" | ctx@4/4:"d"",
        "16-insert-head": "add@-/1:"a" | ctx@1/2:"b" | ctx@2/3:"c"",
        "17-insert-mid": "ctx@1/1:"a" | add@-/2:"b" | ctx@2/3:"c"",
        "18-insert-tail": "ctx@1/1:"a" | ctx@2/2:"b" | add@-/3:"c"",
        "19-delete-head": "del@1/-:"a" | ctx@2/1:"b" | ctx@3/2:"c"",
        "20-delete-mid": "ctx@1/1:"a" | del@2/-:"b" | ctx@3/2:"c"",
        "21-delete-tail": "ctx@1/1:"a" | ctx@2/2:"b" | del@3/-:"c"",
        "22-replace-equal-len": "del@1/-:"a" | del@2/-:"b" | del@3/-:"c" | add@-/1:"x" | add@-/2:"y" | add@-/3:"z"",
        "23-replace-uneven": "ctx@1/1:"a" | del@2/-:"b" | del@3/-:"c" | add@-/2:"x"",
        "24-duplicate-lines": "ctx@1/1:"x" | ctx@2/2:"x" | del@3/-:"x"",
        "25-swap-adjacent": "del@1/-:"a" | ctx@2/1:"b" | add@-/2:"a"",
        "26-blank-lines": "ctx@1/1:"" | ctx@2/2:"" | ctx@3/3:"" | del@4/-:""",
        "27-whitespace-only": "ctx@1/1:"a" | del@2/-:" " | add@-/2:""",
        "28-tab-indent": "del@1/-:"\\ta" | add@-/1:"  a" | ctx@2/2:"b"",
        "29-chinese": "ctx@1/1:"你好" | del@2/-:"世界" | add@-/2:"世界！"",
        "30-emoji": "ctx@1/1:"🙂a" | del@2/-:"b" | ctx@3/2:"c"",
        "31-trailing-space": "del@1/-:"a " | del@2/-:"b " | add@-/1:"a" | add@-/2:"b"",
        "32-mixed-script": "ctx@1/1:"中" | ctx@2/2:"English" | ctx@3/3:"日本語" | add@-/4:""",
      }
    `);
  });

  it('foldRows(context = 3)', () => {
    expect(goldens((c) => foldSig(foldRows(buildRows(c.before, c.after))))).toMatchInlineSnapshot(`
      {
        "01-null-null": "(empty)",
        "02-null-empty": "(empty)",
        "03-empty-null": "(empty)",
        "04-empty-empty": "(empty)",
        "05-new-file": "hunk[add@-/1:"a" | add@-/2:"b" | add@-/3:"c"]",
        "06-deleted-file": "hunk[del@1/-:"a" | del@2/-:"b" | del@3/-:"c"]",
        "07-single-same": "hunk[ctx@1/1:"a"]",
        "08-single-mod-no-eol": "hunk[del@1/-:"a" | add@-/1:"b"]",
        "09-single-mod-eol": "hunk[del@1/-:"a" | add@-/1:"b" | ctx@2/2:""]",
        "10-equal-no-trailing-nl": "hunk[ctx@1/1:"a" | ctx@2/2:"b"]",
        "11-trailing-nl-added": "hunk[ctx@1/1:"a" | ctx@2/2:"b" | add@-/3:""]",
        "12-trailing-nl-removed": "hunk[ctx@1/1:"a" | ctx@2/2:"b" | del@3/-:""]",
        "13-crlf-mod": "hunk[ctx@1/1:"a" | del@2/-:"b" | add@-/2:"B" | ctx@3/3:"c" | ctx@4/4:""]",
        "14-cr-only-mod": "hunk[ctx@1/1:"a" | del@2/-:"b" | add@-/2:"B" | ctx@3/3:"c"]",
        "15-mixed-eol": "hunk[ctx@1/1:"a" | ctx@2/2:"b" | ctx@3/3:"c" | ctx@4/4:"d"]",
        "16-insert-head": "hunk[add@-/1:"a" | ctx@1/2:"b" | ctx@2/3:"c"]",
        "17-insert-mid": "hunk[ctx@1/1:"a" | add@-/2:"b" | ctx@2/3:"c"]",
        "18-insert-tail": "hunk[ctx@1/1:"a" | ctx@2/2:"b" | add@-/3:"c"]",
        "19-delete-head": "hunk[del@1/-:"a" | ctx@2/1:"b" | ctx@3/2:"c"]",
        "20-delete-mid": "hunk[ctx@1/1:"a" | del@2/-:"b" | ctx@3/2:"c"]",
        "21-delete-tail": "hunk[ctx@1/1:"a" | ctx@2/2:"b" | del@3/-:"c"]",
        "22-replace-equal-len": "hunk[del@1/-:"a" | del@2/-:"b" | del@3/-:"c" | add@-/1:"x" | add@-/2:"y" | add@-/3:"z"]",
        "23-replace-uneven": "hunk[ctx@1/1:"a" | del@2/-:"b" | del@3/-:"c" | add@-/2:"x"]",
        "24-duplicate-lines": "hunk[ctx@1/1:"x" | ctx@2/2:"x" | del@3/-:"x"]",
        "25-swap-adjacent": "hunk[del@1/-:"a" | ctx@2/1:"b" | add@-/2:"a"]",
        "26-blank-lines": "hunk[ctx@1/1:"" | ctx@2/2:"" | ctx@3/3:"" | del@4/-:""]",
        "27-whitespace-only": "hunk[ctx@1/1:"a" | del@2/-:" " | add@-/2:""]",
        "28-tab-indent": "hunk[del@1/-:"\\ta" | add@-/1:"  a" | ctx@2/2:"b"]",
        "29-chinese": "hunk[ctx@1/1:"你好" | del@2/-:"世界" | add@-/2:"世界！"]",
        "30-emoji": "hunk[ctx@1/1:"🙂a" | del@2/-:"b" | ctx@3/2:"c"]",
        "31-trailing-space": "hunk[del@1/-:"a " | del@2/-:"b " | add@-/1:"a" | add@-/2:"b"]",
        "32-mixed-script": "hunk[ctx@1/1:"中" | ctx@2/2:"English" | ctx@3/3:"日本語" | add@-/4:""]",
      }
    `);
  });

  it('foldRows(context = 1)', () => {
    expect(goldens((c) => foldSig(foldRows(buildRows(c.before, c.after), 1)))).toMatchInlineSnapshot(`
      {
        "01-null-null": "(empty)",
        "02-null-empty": "(empty)",
        "03-empty-null": "(empty)",
        "04-empty-empty": "(empty)",
        "05-new-file": "hunk[add@-/1:"a" | add@-/2:"b" | add@-/3:"c"]",
        "06-deleted-file": "hunk[del@1/-:"a" | del@2/-:"b" | del@3/-:"c"]",
        "07-single-same": "hunk[ctx@1/1:"a"]",
        "08-single-mod-no-eol": "hunk[del@1/-:"a" | add@-/1:"b"]",
        "09-single-mod-eol": "hunk[del@1/-:"a" | add@-/1:"b" | ctx@2/2:""]",
        "10-equal-no-trailing-nl": "hunk[ctx@1/1:"a" | ctx@2/2:"b"]",
        "11-trailing-nl-added": "gap[ctx@1/1:"a"] || hunk[ctx@2/2:"b" | add@-/3:""]",
        "12-trailing-nl-removed": "gap[ctx@1/1:"a"] || hunk[ctx@2/2:"b" | del@3/-:""]",
        "13-crlf-mod": "hunk[ctx@1/1:"a" | del@2/-:"b" | add@-/2:"B" | ctx@3/3:"c"] || gap[ctx@4/4:""]",
        "14-cr-only-mod": "hunk[ctx@1/1:"a" | del@2/-:"b" | add@-/2:"B" | ctx@3/3:"c"]",
        "15-mixed-eol": "hunk[ctx@1/1:"a" | ctx@2/2:"b" | ctx@3/3:"c" | ctx@4/4:"d"]",
        "16-insert-head": "hunk[add@-/1:"a" | ctx@1/2:"b"] || gap[ctx@2/3:"c"]",
        "17-insert-mid": "hunk[ctx@1/1:"a" | add@-/2:"b" | ctx@2/3:"c"]",
        "18-insert-tail": "gap[ctx@1/1:"a"] || hunk[ctx@2/2:"b" | add@-/3:"c"]",
        "19-delete-head": "hunk[del@1/-:"a" | ctx@2/1:"b"] || gap[ctx@3/2:"c"]",
        "20-delete-mid": "hunk[ctx@1/1:"a" | del@2/-:"b" | ctx@3/2:"c"]",
        "21-delete-tail": "gap[ctx@1/1:"a"] || hunk[ctx@2/2:"b" | del@3/-:"c"]",
        "22-replace-equal-len": "hunk[del@1/-:"a" | del@2/-:"b" | del@3/-:"c" | add@-/1:"x" | add@-/2:"y" | add@-/3:"z"]",
        "23-replace-uneven": "hunk[ctx@1/1:"a" | del@2/-:"b" | del@3/-:"c" | add@-/2:"x"]",
        "24-duplicate-lines": "gap[ctx@1/1:"x"] || hunk[ctx@2/2:"x" | del@3/-:"x"]",
        "25-swap-adjacent": "hunk[del@1/-:"a" | ctx@2/1:"b" | add@-/2:"a"]",
        "26-blank-lines": "gap[ctx@1/1:"" | ctx@2/2:""] || hunk[ctx@3/3:"" | del@4/-:""]",
        "27-whitespace-only": "hunk[ctx@1/1:"a" | del@2/-:" " | add@-/2:""]",
        "28-tab-indent": "hunk[del@1/-:"\\ta" | add@-/1:"  a" | ctx@2/2:"b"]",
        "29-chinese": "hunk[ctx@1/1:"你好" | del@2/-:"世界" | add@-/2:"世界！"]",
        "30-emoji": "hunk[ctx@1/1:"🙂a" | del@2/-:"b" | ctx@3/2:"c"]",
        "31-trailing-space": "hunk[del@1/-:"a " | del@2/-:"b " | add@-/1:"a" | add@-/2:"b"]",
        "32-mixed-script": "gap[ctx@1/1:"中" | ctx@2/2:"English"] || hunk[ctx@3/3:"日本語" | add@-/4:""]",
      }
    `);
  });

  it('computeLineDiff', () => {
    // computeLineDiff 的入参签名是 (string | null, string)：after 的 null 与 '' 在 splitLines 内等价（都无行）。
    expect(goldens((c) => lineDiffSig(computeLineDiff(c.before, c.after ?? '')))).toMatchInlineSnapshot(`
      {
        "01-null-null": "rows((empty)) dels((empty))",
        "02-null-empty": "rows((empty)) dels((empty))",
        "03-empty-null": "rows((empty)) dels((empty))",
        "04-empty-empty": "rows((empty)) dels((empty))",
        "05-new-file": "rows(1:add,2:add,3:add) dels((empty))",
        "06-deleted-file": "rows((empty)) dels(1)",
        "07-single-same": "rows((empty)) dels((empty))",
        "08-single-mod-no-eol": "rows(1:mod) dels((empty))",
        "09-single-mod-eol": "rows(1:mod) dels((empty))",
        "10-equal-no-trailing-nl": "rows((empty)) dels((empty))",
        "11-trailing-nl-added": "rows(3:add) dels((empty))",
        "12-trailing-nl-removed": "rows((empty)) dels(2)",
        "13-crlf-mod": "rows(2:mod) dels((empty))",
        "14-cr-only-mod": "rows(2:mod) dels((empty))",
        "15-mixed-eol": "rows((empty)) dels((empty))",
        "16-insert-head": "rows(1:add) dels((empty))",
        "17-insert-mid": "rows(2:add) dels((empty))",
        "18-insert-tail": "rows(3:add) dels((empty))",
        "19-delete-head": "rows((empty)) dels(1)",
        "20-delete-mid": "rows((empty)) dels(2)",
        "21-delete-tail": "rows((empty)) dels(2)",
        "22-replace-equal-len": "rows(1:mod,2:mod,3:mod) dels((empty))",
        "23-replace-uneven": "rows(2:mod) dels((empty))",
        "24-duplicate-lines": "rows((empty)) dels(2)",
        "25-swap-adjacent": "rows(2:add) dels(1)",
        "26-blank-lines": "rows((empty)) dels(3)",
        "27-whitespace-only": "rows(2:mod) dels((empty))",
        "28-tab-indent": "rows(1:mod) dels((empty))",
        "29-chinese": "rows(2:mod) dels((empty))",
        "30-emoji": "rows((empty)) dels(2)",
        "31-trailing-space": "rows(1:mod,2:mod) dels((empty))",
        "32-mixed-script": "rows(4:add) dels((empty))",
      }
    `);
  });

  it('alignRows', () => {
    expect(goldens((c) => alignSig(alignRows(buildRows(c.before, c.after))))).toMatchInlineSnapshot(`
      {
        "01-null-null": "(empty)",
        "02-null-empty": "(empty)",
        "03-empty-null": "(empty)",
        "04-empty-empty": "(empty)",
        "05-new-file": "∅⇄add@-/1:"a" | ∅⇄add@-/2:"b" | ∅⇄add@-/3:"c"",
        "06-deleted-file": "del@1/-:"a"⇄∅ | del@2/-:"b"⇄∅ | del@3/-:"c"⇄∅",
        "07-single-same": "ctx@1/1:"a"⇄ctx@1/1:"a"",
        "08-single-mod-no-eol": "del@1/-:"a"⇄add@-/1:"b"",
        "09-single-mod-eol": "del@1/-:"a"⇄add@-/1:"b" | ctx@2/2:""⇄ctx@2/2:""",
        "10-equal-no-trailing-nl": "ctx@1/1:"a"⇄ctx@1/1:"a" | ctx@2/2:"b"⇄ctx@2/2:"b"",
        "11-trailing-nl-added": "ctx@1/1:"a"⇄ctx@1/1:"a" | ctx@2/2:"b"⇄ctx@2/2:"b" | ∅⇄add@-/3:""",
        "12-trailing-nl-removed": "ctx@1/1:"a"⇄ctx@1/1:"a" | ctx@2/2:"b"⇄ctx@2/2:"b" | del@3/-:""⇄∅",
        "13-crlf-mod": "ctx@1/1:"a"⇄ctx@1/1:"a" | del@2/-:"b"⇄add@-/2:"B" | ctx@3/3:"c"⇄ctx@3/3:"c" | ctx@4/4:""⇄ctx@4/4:""",
        "14-cr-only-mod": "ctx@1/1:"a"⇄ctx@1/1:"a" | del@2/-:"b"⇄add@-/2:"B" | ctx@3/3:"c"⇄ctx@3/3:"c"",
        "15-mixed-eol": "ctx@1/1:"a"⇄ctx@1/1:"a" | ctx@2/2:"b"⇄ctx@2/2:"b" | ctx@3/3:"c"⇄ctx@3/3:"c" | ctx@4/4:"d"⇄ctx@4/4:"d"",
        "16-insert-head": "∅⇄add@-/1:"a" | ctx@1/2:"b"⇄ctx@1/2:"b" | ctx@2/3:"c"⇄ctx@2/3:"c"",
        "17-insert-mid": "ctx@1/1:"a"⇄ctx@1/1:"a" | ∅⇄add@-/2:"b" | ctx@2/3:"c"⇄ctx@2/3:"c"",
        "18-insert-tail": "ctx@1/1:"a"⇄ctx@1/1:"a" | ctx@2/2:"b"⇄ctx@2/2:"b" | ∅⇄add@-/3:"c"",
        "19-delete-head": "del@1/-:"a"⇄∅ | ctx@2/1:"b"⇄ctx@2/1:"b" | ctx@3/2:"c"⇄ctx@3/2:"c"",
        "20-delete-mid": "ctx@1/1:"a"⇄ctx@1/1:"a" | del@2/-:"b"⇄∅ | ctx@3/2:"c"⇄ctx@3/2:"c"",
        "21-delete-tail": "ctx@1/1:"a"⇄ctx@1/1:"a" | ctx@2/2:"b"⇄ctx@2/2:"b" | del@3/-:"c"⇄∅",
        "22-replace-equal-len": "del@1/-:"a"⇄add@-/1:"x" | del@2/-:"b"⇄add@-/2:"y" | del@3/-:"c"⇄add@-/3:"z"",
        "23-replace-uneven": "ctx@1/1:"a"⇄ctx@1/1:"a" | del@2/-:"b"⇄add@-/2:"x" | del@3/-:"c"⇄∅",
        "24-duplicate-lines": "ctx@1/1:"x"⇄ctx@1/1:"x" | ctx@2/2:"x"⇄ctx@2/2:"x" | del@3/-:"x"⇄∅",
        "25-swap-adjacent": "del@1/-:"a"⇄∅ | ctx@2/1:"b"⇄ctx@2/1:"b" | ∅⇄add@-/2:"a"",
        "26-blank-lines": "ctx@1/1:""⇄ctx@1/1:"" | ctx@2/2:""⇄ctx@2/2:"" | ctx@3/3:""⇄ctx@3/3:"" | del@4/-:""⇄∅",
        "27-whitespace-only": "ctx@1/1:"a"⇄ctx@1/1:"a" | del@2/-:" "⇄add@-/2:""",
        "28-tab-indent": "del@1/-:"\\ta"⇄add@-/1:"  a" | ctx@2/2:"b"⇄ctx@2/2:"b"",
        "29-chinese": "ctx@1/1:"你好"⇄ctx@1/1:"你好" | del@2/-:"世界"⇄add@-/2:"世界！"",
        "30-emoji": "ctx@1/1:"🙂a"⇄ctx@1/1:"🙂a" | del@2/-:"b"⇄∅ | ctx@3/2:"c"⇄ctx@3/2:"c"",
        "31-trailing-space": "del@1/-:"a "⇄add@-/1:"a" | del@2/-:"b "⇄add@-/2:"b"",
        "32-mixed-script": "ctx@1/1:"中"⇄ctx@1/1:"中" | ctx@2/2:"English"⇄ctx@2/2:"English" | ctx@3/3:"日本語"⇄ctx@3/3:"日本語" | ∅⇄add@-/4:""",
      }
    `);
  });
});

// ------------------------------------------------------------------ 阈值 / 超长行 / 大文件

describe('DIFF_MAX_LINES 阈值与超长行', () => {
  it('超长单行（20000 字符）逐字节保留，不改写、不截断', () => {
    const long = 'x'.repeat(19_999) + 'y';
    expect(long).toHaveLength(20_000);
    expect(splitLines(long)).toEqual([long]);
    const same = buildRows(long, long);
    expect(same).toHaveLength(1);
    expect(same[0]).toEqual({ t: 'ctx', text: long, oldN: 1, newN: 1 });
    const changed = long.slice(0, -1) + 'z';
    expect(buildRows(long, changed)).toEqual([
      { t: 'del', text: long, oldN: 1 },
      { t: 'add', text: changed, newN: 1 },
    ]);
    expect(computeLineDiff(long, changed).rows.get(1)).toBe('mod');
    expect(foldRows(buildRows(long, changed)).map((s) => s.t)).toEqual(['hunk']);
  });

  it('等于 DIFF_MAX_LINES 仍走 LCS（不降级）', () => {
    const before = Array.from({ length: DIFF_MAX_LINES }, (_, i) => `L${i + 1}`).join('\n');
    const after = before.replace('L1500', 'L1500-changed');
    const rows = buildRows(before, after);
    expect(rows).toHaveLength(DIFF_MAX_LINES + 1);
    expect(rows[1498]).toEqual({ t: 'ctx', text: 'L1499', oldN: 1499, newN: 1499 });
    expect(rows[1499]).toEqual({ t: 'del', text: 'L1500', oldN: 1500 });
    expect(rows[1500]).toEqual({ t: 'add', text: 'L1500-changed', newN: 1500 });
    // 折叠后只展开改动块（上下文 3 行），大文件不整文件平铺。
    const segs = foldRows(rows);
    expect(segs.map((s) => s.t)).toEqual(['gap', 'hunk', 'gap']);
    expect(segs[1]!.rows).toHaveLength(8);
  });

  it('超过 DIFF_MAX_LINES 一行 → buildRows 降级为「全删 + 全增」', () => {
    const before = 'a\n'.repeat(DIFF_MAX_LINES) + 'a';
    const after = 'b\n'.repeat(DIFF_MAX_LINES) + 'b';
    const rows = buildRows(before, after);
    expect(rows).toHaveLength(2 * (DIFF_MAX_LINES + 1));
    expect(rows[0]).toEqual({ t: 'del', text: 'a', oldN: 1 });
    expect(rows[DIFF_MAX_LINES]).toEqual({ t: 'del', text: 'a', oldN: DIFF_MAX_LINES + 1 });
    expect(rows[DIFF_MAX_LINES + 1]).toEqual({ t: 'add', text: 'b', newN: 1 });
    expect(rows[rows.length - 1]).toEqual({ t: 'add', text: 'b', newN: DIFF_MAX_LINES + 1 });
  });

  it('超过阈值时 computeLineDiff 直接返回 EMPTY_LINE_DIFF（同一常量引用，不分配 dp）', () => {
    const big = 'x\n'.repeat(DIFF_MAX_LINES) + 'x';
    expect(computeLineDiff(big, 'x')).toBe(EMPTY_LINE_DIFF);
    expect(EMPTY_LINE_DIFF.rows.size).toBe(0);
    expect(EMPTY_LINE_DIFF.dels.size).toBe(0);
  });
});

describe('大文件热路径（5000 行）不卡死', () => {
  const LINE_COUNT = 5000;
  const before = Array.from({ length: LINE_COUNT }, (_, i) => `L${i + 1}`).join('\n');
  const after = before.replace('L2500', 'L2500-changed');

  it('buildRows 降级 + foldRows 折叠在宽松时限内返回（不阻塞 UI 线程级卡死）', () => {
    const t0 = performance.now();
    const rows = buildRows(before, after);
    const segs = foldRows(rows);
    const elapsed = performance.now() - t0;

    // 降级口径钉死：全删在前、全增在后，行号各自连续。
    expect(rows).toHaveLength(LINE_COUNT * 2);
    expect(rows.slice(0, LINE_COUNT).every((r, i) => r.t === 'del' && r.oldN === i + 1)).toBe(true);
    expect(rows.slice(LINE_COUNT).every((r, i) => r.t === 'add' && r.newN === i + 1)).toBe(true);
    expect(rows.find((r) => r.t === 'ctx')).toBeUndefined();
    // 无 ctx 行 → 连续的 del/add 归并成一个 hunk（不再二次分配 5000 段）。
    expect(segs).toHaveLength(1);
    expect(segs[0]!.t).toBe('hunk');
    expect(segs[0]!.rows).toHaveLength(LINE_COUNT * 2);
    // 宽松上限：仅拦「O(n·m) 级别爆炸」，正常实现约 10ms 量级。
    expect(elapsed).toBeLessThan(5_000);
  });

  it('5000 行 computeLineDiff 走降级短路（EMPTY_LINE_DIFF），不进入 LCS', () => {
    const t0 = performance.now();
    const d = computeLineDiff(before, after);
    const elapsed = performance.now() - t0;
    expect(d).toBe(EMPTY_LINE_DIFF);
    expect(elapsed).toBeLessThan(1_000);
  });

  it('5000 行 foldRows 对未改动（ctx）行序列是 O(n) 单 hunk', () => {
    const rows: Row[] = Array.from({ length: LINE_COUNT }, (_, i) => ({ t: 'ctx' as const, text: `L${i + 1}`, oldN: i + 1, newN: i + 1 }));
    const t0 = performance.now();
    const segs = foldRows(rows);
    const elapsed = performance.now() - t0;
    expect(segs).toHaveLength(1);
    expect(segs[0]!.rows).toHaveLength(LINE_COUNT);
    expect(elapsed).toBeLessThan(1_000);
  });
});
