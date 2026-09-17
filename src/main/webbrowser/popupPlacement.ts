/**
 * popupPlacement — 内置浏览器「弹出到独立窗口」的落位计算。
 *
 * 几何规则的真源在 `../windowPlacement`（与主窗共用同一份「顶部条带可抓」判据）；
 * 本文件只负责内置浏览器专属的两件事：
 *  1. 条带高度 = 页签条 36px（titleBarStyle:'hidden' 下唯一的拖拽手柄与窗口控制钮）；
 *  2. 「从未弹出过」时的默认尺寸与居中策略。
 *
 * 用户报告（2026-09-17「偶尔顶部弹到视窗外，这都没法挪动位置了」）的根因与修法见
 * windowPlacement 文件头。
 */

import {
  ensureTopStripVisible, type PlacementConstraints, type Rect, type WorkAreaDisplay,
} from '../windowPlacement';

/** 弹出窗页签条高度（DIP）：拖拽手柄 + 系统控制钮所在的条带。 */
export const POPUP_TABSTRIP_H = 36;
/** 弹出窗最小可用尺寸；与 settings 消毒下限（200×150）同口径。 */
export const POPUP_MIN_WIDTH = 200;
export const POPUP_MIN_HEIGHT = 150;
/** 从未弹出过时的默认尺寸。 */
export const POPUP_DEFAULT_WIDTH = 1120;
export const POPUP_DEFAULT_HEIGHT = 800;

const CONSTRAINTS: PlacementConstraints = {
  stripHeight: POPUP_TABSTRIP_H,
  minWidth: POPUP_MIN_WIDTH,
  minHeight: POPUP_MIN_HEIGHT,
};

/** 复用的类型别名（保持本模块对外接口稳定）。 */
export type PopupRect = Rect;
export type PopupDisplay = WorkAreaDisplay;

/**
 * 解析弹出窗落位矩形。`saved` 为 null（从未弹出过 / 历史值被消毒丢弃）时用默认尺寸居中主屏。
 * 返回矩形恒满足「顶部页签条可抓取」。
 */
export function resolvePopupBounds(saved: Rect | null, displays: readonly WorkAreaDisplay[]): Rect {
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

  if (!saved) {
    const width = Math.min(POPUP_DEFAULT_WIDTH, primary.width);
    const height = Math.min(POPUP_DEFAULT_HEIGHT, primary.height);
    return {
      x: primary.x + Math.round((primary.width - width) / 2),
      y: primary.y + Math.round((primary.height - height) / 2),
      width,
      height,
    };
  }

  return ensureTopStripVisible(saved, displays, CONSTRAINTS);
}
