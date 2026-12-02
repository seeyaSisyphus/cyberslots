import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cyberslots-branch-out-test' },
}));
vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../i18n', () => ({
  L: (zh: string) => zh,
}));

import { sessionPolicyFor } from '@shared/sessionPolicy';
import type { EngineEvent, EngineId, SessionMeta, SessionWorktree, UnifiedMessage, WorktreeBranchPathStyle } from '@shared/types';
import {
  branchSessionToWorktree,
  evaluateWorktreeIsolateEligibility,
  implementPlanInWorktree,
  type WorktreeBranchOutHost,
} from './worktreeBranchOut';
import type { LiveSession } from './sessionTypes';
import type { SessionIsolateChangeCheck } from '../changeTrackerTypes';
import { WorktreeError } from '../../worktree/gitRunner';
import type { FacetedEngineAdapter } from '../EngineAdapter';
import { makeFakeEngineAdapter, makeTestAppSettings } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

const ROOT = '/repo/alpha';
const WT_PATH = '/tmp/worktrees/hash/feat-custom';

function makeMeta(partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'src-1',
    engine: 'codex',
    title: '⑂ 修复登录态',
    cwd: ROOT,
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 100,
    updatedAt: 200,
    pinned: true,
    locked: true,
    ...partial,
  };
}

function makeLive(meta: SessionMeta, adapter?: FacetedEngineAdapter): LiveSession {
  return {
    meta,
    adapter,
    adapterEpoch: 0,
    adapterLastUsedAt: 0,
    bgAlive: 0,
    bgPending: 0,
  };
}

function makeCreatedWorktree(branch = 'cs/0906-ab12', style: SessionWorktree['branchPathStyle'] = 'legacy'): SessionWorktree {
  return {
    branch,
    ...(style === 'custom-slug' ? { branchPathStyle: style } : {}),
    entries: [
      {
        sourceRepo: ROOT,
        repoRoot: ROOT,
        branch,
        path: WT_PATH,
        managed: true,
        baseCommit: 'deadbeef',
        baseBranch: 'main',
      },
    ],
  };
}

