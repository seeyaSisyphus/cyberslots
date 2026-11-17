/**
 * Renderer outbox bridge — thin mirror & IPC proxy when Main owns the outbox
 * (`window.cyberslots?.mainOwnedOutbox === true`).
 *
 * Legacy unit tests that mock `window.cyberslots` via Proxy (without
 * `mainOwnedOutbox: true`) keep the in-store fallback in `chatStore.ts`.
 */

import type { ChatSelection, EngineEvent, EngineId, QueuedMessage, SessionMeta, SteerCancelResult } from '@shared/types';
import { toRemoteSelectionRefs } from '@shared/selectionChips';
import { projectQueuedAttachments } from './queueAttachments';
import { useTrustStore } from './trustStore';
import { rlog } from '../log/logger';

export interface OutboxBridgeState {
  sessions: SessionMeta[];
  queues: Record<string, QueuedMessage[]>;
  settings?: { language?: string } | null;
}

type BridgeSet<S extends OutboxBridgeState> = (fn: (s: S) => Partial<S>) => void;
type BridgeGet<S extends OutboxBridgeState> = () => S & {
  steerQueued(sessionId: string, id: string): Promise<'steering' | 'moved' | 'head' | 'sent' | 'none'>;
};

const OUTBOX_DEBOUNCE = 300;
const QUEUE_SYNC_DEBOUNCE = 150;
let outboxTimer: ReturnType<typeof setTimeout> | undefined;
let queueSyncTimer: ReturnType<typeof setTimeout> | undefined;
let unsubOutboxSnapshot: (() => void) | undefined;
const snapshotSeq = new Map<string, number>();

export function isMainOwnedOutbox(): boolean {
  return typeof window !== 'undefined' && window.cyberslots?.mainOwnedOutbox === true;
}

const MAIN_OWNED_QUEUE_EVENTS = new Set<string>([
  'cron.enqueue',
  'remote.enqueue',
  'remote.steer',
  'remote.remove',
  'remote.move',
]);

export function isMainOwnedQueueEvent(event: EngineEvent): boolean {
  return isMainOwnedOutbox() && MAIN_OWNED_QUEUE_EVENTS.has(event.type);
}

export function resetOutboxBridgeForTest(): void {
  if (outboxTimer) {
    clearTimeout(outboxTimer);
    outboxTimer = undefined;
  }
  if (queueSyncTimer) {
    clearTimeout(queueSyncTimer);
    queueSyncTimer = undefined;
  }
  unsubOutboxSnapshot?.();
  unsubOutboxSnapshot = undefined;
  snapshotSeq.clear();
}

export function flushOutboxPersist<S extends OutboxBridgeState>(get: () => S): void {
  if (isMainOwnedOutbox()) return;
  if (outboxTimer) {
    clearTimeout(outboxTimer);
    outboxTimer = undefined;
  }
  const outbox = get().queues;
  const save = window.cyberslots?.outboxSave;
  if (typeof save !== 'function') return;
  void save(outbox).catch((err) =>
    rlog.error('chat', 'outbox save failed', { sessions: Object.keys(outbox).length }, err),
  );
}

export function scheduleOutboxPersist<S extends OutboxBridgeState>(get: () => S): void {
  if (isMainOwnedOutbox()) return;
  if (outboxTimer) return;
  outboxTimer = setTimeout(() => {
    outboxTimer = undefined;
    flushOutboxPersist(get);
  }, OUTBOX_DEBOUNCE);
}

export function flushQueueSync<S extends OutboxBridgeState>(get: () => S): void {
  if (isMainOwnedOutbox()) return;
  if (queueSyncTimer) {
    clearTimeout(queueSyncTimer);
    queueSyncTimer = undefined;
  }
  const lang: 'zh' | 'en' = get().settings?.language === 'en' ? 'en' : 'zh';
  const entries = Object.entries(get().queues).map(([sessionId, items]) => ({
    sessionId,
    items: items.map((q) => {
      const selections = toRemoteSelectionRefs(q.selections, lang);
      return {
        id: q.id,
        text: q.text,
        ...projectQueuedAttachments(q.attachments),
        ...(selections ? { selections } : {}),
        steering: q.steering || undefined,
        steerAcked: q.steerAcked === false ? false : undefined,
        goal: q.goal || undefined,
      };
    }),
  }));
  try {
    window.cyberslots.remoteQueueSync(entries);
  } catch {
    /* 推送失败静默（下次队列变更再推） */
  }
}

