/**
 * usePlanWorktreeIsolate — Plan 模式三处实施面（PlanDocCard / PlanDocPanel / PermissionSheet）
 * 共用的「在 Worktree 中实施」预检缓存与零打断直达 Hook。
 *
 * - 按 `sessionId + planRequestId + status + changesTick + updatedAt + msgCount + rootsSig` 去重单飞，避免卡片与右侧面板同时挂载重复发 IPC；
 * - 按 `sessionId` 共享在途忙态，防止快速连续点击多个实施面入口重复创建分支会话；
 * - 点击直达 `worktreeImplementPlanInWorktree`，成功后立即 `adoptBranchedSession` 并以 Toast 反馈结果。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { parseWorktreeIsolateError, type WorktreeIsolatePrecheck } from '@shared/worktreeIsolate';
import { translate } from '../i18n';
import { rlog } from '../log/logger';
import { clearPlanWorktreeBusyForTest, markPlanWorktreeBusy, useChatStore } from '../store/chatStore';
import { showToast } from '../store/toastStore';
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

interface CachedPrecheck {
  sig: string;
  precheck: WorktreeIsolatePrecheck | null;
}

const PRECHECK_CACHE_MAX = 64;
const LATEST_SEQ_MAX = 256;
const TRANSIENT_BUSY_RETRY_DELAY_MS = 800;
const WARNING_TOAST_DURATION_MS = 6000;

const precheckCache = new Map<string, CachedPrecheck>();
const inFlightPrechecks = new Map<string, Promise<WorktreeIsolatePrecheck | null>>();
const latestSeqByBaseKey = new Map<string, number>();
const busySessions = new Set<string>();
const busyListeners = new Set<() => void>();

function notifyBusy(): void {
  for (const listener of busyListeners) listener();
}

function setSessionBusy(sessionId: string, active: boolean): void {
  if (active) busySessions.add(sessionId);
  else busySessions.delete(sessionId);
  markPlanWorktreeBusy(sessionId, active);
  notifyBusy();
}

function writePrecheckCache(baseKey: string, sig: string, precheck: WorktreeIsolatePrecheck | null): void {
  if (precheckCache.size >= PRECHECK_CACHE_MAX && !precheckCache.has(baseKey)) {
    const oldest = precheckCache.keys().next().value;
    if (oldest !== undefined) precheckCache.delete(oldest);
  }
  precheckCache.set(baseKey, { sig, precheck });
}

function nextPrecheckSeq(baseKey: string): number {
  if (latestSeqByBaseKey.size >= LATEST_SEQ_MAX && !latestSeqByBaseKey.has(baseKey)) {
    const oldest = latestSeqByBaseKey.keys().next().value;
    if (oldest !== undefined) latestSeqByBaseKey.delete(oldest);
  }
  const next = (latestSeqByBaseKey.get(baseKey) ?? 0) + 1;
  latestSeqByBaseKey.set(baseKey, next);
  return next;
}

function isTransientBusyPrecheck(res: WorktreeIsolatePrecheck | null): boolean {
  return res !== null && !res.eligible && res.reason === 'busy';
}

/** 瞬态或可被外部/内置终端 git commit 改变的结果不入模块级长缓存，切会话或重挂载时即时重查（同时保留 inFlight 单飞去重）。 */
function isVolatilePrecheck(res: WorktreeIsolatePrecheck | null): boolean {
  return res !== null && !res.eligible && (res.reason === 'busy' || res.reason === 'has-changes');
}

function loadPlanPrecheck(
  sessionId: string,
  planRequestId: string | undefined,
  baseKey: string,
  sig: string,
  fullKey: string,
): Promise<WorktreeIsolatePrecheck | null> {
  const existing = inFlightPrechecks.get(fullKey);
  if (existing) return existing;

  const api = typeof window !== 'undefined' ? window.cyberslots?.worktreeIsolatePrecheck : undefined;
  if (typeof api !== 'function') return Promise.resolve(null);

  const req = {
    sessionId,
    forPlan: true,
    ...(planRequestId ? { planRequestId } : {}),
  };
  const seq = nextPrecheckSeq(baseKey);

  const promise = Promise.resolve()
    .then(() => api(req))
    .then(
      (res) => {
        const normalized = res ?? null;
        if (
          normalized !== null &&
          !isVolatilePrecheck(normalized) &&
          latestSeqByBaseKey.get(baseKey) === seq
        ) {
          writePrecheckCache(baseKey, sig, normalized);
        }
        return normalized;
      },
      (err) => {
        rlog.warn('chat', 'plan worktreeIsolatePrecheck failed', {
          sessionId,
          msg: parseWorktreeIsolateError(err).message,
        });
        return null;
      },
    )
    .finally(() => {
      if (inFlightPrechecks.get(fullKey) === promise) {
        inFlightPrechecks.delete(fullKey);
      }
    });

  inFlightPrechecks.set(fullKey, promise);
  return promise;
}

/** 当前会话是否正在后台准备隔离 Worktree（供全局快捷键与审批卡防重入锁）。 */
export function isPlanWorktreeIsolateBusy(sessionId: string): boolean {
  return busySessions.has(sessionId);
}

