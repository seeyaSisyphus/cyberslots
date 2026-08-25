// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';

import { buildSelectionHighlight } from './FilePreview';
import { Decoration } from '@codemirror/view';

/** 把 DecorationSet 迭代成可断言的 [from,to,cls] 三元组数组。 */
function toItems(st: EditorState): Array<[number, number, string]> {
  const iter = buildSelectionHighlight(st).iter();
  const out: Array<[number, number, string]> = [];
  while (iter.value) {
    // Decoration 的 spec 是联合类型，Mark/Line 都带 class；instanceof 收窄替代裸 cast。
    const d = iter.value;
    const cls = d instanceof Decoration ? String(d.spec.class) : 'unknown';
    out.push([iter.from, iter.to, cls]);
    iter.next();
  }
  return out;
}

const state = (doc: string, anchor: number, head?: number): EditorState =>
  EditorState.create({ doc, selection: { anchor, head: head ?? anchor } });

describe('buildSelectionHighlight（编辑态选区装饰）', () => {
  it('光标无选区 → 无任何装饰', () => {
    expect(toItems(state('abc\ndef', 0))).toEqual([]);
  });

  it('单行选区（从行首拖选）→ mark 覆盖 [range.from, 内容末尾]，不含行末空白；光标行加 cursor deco', () => {
    // doc: 'abc\ndef   \nghi'，行 2 = 'def   '（4-10），选 [4,7)。
    // head=7 仍在行 2 → 行 2 是 cursor 行：先 line deco [4,4]，再 mark [4,7)。
    // 尾随 3 空格被裁剪：mark 只到 7 而非 10。
    expect(toItems(state('abc\ndef   \nghi', 4, 7))).toEqual([
      [4, 4, 'cm-cursor-in-selection'],
      [4, 7, 'cm-selected-mark'],
    ]);
  });

  it('行内中段拖选 → 只高亮选中段，不整行变色（VSCode 式字符级选区，回归用例）', () => {
    // doc: 'abcdef'，选 [2,5)（'cde'）。旧行为会整行 mark [0,6)；现在精确覆盖 [2,5)。
    // head=5 在行 1 且行 1 在选区内 → 先 cursor line deco 再 mark。
    expect(toItems(state('abcdef', 2, 5))).toEqual([
      [0, 0, 'cm-cursor-in-selection'],
      [2, 5, 'cm-selected-mark'],
    ]);
  });

  it('多行选区末行 → mark 止于 range.to，而非行内容末尾', () => {
    // doc: 'ab\t\t\ncd'：行 1='ab\t\t'(0-4)，行 2='cd'(5-7)。选 [0,6)。
    // head=6 → 行 2。装饰：行 1 mark [0,2)（tab 裁掉）、行 2 line deco + mark [5,6)
    // （末行止于 range.to=6，'d' 未选中不高亮）。
    expect(toItems(state('ab\t\t\ncd', 0, 6))).toEqual([
      [0, 2, 'cm-selected-mark'],
      [5, 5, 'cm-cursor-in-selection'],
      [5, 6, 'cm-selected-mark'],
    ]);
  });

  it('整行选到换行符 → 换行后一行无字符被选中，不再出 mark（仅 cursor deco）', () => {
    // doc: 'abc\ndef'，选 [0,4)（'abc\n'）。lineAt(4)=行 2，但 range.to=4 = 行 2 行首
    // → 行 2 区间为空不出 mark；head=4 → 行 2 仅 cursor 行指示。
    expect(toItems(state('abc\ndef', 0, 4))).toEqual([
      [0, 3, 'cm-selected-mark'],
      [4, 4, 'cm-cursor-in-selection'],
    ]);
  });

  it('纯空白行被选中 → 该行无 mark（contentEnd=0）', () => {
    // doc: 'a\n   \nb'（长度 7）。选 [0,7] 全选。行 2='   ' 裁完无 mark。
    // head=7 = doc 末尾 → 行 3 cursor 行。
    expect(toItems(state('a\n   \nb', 0, 7))).toEqual([
      [0, 1, 'cm-selected-mark'],
      [6, 6, 'cm-cursor-in-selection'],
      [6, 7, 'cm-selected-mark'],
    ]);
  });

  it('光标行在选区内且非首行 → line deco 先于 mark（CM 顺序契约）', () => {
    // doc: 'abc\ndef'，选 [0,5)。head=5 → 行 2；末行 mark 止于 range.to=5。
    expect(toItems(state('abc\ndef', 0, 5))).toEqual([
      [0, 3, 'cm-selected-mark'],
      [4, 4, 'cm-cursor-in-selection'],
      [4, 5, 'cm-selected-mark'],
    ]);
  });

  it('光标行是选区起始行 → cursor line deco 落在起始行', () => {
    // anchor=4（行 2 起），head=0（光标回到行 1）：head 行 = 行 1 在选区内。
    const items = toItems(state('abc\ndef', 4, 0));
    expect(items.find((i) => i[2] === 'cm-cursor-in-selection')).toEqual([0, 0, 'cm-cursor-in-selection']);
  });

  it('多 range 第二 range 不产生 cursor deco（main 决定 head 行）', () => {
    // main = range(0,1)：head=1 → 行 1（被 main 覆盖）→ cursor deco 在行 1。
    // range B (4,4) 是空 range 不高亮；其位置不影响 head 行。
    // 多 range 需要 allowMultipleSelections 扩展（basicSetup 的 drawSelection 内含），
    // 否则 EditorState.create 会把多 range 压成单 range。
    const s = EditorState.create({
      doc: 'a\nb\nc',
      extensions: EditorState.allowMultipleSelections.of(true),
      selection: EditorSelection.create([EditorSelection.range(0, 1), EditorSelection.range(4, 4)]),
    });
    expect(toItems(s)).toEqual([
      [0, 0, 'cm-cursor-in-selection'],
      [0, 1, 'cm-selected-mark'],
    ]);
  });

  it('多 range 重叠行去重 → 每行只一个 mark；末行无实际选中字符则无 mark', () => {
    // doc: 'abc\ndef\nghi'。main range [0,4) 覆盖行 1-2，range B [0,3) 覆盖行 1（重复）。
    // head=4 → lineAt(4)=行 2 → cursor deco 在行 2。main 的 range.to=4=行 2 行首 →
    // 行 2 区间为空不出 mark（去重后 B 不触达行 2，无法补位）。
    const s = EditorState.create({
      doc: 'abc\ndef\nghi',
      extensions: EditorState.allowMultipleSelections.of(true),
      selection: EditorSelection.create([EditorSelection.range(0, 4), EditorSelection.range(0, 3)]),
    });
    expect(toItems(s)).toEqual([
      [0, 3, 'cm-selected-mark'],
      [4, 4, 'cm-cursor-in-selection'],
    ]);
  });

  it('多 range 各行按文档位置升序输出（RangeSetBuilder 契约）', () => {
    // CM 要求 ranges 有序传入；本用例验证两个不相邻 range（行 1 与行 3）的
    // 装饰输出按位置升序、行 2 不被高亮。head=2 → 行 1 → cursor deco 在行 1。
    const s = EditorState.create({
      doc: 'aa\nbb\ncc',
      extensions: EditorState.allowMultipleSelections.of(true),
      selection: EditorSelection.create([EditorSelection.range(0, 2), EditorSelection.range(6, 8)]),
    });
    expect(toItems(s)).toEqual([
      [0, 0, 'cm-cursor-in-selection'],
      [0, 2, 'cm-selected-mark'],
      [6, 8, 'cm-selected-mark'],
    ]);
  });
});
