/**
 * changeStats 单测 —— 「+N/−N」列宽口径（双端唯一真源）。
 *
 * 守护的是 AGENTS.md 第 12/37 条那套已实测收口的对齐契约：列宽按「符号位 + 数字」
 * 整串长度取最大，空清单保底 2ch、DiffStat 单行兜底 4ch。列宽算错就会复现
 * 「单数幽灵空格膨胀 / 三位数挤推列错位」。
 */

import { describe, expect, it } from 'vitest';

import { changeStatCh } from './changeStats';

describe('changeStatCh — 统计列宽（ch）', () => {
  it('空清单保底 minCh（缺省 2ch）', () => {
    expect(changeStatCh([])).toEqual({ addsCh: 2, delsCh: 2 });
    expect(changeStatCh([], 4)).toEqual({ addsCh: 4, delsCh: 4 });
  });

  it('取整串最大长度（符号位计入：+12 → 3ch）', () => {
    expect(changeStatCh([{ adds: 1, dels: 0 }])).toEqual({ addsCh: 2, delsCh: 2 });
    expect(changeStatCh([{ adds: 12, dels: 345 }])).toEqual({ addsCh: 3, delsCh: 4 });
  });

  it('两列各自取最大值，互不影响（增删不对称）', () => {
    const ch = changeStatCh([
      { adds: 1234, dels: 1 },
      { adds: 2, dels: 99 },
    ]);
    expect(ch).toEqual({ addsCh: 5, delsCh: 3 });
  });

  it('不因 minCh 之上无变化而收缩：多行时以最长行为准', () => {
    expect(changeStatCh([{ adds: 0, dels: 0 }, { adds: 100, dels: 0 }])).toEqual({ addsCh: 4, delsCh: 2 });
  });
});
