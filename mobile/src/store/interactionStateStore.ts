/**
 * mobile interactionStateStore — 设备本地交互状态中心（独立 localStorage）。
 *
 * 严禁复用 dualStorage：它的任意 key 写删都会重写 remote 凭据 Cookie。
 * Rail 快照按 hostId 分域；移动端没有完整权威会话集合，故只做删除成功清理 + LRU，
 * 绝不按 session.list 对账。storage 事件按 entry 时间合并，防 stale 标签页整表覆盖。
 */

import { create } from 'zustand';

import {
  backupCorruptInteractionValue,
  createInteractionClock,
  emptyRailOpenSnapshot,
  forgetRailOpenSession,
  mergeRailOpenSnapshots,
  parseRailOpenSnapshot,
  pruneRailOpenSessions,
  RAIL_OPEN_STORAGE_KEY,
  railOpenLatestTimestamp,
  readRailOpenStorage,
  serializeRailOpenSnapshot,
  setRailOpen,
  writeRailOpenStorage,
  type InteractionKeyValueStorage,
  type RailOpenSnapshot,
} from '@shared/interactionState';
import { mlog } from '../log/logger';

const interactionClock = createInteractionClock();
const storage: InteractionKeyValueStorage = {
  getItem: (key) => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
  removeItem: (key) => localStorage.removeItem(key),
};

let railWritable = true;
let railFutureVersion = false;
let railDirty = false;
let warnedRead = false;
let warnedWrite = false;
let storageSyncActive = false;

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function warnRead(message: string, err?: unknown): void {
  if (warnedRead) return;
  warnedRead = true;
  mlog.warn('ui', message, { key: RAIL_OPEN_STORAGE_KEY, ...(err ? { error: errorDetail(err) } : {}) });
}

function warnWrite(message: string, err?: unknown): void {
  if (warnedWrite) return;
  warnedWrite = true;
  mlog.warn('ui', message, { key: RAIL_OPEN_STORAGE_KEY, ...(err ? { error: errorDetail(err) } : {}) });
}

function hostKey(hostId: string): string {
  return hostId || 'unpaired';
}

function readInitialSnapshot(): RailOpenSnapshot {
  const result = readRailOpenStorage(storage);
  if (result.status === 'read-threw' || result.status === 'future-version') {
    railWritable = false;
    railFutureVersion = result.status === 'future-version';
    warnRead(`mobile rail interaction state is read-only (${result.status})`);
    return emptyRailOpenSnapshot();
  }
  railFutureVersion = false;
  if (result.status === 'corrupt' && !backupCorruptInteractionValue(storage, result.raw)) {
    railWritable = false;
    warnRead('mobile rail interaction state corrupt backup failed; storage is read-only');
    return emptyRailOpenSnapshot();
  }
  railWritable = true;
  warnedRead = false;
  interactionClock.observe(railOpenLatestTimestamp(result.snapshot));
  return result.snapshot;
}

function persistRailMutation(
  mutate: (snapshot: RailOpenSnapshot) => RailOpenSnapshot,
  current: RailOpenSnapshot,
  force = false,
): RailOpenSnapshot {
  const optimistic = mutate(current);
  if (!force && optimistic === current && (railWritable || railFutureVersion)) return current;
  const wasDirty = railDirty;
  railDirty = true;
  if (!railWritable && railFutureVersion) return optimistic;

  const latest = readRailOpenStorage(storage);
  if (latest.status === 'read-threw' || latest.status === 'future-version') {
    railWritable = false;
    railFutureVersion = latest.status === 'future-version';
    warnRead(`mobile rail interaction state is read-only (${latest.status})`);
    return optimistic;
  }
  railFutureVersion = false;
  railWritable = true;
  if (latest.status === 'corrupt' && !backupCorruptInteractionValue(storage, latest.raw)) {
    railWritable = false;
    warnRead('mobile rail interaction state corrupt backup failed; storage is read-only');
    return optimistic;
  }
  const base = wasDirty || latest.status === 'corrupt' ? mergeRailOpenSnapshots(latest.snapshot, current) : latest.snapshot;
  const next = mutate(base);
  if (!writeRailOpenStorage(storage, next)) {
    warnWrite('mobile rail interaction state write failed; keeping in-memory changes');
    return next;
  }
  railDirty = false;
  railWritable = true;
  warnedWrite = false;
  return next;
}

