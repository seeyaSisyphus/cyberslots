import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

import { customAcpProfileStore } from '../../config/customAcpProfileStore';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import type { EngineEvent, EngineId, SessionMeta, SessionWorktree, UnifiedMessage, WorktreeBranchPathStyle } from '@shared/types';
import { canonicalWorkspaceRoot } from '../../workspace/workspacePaths';
import {
  branchSessionToWorktree,
  evaluateWorktreeIsolateEligibility,
  implementPlanInWorktree,
  type WorktreeBranchOutHost,
} from './worktreeBranchOut';
import type { LiveSession } from './sessionTypes';
import type { SessionIsolateChangeCheck } from '../changeTrackerTypes';
import { WorktreeError } from '../../worktree/gitRunner';
import { attachResiduesToError } from './sessionCreateTransaction';
import type { FacetedEngineAdapter } from '../EngineAdapter';
import { makeFakeEngineAdapter, makeTestAppSettings } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

const ROOT = canonicalWorkspaceRoot('/repo/alpha');
const WT_PATH = canonicalWorkspaceRoot('/tmp/worktrees/hash/feat-custom');
const BETA = canonicalWorkspaceRoot('/repo/beta');
const BETA_WT = canonicalWorkspaceRoot('/tmp/worktrees/hash/beta-task');
const GAMMA = canonicalWorkspaceRoot('/repo/gamma');
const OUTSIDE_ROOT = canonicalWorkspaceRoot('/repo/active-outside-roots');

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
  trust?: WorktreeBranchOutHost['trust'];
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
    saveMessages: ReturnType<typeof vi.fn>;
    deleteMessages: ReturnType<typeof vi.fn>;
    dropUsageRowCacheEntry: ReturnType<typeof vi.fn>;
    removeSeedFile: ReturnType<typeof vi.fn>;
    persistMetas: ReturnType<typeof vi.fn>;
    persistMetasOrThrow: ReturnType<typeof vi.fn>;
    notifyMetasChanged: ReturnType<typeof vi.fn>;
    notify: ReturnType<typeof vi.fn>;
    cleanupWithReport: ReturnType<typeof vi.fn>;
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
    async (_folders: string[], _engine: EngineId, wantedBranch?: string, opts?: { exactBranch?: boolean; pathStyle?: WorktreeBranchPathStyle; requireAllGit?: boolean; nonGitPolicy?: 'passthrough' | 'reject'; cleanlinessPolicy?: 'any' | 'require-clean-verified' }) => ({
      worktree: makeCreatedWorktree(wantedBranch || 'cs/0906-ab12', opts?.pathStyle ?? 'legacy'),
      warnings: [] as string[],
    }),
  );
  const cleanup = vi.fn(async () => undefined);
  const cleanupWithReport = vi.fn(async () => ({ residues: [] as import('@shared/worktreeIsolate').WorktreeCleanupResidue[] }));
  const markOwnership = vi.fn(async () => undefined);
  const prompt = vi.fn(async () => ({ delivered: true as const }));
  const close = vi.fn(async () => undefined);
  const markPlanImplemented = vi.fn(async () => true);
  const notifyMetasChanged = vi.fn();
  const persistMetas = vi.fn();
  const persistMetasOrThrow = vi.fn(async () => {
    notifyMetasChanged();
  });
  const notify = vi.fn();
  const saveMessages = vi.fn(async (sid: string, msgs: UnifiedMessage[]) => {
    savedMessages.set(sid, msgs);
    msgStore.set(sid, msgs);
  });
  const deleteMessages = vi.fn(async (sid: string) => {
    savedMessages.delete(sid);
    msgStore.delete(sid);
  });
  const dropUsageRowCacheEntry = vi.fn();
  const removeSeedFile = vi.fn();

  const host: WorktreeBranchOutHost = {
    sessions,
    settings: { get: () => makeTestAppSettings({ workspaces: [], engineDefaults: {} }) },
    ...(overrides?.trust ? { trust: overrides.trust } : {}),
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
      cleanupWithReport,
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
    createWorktreeError: (code, msg, residues) => new WorktreeError(code, msg, residues),
    nextId: () => `child-${++seq}`,
    getMessages: (sid) => msgStore.get(sid) ?? [],
    saveMessages,
    deleteMessages,
    dropUsageRowCacheEntry,
    removeSeedFile,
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
    persistMetasOrThrow,
    notifyMetasChanged,
    notify,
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
      saveMessages,
      deleteMessages,
      dropUsageRowCacheEntry,
      removeSeedFile,
      persistMetas,
      persistMetasOrThrow,
      notifyMetasChanged,
      notify,
      cleanupWithReport,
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

  it('rejects unavailable shadow/ledger, has-changes, and non-git roots', async () => {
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

  it('allows a multi-root workspace only when session changes and every source checkout are verified clean', async () => {
    const roots = [ROOT, BETA];
    const clean = makeHost({ roots }).host;
    const cleanRes = await evaluateWorktreeIsolateEligibility(clean, 'src-1');
    expect(cleanRes).toMatchObject({ eligible: true, changedCount: 0, sourceDirtyCount: 0 });

    const cleanPlan = makeHost({
      roots,
      live: makeLive(makeMeta({ status: 'awaiting', planMode: true, workspaceRoots: roots })),
    }).host;
    expect((await evaluateWorktreeIsolateEligibility(cleanPlan, 'src-1', { forPlan: true })).eligible).toBe(true);

    const externalPlan = makeHost({
      roots,
      live: makeLive(makeMeta({ status: 'awaiting', planMode: true, workspaceRoots: roots })),
      changeCheck: { changedCount: 1, changedAbsPaths: ['/ext/plan.md'] },
      gitInfo: { inWorkspaceSessionChangedCount: 0, externalSessionChangedCount: 1 },
    }).host;
    expect(await evaluateWorktreeIsolateEligibility(externalPlan, 'src-1', { forPlan: true })).toMatchObject({
      eligible: true,
      changedCount: 0,
      externalChangedCount: 1,
      rootCount: 2,
    });

    const sessionDirty = makeHost({
      roots,
      changeCheck: { changedCount: 1, changedAbsPaths: ['/repo/beta/a.ts'] },
      gitInfo: { inWorkspaceSessionChangedCount: 1 },
    }).host;
    expect(await evaluateWorktreeIsolateEligibility(sessionDirty, 'src-1')).toMatchObject({
      eligible: false,
      reason: 'multi-root-unverifiable',
      multiRootBlockKind: 'session-changed',
      rootCount: 2,
    });

    const priorRoot = makeHost({
      roots,
      changeCheck: { changedCount: 0, priorRootChangeRecorded: true },
    }).host;
    expect(await evaluateWorktreeIsolateEligibility(priorRoot, 'src-1')).toMatchObject({
      eligible: false,
      reason: 'multi-root-unverifiable',
      multiRootBlockKind: 'session-changed',
    });

    const sourceDirty = makeHost({ roots, gitInfo: { sourceDirtyCount: 2 } }).host;
    expect(await evaluateWorktreeIsolateEligibility(sourceDirty, 'src-1')).toMatchObject({
      eligible: false,
      reason: 'multi-root-unverifiable',
      multiRootBlockKind: 'source-dirty',
      sourceDirtyCount: 2,
    });

    const checkFailed = makeHost({ roots, gitInfo: { sourceDirtyCheckFailed: true } }).host;
    expect(await evaluateWorktreeIsolateEligibility(checkFailed, 'src-1')).toMatchObject({
      eligible: false,
      reason: 'git-probe-failed',
      probeFailedFolders: roots,
    });

    const probeFailed = makeHost({
      roots,
      gitInfo: { available: false, probeFailedFolders: [BETA] },
    }).host;
    expect(await evaluateWorktreeIsolateEligibility(probeFailed, 'src-1')).toMatchObject({
      eligible: false,
      reason: 'git-probe-failed',
      probeFailedFolders: [BETA],
    });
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
      requireAllGit: true,
      nonGitPolicy: 'reject',
      cleanlinessPolicy: 'any',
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
    const childMsgs = host.getMessages('child-1');
    expect(childMsgs.at(-1)).toMatchObject({ kind: 'system', text: expect.stringContaining('⎇') });
    expect(custom.meta.forkSeedCount).toBe(childMsgs.length - 1);
    expect(systemNotes).toHaveLength(0);
    // 源会话仍保留原地（未被改为 worktree 或 closed）。
    expect(host.sessions.get('src-1')?.meta.worktree).toBeUndefined();

    const auto = await branchSessionToWorktree(host, { sessionId: 'src-1', branchName: '   ' });
    expect(mocks.create).toHaveBeenLastCalledWith([ROOT], 'kimi', undefined, {
      pathStyle: 'legacy',
      requireAllGit: true,
      nonGitPolicy: 'reject',
      cleanlinessPolicy: 'any',
    });
    expect(auto.meta.worktree?.branch).toBe('cs/0906-ab12');
  });

  it.each([undefined, []])('creates every root and preserves the mapped workspace when legacy workspaceRoots=%s', async (workspaceRoots) => {
    const beta = BETA;
    const betaWt = BETA_WT;
    const roots = [ROOT, beta];
    const { host, mocks } = makeHost({
      live: makeLive(makeMeta({ workspaceRoots })),
      roots,
    });
    const worktree: SessionWorktree = {
      branch: 'cs/0906-ab12',
      entries: [
        ...makeCreatedWorktree().entries,
        {
          sourceRepo: beta,
          repoRoot: beta,
          branch: 'cs/0906-ab12',
          path: betaWt,
          managed: true,
          baseCommit: 'deadbeef',
          baseBranch: 'main',
        },
      ],
    };
    mocks.create.mockResolvedValueOnce({ worktree, warnings: [] });
    host.mapRootToWorktree = (wt, root) => wt.entries.find((entry) => entry.sourceRepo === root)?.path ?? root;

    const res = await branchSessionToWorktree(host, { sessionId: 'src-1' });

    expect(mocks.create).toHaveBeenCalledWith(roots, 'codex', undefined, {
      pathStyle: 'legacy',
      requireAllGit: true,
      nonGitPolicy: 'reject',
      cleanlinessPolicy: 'require-clean-verified',
    });
    expect(res.meta.cwd).toBe(WT_PATH);
    expect(res.meta.workspaceRoots).toEqual([WT_PATH, betaWt]);
    expect(res.meta.worktree?.entries).toHaveLength(2);
    expect(res.meta.contextSeed).toContain(beta);
    expect(res.meta.contextSeed).toContain(betaWt);
    expect(host.sessions.get('src-1')?.meta.workspaceRoots).toBe(workspaceRoots);
    expect(host.sessions.get('src-1')?.meta.worktree).toBeUndefined();
  });

  it('appends non-blocking externalChangedCount note to child system message without polluting warnings', async () => {
    const { host, savedMessages } = makeHost({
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
    expect(savedMessages.get('child-1')?.at(-1)).toMatchObject({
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

    const acpFork = vi.fn(async () => ({ engineSessionId: 'should-not-use' }));
    const acpTrustConfirmed: Array<{ engine: EngineId; cwd: string; profileId?: string }> = [];
    const targetStateSpy = vi
      .spyOn(customAcpProfileStore, 'getTargetState')
      .mockImplementation((id) => (id === 'mcode' ? 'active' : 'disabled'));
    try {
      const acpHost = makeHost({
        live: makeLive(
          makeMeta({
            engine: 'acp',
            customAcpEngineId: 'mcode',
            customAcpEngineLabel: 'MiniMax Code',
            customAcpEngineIcon: { kind: 'monogram', text: 'MC', colorToken: 'blue' },
            customAcpConfigRevision: 3,
          }),
          makeFakeEngineAdapter({ fork: acpFork }),
        ),
        messages: { 'src-1': [{ kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1 }] },
        trust: {
          isTrusted: vi.fn(async (_eng, cwd, pid) => ({
            trusted: cwd === ROOT && pid === 'mcode',
            source: 'store' as const,
          })),
          confirm: vi.fn(async (eng, cwd, pid) => {
            acpTrustConfirmed.push({ engine: eng, cwd, profileId: pid });
            return { propagated: false };
          }),
        },
      });
      const acpRes = await branchSessionToWorktree(acpHost.host, { sessionId: 'src-1' });
      expect(acpFork).not.toHaveBeenCalled();
      expect(acpRes.meta.contextSeedIsHandover).toBe(true);
      expect(acpRes.meta.customAcpEngineId).toBe('mcode');
      expect(acpRes.meta.customAcpEngineLabel).toBe('MiniMax Code');
      expect(acpRes.meta.customAcpEngineIcon).toEqual({ kind: 'monogram', text: 'MC', colorToken: 'blue' });
      expect(acpRes.meta.customAcpConfigRevision).toBe(3);
      expect(acpTrustConfirmed).toEqual([{ engine: 'acp', cwd: WT_PATH, profileId: 'mcode' }]);

      // 失活自定义 ACP profile 在预检阶段即拒绝
      const disabledHost = makeHost({
        live: makeLive(makeMeta({ engine: 'acp', customAcpEngineId: 'disabled-prof' })),
      });
      expect((await evaluateWorktreeIsolateEligibility(disabledHost.host, 'src-1')).reason).toBe('not-eligible');

      // commitDerivedSession 失败时撤销本次新增授权
      const revokedOnRollback: string[] = [];
      const rollbackHost = makeHost({
        live: makeLive(makeMeta({ engine: 'acp', customAcpEngineId: 'mcode' })),
        trust: {
          isTrusted: vi.fn(async (_eng, cwd, pid) => ({ trusted: cwd === ROOT && pid === 'mcode', source: 'store' as const })),
          confirm: vi.fn(async () => ({ propagated: false })),
          revoke: vi.fn(async (_eng, cwd) => {
            revokedOnRollback.push(cwd);
          }),
        },
      });
      rollbackHost.mocks.saveMessages.mockRejectedValueOnce(new Error('db write fail'));
      await expect(branchSessionToWorktree(rollbackHost.host, { sessionId: 'src-1' })).rejects.toThrow('db write fail');
      expect(revokedOnRollback).toEqual([WT_PATH]);

      // implementPlanInWorktree 使用 resumeChildSessionId 续投既有子会话并完成源侧收尾（零重分支）
      const planHost = makeHost({
        live: makeLive(makeMeta({ engine: 'acp', customAcpEngineId: 'mcode', status: 'awaiting', planMode: true })),
        messages: {
          'src-1': [
            { kind: 'text', id: 'plan-doc-1', turnId: 1, text: 'plan', streaming: false, planDoc: true, planExitRequestId: 'exit-1', createdAt: 1 },
          ],
        },
      });
      planHost.host.sessions.set('existing-child', makeLive(makeMeta({
        id: 'existing-child',
        parentId: 'src-1',
        engine: 'acp',
        customAcpEngineId: 'mcode',
        cwd: WT_PATH,
        worktree: makeCreatedWorktree(),
      })));
      const resumed = await implementPlanInWorktree(planHost.host, {
        sessionId: 'src-1',
        messageId: 'plan-doc-1',
        planRequestId: 'plan-req-1',
        resumeChildSessionId: 'existing-child',
      });
      expect(resumed.stage).toBe('dispatched');
      expect(planHost.mocks.create).not.toHaveBeenCalled();
      expect(planHost.mocks.prompt).toHaveBeenCalledWith(
        'existing-child',
        expect.stringContaining('计划'),
        undefined,
        undefined,
        expect.any(String),
        undefined,
        undefined,
        'dispatch',
      );
      expect(planHost.mocks.markPlanImplemented).toHaveBeenCalledWith('src-1', 'plan-doc-1');
      expect(planHost.mocks.markPlanImplemented).toHaveBeenCalledWith('existing-child', 'plan-doc-1');
      expect(planHost.mocks.close).toHaveBeenCalledWith('src-1');
    } finally {
      targetStateSpy.mockRestore();
    }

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

  it('rolls back worktree, child meta, cache, seed file, and saved messages if saveMessages or persistMetasOrThrow fails (ADR-5)', async () => {
    const saveFail = makeHost();
    saveFail.mocks.saveMessages.mockRejectedValueOnce(new Error('disk full'));

    await expect(branchSessionToWorktree(saveFail.host, { sessionId: 'src-1' })).rejects.toThrow('disk full');
    expect(saveFail.mocks.cleanupWithReport).toHaveBeenCalledTimes(1);
    expect(saveFail.host.sessions.has('child-1')).toBe(false);
    expect(saveFail.mocks.deleteMessages).toHaveBeenCalledWith('child-1');
    expect(saveFail.mocks.dropUsageRowCacheEntry).toHaveBeenCalledWith('child-1');
    expect(saveFail.mocks.persistMetasOrThrow).not.toHaveBeenCalled();

    // persistMetasOrThrow 首次提交失败 + 回滚产生残留 → 全产物撤回 + 包 WorktreeError 带 residues + 桌面通知。
    const metaFail = makeHost();
    const residue = {
      repoRoot: ROOT,
      path: WT_PATH,
      branch: 'cs/0906-ab12',
      stage: 'remove-checkout' as const,
      error: 'EBUSY',
    };
    metaFail.mocks.cleanupWithReport.mockResolvedValueOnce({ residues: [residue] });
    metaFail.mocks.persistMetasOrThrow
      .mockRejectedValueOnce(new Error('ENOSPC'))
      .mockResolvedValueOnce(undefined);

    await expect(
      implementPlanInWorktree(metaFail.host, { sessionId: 'src-1' }),
    ).rejects.toThrow(/WORKTREE_CREATE_FAILED: ENOSPC[\s\S]*\[WORKTREE_RESIDUES\]/);
    expect(metaFail.host.sessions.has('child-1')).toBe(false);
    expect(metaFail.mocks.dropUsageRowCacheEntry).toHaveBeenCalledWith('child-1');
    expect(metaFail.mocks.removeSeedFile).toHaveBeenCalledWith('child-1');
    expect(metaFail.mocks.deleteMessages).toHaveBeenCalledWith('child-1');
    expect(metaFail.mocks.persistMetasOrThrow).toHaveBeenCalledTimes(2);
    expect(metaFail.mocks.notify).toHaveBeenCalledTimes(1);
    expect(metaFail.mocks.prompt).not.toHaveBeenCalled();
    expect(metaFail.mocks.close).not.toHaveBeenCalled();
    expect(metaFail.forwarded).toHaveLength(0);
  });

  it('rejects with WORKTREE_WORKSPACE_CHANGED and cleans checkout when workspace drifts during handover', async () => {
    const { host, mocks } = makeHost({
      roots: [ROOT, BETA],
      live: makeLive(makeMeta({ workspaceRoots: [ROOT, BETA] })),
    });
    const betaWt = BETA_WT;
    const wt: SessionWorktree = {
      branch: 'cs/0906-ab12',
      entries: [
        ...makeCreatedWorktree().entries,
        {
          sourceRepo: BETA,
          repoRoot: BETA,
          branch: 'cs/0906-ab12',
          path: betaWt,
          managed: true,
          baseCommit: 'deadbeef',
          baseBranch: 'main',
        },
      ],
    };
    mocks.create.mockResolvedValueOnce({ worktree: wt, warnings: [] });
    host.mapRootToWorktree = (w, root) => w.entries.find((e) => e.sourceRepo === root)?.path ?? root;
    let drift = false;
    host.effectiveWorkspaceRoots = () => (drift ? [ROOT, GAMMA] : [ROOT, BETA]);
    host.forkWindowFor = async () => {
      drift = true;
      return 128_000;
    };

    await expect(branchSessionToWorktree(host, { sessionId: 'src-1' })).rejects.toThrow(/WORKTREE_WORKSPACE_CHANGED/);
    expect(mocks.cleanupWithReport).toHaveBeenCalledTimes(1);
    expect(host.sessions.has('child-1')).toBe(false);
  });
});

describe('implementPlanInWorktree', () => {
  it('rejects a partial passthrough mapping, cleans created checkouts, and never dispatches the plan prompt', async () => {
    const roots = [ROOT, BETA];
    const { host, mocks } = makeHost({
      roots,
      live: makeLive(makeMeta({ status: 'awaiting', planMode: true, workspaceRoots: roots })),
    });

    await expect(implementPlanInWorktree(host, { sessionId: 'src-1' })).rejects.toThrow(/WORKTREE_NOT_GIT/);
    expect(mocks.cleanupWithReport).toHaveBeenCalledTimes(1);
    expect(mocks.prompt).not.toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();
    expect(host.sessions.has('child-1')).toBe(false);
  });

  it('rejects an active cwd outside workspace roots during precheck without creating any worktree', async () => {
    const { host, mocks } = makeHost({
      roots: [ROOT],
      live: makeLive(
        makeMeta({ cwd: OUTSIDE_ROOT, workspaceRoots: [ROOT], status: 'awaiting', planMode: true }),
      ),
    });

    await expect(implementPlanInWorktree(host, { sessionId: 'src-1' })).rejects.toThrow(/WORKTREE_INELIGIBLE: not-eligible/);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.prompt).not.toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();
    expect(host.sessions.has('child-1')).toBe(false);
  });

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

  it('R1 Minor #1: attachResiduesToError strips existing [WORKTREE_RESIDUES] block and deduplicates merged residues', () => {
    const r1 = {
      repoRoot: '/repo-a',
      path: '/wt/a',
      branch: 'feat/x',
      stage: 'remove-checkout' as const,
      error: 'EBUSY',
    };
    const r2 = {
      repoRoot: '/repo-b',
      path: '/wt/b',
      branch: 'feat/x',
      stage: 'delete-branch' as const,
      error: 'EPERM',
    };
    const prev = new WorktreeError('SOURCE_DIRTY', '/repo-b (1)', [r1]);
    const merged = attachResiduesToError(
      prev,
      [r1, r2],
      (code, msg, res) => new WorktreeError(code, msg, res),
    ) as WorktreeError;

    expect(merged.message.split('[WORKTREE_RESIDUES]')).toHaveLength(2);
    expect(merged.message).toContain('WORKTREE_SOURCE_DIRTY: /repo-b (1)');
    expect(merged.residues).toEqual([r1, r2]);
  });

  it('★ OMP 隔离 Worktree 分叉遇中断历史启用 trimToClosedTurn 并在提交失败时清理副本，压缩态/forPlan/带种子时回退字节安全种子', async () => {
    const tmpForkFile = join(tmpdir(), `omp-wt-rollback-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
    writeFileSync(tmpForkFile, '{"type":"session","version":3}\n', 'utf8');
    const prepareSpy = vi.fn(() => ({
      parentOverflowing: false,
      engineSessionId: tmpForkFile,
      claudeForkKind: false as const,
      ompForkFile: true,
    }));
    const interruptedHistory: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: 'partial', streaming: true, createdAt: 2 },
    ];
    const ompRecovered = makeHost({
      live: makeLive(makeMeta({ engine: 'omp', engineSessionId: 'omp-parent-1' })),
      messages: { 'src-1': interruptedHistory },
      prepareFileLevelFork: prepareSpy,
    });
    const okRes = await branchSessionToWorktree(ompRecovered.host, { sessionId: 'src-1' });
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(prepareSpy).toHaveBeenCalledWith(
      expect.objectContaining({ engine: 'omp', engineSessionId: 'omp-parent-1' }),
      WT_PATH,
      undefined,
      { trimToClosedTurn: true },
    );
    expect(okRes.meta.engineSessionId).toBe(tmpForkFile);
    expect(okRes.meta.contextSeedIsHandover).toBeUndefined();

    // 提交失败时必须删掉本次分叉创建的 omp .jsonl 副本。
    const rollbackHost = makeHost({
      live: makeLive(makeMeta({ engine: 'omp', engineSessionId: 'omp-parent-1' })),
      messages: { 'src-1': interruptedHistory },
      prepareFileLevelFork: prepareSpy,
    });
    rollbackHost.mocks.saveMessages.mockRejectedValueOnce(new Error('disk full'));
    await expect(branchSessionToWorktree(rollbackHost.host, { sessionId: 'src-1' })).rejects.toThrow('disk full');
    expect(existsSync(tmpForkFile)).toBe(false);

    // 源带未消费 contextSeed / forPlan 时不得走 trimToClosedTurn，改为字节安全的文本种子。
    const blockedPrepareSpy = vi.fn(() => ({
      parentOverflowing: false,
      engineSessionId: '/should/not/be/called.jsonl',
      claudeForkKind: false as const,
      ompForkFile: true,
    }));
    const hugeCjk: UnifiedMessage[] = [
      { kind: 'user', id: 'u-huge', turnId: 1, text: '中'.repeat(400_000), createdAt: 1 },
    ];
    const seededOmp = makeHost({
      live: makeLive(
        makeMeta({
          engine: 'omp',
          engineSessionId: 'omp-parent-2',
          contextSeed: '<history>\nprev\n</history>',
          contextWindow: 1_000_000,
        }),
      ),
      messages: { 'src-1': hugeCjk },
      prepareFileLevelFork: blockedPrepareSpy,
    });
    const seededRes = await branchSessionToWorktree(seededOmp.host, { sessionId: 'src-1' });
    expect(blockedPrepareSpy).not.toHaveBeenCalled();
    expect(seededRes.meta.contextSeedIsHandover).toBe(true);
    const frameBytes = Buffer.byteLength(
      `${JSON.stringify({ type: 'prompt', id: 'p1', message: seededRes.meta.contextSeed })}\n`,
      'utf8',
    );
    expect(frameBytes).toBeLessThanOrEqual(1_048_576);
  });
});
