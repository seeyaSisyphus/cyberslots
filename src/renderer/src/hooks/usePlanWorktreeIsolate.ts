/**
 * usePlanWorktreeIsolate — Plan 模式三处实施面（PlanDocCard / PlanDocPanel / PermissionSheet）
 * 共用的「在 Worktree 中实施」模块级单飞预检状态表与零打断直达 Hook。
 *
 * - 按 `scopeKey = sessionId + planRequestId` 统一管理状态、单飞、冷却与引用计数全局监听，
 *   并发挂载的 3 处入口共享同一份结果，零冷却抢占与 UI 撕裂；
 * - 保留 `sig = status + changesTick + updatedAt + msgCount + rootsSig` 作为重查触发键；
 * - 双向覆盖 `eligible -> dirty -> eligible` 与瞬态失败后的 `retryOnRecheck` 自愈；
 * - 瞬态结果（IPC 失败 / busy / git 探针失败 / 无判拒 shadow 不可用）按退避自动重查
 *   有限次，覆盖冷机多根扫描远超单次 800ms 时实施按钮迟迟不出现的情况。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { parseUntrustedWorkspaceError } from '@shared/customAcp';
import type { EngineId } from '@shared/types';
import {
  WORKTREE_ISOLATE_RECHECK_COOLDOWN_MS,
  parseWorktreeIsolateError,
  resolvePrecheckAfterLoad,
  shouldCacheWorktreeIsolatePrecheck,
  shouldRecheckAfterIsolateSubmitError,
  shouldRetryWorktreeIsolatePrecheck,
  shouldWatchWorktreeIsolateRecheck,
  worktreeIsolateSubmitErrorSpec,
  type WorktreeIsolatePrecheck,
  type WorktreeIsolatePrecheckWatchState,
} from '@shared/worktreeIsolate';
import { externalRefreshBus } from '../lib/externalRefreshBus';
import { translate } from '../i18n';
import { rlog } from '../log/logger';
import { clearPlanWorktreeBusyForTest, markPlanWorktreeBusy, useChatStore } from '../store/chatStore';
import { showToast } from '../store/toastStore';
import { useTrustStore } from '../store/trustStore';
import { sessionWorkspaceRoots } from '../workspaceContext';

export interface UsePlanWorktreeIsolateOptions {
  readonly sessionId: string;
  readonly enabled: boolean;
  readonly planRequestId?: string;
  readonly messageId?: string;
}

export interface UsePlanWorktreeIsolateResult {
  readonly eligible: boolean;
  readonly busy: boolean;
  readonly implementInWorktree: () => Promise<void>;
}

interface PlanWatchEntry {
  sessionId: string;
  planRequestId?: string;
  sig: string;
  rootsSig: string;
  state: WorktreeIsolatePrecheckWatchState | null;
  lastRecheckAt: number;
  /** 当前 sig 已用掉的瞬态重试次数（换 sig 归零，避免跨状态累计）。 */
  retryAttempt: number;
  busyTimer?: ReturnType<typeof setTimeout>;
  listeners: Set<() => void>;
  mountCount: number;
}

const PRECHECK_CACHE_MAX = 64;
const LATEST_SEQ_MAX = 256;
const WARNING_TOAST_DURATION_MS = 6000;
/** 瞬态预检的自动重查退避（首次 800ms，与焦点重查冷却同口径）；用完即止，不无限轮询。 */
const PRECHECK_RETRY_DELAYS_MS = [WORKTREE_ISOLATE_RECHECK_COOLDOWN_MS, 1600, 3200, 5000, 5000];

const watchEntries = new Map<string, PlanWatchEntry>();
const inFlightPrechecks = new Map<string, Promise<WorktreeIsolatePrecheck | null>>();
const latestSeqByScope = new Map<string, number>();
const busySessions = new Set<string>();
const busyListeners = new Set<() => void>();

let globalWatchRefCount = 0;
let globalListenersAttached = false;

function notifyBusy(): void {
  for (const listener of busyListeners) listener();
}

function setSessionBusy(sessionId: string, active: boolean): void {
  if (active) busySessions.add(sessionId);
  else busySessions.delete(sessionId);
  markPlanWorktreeBusy(sessionId, active);
  notifyBusy();
}

function notifyEntry(entry: PlanWatchEntry): void {
  for (const listener of entry.listeners) listener();
}

