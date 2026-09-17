/**
 * windowPlacement 单测：顶部自绘条带可抓是硬契约（主窗与内置浏览器弹出窗共用）。
 *
 * 回归背景（2026-09-17 用户报告「偶尔顶部弹到视窗外，这都没法挪动位置了」）：
 * 两处窗口都是 titleBarStyle:'hidden' + 顶部自绘拖拽条（主窗 40px `.drag` /
 * 弹出窗 36px 页签条）。旧判据「与任一屏有任意交集即可见」在 y 为负时仍放行，
 * 交集落在窗口底部，顶部手柄整条悬空 → 窗口永久失联。
 */

import { describe, expect, it } from 'vitest';

import {
  ensureTopStripVisible, fitIntoWorkArea, hostWorkArea,
  topStripGrabbable, TOP_STRIP_GRAB_MIN_WIDTH,
  type PlacementConstraints, type Rect, type WorkAreaDisplay,
} from './windowPlacement';

const MAIN: Rect = { x: 0, y: 0, width: 1024, height: 728 };
const SIDE: Rect = { x: 1024, y: 0, width: 1920, height: 1040 };

const displays: WorkAreaDisplay[] = [
  { workArea: MAIN, primary: true },
  { workArea: SIDE, primary: false },
];

/** 弹出窗约束。 */
const POPUP: PlacementConstraints = { stripHeight: 36, minWidth: 200, minHeight: 150 };
/** 主窗约束。 */
const MAIN_WIN: PlacementConstraints = { stripHeight: 40, minWidth: 400, minHeight: 300 };

describe('topStripGrabbable — 条带判据', () => {
  it('完整落在工作区内 → 可抓', () => {
    expect(topStripGrabbable({ x: 100, y: 50, width: 800, height: 600 }, POPUP.stripHeight, displays)).toBe(true);
  });

  it('顶边为负（条带整条出屏）→ 不可抓', () => {
    expect(topStripGrabbable({ x: 100, y: -400, width: 1120, height: 800 }, POPUP.stripHeight, displays)).toBe(false);
  });

  it('只出屏一条（y = -10，36px 条带剩 26px）→ 不可抓（手柄必须整条可见）', () => {
    expect(topStripGrabbable({ x: 0, y: -10, width: 800, height: 600 }, POPUP.stripHeight, displays)).toBe(false);
  });

  it('侧向只剩窄条（<100px）→ 不可抓', () => {
    expect(topStripGrabbable({ x: -750, y: 100, width: 800, height: 600 }, POPUP.stripHeight, displays)).toBe(false);
  });

  it('底部出屏但条带完整 → 可抓（还能拖回来，不该被搬）', () => {
    expect(topStripGrabbable({ x: 0, y: 100, width: 800, height: 3000 }, POPUP.stripHeight, displays)).toBe(true);
  });

  it('横跨两屏且条带完整 → 可抓', () => {
    expect(topStripGrabbable({ x: 900, y: 50, width: 1200, height: 700 }, POPUP.stripHeight, displays)).toBe(true);
  });

  it('放在上方副屏导致的负 y 但条带在那块屏上完整 → 可抓（不该被搬回主屏）', () => {
    const above: WorkAreaDisplay[] = [
      { workArea: MAIN, primary: true },
      { workArea: { x: 0, y: -1080, width: 1920, height: 1080 }, primary: false },
    ];
    const win: Rect = { x: 200, y: -1000, width: 1200, height: 800 };
    expect(topStripGrabbable(win, POPUP.stripHeight, above)).toBe(true);
    expect(ensureTopStripVisible(win, above, POPUP)).toEqual(win);
  });

  it('条带宽度恰为阈值（100px）→ 可抓；99px → 不可抓', () => {
    expect(topStripGrabbable({ x: -700, y: 0, width: 800, height: 600 }, POPUP.stripHeight, displays)).toBe(true);
    expect(topStripGrabbable({ x: -701, y: 0, width: 800, height: 600 }, POPUP.stripHeight, displays)).toBe(false);
    expect(TOP_STRIP_GRAB_MIN_WIDTH).toBe(100);
  });
});

