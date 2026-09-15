/**
 * HtmlPreviewZoom — HTML 预览卡的放大查看弹窗（桌面端）。
 *
 * 交互契约（手势模式 / 交互模式二分，顶栏 Hand ⇄ MousePointerClick 切换）：
 * - 手势模式（默认：文档无作者脚本）：画布 = 整篇文档高度（runtime 真实高度），
 *   舞台接管指针 → 拖动平移、普通滚轮滚动（Ctrl/⌘ + 滚轮缩放）、双击在 1× ⇄
 *   ZOOM_LIMITS.doubleTap 之间切换；iframe `pointer-events: none`，模型产出的
 *   页面收不到任何输入。
 * - 交互模式（文档含脚本）：iframe 收回指针，帧按「舞台尺寸」渲染且不套画布变换 ——
 *   帧内保留浏览器原生滚动（长文档一弹开就能滚，而不是被撑成整篇高度后无处可滚）；
 *   该模式不接管拖动与滚轮，缩放类按钮点击即自动切回手势模式。
 *
 * 位姿契约：打开瞬间（以及用户尚未动手时的高度晚到 / 窗口缩放 / 转屏）恒为顶部对齐
 * （横向居中 + 内容顶边贴舞台顶边）→ 长文档先看到开头；用户动过之后再变只夹紧，
 * 绝不抢回位姿。
 *
 * 几何真源是 @shared/zoomPan（与移动端同一实现，两端不漂移）：内容中心 = 舞台
 * 中心，渲染 = 居中定位 + `transform: translate(x px, y px) scale(s)` +
 * transform-origin: center；每次变更都过 clampTransform，保证「不拖出空隙」。
 *
 * 安全：iframe 恒 \`sandbox="allow-scripts"\`（绝无 allow-same-origin）、
 * \`referrerPolicy="no-referrer"\`、\`allow=""\`；src 为打开瞬间的快照 URL。帧内量高
 * 消息必须同时通过 \`event.source === iframe.contentWindow\` 与
 * \`data.source === 'cs-preview'\` 双闸校验，其余一律丢弃。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Download,
  ExternalLink,
  Hand,
  Maximize,
  MousePointerClick,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

import {
  ZOOM_LIMITS,
  applyPan,
  clampScale,
  clampTransform,
  distance,
  fitWidthScale,
  midpoint,
  pinchUpdate,
  wheelScale,
  zoomAround,
  type ZoomPoint,
  type ZoomSize,
  type ZoomTransform,
} from '@shared/zoomPan';

import { useOverlayHostStore } from '../store/overlayHostStore';
import { useT } from '../i18n';

export interface HtmlPreviewZoomProps {
  /** 打开瞬间的快照 URL（后续 revision 不再跟随）。 */
  url: string;
  title: string;
  /** 文档含作者脚本 → 默认进「交互模式」，否则默认「手势模式」。 */
  interactiveDoc: boolean;
  onClose: () => void;
  /** 复用卡片的浏览器打开出口（先关弹窗）。 */
  onOpenExternal?: () => void;
  /** 复用卡片的另存为出口（先关弹窗）。 */
  onSave?: () => void;
}

/** iframe → 父窗口量高协议标记（与 shared runtime 的 SOURCE 常量逐字一致）。 */
const RUNTIME_SOURCE = 'cs-preview';
/** 内容高度夹紧区间：runtime 上限 30000px，过矮的文档给足观察画布。 */
const MIN_CONTENT_H = 200;
const MAX_CONTENT_H = 30000;
/** 首帧高度：runtime 首次上报前的占位画布。 */
const DEFAULT_CONTENT_H = 800;
/** 判定「已在放大态」的容差，避免 0.999x 被当成放大态。 */
const ONE_X_EPSILON = 0.01;
/** 舞台尚未布局（隐藏 / jsdom）时的兜底尺寸：量到真实值就顶替。 */
const FALLBACK_STAGE: ZoomSize = { width: 800, height: 600 };

const IDENTITY: ZoomTransform = { scale: 1, x: 0, y: 0 };
const CENTER: ZoomPoint = { x: 0, y: 0 };

function clampContentH(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CONTENT_H;
  return Math.round(Math.max(MIN_CONTENT_H, Math.min(MAX_CONTENT_H, value)));
}

/**
 * 顶部对齐位姿（横向居中 + 纵向把内容顶边贴住舞台顶边）。
 *
 * 符号红线（真实 Chromium 用本案同一套 DOM/CSS 实测钉死，勿凭直觉改）：本画布把
 * transform.y 原样喂给 `translate(x px, y px)`（向下为正），因此「长文档显示开头」
 * = 内容整体下移 = **y = +溢出/2**；y = 0 是垂直居中（旧 bug：一打开就停在文档
 * 中段），y = -溢出/2 反而落在文档末尾。@shared/zoomPan 的 topAlignedTransform 目前
 * 给的是 -溢出/2（与它自己的注释相反），shared 侧修正后本函数可换成该调用。
 */