function getOrCreateEntry(
  scopeKey: string,
  sessionId: string,
  planRequestId: string | undefined,
  rootsSig: string,
): PlanWatchEntry {
  const existing = watchEntries.get(scopeKey);
  if (existing) {
    existing.sessionId = sessionId;
    existing.planRequestId = planRequestId;
    return existing;
  }
  if (watchEntries.size >= PRECHECK_CACHE_MAX) {
    for (const [k, candidate] of watchEntries) {
      if (candidate.mountCount === 0) {
        if (candidate.busyTimer !== undefined) clearTimeout(candidate.busyTimer);
        watchEntries.delete(k);
        break;
      }
    }
  }
  const created: PlanWatchEntry = {
    sessionId,
    planRequestId,
    sig: '',
    rootsSig,
    state: null,
    lastRecheckAt: 0,
    retryAttempt: 0,
    listeners: new Set(),
    mountCount: 0,
  };
  watchEntries.set(scopeKey, created);
  return created;
}

function nextPrecheckSeq(scopeKey: string): number {
  if (latestSeqByScope.size >= LATEST_SEQ_MAX && !latestSeqByScope.has(scopeKey)) {
    const oldest = latestSeqByScope.keys().next().value;
    if (oldest !== undefined) latestSeqByScope.delete(oldest);
  }
  const next = (latestSeqByScope.get(scopeKey) ?? 0) + 1;
  latestSeqByScope.set(scopeKey, next);
  return next;
}

function clearEntryBusyTimer(entry: PlanWatchEntry): void {
  if (entry.busyTimer !== undefined) {
    clearTimeout(entry.busyTimer);
    entry.busyTimer = undefined;
  }
}

function isSessionTurnActive(sessionId: string): boolean {
  const status = useChatStore.getState().sessions.find((m) => m.id === sessionId)?.status ?? '';
  return status === 'running' || status === 'starting';
}

/** 按退避表安排一次瞬态重查；第 `attempt` 次超出预算即停止（不无限轮询）。 */
function schedulePrecheckRetry(
  entry: PlanWatchEntry,
  scopeKey: string,
  sessionId: string,
  planRequestId: string | undefined,
  sig: string,
  rootsSig: string,
  attempt: number,
): void {
  clearEntryBusyTimer(entry);
  const delay = PRECHECK_RETRY_DELAYS_MS[attempt - 1];
  if (delay === undefined) return;
  entry.retryAttempt = attempt;
  entry.busyTimer = setTimeout(() => {
    entry.busyTimer = undefined;
    if (entry.mountCount === 0 || isSessionTurnActive(sessionId)) return;
    void runScopePrecheck(scopeKey, sessionId, planRequestId, sig, rootsSig, false, true);
  }, delay);
}

function runScopePrecheck(
  scopeKey: string,
  sessionId: string,
  planRequestId: string | undefined,
  sig: string,
  rootsSig: string,
  forceFresh = false,
  isRetry = false,
): Promise<WorktreeIsolatePrecheck | null> {
  const fullKey = `${scopeKey}\0${sig}`;
  if (!forceFresh) {
    const existing = inFlightPrechecks.get(fullKey);
    if (existing) return existing;
  }

  const api = typeof window !== 'undefined' ? window.cyberslots?.worktreeIsolatePrecheck : undefined;
  if (typeof api !== 'function') return Promise.resolve(null);

  const entry = getOrCreateEntry(scopeKey, sessionId, planRequestId, rootsSig);
  clearEntryBusyTimer(entry);
  if (!isRetry) entry.retryAttempt = 0;
  const seq = nextPrecheckSeq(scopeKey);
  const req = {
    sessionId,
    forPlan: true,
    ...(planRequestId ? { planRequestId } : {}),
  };

  const promise = Promise.resolve()
    .then(() => api(req))
    .then(
      (res) => res ?? null,
      (err) => {
        rlog.warn('chat', 'plan worktreeIsolatePrecheck failed', {
          sessionId,
          msg: parseWorktreeIsolateError(err).message,
        });
        return null;
      },
    )
    .then((normalized) => {
      if (latestSeqByScope.get(scopeKey) === seq) {
        entry.rootsSig = rootsSig;
        entry.state = resolvePrecheckAfterLoad(entry.state, scopeKey, rootsSig, normalized);
        if (normalized === null) {
          // 瞬态失败清零冷却，保证用户紧接着重切/关终端即可立即重试。
          entry.lastRecheckAt = 0;
          entry.sig = '';
        } else {
          entry.sig = sig;
        }
        const retryable = shouldRetryWorktreeIsolatePrecheck(normalized);
        if (!retryable) entry.retryAttempt = 0;
        if (retryable && entry.mountCount > 0 && !isSessionTurnActive(sessionId)) {
          schedulePrecheckRetry(
            entry,
            scopeKey,
            sessionId,
            planRequestId,
            sig,
            rootsSig,
            isRetry ? entry.retryAttempt + 1 : 1,
          );
        }
        // 排在退避排程之后打印，retryAttempt 才是「刚排上的那一发」而不是上一次的旧值。
        // 低频（每次预检 + 有限重试）用 info：默认 CS_LOG_LEVEL=info 也会落盘，便于诊断实施按钮不可点。
        rlog.info('chat', 'plan worktree isolate precheck', {
          sessionId,
          ...(planRequestId ? { planRequestId } : {}),
          eligible: normalized?.eligible ?? null,
          ...(normalized?.reason ? { reason: normalized.reason } : {}),
          ...(normalized?.multiRootBlockKind ? { multiRootBlockKind: normalized.multiRootBlockKind } : {}),
          ...(normalized?.sourceDirtyCount !== undefined ? { sourceDirtyCount: normalized.sourceDirtyCount } : {}),
          rootsSig,
          retryAttempt: entry.retryAttempt,
          retryPending: entry.busyTimer !== undefined,
          mountCount: entry.mountCount,
          turnActive: isSessionTurnActive(sessionId),
        });
        notifyEntry(entry);
      }
      return normalized;
    })
    .finally(() => {
      if (inFlightPrechecks.get(fullKey) === promise) {
        inFlightPrechecks.delete(fullKey);
      }
    });

  inFlightPrechecks.set(fullKey, promise);
  return promise;
}

