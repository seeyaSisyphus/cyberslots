import { describe, expect, it } from 'vitest';

import {
  chunkPathspecs,
  DEFAULT_PATHSPEC_MAX_CHARS,
  DEFAULT_PATHSPEC_MAX_PATHS,
  DEFAULT_SINGLE_PATHSPEC_MAX_CHARS,
  fitsSinglePathspec,
  parsePorcelainV1Z,
  PathspecTooLongError,
} from './gitPathspec';

describe('chunkPathspecs', () => {
  it('空列表返回空数组，并保持大小写与空白原样不变', () => {
    expect(chunkPathspecs([])).toEqual([]);
    const input = ['Src/CamelCase.ts', 'dir/ lead and trail '];
    expect(chunkPathspecs(input)).toEqual([input]);
  });

  it('默认受 100 条数量闸与 12000 字符闸双重限制（每条按 length + 3 计）', () => {
    const manyShort = Array.from({ length: DEFAULT_PATHSPEC_MAX_PATHS + 5 }, (_, i) => `a${i}`);
    const byCount = chunkPathspecs(manyShort);
    expect(byCount).toHaveLength(2);
    expect(byCount[0]).toHaveLength(DEFAULT_PATHSPEC_MAX_PATHS);
    expect(byCount[1]).toHaveLength(5);

    // 3 条各长 3997：3 * (3997 + 3) = 12000 恰好落在一批，第 4 条开启下一批。
    const exactFit = ['x'.repeat(3997), 'y'.repeat(3997), 'z'.repeat(3997)];
    expect(chunkPathspecs(exactFit)).toHaveLength(1);
    const overflow = [...exactFit, 'w'];
    const byChars = chunkPathspecs(overflow);
    expect(byChars).toHaveLength(2);
    expect(byChars[0]).toEqual(exactFit);
    expect(byChars[1]).toEqual(['w']);
    expect(DEFAULT_PATHSPEC_MAX_CHARS).toBe(12_000);
  });

  it('支持 prefixArgs / prefixChars 计入每批字符预算', () => {
    const items = ['aaaa', 'bbbb', 'cccc']; // 每项 4 + 3 = 7
    // prefixArgs: ['git', 'status', '--'] -> 6 + 9 + 5 = 20；maxChars = 35 -> 每批最多装 2 项 (20 + 14 = 34 <= 35)
    const chunks = chunkPathspecs(items, {
      maxChars: 35,
      prefixArgs: ['git', 'status', '--'],
    });
    expect(chunks).toEqual([['aaaa', 'bbbb'], ['cccc']]);

    const byPrefixChars = chunkPathspecs(items, { maxChars: 30, prefixChars: 20 });
    expect(byPrefixChars).toEqual([['aaaa'], ['bbbb'], ['cccc']]);
  });

  it('单条路径超过默认 4096 上限或叠前缀超过 maxChars 时显式抛 PathspecTooLongError', () => {
    expect(fitsSinglePathspec('a'.repeat(DEFAULT_SINGLE_PATHSPEC_MAX_CHARS))).toBe(true);
    expect(fitsSinglePathspec('a'.repeat(DEFAULT_SINGLE_PATHSPEC_MAX_CHARS + 1))).toBe(false);

    expect(() => chunkPathspecs(['a'.repeat(DEFAULT_SINGLE_PATHSPEC_MAX_CHARS + 1)])).toThrow(
      PathspecTooLongError,
    );
    expect(() =>
      chunkPathspecs(['a'.repeat(10)], { maxChars: 20, prefixChars: 10 }),
    ).toThrow(PathspecTooLongError);
  });

  it('校验非法的配置参数', () => {
    expect(() => chunkPathspecs([], { maxPaths: 0 })).toThrow(RangeError);
    expect(() => chunkPathspecs([], { maxChars: 0 })).toThrow(RangeError);
    expect(() => chunkPathspecs([], { maxSinglePathChars: 0 })).toThrow(RangeError);
    expect(() => chunkPathspecs([], { prefixChars: -1 })).toThrow(RangeError);
  });
});

describe('parsePorcelainV1Z', () => {
  it('空输入与末尾空分段安全返回', () => {
    expect(parsePorcelainV1Z('')).toEqual([]);
    expect(parsePorcelainV1Z('\0')).toEqual([]);
  });

  it('严格保留 slice(3) 原貌（含前导/尾随空格与 " -> " 字面量）', () => {
    const out = [
      ' M  leading.ts',
      '?? trailing.ts  ',
      'M  a -> b.ts',
      'D  removed.ts',
      '',
    ].join('\0');

    expect(parsePorcelainV1Z(out)).toEqual([
      { xy: ' M', path: ' leading.ts' },
      { xy: '??', path: 'trailing.ts  ' },
      { xy: 'M ', path: 'a -> b.ts' },
      { xy: 'D ', path: 'removed.ts' },
    ]);
  });

  it('正确解析 R/C 记录双段字段，不把 origPath 误解析为独立记录', () => {
    const out = [
      'R  new name.ts',
      'M  looks/like/record.ts',
      'RM dst/after.ts',
      'src/before.ts',
      'C  copied.ts',
      'origin.ts',
      '?? untracked.ts',
      '',
    ].join('\0');

    expect(parsePorcelainV1Z(out)).toEqual([
      { xy: 'R ', path: 'new name.ts', origPath: 'M  looks/like/record.ts' },
      { xy: 'RM', path: 'dst/after.ts', origPath: 'src/before.ts' },
      { xy: 'C ', path: 'copied.ts', origPath: 'origin.ts' },
      { xy: '??', path: 'untracked.ts' },
    ]);
  });

  it('rejectRenames: true 时遇到 R/C 记录立即抛错', () => {
    expect(() => parsePorcelainV1Z('R  new.ts\0old.ts\0', { rejectRenames: true })).toThrow(
      /rename\/copy/i,
    );
    expect(() => parsePorcelainV1Z('C  copy.ts\0src.ts\0', { rejectRenames: true })).toThrow(
      /rename\/copy/i,
    );
    expect(parsePorcelainV1Z('M  ok.ts\0', { rejectRenames: true })).toEqual([
      { xy: 'M ', path: 'ok.ts' },
    ]);
  });

  it('跳过过短或缺少分隔空格的畸形记录', () => {
    const out = ['ab', 'M!bad', 'M  good.ts', ''].join('\0');
    expect(parsePorcelainV1Z(out)).toEqual([{ xy: 'M ', path: 'good.ts' }]);
  });
});
