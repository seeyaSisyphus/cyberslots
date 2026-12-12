/**
 * interactionStateStore — 桌面设备本地交互状态中心。
 *
 * feature 物理存储隔离：右栏宽度沿用 cs.rightPanelWidths.v1 原始 Record（零迁移），
 * Rail 开合使用 cs.ui.railOpen.v1。公开的旧 rightDock API 由本模块唯一实现；
 * 派生复制、删除清理与完整列表对账提供统一入口，禁止再写第二套偏好生命周期。
 */

import { create } from 'zustand';

import { clampPersistedPanelWidth } from '@shared/panelWidth';
import {
  backupCorruptInteractionValue,
  copyRailOpenSession,
  createInteractionClock,
  DESKTOP_INTERACTION_HOST,
  emptyRailOpenSnapshot,
  forgetRailOpenSession,
  mergeRailOpenSnapshots,
  RAIL_OPEN_STORAGE_KEY,
  railOpenLatestTimestamp,
  RIGHT_PANEL_WIDTHS_KEY,
  readRailOpenStorage,
  reconcileRailOpenSessions,
  setRailOpen,
  writeRailOpenStorage,
  type InteractionKeyValueStorage,
  type RailOpenSnapshot,
} from '@shared/interactionState';
import { isRecord } from '@shared/jsonNarrow';
import { rlog } from '../log/logger';

export { RIGHT_PANEL_WIDTHS_KEY } from '@shared/interactionState';

const interactionClock = createInteractionClock();

/** 异步 sessionList 请求起点；之后的写入/派生必定获得更大的序号。 */
export function captureInteractionRequestTime(): number {
  return interactionClock.next(Date.now());
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const storage: InteractionKeyValueStorage = {
  getItem: (key) => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
  removeItem: (key) => localStorage.removeItem(key),
};

let widthStorageReadOk = true;
let warnedWidthRead = false;
let warnedWidthWrite = false;
let warnedRailRead = false;
let warnedRailWrite = false;
let railWritable = true;
let railFutureVersion = false;
let railDirty = false;
const clearedBeforeReadRecovery = new Set<string>();
/** 旧宽度格式没有 entry.t；本运行内的修改时间用于挡住过期 sessionList 回包。 */
const widthTouchedAt = new Map<string, number>();

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function warnWidthOnce(kind: 'read' | 'write', msg: string, err?: unknown): void {
  if (kind === 'read') {
    if (warnedWidthRead) return;
    warnedWidthRead = true;
  } else {
    if (warnedWidthWrite) return;
    warnedWidthWrite = true;
  }
  rlog.warn('ui', msg, { key: RIGHT_PANEL_WIDTHS_KEY, ...(err !== undefined ? { error: errorDetail(err) } : {}) });
}

function warnRailOnce(kind: 'read' | 'write', msg: string, err?: unknown): void {
  if (kind === 'read') {
    if (warnedRailRead) return;
    warnedRailRead = true;
  } else {
    if (warnedRailWrite) return;
    warnedRailWrite = true;
  }
  rlog.warn('ui', msg, { key: RAIL_OPEN_STORAGE_KEY, ...(err !== undefined ? { error: errorDetail(err) } : {}) });
}

function validSessionId(sessionId: string): boolean {
  return sessionId.length > 0 && !FORBIDDEN_KEYS.has(sessionId);
}

function parseWidthPayload(raw: string | null): { widths: Record<string, number>; corrupt: boolean } {
  if (!raw) return { widths: {}, corrupt: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    warnWidthOnce('read', 'rightDock session widths json parse failed; preserving corrupt source', err);
    return { widths: {}, corrupt: true };
  }
  if (!isRecord(parsed)) {
    warnWidthOnce('read', 'rightDock session widths payload is not an object; preserving corrupt source');
    return { widths: {}, corrupt: true };
  }
  const widths: Record<string, number> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!validSessionId(key) || typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue;
    widths[key] = clampPersistedPanelWidth(value);
  }
  return { widths, corrupt: false };
}

/** 解析并消毒旧宽度映射；公开形状与 rightDockLayoutStore 原 API 一致。 */
export function parseRightDockSessionWidths(raw: string | null): Record<string, number> {
  return parseWidthPayload(raw).widths;
}

