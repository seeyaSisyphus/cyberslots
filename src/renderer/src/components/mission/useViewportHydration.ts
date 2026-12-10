import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';

import { isHistoryPinned, useChatStore } from '../../store/chatStore';
import {
  estimateTailBytes,
  getLiveCardTurnLimit,
  requestLiveTail,
  resetLiveCardTurnLimits,
  seedLiveTailFromMessages,
  setProtectedLiveTailIds,
  useLiveTailStore,
} from '../../store/chatStoreLiveTail';

export const LIVE_MAX_PINNED_CARDS = 16;
export const LIVE_PIN_BUDGET_BYTES = 24 * 1024 * 1024;
export const OFFSCREEN_UNPIN_GRACE_MS = 1200;
/** 滚动静置防抖窗口（ms）：快速划过中间卡片时不发冷读盘 IPC，停稳后再加载当前视口卡片。 */
export const SCROLL_SETTLE_MS = 140;
const OBSERVER_ROOT_MARGIN = '100px 0px';
const EMPTY_ID_SET: ReadonlySet<string> = new Set();

export type HydrationPane = 'left' | 'right';

export interface LiveHydrationCandidate {
  id: string;
  updatedAt: number;
  pane: HydrationPane;
  priority: number;
  /** 静态卡片（done/interrupted）优先走轻量尾段预览，不占全量 pin 预算；缺省 false 走全量水合。 */
  preferTailPreview?: boolean;
}

function interleaveByPane(
  left: readonly LiveHydrationCandidate[],
  right: readonly LiveHydrationCandidate[],
): LiveHydrationCandidate[] {
  const out: LiveHydrationCandidate[] = [];
  const maxLen = Math.max(left.length, right.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i < left.length) out.push(left[i]!);
    if (i < right.length) out.push(right[i]!);
  }
  return out;
}

function sameIdSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

function rankCandidates(
  candidates: readonly LiveHydrationCandidate[],
  composerOwnerSessionId: string | null,
  activeSet: ReadonlySet<string>,
  graceSet: ReadonlySet<string>,
  ioUnavailable: boolean,
): { ordered: Array<{ cand: LiveHydrationCandidate; isGrace: boolean }>; candidateMap: Map<string, LiveHydrationCandidate> } {
  const candidateMap = new Map<string, LiveHydrationCandidate>();
  let owner: LiveHydrationCandidate | null = null;
  const leftActive: LiveHydrationCandidate[] = [];
  const rightActive: LiveHydrationCandidate[] = [];
  const leftGrace: LiveHydrationCandidate[] = [];
  const rightGrace: LiveHydrationCandidate[] = [];

  for (const cand of candidates) {
    candidateMap.set(cand.id, cand);
    if (cand.id === composerOwnerSessionId) {
      owner = cand;
      continue;
    }
    if (ioUnavailable || activeSet.has(cand.id)) {
      if (cand.pane === 'left') leftActive.push(cand);
      else rightActive.push(cand);
    } else if (graceSet.has(cand.id)) {
      if (cand.pane === 'left') leftGrace.push(cand);
      else rightGrace.push(cand);
    }
  }

  leftActive.sort((a, b) => a.priority - b.priority);
  rightActive.sort((a, b) => a.priority - b.priority);
  leftGrace.sort((a, b) => a.priority - b.priority);
  rightGrace.sort((a, b) => a.priority - b.priority);

  const ordered: Array<{ cand: LiveHydrationCandidate; isGrace: boolean }> = [];
  if (owner) ordered.push({ cand: owner, isGrace: false });
  // 真正在视口内可见的卡恒优先于离屏宽限保留卡，且左右双区交替配额防止单区饿死对侧。
  for (const cand of interleaveByPane(leftActive, rightActive)) {
    ordered.push({ cand, isGrace: false });
  }
  for (const cand of interleaveByPane(leftGrace, rightGrace)) {
    ordered.push({ cand, isGrace: true });
  }
  return { ordered, candidateMap };
}

