/**
 * WebBrowserPanel — 右侧 dock「网页」tab：内置浏览器（WebContentsView）面板的
 * 渲染层半边。方案 docs/内置浏览器与页面批注方案.md §5。
 *
 * 渲染层只负责 chrome（地址栏/导航钮/视口档位/批注清单）与一个占位 div；
 * 真实页面是主进程 WebContentsView，叠在本窗口内容之上（airspace，附录 E/P1）。
 * 布局同步通道：占位 div 逐帧 diff（RO + window resize + 布局态变更唤起，
 * 收敛即停）→ webSetBounds(rect)——纯位移（侧栏滑动/窗口平移）也能跟上；
 * 任何 HTML overlay 打开（设置/弹窗/下拉）→ webSetBounds(null) 隐藏 view。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  ArrowLeft, ArrowRight, Bot, BringToFront, Check, Circle, Download, ExternalLink, Globe, MoreHorizontal, PanelBottom,
  PenLine, Plus, RotateCw, Search, Send, ShieldAlert, Snowflake, Star, Trash2, TriangleAlert, X,
} from 'lucide-react';
import { Tip } from './Tip';
import { BrandSpinner } from './brand';
import { dockWidthTransitionClass } from './rightDockWidth';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { useEscClose } from '../hooks/useEscClose';
import { useAirspaceIntersection } from '../hooks/useAirspaceIntersection';
import { useSlotMaxHeightStyle } from '../hooks/useDrawerMaxHeight';
import { revealHorizontalChild, useHorizontalWheelScroll } from '../hooks/useHorizontalWheelScroll';
import { useWebFreezeFrame } from '../web/useWebFreezeFrame';
import { useWebReloadControl } from '../web/useWebReloadControl';
import { WebFreezeOverlay } from '../web/WebFreezeOverlay';
import { useScrollPositionRestore } from '../hooks/useScrollPositionRestore';

import type { SessionMeta } from '@shared/types';
import {
  WEB_AGENT_WIDE_VIEWPORT_PX,
  WEB_TAB_LIMIT_DEFAULT,
  type WebChromeHistoryEntry,
  type WebTabOpenResult,
  type WebUrlPoolEntry,
  type WebViewportPreset,
} from '@shared/webBrowser';
import WebDebugDrawer from './WebDebugDrawer';
import WebDownloadDrawer from './WebDownloadDrawer';
import WebPasswordSaveDialog from './WebPasswordSaveDialog';
import WebErrorReportReview from './WebErrorReportReview';
import WebRecordingReview from './WebRecordingReview';
import PopoverSurface from './PopoverSurface';
import OnboardingTipBanner, { useDismissibleFlag } from './onboarding/OnboardingTipBanner';
import BookmarkBar from './bookmarks/BookmarkBar';
import { useWebBookmarks } from './bookmarks/useWebBookmarks';
import { useChatStore } from '../store/chatStore';
import { selectWindowOverlayOpen } from '../store/shellRoute';
import {
  allocateWebWriteGen,
  bumpWebTabPasteEpoch,
  deleteWebTabMemory,
  ensureSessionCoordination,
  ensureSessionMemory,
  getOrCreateWebTabMemory,
  getWebTabCoord,
  isSessionMemoryDeleted,
  isWebWriteSettled,
  notifyWebSignalChanged,
  peekSessionMemory,
  peekWebTabMemory,
  pruneStaleWebEpochs,
  recordSettledWebWriteGen,
  resolveWebTabKey,
  useRightPanelMemoryStore,
} from '../store/rightPanelMemoryStore';

/** Tab 级 FIFO 写操作队列（按 `(sessionId, epoch, tabId)` 串行化，防止连续点击乱序结算）。 */
class WebWriteFifo {
  private readonly tails = new Map<string, Promise<void>>();

  enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.finally(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

const webWriteFifo = new WebWriteFifo();
import { readUiPreference } from '../store/uiPreferenceStore';
import { showToast } from '../store/toastStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { useAirspaceHidden, useAirspaceLayer, useAirspaceStore } from '../store/airspaceStore';
import { useWebAcceptStore } from '../store/webAcceptStore';
import { useWebExternalAnnotateStore } from '../store/webExternalAnnotateStore';
import { useT } from '../i18n';
import { formatShortcutText } from '../shortcuts';
import { rlog } from '../log/logger';

/** 视口档位选择器展示项（id 对齐 shared WEB_VIEWPORT_PRESETS）。 */
/** 祖先 overflow clip/hidden/auto 裁剪后的实际可见矩形。
 *  DockReveal 在窄轨道上可能裁掉固定宽面板的左缘；只报 getBoundingClientRect
 *  会把原生 WCV 摆到被裁掉、实际不可见的区域上（对话区被网页盖住）。 */
function visibleRectOf(el: HTMLElement): { x: number; y: number; width: number; height: number } {
  let r = el.getBoundingClientRect();
  let node: HTMLElement | null = el.parentElement;
  while (node) {
    const cs = getComputedStyle(node);
    if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') {
      const c = node.getBoundingClientRect();
      const left = Math.max(r.left, c.left);
      const top = Math.max(r.top, c.top);
      const right = Math.min(r.right, c.right);
      const bottom = Math.min(r.bottom, c.bottom);
      r = {
        x: left,
        y: top,
        width: Math.max(0, right - left),
        height: Math.max(0, bottom - top),
        left,
        top,
        right,
        bottom,
      } as DOMRect;
    }
    node = node.parentElement;
  }
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}
/** Chrome DevTools 经典代码窗口图标（与 popup.html 100% 同款） */
function DevtoolsIcon({ size = 13 }: { size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="m8 9-3 3 3 3" />
      <path d="m16 9 3 3-3 3" />
    </svg>
  );
}



const VIEWPORT_OPTIONS: { id: WebViewportPreset; label: string }[] = [
  { id: 'adaptive', label: 'Adaptive' },
  { id: '1280', label: '1280' },
  { id: '1440', label: '1440' },
  { id: 'iphone14', label: 'iPhone 14' },
  { id: 'ipad', label: 'iPad' },
];

const WEB_NARROW_HINT_DISMISSED_KEY = 'cyberslots:web-narrow-hint-dismissed';
const WEB_AGENT_NARROW_HINT_DISMISSED_KEY = 'cyberslots:web-agent-narrow-hint-dismissed';

interface NarrowHintBannerProps {
  kind: 'agent' | 'user';
  message: string;
  dockFocus: boolean;
  onExpand: () => void;
  onPopOut: () => void;
  onDismiss: () => void;
  expandLabel: string;
  popOutLabel: string;
  dismissLabel: string;
}

/** 窄视口提示条（Agent 页 <1280px / 普通页 <768px 共用外壳，支持放大、弹出与不再提示）。 */
function NarrowHintBanner({
  kind,
  message,
  dockFocus,
  onExpand,
  onPopOut,
  onDismiss,
  expandLabel,
  popOutLabel,
  dismissLabel,
}: NarrowHintBannerProps): JSX.Element {
  return (
    <div
      {...(kind === 'agent' ? { 'data-agent-narrow-hint': '' } : { 'data-narrow-hint': '' })}
      className="flex shrink-0 items-center justify-between gap-2 bg-warn/10 px-3 py-1 text-[11px] leading-4 text-warn"
    >
      <Tip content={message} onlyOverflow>
        <span className="min-w-0 flex-1 truncate">{message}</span>
      </Tip>
      <span className="flex shrink-0 items-center gap-1">
        {!dockFocus && (
          <button
            type="button"
            onClick={onExpand}
            className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-ink transition hover:bg-bg/70"
          >
            {expandLabel}
          </button>
        )}
        <button
          type="button"
          onClick={onPopOut}
          className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-ink transition hover:bg-bg/70"
        >
          {popOutLabel}
        </button>
        <Tip content={dismissLabel}>
          <button
            type="button"
            aria-label={dismissLabel}
            onClick={onDismiss}
            className="flex items-center justify-center rounded p-0.5 text-ink-faint transition hover:bg-bg/70 hover:text-ink"
          >
            <X size={12} />
          </button>
        </Tip>
      </span>
    </div>
  );
}

export default function WebBrowserPanel({ sessionId, meta, width, resizing = false }: { sessionId: string; meta: SessionMeta; width: number; resizing?: boolean }): JSX.Element {
  const t = useT();
  const view = useChatStore((s) => s.webViews[sessionId]);
  const anns = useChatStore((s) => s.webAnnotations[sessionId]) ?? [];
  const webShortcut = useChatStore((s) => s.webShortcut);
  const removeWebAnnotation = useChatStore((s) => s.removeWebAnnotation);
  const updateWebAnnotation = useChatStore((s) => s.updateWebAnnotation);
  const syncWebAnnotations = useChatStore((s) => s.syncWebAnnotations);
  const sendWebAnnotations = useChatStore((s) => s.sendWebAnnotations);
  const dockFocus = useChatStore((s) => Boolean(s.dockFocusBySession[sessionId]));
  const toggleDockFocus = useChatStore((s) => s.toggleDockFocus);
  // 布局同步通道的唤起源之一：侧栏收展是 300ms 纯位移动画（ResizeObserver 接不住），
  // 仅作 effect 依赖触发重跑，组件体内不直接消费。
  const sidebarCollapsed = useChatStore((s) => s.sidebarCollapsed);
  // 侧栏可拖拽调宽（224~420）：拖拽期每一帧都会改变 dock 的屏幕矩形，必须作为
  // bounds 同步 effect 的唤起源逐帧重报，否则原生 WebContentsView 会滞后/穿模。
  const sidebarWidth = useSidebarLayoutStore((s) => s.sidebarWidth);
  // 右侧 panel 开合：DockReveal 收窄/展开期间子树仍挂载，但 WebBrowserPanel
  // 自身 width 不变、ResizeObserver 不触发 —— 把 open 作为唤起源，逐帧跟上
  // 裁剪矩形，WCV 才能与 panel 动画同步收放（否则动画结束卸载时才突然消失）。
  const panelOpen = useChatStore((s) => !!s.rightPanels[sessionId]?.open);
  // 弹出窗「调试数据」按钮：store 在弹出态登记请求并展开本面板（网页不回嵌），挂载后消费开抽屉。
  const debugDrawerRequest = useChatStore((s) => s.webDebugDrawerRequests[sessionId]);
  const consumeWebDebugDrawerRequest = useChatStore((s) => s.consumeWebDebugDrawerRequest);
  const downloadDrawerRequest = useChatStore((s) => s.webDownloadDrawerRequests[sessionId]);
  const consumeWebDownloadDrawerRequest = useChatStore((s) => s.consumeWebDownloadDrawerRequest);
  // 弹出窗「一键反馈报错」：主窗面板未挂载时由 store 先登记，挂载后消费并弹复核层。
  const errorReportRequest = useChatStore((s) => s.webErrorReportRequests[sessionId]);
  const consumeWebErrorReportRequest = useChatStore((s) => s.consumeWebErrorReportRequest);
  // airspace：任何 HTML overlay / 视图 / 相交菜单登记 reason 时 view 必须隐藏
  // （附录 E/P1：WCV 恒在 HTML 之上）。判据由 airspaceStore 引用计数统一维护，
  // 本面板只消费 useAirspaceHidden()——新增浮层严禁再改这里的逐信号接线。
  const acceptBatches = useWebAcceptStore((s) => s.batches[sessionId]);

  const hasView = !!view && view.status !== 'off';
  // 弹出态（V1b）：view 迁到独立窗口，面板显示占位、布局同步暂停。
  const popped = !!view?.popped;
  // 多 tab（V1.5 §4）：rail 数据源 + 上限（超限禁用「+」）。
  const tabs = view?.tabs ?? [];
  const activeTabId = view?.activeTabId ?? '';
  const activeTabInfo = tabs.find((tab) => tab.id === activeTabId);
  const { epoch: tabEpoch, tabId: memTabId } = resolveWebTabKey(view);
  const webSignalRev = useRightPanelMemoryStore((s) => s.webSignalRev[sessionId] ?? 0);

  // 当主进程返回 off (epoch=0) 或视图组重建换代后，清退该会话旧 epoch 下全部 tab 记忆，并关掉失效的调试抽屉与报错复核层。
  useEffect(() => {
    if (!view) return;
    pruneStaleWebEpochs(sessionId, view.status === 'off' ? 0 : tabEpoch);
    if (view.status === 'off') {
      setDrawerOpenState(false);
      setErrorReviewOpenState(false);
    }
  }, [sessionId, view, tabEpoch]);

  const initWsMem = peekSessionMemory(sessionId)?.web.session;
  const initTabMem = peekWebTabMemory(sessionId, tabEpoch, memTabId);

  const [address, setAddressState] = useState(
    () => initTabMem?.dirtyUrlInput ?? view?.url ?? '',
  );
  const [addrFocused, setAddrFocused] = useState(false);
  const [addrDropOpen, setAddrDropOpen] = useState(false);
  const addrDropOpenRef = useRef(false);
  const suppressAddrDropOnFocusRef = useRef(false);
  const [pool, setPool] = useState<WebUrlPoolEntry[]>([]);
  const [chromeHistory, setChromeHistory] = useState<WebChromeHistoryEntry[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  // 一键反馈报错：复核层内补说明 + 粘贴图，确认后才发送（显隐存 Tier A web.session）。
  const [errorReviewOpen, setErrorReviewOpenState] = useState(() => initWsMem?.errorReviewOpen ?? false);
  const [errorReviewFocusNonce, setErrorReviewFocusNonce] = useState(0);
  const { menuOpen: menuShown, leaving: menuLeaving } = useMenuAnimation(menuOpen);
  useEscClose(menuOpen, () => setMenuOpen(false));
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const [narrowHintDismissed, dismissNarrowHint] = useDismissibleFlag(WEB_NARROW_HINT_DISMISSED_KEY);
  const [agentNarrowHintDismissed, dismissAgentNarrowHint] = useDismissibleFlag(WEB_AGENT_NARROW_HINT_DISMISSED_KEY);
  const [editingAnn, setEditingAnnState] = useState<string | null>(() => initWsMem?.annotationsUi.editingAnnId ?? null);
  const [editingAnnFocusNonce, setEditingAnnFocusNonce] = useState(0);
  const editingAnnInputRef = useRef<HTMLInputElement>(null);
  const [editingAnnDraft, setEditingAnnDraftState] = useState(() => initWsMem?.annotationsUi.editingAnnDraft ?? '');
  const [drawerOpen, setDrawerOpenState] = useState(() => initWsMem?.drawerOpen ?? false);
  /** 底部下载抽屉（插在占位 div 之下，页面可见性不中断）。 */
  const [downloadOpen, setDownloadOpenState] = useState(() => initWsMem?.downloadOpen ?? false);
  // 录制复核弹层（停录即弹）：步骤清单只在弹层里出现 —— 录制期间页面零占位。
  const [reviewOpen, setReviewOpenState] = useState(() => initTabMem?.recordReviewOpen ?? false);
  const [reviewFocusNonce, setReviewFocusNonce] = useState(0);
  /** 已按（会话 + 活动 tab）拉齐录制清单的键：镜像残留他 tab 步骤时不得抢先弹层。 */
  const [recSyncKey, setRecSyncKey] = useState('');
  /** 手动重试录制快照的 nonce（快照失败/换源在途时，徽标点击不该像没反应）。 */
  const [recSyncNonce, setRecSyncNonce] = useState(0);
  /** 批注按钮在录制中点下 → 主进程会先隐式停录：本次停录不弹复核层。 */
  const suppressNextReview = useRef(false);
  /** 用户手动收起复核弹层后不再自动弹（持久按 startedAt 存入 tabMem.reviewDismissedStartedAt）。 */
  const reviewDismissed = useRef(false);
  // 页内查找（Ctrl+F 白名单）：输入即查，Esc/关闭按钮清空高亮；按 (epoch, tabId) 保活。
  const [findOpen, setFindOpenState] = useState(() => initTabMem?.findOpen ?? false);
  const [findText, setFindTextState] = useState(() => initTabMem?.findText ?? '');
  const findRef = useRef<HTMLInputElement>(null);
  const addrRef = useRef<HTMLInputElement>(null);
  const tabStripRef = useRef<HTMLDivElement>(null);
  const bookmarkStripRef = useRef<HTMLDivElement>(null);
  const acceptListRef = useRef<HTMLDivElement>(null);
  const annListRef = useRef<HTMLDivElement>(null);
  const addrBlurTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clearAddrBlurTimer = useCallback(() => {
    clearTimeout(addrBlurTimerRef.current);
    addrBlurTimerRef.current = undefined;
  }, []);
  useEffect(() => clearAddrBlurTimer, [clearAddrBlurTimer]);
  const setAddrDropdownOpen = useCallback((open: boolean): void => {
    addrDropOpenRef.current = open;
    setAddrDropOpen(open);
  }, []);
  /** 仅聚焦地址栏、不主动弹出联想下拉（新建页签 / Ctrl+L 对齐 Chrome 交互；再次鼠标点击才展开）。 */
  const focusAddressWithoutDropdown = useCallback((): void => {
    const input = addrRef.current;
    if (!input) return;
    clearAddrBlurTimer();
    setAddrDropdownOpen(false);
    if (document.activeElement === input) {
      suppressAddrDropOnFocusRef.current = false;
      setAddrFocused(true);
      return;
    }
    suppressAddrDropOnFocusRef.current = true;
    input.focus();
    if (document.activeElement !== input) suppressAddrDropOnFocusRef.current = false;
  }, [clearAddrBlurTimer, setAddrDropdownOpen]);
  /** 地址栏下拉面板（absolute 定位，非 fixed portal）：airspace 相交判据用。 */
  const addrDropRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  const recSteps = useChatStore((s) => s.webRecordings[sessionId]) ?? [];
  const recStartedAt = recSteps[0]?.createdAt ?? (recSteps.length > 0 ? 1 : null);

  // 会话级 setter（同步写 Tier A web.session）
  const setDrawerOpen = useCallback((updater: boolean | ((v: boolean) => boolean)): void => {
    setDrawerOpenState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      const m = ensureSessionMemory(sessionId);
      if (m) m.web.session.drawerOpen = next;
      return next;
    });
  }, [sessionId]);

