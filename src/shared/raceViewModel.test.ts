import { describe, expect, it } from 'vitest';

import type { RaceGroup } from './race';
import { fallbackRemoteGroupToViewModel, viewModelToRemoteRaceGroup } from './raceSnapshotSync';
import {
  activeRaceViewModelForSession,
  isHostRaceBadgeDismissed,
  buildRaceRoleViewModelFields,
  compareRaceViewModelPriority,
  computeRaceViewStaticMeta,
  findSessionRaceRole,
  raceViewModelsForSession,
  resolveRaceAdoptRacer,
  resolveRaceSurfaceActions,
  resolveTuneDialogRoles,
  type RaceViewModel,
} from './raceViewModel';

function makeGroup(overrides: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'r1',
    prompt: 'build a widget',
    cwd: '/repo',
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
    finalPlanVersion: 0,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    revision: 4,
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  };
}

function makeViewModel(groupOverrides: Partial<RaceGroup> = {}, vmOverrides: Partial<RaceViewModel> = {}): RaceViewModel {
  const g = makeGroup(groupOverrides);
  const meta = computeRaceViewStaticMeta(g);
  return {
    head: { producerEpoch: 1, seq: 1, revision: g.revision ?? 0 },
    id: g.id,
    prompt: g.prompt,
    parentSessionId: g.parentSessionId,
    stage: g.stage,
    circuitRank: meta.circuitRank,
    fillRank: meta.fillRank,
    stageClock: {
      running: !g.interrupted && !g.error && g.stage !== 'done' && g.stage !== 'config',
      elapsedMs: 1200,
      clockId: `${g.id}:${g.stage}`,
    },
    interrupted: g.interrupted,
    error: g.error,
    outcomeKind: meta.outcomeKind,
    delivered: g.delivered,
    running:
      g.stage !== 'done' &&
      g.stage !== 'config' &&
      !g.interrupted &&
      !g.error &&
      !meta.awaitingDecision &&
      !meta.awaitingFinalize &&
      !meta.needsAttention,
    needsAttention: meta.needsAttention,
    canResumeDirectly: meta.canResumeDirectly,
    awaitingDecision: meta.awaitingDecision,
    awaitingFinalize: meta.awaitingFinalize,
    preJudgeReviewing: meta.preJudgeReviewing,
    preJudgeMode: g.preJudgeMode,
    ...(meta.designateStrategy ? { designateStrategy: meta.designateStrategy } : {}),
    ...(meta.designateFallbackReason ? { designateFallbackReason: meta.designateFallbackReason } : {}),
    adoptStrategy: g.adopt?.strategy,
    annotationsCount: g.annotations.length,
    artifacts: meta.artifacts,
    finalPlanVersion: g.finalPlanVersion,
    hasFinalPlan: meta.hasFinalPlan,
    audit: g.audit ? { passed: g.audit.passed, issues: g.audit.issues, hasBody: Boolean(g.audit.body?.trim()) } : undefined,
    auditOverridden: g.auditOverridden,
    repairRound: g.repairRound,
    maxRepairRounds: g.maxRepairRounds,
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      racerC: { engine: 'claude', modelId: 'sonnet' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'dsh', modelId: 'm1', agentPreset: 'minimal', presetLocked: Boolean(g.sessions.builder) },
      auditor: { engine: 'omp', modelId: 'deepseek' },
    },
    sessions: g.sessions,
    eliminated: g.eliminated ?? [],
    availableRoles: meta.availableRoles,
    pitRoles: meta.pitRoles,
    roleViews: {
      racerA: buildRaceRoleViewModelFields({
        group: g,
        role: 'racerA',
        sessionId: g.sessions.racerA,
        status: 'running',
        backgroundPending: false,
        activity: 'thinking',
        finished: false,
        active: true,
      }),
      racerB: buildRaceRoleViewModelFields({
        group: g,
        role: 'racerB',
        sessionId: g.sessions.racerB,
        status: 'error',
        backgroundPending: false,
        activity: undefined,
        finished: false,
        active: true,
      }),
    },
    availableCommands: meta.availableCommands,
    banner: meta.banner,
    pill: {
      kind: g.error ? 'error' : g.interrupted ? 'interrupted' : 'running',
      action: g.error ? 'error' : g.interrupted ? 'resume' : 'open',
      shortAction: g.error ? 'error' : g.interrupted ? 'resume' : undefined,
      roleError: true,
    },
    noticeSignature: meta.noticeSignature,
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
    ...vmOverrides,
  };
}

