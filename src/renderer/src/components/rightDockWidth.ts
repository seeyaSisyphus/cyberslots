/**
 * RightDock 宽度计算纯函数叶子：
 *  - 正常模式受 `PANEL_MAX`（1140px）与 `window.innerWidth - PANEL_CHAT_RESERVE - 展开侧栏宽` 双重钳制；
 *    全局默认由 `settings.panelDefaultWidth` 提供，按会话拖拽调整的宽度持久化到
 *    `rightDockLayoutStore`（localStorage `cs.rightPanelWidths.v1`），互不串用；
 *  - 放大聚焦模式（`dockFocus`）解除 1140px 钳制以适配 1280px+ 桌面网页预览，
 *    仅在内存生效，绝不写回会话宽度或全局设置。
 */

import {
  PANEL_WIDTH_DEFAULT,
  PANEL_WIDTH_MAX,
  PANEL_WIDTH_MIN,
  clampPersistedPanelWidth,
} from '@shared/panelWidth';

export const PANEL_MIN = PANEL_WIDTH_MIN;
/** 存储/迁移校验上限（硬顶，与正常可拖动最大宽度一致）。 */
export const PANEL_MAX = PANEL_WIDTH_MAX;
/** settings 未加载到时的兜底默认（正常恒有 settings）。 */
export const PANEL_DEF = PANEL_WIDTH_DEFAULT;
/** 中间对话区保底宽（340）+ rail/边距留白。 */
export const PANEL_CHAT_RESERVE = 420;

/**
 * RightDock 面板宽度过渡类：与 App.tsx 左侧栏（margin-left）同频同曲线，
 * toggleDockFocus() 时左栏滑出/归位与右栏放大/缩小同步插值；拖拽期关闭过渡以 1:1 跟手。
 */
export const DOCK_WIDTH_TRANSITION_CLASS =
  'transition-[width] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]';

export function dockWidthTransitionClass(disabled = false): string {
  return disabled ? '' : DOCK_WIDTH_TRANSITION_CLASS;
}

export { clampPersistedPanelWidth };

function availablePanelWidth(innerWidth: number, sidebarWidth: number): number {
  return Math.max(PANEL_MIN, innerWidth - PANEL_CHAT_RESERVE - Math.max(0, sidebarWidth));
}

/** 正常模式面板宽度动态钳制：下限 PANEL_MIN，上限取 PANEL_MAX 与「窗口宽 - 420 - 展开侧栏宽」较小值。 */
export function clampNormalPanelWidth(w: number, innerWidth: number, sidebarWidth: number): number {
  return Math.max(PANEL_MIN, Math.min(PANEL_MAX, availablePanelWidth(innerWidth, sidebarWidth), w));
}

/** 放大聚焦模式可用最大宽度：解除 1140px 上限，仅扣除对话区保底与当前侧栏宽。 */
export function focusMaxPanelWidth(innerWidth: number, sidebarWidth: number): number {
  return availablePanelWidth(innerWidth, sidebarWidth);
}

/** 放大聚焦模式面板宽度钳制（仅临时态，不写回 settings）。 */
export function clampFocusPanelWidth(w: number, innerWidth: number, sidebarWidth: number): number {
  return Math.max(PANEL_MIN, Math.min(focusMaxPanelWidth(innerWidth, sidebarWidth), w));
}

/** 拖拽调整宽度时的实时钳制：dockFocus=true 走放大上限（可突破 1140px），否则走正常模式 PANEL_MAX 上限。 */
export function resolveDraggedPanelWidth(
  rawWidth: number,
  dockFocus: boolean,
  innerWidth: number,
  sidebarWidth: number,
): number {
  return dockFocus
    ? clampFocusPanelWidth(rawWidth, innerWidth, sidebarWidth)
    : clampNormalPanelWidth(rawWidth, innerWidth, sidebarWidth);
}

/** 拖拽松手时是否持久化到会话宽度存储（rightDockLayoutStore）：
 *  - 放大模式仅内存生效，返回 undefined；
 *  - 正常模式下若当前窗口与侧栏留下的可用上限比 PANEL_MAX 窄，松手停在该上限且原有基准宽本就更大时，
 *    说明用户未能突破当前小窗极限（或只是小窗下向右/轻触未改小），保留原宽屏设定返回 undefined；
 *  - 其余情况按 [PANEL_MIN, PANEL_MAX] 钳制返回。 */
export function resolvePersistedPanelWidthOnDragEnd(
  currentWidth: number,
  dockFocus: boolean,
  innerWidth: number,
  sidebarWidth: number,
  currentBaseWidth?: number,
): number | undefined {
  if (dockFocus) return undefined;
  const windowCap = availablePanelWidth(innerWidth, sidebarWidth);
  const normalCap = Math.min(PANEL_MAX, windowCap);
  const clampedDisplay = clampNormalPanelWidth(currentWidth, innerWidth, sidebarWidth);
  if (windowCap < PANEL_MAX && clampedDisplay >= normalCap && currentBaseWidth !== undefined) {
    const effectiveBase = clampPersistedPanelWidth(currentBaseWidth);
    if (effectiveBase > normalCap) return undefined;
  }
  return clampPersistedPanelWidth(clampedDisplay);
}
