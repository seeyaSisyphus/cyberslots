/**
 * LiveScreenOverlay — 远程实时画面观测层（全屏覆盖层；TerminalOverlay 同构生命周期）。
 *
 * 关键设计：
 * - 生命周期：先订阅 screencast.frame/.state 事件再发 subscribe RPC（往返期间帧不丢）；
 *   关层即 unsubscribe（桌面停源，零带宽残留）；切源 chips 变更 = 重订阅。
 * - 帧通道按订阅协商：声明 binary=true 后桌面走二进制线格式（magic 0xCB + JSON 头
 *   + JPEG 原字节，去 base64 税），客户端解码为 blob: URL 直接上屏；旧桌面/快照
 *   兜底仍是 base64 data: URL，双通道同管线。blob URL 随双缓冲翻层 revoke。
 * - 帧渲染走双缓冲 <img> 直改 DOM（隐藏层解码完 onLoad 才翻可见层，解码期间新帧
 *   原地覆盖隐藏层）——每帧大字符串不进 React 渲染管线；滞后 >1.5s 的帧
 *   直接丢弃并按 ≥5s 节流上报 screencast.stat（桌面据此逐档降帧率/画质）。
 * - 触控接管：默认「仅观测」；切触控需设备级口令放行（INPUT_LOCKED 错误自动弹
 *   PinSheet，解锁成功自动重发被拦截动作）。坐标按 contain 几何 + 缩放/平移逆变换
 *   映射回帧像素，桌面侧再反算到 CSS 视口/桌面物理像素。
 * - 观测态手势（双指捏合缩放/平移）是纯本地变换，不发回主机。
 * - 横屏双通道：OS 物理旋转（manifest orientation:any，布局自适应 + 头部单行化）；
 *   右上角横屏钮 = CSS 旋转（包装层宽高互换 + 顺时针 90°，坐标/缩放/滚轮增量做
 *   R(-90°) 逆变换）——不进 fullscreen 不调 orientation.lock，零系统提示、
 *   系统方向锁与 iOS 均可用；OS 真横屏时自动退出手动横屏防双旋转。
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
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useKeyboardInset } from '../hooks/useKeyboardInset';

/** 滞后帧丢弃阈值（有效滞后 = 裸差 − 最快帧基线，吸收双端钟差；超此值的帧渲染出来也是旧画面）。 */
const STALE_DROP_MS = 1500;
/** 降级反馈节流窗口。 */
const STAT_MIN_INTERVAL_MS = 5000;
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
  wheelAccY: number;
  longPressTimer?: ReturnType<typeof setTimeout>;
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
  const stream = useRemoteStore((s) => s.streamBySession[sessionId]);
  const sessionApproval = useMemo(
    () => approvals.filter((a) => a.sessionId === sessionId).sort((a, b) => a.createdAt - b.createdAt)[0],
    [approvals, sessionId],
  );
  const castCap = settings?.screencast;

  // ── 低频 React 状态（帧高频路径全走 ref/DOM，不进渲染管线）──
  const [desired, setDesired] = useState<RemoteScreencastDesired>('auto');
  const [retryNonce, setRetryNonce] = useState(0);
  const [phase, setPhase] = useState<'subscribing' | 'live' | 'failed'>('subscribing');
  const [streamState, setStreamState] = useState<RemoteScreencastState | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [header, setHeader] = useState<{ title?: string; url?: string }>({});
  const [touchMode, setTouchMode] = useState(false);
  const [pinOpen, setPinOpen] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinLockedUntil, setPinLockedUntil] = useState<number | undefined>(undefined);
  const [textBarOpen, setTextBarOpen] = useState(false);
  const [textDraft, setTextDraft] = useState('');
  const [zoomed, setZoomed] = useState(false);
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
  const imgARef = useRef<HTMLImageElement>(null);
  const imgBRef = useRef<HTMLImageElement>(null);
  /** 各层当前 src 是否为 blob URL（二进制帧通道）；翻层时回收，防内存泄漏。 */
  const layerBlobRef = useRef<[string | null, string | null]>([null, null]);
  const pendingRevokeRef = useRef<[string | null, string | null]>([null, null]);
  const visibleLayerRef = useRef<0 | 1>(0);
  const decodingLayerRef = useRef<0 | 1 | null>(null);
  const lastFrameIdRef = useRef(0);
  /** 跨设备钟差基线：帧时间戳是桌面钟、滞后计算用手机钟，裸差可为负。
   *  取「观测到的最快帧裸差」为偏移基准，有效滞后 = 裸差 − 基线（恒 ≥0）。 */
  const skewRef = useRef<number | null>(null);
  const naturalRef = useRef({ w: 0, h: 0 });
  const kindRef = useRef<RemoteScreencastKind | null>(null);
  const zoomRef = useRef({ scale: 1, x: 0, y: 0 });
  const gestureRef = useRef<GestureState>({ mode: 'idle', startX: 0, startY: 0, lastX: 0, lastY: 0, startAt: 0, pinchDist0: 0, pinchScale0: 1, pinchX0: 0, pinchY0: 0, lastMidX: 0, lastMidY: 0, lastWheelAt: 0, wheelAccY: 0 });
  const dropStatRef = useRef({ count: 0, totalBehind: 0, lastSentAt: 0 });
  const headerAtRef = useRef(0);
  const pendingActionRef = useRef<Omit<RemoteScreencastInputRequest, 'sessionId'> | null>(null);
  const touchModeRef = useRef(false);
  const unlockUntilRef = useRef<number | null>(null);
  touchModeRef.current = touchMode;

  // 口令抽屉优先于观测层拦截返回键。
  useBackIntercept(pinOpen, () => setPinOpen(false), { modal: 'live-pin' });

  // ──────────────────────────────────────────── 帧管线（ref/DOM 直通）

  /** 双缓冲翻层：隐藏层解码完成才切可见性（直改 style，零 React 重渲染）。 */
  const onImgLoad = useCallback((layer: 0 | 1) => {
    if (decodingLayerRef.current !== layer) return;
    decodingLayerRef.current = null;
    const img = layer === 0 ? imgARef.current : imgBRef.current;
    if (!img) return;
    naturalRef.current = { w: img.naturalWidth, h: img.naturalHeight };
    const prev = visibleLayerRef.current === 0 ? imgARef.current : imgBRef.current;
    if (prev && prev !== img) prev.style.opacity = '0';
    img.style.opacity = '1';
    visibleLayerRef.current = layer;
    // 新图已上屏：回收本层上一张 blob URL（旧图解码早完成，revoke 不影响显示）。
    const stale = pendingRevokeRef.current[layer];
    if (stale) {
      URL.revokeObjectURL(stale);
      pendingRevokeRef.current[layer] = null;
    }
    setHasFrame(true);
  }, []);

  const onFrameEvent = useCallback(
    (f: RemoteScreencastFrame): void => {
      if (f.sessionId !== sessionId || typeof f.data !== 'string') return;
      // 页面隐藏时跳过应用（省电；回前台由后续新帧自然刷新，不追积压）。
      if (document.hidden) return;
      const now = Date.now();
      if (f.frameId <= lastFrameIdRef.current) return; // 乱序旧帧
      const rawBehind = now - f.timestamp;
      // 钟差基线：最快帧归零（慢漂移/新最优自动跟进）。
      if (skewRef.current === null || rawBehind < skewRef.current) skewRef.current = rawBehind;
      const behind = rawBehind - (skewRef.current ?? rawBehind);
      if (behind > STALE_DROP_MS && lastFrameIdRef.current !== 0) {
        // 滞后帧丢弃（跳帧追实时）+ 滞后反馈节流上报（桌面逐档降级）。
        dropStatRef.current.count++;
        dropStatRef.current.totalBehind += behind;
        if (now - dropStatRef.current.lastSentAt >= STAT_MIN_INTERVAL_MS && dropStatRef.current.count >= 2) {
          const avg = Math.round(dropStatRef.current.totalBehind / dropStatRef.current.count);
          dropStatRef.current = { count: 0, totalBehind: 0, lastSentAt: now };
          void client.call('screencast.stat', { sessionId, behindMs: avg }, 5000).catch(() => undefined);
        }
        return;
      }
      lastFrameIdRef.current = f.frameId;
      // 帧延迟指示（节流 1s）：桌面出帧时刻 → 手机收到渲染的端到端滞后。
      if (now - latencyAtRef.current >= 1000) {
        latencyAtRef.current = now;
        setLatencyMs(behind);
      }
      const next = decodingLayerRef.current === null ? (visibleLayerRef.current === 0 ? 1 : 0) : decodingLayerRef.current;
      decodingLayerRef.current = next;
      const img = next === 0 ? imgARef.current : imgBRef.current;
      if (!img) return;
      kindRef.current = f.kind;
      // blob URL 生命周期：本层旧 URL 挂起待回收（新图 onLoad 后 revoke）；上一张
      // 还没解码完就被覆盖的（滞后丢弃竞态）立即 revoke 防漏。
      const prevBlob = layerBlobRef.current[next];
      if (pendingRevokeRef.current[next]) URL.revokeObjectURL(pendingRevokeRef.current[next]!);
      pendingRevokeRef.current[next] = prevBlob;
      layerBlobRef.current[next] = f.blob ? f.data : null;
      img.src = f.blob ? f.data : `data:image/jpeg;base64,${f.data}`;
      const m = f.metadata;
      if (m && (m.title || m.url) && now - headerAtRef.current > HEADER_FLUSH_MS) {
        headerAtRef.current = now;
        setHeader({ title: m.title, url: m.url });
      }
    },
    [sessionId],
  );

  // ──────────────────────────────────────────── 订阅生命周期（先订阅后调用）

  useEffect(() => {
    let disposed = false;
    /** 每次发起订阅自增：断线/切源后旧连接的在途响应（成功或失败）一律丢弃。 */
    let subscribeGen = 0;
    setPhase('subscribing');
    setStreamState(null);
    lastFrameIdRef.current = 0;
    const off = client.onEvent((method, params) => {
      if (disposed) return;
      if (method === 'screencast.frame') onFrameEvent(params as RemoteScreencastFrame);
      else if (method === 'screencast.state') {
        const s = params as RemoteScreencastState;
        if (s.sessionId === sessionId) setStreamState(s);
      }
    });
    /** 重发订阅（preserving 当前 desired / binary 协商，幂等 RPC，不需先 unsubscribe）。 */
    const subscribe = (): void => {
      if (disposed) return;
      const gen = ++subscribeGen;
      // 桌面 detachConn 会销毁旧流，重连后重建的 SessionStream 的 frameSeq 从 1
      // 重数：不清零水线会把整条新流当「乱序旧帧」全部丢弃（1-RTT 恢复黑屏根因）。
      lastFrameIdRef.current = 0;
      client
        .call<RemoteScreencastSubscribeResult>('screencast.subscribe', { sessionId, kind: desired, binary: true }, 15_000)
        .then((r) => {
          if (disposed || gen !== subscribeGen) return;
          kindRef.current = r.activeKind;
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
    // onRefresh 收敛到同一个微任务重订阅：authenticate 里两者在同一 tick 先后
    // 触发（setState('ready') 再 emitRefresh），合并成一次，既不依赖事件顺序，
    // 也不会对同一连接发两次 subscribe（重叠响应由 subscribeGen 丢弃）。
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
      // 二进制帧 blob URL 全量回收（防泄漏进会话页）。
      for (const u of [...layerBlobRef.current, ...pendingRevokeRef.current]) {
        if (u) URL.revokeObjectURL(u);
      }
      layerBlobRef.current = [null, null];
      pendingRevokeRef.current = [null, null];
      // 关层即停桌面推流（同 TerminalOverlay 关层 dispose PTY 语义）。
      void client.call('screencast.unsubscribe', { sessionId }, 5000).catch(() => undefined);
    };
  }, [sessionId, desired, retryNonce, onFrameEvent]);

  // ──────────────────────────────────────────── 触控注入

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

  /** 手势落点 → 帧像素坐标（contain 适配 + 缩放/平移逆变换；越界返回 null）。
   *  手动横屏时先绕舞台中心反旋转（R(-90°)）到包装层本地坐标，几何按宽高互换计算。 */
  const mapPoint = useCallback((clientX: number, clientY: number): { x: number; y: number } | null => {
    const stage = stageRef.current;
    const nat = naturalRef.current;
    if (!stage || nat.w <= 0 || nat.h <= 0) return null;
    const r = stage.getBoundingClientRect();
    const z = zoomRef.current;
    let px = clientX - r.left;
    let py = clientY - r.top;
    let boxW = r.width;
    let boxH = r.height;
    if (rotatedRef.current) {
      // 包装层顺时针 90°：本地坐标 q = C2 + (dy, -dx)（C2 = 交换后的半宽半高）。
      const dx = px - r.width / 2;
      const dy = py - r.height / 2;
      px = r.height / 2 + dy;
      py = r.width / 2 - dx;
      boxW = r.height;
      boxH = r.width;
    }
    const base = Math.min(boxW / nat.w, boxH / nat.h);
    const scale = base * z.scale;
    const rw = nat.w * scale;
    const rh = nat.h * scale;
    const left = (boxW - rw) / 2 + z.x;
    const top = (boxH - rh) / 2 + z.y;
    const nx = (px - left) / rw;
    const ny = (py - top) / rh;
    if (nx < 0 || ny < 0 || nx > 1 || ny > 1) return null;
    return { x: nx * nat.w, y: ny * nat.h };
  }, []);

  const applyZoom = useCallback((): void => {
    const box = frameBoxRef.current;
    const stage = stageRef.current;
    if (!box || !stage) return;
    const z = zoomRef.current;
    const nat = naturalRef.current;
    // 平移钳位：画面边缘不拖出视口太远（60px 余量）；手动横屏按宽高互换几何。
    if (nat.w > 0 && nat.h > 0) {
      const r = stage.getBoundingClientRect();
      const boxW = rotatedRef.current ? r.height : r.width;
      const boxH = rotatedRef.current ? r.width : r.height;
      const base = Math.min(boxW / nat.w, boxH / nat.h);
      const maxX = Math.max(0, (nat.w * base * z.scale - boxW) / 2) + 60;
      const maxY = Math.max(0, (nat.h * base * z.scale - boxH) / 2) + 60;
      z.x = Math.max(-maxX, Math.min(maxX, z.x));
      z.y = Math.max(-maxY, Math.min(maxY, z.y));
    }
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
      g.wheelAccY = 0;
      if (touchModeRef.current) {
        g.longPressTimer = setTimeout(() => {
          if (gestureRef.current.mode !== 'tap') return;
          const pt = mapPoint(p.clientX, p.clientY);
          if (pt) {
            haptics.impact('medium');
            sendInput({ kind: 'rightClick', x: pt.x, y: pt.y });
          }
          gestureRef.current.mode = 'idle';
        }, LONG_PRESS_MS);
      }
    },
    [mapPoint, sendInput],
  );

  const onTouchMove = useCallback(
    (e: React.TouchEvent): void => {
      const g = gestureRef.current;
      if (g.mode === 'pinch' && e.touches.length === 2) {
        const [a, b] = [e.touches[0]!, e.touches[1]!];
        const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        const midX = (a.clientX + b.clientX) / 2;
        const midY = (a.clientY + b.clientY) / 2;
        if (g.pinchDist0 >= 8) {
          const z = zoomRef.current;
          z.scale = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, g.pinchScale0 * (dist / g.pinchDist0)));
          // 双指中心平移增量 = 拖动画面；手动横屏下屏幕增量旋回画面本地系（R(-90°)）。
          const mdx = midX - g.lastMidX;
          const mdy = midY - g.lastMidY;
          z.x += rotatedRef.current ? mdy : mdx;
          z.y += rotatedRef.current ? -mdx : mdy;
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
      // 手动横屏下屏幕增量旋回画面本地系（R(-90°)）：滚轮沿画面纵轴、拖动方向跟手。
      const localDy = rotatedRef.current ? -moveX : moveY;
      if (touchModeRef.current) {
        // 触控态：单指拖动 = 滚轮注入（沿画面纵轴上滑内容下移 = deltaY 为正）。
        g.wheelAccY += localDy;
        const now = Date.now();
        if (now - g.lastWheelAt >= WHEEL_INTERVAL_MS && Math.abs(g.wheelAccY) >= 8) {
          const pt = mapPoint(p.clientX, p.clientY);
          const deltaY = g.wheelAccY;
          g.wheelAccY = 0;
          g.lastWheelAt = now;
          if (pt) sendInput({ kind: 'wheel', x: pt.x, y: pt.y, deltaY: Math.round(deltaY * 2) });
        }
      } else if (zoomRef.current.scale > 1.01) {
        // 观测态 + 已缩放：单指平移画面（本地系增量）。
        zoomRef.current.x += rotatedRef.current ? moveY : moveX;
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
          const touch = e.changedTouches[0];
          const pt = touch ? mapPoint(touch.clientX, touch.clientY) : mapPoint(g.lastX, g.lastY);
          if (pt) {
            haptics.impact('light');
            sendInput({ kind: 'click', x: pt.x, y: pt.y });
          }
        }
      }
      if (e.touches.length === 0) g.mode = 'idle';
    },
    [mapPoint, sendInput],
  );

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

  const refreshSnapshot = useCallback((): void => {
    void client
      .call<RemoteScreencastSnapshotResult>('screencast.snapshot', { sessionId }, 10_000)
      .then((r) => {
        if (!r.frame) return;
        onFrameEvent({
          sessionId,
          frameId: lastFrameIdRef.current + 1,
          timestamp: Date.now(),
          kind: r.frame.kind,
          data: r.frame.data,
          width: r.frame.width,
          height: r.frame.height,
        });
      })
      .catch(() => undefined);
  }, [sessionId, onFrameEvent]);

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

  const activeKind = streamState?.activeKind ?? kindRef.current;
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

  return (
    <div
      className={`sheet-track fixed inset-0 z-40 flex flex-col ${leaving ? 'sheet-dock-out' : 'sheet-dock-in'}`}
      style={{ background: 'var(--bg-canvas)', paddingBottom: kbInset || undefined }}
    >
      {/* 头部：返回 + 源图标 + 标题/URL + 刷新 + 触控开关（毛玻璃悬浮，无分割线）；
          手动横屏时整行隐藏——垂直空间全给画面，退出横屏即恢复。 */}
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

      {/* 画面舞台：双缓冲 img 层 + 手势层（touchAction:none 全接管） */}
      <div
        ref={stageRef}
        className="relative min-h-0 flex-1 overflow-hidden"
        style={{ touchAction: 'none' }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
      >
        {/* 画面包装层：手动横屏 = 宽高互换 + 顺时针 90°（铺满舞台长边）；
            frameBox 不随模式切换卸载（帧/解码状态零丢失）。 */}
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
            <img
              ref={imgARef}
              alt=""
              draggable={false}
              onLoad={() => onImgLoad(0)}
              className="absolute inset-0 m-auto max-h-full max-w-full select-none object-contain"
              style={{ opacity: 0, transition: 'opacity 120ms ease-out' }}
            />
            <img
              ref={imgBRef}
              alt=""
              draggable={false}
              onLoad={() => onImgLoad(1)}
              className="absolute inset-0 m-auto max-h-full max-w-full select-none object-contain"
              style={{ opacity: 0, transition: 'opacity 120ms ease-out' }}
            />
          </div>
          {/* 退出横屏：随内容同转（物理横持时正对用户），永远可见作出口 */}
          {rotated && (
            <button
              onClick={onToggleRotate}
              className="absolute right-3 top-3 z-10 flex h-8 w-8 items-center justify-center rounded-full"
              style={{ background: 'color-mix(in srgb, var(--bg) 78%, transparent)', backdropFilter: 'blur(12px)', color: 'var(--ink-soft)' }}
              aria-label={t('liveRotateExit')}
            >
              <RectangleVertical size={14} />
            </button>
          )}
        </div>

        {/* 横屏切换（竖屏常态右上角；CSS 旋转实现，零系统提示） */}
        {!rotated && (
          <button
            onClick={onToggleRotate}
            className="pop-in absolute right-3 top-3 z-10 flex h-8 w-8 items-center justify-center rounded-full"
            style={{ background: 'color-mix(in srgb, var(--bg) 78%, transparent)', backdropFilter: 'blur(12px)', color: 'var(--ink-soft)' }}
            aria-label={t('liveRotate')}
          >
            <RectangleHorizontal size={14} />
          </button>
        )}

        {/* 缩放复位（仅缩放后浮现；让位横屏钮下移） */}
        {zoomed && !rotated && (
          <button
            onClick={resetZoom}
            className="pop-in absolute right-3 top-[52px] z-10 flex h-8 w-8 items-center justify-center rounded-full"
            style={{ background: 'color-mix(in srgb, var(--bg) 78%, transparent)', backdropFilter: 'blur(12px)', color: 'var(--ink-soft)' }}
            aria-label={t('liveTouchOff')}
          >
            <ZoomOut size={14} />
          </button>
        )}

        {/* 等待源 / 暂停 / 失败 遮罩卡 */}
        {(phase === 'failed' || (paused && reasonText) || waiting || (paused && !reasonText && !hasFrame)) && (
          <div
            className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-10 text-center"
            style={{ background: 'color-mix(in srgb, var(--bg-canvas) 76%, transparent)', backdropFilter: 'blur(8px)' }}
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
            ) : paused && reasonText ? (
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

        {/* 执行动态滚动区：画面直播时浮于底部，同步 AI 正在进行什么（手动横屏隐藏） */}
        {phase === 'live' && hasFrame && !paused && !rotated && <LiveTicker messages={messages} stream={stream} />}
      </div>

      {/* 审批快捷条（观测不挡审批：队首卡紧凑呈现，选项即点即答） */}
      {sessionApproval && (
        <div
          className="mx-3 mb-2 shrink-0 rounded-2xl p-3"
          style={{
            background: 'color-mix(in srgb, var(--bg-panel) 92%, transparent)',
            border: '1px solid color-mix(in srgb, var(--accent) 28%, transparent)',
            backdropFilter: 'blur(16px)',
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

      {/* 触控控制条（仅触控态）：快捷键 chips + 文字输入 */}
      {touchMode && (
        <div className="shrink-0 px-3 pt-1" style={{ paddingBottom: 'max(10px, env(safe-area-inset-bottom, 0px))' }}>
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
      )}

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