function topAlignedPose(view: ZoomSize, content: ZoomSize, scale: number): ZoomTransform {
  const resolved = clampScale(scale);
  const overflowY = Math.max(0, (content.height * resolved - view.height) / 2);
  return clampTransform({ scale: resolved, x: 0, y: overflowY }, view, content);
}

export default function HtmlPreviewZoom({
  url,
  title,
  interactiveDoc,
  onClose,
  onOpenExternal,
  onSave,
}: HtmlPreviewZoomProps): JSX.Element {
  const t = useT();
  const host = useOverlayHostStore((s) => s.el);

  // 快照捕获：mount 之后父层换 revision 也不改这里（只认打开瞬间那一刻）。
  const [snapshot] = useState(() => url);
  const [mode, setMode] = useState<'gesture' | 'interact'>(interactiveDoc ? 'interact' : 'gesture');
  const [stage, setStage] = useState<ZoomSize>({ width: 0, height: 0 });
  const [contentH, setContentH] = useState(DEFAULT_CONTENT_H);
  const [transform, setTransform] = useState<ZoomTransform>(IDENTITY);
  const [actionError, setActionError] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  /** 变换镜像：指针/滚轮回调可能跑在两次渲染之间，读它避免拿到旧闭包。 */
  const transformRef = useRef<ZoomTransform>(IDENTITY);
  /** 活跃指针（舞台中心相对坐标），键为 pointerId。 */
  const pointersRef = useRef<Map<number, ZoomPoint>>(new Map());
  /** 捏合基准：起始变换 + 起始锚点/间距。 */
  const pinchRef = useRef<{ base: ZoomTransform; anchor: ZoomPoint; distance: number } | null>(null);
  /**
   * 用户是否亲手调过位姿（pan / pinch / 滚轮 / 双击 / 缩放按钮）。
   * 未动过 → view/content 一变就重算顶部对齐；动过 → 只夹紧，绝不抢回位姿。
   */
  const userMovedRef = useRef(false);

  const gestureEnabled = mode === 'gesture';
  const view = useMemo<ZoomSize>(
    () => ({
      width: stage.width > 0 ? stage.width : FALLBACK_STAGE.width,
      height: stage.height > 0 ? stage.height : FALLBACK_STAGE.height,
    }),
    [stage.width, stage.height],
  );
  const content = useMemo<ZoomSize>(
    () => ({ width: view.width, height: clampContentH(contentH) }),
    [view.width, contentH],
  );
  /** 画布尺寸：手势模式 = 整篇文档（runtime 真实高度，可平移/缩放）；交互模式 =
   *  舞台尺寸（帧内保留浏览器原生滚动，长文档不再「撑满后无处可滚」）。 */
  const canvasSize: ZoomSize = gestureEnabled ? content : view;

  const commitTransform = useCallback((next: ZoomTransform): void => {
    transformRef.current = next;
    setTransform(next);
  }, []);

  const clampNow = useCallback(
    (next: ZoomTransform): ZoomTransform => clampTransform(next, view, content),
    [view, content],
  );

  // 舞台尺寸：ResizeObserver 精确值；0 尺寸（尚未布局 / 隐藏）不覆盖，否则瞬时 0
  // 会把画布压成一条线。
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

  // 打开瞬间 + 用户尚未动手期间：位姿恒为顶部对齐（适应宽度 + 顶边贴舞台顶边）。
  // 依赖 view/content → runtime 真实高度晚到（800px 占位 → 3000px）、窗口缩放、转屏
  // 都会重算，长文档不会被垂直居中到中段。
  // 用户动过（pan / pinch / 滚轮 / 双击 / 缩放按钮）之后只做夹紧，绝不抢回位姿。
  useEffect(() => {
    if (!userMovedRef.current) {
      commitTransform(topAlignedPose(view, content, fitWidthScale(view, content)));
      return;
    }
    const cur = transformRef.current;
    const next = clampTransform(cur, view, content);
    if (next.scale !== cur.scale || next.x !== cur.x || next.y !== cur.y) commitTransform(next);
  }, [view, content, commitTransform]);

  // 量高：必须来自本帧 contentWindow（杜绝外部消息伪造画布尺寸）。
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const win = frameRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const data = event.data as { source?: unknown; type?: unknown; height?: unknown } | null;
      if (!data || typeof data !== 'object' || data.source !== RUNTIME_SOURCE) return;
      if (data.type !== 'height') return;
      setContentH(clampContentH(typeof data.height === 'number' ? data.height : 0));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Escape 关闭。不锁 body 滚动：应用本身不是滚动布局，锁了反而影响其他覆盖层。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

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

  /** 工具条缩放：锚点 = 舞台中心；交互模式下先自动切回手势模式（点完必有反应）。 */
  const zoomBy = useCallback(
    (factor: number): void => {
      userMovedRef.current = true;
      setMode('gesture');
      const cur = transformRef.current;
      commitTransform(clampNow(zoomAround(cur, cur.scale * factor, CENTER)));
    },
    [commitTransform, clampNow],
  );

  /** 适应宽度：内容宽度恰好铺满舞台 + 顶边对齐（不是垂直居中）。 */
  const fitWidth = useCallback((): void => {
    userMovedRef.current = true;
    setMode('gesture');
    commitTransform(topAlignedPose(view, content, fitWidthScale(view, content)));
  }, [commitTransform, view, content]);

  /** 重置到 1×（原始尺寸）+ 顶边对齐（长文档回到开头）。 */
  const reset = useCallback((): void => {
    userMovedRef.current = true;
    setMode('gesture');
    commitTransform(topAlignedPose(view, content, 1));
  }, [commitTransform, view, content]);

  /** 双击：1× ⇄ doubleTap（放大锚点 = 落点）；回到 1× 时同步回到文档开头。 */
  const toggleZoomAt = useCallback(
    (point: ZoomPoint): void => {
      userMovedRef.current = true;
      const cur = transformRef.current;
      const next =
        cur.scale > 1 + ONE_X_EPSILON
          ? topAlignedPose(view, content, 1)
          : zoomAround(cur, ZOOM_LIMITS.doubleTap, point);
      commitTransform(clampNow(next));
    },
    [commitTransform, clampNow, view, content],
  );

  // 滚轮语义对齐浏览器（仅手势模式；交互模式不接管，交给帧内原生滚动）：
  // - 普通滚轮 = 平移/滚动，向下滚看到下文；
  // - Ctrl/⌘ + 滚轮 = 以指针为锚点缩放（触控板双指捏合在 Chromium 里就是它）。
  // 两者都要 preventDefault：必须手抓 + passive:false，否则浏览器会把 Ctrl+滚轮当
  // 整页缩放、普通滚轮把舞台滚走。
  useEffect(() => {
    const el = stageRef.current;
    if (!el || !gestureEnabled) return;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      userMovedRef.current = true;
      const cur = transformRef.current;
      if (event.ctrlKey || event.metaKey) {
        commitTransform(clampNow(zoomAround(cur, wheelScale(cur.scale, event.deltaY), toStagePoint(event))));
        return;
      }
      commitTransform(clampNow(applyPan(cur, -event.deltaX, -event.deltaY)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [gestureEnabled, commitTransform, clampNow, toStagePoint]);

  const resetPointers = (): void => {
    pointersRef.current.clear();
    pinchRef.current = null;
  };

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
        anchor: midpoint(list[0]!, list[1]!),
        distance: distance(list[0]!, list[1]!),
      };
      return;
    }
    pinchRef.current = null;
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
          anchor: midpoint(list[0]!, list[1]!),
          distance: distance(list[0]!, list[1]!),
        };
        return;
      }
      userMovedRef.current = true;
      commitTransform(
        clampNow(
          pinchUpdate(
            pinch.base,
            { distance: pinch.distance, anchor: pinch.anchor },
            { distance: distance(list[0]!, list[1]!), anchor: midpoint(list[0]!, list[1]!) },
          ),
        ),
      );
      return;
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
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>): void => {
    if (!gestureEnabled) return;
    toggleZoomAt(toStagePoint(e));
  };

  const toggleMode = (): void => {
    resetPointers();
    const toGesture = !gestureEnabled;
    setMode(toGesture ? 'gesture' : 'interact');
    // 回到手势画布：用户没动过就重新顶部对齐（此刻高度可能已变），动过则保留其位姿。
    if (toGesture && !userMovedRef.current) {
      commitTransform(topAlignedPose(view, content, fitWidthScale(view, content)));
    }
  };

  const runAction = (action?: () => void): void => {
    if (!action) {
      setActionError(t('htmlPreviewUnsupported'));
      return;
    }
    setActionError(null);
    try {
      action();
    } catch {
      setActionError(t('htmlPreviewFailed'));
    }
  };

  const iconBtn =
    'flex shrink-0 items-center justify-center rounded-md p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink';
  /** 交互模式不缩放（帧内原生滚动），百分比恒 100%。 */
  const percent = gestureEnabled ? Math.round(transform.scale * 100) : 100;

  const overlay = (
    <div
      className="md-html-preview-zoom absolute inset-0 z-50 flex items-center justify-center bg-black/40 overlay-fade-in"
      onClick={onClose}
    >
      <div
        className="md-html-preview-zoom-dialog modal-scale-in flex h-[86%] w-[92%] flex-col overflow-hidden rounded-[18px] border border-line bg-bg shadow-2xl"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="flex shrink-0 items-center gap-1 border-b border-line/60 bg-bg-panel px-3 py-1.5">
          <span className="min-w-0 flex-1 truncate text-[12px] leading-5 text-ink">{title}</span>
          <button
            type="button"
            className={iconBtn}
            title={t('htmlPreviewZoomOut')}
            aria-label={t('htmlPreviewZoomOut')}
            onClick={() => zoomBy(1 / ZOOM_LIMITS.step)}
          >
            <ZoomOut size={13} />
          </button>
          <span className="md-html-preview-zoom-percent w-11 shrink-0 text-center text-[11px] tabular-nums text-ink-faint">
            {percent}%
          </span>
          <button
            type="button"
            className={iconBtn}
            title={t('htmlPreviewZoomIn')}
            aria-label={t('htmlPreviewZoomIn')}
            onClick={() => zoomBy(ZOOM_LIMITS.step)}
          >
            <ZoomIn size={13} />
          </button>
          <button
            type="button"
            className={iconBtn}
            title={t('htmlPreviewZoomFit')}
            aria-label={t('htmlPreviewZoomFit')}
            onClick={fitWidth}
          >
            <Maximize size={13} />
          </button>
          <button
            type="button"
            className={iconBtn}
            title={t('htmlPreviewZoomReset')}
            aria-label={t('htmlPreviewZoomReset')}
            onClick={reset}
          >
            <RotateCcw size={13} />
          </button>
          <button
            type="button"
            className={iconBtn + (gestureEnabled ? ' text-accent' : '')}
            title={gestureEnabled ? t('htmlPreviewGestureMode') : t('htmlPreviewInteractMode')}
            aria-label={gestureEnabled ? t('htmlPreviewGestureMode') : t('htmlPreviewInteractMode')}
            aria-pressed={!gestureEnabled}
            onClick={toggleMode}
          >
            {gestureEnabled ? <Hand size={13} /> : <MousePointerClick size={13} />}
          </button>
          {onOpenExternal && (
            <button
              type="button"
              className={iconBtn}
              title={t('htmlPreviewOpenBrowser')}
              aria-label={t('htmlPreviewOpenBrowser')}
              onClick={() => runAction(onOpenExternal)}
            >
              <ExternalLink size={13} />
            </button>
          )}
          {onSave && (
            <button
              type="button"
              className={iconBtn}
              title={t('htmlPreviewSave')}
              aria-label={t('htmlPreviewSave')}
              onClick={() => runAction(onSave)}
            >
              <Download size={13} />
            </button>
          )}
          <button type="button" className={iconBtn} title={t('close')} aria-label={t('close')} onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div
          ref={stageRef}
          className={
            'md-html-preview-zoom-stage relative min-h-0 flex-1 overflow-hidden bg-bg-panel ' +
            (gestureEnabled ? 'is-gesture' : 'is-interactive')
          }
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onDoubleClick={onDoubleClick}
        >
          <div
            className="md-html-preview-zoom-content absolute left-1/2 top-1/2"
            style={{
              width: canvasSize.width,
              height: canvasSize.height,
              // 居中契约（与手机端同款）：left/top:50% 把左上角钉在舞台中心，
              // 必须再回退半个内容尺寸，内容中心才真正落在舞台中心（缺这两行
              // 会把画面整体推向右下 1/2 尺寸，平移边界也随之偏移）。
              marginLeft: -Math.round(canvasSize.width / 2),
              marginTop: -Math.round(canvasSize.height / 2),
              // 交互模式不套画布变换（帧 = 舞台尺寸，帧内原生滚动）；手势模式才套。
              transform: gestureEnabled
                ? 'translate(' + transform.x + 'px, ' + transform.y + 'px) scale(' + transform.scale + ')'
                : 'none',
              transformOrigin: 'center',
            }}
          >
            <iframe
              ref={frameRef}
              className={'md-html-preview-zoom-frame ' + (gestureEnabled ? 'is-gesture' : 'is-interactive')}
              title={title}
              src={snapshot}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              allow=""
              style={{ width: canvasSize.width, height: canvasSize.height }}
            />
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2 border-t border-line/60 bg-bg-panel px-3 py-1">
          <span className="min-w-0 flex-1 truncate text-[10.5px] leading-4 text-ink-faint">
            {t('htmlPreviewGestureHint')}
          </span>
          {actionError && (
            <span className="shrink-0 text-[10.5px] leading-4 text-danger">{actionError}</span>
          )}
        </div>
      </div>
    </div>
  );

  // 会话列宿主存在时 portal 进去（避开 dock 原生 view 的 airspace），否则就地挂 body。
  return createPortal(overlay, host ?? document.body);
}