/**
 * useViewportHydration — 实况视图下的视口门控水合与驻留引用计数管理器。
 *
 * 设计要点：
 * - 按各自真实滚动容器（左区活跃台 / 右区成果流）建立 IntersectionObserver 与被动 scroll 静置防抖：
 *   快速滚动扫过中间卡片时不发冷加载 IPC，停稳 140ms 后只拉取当前停驻视口内的卡片；
 * - 两级水合分流：
 *   1. 静态卡片（`done` / `interrupted`，`preferFullHydration: false`）在主进程提供 `sessionMessagesTail`
 *      时走独立 `liveTailStore` 轻量尾段预览（只读最近 2 轮、并发上限 3、绝不占 `chatStore` pin 预算，
 *      也不截断 `ui[id].messages`），彻底避免左栏单张大 running 卡把右栏全部饿死；
 *   2. 活跃流式卡片（`running` / `inbox` / `composerOwner`）或无尾段接口的环境走全量 `hydrateSession`
 *      + `pinHistoryRef` 预算约束（`LIVE_MAX_PINNED_CARDS` / `LIVE_PIN_BUDGET_BYTES`）；
 *      若活跃卡超字节预算被暂拦，有尾段接口时平滑降级展示 2 轮尾段，无尾段接口时记入 `deferredIds`
 *      交由卡面展示诚实提示与手动加载按钮，不再假装「加载中…」死等；
 * - 离屏经 1200ms 宽限 + 代次令牌防抖动后释放 `unpinHistoryRef`，并在 unmount 全量清 pin。
 */
