/**
 * zoomPan 单测（共享真源 src/shared/zoomPan.ts）：锚点不变量（性质断言，固定种子
 * 随机 20 组）、捏合缩放比与中点跟手、边捏边拖、滚轮方向与夹紧、整体适配（contain）
 * 与适应宽度（fit width）的差异、以及全部退化路径（NaN / Infinity / 零尺寸）。
 *
 * 约定：只依赖 vitest 与同目录实现，零平台模块（shared 纯净性由 check-reuse 守门）。
 */

import { describe, expect, it } from 'vitest';

import {
  ZOOM_LIMITS,
  applyPan,
  clampScale,
  clampTransform,
  distance,
  fitScale,
  fitWidthScale,
  midpoint,
  pinchUpdate,
  topAlignedTransform,
  wheelScale,
  zoomAround,
} from './zoomPan';
import type { ZoomPoint, ZoomTransform } from './zoomPan';

/** 固定种子 LCG：性质断言必须可复现（不用 Math.random）。 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** 不变量校验：新变换下「base 锚点对应的内容点」是否停在 target 处。 */
function assertAnchorPinned(base: ZoomTransform, result: ZoomTransform, baseAnchor: ZoomPoint, target: ZoomPoint, digits = 9): void {
  const ux = (baseAnchor.x - base.x) / base.scale;
  const uy = (baseAnchor.y - base.y) / base.scale;
  expect(Math.abs(result.x + result.scale * ux - target.x)).toBeLessThan(Math.pow(10, -digits));
  expect(Math.abs(result.y + result.scale * uy - target.y)).toBeLessThan(Math.pow(10, -digits));
}

describe('ZOOM_LIMITS', () => {
  it('冻结常量与两端约定一致', () => {
    expect(ZOOM_LIMITS).toEqual({ min: 0.25, max: 6, step: 1.25, doubleTap: 2.5, wheelSensitivity: 0.0015 });
  });
});

describe('clampScale', () => {
  it('夹到缺省边界（含边界值本身）', () => {
    expect(clampScale(1)).toBe(1);
    expect(clampScale(0.1)).toBe(0.25);
    expect(clampScale(12)).toBe(6);
    expect(clampScale(0.25)).toBe(0.25);
    expect(clampScale(6)).toBe(6);
  });

  it('自定义边界优先于缺省', () => {
    expect(clampScale(0.4, { min: 0.5 })).toBe(0.5);
    expect(clampScale(9, { max: 3 })).toBe(3);
    expect(clampScale(2, { min: 0.5, max: 3 })).toBe(2);
  });

  it('非有限输入兜底到 min（含自定义 min）', () => {
    expect(clampScale(Number.NaN)).toBe(0.25);
    expect(clampScale(Number.POSITIVE_INFINITY)).toBe(0.25);
    expect(clampScale(Number.NEGATIVE_INFINITY)).toBe(0.25);
    expect(clampScale(Number.NaN, { min: 0.5 })).toBe(0.5);
  });
});

describe('clampTransform', () => {
  const view = { width: 1000, height: 800 };

  it('缩放后内容小于舞台的轴锁 0（居中，不允许拖出空隙）', () => {
    expect(clampTransform({ scale: 1, x: 200, y: -150 }, view, { width: 400, height: 300 })).toEqual({
      scale: 1,
      x: 0,
      y: 0,
    });
  });

  it('缩放后内容大于舞台的轴夹到半空隙边界', () => {
    // scaled = 2000 x 1600 → 半空隙 500 / 400
    expect(clampTransform({ scale: 2, x: 9999, y: -9999 }, view, { width: 1000, height: 800 })).toEqual({
      scale: 2,
      x: 500,
      y: -400,
    });
  });

  it('单轴独立：宽度锁 0、高度夹边界', () => {
    // 宽 400*2=800 <= 1000 → x 锁 0；高 800*2=1600 > 800 → 半空隙 400
    expect(clampTransform({ scale: 2, x: 300, y: 999 }, view, { width: 400, height: 800 })).toEqual({
      scale: 2,
      x: 0,
      y: 400,
    });
  });

  it('恰好等于舞台尺寸的轴也锁 0', () => {
    expect(clampTransform({ scale: 1, x: 40, y: 40 }, { width: 500, height: 400 }, { width: 500, height: 400 })).toEqual({
      scale: 1,
      x: 0,
      y: 0,
    });
  });

  it('缩放先经 clampScale；非有限平移归 0', () => {
    const r = clampTransform({ scale: 100, x: Number.NaN, y: Number.POSITIVE_INFINITY }, view, {
      width: 200,
      height: 200,
    });
    expect(r).toEqual({ scale: 6, x: 0, y: 0 });
  });

  it('内容尺寸非有限 → 该轴平移归 0（不产生 NaN 变换），有效轴照常', () => {
    // 宽度 NaN → 缩放后宽度不可知，x 轴锁 0；高度 800*2=1600 > 800 且 y=10 在界内 → 原样
    const r = clampTransform({ scale: 2, x: 10, y: 10 }, view, { width: Number.NaN, height: 800 });
    expect(r).toEqual({ scale: 2, x: 0, y: 10 });
  });
});

