/**
 * @vitest-environment node
 *
 * fileChips 共享纯逻辑测试：
 *  - fileChipMarker 与桌面 ChipInput.serialize 的 `名(路径)` 格式逐字节一致；
 *  - splitTextByMarkers / splitFileChipMarkers 的贪心扫描语义（无命中 → null）；
 *  - extractFileChips 回填还原（去标记 + 重建胶囊）；
 *  - composeWithFileChips 发送拼装（标记整行追加末尾）。
 */

import { describe, expect, it } from 'vitest';

import {
  composeWithFileChips,
  extractFileChips,
  fileChipMarker,
  fileChipName,
  splitFileChipMarkers,
  splitTextByMarkers,
  type DraftFileChip,
  type FileChipSegment,
} from './fileChips';

describe('fileChipName / fileChipMarker', () => {
  it('正反斜杠通吃取基名', () => {
    expect(fileChipName('D:/proj/src/main.ts')).toBe('main.ts');
    expect(fileChipName('D:\\proj\\src\\main.ts')).toBe('main.ts');
    expect(fileChipName('/home/u/a/b.txt')).toBe('b.txt');
  });

  it('标记格式为 名(路径)', () => {
    expect(fileChipMarker('D:/proj/src/main.ts')).toBe('main.ts(D:/proj/src/main.ts)');
  });
});

describe('splitTextByMarkers', () => {
  const markers = [
    { marker: 'a.ts(/r/a.ts)', seg: { type: 'file' as const, name: 'a.ts', path: '/r/a.ts' } },
    { marker: 'b.ts(/r/b.ts)', seg: { type: 'file' as const, name: 'b.ts', path: '/r/b.ts' } },
  ];

  it('无命中返回 null', () => {
    expect(splitTextByMarkers('普通正文没有标记', markers)).toBeNull();
    expect(splitTextByMarkers('', markers)).toBeNull();
    expect(splitTextByMarkers('text', [])).toBeNull();
  });

  it('命中切分为文本/胶囊段，含首尾文本', () => {
    const out = splitTextByMarkers('看看 a.ts(/r/a.ts) 和\nb.ts(/r/b.ts) 结尾', markers);
    expect(out).toEqual([
      { type: 'text', text: '看看 ' },
      { type: 'file', name: 'a.ts', path: '/r/a.ts' },
      { type: 'text', text: ' 和\n' },
      { type: 'file', name: 'b.ts', path: '/r/b.ts' },
      { type: 'text', text: ' 结尾' },
    ]);
  });

  it('同路径多次引用逐段命中', () => {
    const out = splitFileChipMarkers('a.ts(/r/a.ts)\na.ts(/r/a.ts)', ['/r/a.ts']);
    expect(out).toEqual([
      { type: 'file', name: 'a.ts', path: '/r/a.ts' },
      { type: 'text', text: '\n' },
      { type: 'file', name: 'a.ts', path: '/r/a.ts' },
    ]);
  });

  it('正文里普通括号文本不误判（未知路径不命中）', () => {
    expect(splitFileChipMarkers('请看 main.ts(随便写的)', ['/r/main.ts'])).toBeNull();
  });
});

describe('extractFileChips', () => {
  it('摘除末尾标记并重建胶囊，正文 trim', () => {
    const { text, chips } = extractFileChips('帮我看下\n\nmain.ts(D:/p/main.ts)\nutil.ts(D:/p/util.ts)', ['D:/p/main.ts', 'D:/p/util.ts']);
    expect(text).toBe('帮我看下');
    expect(chips).toEqual([
      { name: 'main.ts', path: 'D:/p/main.ts' },
      { name: 'util.ts', path: 'D:/p/util.ts' },
    ]);
  });

  it('无命中时正文原样、胶囊为空', () => {
    const { text, chips } = extractFileChips('普通文本', ['D:/p/a.ts']);
    expect(text).toBe('普通文本');
    expect(chips).toEqual([]);
  });

  it('同路径重复引用只摘首个（与切分命中口径一致）', () => {
    const { text, chips } = extractFileChips('a.ts(/r/a.ts)\na.ts(/r/a.ts)', ['/r/a.ts']);
    expect(chips).toEqual([{ name: 'a.ts', path: '/r/a.ts' }]);
    expect(text).toBe('a.ts(/r/a.ts)');
  });
});

describe('composeWithFileChips', () => {
  it('空胶囊原样返回', () => {
    expect(composeWithFileChips('正文', [])).toBe('正文');
  });

  it('有正文时标记以整行块前置开头', () => {
    expect(composeWithFileChips('看下这两个', [{ name: 'a.ts', path: '/r/a.ts' }, { name: 'b.ts', path: '/r/b.ts' }])).toBe(
      'a.ts(/r/a.ts)\nb.ts(/r/b.ts)\n\n看下这两个',
    );
  });

  it('空正文时纯标记', () => {
    expect(composeWithFileChips('  ', [{ name: 'a.ts', path: '/r/a.ts' }])).toBe('a.ts(/r/a.ts)');
  });

  it('compose → extract 往返还原', () => {
    const chips = [
      { name: 'a.ts', path: '/r/a.ts' },
      { name: 'b.ts', path: '/r/b.ts' },
    ];
    const composed = composeWithFileChips('问题', chips);
    const { text, chips: restored } = extractFileChips(composed, chips.map((c) => c.path));
    expect(text).toBe('问题');
    expect(restored).toEqual(chips);
  });

  it('DraftFileChip 与 FileChipSegment 支持可选 dir 字段且保持向后兼容', () => {
    const dirChip: DraftFileChip = { name: 'src', path: '/r/src', dir: true };
    const seg: FileChipSegment = { type: 'file', name: 'src', path: '/r/src', dir: true };
    expect(dirChip.dir).toBe(true);
    expect(seg.dir).toBe(true);

    const composed = composeWithFileChips('看看这个目录', [dirChip]);
    expect(composed).toBe('src(/r/src)\n\n看看这个目录');
    const restored = extractFileChips(composed, ['/r/src']);
    expect(restored).toEqual({ text: '看看这个目录', chips: [{ name: 'src', path: '/r/src' }] });
    expect(splitFileChipMarkers(composed, ['/r/src'])).toEqual([
      { type: 'file', name: 'src', path: '/r/src' },
      { type: 'text', text: '\n\n看看这个目录' },
    ]);
  });
});
