import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';

import { useChatStore } from '../../store/chatStore';

export const LIVE_MAX_PINNED_CARDS = 16;
export const LIVE_PIN_BUDGET_BYTES = 24 * 1024 * 1024;
export const OFFSCREEN_UNPIN_GRACE_MS = 1200;
const OBSERVER_ROOT_MARGIN = '100px 0px';

export type HydrationPane = 'left' | 'right';

export interface LiveHydrationCandidate {
  id: string;
  updatedAt: number;
  pane: HydrationPane;
  priority: number;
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
 * - 按各自真实滚动容器（左区活跃台 / 右区成果流）建立 IntersectionObserver；
 * - 区分「当前真正在视口内（active）」与「离屏宽限保留（grace）」：在屏可见卡永远优先于
 *   离屏宽限卡，且左右双区交替排位，避免多列/大屏或单区卡片过多时饿死对侧滚动卡；
 * - 受 `LIVE_MAX_PINNED_CARDS` 与 `LIVE_PIN_BUDGET_BYTES`（经 `getResidentHistoryStats().pinnedBytes`）
 *   双重预算约束，不把未 pin 的可淘汰缓存算作可见卡的阻断额度；
 * - 离屏经 1200ms 宽限 + 代次令牌防抖动后释放 `unpinHistoryRef`；
 * - 每代 `(id, updatedAt)` 只做一次兜底 `hydrateSession`，并在 unmount 全量清 pin。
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
} {
  const { enabled, leftRootRef, rightRootRef, candidates, composerOwnerSessionId } = opts;
  const elementsRef = useRef<Map<string, { pane: HydrationPane; el: HTMLElement }>>(new Map());
  const activeVisibleSetRef = useRef<Set<string>>(new Set());
  const graceVisibleSetRef = useRef<Set<string>>(new Set());
  const [visibleVersion, setVisibleVersion] = useState(0);

  const pinnedSetRef = useRef<Set<string>>(new Set());
  const offscreenTimersRef = useRef<Map<string, { timer: ReturnType<typeof setTimeout>; gen: number }>>(new Map());
  const genRef = useRef<Map<string, number>>(new Map());
  const hydratedGenRef = useRef<Map<string, string>>(new Map());
  const observersRef = useRef<{
    left?: IntersectionObserver;
    right?: IntersectionObserver;
    leftRoot?: HTMLElement | null;
    rightRoot?: HTMLElement | null;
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

  // 初始化与重建 IntersectionObserver（当启用开关或两个滚动容器就绪/重挂时）。
  useEffect(() => {
    if (!enabled) {
      observersRef.current.left?.disconnect();
      observersRef.current.right?.disconnect();
      observersRef.current = {};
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
    prev.left?.disconnect();
    prev.right?.disconnect();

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
              if (graceVisibleSetRef.current.delete(sid)) {
                setVisibleVersion((v) => v + 1);
              }
            }, OFFSCREEN_UNPIN_GRACE_MS);
            offscreenTimersRef.current.set(sid, { timer, gen: token });
          }
        }
      }
      if (changed) setVisibleVersion((v) => v + 1);
    };

    const makeObserver = (root: HTMLElement | null): IntersectionObserver =>
      new IntersectionObserver(handleEntries, {
        root,
        rootMargin: OBSERVER_ROOT_MARGIN,
        threshold: 0.01,
      });

    const leftObs = makeObserver(leftRoot);
    const rightObs = makeObserver(rightRoot);
    observersRef.current = { left: leftObs, right: rightObs, leftRoot, rightRoot };

    for (const rec of elementsRef.current.values()) {
      const targetObs = rec.pane === 'left' ? leftObs : rightObs;
      targetObs.observe(rec.el);
    }
  }, [enabled, candidates, leftRootRef, rightRootRef, clearOffscreenTimer, bumpGen]);

  // 协调 pin 集合、预算帽与懒水合。
  useEffect(() => {
    if (!enabled) {
      for (const id of [...pinnedSetRef.current]) {
        setPinned(id, false);
      }
      for (const id of [...offscreenTimersRef.current.keys()]) {
        clearOffscreenTimer(id);
      }
      return;
    }

    const ioUnavailable = typeof IntersectionObserver === 'undefined';
    const { ordered, candidateMap } = rankCandidates(
      candidates,
      composerOwnerSessionId,
      activeVisibleSetRef.current,
      graceVisibleSetRef.current,
      ioUnavailable,
    );

    // 先解除已离开列表或彻底离屏（既不在 active 也不在 grace）的旧 pin，
    // 并顺便清掉已离开 candidates 的过时可见标记，防止占住集合。
    for (const id of [...activeVisibleSetRef.current]) {
      if (!candidateMap.has(id)) {
        activeVisibleSetRef.current.delete(id);
        clearOffscreenTimer(id);
      }
    }
    for (const id of [...graceVisibleSetRef.current]) {
      if (!candidateMap.has(id)) {
        graceVisibleSetRef.current.delete(id);
        clearOffscreenTimer(id);
      }
    }
    for (const id of [...pinnedSetRef.current]) {
      const stillVisible =
        ioUnavailable ||
        id === composerOwnerSessionId ||
        activeVisibleSetRef.current.has(id) ||
        graceVisibleSetRef.current.has(id);
      if (!candidateMap.has(id) || !stillVisible) {
        setPinned(id, false);
      }
    }

    const selectTargetPins = (): { targetPins: Set<string>; skippedActiveForBytes: boolean } => {
      const targetPins = new Set<string>();
      const stateSnapshot = useChatStore.getState();
      const stats = stateSnapshot.getResidentHistoryStats();
      // 只按已 pin 驻留集计预算，避免概览页/其他闲置会话残留的 evictableBytes 阻断当前实况视口水合。
      let projectedBytes = stats.pinnedBytes;
      let skippedActiveForBytes = false;

      for (const { cand, isGrace } of ordered) {
        if (targetPins.size >= LIVE_MAX_PINNED_CARDS) break;
        const alreadyResident = pinnedSetRef.current.has(cand.id) || stateSnapshot.ui[cand.id]?.hydrated;
        if (isGrace && projectedBytes > LIVE_PIN_BUDGET_BYTES) {
          continue;
        }
        if (!alreadyResident && projectedBytes > LIVE_PIN_BUDGET_BYTES && targetPins.size > 0) {
          if (!isGrace) skippedActiveForBytes = true;
          continue;
        }
        targetPins.add(cand.id);
        if (!pinnedSetRef.current.has(cand.id)) {
          // 新加入水合的卡保守计 0.5MB 增量预留，防止单帧同时放行太多未评估大历史。
          projectedBytes += 512 * 1024;
        }
      }
      return { targetPins, skippedActiveForBytes };
    };

    let { targetPins, skippedActiveForBytes } = selectTargetPins();

    // 1. 取消超额或已被在屏卡挤出的 pin；若腾出了已 pin 字节，为被字节帽暂拦的在屏卡立即复算一次。
    let unpinnedAny = false;
    for (const id of [...pinnedSetRef.current]) {
      if (!targetPins.has(id)) {
        if (setPinned(id, false)) unpinnedAny = true;
      }
    }
    if (unpinnedAny && skippedActiveForBytes) {
      ({ targetPins } = selectTargetPins());
    }

    // 2. 再钉住目标集合并按需触发每代一次的 hydrateSession。
    const state = useChatStore.getState();
    for (const id of targetPins) {
      setPinned(id, true);
      const cand = candidateMap.get(id);
      if (!cand) continue;
      const genKey = `${cand.id}:${cand.updatedAt}`;
      const isHydrated = state.ui[id]?.hydrated === true;
      if (!isHydrated && hydratedGenRef.current.get(id) !== genKey) {
        hydratedGenRef.current.set(id, genKey);
        state.hydrateSession(id);
      }
    }
  }, [enabled, candidates, composerOwnerSessionId, visibleVersion, setPinned, clearOffscreenTimer]);

  // 组件卸载时彻底归零引用计数、Observer 与定时器。
  useEffect(() => {
    return () => {
      observersRef.current.left?.disconnect();
      observersRef.current.right?.disconnect();
      observersRef.current = {};
      for (const entry of offscreenTimersRef.current.values()) {
        clearTimeout(entry.timer);
      }
      offscreenTimersRef.current.clear();
      const store = useChatStore.getState();
      for (const id of [...pinnedSetRef.current]) {
        store.unpinHistory(id);
      }
      pinnedSetRef.current.clear();
      hydratedGenRef.current.clear();
      activeVisibleSetRef.current.clear();
      graceVisibleSetRef.current.clear();
    };
  }, []);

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
  return { registerCardElement, visibleIds };
}