  const setDownloadOpen = useCallback((updater: boolean | ((v: boolean) => boolean)): void => {
    setDownloadOpenState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      const m = ensureSessionMemory(sessionId);
      if (m) m.web.session.downloadOpen = next;
      return next;
    });
  }, [sessionId]);

  const setErrorReviewOpen = useCallback((next: boolean): void => {
    setErrorReviewOpenState(next);
    const m = ensureSessionMemory(sessionId);
    if (m) m.web.session.errorReviewOpen = next;
  }, [sessionId]);

  const setEditingAnn = useCallback((next: string | null): void => {
    setEditingAnnState(next);
    const m = ensureSessionMemory(sessionId);
    if (m) m.web.session.annotationsUi.editingAnnId = next;
  }, [sessionId]);

  const setEditingAnnDraft = useCallback((next: string): void => {
    setEditingAnnDraftState(next);
    const m = ensureSessionMemory(sessionId);
    if (m) m.web.session.annotationsUi.editingAnnDraft = next;
  }, [sessionId]);

  const setReviewOpen = useCallback((next: boolean): void => {
    setReviewOpenState(next);
    const tm = getOrCreateWebTabMemory(sessionId, tabEpoch, memTabId);
    if (tm) tm.recordReviewOpen = next;
  }, [sessionId, tabEpoch, memTabId]);

  const setFindOpen = useCallback((next: boolean): void => {
    setFindOpenState(next);
    const tm = getOrCreateWebTabMemory(sessionId, tabEpoch, memTabId);
    if (tm) tm.findOpen = next;
  }, [sessionId, tabEpoch, memTabId]);

  const setFindText = useCallback((next: string): void => {
    setFindTextState(next);
    const tm = getOrCreateWebTabMemory(sessionId, tabEpoch, memTabId);
    if (tm) tm.findText = next;
  }, [sessionId, tabEpoch, memTabId]);

  const setAddress = useCallback((next: string, dirty = true): void => {
    setAddressState(next);
    if (dirty) {
      const tm = getOrCreateWebTabMemory(sessionId, tabEpoch, memTabId);
      if (tm) tm.dirtyUrlInput = next;
    }
  }, [sessionId, tabEpoch, memTabId]);

  // 切会话时从 Tier A web.session 还原抽屉与批注内联编辑状态
  const mountedWebSessionRef = useRef(sessionId);
  useEffect(() => {
    if (mountedWebSessionRef.current === sessionId) return;
    mountedWebSessionRef.current = sessionId;
    clearAddrBlurTimer();
    suppressAddrDropOnFocusRef.current = false;
    setAddrFocused(false);
    setAddrDropdownOpen(false);
    const ws = peekSessionMemory(sessionId)?.web.session;
    setDrawerOpenState(ws?.drawerOpen ?? false);
    setDownloadOpenState(ws?.downloadOpen ?? false);
    setErrorReviewOpenState(ws?.errorReviewOpen ?? false);
    setErrorReviewFocusNonce(0);
    setEditingAnnState(ws?.annotationsUi.editingAnnId ?? null);
    setEditingAnnFocusNonce(0);
    setEditingAnnDraftState(ws?.annotationsUi.editingAnnDraft ?? '');
  }, [sessionId]);

  // 切 (epoch, tabId) 时还原查找栏、复核弹窗与脏地址栏输入
  const mountedWebTabKeyRef = useRef(`${sessionId}\0${tabEpoch}\0${memTabId}`);
  useEffect(() => {
    const nextKey = `${sessionId}\0${tabEpoch}\0${memTabId}`;
    if (mountedWebTabKeyRef.current === nextKey) return;
    mountedWebTabKeyRef.current = nextKey;
    const tm = peekWebTabMemory(sessionId, tabEpoch, memTabId);
    setFindOpenState(tm?.findOpen ?? false);
    setFindTextState(tm?.findText ?? '');
    setReviewOpenState(tm?.recordReviewOpen ?? false);
    setReviewFocusNonce(0);
    reviewDismissed.current = tm?.reviewDismissedStartedAt !== null && tm?.reviewDismissedStartedAt !== undefined;
    if (tm?.dirtyUrlInput !== null && tm?.dirtyUrlInput !== undefined) {
      setAddressState(tm.dirtyUrlInput);
    }
  }, [sessionId, tabEpoch, memTabId]);

  useEffect(() => {
    if (!editingAnn || editingAnnFocusNonce <= 0) return;
    editingAnnInputRef.current?.focus();
  }, [editingAnn, editingAnnFocusNonce]);

  // 镜像是否已按（会话 + 活动 tab）同权威快照对齐：未对齐一律不弹层、不渲染清单
  // （换源窗口里的删/排序/交付会打到活动 tab，而文本还是上一个 tab 的 —— 必须闸住）。
  const recSynced = recSyncKey === `${sessionId}|${activeTabId}`;
  /** 复核层是否真的可见：渲染门与 airspace 隐藏必须同源 —— 否则 unsynced 那一拍
   *  只剩「页面被藏起来、弹层还没渲染」的空白面板。 */
  const reviewVisible = !popped && reviewOpen && recSynced && recSteps.length > 0;
  const windowOverlayOpen = useChatStore(selectWindowOverlayOpen);
  const tabLimit = useChatStore((s) => s.settings?.browser.tabLimit) ?? view?.tabLimit ?? WEB_TAB_LIMIT_DEFAULT;
  // 抽屉关闭时也把 preserve-log 偏好同步给主进程（主帧导航按它决定是否清缓冲）。
  // 弹出态下由独立窗口接管调试观察租约与 preserve-log 偏好，主窗不得覆写（antigravity P2-4）。
  useEffect(() => {
    if (drawerOpen || !hasView || popped) return;
    const keep = readUiPreference('webDebugPreserve');
    void window.cyberslots.webDebugWatch(sessionId, false, keep).catch(() => undefined);
  }, [sessionId, hasView, popped, drawerOpen, activeTabId]);
  // console + 网络错误合计（任一 > 0 即可一键反馈给 agent）。
  const errTotal = (view?.consoleErrorCount ?? 0) + (view?.netErrorCount ?? 0);
  // 切会话/面板重挂/切 tab/录制态翻转时用主进程权威快照拉齐录制清单（recordSnapshotGen 防旧响应串台）。
  // 弹出态由 PopupWorkbench 独自拉取并弹出复核槽，主窗停止自动拉取防双窗同时弹层与误清。
  useEffect(() => {
    if (!hasView || popped) return;
    let alive = true;
    const targetSession = sessionId;
    const coord = getWebTabCoord(targetSession, tabEpoch, memTabId);
    const snapGen = coord ? ++coord.recordSnapshotGen : 0;
    setRecSyncKey('');
    void (activeTabId
      ? window.cyberslots.webRecordSnapshot(targetSession, activeTabId)
      : window.cyberslots.webRecordSnapshot(targetSession)
    )
      .then((snap) => {
        if (isSessionMemoryDeleted(targetSession)) return;
        if (coord && coord.recordSnapshotGen !== snapGen) return;
        if (!alive) return;
        useChatStore.getState().setWebRecording(targetSession, snap?.steps ?? []);
        setRecSyncKey(`${targetSession}|${activeTabId}`);
      })
      .catch(() => {
        if (!alive) return;
        setReviewOpen(false);
        setRecSyncKey('');
      });
    return () => { alive = false; };
  }, [sessionId, hasView, popped, activeTabId, tabEpoch, memTabId, view?.recording?.active, recSyncNonce, setReviewOpen]);
  // 切会话 / 面板挂载时用主进程权威批注清单拉齐（annotationsSnapshotGen 防乱序覆盖）。
  useEffect(() => {
    if (!hasView || typeof window.cyberslots?.webAnnotationsSnapshot !== 'function') return;
    let alive = true;
    const targetSession = sessionId;
    const coord = ensureSessionCoordination(targetSession);
    const annGen = coord ? ++coord.webSession.annotationsSnapshotGen : 0;
    void window.cyberslots
      .webAnnotationsSnapshot(targetSession)
      .then((items) => {
        if (isSessionMemoryDeleted(targetSession)) return;
        if (coord && coord.webSession.annotationsSnapshotGen !== annGen) return;
        if (alive && Array.isArray(items)) syncWebAnnotations(targetSession, items);
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [sessionId, hasView, syncWebAnnotations]);
  // 崩溃/卡死/加载错误/证书错误 → HTML 占位顶替（此时 view 已归零隐藏）。
  const blocking = !!view && (
    view.status === 'crashed' || view.status === 'unresponsive' ||
    view.status === 'error'
  );
  /** 地址栏下拉分组：本会话历史 → 同工程其他会话 → Chrome 导入建议（与本地 URL 去重）。 */
  const groupedPool = useMemo(() => {
    const current = pool.filter((e) => e.sessionId === sessionId);
    const others = pool.filter((e) => e.sessionId !== sessionId);
    const seen = new Set(pool.map((e) => e.url));
    const chrome = chromeHistory.filter((e) => !seen.has(e.url)).slice(0, 8);
    const native = [...current, ...others].slice(0, 12);
    return {
      total: [
        ...native.map((e) => ({ key: `native-${e.url}`, url: e.url, title: e.url, kind: 'native' as const })),
        ...chrome.map((e) => ({ key: `chrome-${e.url}`, url: e.url, title: e.title || e.url, kind: 'chrome' as const })),
      ],
      otherStart: current.length,
      chromeStart: native.length,
    };
  }, [pool, chromeHistory, sessionId]);

  // 复核/报错复核层是面板内部的整页覆盖层（absolute inset-0），由父级统一登记
  // 一条 overlay reason；它们不是全局浮层，不渲染「网页已隐藏」提示。
  const errorReviewVisible = !popped && view?.status !== 'off' && errorReviewOpen;
  useAirspaceLayer(reviewVisible || errorReviewVisible, 'overlay', 'web.review');
  const airspaceHidden = useAirspaceHidden();
  const airspaceHintVisible = useAirspaceStore((s) => {
    for (const reason of s.reasons.values()) {
      if (reason.kind !== 'view' && reason.source !== 'web.review') return true;
    }
    return false;
  });

  const hidden = airspaceHidden || blocking;
  const { freezeSrc, capturing: freezeCapturing, hideBounds } = useWebFreezeFrame({
    sessionId,
    hasView,
    popped,
    hidden,
    blocking,
    resetKey: `${sessionId}\0${tabEpoch}\0${activeTabId}`,
  });
  const roundedWidth = Math.round(width);
  const isAgentTab = activeTabInfo?.owner === 'agent';
  const showAgentNarrowHint =
    hasView && !popped && !blocking && isAgentTab && roundedWidth < WEB_AGENT_WIDE_VIEWPORT_PX && !agentNarrowHintDismissed;
  const showUserNarrowHint =
    hasView && !popped && !blocking && !isAgentTab && !!view?.narrowViewport && view.viewportPreset !== 'iphone14' && !narrowHintDismissed;

  // 地址栏下拉是面板内 absolute 面板（非 fixed portal）：只有它真实伸进 dock
  // 原生 view 区域时才登记 popover reason；短历史列表够不到时不隐藏网页。
  // 弹出态地址栏不渲染（导航改在独立窗口的 Omnibox 里做），下拉随之不激活。
  useAirspaceIntersection(
    addrDropRef,
    !popped && addrDropOpen && groupedPool.total.length > 0,
    'popover',
    'web.addressDropdown',
  );

  // ---------- 布局同步通道 ----------
  useEffect(() => {
    const el = boxRef.current;
    rlog.debug('web.panel', 'bounds effect', { sessionId, hasEl: !!el, hasView, hidden, airspaceHidden, blocking });
    if (!hasView || popped) return;
    if (hidden) {
      // blocking（崩溃/卡死/加载错误）直接归零；airspace 临时隐藏先抓瞬时冻帧再归零。
      hideBounds(blocking);
      return;
    }
    if (!el) return;
    let raf = 0;
    let lastKey = '';
    let calm = 0;
    // 逐帧 diff 上报：ResizeObserver 只接得住尺寸变化，纯位移（侧栏 300ms 滑动、
    // 窗口 resize 时面板平移）接不住。唤起后逐帧比对 rect，变了就报并继续跟；
    // 连续 24 帧无变化视为收敛即停，等下次唤起（RO / window resize / effect 重跑）。
    const frame = (): void => {
      raf = 0;
      // 可见矩形而非布局矩形：被 DockReveal/主区 overflow-clip 裁掉的部分不算。
      const r = visibleRectOf(el);
      // 左缘内缩 4px：dock 左缘的 col-resize 把手（w-1）恒在原生 view 之下（airspace），
      // 让出这条细缝后「网页」tab 激活时把手全高可拖；view 背景透明，细缝不可见。
      const rect = { x: r.x + 4, y: r.y, width: Math.max(0, r.width - 4), height: r.height };
      const k = `${rect.x}|${rect.y}|${rect.width}|${rect.height}`;
      if (k !== lastKey) {
        lastKey = k;
        calm = 0;
        rlog.debug('web.panel', 'report bounds', { sessionId, x: rect.x, y: rect.y, w: rect.width, h: rect.height });
        void window.cyberslots.webSetBounds(sessionId, rect).catch(() => undefined);
        raf = requestAnimationFrame(frame);
      } else if (calm < 24) {
        calm += 1;
        raf = requestAnimationFrame(frame);
      }
    };
    const wake = (): void => { if (!raf) { calm = 0; raf = requestAnimationFrame(frame); } };
    const ro = new ResizeObserver(wake);
    ro.observe(el);
    const parent = el.parentElement;
    let mo: MutationObserver | null = null;
    if (parent && typeof MutationObserver === 'function') {
      mo = new MutationObserver(wake);
      mo.observe(parent, { childList: true });
    }
    window.addEventListener('resize', wake);
    wake();
    return () => {
      ro.disconnect();
      mo?.disconnect();
      window.removeEventListener('resize', wake);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [sessionId, hasView, hidden, blocking, hideBounds, popped, sidebarCollapsed, sidebarWidth, panelOpen]);

  // 卸载/切走：确保 view 归零（单可见不变量由主进程兜底，这里主动报 null 更干净）。
  useEffect(() => () => {
    void window.cyberslots.webSetBounds(sessionId, null).catch(() => undefined);
  }, [sessionId]);

  // 弹出窗「调试数据」：store 已在弹出态登记请求并展开本面板（网页不回嵌）；重挂后消费并开抽屉。
  useEffect(() => {
    if (debugDrawerRequest === undefined) return;
    consumeWebDebugDrawerRequest(sessionId);
    setDrawerOpen(true);
  }, [debugDrawerRequest, sessionId, consumeWebDebugDrawerRequest]);

  // 弹出窗「下载」：同款请求通道（抽屉只住主窗面板）。
  useEffect(() => {
    if (downloadDrawerRequest === undefined) return;
    consumeWebDownloadDrawerRequest(sessionId);
    setDownloadOpen(true);
  }, [downloadDrawerRequest, sessionId, consumeWebDownloadDrawerRequest]);

  // 弹出窗「一键反馈报错」：消费请求后弹复核层（不直接发送，留给用户补说明/贴图）。
  useEffect(() => {
    if (errorReportRequest === undefined) return;
    consumeWebErrorReportRequest(sessionId);
    setErrorReviewOpen(true);
    setErrorReviewFocusNonce((n) => n + 1);
  }, [errorReportRequest, sessionId, consumeWebErrorReportRequest, setErrorReviewOpen]);

  // 在途下载但本地清单为空（面板挂载晚于 started 事件）→ 拉一次快照，工具条进度条才有数据源。
  const downloadActive = view?.downloadActive ?? 0;
  const downloadUnread = view?.downloadUnread ?? 0;
  const downloadList = useChatStore((s) => s.webDownloads[sessionId]);
  const webDownloadSnapshotSync = useChatStore((s) => s.setWebDownloads);
  /** 工具条进度条取在途条目的最大进度；总长未知给一段定宽（不确定态），清单未拉到时为 0。 */
  const downloadPercent = useMemo(() => {
    let best = 0;
    for (const d of downloadList ?? []) {
      if (d.state !== 'progressing' && d.state !== 'paused') continue;
      best = Math.max(best, d.totalBytes > 0 ? Math.round((d.receivedBytes / d.totalBytes) * 100) : 40);
    }
    return Math.max(0, Math.min(100, best));
  }, [downloadList]);
  useEffect(() => {
    if (downloadActive <= 0 || (downloadList?.length ?? 0) > 0) return;
    const coord = ensureSessionCoordination(sessionId);
    const dlGen = coord ? ++coord.webSession.downloadSnapshotGen : 0;
    void window.cyberslots
      .webDownloadSnapshot(sessionId)
      .then((list) => {
        if (isSessionMemoryDeleted(sessionId)) return;
        if (coord && coord.webSession.downloadSnapshotGen !== dlGen) return;
        webDownloadSnapshotSync(sessionId, list);
      })
      .catch(() => undefined);
  }, [downloadActive, downloadList?.length, sessionId, webDownloadSnapshotSync]);

  // 统一 Tab 级 FIFO 写通道：分配 latestWriteGen → 串行 invoke → 校验 ACK (epoch/ok) → 推进 settledWriteGen 唤醒订阅。
  const runWebTabWrite = useCallback(
    <T,>(
      opEpoch: number,
      opTabId: string,
      invoke: () => Promise<T>,
      onConfirmed?: (res: T, isLatest: boolean) => void,
      onSettled?: (res: T, isLatest: boolean) => void,
    ): void => {
      const canTrack = opEpoch > 0 && Boolean(opTabId);
      const wg = canTrack ? allocateWebWriteGen(sessionId, opEpoch, opTabId) : 0;
      const fifoKey = canTrack ? `${sessionId}\0${opEpoch}\0${opTabId}` : sessionId;
      void webWriteFifo
        .enqueue(fifoKey, () => Promise.resolve(invoke()))
        .then((res) => {
          if (isSessionMemoryDeleted(sessionId)) return;
          const ackOk =
            res === undefined ||
            res === null ||
            typeof res !== 'object' ||
            !('ok' in res) ||
            (res as { ok?: boolean }).ok !== false;
          const ackEpoch =
            res && typeof res === 'object' && 'epoch' in res && typeof (res as { epoch?: unknown }).epoch === 'number'
              ? (res as { epoch: number }).epoch
              : undefined;
          if (ackEpoch !== undefined && opEpoch > 0 && ackEpoch !== opEpoch) {
            if (wg > 0) recordSettledWebWriteGen(sessionId, opEpoch, opTabId, wg);
            notifyWebSignalChanged(sessionId);
            return;
          }
          const isLatest = wg > 0 ? recordSettledWebWriteGen(sessionId, opEpoch, opTabId, wg) : true;
          notifyWebSignalChanged(sessionId);
          if (ackOk) onConfirmed?.(res, isLatest);
          onSettled?.(res, isLatest);
        })
        .catch(() => {
          if (isSessionMemoryDeleted(sessionId)) return;
          if (wg > 0) recordSettledWebWriteGen(sessionId, opEpoch, opTabId, wg);
          notifyWebSignalChanged(sessionId);
        });
    },
    [sessionId],
  );

  // ---------- 地址栏与书签 ----------
  const openUrl = useCallback((raw: string): void => {
    const url = raw.trim();
    if (!url) return;
    clearAddrBlurTimer();
    setAddrFocused(false);
    setAddrDropdownOpen(false);
    addrRef.current?.blur();
    const tm = peekWebTabMemory(sessionId, tabEpoch, memTabId);
    if (tm) tm.dirtyUrlInput = null;
    // 地址栏是唯一的「手动输入」通道：webNavigate 允许裸本地路径，并在组不存在时就地建组
    // （不再分流到程序化 webOpen —— 那条通道保持严格 URL 归一化）。
    runWebTabWrite(tabEpoch, memTabId, () => window.cyberslots.webNavigate(sessionId, url));
  }, [sessionId, tabEpoch, memTabId, clearAddrBlurTimer, setAddrDropdownOpen, runWebTabWrite]);

  const reloadCtl = useWebReloadControl({
    sessionId,
    loading: view?.status === 'loading',
    listenShortcut: !popped,
    onReload: (hard) => runWebTabWrite(tabEpoch, memTabId, () => window.cyberslots.webReload(sessionId, hard)),
  });

  const openNewTab = useCallback((url: string): void => {
    if (!hasView) {
      openUrl(url);
      return;
    }
    runWebTabWrite(
      tabEpoch,
      memTabId,
      () => window.cyberslots.webTabNew(sessionId, url),
      undefined,
      (res) => {
        const r = res as WebTabOpenResult | undefined;
        if (r && !r.ok && r.reason === 'tab-limit') {
          showToast({ message: t('webTabLimitToast', { n: r.limit ?? tabLimit }), kind: 'warn' });
        }
      },
    );
  }, [hasView, openUrl, runWebTabWrite, tabEpoch, memTabId, sessionId, tabLimit, t]);

  const bm = useWebBookmarks({
    sessionId,
    hasView,
    popped,
    pageUrl: view?.url ?? '',
    pageTitle: view?.title ?? '',
    onOpenUrl: openUrl,
    onOpenNewTab: openNewTab,
  });

  // ---------- view 内白名单快捷键（主进程镜像转发） ----------
  // 挂载瞬间的存量事件不回放（切走再切回 tab 会重演上一条）。
  const seenShortcut = useRef<number>(webShortcut?.nonce ?? -1);
  useEffect(() => {
    if (!webShortcut || webShortcut.sessionId !== sessionId) return;
    if (webShortcut.nonce === seenShortcut.current) return;
    seenShortcut.current = webShortcut.nonce;
    // 弹出态面板不渲染地址栏（addrRef 为 null，focus 静默 no-op）：
    // Ctrl+L 由独立窗口自己的 Omnibox 承接，主窗面板不做第二次入口。
    const dockHandlers: Partial<Record<typeof webShortcut.key, () => void>> = {
      debugdrawer: () => setDrawerOpen((v) => !v),
      downloaddrawer: () => setDownloadOpen((v) => !v),
      find: () => {
        setFindOpen(true);
        setTimeout(() => findRef.current?.focus(), 0);
      },
      'record-review': () => {
        setReviewOpen(true);
        setReviewFocusNonce((n) => n + 1);
      },
      weberrorreport: () => {
        setErrorReviewOpen(true);
        setErrorReviewFocusNonce((n) => n + 1);
      },
    };
    const commonHandlers: Partial<Record<typeof webShortcut.key, () => void>> = {
      addressbar: focusAddressWithoutDropdown,
      settings: () => useChatStore.getState().openSettings(),
      'bookmark-add': () => {
        void bm.handleStarClick();
      },
      'bookmark-bar-toggle': () => bm.toggleShowBookmarks(),
      'bookmark-manager': () => bm.openManager(),
    };
    const handler = (!popped ? dockHandlers[webShortcut.key] : undefined) ?? commonHandlers[webShortcut.key];
    handler?.();
  }, [webShortcut, sessionId, bm.handleStarClick, bm.toggleShowBookmarks, bm.openManager]);

  const loadPool = useCallback((): void => {
    if (!meta.cwd) return;
    void window.cyberslots.webUrlPool(meta.cwd).then(setPool).catch(() => undefined);
  }, [meta.cwd]);

  const loadChromeHistory = useCallback((): void => {
    void window.cyberslots.webChromeHistory().then(setChromeHistory).catch(() => undefined);
  }, []);

  const openAddrDropdown = useCallback((): void => {
    if (addrDropOpenRef.current) return;
    setAddrDropdownOpen(true);
    loadPool();
    loadChromeHistory();
  }, [setAddrDropdownOpen, loadPool, loadChromeHistory]);

  useEffect(() => {
    if (!popped) return;
    clearAddrBlurTimer();
    suppressAddrDropOnFocusRef.current = false;
    setAddrFocused(false);
    setAddrDropdownOpen(false);
  }, [popped, clearAddrBlurTimer, setAddrDropdownOpen]);

  useEffect(() => {
    loadChromeHistory();
    bm.loadBookmarks();
  }, [loadChromeHistory, bm.loadBookmarks]);

  // 设置页里完成 Chrome 导入后回面板时刷新书签/建议（面板在浮层下保持挂载）。
  // 以 airspace 总隐藏态为回归信号：任一浮层/视图关闭后刷新一次，多刷无副作用。
  useEffect(() => {
    if (!airspaceHidden) {
      loadChromeHistory();
      bm.loadBookmarks();
    }
  }, [airspaceHidden, loadChromeHistory, bm.loadBookmarks]);

  /** 地址栏历史 URL 悬浮删除：按来源调对应通道，主进程落盘后回填。 */
  const removePoolUrl = useCallback((url: string, kind: 'native' | 'chrome'): void => {
    if (kind === 'native') {
      if (!meta.cwd) return;
      void window.cyberslots
        .webUrlRemove(meta.cwd, url)
        .then(setPool)
        .catch(() => undefined);
    } else {
      void window.cyberslots
        .webChromeHistoryRemove(url)
        .then(setChromeHistory)
        .catch(() => undefined);
    }
  }, [meta.cwd]);

  // 无 view 时的空态也拉一次 URL 池（dev server 链接一键打开）。
  useEffect(() => { if (!hasView) loadPool(); }, [hasView, loadPool]);

  // 弹出/回嵌。调试模式（最大化网页区）下点弹出 = 先退出调试模式：侧栏展开、
  // 对话区与面板宽度复原；缩回时网页只占当时面板的宽度（popIn 不动 dockFocus）。
  const onPopToggle = useCallback((): void => {
    if (!popped && dockFocus) toggleDockFocus(sessionId);
    void window.cyberslots
      .webPopToggle(sessionId, [meta.title, meta.cwd].filter(Boolean).join(' · '))
      .catch(() => undefined);
  }, [popped, dockFocus, toggleDockFocus, sessionId, meta.title, meta.cwd]);

  // 地址栏跟随活动 tab 的页面导航（非编辑且无未提交 dirtyUrlInput、且当前 tab 无未结算写操作时回写）。
  const addressTabIdRef = useRef(`${sessionId}\0${tabEpoch}\0${memTabId}`);
  useEffect(() => {
    const k = `${sessionId}\0${tabEpoch}\0${memTabId}`;
    const tabChanged = addressTabIdRef.current !== k;
    addressTabIdRef.current = k;
    const dirty = peekWebTabMemory(sessionId, tabEpoch, memTabId)?.dirtyUrlInput;
    if (dirty !== null && dirty !== undefined) {
      if (tabChanged) setAddressState(dirty);
      return;
    }
    if (!tabChanged && !isWebWriteSettled(sessionId, tabEpoch, memTabId)) {
      return;
    }
    if (tabChanged || !addrFocused) setAddressState(view?.url ?? '');
  }, [view?.url, sessionId, tabEpoch, memTabId, addrFocused, webSignalRev]);

  const annotating = view?.annotating ?? false;
  // 刚点击工具栏「批注」按钮或切回主窗控件时，键盘焦点仍在主窗而非 WebContentsView；
  // 此时由主窗按栈序接管 Esc 退出批注，避开弹出态 / 折叠态 / 遮罩 / 页内编辑控件。
  useEscClose(
    annotating
      && hasView
      && panelOpen
      && !popped
      && !airspaceHidden
      && !menuOpen
      && !errorReviewOpen
      && !reviewVisible
      && !findOpen
      && !addrFocused
      && !editingAnn,
    () => { void window.cyberslots.webAnnotate(sessionId, false); },
  );
  const recState = view?.recording;
  const recording = recState?.active ?? false;
  const wasRecordingRef = useRef(recording);
  // 停录且有步骤 → 弹复核；录制中恒关（页面零占位），交付/丢弃清空后自动关闭。
  // 手动收起后按 reviewDismissedStartedAt 记住，切会话/重挂回来不再追弹。
  useEffect(() => {
    if (popped) {
      wasRecordingRef.current = recording;
      setReviewOpen(false);
      return;
    }
    const wasRecording = wasRecordingRef.current;
    wasRecordingRef.current = recording;
    const tm = peekWebTabMemory(sessionId, tabEpoch, memTabId);
    if (recording) {
      reviewDismissed.current = false;
      if (tm) {
        tm.reviewDismissedStartedAt = null;
        tm.recordingReview = null;
      }
      bumpWebTabPasteEpoch(sessionId, tabEpoch, memTabId);
      setReviewOpen(false);
      return;
    }
    if (annotating || suppressNextReview.current || (wasRecording && recState?.stopReason === 'other')) {
      suppressNextReview.current = false;
      reviewDismissed.current = true;
      if (tm) tm.reviewDismissedStartedAt = recStartedAt ?? 1;
      setReviewOpen(false);
      return;
    }
    const alreadyDismissed =
      reviewDismissed.current ||
      (recStartedAt !== null && tm?.reviewDismissedStartedAt === recStartedAt);
    if (recSteps.length > 0 && recSynced && !alreadyDismissed) {
      setReviewOpen(true);
      if (wasRecording) setReviewFocusNonce((n) => n + 1);
    } else if (recSteps.length === 0) {
      setReviewOpen(false);
    }
  }, [popped, recording, recState?.stopReason, annotating, recSteps.length, recSynced, sessionId, tabEpoch, memTabId, recStartedAt, setReviewOpen]);

  // strip / list 滚动位置恢复（Tier A web.session）
  const wsForScroll = peekSessionMemory(sessionId)?.web.session;
  const tabStripScroll = useScrollPositionRestore({
    enabled: hasView && !popped,
    restoreKey: `${sessionId}\0tabStrip`,
    scrollRef: tabStripRef,
    savedPosition: wsForScroll ? { left: wsForScroll.tabStripScrollLeft } : null,
    defaultPosition: { left: 0 },
    onSave: (pos) => {
      const m = ensureSessionMemory(sessionId);
      if (m) m.web.session.tabStripScrollLeft = pos.left;
    },
  });
  useHorizontalWheelScroll(tabStripRef, hasView && !popped);
  const tabStripPreempt = tabStripScroll.preempt;
  const prevTabStripActiveRef = useRef({ sessionId, activeTabId });
  useEffect(() => {
    const prev = prevTabStripActiveRef.current;
    prevTabStripActiveRef.current = { sessionId, activeTabId };
    if (prev.sessionId !== sessionId || prev.activeTabId === activeTabId) return;
    const strip = tabStripRef.current;
    if (revealHorizontalChild(strip, strip?.querySelector<HTMLElement>('[data-web-tab-active="true"]') ?? null, 2)) {
      tabStripPreempt();
    }
  }, [sessionId, activeTabId, tabStripPreempt]);
  const bookmarkStripScroll = useScrollPositionRestore({
    enabled: bm.showBookmarks && (hasView || bm.bookmarks.length > 0 || bm.folders.length > 0),
    restoreKey: `${sessionId}\0bmStrip`,
    scrollRef: bookmarkStripRef,
    savedPosition: wsForScroll ? { left: wsForScroll.bookmarkStripScrollLeft } : null,
    defaultPosition: { left: 0 },
    onSave: (pos) => {
      const m = ensureSessionMemory(sessionId);
      if (m) m.web.session.bookmarkStripScrollLeft = pos.left;
    },
  });
  const acceptListScroll = useScrollPositionRestore({
    enabled: acceptBatches ? acceptBatches.some((b) => b.pending) : false,
    restoreKey: `${sessionId}\0acceptList`,
    scrollRef: acceptListRef,
    savedPosition: wsForScroll ? { top: wsForScroll.acceptanceUi.scrollTop } : null,
    defaultPosition: { top: 0 },
    onSave: (pos) => {
      const m = ensureSessionMemory(sessionId);
      if (m) m.web.session.acceptanceUi.scrollTop = pos.top;
    },
  });
  const annListScroll = useScrollPositionRestore({
    enabled: anns.length > 0 && !recording && !reviewOpen,
    restoreKey: `${sessionId}\0annList`,
    scrollRef: annListRef,
    savedPosition: wsForScroll ? { top: wsForScroll.annotationsUi.listScrollTop } : null,
    defaultPosition: { top: 0 },
    onSave: (pos) => {
      const m = ensureSessionMemory(sessionId);
      if (m) m.web.session.annotationsUi.listScrollTop = pos.top;
    },
  });
  const canAnnotate = !!view?.annotateSupported && !meta.raceId;
  // §7.5 OAuth 回退：部分登录服务会拒绝 Electron UA。命中已知登录域时给外部打开入口。
  const oauthFallback = !!view && !popped && /accounts\.google\.com|github\.com\/login|login\.microsoftonline\.com|appleid\.apple\.com/i.test(view.url ?? '');
  // 待验收批次（§5.6：归因回合台账有改动的批次；pending=false 的待锚定/在途批次不展示）。
  const pendingBatches = (acceptBatches ?? []).filter((b) => b.pending);
  const acceptVisible = pendingBatches.length > 0;
  const acceptMaxStyle = useSlotMaxHeightStyle(acceptListRef, { tier: 2, maxCapPx: 176, active: acceptVisible });
  const annVisible = anns.length > 0 && !recording && !reviewOpen;
  const annMaxStyle = useSlotMaxHeightStyle(annListRef, { tier: 2, maxCapPx: 176, active: annVisible });
  const removeAcceptBatch = useWebAcceptStore((s) => s.removeBatch);
  const openAcceptCompare = useWebAcceptStore((s) => s.openCompare);
  const widthTransition = dockWidthTransitionClass(resizing);

  return (
    // 不加 shrink-0：dockFocus/侧栏展开会让 DockReveal 轨道变窄，这里必须实际收缩；
    // 若保持固定宽度被 overflow-clip 裁掉左缘，boxRef.getBoundingClientRect() 仍是
    // 未裁剪宽，主进程会把原生 WCV 摆到对话区上方（网页/panel 看似 z-index 不同）。
    <aside
      onKeyDown={bm.handlePanelKeyDown}
      className={`panel-in relative flex min-h-0 min-w-0 flex-col bg-bg-panel${widthTransition ? ` ${widthTransition}` : ''}`}
      style={{ width }}
    >
      {/* 苹果风一体化顶栏（去层层硬横线，统一胶囊底槽与卡片层级） */}
      <header className="flex shrink-0 flex-col border-b border-line/50 bg-bg-panel/95">
        {/* tab 条（Safari 浮起卡片式标签页；弹出态不显示；标签溢出时条带内横向滚动，"+" 固定最右不顶出视野） */}
        {hasView && !popped && (
          <div className="flex min-w-0 shrink-0 items-start pl-1.5 pr-2">
            <div
              ref={tabStripRef}
              data-web-tab-strip
              onScroll={() => tabStripScroll.onScroll()}
              className="flex min-w-0 items-center gap-1 overflow-x-auto px-0.5 pt-1.5 pb-1"
            >
              {tabs.map((tab) => {
                const active = tab.id === activeTabId;
                return (
                  <div
                    key={tab.id}
                    data-web-tab-active={active ? 'true' : undefined}
                    className={`group/tab relative flex max-w-44 min-w-0 shrink-0 items-center gap-1 rounded-lg py-1 pl-2.5 pr-1 text-[11.5px] transition-all duration-150 ${
                    active
                      ? 'bg-bg text-ink font-semibold shadow-[0_1px_3px_rgba(0,0,0,0.08),0_0_0_1px_rgba(0,0,0,0.06),inset_0_1px_0_rgba(255,255,255,0.85)] dark:shadow-[0_1px_4px_rgba(0,0,0,0.45),0_0_0_1px_rgba(255,255,255,0.08),inset_0_1px_0_rgba(255,255,255,0.07)]'
                      : 'text-ink-soft hover:bg-bg/50 hover:text-ink'
                  } ${tab.frozen ? 'opacity-55' : ''}`}
                >
                  <Tip
                    content={`${tab.title || tab.url || t('webTabUntitled')}${tab.owner === 'agent' ? ` (${t('webTabAgent')})` : ''}`}
                    side="bottom"
                  >
                    <button
                      className="flex min-w-0 items-center gap-1.5"
                      onClick={() => runWebTabWrite(tabEpoch, tab.id, () => window.cyberslots.webTabActivate(sessionId, tab.id))}
                    >
                      {tab.frozen && <Snowflake size={11} className="shrink-0 text-ink-faint" />}
                      {tab.owner === 'agent' && (
                        <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded bg-accent/25 text-accent ring-1 ring-accent/40">
                          <Bot size={11} strokeWidth={2.2} />
                        </span>
                      )}
                      <span className="truncate">{tab.title || tab.url || t('webTabUntitled')}</span>
                    </button>
                  </Tip>
                  {!tab.frozen && tab.owner !== 'agent' && (
                    <Tip content={t('webTabFreeze')} side="bottom">
                      <button
                        className="shrink-0 rounded-md p-0.5 text-ink-faint opacity-0 transition-all hover:bg-bg/60 hover:text-ink hover:opacity-100 group-hover/tab:opacity-60 disabled:opacity-20"
                        disabled={active && tabs.length < 2}
                        onClick={() => runWebTabWrite(tabEpoch, tab.id, () => window.cyberslots.webTabFreeze(sessionId, tab.id, true))}
                      >
                        <Snowflake size={10} />
                      </button>
                    </Tip>
                  )}
                  <Tip content={t('webTabClose')} side="bottom">
                    <button
                      className={`shrink-0 rounded-md p-0.5 text-ink-faint transition-all hover:bg-bg/60 hover:text-err hover:opacity-100 group-hover/tab:opacity-60 ${
                        active ? 'opacity-50 hover:opacity-100' : 'opacity-0'
                      }`}
                      onClick={() => {
                        // P1-10：先等主进程 webTabClose 成功回执后再清理该 tab 记忆，失败/拒批保留用户草稿与粘贴态。
                        runWebTabWrite(
                          tabEpoch,
                          tab.id,
                          () => window.cyberslots.webTabClose(sessionId, tab.id),
                          () => {
                            deleteWebTabMemory(sessionId, tabEpoch, tab.id);
                          },
                        );
                      }}
                    >
                      <X size={10} />
                    </button>
                    </Tip>
                  </div>
                );
              })}
            </div>
            <div className="flex shrink-0 items-center pt-1.5 pb-1 pl-1">
              <div className="flex h-6 items-center">
                <Tip content={tabs.length >= tabLimit ? t('webTabLimit', { n: tabLimit }) : t('webTabNew')} side="bottom">
                  <button
                    className="shrink-0 rounded-lg p-1 text-ink-faint transition-colors hover:bg-bg/40 hover:text-ink disabled:opacity-30"
                    disabled={tabs.length >= tabLimit}
                    onClick={() => {
                      tabStripPreempt();
                      runWebTabWrite(
                        tabEpoch,
                        memTabId,
                        () => window.cyberslots.webTabNew(sessionId),
                        undefined,
                        (res) => {
                          const r = res as WebTabOpenResult | undefined;
                          if (r && !r.ok && r.reason === 'tab-limit') {
                            showToast({ message: t('webTabLimitToast', { n: r.limit ?? tabLimit }), kind: 'warn' });
                          }
                        },
                      );
                      focusAddressWithoutDropdown();
                    }}
                  >
                    <Plus size={11} />
                  </button>
                </Tip>
              </div>
            </div>
          </div>
        )}

        {/* 工具行：导航钮 + 地址胶囊 + 操作按钮组 */}
        <div className="flex shrink-0 items-center gap-1 px-2 py-1.5">
          <Tip content={t('webBack')} side="bottom">
            <button
              className="rounded-lg p-1.5 text-ink-soft transition-all hover:bg-bg/60 hover:text-ink active:scale-95 disabled:opacity-30"
              disabled={!view?.canBack}
              onClick={() => runWebTabWrite(tabEpoch, memTabId, () => window.cyberslots.webGoBack(sessionId))}
            >
              <ArrowLeft size={13} />
            </button>
          </Tip>
          <Tip content={t('webForward')} side="bottom">
            <button
              className="rounded-lg p-1.5 text-ink-soft transition-all hover:bg-bg/60 hover:text-ink active:scale-95 disabled:opacity-30"
              disabled={!view?.canForward}
              onClick={() => runWebTabWrite(tabEpoch, memTabId, () => window.cyberslots.webGoForward(sessionId))}
            >
              <ArrowRight size={13} />
            </button>
          </Tip>
          <Tip content={t('webReload')} side="bottom">
            <button
              className="rounded-lg p-1.5 text-ink-soft transition-all hover:bg-bg/60 hover:text-ink active:scale-95 disabled:opacity-30"
              onClick={reloadCtl.onReloadClick}
              onAnimationEnd={reloadCtl.onAnimationEnd}
            >
              {reloadCtl.showSpinner ? (
                <BrandSpinner size={13} color="var(--accent)" />
              ) : (
                <RotateCw key={reloadCtl.iconKey} size={13} className={reloadCtl.spinClassName} />
              )}
            </button>
          </Tip>
          {/* 苹果风格内嵌胶囊地址栏（无生硬灰色外边框，柔和微凹底槽）。
              弹出态（popped）不渲染：页面与它的 Omnibox 都在独立窗口里，主窗面板只剩
              占位，留一条地址栏只会让人以为在这里输入能导航（导航入口单一真源在弹出窗）。
              弹出态改用等宽占位，让右侧操作按钮组仍贴右缘（与内嵌态同版式）。 */}
          {popped && <div className="min-w-0 flex-1" />}
          {!popped && (
          <div className="relative min-w-0 flex-1">
            <div
              className="group/addr flex w-full items-center rounded-lg bg-bg/50 px-2.5 py-1 text-[12px] text-ink transition-all duration-150 hover:bg-bg/80 focus-within:bg-bg focus-within:shadow-[0_1px_2px_rgba(0,0,0,0.05)] focus-within:ring-1 focus-within:ring-accent/40"
              onClick={(e) => {
                if (e.target === e.currentTarget) {
                  addrRef.current?.focus();
                  clearAddrBlurTimer();
                  setAddrFocused(true);
                  openAddrDropdown();
                }
              }}
            >
              {/* text-ellipsis：URL 超出胶囊宽度时显示省略号（失焦态；聚焦态由 Chromium
                  原生让位给编辑滚动，不遮挡光标）。input 的 UA 默认 overflow:hidden
                  已提供裁切，故不写 truncate（契约 270 禁止与显式 overflow-* 混用）。 */}
              <input
                ref={addrRef}
                value={address}
                placeholder={t('webAddressPlaceholder')}
                spellCheck={false}
                className="w-full bg-transparent text-[12px] text-ink text-ellipsis placeholder:text-ink-faint outline-none"
                onChange={(e) => setAddress(e.target.value, true)}
                onFocus={() => {
                  clearAddrBlurTimer();
                  setAddrFocused(true);
                  if (suppressAddrDropOnFocusRef.current) {
                    suppressAddrDropOnFocusRef.current = false;
                    return;
                  }
                  openAddrDropdown();
                }}
                onClick={() => {
                  clearAddrBlurTimer();
                  setAddrFocused(true);
                  openAddrDropdown();
                }}
                onBlur={() => {
                  clearAddrBlurTimer();
                  addrBlurTimerRef.current = setTimeout(() => {
                    addrBlurTimerRef.current = undefined;
                    setAddrFocused(false);
                    setAddrDropdownOpen(false);
                  }, 150);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') openUrl(address);
                  if (e.key === 'Escape') {
                    clearAddrBlurTimer();
                    setAddrFocused(false);
                    setAddrDropdownOpen(false);
                    addrRef.current?.blur();
                  }
                }}
              />
              {hasView && !popped && /^https?:/i.test(view?.url ?? '') && (
                <Tip content={bm.isBookmarked ? t('webBookmarkEditCurrent') : t('webBookmarkCurrent')}>
                  <button
                    type="button"
                    data-bookmark-star
                    aria-label={bm.isBookmarked ? t('webBookmarkEditCurrent') : t('webBookmarkCurrent')}
                    className={`ml-1 shrink-0 rounded p-0.5 transition ${
                      bm.isBookmarked ? 'text-accent' : 'text-ink-faint hover:text-ink'
                    }`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void bm.handleStarClick()}
                  >
                    <Star size={12} fill={bm.isBookmarked ? 'currentColor' : 'none'} />
                  </button>
                </Tip>
              )}
            </div>
            {/* URL 池下拉（本会话 → 同工程其他会话 → Chrome 导入；airspace：
                仅在矩形真实伸进 dock 原生 view 区域时隐藏网页） */}
            {addrDropOpen && groupedPool.total.length > 0 && (
              <div ref={addrDropRef} className="absolute left-0 right-0 top-full z-10 mt-1 max-h-56 overflow-y-auto rounded-xl border border-line/80 bg-bg-input py-1 shadow-xl">
                {groupedPool.total.map((p, i) => (
                  <div key={p.key}>
                    {i === groupedPool.otherStart && i > 0 && (
                      <div className="sticky top-0 border-b border-line/60 bg-bg-input px-2.5 py-0.5 text-[10px] font-medium text-ink-faint">
                        {t('webUrlOtherSessions')}
                      </div>
                    )}
                    {i === groupedPool.chromeStart && i > 0 && (
                      <div className="sticky top-0 border-b border-line/60 bg-bg-input px-2.5 py-0.5 text-[10px] font-medium text-ink-faint">
                        {t('webUrlFromChrome')}
                      </div>
                    )}
                    <div className="group/pool relative">
                      <Tip content={p.title !== p.url ? p.title : undefined} side="bottom">
                        <button
                          className="block w-full truncate px-2.5 py-1 pr-8 text-left text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                          onMouseDown={(e) => { e.preventDefault(); openUrl(p.url); }}
                        >
                          {p.url}
                        </button>
                      </Tip>
                      {/* 悬浮右侧删除：onMouseDown 先于地址栏 blur 执行，避免下拉先关掉点不到 */}
                      <Tip content={t('webUrlRemove')} side="bottom">
                        <button
                          className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-1 text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-err group-hover/pool:opacity-100"
                          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); removePoolUrl(p.url, p.kind); }}
                        >
                          <X size={12} />
                        </button>
                      </Tip>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          )}
          {/* 右侧操作按钮组（幽灵图标按钮，圆角微交互） */}
          {canAnnotate && (
            <Tip content={formatShortcutText(anns.length > 0 ? `${annotating ? t('webAnnotateOff') : t('webAnnotate')} · ${t('webAnnCount', { n: anns.length })}` : annotating ? t('webAnnotateOff') : t('webAnnotate'))}>
              <button
                className={`relative rounded-lg p-1.5 transition-all active:scale-95 disabled:opacity-30 ${annotating ? 'bg-accent/15 text-accent ring-1 ring-accent/30' : 'text-ink-soft hover:bg-bg/60 hover:text-ink'}`}
                disabled={popped || !view?.annotateSupported}
                onClick={() => {
                  // 录制中点批注 → 主进程先隐式停录：这是批注意图而非「录完交付」，
                  // 先行打标，停录那次状态推送不弹复核层。
                  if (!annotating && recording) suppressNextReview.current = true;
                  void window.cyberslots.webAnnotate(sessionId, !annotating);
                }}
              >
                <PenLine size={13} />
                {anns.length > 0 && (
                  <span className="absolute -right-1 -top-1 min-w-[14px] rounded-full bg-accent px-0.5 text-center text-[9px] leading-[14px] font-medium text-white">
                    {anns.length > 99 ? '99+' : anns.length}
                  </span>
                )}
              </button>
            </Tip>
          )}
          {/* 操作录制：与批注同属「用户为 AI 采集信息」模式，紧邻放置。
              录制态是**存在状态**而非 loading —— 用红色实心点 + 描边，不用 BrandSpinner
              （同 AGENTS.md「纯存在状态」例外：interrupted 琥珀点 / awaiting 黄问号）。
              刻意不做 1Hz 计时：为持续态数字付整段工具栏重渲染不值，计时在页内条给。 */}
          {canAnnotate && (
            <Tip content={formatShortcutText(recording ? t('webRecordStop') : recSteps.length > 0 ? t('webRecordReview') : t('webRecord'))}>
              <button
                className={`relative rounded-lg p-1.5 transition-all active:scale-95 disabled:opacity-30 ${recording ? 'bg-err/15 text-err ring-1 ring-err/30' : 'text-ink-soft hover:bg-bg/60 hover:text-ink'}`}
                disabled={popped || !view?.annotateSupported}
                onClick={() => {
                  // 停录未交付时按钮 = 重开复核弹层（起录会作废旧清单并回收未交付
                  // 裁图，静默清空等于丢数据）；复核层里丢弃后才能开新一轮。
                  if (recording) void window.cyberslots.webRecord(sessionId, false);
                  else if (recSteps.length > 0) {
                    setReviewOpen(true);
                    setReviewFocusNonce((n) => n + 1);
                    // 未对齐（快照失败/换源在途）再拉一次：否则渲染门挡住，点了像没反应。
                    if (!recSynced) setRecSyncNonce((n) => n + 1);
                  }
                  else void window.cyberslots.webRecord(sessionId, true);
                }}
              >
                <Circle size={13} fill={recording ? 'currentColor' : 'none'} />
                {!recording && recSteps.length > 0 && (
                  <span className="absolute -right-1 -top-1 min-w-[14px] rounded-full bg-warn/20 px-0.5 text-center text-[9px] leading-[14px] font-medium text-warn ring-1 ring-warn/40">
                    {recSteps.length}
                  </span>
                )}
              </button>
            </Tip>
          )}
          <Tip content={formatShortcutText(t('webDevtools'))}>
            <button
              className={`rounded-lg p-1.5 transition-all active:scale-95 disabled:opacity-30 ${view?.devtoolsOpen ? 'bg-accent/15 text-accent ring-1 ring-accent/30' : 'text-ink-soft hover:bg-bg/60 hover:text-ink'}`}
              onClick={() => void window.cyberslots.webOpenDevtools(sessionId)}
            >
              <DevtoolsIcon size={13} />
            </button>
          </Tip>
          <Tip content={t('webDebug')}>
            <button
              className={`relative rounded-lg p-1.5 transition-all active:scale-95 disabled:opacity-30 ${drawerOpen ? 'bg-accent/15 text-accent ring-1 ring-accent/30' : 'text-ink-soft hover:bg-bg/60 hover:text-ink'}`}
              disabled={popped}
              onClick={() => setDrawerOpen((v) => !v)}
            >
              <PanelBottom size={13} />
              {(view?.netErrorCount ?? 0) > 0 && (
                <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-err" />
              )}
            </button>
          </Tip>
          <Tip content={t('webReportErrors', { n: errTotal })}>
            <button
              className={`rounded-lg p-1.5 transition-all active:scale-95 disabled:opacity-30 ${errTotal > 0 ? 'text-err hover:bg-bg/60' : 'text-ink-soft hover:bg-bg/60 hover:text-ink'}`}
              disabled={popped || !hasView || errTotal === 0}
              onClick={() => {
                setErrorReviewOpen(true);
                setErrorReviewFocusNonce((n) => n + 1);
              }}
            >
              <TriangleAlert size={13} />
            </button>
          </Tip>
          {/* 下载：页面产出物的唯一出口（工具区最右段、窗口控制之前）。
              - 进行中：图标下缘 2px 进度条（13px 图标里塞环形进度会糊，改线性）；
              - 终态未查看：右上角数字徽标（失败变红）；打开抽屉即清零。 */}
          <Tip
            content={
              downloadActive > 0
                ? t('webDownloadTipActive', { n: downloadActive })
                : downloadUnread > 0
                  ? t('webDownloadTipUnread', { n: downloadUnread })
                  : t('webDownload')
            }
          >
            {/* 刻意不随 hasView 禁用：下载记录活在主进程，页面关掉后仍要能找回文件。 */}
            <button
              className={`relative rounded-lg p-1.5 transition-all active:scale-95 ${downloadOpen ? 'bg-accent/15 text-accent ring-1 ring-accent/30' : 'text-ink-soft hover:bg-bg/60 hover:text-ink'}`}
              onClick={() => setDownloadOpen((v) => !v)}
            >
              <Download size={13} />
              {downloadActive > 0 && (
                <span className="absolute bottom-0 left-1/2 h-[2px] w-3.5 -translate-x-1/2 overflow-hidden rounded-full bg-bg">
                  <span
                    className="block h-full rounded-full bg-accent"
                    style={{ width: `${downloadPercent}%` }}
                  />
                </span>
              )}
              {downloadUnread > 0 && (
                <span
                  className={`absolute -right-1 -top-1 min-w-[14px] rounded-full px-0.5 text-center text-[9px] leading-[14px] font-medium ring-1 ${
                    (view?.downloadFailed ?? 0) > 0 ? 'bg-err/20 text-err ring-err/40' : 'bg-accent/20 text-accent ring-accent/40'
                  }`}
                >
                  {downloadUnread > 99 ? '99+' : downloadUnread}
                </span>
              )}
            </button>
          </Tip>
          <Tip content={popped ? t('webPopIn') : t('webPopOut')}>
            <button
              className={`rounded-lg p-1.5 transition-all active:scale-95 disabled:opacity-30 ${popped ? 'bg-accent/15 text-accent ring-1 ring-accent/30' : 'text-ink-soft hover:bg-bg/60 hover:text-ink'}`}
              onClick={onPopToggle}
            >
              <ExternalLink size={13} />
            </button>
          </Tip>
          <div className="relative">
            {/* 菜单恒可用：「批注外部浏览器窗口」不依赖内置 view（无 view 空态也可达），
                依赖 view 的条目在菜单内按 hasView 禁用 */}
            <Tip content={view?.viewportPreset && view.viewportPreset !== 'adaptive' ? `${t('webMore')} (${view.viewportPreset})` : t('webMore')}>
              <button
                ref={moreBtnRef}
                className={`rounded-lg p-1.5 transition-all active:scale-95 disabled:opacity-30 ${menuOpen ? 'bg-bg/80 text-ink shadow-sm' : 'text-ink-soft hover:bg-bg/60 hover:text-ink'}`}
                onClick={() => setMenuOpen((v) => !v)}
              >
                <MoreHorizontal size={13} />
              </button>
            </Tip>
          </div>
        </div>

      {/* 更多操作弹出菜单（PopoverSurface：真实相交才隐藏网页，离场动效/层叠由原语统一） */}
      <PopoverSurface
        open={menuShown}
        leaving={menuLeaving}
        anchorRef={moreBtnRef}
        align="bottom-end"
        gap={4}
        z="z-50"
        backdropZ="z-40"
        onDismiss={() => setMenuOpen(false)}
        source="web.more"
        className="w-56 rounded-xl border border-line/80 bg-bg-input py-1 shadow-2xl"
      >
              {/* 视口档位预设（原 Adaptive 移入） */}
              <div className="px-2.5 py-1 text-[10px] font-medium text-ink-faint">
                {t('webViewport')}
              </div>
              <div className="space-y-0.5 px-1 py-0.5">
                {VIEWPORT_OPTIONS.map((o) => {
                  const active = (view?.viewportPreset ?? 'adaptive') === o.id;
                  return (
                    <button
                      key={o.id}
                      className={`flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[12px] transition ${
                        active
                          ? 'bg-accent/15 font-medium text-accent'
                          : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
                      } disabled:opacity-40`}
                      onClick={() => {
                        setMenuOpen(false);
                        void window.cyberslots.webSetViewport(sessionId, o.id);
                      }}
                    >
                      <span>{o.label}</span>
                      {active && <Check size={13} className="shrink-0 text-accent" />}
                    </button>
                  );
                })}
              </div>

              <div className="my-1 border-t border-line/60" />

              {/* 书签栏开关与书签管理器 */}
              <button
                className="flex w-full items-center justify-between px-2.5 py-1 text-left text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                onClick={bm.toggleShowBookmarks}
              >
                <span>{t('webShowBookmarksBar')}</span>
                {bm.showBookmarks && <Check size={13} className="shrink-0 text-accent" />}
              </button>
              <button
                className="block w-full px-2.5 py-1 text-left text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                onClick={() => {
                  setMenuOpen(false);
                  bm.openManager();
                }}
              >
                {t('webBookmarkManagerMenu')}
              </button>

              <div className="my-1 border-t border-line/60" />

              {/* 来源 2（V1.5 无 CDP 降级形态）：批注系统里任意浏览器窗口；赛马会话不显示批注入口（附录 B） */}
              {!meta.raceId && (
                <>
                  <button
                    className="block w-full px-2.5 py-1 text-left text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    onClick={() => {
                      setMenuOpen(false);
                      useWebExternalAnnotateStore.getState().open(sessionId);
                    }}
                  >
                    {t('webExtAnnotate')}
                  </button>
                  <div className="my-1 border-t border-line/60" />
                </>
              )}
              <button
                className="block w-full px-2.5 py-1 text-left text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
                onClick={() => {
                  setMenuOpen(false);
                  reloadCtl.triggerReload(true);
                }}
              >
                {t('webHardReload')}
              </button>
              <button
                className="block w-full px-2.5 py-1 text-left text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
                onClick={() => {
                  setMenuOpen(false);
                  void window.cyberslots.webClearData(sessionId, true);
                }}
              >
                {t('webClearDataKeepLogin')}
              </button>
              <button
                className="block w-full px-2.5 py-1 text-left text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
                onClick={() => {
                  setMenuOpen(false);
                  void window.cyberslots.webClearData(sessionId, false);
                }}
              >
                {t('webClearDataAll')}
              </button>
              <div className="my-1 border-t border-line/60" />
              <button
                className="block w-full px-2.5 py-1 text-left text-[12px] text-err transition hover:bg-bg-hover disabled:opacity-40"
                onClick={() => {
                  setMenuOpen(false);
                  void window.cyberslots.webClose(sessionId);
                }}
              >
                {t('webCloseView')}
              </button>
      </PopoverSurface>
        {/* 书签条（受 showBookmarks 控制；完整文件夹/编辑/上下文菜单/管理器由 BookmarkBar 承担） */}
        <BookmarkBar
          controller={bm}
          hasView={hasView}
          pageUrl={view?.url ?? ''}
          pageTitle={view?.title ?? ''}
          stripRef={bookmarkStripRef}
          onStripScroll={() => bookmarkStripScroll.onScroll()}
        />

        {/* OAuth 回退提示：页面被 Electron UA 拒绝时，一键改系统浏览器完成登录 */}
        {oauthFallback && (
          <div className="flex shrink-0 items-center gap-2 bg-warn/10 px-3 py-1.5">
            <span className="min-w-0 flex-1 truncate text-[11.5px] leading-4 text-warn">{t('webOauthFallback')}</span>
            <button
              className="shrink-0 rounded-md border border-warn/40 bg-warn/10 px-2 py-0.5 text-[11px] text-warn transition hover:bg-warn/20"
              onClick={() => { if (view?.url) window.open(view.url, '_blank', 'noopener'); }}
            >
              {t('webOpenExternal')}
            </button>
          </div>
        )}

        {/* 页内查找条（Ctrl+F 白名单；输入即查，Enter 下一个，Esc 关闭并清除高亮） */}
        {findOpen && hasView && (
          <div className="flex shrink-0 items-center gap-1 bg-bg-input px-2.5 py-1">
            <Search size={12} className="shrink-0 text-ink-faint" />
            <input
              ref={findRef}
              value={findText}
              placeholder={t('webFindPlaceholder')}
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none"
              onChange={(e) => {
                const text = e.target.value;
                setFindText(text);
                void window.cyberslots.webFindInPage(sessionId, text).catch(() => undefined);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  void window.cyberslots.webFindInPage(sessionId, findText, true).catch(() => undefined);
                } else if (e.key === 'Escape') {
                  setFindOpen(false);
                  setFindText('');
                  void window.cyberslots.webStopFind(sessionId).catch(() => undefined);
                }
              }}
            />
            <Tip content={t('close')}>
              <button
                className="rounded p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                onClick={() => {
                  setFindOpen(false);
                  setFindText('');
                  void window.cyberslots.webStopFind(sessionId).catch(() => undefined);
                }}
              >
                <X size={12} />
              </button>
            </Tip>
          </div>
        )}

        {/* 窄视口提示（Agent 标签页 <1280px 提示后台 1080p 与前台自适应；普通标签页 §8.4 <768px 防假 bug；均支持放大/弹出/不再提示） */}
        {(showAgentNarrowHint || showUserNarrowHint) && (
          <NarrowHintBanner
            kind={showAgentNarrowHint ? 'agent' : 'user'}
            message={showAgentNarrowHint ? t('webAgentNarrowHint', { w: roundedWidth }) : t('webNarrowHint')}
            dockFocus={dockFocus}
            onExpand={() => toggleDockFocus(sessionId)}
            onPopOut={onPopToggle}
            onDismiss={showAgentNarrowHint ? dismissAgentNarrowHint : dismissNarrowHint}
            expandLabel={t('dockFocusOn')}
            popOutLabel={t('webPopOut')}
            dismissLabel={t('webNarrowHintDismiss')}
          />
        )}
      </header>
      <OnboardingTipBanner
        storageKey="cyberslots:web-tip-dismissed"
        text={t('onboardingTipBrowser')}
        className="mx-2 mt-1.5 shrink-0"
        testId="web-browser-onboarding-tip"
      />
      {/* 主体：占位 div（view 叠加区）或状态占位。
          判定顺序固定为「弹出态 → 页面故障 → 无视图空态 → 内嵌占位」：
          弹出态的 view 挂在独立窗口、dock 里根本没有页面可看，页面首屏加载失败
          （did-fail-load → status='error'）也只发生在那个窗口里 —— 面板此时唯一职责是
          把用户送回独立窗口，故 popped 必须排在 blocking 之前。否则首屏失败的弹出页会
          在主窗面板里盖出一张内嵌态的「页面加载失败」，「激活窗口」入口被顶掉，用户
          只能去任务栏翻窗口。弹出态同样不镜像页面的加载/崩溃态（与不渲染地址栏、页签
          同源）：故障与重载入口都在独立窗口里，回嵌后才由下面的 blocking 占位接手。 */}
      {popped ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center text-ink-faint">
          <div className="text-[12.5px]">{tabs.length > 1 ? t('webPoppedHintTabs', { n: tabs.length }) : t('webPoppedHint')}</div>
          <div className="flex items-center gap-2">
            {/* 激活窗口：开窗太多或已被最小化时一键唤回前台（主进程 show/restore + focus）。 */}
            <button
              className="flex items-center gap-1.5 rounded-md bg-accent px-2.5 py-1 text-[12px] font-medium text-white transition hover:opacity-90"
              onClick={() => void window.cyberslots.webPopupFocus(sessionId).catch(() => undefined)}
            >
              <BringToFront size={12} />
              {t('webPopFocus')}
            </button>
            <button
              className="rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              onClick={onPopToggle}
            >
              {t('webPopIn')}
            </button>
          </div>
        </div>
      ) : blocking ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center">
          {view?.certError ? <ShieldAlert size={28} className="text-warn" /> : <Globe size={28} className="text-ink-faint" />}
          <div className="text-[12.5px] font-medium text-ink">
            {view?.status === 'crashed' && t('webCrashed')}
            {view?.status === 'unresponsive' && t('webUnresponsive')}
            {view?.status === 'error' && (view.certError ? t('webCertTitle') : t('webLoadError'))}
          </div>
          {view?.errorText && (
            <div className="max-w-full break-all text-[11px] leading-4 text-ink-faint">{view.errorText}</div>
          )}
          {view?.certError && (
            <div className="max-w-full break-all text-[11px] leading-4 text-ink-faint">
              {view.certError.host} · {view.certError.fingerprint.slice(0, 24)}…
            </div>
          )}
          <div className="flex items-center gap-2">
            {view?.certError && (
              <button
                className="rounded-md border border-warn/40 bg-warn/10 px-2.5 py-1 text-[12px] text-warn transition hover:bg-warn/20"
                onClick={() => void window.cyberslots.webTrustCert(sessionId)}
              >
                {t('webCertTrust')}
              </button>
            )}
            <button
              className="rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              onClick={() => reloadCtl.triggerReload(true)}
            >
              {t('webReload')}
            </button>
          </div>
        </div>
      ) : !hasView ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center text-ink-faint">
          <Globe size={28} />
          <div className="text-[12.5px]">{formatShortcutText(t('webEmptyHint'))}</div>
          {pool.length > 0 && (
            <div className="mt-1 flex w-full max-w-[640px] flex-col gap-1">
              {pool.slice(0, 5).map((p) => (
                <Tip key={p.url} content={p.url} onlyOverflow maxWidth={640} side="bottom">
                  <button
                    className="w-full truncate rounded-md border border-line px-2.5 py-1 text-left text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    onClick={() => openUrl(p.url)}
                  >
                    {p.url}
                  </button>
                </Tip>
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* 密码保存卡停靠在占位区上方独立 flex 槽位，压缩 boxRef 高度让出物理区但不触发 airspace 归零白屏；面板收起/全屏叠层覆盖时让位于 App 全局兜底。 */}
          {panelOpen && !windowOverlayOpen && <WebPasswordSaveDialog anchor="dock" sessionId={sessionId} />}
          {/* boxRef 必须挂在真正撑满剩余高度的 flex item 上：若外层是普通 block，
              内层 div 的 flex-1 不生效，高度会塌成 0（内嵌态网页不可见）。
              data-web-dock-placeholder：浮层相交判据（PopoverSurface / DEV 审计）的
              单一几何真源 —— 与下面上报给原生 view 的 4px 左缘内缩口径一致。 */}
          <div ref={boxRef} data-web-dock-placeholder className="relative min-h-0 flex-1">
            <WebFreezeOverlay freezeSrc={freezeSrc} capturing={freezeCapturing} showFallbackHint={airspaceHintVisible} />
          </div>
        </>
      )}
      {/* 下载抽屉（在调试抽屉之上：更轻更常用；同为布局行，占位 div 自动收缩，网页保持显示不黑屏） */}
      {downloadOpen && <WebDownloadDrawer sessionId={sessionId} onClose={() => setDownloadOpen(false)} />}

      {/* 调试抽屉（Console/网络/Storage + DOM 拾取；弹出态由独立窗底部工作台承载，主窗不挂抽屉防独占失流） */}
      {!popped && view?.status !== 'off' && drawerOpen && <WebDebugDrawer sessionId={sessionId} />}

      {/* 待验收区块（V1.5 §5.6 验收闭环：批次卡 + 条目级复验，并排对比浮层挂 App 根部） */}
      {acceptVisible && (
        <div
          ref={acceptListRef}
          data-panel-slot-tier="2"
          style={acceptMaxStyle}
          onScroll={() => acceptListScroll.onScroll()}
          className="max-h-44 shrink-0 overflow-y-auto border-t border-line"
        >
          <div className="border-b border-line/50 px-2.5 py-1 text-[11px] font-medium text-ink-soft">
            {t('webAcceptTitle')}
          </div>
          {pendingBatches.map((b) => (
            <div key={b.id} className="border-b border-line/50 px-2.5 py-1.5 last:border-b-0">
              <div className="flex items-center gap-1.5">
                <Tip content={b.url} side="bottom">
                  <span className="min-w-0 flex-1 truncate text-[12px] text-ink">
                    {b.title || b.url}
                  </span>
                </Tip>
                {b.kind === 'errorReport' && (
                  <span className="shrink-0 rounded bg-err/15 px-1 text-[10px] font-medium text-err">{t('webAcceptKindError')}</span>
                )}
                <span className="shrink-0 text-[10.5px] text-ink-faint">
                  {new Date(b.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  {` · ${t('webAcceptItems', { n: b.items.length })}`}
                </span>
                <Tip content={t('webAcceptRemove')}>
                  <button
                    className="shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-err"
                    onClick={() => removeAcceptBatch(sessionId, b.id)}
                  >
                    <Trash2 size={12} />
                  </button>
                </Tip>
              </div>
              {b.items.map((it) => (
                <div key={it.id} className="mt-1 flex items-center gap-2">
                  {it.thumbDataUrl && (
                    <img src={it.thumbDataUrl} alt="" className="h-8 w-12 shrink-0 rounded border border-line object-cover" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] text-ink">{it.instruction}</div>
                    {it.box && (
                      <div className="truncate text-[10.5px] text-ink-faint">{it.selector || t('webAcceptRegion')}</div>
                    )}
                  </div>
                  {it.box && (
                    <button
                      className="shrink-0 rounded-md border border-line px-2 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-accent"
                      onClick={() => openAcceptCompare(sessionId, b.id, it.id)}
                    >
                      {t('webAcceptRecheck')}
                    </button>
                  )}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}

      {/* 批注清单底条（§5.5：合并发送走现有发送管线）。录制进行中不渲染：
          录制时用户注意力在页面里（操作走页内条），批注入口临时让位；复核弹层
          打开时同样不渲染（弹层整面覆盖）。 */}
      {annVisible && (
        <div
          ref={annListRef}
          data-panel-slot-tier="2"
          style={annMaxStyle}
          onScroll={() => annListScroll.onScroll()}
          className="max-h-44 shrink-0 overflow-y-auto border-t border-line"
        >
          {anns.map((a, i) => (
            <div key={a.id} className="flex items-start gap-2 border-b border-line/50 px-2.5 py-1.5 last:border-b-0">
              <span className="mt-0.5 shrink-0 rounded bg-accent/15 px-1 text-[10px] font-medium text-accent">{i + 1}</span>
              {a.thumbDataUrl && (
                <img src={a.thumbDataUrl} alt="" className="mt-0.5 h-8 w-12 shrink-0 rounded border border-line object-cover" />
              )}
              <div className="min-w-0 flex-1">
                {editingAnn === a.id ? (
                  <input
                    ref={editingAnnInputRef}
                    value={editingAnnDraft}
                    className="w-full rounded border border-line bg-bg px-1.5 py-0.5 text-[12px] text-ink outline-none focus:border-accent"
                    onChange={(e) => setEditingAnnDraft(e.target.value)}
                    onBlur={() => {
                      const trimmed = editingAnnDraft.trim();
                      setEditingAnn(null);
                      if (trimmed && trimmed !== a.instruction) updateWebAnnotation(sessionId, a.id, trimmed);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const trimmed = editingAnnDraft.trim();
                        setEditingAnn(null);
                        if (trimmed && trimmed !== a.instruction) updateWebAnnotation(sessionId, a.id, trimmed);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingAnn(null);
                      }
                    }}
                  />
                ) : (
                  <Tip content={a.selector || t('webAnnRegion')} side="bottom">
                    <button
                      className="block w-full truncate text-left text-[12px] text-ink hover:text-accent"
                      onClick={() => {
                        setEditingAnnDraft(a.instruction);
                        setEditingAnn(a.id);
                        setEditingAnnFocusNonce((n) => n + 1);
                      }}
                    >
                      {a.instruction}
                    </button>
                  </Tip>
                )}
                <div className="truncate text-[10.5px] text-ink-faint">
                  {a.selector || t('webAnnRegion')}{a.frameStale ? ` · ${t('webAnnStale')}` : ''}
                </div>
              </div>
              <Tip content={t('webAnnRemove')}>
                <button
                  className="mt-0.5 shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-err"
                  onClick={() => removeWebAnnotation(sessionId, a.id)}
                >
                  <Trash2 size={12} />
                </button>
              </Tip>
            </div>
          ))}
          <div className="sticky bottom-0 flex items-center justify-between gap-2 border-t border-line bg-bg-panel px-2.5 py-1.5">
            <span className="text-[11px] text-ink-faint">{t('webAnnCount', { n: anns.length })}</span>
            <div className="flex items-center gap-1.5">
              <button
                className="rounded-md border border-line px-2 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                onClick={() => {
                  syncWebAnnotations(sessionId, []);
                  if (typeof window.cyberslots?.webAnnotationClear === 'function') {
                    void window.cyberslots.webAnnotationClear(sessionId).catch(() => undefined);
                  }
                }}
              >
                {t('webAnnClear')}
              </button>
              <button
                className="flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-[12px] font-medium text-white transition hover:opacity-90"
                onClick={() => void sendWebAnnotations(sessionId)}
              >
                <Send size={11} />
                {t('webAnnSend')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 一键反馈报错复核层：补说明 + 粘贴图片 + 确认发送 */}
      {errorReviewVisible && (
        <WebErrorReportReview
          sessionId={sessionId}
          focusNonce={errorReviewFocusNonce}
          onClose={() => setErrorReviewOpen(false)}
        />
      )}

      {/* 录制复核弹层：步骤清单 + 意图输入 + 粘贴图片 + 交付决策（停录即弹） */}
      {reviewVisible && (
        <WebRecordingReview
          sessionId={sessionId}
          tabId={memTabId}
          steps={recSteps}
          archived={!!meta.archived}
          focusNonce={reviewFocusNonce}
          onClose={() => {
            reviewDismissed.current = true;
            const tm = getOrCreateWebTabMemory(sessionId, tabEpoch, memTabId);
            if (tm) tm.reviewDismissedStartedAt = recStartedAt ?? 1;
            setReviewOpen(false);
          }}
        />
      )}
    </aside>
  );
}
