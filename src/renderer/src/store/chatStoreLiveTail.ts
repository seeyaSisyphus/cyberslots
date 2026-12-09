/**
 * chatStoreLiveTail — 总控台实况视图专用的轻量尾段消息缓存（与 `chatStore.ui[id].messages` 物理隔离）。
 *
 * 为什么独立于 `chatStore.ui`（契约 757）：
 * - 绝不截断 `ui[id].messages`，也不置 `ui[id].hydrated = true`，保证点击进完整会话或 Quick Zoom 时
 *   仍会触发权威全量 `hydrateSession`；
 * - 独立 zustand store，滚动实况列表批量加载尾段时零触发侧栏 / ChatView / TopRails 等全局订阅者重渲染；
 * - 内置并发限流（最多 3 路并发 IPC）、派发前可见性复检（滑走即丢弃，零无用读盘）与有界 LRU 淘汰。
 */

import { create } from 'zustand';

import { applyOpsTolerant, type MessageOp } from '@shared/messageOps';
import { sliceRecentTurns } from '@shared/turnSlice';
import type { UnifiedMessage } from '@shared/types';

import { rlog } from '../log/logger';

export const LIVE_TAIL_MAX_CONCURRENCY = 3;
export const LIVE_TAIL_MAX_ENTRIES = 32;
export const LIVE_TAIL_MAX_BYTES = 16 * 1024 * 1024;

export interface LiveTailEntry {
  messages: UnifiedMessage[];
  /** 精确省略的更早内容轮数；大快照局部读取时为 null（配合 hasEarlier 显示泛化提示）。 */
  omittedTurns: number | null;
  hasEarlier: boolean;
  updatedAt: number;
  bytes: number;
  loading: boolean;
  error?: string;
}

export interface LiveTailRequest {
  sessionId: string;
  updatedAt: number;
  maxTurns?: number;
  priority: number;
  force?: boolean;
  /** 队列轮到本任务发起 IPC 前的实时可见性回调；返回 false 即说明已滑出视口，直接跳过。 */
  isWanted?: () => boolean;
}

interface LiveTailStoreState {
  entries: Record<string, LiveTailEntry>;
  /** 仅在被截断/显式失效时递增，唤醒 useViewportHydration 复核可见卡片，避免正常缓存写入引发重算。 */
  invalidationSeq: number;
}

interface QueuedTailTask {
  sessionId: string;
  updatedAt: number;
  maxTurns: number;
  priority: number;
  force: boolean;
  isWanted?: () => boolean;
}

export const useLiveTailStore = create<LiveTailStoreState>(() => ({
  entries: {},
  invalidationSeq: 0,
}));

const pendingQueue: QueuedTailTask[] = [];
const inFlightBySession = new Map<string, { seq: number; updatedAt: number; bridgeFn: unknown }>();
const activeInFlightTokens = new Set<number>();
const latestSessionSeq = new Map<string, number>();
const touchedAt = new Map<string, number>();
let nextGlobalSeq = 0;
let protectedIds: ReadonlySet<string> = new Set();

const tailBytesCache = new WeakMap<readonly UnifiedMessage[], number>();

export function estimateTailBytes(messages: readonly UnifiedMessage[]): number {
  const cached = tailBytesCache.get(messages);
  if (cached !== undefined) return cached;
  let bytes = 0;
  for (const m of messages) {
    bytes += 128;
    if ('text' in m && typeof m.text === 'string') bytes += m.text.length * 2;
    if (m.kind === 'tool_call') {
      bytes += (m.title?.length ?? 0) * 2;
      const c = m.content;
      if (c) {
        if (c.text) bytes += c.text.length * 2;
        if (c.patch) bytes += c.patch.length * 2;
        if (c.command) bytes += c.command.length * 2;
        if (c.diff) {
          bytes += (c.diff.oldText?.length ?? 0) * 2 + (c.diff.newText?.length ?? 0) * 2;
        }
        if (c.progress?.tail) {
          for (const line of c.progress.tail) bytes += line.length * 2;
        }
        if (c.progress?.transcript) {
          for (const entry of c.progress.transcript) {
            bytes += 64;
            if ('text' in entry && typeof entry.text === 'string') bytes += entry.text.length * 2;
          }
        }
      }
    } else if (m.kind === 'error') {
      bytes += (m.message?.length ?? 0) * 2;
    }
  }
  tailBytesCache.set(messages, bytes);
  return bytes;
}

