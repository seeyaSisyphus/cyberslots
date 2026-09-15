/**
 * HtmlPreviewZoom — 手机端 HTML 预览「放大查看」全屏弹窗（拖动平移 + 双指捏合缩放）。
 *
 * 安全边界与卡片严格一致（勿放宽）：iframe 恒定 sandbox="allow-scripts"（绝不加
 * allow-same-origin，预览文档必须留在不透明源）、referrerPolicy="no-referrer"、
 * allow=""；弹窗不向帧内暴露任何桥，唯一入站通道是量高消息，按
 * event.source === iframe.contentWindow + data.source === 'cs-preview' 双重校验（与卡片同口径）。
 *
 * 两种模式：
 *  - 手势模式（文档无作者脚本时的默认）：整页画布（width = 舞台宽、height = 文档真实
 *    高度）+ transform 位姿，舞台接管指针 —— 单指/鼠标拖动平移、双指捏合缩放（夹住时
 *    同步平移）、双击 1x ⇄ ZOOM_LIMITS.doubleTap；iframe 自身 pointer-events:none
 *    （否则帧内会吃掉指针）。
 *  - 交互模式（文档含作者脚本时的默认）：iframe 缩成舞台尺寸且不套 transform —— 单指
 *    上下滑就是帧内原生滚动（若把 iframe 撑成整页高度，帧内不存在滚动区、舞台又不接管
 *    手势，长文档会完全滚不动），按钮/链接直接可点；工具条缩放按钮点击即自动切回手势
 *    模式再执行，避免「点了没反应」。
 *
 * 几何真源是 @shared/zoomPan（与桌面端同一实现）：内容中心 = 舞台中心，渲染 = 居中
 * 定位 + transform: translate(x px, y px) scale(s) + transform-origin:center；每次变更
 * 都过 clampTransform，保证「不拖出空隙」。顶部对齐位姿统一由 topAlignedTransform 给出
 * （打开 / 适应宽度 / 重置），长文档打开即停在开头。
 *
 * 位姿同步契约：用户尚未动手（userMovedRef === false）时，任何 view / content 变化都会
 * 重算「适应宽度 + 顶部对齐」——runtime 真实高度晚到、转屏、键盘/安全区变化都让文档停在
 * 开头，而不是被垂直居中到长文档中段；用户动过之后只做 clampTransform 夹紧。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, Hand, Maximize, MousePointerClick, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';

import {
  ZOOM_LIMITS,
  applyPan,
  clampTransform,
  distance,
  fitWidthScale,
  midpoint,
  pinchUpdate,
  topAlignedTransform,
  zoomAround,
  type ZoomPoint,
  type ZoomSize,
  type ZoomTransform,
} from '@shared/zoomPan';

import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';

/** iframe → 父窗口的量高协议标记（与 shared runtime 里的 SOURCE 常量逐字一致）。 */
const RUNTIME_SOURCE = 'cs-preview';
/** 内容高度夹紧区间：runtime 上限 30000px，过矮的文档给足观察画布。 */
const MIN_CONTENT_H = 200;
const MAX_CONTENT_H = 30000;
/** 首帧高度：runtime 首次上报前的占位画布。 */
const DEFAULT_CONTENT_H = 800;
/** 判定「已在放大态」的容差，避免 0.999x 被当成放大态。 */
const ONE_X_EPSILON = 0.01;
/** 双触判定窗口 / 位移容差：超出即视为拖动而非轻点。 */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP_PX = 12;

const IDENTITY: ZoomTransform = { scale: 1, x: 0, y: 0 };
const TOOL_BTN =
  'flex h-9 min-w-9 shrink-0 items-center justify-center rounded-full px-2 transition active:scale-95';
const TOOL_STYLE: React.CSSProperties = { background: 'rgba(255,255,255,0.14)', color: '#fff' };

export interface HtmlPreviewZoomProps {
  /** 预览文档（打开瞬间快照，流式刷新时取最新 prop）。 */
  html: string;
  title: string;
  /** needs.inlineScripts → true 时默认进「交互模式」，否则默认「手势模式」。 */
  interactiveDoc: boolean;
  onClose: () => void;
  /** 复用卡片的分享/保存实现（导出完整 HTML）。 */
  onSave?: () => void;
}

