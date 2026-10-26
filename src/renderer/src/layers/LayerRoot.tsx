/**
 * LayerRoot — 持久 scope 根（B+ 方案）。
 *
 * window root：body 直属、fixed inset-0、zIndex 60、pointer-events:none。
 * 它是全窗浮层的唯一坐标空间；所有 window surface portal 到这里。
 * column root：ChatView 会话列内、absolute inset-0、zIndex 55、pointer-events:none。
 * 它是列内浮层的唯一坐标空间；所有 column surface portal 到这里。
 *
 * 两个 root 都刻意不加 isolation / transform / filter / backdrop-filter：
 * - zIndex 本身已经创建 stacking context，不需要 isolation；
 * - isolation 会成为 backdrop root，让子层 modal-backdrop 的 backdrop-filter
 *   采样不到页面背景（毛玻璃消失）。
 *
 * airspace 提示只在 window root 渲染一次；surface 自己不再各渲染一份。
 */

import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { EyeOff } from 'lucide-react';

import { useT } from '../i18n';
import { useAirspaceOverlayActive, useNativeDockPresent } from '../store/airspaceStore';
import { useOverlayHostStore } from '../store/overlayHostStore';
import { clearRoot, setRoot, type LayerScope } from './layerStore';

const WINDOW_ROOT_Z = 60;
const COLUMN_ROOT_Z = 55;

export default function LayerRoot({ scope }: { scope: LayerScope }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const t = useT();
  const dockPresent = useNativeDockPresent();
  const overlayActive = useAirspaceOverlayActive();
  const host = useOverlayHostStore((s) => s.el);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setRoot(scope, el);
    return () => clearRoot(scope, el);
  }, [scope]);

  const node = (
    <div
      ref={ref}
      data-layer-root={scope}
      data-airspace-safe={scope === 'window' ? 'layer-root-window' : 'layer-root-column'}
      style={{
        position: scope === 'window' ? 'fixed' : 'absolute',
        inset: 0,
        zIndex: scope === 'window' ? WINDOW_ROOT_Z : COLUMN_ROOT_Z,
        pointerEvents: 'none',
      }}
    >
      {scope === 'window' && dockPresent && overlayActive && host ? (
        <div
          className="pointer-events-none absolute bottom-1.5 right-3 flex select-none items-center gap-1 rounded-full bg-bg-panel/85 px-2.5 py-1 text-[11px] text-ink-faint shadow-sm backdrop-blur-sm"
          style={{ zIndex: 9999999 }}
        >
          <EyeOff size={12} />
          <span>{t('airspaceHiddenHint')}</span>
        </div>
      ) : null}
    </div>
  );

  return scope === 'window' ? createPortal(node, document.body) : node;
}
