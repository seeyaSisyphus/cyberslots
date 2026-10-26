/**
 * OverlaySurface — 桌面全屏浮层统一底座（airspace 统一契约 / B+ 作用域层栈）。
 *
 * 两种模式，调用点**显式**声明（刻意没有 auto）：
 * - `column`：portal 进会话列 scope root（absolute inset-0），物理上不与 dock
 *   「网页」的 WebContentsView 重叠；不登记 airspace reason。
 * - `window`：portal 进 body 级 window scope root（fixed inset-0，zIndex 60），
 *   自动登记 overlay reason，由 window root 统一渲染「网页已暂时隐藏」提示。
 *
 * 真正的 portal / 定位 / z / airspace / activeCount 由 LayerSurface 统一持有；
 * 本组件只保留历史 API 兼容。`z` 仍按 z-40 / z-50 / z-[n] 透传为优先级，
 * 保证契约 445「迁移不得改变层叠」。
 *
 * 没有 scope root 时（独立渲染 / 测试 / 启动首帧），LayerSurface 走旧路径：
 * column 进 overlayHostStore 宿主或就地 fixed；window portal 到 body 并单面提示。
 */

import type { MouseEventHandler, ReactNode } from 'react';

import type { AirspaceKind } from '../store/airspaceStore';
import LayerSurface from '../layers/LayerSurface';
import type { LayerScope } from '../layers/layerStore';

export type OverlaySurfaceMode = 'column' | 'window';

export default function OverlaySurface({
  mode,
  z = 'z-40',
  className = '',
  onClick,
  onMouseDown,
  source = 'overlay',
  active = true,
  mounted = active,
  leaving,
  airspaceKind,
  onEscape,
  fallbackScope,
  children,
}: {
  /** 必填且显式；刻意没有 'auto'（见文件头）。 */
  mode: OverlaySurfaceMode;
  z?: string;
  className?: string;
  onClick?: MouseEventHandler<HTMLDivElement>;
  onMouseDown?: MouseEventHandler<HTMLDivElement>;
  /** airspace reason 来源，例如 'web.permission'；用于审计/日志。 */
  source?: string;
  /** 逻辑打开态；驱动 seq / Esc 栈。 */
  active?: boolean;
  /** DOM 存活态（open || leaving）；离场期间保持 reason 与 portal。 */
  mounted?: boolean;
  /** 离场态：显式让出指针命中（未传时按 overlay-fade-out class 兜底）。 */
  leaving?: boolean;
  /** window scope 的 airspace 类型；none 表示明确不登记。 */
  airspaceKind?: AirspaceKind | 'none';
  onEscape?: () => void;
  fallbackScope?: LayerScope;
  children: ReactNode;
}): JSX.Element {
  return (
    <LayerSurface
      mode={mode}
      z={z}
      active={active}
      mounted={mounted}
      leaving={leaving}
      airspaceKind={airspaceKind}
      source={source}
      fallbackScope={fallbackScope}
      onEscape={onEscape}
      onClick={onClick}
      onMouseDown={onMouseDown}
      className={className}
    >
      {children}
    </LayerSurface>
  );
}
