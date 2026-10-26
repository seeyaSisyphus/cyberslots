/**
 * LayerSurface — 浮层 surface 的统一 portal / 定位 / 层级 owner（B+ 方案）。
 *
 * 一个 surface 只做四件事：
 * 1. 解析 scope（显式 mode → 父 scope → fallbackScope），拿到对应持久 root；
 * 2. 在 active 上升沿分配 per-scope seq，zIndex = zPriority * 100000 + seq；
 * 3. portal 到 root（absolute inset-0），或走旧 host/inline fallback；
 * 4. 唯一负责 airspace reason、overlayHostStore.activeCount、onClick 阻断冒泡。
 *
 * 刻意不把子层 portal 进“父浮层卡片”：卡片有 transform/overflow，会把 fixed
 * 子层裁成卡片大小。嵌套浮层只继承 scope，和父层平级挂到同一个 root。
 */

import {
  useLayoutEffect,
  useRef,
  useState,
  type MouseEventHandler,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { EyeOff } from 'lucide-react';

import { useT } from '../i18n';
import {
  useAirspaceLayer,
  useAirspaceOverlayActive,
  useNativeDockPresent,
  type AirspaceKind,
} from '../store/airspaceStore';
import { useOverlayHostStore } from '../store/overlayHostStore';
import {
  nextLayerSeq,
  registerSurface,
  unregisterSurface,
  updateSurface,
  zPriorityOf,
  type LayerScope,
} from './layerStore';
import { LayerScopeProvider, useResolvedLayerScope } from './LayerScope';
import { useLayerEscape } from './useLayerEscape';

export interface LayerSurfaceProps {
  /** 显式作用域；column surface 在 window 父层里会自动提升为 window。 */
  mode: LayerScope;
  /** legacy z class（z-40 / z-50 / z-[60]）；只用于优先级，不直接决定 DOM 顺序。 */
  z?: string;
  /** 逻辑打开态；active 上升沿分配新 seq。 */
  active?: boolean;
  /** DOM 存活态（open || leaving）；离场期间保持 reason/portal。 */
  mounted?: boolean;
  /**
   * 离场态：离场期间 wrapper 必须让出指针命中（否则会吞掉下层点击，
   * 并让 closeOnBackdrop 的宿主在离场 200ms 内被二次 onClose）。
   * 未显式传时按 className 里的 `overlay-fade-out` 兜底识别（legacy 调用点）。
   */
  leaving?: boolean;
  /** window scope 的 airspace 类型；none 表示明确不登记。 */
  airspaceKind?: AirspaceKind | 'none';
  source?: string;
  /** 无父 scope 时的兜底作用域；HtmlPreviewZoom 用 window。 */
  fallbackScope?: LayerScope;
  onEscape?: () => void;
  onClick?: MouseEventHandler<HTMLDivElement>;
  onMouseDown?: MouseEventHandler<HTMLDivElement>;
  className?: string;
  children: ReactNode;
}

export default function LayerSurface({
  mode,
  z,
  active = true,
  mounted = active,
  leaving,
  airspaceKind,
  source = 'layer.surface',
  fallbackScope,
  onEscape,
  onClick,
  onMouseDown,
  className = '',
  children,
}: LayerSurfaceProps): JSX.Element | null {
  const placement = useResolvedLayerScope(mode, fallbackScope);
  const host = useOverlayHostStore((s) => s.el);
  const priority = zPriorityOf(z);
  const t = useT();
  const dockPresent = useNativeDockPresent();
  const overlayActive = useAirspaceOverlayActive();

  // seq 在首次 render 分配：React 先 render 父、再 render 子，所以父 seq < 子 seq，
  // 嵌套 surface 天然高于宿主；同层后 render 的兄弟 seq 更大。StrictMode 双 render
  // 只会跳号，不会让父子顺序反转。组件关闭后卸载，重开自然拿新 seq。
  const [seq] = useState<number>(() => nextLayerSeq(placement.scope));
  const surfaceIdRef = useRef<string | null>(null);

  // 与旧 OverlaySurface 一致：ChatView 顶栏 pointer-events-none 依赖这个计数。
  useLayoutEffect(() => {
    if (!mounted) return;
    useOverlayHostStore.getState().incrementOverlay();
    return () => useOverlayHostStore.getState().decrementOverlay();
  }, [mounted]);

  // 层台账：mounted 期间只注册一次，active/seq 变化用 update，避免 id 抖动。
  useLayoutEffect(() => {
    if (!mounted) return;
    const id = registerSurface({
      scope: placement.scope,
      priority,
      seq,
      active,
      source,
    });
    surfaceIdRef.current = id;
    return () => {
      unregisterSurface(id);
      surfaceIdRef.current = null;
    };
  }, [mounted]);

  useLayoutEffect(() => {
    const id = surfaceIdRef.current;
    if (!id) return;
    updateSurface(id, { scope: placement.scope, priority, seq, active, source });
  }, [active, placement.scope, priority, seq, source]);

  const resolvedAirspace: AirspaceKind | 'none' =
    airspaceKind ?? (placement.scope === 'window' ? 'overlay' : 'none');

  useAirspaceLayer(
    mounted && placement.scope === 'window' && resolvedAirspace !== 'none',
    resolvedAirspace === 'none' ? 'overlay' : resolvedAirspace,
    source,
  );

  useLayerEscape(mounted && active && !!onEscape, onEscape ?? (() => {}), {
    scope: placement.scope,
    priority,
    seq,
  });

  if (!mounted) return null;

  const rootPath = placement.root !== null;
  const legacyWindow = !rootPath && placement.scope === 'window';
  const legacyColumnHost = !rootPath && placement.scope === 'column' && !!host;
  const inline = !rootPath && placement.scope === 'column' && !host;

  const positionClass = rootPath || legacyColumnHost ? 'absolute inset-0' : 'fixed inset-0';
  const legacyZClass = rootPath ? '' : (z ?? '');
  const dataAttrs: Record<string, string> = {
    'data-layer-scope': placement.scope,
    'data-layer-seq': String(seq),
    'data-layer-priority': String(priority),
    'data-layer-source': source,
    'data-layer-airspace-kind': resolvedAirspace,
    ...(rootPath ? {} : { 'data-layer-legacy': '1' }),
    ...(inline || legacyWindow ? { 'data-airspace-safe': 'layer-surface-legacy' } : {}),
  };

  // 离场首帧宿主仍会传 mounted=true（见 useLayerTransition），但此时遮罩必须
  // 立刻停止命中：CSS 的 `.overlay-fade-out { pointer-events:none }` 会被内联
  // style 覆盖，所以由这里显式裁决。`leaving` 未传时按离场 class 兜底，覆盖
  // 尚未补 active/mounted 的 legacy 调用点。
  const tokens = className.split(/\s+/).filter(Boolean);
  const leavingByClass = tokens.includes('overlay-fade-out');
  const isLeaving = leaving ?? leavingByClass;
  const interactive = mounted && active && !isLeaving;

  // 遮罩底色单一真源（契约 289）：调用点未显式传入背景令牌（modal-backdrop / bg-*）时，
  // 由 LayerSurface 按生效作用域自动注入默认遮罩 —— column 会话列内一律零蒙层
  // （bg-transparent，防三栏局部黑块割裂），window 全屏模态一律自适应毛玻璃（modal-backdrop）。
  const hasExplicitBackdrop = tokens.some((t) => t === 'modal-backdrop' || t.startsWith('bg-'));
  const defaultBackdropClass = hasExplicitBackdrop
    ? ''
    : placement.scope === 'column'
      ? 'bg-transparent'
      : 'modal-backdrop';

  const content = (
    <div
      className={[positionClass, legacyZClass, defaultBackdropClass, className].filter(Boolean).join(' ')}
      style={{
        pointerEvents: interactive ? 'auto' : 'none',
        ...(rootPath ? { zIndex: priority * 100000 + seq } : {}),
      }}
      onClick={(event) => {
        onClick?.(event);
        // 嵌套 surface 的遮罩点击不得冒泡到父 surface 的 onClick（否则父层一起关）。
        event.stopPropagation();
      }}
      onMouseDown={onMouseDown}
      {...dataAttrs}
    >
      <LayerScopeProvider scope={placement.scope}>{children}</LayerScopeProvider>
      {legacyWindow && dockPresent && overlayActive && host ? (
        <div className="pointer-events-none absolute bottom-1.5 right-3 flex select-none items-center gap-1 rounded-full bg-bg-panel/85 px-2.5 py-1 text-[11px] text-ink-faint shadow-sm backdrop-blur-sm">
          <EyeOff size={12} />
          <span>{t('airspaceHiddenHint')}</span>
        </div>
      ) : null}
    </div>
  );

  if (rootPath) return createPortal(content, placement.root!);
  if (legacyWindow) return createPortal(content, document.body);
  if (legacyColumnHost) return createPortal(content, host!);
  return content;
}
