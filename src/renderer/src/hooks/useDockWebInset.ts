/**
 * useDockWebInset — 右下角 fixed 角标的 airspace 避让宽度。
 *
 * dock「网页」tab 的真实页面是主进程 WebContentsView，恒在 HTML 之上：
 * `fixed bottom-N right-5` 的角标（通知气泡 / 切设置提示 / 回退进度卡）
 * 会整个落进原生 view 区域被盖住。view 在屏时返回面板宽度，调用方把
 * 右缘改为 `right: 20 + inset` 左移出 dock 区；view 不在屏（dock 关、
 * 其他 tab、view 关闭/弹出到独立窗口）返回 0，角标保持原位。
 */

import { useChatStore } from '../store/chatStore';

export function useDockWebInset(): number {
  return useChatStore((s) => {
    const id = s.activeSessionId;
    if (!id) return 0;
    const panel = s.rightPanels[id];
    if (!panel?.open || panel.activeTab !== 'web') return 0;
    const view = s.webViews[id];
    if (!view || view.status === 'off' || view.popped) return 0;
    return s.settings?.panelDefaultWidth ?? 0;
  });
}
