import { describe, expect, it, vi } from 'vitest';
import { SIDECHAT_GUARD } from '@shared/sidechat';
import type { RaceGroup } from '@shared/race';
import type { AppSettings, CronTask, SessionMeta, UnifiedMessage } from '@shared/types';
import { createDomainEventBus } from './domainEventBus';
import { CronAppService } from './cronApp';
import { RaceControlAppService } from './raceControl';
import { SessionDispatchAppService } from './sessionDispatch';
import { SkillProposalAppService } from './skillProposal';
import { SubagentRoleAppService } from './subagentRole';
import { WorkspaceCatalogAppService } from './workspaceCatalog';
import { WorktreeAppService } from './worktreeApp';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cyberslots-app-test' },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function makeMeta(partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'kimi',
    title: '新会话',
    cwd: '/proj/alpha',
    chatMode: 'work',
    modelId: 'k2',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 100,
    pinned: false,
    capabilities: { goal: true, steer: true, fork: true, compact: true },
    ...partial,
  };
}

function makeSettings(partial: Partial<AppSettings> = {}): AppSettings {
  return {
    language: 'zh',
    skillManager: true,
    folderPickerStart: 'home',
    workspaces: [],
    ...partial,
  } as unknown as AppSettings;
}

describe('SessionDispatchAppService', () => {
  it('sidechat 取消只读护栏后，kimi/opencode/codex 均直接原样下发提问，不再拼接 SIDECHAT_GUARD', async () => {
    const prompt = vi.fn(
      async (
        _id: string,
        _text: string,
        _att?: unknown,
        _mode?: unknown,
        _sel?: unknown,
        _extra?: unknown,
        _opts?: { displayText?: string },
      ) => ({ delivered: true }),
    );
    const onParentUserTurn = vi.fn();
    const metas = [
      makeMeta({ id: 'side-kimi', engine: 'kimi', sidechat: true }),
      makeMeta({ id: 'side-opencode', engine: 'opencode', sidechat: true }),
      makeMeta({ id: 'side-codex', engine: 'codex', sidechat: true }),
    ];
    const svc = new SessionDispatchAppService({
      sessions: {
        list: () => metas,
        prompt,
        steer: vi.fn(async () => true),
        cancelSteer: vi.fn(async () => 'cancelled' as const),
        cancel: vi.fn(async () => ({})),
        cancelSubagents: vi.fn(async () => ({ cancelled: 0, noop: 0, failed: 0 })),
        setGoal: vi.fn(async () => {}),
        controlGoal: vi.fn(async () => {}),
        fork: vi.fn(async () => metas[0]!),
        warmUp: vi.fn(async () => {}),
        rename: vi.fn(),
      },
      settings: { get: () => makeSettings() },
      xagent: { onParentUserTurn },
    });

    await svc.prompt({ sessionId: 'side-kimi', text: '解释这个函数' });
    // 用户回合复位已统一收口到 SessionManager 门禁通过后的 session.userTurnDispatched，SessionDispatchAppService 不在前置准备期误触发
    expect(onParentUserTurn).not.toHaveBeenCalled();
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0]![1]).toBe('解释这个函数');
    expect(prompt.mock.calls[0]![1]).not.toContain(SIDECHAT_GUARD);

    await svc.prompt({ sessionId: 'side-opencode', text: '修改配置文件' });
    expect(prompt.mock.calls[1]![1]).toBe('修改配置文件');

    await svc.prompt({ sessionId: 'side-codex', text: '解释这个函数' });
    expect(prompt.mock.calls[2]![1]).toBe('解释这个函数');
  });

  it('prompt/setGoal 不在前置或收尾重复触发 xagent.onParentUserTurn；仅被接受的直连 steer 触发', async () => {
    const onParentUserTurn = vi.fn();
    let steerOk = false;
    const metas = [makeMeta({ id: 'p-guard', engine: 'claude' })];
    const svc = new SessionDispatchAppService({
      sessions: {
        list: () => metas,
        prompt: vi.fn(async () => ({ delivered: true })),
        steer: vi.fn(async () => steerOk),
        cancelSteer: vi.fn(async () => 'cancelled' as const),
        cancel: vi.fn(async () => ({})),
        cancelSubagents: vi.fn(async () => ({ cancelled: 0, noop: 0, failed: 0 })),
        setGoal: vi.fn(async () => {}),
        controlGoal: vi.fn(async () => {}),
        fork: vi.fn(async () => metas[0]!),
        warmUp: vi.fn(async () => {}),
        rename: vi.fn(),
      },
      settings: { get: () => makeSettings() },
      xagent: { onParentUserTurn },
    });

    await svc.prompt({ sessionId: 'p-guard', text: 'race result', origin: 'auto' });
    await svc.prompt({ sessionId: 'p-guard', text: 'user prompt', origin: 'user' });
    await svc.setGoal({ sessionId: 'p-guard', objective: 'user goal' });
    expect(onParentUserTurn).not.toHaveBeenCalled();

    expect(await svc.steer({ sessionId: 'p-guard', text: 'rejected steer' })).toBe(false);
    expect(onParentUserTurn).not.toHaveBeenCalled();

    steerOk = true;
    expect(await svc.steer({ sessionId: 'p-guard', text: 'accepted steer' })).toBe(true);
    expect(onParentUserTurn).toHaveBeenCalledTimes(1);
    expect(onParentUserTurn).toHaveBeenCalledWith('p-guard');
  });

  it('enforceIdleGate 放行 starting、拦截 running/awaiting 与 dispatching/undoing (4009)', () => {
    const metas = [
      makeMeta({ id: 's-start', status: 'starting' }),
      makeMeta({ id: 's-run', status: 'running' }),
    ];
    const svc = new SessionDispatchAppService({
      sessions: {
        list: () => metas,
        prompt: vi.fn(async () => ({ delivered: true })),
        steer: vi.fn(async () => true),
        cancelSteer: vi.fn(async () => 'cancelled' as const),
        cancel: vi.fn(async () => ({})),
        cancelSubagents: vi.fn(async () => ({ cancelled: 0, noop: 0, failed: 0 })),
        setGoal: vi.fn(async () => {}),
        controlGoal: vi.fn(async () => {}),
        fork: vi.fn(async () => metas[0]!),
        warmUp: vi.fn(async () => {}),
        rename: vi.fn(),
      },
      settings: { get: () => makeSettings() },
    });

    const ok = svc.dispatchAsync({ sessionId: 's-start', text: 'hi', enforceIdleGate: true });
    expect(ok.accepted).toBe(true);
    expect(() => svc.dispatchAsync({ sessionId: 's-run', text: 'hi', enforceIdleGate: true })).toThrow('busy');
  });

  it('forkSession 只对非 sidechat 分支挂载 cronRail', async () => {
    const cronAttachRail = vi.fn((m: SessionMeta) => ({ ...m, title: 'attached' }));
    const fork = vi.fn(async (_id: string, opts?: { sidechat?: boolean }) =>
      makeMeta({ id: opts?.sidechat ? 'sc-new' : 'f-new', sidechat: opts?.sidechat }),
    );
    const svc = new SessionDispatchAppService({
      sessions: {
        list: () => [makeMeta()],
        prompt: vi.fn(async () => ({ delivered: true })),
        steer: vi.fn(async () => true),
        cancelSteer: vi.fn(async () => 'cancelled' as const),
        cancel: vi.fn(async () => ({})),
        cancelSubagents: vi.fn(async () => ({ cancelled: 0, noop: 0, failed: 0 })),
        setGoal: vi.fn(async () => {}),
        controlGoal: vi.fn(async () => {}),
        fork,
        warmUp: vi.fn(async () => {}),
        rename: vi.fn(),
      },
      settings: { get: () => makeSettings() },
      cronAttachRail,
    });

    await svc.forkSession('s1', { sidechat: true });
    expect(cronAttachRail).not.toHaveBeenCalled();

    const forked = await svc.forkSession('s1');
    expect(cronAttachRail).toHaveBeenCalledTimes(1);
    expect(forked.title).toBe('attached');
  });
});

