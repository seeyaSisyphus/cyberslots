/**
 * useWorktreeMergeController — worktree 合流面板/抽屉的双端无头状态机。
 *
 * 统一桌面 `WorktreeMergePanel` 与手机 `WorktreeMergeSheet` 的：
 *  - precheck 派生状态（loading / success / conflict / dirty / nothing / blocked / merge）
 *  - 请求令牌 / 会话切换失效守卫与重置
 *  - `retry` / `doQuickCommit` / `doAbort` / `doFinalize` / `doApply` / `doDispatch` 状态迁移
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  WorktreeMergeApplyResult,
  WorktreeMergeFinalizeResult,
  WorktreeMergePrecheck,
  WorktreeMergePrecheckEntry,
  WorktreeQuickCommitResult,
} from '@shared/ipc';
import { deriveWorktreeMergeRail } from '@shared/worktreeMergeRail';

export type WorktreeMergeBusyKind = 'apply' | 'ai' | 'finalize' | 'abort' | 'commit' | 'done';
export type WorktreeMergeView = 'loading' | 'success' | 'conflict' | 'dirty' | 'nothing' | 'blocked' | 'merge';
export type WorktreeCommitOutcome = { kind: 'done'; title: string; hashes: string } | { kind: 'noop' };

export function worktreeEntryKey(e: { sourceRepo: string; branch: string }): string {
  return `${e.sourceRepo}|${e.branch}`;
}

export function isWorktreeBlockedEntry(e: WorktreeMergePrecheckEntry): boolean {
  return (
    e.baseMissing ||
    e.branchSwitched ||
    e.checkoutMissing ||
    (e.baseDirtyFiles?.length ?? 0) > 0
  );
}

export interface DerivedWorktreeMergeState {
  readonly entries: WorktreeMergePrecheckEntry[];
  readonly blockedEntries: WorktreeMergePrecheckEntry[];
  readonly blockedAny: boolean;
  readonly mergeBases: string[];
  readonly mergeInProgress: boolean;
  readonly unresolvedFiles: string[];
  readonly dirtyEntries: WorktreeMergePrecheckEntry[];
  readonly mergeEntries: WorktreeMergePrecheckEntry[];
  readonly conflictPreview: WorktreeMergePrecheckEntry[];
  readonly totalAhead: number;
  readonly anyMerged: boolean;
  readonly effectiveCleanup: boolean;
  readonly canUseChatTitle: boolean;
  readonly view: WorktreeMergeView;
}

export function deriveWorktreeMergeState(params: {
  readonly data: WorktreeMergePrecheck | null;
  readonly result: WorktreeMergeFinalizeResult | null;
  readonly busy: WorktreeMergeBusyKind | null;
  readonly cleanup: boolean;
  readonly lastRef: boolean;
  readonly chatTitle?: string;
}): DerivedWorktreeMergeState {
  const { data, result, busy, cleanup, lastRef, chatTitle } = params;
  const entries = data?.entries ?? [];
  const blockedEntries = entries.filter(isWorktreeBlockedEntry);
  const blockedAny = blockedEntries.length > 0;
  const mergeBases = [...new Set(entries.map((e) => e.baseBranch).filter(Boolean))];
  const rail = deriveWorktreeMergeRail(entries);
  const mergeInProgress = rail?.mergeInProgress ?? false;
  const unresolvedFiles = entries
    .filter((e) => e.mergeInProgress)
    .flatMap((e) => e.unresolvedFiles);
  // 面板专用：已合入但 dirty 的检出仍要提供先提交/阻断入口；行条提示另走 hasDirtyWorktreeEntries。
  const dirtyEntries = entries.filter((e) => e.dirtyFiles.length > 0);
  const mergeEntries = entries.filter((e) => e.commitsAhead > 0 && !e.alreadyMerged);
  const conflictPreview = entries.filter((e) => (e.conflictFiles?.length ?? 0) > 0);
  const totalAhead = rail?.totalAhead ?? 0;
  const anyMerged = entries.some((e) => e.alreadyMerged);
  const effectiveCleanup = cleanup && lastRef;
  const canUseChatTitle = Boolean(chatTitle && chatTitle !== '新会话' && chatTitle !== 'New chat');

  const view: WorktreeMergeView =
    result && busy !== 'done'
      ? 'success'
      : !data
        ? 'loading'
        : mergeInProgress
          ? 'conflict'
          : data.dirty
            ? 'dirty'
            : data.nothingToMerge && !blockedAny
              ? 'nothing'
              : blockedAny || !data.mergeable
                ? 'blocked'
                : 'merge';

  return {
    entries,
    blockedEntries,
    blockedAny,
    mergeBases,
    mergeInProgress,
    unresolvedFiles,
    dirtyEntries,
    mergeEntries,
    conflictPreview,
    totalAhead,
    anyMerged,
    effectiveCleanup,
    canUseChatTitle,
    view,
  };
}

function collectEntryErrors(
  entries: ReadonlyArray<{ sourceRepo: string; branch: string; status: string; error?: string }>,
): { errors: Record<string, string>; firstError: string | undefined } {
  const errors: Record<string, string> = {};
  let firstError: string | undefined;
  for (const e of entries) {
    if (e.status === 'error' && e.error) {
      errors[worktreeEntryKey(e)] = e.error;
      if (firstError === undefined) firstError = e.error;
    }
  }
  return { errors, firstError };
}

export interface UseWorktreeMergeControllerOptions {
  readonly open: boolean;
  readonly sessionId: string | null | undefined;
  readonly hostBusy?: boolean;
  readonly sessionStatus?: string;
  readonly chatTitle?: string;
  readonly lastRefOverride?: boolean;
  readonly actionFailedText: string;
  readonly formatError?: (err: unknown) => string;
  readonly isCurrentSession?: (sid: string) => boolean;
  readonly holdDoneOnFinalize?: boolean;
  readonly closeOnDispatch?: boolean;
  readonly fetchPrecheck: (sid: string) => Promise<{ precheck: WorktreeMergePrecheck | null; lastRef?: boolean }>;
  readonly applyMerge: (sid: string) => Promise<WorktreeMergeApplyResult>;
  readonly finalizeMerge: (sid: string, cleanup: boolean) => Promise<WorktreeMergeFinalizeResult>;
  readonly abortMerge: (sid: string) => Promise<void>;
  readonly quickCommit: (sid: string, title: string) => Promise<WorktreeQuickCommitResult>;
  readonly dispatchMerge: (sid: string, kind: 'commit' | 'conflict', title?: string) => Promise<void>;
  readonly setActionError: (sid: string, message: string) => void;
  readonly clearActionError: (sid: string) => void;
  readonly onPrecheckError?: (sid: string, err: unknown) => void;
  readonly onActionError?: (action: 'apply' | 'finalize' | 'abort' | 'commit' | 'dispatch', sid: string, err: unknown) => void;
  readonly onAfterMutate?: (sid: string) => void;
  readonly onQuickCommitDone?: (sid: string, res: WorktreeQuickCommitResult, title: string, hashes: string | null) => void;
  readonly onFinalizeSuccess?: (sid: string, res: WorktreeMergeFinalizeResult) => void;
  readonly onDispatchSuccess?: (sid: string, kind: 'commit' | 'conflict') => void;
  readonly onImpactLight?: () => void;
}

function defaultErrMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function useWorktreeMergeController({
  open,
  sessionId,
  hostBusy = false,
  sessionStatus,
  chatTitle,
  lastRefOverride,
  actionFailedText,
  formatError = defaultErrMsg,
  isCurrentSession,
  holdDoneOnFinalize = false,
  closeOnDispatch = false,
  fetchPrecheck,
  applyMerge,
  finalizeMerge,
  abortMerge,
  quickCommit,
  dispatchMerge,
  setActionError,
  clearActionError,
  onPrecheckError,
  onActionError,
  onAfterMutate,
  onQuickCommitDone,
  onFinalizeSuccess,
  onDispatchSuccess,
  onImpactLight,
}: UseWorktreeMergeControllerOptions) {
  const [data, setData] = useState<WorktreeMergePrecheck | null>(null);
  const [dataSessionId, setDataSessionId] = useState<string | null>(null);
  const [fetchedLastRef, setFetchedLastRef] = useState(true);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState<WorktreeMergeBusyKind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [entryErrors, setEntryErrors] = useState<Record<string, string>>({});
  const [result, setResult] = useState<WorktreeMergeFinalizeResult | null>(null);
  const [cleanup, setCleanup] = useState(true);
  const [confirmAbort, setConfirmAbort] = useState(false);
  const [commitTitle, setCommitTitle] = useState('');
  const [commitOutcome, setCommitOutcome] = useState<WorktreeCommitOutcome | null>(null);

  const reqToken = useRef(0);
  const prevStatus = useRef(sessionStatus);
  const cbRef = useRef({
    formatError,
    isCurrentSession,
    fetchPrecheck,
    applyMerge,
    finalizeMerge,
    abortMerge,
    quickCommit,
    dispatchMerge,
    setActionError,
    clearActionError,
    onPrecheckError,
    onActionError,
    onAfterMutate,
    onQuickCommitDone,
    onFinalizeSuccess,
    onDispatchSuccess,
    onImpactLight,
  });
  cbRef.current = {
    formatError,
    isCurrentSession,
    fetchPrecheck,
    applyMerge,
    finalizeMerge,
    abortMerge,
    quickCommit,
    dispatchMerge,
    setActionError,
    clearActionError,
    onPrecheckError,
    onActionError,
    onAfterMutate,
    onQuickCommitDone,
    onFinalizeSuccess,
    onDispatchSuccess,
    onImpactLight,
  };

  const lastRef = lastRefOverride !== undefined ? lastRefOverride : fetchedLastRef;

  const isAlive = useCallback((sid: string, token?: number): boolean => {
    if (token !== undefined && reqToken.current !== token) return false;
    const guard = cbRef.current.isCurrentSession;
    if (guard && !guard(sid)) return false;
    return true;
  }, []);

  const refresh = useCallback(
    async (sid: string): Promise<void> => {
      const token = ++reqToken.current;
      setChecking(true);
      try {
        const res = await cbRef.current.fetchPrecheck(sid);
        if (!isAlive(sid, token)) return;
        setData(res.precheck);
        setDataSessionId(sid);
        if (res.lastRef !== undefined) setFetchedLastRef(res.lastRef);
        setError(null);
      } catch (err) {
        if (!isAlive(sid, token)) return;
        cbRef.current.onPrecheckError?.(sid, err);
        setError(cbRef.current.formatError(err));
      } finally {
        if (reqToken.current === token) setChecking(false);
      }
    },
    [isAlive],
  );

  const retry = useCallback((): void => {
    setEntryErrors({});
    setError(null);
    if (sessionId) void refresh(sessionId);
  }, [sessionId, refresh]);

  useEffect(() => {
    if (!open || !sessionId) return;
    setData(null);
    setDataSessionId(null);
    setResult(null);
    setError(null);
    setEntryErrors({});
    setBusy(null);
    setConfirmAbort(false);
    setCleanup(true);
    setCommitTitle('');
    setCommitOutcome(null);
    void refresh(sessionId);
  }, [open, sessionId, refresh]);

  useEffect(() => {
    const prev = prevStatus.current;
    prevStatus.current = sessionStatus;
    if (!open || !sessionId || result) return;
    const wasBusy = prev === 'running' || prev === 'awaiting' || prev === 'starting';
    const nowBusy = sessionStatus === 'running' || sessionStatus === 'awaiting' || sessionStatus === 'starting';
    if (wasBusy && !nowBusy) void refresh(sessionId);
  }, [open, sessionId, sessionStatus, result, refresh]);

  const doDispatch = async (kind: 'commit' | 'conflict', title?: string): Promise<string | null> => {
    if (!sessionId || busy || hostBusy) return null;
    cbRef.current.onImpactLight?.();
    if (!closeOnDispatch) {
      setBusy('ai');
      setError(null);
      cbRef.current.clearActionError(sessionId);
      setCommitOutcome(null);
    }
    try {
      await cbRef.current.dispatchMerge(sessionId, kind, title?.trim() ? title.trim() : undefined);
      cbRef.current.onDispatchSuccess?.(sessionId, kind);
      return null;
    } catch (err) {
      cbRef.current.onActionError?.('dispatch', sessionId, err);
      const msg = cbRef.current.formatError(err);
      if (!closeOnDispatch) cbRef.current.setActionError(sessionId, msg);
      return msg;
    } finally {
      if (!closeOnDispatch) setBusy(null);
    }
  };

  const doFinalize = async (forceCleanup?: boolean): Promise<void> => {
    if (!sessionId || busy || hostBusy) return;
    const cl = forceCleanup ?? (cleanup && lastRef);
    setBusy('finalize');
    setError(null);
    setEntryErrors({});
    cbRef.current.clearActionError(sessionId);
    setCommitOutcome(null);
    let heldDone = false;
    try {
      const r = await cbRef.current.finalizeMerge(sessionId, cl);
      cbRef.current.onAfterMutate?.(sessionId);
      if (!isAlive(sessionId)) return;
      if (r.ok) {
        cbRef.current.clearActionError(sessionId);
        setResult(r);
        if (holdDoneOnFinalize) {
          setBusy('done');
          heldDone = true;
        }
        cbRef.current.onFinalizeSuccess?.(sessionId, r);
      } else {
        const { errors, firstError } = collectEntryErrors(r.entries);
        setEntryErrors(errors);
        cbRef.current.setActionError(sessionId, firstError ?? actionFailedText);
        await refresh(sessionId);
      }
    } catch (err) {
      cbRef.current.onActionError?.('finalize', sessionId, err);
      cbRef.current.setActionError(sessionId, cbRef.current.formatError(err));
    } finally {
      if (!heldDone) setBusy(null);
    }
  };

  const doApply = async (mode: 'plain' | 'ai' | 'manual' = 'plain'): Promise<void> => {
    if (!sessionId || busy || hostBusy || !data) return;
    cbRef.current.onImpactLight?.();
    setBusy(mode === 'ai' ? 'ai' : 'apply');
    setEntryErrors({});
    setError(null);
    cbRef.current.clearActionError(sessionId);
    setCommitOutcome(null);
    let finalized = false;
    try {
      const r = await cbRef.current.applyMerge(sessionId);
      cbRef.current.onAfterMutate?.(sessionId);
      if (!isAlive(sessionId)) return;
      const { errors, firstError } = collectEntryErrors(r.entries);
      if (!r.conflicted && firstError) {
        setEntryErrors({});
        cbRef.current.setActionError(sessionId, firstError);
      } else {
        setEntryErrors(errors);
      }
      if (r.readyToFinalize) {
        finalized = true;
        const cl = cleanup && lastRef;
        setBusy('finalize');
        const fin = await cbRef.current.finalizeMerge(sessionId, cl);
        cbRef.current.onAfterMutate?.(sessionId);
        if (!isAlive(sessionId)) return;
        if (fin.ok) {
          cbRef.current.clearActionError(sessionId);
          setResult(fin);
          if (holdDoneOnFinalize) {
            setBusy('done');
            finalized = true;
          } else {
            finalized = false;
          }
          cbRef.current.onFinalizeSuccess?.(sessionId, fin);
          return;
        }
        const finErrs = collectEntryErrors(fin.entries);
        setEntryErrors(finErrs.errors);
        cbRef.current.setActionError(sessionId, finErrs.firstError ?? actionFailedText);
        finalized = false;
        await refresh(sessionId);
        return;
      }
      if (mode === 'ai' && r.conflicted) {
        const hasConflicted = r.entries.some((e) => e.status === 'conflicted');
        if (hasConflicted) {
          try {
            await cbRef.current.dispatchMerge(sessionId, 'conflict');
            cbRef.current.onDispatchSuccess?.(sessionId, 'conflict');
            return;
          } catch (err) {
            cbRef.current.onActionError?.('dispatch', sessionId, err);
            cbRef.current.setActionError(sessionId, cbRef.current.formatError(err));
          }
        }
      }
      await refresh(sessionId);
    } catch (err) {
      cbRef.current.onActionError?.('apply', sessionId, err);
      cbRef.current.setActionError(sessionId, cbRef.current.formatError(err));
    } finally {
      if (!(holdDoneOnFinalize && finalized)) setBusy(null);
    }
  };

  const doAbort = async (): Promise<void> => {
    if (!sessionId || busy || hostBusy) return;
    setBusy('abort');
    setError(null);
    cbRef.current.clearActionError(sessionId);
    setCommitOutcome(null);
    try {
      await cbRef.current.abortMerge(sessionId);
      setConfirmAbort(false);
      cbRef.current.onAfterMutate?.(sessionId);
      await refresh(sessionId);
    } catch (err) {
      cbRef.current.onActionError?.('abort', sessionId, err);
      cbRef.current.setActionError(sessionId, cbRef.current.formatError(err));
      setConfirmAbort(false);
    } finally {
      setBusy(null);
    }
  };

  const doQuickCommit = async (): Promise<void> => {
    if (!sessionId || busy || hostBusy || !data) return;
    const title = commitTitle.trim();
    if (!title) return;
    cbRef.current.onImpactLight?.();
    setBusy('commit');
    setError(null);
    cbRef.current.clearActionError(sessionId);
    setEntryErrors({});
    setCommitOutcome(null);
    try {
      const r = await cbRef.current.quickCommit(sessionId, title);
      cbRef.current.onAfterMutate?.(sessionId);
      if (!r.ok) {
        const { errors } = collectEntryErrors(r.entries);
        setEntryErrors(errors);
        cbRef.current.onQuickCommitDone?.(sessionId, r, title, null);
      } else {
        const done = r.entries.filter((e) => e.status === 'done');
        const hashes = done.length > 0 ? done.map((e) => `${e.branch}@${e.hash}`).join(', ') : null;
        if (hashes) setCommitOutcome({ kind: 'done', title, hashes });
        else setCommitOutcome({ kind: 'noop' });
        setCommitTitle('');
        cbRef.current.onQuickCommitDone?.(sessionId, r, title, hashes);
      }
      await refresh(sessionId);
    } catch (err) {
      cbRef.current.onActionError?.('commit', sessionId, err);
      cbRef.current.setActionError(sessionId, cbRef.current.formatError(err));
    } finally {
      setBusy(null);
    }
  };

  const scopedData = dataSessionId === sessionId ? data : null;
  const derived = deriveWorktreeMergeState({
    data: scopedData,
    result,
    busy,
    cleanup,
    lastRef,
    chatTitle,
  });

  const actionDisabled = busy !== null || checking || hostBusy;
  const sessionBusy =
    sessionStatus === 'running' || sessionStatus === 'awaiting' || sessionStatus === 'starting';

  return {
    data: scopedData,
    dataSessionId: scopedData ? dataSessionId : null,
    lastRef,
    checking,
    busy,
    error,
    entryErrors,
    result,
    cleanup,
    setCleanup,
    confirmAbort,
    setConfirmAbort,
    commitTitle,
    setCommitTitle,
    commitOutcome,
    actionDisabled,
    sessionBusy,
    ...derived,
    refresh,
    retry,
    doFinalize,
    doApply,
    doAbort,
    doQuickCommit,
    doDispatch,
  };
}