function formatTailError(err: unknown): string {
  if (err instanceof Error && err.message.trim()) {
    return err.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim();
  }
  if (typeof err === 'string' && err.trim()) return err.trim();
  return 'Failed to load preview';
}

function evictOverflowEntries(): void {
  const entries = useLiveTailStore.getState().entries;
  const ids = Object.keys(entries);
  if (ids.length === 0) return;

  let totalBytes = 0;
  const evictable: Array<{ id: string; bytes: number; touched: number }> = [];
  for (const id of ids) {
    const entry = entries[id];
    if (!entry) continue;
    totalBytes += entry.bytes;
    if (protectedIds.has(id) || inFlightBySession.has(id)) continue;
    evictable.push({ id, bytes: entry.bytes, touched: touchedAt.get(id) ?? 0 });
  }
  if (ids.length <= LIVE_TAIL_MAX_ENTRIES && totalBytes <= LIVE_TAIL_MAX_BYTES) return;
  if (evictable.length === 0) return;

  evictable.sort((a, b) => a.touched - b.touched);
  const toDrop: string[] = [];
  let remainingCount = ids.length;
  for (const item of evictable) {
    if (remainingCount <= LIVE_TAIL_MAX_ENTRIES && totalBytes <= LIVE_TAIL_MAX_BYTES) break;
    toDrop.push(item.id);
    remainingCount -= 1;
    totalBytes -= item.bytes;
    touchedAt.delete(item.id);
    latestSessionSeq.delete(item.id);
  }
  if (toDrop.length === 0) return;

  useLiveTailStore.setState((s) => {
    const next = { ...s.entries };
    let changed = false;
    for (const id of toDrop) {
      if (id in next) {
        delete next[id];
        changed = true;
      }
    }
    return changed ? { entries: next } : s;
  });
}

