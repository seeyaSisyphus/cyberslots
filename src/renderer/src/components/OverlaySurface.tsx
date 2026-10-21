/**
 * OverlaySurface — 桌面全屏浮层统一底座（airspace 统一契约）。
 *
 * 两种模式，调用点**显式**声明（刻意没有 auto）：
 * - `column`：portal 进会话列宿主（overlayHostStore），`absolute inset-0`。
 *   物理上不与 dock「网页」的 WebContentsView 重叠，网页保持可见可交互；
 *   不登记 airspace reason、不渲染提示。无宿主（总控台/设置页等）时**就地**
 *   渲染 `fixed inset-0`（与改造前 ColumnOverlay 一致），不 portal、不登记
 *   reason —— 无 ChatView 即无 dock，不存在遮挡。
 * - `window`：portal 到 document.body，`fixed inset-0`，自动登记一条 overlay
 *   reason 让原生 view 让位；若 dock 网页确实在屏上，右下角渲染
 *   「网页已暂时隐藏 · 关闭后恢复」提示。
 *
 * 不做「按 dock 是否出现动态选挂载目标」：那会在 dock 开合时重挂整棵子树，
 * 丢表单状态并重播进场动画（DialogFrame.hostSeenRef 的存在就是为治这个）。
 *
 * 离场动效与隐藏原因同寿：reason 在组件挂载期间一直持有，调用方用
 * useMenuAnimation/useOverlayTransition 把 surface 留到离场动画播完再卸载，
 * 动画期间网页不会提前闪回。
 *
 * 同时维护 overlayHostStore.activeCount（ChatView 顶栏 pointer-events-none 判据）。
 */

import { useLayoutEffect, type MouseEventHandler, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { EyeOff } from 'lucide-react';

import { useT } from '../i18n';
import { useAirspaceStore, useNativeDockPresent } from '../store/airspaceStore';
import { useOverlayHostStore } from '../store/overlayHostStore';

export type OverlaySurfaceMode = 'column' | 'window';

export default function OverlaySurface({
  mode,
  z = 'z-40',
  className = '',
  onClick,
  onMouseDown,
  source = 'overlay',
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
  children: ReactNode;
}): JSX.Element {
  const t = useT();
  const host = useOverlayHostStore((s) => s.el);
  const dockPresent = useNativeDockPresent();
  // 三种落点：
  // - column：有会话列宿主 → portal 进宿主（absolute），物理避开 dock；
  // - inline：请求 column 但无宿主 → 就地 fixed（无 ChatView 即无 dock，不登记 reason）；
  // - window：显式全窗 → portal 到 body、登记 overlay reason、必要时渲染提示。
  const column = mode === 'column' && !!host;
  const inline = mode === 'column' && !host;
  const windowMode = mode === 'window';

  useLayoutEffect(() => {
    useOverlayHostStore.getState().incrementOverlay();
    return () => useOverlayHostStore.getState().decrementOverlay();
  }, []);

  useLayoutEffect(() => {
    if (!windowMode) return;
    const unregister = useAirspaceStore.getState().register({ kind: 'overlay', source });
    return unregister;
  }, [windowMode, source]);

  if (column && host) {
    return createPortal(
      <div
        className={`absolute inset-0 ${z} ${className}`}
        onClick={onClick}
        onMouseDown={onMouseDown}
      >
        {children}
      </div>,
      host,
    );
  }

  if (inline) {
    // 无宿主：就地 fixed（不 portal、不登记 reason）。保持改造前 ColumnOverlay
    // 的 DOM 归属 —— 测试与总控台/新建会话等无 dock 场景都依赖它。
    return (
      <div
        data-airspace-safe="overlay-surface-inline-no-host"
        className={`fixed inset-0 ${z} ${className}`}
        onClick={onClick}
        onMouseDown={onMouseDown}
      >
        {children}
      </div>
    );
  }

  // 原语自身就是合规路径（airspace 由 useAirspaceStore 登记、原生 view 让位），
  // 声明 safe 让 DEV 现场审计只盯运行期拼出来的裸 fixed 层。
  return createPortal(
    <div
      data-airspace-safe="overlay-surface"
      className={`fixed inset-0 ${z} ${className}`}
      onClick={onClick}
      onMouseDown={onMouseDown}
    >
      {children}
      {dockPresent && host ? (
        <div className="pointer-events-none absolute bottom-1.5 right-3 flex select-none items-center gap-1 rounded-full bg-bg-panel/85 px-2.5 py-1 text-[11px] text-ink-faint shadow-sm backdrop-blur-sm">
          <EyeOff size={12} />
          <span>{t('airspaceHiddenHint')}</span>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
