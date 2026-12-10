import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, SessionMeta } from '@shared/types';
import { SessionLifecycleOpsCoordinator, type LifecycleOpsHost } from './sessionLifecycleOpsCoordinator';
import type { LiveSession } from './sessionTypes';
import { createTestLiveSession, makeTestAppSettings } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

function makeMeta(patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'kimi',
    title: 'Test Session',
    cwd: '/tmp/proj',
    chatMode: 'work',
    modelId: 'kimi-k2',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    ...patch,
  };
}

function makeLiveSession(patch: Partial<SessionMeta> = {}): LiveSession {
  return createTestLiveSession(makeMeta(patch));
}

/** markReadBatch 只读 sessions / persistMetas / forward；其余宿主端口用不到，
 *  这里按类型补齐全量 no-op（误用即抛错），避免用类型断言掩盖缺失字段。 */
function makeLifecycleHost(
  sessions: Map<string, LiveSession>,
  persistMetas: () => void,
  forward: (id: string, event: EngineEvent) => void,
): LifecycleOpsHost {
  const unused = (name: string) => () => {
    throw new Error(`unused host method: ${name}`);
  };
  return {
    sessions,
    settings: { get: () => makeTestAppSettings() },
    userDataDir: '/tmp/mark-read-batch',
    trust: { isTrusted: unused('trust.isTrusted'), confirm: unused('trust.confirm') },
    worktree: {
      create: unused('worktree.create'),
      markOwnership: unused('worktree.markOwnership'),
      precheckDelete: unused('worktree.precheckDelete'),
      cleanup: unused('worktree.cleanup'),
    },
    createUntrustedWorkspaceError: (engine, cwd) => new Error(`untrusted ${engine}:${cwd}`),
    createWorktreeError: (code, message) => new Error(`${code}:${message}`),
    mapRootToWorktree: (_wt, root) => root,
    sharesWorktree: () => false,
    supportsAgentPreset: () => true,
    retainTowerSessionHint: () => undefined,
    messageStore: { evict: unused('messageStore.evict'), delete: unused('messageStore.delete') },
    changes: {
      listMerged: unused('changes.listMerged'),
      diffMerged: unused('changes.diffMerged'),
      revertMerged: unused('changes.revertMerged'),
      acceptMerged: unused('changes.acceptMerged'),
      revertSafety: unused('changes.revertSafety'),
      undoLastRevert: unused('changes.undoLastRevert'),
      link: unused('changes.link'),
      absorb: unused('changes.absorb'),
      undoPreview: unused('changes.undoPreview'),
      undoRevert: unused('changes.undoRevert'),
      dropMark: unused('changes.dropMark'),
      destroyRoot: unused('changes.destroyRoot'),
      auditList: unused('changes.auditList'),
      baselineChangedPaths: unused('changes.baselineChangedPaths'),
      noteEdit: unused('changes.noteEdit'),
      noteShellEvidence: unused('changes.noteShellEvidence'),
    },
    usageRollbackLedger: { append: unused('usageRollbackLedger.append') },
    usageCheckpointLedger: { removeTurns: unused('usageCheckpointLedger.removeTurns') },
    usageLedger: { append: unused('usageLedger.append') },
    closingSessions: new Set(),
    closingInFlight: new Map(),
    undoingSessions: new Set(),
    retiredPromptMarks: new Map(),
    recoveredChangeSessions: new Set(),
    scanSettle: new Map(),
    getTarget: () => undefined,
    require: (id) => {
      const s = sessions.get(id);
      if (!s) throw new Error(`missing session ${id}`);
      return s;
    },
    policyOf: unused('policyOf'),
    effectiveWorkspaceRoots: (meta) => [meta.cwd],
    makeScratchDir: (id) => `/tmp/mark-read-batch/${id}`,
    forkWindowFor: async () => undefined,
    nativeHandover: unused('nativeHandover'),
    startRuntime: async () => undefined,
    trackStarting: async (_s, p) => p,
    saveMessages: async () => undefined,
    getMessages: () => [],
    messagesFile: (id) => `/tmp/mark-read-batch/${id}.json`,
    isDispatching: () => false,
    raceActiveForHost: () => false,
    cancelTurnRetry: () => undefined,
    checkpointInFlightUsage: () => undefined,
    markRetiredEpoch: () => undefined,
    bumpAdapterEpoch: () => 0,
    clearPendingSteerEcho: () => undefined,
    abortPendingDispatches: () => false,
    clearSubagentTranscriptCache: () => undefined,
    flushBackgroundUsage: () => undefined,
    resetEngineBgTasks: () => undefined,
    releaseBuiltinMcpSession: () => undefined,
    emitLocal: () => undefined,
    onSessionClosed: () => undefined,
    pruneSubagentApplyPending: () => undefined,
    onSessionDeletedState: () => undefined,
    usageRows: () => [],
    dropUsageRowCacheEntry: () => undefined,
    dropSearchIndex: () => undefined,
    flushBatchNow: () => undefined,
    replaySeedBudgetForSync: () => 0,
    queueSeedDocumentUpgrade: () => undefined,
    forward,
    notifyMetasChanged: () => undefined,
    persistMetas,
    prepareRaceContextHandover: unused('prepareRaceContextHandover'),
    forgetSessionRuntimeStateOnClose: () => undefined,
    resetSessionMetaOnUndo: () => undefined,
  };
}

