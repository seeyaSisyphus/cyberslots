/**
 * popupPlacement — 内置浏览器「弹出到独立窗口」的落位计算。
 *
 * 几何规则的真源在 `../windowPlacement`（与主窗共用同一份「顶部条带可抓」判据与
 * 工作区收拢）；本文件负责内置浏览器专属的三件事：
 *  1. 条带高度 = 页签条 36px（`titleBarStyle:'hidden'` 下唯一的拖拽手柄与窗口控制钮）；
 *  2. 「从未弹出过」时的默认尺寸与居中策略；
 *  3. **尺寸落进工作区** + **同屏多开级联错开**（见下两节）。
 *
 * 用户报告（2026-09-17「偶尔顶部弹到视窗外，这都没法挪动位置了」）的根因与修法见
 * windowPlacement 文件头。
 *
 * ── 全屏错觉（2026-09-29 用户报告「内置浏览器弹出时自动就是全屏？」）
 * 用户曾在更大的工作区里弹过窗，`popupBounds` 记住了 1120×800；之后换到
 * 1024×728 的小工作区（或系统缩放 / 分辨率下调），旧判据**只量顶部条带是否可抓、
 * 从不夹取尺寸**，于是窗口比屏幕还大：没有原生标题栏（自绘 chrome），视觉上就是一个
 * 没有窗口控件的全屏应用；更实在的后果是系统三键、以及工具条右侧的「置顶 / 回嵌」
 * 两钮都落到屏幕外点不到。
 *
 * 处置分两档，分界只看一个事实 —— 记忆矩形是否放得进当前工作区：
 *  - **放得下**：原样复用。用户刻意摆的尺寸一律尊重，这是「记忆」的全部意义；
 *  - **放不下**：按比例缩到工作区的 `POPUP_FIT_RATIO`，而不是塞满整屏 ——
 *    比例缩放保住宽高比（网页布局不被挤成另一副样子），留出的一圈余量则让用户
 *    一眼看出「这是个窗口」，任务栏与窗口三键也都还在手边。
 *
 * ── 重叠（同一次报告里两个弹出窗完全叠在一起）
 * `settings.browser.popupBounds` 是**全局单值**，所有会话共用；第二个弹出窗若直接
 * 复用同一矩形就会 1:1 盖住第一个（截图实证）。故落位接受「同屏既存弹出窗矩形」，
 * 撞上时按 `POPUP_CASCADE_STEP` 级联错开。
 */

import {
  ensureTopStripVisible, fitIntoWorkArea, hostWorkArea, type PlacementConstraints, type Rect, type WorkAreaDisplay,
} from '../windowPlacement';

/** 弹出窗页签条高度（DIP）：拖拽手柄 + 系统控制钮所在的条带。 */
export const POPUP_TABSTRIP_H = 36;
/** 弹出窗最小可用尺寸；与 settings 消毒下限（200×150）同口径。 */
export const POPUP_MIN_WIDTH = 200;
export const POPUP_MIN_HEIGHT = 150;
/** 从未弹出过时的默认尺寸。 */
export const POPUP_DEFAULT_WIDTH = 1120;
export const POPUP_DEFAULT_HEIGHT = 800;
/**
 * 记忆矩形放不下当前工作区时的收缩比例（占工作区宽高的百分比）。
 * 取 0.85 而非 1：塞满工作区会再次变成「看着像全屏」，且窗口贴边后
 * 阴影与调整尺寸的热区都被挤没。
 */
export const POPUP_FIT_RATIO = 0.85;
/** 同屏多开时的级联错开步长（DIP，x/y 同向偏移；与 Windows 原生窗口级联同量级）。 */
export const POPUP_CASCADE_STEP = 32;
/** 级联尝试上限（超过即放弃搬动，宁可重叠也不无限挪）。 */
const POPUP_CASCADE_TRIES = 12;

const CONSTRAINTS: PlacementConstraints = {
  stripHeight: POPUP_TABSTRIP_H,
  minWidth: POPUP_MIN_WIDTH,
  minHeight: POPUP_MIN_HEIGHT,
};

/** 复用的类型别名（保持本模块对外接口稳定）。 */
export type PopupRect = Rect;
export type PopupDisplay = WorkAreaDisplay;

/** 同屏既存弹出窗矩形（落位避让用；结构同 Electron 窗口 bounds）。 */
export interface PopupExistingRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 矩形按比例缩放（比例由调用方算好）。 */
function scaleRect(r: PopupRect, factor: number): PopupRect {
  return { x: r.x, y: r.y, width: Math.round(r.width * factor), height: Math.round(r.height * factor) };
}

