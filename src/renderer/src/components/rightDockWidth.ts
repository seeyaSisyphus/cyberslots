/**
 * RightDock 宽度计算纯函数叶子：
 *  - 正常模式受 `PANEL_MAX`（1140px）与 `window.innerWidth - PANEL_CHAT_RESERVE` 双重钳制，
 *    允许持久化到 `settings.panelDefaultWidth`；
 *  - 放大聚焦模式（`dockFocus`）解除 1140px 钳制以适配 1280px+ 桌面网页预览，
 *    仅在内存生效，绝不写回持久化设置。
 */

export const PANEL_MIN = 200;
/** 存储/迁移校验上限（硬顶，与正常可拖动最大宽度一致）。 */
export const PANEL_MAX = 1140;
/** settings 未加载到时的兜底默认（正常恒有 settings）。 */
export const PANEL_DEF = 800;
/** 中间对话区保底宽（340）+ rail/边距留白。 */
export const PANEL_CHAT_RESERVE = 420;

/** 正常模式面板宽度动态钳制：下限 PANEL_MIN，上限取 PANEL_MAX 与「窗口宽 - 420」较小值。 */
export function clampNormalPanelWidth(w: number, innerWidth: number): number {
  return Math.max(PANEL_MIN, Math.min(PANEL_MAX, innerWidth - PANEL_CHAT_RESERVE, w));
}

/** 放大聚焦模式可用最大宽度：解除 1140px 上限，仅扣除对话区保底与当前侧栏宽。 */
export function focusMaxPanelWidth(innerWidth: number, sidebarWidth: number): number {
  return Math.max(PANEL_MIN, innerWidth - PANEL_CHAT_RESERVE - Math.max(0, sidebarWidth));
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
    : clampNormalPanelWidth(rawWidth, innerWidth);
}

/** 拖拽松手时是否写回 settings.panelDefaultWidth：放大模式下仅内存生效返回 undefined，正常模式返回钳制后宽度。 */
export function resolvePersistedPanelWidthOnDragEnd(
  currentWidth: number,
  dockFocus: boolean,
  innerWidth: number,
): number | undefined {
  if (dockFocus) return undefined;
  return clampNormalPanelWidth(currentWidth, innerWidth);
}

/** 退出放大聚焦模式时恢复正常宽度（按当前窗口宽重新钳制，防放大期间窗口缩小后越界）。 */
export function resolveRestoredPanelWidthOnFocusExit(
  restoreWidth: number | null,
  innerWidth: number,
): number | undefined {
  if (restoreWidth === null) return undefined;
  return clampNormalPanelWidth(restoreWidth, innerWidth);
}