function pumpTailQueue(): void {
  if (pendingQueue.length === 0) return;
  pendingQueue.sort((a, b) => a.priority - b.priority);

  while (activeInFlightTokens.size < LIVE_TAIL_MAX_CONCURRENCY && pendingQueue.length > 0) {
    const task = pendingQueue.shift()!;
    if (!task.force && task.isWanted && !task.isWanted()) {
      continue;
    }
    const bridge = typeof window !== 'undefined' ? window.cyberslots?.sessionMessagesTail : undefined;
    if (typeof bridge !== 'function') {
      pendingQueue.length = 0;
      return;
    }
    const existing = useLiveTailStore.getState().entries[task.sessionId];
    if (
      !task.force &&
      existing &&
      !existing.loading &&
      !existing.error &&
      existing.updatedAt >= task.updatedAt
    ) {
      touchedAt.set(task.sessionId, Date.now());
      continue;
    }
    const inflight = inFlightBySession.get(task.sessionId);
    if (!task.force && inflight && inflight.bridgeFn === bridge && inflight.updatedAt >= task.updatedAt) {
      continue;
    }

    const seq = ++nextGlobalSeq;
    latestSessionSeq.set(task.sessionId, seq);
    inFlightBySession.set(task.sessionId, { seq, updatedAt: task.updatedAt, bridgeFn: bridge });
    activeInFlightTokens.add(seq);

    void bridge(task.sessionId, task.maxTurns)
      .then((res) => {
        activeInFlightTokens.delete(seq);
        if (inFlightBySession.get(task.sessionId)?.seq === seq) {
          inFlightBySession.delete(task.sessionId);
        }
        if (latestSessionSeq.get(task.sessionId) !== seq) {
          pumpTailQueue();
          return;
        }
        const curBefore = useLiveTailStore.getState().entries[task.sessionId];
        if (!task.force && curBefore && !curBefore.loading && !curBefore.error && curBefore.updatedAt > task.updatedAt) {
          pumpTailQueue();
          return;
        }
        const messages = Array.isArray(res?.messages) ? res.messages : [];
        const bytes = estimateTailBytes(messages);
        touchedAt.set(task.sessionId, Date.now());
        let committed = false;
        useLiveTailStore.setState((s) => {
          const cur = s.entries[task.sessionId];
          if (!task.force && cur && !cur.loading && !cur.error && cur.updatedAt > task.updatedAt) {
            return s;
          }
          committed = true;
          return {
            entries: {
              ...s.entries,
              [task.sessionId]: {
                messages,
                omittedTurns: res?.omittedTurns ?? 0,
                hasEarlier: Boolean(res?.hasEarlier),
                updatedAt: task.updatedAt,
                bytes,
                loading: false,
                error: undefined,
              },
            },
          };
        });
        if (committed) evictOverflowEntries();
        pumpTailQueue();
      })
      .catch((err) => {
        activeInFlightTokens.delete(seq);
        if (inFlightBySession.get(task.sessionId)?.seq === seq) {
          inFlightBySession.delete(task.sessionId);
        }
        if (latestSessionSeq.get(task.sessionId) !== seq) {
          pumpTailQueue();
          return;
        }
        rlog.error('chat', 'sessionMessagesTail ipc failed', { sessionId: task.sessionId }, err);
        const detail = formatTailError(err);
        useLiveTailStore.setState((s) => {
          const prev = s.entries[task.sessionId];
          return {
            entries: {
              ...s.entries,
              [task.sessionId]: {
                messages: prev?.messages ?? [],
                omittedTurns: prev?.omittedTurns ?? 0,
                hasEarlier: prev?.hasEarlier ?? false,
                updatedAt: task.updatedAt,
                bytes: prev?.bytes ?? 0,
                loading: false,
                error: detail,
              },
            },
          };
        });
        pumpTailQueue();
      });
  }
}

/** 更新当前视口保活集合，避免 LRU 淘汰正在展示的卡片尾段。 */
export function setProtectedLiveTailIds(ids: ReadonlySet<string>): void {
  protectedIds = new Set(ids);
  evictOverflowEntries();
}

/** 从已全量水合的内存消息同步提取 2 轮尾段快照（零 IPC，防止原历史被 LRU 淘汰后实况卡闪回「加载中…」）。 */
export function seedLiveTailFromMessages(
  sessionId: string,
  messages: readonly UnifiedMessage[],
  updatedAt: number,
  maxTurns = 2,
): void {
  // 权威内存版本已就绪：作废任何更旧在途/排队 IPC，防止慢返回反过来覆写最新快照。
  latestSessionSeq.set(sessionId, ++nextGlobalSeq);
  const inflight = inFlightBySession.get(sessionId);
  if (inflight && inflight.updatedAt <= updatedAt) {
    inFlightBySession.delete(sessionId);
  }
  for (let i = pendingQueue.length - 1; i >= 0; i--) {
    const t = pendingQueue[i]!;
    if (t.sessionId === sessionId && !t.force && t.updatedAt <= updatedAt) {
      pendingQueue.splice(i, 1);
    }
  }

  const sliced = sliceRecentTurns(messages, maxTurns);
  const existing = useLiveTailStore.getState().entries[sessionId];
  if (
    existing &&
    !existing.loading &&
    !existing.error &&
    existing.updatedAt === updatedAt &&
    existing.omittedTurns === sliced.omittedTurns &&
    existing.messages.length === sliced.messages.length &&
    sliced.messages.every((m, i) => m === existing.messages[i])
  ) {
    touchedAt.set(sessionId, Date.now());
    return;
  }
  const bytes = estimateTailBytes(sliced.messages);
  touchedAt.set(sessionId, Date.now());
  useLiveTailStore.setState((s) => ({
    entries: {
      ...s.entries,
      [sessionId]: {
        messages: sliced.messages,
        omittedTurns: sliced.omittedTurns,
        hasEarlier: sliced.omittedTurns > 0,
        updatedAt,
        bytes,
        loading: false,
        error: undefined,
      },
    },
  }));
  evictOverflowEntries();
}

