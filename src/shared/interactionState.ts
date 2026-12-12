/**
 * interactionState — 设备本地「用户交互偏好」的纯逻辑真源（不碰 DOM / storage）。
 *
 * 物理 key 按 feature 分隔：右栏宽度沿用既有 cs.rightPanelWidths.v1（格式不变），
 * Rail 开合使用 cs.ui.railOpen.v1。Rail 快照按 host → session → feature 寻址；
 * entry.t 防止过期列表对账误删新值，entry.k 是 raceId 等实例守卫。
 */

import { isRecord } from './jsonNarrow';

export const RAIL_OPEN_STORAGE_KEY = 'cs.ui.railOpen.v1';
export const RIGHT_PANEL_WIDTHS_KEY = 'cs.rightPanelWidths.v1';
export const RAIL_OPEN_SCHEMA_VERSION = 1 as const;
export const DESKTOP_INTERACTION_HOST = 'desktop';
export const MOBILE_RAIL_SESSION_LIMIT = 300;

/** 端侧单调交互时钟：同一毫秒内的“请求起点 → 后续写入”也可严格比较。 */
export function createInteractionClock(initial = 0): { next: (at: number) => number; observe: (at: number) => void; reset: (at?: number) => void } {
  let last = Math.max(0, Math.floor(initial));
  return {
    next(at) {
      last = Math.max(last + 1, Number.isFinite(at) ? Math.max(0, Math.floor(at)) : 0);
      return last;
    },
    observe(at) {
      if (Number.isFinite(at)) last = Math.max(last, Math.max(0, Math.floor(at)));
    },
    reset(at = 0) {
      last = Math.max(0, Math.floor(at));
    },
  };
}

export interface RailOpenEntry {
  v: boolean;
  t: number;
  k?: string;
}

/** 未知 feature entry 刻意保留为 unknown：旧版本不得在未来 feature 上回写时把它抹掉。 */
export type RailOpenFeatureMap = Record<string, unknown>;
export type RailOpenSessionMap = Record<string, RailOpenFeatureMap>;
export type RailOpenHostMap = Record<string, RailOpenSessionMap>;

export interface RailOpenSnapshot {
  v: typeof RAIL_OPEN_SCHEMA_VERSION;
  h: RailOpenHostMap;
  /** 删除墓碑：host → sessionId → 删除时间；防止 stale 快照/写失败恢复复活已删状态。 */
  d?: Record<string, Record<string, number>>;
}

export type RailOpenParseStatus = 'empty' | 'ok' | 'corrupt' | 'future-version';

export interface RailOpenParseResult {
  status: RailOpenParseStatus;
  snapshot: RailOpenSnapshot;
}

/** 端侧 localStorage 的最小结构；shared 只依赖注入，不触碰 DOM 全局。 */
export interface InteractionKeyValueStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export type RailOpenStorageStatus = RailOpenParseStatus | 'read-threw';

export interface RailOpenStorageRead {
  status: RailOpenStorageStatus;
  snapshot: RailOpenSnapshot;
  raw: string | null;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function validKey(value: string): boolean {
  return value.length > 0 && !FORBIDDEN_KEYS.has(value);
}

export function emptyRailOpenSnapshot(): RailOpenSnapshot {
  return { v: RAIL_OPEN_SCHEMA_VERSION, h: {} };
}

export function railFeatureKey(railId: string, section?: string): string {
  return section ? `${railId}.${section}` : railId;
}

/** 解析 Rail 快照。future-version 由端侧适配器转为只读，绝不回写。 */
export function parseRailOpenSnapshot(raw: string | null): RailOpenParseResult {
  if (!raw) return { status: 'empty', snapshot: emptyRailOpenSnapshot() };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'corrupt', snapshot: emptyRailOpenSnapshot() };
  }
  if (!isRecord(parsed)) return { status: 'corrupt', snapshot: emptyRailOpenSnapshot() };
  if (typeof parsed.v === 'number' && Number.isInteger(parsed.v) && parsed.v > RAIL_OPEN_SCHEMA_VERSION) {
    return { status: 'future-version', snapshot: emptyRailOpenSnapshot() };
  }
  if (parsed.v !== RAIL_OPEN_SCHEMA_VERSION || !isRecord(parsed.h)) {
    return { status: 'corrupt', snapshot: emptyRailOpenSnapshot() };
  }

  const snapshot = emptyRailOpenSnapshot();
  for (const [host, sessions] of Object.entries(parsed.h)) {
    if (!validKey(host) || !isRecord(sessions)) {
      return { status: 'corrupt', snapshot: emptyRailOpenSnapshot() };
    }
    const nextSessions: RailOpenSessionMap = {};
    for (const [sessionId, features] of Object.entries(sessions)) {
      if (!validKey(sessionId) || !isRecord(features)) {
        return { status: 'corrupt', snapshot: emptyRailOpenSnapshot() };
      }
      const nextFeatures: RailOpenFeatureMap = {};
      for (const [feature, entry] of Object.entries(features)) {
        if (!validKey(feature)) continue;
        nextFeatures[feature] = entry;
      }
      nextSessions[sessionId] = nextFeatures;
    }
    snapshot.h[host] = nextSessions;
  }
  if (parsed.d !== undefined) {
    if (!isRecord(parsed.d)) return { status: 'corrupt', snapshot: emptyRailOpenSnapshot() };
    const tombstones: Record<string, Record<string, number>> = {};
    for (const [host, sessions] of Object.entries(parsed.d)) {
      if (!validKey(host) || !isRecord(sessions)) return { status: 'corrupt', snapshot: emptyRailOpenSnapshot() };
      const nextSessions: Record<string, number> = {};
      for (const [sessionId, at] of Object.entries(sessions)) {
        if (!validKey(sessionId) || typeof at !== 'number' || !Number.isFinite(at) || at < 0) {
          return { status: 'corrupt', snapshot: emptyRailOpenSnapshot() };
        }
        nextSessions[sessionId] = Math.floor(at);
      }
      tombstones[host] = nextSessions;
    }
    snapshot.d = tombstones;
  }
  return { status: 'ok', snapshot };
}

