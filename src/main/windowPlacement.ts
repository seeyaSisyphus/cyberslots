/**
 * windowPlacement — 窗口落位的纯几何（不 import electron，可单测）。
 *
 * 解决的问题（2026-09-17 用户报告「偶尔顶部弹到视窗外，这都没法挪动位置了」）：
 * 本程序的自绘标题窗（主窗 40px 标题条、内置浏览器弹出窗 36px 页签条）都是
 * `titleBarStyle: 'hidden'` —— 系统标题栏被隐藏，**唯一**的拖拽手柄与窗口控制钮
 * 都在顶部那条自绘条带里。顶边一旦落到工作区之上，用户既拖不动也关不掉。
 *
 * 旧判据（两处窗口共用）是「窗口矩形与任一显示器有任意交集即视为可见」：
 * `y = -400` 的 1120×800 窗口与 1024×728 工作区仍有 400px 高交集 → 判定「可见」
 * 原样复用 → 顶部整条手柄悬空。该交集可能落在窗口**底部**，与顶部手柄能否抓到
 * 毫无关系（本机实测复现）。
 *
 * 正确判据：量**顶部条带**（x, y, width, stripHeight）与工作区的重叠 —— 宽 ≥100px
 * 且整条高可见，手柄才真正可抓。不满足时把窗口整体滑回交集最大的工作区。
 *
 * 刻意不做归一化：合法摆放（含放在上方副屏导致的负 y、横跨两屏、部分出底）原样保留。
 */

/** 屏幕几何矩形（与 Electron.Rectangle 结构一致，DIP）。 */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 落位用的显示器快照：工作区（已排除任务栏）+ 是否主显示器。 */
export interface WorkAreaDisplay {
  workArea: Rect;
  primary: boolean;
}

/** 顶部条带可抓取的最小可见宽度（低于此值拖拽热区过窄，等同失联）。 */
export const TOP_STRIP_GRAB_MIN_WIDTH = 100;

/** 落位约束：条带高度 + 最小尺寸（低于最小尺寸的窗口不可用）。 */
export interface PlacementConstraints {
  /** 顶部自绘条带高度（主窗 40 / 弹出窗 36）；手柄所在条带。 */
  stripHeight: number;
  minWidth: number;
  minHeight: number;
}

/** 两矩形重叠的宽/高（无交集时 ≤0）。 */
function overlapOf(a: Rect, b: Rect): { width: number; height: number } {
  return {
    width: Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x),
    height: Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y),
  };
}

/**
 * CSS px 长度 → DIP（Chromium zoom 语义：视觉 DIP = CSS px × zoomFactor）。
 *
 * 为什么需要这个换算：渲染层 `getBoundingClientRect()` 报的是 **CSS px**，而 Electron 的
 * 窗口/视图几何 API（`WebContentsView.setBounds` 等）收的是 **DIP** —— 两者仅在 zoom=1
 * 时相等，界面缩放（设置页 0.75~1.5）一开就分叉。
 *
 * 2026-09-29 实测（本机）：同一 400×300 元素在 zoom=1.5 下 rect 仍报 400×300，
 * 视觉上却占 600×450 DIP；原样当 DIP 用会让原生 view 偏 50 DIP、窄 200 DIP
 * （网页右侧留白、与宿主占位元素错位）。
 */
export function cssPxToDipLength(px: number, zoom: number): number {
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return Math.round(px * z);
}

/** CSS px 矩形 → DIP 矩形（逐分量走 cssPxToDipLength，换算口径单点）。 */
export function cssPxToDip(rect: Rect, zoom: number): Rect {
  return {
    x: cssPxToDipLength(rect.x, zoom),
    y: cssPxToDipLength(rect.y, zoom),
    width: cssPxToDipLength(rect.width, zoom),
    height: cssPxToDipLength(rect.height, zoom),
  };
}

/** 顶部条带是否在任一显示器上可抓（≥100px 宽且整条高可见）。 */
export function topStripGrabbable(rect: Rect, stripHeight: number, displays: readonly WorkAreaDisplay[]): boolean {
  const strip: Rect = { x: rect.x, y: rect.y, width: rect.width, height: stripHeight };
  return displays.some((d) => {
    const o = overlapOf(strip, d.workArea);
    return o.width >= TOP_STRIP_GRAB_MIN_WIDTH && o.height >= stripHeight;
  });
}

/** 与矩形交集最大的显示器工作区（全无交集时回主显示器）。 */
export function hostWorkArea(rect: Rect, displays: readonly WorkAreaDisplay[]): Rect | null {
  let best = displays.find((d) => d.primary)?.workArea ?? displays[0]?.workArea ?? null;
  let bestArea = 0;
  for (const d of displays) {
    const o = overlapOf(rect, d.workArea);
    const area = o.width > 0 && o.height > 0 ? o.width * o.height : 0;
    if (area > bestArea) {
      bestArea = area;
      best = d.workArea;
    }
  }
  return best;
}

/** 把矩形收进指定工作区：尺寸先封顶，再夹位置（顺序不可反 —— 位置上限依赖最终宽度）。 */
export function fitIntoWorkArea(rect: Rect, area: Rect, constraints: PlacementConstraints): Rect {
  const width = Math.min(Math.max(rect.width, constraints.minWidth), area.width);
  const height = Math.min(Math.max(rect.height, constraints.minHeight), area.height);
  return {
    x: Math.min(Math.max(rect.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(rect.y, area.y), area.y + area.height - height),
    width,
    height,
  };
}

/**
 * 保证顶部条带可抓：可抓则原样返回（用户的摆放，含负 y 的副屏 / 跨屏 / 出底一律保留）；
 * 不可抓（顶边出屏、或侧向只剩窄条、或显示器已拔掉）则滑回交集最大的工作区。
 */
export function ensureTopStripVisible(
  rect: Rect,
  displays: readonly WorkAreaDisplay[],
  constraints: PlacementConstraints,
): Rect {
  if (displays.length === 0) return rect; // 无显示器信息（理论不可达）：交给系统摆放
  if (topStripGrabbable(rect, constraints.stripHeight, displays)) return rect;
  const area = hostWorkArea(rect, displays);
  if (!area) return rect;
  return fitIntoWorkArea(rect, area, constraints);
}