export function scheduleQueueSync<S extends OutboxBridgeState>(get: () => S): void {
  if (isMainOwnedOutbox()) return;
  if (queueSyncTimer) return;
  queueSyncTimer = setTimeout(() => {
    queueSyncTimer = undefined;
    flushQueueSync(get);
  }, QUEUE_SYNC_DEBOUNCE);
}

function nextSnapshotSeq(sessionId: string): number {
  const next = (snapshotSeq.get(sessionId) ?? 0) + 1;
  snapshotSeq.set(sessionId, next);
  return next;
}

function setSessionQueue<S extends OutboxBridgeState>(set: BridgeSet<S>, sessionId: string, items: QueuedMessage[] | undefined): void {
  set((s) => {
    const normalized = items ?? [];
    if (normalized.length === 0) {
      if (!(sessionId in s.queues)) return {};
      const next = { ...s.queues };
      delete next[sessionId];
      return { queues: next } as Partial<S>;
    }
    return { queues: { ...s.queues, [sessionId]: normalized } } as Partial<S>;
  });
}

function applyIfCurrentSeq<S extends OutboxBridgeState>(
  set: BridgeSet<S>,
  sessionId: string,
  seq: number,
  items: QueuedMessage[] | undefined,
): void {
  if (!items) return;
  if (snapshotSeq.get(sessionId) !== seq) return;
  setSessionQueue(set, sessionId, items);
}

export function applyOutboxSnapshot<S extends OutboxBridgeState>(set: BridgeSet<S>, sessionId: string, items: QueuedMessage[]): void {
  nextSnapshotSeq(sessionId);
  setSessionQueue(set, sessionId, items);
}

export function bindOutboxSnapshotListener<S extends OutboxBridgeState>(set: BridgeSet<S>): void {
  if (!isMainOwnedOutbox()) return;
  unsubOutboxSnapshot?.();
  unsubOutboxSnapshot = window.cyberslots.onOutboxSnapshot((sessionId, items) => {
    applyOutboxSnapshot(set, sessionId, items);
  });
}

function handleBridgeFailure<S extends OutboxBridgeState>(
  set: BridgeSet<S>,
  sessionId: string,
  prevQueue: QueuedMessage[] | undefined,
  seqAtSend: number,
  opLabel: string,
  err: unknown,
): void {
  rlog.error('chat', `${opLabel} ipc failed`, { sessionId }, err);
  if (snapshotSeq.get(sessionId) === seqAtSend) {
    setSessionQueue(set, sessionId, prevQueue);
  }
  const load = window.cyberslots?.outboxLoad;
  if (typeof load !== 'function') return;
  void load()
    .then((all) => {
      if (snapshotSeq.get(sessionId) !== seqAtSend || !all || typeof all !== 'object') return;
      setSessionQueue(set, sessionId, (all as Record<string, QueuedMessage[]>)[sessionId]);
    })
    .catch((loadErr) => rlog.error('chat', 'outbox resync failed', { sessionId }, loadErr));
}

export function bridgeEnqueue<S extends OutboxBridgeState>(
  set: BridgeSet<S>,
  sessionId: string,
  text: string,
  attachments?: string[],
  selections?: ChatSelection[],
  extra?: { id?: string; source?: QueuedMessage['source']; cronTaskName?: string; goal?: boolean },
): void {
  const id = extra?.id ?? crypto.randomUUID();
  const seq = nextSnapshotSeq(sessionId);
  const optimistic: QueuedMessage = {
    id,
    text,
    attachments,
    selections: selections?.length ? selections : undefined,
    source: extra?.source,
    cronTaskName: extra?.cronTaskName,
    goal: extra?.goal,
    createdAt: Date.now(),
  };
  let prevQueue: QueuedMessage[] | undefined;
  set((s) => {
    prevQueue = s.queues[sessionId];
    return {
      queues: { ...s.queues, [sessionId]: [...(prevQueue ?? []), optimistic] },
    } as Partial<S>;
  });

  void window.cyberslots
    .outboxEnqueue({
      sessionId,
      id,
      text,
      attachments,
      selections: selections?.length ? selections : undefined,
      source: extra?.source,
      cronTaskName: extra?.cronTaskName,
      goal: extra?.goal,
    })
    .then((res) => applyIfCurrentSeq(set, sessionId, seq, res.items))
    .catch((err) => handleBridgeFailure(set, sessionId, prevQueue, seq, 'outboxEnqueue', err));
}

