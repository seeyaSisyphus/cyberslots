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
import { CHAT_WIDE_VEIL_HOST_MIN_PX } from '@shared/chatWidth';
import {
  useAirspaceLayer,
  useAirspaceOverlayActive,
  useNativeDockPresent,
  type AirspaceKind,
} from '../store/airspaceStore';
import { useOverlayHostStore } from '../store/overlayHostStore';
import { rlog } from '../log/logger';
import {
  nextLayerSeq,
  registerSurface,
  setLayerErrorReporter,
  unregisterSurface,
  updateSurface,
  zPriorityOf,
  type LayerScope,
} from './layerStore';
import { ConversationSurfaceReset } from '../components/stream/ConversationColumnShell';
import {
  LayerScopeProvider,
  useLayerParentPriority,
  useLayerParentScope,
  useLayerParentSeq,
  useResolvedLayerScope,
} from './LayerScope';
import { useLayerEscape } from './useLayerEscape';
import {
  LAYER_PRIORITY_CLASS,
  LAYER_PRIORITY_STRIDE,
  resolveLayerTierZ,
  type LayerTier,
} from './zIndex';

if (typeof window !== 'undefined') {
  setLayerErrorReporter((message, data) => rlog.error('layer', message, data));
}

export interface LayerSurfaceProps {
  /** 显式作用域；column surface 在 window 父层里会自动提升为 window。 */
  mode: LayerScope;
  /** 语义档位（dialog / confirm / critical）；与 `z` 互斥。 */
  tier?: LayerTier;
  /** legacy z class（z-40 / z-50 / z-[60]）；只用于优先级，不直接决定 DOM 顺序。与 `tier` 互斥。 */
  z?: string;
  /** 逻辑打开态；active 上升沿分配新 seq。 */
  active?: boolean;
  /** 单槽弹窗在保持 `active=true` 原地替换内容时，传入新键以重新分配更高 seq。 */
  seqKey?: string | number;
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
  tier,
  z,
  active = true,
  seqKey,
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
  const parentScope = useLayerParentScope();
  const parentPriority = useLayerParentPriority();
  const parentSeq = useLayerParentSeq();
  const host = useOverlayHostStore((s) => s.el);
  const effectiveZ = resolveLayerTierZ(tier, z) ?? LAYER_PRIORITY_CLASS.dialog;
  const ownPriority = zPriorityOf(effectiveZ);
  const priority =
    parentScope === placement.scope && parentPriority !== null
      ? Math.max(ownPriority, parentPriority)
      : ownPriority;
  const t = useT();
  const dockPresent = useNativeDockPresent();
  const overlayActive = useAirspaceOverlayActive();

  // seq 仅在挂载初始化或提交期 useLayoutEffect 分配（杜绝 Concurrent/Suspense 中止渲染污染 refs 与全局 seq）：
  // parentSeq === 0 表示祖先 LayerSurface 正在首开等待取号，子层必须延后，防止 parent seq 反超 child seq。
  const effectiveActive = mounted && active;
  const parentSeqReady = parentSeq !== 0;
  const [seqState, setSeqState] = useState<{
    scope: LayerScope;
    seq: number;
    seqKey: string | number | undefined;
    active: boolean;
    parentSeq: number | null;
  }>(() => ({
    scope: placement.scope,
    seq: mounted && parentSeqReady ? nextLayerSeq(placement.scope) : 0,
    seqKey,
    active: effectiveActive,
    parentSeq,
  }));

  useLayoutEffect(() => {
    if (!mounted) {
      if (seqState.active || seqState.seq !== 0 || seqState.parentSeq !== parentSeq) {
        setSeqState({ scope: placement.scope, seq: 0, seqKey, active: false, parentSeq });
      }
      return;
    }
    if (!parentSeqReady) return;
    const parentSeqChanged = parentSeq !== null && seqState.parentSeq !== parentSeq;
    const needsNewSeq =
      seqState.seq === 0 ||
      seqState.scope !== placement.scope ||
      (effectiveActive && !seqState.active) ||
      (effectiveActive && seqState.seqKey !== seqKey) ||
      (effectiveActive && parentSeqChanged);
    if (needsNewSeq) {
      setSeqState({
        scope: placement.scope,
        seq: nextLayerSeq(placement.scope),
        seqKey,
        active: effectiveActive,
        parentSeq,
      });
      return;
    }
    if (
      seqState.active !== effectiveActive ||
      seqState.seqKey !== seqKey ||
      seqState.parentSeq !== parentSeq
    ) {
      setSeqState((prev) => ({
        ...prev,
        active: effectiveActive,
        seqKey,
        parentSeq,
      }));
    }
  }, [
    effectiveActive,
    mounted,
    parentSeq,
    parentSeqReady,
    placement.scope,
    seqKey,
    seqState.active,
    seqState.parentSeq,
    seqState.scope,
    seqState.seq,
    seqState.seqKey,
  ]);
  const seq = seqState.seq;
  const surfaceIdRef = useRef<string | null>(null);

  // 与旧 OverlaySurface 一致：ChatView 顶栏 pointer-events-none 依赖这个计数。
  useLayoutEffect(() => {
    if (!mounted) return;
    useOverlayHostStore.getState().incrementOverlay();
    return () => useOverlayHostStore.getState().decrementOverlay();
  }, [mounted]);

  // 层台账：mounted 且拿到有效 seq 后注册一次，active/seq 变化用 update，避免 id 抖动与 seq=0 入账。
  useLayoutEffect(() => {
    if (!mounted || seq === 0) return;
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
  }, [mounted, seq > 0]);

