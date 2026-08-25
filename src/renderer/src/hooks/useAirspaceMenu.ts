/**
 * useAirspaceMenu — 会伸进 dock「网页」原生 WebContentsView 区域的下拉菜单
 * 统一的开合开关（rail 的终端/外部打开、RightDock 的「+」/全部标签页）。
 *
 * 背景：WebContentsView 是原生视图、恒在所有 HTML 之上（airspace），fixed
 * 菜单伸进其区域的部分被盖住、看不到也点不到（z-index 无救）。打开期间给
 * chatStore.dockMenuCount 计数，WebBrowserPanel 的隐藏链消费（>0 → 报 null
 * bounds 隐藏网页），与面板自身 menuOpen / addrFocused 同一处理口径；
 * 关闭或组件卸载自动回落，计数制保证多菜单并存不串。
 */

import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';

import { useChatStore } from '../store/chatStore';

export function useAirspaceMenu(): [boolean, Dispatch<SetStateAction<boolean>>] {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    useChatStore.setState({ dockMenuCount: useChatStore.getState().dockMenuCount + 1 });
    return () => {
      useChatStore.setState({ dockMenuCount: Math.max(0, useChatStore.getState().dockMenuCount - 1) });
    };
  }, [open]);
  return [open, setOpen];
}