describe('raceViewModel · resolveRaceSurfaceActions', () => {
  it('契约 94：error+interrupted 同在时，桌面 pill 单槽让位给 error，手机独立「继续」按钮仍可点', () => {
    const vm = makeViewModel(
      { interrupted: true, error: 'judge failed' },
      {
        pill: { kind: 'error', action: 'error', shortAction: 'error', roleError: true },
      },
    );
    const desktop = resolveRaceSurfaceActions(vm, { platform: 'desktop' });
    const mobile = resolveRaceSurfaceActions(vm, { platform: 'mobile' });

    expect(desktop.pill.kind).toBe('error');
    expect(desktop.pill.shortAction).toBe('error');
    expect(desktop.pill.showIndependentResume).toBe(false);

    expect(mobile.pill.kind).toBe('error');
    expect(mobile.pill.showIndependentResume).toBe(true);
  });

  it('手机端 roleError 升级 pill 为 error，桌面端保持主进程编排口径', () => {
    const vm = makeViewModel(
      {},
      {
        pill: { kind: 'error', action: 'error', shortAction: 'error', roleError: true },
      },
    );
    expect(resolveRaceSurfaceActions(vm, { platform: 'mobile' }).pill.kind).toBe('error');
    expect(resolveRaceSurfaceActions(vm, { platform: 'desktop' }).pill.kind).toBe('running');
  });

  it('契约 271：auditing 进行期手机端 AuditCard 隐藏让位，桌面端嵌入审计泳道；非 auditing 出现 verdict', () => {
    const auditing = makeViewModel({ stage: 'auditing' });
    expect(resolveRaceSurfaceActions(auditing, { platform: 'mobile' }).stageBody.auditCardMode).toBe('hidden');
    expect(resolveRaceSurfaceActions(auditing, { platform: 'desktop' }).stageBody.auditCardMode).toBe('embedded-lane');

    const withVerdict = makeViewModel({
      stage: 'done',
      delivered: true,
      audit: { passed: true, issues: [] },
    });
    expect(resolveRaceSurfaceActions(withVerdict, { platform: 'mobile' }).stageBody.auditCardMode).toBe('verdict');
    expect(resolveRaceSurfaceActions(withVerdict, { platform: 'desktop' }).stageBody.auditCardMode).toBe('verdict');
  });

  it('errorDismissed 为 true 时，halted 横幅接管顶栏让位', () => {
    const vm = makeViewModel({ interrupted: true, error: 'transient boom' });
    const before = resolveRaceSurfaceActions(vm, { platform: 'mobile', errorDismissed: false });
    const after = resolveRaceSurfaceActions(vm, { platform: 'mobile', errorDismissed: true });

    expect(before.banner.showError).toBe(true);
    expect(before.banner.showHalted).toBe(false);
    expect(after.banner.showError).toBe(false);
    expect(after.banner.showHalted).toBe(true);
  });

  it('契约 74/516：关键破坏性操作（重回规划/中止/人工放行/剔除）双端统一两步 3s 武装确认', () => {
    const vm = makeViewModel();
    const d = resolveRaceSurfaceActions(vm, { platform: 'desktop' }).stageBody;
    const m = resolveRaceSurfaceActions(vm, { platform: 'mobile' }).stageBody;
    expect(d.restartPlanningConfirmMode).toBe('two-step-3s');
    expect(d.abortConfirmMode).toBe('two-step-3s');
    expect(d.overrideConfirmMode).toBe('two-step-3s');
    expect(d.eliminateConfirmMode).toBe('two-step-3s');
    expect(m.restartPlanningConfirmMode).toBe('two-step-3s');
    expect(m.abortConfirmMode).toBe('two-step-3s');
    expect(m.overrideConfirmMode).toBe('two-step-3s');
    expect(m.eliminateConfirmMode).toBe('two-step-3s');
  });

  it('契约 73/271：preJudgeReviewing 仅在 judging 且非 off/designate 时生效；repairing 阶段 auditCardMode 为 verdict', () => {
    const planningWithPreJudge = computeRaceViewStaticMeta(
      makeGroup({ stage: 'planning', preJudgeMode: 'suggest' }),
    );
    expect(planningWithPreJudge.preJudgeReviewing).toBe(false);

    const designateJudging = computeRaceViewStaticMeta(
      makeGroup({ stage: 'judging', preJudgeMode: 'designate' }),
    );
    expect(designateJudging.preJudgeReviewing).toBe(false);
    expect(designateJudging.availableRoles).not.toContain('preJudge');
    expect(designateJudging.pitRoles).not.toContain('preJudge');

    const suggestJudging = computeRaceViewStaticMeta(
      makeGroup({ stage: 'judging', preJudgeMode: 'suggest' }),
    );
    expect(suggestJudging.preJudgeReviewing).toBe(true);
    expect(suggestJudging.availableRoles).toContain('preJudge');
    expect(suggestJudging.pitRoles).toContain('preJudge');

    const repairingVm = makeViewModel({ stage: 'repairing', audit: undefined });
    expect(resolveRaceSurfaceActions(repairingVm, { platform: 'mobile' }).stageBody.auditCardMode).toBe('verdict');
    expect(resolveRaceSurfaceActions(repairingVm, { platform: 'desktop' }).stageBody.auditCardMode).toBe('verdict');
  });

  it('正交状态与权限字段：backgroundPending 保持 running 且 builder 有会话即锁定 preset', () => {
    const g = makeGroup({
      stage: 'building',
      sessions: { racerA: 'sa', racerB: 'sb', builder: 'sbld' },
    });
    const bgRole = buildRaceRoleViewModelFields({
      group: g,
      role: 'builder',
      sessionId: 'sbld',
      status: 'idle',
      backgroundPending: true,
      activity: 'bg subagent',
      finished: false,
      active: true,
    });
    expect(bgRole.memberStatus).toBe('running');
    expect(bgRole.backgroundPending).toBe(true);
    expect(bgRole.presetLocked).toBe(true);
    expect(bgRole.canStop).toBe(true);

    const gPreFail = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      preJudgeSettled: true,
      sessions: { racerA: 'sa', racerB: 'sb', preJudge: 'sp' },
    });
    const preFail = buildRaceRoleViewModelFields({
      group: gPreFail,
      role: 'preJudge',
      sessionId: 'sp',
      status: 'running',
      backgroundPending: false,
      activity: 'timeout',
      finished: false,
      active: false,
    });
    expect(preFail.failed).toBe(true);
    expect(preFail.memberStatus).toBe('stopped');
    expect(preFail.canTune).toBe(true);
  });

  it('排序与归属过滤按待决策 > 异常/中断 > 进行中排布', () => {
    const running = makeViewModel({ id: 'run', updatedAt: 500 });
    const halted = makeViewModel({ id: 'halted', interrupted: true, updatedAt: 300 });
    const decision = makeViewModel({ id: 'dec', stage: 'judging', updatedAt: 100 });
    const sorted = [running, halted, decision].sort(compareRaceViewModelPriority);
    expect(sorted.map((r) => r.id)).toEqual(['dec', 'halted', 'run']);

    expect(raceViewModelsForSession([running], 'sa').map((r) => r.id)).toEqual(['run']);
    expect(activeRaceViewModelForSession([makeViewModel({ id: 'done', stage: 'done', delivered: true })], 'host-1')).toBeUndefined();
    expect(
      activeRaceViewModelForSession(
        [makeViewModel({ id: 'done-plan', stage: 'done', delivered: true, finalPlan: '# p', finalPlanVersion: 1 })],
        'host-1',
        { includeDeliveredWithPlan: true },
      )?.id,
    ).toBe('done-plan');
    expect(
      activeRaceViewModelForSession(
        [makeViewModel({ id: 'done-role', stage: 'done', delivered: true, sessions: { racerA: 'sa' } })],
        'sa',
        { includeRoleSession: true },
      )?.id,
    ).toBe('done-role');
  });

  it('findSessionRaceRole / resolveRaceAdoptRacer / resolveTuneDialogRoles(focusRole) 与非选手手机端重试', () => {
    const vm = makeViewModel({
      stage: 'auditing',
      adopt: { strategy: 'preferB' },
      sessions: { racerA: 'sa', auditor: 'saud' },
      roleAt: {},
    });
    expect(findSessionRaceRole(vm, 'saud')).toBe('auditor');
    expect(findSessionRaceRole(vm, 'host-1')).toBeUndefined();
    expect(findSessionRaceRole(undefined, 'sa')).toBeUndefined();

    expect(resolveRaceAdoptRacer(vm)).toBe('racerB');
    expect(resolveRaceAdoptRacer({ adoptStrategy: 'adoptA' })).toBe('racerA');
    expect(resolveRaceAdoptRacer({ adoptStrategy: 'adoptC' })).toBe('racerC');
    expect(resolveRaceAdoptRacer(undefined)).toBeNull();

    // 环节快捷 vs 预聚焦单角色（非法聚焦回落可调列表）
    expect(resolveTuneDialogRoles(vm, false)).toEqual(['auditor']);
    expect(resolveTuneDialogRoles(vm, true, 'builder')).toEqual(['builder']);
    expect(resolveTuneDialogRoles(vm, false, 'racerA')).toEqual(['auditor']);

    // judging + AI 初审开启：初审进入环节与总控列表并支持 focusRole；off / designate 自动过滤
    const judgingPreJudge = makeViewModel(
      { stage: 'judging', preJudgeMode: 'suggest' },
      {
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'kimi', modelId: 'k3' },
          racerC: { engine: 'claude', modelId: 'sonnet' },
          preJudge: { engine: 'kimi', modelId: 'k3' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
      },
    );
    expect(resolveTuneDialogRoles(judgingPreJudge, false)).toEqual([
      'racerA',
      'racerB',
      'racerC',
      'preJudge',
      'judge',
    ]);
    expect(resolveTuneDialogRoles(judgingPreJudge, false, 'preJudge')).toEqual(['preJudge']);
    expect(resolveTuneDialogRoles({ ...judgingPreJudge, preJudgeMode: 'off' }, true)).not.toContain('preJudge');
    expect(resolveTuneDialogRoles({ ...judgingPreJudge, preJudgeMode: 'designate' }, true)).not.toContain('preJudge');

    // 创建时未显式配 roles.preJudge、赛中切换为 suggest/auto 时，overall 调参列表回落 judge 暴露 preJudge
    const judgingPreJudgeFallback = makeViewModel(
      { stage: 'planning', preJudgeMode: 'off' },
      {
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'kimi', modelId: 'k3' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
      },
    );
    expect(resolveTuneDialogRoles(judgingPreJudgeFallback, true)).not.toContain('preJudge');
    expect(resolveTuneDialogRoles({ ...judgingPreJudgeFallback, preJudgeMode: 'auto' }, true)).toContain('preJudge');
    expect(resolveTuneDialogRoles({ ...judgingPreJudgeFallback, preJudgeMode: 'suggest' }, true)).toContain('preJudge');

    // 非选手停跑在手机端暴露 showRetry，桌面泳道不经此路径；运行中不暴露
    const stoppedAuditor = makeViewModel(
      { stage: 'auditing', interrupted: true, sessions: { auditor: 'saud' } },
      {
        roleViews: {
          auditor: buildRaceRoleViewModelFields({
            group: makeGroup({ stage: 'auditing', interrupted: true, sessions: { auditor: 'saud' } }),
            role: 'auditor',
            sessionId: 'saud',
            status: 'idle',
            backgroundPending: false,
            activity: undefined,
            finished: false,
            active: true,
          }),
        },
      },
    );
    expect(resolveRaceSurfaceActions(stoppedAuditor, { platform: 'mobile' }).laneHeader.auditor?.showRetry).toBe(true);
    expect(resolveRaceSurfaceActions(stoppedAuditor, { platform: 'desktop' }).laneHeader.auditor?.showRetry).toBe(false);
  });

  it('buildRaceRoleViewModelFields · settling=true 在 idle 时保持 running / canStop=true / canRetry=false', () => {
    const g = makeGroup({
      stage: 'planning',
      sessions: { racerA: 'sa', racerB: 'sb' },
    });
    const settlingRacer = buildRaceRoleViewModelFields({
      group: g,
      role: 'racerA',
      sessionId: 'sa',
      status: 'idle',
      backgroundPending: false,
      settling: true,
      activity: 'writing plan',
      finished: false,
      active: true,
    });
    expect(settlingRacer.memberStatus).toBe('running');
    expect(settlingRacer.canStop).toBe(true);
    expect(settlingRacer.canRetry).toBe(false);

    const interruptedRacer = buildRaceRoleViewModelFields({
      group: { ...g, interrupted: true },
      role: 'racerA',
      sessionId: 'sa',
      status: 'idle',
      backgroundPending: false,
      settling: true,
      activity: undefined,
      finished: false,
      active: true,
    });
    expect(interruptedRacer.memberStatus).toBe('stopped');
    expect(interruptedRacer.canStop).toBe(false);
    expect(interruptedRacer.canRetry).toBe(true);

    const erroredRacer = buildRaceRoleViewModelFields({
      group: g,
      role: 'racerA',
      sessionId: 'sa',
      status: 'error',
      backgroundPending: false,
      settling: true,
      activity: undefined,
      finished: false,
      active: true,
    });
    expect(erroredRacer.memberStatus).toBe('stopped');
    expect(erroredRacer.canStop).toBe(false);
    expect(erroredRacer.canRetry).toBe(true);
    expect(erroredRacer.terminalRoleState).toBeUndefined();
  });

  it('terminalRoleState 与 designateFallbackReason 正确透传到 RoleViewModel 与静态元信息', () => {
    const aborted = makeGroup({
      stage: 'done',
      outcome: 'aborted',
      delivered: false,
      designateFallbackReason: 'eliminated',
      sessions: { racerA: 'sa', racerB: 'sb' },
      artifacts: { planA: 'ok' },
    });
    expect(computeRaceViewStaticMeta(aborted).designateFallbackReason).toBe('eliminated');

    const roleA = buildRaceRoleViewModelFields({
      group: aborted,
      role: 'racerA',
      sessionId: 'sa',
      status: 'idle',
      backgroundPending: false,
      activity: undefined,
      finished: true,
      active: false,
    });
    const roleB = buildRaceRoleViewModelFields({
      group: aborted,
      role: 'racerB',
      sessionId: 'sb',
      status: 'idle',
      backgroundPending: false,
      activity: undefined,
      finished: true,
      active: false,
    });
    const roleC = buildRaceRoleViewModelFields({
      group: aborted,
      role: 'racerC',
      sessionId: undefined,
      status: undefined,
      backgroundPending: false,
      activity: undefined,
      finished: true,
      active: false,
    });
    expect(roleA.terminalRoleState).toBe('finished');
    expect(roleB.terminalRoleState).toBe('stopped');
    expect(roleC.terminalRoleState).toBe('skipped');
  });

  it('designateStrategy 与 isDesignatedTarget 精准投影且剔除目标选手时自动清除', () => {
    const designateC = makeGroup({
      stage: 'planning',
      preJudgeMode: 'designate',
      designateStrategy: 'preferC',
      sessions: { racerA: 'sa', racerB: 'sb', racerC: 'sc' },
    });
    expect(computeRaceViewStaticMeta(designateC).designateStrategy).toBe('preferC');

    const roleA = buildRaceRoleViewModelFields({
      group: designateC,
      role: 'racerA',
      sessionId: 'sa',
      status: 'running',
      backgroundPending: false,
      activity: undefined,
      finished: false,
      active: true,
    });
    const roleC = buildRaceRoleViewModelFields({
      group: designateC,
      role: 'racerC',
      sessionId: 'sc',
      status: 'running',
      backgroundPending: false,
      activity: undefined,
      finished: false,
      active: true,
    });
    expect(roleA.isDesignatedTarget).toBeUndefined();
    expect(roleC.isDesignatedTarget).toBe(true);

    // 剔除另一选手不影响指定目标 C
    const elimOther = { ...designateC, eliminated: ['racerA' as const] };
    expect(computeRaceViewStaticMeta(elimOther).designateStrategy).toBe('preferC');
    expect(
      buildRaceRoleViewModelFields({
        group: elimOther,
        role: 'racerC',
        sessionId: 'sc',
        status: 'running',
        backgroundPending: false,
        activity: undefined,
        finished: false,
        active: true,
      }).isDesignatedTarget,
    ).toBe(true);

    // 剔除被指定选手 C（含 reducer 清空及残留防守）均不再标记 isDesignatedTarget 与 designateStrategy
    const elimTarget = {
      ...designateC,
      eliminated: ['racerC' as const],
      preJudgeMode: 'off' as const,
      designateStrategy: undefined,
      designateFallbackReason: 'eliminated' as const,
    };
    const metaElim = computeRaceViewStaticMeta(elimTarget);
    expect(metaElim.designateStrategy).toBeUndefined();
    expect(metaElim.designateFallbackReason).toBe('eliminated');
    expect(
      buildRaceRoleViewModelFields({
        group: elimTarget,
        role: 'racerC',
        sessionId: 'sc',
        status: 'idle',
        backgroundPending: false,
        activity: undefined,
        finished: false,
        active: false,
      }).isDesignatedTarget,
    ).toBeUndefined();

    // 即使外部夹具残留 designateStrategy 但目标已在 eliminated 中，也必须互斥清零
    const staleDesignate = { ...designateC, eliminated: ['racerC' as const] };
    expect(computeRaceViewStaticMeta(staleDesignate).designateStrategy).toBeUndefined();
    expect(
      buildRaceRoleViewModelFields({
        group: staleDesignate,
        role: 'racerC',
        sessionId: 'sc',
        status: 'idle',
        backgroundPending: false,
        activity: undefined,
        finished: false,
        active: false,
      }).isDesignatedTarget,
    ).toBeUndefined();
  });

  it('P0-3 / P0-4 / NEW-P0-2：computeRaceViewStaticMeta 产出无路径 cwdGroupId，并在 revertingBuilder 时屏蔽续跑/调参/人工放行', () => {
    const g = makeGroup({
      cwd: '/repo/workspace-a/',
      stage: 'repairing',
      interrupted: true,
      revertingBuilder: true,
      audit: { passed: false, issues: ['x'] },
    });
    const meta = computeRaceViewStaticMeta(g);
    expect(meta.cwdGroupId).toMatch(/^cwd_[0-9a-f]{16}$/);
    expect(meta.cwdGroupId).toBe(computeRaceViewStaticMeta(makeGroup({ cwd: '/repo/workspace-a' })).cwdGroupId);
    expect(meta.canResumeDirectly).toBe(false);
    expect(meta.banner.tuneableRoles).toEqual([]);
    expect(meta.availableCommands).not.toContain('resume');
    expect(meta.availableCommands).not.toContain('overrideAudit');
    expect(meta.availableCommands).toContain('cancel');
  });

  it('P2-1：revertingBuilder=true 时双端 resolveRaceSurfaceActions 收起总控/调参/停角色/放行，resolveTuneDialogRoles 返回空集且跨端投影保真', () => {
    const g = makeGroup({
      stage: 'repairing',
      interrupted: false,
      revertingBuilder: true,
      sessions: { builder: 'sb', auditor: 'sa' },
      audit: { passed: false, issues: ['err'] },
    });
    const meta = computeRaceViewStaticMeta(g);
    const builderRv = buildRaceRoleViewModelFields({
      group: g,
      role: 'builder',
      sessionId: 'sb',
      status: 'running',
      backgroundPending: false,
      preparing: true,
      activity: undefined,
      finished: false,
      active: true,
    });
    const auditorRv = buildRaceRoleViewModelFields({
      group: g,
      role: 'auditor',
      sessionId: 'sa',
      status: 'idle',
      backgroundPending: false,
      activity: undefined,
      finished: false,
      active: false,
    });
    const vm: RaceViewModel = {
      head: { producerEpoch: 1, seq: 1, revision: 1 },
      id: g.id,
      prompt: g.prompt,
      stage: g.stage,
      circuitRank: meta.circuitRank,
      fillRank: meta.fillRank,
      stageClock: { running: false, elapsedMs: 0, clockId: 'r1:repairing' },
      revertingBuilder: true,
      running: true,
      needsAttention: meta.needsAttention,
      canResumeDirectly: meta.canResumeDirectly,
      awaitingDecision: meta.awaitingDecision,
      awaitingFinalize: meta.awaitingFinalize,
      preJudgeReviewing: meta.preJudgeReviewing,
      annotationsCount: 0,
      artifacts: meta.artifacts,
      finalPlanVersion: 1,
      hasFinalPlan: true,
      repairRound: 1,
      maxRepairRounds: 3,
      roles: {
        builder: { engine: 'dsh', modelId: 'm1' },
        auditor: { engine: 'omp', modelId: 'deepseek' },
      },
      sessions: g.sessions,
      eliminated: [],
      availableRoles: meta.availableRoles,
      pitRoles: meta.pitRoles,
      roleViews: { builder: builderRv, auditor: auditorRv },
      availableCommands: meta.availableCommands,
      banner: meta.banner,
      pill: { kind: 'running', action: 'open', roleError: false },
      noticeSignature: meta.noticeSignature,
      createdAt: g.createdAt,
      updatedAt: g.updatedAt,
    };

    for (const platform of ['desktop', 'mobile'] as const) {
      const surface = resolveRaceSurfaceActions(vm, { platform });
      expect(surface.topbar.canTuneOverall).toBe(false);
      expect(surface.topbar.canStopRace).toBe(true);
      expect(surface.topbar.showResume).toBe(false);
      expect(surface.banner.tuneableRoles).toEqual([]);
      expect(surface.stageBody.canOverrideAudit).toBe(false);
      expect(surface.laneHeader.builder?.showTune).toBe(false);
      expect(surface.laneHeader.builder?.showStop).toBe(false);
      expect(surface.laneHeader.auditor?.showTune).toBe(false);
    }
    expect(resolveTuneDialogRoles(vm, true)).toEqual([]);
    expect(resolveTuneDialogRoles(vm, false, 'builder')).toEqual([]);

    const remote = viewModelToRemoteRaceGroup(vm);
    expect(remote.revertingBuilder).toBe(true);
    const { viewModel: _omitted, ...legacyRemote } = remote;
    const restored = fallbackRemoteGroupToViewModel(legacyRemote);
    expect(restored.revertingBuilder).toBe(true);
    expect(resolveRaceSurfaceActions(restored, { platform: 'mobile' }).topbar.canTuneOverall).toBe(false);
  });
});