export function serializeRailOpenSnapshot(snapshot: RailOpenSnapshot): string {
  return JSON.stringify(snapshot);
}

export function readRailOpenStorage(storage: InteractionKeyValueStorage, key = RAIL_OPEN_STORAGE_KEY): RailOpenStorageRead {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return { status: 'read-threw', snapshot: emptyRailOpenSnapshot(), raw: null };
  }
  const parsed = parseRailOpenSnapshot(raw);
  return { ...parsed, raw };
}

/** 损坏原文只留证一次；备份写不进去时返回 false，调用方必须转只读，禁止覆盖原值。 */
export function backupCorruptInteractionValue(storage: InteractionKeyValueStorage, raw: string | null, key = RAIL_OPEN_STORAGE_KEY): boolean {
  if (raw === null) return true;
  const backupKey = `${key}.corrupt`;
  try {
    if (storage.getItem(backupKey) !== null) return true;
    storage.setItem(backupKey, raw);
    return true;
  } catch {
    return false;
  }
}

export function writeRailOpenStorage(storage: InteractionKeyValueStorage, snapshot: RailOpenSnapshot, key = RAIL_OPEN_STORAGE_KEY): boolean {
  try {
    const hasTombstones = Object.values(snapshot.d ?? {}).some((sessions) => Object.keys(sessions).length > 0);
    if (Object.keys(snapshot.h).length === 0 && !hasTombstones) storage.removeItem(key);
    else storage.setItem(key, serializeRailOpenSnapshot(snapshot));
    return true;
  } catch {
    return false;
  }
}

function entryTimestamp(entry: unknown): number {
  if (!isRecord(entry) || typeof entry.t !== 'number' || !Number.isFinite(entry.t) || entry.t < 0) return 0;
  return Math.floor(entry.t);
}

export function railOpenLatestTimestamp(snapshot: RailOpenSnapshot): number {
  let latest = 0;
  for (const sessions of Object.values(snapshot.h)) {
    for (const features of Object.values(sessions)) {
      for (const entry of Object.values(features)) latest = Math.max(latest, entryTimestamp(entry));
    }
  }
  for (const sessions of Object.values(snapshot.d ?? {})) {
    for (const at of Object.values(sessions)) latest = Math.max(latest, at);
  }
  return latest;
}

function entryInstanceKey(entry: unknown): string | undefined {
  return isRecord(entry) && typeof entry.k === 'string' ? entry.k : undefined;
}

export function readRailOpen(
  snapshot: RailOpenSnapshot,
  host: string,
  sessionId: string,
  feature: string,
  instanceKey?: string,
): boolean | undefined {
  const entry = snapshot.h[host]?.[sessionId]?.[feature];
  if (!isRecord(entry) || typeof entry.v !== 'boolean') return undefined;
  const deletedAt = snapshot.d?.[host]?.[sessionId] ?? 0;
  if (entryTimestamp(entry) <= deletedAt) return undefined;
  if (entryInstanceKey(entry) !== instanceKey) return undefined;
  return entry.v;
}