/** 入队请求指定会话的轻量尾段预览；返回 true 表示已命中缓存或已受理入队。 */
export function requestLiveTail(req: LiveTailRequest): boolean {
  const bridge = typeof window !== 'undefined' ? window.cyberslots?.sessionMessagesTail : undefined;
  if (typeof bridge !== 'function') return false;

  const maxTurns = req.maxTurns ?? 2;
  const force = Boolean(req.force);
  const existing = useLiveTailStore.getState().entries[req.sessionId];
  if (!force && existing && !existing.loading && !existing.error && existing.updatedAt >= req.updatedAt) {
    touchedAt.set(req.sessionId, Date.now());
    return true;
  }

  const inflight = inFlightBySession.get(req.sessionId);
  if (!force && inflight && inflight.bridgeFn === bridge && inflight.updatedAt >= req.updatedAt) {
    return true;
  }

  // 用户手动重试失败项时立刻清错并切回 loading 态给即时反馈。
  if (force && existing?.error) {
    useLiveTailStore.setState((s) => {
      const cur = s.entries[req.sessionId];
      if (!cur) return s;
      return {
        entries: {
          ...s.entries,
          [req.sessionId]: { ...cur, loading: true, error: undefined },
        },
      };
    });
  }

  const queuedIdx = pendingQueue.findIndex((t) => t.sessionId === req.sessionId);
  if (queuedIdx >= 0) {
    const prev = pendingQueue[queuedIdx]!;
    const mergedForce = prev.force || force;
    const prevWanted = prev.isWanted;
    const nextWanted = req.isWanted;
    pendingQueue[queuedIdx] = {
      sessionId: req.sessionId,
      updatedAt: Math.max(prev.updatedAt, req.updatedAt),
      maxTurns: Math.max(prev.maxTurns, maxTurns),
      priority: Math.min(prev.priority, req.priority),
      force: mergedForce,
      isWanted: mergedForce
        ? undefined
        : !prevWanted || !nextWanted
          ? undefined
          : () => prevWanted() || nextWanted(),
    };
  } else {
    pendingQueue.push({
      sessionId: req.sessionId,
      updatedAt: req.updatedAt,
      maxTurns,
      priority: req.priority,
      force,
      isWanted: force ? undefined : req.isWanted,
    });
  }
  pumpTailQueue();
  return true;
}

function clearSessionTailQueues(sessionId: string): void {
  latestSessionSeq.delete(sessionId);
  inFlightBySession.delete(sessionId);
  touchedAt.delete(sessionId);
  for (let i = pendingQueue.length - 1; i >= 0; i--) {
    if (pendingQueue[i]!.sessionId === sessionId) pendingQueue.splice(i, 1);
  }
}

/** 清理单个会话的尾段缓存与在途序号（会话删除时调用，不保留任何句柄）。 */
export function forgetLiveTail(sessionId: string): void {
  clearSessionTailQueues(sessionId);
  if (sessionId in useLiveTailStore.getState().entries) {
    useLiveTailStore.setState((s) => {
      if (!(sessionId in s.entries)) return s;
      const next = { ...s.entries };
      delete next[sessionId];
      return { entries: next };
    });
  }
}

