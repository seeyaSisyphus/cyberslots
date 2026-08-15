/**
 * changeStats 单测：变更统计列宽（ch）—— 表头合计 + 全部 tracked 行一起取
 * 「+N」「−N」整串最大长度；− 数很长时 + 列整体让位（两列独立取最大）。
 */

import { describe, expect, it } from 'vitest';

import { changeStatCh } from './changeStats';

describe('changeStatCh', () => {
  it('空清单保底「+0」「-0」宽度（2ch）', () => {
    expect(changeStatCh([])).toEqual({ addsCh: 2, delsCh: 2 });
  });

  it('符号位计入列宽，两列各自独立取最大', () => {
    expect(changeStatCh([{ adds: 2, dels: 9 }])).toEqual({ addsCh: 2, delsCh: 2 });
    // 「+123123」= 符号 + 6 位 = 7ch，− 列不受 + 数位数影响。
    expect(changeStatCh([{ adds: 123123, dels: 4 }])).toEqual({ addsCh: 7, delsCh: 2 });
    // − 数很长时只有 − 列变宽（+ 列整体左移让位）。
    expect(changeStatCh([{ adds: 2, dels: 123123 }])).toEqual({ addsCh: 2, delsCh: 7 });
  });

  it('多行混排：列宽由最长者决定（+2 对 +123123 个位对齐）', () => {
    expect(
      changeStatCh([
        { adds: 2, dels: 30 },
        { adds: 123123, dels: 4 },
      ]),
    ).toEqual({ addsCh: 7, delsCh: 3 });
  });

  it('表头合计与逐行一起参与取最大', () => {
    const rows = [
      { adds: 3, dels: 1 },
      { adds: 20, dels: 5 },
    ];
    const total = { adds: 23, dels: 6 };
    expect(changeStatCh([...rows, total])).toEqual({ addsCh: 3, delsCh: 2 });
  });
});