function triggerWatchedRecheck(bypassCooldown: boolean, targetScopeKey?: string): void {
  const now = Date.now();
  const candidates = targetScopeKey
    ? ([watchEntries.get(targetScopeKey)].filter(Boolean) as PlanWatchEntry[])
    : [...watchEntries.values()];
  for (const entry of candidates) {
    const scopeKey = `${entry.sessionId}\0${entry.planRequestId ?? ''}`;
    if (entry.mountCount <= 0 || isSessionTurnActive(entry.sessionId)) continue;
    if (!bypassCooldown && !shouldWatchWorktreeIsolateRecheck(entry.state)) continue;
    if (
      !bypassCooldown &&
      entry.lastRecheckAt > 0 &&
      now - entry.lastRecheckAt < WORKTREE_ISOLATE_RECHECK_COOLDOWN_MS
    ) {
      continue;
    }
    entry.lastRecheckAt = now;
    entry.sig = '';
    const storeState = useChatStore.getState();
    const meta = storeState.sessions.find((m) => m.id === entry.sessionId);
    const workspace = meta?.workspaceId
      ? storeState.settings?.workspaces.find((w) => w.id === meta.workspaceId)
      : undefined;
    const rootsSig = sessionWorkspaceRoots(meta, workspace).join('|');
    const sig = `${meta?.status ?? ''}\0${storeState.changesRefreshTick[entry.sessionId] ?? 0}\0${meta?.updatedAt ?? 0}\0${storeState.ui[entry.sessionId]?.messages.length ?? 0}\0${rootsSig}`;
    void runScopePrecheck(scopeKey, entry.sessionId, entry.planRequestId, sig, rootsSig, bypassCooldown);
  }
}

let unsubscribeExternalBus: (() => void) | null = null;

function retainGlobalListeners(): void {
  globalWatchRefCount += 1;
  if (globalListenersAttached) return;
  unsubscribeExternalBus = externalRefreshBus.subscribe(
    (ev) => {
      if (ev.source === 'focus') triggerWatchedRecheck(false);
      else if (ev.source === 'xterm-blur') triggerWatchedRecheck(true);
    },
    { attachDom: true },
  );
  globalListenersAttached = true;
}

function releaseGlobalListeners(): void {
  globalWatchRefCount = Math.max(0, globalWatchRefCount - 1);
  if (globalWatchRefCount === 0 && globalListenersAttached) {
    unsubscribeExternalBus?.();
    unsubscribeExternalBus = null;
    globalListenersAttached = false;
  }
}

/** 当前会话是否正在后台准备隔离 Worktree（供全局快捷键与审批卡防重入锁）。 */
export function isPlanWorktreeIsolateBusy(sessionId: string): boolean {
  return busySessions.has(sessionId);
}