export function readRightDockSessionWidths(): Record<string, number> {
  let raw: string | null;
  try {
    raw = storage.getItem(RIGHT_PANEL_WIDTHS_KEY);
  } catch (err) {
    widthStorageReadOk = false;
    warnWidthOnce('read', 'rightDock session widths read failed', err);
    return {};
  }
  const parsed = parseWidthPayload(raw);
  if (parsed.corrupt && !backupCorruptInteractionValue(storage, raw, RIGHT_PANEL_WIDTHS_KEY)) {
    widthStorageReadOk = false;
    warnWidthOnce('read', 'rightDock session widths corrupt backup failed; storage is read-only');
    return {};
  }
  widthStorageReadOk = true;
  warnedWidthRead = false;
  return parsed.widths;
}

function writeWidthStorageMap(map: Record<string, number>): void {
  try {
    if (Object.keys(map).length === 0) storage.removeItem(RIGHT_PANEL_WIDTHS_KEY);
    else storage.setItem(RIGHT_PANEL_WIDTHS_KEY, JSON.stringify(map));
    warnedWidthWrite = false;
  } catch (err) {
    warnWidthOnce('write', 'rightDock session widths write failed', err);
  }
}

function tryRecoverWidths(inMemory: Record<string, number>): Record<string, number> | null {
  const recovered = readRightDockSessionWidths();
  if (!widthStorageReadOk) return null;
  for (const id of clearedBeforeReadRecovery) delete recovered[id];
  clearedBeforeReadRecovery.clear();
  return { ...recovered, ...inMemory };
}

function persistWidths(map: Record<string, number>): Record<string, number> | null {
  if (!widthStorageReadOk) {
    const merged = tryRecoverWidths(map);
    if (!merged) return null;
    writeWidthStorageMap(merged);
    return merged;
  }
  writeWidthStorageMap(map);
  return map;
}

function readInitialRailSnapshot(): RailOpenSnapshot {
  const result = readRailOpenStorage(storage);
  if (result.status === 'read-threw' || result.status === 'future-version') {
    railWritable = false;
    railFutureVersion = result.status === 'future-version';
    warnRailOnce('read', `rail interaction state is read-only (${result.status})`);
    return emptyRailOpenSnapshot();
  }
  railFutureVersion = false;
  if (result.status === 'corrupt' && !backupCorruptInteractionValue(storage, result.raw)) {
    railWritable = false;
    warnRailOnce('read', 'rail interaction state corrupt backup failed; storage is read-only');
    return emptyRailOpenSnapshot();
  }
  railWritable = true;
  warnedRailRead = false;
  interactionClock.observe(railOpenLatestTimestamp(result.snapshot));
  return result.snapshot;
}

/** 对最新可读快照应用同一笔 mutation；dirty 时先合并未落盘内存，避免失败恢复丢操作。 */
function persistRailMutation(mutate: (snapshot: RailOpenSnapshot) => RailOpenSnapshot, current: RailOpenSnapshot): RailOpenSnapshot {
  const optimistic = mutate(current);
  if (optimistic === current && (railWritable || railFutureVersion)) return current;
  const wasDirty = railDirty;
  railDirty = true;
  if (!railWritable && railFutureVersion) return optimistic;

  const latest = readRailOpenStorage(storage);
  if (latest.status === 'read-threw' || latest.status === 'future-version') {
    railWritable = false;
    railFutureVersion = latest.status === 'future-version';
    warnRailOnce('read', `rail interaction state is read-only (${latest.status})`);
    return optimistic;
  }
  railFutureVersion = false;
  railWritable = true;
  if (latest.status === 'corrupt' && !backupCorruptInteractionValue(storage, latest.raw)) {
    railWritable = false;
    warnRailOnce('read', 'rail interaction state corrupt backup failed; storage is read-only');
    return optimistic;
  }
  const base = wasDirty || latest.status === 'corrupt' ? mergeRailOpenSnapshots(latest.snapshot, current) : latest.snapshot;
  const next = mutate(base);
  if (!writeRailOpenStorage(storage, next)) {
    warnRailOnce('write', 'rail interaction state write failed; keeping in-memory changes');
    return next;
  }
  railDirty = false;
  railWritable = true;
  warnedRailWrite = false;
  return next;
}

