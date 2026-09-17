/**
 * popupPlacement 单测：弹出窗专属策略（默认居中 / 参数装配）。
 *
 * 顶部条带可抓的几何判据已下沉到 ../windowPlacement（与主窗共用同一实现），
 * 其分支部覆盖在 windowPlacement.test.ts；本文件只钉弹出窗自己的那部分：
 *  1. 「从未弹出过」时的默认尺寸与居中；
 *  2. 条带高度取 36px 页签条、最小尺寸与 settings 消毒下限同口径（装配正确）；
 *  3. 真实回归场景（用户实测 y = -400）经本入口端到端得到可用窗口。
 */

import { describe, expect, it } from 'vitest';

import {
  POPUP_DEFAULT_HEIGHT, POPUP_DEFAULT_WIDTH, POPUP_MIN_HEIGHT, POPUP_MIN_WIDTH, POPUP_TABSTRIP_H,
  resolvePopupBounds, type PopupDisplay, type PopupRect,
} from './popupPlacement';

const MAIN: PopupRect = { x: 0, y: 0, width: 1024, height: 728 };
const SIDE: PopupRect = { x: 1024, y: 0, width: 1920, height: 1040 };
const displays: PopupDisplay[] = [
  { workArea: MAIN, primary: true },
  { workArea: SIDE, primary: false },
];

/** 与 popup.html 页签条同值；落位契约按它判断拖拽手柄是否可抓。 */
const POPUP_TABSTRIP_IN_HTML = 36;

/** 顶部页签条是否可抓（独立复算，不复用实现）。 */
function stripGrabbable(r: PopupRect, list: readonly PopupDisplay[] = displays): boolean {
  return list.some((d) => {
    const w = d.workArea;
    const overlapW = Math.min(r.x + r.width, w.x + w.width) - Math.max(r.x, w.x);
    const overlapH = Math.min(r.y + POPUP_TABSTRIP_H, w.y + w.height) - Math.max(r.y, w.y);
    return overlapW >= 100 && overlapH >= POPUP_TABSTRIP_H;
  });
}

describe('弹出窗参数装配', () => {
  it('条带高度与 popup.html 的 36px 页签条一致（两处漂移会让判据失准）', () => {
    expect(POPUP_TABSTRIP_H).toBe(POPUP_TABSTRIP_IN_HTML);
  });

  it('最小尺寸与 settings 消毒下限（200×150）同口径', () => {
    expect(POPUP_MIN_WIDTH).toBe(200);
    expect(POPUP_MIN_HEIGHT).toBe(150);
  });
});

describe('从未弹出过（saved = null）', () => {
  /** 大屏主显示器：默认 1120×800 能整块放下，用于验证居中数学。 */
  const BIG_MAIN: PopupRect = { x: 0, y: 0, width: 1920, height: 1040 };
  const BIG_SIDE: PopupRect = { x: 1920, y: 0, width: 1024, height: 728 };
  const bigScreen: PopupDisplay[] = [
    { workArea: BIG_MAIN, primary: true },
    { workArea: BIG_SIDE, primary: false },
  ];

  it('默认尺寸居中于主显示器', () => {
    const r = resolvePopupBounds(null, bigScreen);
    expect(r.width).toBe(POPUP_DEFAULT_WIDTH);
    expect(r.height).toBe(POPUP_DEFAULT_HEIGHT);
    // 居中：两侧余量差 ≤1px（奇数余量取整）
    expect(Math.abs((r.x - BIG_MAIN.x) - (BIG_MAIN.x + BIG_MAIN.width - (r.x + r.width)))).toBeLessThanOrEqual(1);
  });

  it('小主屏（1024×728）→ 默认尺寸封顶，不越界', () => {
    const r = resolvePopupBounds(null, displays);
    expect(r).toEqual({ x: 0, y: 0, width: MAIN.width, height: MAIN.height });
  });

  it('多屏时居中主显示器而非副屏', () => {
    expect(resolvePopupBounds(null, bigScreen).x).toBeLessThan(BIG_SIDE.x);
  });

  it('无显示器信息（理论不可达）→ 不死循环、不抛', () => {
    expect(() => resolvePopupBounds(null, [])).not.toThrow();
    expect(() => resolvePopupBounds({ x: 1, y: 2, width: 3, height: 4 }, [])).not.toThrow();
  });
});

describe('用户实测回归（顶部弹到视窗外，挪不动）', () => {
  it('y = -400 → 经本入口端到端得到条带可抓的窗口', () => {
    const r = resolvePopupBounds({ x: 100, y: -400, width: 1120, height: 800 }, displays);
    expect(stripGrabbable(r)).toBe(true);
    expect(r.y).toBeGreaterThanOrEqual(MAIN.y);
  });

  it('完全出屏（外接屏拔掉）→ 回可见工作区', () => {
    expect(stripGrabbable(resolvePopupBounds({ x: 5000, y: 5000, width: 900, height: 700 }, displays))).toBe(true);
  });

  it('合法位置原样复用（不无谓搬动用户窗口）', () => {
    const saved: PopupRect = { x: 120, y: 80, width: 900, height: 600 };
    expect(resolvePopupBounds(saved, displays)).toEqual(saved);
  });
});