export function bridgeRemoveQueued<S extends OutboxBridgeState>(set: BridgeSet<S>, sessionId: string, id: string): void {
  const seq = nextSnapshotSeq(sessionId);
  let prevQueue: QueuedMessage[] | undefined;
  set((s) => {
    prevQueue = s.queues[sessionId];
    const next = (prevQueue ?? []).filter((q) => q.id !== id || q.steering === true);
    if (next.length === 0) {
      if (!(sessionId in s.queues)) return {};
      const cloned = { ...s.queues };
      delete cloned[sessionId];
      return { queues: cloned } as Partial<S>;
    }
    return { queues: { ...s.queues, [sessionId]: next } } as Partial<S>;
  });

  void window.cyberslots
    .outboxRemove(sessionId, id)
    .then((res) => applyIfCurrentSeq(set, sessionId, seq, res.items))
    .catch((err) => handleBridgeFailure(set, sessionId, prevQueue, seq, 'outboxRemove', err));
}

export function bridgeMoveQueued<S extends OutboxBridgeState>(
  set: BridgeSet<S>,
  get: () => S,
  sessionId: string,
  from: number,
  to: number,
): void {
  const prevQueue = get().queues[sessionId];
  const list = prevQueue ?? [];
  if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) return;
  const moving = list[from];
  if (!moving) return;

  const seq = nextSnapshotSeq(sessionId);
  set((s) => {
    const cur = [...(s.queues[sessionId] ?? [])];
    if (from < 0 || from >= cur.length || to < 0 || to >= cur.length) return {};
    const [picked] = cur.splice(from, 1);
    if (!picked) return {};
    cur.splice(to, 0, picked);
    return { queues: { ...s.queues, [sessionId]: cur } } as Partial<S>;
  });

  void window.cyberslots
    .outboxMove(sessionId, moving.id, to)
    .then((res) => applyIfCurrentSeq(set, sessionId, seq, res.items))
    .catch((err) => handleBridgeFailure(set, sessionId, prevQueue, seq, 'outboxMove', err));
}

export async function bridgeSteerQueued<S extends OutboxBridgeState>(
  get: BridgeGet<S>,
  set: BridgeSet<S>,
  sessionId: string,
  id: string,
): Promise<'steering' | 'moved' | 'head' | 'sent' | 'none'> {
  if (get().sessions.find((m) => m.id === sessionId)?.archived) return 'none';
  const item = (get().queues[sessionId] ?? []).find((q) => q.id === id);
  if (!item) return 'none';
  if (item.steering) return 'steering';

  let res;
  try {
    res = await window.cyberslots.outboxSteer(sessionId, id);
  } catch (err) {
    rlog.error('chat', 'outboxSteer ipc failed', { sessionId }, err);
    return 'none';
  }
  if (res.items) applyOutboxSnapshot(set, sessionId, res.items);

  if (res.error?.includes('UNTRUSTED_WORKSPACE')) {
    const meta = get().sessions.find((x) => x.id === sessionId);
    if (meta?.cwd) {
      useTrustStore.getState().requestTrust({
        engine: meta.engine as EngineId,
        cwd: meta.cwd,
        resume: () => get().steerQueued(sessionId, id).then(() => undefined),
      });
    }
    return 'none';
  }

  if (res.outcome === 'dispatched') return 'sent';
  if (res.outcome === 'steered') return 'steering';
  if (res.outcome === 'rejected') {
    if (res.fallbackToQueue === 'moved') return 'moved';
    if (res.fallbackToQueue === 'head') return 'head';
    if (res.error) rlog.warn('chat', 'outboxSteer rejected', { sessionId, error: res.error });
    return 'none';
  }
  return 'none';
}

export async function bridgeCancelSteer<S extends OutboxBridgeState>(
  set: BridgeSet<S>,
  sessionId: string,
  id: string,
): Promise<SteerCancelResult | 'none'> {
  let res;
  try {
    res = await window.cyberslots.outboxCancelSteer(sessionId, id);
  } catch (err) {
    rlog.error('chat', 'outboxCancelSteer ipc failed', { sessionId }, err);
    return 'unknown';
  }
  if (res.items) applyOutboxSnapshot(set, sessionId, res.items);
  if (res.outcome === 'not-found') return 'none';
  return res.cancelResult ?? 'unknown';
}
