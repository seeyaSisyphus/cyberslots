/**
 * tooltipAnchor 单测（共享真源 src/shared/tooltipAnchor.ts）：
 * 覆盖锚定片段选择 —— 指针命中片段、指针落在片段缝隙（退回上一帧片段）、
 * 指针远离所有片段（取最近）、无指针（取首片）、空 rects（调用方回落
 * getBoundingClientRect）。
 *
 * 契约要点：可换行内联元素的 getBoundingClientRect() 是所有行片段的并集，
 * 直接用它会让 tooltip 飘到段落中部；这里必须优先选「指针所在的那一片」。
 */

import { describe, expect, it } from 'vitest';

import { isPointInRect, nearestRectIndex, pickAnchorRectIndex, type AnchorRectLike } from './tooltipAnchor';

/** 造一片矩形：左上角 + 尺寸。 */
function rect(left: number, top: number, width: number, height: number): AnchorRectLike {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

/** 折行链接的两片：第一片在行尾（900..940），第二片在下一行行首（280..420）。 */
const WRAPPED: AnchorRectLike[] = [rect(900, 640, 40, 20), rect(280, 670, 140, 20)];

describe('isPointInRect', () => {
  it('矩形内（含边界）为真，外为假', () => {
    const r = rect(10, 20, 100, 30);
    expect(isPointInRect({ x: 50, y: 30 }, r)).toBe(true);
    expect(isPointInRect({ x: 10, y: 20 }, r)).toBe(true);
    expect(isPointInRect({ x: 110, y: 50 }, r)).toBe(true);
    expect(isPointInRect({ x: 9.9, y: 30 }, r)).toBe(false);
    expect(isPointInRect({ x: 50, y: 50.1 }, r)).toBe(false);
  });
});

describe('nearestRectIndex', () => {
  it('取距离最短的一片；空列表返回 -1', () => {
    expect(nearestRectIndex(WRAPPED, { x: 300, y: 680 })).toBe(1);
    expect(nearestRectIndex(WRAPPED, { x: 910, y: 650 })).toBe(0);
    // 接缝处的点：离第一片（行尾）更近
    expect(nearestRectIndex(WRAPPED, { x: 800, y: 660 })).toBe(0);
    expect(nearestRectIndex([], { x: 0, y: 0 })).toBe(-1);
  });
});

describe('pickAnchorRectIndex — 折行内联元素锚定片段', () => {
  it('指针命中哪一片就用哪一片（而不是并集矩形）', () => {
    expect(pickAnchorRectIndex(WRAPPED, { x: 300, y: 680 })).toBe(1);
    expect(pickAnchorRectIndex(WRAPPED, { x: 910, y: 650 })).toBe(0);
  });

  it('指针落在两片之间的缝隙（未命中任何片段）时优先退回上一帧片段，否则取最近一片', () => {
    const gap = { x: 600, y: 600 };
    expect(pickAnchorRectIndex(WRAPPED, gap)).toBe(1); // 未命中且无上一帧 → 取最近的一片（此处是下一行行首）
    expect(pickAnchorRectIndex(WRAPPED, gap, 0)).toBe(0);
    expect(pickAnchorRectIndex(WRAPPED, gap, 1)).toBe(1);
  });

  it('preferredIndex 越界时忽略，继续按指针就近选择', () => {
    expect(pickAnchorRectIndex(WRAPPED, { x: 300, y: 680 }, 99)).toBe(1);
    expect(pickAnchorRectIndex(WRAPPED, { x: 300, y: 680 }, -1)).toBe(1);
  });

  it('无指针坐标时取首片（也绝不返回并集）', () => {
    expect(pickAnchorRectIndex(WRAPPED, null)).toBe(0);
    expect(pickAnchorRectIndex(WRAPPED, undefined, 1)).toBe(1);
  });

  it('空 rects 返回 -1（调用方回落 getBoundingClientRect）', () => {
    expect(pickAnchorRectIndex([], { x: 1, y: 2 })).toBe(-1);
    expect(pickAnchorRectIndex([], null, 0)).toBe(-1);
  });

  it('单片（块级元素/按钮）恒返回 0 —— 与旧行为等价', () => {
    const single = [rect(100, 200, 20, 20)];
    expect(pickAnchorRectIndex(single, { x: 110, y: 210 })).toBe(0);
    expect(pickAnchorRectIndex(single, { x: 500, y: 900 })).toBe(0);
    expect(pickAnchorRectIndex(single, null)).toBe(0);
  });
});