/** 使单个会话的尾段缓存失效并递增 `invalidationSeq`，唤醒仍在视口中的卡片立即重拉。 */
export function invalidateLiveTail(sessionId: string): void {
  clearSessionTailQueues(sessionId);
  useLiveTailStore.setState((s) => {
    if (!(sessionId in s.entries)) {
      return { invalidationSeq: s.invalidationSeq + 1 };
    }
    const next = { ...s.entries };
    delete next[sessionId];
    return { entries: next, invalidationSeq: s.invalidationSeq + 1 };
  });
}

export function hasPendingOrInFlightTail(sessionId: string): boolean {
  return inFlightBySession.has(sessionId) || pendingQueue.some((t) => t.sessionId === sessionId);
}

export function hasLiveTailOrInFlight(sessionId: string): boolean {
  return sessionId in useLiveTailStore.getState().entries || hasPendingOrInFlightTail(sessionId);
}

/** 仅当该会话存在尾段缓存或在途读盘时使其失效重拉，避免无关会话触发无意义重算。 */
export function invalidateLiveTailIfActive(sessionId: string): void {
  if (hasLiveTailOrInFlight(sessionId)) {
    invalidateLiveTail(sessionId);
  }
}

/** 将桌面信封的增量消息 ops 同步投影到仍在使用的未水合尾段缓存，防止预算暂缓/在途恢复卡片画面冻结。 */
export function applyLiveTailOps(
  sessionId: string,
  ops: readonly MessageOp[],
  uiHydrated: boolean,
): void {
  if (ops.length === 0) return;
  if (uiHydrated && !protectedIds.has(sessionId)) {
    if (hasLiveTailOrInFlight(sessionId)) forgetLiveTail(sessionId);
    return;
  }
  if (hasPendingOrInFlightTail(sessionId)) {
    invalidateLiveTail(sessionId);
    return;
  }
  const entry = useLiveTailStore.getState().entries[sessionId];
  if (!entry || entry.loading || entry.error) return;

  const hasUnanchoredTruncate = ops.some(
    (op) =>
      op.op === 'truncate' &&
      op.afterId !== '' &&
      !entry.messages.some((m) => m.id === op.afterId) &&
      !ops.some((p) => p.op === 'put' && p.id === op.afterId),
  );
  if (hasUnanchoredTruncate) {
    invalidateLiveTail(sessionId);
    return;
  }

  let missedAnchor = false;
  const nextRaw = applyOpsTolerant(entry.messages, ops as MessageOp[], () => {
    missedAnchor = true;
  });
  if (missedAnchor) {
    invalidateLiveTail(sessionId);
    return;
  }
  if (nextRaw === entry.messages) return;

  const sliced = sliceRecentTurns(nextRaw, 2);
  const nextOmitted = entry.omittedTurns === null ? null : entry.omittedTurns + sliced.omittedTurns;
  const nextHasEarlier = entry.hasEarlier || sliced.omittedTurns > 0;
  const bytes = estimateTailBytes(sliced.messages);
  touchedAt.set(sessionId, Date.now());
  useLiveTailStore.setState((s) => {
    const cur = s.entries[sessionId];
    if (!cur || cur.loading || cur.error) return s;
    return {
      entries: {
        ...s.entries,
        [sessionId]: {
          ...cur,
          messages: sliced.messages,
          omittedTurns: nextOmitted,
          hasEarlier: nextHasEarlier,
          bytes,
        },
      },
    };
  });
  evictOverflowEntries();
}

/** 跨端标记计划已实施时同步修补尾段缓存中的计划卡片；若有在途读盘则整条目失效重拉，避免旧快照覆盖。 */
export function patchLiveTailPlanImplemented(sessionId: string, messageId: string): void {
  if (hasPendingOrInFlightTail(sessionId)) {
    invalidateLiveTail(sessionId);
    return;
  }
  const entry = useLiveTailStore.getState().entries[sessionId];
  if (!entry) return;
  if (!entry.messages.some((m) => m.kind === 'text' && m.id === messageId && !m.planImplemented)) return;
  useLiveTailStore.setState((s) => {
    const cur = s.entries[sessionId];
    if (!cur) return s;
    const nextMessages = cur.messages.map((m) =>
      m.kind === 'text' && m.id === messageId ? { ...m, planImplemented: true } : m,
    );
    return {
      entries: {
        ...s.entries,
        [sessionId]: {
          ...cur,
          messages: nextMessages,
          bytes: estimateTailBytes(nextMessages),
        },
      },
    };
  });
}