interface InteractionState {
  /** 会话 id → 持久化宽度覆盖；缺失跟随 settings.panelDefaultWidth。 */
  sessionWidths: Record<string, number>;
  railSnapshot: RailOpenSnapshot;
  setSessionWidth: (sessionId: string, width: number, opts?: { persist?: boolean }) => void;
  clearSessionWidth: (sessionId: string) => void;
  copySessionWidth: (fromSessionId: string, toSessionId: string) => void;
  reconcileSessionWidths: (validIds: Iterable<string>, requestedAt?: number) => void;
  setRailExpanded: (sessionId: string, feature: string, value: boolean, instanceKey?: string) => void;
  forgetSession: (sessionId: string) => void;
  copySession: (fromSessionId: string, toSessionId: string) => void;
  reconcileSessions: (validIds: Iterable<string>, requestedAt: number) => void;
}

export const useInteractionStateStore = create<InteractionState>((set, get) => ({
  sessionWidths: readRightDockSessionWidths(),
  railSnapshot: readInitialRailSnapshot(),

  setSessionWidth(sessionId, width, opts) {
    if (!validSessionId(sessionId)) return;
    const next = clampPersistedPanelWidth(width);
    const current = get().sessionWidths;
    const changed = !Object.hasOwn(current, sessionId) || current[sessionId] !== next;
    let nextMap = changed ? { ...current, [sessionId]: next } : current;
    widthTouchedAt.set(sessionId, captureInteractionRequestTime());
    clearedBeforeReadRecovery.delete(sessionId);
    if (opts?.persist !== false) {
      const persisted = persistWidths(nextMap);
      if (persisted && persisted !== nextMap) nextMap = persisted;
    }
    if (changed || nextMap !== current) set({ sessionWidths: nextMap });
  },

  clearSessionWidth(sessionId) {
    if (!validSessionId(sessionId)) return;
    widthTouchedAt.set(sessionId, captureInteractionRequestTime());
    if (!widthStorageReadOk) clearedBeforeReadRecovery.add(sessionId);
    const current = get().sessionWidths;
    if (!Object.hasOwn(current, sessionId)) return;
    const nextMap = { ...current };
    delete nextMap[sessionId];
    const persisted = persistWidths(nextMap);
    set({ sessionWidths: persisted ?? nextMap });
  },

  copySessionWidth(fromSessionId, toSessionId) {
    if (fromSessionId === toSessionId || !validSessionId(toSessionId)) return;
    const width = get().sessionWidths[fromSessionId];
    if (width === undefined) return;
    get().setSessionWidth(toSessionId, width);
  },

  reconcileSessionWidths(validIds, requestedAt) {
    const allowed = validIds instanceof Set ? validIds : new Set(validIds);
    let base = get().sessionWidths;
    if (!widthStorageReadOk) {
      const merged = tryRecoverWidths(base);
      if (merged) base = merged;
    }
    let removed = false;
    const nextMap: Record<string, number> = {};
    for (const [id, width] of Object.entries(base)) {
      if (allowed.has(id) || (requestedAt !== undefined && (widthTouchedAt.get(id) ?? 0) >= requestedAt)) nextMap[id] = width;
      else {
        removed = true;
        widthTouchedAt.delete(id);
        if (!widthStorageReadOk) clearedBeforeReadRecovery.add(id);
      }
    }
    if (!removed && base === get().sessionWidths) return;
    if (removed) persistWidths(nextMap);
    set({ sessionWidths: nextMap });
  },

  setRailExpanded(sessionId, feature, value, instanceKey) {
    if (!validSessionId(sessionId)) return;
    const next = persistRailMutation(
      (snapshot) => setRailOpen(snapshot, DESKTOP_INTERACTION_HOST, sessionId, feature, value, captureInteractionRequestTime(), instanceKey),
      get().railSnapshot,
    );
    if (next !== get().railSnapshot) set({ railSnapshot: next });
  },

  forgetSession(sessionId) {
    get().clearSessionWidth(sessionId);
    const next = persistRailMutation((snapshot) => forgetRailOpenSession(snapshot, DESKTOP_INTERACTION_HOST, sessionId, captureInteractionRequestTime()), get().railSnapshot);
    if (next !== get().railSnapshot) set({ railSnapshot: next });
  },

  copySession(fromSessionId, toSessionId) {
    get().copySessionWidth(fromSessionId, toSessionId);
    const next = persistRailMutation(
      (snapshot) => copyRailOpenSession(snapshot, DESKTOP_INTERACTION_HOST, fromSessionId, toSessionId, captureInteractionRequestTime()),
      get().railSnapshot,
    );
    if (next !== get().railSnapshot) set({ railSnapshot: next });
  },

  reconcileSessions(validIds, requestedAt) {
    const allowed = validIds instanceof Set ? validIds : new Set(validIds);
    get().reconcileSessionWidths(allowed, requestedAt);
    const next = persistRailMutation(
      (snapshot) => reconcileRailOpenSessions(snapshot, DESKTOP_INTERACTION_HOST, allowed, requestedAt),
      get().railSnapshot,
    );
    if (next !== get().railSnapshot) set({ railSnapshot: next });
  },
}));

