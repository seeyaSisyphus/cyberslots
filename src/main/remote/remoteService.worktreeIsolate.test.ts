/**
 * 隔离派生 RPC（worktree.isolatePrecheck / worktree.branchToWorktree / worktree.implementPlanInWorktree）handler 测试：
 * 1. 可见性守卫：未知/归档会话统一 4004；
 * 2. precheck 透传 forPlan/planRequestId；
 * 3. branchToWorktree / implementPlanInWorktree 投影 SessionSummary 并补推 session.updated，透传 WORKTREE_BRANCH_EXISTS / WORKTREE_INVALID_BRANCH 错误码；
 * 4. implementPlanInWorktree 正确透传 dispatched / prompt-failed 两段态结果。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => '/tmp/cyberslots-remote-test' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => true },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type {
  WorktreeBranchToWorktreeResult,
  WorktreeImplementPlanResult,
  WorktreeIsolatePrecheck,
} from '@shared/ipc';
import type { RemoteWorktreeBranchResult, RemoteWorktreeImplementPlanResult } from '@shared/remote';
import type { SessionMeta, SessionWorktree } from '@shared/types';
import { parseWorktreeIsolateError } from '@shared/worktreeIsolate';
import type { SettingsStore } from '../config/settings';
import { WorktreeError } from '../worktree/WorktreeService';
import { RemoteService, type RemoteServiceDeps } from './remoteService';
import type { RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

const CHILD_WT: SessionWorktree = {
  branch: 'feat/isolated',
  branchPathStyle: 'custom-slug',
  entries: [
    {
      sourceRepo: '/repo/alpha',
      repoRoot: '/repo/alpha',
      branch: 'feat/isolated',
      path: '/wt/feat-isolated-abcdef',
      managed: true,
      baseCommit: 'deadbeef',
      baseBranch: 'main',
    },
  ],
};

function makeMeta(partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: '任务',
    cwd: '/repo/alpha',
    chatMode: 'work',
    modelId: 'gpt-5',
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

function setupService(
  metas: SessionMeta[],
  overrides?: {
    precheck?: ReturnType<typeof vi.fn>;
    branch?: ReturnType<typeof vi.fn>;
    implementPlan?: ReturnType<typeof vi.fn>;
  },
) {
  const worktreeIsolatePrecheck =
    overrides?.precheck ??
    vi.fn(async (): Promise<WorktreeIsolatePrecheck> => ({
      eligible: true,
      changedCount: 0,
      nonGitFolders: [],
      baseBranches: ['main'],
      sourceDirtyCount: 0,
    }));
  const worktreeBranchToWorktree =
    overrides?.branch ??
    vi.fn(async (): Promise<WorktreeBranchToWorktreeResult> => ({
      meta: makeMeta({ id: 'child-1', parentId: 's1', cwd: '/wt/feat-isolated-abcdef', worktree: CHILD_WT }),
      warnings: [],
    }));
  const worktreeImplementPlanInWorktree =
    overrides?.implementPlan ??
    vi.fn(async (): Promise<WorktreeImplementPlanResult> => ({
      meta: makeMeta({ id: 'child-2', parentId: 's1', cwd: '/wt/cs-plan', worktree: CHILD_WT, status: 'running' }),
      warnings: [],
      stage: 'dispatched',
    }));

  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({
        remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
        language: 'zh',
        workspaces: [],
      }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => metas,
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
      isDispatching: () => false,
      isUndoing: () => false,
      notifyMetasChanged: vi.fn(),
      worktreeDeletePrecheck: vi.fn(),
      worktreeCurrentBranch: vi.fn(),
      worktreeMergePrecheck: vi.fn(),
      worktreeMergeApply: vi.fn(),
      worktreeMergeAbort: vi.fn(),
      worktreeMergeFinalize: vi.fn(),
      worktreePendingSummary: vi.fn(),
      worktreeQuickCommit: vi.fn(),
      worktreeMigrate: vi.fn(),
      worktreeManageList: vi.fn(),
      worktreeManageRemoveCheckout: vi.fn(),
      worktreeManageDeleteBranch: vi.fn(),
      worktreeIsolatePrecheck,
      worktreeBranchToWorktree,
      worktreeImplementPlanInWorktree,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };

  const svc = new RemoteService(deps, () => undefined);
  const pushes: { method: string; params: unknown }[] = [];
  (svc as unknown as { push: (method: string, params: unknown) => void }).push = (method, params) => {
    pushes.push({ method, params });
  };
  return { svc, pushes, worktreeIsolatePrecheck, worktreeBranchToWorktree, worktreeImplementPlanInWorktree };
}

describe('worktree isolate RPC handlers', () => {
  it('enforces remote visibility (4004 for missing or archived session)', async () => {
    const { svc } = setupService([makeMeta({ id: 'arch', archived: true })]);
    await expect(svc.rpc.handle('worktree.isolatePrecheck', { sessionId: 'missing' }, ctx)).rejects.toMatchObject({
      code: 4004,
    });
    await expect(svc.rpc.handle('worktree.branchToWorktree', { sessionId: 'arch' }, ctx)).rejects.toMatchObject({
      code: 4004,
    });
    await expect(
      svc.rpc.handle('worktree.implementPlanInWorktree', { sessionId: 'arch' }, ctx),
    ).rejects.toMatchObject({ code: 4004 });
  });

  it('worktree.isolatePrecheck forwards forPlan and planRequestId', async () => {
    const { svc, worktreeIsolatePrecheck } = setupService([makeMeta({ status: 'awaiting', planMode: true })]);
    const res = (await svc.rpc.handle(
      'worktree.isolatePrecheck',
      { sessionId: 's1', forPlan: true, planRequestId: 'req-9' },
      ctx,
    )) as WorktreeIsolatePrecheck;
    expect(res.eligible).toBe(true);
    expect(worktreeIsolatePrecheck).toHaveBeenCalledWith({
      sessionId: 's1',
      forPlan: true,
      planRequestId: 'req-9',
    });
  });

  it('worktree.branchToWorktree projects SessionSummary, pushes session.updated, and preserves WORKTREE_* errors', async () => {
    const { svc, pushes, worktreeBranchToWorktree } = setupService([makeMeta()]);
    const okRes = (await svc.rpc.handle(
      'worktree.branchToWorktree',
      { sessionId: 's1', branchName: 'feat/isolated' },
      ctx,
    )) as RemoteWorktreeBranchResult;
    expect(worktreeBranchToWorktree).toHaveBeenCalledWith({ sessionId: 's1', branchName: 'feat/isolated' });
    expect(okRes.session.id).toBe('child-1');
    expect(okRes.session.worktreeBranch).toBe('feat/isolated');
    expect(okRes.session.worktreeSource).toBe('/repo/alpha');
    expect(pushes).toEqual([{ method: 'session.updated', params: okRes.session }]);

    const dupSvc = setupService([makeMeta()], {
      branch: vi.fn(async () => {
        throw new WorktreeError('BRANCH_EXISTS', 'feat/isolated');
      }),
    }).svc;
    try {
      await dupSvc.rpc.handle('worktree.branchToWorktree', { sessionId: 's1', branchName: 'feat/isolated' }, ctx);
      throw new Error('expected rejection');
    } catch (err) {
      expect((err as { code?: number }).code).toBe(-32602);
      expect(parseWorktreeIsolateError(err)).toEqual({
        kind: 'branch-exists',
        message: 'WORKTREE_BRANCH_EXISTS: feat/isolated',
        branch: 'feat/isolated',
      });
    }
  });

  it('worktree.implementPlanInWorktree projects SessionSummary, pushes source close + session.invalidate, and preserves prompt-failed stage', async () => {
    const metas = [makeMeta({ status: 'awaiting', planMode: true })];
    const { svc, pushes, worktreeImplementPlanInWorktree } = setupService(metas, {
      implementPlan: vi.fn(async (): Promise<WorktreeImplementPlanResult> => {
        metas[0] = makeMeta({ status: 'closed', planMode: true });
        return {
          meta: makeMeta({ id: 'child-2', parentId: 's1', cwd: '/wt/cs-plan', worktree: CHILD_WT, status: 'running' }),
          warnings: [],
          stage: 'dispatched',
        };
      }),
    });
    const okRes = (await svc.rpc.handle(
      'worktree.implementPlanInWorktree',
      { sessionId: 's1', messageId: 'm1', planRequestId: 'req-1' },
      ctx,
    )) as RemoteWorktreeImplementPlanResult;
    expect(worktreeImplementPlanInWorktree).toHaveBeenCalledWith({
      sessionId: 's1',
      messageId: 'm1',
      planRequestId: 'req-1',
    });
    expect(okRes.stage).toBe('dispatched');
    expect(okRes.session.id).toBe('child-2');
    expect(pushes).toEqual([
      { method: 'session.updated', params: okRes.session },
      { method: 'session.updated', params: expect.objectContaining({ id: 's1', status: 'closed' }) },
      { method: 'session.invalidate', params: { sessionId: 's1', reason: 'plan-implemented' } },
    ]);

    const failSvc = setupService([makeMeta({ status: 'awaiting', planMode: true })], {
      implementPlan: vi.fn(async (): Promise<WorktreeImplementPlanResult> => ({
        meta: makeMeta({ id: 'child-3', parentId: 's1', worktree: CHILD_WT }),
        warnings: [],
        stage: 'prompt-failed',
        promptError: 'dispatch timeout',
      })),
    });
    const failRes = (await failSvc.svc.rpc.handle(
      'worktree.implementPlanInWorktree',
      { sessionId: 's1' },
      ctx,
    )) as RemoteWorktreeImplementPlanResult;
    expect(failRes.stage).toBe('prompt-failed');
    expect(failRes.promptError).toBe('dispatch timeout');
    expect(failRes.session.id).toBe('child-3');
    expect(failSvc.pushes).toEqual([{ method: 'session.updated', params: failRes.session }]);
  });
});
