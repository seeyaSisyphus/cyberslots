import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { translate } from '../../i18n';
import { useForeground } from '../../hooks/useForeground';
import type { RemoteMessage, RemoteQueuedItem, RemoteToolActivitySnapshot } from '../../rpc/protocol';
import { buildSyncEntityKey } from '@shared/remoteEventContracts';
import { RpcError, readRpcSync } from '../../rpc/client';
import { remoteSyncGate } from '../../store/syncRequestGate';
import { reconcileToolActivitiesSnapshot } from '../../store/taskProgressOverlay';
import { useDispatchAbortedEffect } from '../../store/dispatchAborted';
import {
  applyStoreTaskProgressReconcile,
  canRunInvalidatedRefetch,
  createTailSyncControlState,
  isDocumentHidden,
  resetTailSyncControlState,
  runSessionTailRefreshSync,
  shouldApplyInitialTail,
  staleCutoffForAuthoritativeFetch,
} from '../../store/tailWindowSync';
import { consumeClientSessionDirtyCutoff, readClientSessionDirtyCutoff } from '../../rpc/client';
import {
  OLDER_PAGE_MAX_WITH_ANCHOR,
  adaptivePageLimit,
  client,
  fetchOlderPage,
  fetchOlderRange,
  learnPageBytes,
  loadRuntime,
  loadTailWindow,
  refreshAllOnNavigate,
  scheduleAutoRefreshAll,
  useRemoteStore,
} from '../../store/remoteStore';
import { getRuntimePushGen } from '../../store/remoteRuntimePush';
import { useSessionReadLedger, visitSessionMarkRead } from '../../store/interruptedTasks';
import { buildMobileHostKey, shouldSendMobileWarmUp } from '../../services/mobileHostCaches';
import { hasVisibleActivity } from '../../components/activityTail';
import { reconcilePendingUserItems } from '../../hooks/useMessageLightbox';
import { getCachedUserImages, cacheUserImages } from '../../services/images';
import {
  FULL_LOAD_MAX_TOTAL,
  OLDER_FAIL_AUTO_MAX,
  emptyWindow,
  hasOlderMessages,
  loadInitialSessionItems,
  mergeTailWindow,
  runSessionOlderPageLoad,
  runSessionOlderRangeLoad,
  shouldAutoWarmOlder,
  type MessageWindow,
} from '../messageWindow';
import {
  AUTO_LOAD_ERROR_DELAY_MS,
  AUTO_LOAD_NEXT_DELAY_MS,
  AUTO_LOAD_START_DELAY_MS,
  EMPTY_ARR,
  FIRST_PAINT_BACKFILL_CHUNK,
  FIRST_PAINT_BACKFILL_MAX,
  FIRST_PAINT_RETRY_FAST_MS,
  FIRST_PAINT_RETRY_FAST_TRIES,
  FIRST_PAINT_RETRY_SLOW_MS,
  FIRST_PAINT_TAIL,
  FOREGROUND_SYNC_MAX_ATTEMPTS,
  FOREGROUND_SYNC_RETRY_MS,
  FULL_LOAD_PAGE,
  FULL_LOAD_RTT_THRESHOLD_MS,
  LIST_RETRY_BASE_MS,
  LIST_RETRY_MAX_MS,
  LIST_RETRY_MAX_TRIES,
  OLDER_CHUNK,
  REFETCH_DELAYS,
  REFRESH_TAIL,
  SYNC_PILL_DELAY_MS,
  TIMEOUT_FALLBACK_MATCH_AFTER_MS,
  TIMEOUT_FALLBACK_MATCH_BEFORE_MS,
  isJumpScrollPrefetchLocked,
  scrollCache,
  trackOlderTask,
} from './sessionScrollHelpers';
import type { SessionSharedRefs } from './sessionSharedRefs';

export interface UseSessionMessagesParams {
  sessionId: string;
  effectiveArchivedView: boolean;
  listLoaded: boolean;
  isZh: boolean;
  refs: SessionSharedRefs;
  onSessionSwitchUIReset: () => void;
  noteIdAlias?: (fromId: string, toId: string) => void;
}

export interface UseSessionMessagesResult {
  msgWindow: MessageWindow;
  messages: RemoteMessage[];
  prependFreshIds: Set<string>;
  tailLoaded: boolean;
  initialLoadError: 'degraded' | 'unstable' | null;
  loadingOlder: boolean;
  syncState: 'idle' | 'syncing' | 'error';
  shownSyncState: 'syncing' | 'error';
  pending: RemoteMessage[];
  setPending: Dispatch<SetStateAction<RemoteMessage[]>>;
  pendingRef: MutableRefObject<RemoteMessage[]>;
  previews: Record<string, string[]>;
  setPreviews: Dispatch<SetStateAction<Record<string, string[]>>>;
  userImages: Record<string, string[]>;
  commitWindow: (next: MessageWindow) => void;
  enqueueWindowUpdate: (mutate: (cur: MessageWindow) => MessageWindow | null) => Promise<boolean>;
  clearOlderAutoRetry: () => void;
  queueAutoLoad: (delay: number) => void;
  loadOlder: (opts?: { auto?: boolean; manual?: boolean; trigger?: 'scroll' | 'program' }) => Promise<void>;
  loadAllOlder: (opts?: { auto?: boolean }) => Promise<void>;
  startInitialLoad: () => Promise<void>;
  refetch: (expectId?: string, opts?: { snapFloor?: boolean }) => Promise<boolean>;
  syncForeground: (opts?: { silentGrace?: boolean }) => Promise<boolean>;
  refetchLadder: (expectId: string) => Promise<void>;
  loadUserImages: (ids: string[]) => Promise<void>;
}