interface MobileInteractionState {
  railSnapshot: RailOpenSnapshot;
  setRailExpanded: (hostId: string, sessionId: string, feature: string, value: boolean, instanceKey?: string) => void;
  forgetSession: (hostId: string, sessionId: string) => void;
}

export const useMobileInteractionStateStore = create<MobileInteractionState>((set, get) => ({
  railSnapshot: readInitialSnapshot(),

  setRailExpanded(hostId, sessionId, feature, value, instanceKey) {
    const host = hostKey(hostId);
    const next = persistRailMutation(
      (snapshot) => pruneRailOpenSessions(
        setRailOpen(snapshot, host, sessionId, feature, value, interactionClock.next(Date.now()), instanceKey),
        host,
      ),
      get().railSnapshot,
    );
    if (next !== get().railSnapshot) set({ railSnapshot: next });
  },

  forgetSession(hostId, sessionId) {
    const host = hostKey(hostId);
    const next = persistRailMutation((snapshot) => forgetRailOpenSession(snapshot, host, sessionId, interactionClock.next(Date.now())), get().railSnapshot);
    if (next !== get().railSnapshot) set({ railSnapshot: next });
  },
}));

export function forgetMobileInteractionSession(hostId: string, sessionId: string): void {
  useMobileInteractionStateStore.getState().forgetSession(hostId, sessionId);
}

/** App 启动时幂等接线；另一个标签页的 stale 快照不得整表覆盖本标签更新。 */
export function initMobileInteractionStorageSync(): () => void {
  if (storageSyncActive || typeof window === 'undefined') return () => undefined;
  storageSyncActive = true;
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== RAIL_OPEN_STORAGE_KEY) return;
    if (event.key === null || event.newValue === null) {
      railDirty = false;
      railWritable = true;
      railFutureVersion = false;
      interactionClock.reset();
      useMobileInteractionStateStore.setState({ railSnapshot: emptyRailOpenSnapshot() });
      return;
    }
    const incoming = parseRailOpenSnapshot(event.newValue);
    if (incoming.status === 'corrupt') return;
    if (incoming.status === 'future-version') {
      railWritable = false;
      railFutureVersion = true;
      return;
    }
    railFutureVersion = false;
    interactionClock.observe(railOpenLatestTimestamp(incoming.snapshot));
    const current = useMobileInteractionStateStore.getState().railSnapshot;
    const merged = mergeRailOpenSnapshots(current, incoming.snapshot);
    const needsWrite = serializeRailOpenSnapshot(merged) !== serializeRailOpenSnapshot(incoming.snapshot);
    if (needsWrite) railDirty = true;
    const next = persistRailMutation(
      (snapshot) => mergeRailOpenSnapshots(snapshot, incoming.snapshot),
      current,
      needsWrite,
    );
    if (next !== current) useMobileInteractionStateStore.setState({ railSnapshot: next });
  };
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener('storage', onStorage);
    storageSyncActive = false;
  };
}

export function reloadMobileInteractionStateFromStorage(): void {
  railWritable = true;
  railFutureVersion = false;
  interactionClock.reset();
  railDirty = false;
  warnedRead = false;
  warnedWrite = false;
  useMobileInteractionStateStore.setState({ railSnapshot: readInitialSnapshot() });
}

export function resetMobileInteractionStateForTest(): void {
  for (const key of [RAIL_OPEN_STORAGE_KEY, `${RAIL_OPEN_STORAGE_KEY}.corrupt`]) {
    try { storage.removeItem(key); } catch { /* storage 不可用时仅清内存 */ }
  }
  railWritable = true;
  railFutureVersion = false;
  interactionClock.reset();
  railDirty = false;
  warnedRead = false;
  warnedWrite = false;
  useMobileInteractionStateStore.setState({ railSnapshot: emptyRailOpenSnapshot() });
}
