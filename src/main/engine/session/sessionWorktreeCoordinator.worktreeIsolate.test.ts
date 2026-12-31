/**
 * 真实类实例集成回归测试：
 * 串联 WorktreeAppService + SessionWorktreeCoordinator + ChangeTracker + WorktreeService + resetSessionCloseState，
 * 不解构保留各自 `this` 绑定，直击 P0-1 / P0-2 / P0-3 / P0-4 / P1-1 / P1-4 / P1-5 / P1-6 端到端链路。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const userDataDir = mkdtempSync(join(tmpdir(), 'cs-coord-isolate-'));

vi.mock('electron', () => ({
  app: { getPath: () => userDataDir },
}));
vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../i18n', () => ({ L: (zh: string) => zh }));
vi.mock('../../trust/trustService', () => ({
  trustService: {
    isTrusted: () => true,
    confirm: async () => true,
    inheritTrusted: vi.fn(async () => undefined),
  },
}));

import { sessionPolicyFor } from '@shared/sessionPolicy';
import type {
  AppSettings,
  EngineEvent,
  PromptDeliveryResult,
  SessionMeta,
  UnifiedMessage,
} from '@shared/types';
import { WorktreeAppService, type WorktreeSessionsPort } from '../../app/worktreeApp';
import { customAcpProfileStore } from '../../config/customAcpProfileStore';
import { WorktreeError } from '../../worktree/gitRunner';
import {
  mapRootToWorktree,
  mapWorkspaceToWorktreeStrict,
  mapWorktreeToRoot,
  sharesWorktree,
  uniqueWorktreeEntries,
  worktreeService,
} from '../../worktree/WorktreeService';
import { canonicalWorkspaceFolders } from '../../workspace/workspacePaths';
import { ChangeTracker } from '../changeTracker';
import { InFlightTurnTracker } from './inFlightTurnTracker';
import { makeTestAppSettings } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { resetSessionCloseState, type SessionCloseResetHost } from './sessionLifecycleReset';
import type { SessionStateBags } from './sessionManagerState';
import type { LiveSession } from './sessionTypes';
import { SessionWorktreeCoordinator, type WorktreeHost } from './sessionWorktreeCoordinator';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-coord-repo-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@cyberslots.local']);
  git(dir, ['config', 'user.name', 'Test User']);
  writeFileSync(join(dir, 'README.md'), 'init\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return realpathSync.native(dir);
}

function makeMeta(partial: Partial<SessionMeta>): SessionMeta {
  return {
    id: 's1',
    engine: 'kimi',
    title: '重构计划',
    cwd: '/repo',
    chatMode: 'work',
    modelId: 'kimi-k2',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    pinned: false,
    capabilities: { goal: true, steer: true, fork: true, compact: true },
    ...partial,
  };
}

function makeHarness(opts?: { realDiskPersistence?: boolean }) {
  const tracker = new ChangeTracker();
  const sessions = new Map<string, LiveSession>();
  const messages = new Map<string, UnifiedMessage[]>();
  const sessionsJsonPath = join(userDataDir, `sessions-${Math.random().toString(36).slice(2)}.json`);
  const seedDir = join(userDataDir, 'context-seeds');
  const msgDir = join(userDataDir, 'messages');
  if (opts?.realDiskPersistence) {
    mkdirSync(seedDir, { recursive: true });
    mkdirSync(msgDir, { recursive: true });
  }
  const dispatchingCount = new Map<string, number>();
  const worktreeOpsBusy = new Set<string>();
  const closingSessions = new Set<string>();
  const undoingSessions = new Set<string>();
  const compactingSessions = new Set<string>();
  const rehomeTrimCache = new Map<string, { signature: string; value: boolean }>();
  const forwarded: Array<{ sessionId: string; event: EngineEvent }> = [];
  let settings: AppSettings = makeTestAppSettings({ workspaces: [], engineDefaults: {} });
  let seq = 0;

  const deleteMessages = vi.fn(async (sessionId: string) => {
    messages.delete(sessionId);
    if (opts?.realDiskPersistence) {
      rmSync(join(msgDir, `${sessionId}.json`), { force: true });
    }
  });
  const saveMessages = vi.fn(async (sessionId: string, list: UnifiedMessage[]) => {
    messages.set(sessionId, list);
    if (opts?.realDiskPersistence) {
      writeFileSync(join(msgDir, `${sessionId}.json`), JSON.stringify(list), 'utf8');
    }
  });
  const dropUsageRowCacheEntry = vi.fn();
  const removeSeedFile = vi.fn((sessionId: string) => {
    if (opts?.realDiskPersistence) {
      rmSync(join(seedDir, `${sessionId}.txt`), { force: true });
    }
  });
  const persistMetasOrThrow = vi.fn(async () => {
    if (opts?.realDiskPersistence) {
      writeFileSync(
        sessionsJsonPath,
        JSON.stringify([...sessions.values()].map((s) => s.meta)),
        'utf8',
      );
    }
  });
  const markPlanImplemented = vi.fn(async (sessionId: string, messageId: string) => {
    const list = messages.get(sessionId) ?? [];
    const hit = list.find((m) => m.kind === 'text' && m.id === messageId);
    if (!hit || hit.kind !== 'text') return false;
    hit.planImplemented = true;
    return true;
  });
  const promptMock = vi.fn(async (): Promise<PromptDeliveryResult> => ({ delivered: true }));
  const notifyMetasChanged = vi.fn();

  const closeResetHost: SessionCloseResetHost = {
    sessions,
    turnInvariants: { reset: vi.fn(), evaluateSilentFinalize: vi.fn() },
    inFlightTurn: new InFlightTurnTracker(),
    turnOpen: new Set(),
    turnFresh: new Set(),
    liveSnippets: new Map(),
    turnClock: { forgetSession: vi.fn(), clearAll: vi.fn() },
    turnError: new Map(),
    userStopPending: new Set(),
    turnText: new Map(),
    foldPrevPlanMode: new Map() as SessionStateBags['foldPrevPlanMode'],
    deferredCompletion: new Set(),
    deferredRealizeTimers: new Map() as SessionStateBags['deferredRealizeTimers'],
    pendingGoalDoneMsg: new Map(),
    bgNoticeBuf: new Map() as SessionStateBags['bgNoticeBuf'],
    eventRouter: { forgetRuntimeFold: vi.fn(), forgetSession: vi.fn(), clearAll: vi.fn() },
    discardOpenPendingTurn: (sid) => tracker.discardOpenPendingTurn(sid),
  };

  const close = vi.fn(async (sessionId: string) => {
    const live = sessions.get(sessionId);
    if (live) live.meta.status = 'closed';
    resetSessionCloseState(closeResetHost, sessionId, live?.meta.engine);
  });

  // 设置端口独立命名：用例需要注入「持久化抛错」时直接替换 settingsPort.set，
  // 而非穿透 coordinator 的私有 host（engine-compatibility-guard 禁私有访问）。
  const settingsPort = {
    get: () => settings,
    set: (patch: Partial<AppSettings>) => {
      settings = { ...settings, ...patch };
      return settings;
    },
  };

  const host: WorktreeHost = {
    sessions,
    settings: settingsPort,
    messageStore: { stamp: vi.fn(() => undefined) },
    changes: tracker,
    dispatchingCount,
    worktreeOpsBusy,
    closingSessions,
    undoingSessions,
    compactingSessions,
    isCancelling: () => false,
    rehomeTrimCache,
    require: (sid) => {
      const s = sessions.get(sid);
      if (!s) throw new Error(`missing session ${sid}`);
      return s;
    },
    policyOf: (meta) => sessionPolicyFor(meta),
    getMessages: (sid) => messages.get(sid) ?? [],
    currentModelFor: (sid) => sessions.get(sid)?.meta.modelId ?? 'kimi-k2',
    isSessionBusy: (sid) => {
      const st = sessions.get(sid)?.meta.status;
      return st === 'running' || st === 'starting' || (dispatchingCount.get(sid) ?? 0) > 0;
    },
    dispatchingBegin: (sid) => {
      dispatchingCount.set(sid, (dispatchingCount.get(sid) ?? 0) + 1);
    },
    dispatchingEnd: (sid) => {
      const next = (dispatchingCount.get(sid) ?? 0) - 1;
      if (next <= 0) dispatchingCount.delete(sid);
      else dispatchingCount.set(sid, next);
    },
    pinEngineSessionCwd: vi.fn(),
    retireAdapter: vi.fn(() => undefined),
    bumpAdapterEpoch: vi.fn((s) => ++s.adapterEpoch),
    cancelTurnRetry: vi.fn(),
    prepareCwdRehome: vi.fn(async () => undefined),
    trackStarting: async (_s, p) => p,
    rehomeRuntime: vi.fn(async () => undefined),
    replaySeedBudgetFor: async () => 40_000,
    forward: (sid, event) => forwarded.push({ sessionId: sid, event }),
    persistMetas: vi.fn(),
    appendSystemNote: async (sid, note) => {
      const list = messages.get(sid) ?? [];
      list.push(note);
      messages.set(sid, list);
    },
    userDataDir,
    trust: {
      isTrusted: async () => ({ trusted: true, source: 'store' as const }),
      confirm: async () => ({ propagated: false }),
    },
    worktree: worktreeService,
    branchOut: {
      nextId: () => `child-${++seq}`,
      saveMessages,
      deleteMessages,
      dropUsageRowCacheEntry,
      removeSeedFile,
      persistMetasOrThrow,
      usageSnapshotFor: () => undefined,
      forkWindowFor: async () => 128_000,
      supportsRuntimeFork: () => false,
      ensureRuntime: async () => undefined,
      resolveInheritedAntigravitySlot: (m) => ({ slot: m.antigravityAccountSlot, changed: false }),
      inheritedBranchTitle: (m) => m.title,
      resolveModelContextWindow: async () => 128_000,
      notifyMetasChanged,
      prompt: promptMock,
      markPlanImplemented,
      close,
    },
    notify: vi.fn(),
    mapRootToWorktree,
    mapWorkspaceToWorktreeStrict,
    mapWorktreeToRoot,
    sharesWorktree,
    uniqueWorktreeEntries,
    isWorktreeError: (err): err is WorktreeError => err instanceof WorktreeError,
    createWorktreeError: (code, msg, residues) => new WorktreeError(code, msg, residues),
  };

  const coordinator = new SessionWorktreeCoordinator(host);

  class SessionPort implements WorktreeSessionsPort {
    constructor(private readonly coord: SessionWorktreeCoordinator) {}
    list() {
      return [...sessions.values()].map((s) => s.meta);
    }
    notifyMetasChanged() {
      notifyMetasChanged();
    }
    worktreeDeletePrecheck(sessionId: string) {
      return this.coord.worktreeDeletePrecheck(sessionId);
    }
    worktreeCurrentBranch(sessionId: string) {
      return this.coord.worktreeCurrentBranch(sessionId);
    }
    worktreeMergePrecheck(sessionId: string) {
      return this.coord.worktreeMergePrecheck(sessionId);
    }
    worktreeMergeApply(req: Parameters<WorktreeSessionsPort['worktreeMergeApply']>[0]) {
      return this.coord.worktreeMergeApply(req);
    }
    worktreeMergeAbort(sessionId: string) {
      return this.coord.worktreeMergeAbort(sessionId);
    }
    worktreeMergeFinalize(req: Parameters<WorktreeSessionsPort['worktreeMergeFinalize']>[0]) {
      return this.coord.worktreeMergeFinalize(req);
    }
    worktreePendingSummary() {
      return this.coord.worktreePendingSummary();
    }
    worktreeQuickCommit(req: Parameters<WorktreeSessionsPort['worktreeQuickCommit']>[0]) {
      return this.coord.worktreeQuickCommit(req);
    }
    worktreeMigrate(req: Parameters<WorktreeSessionsPort['worktreeMigrate']>[0]) {
      return this.coord.worktreeMigrate(req);
    }
    worktreeIsolatePrecheck(req: Parameters<NonNullable<WorktreeSessionsPort['worktreeIsolatePrecheck']>>[0]) {
      return this.coord.worktreeIsolatePrecheck(req);
    }
    worktreeBranchToWorktree(req: Parameters<NonNullable<WorktreeSessionsPort['worktreeBranchToWorktree']>>[0]) {
      return this.coord.worktreeBranchToWorktree(req);
    }
    worktreeImplementPlanInWorktree(
      req: Parameters<NonNullable<WorktreeSessionsPort['worktreeImplementPlanInWorktree']>>[0],
    ) {
      return this.coord.worktreeImplementPlanInWorktree(req);
    }
    async worktreeManageList() {
      return { checkouts: [], branches: [] };
    }
    async worktreeManageRemoveCheckout() {
      return { branch: 'main', branchKept: false };
    }
    async worktreeManageDeleteBranch() {}
  }

  const app = new WorktreeAppService({
    sessions: new SessionPort(coordinator),
    settings: { get: () => settings },
    dispatchPrompt: vi.fn(),
  });

  return {
    tracker,
    sessions,
    messages,
    worktreeOpsBusy,
    dispatchingCount,
    forwarded,
    saveMessages,
    deleteMessages,
    dropUsageRowCacheEntry,
    removeSeedFile,
    persistMetasOrThrow,
    sessionsJsonPath,
    seedDir,
    msgDir,
    setSettings: (next: AppSettings) => {
      settings = next;
    },
    settingsPort,
    markPlanImplemented,
    promptMock,
    notifyMetasChanged,
    close,
    coordinator,
    app,
  };
}

let testRepo = '';
let testRepoB = '';

beforeAll(() => {
  testRepo = makeRepo();
  testRepoB = makeRepo();
});

afterAll(() => {
  rmSync(testRepo, { recursive: true, force: true });
  rmSync(testRepoB, { recursive: true, force: true });
  rmSync(userDataDir, { recursive: true, force: true });
});

describe('SessionWorktreeCoordinator + WorktreeAppService + ChangeTracker real-instance integration', () => {
  it('preserves this across App -> Coordinator -> ChangeTracker/WorktreeService and runs branchToWorktree inside runWorktreeOp (P0-1, P0-2)', async () => {
    const h = makeHarness();
    h.sessions.set('s-clean', {
      meta: makeMeta({ id: 's-clean', cwd: testRepo, status: 'idle' }),
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 1,
      bgAlive: 0,
      bgPending: 0,
    });
    h.messages.set('s-clean', [{ kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 }]);

    const pre = await h.app.isolatePrecheck({ sessionId: 's-clean' });
    expect(pre).toMatchObject({
      eligible: true,
      changedCount: 0,
      baseBranches: ['main'],
      sourceDirtyCount: 0,
    });

    const branched = await h.app.branchToWorktree({ sessionId: 's-clean', branchName: 'feat/real-instance' });
    expect(branched.meta.parentId).toBe('s-clean');
    expect(branched.meta.worktree?.branch).toBe('feat/real-instance');
    expect(existsSync(branched.meta.cwd)).toBe(true);
    expect(h.worktreeOpsBusy.size).toBe(0);
    expect(h.dispatchingCount.size).toBe(0);

    await worktreeService.cleanup(branched.meta.worktree!);
  }, 60000);

  it('branches a clean two-repo workspace into two checkouts and rejects a dirty second root (real git)', async () => {
    const h = makeHarness();
    const sid = 's-multi-repo-clean';
    const roots = [testRepo, testRepoB];
    h.sessions.set(sid, {
      meta: makeMeta({ id: sid, cwd: testRepo, workspaceRoots: roots, workspaceId: 'ws-multi', status: 'idle' }),
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 1,
      bgAlive: 0,
      bgPending: 0,
    });
    h.messages.set(sid, [{ kind: 'user', id: 'u-multi', turnId: 1, text: 'continue in isolation', createdAt: 1 }]);

    const dirtyPath = join(testRepoB, 'wip.txt');
    writeFileSync(dirtyPath, 'do not carry\n');
    const dirtyPre = await h.app.isolatePrecheck({ sessionId: sid });
    expect(dirtyPre).toMatchObject({ eligible: false, reason: 'multi-root-unverifiable', sourceDirtyCount: 1 });
    rmSync(dirtyPath);

    const pre = await h.app.isolatePrecheck({ sessionId: sid });
    expect(pre).toMatchObject({ eligible: true, changedCount: 0, sourceDirtyCount: 0 });
    expect(pre.baseBranches).toEqual(['main', 'main']);

    const branched = await h.app.branchToWorktree({ sessionId: sid, branchName: 'feat/multi-repo-clean' });
    expect(branched.meta.parentId).toBe(sid);
    expect(branched.meta.workspaceId).toBe('ws-multi');
    expect(branched.meta.worktree?.entries).toHaveLength(2);
    expect(branched.meta.workspaceRoots).toHaveLength(2);
    expect(branched.meta.cwd).toBe(branched.meta.workspaceRoots?.[0]);
    expect(branched.meta.workspaceRoots?.[0]).not.toBe(testRepo);
    expect(branched.meta.workspaceRoots?.[1]).not.toBe(testRepoB);
    expect(branched.meta.workspaceRoots?.[0]).not.toBe(branched.meta.workspaceRoots?.[1]);
    for (const root of branched.meta.workspaceRoots ?? []) {
      expect(existsSync(join(root, 'README.md'))).toBe(true);
    }
    expect(branched.meta.contextSeed).toContain(testRepo);
    expect(branched.meta.contextSeed).toContain(testRepoB);
    expect(branched.meta.contextSeed).toContain(branched.meta.workspaceRoots?.[1]);
    expect(h.sessions.get(sid)?.meta.cwd).toBe(testRepo);
    expect(h.sessions.get(sid)?.meta.workspaceRoots).toEqual(roots);
    expect(h.sessions.get(sid)?.meta.worktree).toBeUndefined();

    await worktreeService.cleanup(branched.meta.worktree!);
  }, 60000);

  it('maps same-repository workspace folders onto one shared checkout with relCwd preserved (real git)', async () => {
    const h = makeHarness();
    const sid = 's-multi-same-repo';
    const subdir = join(testRepo, 'packages/app');
    mkdirSync(subdir, { recursive: true });
    writeFileSync(join(subdir, 'index.ts'), 'export const app = true;\n');
    git(testRepo, ['add', 'packages/app/index.ts']);
    git(testRepo, ['commit', '-m', 'add app subdirectory']);
    const roots = [testRepo, subdir];
    h.sessions.set(sid, {
      meta: makeMeta({ id: sid, cwd: testRepo, workspaceRoots: roots, status: 'idle' }),
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 1,
      bgAlive: 0,
      bgPending: 0,
    });

    expect((await h.app.isolatePrecheck({ sessionId: sid })).eligible).toBe(true);
    const branched = await h.app.branchToWorktree({ sessionId: sid, branchName: 'feat/multi-same-repo' });
    const entries = branched.meta.worktree?.entries ?? [];
    expect(entries).toHaveLength(2);
    expect(entries[0]?.path).toBe(entries[1]?.path);
    expect(entries[1]?.relCwd).toBe('packages/app');
    expect(branched.meta.workspaceRoots).toEqual([entries[0]!.path, join(entries[0]!.path, 'packages/app')]);
    expect(existsSync(join(branched.meta.workspaceRoots![1]!, 'index.ts'))).toBe(true);

    await worktreeService.cleanup(branched.meta.worktree!);
  }, 60000);

  it('allows read-only Plan awaiting turn, rejects concurrent op under single runWorktreeOp lock, forwards status closed, and cleans pending turn (P0-3, P0-4, P1-1, P1-5, P1-6)', async () => {
    const h = makeHarness();
    const sid = 's-plan-real';
    h.sessions.set(sid, {
      meta: makeMeta({ id: sid, cwd: testRepo, status: 'awaiting', planMode: true }),
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 1,
      bgAlive: 0,
      bgPending: 0,
    });
    h.messages.set(sid, [
      { kind: 'user', id: 'u1', turnId: 1, text: '出一版重构方案', createdAt: 1 },
      {
        kind: 'text',
        id: 'plan-doc-1',
        turnId: 1,
        text: '# Plan',
        streaming: false,
        planDoc: true,
        planExitRequestId: 'exit-req-1',
        createdAt: 2,
      },
      {
        kind: 'permission',
        id: 'perm-1',
        turnId: 1,
        requestId: 'plan-req-1',
        title: 'Plan Review',
        planReview: true,
        options: [],
        createdAt: 3,
      },
    ]);

    // 真实在途回合 + 纯读工具终态：不得被 inFlightScan 误拒
    await h.tracker.onTurnStart(sid, testRepo);
    h.tracker.noteToolTerminal(sid, 'read-1', 'completed');

    const prePlan = await h.app.isolatePrecheck({
      sessionId: sid,
      forPlan: true,
      planRequestId: 'plan-req-1',
    });
    expect(prePlan.eligible).toBe(true);

    // 非 Plan 预检在途回合仍必须拒 busy
    const preNonPlan = await h.app.isolatePrecheck({ sessionId: sid });
    expect(preNonPlan.reason).toBe('busy');

    let releasePrompt!: () => void;
    h.promptMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releasePrompt = () => resolve({ delivered: true });
        }),
    );

    const pendingImpl = h.app.implementPlanInWorktree({
      sessionId: sid,
      planRequestId: 'plan-req-1',
    });

    await vi.waitFor(() => expect(h.promptMock).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    // P0-4：冷启/dispatch 窗口仍持有单锁
    expect(h.worktreeOpsBusy.has(sid)).toBe(true);
    expect(h.dispatchingCount.get(sid)).toBe(1);
    await expect(h.app.branchToWorktree({ sessionId: sid })).rejects.toThrow(/正在派生隔离工作区/);

    releasePrompt();
    const result = await pendingImpl;
    expect(result.stage).toBe('dispatched');
    expect(h.promptMock).toHaveBeenCalledWith(
      result.meta.id,
      expect.stringContaining('计划'),
      undefined,
      undefined,
      expect.any(String),
      undefined,
      undefined,
      'dispatch',
    );
    expect(h.markPlanImplemented).toHaveBeenCalledWith(sid, 'plan-doc-1');
    expect(h.markPlanImplemented).toHaveBeenCalledWith(result.meta.id, 'plan-doc-1');
    expect(h.forwarded).toEqual([
      { sessionId: sid, event: { type: 'permission.resolved', requestId: 'plan-req-1' } },
      { sessionId: sid, event: { type: 'permission.resolved', requestId: 'exit-req-1' } },
      { sessionId: sid, event: { type: 'session.status', status: 'closed' } },
    ]);
    expect(h.close).toHaveBeenCalledWith(sid);
    // P0-3：close(src) 清理了孤儿在途回合但保留已落盘基线
    const afterCloseCheck = await h.tracker.inspectForIsolate(sid, testRepo);
    expect(afterCloseCheck.openTurnPending).toBe(false);
    expect(afterCloseCheck.hasBaseline).toBe(true);

    await worktreeService.cleanup(result.meta.worktree!);
  }, 60000);

  it('fails closed when open plan turn runs writable shell tool and deletes messages on branch rollback (P0-3, P1-4)', async () => {
    const h = makeHarness();
    const sid = 's-plan-shell';
    h.sessions.set(sid, {
      meta: makeMeta({ id: sid, cwd: testRepo, status: 'awaiting', planMode: true }),
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 1,
      bgAlive: 0,
      bgPending: 0,
    });
    h.messages.set(sid, [
      {
        kind: 'permission',
        id: 'perm-1',
        turnId: 1,
        requestId: 'plan-req-2',
        title: 'Plan Review',
        planReview: true,
        options: [],
        createdAt: 1,
      },
    ]);

    await h.tracker.onTurnStart(sid, testRepo);
    h.tracker.noteFileCapable(sid, 'sh-1', 'in_progress', 'shell');
    const badPre = await h.app.isolatePrecheck({
      sessionId: sid,
      forPlan: true,
      planRequestId: 'plan-req-2',
    });
    expect(badPre.reason).toBe('busy');

    // 回滚验证（P1-4）：saveMessages 抛出时清掉 worktree 与持久化消息
    h.sessions.set('s-rollback', {
      meta: makeMeta({ id: 's-rollback', cwd: testRepo, status: 'idle' }),
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 1,
      bgAlive: 0,
      bgPending: 0,
    });
    h.saveMessages.mockRejectedValueOnce(new Error('sqlite write failed'));
    await expect(h.app.branchToWorktree({ sessionId: 's-rollback', branchName: 'feat/rollback-real' })).rejects.toThrow(
      'sqlite write failed',
    );
    expect(h.deleteMessages).toHaveBeenCalledWith(expect.stringMatching(/^child-/));
  }, 60000);

  it('fails closed in worktreeIsolatePrecheck when dirty open turn is discarded via resetSessionCloseState (P0-2)', async () => {
    const h = makeHarness();
    const sid = 's-dirty-close-real';
    h.sessions.set(sid, {
      meta: makeMeta({ id: sid, cwd: testRepo, status: 'running' }),
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 1,
      bgAlive: 0,
      bgPending: 0,
    });
    h.messages.set(sid, [{ kind: 'user', id: 'u1', turnId: 1, text: 'run shell', createdAt: 1 }]);

    await h.tracker.onTurnStart(sid, testRepo);
    h.tracker.noteFileCapable(sid, 'sh-dirty', 'in_progress', 'shell');
    await h.close(sid);

    const pre = await h.app.isolatePrecheck({ sessionId: sid });
    expect(pre.eligible).toBe(false);
    expect(pre.reason).toBe('shadow-unavailable');
    expect((await h.tracker.inspectForIsolate(sid, testRepo)).unverifiedClosedTurn).toBe(true);
  }, 60000);

  it('allows branching into worktree once all session file changes are committed to HEAD (real git + real ChangeTracker)', async () => {
    const h = makeHarness();
    const sid = 's-committed-branch';
    h.sessions.set(sid, {
      meta: makeMeta({ id: sid, cwd: testRepo, status: 'idle' }),
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 1,
      bgAlive: 0,
      bgPending: 0,
    });
    h.messages.set(sid, [{ kind: 'user', id: 'u1', turnId: 1, text: 'implement feat', createdAt: 1 }]);

    // 1. 回合内编辑 2 个文件并落账
    await h.tracker.onTurnStart(sid, testRepo);
    const featFile = join(testRepo, 'feat.ts');
    const helperFile = join(testRepo, 'helper.ts');
    writeFileSync(featFile, 'export const feat = 1;\n');
    writeFileSync(helperFile, 'export const helper = 2;\n');
    h.tracker.noteEdit(sid, featFile, testRepo, { toolCallId: 'edit-1' });
    h.tracker.noteEdit(sid, helperFile, testRepo, { toolCallId: 'edit-2' });
    await h.tracker.scanTurnEnd(sid, testRepo);

    // 2. 未提交前预检拒绝 has-changes (2)
    const beforeCommit = await h.app.isolatePrecheck({ sessionId: sid });
    expect(beforeCommit.eligible).toBe(false);
    expect(beforeCommit.reason).toBe('has-changes');
    expect(beforeCommit.changedCount).toBe(2);

    // 3. 只提交 1 个文件 → 仍拒绝 has-changes (1)
    git(testRepo, ['add', 'feat.ts']);
    git(testRepo, ['commit', '-m', 'commit feat']);
    const afterPartial = await h.app.isolatePrecheck({ sessionId: sid });
    expect(afterPartial.eligible).toBe(false);
    expect(afterPartial.reason).toBe('has-changes');
    expect(afterPartial.changedCount).toBe(1);

    // 4. 另一个文件仅 git add 未 commit → 仍拒绝 has-changes (1)
    git(testRepo, ['add', 'helper.ts']);
    const afterStaged = await h.app.isolatePrecheck({ sessionId: sid });
    expect(afterStaged.eligible).toBe(false);
    expect(afterStaged.reason).toBe('has-changes');
    expect(afterStaged.changedCount).toBe(1);

    // 5. 全部 commit，并在源目录留一个无关未提交文件 → 允许转入 worktree 且正确报告 sourceDirtyCount=1
    git(testRepo, ['commit', '-m', 'commit helper']);
    writeFileSync(join(testRepo, 'unrelated-wip.txt'), 'keep in source\n');
    const afterAllCommitted = await h.app.isolatePrecheck({ sessionId: sid });
    expect(afterAllCommitted.eligible).toBe(true);
    expect(afterAllCommitted.changedCount).toBe(0);
    expect(afterAllCommitted.sourceDirtyCount).toBe(1);

    // 6. 真实派生 worktree，验证新隔离目录包含已提交的两个文件且不含无关未提交文件
    const branched = await h.app.branchToWorktree({ sessionId: sid, branchName: 'feat/from-committed' });
    const wtPath = branched.meta.worktree!.entries[0]!.path;
    expect(existsSync(join(wtPath, 'feat.ts'))).toBe(true);
    expect(existsSync(join(wtPath, 'helper.ts'))).toBe(true);
    expect(existsSync(join(wtPath, 'unrelated-wip.txt'))).toBe(false);

    // 7. 同会话切入 Plan 模式（只读 Explore 挂起审批）后，已提交的旧变更同样允许「在 Worktree 中实施」
    h.sessions.get(sid)!.meta.status = 'awaiting';
    h.sessions.get(sid)!.meta.planMode = true;
    h.messages.set(sid, [
      ...h.messages.get(sid)!,
      { kind: 'text', id: 'plan-after-commit', turnId: 2, text: '# Next Plan', streaming: false, createdAt: 2, planDoc: true },
      {
        kind: 'permission',
        id: 'perm-after-commit',
        turnId: 2,
        requestId: 'req-after-commit',
        title: 'ExitPlanMode',
        body: '# Next Plan',
        planReview: true,
        options: [],
        createdAt: 3,
      },
    ]);
    await h.tracker.onTurnStart(sid, testRepo);
    h.tracker.noteToolTerminal(sid, 'explore-read', 'completed');
    const planPre = await h.app.isolatePrecheck({
      sessionId: sid,
      forPlan: true,
      planRequestId: 'req-after-commit',
    });
    expect(planPre.eligible).toBe(true);
    expect(planPre.changedCount).toBe(0);

    await worktreeService.cleanup(branched.meta.worktree!);
    rmSync(join(testRepo, 'unrelated-wip.txt'), { force: true });
  }, 60000);

  it('allows isolation and Plan-in-Worktree when session writes plan files outside cwd (completed & open Plan awaiting turns)', async () => {
    const h = makeHarness();
    const sid = 's-outside-plan-e2e';
    const extBrain = mkdtempSync(join(tmpdir(), 'cs-ext-brain-'));
    const extPlan1 = join(extBrain, 'initial-plan.md');
    const extPlan2 = join(extBrain, 'revised-plan.md');
    try {
      h.sessions.set(sid, {
        meta: makeMeta({ id: sid, cwd: testRepo, status: 'idle' }),
        adapter: undefined,
        adapterEpoch: 0,
        adapterLastUsedAt: 1,
        bgAlive: 0,
        bgPending: 0,
      });
      h.messages.set(sid, [{ kind: 'user', id: 'u1', turnId: 1, text: '先写一份外部计划', createdAt: 1 }]);

      // 1. 已闭合回合写了 cwd 外计划文件 → 进变更清单（tracked:false 且不带 gitState:'ignored'），但允许派生 worktree
      await h.tracker.onTurnStart(sid, testRepo);
      h.tracker.noteEdit(sid, extPlan1, testRepo, { toolCallId: 'e-ext-1', status: 'in_progress' });
      writeFileSync(extPlan1, '# Plan v1\n');
      h.tracker.noteEdit(sid, extPlan1, testRepo, { toolCallId: 'e-ext-1', status: 'completed' });
      await h.tracker.scanTurnEnd(sid, testRepo);

      const list = await h.tracker.list(sid, testRepo);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ path: extPlan1, tracked: false });
      expect(list[0]?.gitState).toBeUndefined();

      const preIdle = await h.app.isolatePrecheck({ sessionId: sid });
      expect(preIdle.eligible).toBe(true);
      expect(preIdle.changedCount).toBe(0);
      expect(preIdle.externalChangedCount).toBe(1);

      // 2. Plan 审批挂起态在途回合继续改另一个 cwd 外计划文件 → 同样允许「在 Worktree 中实施」
      h.sessions.get(sid)!.meta.status = 'awaiting';
      h.sessions.get(sid)!.meta.planMode = true;
      h.messages.set(sid, [
        ...h.messages.get(sid)!,
        { kind: 'text', id: 'plan-ext-doc', turnId: 2, text: '# Plan v2', streaming: false, createdAt: 2, planDoc: true },
        {
          kind: 'permission',
          id: 'perm-ext-plan',
          turnId: 2,
          requestId: 'req-ext-plan',
          title: 'ExitPlanMode',
          body: '# Plan v2',
          planReview: true,
          options: [],
          createdAt: 3,
        },
      ]);
      await h.tracker.onTurnStart(sid, testRepo);
      h.tracker.noteEdit(sid, extPlan2, testRepo, { toolCallId: 'e-ext-2', status: 'in_progress' });
      writeFileSync(extPlan2, '# Plan v2\n');
      h.tracker.noteEdit(sid, extPlan2, testRepo, { toolCallId: 'e-ext-2', status: 'completed' });
      h.tracker.noteToolTerminal(sid, 'e-ext-2', 'completed');

      const prePlan = await h.app.isolatePrecheck({
        sessionId: sid,
        forPlan: true,
        planRequestId: 'req-ext-plan',
      });
      expect(prePlan.eligible).toBe(true);
      expect(prePlan.changedCount).toBe(0);
      expect(prePlan.externalChangedCount).toBe(2);

      // 关闭在途后从普通分支路径派生隔离 worktree 并清理
      h.tracker.discardOpenPendingTurn(sid);
      h.sessions.get(sid)!.meta.status = 'idle';
      h.sessions.get(sid)!.meta.planMode = false;
      const branched = await h.app.branchToWorktree({ sessionId: sid, branchName: 'feat/outside-plan-ok' });
      expect(existsSync(branched.meta.cwd)).toBe(true);
      await worktreeService.cleanup(branched.meta.worktree!);
    } finally {
      rmSync(extBrain, { recursive: true, force: true });
    }
  }, 60000);

  it('rolls back sessions.json, context-seed, messages, and checkout on persistMetasOrThrow failure (real disk)', async () => {
    const h = makeHarness({ realDiskPersistence: true });
    const sid = 's-disk-rollback';
    h.sessions.set(sid, {
      meta: makeMeta({ id: sid, cwd: testRepo, status: 'idle' }),
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 1,
      bgAlive: 0,
      bgPending: 0,
    });
    h.messages.set(sid, [{ kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 }]);
    writeFileSync(h.sessionsJsonPath, JSON.stringify([h.sessions.get(sid)!.meta]), 'utf8');
    writeFileSync(join(h.seedDir, 'child-1.txt'), 'orphan-seed', 'utf8');

    const cleanupSpy = vi.spyOn(worktreeService, 'cleanupWithReport');
    h.persistMetasOrThrow.mockRejectedValueOnce(new Error('ENOSPC: sessions.json write failed'));

    await expect(h.app.branchToWorktree({ sessionId: sid, branchName: 'feat/disk-rollback' })).rejects.toThrow(
      /ENOSPC/,
    );

    expect(existsSync(join(h.msgDir, 'child-1.json'))).toBe(false);
    expect(existsSync(join(h.seedDir, 'child-1.txt'))).toBe(false);
    expect(h.dropUsageRowCacheEntry).toHaveBeenCalledWith('child-1');
    expect(h.sessions.has('child-1')).toBe(false);
    const persisted = JSON.parse(readFileSync(h.sessionsJsonPath, 'utf8')) as SessionMeta[];
    expect(persisted.map((m) => m.id)).toEqual([sid]);
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    cleanupSpy.mockRestore();
  }, 60000);

  it('blocks multi-root isolation after activeCwd switch when prior root had recorded changes', async () => {
    const h = makeHarness();
    const sid = 's-mr-active-switch';
    const roots = [testRepo, testRepoB];
    h.sessions.set(sid, {
      meta: makeMeta({ id: sid, cwd: testRepo, workspaceRoots: roots, status: 'idle' }),
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 1,
      bgAlive: 0,
      bgPending: 0,
    });
    h.messages.set(sid, [{ kind: 'user', id: 'u1', turnId: 1, text: 'edit repo A', createdAt: 1 }]);

    await h.tracker.onTurnStart(sid, testRepo);
    const edited = join(testRepo, 'mr-prior.ts');
    writeFileSync(edited, 'export const mrPrior = 1;\n');
    h.tracker.noteEdit(sid, edited, testRepo, { toolCallId: 'mr-1' });
    await h.tracker.scanTurnEnd(sid, testRepo);
    git(testRepo, ['add', 'mr-prior.ts']);
    git(testRepo, ['commit', '-m', 'commit mr-prior']);

    await h.coordinator.sessionWorkspaceUpdate({ sessionId: sid, activeCwd: testRepoB });

    const pre = await h.app.isolatePrecheck({ sessionId: sid });
    expect(pre).toMatchObject({
      eligible: false,
      reason: 'multi-root-unverifiable',
      multiRootBlockKind: 'session-changed',
    });
  }, 60000);

  it('uses real settings.workspaces fallback when workspaceRoots is undefined and rejects mid-branch drift with WORKTREE_WORKSPACE_CHANGED', async () => {
    const h = makeHarness();
    const sid = 's-ws-fallback-drift';
    h.setSettings(
      makeTestAppSettings({
        workspaces: [{ id: 'ws-live', name: 'LiveWS', folders: [testRepo, testRepoB], createdAt: 1 }],
        engineDefaults: {},
      }),
    );
    h.sessions.set(sid, {
      meta: makeMeta({
        id: sid,
        cwd: testRepo,
        workspaceId: 'ws-live',
        workspaceRoots: undefined,
        status: 'idle',
      }),
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 1,
      bgAlive: 0,
      bgPending: 0,
    });
    h.messages.set(sid, [{ kind: 'user', id: 'u1', turnId: 1, text: 'fallback ws', createdAt: 1 }]);

    const origCreate = worktreeService.create.bind(worktreeService);
    const createSpy = vi.spyOn(worktreeService, 'create').mockImplementationOnce(async (...args) => {
      const created = await origCreate(...args);
      // 模拟创建期间设置里的 workspace.folders 被并发修改
      h.setSettings(
        makeTestAppSettings({
          workspaces: [{ id: 'ws-live', name: 'LiveWS', folders: [testRepo], createdAt: 1 }],
          engineDefaults: {},
        }),
      );
      return created;
    });
    try {
      await expect(h.app.branchToWorktree({ sessionId: sid, branchName: 'feat/ws-drift' })).rejects.toThrow(
        /WORKTREE_WORKSPACE_CHANGED/,
      );
      expect(h.sessions.has('child-1')).toBe(false);
    } finally {
      createSpy.mockRestore();
    }
  }, 60000);

  it('supports canonical same-repo sibling subdirectories (pkgA, pkgB) end-to-end', async () => {
    const h = makeHarness();
    const sid = 's-canonical-siblings';
    const pkgA = join(testRepo, 'packages', 'sibling-a');
    const pkgB = join(testRepo, 'packages', 'sibling-b');
    mkdirSync(pkgA, { recursive: true });
    mkdirSync(pkgB, { recursive: true });
    writeFileSync(join(pkgA, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(pkgB, 'b.ts'), 'export const b = 2;\n');
    git(testRepo, ['add', 'packages/sibling-a/a.ts', 'packages/sibling-b/b.ts']);
    git(testRepo, ['commit', '-m', 'add sibling folders']);

    const roots = canonicalWorkspaceFolders([pkgA, pkgB]);
    h.sessions.set(sid, {
      meta: makeMeta({ id: sid, cwd: roots[0]!, workspaceRoots: roots, status: 'idle' }),
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 1,
      bgAlive: 0,
      bgPending: 0,
    });

    const pre = await h.app.isolatePrecheck({ sessionId: sid });
    expect(pre.eligible).toBe(true);
    expect(pre.rootCount).toBe(2);

    const branched = await h.app.branchToWorktree({ sessionId: sid, branchName: 'feat/canonical-siblings' });
    const entries = branched.meta.worktree?.entries ?? [];
    expect(entries).toHaveLength(2);
    expect(entries[0]!.path).toBe(entries[1]!.path);
    expect(branched.meta.workspaceRoots).toEqual([
      join(entries[0]!.path, 'packages', 'sibling-a'),
      join(entries[0]!.path, 'packages', 'sibling-b'),
    ]);
    await worktreeService.cleanup(branched.meta.worktree!);
  }, 60000);

  it('worktreeMigrate 拒绝失活的自定义 ACP profile（建检出前中止），且 sessionWorkspaceUpdate 歧义早退零副作用', async () => {
    const h = makeHarness();
    const sid = 's-acp-inactive';
    h.sessions.set(sid, {
      meta: makeMeta({ id: sid, engine: 'acp', customAcpEngineId: 'disabled-prof', cwd: testRepo, status: 'idle' }),
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 1,
      bgAlive: 0,
      bgPending: 0,
    });
    const stateSpy = vi.spyOn(customAcpProfileStore, 'getTargetState').mockReturnValue('disabled');
    const createSpy = vi.spyOn(worktreeService, 'create');
    try {
      await expect(h.coordinator.worktreeMigrate({ sessionId: sid, carryChanges: false })).rejects.toThrow(/停用|disabled/i);
      expect(createSpy).not.toHaveBeenCalled();

      // 歧义早退测试：两个 Workspace 实体指纹相同，未传 workspaceId 时必须先返回 ambiguous，零建检出、零 entries 突变
      // native 口径：协调器比对成员/工作区时走 `realpathSync.native`，Windows 8.3
      // 短名（CI 的 `RUNNER~1`）只有 native 展开；夹具留短名会让两侧集合永不相交。
      const extraRepoRaw = join(tmpdir(), `cs-ambig-repo-${Date.now()}`);
      mkdirSync(extraRepoRaw, { recursive: true });
      const extraRepo = realpathSync.native(extraRepoRaw);
      const wtRepoRaw = join(tmpdir(), `cs-ambig-wt-${Date.now()}`);
      mkdirSync(wtRepoRaw, { recursive: true });
      const wtRepo = realpathSync.native(wtRepoRaw);
      try {
        h.setSettings(
          makeTestAppSettings({
            workspaces: [
              { id: 'ws-1', name: 'WS1', folders: [testRepo, extraRepo], createdAt: 1 },
              { id: 'ws-2', name: 'WS2', folders: [testRepo, extraRepo], createdAt: 2 },
            ],
            engineDefaults: {},
          }),
        );
        const ambigSid = 's-ambig-wt';
        h.sessions.set(ambigSid, {
          meta: makeMeta({
            id: ambigSid,
            engine: 'acp',
            customAcpEngineId: 'mcode',
            cwd: wtRepo,
            workspaceRoots: [wtRepo],
            worktree: {
              branch: 'cs/ambig',
              entries: [
                {
                  sourceRepo: testRepo,
                  repoRoot: testRepo,
                  branch: 'cs/ambig',
                  path: wtRepo,
                  managed: true,
                  baseCommit: 'abc',
                  baseBranch: 'main',
                },
              ],
            },
          }),
          adapter: undefined,
          adapterEpoch: 0,
          adapterLastUsedAt: 1,
          bgAlive: 0,
          bgPending: 0,
        });
        const res = await h.coordinator.sessionWorkspaceUpdate({
          sessionId: ambigSid,
          members: [wtRepo, extraRepo],
        });
        expect(res.ambiguous?.map((w) => w.id)).toEqual(['ws-1', 'ws-2']);
        expect(createSpy).not.toHaveBeenCalled();
        expect(h.sessions.get(ambigSid)!.meta.worktree!.entries).toHaveLength(1);

        // 后段 settings.set 抛错时，不得污染 entries 且必须清理已建检出
        h.setSettings(makeTestAppSettings({ workspaces: [], engineDefaults: {} }));
        const cleanupSpy = vi.spyOn(worktreeService, 'cleanup').mockResolvedValueOnce(undefined);
        const origSetSettings = h.settingsPort.set;
        h.settingsPort.set = () => {
          throw new Error('settings persist boom');
        };
        const fakeExtRepo = join(tmpdir(), `cs-rollback-wt-${Date.now()}`);
        mkdirSync(fakeExtRepo, { recursive: true });
        createSpy.mockResolvedValueOnce({
          worktree: {
            branch: 'cs/ambig',
            entries: [
              { sourceRepo: extraRepo, repoRoot: extraRepo, branch: 'cs/ambig', path: fakeExtRepo, managed: true, baseCommit: 'def', baseBranch: 'main' },
            ],
          },
          warnings: [],
        });
        try {
          await expect(
            h.coordinator.sessionWorkspaceUpdate({ sessionId: ambigSid, members: [wtRepo, extraRepo] }),
          ).rejects.toThrow('settings persist boom');
          expect(h.sessions.get(ambigSid)!.meta.worktree!.entries).toHaveLength(1);
          expect(cleanupSpy).toHaveBeenCalledTimes(1);
        } finally {
          h.settingsPort.set = origSetSettings;
          cleanupSpy.mockRestore();
          rmSync(fakeExtRepo, { recursive: true, force: true });
        }
      } finally {
        rmSync(extraRepo, { recursive: true, force: true });
        rmSync(wtRepo, { recursive: true, force: true });
      }
    } finally {
      createSpy.mockRestore();
      stateSpy.mockRestore();
    }
  }, 60000);
});
