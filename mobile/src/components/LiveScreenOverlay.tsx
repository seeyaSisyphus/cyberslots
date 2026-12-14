/**
 * LiveScreenOverlay — 远程实时画面观测层（全屏覆盖层；TerminalOverlay 同构生命周期）。
 *
 * 关键设计：
 * - 生命周期：先订阅 screencast.frame/.state 事件再发 subscribe RPC（往返期间帧不丢）；
 *   切源 chips 变更直接发幂等 subscribe（不先退订避免竞态），仅卸载/切会话才 unsubscribe。
 * - 零闪烁帧管线（LiveFramePipeline）：二进制通道直接传原始 JPEG Uint8Array（零预建
 *   blob: URL 泄漏），优先 `createImageBitmap` 离主线程解码 + `rAF` 原子绘制到单 `<canvas>`
 *   并立即 `bmp.close()` 归还显存（无双 `<img>` 透明交叉漏底与过渡期覆写闪断）；无 2D
 *   上下文环境（jsdom / 极端旧内核）降级单 `<img>` 零过渡直切。
 * - 端到端流控：订阅协商 `ack: true`，桌面确认后按节流窗口合批回传 `ackFrameId` 与实时
 *   有效滞后（不依赖升级外网 VPS relay 即可防止弱网队头阻塞与 2MiB 慢消费强杀）。
 * - 触控接管：默认「仅观测」；切触控需设备级口令放行；舞台内浮动控件统一挂
 *   `data-stage-control` 禁止触摸穿透误点桌面；`onTouchCancel` 绝不触发点击；点击/右键
 *   提供 0ms 本地涟漪反馈；与桌面协商 `caps.wheelDom` 统一自然触控滚动方向与横向滚动。
 * - 契约 44 横屏双通道：OS 物理旋转自适应 + 右上角纯 CSS 旋转（宽高互换 + `rotate(90deg)`，
 *   坐标/缩放/滚轮增量均走 liveScreenGeometry `R(-90°)` 逆变换）；手动横屏内嵌紧凑浮控
 *   胶囊（退出/触控/缩放复位），OS 真横屏自动退出防双旋转；跨设备滞后按 `skewRef` 物理
 *   基线归零（手动快照走独立通道，绝不污染 `skewRef` 与 `lastFrameIdRef`）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, Globe, Hand, Keyboard, Lock, Monitor, MonitorOff, RectangleHorizontal, RectangleVertical, RefreshCw, ZoomOut } from 'lucide-react';

import type {
  RemoteMessage,
  RemoteScreencastDesired,
  RemoteScreencastFrame,
  RemoteScreencastInputRequest,
  RemoteScreencastKind,
  RemoteScreencastSnapshotResult,
  RemoteScreencastState,
  RemoteScreencastSubscribeResult,
  RemoteScreencastUnlockResult,
} from '../rpc/protocol';
import { SCREENCAST_ERR } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { RpcError } from '../rpc/client';
import { BrandHero } from './BrandHero';
import { BrandSpinner } from './BrandSpinner';
import { Segmented } from './Segmented';
import { PinSheet } from './PinSheet';
import { LiveTicker } from './LiveTicker';
import { LiveFramePipeline } from './liveFramePipeline';
import { clampZoomOffset, computeWheelPayload, mapStagePoint, rotateScreenDelta } from './liveScreenGeometry';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useKeyboardInset } from '../hooks/useKeyboardInset';

/** 滞后帧丢弃阈值（有效滞后 = 裸差 − 最快帧基线，吸收双端钟差；超此值的帧渲染出来也是旧画面）。 */
const STALE_DROP_MS = 1500;
/** 老桌面降级反馈节流窗口。 */
const STAT_MIN_INTERVAL_MS = 5000;
/** 新桌面端到端 ACK / 健康心跳合批节流窗口（活跃期 ≤2 req/s，静止期 0 req/s）。 */
const ACK_MIN_INTERVAL_MS = 450;
/** 有画面时短暂 error/occluded 升级全屏毛玻璃遮罩前的防闪宽限（locked 永远 0ms 立即遮罩）。 */
const TRANSIENT_PAUSE_GRACE_MS = 1000;
/** 点按判定位移/时长（orca TAP_SLOP / LONG_PRESS 同款）。 */
const TAP_SLOP = 16;
const LONG_PRESS_MS = 550;
/** 滚动注入节流（70ms 取增量合并）。 */
const WHEEL_INTERVAL_MS = 70;
const ZOOM_MIN = 1;
const ZOOM_MAX = 3.5;
/** 标题/URL 头部信息节流（帧驱动，防每帧 setState）。 */
const HEADER_FLUSH_MS = 400;

interface GestureState {
  mode: 'idle' | 'tap' | 'scroll' | 'pinch';
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  startAt: number;
  pinchDist0: number;
  pinchScale0: number;
  pinchX0: number;
  pinchY0: number;
  lastMidX: number;
  lastMidY: number;
  lastWheelAt: number;
  wheelAccX: number;
  wheelAccY: number;
  longPressTimer?: ReturnType<typeof setTimeout>;
}

interface TapRipple {
  id: number;
  x: number;
  y: number;
  right: boolean;
}

function isStageControlTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function') return false;
  return Boolean((target as Element).closest('button, input, textarea, [data-stage-control]'));
}

