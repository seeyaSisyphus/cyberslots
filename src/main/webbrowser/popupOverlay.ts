/**
 * popupOverlay — 弹出窗权限确认期间隐藏 popup 内页面 view 的纯几何helper。
 *
 * 背景：popup.html 的 #ext-overlay 是 chrome 页里的 HTML，而网页本身是挂在
 * popup BrowserWindow 上的 WebContentsView 子视图，恒在 chrome 页之上。权限
 * 确认模态画在 HTML 里必然被页面盖住（HTML z-index 无解）。唯一正确的修法：
 * 主进程在 `permPending` 路由到弹出窗期间把页面 view 的 bounds 归零（移出可视
 * 区），settle 后再恢复。
 *
 * 本文件只做纯计算，便于单测；副作用（setBounds / applyViewport）留在
 * WebBrowserService。
 */

export interface PopupViewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 隐藏态：0×0（Electron 对 0 尺寸 view 不绘制，也不会拦截点击）。 */
export const POPUP_VIEW_HIDDEN: PopupViewRect = { x: 0, y: 0, width: 0, height: 0 };

/**
 * 计算 popup 内页面 view 的 bounds。
 *
 * @param content popup 的内容区尺寸（DIP）
 * @param chromeDip 自绘 chrome 条高度（已按 popup zoom 换算为 DIP）
 * @param overlayOpen 权限确认浮层是否正显示
 */
export function popupViewBounds(
  content: { width: number; height: number },
  chromeDip: number,
  overlayOpen: boolean,
): PopupViewRect {
  if (overlayOpen) return { ...POPUP_VIEW_HIDDEN };
  return {
    x: 0,
    y: chromeDip,
    width: content.width,
    height: Math.max(0, content.height - chromeDip),
  };
}