describe('zoomAround', () => {
  it('锚点下的内容点缩放前后不动（固定数值）', () => {
    const base: ZoomTransform = { scale: 1, x: 0, y: 0 };
    const anchor: ZoomPoint = { x: 100, y: -60 };
    const r = zoomAround(base, 2, anchor);
    expect(r).toEqual({ scale: 2, x: -100, y: 60 });
    assertAnchorPinned(base, r, anchor, anchor);
  });

  it('性质断言：随机 20 组锚点不变量（误差 < 1e-9）', () => {
    const rand = seededRandom(20260914);
    for (let i = 0; i < 20; i += 1) {
      const base: ZoomTransform = {
        scale: 0.25 + rand() * 5.75,
        x: (rand() - 0.5) * 4000,
        y: (rand() - 0.5) * 4000,
      };
      const anchor: ZoomPoint = { x: (rand() - 0.5) * 2000, y: (rand() - 0.5) * 2000 };
      const next = 0.25 + rand() * 5.75;
      const r = zoomAround(base, next, anchor);
      assertAnchorPinned(base, r, anchor, anchor);
      expect(r.scale).toBe(next);
    }
  });

  it('nextScale 经 clampScale 收口', () => {
    expect(zoomAround({ scale: 1, x: 0, y: 0 }, 100, { x: 0, y: 0 })).toEqual({ scale: 6, x: 0, y: 0 });
    expect(zoomAround({ scale: 1, x: 0, y: 0 }, 0.01, { x: 0, y: 0 })).toEqual({ scale: 0.25, x: 0, y: 0 });
    expect(zoomAround({ scale: 1, x: 0, y: 0 }, Number.NaN, { x: 10, y: 10 })).toEqual({ scale: 0.25, x: 7.5, y: 7.5 });
  });

  it('退化基态（非正 / 非有限 scale）不产生 NaN', () => {
    expect(zoomAround({ scale: 0, x: Number.NaN, y: 5 }, 2, { x: 30, y: -40 })).toEqual({ scale: 2, x: 30, y: -40 });
    const r = zoomAround({ scale: Number.NaN, x: 0, y: 0 }, 3, { x: Number.NaN, y: 20 });
    expect(Number.isFinite(r.scale) && Number.isFinite(r.x) && Number.isFinite(r.y)).toBe(true);
  });
});

describe('pinchUpdate', () => {
  it('双指距离 ×2 → scale ×2', () => {
    const r = pinchUpdate(
      { scale: 1, x: 0, y: 0 },
      { distance: 100, anchor: { x: 0, y: 0 } },
      { distance: 200, anchor: { x: 0, y: 0 } },
    );
    expect(r).toEqual({ scale: 2, x: 0, y: 0 });
  });

  it('距离不变、中点移动 → 内容平移跟随中点', () => {
    const base: ZoomTransform = { scale: 1, x: 0, y: 0 };
    const start = { distance: 100, anchor: { x: 0, y: 0 } };
    const current = { distance: 100, anchor: { x: 50, y: -20 } };
    expect(pinchUpdate(base, start, current)).toEqual({ scale: 1, x: 50, y: -20 });
  });

  it('边捏边拖：start 锚点反解内容点、current 中点落位', () => {
    const base: ZoomTransform = { scale: 2, x: 40, y: -10 };
    const start = { distance: 50, anchor: { x: 0, y: 0 } };
    const current = { distance: 100, anchor: { x: 30, y: 20 } };
    const r = pinchUpdate(base, start, current);
    expect(r.scale).toBe(4);
    expect(r.x).toBeCloseTo(110, 12);
    expect(r.y).toBeCloseTo(0, 12);
    assertAnchorPinned(base, r, start.anchor, current.anchor);
  });

  it('start.distance 为 0 / 负数 / 非有限 → 原样返回 base 拷贝', () => {
    const base: ZoomTransform = { scale: 1.5, x: 12, y: -3 };
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = pinchUpdate(base, { distance: bad, anchor: { x: 5, y: 5 } }, { distance: 999, anchor: { x: 9, y: 9 } });
      expect(r).toEqual(base);
      expect(r).not.toBe(base);
    }
  });

  it('捏合同样被缩放边界夹紧', () => {
    const zoomIn = pinchUpdate(
      { scale: 5, x: 0, y: 0 },
      { distance: 100, anchor: { x: 0, y: 0 } },
      { distance: 1000, anchor: { x: 0, y: 0 } },
    );
    const zoomOut = pinchUpdate(
      { scale: 0.3, x: 0, y: 0 },
      { distance: 100, anchor: { x: 0, y: 0 } },
      { distance: 1, anchor: { x: 0, y: 0 } },
    );
    expect(zoomIn.scale).toBe(6);
    expect(zoomOut.scale).toBe(0.25);
  });

  it('性质断言：随机 20 组「scale = clampScale(base × 距离比)」+ 中点跟手', () => {
    const rand = seededRandom(7);
    for (let i = 0; i < 20; i += 1) {
      const base: ZoomTransform = {
        scale: 0.3 + rand() * 3,
        x: (rand() - 0.5) * 800,
        y: (rand() - 0.5) * 800,
      };
      const start = { distance: 20 + rand() * 300, anchor: { x: (rand() - 0.5) * 600, y: (rand() - 0.5) * 600 } };
      const current = { distance: 20 + rand() * 300, anchor: { x: (rand() - 0.5) * 600, y: (rand() - 0.5) * 600 } };
      const r = pinchUpdate(base, start, current);
      expect(r.scale).toBeCloseTo(clampScale(base.scale * (current.distance / start.distance)), 12);
      assertAnchorPinned(base, r, start.anchor, current.anchor);
    }
  });
});