export function LiveScreenOverlay({
  sessionId,
  messages,
  leaving,
  onClose,
}: {
  sessionId: string;
  /** 会话页消息窗口透传（执行动态滚动区数据源，与会话流同源同序）。 */
  messages: RemoteMessage[];
  leaving: boolean;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const settings = useRemoteStore((s) => s.settings);
  const approvals = useRemoteStore((s) => s.approvals);
  const sessionApproval = useMemo(
    () => approvals.filter((a) => a.sessionId === sessionId).sort((a, b) => a.createdAt - b.createdAt)[0],
    [approvals, sessionId],
  );
  const castCap = settings?.screencast;

  // ── 低频 React 状态（帧高频路径全走 ref/Canvas，不进渲染管线）──
  const [desired, setDesired] = useState<RemoteScreencastDesired>('auto');
  const [retryNonce, setRetryNonce] = useState(0);
  const [phase, setPhase] = useState<'subscribing' | 'live' | 'failed'>('subscribing');
  const [streamState, setStreamState] = useState<RemoteScreencastState | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [pauseMaskReady, setPauseMaskReady] = useState(false);
  const [header, setHeader] = useState<{ title?: string; url?: string }>({});
  const [touchMode, setTouchMode] = useState(false);
  const [pinOpen, setPinOpen] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinLockedUntil, setPinLockedUntil] = useState<number | undefined>(undefined);
  const [textBarOpen, setTextBarOpen] = useState(false);
  const [textDraft, setTextDraft] = useState('');
  const [zoomed, setZoomed] = useState(false);
  const [ripples, setRipples] = useState<TapRipple[]>([]);
  // 横屏：① 物理旋转（manifest orientation:any，OS 允许时布局随方向自适应）；
  //  ② 手动横屏钮 = CSS 旋转（画面在竖屏视口转 90° 铺满长边，系统方向锁用户可用；
  //  不进 fullscreen 不调 orientation.lock —— 零系统提示，iOS 通用）。
  const isLandscape = useMediaQuery('(orientation: landscape)');
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  /** 手动横屏（CSS 旋转 90°）；OS 真横屏时强制退出（防双旋转）。 */
  const [rotated, setRotated] = useState(false);
  /** 舞台像素尺寸（手动横屏的旋转几何基准；ResizeObserver 跟随布局变化）。 */
  const [stageSize, setStageSize] = useState<{ w: number; h: number } | null>(null);

  // ── refs ──
  const rotatedRef = useRef(false);
  rotatedRef.current = rotated;
  const latencyAtRef = useRef(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const frameBoxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fallbackImgRef = useRef<HTMLImageElement>(null);
  const pipelineRef = useRef<LiveFramePipeline | null>(null);
  const hasFrameRef = useRef(false);
  const lastFrameIdRef = useRef(0);
  /** 每次订阅/切源递增，防过期异步快照晚到覆盖新画面。 */
  const subEpochRef = useRef(0);
  /** 跨设备钟差基线（契约 44）：取观测到的最快实时帧裸差为归零基线，有效滞后恒 ≥0。 */
  const skewRef = useRef<number | null>(null);
  const naturalRef = useRef({ w: 0, h: 0 });
  const kindRef = useRef<RemoteScreencastKind | null>(null);
  const zoomRef = useRef({ scale: 1, x: 0, y: 0 });
  const gestureRef = useRef<GestureState>({
    mode: 'idle',
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    startAt: 0,
    pinchDist0: 0,
    pinchScale0: 1,
    pinchX0: 0,
    pinchY0: 0,
    lastMidX: 0,
    lastMidY: 0,
    lastWheelAt: 0,
    wheelAccX: 0,
    wheelAccY: 0,
  });
  const dropStatRef = useRef({ count: 0, totalBehind: 0, lastSentAt: 0 });
  const ackRef = useRef<{
    enabled: boolean;
    drawnFrameId: number;
    ackedFrameId: number;
    lastBehindMs: number;
    lastSentAt: number;
    timer?: ReturnType<typeof setTimeout>;
  }>({ enabled: false, drawnFrameId: 0, ackedFrameId: 0, lastBehindMs: 0, lastSentAt: 0 });
  const wheelDomRef = useRef(false);
  const headerAtRef = useRef(0);
  const pendingActionRef = useRef<Omit<RemoteScreencastInputRequest, 'sessionId'> | null>(null);
  const touchModeRef = useRef(false);
  const unlockUntilRef = useRef<number | null>(null);
  const rippleSeqRef = useRef(0);
  const rippleTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  touchModeRef.current = touchMode;

  // 口令抽屉优先于观测层拦截返回键。
  useBackIntercept(pinOpen, () => setPinOpen(false), { modal: 'live-pin' });

  // ──────────────────────────────────────────── 端到端 ACK 与帧管线

  const flushAck = useCallback(
    (force = false): void => {
      const a = ackRef.current;
      if (!a.enabled || a.drawnFrameId <= a.ackedFrameId) return;
      const now = Date.now();
      const gap = now - a.lastSentAt;
      if (!force && gap < ACK_MIN_INTERVAL_MS) {
        if (!a.timer) {
          a.timer = setTimeout(() => {
            a.timer = undefined;
            flushAck(true);
          }, Math.max(20, ACK_MIN_INTERVAL_MS - gap));
        }
        return;
      }
      if (a.timer) {
        clearTimeout(a.timer);
        a.timer = undefined;
      }
      const ackId = a.drawnFrameId;
      a.ackedFrameId = ackId;
      a.lastSentAt = now;
      void client
        .call('screencast.stat', { sessionId, behindMs: Math.round(a.lastBehindMs), ackFrameId: ackId }, 5000)
        .catch(() => undefined);
    },
    [sessionId],
  );

  // 初始化零闪烁渲染管线（挂载绑定 canvas + fallbackImg，卸载释放 WebKit 显存与全部定时器）。
  useEffect(() => {
    const pipeline = new LiveFramePipeline({
      onRendered: ({ frame, width, height, isSnapshot, behindMs }) => {
        if (width > 0 && height > 0) naturalRef.current = { w: width, h: height };
        kindRef.current = frame.kind;
        if (!hasFrameRef.current) {
          hasFrameRef.current = true;
          setHasFrame(true);
        }
        if (!isSnapshot && frame.frameId > 0) {
          const a = ackRef.current;
          if (frame.frameId > a.drawnFrameId) {
            a.drawnFrameId = frame.frameId;
            if (typeof behindMs === 'number' && Number.isFinite(behindMs)) a.lastBehindMs = behindMs;
          }
          if (a.enabled) {
            const unacked = a.drawnFrameId - a.ackedFrameId;
            flushAck(unacked >= 2);
          }
        }
      },
    });
    pipeline.attach(canvasRef.current, fallbackImgRef.current);
    pipelineRef.current = pipeline;
    return () => {
      pipeline.dispose();
      pipelineRef.current = null;
      const a = ackRef.current;
      if (a.timer) {
        clearTimeout(a.timer);
        a.timer = undefined;
      }
      for (const timer of rippleTimersRef.current) clearTimeout(timer);
      rippleTimersRef.current.clear();
    };
  }, [flushAck]);

  const onFrameEvent = useCallback(
    (f: RemoteScreencastFrame): void => {
      const hasPayload = (f.jpeg && f.jpeg.byteLength > 0) || (typeof f.data === 'string' && f.data.length > 0);
      if (f.sessionId !== sessionId || !hasPayload) return;
      // 页面隐藏时跳过应用（零 Blob 分配；回前台由桌面立即补帧，不追积压）。
      if (document.hidden) return;
      const now = Date.now();
      if (f.frameId <= lastFrameIdRef.current) return; // 乱序旧帧
      const rawBehind = now - f.timestamp;
      // 钟差基线（契约 44）：最快实时帧归零，有效滞后恒 ≥0。
      if (skewRef.current === null || rawBehind < skewRef.current) skewRef.current = rawBehind;
      const behind = Math.max(0, rawBehind - (skewRef.current ?? rawBehind));
      if (behind > STALE_DROP_MS && lastFrameIdRef.current !== 0) {
        // 滞后帧丢弃（跳帧追实时）+ 滞后反馈节流上报（桌面逐档降级）。
        dropStatRef.current.count++;
        dropStatRef.current.totalBehind += behind;
        if (now - dropStatRef.current.lastSentAt >= STAT_MIN_INTERVAL_MS && dropStatRef.current.count >= 2) {
          const avg = Math.round(dropStatRef.current.totalBehind / dropStatRef.current.count);
          dropStatRef.current = { count: 0, totalBehind: 0, lastSentAt: now };
          void client
            .call(
              'screencast.stat',
              {
                sessionId,
                behindMs: avg,
                ...(ackRef.current.enabled ? { ackFrameId: f.frameId } : {}),
              },
              5000,
            )
            .catch(() => undefined);
        }
        return;
      }
      lastFrameIdRef.current = f.frameId;
      // 帧延迟指示（节流 1s）：桌面出帧时刻 → 手机收到渲染的端到端滞后。
      if (now - latencyAtRef.current >= 1000) {
        latencyAtRef.current = now;
        setLatencyMs(behind);
      }
      pipelineRef.current?.push(f, { isSnapshot: false, behindMs: behind });
      const m = f.metadata;
      if (m && (m.title || m.url) && now - headerAtRef.current > HEADER_FLUSH_MS) {
        headerAtRef.current = now;
        setHeader({ title: m.title, url: m.url });
      }
    },
    [sessionId],
  );

  // ──────────────────────────────────────────── 订阅生命周期（先订阅后调用）

  // 仅在关层卸载或切会话时退订桌面推流（切 desired 源走幂等重订，避免退订/订阅竞态）。
  useEffect(() => {
    return () => {
      void client.call('screencast.unsubscribe', { sessionId }, 5000).catch(() => undefined);
    };
  }, [sessionId]);

  useEffect(() => {
    let disposed = false;
    /** 每次发起订阅自增：断线/切源后旧连接的在途响应（成功或失败）一律丢弃。 */
    let subscribeGen = 0;
    subEpochRef.current += 1;
    setPhase('subscribing');
    setStreamState(null);
    // 切源/重试清旧画布、旧标题与 kindRef，防止新源 unavailable 时残留旧源定格画面。
    kindRef.current = null;
    hasFrameRef.current = false;
    setHasFrame(false);
    setHeader({});
    setLatencyMs(null);
    lastFrameIdRef.current = 0;
    skewRef.current = null;
    ackRef.current.drawnFrameId = 0;
    ackRef.current.ackedFrameId = 0;
    pipelineRef.current?.reset();
    const off = client.onEvent((method, params) => {
      if (disposed) return;
      if (method === 'screencast.frame') onFrameEvent(params as RemoteScreencastFrame);
      else if (method === 'screencast.state') {
        const s = params as RemoteScreencastState;
        if (s.sessionId === sessionId) {
          if (s.activeKind !== undefined) kindRef.current = s.activeKind;
          if (s.paused && s.reason === 'unavailable' && s.activeKind === null) {
            // 当前已无活跃源（如 XAgent 子会话退出/等待新建页面）：清空定格帧与页面标题，切回等待态。
            hasFrameRef.current = false;
            setHasFrame(false);
            pipelineRef.current?.reset();
            setHeader({});
            setLatencyMs(null);
          }
          setStreamState(s);
        }
      }
    });
    /** 重发订阅（preserving 当前 desired / binary+ack 协商，幂等 RPC，不需先 unsubscribe）。 */
    const subscribe = (): void => {
      if (disposed) return;
      const gen = ++subscribeGen;
      subEpochRef.current += 1;
      // 桌面 detachConn 会销毁旧流，重连后重建的 SessionStream 的 frameSeq 从 1
      // 重数：不清零水线会把整条新流当「乱序旧帧」全部丢弃（1-RTT 恢复黑屏根因）。
      lastFrameIdRef.current = 0;
      skewRef.current = null;
      ackRef.current.drawnFrameId = 0;
      ackRef.current.ackedFrameId = 0;
      client
        .call<RemoteScreencastSubscribeResult>('screencast.subscribe', { sessionId, kind: desired, binary: true, ack: true }, 15_000)
        .then((r) => {
          if (disposed || gen !== subscribeGen) return;
          kindRef.current = r.activeKind;
          ackRef.current.enabled = r.ack === true;
          wheelDomRef.current = r.caps?.wheelDom === true;
          setPhase('live');
        })
        .catch((err) => {
          if (disposed || gen !== subscribeGen) return;
          setPhase('failed');
          setStreamState({ sessionId, paused: true, reason: 'error', message: err instanceof Error ? err.message : String(err) });
        });
    };
    // 1-RTT 恢复（resume status = up-to-date / replayed）只 setState('ready') 而
    // **不触发 onRefresh**，桌面又已按 detachConn 清掉旧订阅 —— 只靠 onRefresh
    // 会让画面永久停在与新连接无关的旧订阅上。onState 的「进入 ready」与
    // onRefresh 收敛到同一个微任务重订阅。
    let recoverQueued = false;
    const requestRecover = (): void => {
      if (disposed || recoverQueued) return;
      recoverQueued = true;
      queueMicrotask(() => {
        recoverQueued = false;
        if (disposed) return;
        setPhase('subscribing');
        subscribe();
      });
    };
    const offRefresh = client.onRefresh(requestRecover);
    let prevState = client.state;
    const offState = client.onState((next) => {
      const prev = prevState;
      prevState = next;
      // 只在「非 ready → ready」的边沿恢复；ready 期间的重连/认证中态不动订阅。
      if (prev !== 'ready' && next === 'ready') requestRecover();
    });
    subscribe();
    return () => {
      disposed = true;
      off();
      offRefresh();
      offState();
    };
  }, [sessionId, desired, retryNonce, onFrameEvent]);

  // 有已渲染画面时，对瞬态 error/occluded 延迟 1s 再升级全屏毛玻璃遮罩（locked 立即遮罩守隐私底线）。
  useEffect(() => {
    const paused = streamState?.paused === true;
    const reason = streamState?.reason;
    if (!paused) {
      setPauseMaskReady(false);
      return;
    }
    if (reason === 'locked' || !hasFrame) {
      setPauseMaskReady(true);
      return;
    }
    setPauseMaskReady(false);
    const timer = setTimeout(() => setPauseMaskReady(true), TRANSIENT_PAUSE_GRACE_MS);
    return () => clearTimeout(timer);
  }, [streamState?.paused, streamState?.reason, hasFrame]);

  // ──────────────────────────────────────────── 触控注入与 0ms 点击涟漪

  const pushTapRipple = useCallback((lx: number, ly: number, right: boolean): void => {
    const id = ++rippleSeqRef.current;
    setRipples((prev) => [...prev.slice(-3), { id, x: lx, y: ly, right }]);
    const timer = setTimeout(() => {
      rippleTimersRef.current.delete(timer);
      setRipples((prev) => prev.filter((item) => item.id !== id));
    }, 340);
    rippleTimersRef.current.add(timer);
  }, []);

  const sendInput = useCallback(
    (req: Omit<RemoteScreencastInputRequest, 'sessionId'>): void => {
      void client
        .call('screencast.input', { sessionId, ...req }, 10_000)
        .catch((err: unknown) => {
          if (err instanceof RpcError) {
            if (err.code === SCREENCAST_ERR.inputLocked) {
              // 未放行/放行过期：记住动作弹口令，解锁成功自动重发。
              pendingActionRef.current = req;
              setPinOpen(true);
              return;
            }
            if (err.code === SCREENCAST_ERR.inputDisabled) {
              showToast(t('liveTouchDisabled'));
              setTouchMode(false);
              return;
            }
            if (err.code === SCREENCAST_ERR.pinNotSet) {
              showToast(t('livePinNotSet'));
              return;
            }
            if (err.message === 'desktop_locked') {
              showToast(t('liveDesktopLockedToast'));
              return;
            }
          }
          showToast(t('failed'));
        });
    },
    [sessionId, showToast, t],
  );

  /** 手势落点 → 帧像素坐标 + 包装层本地坐标（契约 44）。 */
  const mapPoint = useCallback((clientX: number, clientY: number) => {
    const stage = stageRef.current;
    if (!stage) return null;
    return mapStagePoint(
      clientX,
      clientY,
      stage.getBoundingClientRect(),
      naturalRef.current,
      zoomRef.current,
      rotatedRef.current,
    );
  }, []);

  const applyZoom = useCallback((): void => {
    const box = frameBoxRef.current;
    const stage = stageRef.current;
    if (!box || !stage) return;
    const z = zoomRef.current;
    const clamped = clampZoomOffset(z, stage.getBoundingClientRect(), naturalRef.current, rotatedRef.current);
    z.x = clamped.x;
    z.y = clamped.y;
    box.style.transform = `translate(${z.x}px, ${z.y}px) scale(${z.scale})`;
    setZoomed(z.scale > 1.01);
  }, []);

  const resetZoom = useCallback((): void => {
    zoomRef.current = { scale: 1, x: 0, y: 0 };
    applyZoom();
  }, [applyZoom]);

  // ──────────────────────────────────────────── 横屏适配

  // 舞台尺寸跟踪：手动横屏的包装层需要像素级宽高互换。
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStageSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // OS 进入真横屏时退出手动横屏（防双旋转）；方向翻转后画面几何重排：
  // 缩放/平移归零重适配（防旧变换把画面甩出视口）。
  useEffect(() => {
    if (isLandscape && rotated) setRotated(false);
  }, [isLandscape, rotated]);

  useEffect(() => {
    resetZoom();
  }, [isLandscape, rotated, resetZoom]);

  /** 手动横屏开关：退出时缩放归零（旋回竖屏几何全变）。 */
  const onToggleRotate = useCallback((): void => {
    haptics.impact('light');
    zoomRef.current = { scale: 1, x: 0, y: 0 };
    setZoomed(false);
    setRotated((v) => {
      if (v) {
        // 退出旋转：翻层 transform 归零（applyZoom 用错几何会算歪，直接内联复位）。
        const box = frameBoxRef.current;
        if (box) box.style.transform = 'translate(0px, 0px) scale(1)';
      }
      return !v;
    });
  }, []);

  // ──────────────────────────────────────────── 手势识别（tap/长按/滚动/捏合）

  const onTouchStart = useCallback(
    (e: React.TouchEvent): void => {
      // 舞台内浮动按钮与遮罩层绝不穿透触发远程点击（防点横屏钮误点桌面右上角关闭 ×）。
      if (isStageControlTarget(e.target) || !e.touches) return;
      const g = gestureRef.current;
      if (e.touches.length === 2) {
        if (g.longPressTimer) clearTimeout(g.longPressTimer);
        const [a, b] = [e.touches[0]!, e.touches[1]!];
        g.mode = 'pinch';
        g.pinchDist0 = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        g.pinchScale0 = zoomRef.current.scale;
        g.pinchX0 = zoomRef.current.x;
        g.pinchY0 = zoomRef.current.y;
        g.lastMidX = (a.clientX + b.clientX) / 2;
        g.lastMidY = (a.clientY + b.clientY) / 2;
        return;
      }
      if (e.touches.length !== 1) return;
      const p = e.touches[0]!;
      g.mode = 'tap';
      g.startX = g.lastX = p.clientX;
      g.startY = g.lastY = p.clientY;
      g.startAt = Date.now();
      g.wheelAccX = 0;
      g.wheelAccY = 0;
      if (touchModeRef.current) {
        g.longPressTimer = setTimeout(() => {
          if (gestureRef.current.mode !== 'tap') return;
          const pt = mapPoint(p.clientX, p.clientY);
          if (pt) {
            haptics.impact('medium');
            pushTapRipple(pt.lx, pt.ly, true);
            sendInput({ kind: 'rightClick', x: pt.x, y: pt.y });
          }
          gestureRef.current.mode = 'idle';
        }, LONG_PRESS_MS);
      }
    },
    [mapPoint, pushTapRipple, sendInput],
  );

  const onTouchMove = useCallback(
    (e: React.TouchEvent): void => {
      const g = gestureRef.current;
      if (g.mode === 'idle' || !e.touches) return;
      if (g.mode === 'pinch' && e.touches.length === 2) {
        const [a, b] = [e.touches[0]!, e.touches[1]!];
        const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        const midX = (a.clientX + b.clientX) / 2;
        const midY = (a.clientY + b.clientY) / 2;
        if (g.pinchDist0 >= 8) {
          const z = zoomRef.current;
          z.scale = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, g.pinchScale0 * (dist / g.pinchDist0)));
          const { localDx, localDy } = rotateScreenDelta(midX - g.lastMidX, midY - g.lastMidY, rotatedRef.current);
          z.x += localDx;
          z.y += localDy;
          g.lastMidX = midX;
          g.lastMidY = midY;
          applyZoom();
        }
        return;
      }
      if (e.touches.length !== 1) return;
      const p = e.touches[0]!;
      const dx = p.clientX - g.startX;
      const dy = p.clientY - g.startY;
      if (g.mode === 'tap' && Math.hypot(dx, dy) > TAP_SLOP) {
        if (g.longPressTimer) clearTimeout(g.longPressTimer);
        g.mode = 'scroll';
      }
      if (g.mode !== 'scroll') return;
      const moveX = p.clientX - g.lastX;
      const moveY = p.clientY - g.lastY;
      g.lastX = p.clientX;
      g.lastY = p.clientY;
      const { localDx, localDy } = rotateScreenDelta(moveX, moveY, rotatedRef.current);
      if (touchModeRef.current) {
        // 触控态：单指拖动 = 滚轮注入（与桌面协商 DOM 自然滚动语义，browser/computer 方向统一）。
        g.wheelAccX += localDx;
        g.wheelAccY += localDy;
        const now = Date.now();
        if (now - g.lastWheelAt >= WHEEL_INTERVAL_MS && (Math.abs(g.wheelAccY) >= 8 || Math.abs(g.wheelAccX) >= 8)) {
          const pt = mapPoint(p.clientX, p.clientY);
          const accX = g.wheelAccX;
          const accY = g.wheelAccY;
          g.wheelAccX = 0;
          g.wheelAccY = 0;
          g.lastWheelAt = now;
          if (pt) {
            const wheel = computeWheelPayload(accX, accY, wheelDomRef.current);
            sendInput({ kind: 'wheel', x: pt.x, y: pt.y, ...wheel });
          }
        }
      } else if (zoomRef.current.scale > 1.01) {
        // 观测态 + 已缩放：单指平移画面（本地系增量）。
        zoomRef.current.x += localDx;
        zoomRef.current.y += localDy;
        applyZoom();
      }
    },
    [applyZoom, mapPoint, sendInput],
  );

  const onTouchEnd = useCallback(
    (e: React.TouchEvent): void => {
      const g = gestureRef.current;
      if (g.longPressTimer) clearTimeout(g.longPressTimer);
      if (g.mode === 'tap') {
        const dt = Date.now() - g.startAt;
        const moved = Math.hypot(g.lastX - g.startX, g.lastY - g.startY);
        if (dt < LONG_PRESS_MS && moved <= TAP_SLOP && touchModeRef.current) {
          const touch = e.changedTouches?.[0];
          const pt = touch ? mapPoint(touch.clientX, touch.clientY) : mapPoint(g.lastX, g.lastY);
          if (pt) {
            haptics.impact('light');
            pushTapRipple(pt.lx, pt.ly, false);
            sendInput({ kind: 'click', x: pt.x, y: pt.y });
          }
        }
      }
      if (!e.touches || e.touches.length === 0) g.mode = 'idle';
    },
    [mapPoint, pushTapRipple, sendInput],
  );

  /** 系统手势打断（下拉通知栏/边缘返回/来电）绝不复用 onTouchEnd 误发远程点击。 */
  const onTouchCancel = useCallback((): void => {
    const g = gestureRef.current;
    if (g.longPressTimer) clearTimeout(g.longPressTimer);
    g.mode = 'idle';
  }, []);

  // ──────────────────────────────────────────── 口令与触控开关

  const submitPin = useCallback(
    (pin: string): void => {
      setPinBusy(true);
      setPinError(null);
      client
        .call<RemoteScreencastUnlockResult>('screencast.unlockInput', { pin }, 8000)
        .then((r) => {
          unlockUntilRef.current = r.expiresAt;
          setPinOpen(false);
          setPinLockedUntil(undefined);
          haptics.notification('success');
          setTouchMode(true);
          // 自动重发被拦截的那次输入（用户刚证明过身份，不重放反而困惑）。
          const pending = pendingActionRef.current;
          pendingActionRef.current = null;
          if (pending) sendInput(pending);
        })
        .catch((err: unknown) => {
          if (err instanceof RpcError) {
            const data = (err.data ?? {}) as { remainingAttempts?: number; lockedUntilMs?: number };
            if (err.code === SCREENCAST_ERR.pinFailed) {
              setPinError(t('livePinWrong', { n: data.remainingAttempts ?? 0 }));
            } else if (err.code === SCREENCAST_ERR.pinLockedOut) {
              setPinLockedUntil(typeof data.lockedUntilMs === 'number' ? data.lockedUntilMs : Date.now() + 60_000);
              setPinError(null);
            } else if (err.code === SCREENCAST_ERR.pinNotSet) {
              setPinError(t('livePinNotSet'));
            } else {
              setPinError(t('failed'));
            }
          } else {
            setPinError(t('failed'));
          }
        })
        .finally(() => setPinBusy(false));
    },
    [sendInput, t],
  );

  const onToggleTouch = useCallback((): void => {
    if (touchMode) {
      setTouchMode(false);
      return;
    }
    if (!castCap?.inputEnabled) {
      showToast(t('liveTouchDisabled'));
      return;
    }
    const unlocked = unlockUntilRef.current !== null && unlockUntilRef.current > Date.now();
    if (!unlocked) {
      // 直接弹口令抽屉：pinSet 来自连接期缓存快照（可能滞后于桌面端配置），
      // 不做前置拦截——口令是否已设置由 unlockInput RPC 权威裁决（pinNotSet 走抽屉错误位）。
      setPinOpen(true);
      return;
    }
    setTouchMode(true);
  }, [touchMode, castCap, showToast, t]);

  /** 手动刷新单帧：走独立快照上屏通道，绝不污染 lastFrameIdRef 与 skewRef（契约 44）。 */
  const refreshSnapshot = useCallback((): void => {
    const reqEpoch = subEpochRef.current;
    const reqLiveId = lastFrameIdRef.current;
    void client
      .call<RemoteScreencastSnapshotResult>('screencast.snapshot', { sessionId }, 10_000)
      .then((r) => {
        if (!r.frame) return;
        // 请求在途期间若已切源/重订或已有更新的实时帧落地，则丢弃过期快照。
        if (reqEpoch !== subEpochRef.current || lastFrameIdRef.current > reqLiveId) return;
        pipelineRef.current?.push(
          {
            sessionId,
            frameId: 0,
            timestamp: r.frame.timestamp ?? Date.now(),
            kind: r.frame.kind,
            data: r.frame.data,
            width: r.frame.width,
            height: r.frame.height,
          },
          { isSnapshot: true },
        );
      })
      .catch(() => undefined);
  }, [sessionId]);

  // ──────────────────────────────────────────── 审批快捷条

  const answerApproval = useCallback(
    (optionId: string): void => {
      if (!sessionApproval) return;
      haptics.impact('light');
      void client
        .call('approval.respond', { sessionId: sessionApproval.sessionId, requestId: sessionApproval.requestId, optionId })
        .catch(() => undefined);
    },
    [sessionApproval],
  );

  // ──────────────────────────────────────────── 渲染

  const activeKind = streamState && streamState.activeKind !== undefined ? streamState.activeKind : kindRef.current;
  const paused = streamState?.paused === true;
  const waiting = !paused && phase === 'live' && !hasFrame;
  // 键盘避让：触控态文字输入条贴底，根节点让出输入法占高避免被键盘整条覆盖
  // （resizes-content 生效时 hook 恒 0，零介入）。
  const kbInset = useKeyboardInset();
  const sourceOptions = [
    { id: 'auto', label: t('liveSourceAuto') },
    ...(castCap?.browserEnabled ? [{ id: 'browser', label: t('liveSourceBrowser') }] : []),
    ...(castCap?.computerEnabled ? [{ id: 'computer', label: t('liveSourceComputer') }] : []),
  ];
  const reasonText = paused
    ? streamState?.reason === 'locked'
      ? t('livePausedLocked')
      : streamState?.reason === 'error'
        ? t('livePausedError')
        : streamState?.reason === 'unavailable' && !activeKind
          ? null // 无源挂起 = waiting 卡片
          : t('livePausedOccluded')
    : null;
  const showPausedMask = paused && !!reasonText && pauseMaskReady;
  const showTransientBanner = paused && !!reasonText && !pauseMaskReady && hasFrame;
  const showFullMask = phase === 'failed' || showPausedMask || waiting || (paused && !reasonText && !hasFrame);
  // 帧延迟指示：三级分级（≤1.5s 绿 / ≤3s 黄 / >3s 红，与连接指示器同口径）。
  const latencyColor = latencyMs === null ? 'var(--ink-faint)' : latencyMs <= 1500 ? 'var(--ok)' : latencyMs <= 3000 ? 'var(--warn)' : 'var(--err)';
  const latencyText = latencyMs === null ? '' : latencyMs < 1000 ? `${Math.round(latencyMs)}ms` : `${(latencyMs / 1000).toFixed(1)}s`;
  const keyChips: Array<{ id: string; label: string }> = [
    { id: 'escape', label: 'Esc' },
    { id: 'tab', label: 'Tab' },
    { id: 'enter', label: 'Enter' },
    { id: 'backspace', label: '⌫' },
    { id: 'delete', label: 'Del' },
    { id: 'up', label: '↑' },
    { id: 'down', label: '↓' },
    { id: 'left', label: '←' },
    { id: 'right', label: '→' },
  ];

  const touchBar = (
    <div
      data-stage-control="1"
      className={rotated ? 'absolute inset-x-3 bottom-3 z-10' : 'shrink-0 px-3 pt-1'}
      style={rotated ? undefined : { paddingBottom: 'max(10px, env(safe-area-inset-bottom, 0px))' }}
    >
      {textBarOpen && (
        <div className="mb-2 flex items-center gap-2 rounded-2xl p-1.5" style={{ background: 'var(--bg-panel)' }}>
          <input
            value={textDraft}
            onChange={(e) => setTextDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && textDraft) {
                sendInput({ kind: 'text', text: textDraft });
                setTextDraft('');
              }
            }}
            placeholder={t('liveTextPlaceholder')}
            className="min-w-0 flex-1 rounded-xl px-2.5 py-2 text-[13px] outline-none"
            style={{ background: 'var(--bg-input)', color: 'var(--ink)' }}
          />
          <button
            onClick={() => {
              if (!textDraft) return;
              sendInput({ kind: 'text', text: textDraft });
              setTextDraft('');
            }}
            disabled={!textDraft}
            className="shrink-0 rounded-xl px-3 py-2 text-[12.5px] font-medium disabled:opacity-40"
            style={{ background: 'var(--accent)', color: '#fff' }}
          >
            {t('send')}
          </button>
        </div>
      )}
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
        {keyChips.map((k) => (
          <button
            key={k.id}
            onClick={() => sendInput({ kind: 'key', key: k.id })}
            className="shrink-0 rounded-xl px-2.5 py-1.5 font-mono text-[11px] active:scale-[0.96]"
            style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
          >
            {k.label}
          </button>
        ))}
        <button
          onClick={() => setTextBarOpen((v) => !v)}
          className="flex shrink-0 items-center gap-1 rounded-xl px-2.5 py-1.5 text-[11px] active:scale-[0.96]"
          style={{ background: textBarOpen ? 'color-mix(in srgb, var(--accent) 18%, transparent)' : 'var(--bg-panel)', color: textBarOpen ? 'var(--accent)' : 'var(--ink-soft)' }}
        >
          <Keyboard size={12} />
          {t('liveKeyText')}
        </button>
      </div>
    </div>
  );

  return (
    <div
      className={`sheet-track fixed inset-0 z-40 flex flex-col ${leaving ? 'sheet-dock-out' : 'sheet-dock-in'}`}
      style={{ background: 'var(--bg-canvas)', paddingBottom: kbInset || undefined }}
    >
      {/* 头部：返回 + 源图标 + 标题/URL + 刷新 + 触控开关（毛玻璃悬浮，无分割线）；
          手动横屏时整行隐藏——垂直空间全给画面，旋转容器内浮控胶囊提供全部快捷出口。 */}
      {!rotated && (
      <header
        className="shrink-0 px-2 pb-1.5"
        style={{
          paddingTop: 'max(6px, env(safe-area-inset-top, 0px))',
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        <div className="flex items-center gap-1">
          <button
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full active:bg-bg-hover"
            style={{ color: 'var(--ink)' }}
            aria-label={t('close')}
          >
            <ChevronLeft size={18} />
          </button>
          <span className="flex h-6 w-6 shrink-0 items-center justify-center" style={{ color: 'var(--accent)' }}>
            {activeKind === 'computer' ? <Monitor size={14} /> : <Globe size={14} />}
          </span>
          {/* 标题/URL：竖屏独占一行；横屏让位给行内源切换（垂直空间全留给画面） */}
          {!isLandscape && (
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] font-medium leading-[18px]" style={{ color: 'var(--ink)' }}>
                {header.title || (activeKind === 'computer' ? t('liveSourceComputer') : t('liveTitle'))}
              </div>
              {header.url && (
                <div className="truncate font-mono text-[10px] leading-[14px]" style={{ color: 'var(--ink-faint)' }}>
                  {header.url}
                </div>
              )}
            </div>
          )}
          {isLandscape && sourceOptions.length > 1 && (
            <div className="flex min-w-0 flex-1 justify-center">
              <Segmented
                value={desired}
                options={sourceOptions}
                onChange={(id) => setDesired(id as RemoteScreencastDesired)}
              />
            </div>
          )}
          {isLandscape && sourceOptions.length <= 1 && <span className="flex-1" />}
          {streamState?.degraded && (
            <span className="shrink-0 rounded-md px-1.5 py-0.5 text-[9.5px]" style={{ background: 'color-mix(in srgb, var(--warn) 14%, transparent)', color: 'var(--warn)' }}>
              {t('liveDegraded')}
            </span>
          )}
          {latencyMs !== null && !paused && hasFrame && (
            <span className="flex shrink-0 items-center gap-1" style={{ color: latencyColor }}>
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: 'currentColor' }} />
              <span className="text-[9.5px] leading-none tabular-nums">{latencyText}</span>
            </span>
          )}
          <button
            onClick={refreshSnapshot}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full active:bg-bg-hover"
            style={{ color: 'var(--ink-soft)' }}
            aria-label={t('refresh')}
          >
            <RefreshCw size={14} />
          </button>
          {castCap?.inputEnabled && (
            <button
              onClick={onToggleTouch}
              className="flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1.5 text-[11px] font-medium transition active:scale-[0.97]"
              style={
                touchMode
                  ? { background: 'var(--accent)', color: '#fff' }
                  : { background: 'color-mix(in srgb, var(--bg-hover) 85%, transparent)', color: 'var(--ink-soft)' }
              }
            >
              {touchMode ? <Hand size={12} /> : <Lock size={12} />}
              {touchMode ? t('liveTouchOn') : t('liveTouchOff')}
            </button>
          )}
        </div>
        {/* 源切换第二行：仅竖屏（横屏已行内化） */}
        {sourceOptions.length > 1 && !isLandscape && (
          <div className="mt-1 flex justify-center">
            <Segmented
              value={desired}
              options={sourceOptions}
              onChange={(id) => setDesired(id as RemoteScreencastDesired)}
            />
          </div>
        )}
      </header>
      )}

      {/* 画面舞台：单 Canvas 原子上屏 + 手势层（touchAction:none 全接管） */}
      <div
        ref={stageRef}
        className="relative min-h-0 flex-1 overflow-hidden"
        style={{ touchAction: 'none' }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchCancel}
      >
        {/* 画面包装层：手动横屏 = 宽高互换 + 顺时针 90°（铺满舞台长边）；
            frameBox 不随模式切换卸载（画布与解码状态零丢失）。 */}
        <div
          className="absolute"
          style={
            rotated && stageSize
              ? {
                  width: stageSize.h,
                  height: stageSize.w,
                  left: (stageSize.w - stageSize.h) / 2,
                  top: (stageSize.h - stageSize.w) / 2,
                  transform: 'rotate(90deg)',
                  transition: 'transform 180ms ease-out',
                }
              : { inset: 0 }
          }
        >
          <div ref={frameBoxRef} className="absolute inset-0 will-change-transform" style={{ transformOrigin: 'center center' }}>
            <canvas
              ref={canvasRef}
              className="block h-full w-full select-none object-contain"
            />
            <img
              ref={fallbackImgRef}
              alt=""
              draggable={false}
              className="block h-full w-full select-none object-contain"
              style={{ opacity: 0, display: 'none' }}
            />
          </div>

          {/* 0ms 触控落点涟漪（不依赖网络回帧，即时反馈点击/右键位置） */}
          {ripples.map((r) => (
            <span
              key={r.id}
              className="live-tap-ripple pointer-events-none absolute z-10 rounded-full"
              style={{
                left: r.x,
                top: r.y,
                width: r.right ? 34 : 26,
                height: r.right ? 34 : 26,
                border: r.right ? '2px dashed var(--accent)' : '2px solid var(--accent)',
                background: 'color-mix(in srgb, var(--accent) 18%, transparent)',
              }}
            />
          ))}

          {/* 手动横屏紧凑浮控胶囊：随画面同转（物理横持正对用户），提供触控/复位/退出出口 */}
          {rotated && (
            <div
              data-stage-control="1"
              className="absolute right-3 top-3 z-10 flex items-center gap-1.5 rounded-full p-1"
              style={{ background: 'color-mix(in srgb, var(--bg) 88%, transparent)', border: '1px solid color-mix(in srgb, var(--line) 45%, transparent)' }}
            >
              {castCap?.inputEnabled && (
                <button
                  onClick={onToggleTouch}
                  className="flex h-7 items-center gap-1 rounded-full px-2 text-[11px] font-medium active:scale-[0.96]"
                  style={touchMode ? { background: 'var(--accent)', color: '#fff' } : { color: 'var(--ink-soft)' }}
                  aria-label={touchMode ? t('liveTouchOn') : t('liveTouchOff')}
                >
                  {touchMode ? <Hand size={12} /> : <Lock size={12} />}
                </button>
              )}
              {zoomed && (
                <button
                  onClick={resetZoom}
                  className="flex h-7 w-7 items-center justify-center rounded-full active:bg-bg-hover"
                  style={{ color: 'var(--ink-soft)' }}
                  aria-label={t('liveTouchOff')}
                >
                  <ZoomOut size={13} />
                </button>
              )}
              <button
                onClick={onToggleRotate}
                className="flex h-7 w-7 items-center justify-center rounded-full active:bg-bg-hover"
                style={{ color: 'var(--ink-soft)' }}
                aria-label={t('liveRotateExit')}
              >
                <RectangleVertical size={14} />
              </button>
            </div>
          )}

          {/* 手动横屏态触控快捷键条随画面同转贴底 */}
          {rotated && touchMode && touchBar}
        </div>

        {/* 横屏切换（竖屏常态右上角；CSS 旋转实现，零系统提示；data-stage-control 防误点桌面） */}
        {!rotated && (
          <button
            data-stage-control="1"
            onClick={onToggleRotate}
            className="pop-in absolute right-3 top-3 z-10 flex h-8 w-8 items-center justify-center rounded-full"
            style={{ background: 'color-mix(in srgb, var(--bg) 86%, transparent)', color: 'var(--ink-soft)' }}
            aria-label={t('liveRotate')}
          >
            <RectangleHorizontal size={14} />
          </button>
        )}

        {/* 缩放复位（仅缩放后浮现；让位横屏钮下移；data-stage-control 防误点桌面） */}
        {zoomed && !rotated && (
          <button
            data-stage-control="1"
            onClick={resetZoom}
            className="pop-in absolute right-3 top-[52px] z-10 flex h-8 w-8 items-center justify-center rounded-full"
            style={{ background: 'color-mix(in srgb, var(--bg) 86%, transparent)', color: 'var(--ink-soft)' }}
            aria-label={t('liveTouchOff')}
          >
            <ZoomOut size={14} />
          </button>
        )}

        {/* 瞬态暂停轻量胶囊（1s 宽限期内保留末帧不闪全屏毛玻璃） */}
        {showTransientBanner && (
          <div
            data-stage-control="1"
            className="absolute left-1/2 top-3 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full px-3 py-1 text-[11px]"
            style={{ background: 'color-mix(in srgb, var(--bg) 90%, transparent)', color: 'var(--ink-soft)' }}
          >
            <BrandSpinner size={11} color="var(--warn)" />
            <span>{reasonText}</span>
          </div>
        )}

        {/* 等待源 / 暂停 / 失败 遮罩卡 */}
        {showFullMask && (
          <div
            data-stage-control="1"
            className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-10 text-center"
            style={{ background: 'color-mix(in srgb, var(--bg-canvas) 82%, transparent)', backdropFilter: 'blur(8px)' }}
          >
            {phase === 'failed' ? (
              <>
                <MonitorOff size={28} style={{ color: 'var(--err)' }} />
                <div className="text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
                  {t('liveSubscribeFailed')}
                </div>
                {streamState?.message && (
                  <div className="text-[11px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                    {streamState.message}
                  </div>
                )}
                <button
                  onClick={() => setRetryNonce((n) => n + 1)}
                  className="mt-1 rounded-xl px-4 py-2 text-[12.5px] font-medium active:scale-[0.98]"
                  style={{ background: 'var(--bg-panel)', color: 'var(--ink)' }}
                >
                  {t('retry')}
                </button>
              </>
            ) : showPausedMask ? (
              <>
                <MonitorOff size={28} style={{ color: 'var(--ink-faint)' }} />
                <div className="text-[13px] font-medium" style={{ color: 'var(--ink-soft)' }}>
                  {reasonText}
                </div>
                {streamState?.reason !== 'locked' && (
                  <button
                    onClick={refreshSnapshot}
                    className="mt-1 rounded-xl px-4 py-2 text-[12.5px] font-medium active:scale-[0.98]"
                    style={{ background: 'var(--bg-panel)', color: 'var(--ink)' }}
                  >
                    {t('refresh')}
                  </button>
                )}
              </>
            ) : (
              <>
                <BrandHero size={56} />
                <div className="text-[13px] font-medium" style={{ color: 'var(--ink-soft)' }}>
                  {phase === 'subscribing' ? t('loading') : t('liveWaiting')}
                </div>
                <div className="text-[11px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                  {t('liveWaitingHint')}
                </div>
              </>
            )}
          </div>
        )}

        {/* 执行动态滚动区：画面直播时浮于底部（重连 subscribing 期间保留已有画面时不闪卸载） */}
        {hasFrame && !showPausedMask && phase !== 'failed' && !rotated && <LiveTicker sessionId={sessionId} messages={messages} />}
      </div>

      {/* 审批快捷条（观测不挡审批：队首卡紧凑呈现，选项即点即答） */}
      {sessionApproval && (
        <div
          className="mx-3 mb-2 shrink-0 rounded-2xl p-3"
          style={{
            background: 'color-mix(in srgb, var(--bg-panel) 94%, transparent)',
            border: '1px solid color-mix(in srgb, var(--accent) 28%, transparent)',
          }}
        >
          <div className="flex items-center gap-1.5">
            <BrandSpinner size={12} color="var(--accent)" />
            <span className="shrink-0 text-[11px] font-medium" style={{ color: 'var(--accent)' }}>
              {t('liveApprovalPending')}
            </span>
          </div>
          {/* line-clamp 自带 overflow: hidden → 安全行高 + 底部缓冲（契约 270，见 ui-guard U4）。 */}
          <div className="mt-1 line-clamp-2 pb-0.5 text-[12px] leading-normal" style={{ color: 'var(--ink)' }}>
            {sessionApproval.title}
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {sessionApproval.options.slice(0, 4).map((o) => {
              const reject = o.kind.startsWith('reject') || o.optionId === '__cancel__' || o.optionId === '__reject__' || o.optionId === 'skip';
              return (
                <button
                  key={o.optionId}
                  onClick={() => answerApproval(o.optionId)}
                  className="rounded-xl px-3 py-1.5 text-[12px] font-medium transition active:scale-[0.97]"
                  style={
                    reject
                      ? { background: 'var(--bg-panel)', color: 'var(--ink-soft)', border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)' }
                      : { background: 'var(--accent)', color: '#fff' }
                  }
                >
                  {o.name}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 触控控制条（竖屏/物理横屏贴底；手动 CSS 横屏已在旋转容器内渲染） */}
      {touchMode && !rotated && touchBar}

      {/* 接管口令抽屉 */}
      <PinSheet
        open={pinOpen}
        busy={pinBusy}
        error={pinError}
        lockedUntilMs={pinLockedUntil}
        onSubmit={submitPin}
        onClose={() => setPinOpen(false)}
      />
    </div>
  );
}

export default LiveScreenOverlay;
