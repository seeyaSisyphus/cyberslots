import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { useEnterLeave } from '../../hooks/useEnterLeave';
import { useRailExpanded } from '../../hooks/useRailExpanded';
import type { RemoteMessage, RemoteQueueConsumedItem } from '../../rpc/protocol';
import type { QueuedMessage } from '../../store/remoteStore';
import type { SessionSharedRefs } from './sessionSharedRefs';

export interface UseQueueTransitionsParams {
  sessionId: string;
  queue: QueuedMessage[] | undefined;
  consumedQueuedList: RemoteQueueConsumedItem[] | undefined;
  dismissConsumedQueued: (sessionId: string, ids: string[]) => void;
  setPending: Dispatch<SetStateAction<RemoteMessage[]>>;
  refs: SessionSharedRefs;
  syncState: 'idle' | 'syncing' | 'error';
}

export interface UseQueueTransitionsResult {
  queueExpanded: boolean;
  setQueueExpanded: Dispatch<SetStateAction<boolean>>;
  steeringId: string | null;
  setSteeringId: Dispatch<SetStateAction<string | null>>;
  cancellingId: string | null;
  setCancellingId: Dispatch<SetStateAction<string | null>>;
  steerBridgeSkipRef: MutableRefObject<Set<string>>;
  queued: QueuedMessage[];
  leavingIds: ReadonlySet<string>;
  dispatchedIdsRef: MutableRefObject<Set<string>>;
  curQueueIds: ReadonlySet<string>;
  queueVis: { mounted: boolean; leaving: boolean };
  syncVis: { mounted: boolean; leaving: boolean };
  shownQueue: QueuedMessage[];
  displayQueue: QueuedMessage[];
  queueBump: number;
  lastQueueRef: MutableRefObject<QueuedMessage[]>;
  prevQueueLenRef: MutableRefObject<number>;
}