  useLayoutEffect(() => {
    const id = surfaceIdRef.current;
    if (!id || seq === 0) return;
    updateSurface(id, { scope: placement.scope, priority, seq, active, source });
  }, [active, placement.scope, priority, seq, source]);

  const resolvedAirspace: AirspaceKind | 'none' =
    airspaceKind ?? (placement.scope === 'window' ? 'overlay' : 'none');

  useAirspaceLayer(
    mounted && placement.scope === 'window' && resolvedAirspace !== 'none',
    resolvedAirspace === 'none' ? 'overlay' : resolvedAirspace,
    source,
  );

  useLayerEscape(mounted && active && seq > 0 && !!onEscape, onEscape ?? (() => {}), {
    scope: placement.scope,
    priority,
    seq,
  });

  const tokens = className.split(/\s+/).filter(Boolean);
  const hasExplicitBackdrop = tokens.some((t) => t === 'modal-backdrop' || t.startsWith('bg-'));
  const allowWideVeil = !hasExplicitBackdrop || tokens.includes('bg-transparent');

  // 方案 A（宽列弹窗同色轻雾化）：仅当用户调宽对话区（data-chat-wide='1'）且会话列
  // 实际宽 > 816px（足以露出 780px 弹窗两侧正文）时启用轻雾化，默认 768px 或窄列保持纯透明。
  // 同步监听 data-chat-wide 属性变更，防止用户在弹窗保持挂载时进设置页调宽导致遮罩滞后。
  const [columnWideVeil, setColumnWideVeil] = useState(false);
  useLayoutEffect(() => {
    if (!mounted || placement.scope !== 'column' || !allowWideVeil || typeof document === 'undefined') {
      setColumnWideVeil(false);
      return;
    }
    const target = placement.root ?? host;
    const isChatWide = (): boolean => document.documentElement.dataset.chatWide === '1';
    const measure = (): void => {
      const w = target?.clientWidth ?? 0;
      setColumnWideVeil(isChatWide() && w > CHAT_WIDE_VEIL_HOST_MIN_PX);
    };
    measure();
    const ro =
      target && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (ro && target) ro.observe(target);
    const mo =
      typeof MutationObserver !== 'undefined' ? new MutationObserver(measure) : null;
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-chat-wide'] });
    return () => {
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [mounted, placement.scope, placement.root, host, allowWideVeil]);

  if (!mounted) return null;

  const rootPath = placement.root !== null;
  const legacyWindow = !rootPath && placement.scope === 'window';
  const legacyColumnHost = !rootPath && placement.scope === 'column' && !!host;
  const inline = !rootPath && placement.scope === 'column' && !host;

  const positionClass = rootPath || legacyColumnHost ? 'absolute inset-0' : 'fixed inset-0';
  const legacyZClass = rootPath ? '' : (effectiveZ ?? '');
  const leavingByClass = tokens.includes('overlay-fade-out');
  const isLeaving = leaving ?? leavingByClass;
  const interactive = mounted && active && !isLeaving;

  // 遮罩底色单一真源（契约 289）：调用点未显式传入背景令牌（modal-backdrop / bg-*）时，
  // 由 LayerSurface 按生效作用域自动注入默认遮罩 —— column 会话列内一律零蒙层
  // （bg-transparent，防三栏局部黑块割裂），window 全屏模态一律自适应毛玻璃（modal-backdrop）。
  const defaultBackdropClass = hasExplicitBackdrop
    ? ''
    : placement.scope === 'column'
      ? 'bg-transparent'
      : 'modal-backdrop';

  const dataAttrs: Record<string, string> = {
    'data-layer-scope': placement.scope,
    'data-layer-seq': String(seq),
    'data-layer-priority': String(priority),
    'data-layer-source': source,
    'data-layer-airspace-kind': resolvedAirspace,
    ...(placement.scope === 'column' && columnWideVeil && allowWideVeil ? { 'data-column-veil': '1' } : {}),
    ...(rootPath ? {} : { 'data-layer-legacy': '1' }),
    ...(inline || legacyWindow ? { 'data-airspace-safe': 'layer-surface-legacy' } : {}),
  };

  const content = (
    <div
      className={[positionClass, legacyZClass, defaultBackdropClass, className].filter(Boolean).join(' ')}
      style={{
        pointerEvents: interactive ? 'auto' : 'none',
        ...(rootPath ? { zIndex: priority * LAYER_PRIORITY_STRIDE + seq } : {}),
      }}
      onClick={(event) => {
        onClick?.(event);
        // 嵌套 surface 的遮罩点击不得冒泡到父 surface 的 onClick（否则父层一起关）。
        event.stopPropagation();
      }}
      onMouseDown={onMouseDown}
      {...dataAttrs}
    >
      <LayerScopeProvider scope={placement.scope} priority={priority} seq={seq}>
        {children}
      </LayerScopeProvider>
      {legacyWindow && dockPresent && overlayActive && host ? (
        <div className="pointer-events-none absolute bottom-1.5 right-3 flex select-none items-center gap-1 rounded-full bg-bg-panel/85 px-2.5 py-1 text-[11px] text-ink-faint shadow-sm backdrop-blur-sm">
          <EyeOff size={12} />
          <span>{t('airspaceHiddenHint')}</span>
        </div>
      ) : null}
    </div>
  );

  if (rootPath) return createPortal(<ConversationSurfaceReset>{content}</ConversationSurfaceReset>, placement.root!);
  if (legacyWindow) return createPortal(<ConversationSurfaceReset>{content}</ConversationSurfaceReset>, document.body);
  if (legacyColumnHost) return createPortal(<ConversationSurfaceReset>{content}</ConversationSurfaceReset>, host!);
  return content;
}
