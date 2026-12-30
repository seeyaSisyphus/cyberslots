/**
 * Renderer outbox bridge — thin mirror & IPC proxy to Main's authoritative OutboxStore.
 */

import { parseUntrustedWorkspaceError, resolveTrustTargetCwd } from '@shared/customAcp';
import { isMainOwnedQueueEventType } from '@shared/engineEventPerfPolicy';
import { isCustomAcpEngine } from '@shared/engines';
import type { ChatSelection, EngineEvent, EngineId, QueuedMessage, SessionMeta, SteerCancelResult } from '@shared/types';
import { useTrustStore } from './trustStore';
import { rlog } from '../log/logger';
import { isXAgentDispatchUnavailableError, XAGENT_DISPATCH_UNAVAILABLE } from '@shared/xagentDispatch';
import { showToast } from './toastStore';
import { translate } from '../i18n';
import { activeBypassRaceHostLockKey } from './raceStore';

export interface OutboxBridgeState {
  sessions: SessionMeta[];
  queues: Record<string, QueuedMessage[]>;
  settings?: { language?: string } | null;
}

type BridgeSet<S extends OutboxBridgeState> = (fn: (s: S) => Partial<S>) => void;
type BridgeGet<S extends OutboxBridgeState> = () => S & {
  steerQueued(sessionId: string, id: string): Promise<'steering' | 'moved' | 'head' | 'sent' | 'none'>;
};

let unsubOutboxSnapshot: (() => void) | undefined;
let unsubOutboxDispatchNotice: (() => void) | undefined;
const snapshotSeq = new Map<string, number>();

export function isMainOwnedQueueEvent(event: EngineEvent): boolean {
  return isMainOwnedQueueEventType(event.type);
}

export function resetOutboxBridgeForTest(): void {
  unsubOutboxSnapshot?.();
  unsubOutboxDispatchNotice?.();
  unsubOutboxSnapshot = undefined;
  unsubOutboxDispatchNotice = undefined;
  snapshotSeq.clear();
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
  unsubOutboxSnapshot?.();
  unsubOutboxDispatchNotice?.();
  unsubOutboxSnapshot = undefined;
  unsubOutboxDispatchNotice = undefined;
  if (typeof window === 'undefined') return;
  if (typeof window.cyberslots?.onOutboxSnapshot === 'function') {
    unsubOutboxSnapshot = window.cyberslots.onOutboxSnapshot((sessionId, items) => {
      applyOutboxSnapshot(set, sessionId, items);
    });
  }
  if (typeof window.cyberslots?.onOutboxDispatchNotice === 'function') {
    unsubOutboxDispatchNotice = window.cyberslots.onOutboxDispatchNotice(() => {
      showToast({ message: translate('xagentQueueUnavailable'), kind: 'warn' });
    });
  }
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
  extra?: {
    id?: string;
    source?: QueuedMessage['source'];
    cronTaskName?: string;
    goal?: boolean;
    xagentDispatch?: QueuedMessage['xagentDispatch'];
    sessionLinks?: QueuedMessage['sessionLinks'];
    webDebugCard?: QueuedMessage['webDebugCard'];
    resumeHeldQueue?: boolean;
    raceHandoffEligible?: boolean;
  },
  onError?: (error: unknown) => void,
): Promise<boolean> {
  const id = extra?.id ?? crypto.randomUUID();
  const seq = nextSnapshotSeq(sessionId);
  const optimistic: QueuedMessage = {
    id,
    text,
    attachments,
    selections: selections?.length ? selections : undefined,
    webDebugCard: extra?.webDebugCard,
    source: extra?.source,
    cronTaskName: extra?.cronTaskName,
    goal: extra?.goal,
    xagentDispatch: extra?.xagentDispatch,
    ...(extra?.sessionLinks?.length ? { sessionLinks: extra.sessionLinks } : {}),
    createdAt: Date.now(),
  };
  let prevQueue: QueuedMessage[] | undefined;
  set((s) => {
    prevQueue = s.queues[sessionId];
    return {
      queues: { ...s.queues, [sessionId]: [...(prevQueue ?? []), optimistic] },
    } as Partial<S>;
  });

  const bypassRaceHostLockKey = activeBypassRaceHostLockKey(sessionId);
  return window.cyberslots
    .outboxEnqueue({
      sessionId,
      id,
      text,
      attachments,
      selections: selections?.length ? selections : undefined,
      webDebugCard: extra?.webDebugCard,
      source: extra?.source,
      cronTaskName: extra?.cronTaskName,
      goal: extra?.goal,
      xagentDispatch: extra?.xagentDispatch,
      ...(extra?.sessionLinks?.length ? { sessionLinks: extra.sessionLinks } : {}),
      ...(extra?.resumeHeldQueue ? { resumeHeldQueue: true } : {}),
      ...(extra?.raceHandoffEligible ? { raceHandoffEligible: true } : {}),
      ...(bypassRaceHostLockKey ? { bypassRaceHostLockKey } : {}),
    })
    .then((res) => {
      applyIfCurrentSeq(set, sessionId, seq, res.items);
      if (res.error) {
        showToast({ message: res.error, kind: 'error' });
        return false;
      }
      return true;
    })
    .catch((err) => {
      if (isXAgentDispatchUnavailableError(err)) {
        showToast({ message: translate('xagentUnavailable'), kind: 'warn' });
      } else {
        const msg = err instanceof Error ? err.message : String(err ?? '');
        const clean = msg.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim();
        if (clean) showToast({ message: clean, kind: 'error' });
      }
      handleBridgeFailure(set, sessionId, prevQueue, seq, 'outboxEnqueue', err);
      onError?.(err);
      return false;
    });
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
    const parsed = parseUntrustedWorkspaceError(res.error);
    if (meta?.engine) {
      const matchedParsed = parsed && parsed.engine === meta.engine ? parsed : null;
      const targetCwd = matchedParsed?.cwd ?? resolveTrustTargetCwd(meta.engine as EngineId, meta.chatMode, meta.cwd);
      const profileId =
        matchedParsed?.profileId ?? (isCustomAcpEngine(meta.engine) && meta.customAcpEngineId ? meta.customAcpEngineId : undefined);
      if (targetCwd) {
        useTrustStore.getState().requestTrust({
          engine: meta.engine as EngineId,
          cwd: targetCwd,
          ...(profileId ? { profileId } : {}),
          resume: () => get().steerQueued(sessionId, id).then(() => undefined),
        });
      }
    }
    return 'none';
  }

  if (res.outcome === 'dispatched') return 'sent';
  if (res.outcome === 'steered') return 'steering';
  if (res.outcome === 'rejected') {
    if (res.fallbackToQueue === 'moved') return 'moved';
    if (res.fallbackToQueue === 'head') return 'head';
    if (res.error === XAGENT_DISPATCH_UNAVAILABLE) showToast({ message: translate('xagentQueueUnavailable'), kind: 'warn' });
  else if (res.error) rlog.warn('chat', 'outboxSteer rejected', { sessionId, error: res.error });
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