export function useQueueTransitions({
  sessionId,
  queue,
  consumedQueuedList,
  dismissConsumedQueued,
  setPending,
  refs,
  syncState,
}: UseQueueTransitionsParams): UseQueueTransitionsResult {
  // 队列行条默认展开；用户手动收起后按 session 持久化，入队/新批次不再自动重开。
  const { open: queueExpanded, setExpanded: setQueueExpanded } = useRailExpanded({
    sessionId,
    railId: 'queue',
    defaultExpanded: true,
  });
  const [steeringId, setSteeringId] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const steerBridgeSkipRef = useRef<Set<string>>(new Set());

  const queued = queue ?? [];
  const [leavingIds, setLeavingIds] = useState<ReadonlySet<string>>(() => new Set<string>());
  const dispatchedIdsRef = useRef<Set<string>>(new Set());
  const prevQueueRef = useRef<QueuedMessage[]>(queued);
  const queueSessionRef = useRef(sessionId);

  const curQueueIds = useMemo(() => new Set(queued.map((q) => q.id)), [queued]);
  const hasTransientRemoved =
    queueSessionRef.current === sessionId && prevQueueRef.current.some((q) => !curQueueIds.has(q.id));
  const queueVis = useEnterLeave(queued.length > 0 || leavingIds.size > 0 || hasTransientRemoved, 240);
  const syncVis = useEnterLeave(syncState !== 'idle', 200);

  const lastQueueRef = useRef(queued);
  if (queued.length > 0) lastQueueRef.current = queued;
  const shownQueue = queued.length > 0 ? queued : lastQueueRef.current;

  const leavingRowsRef = useRef<Map<string, { item: QueuedMessage; index: number }>>(new Map());
  const leaveTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const prevQueueLenRef = useRef(queued.length);

  useEffect(() => {
    setCancellingId(null);
    setSteeringId(null);
  }, [sessionId]);

  useEffect(
    () => () => {
      for (const timer of leaveTimersRef.current.values()) clearTimeout(timer);
      leaveTimersRef.current.clear();
    },
    [],
  );

  useLayoutEffect(() => {
    if (queueSessionRef.current !== sessionId) {
      queueSessionRef.current = sessionId;
      prevQueueRef.current = queued;
      lastQueueRef.current = queued;
      prevQueueLenRef.current = queued.length;
      leavingRowsRef.current.clear();
      for (const timer of leaveTimersRef.current.values()) clearTimeout(timer);
      leaveTimersRef.current.clear();
      setLeavingIds(new Set());
      return;
    }
    const prev = prevQueueRef.current;
    const curIds = new Set(queued.map((q) => q.id));
    const removed = prev.filter((q) => !curIds.has(q.id));
    if (removed.length > 0) {
      for (const q of removed) {
        // 仅已委托桌面 Outbox 的 synced 项存在「队列快照先于消息 refetch 消失」空窗，才做桥接气泡；
        // 非 synced 本机项只在 refetch 命中真实消息后移除，禁止在无真实回显时伪造桥接气泡。
        if (!q.steering || !q.synced || steerBridgeSkipRef.current.has(q.id)) continue;
        if (
          refs.windowRef.current.items.some(
            (m) => m.id === q.id || (m.kind === 'user' && m.text === q.text && m.createdAt >= q.createdAt - 60_000),
          )
        ) {
          continue;
        }
        const bridgeId = `steer-${q.id}`;
        setPending((p) =>
          p.some((x) => x.id === bridgeId || (x.kind === 'user' && x.text === q.text))
            ? p
            : [...p, { kind: 'user', id: bridgeId, turnId: -1, text: q.text, createdAt: q.createdAt || Date.now(), imageCount: q.imageCount, documentCount: q.documentCount, fileAttachments: q.fileAttachments, ...(q.selections?.length ? { selections: q.selections } : {}), ...(q.webDebugCard ? { webDebugCard: q.webDebugCard } : {}), ...(q.xagentDispatch ? { xagentDispatch: q.xagentDispatch } : {}), ...(q.sessionLinks?.length ? { sessionLinks: q.sessionLinks } : {}) }],
        );
      }
      const removedIds = removed.map((q) => q.id);
      removed.forEach((q) => leavingRowsRef.current.set(q.id, { item: q, index: prev.indexOf(q) }));
      setLeavingIds((prevIds) => {
        const next = new Set(prevIds);
        for (const id of removedIds) next.add(id);
        return next;
      });
      for (const id of removedIds) {
        const existing = leaveTimersRef.current.get(id);
        if (existing) clearTimeout(existing);
        const timer = setTimeout(() => {
          leaveTimersRef.current.delete(id);
          leavingRowsRef.current.delete(id);
          dispatchedIdsRef.current.delete(id);
          setLeavingIds((prevIds) => {
            const next = new Set(prevIds);
            next.delete(id);
            return next;
          });
        }, 220);
        leaveTimersRef.current.set(id, timer);
      }
    }
    const restoredIds = [...leaveTimersRef.current.keys()].filter((id) => curIds.has(id));
    if (restoredIds.length > 0) {
      for (const id of restoredIds) {
        const timer = leaveTimersRef.current.get(id);
        if (timer) clearTimeout(timer);
        leaveTimersRef.current.delete(id);
        leavingRowsRef.current.delete(id);
      }
      setLeavingIds((prevIds) => {
        const next = new Set(prevIds);
        for (const id of restoredIds) next.delete(id);
        return next;
      });
    }
    prevQueueRef.current = queued;
  }, [queued, sessionId, refs, setPending]);

  const consumedInitRef = useRef<string | null>(null);
  useEffect(() => {
    if (consumedInitRef.current !== sessionId) {
      consumedInitRef.current = sessionId;
      if (consumedQueuedList?.length) dismissConsumedQueued(sessionId, consumedQueuedList.map((x) => x.id));
      return;
    }
    if (!consumedQueuedList?.length) return;
    const dismissIds: string[] = [];
    for (const item of consumedQueuedList) {
      dismissIds.push(item.id);
      dispatchedIdsRef.current.add(item.id);
      if (refs.windowRef.current.items.some((m) => m.id === item.id)) continue;
      const bridgeId = `disp-${item.id}`;
      setPending((p) =>
        p.some((x) => x.id === bridgeId || (x.kind === 'user' && x.text === item.text))
          ? p
          : [...p, { kind: 'user', id: bridgeId, turnId: -1, text: item.text, createdAt: Date.now(), imageCount: item.imageCount, documentCount: item.documentCount, fileAttachments: item.fileAttachments, ...(item.selections?.length ? { selections: item.selections } : {}), ...(item.webDebugCard ? { webDebugCard: item.webDebugCard } : {}), ...(item.xagentDispatch ? { xagentDispatch: item.xagentDispatch } : {}), ...(item.sessionLinks?.length ? { sessionLinks: item.sessionLinks } : {}), sentAsGoal: item.goal || undefined }],
      );
    }
    dismissConsumedQueued(sessionId, dismissIds);
  }, [consumedQueuedList, sessionId, dismissConsumedQueued, refs, setPending]);

  const displayQueue = useMemo(() => {
    const hasLeaving = leavingIds.size > 0;
    const hasTransient = queueSessionRef.current === sessionId && prevQueueRef.current.some((q) => !curQueueIds.has(q.id));
    if (!hasLeaving && !hasTransient) return shownQueue;
    const rows = [...shownQueue];
    const present = new Set(rows.map((q) => q.id));
    const extrasMap = new Map<string, { item: QueuedMessage; index: number }>();
    for (const [id, info] of leavingRowsRef.current.entries()) {
      if (!present.has(id)) extrasMap.set(id, info);
    }
    if (queueSessionRef.current === sessionId) {
      for (const item of prevQueueRef.current) {
        if (!present.has(item.id) && !curQueueIds.has(item.id) && !extrasMap.has(item.id)) {
          extrasMap.set(item.id, { item, index: prevQueueRef.current.indexOf(item) });
        }
      }
    }
    if (extrasMap.size === 0) return shownQueue;
    const extras = [...extrasMap.values()].sort((a, b) => a.index - b.index);
    for (const extra of extras) {
      const insertAt = Math.min(extra.index, rows.length);
      rows.splice(insertAt, 0, extra.item);
      present.add(extra.item.id);
    }
    return rows;
  }, [shownQueue, queued, leavingIds, curQueueIds, sessionId]);

  const [queueBump, setQueueBump] = useState(0);
  useEffect(() => {
    if (queued.length > prevQueueLenRef.current) {
      setQueueBump((n) => n + 1);
    }
    prevQueueLenRef.current = queued.length;
  }, [queued.length]);

  return {
    queueExpanded,
    setQueueExpanded,
    steeringId,
    setSteeringId,
    cancellingId,
    setCancellingId,
    steerBridgeSkipRef,
    queued,
    leavingIds,
    dispatchedIdsRef,
    curQueueIds,
    queueVis,
    syncVis,
    shownQueue,
    displayQueue,
    queueBump,
    lastQueueRef,
    prevQueueLenRef,
  };
}