describe('SkillProposalAppService', () => {
  const proposalMsg: UnifiedMessage = {
    id: 'm1',
    kind: 'tool_call',
    toolKind: 'skill_proposal',
    toolName: 'propose_skill',
    status: 'completed',
    ts: 1,
    content: {
      skillProposals: {
        items: [
          {
            name: 'my-skill',
            kind: 'new',
            description: 'desc',
            skillMd: '# Skill\ncontent\n',
          },
        ],
      },
    },
  } as unknown as UnifiedMessage;

  it('skillManager 关闭时桌面与远程统一返回 manager-off；开启时保存成功并通过 domainEvents 广播 settings.changed', async () => {
    let skillManager = false;
    const bus = createDomainEventBus();
    const events: string[] = [];
    bus.on('settings.changed', () => events.push('settings.changed'));
    const saveProposal = vi.fn(async () => ({ ok: true as const, targets: [], alreadySaved: false }));
    const svc = new SkillProposalAppService({
      settings: { get: () => makeSettings({ skillManager }) },
      sessions: {
        list: () => [makeMeta({ id: 's1' })],
        getMessages: () => [proposalMsg],
        extraRootsOf: () => [],
      },
      skillService: { saveProposal, proposalStatusBatch: vi.fn(async () => []) },
      domainEvents: bus,
    });

    const offRes = await svc.save({ sessionId: 's1', messageId: 'm1', index: 0, targets: ['claude'] });
    expect(offRes).toMatchObject({ ok: false, code: 'manager-off' });
    expect(saveProposal).not.toHaveBeenCalled();

    skillManager = true;
    const okRes = await svc.save({ sessionId: 's1', messageId: 'm1', index: 0, targets: ['claude'] });
    expect(okRes.ok).toBe(true);
    expect(saveProposal).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['settings.changed']);
  });
});

