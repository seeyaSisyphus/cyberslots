/**
 * @vitest-environment jsdom
 */
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  WorktreeMergeApplyResult,
  WorktreeMergeFinalizeResult,
  WorktreeMergePrecheck,
  WorktreeMergePrecheckEntry,
  WorktreeQuickCommitResult,
} from '@shared/ipc';
import {
  deriveWorktreeMergeState,
  useWorktreeMergeController,
  worktreeEntryKey,
} from './useWorktreeMergeController';

function entry(patch: Partial<WorktreeMergePrecheckEntry> = {}): WorktreeMergePrecheckEntry {
  return {
    sourceRepo: '/repo/a',
    branch: 'feat',
    path: '/wt/a',
    baseBranch: 'main',
    baseBranchFallback: false,
    baseMissing: false,
    branchSwitched: false,
    checkoutMissing: false,
    mergeInProgress: false,
    unresolvedFiles: [],
    dirtyFiles: [],
    commitsAhead: 1,
    behind: 0,
    baseMoved: false,
    alreadyMerged: false,
    ...patch,
  } as WorktreeMergePrecheckEntry;
}

function precheck(patch: Partial<WorktreeMergePrecheck> = {}): WorktreeMergePrecheck {
  return {
    entries: [entry()],
    dirty: false,
    mergeable: true,
    nothingToMerge: false,
    ...patch,
  };
}

type Api = ReturnType<typeof useWorktreeMergeController>;

function Harness(props: Partial<Parameters<typeof useWorktreeMergeController>[0]> & { onReady: (a: Api) => void }) {
  const { onReady, ...rest } = props;
  const api = useWorktreeMergeController({
    open: true,
    sessionId: 's1',
    actionFailedText: 'merge failed',
    fetchPrecheck: async () => ({ precheck: precheck(), lastRef: true }),
    applyMerge: async () => ({ entries: [], conflicted: false, readyToFinalize: true }),
    finalizeMerge: async () => ({ entries: [], ok: true, returned: true }),
    abortMerge: async () => {},
    quickCommit: async () => ({ entries: [{ sourceRepo: '/repo/a', branch: 'feat', status: 'done', hash: 'abc' }], ok: true } as WorktreeQuickCommitResult),
    dispatchMerge: async () => {},
    setActionError: () => {},
    clearActionError: () => {},
    ...rest,
  });
  useEffect(() => { onReady(api); });
  return null;
}

const flush = () => act(async () => { await Promise.resolve(); });