function makeHost(overrides?: {
  live?: LiveSession;
  messages?: Record<string, UnifiedMessage[]>;
  changeCheck?: Partial<SessionIsolateChangeCheck>;
  gitInfo?: Partial<Awaited<ReturnType<WorktreeBranchOutHost['worktree']['inspectForIsolate']>>>;
  roots?: string[];
  replayBudget?: number;
  adapter?: FacetedEngineAdapter;
  prepareFileLevelFork?: WorktreeBranchOutHost['prepareFileLevelFork'];
}): {
  host: WorktreeBranchOutHost;
  savedMessages: Map<string, UnifiedMessage[]>;
  systemNotes: Array<{ sessionId: string; note: UnifiedMessage }>;
  forwarded: Array<{ sessionId: string; event: EngineEvent }>;
  mocks: {
    create: ReturnType<typeof vi.fn>;
    cleanup: ReturnType<typeof vi.fn>;
    markOwnership: ReturnType<typeof vi.fn>;
    prompt: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    markPlanImplemented: ReturnType<typeof vi.fn>;
    persistMetas: ReturnType<typeof vi.fn>;
    notifyMetasChanged: ReturnType<typeof vi.fn>;
  };
} {
  const sessions = new Map<string, LiveSession>();
  const srcLive = overrides?.live ?? makeLive(makeMeta(), overrides?.adapter);
  sessions.set(srcLive.meta.id, srcLive);

  const msgStore = new Map<string, UnifiedMessage[]>(
    Object.entries(overrides?.messages ?? { [srcLive.meta.id]: [] }),
  );
  const savedMessages = new Map<string, UnifiedMessage[]>();
  const systemNotes: Array<{ sessionId: string; note: UnifiedMessage }> = [];
  const forwarded: Array<{ sessionId: string; event: EngineEvent }> = [];
  let seq = 0;

  const create = vi.fn(
    async (_folders: string[], _engine: EngineId, wantedBranch?: string, opts?: { exactBranch?: boolean; pathStyle?: WorktreeBranchPathStyle }) => ({
      worktree: makeCreatedWorktree(wantedBranch || 'cs/0906-ab12', opts?.pathStyle ?? 'legacy'),
      warnings: [] as string[],
    }),
  );
  const cleanup = vi.fn(async () => undefined);
  const markOwnership = vi.fn(async () => undefined);
  const prompt = vi.fn(async () => ({ delivered: true as const }));
  const close = vi.fn(async () => undefined);
  const markPlanImplemented = vi.fn(async () => true);
  const persistMetas = vi.fn();
  const notifyMetasChanged = vi.fn();

  const host: WorktreeBranchOutHost = {
    sessions,
    settings: { get: () => makeTestAppSettings({ workspaces: [], engineDefaults: {} }) },
    worktree: {
      create,
      inspectForIsolate: vi.fn(async () => ({
        available: true,
        nonGitFolders: [],
        baseBranches: ['main'],
        sourceDirtyCount: 0,
        ...overrides?.gitInfo,
      })),
      markOwnership,
      cleanup,
    },
    controlState: (s) => ({
      status: s.meta.status,
      closing: false,
      undoing: false,
      compacting: false,
      dispatching: false,
      worktreeBusy: false,
      archived: Boolean(s.meta.archived),
      locked: Boolean(s.meta.locked),
      cancelling: false,
    }),
    runWorktreeOp: async (s, _zh, _en, fn, opts) => {
      if (!opts?.allowPlanAwaiting && s.meta.status === 'awaiting') {
        throw new Error('Finish the current turn before branching');
      }
      return fn();
    },
    policyOf: (meta) => sessionPolicyFor(meta),
    effectiveWorkspaceRoots: (meta) => overrides?.roots ?? [meta.cwd],
    inspectChangesForIsolate: vi.fn(async () => ({
      shadowUnavailable: false,
      shadowRefusal: null,
      ledgerUnavailable: false,
      closedScanPending: false,
      openTurnPending: false,
      openTurnUnverifiedWrite: false,
      inFlightScan: false,
      hasBaseline: true,
      missingBaselineAfterTurns: false,
      changedCount: 0,
      ...overrides?.changeCheck,
    })),
    mapRootToWorktree: (wt, root) => (wt.entries[0]?.sourceRepo === root ? wt.entries[0].path : root),
    createWorktreeError: (code, msg) => new WorktreeError(code, msg),
    nextId: () => `child-${++seq}`,
    getMessages: (sid) => msgStore.get(sid) ?? [],
    saveMessages: vi.fn(async (sid, msgs) => {
      savedMessages.set(sid, msgs);
      msgStore.set(sid, msgs);
    }),
    deleteMessages: vi.fn(async (sid) => {
      savedMessages.delete(sid);
      msgStore.delete(sid);
    }),
    appendSystemNote: vi.fn(async (sid, note) => {
      systemNotes.push({ sessionId: sid, note });
    }),
    currentModelFor: (sid) => sessions.get(sid)?.meta.modelId ?? 'gpt-5',
    usageSnapshotFor: () => undefined,
    replaySeedBudgetFor: async () => overrides?.replayBudget ?? 40_000,
    forkWindowFor: async () => 128_000,
    supportsRuntimeFork: () => true,
    ensureRuntime: vi.fn(async () => undefined),
    resolveInheritedAntigravitySlot: (m) => ({ slot: m.antigravityAccountSlot, changed: false }),
    inheritedBranchTitle: (m) => m.title.replace(/^[⑂⇄] /, ''),
    resolveModelContextWindow: async () => 128_000,
    persistMetas,
    notifyMetasChanged,
    prompt,
    markPlanImplemented,
    forward: (sessionId, event) => {
      forwarded.push({ sessionId, event });
    },
    close,
    prepareFileLevelFork: overrides?.prepareFileLevelFork,
  };

  return {
    host,
    savedMessages,
    systemNotes,
    forwarded,
    mocks: {
      create,
      cleanup,
      markOwnership,
      prompt,
      close,
      markPlanImplemented,
      persistMetas,
      notifyMetasChanged,
    },
  };
}