describe('wheelScale', () => {
  it('向上滚（deltaY < 0）放大、向下滚缩小，且连滚等效指数相加', () => {
    expect(wheelScale(1, -100)).toBeCloseTo(Math.exp(0.15), 12);
    expect(wheelScale(1, 100)).toBeCloseTo(Math.exp(-0.15), 12);
    expect(wheelScale(1, -100)).toBeGreaterThan(1);
    expect(wheelScale(1, 100)).toBeLessThan(1);
    expect(wheelScale(wheelScale(1, -50), -50)).toBeCloseTo(wheelScale(1, -100), 12);
  });

  it('始终夹在 [0.25, 6]', () => {
    expect(wheelScale(1, 10000)).toBe(0.25);
    expect(wheelScale(1, -10000)).toBe(6);
    expect(wheelScale(6, -1)).toBe(6);
    expect(wheelScale(0.3, 1)).toBeGreaterThanOrEqual(0.25);
  });

  it('deltaY 非有限 → 仅夹当前值', () => {
    expect(wheelScale(3, Number.NaN)).toBe(3);
    expect(wheelScale(100, Number.NaN)).toBe(6);
    expect(wheelScale(0.01, Number.POSITIVE_INFINITY)).toBe(0.25);
  });
});

describe('fitScale / fitWidthScale', () => {
  const view = { width: 1000, height: 800 };

  it('contain：取两轴中较小比值', () => {
    expect(fitScale(view, { width: 2000, height: 1000 })).toBeCloseTo(0.5, 12);
    expect(fitScale(view, { width: 500, height: 2000 })).toBeCloseTo(0.4, 12);
  });

  it('适应宽度只看宽度比（与 contain 区分：高瘦内容一个 0.4 一个 2）', () => {
    const tall = { width: 500, height: 2000 };
    expect(fitScale(view, tall)).toBeCloseTo(0.4, 12);
    expect(fitWidthScale(view, tall)).toBeCloseTo(2, 12);
  });

  it('maxScale 上限 + ZOOM_LIMITS.min 下限', () => {
    expect(fitScale(view, { width: 10, height: 10 })).toBe(6);
    expect(fitScale(view, { width: 10, height: 10 }, 3)).toBe(3);
    expect(fitWidthScale({ width: 100, height: 100 }, { width: 10000, height: 10000 })).toBe(0.25);
  });

  it('尺寸退化（0 / 负数 / 非有限）→ 1', () => {
    expect(fitScale({ width: 0, height: 100 }, { width: 100, height: 100 })).toBe(1);
    expect(fitScale(view, { width: 100, height: Number.NaN })).toBe(1);
    expect(fitWidthScale({ width: Number.POSITIVE_INFINITY, height: 100 }, { width: 100, height: 100 })).toBe(1);
    expect(fitWidthScale(view, { width: -5, height: 100 })).toBe(1);
  });
});

describe('applyPan', () => {
  it('纯平移：不改缩放、不夹紧（夹紧交给 clampTransform）', () => {
    expect(applyPan({ scale: 2, x: 10, y: -20 }, 5, 30)).toEqual({ scale: 2, x: 15, y: 10 });
    expect(applyPan({ scale: 2, x: 10, y: -20 }, 1e6, 1e6)).toEqual({ scale: 2, x: 1000010, y: 999980 });
  });

  it('dx / dy 非有限 → 保持原值', () => {
    expect(applyPan({ scale: 2, x: 10, y: -20 }, Number.NaN, 5)).toEqual({ scale: 2, x: 10, y: -15 });
    expect(applyPan({ scale: 2, x: 10, y: -20 }, Number.POSITIVE_INFINITY, Number.NaN)).toEqual({
      scale: 2,
      x: 10,
      y: -20,
    });
  });
});