describe('SessionLifecycleOpsCoordinator.markReadBatch', () => {
  it('去重后批量清 unread 与 interrupted，仅调用一次 persistMetas 并逐条转发 session.meta', () => {
    const s1 = makeLiveSession({ id: 's1', unread: true, interrupted: { at: 100 } });
    const s2 = makeLiveSession({ id: 's2', unread: true });
    const sClean = makeLiveSession({ id: 's-clean', unread: false });
    const sessions = new Map<string, LiveSession>([
      ['s1', s1],
      ['s2', s2],
      ['s-clean', sClean],
    ]);
    const persistMetas = vi.fn();
    const forward = vi.fn<(id: string, event: EngineEvent) => void>();
    const coord = new SessionLifecycleOpsCoordinator(makeLifecycleHost(sessions, persistMetas, forward));

    const patched = coord.markReadBatch(['s1', '', 's2', 's1', 'missing', 's-clean']);

    expect(patched).toEqual(['s1', 's2']);
    expect(s1.meta.unread).toBe(false);
    expect(s1.meta.interrupted).toBeUndefined();
    expect(s2.meta.unread).toBe(false);
    expect(persistMetas).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledTimes(2);
    expect(forward).toHaveBeenNthCalledWith(1, 's1', {
      type: 'session.meta',
      patch: { unread: false, interrupted: undefined },
    });
    expect(forward).toHaveBeenNthCalledWith(2, 's2', {
      type: 'session.meta',
      patch: { unread: false, interrupted: undefined },
    });
  });

  it('keepInterrupted: true 时仅清 unread、保留 interrupted 且 patch 不含 interrupted 键', () => {
    const s1 = makeLiveSession({ id: 's1', unread: true, interrupted: { at: 200 } });
    const s2 = makeLiveSession({ id: 's2', unread: true });
    const sOnlyInterrupted = makeLiveSession({ id: 's3', unread: false, interrupted: { at: 300 } });
    const sessions = new Map<string, LiveSession>([
      ['s1', s1],
      ['s2', s2],
      ['s3', sOnlyInterrupted],
    ]);
    const persistMetas = vi.fn();
    const forward = vi.fn<(id: string, event: EngineEvent) => void>();
    const coord = new SessionLifecycleOpsCoordinator(makeLifecycleHost(sessions, persistMetas, forward));

    const patched = coord.markReadBatch(['s1', 's2', 's3'], { keepInterrupted: true });

    expect(patched).toEqual(['s1', 's2']);
    expect(s1.meta.unread).toBe(false);
    expect(s1.meta.interrupted).toEqual({ at: 200 });
    expect(s2.meta.unread).toBe(false);
    expect(sOnlyInterrupted.meta.interrupted).toEqual({ at: 300 });
    expect(persistMetas).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledTimes(2);
    const s1Patch = forward.mock.calls[0]?.[1] as { type: string; patch: Record<string, unknown> };
    expect(s1Patch).toEqual({ type: 'session.meta', patch: { unread: false } });
    expect('interrupted' in s1Patch.patch).toBe(false);
  });

  it('无任何可变更会话时不落盘也不转发', () => {
    const sClean = makeLiveSession({ id: 's-clean', unread: false });
    const sessions = new Map<string, LiveSession>([['s-clean', sClean]]);
    const persistMetas = vi.fn();
    const forward = vi.fn();
    const coord = new SessionLifecycleOpsCoordinator(makeLifecycleHost(sessions, persistMetas, forward));

    expect(coord.markReadBatch([])).toEqual([]);
    expect(coord.markReadBatch(['', 'missing', 's-clean'])).toEqual([]);
    expect(persistMetas).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });
});