describe('WorktreeAppService & WorkspaceCatalogAppService', () => {
  it('WorktreeAppService.mergeDispatch 统一组装 commit / conflict 提示词并经 dispatchPrompt 投递', async () => {
    const wt = {
      branch: 'cs/1',
      entries: [{ sourceRepo: '/repo', repoRoot: '/repo', branch: 'cs/1', path: '/wt/1', managed: true, baseCommit: 'abc', baseBranch: 'main' }],
    };
    const dispatchPrompt = vi.fn((_input: { sessionId: string; text: string }) => ({ accepted: true as const, messageId: 'msg-1' }));
    const svc = new WorktreeAppService({
      sessions: {
        list: () => [makeMeta({ id: 's1', worktree: wt })],
        notifyMetasChanged: vi.fn(),
        worktreeDeletePrecheck: vi.fn(async () => null),
        worktreeCurrentBranch: vi.fn(async () => 'cs/1'),
        worktreeMergePrecheck: vi.fn(async () => ({
          dirty: true,
          mergeable: true,
          nothingToMerge: false,
          entries: [
            {
              sourceRepo: '/repo',
              branch: 'cs/1',
              path: '/wt/1',
              baseBranch: 'main',
              baseCheckedOutAt: null,
              baseBranchFallback: false,
              baseMissing: false,
              branchSwitched: false,
              checkoutMissing: false,
              mergeInProgress: true,
              unresolvedFiles: ['a.ts'],
              dirtyFiles: ['a.ts'],
              commitsAhead: 1,
              baseMoved: false,
              behind: 0,
              conflictFiles: ['a.ts'],
            },
          ],
        })),
        worktreeMergeApply: vi.fn(),
        worktreeMergeAbort: vi.fn(),
        worktreeMergeFinalize: vi.fn(),
        worktreePendingSummary: vi.fn(async () => ({})),
        worktreeQuickCommit: vi.fn(),
        worktreeMigrate: vi.fn(),
        worktreeManageList: vi.fn(),
        worktreeManageRemoveCheckout: vi.fn(),
        worktreeManageDeleteBranch: vi.fn(),
      },
      settings: { get: () => makeSettings() },
      dispatchPrompt,
    });

    const commitRes = await svc.mergeDispatch({ sessionId: 's1', kind: 'commit', title: 'feat: x' });
    expect(commitRes).toEqual({ accepted: true, messageId: 'msg-1' });
    expect(dispatchPrompt.mock.calls[0]![0].text).toContain('/wt/1');
    expect(dispatchPrompt.mock.calls[0]![0].text).toContain('feat: x');

    await svc.mergeDispatch({ sessionId: 's1', kind: 'conflict' });
    expect(dispatchPrompt.mock.calls[1]![0].text).toContain('a.ts');
    expect(dispatchPrompt.mock.calls[1]![0].text).toContain('main');
  });

  it('WorkspaceCatalogAppService.projectList 统一排除纯归档工程并广播 workspace 变更', async () => {
    const bus = createDomainEventBus();
    const emitted: string[] = [];
    bus.on('settings.changed', () => emitted.push('settings.changed'));
    const nextSettings = makeSettings({ workspaces: [{ id: 'w1', name: 'W', folders: ['/a', '/b'] }] as never });
    const svc = new WorkspaceCatalogAppService({
      sessions: {
        list: () => [
          makeMeta({ id: 'live', cwd: '/proj/live', archived: false }),
          makeMeta({ id: 'arch', cwd: '/proj/arch-only', archived: true }),
        ],
        workspaceCreate: vi.fn(async () => ({
          workspace: { id: 'w1', name: 'W', folders: ['/a', '/b'] } as never,
          reused: false,
          settings: nextSettings,
        })),
        workspaceRename: vi.fn(),
        workspaceRemove: vi.fn(() => nextSettings),
        sessionWorkspaceUpdate: vi.fn(),
      },
      settings: { get: () => makeSettings() },
      domainEvents: bus,
    });

    expect(svc.projectList().map((p) => p.cwd)).toEqual(['/proj/live']);
    await svc.workspaceCreate({ name: 'W', folders: ['/a', '/b'] });
    expect(emitted).toEqual(['settings.changed']);
  });

  it('WorktreeAppService.isolatePrecheck / branchToWorktree / implementPlanInWorktree 校验入参、远程可见性与委托', async () => {
    const worktreeIsolatePrecheck = vi.fn(async () => ({
      eligible: true,
      changedCount: 0,
      nonGitFolders: [],
      baseBranches: ['main'],
      sourceDirtyCount: 0,
    }));
    const childMeta = makeMeta({ id: 'child-1', parentId: 's1' });
    const worktreeBranchToWorktree = vi.fn(async () => ({ meta: childMeta, warnings: [] }));
    const worktreeImplementPlanInWorktree = vi.fn(async () => ({
      meta: childMeta,
      warnings: [],
      stage: 'dispatched' as const,
    }));

    const svc = new WorktreeAppService({
      sessions: {
        list: () => [makeMeta({ id: 's1' }), makeMeta({ id: 'arch', archived: true })],
        notifyMetasChanged: vi.fn(),
        worktreeDeletePrecheck: vi.fn(async () => null),
        worktreeCurrentBranch: vi.fn(async () => null),
        worktreeMergePrecheck: vi.fn(async () => null),
        worktreeMergeApply: vi.fn(),
        worktreeMergeAbort: vi.fn(),
        worktreeMergeFinalize: vi.fn(),
        worktreePendingSummary: vi.fn(async () => ({})),
        worktreeQuickCommit: vi.fn(),
        worktreeMigrate: vi.fn(),
        worktreeIsolatePrecheck,
        worktreeBranchToWorktree,
        worktreeImplementPlanInWorktree,
        worktreeManageList: vi.fn(),
        worktreeManageRemoveCheckout: vi.fn(),
        worktreeManageDeleteBranch: vi.fn(),
      },
      settings: { get: () => makeSettings() },
      dispatchPrompt: vi.fn(),
    });

    await expect(svc.isolatePrecheck({ sessionId: '  ' })).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(svc.isolatePrecheck({ sessionId: 'arch' }, { enforceRemoteVisible: true })).rejects.toMatchObject({
      code: 'not-found',
    });

    await expect(svc.isolatePrecheck({ sessionId: 's1', forPlan: true, planRequestId: 'req-1' })).resolves.toMatchObject({
      eligible: true,
    });
    expect(worktreeIsolatePrecheck).toHaveBeenCalledWith({
      sessionId: 's1',
      forPlan: true,
      planRequestId: 'req-1',
    });

    await expect(svc.branchToWorktree({ sessionId: 's1', branchName: 'feat/x' })).resolves.toEqual({
      meta: childMeta,
      warnings: [],
    });
    expect(worktreeBranchToWorktree).toHaveBeenCalledWith({ sessionId: 's1', branchName: 'feat/x' });

    await expect(
      svc.implementPlanInWorktree({ sessionId: 's1', messageId: 'm1', planRequestId: 'req-1' }),
    ).resolves.toMatchObject({ stage: 'dispatched', meta: childMeta });
    expect(worktreeImplementPlanInWorktree).toHaveBeenCalledWith({
      sessionId: 's1',
      messageId: 'm1',
      planRequestId: 'req-1',
    });

    const minimalSvc = new WorktreeAppService({
      sessions: {
        list: () => [makeMeta({ id: 's1' })],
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
      },
      settings: { get: () => makeSettings() },
      dispatchPrompt: vi.fn(),
    });
    await expect(minimalSvc.isolatePrecheck({ sessionId: 's1' })).rejects.toMatchObject({ code: 'internal' });

    // P0-2：回归类方法 `this` 绑定（若用 `const fn = this.deps.sessions.worktreeXxx` 解构裸调必抛 TypeError）。
    class BoundSessionsPort {
      private readonly tag = 'bound-ok';
      list() {
        return [makeMeta({ id: 's1' })];
      }
      notifyMetasChanged() {}
      async worktreeDeletePrecheck() {
        return null;
      }
      async worktreeCurrentBranch() {
        return null;
      }
      async worktreeMergePrecheck() {
        return null;
      }
      async worktreeMergeApply() {
        return { ok: true, merged: true, branch: 'b', head: 'h', warnings: [] };
      }
      async worktreeMergeAbort() {}
      async worktreeMergeFinalize() {
        return { entries: [], warnings: [], skipped: [] };
      }
      async worktreePendingSummary() {
        return { ahead: 0, behind: 0, dirty: 0 };
      }
      async worktreeQuickCommit() {
        return { ok: true, committed: 0 };
      }
      async worktreeMigrate() {
        return { ok: true, meta: makeMeta({ id: 's1' }) };
      }
      async worktreeIsolatePrecheck() {
        return {
          eligible: this.tag === 'bound-ok',
          changedCount: 0,
          nonGitFolders: [],
          baseBranches: [this.tag],
          sourceDirtyCount: 0,
        };
      }
      async worktreeBranchToWorktree() {
        return { meta: makeMeta({ id: 'child-bound', title: this.tag }), warnings: [] };
      }
      async worktreeImplementPlanInWorktree() {
        return { meta: makeMeta({ id: 'child-bound', title: this.tag }), warnings: [], stage: 'dispatched' as const };
      }
      async worktreeManageList() {
        return { checkouts: [], branches: [] };
      }
      async worktreeManageRemoveCheckout() {
        return { ok: true };
      }
      async worktreeManageDeleteBranch() {
        return { ok: true };
      }
    }
    const boundSvc = new WorktreeAppService({
      sessions: new BoundSessionsPort() as unknown as ConstructorParameters<typeof WorktreeAppService>[0]['sessions'],
      settings: { get: () => makeSettings() },
      dispatchPrompt: vi.fn(),
    });
    await expect(boundSvc.isolatePrecheck({ sessionId: 's1' })).resolves.toMatchObject({
      eligible: true,
      baseBranches: ['bound-ok'],
    });
    await expect(boundSvc.branchToWorktree({ sessionId: 's1' })).resolves.toMatchObject({
      meta: expect.objectContaining({ id: 'child-bound', title: 'bound-ok' }),
    });
    await expect(boundSvc.implementPlanInWorktree({ sessionId: 's1' })).resolves.toMatchObject({
      meta: expect.objectContaining({ id: 'child-bound', title: 'bound-ok' }),
      stage: 'dispatched',
    });
  });
});