describe('evaluateWorktreeIsolateEligibility', () => {
  it('rejects missing, non-work, existing worktree, sidechat, and archived sessions', async () => {
    const { host } = makeHost();
    expect((await evaluateWorktreeIsolateEligibility(host, 'missing')).reason).toBe('not-eligible');

    const chatHost = makeHost({ live: makeLive(makeMeta({ chatMode: 'chat' })) }).host;
    expect((await evaluateWorktreeIsolateEligibility(chatHost, 'src-1')).reason).toBe('not-eligible');

    const wtHost = makeHost({ live: makeLive(makeMeta({ worktree: makeCreatedWorktree() })) }).host;
    expect((await evaluateWorktreeIsolateEligibility(wtHost, 'src-1')).reason).toBe('not-eligible');

    const sidechatHost = makeHost({ live: makeLive(makeMeta({ sidechat: true })) }).host;
    expect((await evaluateWorktreeIsolateEligibility(sidechatHost, 'src-1')).reason).toBe('not-eligible');

    const raceHost = makeHost({ live: makeLive(makeMeta({ raceId: 'race-1' })) }).host;
    expect((await evaluateWorktreeIsolateEligibility(raceHost, 'src-1')).reason).toBe('not-eligible');

    const xagentHost = makeHost({ live: makeLive(makeMeta({ derivedKind: 'xagent' })) }).host;
    expect((await evaluateWorktreeIsolateEligibility(xagentHost, 'src-1')).reason).toBe('not-eligible');

    const archHost = makeHost({ live: makeLive(makeMeta({ archived: true })) }).host;
    expect((await evaluateWorktreeIsolateEligibility(archHost, 'src-1')).reason).toBe('archived');
  });

  it('rejects multi-root, unavailable shadow/ledger, has-changes, and non-git roots', async () => {
    const multi = makeHost({ roots: [ROOT, '/repo/beta'] }).host;
    expect((await evaluateWorktreeIsolateEligibility(multi, 'src-1')).reason).toBe('multi-root-unverifiable');

    const ledgerBad = makeHost({ changeCheck: { ledgerUnavailable: true } }).host;
    expect((await evaluateWorktreeIsolateEligibility(ledgerBad, 'src-1')).reason).toBe('shadow-unavailable');

    const missingBase = makeHost({ changeCheck: { missingBaselineAfterTurns: true } }).host;
    expect((await evaluateWorktreeIsolateEligibility(missingBase, 'src-1')).reason).toBe('shadow-unavailable');

    const unverifiedClosed = makeHost({ changeCheck: { unverifiedClosedTurn: true } }).host;
    expect((await evaluateWorktreeIsolateEligibility(unverifiedClosed, 'src-1')).reason).toBe('shadow-unavailable');

    const shadowBad = makeHost({
      changeCheck: { shadowUnavailable: true, shadowRefusal: { reason: 'too-large', files: 999 } },
    }).host;
    const shadowRes = await evaluateWorktreeIsolateEligibility(shadowBad, 'src-1');
    expect(shadowRes.reason).toBe('shadow-unavailable');
    expect(shadowRes.shadowRefusal).toEqual({ reason: 'too-large', files: 999 });

    const dirtySession = makeHost({ changeCheck: { changedCount: 3 } }).host;
    const dirtyRes = await evaluateWorktreeIsolateEligibility(dirtySession, 'src-1');
    expect(dirtyRes.reason).toBe('has-changes');
    expect(dirtyRes.changedCount).toBe(3);

    const nonGit = makeHost({ gitInfo: { available: false, nonGitFolders: [ROOT] } }).host;
    const gitRes = await evaluateWorktreeIsolateEligibility(nonGit, 'src-1');
    expect(gitRes.reason).toBe('not-git');
    expect(gitRes.nonGitFolders).toEqual([ROOT]);
  });

  it('allows isolation when all session changedAbsPaths are committed in HEAD, and fails closed on partial commit or check error', async () => {
    const absPaths = [`${ROOT}/src/a.ts`, `${ROOT}/src/b.ts`];
    const allCommitted = makeHost({
      changeCheck: { changedCount: 2, changedAbsPaths: absPaths },
      gitInfo: {
        available: true,
        nonGitFolders: [],
        baseBranches: ['main'],
        sourceDirtyCount: 1,
        uncommittedSessionChangedCount: 0,
      },
    }).host;
    const okRes = await evaluateWorktreeIsolateEligibility(allCommitted, 'src-1');
    expect(okRes.eligible).toBe(true);
    expect(okRes.changedCount).toBe(0);
    expect(okRes.sourceDirtyCount).toBe(1);

    const partial = makeHost({
      changeCheck: { changedCount: 2, changedAbsPaths: absPaths },
      gitInfo: {
        available: true,
        nonGitFolders: [],
        baseBranches: ['main'],
        sourceDirtyCount: 2,
        uncommittedSessionChangedCount: 1,
      },
    }).host;
    const partialRes = await evaluateWorktreeIsolateEligibility(partial, 'src-1');
    expect(partialRes.eligible).toBe(false);
    expect(partialRes.reason).toBe('has-changes');
    expect(partialRes.changedCount).toBe(1);

    const checkFailed = makeHost({
      changeCheck: { changedCount: 2, changedAbsPaths: absPaths },
      gitInfo: {
        available: true,
        nonGitFolders: [],
        baseBranches: ['main'],
        sourceDirtyCount: 0,
        uncommittedSessionChangedCount: 2,
        sessionCommitCheckFailed: true,
      },
    }).host;
    const failRes = await evaluateWorktreeIsolateEligibility(checkFailed, 'src-1');
    expect(failRes.eligible).toBe(false);
    expect(failRes.reason).toBe('shadow-unavailable');

    // 若扫描仍在途（closedScanPending），即使已有提交也必须拒 busy
    const scanning = makeHost({
      changeCheck: { changedCount: 2, changedAbsPaths: absPaths, closedScanPending: true },
      gitInfo: {
        available: true,
        nonGitFolders: [],
        baseBranches: ['main'],
        sourceDirtyCount: 0,
        uncommittedSessionChangedCount: 0,
      },
    }).host;
    expect((await evaluateWorktreeIsolateEligibility(scanning, 'src-1')).reason).toBe('busy');
  });

  it('allows isolation with externalChangedCount when only out-of-repo files changed, and preserves externalChangedCount on has-changes', async () => {
    const extOnly = makeHost({
      changeCheck: { changedCount: 2, changedAbsPaths: ['/ext/a.md', '/ext/b.md'] },
      gitInfo: {
        available: true,
        nonGitFolders: [],
        baseBranches: ['main'],
        sourceDirtyCount: 0,
        uncommittedSessionChangedCount: 0,
        externalSessionChangedCount: 2,
      },
    }).host;
    const extRes = await evaluateWorktreeIsolateEligibility(extOnly, 'src-1');
    expect(extRes.eligible).toBe(true);
    expect(extRes.changedCount).toBe(0);
    expect(extRes.externalChangedCount).toBe(2);

    const mixed = makeHost({
      changeCheck: { changedCount: 3, changedAbsPaths: [`${ROOT}/dirty.ts`, '/ext/a.md', '/ext/b.md'] },
      gitInfo: {
        available: true,
        nonGitFolders: [],
        baseBranches: ['main'],
        sourceDirtyCount: 1,
        uncommittedSessionChangedCount: 1,
        externalSessionChangedCount: 2,
      },
    }).host;
    const mixedRes = await evaluateWorktreeIsolateEligibility(mixed, 'src-1');
    expect(mixedRes.eligible).toBe(false);
    expect(mixedRes.reason).toBe('has-changes');
    expect(mixedRes.changedCount).toBe(1);
    expect(mixedRes.externalChangedCount).toBe(2);
  });

  it('gates awaiting sessions strictly by forPlan and non-plan interaction cards', async () => {
    const awaitingPlanOnly = makeHost({
      live: makeLive(makeMeta({ status: 'awaiting', planMode: true })),
      messages: {
        'src-1': [
          {
            kind: 'permission',
            id: 'p1',
            turnId: 1,
            requestId: 'req-plan',
            title: 'Plan Review',
            planReview: true,
            options: [],
            createdAt: 1,
          },
        ],
      },
    }).host;

    expect((await evaluateWorktreeIsolateEligibility(awaitingPlanOnly, 'src-1')).reason).toBe('busy');
    expect(
      (await evaluateWorktreeIsolateEligibility(awaitingPlanOnly, 'src-1', { forPlan: true, planRequestId: 'req-plan' }))
        .eligible,
    ).toBe(true);

    const mixedWithRegular = makeHost({
      live: makeLive(makeMeta({ status: 'awaiting', planMode: true })),
      messages: {
        'src-1': [
          {
            kind: 'permission',
            id: 'p1',
            turnId: 1,
            requestId: 'req-plan',
            title: 'Plan Review',
            planReview: true,
            options: [],
            createdAt: 1,
          },
          {
            kind: 'permission',
            id: 'p2',
            turnId: 1,
            requestId: 'req-bash',
            title: 'Run bash',
            options: [],
            createdAt: 2,
          },
        ],
      },
    }).host;
    expect(
      (await evaluateWorktreeIsolateEligibility(mixedWithRegular, 'src-1', { forPlan: true, planRequestId: 'req-plan' }))
        .reason,
    ).toBe('busy');
  });

  it('marks rehomeTrimsContext when text-seed handover exceeds budget for non-native-cwd engines or forPlan', async () => {
    const hugeMessages: UnifiedMessage[] = Array.from({ length: 12 }, (_, idx) =>
      idx % 2 === 0
        ? {
            kind: 'user' as const,
            id: `m-${idx}`,
            turnId: Math.floor(idx / 2) + 1,
            text: `turn-${idx} `.repeat(300),
            createdAt: idx + 1,
          }
        : {
            kind: 'text' as const,
            id: `m-${idx}`,
            turnId: Math.floor(idx / 2) + 1,
            text: `turn-${idx} `.repeat(300),
            streaming: false,
            createdAt: idx + 1,
          },
    );

    const kimiHost = makeHost({
      live: makeLive(makeMeta({ engine: 'kimi' })),
      messages: { 'src-1': hugeMessages },
      replayBudget: 500,
    }).host;
    const kimiPre = await evaluateWorktreeIsolateEligibility(kimiHost, 'src-1');
    expect(kimiPre.eligible).toBe(true);
    expect(kimiPre.rehomeTrimsContext).toBe(true);

    const claudeHost = makeHost({
      live: makeLive(makeMeta({ engine: 'claude' })),
      messages: { 'src-1': hugeMessages },
      replayBudget: 500,
    }).host;
    const claudePre = await evaluateWorktreeIsolateEligibility(claudeHost, 'src-1');
    expect(claudePre.eligible).toBe(true);
    expect(claudePre.rehomeTrimsContext).toBeUndefined();

    const claudePlanPre = await evaluateWorktreeIsolateEligibility(claudeHost, 'src-1', { forPlan: true });
    expect(claudePlanPre.rehomeTrimsContext).toBe(true);
  });

  it('bypasses self-held worktreeBusy/dispatching only when assumeWorktreeOpHeld=true while keeping other locks (P0-1)', async () => {
    const busyState = {
      status: 'idle' as const,
      closing: false,
      undoing: false,
      compacting: false,
      dispatching: true,
      worktreeBusy: true,
      archived: false,
      locked: false,
      cancelling: false,
    };
    const held = makeHost();
    held.host.controlState = () => ({ ...busyState });
    expect((await evaluateWorktreeIsolateEligibility(held.host, 'src-1')).reason).toBe('busy');
    expect(
      (await evaluateWorktreeIsolateEligibility(held.host, 'src-1', { assumeWorktreeOpHeld: true })).eligible,
    ).toBe(true);

    held.host.controlState = () => ({ ...busyState, closing: true });
    expect(
      (await evaluateWorktreeIsolateEligibility(held.host, 'src-1', { assumeWorktreeOpHeld: true })).reason,
    ).toBe('busy');
  });

  it('distinguishes pure-read plan turn from closedScanPending/openTurnUnverifiedWrite and missing baseline with history (P0-3, P1-2)', async () => {
    const cleanOpenPlan = makeHost({
      live: makeLive(makeMeta({ status: 'awaiting', planMode: true })),
      changeCheck: {
        closedScanPending: false,
        openTurnPending: true,
        openTurnUnverifiedWrite: false,
        inFlightScan: true,
      },
    }).host;
    expect(
      (await evaluateWorktreeIsolateEligibility(cleanOpenPlan, 'src-1', { forPlan: true })).eligible,
    ).toBe(true);
    expect((await evaluateWorktreeIsolateEligibility(cleanOpenPlan, 'src-1')).reason).toBe('busy');

    const writeOpenPlan = makeHost({
      live: makeLive(makeMeta({ status: 'awaiting', planMode: true })),
      changeCheck: {
        closedScanPending: false,
        openTurnPending: true,
        openTurnUnverifiedWrite: true,
        inFlightScan: true,
      },
    }).host;
    expect(
      (await evaluateWorktreeIsolateEligibility(writeOpenPlan, 'src-1', { forPlan: true })).reason,
    ).toBe('busy');

    const closedQueuePlan = makeHost({
      live: makeLive(makeMeta({ status: 'awaiting', planMode: true })),
      changeCheck: { closedScanPending: true, inFlightScan: true },
    }).host;
    expect(
      (await evaluateWorktreeIsolateEligibility(closedQueuePlan, 'src-1', { forPlan: true })).reason,
    ).toBe('busy');

    const noBaseWithTurns = makeHost({
      changeCheck: { hasBaseline: false },
      messages: {
        'src-1': [{ kind: 'turn_end', id: 'te1', turnId: 1, stopReason: 'end_turn', createdAt: 10 }],
      },
    }).host;
    expect((await evaluateWorktreeIsolateEligibility(noBaseWithTurns, 'src-1')).reason).toBe('shadow-unavailable');
  });
});

