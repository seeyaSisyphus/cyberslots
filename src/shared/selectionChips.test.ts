/**
 * @vitest-environment node
 *
 * selectionChips 共享纯逻辑测试：
 *  - 三类选区判定 / 行号标签 / 行数统计；
 *  - selectionChipMarker 与桌面 ChipInput 序列化格式逐字节一致
 *    （代码 `名#L起-止(路径)`、终端 `名 N 行(cwd)`、批注 `文案(url)`，zh/en 双语言）；
 *  - serializeAnnotationSelection 结构化块格式。
 */

import { describe, expect, it } from 'vitest';

import type { AnnotationSelection, ChatSelection, CodeSelection, TerminalSelection } from './types';
import {
  isAnnotationSelection,
  isCodeSelection,
  isTerminalSelection,
  selectionChipMarker,
  selectionLineCount,
  selectionRangeLabel,
  serializeAnnotationSelection,
  type SelectionChipLabelT,
} from './selectionChips';

const zhT: SelectionChipLabelT = (key, params) => {
  const table = { selLineCount: '{n} 行', annChipLabel: '页面批注：{text}' };
  let s = table[key];
  for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v));
  return s;
};
const enT: SelectionChipLabelT = (key, params) => {
  const table = { selLineCount: '{n} lines', annChipLabel: 'Page annotation: {text}' };
  let s = table[key];
  for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v));
  return s;
};

const codeSel: CodeSelection = { id: 's1', path: 'D:/p/main.ts', fileName: 'main.ts', ext: 'ts', startLine: 10, endLine: 20, text: 'x' };
const termSel: TerminalSelection = { id: 's2', termId: 't1', cwd: 'D:/p', fileName: 'p', text: 'l1\nl2\nl3\n' };
const annSel: AnnotationSelection = { id: 's3', kind: 'annotation', instruction: '改这个按钮', url: 'https://a.b/c', selector: '#btn' };

describe('判定与标签', () => {
  it('三类选区判别', () => {
    expect(isCodeSelection(codeSel)).toBe(true);
    expect(isTerminalSelection(termSel)).toBe(true);
    expect(isAnnotationSelection(annSel)).toBe(true);
    expect(isCodeSelection(termSel)).toBe(false);
    expect(isTerminalSelection(codeSel)).toBe(false);
  });

  it('selectionRangeLabel：单行 #L10，跨行 #L10-20', () => {
    expect(selectionRangeLabel({ startLine: 10, endLine: 10 })).toBe('#L10');
    expect(selectionRangeLabel({ startLine: 10, endLine: 20 })).toBe('#L10-20');
  });

  it('selectionLineCount：代码按行号区间，终端按快照换行，批注恒 1', () => {
    expect(selectionLineCount(codeSel)).toBe(11);
    expect(selectionLineCount(termSel)).toBe(3);
    expect(selectionLineCount(annSel)).toBe(1);
  });
});

describe('selectionChipMarker 标记构建', () => {
  it('代码选区：名#L起-止(路径)', () => {
    const ref = selectionChipMarker(codeSel, zhT);
    expect(ref).toMatchObject({ id: 's1', kind: 'code', name: 'main.ts', rangeLabel: '#L10-20', path: 'D:/p/main.ts' });
    expect(ref.marker).toBe('main.ts#L10-20(D:/p/main.ts)');
  });

  it('终端选区：名 N 行(cwd)（副标签前导空格并入）', () => {
    const zh = selectionChipMarker(termSel, zhT);
    expect(zh.marker).toBe('p 3 行(D:/p)');
    const en = selectionChipMarker(termSel, enT);
    expect(en.marker).toBe('p 3 lines(D:/p)');
  });

  it('页面批注：文案(url)（zh/en 文案分流）', () => {
    expect(selectionChipMarker(annSel, zhT).marker).toBe('页面批注：改这个按钮(https://a.b/c)');
    expect(selectionChipMarker(annSel, enT).marker).toBe('Page annotation: 改这个按钮(https://a.b/c)');
  });
});

describe('serializeAnnotationSelection', () => {
  it('结构化块含 Request/Target/Page，无 box 时省略 Box 行', () => {
    const out = serializeAnnotationSelection(annSel);
    expect(out).toContain('<browser-annotation>');
    expect(out).toContain('Request: 改这个按钮');
    expect(out).toContain('Target: #btn');
    expect(out).toContain('Page: https://a.b/c');
    expect(out).not.toContain('Box:');
    expect(out.trim().endsWith('</browser-annotation>')).toBe(true);
  });

  it('有 box 时输出取整坐标行', () => {
    const out = serializeAnnotationSelection({ ...annSel, box: { x: 1.4, y: 2.6, width: 100.2, height: 50.8 } });
    expect(out).toContain('Box: 1,3 100×51 (CSS px)');
  });
});