function readViewport(): ZoomSize {
  if (typeof window === 'undefined') return { width: 0, height: 0 };
  return { width: window.innerWidth || 0, height: window.innerHeight || 0 };
}

function clampContentH(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CONTENT_H;
  return Math.round(Math.max(MIN_CONTENT_H, Math.min(MAX_CONTENT_H, value)));
}

export default function HtmlPreviewZoom({
  html,
  title,
  interactiveDoc,
  onClose,
  onSave,
}: HtmlPreviewZoomProps): JSX.Element | null {
  const t = useT();
  const [doc, setDoc] = useState(html);
  const [mode, setMode] = useState<'gesture' | 'interact'>(interactiveDoc ? 'interact' : 'gesture');
  const [stage, setStage] = useState<ZoomSize>(() => readViewport());
  const [contentH, setContentH] = useState(DEFAULT_CONTENT_H);
  const [transform, setTransform] = useState<ZoomTransform>(IDENTITY);

  const stageRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const transformRef = useRef<ZoomTransform>(IDENTITY);
  /** 活跃指针（舞台中心相对坐标）；键为 pointerId。 */
  const pointersRef = useRef<Map<number, ZoomPoint>>(new Map());
  /** 捏合基准：起始变换 + 起始锚点/间距（边捏边平移靠锚点位移）。 */
  const pinchRef = useRef<{ base: ZoomTransform; anchor: ZoomPoint; distance: number } | null>(null);
  const tapRef = useRef<{ point: ZoomPoint; at: number; moved: boolean } | null>(null);
  const lastTapRef = useRef<{ point: ZoomPoint; at: number } | null>(null);
  const lastDoubleTapRef = useRef(0);
  /** 用户是否已亲手动过位姿（拖动 / 捏合 / 双击 / 缩放按钮）：false 期间恒顶部对齐。 */
  const userMovedRef = useRef(false);

  const gestureEnabled = mode === 'gesture';

  // 舞台尺寸：视口兜底 → ResizeObserver 精确值；0 尺寸（尚未布局/隐藏）不覆盖，
  // 否则瞬时 0 会把画布压成一条线。
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = (): void => {
      const rect = el.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      if (width <= 0 || height <= 0) return;
      setStage((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    measure();
    if (typeof ResizeObserver !== 'function') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 打开期锁住底层滚动（卸载还原；应用无全局滚动锁惯例，这里就地接管）。
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  // 系统返回键只关弹窗（与 Lightbox / Sheet 同一套 back-intercept 栈）。
  useBackIntercept(true, onClose, { modal: 'html-preview-zoom' });

  // 文档快照：打开时取 prop，流式期间跟随最新 prop 刷新。
  useEffect(() => {
    setDoc(html);
  }, [html]);

  const view = useMemo<ZoomSize>(
    () => ({ width: Math.max(1, Math.round(stage.width)), height: Math.max(1, Math.round(stage.height)) }),
    [stage.width, stage.height],
  );
  const content = useMemo<ZoomSize>(
    () => ({ width: view.width, height: clampContentH(contentH) }),
    [view.width, contentH],
  );

  const commitTransform = useCallback((next: ZoomTransform): void => {
    transformRef.current = next;
    setTransform(next);
  }, []);

  const clampNow = useCallback(
    (next: ZoomTransform): ZoomTransform => clampTransform(next, view, content),
    [view, content],
  );

  // 位姿同步（唯一入口）：
  //  - 用户尚未动手 → 恒「适应宽度 + 顶部对齐」重算：打开时、runtime 真实高度晚到、
  //    转屏、键盘/安全区变化都让文档停在开头（长文档不再从中间看起）；
  //  - 用户动过 → 只把现有变换夹回合法区间（内容变矮 / 舞台变化时吸附边界，
  //    不打扰已经手动摆好的位姿）。
  useEffect(() => {
    if (stage.width <= 0 || stage.height <= 0) return;
    const cur = transformRef.current;
    const next = userMovedRef.current
      ? clampTransform(cur, view, content)
      : topAlignedTransform(view, content, fitWidthScale(view, content));
    if (next.scale !== cur.scale || next.x !== cur.x || next.y !== cur.y) commitTransform(next);
  }, [stage.width, stage.height, view, content, commitTransform]);

  // 量高：必须来自本帧 contentWindow（杜绝外部消息伪造画布尺寸）。
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const data = event.data as { source?: unknown; type?: unknown; height?: unknown } | null;
      if (!data || typeof data !== 'object' || data.source !== RUNTIME_SOURCE) return;
      if (data.type !== 'height') return;
      setContentH(clampContentH(typeof data.height === 'number' ? data.height : 0));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  /** 客户端坐标 → 舞台中心相对坐标（zoomPan 的全部锚点/位移都在这个坐标系里）。 */
  const toStagePoint = useCallback(
    (e: { clientX: number; clientY: number }): ZoomPoint => {
      const rect = stageRef.current?.getBoundingClientRect();
      return {
        x: e.clientX - ((rect?.left ?? 0) + view.width / 2),
        y: e.clientY - ((rect?.top ?? 0) + view.height / 2),
      };
    },
    [view.width, view.height],
  );

  const resetPointers = (): void => {
    pointersRef.current.clear();
    pinchRef.current = null;
    tapRef.current = null;
  };

  /**
   * 工具条动作统一入口：交互模式画布是「舞台尺寸 + 恒等位姿」，按钮点了在画面上看不到
   * 任何变化，故点击即自动切回手势模式（整页画布）再执行；同时标记用户已亲手动过位姿。
   */
  const runToolAction = (action: () => void): void => {
    userMovedRef.current = true;
    resetPointers();
    if (!gestureEnabled) setMode('gesture');
    action();
  };

  /** 工具条缩放：锚点 = 舞台中心（zoomAround 的第二参是目标倍率，不是增量）。 */
  const zoomBy = (factor: number): void => {
    runToolAction(() => {
      const cur = transformRef.current;
      commitTransform(clampNow(zoomAround(cur, cur.scale * factor, { x: 0, y: 0 })));
    });
  };

  /** 适应宽度：fit width + 顶部对齐（与打开时的初始位姿同口径）。 */
  const fitWidth = (): void => {
    runToolAction(() => commitTransform(topAlignedTransform(view, content, fitWidthScale(view, content))));
  };

  /** 重置缩放：100% + 顶部对齐。 */
  const resetZoom = (): void => {
    runToolAction(() => commitTransform(topAlignedTransform(view, content, 1)));
  };

  /** 双击/双触：1x ⇄ doubleTap（锚点 = 手势落点），放大态一键回 1x。 */
  const toggleZoomAt = useCallback(
    (point: ZoomPoint): void => {
      userMovedRef.current = true;
      const cur = transformRef.current;
      // 放大态双击 → 回到 1× 且**顶部对齐**（长文档不该跳回中段，与桌面端同款）
      const next =
        cur.scale > 1 + ONE_X_EPSILON
          ? topAlignedTransform(view, content, 1)
          : zoomAround(cur, ZOOM_LIMITS.doubleTap, point);
      commitTransform(clampNow(next));
      haptics.impact('light');
    },
    [commitTransform, clampNow, view, content],
  );

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!gestureEnabled) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const point = toStagePoint(e);
    pointersRef.current.set(e.pointerId, point);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* 老内核无指针捕获：坐标计算不依赖它，仅影响移出舞台后的续跟 */
    }
    const list = Array.from(pointersRef.current.values());
    if (list.length >= 2) {
      pinchRef.current = {
        base: transformRef.current,
        anchor: midpoint(list[0], list[1]),
        distance: distance(list[0], list[1]),
      };
      tapRef.current = null;
      return;
    }
    // 单指按下：先按平移走，抬手时再判是否够格算双触。
    pinchRef.current = null;
    tapRef.current = { point, at: Date.now(), moved: false };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!gestureEnabled) return;
    const pointers = pointersRef.current;
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const next = toStagePoint(e);
    pointers.set(e.pointerId, next);
    const list = Array.from(pointers.values());

    if (list.length >= 2) {
      const pinch = pinchRef.current;
      if (!pinch) {
        pinchRef.current = {
          base: transformRef.current,
          anchor: midpoint(list[0], list[1]),
          distance: distance(list[0], list[1]),
        };
        return;
      }
      userMovedRef.current = true;
      commitTransform(
        clampNow(
          pinchUpdate(
            pinch.base,
            { distance: pinch.distance, anchor: pinch.anchor },
            { distance: distance(list[0], list[1]), anchor: midpoint(list[0], list[1]) },
          ),
        ),
      );
      return;
    }

    const tap = tapRef.current;
    if (tap && !tap.moved) {
      const moved = Math.hypot(next.x - tap.point.x, next.y - tap.point.y);
      if (moved > DOUBLE_TAP_SLOP_PX) tap.moved = true;
    }
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    if (dx === 0 && dy === 0) return;
    userMovedRef.current = true;
    commitTransform(clampNow(applyPan(transformRef.current, dx, dy)));
  };

  const endPointer = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.delete(e.pointerId);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* 未捕获成功时释放会抛：忽略 */
    }
    if (pointersRef.current.size > 0) {
      // 双指抬起一指：立刻以当前变换为新基准继续平移，松手瞬间不跳变。
      pinchRef.current = null;
      return;
    }
    pinchRef.current = null;
    const tap = tapRef.current;
    tapRef.current = null;
    if (!gestureEnabled || !tap || tap.moved) {
      lastTapRef.current = null;
      return;
    }
    const now = Date.now();
    const last = lastTapRef.current;
    if (last && now - last.at < DOUBLE_TAP_MS) {
      lastTapRef.current = null;
      lastDoubleTapRef.current = now;
      toggleZoomAt(tap.point);
      return;
    }
    lastTapRef.current = { point: tap.point, at: now };
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>): void => {
    if (!gestureEnabled) return;
    // 触屏双触已在 endPointer 里处理，这里吞掉同一次手势合成的 dblclick。
    if (Date.now() - lastDoubleTapRef.current < DOUBLE_TAP_MS) return;
    lastDoubleTapRef.current = Date.now();
    toggleZoomAt(toStagePoint(e));
  };

  const toggleMode = (): void => {
    haptics.impact('light');
    resetPointers();
    lastTapRef.current = null;
    const next = gestureEnabled ? 'interact' : 'gesture';
    // 交互 → 手势：没动过位姿就重新顶部对齐（长文档从头看起），动过则保留原变换。
    if (next === 'gesture' && !userMovedRef.current) {
      commitTransform(topAlignedTransform(view, content, fitWidthScale(view, content)));
    }
    setMode(next);
  };

  const close = (): void => {
    resetPointers();
    onClose();
  };

  const save = (): void => {
    if (!onSave) return;
    haptics.impact('light');
    try {
      const result: unknown = onSave();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch(() => haptics.notification('error'));
      }
    } catch {
      // 分享/保存失败不打断查看，只给一次错误触感
      haptics.notification('error');
    }
  };

  // 交互模式恒等位姿 → 百分比恒 100%（真实缩放由帧内原生滚动取代）。
  const percent = gestureEnabled ? Math.round(transform.scale * 100) : 100;
  const hint = gestureEnabled ? t('htmlPreviewGestureHint') : t('htmlPreviewInteractMode');
  // 画布高度：手势模式 = 整页（文档真实高度，单指拖动 = 平移整页）；交互模式 = 舞台
  // 高度（帧内自成一屏，单指上下滑 = 帧内原生滚动）。
  const canvasHeight = gestureEnabled ? content.height : view.height;
  const canvasStyle: React.CSSProperties = {
    position: 'absolute',
    left: '50%',
    top: '50%',
    width: view.width,
    height: canvasHeight,
    marginLeft: -Math.round(view.width / 2),
    marginTop: -Math.round(canvasHeight / 2),
    transform: gestureEnabled
      ? 'translate(' +
        Math.round(transform.x) +
        'px, ' +
        Math.round(transform.y) +
        'px) scale(' +
        transform.scale +
        ')'
      : 'none',
    transformOrigin: 'center',
    willChange: gestureEnabled ? 'transform' : undefined,
  };

  const node = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="overlay-in fixed inset-0 z-50 flex flex-col"
      style={{
        background: 'rgba(0,0,0,0.92)',
        color: '#fff',
        touchAction: gestureEnabled ? 'none' : undefined,
        userSelect: 'none',
        WebkitUserSelect: 'none',
        WebkitTouchCallout: 'none',
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <header
        className="flex shrink-0 items-center gap-1.5 px-2 pb-1.5"
        style={{
          paddingTop: 'max(6px, env(safe-area-inset-top, 0px))',
          background: 'rgba(255,255,255,0.06)',
          borderBottom: '1px solid rgba(255,255,255,0.08)',
        }}
      >
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium leading-[18px]">{title}</span>
        <button
          type="button"
          onClick={close}
          title={t('close')}
          aria-label={t('close')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition active:scale-95"
          style={TOOL_STYLE}
        >
          <X size={16} />
        </button>
      </header>

      <div
        ref={stageRef}
        data-testid="html-preview-zoom-stage"
        className="relative min-h-0 flex-1 overflow-hidden"
        style={{ touchAction: gestureEnabled ? 'none' : 'auto' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onDoubleClick={onDoubleClick}
      >
        <div data-testid="html-preview-zoom-canvas" style={canvasStyle}>
          <iframe
            ref={iframeRef}
            title={title}
            sandbox="allow-scripts"
            srcDoc={doc}
            referrerPolicy="no-referrer"
            allow=""
            style={{
              display: 'block',
              width: view.width + 'px',
              // 交互模式 = 舞台高度（帧内原生滚动）；手势模式 = 画布整页高度。
              height: canvasHeight + 'px',
              border: 'none',
              background: 'transparent',
              pointerEvents: gestureEnabled ? 'none' : 'auto',
            }}
          />
        </div>
      </div>

      <footer
        className="flex shrink-0 flex-col gap-1 px-3 pt-1.5"
        style={{
          paddingBottom: 'max(10px, env(safe-area-inset-bottom, 0px))',
          background: 'rgba(255,255,255,0.06)',
          borderTop: '1px solid rgba(255,255,255,0.08)',
        }}
      >
        <div className="text-center text-[10.5px] leading-4" style={{ color: 'rgba(255,255,255,0.62)' }}>
          {hint}
        </div>
        <div className="flex items-center justify-center gap-1">
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              zoomBy(1 / ZOOM_LIMITS.step);
            }}
            title={t('htmlPreviewZoomOut')}
            aria-label={t('htmlPreviewZoomOut')}
            className={TOOL_BTN}
            style={TOOL_STYLE}
          >
            <ZoomOut size={16} />
          </button>
          <span
            data-testid="html-preview-zoom-percent"
            className="min-w-11 text-center text-[11.5px] leading-none tabular-nums"
            style={{ color: '#fff' }}
          >
            {percent + '%'}
          </span>
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              zoomBy(ZOOM_LIMITS.step);
            }}
            title={t('htmlPreviewZoomIn')}
            aria-label={t('htmlPreviewZoomIn')}
            className={TOOL_BTN}
            style={TOOL_STYLE}
          >
            <ZoomIn size={16} />
          </button>
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              fitWidth();
            }}
            title={t('htmlPreviewZoomFit')}
            aria-label={t('htmlPreviewZoomFit')}
            className={TOOL_BTN}
            style={TOOL_STYLE}
          >
            <Maximize size={16} />
          </button>
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              resetZoom();
            }}
            title={t('htmlPreviewZoomReset')}
            aria-label={t('htmlPreviewZoomReset')}
            className={TOOL_BTN}
            style={TOOL_STYLE}
          >
            <RotateCcw size={16} />
          </button>
          <button
            type="button"
            onClick={toggleMode}
            title={gestureEnabled ? t('htmlPreviewGestureMode') : t('htmlPreviewInteractMode')}
            aria-label={gestureEnabled ? t('htmlPreviewGestureMode') : t('htmlPreviewInteractMode')}
            aria-pressed={gestureEnabled}
            className={TOOL_BTN}
            style={TOOL_STYLE}
          >
            {gestureEnabled ? <Hand size={16} /> : <MousePointerClick size={16} />}
          </button>
          {onSave && (
            <button
              type="button"
              onClick={save}
              title={t('htmlPreviewSave')}
              aria-label={t('htmlPreviewSave')}
              className={TOOL_BTN}
              style={TOOL_STYLE}
            >
              <Download size={16} />
            </button>
          )}
        </div>
      </footer>
    </div>
  );

  if (typeof document === 'undefined') return node;
  return createPortal(node, document.body);
}
