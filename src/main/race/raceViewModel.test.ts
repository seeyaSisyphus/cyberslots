import { describe, expect, it, vi } from 'vitest';

import { raceCwdGroupId, type RaceGroup } from '@shared/race';
import type { SessionMeta, SessionUsageCost, UnifiedMessage } from '@shared/types';
import type { SessionQueryPort } from '../app/sessionPort';
import {
  RaceViewModelProjector,
  RaceViewPushCoalescer,
  buildRaceViewModel,
  clearRaceViewModelCacheForTest,
} from './raceViewModel';

function makeGroup(overrides: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'r1',
    prompt: 'implement feature',
    cwd: '/secret/worktree',
    parentSessionId: 'host-1',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      racerC: { engine: 'claude', modelId: 'sonnet' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'dsh', modelId: 'm1', agentPreset: 'minimal' },
      auditor: { engine: 'omp', modelId: 'deepseek' },
    },
    stage: 'planning',
    sessions: { racerA: 'sa', racerB: 'sb' },
    artifacts: { planA: 'TOP_SECRET_PLAN_BODY' },
    finalPlan: 'TOP_SECRET_FINAL_PLAN',
    finalPlanVersion: 1,
    annotations: ['annotation body'],
    audit: { passed: true, issues: [], body: 'TOP_SECRET_AUDIT_BODY' },
    contextSeed: 'TOP_SECRET_CONTEXT_SEED',
    repairRound: 0,
    maxRepairRounds: 3,
    revision: 2,
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  };
}

function makeUsageCost(costUsd: number): SessionUsageCost {
  return {
    costUsd,
    costPartial: false,
    byModel: [],
    ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0 },
    race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
  };
}

function meta(id: string, status: SessionMeta['status'], updatedAt = 10): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: '/secret/worktree',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: true,
    status,
    createdAt: 1,
    updatedAt,
    pinned: false,
  };
}

