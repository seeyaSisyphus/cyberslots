/**
 * 手机端「重启中断任务」一键恢复与已读/收起编排模块。
 *
 * 与 store 解耦成薄协作者，避免 `remoteStore.ts` 继续膨胀，同时集中承载：
 *  1. 进出会话查看时的 `session.markRead({ keepInterrupted: true })`（防误删未恢复标记）；
 *  2. 单条/批量 `session.resumeInterrupted` 恢复与本地乐观态对齐；
 *  3. 单条永久关闭提醒（`session.markRead` 清 `interrupted`，桌面同步生效）与首页卡签名暂退。
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { RpcError } from '../rpc/client';
import type { CronRun, SessionSummary } from '../rpc/protocol';
import { client, useRemoteStore } from './remoteStore';

const INTERRUPTED_SNOOZE_KEY = 'cs.mobileInterruptedSnooze';
const PILL_DISMISS_PREFIX = 'cs.mobileInterruptedPill.';

// ------------------------------------------------------------------ Cron 临时忽略（跨视图内存态）

const dismissedCronRuns = new Set<string>();
const dismissedSessionPillMem = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;

function emitChange(): void {
  version += 1;
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useInterruptedStoreVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}

export function isCronRunDismissed(runId: string): boolean {
  return dismissedCronRuns.has(runId);
}

export function dismissCronRunReminder(runId: string): void {
  dismissedCronRuns.add(runId);
  emitChange();
}

// ------------------------------------------------------------------ 首页顶卡暂退签名（localStorage）

export function interruptedCardSignature(
  sessions: readonly Pick<SessionSummary, 'id' | 'interrupted'>[],
  runs: readonly Pick<CronRun, 'id'>[],
): string {
  const sParts = sessions
    .filter((s) => !!s.interrupted)
    .map((s) => `s:${s.id}:${s.interrupted?.at ?? 0}`)
    .sort();
  const cParts = runs.map((r) => `c:${r.id}`).sort();
  return [...sParts, ...cParts].join('|');
}

export function readInterruptedSnooze(): string {
  try {
    return localStorage.getItem(INTERRUPTED_SNOOZE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function writeInterruptedSnooze(sig: string): void {
  try {
    if (sig) localStorage.setItem(INTERRUPTED_SNOOZE_KEY, sig);
    else localStorage.removeItem(INTERRUPTED_SNOOZE_KEY);
  } catch {
    // ignore storage errors
  }
  emitChange();
}

export function useInterruptedSnooze(): string {
  useInterruptedStoreVersion();
  return readInterruptedSnooze();
}

// ------------------------------------------------------------------ 会话内行条暂退签名

export function readPillDismissedSig(sessionId: string): string {
  try {
    return localStorage.getItem(`${PILL_DISMISS_PREFIX}${sessionId}`) ?? '';
  } catch {
    return dismissedSessionPillMem.get(sessionId) ?? '';
  }
}

export function writePillDismissedSig(sessionId: string, sig: string): void {
  if (sig) dismissedSessionPillMem.set(sessionId, sig);
  else dismissedSessionPillMem.delete(sessionId);
  try {
    if (sig) localStorage.setItem(`${PILL_DISMISS_PREFIX}${sessionId}`, sig);
    else localStorage.removeItem(`${PILL_DISMISS_PREFIX}${sessionId}`);
  } catch {
    // ignore
  }
  emitChange();
}

export function usePillDismissedSig(sessionId: string): string {
  useInterruptedStoreVersion();
  return readPillDismissedSig(sessionId);
}

// ------------------------------------------------------------------ 恢复与已读 RPC

/**
 * 打开/离开会话页自动标记未读已读：保留 `interrupted`，让用户可以先点进会话
 * 看清中断上下文，再自己决定点击顶部行条恢复或忽略。
 */
export function visitSessionMarkRead(sessionId: string, refreshSessions: () => Promise<void>): void {
  try {
    void Promise.resolve(client.call('session.markRead', { sessionId, keepInterrupted: true }))
      .then(() => refreshSessions())
      .catch(() => undefined);
  } catch {
    // 同步 throw 兜底
  }
}

/**
 * 会话详情本机已读账：浏览期间持续抑制误标未读黄点，离开时记录最后已读时间戳并同步
 * `session.markRead({ keepInterrupted: true })`，保证不擦除「因重启中断」恢复入口。
 * 当停留在当前会话期间收到主进程延迟兑现的 `unread=true` 时，立即补发权威已读。
 */