export function useSessionMessages({
  sessionId,
  effectiveArchivedView,
  listLoaded,
  isZh,
  refs,
  onSessionSwitchUIReset,
  noteIdAlias,
}: UseSessionMessagesParams): UseSessionMessagesResult {
  const {
    listRef,
    sessionGenRef,
    activeSessionIdRef,
    windowRef,
    tailLoadedRef,
    windowMergeChainRef,
    loadingOlderRef,
    olderInFlightRef,
    olderRetryCooldownUntilRef,
    olderFailStreakRef,
    initialLoadGenRef,
    autoLoadTimerRef,
    pendingOlderLoadRef,
    pendingScrollOlderLoadRef,
    foregroundSyncRunRef,
    foregroundSyncBusyRef,
    foregroundAutoRetryAtRef,
    prependSnapRef,
    gapAnchorKeyRef,
    windowCommitPinRef,
    userInterruptRef,
    upwardGestureRef,
    refetchRef,
    countVisibleItemsRef,
    cancelJumpRef,
    jumpLockRef,
    scrollCallbacksRef,
    jumpCallbacksRef,
  } = refs;

  const connState = useRemoteStore((s) => s.connState);
  const deviceToken = useRemoteStore((s) => s.deviceToken);
  const sessionsLoaded = useRemoteStore((s) => s.sessionsLoaded);
  const archivedLoaded = useRemoteStore((s) => s.archivedLoaded ?? false);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  const refreshAll = useRemoteStore((s) => s.refreshAll);
  const refreshArchivedSessions = useRemoteStore((s) => s.refreshArchivedSessions);
  const setRuntime = useRemoteStore((s) => s.setRuntime);
  const hasRuntime = useRemoteStore((s) => !!s.runtimeBySession[sessionId]);
  const sessionAccountSlot = useRemoteStore(
    (s) => s.sessions.find((item) => item.id === sessionId)?.antigravityAccountSlot,
  );
  const prevSlotSessionRef = useRef<{ sessionId: string; slot: number | undefined }>({
    sessionId,
    slot: sessionAccountSlot,
  });
  const settings = useRemoteStore((s) => s.settings);
  const showToast = useRemoteStore((s) => s.showToast);
  const removeQueued = useRemoteStore((s) => s.removeQueued);
  const applyQueuedSnapshot = useRemoteStore((s) => s.applyQueuedSnapshot);
  const messagesInvalidated = useRemoteStore((s) => s.messagesInvalidated[sessionId] ?? 0);
  const dispatchAborted = useRemoteStore((s) => s.dispatchAborted[sessionId]);
  const unreadNotifForSession = useRemoteStore((s) =>
    (Array.isArray(s.notifications) ? s.notifications : (EMPTY_ARR as never)).some(
      (n) => n.sessionId === sessionId && !n.read,
    ),
  );

  // F5 直达：连接就绪但列表未拉到（挂载时连接尚未建立）→ 立即补拉，防卡同步。
  useEffect(() => {
    if (connState !== 'ready') return;
    if (effectiveArchivedView) {
      // 归档会话可能刚被桌面还原/删除：每次进入都刷新一次归档投影。
      void refreshArchivedSessions();
      return;
    }
    // 与 `client.onRefresh` 同源：`connState → ready` 紧跟在认证成功之后，两处会各打一轮
    // refreshAll（一次 flap ≈ 12 个请求）→ 走同一个合并节流收口（见 remoteStore 的
    // scheduleAutoRefreshAll）。首次调用（lastAt 陈旧）仍是立即执行，不损首屏。
    if (!sessionsLoaded) scheduleAutoRefreshAll('conn-ready');
  }, [connState, sessionsLoaded, effectiveArchivedView, archivedLoaded, refreshAll, refreshArchivedSessions]);

  // 同步兜底重试：连接建立晚于挂载时（认证/退避）补拉，直到列表落地。
  // **退避而非固定 2.5s**：失败若来自限流（桌面令牌桶见底）或链路抖动，匀速重试会
  // 与限流互相点火 —— 每轮 refreshAll 又打出 6+ 个请求，把刚回填的令牌立刻抽干，
  // 于是「永远重试、永远失败」（2026-10-07 真机实测：单窗 145 次被限流、连接被拖到
  // rttMax 3095ms 后以 1006 断开）。成功即由 sessionsLoaded/archivedLoaded 变化
  // 卸载本 effect，无需手动停表。
  useEffect(() => {
    const loaded = effectiveArchivedView ? archivedLoaded : sessionsLoaded;
    if (loaded || !deviceToken) return;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 卸载/作废闸（沿同文件 `session.changesList`、`session.getQueued` 两处 effect 的既有约定）：
    // cleanup 只能清掉**当前已触发**的那个计时器 id；若依赖恰在 `tick` 的 await 中变化，
    // cleanup 清的是空操作，而 tick 恢复后排出的是**新 id**，无人再清 → 双环并存。
    let disposed = false;
    const tick = async (): Promise<void> => {
      tries += 1;
      try {
        await (effectiveArchivedView ? refreshArchivedSessions() : refreshAll('list-retry'));
      } catch {
        /* 静默：失败按退避续试 */
      }
      if (disposed || tries >= LIST_RETRY_MAX_TRIES) return;
      const delay = Math.min(LIST_RETRY_MAX_MS, LIST_RETRY_BASE_MS * 2 ** (tries - 1));
      timer = setTimeout(() => void tick(), delay);
    };
    timer = setTimeout(() => void tick(), LIST_RETRY_BASE_MS);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [sessionsLoaded, effectiveArchivedView, archivedLoaded, deviceToken, refreshAll, refreshArchivedSessions]);

  /** 已加载消息窗口（可能从历史中间开始；start 为 items[0] 的全局下标）。 */
  const [msgWindow, setMsgWindow] = useState<MessageWindow>(() => emptyWindow(sessionId));
  windowRef.current = msgWindow;
  const messages = msgWindow.items;
  /** 新前插消息 id：只给这一批挂 history-row-in，避免整列表重播动画。 */
  const [prependFreshIds, setPrependFreshIds] = useState<Set<string>>(() => new Set());
  /** 首次消息拉取是否成功完成：区分「加载中」与「空会话」——新会话零消息，
   *  只看 items.length === 0 会把空会话永远画成加载态。 */
  const [tailLoaded, setTailLoaded] = useState(false);
  /** 首屏拉取撞到确定性 5001 错误（storage degraded / 连续戳漂移）时记录原因，供页面显式报错与手动重试。 */
  const [initialLoadError, setInitialLoadError] = useState<'degraded' | 'unstable' | null>(null);
  /** 回前台对账同步状态：syncing=正在拉最新；error=超时/失败可点击重试。 */
  const [syncState, setSyncState] = useState<'idle' | 'syncing' | 'error'>('idle');
  const lastSyncStateRef = useRef<'syncing' | 'error'>('syncing');
  if (syncState !== 'idle') lastSyncStateRef.current = syncState;
  const shownSyncState = syncState !== 'idle' ? syncState : lastSyncStateRef.current;
  /** 乐观回显：发送成功即上屏（id = 服务端 messageId），refetch 拉到同 id 后移除。
   *  previews 记录本机待发图片的本地预览（历史投影只回传 imageCount）。 */
  const [pending, setPending] = useState<RemoteMessage[]>([]);
  // 阶梯对账等回调里需要读最新 pending（state 闭包会过期）。
  const pendingRef = useRef<RemoteMessage[]>([]);
  useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);
  const [previews, setPreviews] = useState<Record<string, string[]>>({});
  useDispatchAbortedEffect(dispatchAborted, setPending, setPreviews);
  /** 历史用户消息图片 data URL（session.getUserImages 拉取，按 messageId 缓存）。 */
  const [userImages, setUserImages] = useState<Record<string, string[]>>(() => getCachedUserImages(sessionId) ?? {});
  const [loadingOlder, setLoadingOlder] = useState(false);

  /** session.getUserImages 在途 messageId 集合，避免同一批历史图重复拉取。 */
  const userImageFetchingRef = useRef<Set<string>>(new Set());
  /** 已请求过但桌面没有/读不到图片的 messageId，避免每次渲染都重复拉取。 */
  const userImageMissedRef = useRef<Set<string>>(new Set());
  /** 尾窗刷新与拆批续拉协同控制器（单源管 fullHead 合并、乱序序号与 drain 取消）。 */
  const tailSyncCtrlRef = useRef(createTailSyncControlState());

  const clearOlderAutoRetry = (): void => {
    olderRetryCooldownUntilRef.current = 0;
    olderFailStreakRef.current = 0;
  };

  // ── 渐进式消息加载 ───────────────────────────────────────────
  // 窗口提交串行化：old/latest 两类提交都走同一条 Promise 链，避免「前插历史」
  // 与「尾部刷新」并发时互相覆盖。fetch 可以并发（RPC 只读），提交按完成顺序落。
  const commitWindow = useCallback((next: MessageWindow): void => {
    if (windowRef.current === next) return;
    windowRef.current = next;
    setMsgWindow(next);
  }, [windowRef]);

  const enqueueWindowUpdate = useCallback(
    (mutate: (cur: MessageWindow) => MessageWindow | null): Promise<boolean> => {
      const run = async (): Promise<boolean> => {
        const cur = windowRef.current;
        const next = mutate(cur);
        if (!next || next === cur) return false;
        commitWindow(next);
        return true;
      };
      const p = windowMergeChainRef.current.then(run, run);
      windowMergeChainRef.current = p.then(
        () => undefined,
        () => undefined,
      );
      return p;
    },
    [commitWindow, windowMergeChainRef, windowRef],
  );

  const clearAutoLoadTimer = (): void => {
    if (!autoLoadTimerRef.current) return;
    clearTimeout(autoLoadTimerRef.current);
    autoLoadTimerRef.current = null;
  };

  const olderFailRefs = {
    failStreakRef: olderFailStreakRef,
    cooldownUntilRef: olderRetryCooldownUntilRef,
  };

  // eslint-disable-next-line prefer-const
  let loadOlderRef: (opts?: { auto?: boolean; manual?: boolean; trigger?: 'scroll' | 'program' }) => Promise<void>;

  /** 后台自动续载调度（同一时刻只排一个 timer）。
   *
   *  **闸门**（定位事务飞行期冻结后台暖加载）：入口与 timer 回调各查一次锁 ——
   *  入口挡住「锁已起后再排程」，回调挡住「timer 先排、锁后起」的竞态。命中即把意图
   *  记进 pendingOlderLoadRef，由 cancelJump 在释放时一次 queueAutoLoad(0) 恢复（事件
   *  驱动，无轮询）。故意**不**在锁内排 timer：排了也得在回调里丢弃，还会占住单句柄
   *  让锁外的新排程被 `if (autoLoadTimerRef.current) return` 顶掉。 */
  const queueAutoLoad = useCallback((delay: number): void => {
    if (jumpLockRef.current.active) {
      pendingOlderLoadRef.current = true;
      return;
    }
    if (autoLoadTimerRef.current) return;
    autoLoadTimerRef.current = setTimeout(() => {
      autoLoadTimerRef.current = null;
      if (jumpLockRef.current.active) {
        pendingOlderLoadRef.current = true;
        return;
      }
      void loadOlderRef({ auto: true });
    }, delay);
  }, [autoLoadTimerRef, jumpLockRef, pendingOlderLoadRef]);

  const loadOlder = useCallback(
    (opts: { auto?: boolean; manual?: boolean; trigger?: 'scroll' | 'program' } = {}): Promise<void> => {
      const opGen = sessionGenRef.current;
      return trackOlderTask(
        olderInFlightRef,
        runSessionOlderPageLoad({
          opts,
          sessionId,
          isOpActive: () => opGen === sessionGenRef.current,
          getWindow: () => windowRef.current,
          isLoading: () => loadingOlderRef.current,
          startLoading: () => {
            loadingOlderRef.current = true;
            setLoadingOlder(true);
            prependSnapRef.current = null;
          },
          setLoading: (loading) => {
            loadingOlderRef.current = loading;
            setLoadingOlder(loading);
          },
          clearAutoTimer: clearAutoLoadTimer,
          failRefs: olderFailRefs,
          isJumpLocked: () => jumpLockRef.current.active,
          onJumpLockedPending: () => {
            pendingOlderLoadRef.current = true;
          },
          isJumpScrollPrefetchLocked: () => isJumpScrollPrefetchLocked(jumpLockRef.current),
          onJumpScrollPrefetchPending: () => {
            pendingScrollOlderLoadRef.current = true;
          },
          // 按本会话自适应上限（有锚点上限压一格留给紧邻锚点校验）
          getPageLimit: () => Math.min(adaptivePageLimit(sessionId, OLDER_CHUNK), OLDER_PAGE_MAX_WITH_ANCHOR),
          fetchPage: (fetchStart, limit, anchorId, expectedTotal) =>
            fetchOlderPage(sessionId, fetchStart, limit, anchorId, expectedTotal),
          onFetched: (items) => learnPageBytes(sessionId, items.length, items),
          onAnchorMissing: () => refetchRef.current(),
          getVisibleItemCount: (w) => countVisibleItemsRef.current(w),
          shouldEnsureVisibleProgress: () => (listRef.current?.scrollTop ?? 0) <= 4,
          waitForIdle: (snap, fetchStart, items, resolvedStart) =>
            scrollCallbacksRef.current.waitForScrollIdleBeforePrepend(opGen, snap, fetchStart, items, resolvedStart),
          enqueueWindowUpdate,
          // 提交前最后一刻取 DOM 锚点：被不兼容抢跑丢弃的页不留陈旧锚点
          beforeApply: (hasGap) => {
            scrollCallbacksRef.current.capturePrependAnchor(hasGap ? gapAnchorKeyRef.current : null, hasGap);
            windowCommitPinRef.current = scrollCallbacksRef.current.shouldPinWindowCommit();
          },
          onAppliedItems: (added) => setPrependFreshIds(new Set(added.map((m) => m.id))),
          isVisible: () => document.visibilityState !== 'hidden',
          autoNextDelayMs: AUTO_LOAD_NEXT_DELAY_MS,
          autoErrorDelayMs: AUTO_LOAD_ERROR_DELAY_MS,
          queueAutoLoad,
          onSingleScrollRetry: () => {
            if ((listRef.current?.scrollTop ?? 0) >= 80) return;
            // 非自动加载首次瞬时失败后给一次 900ms 自动补救；再失败即停手，避免无限闪烁
            autoLoadTimerRef.current = setTimeout(() => {
              autoLoadTimerRef.current = null;
              if (!jumpLockRef.current.active && hasOlderMessages(windowRef.current)) {
                void loadOlder({ trigger: 'program' });
              }
            }, AUTO_LOAD_ERROR_DELAY_MS);
          },
        }),
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [enqueueWindowUpdate, queueAutoLoad, sessionId],
  );
  loadOlderRef = loadOlder;

  /** 高延迟首屏后的后台整段补全：有缺口或超长对话退回有界分页。 */
  const loadAllOlder = useCallback(
    (opts: { auto?: boolean } = {}): Promise<void> => {
      const opGen = sessionGenRef.current;
      return trackOlderTask(
        olderInFlightRef,
        runSessionOlderRangeLoad({
          auto: opts.auto === true,
          sessionId,
          fullLoadMaxTotal: FULL_LOAD_MAX_TOTAL,
          fullLoadPage: FULL_LOAD_PAGE,
          isOpActive: () => opGen === sessionGenRef.current,
          getWindow: () => windowRef.current,
          isLoading: () => loadingOlderRef.current,
          startLoading: () => {
            loadingOlderRef.current = true;
            setLoadingOlder(true);
            prependSnapRef.current = null;
          },
          setLoading: (loading) => {
            loadingOlderRef.current = loading;
            setLoadingOlder(loading);
          },
          clearAutoTimer: clearAutoLoadTimer,
          failRefs: olderFailRefs,
          isJumpLocked: () => jumpLockRef.current.active,
          onJumpLockedPending: () => {
            pendingOlderLoadRef.current = true;
          },
          fetchRange: (start, total, shouldCancel, anchorId) =>
            fetchOlderRange(sessionId, start, total, FULL_LOAD_PAGE, shouldCancel, anchorId),
          waitForIdle: (snap, fetchStart, items, resolvedStart) =>
            scrollCallbacksRef.current.waitForScrollIdleBeforePrepend(opGen, snap, fetchStart, items, resolvedStart),
          enqueueWindowUpdate,
          beforeApply: () => {
            scrollCallbacksRef.current.capturePrependAnchor(null, false);
            windowCommitPinRef.current = scrollCallbacksRef.current.shouldPinWindowCommit();
          },
          onAppliedRange: () => setPrependFreshIds(new Set()),
          isVisible: () => document.visibilityState !== 'hidden',
          autoNextDelayMs: AUTO_LOAD_NEXT_DELAY_MS,
          autoErrorDelayMs: AUTO_LOAD_ERROR_DELAY_MS,
          queueAutoLoad,
        }),
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [enqueueWindowUpdate, queueAutoLoad, sessionId],
  );

  /** 首屏：先拉尾部小窗；若尾窗里没有 user 消息，说明最后一轮问答被截断。
   *  已结束/静止回合持续向前补页直到把提问补出来或已到最早一条；进行中回合
   *  最多补 FIRST_PAINT_BACKFILL_MAX 页后先上屏，避免流式落盘期间空转饿死。 */
  const fullLoadRttThreshold = settings?.fullLoadRttMs ?? FULL_LOAD_RTT_THRESHOLD_MS;
  const startInitialLoad = useCallback(async (): Promise<void> => {
    const gen = sessionGenRef.current;
    if (tailLoadedRef.current || initialLoadGenRef.current === gen) return;
    initialLoadGenRef.current = gen;
    try {
      if (client.latencyMs == null && typeof client.probeAlive === 'function') void client.probeAlive(1500);
      // 发起多跳首屏拉取前快照已知水位：在途发生的唤醒/新脏水位绝不被较早快照误剪或误消费。
      const initialDirtyCutoff = readClientSessionDirtyCutoff(client, sessionId);
      const initialStaleBeforeMs = staleCutoffForAuthoritativeFetch(client, true, sessionId);
      const lowLatency = client.latencyMs != null && client.latencyMs <= fullLoadRttThreshold;
      const loaded = await loadInitialSessionItems({
        lowLatency,
        firstPaintTail: FIRST_PAINT_TAIL,
        firstPaintBackfillMax: FIRST_PAINT_BACKFILL_MAX,
        fullLoadMaxTotal: FULL_LOAD_MAX_TOTAL,
        fullLoadPage: FULL_LOAD_PAGE,
        isAborted: () => gen !== sessionGenRef.current || tailLoadedRef.current,
        hasVisibleActivity,
        loadTail: async (limit) => {
          const r = await loadTailWindow(sessionId, limit);
          if (gen === sessionGenRef.current) {
            const st = useRemoteStore.getState();
            if (r.stream) st.seedStreamSnapshot?.(sessionId, r.stream, { snapFloor: true });
            st.reconcileThinkingSnapshot?.(sessionId, r.thinking, r.items, { snapFloor: true });
          }
          return r;
        },
        fetchRange: (start, total, shouldCancel, anchorId) =>
          fetchOlderRange(sessionId, start, total, FULL_LOAD_PAGE, shouldCancel, anchorId),
        getBackfillCount: (remaining) =>
          Math.min(adaptivePageLimit(sessionId, FIRST_PAINT_BACKFILL_CHUNK), remaining, OLDER_PAGE_MAX_WITH_ANCHOR),
        fetchPage: (start, count, anchorId, total) =>
          fetchOlderPage(sessionId, start, count, anchorId, total),
        onFetched: (fetched) => learnPageBytes(sessionId, fetched.length, fetched),
      });
      if (!loaded) return;
      const committed = await enqueueWindowUpdate((cur) => {
        if (cur.sessionId !== sessionId) return null;
        if (!shouldApplyInitialTail(tailLoadedRef.current, cur, loaded.totalNow)) return null;
        const cachedScroll = scrollCache.get(sessionId);
        const hasSavedScroll = !!cachedScroll && !cachedScroll.wasAtBottom;
        windowCommitPinRef.current =
          !jumpLockRef.current.active &&
          !hasSavedScroll &&
          !userInterruptRef.current &&
          !upwardGestureRef.current;
        return mergeTailWindow(cur, loaded.totalNow, loaded.items);
      });
      if (gen !== sessionGenRef.current) return;
      if (committed) {
        applyStoreTaskProgressReconcile(
          useRemoteStore.setState,
          sessionId,
          loaded.items,
          undefined,
          initialStaleBeforeMs,
        );
        if (initialDirtyCutoff !== undefined) {
          consumeClientSessionDirtyCutoff(client, sessionId, initialDirtyCutoff);
        }
      }
      setTailLoaded(true);
      tailLoadedRef.current = true;
      setInitialLoadError(null);
      if (shouldAutoWarmOlder(windowRef.current)) {
        autoLoadTimerRef.current = setTimeout(() => {
          autoLoadTimerRef.current = null;
          if (jumpLockRef.current.active) {
            pendingOlderLoadRef.current = true;
            return;
          }
          void loadAllOlder({ auto: true });
        }, AUTO_LOAD_START_DELAY_MS);
      }
    } catch (err) {
      if (gen === sessionGenRef.current && err instanceof RpcError && err.code === 5001) {
        setInitialLoadError(err.message === 'session_messages_degraded' ? 'degraded' : 'unstable');
      }
      /* 初始失败由下方 2.5s 韧性补拉接管 */
    } finally {
      if (initialLoadGenRef.current === gen) initialLoadGenRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enqueueWindowUpdate, fullLoadRttThreshold, loadAllOlder, sessionId]);

  /** 尾部刷新（turnEnded/invalidate/发送对账/回前台）：只刷最新窗口并合并，
   *  保留用户已经向上翻出来的旧前缀，同时经 `refreshIds` 对账仍在前缀中的可变/活跃消息。
   *  expectId 命中时撤下对应乐观气泡。 */
  const refetch = useCallback(
    async (expectId?: string, opts?: { snapFloor?: boolean }): Promise<boolean> => {
      const gen = sessionGenRef.current;
      const fullRefresh = opts?.snapFloor === true;
      return runSessionTailRefreshSync({
        client,
        sessionId,
        limit: REFRESH_TAIL,
        adaptive: true,
        fullRefresh,
        coalesceWithFullHead: expectId == null,
        allowDrain: expectId == null,
        tailHint: adaptivePageLimit(sessionId, REFRESH_TAIL),
        control: tailSyncCtrlRef.current,
        getWindow: () => windowRef.current,
        getState: () => useRemoteStore.getState(),
        setState: useRemoteStore.setState,
        isAlive: () => gen === sessionGenRef.current,
        beforeWindowMerge: () => {
          // 尾部刷新只在「提交前真实贴底」时跟随钉底；用户已离底但 stick
          // 因事件丢失被误留在 true 时，不得把视口拉回底部。
          windowCommitPinRef.current = scrollCallbacksRef.current.shouldPinWindowCommit();
        },
        enqueueWindowUpdate,
        onPrimaryResult: (r, safeItems, effectiveFull) => {
          const st = useRemoteStore.getState();
          const seedOpts = effectiveFull ? { snapFloor: true } : undefined;
          if (r.stream) st.seedStreamSnapshot?.(sessionId, r.stream, seedOpts);
          st.reconcileThinkingSnapshot?.(sessionId, r.thinking, safeItems, seedOpts);
          setTailLoaded(true);
          tailLoadedRef.current = true;
          setInitialLoadError(null);
          if (
            !loadingOlderRef.current &&
            olderFailStreakRef.current < OLDER_FAIL_AUTO_MAX &&
            shouldAutoWarmOlder(windowRef.current) &&
            !isDocumentHidden()
          ) {
            queueAutoLoad(AUTO_LOAD_NEXT_DELAY_MS);
          }
          if (expectId && safeItems.some((m) => m.id === expectId)) {
            setPending((p) => p.filter((x) => x.id !== expectId));
            return true;
          }
          // 兜底：按文本+时间窗对账，防止双气泡；同步迁移 previews 与 React key 别名。
          reconcilePendingUserItems(pendingRef.current, safeItems, setPending, setPreviews, noteIdAlias);
          // 已委托桌面的排队镜像：历史里出现即撤（桌面已派发，无需再镜像）。
          // 超时兜底项（retryNonce）：历史里出现同文本且时间窗吻合，说明当时
          // 桌面其实已接单，同样撤掉本机项，避免派发成功后等待队列残留重复行。
          const queuedItems = useRemoteStore.getState().queues[sessionId] ?? [];
          for (const item of queuedItems) {
            const userMatch = (m: RemoteMessage): boolean => m.kind === 'user' && m.text === item.text;
            if (item.synced) {
              if (safeItems.some((m) => userMatch(m) && m.createdAt >= item.createdAt - 60_000)) {
                removeQueued(sessionId, item.id);
              }
            } else if (item.steering) {
              if (safeItems.some((m) => m.kind === 'user' && m.id === item.id)) {
                removeQueued(sessionId, item.id);
              }
            } else if (item.retryNonce) {
              if (
                safeItems.some(
                  (m) =>
                    userMatch(m) &&
                    m.createdAt >= item.createdAt - TIMEOUT_FALLBACK_MATCH_BEFORE_MS &&
                    m.createdAt <= item.createdAt + TIMEOUT_FALLBACK_MATCH_AFTER_MS,
                )
              ) {
                removeQueued(sessionId, item.id);
              }
            }
          }
          return expectId == null;
        },
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [enqueueWindowUpdate, queueAutoLoad, removeQueued, sessionId],
  );
  refetchRef.current = () => refetch();

  /** 锁屏/后台回前台对账：先等连接恢复，再重拉当前会话尾部窗口。
   *  成功后静默更新（贴底态继续贴底，离底态保持原位置）；超时/失败把顶部
   *  同步胶囊切换成可点击重试，不弹窗打断用户。 */
  const syncForeground = useCallback(async (opts?: { silentGrace?: boolean }): Promise<boolean> => {
    if (foregroundSyncBusyRef.current) return false;
    foregroundSyncBusyRef.current = true;
    const runId = ++foregroundSyncRunRef.current;
    const gen = sessionGenRef.current;
    let pillTimer: ReturnType<typeof setTimeout> | undefined;
    if (opts?.silentGrace) {
      pillTimer = setTimeout(() => {
        if (runId !== foregroundSyncRunRef.current || gen !== sessionGenRef.current || document.visibilityState !== 'visible') {
          return;
        }
        setSyncState('syncing');
      }, SYNC_PILL_DELAY_MS);
    } else {
      setSyncState('syncing');
    }
    let kickedInitial = false;
    try {
      for (let attempt = 0; attempt < FOREGROUND_SYNC_MAX_ATTEMPTS; attempt++) {
        if (runId !== foregroundSyncRunRef.current || gen !== sessionGenRef.current || document.visibilityState !== 'visible') {
          return false;
        }
        const st = useRemoteStore.getState();
        if (st.connState !== 'ready') {
          // 断线/重连退避中：踢掉退避等待立即建连（幂等）
          client.ensureForegroundConnection();
          await new Promise((r) => setTimeout(r, FOREGROUND_SYNC_RETRY_MS));
          continue;
        }
        // ready 也可能是僵尸 socket（锁屏挂起后常见）：先短探活再拉尾窗，
        // 避免请求在黑洞里耗满 20s；探死立即重建（若仍处于 ready 才由本环补踢），下一轮等 ready 重试。
        const alive = await client.probeAlive(client.foregroundProbeTimeoutMs());
        if (runId !== foregroundSyncRunRef.current || gen !== sessionGenRef.current || document.visibilityState !== 'visible') {
          return false;
        }
        if (!alive) {
          if (useRemoteStore.getState().connState === 'ready') {
            client.forceReconnect('probe-dead');
          }
          await new Promise((r) => setTimeout(r, FOREGROUND_SYNC_RETRY_MS));
          continue;
        }
        if (!tailLoadedRef.current) {
          if (!kickedInitial) {
            kickedInitial = true;
            void startInitialLoad();
          }
          await new Promise((r) => setTimeout(r, FOREGROUND_SYNC_RETRY_MS));
          continue;
        }
        const ok = await refetch(undefined, { snapFloor: true });
        if (ok) {
          clearTimeout(pillTimer);
          setSyncState('idle');
          return true;
        }
        await new Promise((r) => setTimeout(r, FOREGROUND_SYNC_RETRY_MS));
      }
      if (runId === foregroundSyncRunRef.current && gen === sessionGenRef.current && document.visibilityState === 'visible') {
        clearTimeout(pillTimer);
        foregroundAutoRetryAtRef.current = Date.now();
        setSyncState('error');
      }
      return false;
    } finally {
      clearTimeout(pillTimer);
      if (runId === foregroundSyncRunRef.current) foregroundSyncBusyRef.current = false;
    }
  }, [foregroundAutoRetryAtRef, foregroundSyncBusyRef, foregroundSyncRunRef, refetch, sessionGenRef, startInitialLoad, tailLoadedRef]);

  useEffect(() => {
    // 切会话：先作废旧代次/在途 timer 并复位窗口，再启动渐进式首屏。
    sessionGenRef.current += 1;
    resetTailSyncControlState(tailSyncCtrlRef.current);
    initialLoadGenRef.current = null;
    if (autoLoadTimerRef.current) {
      clearTimeout(autoLoadTimerRef.current);
      autoLoadTimerRef.current = null;
    }
    loadingOlderRef.current = false;
    setLoadingOlder(false);
    clearOlderAutoRetry();
    const nextWindow = emptyWindow(sessionId);
    windowRef.current = nextWindow;
    setMsgWindow(nextWindow);
    tailLoadedRef.current = false;
    setTailLoaded(false);
    setInitialLoadError(null);
    setPrependFreshIds(new Set());
    prependSnapRef.current = null;
    gapAnchorKeyRef.current = null;
    windowCommitPinRef.current = false;
    // 定位事务属于旧会话：位置缓存不跨会话，只归零不落盘（'session-switch'）。
    cancelJumpRef.current('session-switch');
    jumpCallbacksRef.current.clearAllJumpFlash(); // 旧会话节点即将被替换：结账全部高亮定时器
    scrollCallbacksRef.current.resetOnSwitch();
    foregroundSyncRunRef.current += 1;
    foregroundSyncBusyRef.current = false;
    setSyncState('idle');
    void startInitialLoad();
    if (!effectiveArchivedView) {
      // warmUp 唤醒引擎（新桌面还会顺带水合思考档位并回推 runtime）；
      // 再显式 getRuntime 兜底 —— 服务端会在缺 thinking 时补一次目录水合，
      // 避免手机端拿到空壳视图后思考深度选择器消失。
      const st = useRemoteStore.getState();
      if (shouldSendMobileWarmUp(buildMobileHostKey(st.hostId, st.deviceId), sessionId)) {
        void client.call('session.warmUp', { sessionId }, 60_000).catch(() => undefined);
      }
      const expectedPushGen = getRuntimePushGen(sessionId);
      void loadRuntime(sessionId)
        .then((v) => setRuntime(sessionId, v, { expectedPushGen }))
        .catch(() => undefined);
      visitSessionMarkRead(sessionId, refreshSessions);
    }
    // 切会话：清空上一会话的乐观气泡（防串台），复位贴底态等待恢复。
    setPending([]);
    setUserImages(getCachedUserImages(sessionId) ?? {});
    onSessionSwitchUIReset();
    // F5 直达详情页：列表是空的，先全量刷新（连接建立后 session.list 才有数据）。
    // 走新鲜度判据：正常从首页点进来时列表刚拉过，不必再全量打 7 个请求。
    refreshAllOnNavigate('session-mount');
    return () => {
      // 卸载/切会话：作废在途翻页代次并清掉后台暖加载/单次重试定时器；否则回调在组件
      // 卸载后才触发 setLoadingOlder（环境 teardown 后访问 window 会抛 ReferenceError）。
      sessionGenRef.current += 1;
      resetTailSyncControlState(tailSyncCtrlRef.current);
      if (autoLoadTimerRef.current) {
        clearTimeout(autoLoadTimerRef.current);
        autoLoadTimerRef.current = null;
      }
      clearOlderAutoRetry();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, effectiveArchivedView]);

  // ── 队列冷启动对账：进页/重连/切会话时主动拉一次桌面权威快照。后台断线期间
  //    丢掉的 session.queued 推送不靠猜测，直接以 session.getQueued 覆盖 synced 段。 ──
  useEffect(() => {
    if (effectiveArchivedView || connState !== 'ready' || !sessionsLoaded) return;
    let alive = true;
    const queuedTok = remoteSyncGate.beginPull('queues', sessionId);
    const queuedReq = client.call<{ sessionId: string; items: RemoteQueuedItem[] }>('session.getQueued', { sessionId }, 20_000);
    void queuedReq
      .then((r) => {
        const sync = readRpcSync(queuedReq);
        const decision = remoteSyncGate.acceptScalarPull(queuedTok, sync);
        if (alive && decision.accept && r && Array.isArray(r.items)) applyQueuedSnapshot(sessionId, r.items);
      })
      .catch(() => {
        remoteSyncGate.abortPull(queuedTok);
      });
    const activityTok = remoteSyncGate.beginPull('toolActivity', sessionId);
    const activityReq = client.call<RemoteToolActivitySnapshot>('screencast.activity', { sessionId }, 8_000);
    void activityReq
      .then((snap) => {
        const sync = readRpcSync(activityReq);
        if (!alive || !snap || !Array.isArray(snap.activities)) {
          remoteSyncGate.abortPull(activityTok);
          return;
        }
        const browserKey = buildSyncEntityKey(sessionId, 'browser');
        const computerKey = buildSyncEntityKey(sessionId, 'computer');
        const incomingByKey: Record<string, RemoteToolActivitySnapshot['activities'][number]> = {};
        for (const act of snap.activities) {
          if (act.sessionId === sessionId && (act.kind === 'browser' || act.kind === 'computer')) {
            incomingByKey[buildSyncEntityKey(sessionId, act.kind)] = act;
          }
        }
        useRemoteStore.setState((s) => {
          const curEntry = s.toolActivity[sessionId] ?? {};
          const curByKey: Record<string, RemoteToolActivitySnapshot['activities'][number]> = {};
          if (curEntry.browser) curByKey[browserKey] = curEntry.browser;
          if (curEntry.computer) curByKey[computerKey] = curEntry.computer;
          const resolved = remoteSyncGate.resolveScopedRecordPull(
            activityTok,
            [browserKey, computerKey],
            curByKey,
            incomingByKey,
            sync,
          );
          if (!resolved.applied) return {};
          return {
            toolActivity: reconcileToolActivitiesSnapshot(
              s.toolActivity,
              sessionId,
              Object.values(resolved.record),
            ),
          };
        });
      })
      .catch(() => {
        remoteSyncGate.abortPull(activityTok);
      });
    // runtime（模型/思考深度/权限模式）同样在断线窗口丢推送且无对账——已有值时
    // 2.5s 韧性补拉不触发，这里随重连强制刷新一次，避免标签长期停留在旧值。
    const expectedPushGen = getRuntimePushGen(sessionId);
    void loadRuntime(sessionId)
      .then((v) => {
        if (alive) setRuntime(sessionId, v, { expectedPushGen });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [effectiveArchivedView, connState, sessionId, sessionsLoaded, applyQueuedSnapshot, setRuntime]);

  // ── 桌面端切槽 / 运行期容灾换槽后，主动重拉新槽 runtime（触发服务端冷槽单槽水合，避免模型选择器塌缩为单模型） ──
  useEffect(() => {
    const prev = prevSlotSessionRef.current;
    prevSlotSessionRef.current = { sessionId, slot: sessionAccountSlot };
    if (prev.sessionId !== sessionId || prev.slot === sessionAccountSlot) return;
    if (effectiveArchivedView || connState !== 'ready' || !sessionsLoaded) return;
    let alive = true;
    const expectedPushGen = getRuntimePushGen(sessionId);
    void loadRuntime(sessionId)
      .then((v) => {
        if (alive) setRuntime(sessionId, v, { expectedPushGen });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [effectiveArchivedView, connState, sessionId, sessionsLoaded, sessionAccountSlot, setRuntime]);

  // ── 通知源头上已读 ──
  // 打开会话 / 会话打开期间新到通知：补发 notification.markReadForSession，
  // 桌面铃铛与本机通知 tab 经 notification.updated 同时回显。
  useEffect(() => {
    if (connState !== 'ready' || !unreadNotifForSession) return;
    void client.call('notification.markReadForSession', { sessionId }, 8_000).catch(() => undefined);
  }, [connState, sessionId, unreadNotifForSession]);

  useSessionReadLedger(sessionId);

  /** 发送后的对账阶梯：落盘被桌面渲染层防抖/锁屏节流拖延时持续补拉，
   *  拉到 messageId 即停（乐观气泡已被真实消息顶替，无感切换）。 */
  const refetchLadder = useCallback(
    async (expectId: string): Promise<void> => {
      for (const delay of [600, 1500, 3000, 6000, 10_000]) {
        await new Promise((r) => setTimeout(r, delay));
        if (await refetch(expectId)) return;
      }
      // 阶梯耗尽仍未确认（桌面渲染层锁屏/崩溃等极端窗口）：不再静默放弃——
      // 气泡仍以 pending 形态驻留，给用户一个明确核对提示，防「以为没发出又发一条」。
      if (pendingRef.current.some((x) => x.id === expectId)) {
        showToast(translate('sendUnconfirmed'));
      }
    },
    [refetch, showToast],
  );

  // 三段式：invalidate 计数变化 → 150/1000/3500ms 各试一次。
  // 页面隐藏时直接跳过后台空跑（回前台由 syncForeground 统一收口），防锁屏期空刷把自适应页长压塌。
  useEffect(() => {
    if (!canRunInvalidatedRefetch(messagesInvalidated)) return;
    let alive = true;
    const run = async (): Promise<void> => {
      for (let attempt = 0; attempt < REFETCH_DELAYS.length; attempt++) {
        await new Promise((r) => setTimeout(r, REFETCH_DELAYS[attempt]));
        if (!alive || isDocumentHidden()) return;
        const ok = await refetch(undefined);
        if (ok) return;
      }
      if (!isDocumentHidden()) {
        showToast(isZh ? '同步中，可下拉刷新' : 'Syncing, pull to refresh');
      }
    };
    void run();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messagesInvalidated]);

  // 前台 stale 断线重连或宿主换代触发 onRefresh 时，自动对当前已加载会话做一次权威全量对账。
  useEffect(() => {
    return client.onRefresh(() => {
      if (!tailLoadedRef.current || isDocumentHidden() || foregroundSyncBusyRef.current) return;
      void refetch(undefined, { snapFloor: true });
    });
  }, [foregroundSyncBusyRef, refetch, tailLoadedRef]);

  /** 拉取历史用户消息图片（懒加载 + 内存缓存）。
   *  桌面 getMessages 投影只给 imageCount，这里按 messageId 批量取 data URL，
   *  成功后写入 userImages 供 MessageBubble 显示缩略图/点击灯箱。 */
  const loadUserImages = useCallback(
    async (ids: string[]): Promise<void> => {
      const missing = ids.filter(
        (id) =>
          !userImages[id]?.length &&
          !previews[id]?.length &&
          !userImageFetchingRef.current.has(id) &&
          !userImageMissedRef.current.has(id),
      );
      if (missing.length === 0) return;
      for (const id of missing) userImageFetchingRef.current.add(id);
      try {
        const result = await client.call<Record<string, string[]>>(
          'session.getUserImages',
          { sessionId, messageIds: missing },
          45_000,
        );
        if (activeSessionIdRef.current !== sessionId) return;
        const next: Record<string, string[]> = {};
        for (const [id, urls] of Object.entries(result)) {
          if (urls?.length) next[id] = urls;
        }
        if (Object.keys(next).length > 0) {
          cacheUserImages(sessionId, next);
          setUserImages((prev) => ({ ...prev, ...next }));
        }
        for (const id of missing) {
          if (!next[id]) userImageMissedRef.current.add(id);
        }
      } catch {
        // 老桌面没有该 RPC / 网络失败：保留 📷 计数徽标，不阻塞消息展示。
      } finally {
        for (const id of missing) userImageFetchingRef.current.delete(id);
      }
    },
    [activeSessionIdRef, previews, sessionId, userImages],
  );

  // runtime 韧性：进页时 getRuntime 可能先于引擎目录就绪返回空壳视图，或推送
  // 在断线窗口丢失 —— ready 且无 runtime 时每 2.5s 补拉（拿到即停）。
  useEffect(() => {
    if (effectiveArchivedView || connState !== 'ready' || !sessionsLoaded || hasRuntime) return;
    let tries = 0;
    const t = setInterval(() => {
      tries += 1;
      // 隐藏期不发请求但仍照常计数/续排：用户看不到补拉结果，而回到前台由
      // syncForeground 收口；纯粹省掉不可见期的白跑（预算消耗照旧，不改变语义）。
      if (document.visibilityState === 'visible') {
        const expectedPushGen = getRuntimePushGen(sessionId);
        void loadRuntime(sessionId)
          .then((v) => setRuntime(sessionId, v, { expectedPushGen }))
          .catch(() => undefined);
      }
      if (tries >= 12) clearInterval(t);
    }, 2500);
    return () => clearInterval(t);
  }, [effectiveArchivedView, connState, sessionsLoaded, hasRuntime, sessionId, setRuntime]);

  // 消息韧性：首次拉取失败（断连窗口 / 超时 / 限速被静默吞）时补拉（拿到即停）——
  // 否则空列表会一直停在「正在加载」，直到切会话/刷新才有出口。
  // 快档 2.5s 打满 FIRST_PAINT_RETRY_FAST_TRIES 次后转慢档**继续补**，而不是彻底
  // 停手：正常重连会经 reconnecting/authenticating 回到 ready，connState 变化让本
  // effect 重挂、预算随之重置；但「僵尸 socket（浏览器不派发 onclose）+ 静止会话
  // （没有任何 invalidate/turnEnded 去驱动 refetch）」这条路上 connState 恒为 ready
  // 且无事件，旧实现（12 次即 clearInterval）会把页面永久钉在「加载中…」。
  // 慢档只在 tailLoaded=false 期间存在（成功即因依赖变化卸载），不是常驻轮询。
  useEffect(() => {
    if (connState !== 'ready' || !listLoaded || tailLoaded) return;
    let alive = true;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      if (!alive) return;
      tries += 1;
      // 隐藏期不补拉，但**照常续排**：回到前台后的下一拍即可继续，不会把页面钉在加载态。
      if (document.visibilityState === 'visible') void startInitialLoad();
      timer = setTimeout(
        tick,
        tries < FIRST_PAINT_RETRY_FAST_TRIES ? FIRST_PAINT_RETRY_FAST_MS : FIRST_PAINT_RETRY_SLOW_MS,
      );
    };
    timer = setTimeout(tick, FIRST_PAINT_RETRY_FAST_MS);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [connState, listLoaded, tailLoaded, startInitialLoad]);

  // 回前台对账补拉：推送只达在线 conn，后台期间错过的 turnEnded/invalidate
  // 不会补发；stream 累积在隐藏期也被跳过（store 注释约定「回前台由 refetch
  // 收口」）—— 这里用带连接等待/重试的 syncForeground 兑现该约定，锁屏解锁
  // 后不会因为 WebSocket 还在重连而漏掉最新内容。
  // 回前台三通道对账（含飞行模式恢复的 online —— 此前缺这一通道）；
  // 切后台则就地取消在途对账。
  useForeground(() => {
    void syncForeground({ silentGrace: true });
  }, {
    onHidden: () => {
      foregroundSyncRunRef.current += 1;
      foregroundSyncBusyRef.current = false;
      foregroundAutoRetryAtRef.current = 0;
      setSyncState('idle');
    },
  });

  // 连接是解锁后才慢慢恢复的：若上面那次对账已超时成 error，连接变 ready
  // 后自动再试一次（8s 节流，避免失败时无限热循环）。
  useEffect(() => {
    if (connState !== 'ready' || document.visibilityState !== 'visible' || syncState !== 'error') return;
    const now = Date.now();
    if (now - foregroundAutoRetryAtRef.current < 8000) return;
    foregroundAutoRetryAtRef.current = now;
    void syncForeground();
  }, [connState, foregroundAutoRetryAtRef, syncState, syncForeground]);

  useEffect(
    () => () => {
      foregroundSyncRunRef.current += 1;
      foregroundSyncBusyRef.current = false;
    },
    [foregroundSyncBusyRef, foregroundSyncRunRef],
  );

  return {
    msgWindow,
    messages,
    prependFreshIds,
    tailLoaded,
    initialLoadError,
    loadingOlder,
    syncState,
    shownSyncState,
    pending,
    setPending,
    pendingRef,
    previews,
    setPreviews,
    userImages,
    commitWindow,
    enqueueWindowUpdate,
    clearOlderAutoRetry,
    queueAutoLoad,
    loadOlder,
    loadAllOlder,
    startInitialLoad,
    refetch,
    syncForeground,
    refetchLadder,
    loadUserImages,
  };
}