describe('raceViewModel · isHostRaceBadgeDismissed', () => {
  it('无隐藏签名或无赛马列表时恒返回 false', () => {
    const vm = makeViewModel({ id: 'r1', stage: 'building' }, { parentSessionId: 'host-1', noticeSignature: 'sig-1' });
    expect(isHostRaceBadgeDismissed({ r1: vm }, 'host-1', undefined, 'r1')).toBe(false);
    expect(isHostRaceBadgeDismissed({ r1: vm }, 'host-1', '', 'r1')).toBe(false);
    expect(isHostRaceBadgeDismissed(undefined, 'host-1', 'sig-1', 'r1')).toBe(false);
    expect(isHostRaceBadgeDismissed([], 'host-1', 'sig-1', 'r1')).toBe(false);
  });

  it('活跃 rail 目标的 noticeSignature 匹配时返回 true，签名推进变化后恢复 false', () => {
    const building = makeViewModel(
      { id: 'r1', stage: 'building' },
      { parentSessionId: 'host-1', noticeSignature: 'r1:building' },
    );
    expect(isHostRaceBadgeDismissed({ r1: building }, 'host-1', 'r1:building', 'r1')).toBe(true);
    expect(isHostRaceBadgeDismissed([building], 'host-1', 'r1:building', 'r1')).toBe(true);

    const auditing = makeViewModel(
      { id: 'r1', stage: 'auditing' },
      { parentSessionId: 'host-1', noticeSignature: 'r1:auditing' },
    );
    expect(isHostRaceBadgeDismissed({ r1: auditing }, 'host-1', 'r1:building', 'r1')).toBe(false);
  });

  it('同宿主多场赛马优先匹配 active rail 目标，新开未完结赛马后自动恢复可见', () => {
    const olderPlan = makeViewModel(
      { id: 'r-old', stage: 'done', delivered: true, finalPlan: '# plan', finalPlanVersion: 1, updatedAt: 100 },
      { parentSessionId: 'host-1', hasFinalPlan: true, noticeSignature: 'r-old:done-plan:1' },
    );
    const newerPlainDone = makeViewModel(
      { id: 'r-new-plain', stage: 'done', delivered: true, updatedAt: 200 },
      { parentSessionId: 'host-1', hasFinalPlan: false, noticeSignature: 'r-new-plain:done' },
    );
    // 虽 latestRaceId 为 r-new-plain，但 rail 展示的是 olderPlan，隐藏 olderPlan 后徽标应随同收起
    expect(
      isHostRaceBadgeDismissed(
        { 'r-old': olderPlan, 'r-new-plain': newerPlainDone },
        'host-1',
        'r-old:done-plan:1',
        'r-new-plain',
      ),
    ).toBe(true);

    // 新发起一场进行中的赛马后，rail 目标切换为新场，旧场隐藏签名自动失效
    const freshRunning = makeViewModel(
      { id: 'r-fresh', stage: 'planning', updatedAt: 300 },
      { parentSessionId: 'host-1', noticeSignature: 'r-fresh:planning' },
    );
    expect(
      isHostRaceBadgeDismissed(
        { 'r-old': olderPlan, 'r-fresh': freshRunning },
        'host-1',
        'r-old:done-plan:1',
        'r-fresh',
      ),
    ).toBe(false);
  });

  it('rail 无活跃目标（如已完结无方案）时回退比对 latestRaceId 的通知签名', () => {
    const doneNoPlan = makeViewModel(
      { id: 'r1', stage: 'done', delivered: true, updatedAt: 200 },
      { parentSessionId: 'host-1', hasFinalPlan: false, needsAttention: false, noticeSignature: 'r1:done-v1' },
    );
    expect(isHostRaceBadgeDismissed({ r1: doneNoPlan }, 'host-1', 'r1:done-v1', 'r1')).toBe(true);
    expect(isHostRaceBadgeDismissed({ r1: doneNoPlan }, 'host-1', 'r1:building', 'r1')).toBe(false);
    expect(isHostRaceBadgeDismissed({ r1: doneNoPlan }, 'host-2', 'r1:done-v1', 'r1')).toBe(false);
  });
});