export function useSessionReadLedger(sessionId: string): void {
  const sessionUpdatedAt = useRemoteStore((s) => s.sessions.find((x) => x.id === sessionId)?.updatedAt);
  const sessionUnread = useRemoteStore((s) => s.sessions.find((x) => x.id === sessionId)?.unread);
  const sessionArchived = useRemoteStore((s) => s.sessions.find((x) => x.id === sessionId)?.archivedAt != null);
  const unreadTrackerRef = useRef<{ sid: string; prevUnread: boolean | undefined } | null>(null);
  useEffect(() => {
    if (sessionUpdatedAt) useRemoteStore.getState().markLocallyRead(sessionId, sessionUpdatedAt);
  }, [sessionId, sessionUpdatedAt]);
  useEffect(() => {
    const prev = unreadTrackerRef.current;
    unreadTrackerRef.current = { sid: sessionId, prevUnread: sessionUnread };
    if (!prev || prev.sid !== sessionId) return;
    if (sessionUnread === true && !prev.prevUnread && !sessionArchived) {
      if (sessionUpdatedAt) useRemoteStore.getState().markLocallyRead(sessionId, sessionUpdatedAt);
      visitSessionMarkRead(sessionId, useRemoteStore.getState().refreshSessions);
    }
  }, [sessionId, sessionUnread, sessionUpdatedAt, sessionArchived]);
  useEffect(
    () => () => {
      const s = useRemoteStore.getState();
      const cur = s.sessions.find((x) => x.id === sessionId);
      if (cur) s.markLocallyRead(sessionId, cur.updatedAt);
      visitSessionMarkRead(sessionId, s.refreshSessions);
    },
    [sessionId],
  );
}

export type ResumeSessionOutcome = 'resumed' | 'busy' | 'failed';

/**
 * 发起中断会话一键恢复：调用桌面 `session.resumeInterrupted`（复用桌面同一提示词真源）。
 * 若桌面已在运行中（4009 busy）则同步清掉本地陈旧 interrupted 标记。
 */
export async function resumeInterruptedSession(sessionId: string): Promise<ResumeSessionOutcome> {
  const nonce = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const state = useRemoteStore.getState();
  try {
    await client.call<{ accepted: true; messageId?: string }>('session.resumeInterrupted', { sessionId, nonce });
    state.patchSession(sessionId, { interrupted: undefined, status: 'running' });
    void state.refreshSessions();
    return 'resumed';
  } catch (err) {
    if (err instanceof RpcError && err.code === 4009) {
      state.patchSession(sessionId, { interrupted: undefined });
      void state.refreshSessions();
      return 'busy';
    }
    return 'failed';
  }
}

/** 永久清除中断提醒（桌面与手机双端同步清除 `meta.interrupted`）。 */
export async function dismissInterruptedSession(sessionId: string): Promise<boolean> {
  const state = useRemoteStore.getState();
  const existing = state.sessions.find((s) => s.id === sessionId);
  const prevInterrupted = existing?.interrupted;
  state.patchSession(sessionId, { interrupted: undefined });
  try {
    await client.call('session.markRead', { sessionId });
    void state.refreshSessions();
    return true;
  } catch {
    if (prevInterrupted !== undefined) state.patchSession(sessionId, { interrupted: prevInterrupted });
    return false;
  }
}

export function selectInterruptedCronRuns(cronRuns: readonly CronRun[]): CronRun[] {
  const latestByTask = new Map<string, CronRun>();
  for (const r of cronRuns) {
    const cur = latestByTask.get(r.taskId);
    if (!cur || r.firedAt > cur.firedAt) latestByTask.set(r.taskId, r);
  }
  return [...latestByTask.values()].filter(
    (r) => r.interrupted === true && !isCronRunDismissed(r.id) && r.items.some((i) => i.status !== 'done'),
  );
}

/** 恢复被中断的定时批量任务剩余项（与 InterruptedCronCard 同走 onlySessionIds）。 */
export async function resumeInterruptedCronRun(run: CronRun): Promise<boolean> {
  const remaining = run.items.filter((i) => i.status !== 'done').map((i) => i.sessionId);
  if (remaining.length === 0) return false;
  try {
    await client.call('cron.trigger', {
      id: run.taskId,
      onlySessionIds: remaining,
    });
    void useRemoteStore.getState().refreshCronRuns(run.taskId);
    return true;
  } catch {
    return false;
  }
}

/** 用于测试清理内存单态（不碰真实存储除非测试显式调用 localStorage.clear）。 */
export function __resetInterruptedTasksStateForTest(): void {
  dismissedCronRuns.clear();
  dismissedSessionPillMem.clear();
  emitChange();
}

export function useElapsedNow(active: boolean, intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [active, intervalMs]);
  return now;
}