describe('distance / midpoint', () => {
  it('欧氏距离与中点', () => {
    expect(distance({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
    expect(distance({ x: 1, y: 2 }, { x: 1, y: 2 })).toBe(0);
    expect(midpoint({ x: 0, y: 0 }, { x: 4, y: 6 })).toEqual({ x: 2, y: 3 });
    expect(midpoint({ x: -2, y: 5 }, { x: 2, y: 5 })).toEqual({ x: 0, y: 5 });
  });

  it('非有限输入兜底：distance → 0，midpoint → 原点', () => {
    expect(distance({ x: Number.NaN, y: 0 }, { x: 1, y: 1 })).toBe(0);
    expect(distance({ x: 0, y: 0 }, { x: Number.POSITIVE_INFINITY, y: 1 })).toBe(0);
    expect(midpoint({ x: 0, y: 0 }, { x: Number.POSITIVE_INFINITY, y: 1 })).toEqual({ x: 0, y: 0 });
    expect(midpoint({ x: Number.NaN, y: Number.NaN }, { x: 1, y: 1 })).toEqual({ x: 0, y: 0 });
  });
});

describe('端到端语义（组合）：双击放大 → 拖拽 → 边界吸附', () => {
  const view = { width: 1000, height: 800 };
  const content = { width: 500, height: 2000 };

  it('初始 contain 适配后居中（x 锁 0，y 允许上下留白被夹）', () => {
    const fitted = clampTransform({ scale: fitScale(view, content), x: 0, y: 0 }, view, content);
    expect(fitted.scale).toBeCloseTo(0.4, 12);
    // 0.4 × 500 = 200 宽 <= 1000 → x 锁 0；0.4 × 2000 = 800 = 视图高 → y 也锁 0
    expect(fitted.x).toBe(0);
    expect(fitted.y).toBe(0);
  });

  it('双击（该高度轴倍率最高的 2.5）后拖拽超界被 clamp 吸附', () => {
    const base = clampTransform({ scale: fitScale(view, content), x: 0, y: 0 }, view, content);
    const zoomed = clampTransform(zoomAround(base, base.scale * ZOOM_LIMITS.doubleTap, { x: 0, y: 0 }), view, content);
    expect(zoomed.scale).toBe(1);
    const panned = clampTransform(applyPan(zoomed, 0, 99999), view, content);
    // 1 × 2000 = 2000 > 800 → 半空隙 600
    expect(panned.y).toBe(600);
    expect(panned.x).toBe(0);
  });
});

describe('topAlignedTransform（弹窗初始位姿：顶部对齐 + 横向居中）', () => {
  const view = { width: 1000, height: 800 };
  const longContent = { width: 1000, height: 3000 };

  it('长文档：fit width 后顶边贴舞台顶边（y = +溢出/2，内容下移），x 居中锁 0', () => {
    const t = topAlignedTransform(view, longContent);
    expect(t.scale).toBe(1);
    // 1 × 3000 = 3000 > 800 → 半空隙 (3000-800)/2 = 1100；y 取正 = 内容下移，顶边贴顶
    expect(t.y).toBe(1100);
    expect(t.x).toBe(0);
  });

  it('缩放态同理：2× 时顶部对齐到新的上边界', () => {
    const t = topAlignedTransform(view, longContent, 2);
    expect(t.scale).toBe(2);
    // 2 × 3000 = 6000 → 半空隙 (6000-800)/2 = 2600（同样取正 = 顶部对齐）
    expect(t.y).toBe(2600);
  });

  it('短文档（内容比舞台矮）：纵向无处可滚 → y = 0（等价居中）', () => {
    const t = topAlignedTransform(view, { width: 1000, height: 300 });
    expect(t.y).toBe(0);
    expect(t.x).toBe(0);
  });

  it('超宽内容：scale 缺省走 fit width（=1 时横向无空隙），显式 scale 会被夹紧', () => {
    const wide = { width: 4000, height: 3000 };
    const t = topAlignedTransform(view, wide);
    expect(t.scale).toBeCloseTo(0.25, 12);
    expect(t.x).toBe(0);
    const capped = topAlignedTransform(view, wide, 999);
    expect(capped.scale).toBe(ZOOM_LIMITS.max);
  });

  it('尺寸退化（0 / NaN）：不产生 NaN，等价于 {scale:1,x:0,y:0}', () => {
    const t = topAlignedTransform({ width: 0, height: 0 }, { width: Number.NaN, height: 10 });
    expect(Number.isFinite(t.scale)).toBe(true);
    expect(Number.isFinite(t.x)).toBe(true);
    expect(Number.isFinite(t.y)).toBe(true);
  });
});