export function useViewportHydration(opts: {
  enabled: boolean;
  leftRootRef: RefObject<HTMLElement | null>;
  rightRootRef: RefObject<HTMLElement | null>;
  candidates: readonly LiveHydrationCandidate[];
  composerOwnerSessionId: string | null;
}): {
  registerCardElement: (
    sessionId: string,
    pane: HydrationPane,
    el: HTMLElement | null,
    removedEl?: HTMLElement | null,
  ) => void;
  visibleIds: ReadonlySet<string>;
  /** 因全量预算暂缓且无法降级尾段预览的可见卡集合（卡面展示诚实状态 + 手动加载）。 */
  deferredIds: ReadonlySet<string>;
  /** 手动触发/重试单张卡片加载（覆盖预算暂缓或错误态）。 */
  forceLoadCard: (sessionId: string) => void;
} {
  const { enabled, leftRootRef, rightRootRef, candidates, composerOwnerSessionId } = opts;
  const elementsRef = useRef<Map<string, { pane: HydrationPane; el: HTMLElement }>>(new Map());
  const activeVisibleSetRef = useRef<Set<string>>(new Set());
  const graceVisibleSetRef = useRef<Set<string>>(new Set());
  const [visibleVersion, setVisibleVersion] = useState(0);
  const tailInvalidationSeq = useLiveTailStore((s) => s.invalidationSeq);
  const [deferredIds, setDeferredIds] = useState<ReadonlySet<string>>(EMPTY_ID_SET);

  const pinnedSetRef = useRef<Set<string>>(new Set());
  const manualFullHydrateSetRef = useRef<Set<string>>(new Set());
  const offscreenTimersRef = useRef<Map<string, { timer: ReturnType<typeof setTimeout>; gen: number }>>(new Map());
  const genRef = useRef<Map<string, number>>(new Map());
  const hydratedGenRef = useRef<Map<string, string>>(new Map());
  const isScrollingRef = useRef(false);
  const scrollSettleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const candidatesRef = useRef(candidates);
  candidatesRef.current = candidates;
  const composerOwnerRef = useRef(composerOwnerSessionId);
  composerOwnerRef.current = composerOwnerSessionId;
  const observersRef = useRef<{
    left?: IntersectionObserver;
    right?: IntersectionObserver;
    leftRoot?: HTMLElement | null;
    rightRoot?: HTMLElement | null;
    cleanupScroll?: () => void;
  }>({});

  const bumpGen = useCallback((id: string): number => {
    const next = (genRef.current.get(id) ?? 0) + 1;
    genRef.current.set(id, next);
    return next;
  }, []);

  const clearOffscreenTimer = useCallback((id: string): void => {
    const entry = offscreenTimersRef.current.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    offscreenTimersRef.current.delete(id);
  }, []);

  const clearScrollSettle = useCallback((): void => {
    if (scrollSettleTimerRef.current !== undefined) {
      clearTimeout(scrollSettleTimerRef.current);
      scrollSettleTimerRef.current = undefined;
    }
    isScrollingRef.current = false;
  }, []);

  const setPinned = useCallback((id: string, pin: boolean): boolean => {
    const store = useChatStore.getState();
    const currentlyPinned = pinnedSetRef.current.has(id);
    if (pin && !currentlyPinned) {
      pinnedSetRef.current.add(id);
      store.pinHistory(id);
      return true;
    }
    if (!pin && currentlyPinned) {
      pinnedSetRef.current.delete(id);
      hydratedGenRef.current.delete(id);
      store.unpinHistory(id);
      return true;
    }
    return false;
  }, []);

  // 初始化与重建 IntersectionObserver + 被动 scroll 静置监听。
  useEffect(() => {
    if (!enabled) {
      observersRef.current.cleanupScroll?.();
      observersRef.current.left?.disconnect();
      observersRef.current.right?.disconnect();
      observersRef.current = {};
      clearScrollSettle();
      for (const entry of offscreenTimersRef.current.values()) {
        clearTimeout(entry.timer);
      }
      offscreenTimersRef.current.clear();
      const hadVisible = activeVisibleSetRef.current.size > 0 || graceVisibleSetRef.current.size > 0;
      activeVisibleSetRef.current.clear();
      graceVisibleSetRef.current.clear();
      if (hadVisible) {
        setVisibleVersion((v) => v + 1);
      }
      return;
    }

    if (typeof IntersectionObserver === 'undefined') {
      // jsdom / 无 IO 环境兜底：将全部候选项视作可见，仍受预算帽控制。
      const next = new Set(candidates.map((c) => c.id));
      const same =
        graceVisibleSetRef.current.size === 0 &&
        next.size === activeVisibleSetRef.current.size &&
        [...next].every((id) => activeVisibleSetRef.current.has(id));
      if (!same) {
        activeVisibleSetRef.current = next;
        graceVisibleSetRef.current.clear();
        setVisibleVersion((v) => v + 1);
      }
      return;
    }

    const leftRoot = leftRootRef.current;
    const rightRoot = rightRootRef.current;
    const prev = observersRef.current;
    if (prev.left && prev.right && prev.leftRoot === leftRoot && prev.rightRoot === rightRoot) {
      return;
    }
    prev.cleanupScroll?.();
    prev.left?.disconnect();
    prev.right?.disconnect();
    clearScrollSettle();

    const onPaneScroll = (): void => {
      isScrollingRef.current = true;
      if (scrollSettleTimerRef.current !== undefined) {
        clearTimeout(scrollSettleTimerRef.current);
      }
      scrollSettleTimerRef.current = setTimeout(() => {
        scrollSettleTimerRef.current = undefined;
        isScrollingRef.current = false;
        setVisibleVersion((v) => v + 1);
      }, SCROLL_SETTLE_MS);
    };

    const scrollRoots: HTMLElement[] = [];
    if (leftRoot) {
      leftRoot.addEventListener('scroll', onPaneScroll, { passive: true });
      scrollRoots.push(leftRoot);
    }
    if (rightRoot && rightRoot !== leftRoot) {
      rightRoot.addEventListener('scroll', onPaneScroll, { passive: true });
      scrollRoots.push(rightRoot);
    }
    const cleanupScroll = (): void => {
      for (const root of scrollRoots) {
        root.removeEventListener('scroll', onPaneScroll);
      }
    };

    const handleEntries: IntersectionObserverCallback = (entries) => {
      let changed = false;
      for (const entry of entries) {
        const sid = (entry.target as HTMLElement).dataset.mcCard;
        if (!sid) continue;
        if (entry.isIntersecting) {
          clearOffscreenTimer(sid);
          bumpGen(sid);
          const wasGrace = graceVisibleSetRef.current.delete(sid);
          const addedActive = !activeVisibleSetRef.current.has(sid);
          if (addedActive) {
            activeVisibleSetRef.current.add(sid);
          }
          if (wasGrace || addedActive) changed = true;
        } else {
          const wasActive = activeVisibleSetRef.current.delete(sid);
          if (wasActive || graceVisibleSetRef.current.has(sid)) {
            if (!graceVisibleSetRef.current.has(sid)) {
              graceVisibleSetRef.current.add(sid);
              changed = true;
            }
            const token = bumpGen(sid);
            clearOffscreenTimer(sid);
            const timer = setTimeout(() => {
              offscreenTimersRef.current.delete(sid);
              if ((genRef.current.get(sid) ?? 0) !== token) return;
              if (graceVisibleSetRef.current.delete(sid) && !isScrollingRef.current) {
                setVisibleVersion((v) => v + 1);
              }
            }, OFFSCREEN_UNPIN_GRACE_MS);
            offscreenTimersRef.current.set(sid, { timer, gen: token });
          }
        }
      }
      // 正在滚动时只更新 ref 可见集，待 scrollSettle 停稳后一次性触发水合，避免沿途卡片风暴。
      if (changed && !isScrollingRef.current) setVisibleVersion((v) => v + 1);
    };

    const makeObserver = (root: HTMLElement | null): IntersectionObserver =>
      new IntersectionObserver(handleEntries, {
        root,
        rootMargin: OBSERVER_ROOT_MARGIN,
        threshold: 0.01,
      });

    const leftObs = makeObserver(leftRoot);
    const rightObs = makeObserver(rightRoot);
    observersRef.current = { left: leftObs, right: rightObs, leftRoot, rightRoot, cleanupScroll };

    for (const rec of elementsRef.current.values()) {
      const targetObs = rec.pane === 'left' ? leftObs : rightObs;
      targetObs.observe(rec.el);
    }
  }, [enabled, candidates, leftRootRef, rightRootRef, clearOffscreenTimer, clearScrollSettle, bumpGen]);

  // 协调两级水合：活跃/全量卡走 pin + 预算帽，静态卡走轻量尾段队列（永不被对侧大卡饿死）。
  useEffect(() => {
    if (!enabled) {
      for (const id of [...pinnedSetRef.current]) {
        setPinned(id, false);
      }
      manualFullHydrateSetRef.current.clear();
      for (const id of [...offscreenTimersRef.current.keys()]) {
        clearOffscreenTimer(id);
      }
      setProtectedLiveTailIds(EMPTY_ID_SET);
      setDeferredIds((prev) => (prev.size === 0 ? prev : EMPTY_ID_SET));
      return;
    }

    const ioUnavailable = typeof IntersectionObserver === 'undefined';
    const hasTailBridge =
      typeof window !== 'undefined' && typeof window.cyberslots?.sessionMessagesTail === 'function';
    const allCandidateMap = new Map<string, LiveHydrationCandidate>();
    for (const cand of candidates) {
      allCandidateMap.set(cand.id, cand);
    }

    // 先清掉已离开展示集的过时可见标记与定时器。
    for (const id of [...activeVisibleSetRef.current]) {
      if (!allCandidateMap.has(id)) {
        activeVisibleSetRef.current.delete(id);
        clearOffscreenTimer(id);
      }
    }
    for (const id of [...graceVisibleSetRef.current]) {
      if (!allCandidateMap.has(id)) {
        graceVisibleSetRef.current.delete(id);
        clearOffscreenTimer(id);
      }
    }
    for (const id of [...manualFullHydrateSetRef.current]) {
      if (!allCandidateMap.has(id)) {
        manualFullHydrateSetRef.current.delete(id);
      }
    }

    // 滚动进行中不发起新的冷读盘/水合请求（静置定时器会在 <=140ms 后触发唯一一次收敛）。
    if (isScrollingRef.current) {
      for (const id of [...pinnedSetRef.current]) {
        if (!allCandidateMap.has(id)) {
          setPinned(id, false);
        }
      }
      return;
    }

    const fullCandidates: LiveHydrationCandidate[] = [];
    const tailCandidates: LiveHydrationCandidate[] = [];
    for (const cand of candidates) {
      const useTailPreview =
        hasTailBridge &&
        cand.preferTailPreview === true &&
        cand.id !== composerOwnerSessionId &&
        !manualFullHydrateSetRef.current.has(cand.id);
      if (useTailPreview) tailCandidates.push(cand);
      else fullCandidates.push(cand);
    }

    const { ordered: orderedFull, candidateMap: fullCandidateMap } = rankCandidates(
      fullCandidates,
      composerOwnerSessionId,
      activeVisibleSetRef.current,
      graceVisibleSetRef.current,
      ioUnavailable,
    );

    // 解除已离开全量候选集或彻底离屏的旧 pin。
    for (const id of [...pinnedSetRef.current]) {
      const stillVisible =
        ioUnavailable ||
        id === composerOwnerSessionId ||
        activeVisibleSetRef.current.has(id) ||
        graceVisibleSetRef.current.has(id);
      if (!fullCandidateMap.has(id) || !stillVisible) {
        setPinned(id, false);
      }
    }

    const selectTargetPins = (): {
      targetPins: Set<string>;
      skippedActiveIds: string[];
      skippedActiveForBytes: boolean;
    } => {
      const targetPins = new Set<string>();
      const skippedActiveIds: string[] = [];
      const stateSnapshot = useChatStore.getState();
      const stats = stateSnapshot.getResidentHistoryStats();
      // 只按已 pin 驻留集计预算，避免概览页/其他闲置会话残留的 evictableBytes 阻断当前实况视口水合。
      let projectedBytes = stats.pinnedBytes;
      let skippedActiveForBytes = false;

      for (const { cand, isGrace } of orderedFull) {
        const alreadyHydrated = stateSnapshot.ui[cand.id]?.hydrated === true;
        const isManual = manualFullHydrateSetRef.current.has(cand.id);
        if (!isManual && targetPins.size >= LIVE_MAX_PINNED_CARDS) {
          if (!isGrace) skippedActiveIds.push(cand.id);
          continue;
        }
        const alreadyResident = pinnedSetRef.current.has(cand.id) || alreadyHydrated;
        if (isGrace && projectedBytes > LIVE_PIN_BUDGET_BYTES) {
          continue;
        }
        if (!alreadyResident && !isManual && projectedBytes > LIVE_PIN_BUDGET_BYTES && targetPins.size > 0) {
          if (!isGrace) {
            skippedActiveForBytes = true;
            skippedActiveIds.push(cand.id);
          }
          continue;
        }
        targetPins.add(cand.id);
        if (!pinnedSetRef.current.has(cand.id) && !isHistoryPinned(cand.id)) {
          if (alreadyHydrated) {
            const uiMessages = stateSnapshot.ui[cand.id]?.messages;
            projectedBytes += uiMessages && uiMessages.length > 0 ? estimateTailBytes(uiMessages) : 512 * 1024;
          } else {
            // 新加入水合的卡保守计 0.5MB 增量预留，防止单帧同时放行太多未评估大历史。
            projectedBytes += 512 * 1024;
          }
        }
      }
      return { targetPins, skippedActiveIds, skippedActiveForBytes };
    };

    let { targetPins, skippedActiveIds, skippedActiveForBytes } = selectTargetPins();

    // 1. 取消超额或已被在屏卡挤出的 pin；若腾出了已 pin 字节，为被字节帽暂拦的在屏卡立即复算一次。
    let unpinnedAny = false;
    for (const id of [...pinnedSetRef.current]) {
      if (!targetPins.has(id)) {
        if (setPinned(id, false)) unpinnedAny = true;
      }
    }
    if (unpinnedAny && skippedActiveForBytes) {
      ({ targetPins, skippedActiveIds } = selectTargetPins());
    }

    // 2. 钉住目标全量集合并按需触发每代一次的 hydrateSession。
    const state = useChatStore.getState();
    for (const id of targetPins) {
      setPinned(id, true);
      const cand = fullCandidateMap.get(id);
      if (!cand) continue;
      const genKey = `${cand.id}:${cand.updatedAt}`;
      const isHydrated = state.ui[id]?.hydrated === true;
      if (!isHydrated && hydratedGenRef.current.get(id) !== genKey) {
        hydratedGenRef.current.set(id, genKey);
        state.hydrateSession(id);
      }
    }

    // 3. 轻量尾段预览通道：覆盖全部静态卡 + 超预算降级的活跃卡，永不被对侧大卡 24 MiB 预算锁死。
    if (hasTailBridge) {
      const protectedTail = new Set<string>();
      const leftTailActive: LiveHydrationCandidate[] = [];
      const rightTailActive: LiveHydrationCandidate[] = [];

      const pushTailCand = (cand: LiveHydrationCandidate, forceActive: boolean): void => {
        const isActive = forceActive || ioUnavailable || activeVisibleSetRef.current.has(cand.id);
        const isGrace = graceVisibleSetRef.current.has(cand.id);
        if (isActive || isGrace) {
          protectedTail.add(cand.id);
        }
        if (isActive) {
          if (cand.pane === 'left') leftTailActive.push(cand);
          else rightTailActive.push(cand);
        }
      };

      for (const cand of tailCandidates) {
        pushTailCand(cand, false);
      }
      for (const skippedId of skippedActiveIds) {
        const cand = fullCandidateMap.get(skippedId);
        if (cand) pushTailCand(cand, true);
      }

      leftTailActive.sort((a, b) => a.priority - b.priority);
      rightTailActive.sort((a, b) => a.priority - b.priority);
      const orderedTail = interleaveByPane(leftTailActive, rightTailActive);

      setProtectedLiveTailIds(protectedTail);
      for (let i = 0; i < orderedTail.length; i += 1) {
        const cand = orderedTail[i]!;
        const ui = state.ui[cand.id];
        const turnLimit = getLiveCardTurnLimit(cand.id);
        if (ui?.hydrated) {
          // 已在内存中的完整历史直接同步切出当前展开轮数的尾段（零 IPC），后续原历史被 LRU 回收也不闪回加载中。
          seedLiveTailFromMessages(cand.id, ui.messages, cand.updatedAt, turnLimit);
          continue;
        }
        requestLiveTail({
          sessionId: cand.id,
          updatedAt: cand.updatedAt,
          maxTurns: turnLimit,
          priority: i,
          force: false,
          isWanted: () =>
            ioUnavailable ||
            activeVisibleSetRef.current.has(cand.id) ||
            cand.id === composerOwnerRef.current,
        });
      }
      setDeferredIds((prev) => (prev.size === 0 ? prev : EMPTY_ID_SET));
    } else {
      setProtectedLiveTailIds(EMPTY_ID_SET);
      const nextDeferred: ReadonlySet<string> =
        skippedActiveIds.length > 0 ? new Set(skippedActiveIds) : EMPTY_ID_SET;
      setDeferredIds((prev) => (sameIdSet(prev, nextDeferred) ? prev : nextDeferred));
    }
  }, [enabled, candidates, composerOwnerSessionId, visibleVersion, tailInvalidationSeq, setPinned, clearOffscreenTimer]);

  // 组件卸载时彻底归零引用计数、Observer、scroll 监听与定时器。
  useEffect(() => {
    return () => {
      observersRef.current.cleanupScroll?.();
      observersRef.current.left?.disconnect();
      observersRef.current.right?.disconnect();
      observersRef.current = {};
      clearScrollSettle();
      for (const entry of offscreenTimersRef.current.values()) {
        clearTimeout(entry.timer);
      }
      offscreenTimersRef.current.clear();
      const store = useChatStore.getState();
      for (const id of [...pinnedSetRef.current]) {
        store.unpinHistory(id);
      }
      pinnedSetRef.current.clear();
      manualFullHydrateSetRef.current.clear();
      hydratedGenRef.current.clear();
      activeVisibleSetRef.current.clear();
      graceVisibleSetRef.current.clear();
      setProtectedLiveTailIds(EMPTY_ID_SET);
      resetLiveCardTurnLimits();
    };
  }, [clearScrollSettle]);

  const forceLoadCard = useCallback(
    (sessionId: string): void => {
      const cand = candidatesRef.current.find((c) => c.id === sessionId);
      const updatedAt = cand?.updatedAt ?? 0;
      const store = useChatStore.getState();
      const hasTailBridge =
        typeof window !== 'undefined' && typeof window.cyberslots?.sessionMessagesTail === 'function';
      const hasFullHydrateError = Boolean(store.ui[sessionId]?.hydrateError);

      if (hasTailBridge && !hasFullHydrateError && (cand?.preferTailPreview === true || sessionId !== composerOwnerRef.current)) {
        requestLiveTail({
          sessionId,
          updatedAt,
          maxTurns: getLiveCardTurnLimit(sessionId),
          priority: -1,
          force: true,
        });
        return;
      }

      manualFullHydrateSetRef.current.add(sessionId);
      setPinned(sessionId, true);
      hydratedGenRef.current.set(sessionId, `${sessionId}:${updatedAt}`);
      store.hydrateSession(sessionId, { force: true });
      setVisibleVersion((v) => v + 1);
      setDeferredIds((prev) => {
        if (!prev.has(sessionId)) return prev;
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
    },
    [setPinned],
  );

  const registerCardElement = useCallback(
    (
      sessionId: string,
      pane: HydrationPane,
      el: HTMLElement | null,
      removedEl?: HTMLElement | null,
    ): void => {
      const prev = elementsRef.current.get(sessionId);
      const obs = pane === 'left' ? observersRef.current.left : observersRef.current.right;
      if (!el) {
        // 仅当销毁的正是当前登记节点（且同侧）时才退订清理，避免跨泳道/跨区重挂载时旧卸载回调误杀新节点；
        // 不在此清理 activeVisibleSetRef / 触发 setVisibleVersion，以免内联 ref 重渲染（null → el）抹掉可见态。
        if (prev && prev.pane === pane && (!removedEl || prev.el === removedEl)) {
          obs?.unobserve(prev.el);
          elementsRef.current.delete(sessionId);
        }
        return;
      }
      if (prev && prev.el === el && prev.pane === pane) {
        return;
      }
      if (prev && prev.el !== el) {
        const prevObs = prev.pane === 'left' ? observersRef.current.left : observersRef.current.right;
        prevObs?.unobserve(prev.el);
      }
      elementsRef.current.set(sessionId, { pane, el });
      if (obs) {
        obs.observe(el);
      } else if (enabled && typeof IntersectionObserver === 'undefined') {
        activeVisibleSetRef.current.add(sessionId);
      }
    },
    [enabled],
  );

  const visibleIds = useMemo(
    () => new Set([...activeVisibleSetRef.current, ...graceVisibleSetRef.current]),
    [visibleVersion],
  );
  return { registerCardElement, visibleIds, deferredIds, forceLoadCard };
}