/** 测试隔离辅助：清空模块级预检缓存与忙态订阅。 */
export function resetPlanWorktreeIsolateCacheForTest(): void {
  precheckCache.clear();
  inFlightPrechecks.clear();
  latestSeqByBaseKey.clear();
  busySessions.clear();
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
  const baseKey = `${sessionId}\0${planRequestId ?? ''}`;
  const sig = `${status}\0${changesTick}\0${updatedAt}\0${msgCount}\0${rootsSig}`;
  const fullKey = `${baseKey}\0${sig}`;

  const [fetched, setFetched] = useState<{ key: string; precheck: WorktreeIsolatePrecheck | null } | null>(null);
  const [busy, setBusy] = useState(() => busySessions.has(sessionId));
  const [recheckEpoch, setRecheckEpoch] = useState(0);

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
    const hit = precheckCache.get(baseKey);
    if (hit && hit.sig === sig) return;

    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = (allowRetry: boolean): void => {
      void loadPlanPrecheck(sessionId, planRequestId, baseKey, sig, fullKey).then((res) => {
        if (!alive) return;
        // 瞬态重查失败（res === null）时保留先前 has-changes 态，避免监听被静默撤下。
        setFetched((prev) =>
          res === null && prev?.key === fullKey && prev.precheck?.reason === 'has-changes'
            ? prev
            : { key: fullKey, precheck: res },
        );
        if (allowRetry && isTransientBusyPrecheck(res)) {
          timer = setTimeout(() => {
            timer = undefined;
            if (!alive) return;
            const curStatus = useChatStore.getState().sessions.find((m) => m.id === sessionId)?.status ?? '';
            if (curStatus === 'running' || curStatus === 'starting') return;
            const cached = precheckCache.get(baseKey);
            if (cached && cached.sig === sig) {
              setFetched({ key: fullKey, precheck: cached.precheck });
              return;
            }
            run(false);
          }, TRANSIENT_BUSY_RETRY_DELAY_MS);
        }
      });
    };

    run(true);

    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enabled, sessionId, planRequestId, baseKey, sig, fullKey, turnActive, recheckEpoch]);

  let precheck: WorktreeIsolatePrecheck | null = null;
  if (enabled && sessionId && !turnActive) {
    const cached = precheckCache.get(baseKey);
    if (cached && cached.sig === sig) precheck = cached.precheck;
    else if (fetched?.key === fullKey) precheck = fetched.precheck;
  }

  // 因存在未提交改动被拦截时，监听窗口重获焦点（外部终端 commit 后切回）及焦点离开内置 .xterm 终端自动重查。
  const blockedByUncommitted = Boolean(enabled && !turnActive && precheck?.reason === 'has-changes');
  useEffect(() => {
    if (!blockedByUncommitted || typeof window === 'undefined') return;
    const triggerRecheck = (): void => {
      precheckCache.delete(baseKey);
      setRecheckEpoch((n) => n + 1);
    };
    const onFocusOut = (e: FocusEvent): void => {
      const fromXterm = e.target instanceof Element && e.target.closest('.xterm') !== null;
      if (!fromXterm) return;
      const toXterm = e.relatedTarget instanceof Element && e.relatedTarget.closest('.xterm') !== null;
      if (!toXterm) triggerRecheck();
    };
    window.addEventListener('focus', triggerRecheck);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      window.removeEventListener('focus', triggerRecheck);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, [blockedByUncommitted, baseKey]);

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
      const res = await api({
        sessionId,
        ...(messageId ? { messageId } : {}),
        ...(planRequestId ? { planRequestId } : {}),
      });
      // 若用户在途未切走才切入新会话；已切走时仅入库，绝不抢当前焦点。
      if (useChatStore.getState().activeSessionId === sessionId) {
        useChatStore.getState().adoptBranchedSession(res.meta);
      } else {
        useChatStore.getState().adoptBranchedSession(res.meta, { switchTo: false });
      }
      const branch = res.meta.worktree?.branch ?? '';
      const warningText = (res.warnings ?? []).filter(Boolean).join(translate('punctSemicolon'));
      if (res.stage === 'prompt-failed') {
        const baseMsg = translate('worktreeIsolatePlanPromptFailed', { branch });
        showToast({
          message: warningText
            ? `${baseMsg}${translate('punctParenOpen')}${warningText}${translate('punctParenClose')}`
            : baseMsg,
          kind: 'warn',
          ...(warningText ? { duration: WARNING_TOAST_DURATION_MS } : {}),
        });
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
    } catch (err) {
      rlog.error('chat', 'worktreeImplementPlanInWorktree ipc failed', { sessionId }, err);
      showToast({
        message: translate('worktreeIsolateFailed', { msg: parseWorktreeIsolateError(err).message }),
        kind: 'error',
      });
    } finally {
      setSessionBusy(sessionId, false);
    }
  }, [sessionId, messageId, planRequestId]);

  return {
    eligible,
    busy,
    implementInWorktree,
  };
}