describe('main raceViewModel · buildRaceViewModel', () => {
  it('includeBodies=false（远程口径）严格剥离正文与本地 cwd，includeBodies=true（桌面口径）完整保留', () => {
    const g = makeGroup({
      preJudgeRecommendation: { strategy: 'adoptA', summary: 'A is safer', detail: 'TOP_SECRET_PREJUDGE_DETAIL' },
      repairHistory: [
        {
          round: 1,
          trigger: { passed: false, issues: ['issue-1'], body: 'TOP_SECRET_TRIGGER_BODY' },
          outcome: { passed: true, issues: [], body: 'TOP_SECRET_OUTCOME_BODY' },
          startedAt: 150,
        },
      ],
    });
    const sessions: Partial<SessionQueryPort> = {
      metaOf: (id) => (id === 'sa' ? meta('sa', 'running', 50) : undefined),
      getMessages: () => [],
    };

    const remoteVm = buildRaceViewModel(g, sessions, {
      includeBodies: false,
      readClaudeAliases: () => ({ sonnet: { actualId: 'claude-4', label: 'Claude 4 Gateway' } }),
    });
    const serialized = JSON.stringify(remoteVm);
    expect(serialized).not.toContain('TOP_SECRET');
    expect(serialized).not.toContain('/secret/worktree');
    expect(remoteVm.bodies).toBeUndefined();
    expect(remoteVm.repairHistory?.[0]?.trigger.issues).toEqual(['issue-1']);
    expect(remoteVm.repairHistory?.[0]?.trigger.body).toBeUndefined();
    expect(remoteVm.repairHistory?.[0]?.outcome?.body).toBeUndefined();
    expect(remoteVm.artifacts.planA).toBe(true);
    expect(remoteVm.roleViews.racerC?.displayModelLabel).toBe('Claude 4 Gateway');
    expect(remoteVm.activeAt).toBe(50);

    const dshGroup = makeGroup({
      roles: {
        racerA: { engine: 'dsh', modelId: 'common-agent' },
        racerB: { engine: 'omp', modelId: 'deepseek/deepseek-v4-flash' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
    });
    const dshVm = buildRaceViewModel(dshGroup, sessions, {
      includeBodies: false,
      resolveModelLabel: (engine, modelId) => {
        if (engine === 'dsh' && modelId === 'common-agent') return 'deepseek-v4.1-flash';
        if (engine === 'omp' && modelId === 'deepseek/deepseek-v4-flash') return 'DeepSeek V4 Flash';
        return undefined;
      },
    });
    expect(dshVm.roles.racerA?.modelId).toBe('common-agent');
    expect(dshVm.roleViews.racerA?.displayModelLabel).toBe('deepseek-v4.1-flash');
    expect(dshVm.roleViews.racerB?.displayModelLabel).toBe('DeepSeek V4 Flash');
    expect(dshVm.roleViews.judge?.displayModelLabel).toBe('gpt-5');
    expect(dshVm.modelLabels).toBeUndefined();

    const desktopVm = buildRaceViewModel(g, sessions, { includeBodies: true });
    expect(desktopVm.cwd).toBe('/secret/worktree');
    expect(desktopVm.bodies?.artifacts?.planA).toBe('TOP_SECRET_PLAN_BODY');
    expect(desktopVm.bodies?.finalPlan).toBe('TOP_SECRET_FINAL_PLAN');
    expect(desktopVm.bodies?.auditBody).toBe('TOP_SECRET_AUDIT_BODY');
    expect(desktopVm.bodies?.preJudgeDetail).toBe('TOP_SECRET_PREJUDGE_DETAIL');
    expect(desktopVm.bodies?.contextSeed).toBe('TOP_SECRET_CONTEXT_SEED');
    expect(desktopVm.repairHistory?.[0]?.trigger.body).toBe('TOP_SECRET_TRIGGER_BODY');
    expect(desktopVm.repairHistory?.[0]?.outcome?.body).toBe('TOP_SECRET_OUTCOME_BODY');
  });

  it('主进程算价门卫：进行期或 interrupted+liveBusy 不调用 sessionUsageCost；done / 定格 interrupted 调用', () => {
    const sessionUsageCost = vi.fn(() => ({
      costUsd: 1.5,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    }));
    const sessions: Partial<SessionQueryPort> = {
      metaOf: (id) => (id === 'sa' ? meta('sa', 'running') : id === 'sb' ? meta('sb', 'idle') : undefined),
      getMessages: () => [],
      sessionUsageCost,
    };

    // 进行期不调用算价
    buildRaceViewModel(makeGroup({ stage: 'building' }), sessions);
    expect(sessionUsageCost).not.toHaveBeenCalled();

    // interrupted 但 sa 仍在 running → sa 跳过算价，sb（非 liveBusy）允许算价
    const halted = buildRaceViewModel(makeGroup({ stage: 'planning', interrupted: true }), sessions);
    expect(halted.roleViews.racerA?.costUsd).toBeUndefined();
    expect(halted.roleViews.racerB?.costUsd).toBe(1.5);
    expect(sessionUsageCost).toHaveBeenCalledTimes(1);
    expect(sessionUsageCost).toHaveBeenCalledWith('sb');

    // done 终态全部结算
    sessionUsageCost.mockClear();
    const done = buildRaceViewModel(makeGroup({ stage: 'done' }), sessions);
    expect(done.roleViews.racerA?.costUsd).toBe(1.5);
    expect(done.roleViews.racerB?.costUsd).toBe(1.5);
  });

  it('终态冷会话禁止同步算价：单飞异步回填后触发 race.sync，并在后续投影展示费用', async () => {
    clearRaceViewModelCacheForTest();
    let resolveCost!: (value: SessionUsageCost) => void;
    const sessionUsageCostAsync = vi.fn(
      () => new Promise<SessionUsageCost>((resolve) => {
        resolveCost = resolve;
      }),
    );
    const sessionUsageCost = vi.fn(() => makeUsageCost(99));
    const sessions: Partial<SessionQueryPort> = {
      metaOf: (id) => meta(id, 'idle'),
      isMessageResident: () => false,
      messageStampForRemote: () => 'disk-1',
      getMessages: () => [],
      sessionUsageCost,
      sessionUsageCostAsync,
    };
    const flushed: Array<{ raceId: string; type: string }> = [];
    const coalescer = new RaceViewPushCoalescer({
      windowMs: 0,
      onFlush: (raceId, event) => flushed.push({ raceId, type: event.type }),
    });
    try {
      const projector = new RaceViewModelProjector(sessions, {
        initialEpoch: 10,
        onUsageCostResolved: (raceId) => coalescer.schedule(raceId, { type: 'race.sync' }),
      });
      const done = makeGroup({ stage: 'done', sessions: { racerA: 'sa' } });
      const initial = projector.projectCurrent(done);
      expect(initial.roleViews.racerA?.costUsd).toBeUndefined();
      expect(sessionUsageCost).not.toHaveBeenCalled();
      expect(sessionUsageCostAsync).toHaveBeenCalledTimes(1);
      expect(sessionUsageCostAsync).toHaveBeenCalledWith('sa');

      projector.projectCurrent(done);
      expect(sessionUsageCostAsync).toHaveBeenCalledTimes(1);
      expect(flushed).toEqual([]);

      resolveCost(makeUsageCost(2.75));
      await vi.waitFor(() => {
        expect(flushed).toEqual([{ raceId: 'r1', type: 'race.sync' }]);
      });
      const backfilled = projector.projectCurrent(done);
      expect(backfilled.roleViews.racerA?.costUsd).toBe(2.75);
      expect(sessionUsageCost).not.toHaveBeenCalled();
      expect(sessionUsageCostAsync).toHaveBeenCalledTimes(1);
    } finally {
      coalescer.dispose();
    }
  });

  it('费用在飞期间消息戳或计价上下文漂移会另起新飞行，旧请求不得吞掉新监听', async () => {
    clearRaceViewModelCacheForTest();
    let stamp = 'disk-a';
    let context = 'pricing-a';
    const pending: Array<(value: SessionUsageCost) => void> = [];
    const sessionUsageCostAsync = vi.fn(
      () => new Promise<SessionUsageCost>((resolve) => {
        pending.push(resolve);
      }),
    );
    const sessions: Partial<SessionQueryPort> = {
      metaOf: (id) => meta(id, 'idle'),
      isMessageResident: () => false,
      messageStampForRemote: () => stamp,
      getMessages: () => [],
      sessionUsageCost: vi.fn(() => makeUsageCost(99)),
      sessionUsageCostAsync,
    };
    const flushed: Array<{ raceId: string; type: string }> = [];
    const coalescer = new RaceViewPushCoalescer({
      windowMs: 0,
      onFlush: (raceId, event) => flushed.push({ raceId, type: event.type }),
    });
    try {
      const projector = new RaceViewModelProjector(sessions, {
        usageCostContextKey: () => context,
        onUsageCostResolved: (raceId) => coalescer.schedule(raceId, { type: 'race.sync' }),
      });
      const done = makeGroup({ stage: 'done', sessions: { racerA: 'sa' } });
      projector.projectCurrent(done);
      expect(sessionUsageCostAsync).toHaveBeenCalledTimes(1);

      stamp = 'disk-b';
      context = 'pricing-b';
      projector.projectCurrent(done);
      expect(sessionUsageCostAsync).toHaveBeenCalledTimes(2);

      pending[0]!(makeUsageCost(10));
      await Promise.resolve();
      await Promise.resolve();
      expect(flushed).toEqual([]);
      pending[1]!(makeUsageCost(20));
      await vi.waitFor(() => {
        expect(flushed).toEqual([{ raceId: 'r1', type: 'race.sync' }]);
      });
      expect(projector.projectCurrent(done).roleViews.racerA?.costUsd).toBe(20);
    } finally {
      coalescer.dispose();
    }
  });

  it('LRU 摘要缓存命中相同 stamp 时跳过重复消息扫描，cleanup 后重新扫描', () => {
    clearRaceViewModelCacheForTest();
    let stamp = 'r1';
    const getMessages = vi.fn(
      () => [{ kind: 'text', id: 'm1', turnId: 1, text: 'hello', streaming: false, createdAt: 10 }] as UnifiedMessage[],
    );
    const sessions: Partial<SessionQueryPort> = {
      metaOf: () => meta('sa', 'running'),
      messageStampForRemote: () => stamp,
      getMessages,
    };
    const g = makeGroup({ sessions: { racerA: 'sa' } });
    const v1 = buildRaceViewModel(g, sessions);
    const v2 = buildRaceViewModel(g, sessions);
    expect(v1.roleViews.racerA?.activity).toBe('hello');
    expect(v2.roleViews.racerA?.activity).toBe('hello');
    expect(getMessages).toHaveBeenCalledTimes(1);

    stamp = 'r2';
    buildRaceViewModel(g, sessions);
    expect(getMessages).toHaveBeenCalledTimes(2);

    clearRaceViewModelCacheForTest();
    buildRaceViewModel(g, sessions);
    expect(getMessages).toHaveBeenCalledTimes(3);
  });

  it('projector 严格单调递增 seq，currentHead 查询不跳号，bumpEpoch 切换代际', () => {
    let now = 5000;
    const projector = new RaceViewModelProjector({ getMessages: () => [] }, { initialEpoch: 10, now: () => now });
    const g = makeGroup({ revision: 3 });

    const q0 = projector.projectCurrent(g);
    expect(q0.head).toEqual({ producerEpoch: 10, seq: 0, revision: 3 });

    const p1 = projector.projectNext(g);
    const p2 = projector.projectNext(g);
    expect(p1.head).toEqual({ producerEpoch: 10, seq: 1, revision: 3 });
    expect(p2.head).toEqual({ producerEpoch: 10, seq: 2, revision: 3 });

    const q2 = projector.projectCurrent(g);
    expect(q2.head).toEqual({ producerEpoch: 10, seq: 2, revision: 3 });

    now = 9999;
    projector.bumpEpoch();
    const p3 = projector.projectNext(g);
    expect(p3.head).toEqual({ producerEpoch: 9999, seq: 1, revision: 3 });
  });

  it('push coalescer 对高频事件做 250ms 尾沿合并，关键事件零延迟冲刷并取消挂起定时器', () => {
    vi.useFakeTimers();
    try {
      const flushed: Array<{ raceId: string; type: string }> = [];
      const coalescer = new RaceViewPushCoalescer({
        windowMs: 250,
        onFlush: (raceId, event) => flushed.push({ raceId, type: event.type }),
      });

      coalescer.schedule('r1', { type: 'race.timer', stageAt: 10 });
      coalescer.schedule('r1', { type: 'race.sync' });
      coalescer.schedule('r1', { type: 'race.roleTimer', roleAt: { racerA: 12 } });
      expect(flushed).toEqual([]);

      vi.advanceTimersByTime(249);
      expect(flushed).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(flushed).toEqual([{ raceId: 'r1', type: 'race.roleTimer' }]);

      // 关键事件立即冲刷并清窗，避免后续重复定时冲刷
      coalescer.schedule('r1', { type: 'race.timer', stageAt: 20 });
      coalescer.schedule('r1', { type: 'race.stage', stage: 'judging' });
      expect(flushed).toEqual([
        { raceId: 'r1', type: 'race.roleTimer' },
        { raceId: 'r1', type: 'race.stage' },
      ]);
      vi.advanceTimersByTime(300);
      expect(flushed).toHaveLength(2);
      coalescer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('forkSeedCount 剔除继承自宿主的种子气泡与 token；三源 backgroundPending 正交融合并在 interrupted/done 下抑制', () => {
    clearRaceViewModelCacheForTest();
    const seededMeta: SessionMeta = {
      ...meta('sa', 'idle'),
      forkSeedCount: 2,
      raceHandoverReceipt: { channel: 'native', turns: 2, seedCount: 2, chars: 120 },
    };
    const messages: UnifiedMessage[] = [
      { kind: 'text', id: 's1', turnId: 0, text: 'inherited seed text', streaming: false, createdAt: 1 },
      { kind: 'turn_end', id: 's2', turnId: 0, stopReason: 'end_turn', usage: { inputTokens: 999, outputTokens: 888 }, createdAt: 2 },
      { kind: 'text', id: 'r1', turnId: 1, text: 'role real output', streaming: false, createdAt: 3 },
      { kind: 'turn_end', id: 'r2', turnId: 1, stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 20 }, createdAt: 4 },
    ];
    const sessions: Partial<SessionQueryPort> = {
      metaOf: (id) => (id === 'sa' ? seededMeta : id === 'sb' ? meta('sb', 'idle') : undefined),
      getMessages: (id) => (id === 'sa' ? messages : []),
      remoteBackgroundCounts: (id) => (id === 'sb' ? { alive: 1, pending: 0 } : undefined),
      turnElapsedFor: (id) => (id === 'sa' ? { ms: 4200, id: 'sa:turn-1' } : undefined),
    };

    const g = makeGroup({
      stage: 'planning',
      sessions: { racerA: 'sa', racerB: 'sb' },
      artifacts: {},
    });
    const vm = buildRaceViewModel(g, sessions, {
      isAwaitingBgDrain: (sid) => sid === 'sa',
    });

    // forkSeedCount 之后的消息与 token 才计入角色视图
    expect(vm.roleViews.racerA?.activity).toBe('role real output');
    expect(vm.roleViews.racerA?.inputTokens).toBe(10);
    expect(vm.roleViews.racerA?.outputTokens).toBe(20);
    expect(vm.roleViews.racerA?.contextHandover).toEqual({
      channel: 'native',
      turns: 2,
      seedCount: 2,
      chars: 120,
    });
    // turnElapsedFor 回落
    expect(vm.roleViews.racerA?.turnElapsedMs).toBe(4200);
    expect(vm.roleViews.racerA?.turnClockId).toBe('sa:turn-1');
    // isAwaitingBgDrain 与 remoteBackgroundCounts 均置 backgroundPending=true 且 memberStatus='running'
    expect(vm.roleViews.racerA?.backgroundPending).toBe(true);
    expect(vm.roleViews.racerA?.memberStatus).toBe('running');
    expect(vm.roleViews.racerB?.backgroundPending).toBe(true);
    expect(vm.roleViews.racerB?.memberStatus).toBe('running');

    // interrupted 或 done 下抑制 backgroundPending
    const haltedVm = buildRaceViewModel({ ...g, interrupted: true }, sessions, {
      isAwaitingBgDrain: () => true,
    });
    expect(haltedVm.roleViews.racerA?.backgroundPending).toBeUndefined();
    expect(haltedVm.roleViews.racerA?.memberStatus).toBe('stopped');

    const doneVm = buildRaceViewModel({ ...g, stage: 'done' }, sessions, {
      isAwaitingBgDrain: () => true,
    });
    expect(doneVm.roleViews.racerA?.backgroundPending).toBeUndefined();
    expect(doneVm.roleViews.racerA?.memberStatus).toBe('finished');
  });

  it('preJudgeMode=designate（无 roles.preJudge/sessions.preJudge）不合成 roles.preJudge、roleViews.preJudge 与 pitRoles 中的 preJudge', () => {
    const g = makeGroup({
      stage: 'judging',
      preJudgeMode: 'designate',
      designateStrategy: 'adoptA',
      sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
    });
    const vm = buildRaceViewModel(g, {
      metaOf: (id) => meta(id, id === 'sj' ? 'running' : 'idle'),
      getMessages: () => [],
    });
    expect(vm.roles.preJudge).toBeUndefined();
    expect(vm.roleViews.preJudge).toBeUndefined();
    expect(vm.availableRoles).not.toContain('preJudge');
    expect(vm.pitRoles).not.toContain('preJudge');
  });

  it('isRoleTurnSettling 在底层 idle 时维持 memberStatus=running/canStop=true/canRetry=false；interrupted/done/error 下抑制', () => {
    const g = makeGroup({
      stage: 'judging',
      adopt: { strategy: 'adoptA' },
      finalPlan: undefined,
      sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
    });
    const idleSessions: Partial<SessionQueryPort> = {
      metaOf: (id) => meta(id, 'idle'),
      getMessages: () => [],
    };
    const settlingVm = buildRaceViewModel(g, idleSessions, {
      isRoleTurnSettling: (_raceId, role, sid) => role === 'judge' && sid === 'sj',
    });
    expect(settlingVm.roleViews.judge?.memberStatus).toBe('running');
    expect(settlingVm.roleViews.judge?.canStop).toBe(true);
    expect(settlingVm.roleViews.judge?.canRetry).toBe(false);

    const interruptedVm = buildRaceViewModel({ ...g, interrupted: true }, idleSessions, {
      isRoleTurnSettling: () => true,
    });
    expect(interruptedVm.roleViews.judge?.memberStatus).toBe('stopped');

    const errorSessions: Partial<SessionQueryPort> = {
      metaOf: (id) => meta(id, id === 'sj' ? 'error' : 'idle'),
      getMessages: () => [],
    };
    const erroredVm = buildRaceViewModel(g, errorSessions, {
      isRoleTurnSettling: () => true,
    });
    expect(erroredVm.roleViews.judge?.memberStatus).toBe('stopped');

    const doneVm = buildRaceViewModel({ ...g, stage: 'done' }, idleSessions, {
      isRoleTurnSettling: () => true,
    });
    expect(doneVm.roleViews.judge?.memberStatus).toBe('finished');
  });

  it('designateStrategy / designateFallbackReason / isDesignatedTarget 在主进程投影全链路透传且剔除目标后清零', () => {
    const g = makeGroup({
      stage: 'planning',
      preJudgeMode: 'designate',
      designateStrategy: 'adoptC',
      sessions: { racerA: 'sa', racerB: 'sb', racerC: 'sc' },
    });
    const sessions: Partial<SessionQueryPort> = {
      metaOf: (id) => meta(id, 'running'),
      getMessages: () => [],
    };
    const vm = buildRaceViewModel(g, sessions, { includeBodies: false });
    expect(vm.preJudgeMode).toBe('designate');
    expect(vm.designateStrategy).toBe('adoptC');
    expect(vm.designateFallbackReason).toBeUndefined();
    expect(vm.roleViews.racerC?.isDesignatedTarget).toBe(true);
    expect(vm.roleViews.racerA?.isDesignatedTarget).toBeUndefined();
    expect(vm.roleViews.racerB?.isDesignatedTarget).toBeUndefined();

    // 目标选手被剔除降级为人工：清空 designateStrategy 与 isDesignatedTarget，透传 designateFallbackReason='eliminated'
    const degradedVm = buildRaceViewModel(
      {
        ...g,
        stage: 'judging',
        eliminated: ['racerC'],
        preJudgeMode: 'off',
        designateStrategy: undefined,
        designateFallbackReason: 'eliminated',
      },
      sessions,
      { includeBodies: true },
    );
    expect(degradedVm.preJudgeMode).toBe('off');
    expect(degradedVm.designateStrategy).toBeUndefined();
    expect(degradedVm.designateFallbackReason).toBe('eliminated');
    expect(degradedVm.roleViews.racerC?.isDesignatedTarget).toBeUndefined();
  });

  it('P0-3 / P2-4：cwdGroupId 无关 includeBodies 均输出（轻量视图不漏 cwd），designateComment 仅 includeBodies=true 进 bodies', () => {
    const g = makeGroup({
      stage: 'planning',
      preJudgeMode: 'designate',
      designateStrategy: 'adoptA',
      designateComment: 'Focus on error handling',
    });
    const sessions: Partial<SessionQueryPort> = {
      metaOf: (id) => meta(id, 'running'),
      getMessages: () => [],
    };
    const expectedGroupId = raceCwdGroupId(g.cwd);
    expect(expectedGroupId).toBeTruthy();

    const light = buildRaceViewModel(g, sessions, { includeBodies: false });
    expect(light.cwdGroupId).toBe(expectedGroupId);
    expect(light.cwd).toBeUndefined();
    expect(light.bodies).toBeUndefined();

    const full = buildRaceViewModel(g, sessions, { includeBodies: true });
    expect(full.cwdGroupId).toBe(expectedGroupId);
    expect(full.cwd).toBe(g.cwd);
    expect(full.bodies?.designateComment).toBe('Focus on error handling');

    const noComment = buildRaceViewModel(
      makeGroup({ preJudgeMode: 'designate', designateStrategy: 'adoptA', designateComment: '' }),
      sessions,
      { includeBodies: true },
    );
    expect(noComment.bodies?.designateComment).toBeUndefined();
  });

  it('V1 分阶段轻量元数据（inputRoute / promptDerived / hasStagedContext / stagedTurnCount / hasLaunchSupplement / hasStagedBundle）在主进程投影完整透传', () => {
    const g = makeGroup({
      mode: 'build_audit',
      inputRoute: 'staged-context',
      promptDerived: true,
      stagedBundleRef: 'r1',
      stagedContextHash: 'hash123',
      stagedTurnCount: 2,
      hasLaunchSupplement: true,
    });
    const sessions: Partial<SessionQueryPort> = { getMessages: () => [] };
    for (const includeBodies of [false, true] as const) {
      const vm = buildRaceViewModel(g, sessions, { includeBodies });
      expect(vm.inputRoute).toBe('staged-context');
      expect(vm.promptDerived).toBe(true);
      expect(vm.hasStagedContext).toBe(true);
      expect(vm.stagedTurnCount).toBe(2);
      expect(vm.hasLaunchSupplement).toBe(true);
      expect(vm.hasStagedBundle).toBe(true);
    }

    // 纯附件 bundle（无 stagedContextHash / launchSupplement）也必须投影 hasStagedBundle=true
    const attOnly = buildRaceViewModel(
      makeGroup({
        mode: 'audit_repair',
        stagedBundleRef: 'r-att',
        stagedContextHash: undefined,
        hasLaunchSupplement: undefined,
      }),
      sessions,
      { includeBodies: false },
    );
    expect(attOnly.hasStagedBundle).toBe(true);
    expect(attOnly.hasStagedContext).toBeUndefined();
    expect(attOnly.hasLaunchSupplement).toBeUndefined();
  });

  it('未驻留会话在 raceViewModel 投影时不触发同步 getMessages；磁盘戳匹配才复用缓存，失配或无戳返回空摘要', () => {
    clearRaceViewModelCacheForTest();
    let resident = true;
    let stamp: string | undefined = 'st-1';
    const getMessages = vi.fn((): UnifiedMessage[] => [
      {
        kind: 'turn_end',
        id: 'te-1',
        turnId: 1,
        stopReason: 'end_turn',
        createdAt: 100,
        usage: { inputTokens: 120, outputTokens: 45 },
      },
    ]);
    const sessions: Partial<SessionQueryPort> = {
      metaOf: (id) => (id === 'sa' ? meta('sa', 'idle', 50) : undefined),
      isMessageResident: () => resident,
      messageStampForRemote: () => stamp,
      getMessages,
    };
    const g = makeGroup({ sessions: { racerA: 'sa' } });
    const hotVm = buildRaceViewModel(g, sessions, { includeBodies: false });
    expect(getMessages).toHaveBeenCalledTimes(1);
    expect(hotVm.roleViews.racerA?.inputTokens).toBe(120);

    // 真实端口对冷会话仍会返回磁盘戳：匹配则复用缓存
    resident = false;
    getMessages.mockClear();
    const evictedMatch = buildRaceViewModel(g, sessions, { includeBodies: false });
    expect(getMessages).not.toHaveBeenCalled();
    expect(evictedMatch.roleViews.racerA?.inputTokens).toBe(120);

    // 磁盘戳已变化：禁止返回陈旧缓存，也不触发同步读盘
    stamp = 'st-2';
    const evictedStale = buildRaceViewModel(g, sessions, { includeBodies: false });
    expect(getMessages).not.toHaveBeenCalled();
    expect(evictedStale.roleViews.racerA?.inputTokens).toBeUndefined();

    // 磁盘戳缺失：同样不得复用旧缓存
    stamp = undefined;
    const evictedNoStamp = buildRaceViewModel(g, sessions, { includeBodies: false });
    expect(getMessages).not.toHaveBeenCalled();
    expect(evictedNoStamp.roleViews.racerA?.inputTokens).toBeUndefined();

    // 全新冷会话（无缓存）同样不触发同步读盘
    const coldGroup = makeGroup({ id: 'r2', sessions: { racerA: 'scold' } });
    const coldVm = buildRaceViewModel(coldGroup, sessions, { includeBodies: false });
    expect(getMessages).not.toHaveBeenCalled();
    expect(coldVm.roleViews.racerA?.inputTokens).toBeUndefined();

    // 缺省 isMessageResident 时保持旧路径
    const legacyVm = buildRaceViewModel(
      makeGroup({ id: 'r3', sessions: { racerA: 'sa' } }),
      { metaOf: sessions.metaOf, messageStampForRemote: () => 'st-3', getMessages },
      { includeBodies: false },
    );
    expect(getMessages).toHaveBeenCalledTimes(1);
    expect(legacyVm.roleViews.racerA?.inputTokens).toBe(120);
  });

  it('冷摘要经非驻留异步冷读单飞回填并触发 race.sync，全程不调用同步 getMessages', async () => {
    clearRaceViewModelCacheForTest();
    let resolveCold!: (value: { messages: UnifiedMessage[]; stamp: string; resident: boolean }) => void;
    const readMessagesColdAsync = vi.fn(
      () => new Promise<{ messages: UnifiedMessage[]; stamp: string; resident: boolean }>((resolve) => {
        resolveCold = resolve;
      }),
    );
    const getMessages = vi.fn((): UnifiedMessage[] => []);
    const sessions: Partial<SessionQueryPort> = {
      metaOf: (id) => meta(id, 'idle'),
      isMessageResident: () => false,
      messageStampForRemote: () => 'disk-summary-1',
      getMessages,
      readMessagesColdAsync,
    };
    const flushed: Array<{ raceId: string; type: string }> = [];
    const coalescer = new RaceViewPushCoalescer({
      windowMs: 0,
      onFlush: (raceId, event) => flushed.push({ raceId, type: event.type }),
    });
    try {
      const projector = new RaceViewModelProjector(sessions, {
        onRoleSummaryResolved: (raceId) => coalescer.schedule(raceId, { type: 'race.sync' }),
      });
      const g = makeGroup({ sessions: { racerA: 'sa' } });
      const initial = projector.projectCurrent(g);
      expect(initial.roleViews.racerA?.inputTokens).toBeUndefined();
      expect(initial.roleViews.racerA?.activity).toBeUndefined();
      expect(readMessagesColdAsync).toHaveBeenCalledTimes(1);
      expect(getMessages).not.toHaveBeenCalled();

      projector.projectCurrent(g);
      expect(readMessagesColdAsync).toHaveBeenCalledTimes(1);
      expect(flushed).toEqual([]);

      resolveCold({
        stamp: 'c:disk-summary-1',
        resident: false,
        messages: [
          { kind: 'turn_end', id: 'te-cold', turnId: 1, stopReason: 'end_turn', createdAt: 100, usage: { inputTokens: 33, outputTokens: 12 } },
          { kind: 'text', id: 'txt-cold', turnId: 1, text: 'cold activity', streaming: false, createdAt: 101 },
        ],
      });
      await vi.waitFor(() => {
        expect(flushed).toEqual([{ raceId: 'r1', type: 'race.sync' }]);
      });
      const backfilled = projector.projectCurrent(g);
      expect(backfilled.roleViews.racerA?.inputTokens).toBe(33);
      expect(backfilled.roleViews.racerA?.outputTokens).toBe(12);
      expect(backfilled.roleViews.racerA?.activity).toBe('cold activity');
      expect(readMessagesColdAsync).toHaveBeenCalledTimes(1);
      expect(getMessages).not.toHaveBeenCalled();
    } finally {
      coalescer.dispose();
    }
  });

  it('冷摘要在飞期间消息戳漂移会另起新飞行并保留全部监听', async () => {
    clearRaceViewModelCacheForTest();
    let stamp = 'summary-a';
    const pending: Array<(value: { messages: UnifiedMessage[]; stamp: string; resident: boolean }) => void> = [];
    const readMessagesColdAsync = vi.fn(
      () => new Promise<{ messages: UnifiedMessage[]; stamp: string; resident: boolean }>((resolve) => {
        pending.push(resolve);
      }),
    );
    const sessions: Partial<SessionQueryPort> = {
      metaOf: (id) => meta(id, 'idle'),
      isMessageResident: () => false,
      messageStampForRemote: () => stamp,
      getMessages: vi.fn((): UnifiedMessage[] => []),
      readMessagesColdAsync,
    };
    const flushed: Array<{ raceId: string; type: string }> = [];
    const coalescer = new RaceViewPushCoalescer({
      windowMs: 0,
      onFlush: (raceId, event) => flushed.push({ raceId, type: event.type }),
    });
    try {
      const projector = new RaceViewModelProjector(sessions, {
        onRoleSummaryResolved: (raceId) => coalescer.schedule(raceId, { type: 'race.sync' }),
      });
      const g = makeGroup({ sessions: { racerA: 'sa' } });
      projector.projectCurrent(g);
      expect(readMessagesColdAsync).toHaveBeenCalledTimes(1);

      stamp = 'summary-b';
      projector.projectCurrent(g);
      expect(readMessagesColdAsync).toHaveBeenCalledTimes(2);

      pending[0]!({ messages: [], stamp: 'c:summary-a', resident: false });
      await Promise.resolve();
      await Promise.resolve();
      expect(flushed).toEqual([]);
      pending[1]!({
        messages: [
          { kind: 'turn_end', id: 'te-b', turnId: 1, stopReason: 'end_turn', createdAt: 100, usage: { inputTokens: 55, outputTokens: 8 } },
          { kind: 'text', id: 'txt-b', turnId: 1, text: 'new activity', streaming: false, createdAt: 101 },
        ],
        stamp: 'c:summary-b',
        resident: false,
      });
      await vi.waitFor(() => {
        expect(flushed).toEqual([{ raceId: 'r1', type: 'race.sync' }]);
      });
      expect(projector.projectCurrent(g).roleViews.racerA?.inputTokens).toBe(55);
      expect(projector.projectCurrent(g).roleViews.racerA?.activity).toBe('new activity');
    } finally {
      coalescer.dispose();
    }
  });
});