/** 旧右栏 store 名保留为同一中心实例的公开别名；不再是另一份实现。 */
export const useRightDockLayoutStore = useInteractionStateStore;

export function forgetInteractionSession(sessionId: string): void {
  useInteractionStateStore.getState().forgetSession(sessionId);
}

export function copyInteractionSession(fromSessionId: string, toSessionId: string): void {
  useInteractionStateStore.getState().copySession(fromSessionId, toSessionId);
}

export function reconcileInteractionSessions(validIds: Iterable<string>, requestedAt: number): void {
  useInteractionStateStore.getState().reconcileSessions(validIds, requestedAt);
}

export function forgetRightDockSessionWidth(sessionId: string): void {
  useInteractionStateStore.getState().clearSessionWidth(sessionId);
}

export function copyRightDockSessionWidth(fromSessionId: string, toSessionId: string): void {
  useInteractionStateStore.getState().copySessionWidth(fromSessionId, toSessionId);
}

export function reconcileRightDockSessionWidths(validIds: Iterable<string>): void {
  useInteractionStateStore.getState().reconcileSessionWidths(validIds);
}

/** 仅供既有右栏测试模拟重启。 */
export function reloadRightDockSessionWidthsFromStorage(): void {
  warnedWidthRead = false;
  warnedWidthWrite = false;
  clearedBeforeReadRecovery.clear();
  widthTouchedAt.clear();
  useInteractionStateStore.setState({ sessionWidths: readRightDockSessionWidths() });
}

/** 模拟应用重启：保留物理数据，重新执行宽度与 Rail 的读取/留证/只读判定。 */
export function reloadInteractionStateFromStorage(): void {
  widthStorageReadOk = true;
  railWritable = true;
  railFutureVersion = false;
  interactionClock.reset();
  railDirty = false;
  warnedWidthRead = false;
  warnedWidthWrite = false;
  warnedRailRead = false;
  warnedRailWrite = false;
  clearedBeforeReadRecovery.clear();
  widthTouchedAt.clear();
  useInteractionStateStore.setState({
    sessionWidths: readRightDockSessionWidths(),
    railSnapshot: readInitialRailSnapshot(),
  });
}

/** 组件与 store 单测的统一隔离口：清物理 key、内存和失败恢复台账。 */
export function resetInteractionStateForTest(): void {
  for (const key of [RIGHT_PANEL_WIDTHS_KEY, `${RIGHT_PANEL_WIDTHS_KEY}.corrupt`, RAIL_OPEN_STORAGE_KEY, `${RAIL_OPEN_STORAGE_KEY}.corrupt`]) {
    try { storage.removeItem(key); } catch { /* storage 不可用时仅清内存 */ }
  }
  widthStorageReadOk = true;
  railWritable = true;
  railFutureVersion = false;
  interactionClock.reset();
  railDirty = false;
  warnedWidthRead = false;
  warnedWidthWrite = false;
  warnedRailRead = false;
  warnedRailWrite = false;
  clearedBeforeReadRecovery.clear();
  widthTouchedAt.clear();
  useInteractionStateStore.setState({ sessionWidths: {}, railSnapshot: emptyRailOpenSnapshot() });
}