/** 跨端/主进程就地改写赛马结果卡交付态时，同步修补尾段缓存中的对应卡片；若有在途读盘则整条目失效重拉。 */
export function patchLiveTailRaceResult(payload: {
  sessionId: string;
  message: UnifiedMessage;
  removedIds?: string[];
}): void {
  if (hasPendingOrInFlightTail(payload.sessionId)) {
    invalidateLiveTail(payload.sessionId);
    return;
  }
  const entry = useLiveTailStore.getState().entries[payload.sessionId];
  if (!entry) return;
  const drop = new Set(payload.removedIds ?? []);
  const hasTarget = entry.messages.some((m) => m.id === payload.message.id);
  const hasRemoved = drop.size > 0 && entry.messages.some((m) => drop.has(m.id));
  if (!hasTarget && !hasRemoved) return;
  useLiveTailStore.setState((s) => {
    const cur = s.entries[payload.sessionId];
    if (!cur) return s;
    const nextMessages = cur.messages
      .filter((m) => !drop.has(m.id))
      .map((m) => (m.id === payload.message.id ? payload.message : m));
    return {
      entries: {
        ...s.entries,
        [payload.sessionId]: {
          ...cur,
          messages: nextMessages,
          bytes: estimateTailBytes(nextMessages),
        },
      },
    };
  });
}

/** 主进程直写系统公告（session.noteAppended）时，同步追加进已缓存的尾段视图（按 id 去重）。 */
export function appendLiveTailNote(sessionId: string, message: UnifiedMessage): void {
  if (hasPendingOrInFlightTail(sessionId)) {
    invalidateLiveTail(sessionId);
    return;
  }
  const entry = useLiveTailStore.getState().entries[sessionId];
  if (!entry || entry.loading || entry.error) return;
  if (entry.messages.some((m) => m.id === message.id)) return;
  useLiveTailStore.setState((s) => {
    const cur = s.entries[sessionId];
    if (!cur || cur.loading || cur.error || cur.messages.some((m) => m.id === message.id)) return s;
    const nextMessages = [...cur.messages, message];
    return {
      entries: {
        ...s.entries,
        [sessionId]: {
          ...cur,
          messages: nextMessages,
          bytes: estimateTailBytes(nextMessages),
        },
      },
    };
  });
  evictOverflowEntries();
}

/** 当 chatStore LRU 淘汰未 pin 历史时：为仍在实况视口的受保护卡同步留种 2 轮尾段（零 IPC），并唤醒 useViewportHydration 复核。 */
export function onHistoriesEvicted(
  evicted: readonly { id: string; messages: readonly UnifiedMessage[]; updatedAt: number }[],
): void {
  if (evicted.length === 0) return;
  for (const item of evicted) {
    if (protectedIds.has(item.id) && item.messages.length > 0) {
      seedLiveTailFromMessages(item.id, item.messages, item.updatedAt, 2);
    }
  }
  useLiveTailStore.setState((s) => ({ invalidationSeq: s.invalidationSeq + 1 }));
}

/** 仅供单测：彻底清空尾段缓存、并发队列与在途序号。 */
export function resetLiveTailStoreForTest(): void {
  pendingQueue.length = 0;
  inFlightBySession.clear();
  activeInFlightTokens.clear();
  latestSessionSeq.clear();
  touchedAt.clear();
  nextGlobalSeq = 0;
  protectedIds = new Set();
  useLiveTailStore.setState({ entries: {}, invalidationSeq: 0 });
}
