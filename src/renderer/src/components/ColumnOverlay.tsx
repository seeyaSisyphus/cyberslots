/**
 * ColumnOverlay — 全屏浮层底座（模态遮罩 / 灯箱通用）。
 *
 * 优先 portal 进会话列宿主（overlayHostStore，ChatView 中间列）：浮层相对
 * 会话列 absolute inset-0，物理上避开 dock「网页」tab 的 WebContentsView
 * airspace（原生 view 恒在 HTML 之上，fixed 全屏浮层伸进 dock 区会被盖住、
 * 看不到也点不到）。遮罩只覆盖会话列，dock 区不遮——网页保持可见可交互。
 *
 * 无宿主时退化为 fixed 全屏（总控台等无 dock 场景，行为同改造前）。
 *
 * 用法：把原来最外层 `fixed inset-0 z-N ...` 的遮罩 div 换成 ColumnOverlay，
 * 动画/颜色类经 className 透传，遮罩关闭事件经 onClick/onMouseDown 透传；
 * 弹窗本体作为 children，宽度类需自带 max-w-full 兜底窄会话列。
 */

import { useEffect, type MouseEventHandler, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { useOverlayHostStore } from '../store/overlayHostStore';

export default function ColumnOverlay({
  z = 'z-40',
  className = '',
  onClick,
  onMouseDown,
  children,
}: {
  z?: string;
  className?: string;
  onClick?: MouseEventHandler<HTMLDivElement>;
  onMouseDown?: MouseEventHandler<HTMLDivElement>;
  children: ReactNode;
}): JSX.Element {
  const host = useOverlayHostStore((s) => s.el);

  useEffect(() => {
    useOverlayHostStore.getState().incrementOverlay();
    return () => useOverlayHostStore.getState().decrementOverlay();
  }, []);

  const node = (
    <div
      className={`${host ? 'absolute' : 'fixed'} inset-0 ${z} ${className}`}
      onClick={onClick}
      onMouseDown={onMouseDown}
    >
      {children}
    </div>
  );
  return host ? createPortal(node, host) : node;
}