describe('hostWorkArea — 显示器归属', () => {
  it('交集最大的胜出', () => {
    expect(hostWorkArea({ x: 1100, y: 100, width: 800, height: 600 }, displays)).toEqual(SIDE);
    expect(hostWorkArea({ x: 100, y: 100, width: 800, height: 600 }, displays)).toEqual(MAIN);
  });

  it('完全无交集（外接屏拔掉）→ 回主屏', () => {
    expect(hostWorkArea({ x: 9000, y: 9000, width: 800, height: 600 }, displays)).toEqual(MAIN);
  });
});

describe('fitIntoWorkArea — 先封顶尺寸再夹位置', () => {
  it('尺寸超工作区 → 封顶且右下角不越界', () => {
    const r = fitIntoWorkArea({ x: 0, y: 0, width: 4000, height: 3000 }, MAIN, POPUP);
    expect(r.width).toBe(MAIN.width);
    expect(r.height).toBe(MAIN.height);
    expect(r.x + r.width).toBeLessThanOrEqual(MAIN.x + MAIN.width);
    expect(r.y + r.height).toBeLessThanOrEqual(MAIN.y + MAIN.height);
  });

  it('尺寸低于下限 → 抬到下限', () => {
    const r = fitIntoWorkArea({ x: 10, y: 10, width: 30, height: 20 }, MAIN, MAIN_WIN);
    expect(r.width).toBe(MAIN_WIN.minWidth);
    expect(r.height).toBe(MAIN_WIN.minHeight);
  });
});

describe('ensureTopStripVisible — 只修真失联的窗口', () => {
  it('用户实测 y = -400 → 拉回，条带可抓', () => {
    const r = ensureTopStripVisible({ x: 100, y: -400, width: 1120, height: 800 }, displays, POPUP);
    expect(topStripGrabbable(r, POPUP.stripHeight, displays)).toBe(true);
    expect(r.y).toBeGreaterThanOrEqual(MAIN.y);
  });

  it('主窗同场景（y = -500，40px 标题条）→ 拉回', () => {
    const r = ensureTopStripVisible({ x: 100, y: -500, width: 1200, height: 600 }, displays, MAIN_WIN);
    expect(topStripGrabbable(r, MAIN_WIN.stripHeight, displays)).toBe(true);
    expect(r.y).toBeGreaterThanOrEqual(0);
  });

  it('完全出屏 → 回主屏且条带可抓', () => {
    const r = ensureTopStripVisible({ x: 5000, y: 5000, width: 800, height: 600 }, displays, POPUP);
    expect(topStripGrabbable(r, POPUP.stripHeight, displays)).toBe(true);
    expect(r.x).toBeGreaterThanOrEqual(MAIN.x);
  });

  it('副屏上的失效窗口留在副屏（不被拽回主屏）', () => {
    const r = ensureTopStripVisible({ x: 1100, y: -200, width: 800, height: 600 }, displays, POPUP);
    expect(r.x).toBeGreaterThanOrEqual(SIDE.x);
    expect(topStripGrabbable(r, POPUP.stripHeight, displays)).toBe(true);
  });

  it('合法摆放原样返回（含出底与跨屏）', () => {
    const valid: Rect = { x: 120, y: 80, width: 900, height: 600 };
    expect(ensureTopStripVisible(valid, displays, POPUP)).toEqual(valid);
    const tall: Rect = { x: 0, y: 100, width: 800, height: 3000 };
    expect(ensureTopStripVisible(tall, displays, POPUP)).toEqual(tall);
  });

  it('无显示器信息 → 原样返回（不死循环、不抛）', () => {
    const r: Rect = { x: 1, y: 2, width: 3, height: 4 };
    expect(ensureTopStripVisible(r, [], POPUP)).toEqual(r);
  });

  it('幂等：修过一次的结果再修不变', () => {
    const once = ensureTopStripVisible({ x: -30, y: -400, width: 1120, height: 800 }, displays, POPUP);
    expect(ensureTopStripVisible(once, displays, POPUP)).toEqual(once);
  });
});