/** 两矩形是否完全同点同尺寸（级联判据：完全重合才搬，部分交叠是用户自己的摆放）。 */
function sameRect(a: PopupRect, b: PopupExistingRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/**
 * 解析弹出窗落位矩形。
 *
 * @param saved     位置记忆（null = 从未弹出过 / 历史值被消毒丢弃）
 * @param displays  显示器工作区快照
 * @param avoid     当前已存在的弹出窗矩形（可选；完全重合时级联错开）
 *
 * 返回矩形恒满足：① 顶部页签条可抓；② 尺寸落进工作区（放不下时比例缩回）；
 * ③ 不与既存弹出窗完全重合（有空间可错开时）。
 */
export function resolvePopupBounds(
  saved: Rect | null,
  displays: readonly WorkAreaDisplay[],
  avoid?: readonly PopupExistingRect[],
): Rect {
  const primary = displays.find((d) => d.primary)?.workArea ?? displays[0]?.workArea;
  // 无显示器信息（理论不可达：窗口存在即至少一块屏）—— 原样交出，交给系统摆放。
  if (!primary) {
    return {
      x: saved?.x ?? 0,
      y: saved?.y ?? 0,
      width: saved?.width ?? POPUP_DEFAULT_WIDTH,
      height: saved?.height ?? POPUP_DEFAULT_HEIGHT,
    };
  }

  const base = saved ? fitSaved(saved, displays) : defaultRect(primary);
  if (!avoid || avoid.length === 0) return base;

  // 级联错开：按 ±1、±2 … 的步长序列试落点，取第一个不再与既存弹出窗完全重合的位置。
  // 每个候选都先夹进工作区（错开不能把窗口推出屏幕）—— 小工作区里夹取会压缩步长，
  // 于是「贴边的宽窗口」只能错开几个像素，这是空间上限而非实现退化；
  // 正负双向交替是为了在这种窄余量下也能摊出多个不同落点（只朝一个方向会很快撞满）。
  const area = hostWorkArea(base, displays);
  let fallback: Rect | null = null;
  for (let k = 1; k <= POPUP_CASCADE_TRIES; k++) {
    for (const sign of [1, -1] as const) {
      const step = k * POPUP_CASCADE_STEP * sign;
      const candidate = clampInto({ ...base, x: base.x + step, y: base.y + step }, area);
      if (!avoid.some((r) => sameRect(candidate, r))) return candidate;
      fallback ??= candidate;
    }
  }
  return fallback ?? base;
}

/** 记忆矩形的两档处置：放得下原样复用，放不下比例缩回工作区。 */
function fitSaved(saved: PopupRect, displays: readonly PopupDisplay[]): PopupRect {
  // 先过条带判据，修掉「顶部出屏」的历史态（用户实测 y=-400）。
  const target = ensureTopStripVisible(saved, displays, CONSTRAINTS);
  const area = hostWorkArea(target, displays);
  if (!area) return target;
  if (target.width <= area.width && target.height <= area.height) return target;
  return fitIntoWorkArea(scaleRect(target, fitFactor(target, area)), area, CONSTRAINTS);
}

/**
 * 从未弹出过：默认尺寸居中主屏。
 * 小工作区（默认尺寸放不下）同样按 POPUP_FIT_RATIO 收一圈 —— 首启就直接铺满工作区
 * 与「记忆矩形过大」是同一个症状（没有原生标题栏 ⇒ 看着像全屏），必须同一档处置，
 * 否则用户清掉记忆后又「全屏」一次。大屏上默认尺寸本就放得下，此分支不生效。
 */
function defaultRect(primary: Rect): PopupRect {
  const want: PopupRect = { x: primary.x, y: primary.y, width: POPUP_DEFAULT_WIDTH, height: POPUP_DEFAULT_HEIGHT };
  const factor = fitFactor(want, primary);
  const sized = factor < 1 ? scaleRect(want, factor) : want;
  // 居中后用同一把尺子收口：极小工作区（如 200×150）下缩放结果会跌破最小尺寸，
  // 由 fitIntoWorkArea 统一兑现 min 约束与工作区封顶，与记忆矩形分支同口径。
  return fitIntoWorkArea(
    {
      x: primary.x + Math.round((primary.width - sized.width) / 2),
      y: primary.y + Math.round((primary.height - sized.height) / 2),
      width: sized.width,
      height: sized.height,
    },
    primary,
    CONSTRAINTS,
  );
}

/** 只夹位置、不动尺寸（级联错开用；尺寸合法性已由前面两档保证）。 */
function clampInto(rect: PopupRect, area: Rect | null): PopupRect {
  if (!area) return rect;
  return {
    ...rect,
    x: Math.min(Math.max(rect.x, area.x), Math.max(area.x, area.x + area.width - rect.width)),
    y: Math.min(Math.max(rect.y, area.y), Math.max(area.y, area.y + area.height - rect.height)),
  };
}

/** 比例缩放系数：宽高各自不超工作区的 POPUP_FIT_RATIO，取更严的一侧。 */
function fitFactor(rect: PopupRect, area: Rect): number {
  const byWidth = (area.width * POPUP_FIT_RATIO) / Math.max(1, rect.width);
  const byHeight = (area.height * POPUP_FIT_RATIO) / Math.max(1, rect.height);
  return Math.min(1, byWidth, byHeight);
}
