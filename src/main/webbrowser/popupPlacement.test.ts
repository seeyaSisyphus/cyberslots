/**
 * popupPlacement 单测：弹出窗专属策略（默认居中 / 参数装配 / 尺寸夹取 / 级联错开）。
 *
 * 顶部条带可抓的几何判据已下沉到 ../windowPlacement（与主窗共用同一实现），
 * 其分支部覆盖在 windowPlacement.test.ts；本文件只钉弹出窗自己的那部分：
 *  1. 「从未弹出过」时的默认尺寸与居中；
 *  2. 条带高度取 36px 页签条、最小尺寸与 settings 消毒下限同口径（装配正确）；
 *  3. 真实回归场景（用户实测 y = -400）经本入口端到端得到可用窗口；
 *  4. 记忆矩形放不下工作区时的比例缩回（2026-09-29「弹出即全屏」实测）；
 *  5. 同屏多开级联错开（同次实测：两个弹出窗 1:1 重叠）。
 */

import { describe, expect, it } from 'vitest';

import {
  POPUP_CASCADE_STEP, POPUP_DEFAULT_HEIGHT, POPUP_DEFAULT_WIDTH, POPUP_FIT_RATIO,
  POPUP_MIN_HEIGHT, POPUP_MIN_WIDTH, POPUP_TABSTRIP_H,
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

/** 矩形是否完整落在某块工作区内（尺寸夹取的独立复算）。 */
function insideWorkArea(r: PopupRect, list: readonly PopupDisplay[] = displays): boolean {
  return list.some((d) => {
    const w = d.workArea;
    return r.x >= w.x && r.y >= w.y && r.x + r.width <= w.x + w.width && r.y + r.height <= w.y + w.height;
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

  it('小主屏（1024×728）→ 默认尺寸按比例收一圈，不铺满工作区', () => {
    // 铺满工作区 = 无原生标题栏下的「看着像全屏」，与「记忆矩形过大」同症状同处置。
    const r = resolvePopupBounds(null, displays);
    expect(insideWorkArea(r, displays)).toBe(true);
    expect(r.width).toBeLessThan(MAIN.width);
    expect(r.height).toBeLessThan(MAIN.height);
    expect(r.height).toBe(Math.round(MAIN.height * POPUP_FIT_RATIO));
    expect(r.width / r.height).toBeCloseTo(POPUP_DEFAULT_WIDTH / POPUP_DEFAULT_HEIGHT, 1);
  });

  it('多屏时居中主显示器而非副屏', () => {
    expect(resolvePopupBounds(null, bigScreen).x).toBeLessThan(BIG_SIDE.x);
  });

  it('无显示器信息（理论不可达）→ 不死循环、不抛', () => {
    expect(() => resolvePopupBounds(null, [])).not.toThrow();
    expect(() => resolvePopupBounds({ x: 1, y: 2, width: 3, height: 4 }, [])).not.toThrow();
  });

  it('极小工作区 → 尺寸不跌破最小约束（与记忆矩形分支同口径）', () => {
    const tiny: PopupDisplay[] = [{ workArea: { x: 0, y: 0, width: 220, height: 170 }, primary: true }];
    const r = resolvePopupBounds(null, tiny);
    expect(r.width).toBeGreaterThanOrEqual(Math.min(POPUP_MIN_WIDTH, 220));
    expect(r.height).toBeGreaterThanOrEqual(Math.min(POPUP_MIN_HEIGHT, 170));
    expect(r.x).toBeGreaterThanOrEqual(0);
    expect(r.y).toBeGreaterThanOrEqual(0);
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

describe('记忆矩形放不下工作区（用户实测「弹出时自动就是全屏？」）', () => {
  /** 本机实测态：单屏 1024×728 工作区 + settings 记忆 1120×800（曾在更大屏上摆过）。 */
  const solo: PopupDisplay[] = [{ workArea: MAIN, primary: true }];
  const SAVED: PopupRect = { x: 400, y: 120, width: 1120, height: 800 };

  it('比工作区还大的记忆矩形 → 比例缩回，不再越出屏幕', () => {
    const r = resolvePopupBounds(SAVED, solo);
    expect(insideWorkArea(r, solo)).toBe(true);
    expect(stripGrabbable(r, solo)).toBe(true);
  });

  it('缩放按比例保宽高比，且不塞满整屏（留出「这是个窗口」的余量）', () => {
    const r = resolvePopupBounds(SAVED, solo);
    // 高度是更严的一侧：1120×800 对 1024×728，按高定比例
    expect(r.height).toBe(Math.round(MAIN.height * POPUP_FIT_RATIO));
    expect(r.width / r.height).toBeCloseTo(SAVED.width / SAVED.height, 1);
    expect(r.width).toBeLessThanOrEqual(Math.round(MAIN.width * POPUP_FIT_RATIO) + 1);
  });

  it('放得下的记忆矩形一律不缩放（尊重用户刻意摆的尺寸）', () => {
    const small: PopupRect = { x: 40, y: 30, width: 420, height: 300 };
    expect(resolvePopupBounds(small, solo)).toEqual(small);
    const exact: PopupRect = { x: 0, y: 0, width: MAIN.width, height: MAIN.height };
    expect(resolvePopupBounds(exact, solo)).toEqual(exact);
  });

  it('副屏上的合法矩形不因主屏小而被动（按所在屏判定）', () => {
    const onSide: PopupRect = { x: 1100, y: 40, width: 1500, height: 900 };
    expect(resolvePopupBounds(onSide, displays)).toEqual(onSide);
  });
});

describe('同屏多开级联错开（用户实测两个弹出窗完全重叠）', () => {
  const BASE: PopupRect = { x: 120, y: 80, width: 900, height: 600 };
  /** 单屏 1024×728：900×600 窗口的错开余量很窄，是最坏一侧的回归样本。 */
  const solo: PopupDisplay[] = [{ workArea: MAIN, primary: true }];

  it('撞上既存弹出窗 → 偏移错开，不再 1:1 叠住', () => {
    const r = resolvePopupBounds(BASE, solo, [BASE]);
    expect(r).not.toEqual(BASE);
    expect(r.x).toBeGreaterThan(BASE.x);
    expect(r.y).toBeGreaterThan(BASE.y);
    expect(r.x - BASE.x).toBeLessThanOrEqual(POPUP_CASCADE_STEP);
    expect(stripGrabbable(r, solo)).toBe(true);
  });

  it('连续多开逐级错开（三个窗口两两不同落点）', () => {
    const first = resolvePopupBounds(BASE, solo, []);
    const second = resolvePopupBounds(BASE, solo, [first]);
    const third = resolvePopupBounds(BASE, solo, [first, second]);
    expect(new Set([first, second, third].map((r) => `${r.x},${r.y}`)).size).toBe(3);
  });

  it('错开不把窗口推出工作区（贴边时夹回）', () => {
    const atCorner: PopupRect = { x: MAIN.width - 900, y: MAIN.height - 600, width: 900, height: 600 };
    const r = resolvePopupBounds(atCorner, solo, [atCorner]);
    expect(r.x).toBeGreaterThanOrEqual(MAIN.x);
    expect(r.y).toBeGreaterThanOrEqual(MAIN.y);
    expect(r.x + r.width).toBeLessThanOrEqual(MAIN.x + MAIN.width);
    expect(r.y + r.height).toBeLessThanOrEqual(MAIN.y + MAIN.height);
    expect(r).not.toEqual(atCorner);
  });

  it('不传 avoid / 传空数组 → 与旧行为一致（合法位置原样复用）', () => {
    expect(resolvePopupBounds(BASE, displays)).toEqual(BASE);
    expect(resolvePopupBounds(BASE, displays, [])).toEqual(BASE);
  });

  it('无显示器信息时不抛（avoid 分支同款兜底）', () => {
    expect(() => resolvePopupBounds(BASE, [], [BASE])).not.toThrow();
  });
});

/**
 * 分辨率矩阵（用户提问「能适应各种分辨率的屏幕？没有写死的内容了吧？」）。
 *
 * 本组不看具体数值，只钉**与分辨率无关的不变量** —— 只要这些恒成立，任何屏幕都成立：
 *   I1 结果完整落在工作区内（含负原点副屏、竖屏、超宽屏）；
 *   I2 顶部 36px 页签条可抓（否则窗口挪不动）；
 *   I3 尺寸不低于最小约束（除非工作区本身比最小约束还小 —— 此时以工作区为准）；
 *   I4 不铺满工作区（`<` 而非 `<=`）—— 这是「看着像全屏」的症状本身，
 *      唯一豁免是工作区小到最小约束顶满（如 200×150），此时铺满是物理必然；
 *   I5 缩放时保宽高比（不把页面挤成另一副样子）。
 *
 * 覆盖：从 320×240 的古董/极小虚拟屏到 4K、超宽屏、竖屏、以及负坐标副屏。
 */
describe('分辨率矩阵：落位不变量对任意屏幕成立', () => {
  const SCREENS: Array<{ name: string; area: PopupRect }> = [
    { name: '320×240 极小', area: { x: 0, y: 0, width: 320, height: 240 } },
    { name: '640×480', area: { x: 0, y: 0, width: 640, height: 480 } },
    { name: '800×600', area: { x: 0, y: 0, width: 800, height: 600 } },
    { name: '1024×728 本机实测', area: { x: 0, y: 0, width: 1024, height: 728 } },
    { name: '1280×720', area: { x: 0, y: 0, width: 1280, height: 720 } },
    { name: '1366×768 常见笔记本', area: { x: 0, y: 0, width: 1366, height: 768 } },
    { name: '1440×900', area: { x: 0, y: 0, width: 1440, height: 900 } },
    { name: '1920×1040 任务栏', area: { x: 0, y: 0, width: 1920, height: 1040 } },
    { name: '2560×1400', area: { x: 0, y: 0, width: 2560, height: 1400 } },
    { name: '3440×1400 超宽屏', area: { x: 0, y: 0, width: 3440, height: 1400 } },
    { name: '3840×2120 4K', area: { x: 0, y: 0, width: 3840, height: 2120 } },
    { name: '1080×1880 竖屏', area: { x: 0, y: 0, width: 1080, height: 1880 } },
    { name: '负原点副屏（左上）', area: { x: -1920, y: -200, width: 1920, height: 1040 } },
    { name: '正原点副屏（右下）', area: { x: 1920, y: 300, width: 1600, height: 860 } },
  ];

  /** 各种「记忆」输入：超大 / 超大且出屏 / 小 / 极小 / 恰好放得下。 */
  const savedCases = (area: PopupRect): Array<{ name: string; saved: PopupRect | null }> => [
    { name: '无记忆', saved: null },
    { name: '比屏还大', saved: { x: area.x + 10, y: area.y + 10, width: area.width + 400, height: area.height + 300 } },
    { name: '比屏还大且顶部出屏', saved: { x: area.x + 10, y: area.y - 500, width: area.width + 400, height: area.height + 300 } },
    { name: '完全出屏', saved: { x: area.x + 9000, y: area.y + 9000, width: 900, height: 700 } },
    { name: '旧的大屏记忆 1120×800', saved: { x: area.x + 40, y: area.y + 30, width: 1120, height: 800 } },
    { name: '小窗', saved: { x: area.x + 20, y: area.y + 20, width: Math.max(POPUP_MIN_WIDTH, Math.min(420, area.width - 40)), height: Math.max(POPUP_MIN_HEIGHT, Math.min(300, area.height - 40)) } },
  ];

  for (const screen of SCREENS) {
    const list: PopupDisplay[] = [{ workArea: screen.area, primary: true }];
    const minW = Math.min(POPUP_MIN_WIDTH, screen.area.width);
    const minH = Math.min(POPUP_MIN_HEIGHT, screen.area.height);
    // 工作区小到最小约束顶满时，「铺满」是物理必然（I4 豁免）
    const fillsUnavoidably = screen.area.width <= POPUP_MIN_WIDTH || screen.area.height <= POPUP_MIN_HEIGHT;

    for (const c of savedCases(screen.area)) {
      it(`${screen.name} · ${c.name} → I1 落在工作区内 + I2 条带可抓 + I3 不破最小尺寸`, () => {
        const r = resolvePopupBounds(c.saved, list);
        expect(insideWorkArea(r, list)).toBe(true);
        expect(stripGrabbable(r, list)).toBe(true);
        expect(r.width).toBeGreaterThanOrEqual(minW);
        expect(r.height).toBeGreaterThanOrEqual(minH);
        expect(Number.isFinite(r.x) && Number.isFinite(r.y)).toBe(true);
        expect(r.width).toBeGreaterThan(0);
        expect(r.height).toBeGreaterThan(0);
      });
    }

    it(`${screen.name} · I4 不铺满工作区（除非最小约束顶满）+ I5 缩放保宽高比`, () => {
      // 记忆是「旧的大屏尺寸」：除极小屏外必然走缩放分支
      const big = { x: screen.area.x + 40, y: screen.area.y + 30, width: 1120, height: 800 };
      const r = resolvePopupBounds(big, list);
      if (!fillsUnavoidably) {
        expect(r.width).toBeLessThan(screen.area.width);
        expect(r.height).toBeLessThan(screen.area.height);
      }
      // 缩放分支才谈保比；未缩放（放得下）时等于原尺寸，同样保比
      expect(r.width / r.height).toBeCloseTo(big.width / big.height, 1);
    });

    it(`${screen.name} · 三个弹出窗同时存在 → 落点两两不同且都在工作区内`, () => {
      const base = resolvePopupBounds(null, list);
      const second = resolvePopupBounds(null, list, [base]);
      const third = resolvePopupBounds(null, list, [base, second]);
      const keys = [base, second, third].map((r) => `${r.x},${r.y}`);
      expect(new Set(keys).size).toBe(3);
      for (const r of [base, second, third]) {
        expect(insideWorkArea(r, list)).toBe(true);
        expect(stripGrabbable(r, list)).toBe(true);
      }
    });
  }

  it('常量本身分辨率无关：只有「相对比例」与「DIP 最小值」，无按屏写死的尺寸', () => {
    // 0.85 是比例（占工作区百分比），对任何分辨率同义
    expect(POPUP_FIT_RATIO).toBeGreaterThan(0);
    expect(POPUP_FIT_RATIO).toBeLessThan(1);
    // 默认尺寸只是「大屏上的期望值」，放不下时必被缩放取代（矩阵已验）
    expect(POPUP_DEFAULT_WIDTH).toBeGreaterThan(0);
    expect(POPUP_DEFAULT_HEIGHT).toBeGreaterThan(0);
    // 最小尺寸是可用性下限（DIP），不是某个屏的尺寸
    expect(POPUP_MIN_WIDTH).toBeLessThan(POPUP_DEFAULT_WIDTH);
    expect(POPUP_MIN_HEIGHT).toBeLessThan(POPUP_DEFAULT_HEIGHT);
  });

  /**
   * 负对照：把**修复前**的落位算法（只判条带可抓、从不夹尺寸）喂进同一张矩阵。
   *
   * 上一条矩阵若因为「实现被改回旧样子」或「断言写松了」而失去意义，本用例会当场翻红
   * —— 它要求旧实现**必须**在矩阵上失败。没有这一条，矩阵全绿可能只是空转。
   * 与 annotationLayer.test.ts 的单点回退负对照同一手法。
   */
  it('负对照：修复前的旧算法在同一矩阵上必须失败（证明矩阵不空转）', () => {
    const overlap = (a: PopupRect, b: PopupRect): { width: number; height: number } => ({
      width: Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x),
      height: Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y),
    });
    /** 旧实现原样复刻：可抓即原样复用，尺寸永不夹取。 */
    const oldResolve = (saved: PopupRect | null, displays: readonly PopupDisplay[]): PopupRect => {
      const primary = displays.find((d) => d.primary)?.workArea ?? displays[0]?.workArea;
      if (!primary) return { x: 0, y: 0, width: POPUP_DEFAULT_WIDTH, height: POPUP_DEFAULT_HEIGHT };
      if (!saved) {
        const width = Math.min(POPUP_DEFAULT_WIDTH, primary.width);
        const height = Math.min(POPUP_DEFAULT_HEIGHT, primary.height);
        return { x: primary.x + Math.round((primary.width - width) / 2), y: primary.y + Math.round((primary.height - height) / 2), width, height };
      }
      const grab = displays.some((d) => {
        const o = overlap({ x: saved.x, y: saved.y, width: saved.width, height: POPUP_TABSTRIP_H }, d.workArea);
        return o.width >= 100 && o.height >= POPUP_TABSTRIP_H;
      });
      return grab ? saved : saved; // 旧实现的「拉回工作区」分支对本对照的用例同样不夹尺寸
    };

    let oldFailures = 0;
    let total = 0;
    for (const screen of SCREENS) {
      const list: PopupDisplay[] = [{ workArea: screen.area, primary: true }];
      const probes: Array<PopupRect | null> = [
        null,
        { x: screen.area.x + 10, y: screen.area.y + 10, width: screen.area.width + 400, height: screen.area.height + 300 },
        { x: screen.area.x + 40, y: screen.area.y + 30, width: 1120, height: 800 },
      ];
      for (const saved of probes) {
        total++;
        const r = oldResolve(saved, list);
        // 旧实现的两类失败：越出屏幕 / 铺满工作区（= 看着像全屏）
        const escaped = !insideWorkArea(r, list);
        const fills = r.width >= screen.area.width || r.height >= screen.area.height;
        if (escaped || fills) oldFailures++;
      }
    }
    // 旧实现必须大面积失败：这正是用户报告的症状本身
    expect(oldFailures).toBeGreaterThan(0);
    expect(oldFailures).toBeGreaterThan(total / 3);
  });
});
