/**
 * RightDock 持久化面板宽度范围与消毒唯一真源：
 * 供渲染层（RightDock / SettingsView / rightDockLayoutStore）共用，避免范围常量多处漂移与反向层依赖。
 */

export const PANEL_WIDTH_MIN = 200;
export const PANEL_WIDTH_MAX = 1140;
export const PANEL_WIDTH_DEFAULT = 800;

/** 持久化宽度钳制：收口在 [PANEL_WIDTH_MIN, PANEL_WIDTH_MAX]，不随当前小窗临时夹小而丢失宽屏设定。 */
export function clampPersistedPanelWidth(w: number): number {
  const n = Number.isFinite(w) ? Math.round(w) : PANEL_WIDTH_DEFAULT;
  return Math.max(PANEL_WIDTH_MIN, Math.min(PANEL_WIDTH_MAX, n));
}