describe('branchSessionToWorktree', () => {
  it('enforces exactBranch/custom-slug vs legacy, sets isolate note, marks ownership on child only, and strips ⑂ prefix', async () => {
    const { host, systemNotes, mocks } = makeHost({
      live: makeLive(makeMeta({ engine: 'kimi', title: '⑂ 重构模块' })),
      messages: {
        'src-1': [
          { kind: 'user', id: 'u1', turnId: 1, text: '你好', createdAt: 1 },
          { kind: 'text', id: 't1', turnId: 1, text: '收到', streaming: false, createdAt: 2 },
        ],
      },
    });

    const custom = await branchSessionToWorktree(host, { sessionId: 'src-1', branchName: 'feat/isolate-me' });
    expect(mocks.create).toHaveBeenCalledWith([ROOT], 'kimi', 'feat/isolate-me', {
      exactBranch: true,
      pathStyle: 'custom-slug',
    });
    expect(custom.meta.id).toBe('child-1');
    expect(custom.meta.parentId).toBe('src-1');
    expect(custom.meta.title).toBe('重构模块');
    expect(custom.meta.pinned).toBe(false);
    expect(custom.meta.locked).toBe(false);
    expect(custom.meta.status).toBe('closed');
    expect(custom.meta.contextSeed).toContain('node_modules');
    expect(custom.meta.contextSeed).toContain(ROOT);
    expect(custom.meta.contextSeedIsHandover).toBe(true);
    expect(mocks.markOwnership).toHaveBeenCalledWith(custom.meta.worktree, {
      sessionId: 'child-1',
      engine: 'kimi',
    });
    expect(systemNotes[0]!.note).toMatchObject({ kind: 'system', text: expect.stringContaining('⎇') });
    // 源会话仍保留原地（未被改为 worktree 或 closed）。
    expect(host.sessions.get('src-1')?.meta.worktree).toBeUndefined();

    const auto = await branchSessionToWorktree(host, { sessionId: 'src-1', branchName: '   ' });
    expect(mocks.create).toHaveBeenLastCalledWith([ROOT], 'kimi', undefined, { pathStyle: 'legacy' });
    expect(auto.meta.worktree?.branch).toBe('cs/0906-ab12');
  });

  it('appends non-blocking externalChangedCount note to child system message without polluting warnings', async () => {
    const { host, systemNotes } = makeHost({
      changeCheck: { changedCount: 2, changedAbsPaths: ['/ext/plan-1.md', '/ext/plan-2.md'] },
      gitInfo: {
        available: true,
        nonGitFolders: [],
        baseBranches: ['main'],
        sourceDirtyCount: 0,
        uncommittedSessionChangedCount: 0,
        externalSessionChangedCount: 2,
      },
    });
    const res = await branchSessionToWorktree(host, { sessionId: 'src-1' });
    expect(res.warnings).toEqual([]);
    expect(systemNotes[0]!.note).toMatchObject({
      kind: 'system',
      text: expect.stringContaining('本会话另有 2 个工作区外文件改动，不受隔离区影响。'),
    });
  });

  it('rejects unsafe branch name via INVALID_BRANCH before creating worktree', async () => {
    const { host, mocks } = makeHost();
    await expect(
      branchSessionToWorktree(host, { sessionId: 'src-1', branchName: 'bad..branch' }),
    ).rejects.toThrow(/WORKTREE_INVALID_BRANCH/);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('uses ENGINE_MANIFESTS.worktreeForkNativeCwdSafe: blocks kimi native :fork, permits claude fileFork and codex forkSource', async () => {
    const kimiFork = vi.fn(async () => ({ engineSessionId: 'should-not-use' }));
    const kimiForkSource = vi.fn(async () => ({ threadId: 'should-not-use' }));
    const kimiHost = makeHost({
      live: makeLive(
        makeMeta({ engine: 'kimi' }),
        makeFakeEngineAdapter({ fork: kimiFork, forkSource: kimiForkSource }),
      ),
      messages: { 'src-1': [{ kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1 }] },
    });
    const kimiRes = await branchSessionToWorktree(kimiHost.host, { sessionId: 'src-1' });
    expect(kimiFork).not.toHaveBeenCalled();
    expect(kimiForkSource).not.toHaveBeenCalled();
    expect(kimiRes.meta.contextSeedIsHandover).toBe(true);

    const claudeFork = vi.fn(async () => ({ engineSessionId: 'should-not-call-rpc-fork' }));
    const claudeHost = makeHost({
      live: makeLive(
        makeMeta({ engine: 'claude', engineSessionId: 'claude-native-1' }),
        makeFakeEngineAdapter({ fork: claudeFork }),
      ),
      prepareFileLevelFork: () => ({
        forkPendingFromId: 'claude-native-1',
        claudeForkKind: 'file' as const,
        parentOverflowing: false,
        ompForkFile: false,
      }),
    });
    const claudeRes = await branchSessionToWorktree(claudeHost.host, { sessionId: 'src-1' });
    expect(claudeFork).not.toHaveBeenCalled();
    expect(claudeRes.meta.forkPendingFromId).toBe('claude-native-1');
    expect(claudeRes.meta.contextSeedIsHandover).toBeUndefined();
    expect(claudeRes.meta.contextSeed).toContain(WT_PATH);

    const codexFork = vi.fn(async () => ({ engineSessionId: 'never' }));
    const codexForkSource = vi.fn(async () => ({ threadId: 'thr-1', lastTurnId: 'turn-2' }));
    const codexHost = makeHost({
      live: makeLive(
        makeMeta({ engine: 'codex' }),
        makeFakeEngineAdapter({ fork: codexFork, forkSource: codexForkSource }),
      ),
    });
    const codexRes = await branchSessionToWorktree(codexHost.host, { sessionId: 'src-1' });
    expect(codexFork).not.toHaveBeenCalled();
    expect(codexForkSource).toHaveBeenCalledTimes(1);
    expect(codexRes.meta.forkPendingFromId).toBe('thr-1');
    expect(codexRes.meta.forkPendingLastTurnId).toBe('turn-2');
    expect(codexRes.meta.contextSeedIsHandover).toBeUndefined();

    // P1-3：claudeForkKind === 'lazy' 时不可跨 cwd 带坏分支句柄，必须退化为 text-seed。
    const lazyHost = makeHost({
      live: makeLive(makeMeta({ engine: 'claude', engineSessionId: 'claude-native-lazy' })),
      messages: { 'src-1': [{ kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 }] },
      prepareFileLevelFork: () => ({
        forkPendingFromId: 'claude-native-lazy',
        claudeForkKind: 'lazy' as const,
        parentOverflowing: false,
        ompForkFile: false,
      }),
    });
    const lazyRes = await branchSessionToWorktree(lazyHost.host, { sessionId: 'src-1' });
    expect(lazyRes.meta.forkPendingFromId).toBeUndefined();
    expect(lazyRes.meta.engineSessionId).toBeUndefined();
    expect(lazyRes.meta.contextSeedIsHandover).toBe(true);

    // P2-2：空历史 + 无 engineSessionId + 无 adapter 时跳过冷启 ensureRuntime。
    const emptyCodex = makeHost({
      live: makeLive(makeMeta({ engine: 'codex', engineSessionId: undefined })),
      messages: { 'src-1': [] },
    });
    await branchSessionToWorktree(emptyCodex.host, { sessionId: 'src-1' });
    expect(emptyCodex.host.ensureRuntime).not.toHaveBeenCalled();
  });

  it('rolls back worktree, child meta, and saved messages if saveMessages/appendSystemNote fails (P1-4)', async () => {
    const { host, mocks } = makeHost();
    host.appendSystemNote = vi.fn(async () => {
      throw new Error('disk full');
    });

    await expect(branchSessionToWorktree(host, { sessionId: 'src-1' })).rejects.toThrow('disk full');
    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
    expect(host.sessions.has('child-1')).toBe(false);
    expect(host.deleteMessages).toHaveBeenCalledWith('child-1');
  });
});

describe('implementPlanInWorktree', () => {
  it('dispatches prompt with userMessageId, folds permission.resolved + planExitRequestId locally without answerPermission, marks plan best-effort, and closes source (P1-1, P1-5, P1-6)', async () => {
    const answerPermission = vi.fn();
    const { host, forwarded, mocks } = makeHost({
      live: makeLive(
        makeMeta({ engine: 'claude', status: 'awaiting', planMode: true, engineSessionId: 'c1' }),
        makeFakeEngineAdapter({ answerPermission }),
      ),
      messages: {
        'src-1': [
          { kind: 'user', id: 'u1', turnId: 1, text: '设计方案', createdAt: 1 },
          {
            kind: 'text',
            id: 'plan-msg-1',
            turnId: 1,
            text: '# Plan',
            streaming: false,
            planDoc: true,
            planExitRequestId: 'req-exit-doc',
            createdAt: 2,
          },
          {
            kind: 'permission',
            id: 'perm-card',
            turnId: 1,
            requestId: 'req-plan-1',
            title: 'Plan Review',
            planReview: true,
            options: [],
            createdAt: 3,
          },
        ],
      },
    });
    mocks.markPlanImplemented.mockRejectedValueOnce(new Error('dsh-no-plandoc'));
    let forwardedAtClose: Array<{ sessionId: string; event: EngineEvent }> = [];
    mocks.close.mockImplementationOnce(async () => {
      forwardedAtClose = [...forwarded];
    });

    const res = await implementPlanInWorktree(host, {
      sessionId: 'src-1',
      planRequestId: 'req-plan-1',
    });

    expect(res.stage).toBe('dispatched');
    expect(res.meta.planMode).toBe(false);
    expect(res.meta.contextSeedIsHandover).toBe(true);
    expect(mocks.prompt).toHaveBeenCalledWith(
      'child-1',
      expect.stringContaining('计划'),
      undefined,
      undefined,
      'child-2',
      undefined,
      undefined,
      'dispatch',
    );
    expect(answerPermission).not.toHaveBeenCalled();
    expect(mocks.markPlanImplemented).toHaveBeenCalledWith('src-1', 'plan-msg-1');
    expect(mocks.markPlanImplemented).toHaveBeenCalledWith('child-1', 'plan-msg-1');
    expect(forwarded).toEqual([
      { sessionId: 'src-1', event: { type: 'permission.resolved', requestId: 'req-plan-1' } },
      { sessionId: 'src-1', event: { type: 'permission.resolved', requestId: 'req-exit-doc' } },
      { sessionId: 'src-1', event: { type: 'session.status', status: 'closed' } },
    ]);
    expect(forwardedAtClose).toEqual(forwarded);
    expect(mocks.close).toHaveBeenCalledWith('src-1');
    expect(mocks.notifyMetasChanged).toHaveBeenCalled();
  });

  it('holds single runWorktreeOp lock through prompt dispatch so concurrent ops reject as worktree-busy (P0-4)', async () => {
    const busy = new Set<string>();
    const { host, mocks } = makeHost({
      live: makeLive(makeMeta({ engine: 'codex', status: 'awaiting', planMode: true })),
    });
    host.controlState = (s) => ({
      status: s.meta.status,
      closing: false,
      undoing: false,
      compacting: false,
      dispatching: busy.has(s.meta.id),
      worktreeBusy: busy.has(s.meta.id),
      archived: false,
      locked: false,
      cancelling: false,
    });
    host.runWorktreeOp = async (s, _zh, _en, fn, opts) => {
      if (busy.has(s.meta.id)) throw new Error('worktree-busy');
      if (!opts?.allowPlanAwaiting && s.meta.status === 'awaiting') throw new Error('awaiting');
      busy.add(s.meta.id);
      try {
        return await fn();
      } finally {
        busy.delete(s.meta.id);
      }
    };

    let releasePrompt!: () => void;
    mocks.prompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releasePrompt = () => resolve({ delivered: true as const });
        }),
    );

    const inflight = implementPlanInWorktree(host, { sessionId: 'src-1' });
    await vi.waitFor(() => expect(mocks.prompt).toHaveBeenCalledTimes(1));
    await expect(branchSessionToWorktree(host, { sessionId: 'src-1', forPlan: true })).rejects.toThrow(
      'worktree-busy',
    );
    releasePrompt();
    await expect(inflight).resolves.toMatchObject({ stage: 'dispatched' });
    expect(busy.has('src-1')).toBe(false);
  });

  it('returns stage=prompt-failed preserving child session and leaving source open when prompt fails', async () => {
    const { host, forwarded, mocks } = makeHost({
      live: makeLive(makeMeta({ engine: 'codex', status: 'awaiting', planMode: true })),
      messages: {
        'src-1': [
          {
            kind: 'permission',
            id: 'perm-card',
            turnId: 1,
            requestId: 'req-plan-2',
            title: 'Plan Review',
            planReview: true,
            options: [],
            createdAt: 1,
          },
        ],
      },
    });
    mocks.prompt.mockRejectedValueOnce(new Error('spawn EACCES'));

    const res = await implementPlanInWorktree(host, {
      sessionId: 'src-1',
      messageId: 'm1',
      planRequestId: 'req-plan-2',
    });

    expect(res.stage).toBe('prompt-failed');
    expect(res.promptError).toBe('spawn EACCES');
    expect(res.meta.id).toBe('child-1');
    expect(host.sessions.has('child-1')).toBe(true);
    expect(mocks.markPlanImplemented).not.toHaveBeenCalled();
    expect(forwarded).toHaveLength(0);
    expect(mocks.close).not.toHaveBeenCalled();
  });
});
