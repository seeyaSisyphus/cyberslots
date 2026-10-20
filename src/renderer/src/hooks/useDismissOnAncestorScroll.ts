import { useEffect, type RefObject } from 'react';

/**
 * 浮层打开时监听全局滚动，只在「滚动会移动触发锚点」时关闭。
 *
 * 为什么不能见 scroll 就关：聊天正文流式输出会持续自动滚动，这个 scroll 与设置页 /
 * 调试抽屉里的下拉毫无关系；旧实现用 window 捕获监听一律关闭，表现为用户刚点开
 * 「全部」筛选就被正文输出打断。
 *
 * 判定口径：
 * - 弹层内部滚动：忽略（弹层自身内容可滚动，锚点不动）。
 * - 触发钮所在祖先容器 / 文档滚动：关闭（fixed 弹层会与锚点脱节）。
 * - 其他无关容器的滚动：忽略（不影响锚点）。
 */
export function useDismissOnAncestorScroll(
  open: boolean,
  triggerRef: RefObject<HTMLElement | null>,
  popupRef: RefObject<HTMLElement | null>,
  close: () => void,
): void {
  useEffect(() => {
    if (!open) return;
    const onScroll = (e: Event): void => {
      const target = e.target;
      const popup = popupRef.current;
      if (popup && target instanceof Node && popup.contains(target)) return;
      const trigger = triggerRef.current;
      if (!trigger || !trigger.isConnected) {
        close();
        return;
      }
      // 文档滚动时 target 是 Document；祖先滚动容器则直接 contains(trigger)。
      if (target === window || (target instanceof Node && target.contains(trigger))) close();
    };
    window.addEventListener('scroll', onScroll, true);
    return () => window.removeEventListener('scroll', onScroll, true);
  }, [open, triggerRef, popupRef, close]);
}
