import { useEffect, useRef, useState } from 'react';

/**
 * 列表流自动贴底（对话区 ChatView 同款逻辑，抽共享供右侧面板复用）：
 * - 距底部 < 80px 视为贴底；用户上滚离底即停止跟随，新内容不再拽走视口；
 * - items 变化 / 内容高度变化（ResizeObserver）时若处于贴底态则自动滚到底；
 * - resetKey 变化（切会话 / 切显示范围）时复位为贴底态重新跟随 —— 复位窗口
 *   期内 switchGuard 屏蔽 onScroll 对离底的误判（列表重渲染期间 scrollHeight
 *   分帧变化，程序化设 scrollTop 触发的滚动事件可能在中间帧误判离底）。
 *
 * 用法：
 * ```tsx
 * const stick = useStickToBottom(actions, `${showAll}|${sessionId}`);
 * <div ref={stick.scrollRef} onScroll={stick.onScroll} className="h-full overflow-y-auto">
 *   <div ref={stick.contentRef}>{rows}</div>
 * </div>
 * {!stick.atBottom && <button onClick={stick.scrollToBottom}>…</button>}
 * ```
 */
export function useStickToBottom<T>(items: readonly T[], resetKey: unknown) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  // 与 stickToBottom 同源的 state 镜像 — 仅用于「回到底部」按钮显隐（ref 不触发重渲染）。
  const [atBottom, setAtBottom] = useState(true);

  // resetKey 变化时复位贴底状态：组件实例跨 key 复用（面板不随 key 重挂载），
  // 避免上个范围的离底状态泄漏到新范围。switchGuard + 500ms 兜底同 ChatView 切会话。
  const switchGuard = useRef(false);
  useEffect(() => {
    stickToBottom.current = true;
    setAtBottom(true);
    switchGuard.current = true;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    const timer = setTimeout(() => {
      switchGuard.current = false;
      // 窗口结束时再贴一次底，兜住渲染延迟。
      if (scrollRef.current && stickToBottom.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [resetKey]);

  // 数据变化时贴底跟随（items 为 store 推送的稳定引用，仅在真有新记录时变化）。
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [items]);

  // 内容高度变化逐帧贴底（行高变化 / 行内次要行显隐等）；同时监听滚动容器
  // 自身 —— 截图区等上方兄弟元素显隐会缩放视口，仅监听内容不够。
  // 空列表时滚动容器不渲染（ref 为 null），列表从空变非空后重挂 observer。
  const hasItems = items.length > 0;
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const ro = new ResizeObserver(() => {
      if (stickToBottom.current) {
        el.scrollTop = el.scrollHeight;
      } else if (el.scrollHeight - el.clientHeight <= 0) {
        // 内容不满一屏（清空 / 切换范围后历史短于视口 / 折叠收起后收缩）：离底态
        // 失去意义 —— 置 scrollTop 不产生滚动事件、atBottom 永无机会纠正，一键贴底
        // 钮会悬在无可滚动的列表上且点了没反应。本分支此前只在 ChatView 私有实现里
        // 有，BrowserPanel / ComputerPanel 复用本 hook 时复现了该缺陷（2026-09-20 补）。
        stickToBottom.current = true;
        setAtBottom(true);
      }
    });
    ro.observe(content);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasItems]);

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    // switchGuard 期间只允许 near → true（贴底成功），不允许误判 false。
    if (!near && switchGuard.current) return;
    stickToBottom.current = near;
    setAtBottom(near);
  };

  const scrollToBottom = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    // 先恢复贴底跟随（平滑滚动途中新记录到达时由 ResizeObserver 接管直接贴底）。
    stickToBottom.current = true;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  return { scrollRef, contentRef, atBottom, onScroll, scrollToBottom };
}