/** 写入单个用户选择；同 feature 的时间戳严格递增，同毫秒连点也不会倒序。 */
export function setRailOpen(
  snapshot: RailOpenSnapshot,
  host: string,
  sessionId: string,
  feature: string,
  value: boolean,
  at: number,
  instanceKey?: string,
): RailOpenSnapshot {
  if (!validKey(host) || !validKey(sessionId) || !validKey(feature)) return snapshot;
  const previous = snapshot.h[host]?.[sessionId]?.[feature];
  const requested = Number.isFinite(at) ? Math.max(0, Math.floor(at)) : 0;
  const t = Math.max(requested, entryTimestamp(previous) + 1);
  const entry: RailOpenEntry = { v: value, t, ...(instanceKey !== undefined ? { k: instanceKey } : {}) };
  const nextD = snapshot.d ? { ...snapshot.d } : undefined;
  if (nextD?.[host] && Object.hasOwn(nextD[host], sessionId)) {
    const sessions = { ...nextD[host] };
    delete sessions[sessionId];
    if (Object.keys(sessions).length === 0) delete nextD[host];
    else nextD[host] = sessions;
  }
  return {
    v: RAIL_OPEN_SCHEMA_VERSION,
    h: {
      ...snapshot.h,
      [host]: {
        ...snapshot.h[host],
        [sessionId]: { ...snapshot.h[host]?.[sessionId], [feature]: entry },
      },
    },
    ...(nextD && Object.keys(nextD).length > 0 ? { d: nextD } : {}),
  };
}

export function forgetRailOpenSession(snapshot: RailOpenSnapshot, host: string, sessionId: string, at?: number): RailOpenSnapshot {
  const sessions = snapshot.h[host];
  const features = sessions?.[sessionId];
  const deletedAt = snapshot.d?.[host]?.[sessionId] ?? 0;
  const nextAt = at === undefined ? deletedAt : Math.max(deletedAt, Number.isFinite(at) ? Math.max(0, Math.floor(at)) : 0);
  const remaining = features
    ? Object.fromEntries(Object.entries(features).filter(([, entry]) => at !== undefined && entryTimestamp(entry) > nextAt))
    : undefined;
  const hasRemaining = remaining && Object.keys(remaining).length > 0;
  const hasDeletion = snapshot.d?.[host] && Object.hasOwn(snapshot.d[host], sessionId);
  if (!features && !hasRemaining && (at === undefined || (hasDeletion && nextAt === deletedAt))) return snapshot;

  const nextHosts = { ...snapshot.h };
  if (sessions) {
    const nextSessions = { ...sessions };
    if (hasRemaining) nextSessions[sessionId] = remaining;
    else delete nextSessions[sessionId];
    if (Object.keys(nextSessions).length === 0) delete nextHosts[host];
    else nextHosts[host] = nextSessions;
  }
  const nextD = at !== undefined
    ? { ...snapshot.d, [host]: { ...snapshot.d?.[host], [sessionId]: nextAt } }
    : snapshot.d;
  return {
    v: RAIL_OPEN_SCHEMA_VERSION,
    h: nextHosts,
    ...(nextD && Object.keys(nextD).length > 0 ? { d: nextD } : {}),
  };
}

/** 派生会话复制一次；目标已有其它 feature 时保留，源 feature 覆盖同名目标。 */
export function copyRailOpenSession(
  snapshot: RailOpenSnapshot,
  host: string,
  fromSessionId: string,
  toSessionId: string,
  at: number,
): RailOpenSnapshot {
  if (fromSessionId === toSessionId || !validKey(toSessionId)) return snapshot;
  const source = snapshot.h[host]?.[fromSessionId];
  if (!source) return snapshot;
  const target = snapshot.h[host]?.[toSessionId];
  const copiedAt = Number.isFinite(at) ? Math.max(0, Math.floor(at)) : 0;
  const copied = Object.fromEntries(Object.entries(source).map(([feature, entry]) => {
    if (!isRecord(entry) || typeof entry.v !== 'boolean') return [feature, entry];
    return [feature, { ...entry, t: Math.max(entryTimestamp(entry), copiedAt) }];
  }));
  const nextD = snapshot.d ? { ...snapshot.d } : undefined;
  if (nextD?.[host] && Object.hasOwn(nextD[host], toSessionId)) {
    const sessions = { ...nextD[host] };
    delete sessions[toSessionId];
    if (Object.keys(sessions).length === 0) delete nextD[host];
    else nextD[host] = sessions;
  }
  return {
    v: RAIL_OPEN_SCHEMA_VERSION,
    h: {
      ...snapshot.h,
      [host]: { ...snapshot.h[host], [toSessionId]: { ...target, ...copied } },
    },
    ...(nextD && Object.keys(nextD).length > 0 ? { d: nextD } : {}),
  };
}

