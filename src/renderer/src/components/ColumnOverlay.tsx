/**
 * ColumnOverlay — 会话列浮层的兼容壳（airspace 统一契约 / B+ 作用域层栈）。
 *
 * 语义已收敛到 OverlaySurface mode="column"：优先 portal 进会话列 scope root
 * （ChatView 中间列，absolute inset-0），物理上避开 dock「网页」tab 的
 * WebContentsView airspace（原生 view 恒在 HTML 之上）。
 *
 * 关键：如果最近父层是 window（例如在 ScheduledView 里打开 Lightbox），
 * OverlaySurface 会把 column 提升为 window，portal 到 window root，而不是
 * 留在会话列里被 window 弹窗盖住。这就是“父 W 提升”规则。
 *
 * 无 scope root 时就地渲染 fixed 全屏（与改造前一致），不 portal、不登记 reason。
 * 新代码请直接用 OverlaySurface / DialogFrame；本文件只为既有调用点保留。
 */

import type { MouseEventHandler, ReactNode } from 'react';

import type { AirspaceKind } from '../store/airspaceStore';
import type { LayerScope } from '../layers/layerStore';
import OverlaySurface from './OverlaySurface';

export default function ColumnOverlay({
  z = 'z-40',
  className = '',
  onClick,
  onMouseDown,
  active = true,
  mounted = active,
  leaving,
  airspaceKind,
  onEscape,
  fallbackScope,
  source = 'column.overlay',
  children,
}: {
  z?: string;
  className?: string;
  onClick?: MouseEventHandler<HTMLDivElement>;
  onMouseDown?: MouseEventHandler<HTMLDivElement>;
  active?: boolean;
  mounted?: boolean;
  /** 离场态：显式让出指针命中（未传时按 overlay-fade-out class 兜底）。 */
  leaving?: boolean;
  airspaceKind?: AirspaceKind | 'none';
  onEscape?: () => void;
  fallbackScope?: LayerScope;
  source?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <OverlaySurface
      mode="column"
      z={z}
      className={className}
      onClick={onClick}
      onMouseDown={onMouseDown}
      active={active}
      mounted={mounted}
      leaving={leaving}
      airspaceKind={airspaceKind}
      onEscape={onEscape}
      fallbackScope={fallbackScope}
      source={source}
    >
      {children}
    </OverlaySurface>
  );
}