describe('CronAppService, SubagentRoleAppService & RaceControlAppService', () => {
  it('CronAppService 支持单/多会话绑定筛选、handover 历史档归一与 toggle', () => {
    const stored = new Map<string, CronTask>();
    const svc = new CronAppService({
      cron: {
        list: () => [...stored.values()],
        save: (t) => {
          stored.set(t.id, t);
          return [...stored.values()];
        },
        delete: (id) => {
          stored.delete(id);
          return [...stored.values()];
        },
        runNow: vi.fn(),
        listRuns: vi.fn(() => []),
        cancelRun: vi.fn(),
      },
      sessions: { list: () => [makeMeta()] },
      settings: { get: () => makeSettings() },
    });

    const legacyTask = {
      id: 'c1',
      name: 'daily',
      cron: '0 9 * * *',
      prompt: 'go',
      engine: 'codex' as const,
      cwd: '/repo',
      sessionIds: ['s1', 's2', 's1'],
      handover: { recent: 5 } as unknown as CronTask['handover'],
      enabled: true,
      createdAt: 1,
    };
    svc.save(legacyTask);
    expect(stored.get('c1')?.handover).toBeUndefined();
    expect(stored.get('c1')?.sessionIds).toEqual(['s1', 's2']);
    expect(svc.list('s2')).toHaveLength(1);
    svc.toggle('c1');
    expect(stored.get('c1')?.enabled).toBe(false);
  });

  it('SubagentRoleAppService 校验全局引擎并对齐 sidechat 生效率语义', async () => {
    const setSubagentModel = vi.fn(async () => {});
    const svc = new SubagentRoleAppService({
      sessions: {
        list: () => [
          makeMeta({ id: 's-codex', engine: 'codex', sidechat: false }),
          makeMeta({ id: 's-sc', engine: 'codex', sidechat: true }),
          makeMeta({ id: 's-oc', engine: 'opencode', sidechat: false }),
        ],
        setSubagentModel,
        subagentApplyStatusSnapshot: () => [{ engine: 'codex', pending: 1, degraded: false }],
        subagentApplyPendingFor: () => true,
      },
      settings: { get: () => makeSettings() },
    });

    const codexRes = await svc.setSessionModel({ sessionId: 's-codex', slug: 'explorer', model: 'gpt-5', enforceRemoteRules: true });
    expect(codexRes).toEqual({
      applyStatus: { engine: 'codex', pending: 1, degraded: false },
      sessionPending: true,
    });

    const scRes = await svc.setSessionModel({ sessionId: 's-sc', slug: 'explorer', model: 'gpt-5', enforceRemoteRules: true });
    expect(scRes).toEqual({});

    await expect(
      svc.setSessionModel({ sessionId: 's-oc', slug: 'explore', model: 'm1', enforceRemoteRules: true }),
    ).rejects.toThrow('engine-wide');
  });

  it('RaceControlAppService 集中执行 raceCommandAllowed、readArtifact 与 cancel', () => {
    const group = {
      id: 'r1',
      stage: 'done',
      roles: {},
      sessions: {},
      eliminated: [],
      finalPlan: 'FINAL',
      outcome: 'delivered',
      repairRound: 0,
      maxRepairRounds: 2,
    } as unknown as RaceGroup;
    const cancel = vi.fn();
    const svc = new RaceControlAppService({
      race: {
        list: () => [group],
        get: (id) => (id === 'r1' ? group : null),
        create: vi.fn(),
        adopt: vi.fn(),
        revise: vi.fn(),
        finalize: vi.fn(),
        reopen: vi.fn(),
        setPreJudgeMode: vi.fn(),
        resume: vi.fn(),
        overrideAudit: vi.fn(),
        updateRole: vi.fn(),
        retryRacer: vi.fn(),
        stopRole: vi.fn(() => true),
        eliminateRacer: vi.fn(),
        restartPlanning: vi.fn(),
        cancel,
        acceptPreJudge: vi.fn(),
        dismissPreJudge: vi.fn(),
        sendSteering: vi.fn(),
        cancelSteering: vi.fn(),
        dismissSteering: vi.fn(),
        getPendingSteerAttachments: vi.fn(),
        rerunJudge: vi.fn(),
        revokeAdopt: vi.fn(),
      },
    });

    expect(svc.readArtifact('r1', 'finalPlan')).toEqual({ kind: 'finalPlan', text: 'FINAL' });
    expect(() => svc.deliver('r1', 'merge' as never)).toThrow('race_invalid_state');
    svc.cancel('r1');
    expect(cancel).toHaveBeenCalledWith('r1');
  });

  it('RaceControlAppService.steerRole 在异步附件落盘期间 stage 漂移时拒绝投递并抛 4009', async () => {
    const group = {
      id: 'r-drift',
      stage: 'building',
      roles: { builder: { engine: 'codex', modelId: 'gpt-5' } },
      sessions: { builder: 's-builder' },
      eliminated: [],
      interrupted: false,
      repairRound: 0,
      maxRepairRounds: 2,
    } as unknown as RaceGroup;
    const sendSteering = vi.fn(async () => ({ delivery: 'steered' as const }));
    const svc = new RaceControlAppService({
      race: {
        list: () => [group],
        get: (id) => (id === 'r-drift' ? group : null),
        create: vi.fn(),
        adopt: vi.fn(),
        revise: vi.fn(),
        finalize: vi.fn(),
        reopen: vi.fn(),
        setPreJudgeMode: vi.fn(),
        resume: vi.fn(),
        overrideAudit: vi.fn(),
        updateRole: vi.fn(),
        retryRacer: vi.fn(),
        stopRole: vi.fn(() => true),
        eliminateRacer: vi.fn(),
        restartPlanning: vi.fn(),
        cancel: vi.fn(),
        acceptPreJudge: vi.fn(),
        dismissPreJudge: vi.fn(),
        sendSteering,
        cancelSteering: vi.fn(),
        dismissSteering: vi.fn(),
        getPendingSteerAttachments: vi.fn(),
        rerunJudge: vi.fn(),
        revokeAdopt: vi.fn(),
      },
    });

    await expect(
      svc.steerRole({
        raceId: 'r-drift',
        role: 'builder',
        text: 'fix it',
        hasAttachments: true,
        ingestAttachments: async () => {
          (group as unknown as { stage: string }).stage = 'auditing';
          return ['/tmp/shot.png'];
        },
      }),
    ).rejects.toMatchObject({ code: 'race-invalid-state', message: 'race_invalid_state' });
    expect(sendSteering).not.toHaveBeenCalled();

    (group as unknown as { stage: string }).stage = 'building';
    await expect(
      svc.steerRole({
        raceId: 'r-drift',
        role: 'builder',
        text: 'apply now',
        ingestAttachments: async () => ['/tmp/ok.png'],
      }),
    ).resolves.toEqual({ delivery: 'steered' });
    expect(sendSteering).toHaveBeenCalledWith('r-drift', 's-builder', 'apply now', ['/tmp/ok.png']);
  });

  it('SessionDispatchAppService.answerPermission 同步下发应答并将对应请求通知置已读', () => {
    const answerPermission = vi.fn();
    const markReadForRequest = vi.fn();
    const svc = new SessionDispatchAppService({
      sessions: {
        list: () => [],
        prompt: vi.fn(),
        steer: vi.fn(),
        cancelSteer: vi.fn(),
        cancel: vi.fn(),
        cancelSubagents: vi.fn(),
        setGoal: vi.fn(),
        controlGoal: vi.fn(),
        fork: vi.fn(),
        warmUp: vi.fn(),
        rename: vi.fn(),
        answerPermission,
      },
      settings: { get: () => makeSettings() },
      notifications: { markReadForSession: vi.fn(), markReadForRequest },
    });

    // 用例断言的就是「同一 tick 内下发 + 置已读」（同步语义）：刻意不 await，
    // 否则把「被推迟到微任务」的退化也放行。mock 同步返回 undefined，无 Promise 产生。
    void svc.answerPermission({ sessionId: 's1', requestId: 'req-1', optionId: 'allow', note: 'ok' });
    expect(answerPermission).toHaveBeenCalledWith('s1', 'req-1', 'allow', 'ok');
    expect(markReadForRequest).toHaveBeenCalledWith('s1', 'req-1');
  });

  it('P0-1 RaceControlAppService.setPreJudgeMode 校验、归一并透传 preJudgeConfig', () => {
    const setPreJudgeMode = vi.fn();
    const group = {
      id: 'r-pj-1',
      prompt: 'test',
      cwd: '/proj',
      stage: 'judging',
      preJudgeMode: 'off',
      roles: {
        racerA: { engine: 'codex', modelId: 'm-a' },
        racerB: { engine: 'codex', modelId: 'm-b' },
        judge: { engine: 'codex', modelId: 'm-j' },
        builder: { engine: 'codex', modelId: 'm-b' },
        auditor: { engine: 'codex', modelId: 'm-au' },
      },
      sessions: {},
      annotations: [],
      finalPlanVersion: 1,
      repairRound: 0,
      maxRepairRounds: 2,
    } as unknown as RaceGroup;
    const svc = new RaceControlAppService({
      race: {
        list: () => [group],
        get: (id) => (id === 'r-pj-1' ? group : null),
        create: vi.fn(),
        adopt: vi.fn(),
        revise: vi.fn(),
        finalize: vi.fn(),
        reopen: vi.fn(),
        setPreJudgeMode,
        resume: vi.fn(),
        overrideAudit: vi.fn(),
        updateRole: vi.fn(),
        retryRacer: vi.fn(),
        stopRole: vi.fn(),
        eliminateRacer: vi.fn(),
        restartPlanning: vi.fn(),
        cancel: vi.fn(),
        acceptPreJudge: vi.fn(),
        dismissPreJudge: vi.fn(),
        sendSteering: vi.fn(),
        cancelSteering: vi.fn(),
        dismissSteering: vi.fn(),
        getPendingSteerAttachments: vi.fn(),
        rerunJudge: vi.fn(),
        revokeAdopt: vi.fn(),
      },
    });

    svc.setPreJudgeMode('r-pj-1', {
      checkAllowed: true,
      mode: 'suggest',
      preJudgeConfig: { engine: 'omp-rpc' as never, modelId: '  glm-5  ', effort: ' high ' },
    });
    expect(setPreJudgeMode).toHaveBeenCalledWith('r-pj-1', {
      mode: 'suggest',
      preJudgeConfig: { engine: 'omp', modelId: 'glm-5', effort: 'high' },
    });

    expect(() =>
      svc.setPreJudgeMode('r-pj-1', {
        checkAllowed: true,
        mode: 'suggest',
        preJudgeConfig: { engine: 'bogus-engine' as never, modelId: 'x' },
      }),
    ).toThrow(/invalid_params: preJudgeConfig\.engine/);
  });
});