/**
 * 完整权威列表对账。requestedAt 之后写入/复制的条目不得被旧回包删除；
 * 一个 session 内任一 entry 够新，就保留整个 session，避免半删。
 */
export function reconcileRailOpenSessions(
  snapshot: RailOpenSnapshot,
  host: string,
  validIds: ReadonlySet<string>,
  requestedAt: number,
): RailOpenSnapshot {
  const sessions = snapshot.h[host];
  if (!sessions) return snapshot;
  let next = snapshot;
  for (const [sessionId, features] of Object.entries(sessions)) {
    if (validIds.has(sessionId)) continue;
    const newest = Math.max(0, ...Object.values(features).map(entryTimestamp));
    if (newest >= requestedAt) continue;
    next = forgetRailOpenSession(next, host, sessionId);
  }
  return next;
}

/** 合并两个标签页的快照：entry 按 t 裁决，同 t incoming 胜；删除墓碑先过滤旧 entry。 */
export function mergeRailOpenSnapshots(base: RailOpenSnapshot, incoming: RailOpenSnapshot): RailOpenSnapshot {
  let next = base;
  for (const [host, sessions] of Object.entries(base.d ?? {})) {
    for (const [sessionId, at] of Object.entries(sessions)) next = forgetRailOpenSession(next, host, sessionId, at);
  }
  for (const [host, sessions] of Object.entries(incoming.d ?? {})) {
    for (const [sessionId, at] of Object.entries(sessions)) next = forgetRailOpenSession(next, host, sessionId, at);
  }
  for (const [host, sessions] of Object.entries(incoming.h)) {
    for (const [sessionId, features] of Object.entries(sessions)) {
      const deletedAt = next.d?.[host]?.[sessionId] ?? 0;
      for (const [feature, candidate] of Object.entries(features)) {
        if (entryTimestamp(candidate) <= deletedAt) continue;
        const current = next.h[host]?.[sessionId]?.[feature];
        if (current !== undefined && entryTimestamp(current) > entryTimestamp(candidate)) continue;
        if (current === candidate) continue;
        if (
          isRecord(current) &&
          isRecord(candidate) &&
          typeof current.v === 'boolean' &&
          typeof candidate.v === 'boolean' &&
          Number.isFinite(current.t) &&
          Number.isFinite(candidate.t) &&
          current.v === candidate.v &&
          entryTimestamp(current) === entryTimestamp(candidate) &&
          entryInstanceKey(current) === entryInstanceKey(candidate)
        ) {
          continue;
        }
        next = {
          ...next,
          h: {
            ...next.h,
            [host]: {
              ...next.h[host],
              [sessionId]: { ...next.h[host]?.[sessionId], [feature]: candidate },
            },
          },
        };
      }
    }
  }
  return next;
}

/** 移动端无完整权威列表：只按最近用户操作时间做有界 LRU，绝不当删除对账。 */
export function pruneRailOpenSessions(
  snapshot: RailOpenSnapshot,
  host: string,
  maxSessions = MOBILE_RAIL_SESSION_LIMIT,
): RailOpenSnapshot {
  const sessions = snapshot.h[host];
  const ids = Object.keys(sessions ?? {});
  if (ids.length <= maxSessions && Object.keys(snapshot.d?.[host] ?? {}).length <= maxSessions) return snapshot;
  const ranked = ids
    .map((id, index) => ({
      id,
      index,
      newest: Math.max(0, ...Object.values(sessions?.[id] ?? {}).map(entryTimestamp)),
    }))
    .sort((a, b) => b.newest - a.newest || b.index - a.index);
  const keep = new Set(ranked.slice(0, maxSessions).map((x) => x.id));
  let next = snapshot;
  for (const id of ids) if (!keep.has(id)) next = forgetRailOpenSession(next, host, id);
  const tombstones = next.d?.[host];
  if (tombstones && Object.keys(tombstones).length > maxSessions) {
    const keptTombstones = Object.fromEntries(
      Object.entries(tombstones)
        .map(([id, at], index) => ({ id, at, index }))
        .sort((a, b) => b.at - a.at || b.index - a.index)
        .slice(0, maxSessions)
        .map(({ id, at }) => [id, at]),
    );
    next = { ...next, d: { ...next.d, [host]: keptTombstones } };
  }
  return next;
}