describe('useWorktreeMergeController', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
  });

  it('totalAhead 与行条真源一致：已外部合入的提交不重复计入，未合入仍保留', () => {
    const state = deriveWorktreeMergeState({
      data: precheck({
        entries: [
          entry({ sourceRepo: '/merged', branch: 'done', commitsAhead: 4, alreadyMerged: true }),
          entry({ sourceRepo: '/pending', branch: 'next', commitsAhead: 2, alreadyMerged: false }),
        ],
      }),
      result: null,
      busy: null,
      cleanup: true,
      lastRef: true,
    });
    expect(state.totalAhead).toBe(2);
    expect(state.mergeEntries.map((e) => e.sourceRepo)).toEqual(['/pending']);
    expect(state.anyMerged).toBe(true);
  });

  it('derives views across loading, success, conflict, dirty, nothing, blocked, merge', () => {
    expect(worktreeEntryKey({ sourceRepo: '/r', branch: 'b' })).toBe('/r|b');
    expect(
      deriveWorktreeMergeState({ data: null, result: null, busy: null, cleanup: true, lastRef: true }).view,
    ).toBe('loading');
    expect(
      deriveWorktreeMergeState({
        data: precheck(),
        result: { entries: [], ok: true, returned: true },
        busy: null,
        cleanup: true,
        lastRef: true,
      }).view,
    ).toBe('success');
    expect(
      deriveWorktreeMergeState({
        data: precheck({ entries: [entry({ mergeInProgress: true, unresolvedFiles: ['a.ts'] })] }),
        result: null,
        busy: 'done',
        cleanup: true,
        lastRef: false,
        chatTitle: '新会话',
      }),
    ).toMatchObject({ view: 'conflict', unresolvedFiles: ['a.ts'], effectiveCleanup: false, canUseChatTitle: false });
    expect(
      deriveWorktreeMergeState({
        data: precheck({ dirty: true, entries: [entry({ dirtyFiles: ['d.ts'], conflictFiles: ['c.ts'] })] }),
        result: null,
        busy: null,
        cleanup: true,
        lastRef: true,
        chatTitle: 'Fix bug',
      }),
    ).toMatchObject({ view: 'dirty', dirtyEntries: expect.any(Array), conflictPreview: expect.any(Array), canUseChatTitle: true });
    expect(
      deriveWorktreeMergeState({
        data: precheck({ nothingToMerge: true, mergeable: false, entries: [entry({ commitsAhead: 0, alreadyMerged: true })] }),
        result: null,
        busy: null,
        cleanup: true,
        lastRef: true,
      }),
    ).toMatchObject({ view: 'nothing', anyMerged: true });
    expect(
      deriveWorktreeMergeState({
        data: precheck({ mergeable: false, entries: [entry({ baseMissing: true })] }),
        result: null,
        busy: null,
        cleanup: true,
        lastRef: true,
      }).view,
    ).toBe('blocked');
    expect(
      deriveWorktreeMergeState({
        data: precheck({ entries: [entry({ baseDirtyFiles: ['x.ts'] })] }),
        result: null,
        busy: null,
        cleanup: true,
        lastRef: true,
      }).view,
    ).toBe('blocked');
    expect(
      deriveWorktreeMergeState({
        data: precheck(),
        result: null,
        busy: null,
        cleanup: true,
        lastRef: true,
      }).view,
    ).toBe('merge');
  });

  it('handles refresh, status transition auto-refresh, retry, staleness & errors', async () => {
    let resolveStale!: (v: { precheck: WorktreeMergePrecheck; lastRef?: boolean }) => void;
    let call = 0;
    const fetchPrecheck = vi.fn(async () => {
      call += 1;
      if (call === 1) return new Promise<{ precheck: WorktreeMergePrecheck; lastRef?: boolean }>((r) => (resolveStale = r));
      if (call === 2) throw new Error('network');
      return { precheck: precheck({ entries: [entry({ commitsAhead: 2 })] }), lastRef: false };
    });
    const onPrecheckError = vi.fn();
    let api!: Api;
    let current = 's1';
    await act(async () => {
      root.render(
        <Harness
          open
          sessionId="s1"
          sessionStatus="running"
          isCurrentSession={(sid) => sid === current}
          fetchPrecheck={fetchPrecheck}
          onPrecheckError={onPrecheckError}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await act(async () => { api.retry(); });
    await flush();
    expect(onPrecheckError).toHaveBeenCalledTimes(1);
    expect(api.error).toBe('network');

    // Stale token resolves late -> ignored
    resolveStale({ precheck: precheck(), lastRef: true });
    await flush();
    expect(api.error).toBe('network');

    // Busy -> idle auto-refresh succeeds
    await act(async () => {
      root.render(
        <Harness
          open
          sessionId="s1"
          sessionStatus="idle"
          isCurrentSession={(sid) => sid === current}
          fetchPrecheck={fetchPrecheck}
          onPrecheckError={onPrecheckError}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await flush();
    expect(api.totalAhead).toBe(2);

    // Non-current session fetch result ignored
    const fetchForeign = vi.fn(async () => ({ precheck: precheck() }));
    await act(async () => {
      root.render(
        <Harness
          open={false}
          sessionId="s2"
          isCurrentSession={() => false}
          fetchPrecheck={fetchForeign}
          onReady={(a) => (api = a)}
        />,
      );
    });
    current = 'other';
    await act(async () => { await api.refresh('s1'); });

    // Rejection on dead session is ignored
    const fetchForeignErr = vi.fn(async () => { throw new Error('ignored'); });
    await act(async () => {
      root.render(
        <Harness
          open={false}
          sessionId="s1"
          isCurrentSession={() => false}
          fetchPrecheck={fetchForeignErr}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await act(async () => { await api.refresh('s1'); });
  });

  it('handles apply, finalize, abort, quickCommit, and dispatch flows', async () => {
    const setActionError = vi.fn();
    const clearActionError = vi.fn();
    const onAfterMutate = vi.fn();
    const onQuickCommitDone = vi.fn();
    const onFinalizeSuccess = vi.fn();
    const onDispatchSuccess = vi.fn();
    const onActionError = vi.fn();

    let api!: Api;
    const renderWith = (override: Partial<Parameters<typeof Harness>[0]>) =>
      act(async () => {
        root.render(
          <Harness
            open
            sessionId="s1"
            setActionError={setActionError}
            clearActionError={clearActionError}
            onAfterMutate={onAfterMutate}
            onQuickCommitDone={onQuickCommitDone}
            onFinalizeSuccess={onFinalizeSuccess}
            onDispatchSuccess={onDispatchSuccess}
            onActionError={onActionError}
            onReady={(a) => (api = a)}
            {...override}
          />,
        );
      });

    // Ready-to-finalize + holdDoneOnFinalize (mobile)
    await renderWith({ holdDoneOnFinalize: true });
    await flush();
    await act(async () => { await api.doApply('plain'); });
    expect(api.busy).toBe('done');
    expect(onFinalizeSuccess).toHaveBeenCalledTimes(1);

    // Apply -> finalize ok (desktop false) then non-ok
    await renderWith({ sessionId: 's1b', holdDoneOnFinalize: false });
    await flush();
    await act(async () => { await api.doApply('plain'); });
    expect(api.busy).toBeNull();
    await renderWith({
      sessionId: 's1',
      holdDoneOnFinalize: false,
      finalizeMerge: async () => ({
        ok: false,
        returned: false,
        entries: [{ sourceRepo: '/repo/a', branch: 'feat', status: 'error', error: 'ff fail' }],
      } as WorktreeMergeFinalizeResult),
    });
    await flush();
    await act(async () => { await api.doApply('plain'); });
    expect(setActionError).toHaveBeenCalledWith('s1', 'ff fail');

    // Direct finalize ok + non-ok (no entry error -> fallback actionFailedText) + catch
    await renderWith({ holdDoneOnFinalize: true });
    await flush();
    await act(async () => { await api.doFinalize(true); });
    expect(api.busy).toBe('done');

    await renderWith({
      sessionId: 's1c',
      holdDoneOnFinalize: false,
      finalizeMerge: async () => ({ ok: false, returned: false, entries: [] } as WorktreeMergeFinalizeResult),
    });
    await flush();
    await act(async () => { await api.doFinalize(); });
    expect(setActionError).toHaveBeenCalledWith('s1c', 'merge failed');

    await renderWith({
      finalizeMerge: async () => { throw new Error('fin boom'); },
    });
    await flush();
    await act(async () => { await api.doFinalize(); });
    expect(setActionError).toHaveBeenCalledWith('s1', 'fin boom');

    // Finalize ignored if session changed mid-flight
    await renderWith({ isCurrentSession: () => false });
    await flush();
    await act(async () => { await api.doFinalize(); });

    // Apply non-conflict error, conflict -> AI dispatch success & failure, and catch
    await renderWith({
      applyMerge: async () => ({
        conflicted: false,
        readyToFinalize: false,
        entries: [{ sourceRepo: '/repo/a', branch: 'feat', status: 'error', error: 'apply err' }],
      } as WorktreeMergeApplyResult),
    });
    await flush();
    await act(async () => { await api.doApply('manual'); });
    expect(setActionError).toHaveBeenCalledWith('s1', 'apply err');

    await renderWith({
      applyMerge: async () => ({
        conflicted: true,
        readyToFinalize: false,
        entries: [{ sourceRepo: '/repo/a', branch: 'feat', status: 'conflicted' }],
      } as WorktreeMergeApplyResult),
    });
    await flush();
    await act(async () => { await api.doApply('ai'); });
    expect(onDispatchSuccess).toHaveBeenCalledWith('s1', 'conflict');

    await renderWith({
      applyMerge: async () => ({
        conflicted: true,
        readyToFinalize: false,
        entries: [{ sourceRepo: '/repo/a', branch: 'feat', status: 'conflicted' }],
      } as WorktreeMergeApplyResult),
      dispatchMerge: async () => { throw new Error('disp fail'); },
    });
    await flush();
    await act(async () => { await api.doApply('ai'); });
    expect(setActionError).toHaveBeenCalledWith('s1', 'disp fail');

    await renderWith({
      applyMerge: async () => { throw new Error('apply throw'); },
    });
    await flush();
    await act(async () => { await api.doApply('plain'); });
    expect(setActionError).toHaveBeenCalledWith('s1', 'apply throw');

    let alive = true;
    await renderWith({
      applyMerge: async () => ({ conflicted: false, readyToFinalize: true, entries: [] } as WorktreeMergeApplyResult),
      finalizeMerge: async () => {
        alive = false;
        return { ok: true, returned: true, entries: [] };
      },
      isCurrentSession: () => alive,
    });
    await flush();
    await act(async () => { await api.doApply('plain'); });
    alive = true;

    await renderWith({ isCurrentSession: () => false });
    await flush();
    await act(async () => { await api.doApply('plain'); });

    // Abort success & catch
    await renderWith({});
    await flush();
    await act(async () => { api.setConfirmAbort(true); });
    await act(async () => { await api.doAbort(); });
    expect(api.confirmAbort).toBe(false);

    await renderWith({ abortMerge: async () => { throw new Error('abort fail'); } });
    await flush();
    await act(async () => { await api.doAbort(); });
    expect(setActionError).toHaveBeenCalledWith('s1', 'abort fail');

    // Quick commit: empty title noop, done, zero-commit noop, ok=false, catch
    await renderWith({});
    await flush();
    await act(async () => { await api.doQuickCommit(); }); // empty title early return
    await act(async () => { api.setCommitTitle('feat: save'); });
    await act(async () => { await api.doQuickCommit(); });
    expect(api.commitOutcome).toEqual({ kind: 'done', title: 'feat: save', hashes: 'feat@abc' });

    await renderWith({
      quickCommit: async () => ({ entries: [{ sourceRepo: '/repo/a', branch: 'feat', status: 'noop' }], ok: true } as unknown as WorktreeQuickCommitResult),
    });
    await flush();
    await act(async () => { api.setCommitTitle('nothing'); });
    await act(async () => { await api.doQuickCommit(); });
    expect(api.commitOutcome).toEqual({ kind: 'noop' });

    await renderWith({
      quickCommit: async () => ({
        entries: [{ sourceRepo: '/repo/a', branch: 'feat', status: 'error', error: 'commit fail' }],
        ok: false,
      } as WorktreeQuickCommitResult),
    });
    await flush();
    await act(async () => { api.setCommitTitle('bad'); });
    await act(async () => { await api.doQuickCommit(); });
    expect(api.entryErrors['/repo/a|feat']).toBe('commit fail');

    await renderWith({
      quickCommit: async () => { throw new Error('qc boom'); },
    });
    await flush();
    await act(async () => { api.setCommitTitle('boom'); });
    await act(async () => { await api.doQuickCommit(); });
    expect(setActionError).toHaveBeenCalledWith('s1', 'qc boom');

    // Direct doDispatch non-closeOnDispatch (ok + error) & closeOnDispatch + early guard
    await renderWith({ closeOnDispatch: false });
    await flush();
    expect(await api.doDispatch('commit', ' t ')).toBeNull();

    await renderWith({
      closeOnDispatch: false,
      dispatchMerge: async () => { throw new Error('non-close disp'); },
    });
    await flush();
    expect(await api.doDispatch('commit')).toBe('non-close disp');
    expect(setActionError).toHaveBeenCalledWith('s1', 'non-close disp');

    await renderWith({
      closeOnDispatch: true,
      dispatchMerge: async () => { throw new Error('close disp'); },
    });
    await flush();
    expect(await api.doDispatch('commit')).toBe('close disp');

    await renderWith({ hostBusy: true });
    expect(await api.doDispatch('commit')).toBeNull();
    await act(async () => { await api.doApply(); });
    await act(async () => { await api.doFinalize(); });
    await act(async () => { await api.doAbort(); });
    await act(async () => { await api.doQuickCommit(); });
  });
});
