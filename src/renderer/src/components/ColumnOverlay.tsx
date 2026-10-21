/**
 * ColumnOverlay — 会话列浮层的兼容壳（airspace 统一契约）。
 *
 * 语义已收敛到 OverlaySurface mode="column"：优先 portal 进会话列宿主
 * （overlayHostStore，ChatView 中间列），浮层相对会话列 absolute inset-0，
 * 物理上避开 dock「网页」tab 的 WebContentsView airspace（原生 view 恒在
 * HTML 之上，fixed 全屏浮层伸进 dock 区会被盖住、看不到也点不到）。
 * 遮罩只覆盖会话列，dock 区不遮——网页保持可见可交互。
 *
 * 无宿主时就地渲染 fixed 全屏（与改造前一致），不 portal、不登记 reason ——
 * 无 ChatView 即无 dock，不存在原生 view 遮挡。
 *
 * 新代码请直接用 OverlaySurface / DialogFrame；本文件只为既有调用点保留。
 */

import type { MouseEventHandler, ReactNode } from 'react';

import OverlaySurface from './OverlaySurface';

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
  return (
    <OverlaySurface
      mode="column"
      z={z}
      className={className}
      onClick={onClick}
      onMouseDown={onMouseDown}
      source="column.overlay"
    >
      {children}
    </OverlaySurface>
  );
}