/** 测试隔离辅助：清空模块级预检状态表、定时器、忙态订阅并摘除全局监听。 */
export function resetPlanWorktreeIsolateCacheForTest(): void {
  for (const entry of watchEntries.values()) {
    clearEntryBusyTimer(entry);
    entry.listeners.clear();
    entry.mountCount = 0;
  }
  watchEntries.clear();
  inFlightPrechecks.clear();
  latestSeqByScope.clear();
  busySessions.clear();
  if (globalListenersAttached) {
    unsubscribeExternalBus?.();
    unsubscribeExternalBus = null;
    globalListenersAttached = false;
  }
  globalWatchRefCount = 0;
  clearPlanWorktreeBusyForTest();
  notifyBusy();
}

export function usePlanWorktreeIsolate({
  sessionId,
  enabled,
  planRequestId,
  messageId,
}: UsePlanWorktreeIsolateOptions): UsePlanWorktreeIsolateResult {
  const status = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.status ?? '');
  const changesTick = useChatStore((s) => s.changesRefreshTick[sessionId] ?? 0);
  const updatedAt = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.updatedAt ?? 0);
  const msgCount = useChatStore((s) => s.ui[sessionId]?.messages.length ?? 0);
  const rootsSig = useChatStore((s) => {
    const meta = s.sessions.find((m) => m.id === sessionId);
    const workspace = meta?.workspaceId
      ? s.settings?.workspaces.find((w) => w.id === meta.workspaceId)
      : undefined;
    return sessionWorkspaceRoots(meta, workspace).join('|');
  });

  const turnActive = status === 'running' || status === 'starting';
  const scopeKey = `${sessionId}\0${planRequestId ?? ''}`;
  const sig = `${status}\0${changesTick}\0${updatedAt}\0${msgCount}\0${rootsSig}`;
  const fullKey = `${scopeKey}\0${sig}`;

  const [, forceRender] = useState(0);
  const [busy, setBusy] = useState(() => busySessions.has(sessionId));

  useEffect(() => {
    const sync = (): void => setBusy(busySessions.has(sessionId));
    sync();
    busyListeners.add(sync);
    return () => {
      busyListeners.delete(sync);
    };
  }, [sessionId]);

  useEffect(() => {
    if (!enabled || !sessionId || turnActive) return;
    const entry = getOrCreateEntry(scopeKey, sessionId, planRequestId, rootsSig);
    entry.mountCount += 1;
    const sync = (): void => forceRender((n) => n + 1);
    entry.listeners.add(sync);
    retainGlobalListeners();
    return () => {
      entry.listeners.delete(sync);
      entry.mountCount = Math.max(0, entry.mountCount - 1);
      if (entry.mountCount === 0) clearEntryBusyTimer(entry);
      releaseGlobalListeners();
    };
  }, [enabled, sessionId, planRequestId, scopeKey, turnActive]);

  useEffect(() => {
    if (!enabled || !sessionId || turnActive) return;
    const entry = getOrCreateEntry(scopeKey, sessionId, planRequestId, rootsSig);
    const cachedStable =
      entry.sig === sig &&
      entry.rootsSig === rootsSig &&
      shouldCacheWorktreeIsolatePrecheck(entry.state?.precheck ?? null);
    if (cachedStable || inFlightPrechecks.has(fullKey)) return;
    void runScopePrecheck(scopeKey, sessionId, planRequestId, sig, rootsSig);
  }, [enabled, sessionId, planRequestId, scopeKey, sig, rootsSig, fullKey, turnActive]);

  const entry = watchEntries.get(scopeKey);
  const precheck =
    enabled &&
    sessionId &&
    !turnActive &&
    entry?.state &&
    entry.state.scopeKey === scopeKey &&
    entry.state.rootsSig === rootsSig
      ? entry.state.precheck
      : null;

  const eligible = Boolean(enabled && !turnActive && precheck?.eligible === true);
  const eligibleRef = useRef(eligible);
  eligibleRef.current = eligible;

  const implementInWorktree = useCallback(async (): Promise<void> => {
    if (!eligibleRef.current || busySessions.has(sessionId)) return;
    const api =
      typeof window !== 'undefined' ? window.cyberslots?.worktreeImplementPlanInWorktree : undefined;
    if (typeof api !== 'function') return;

    setSessionBusy(sessionId, true);
    try {
      const handleImplementResult = (
        res: Awaited<ReturnType<NonNullable<typeof window.cyberslots.worktreeImplementPlanInWorktree>>>,
        isResume: boolean,
      ): void => {
        if (!isResume) {
          // 若用户在途未切走才切入新会话；已切走时仅入库，绝不抢当前焦点。
          if (useChatStore.getState().activeSessionId === sessionId) {
            useChatStore.getState().adoptBranchedSession(res.meta);
          } else {
            useChatStore.getState().adoptBranchedSession(res.meta, { switchTo: false });
          }
        } else {
          useChatStore.setState((s) => ({
            sessions: [res.meta, ...s.sessions.filter((x) => x.id !== res.meta.id)],
          }));
        }
        const branch = res.meta.worktree?.branch ?? '';
        const warningText = (res.warnings ?? []).filter(Boolean).join(translate('punctSemicolon'));
        if (res.stage === 'prompt-failed') {
          const untrusted = parseUntrustedWorkspaceError(res.promptError);
          if (untrusted && untrusted.engine === res.meta.engine) {
            if (warningText) {
              showToast({
                message: warningText,
                kind: 'warn',
                duration: WARNING_TOAST_DURATION_MS,
              });
            }
            useTrustStore.getState().requestTrust({
              engine: untrusted.engine as EngineId,
              cwd: untrusted.cwd,
              ...(untrusted.profileId ? { profileId: untrusted.profileId } : {}),
              resume: async () => {
                try {
                  const retried = await api({
                    sessionId,
                    resumeChildSessionId: res.meta.id,
                    ...(messageId ? { messageId } : {}),
                    ...(planRequestId ? { planRequestId } : {}),
                  });
                  handleImplementResult(retried, true);
                } catch (retryErr) {
                  rlog.error('chat', 'worktreeImplementPlanInWorktree resume failed', { sessionId, childId: res.meta.id }, retryErr);
                  const parsed = parseWorktreeIsolateError(retryErr);
                  const errSpec = worktreeIsolateSubmitErrorSpec(parsed.kind, parsed.message);
                  showToast({
                    message: errSpec ? translate(errSpec.key, errSpec.params) : parsed.message,
                    kind: 'error',
                  });
                }
              },
            });
          } else {
            const baseMsg = translate('worktreeIsolatePlanPromptFailed', { branch });
            showToast({
              message: warningText
                ? `${baseMsg}${translate('punctParenOpen')}${warningText}${translate('punctParenClose')}`
                : baseMsg,
              kind: 'warn',
              ...(warningText ? { duration: WARNING_TOAST_DURATION_MS } : {}),
            });
          }
        } else if (warningText) {
          const baseMsg = translate('worktreeIsolateSuccess', { branch });
          showToast({
            message: `${baseMsg}${translate('punctParenOpen')}${warningText}${translate('punctParenClose')}`,
            kind: 'warn',
            duration: WARNING_TOAST_DURATION_MS,
          });
        } else {
          showToast({
            message: translate('worktreeIsolateSuccess', { branch }),
            kind: 'success',
          });
        }
      };

      const res = await api({
        sessionId,
        ...(messageId ? { messageId } : {}),
        ...(planRequestId ? { planRequestId } : {}),
      });
      handleImplementResult(res, false);
    } catch (err) {
      rlog.error('chat', 'worktreeImplementPlanInWorktree ipc failed', { sessionId }, err);
      const parsed = parseWorktreeIsolateError(err);
      const errSpec = worktreeIsolateSubmitErrorSpec(parsed.kind, parsed.message);
      const detailMsg = errSpec ? translate(errSpec.key, errSpec.params) : parsed.message;
      const residueMsg = parsed.residues?.length
        ? ` ${translate('worktreeIsolateResidueHint', {
            items: parsed.residues.join(translate('punctSemicolon')),
          })}`
        : '';
      showToast({
        message: `${translate('worktreeIsolateFailed', { msg: detailMsg })}${residueMsg}`,
        kind: 'error',
        ...(parsed.residues?.length ? { duration: WARNING_TOAST_DURATION_MS } : {}),
      });
      if (shouldRecheckAfterIsolateSubmitError(parsed)) {
        triggerWatchedRecheck(true, scopeKey);
      }
    } finally {
      setSessionBusy(sessionId, false);
    }
  }, [sessionId, messageId, planRequestId, scopeKey]);

  return {
    eligible,
    busy,
    implementInWorktree,
  };
}
