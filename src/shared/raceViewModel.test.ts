import { describe, expect, it } from 'vitest';

import type { RaceGroup } from './race';
import {
  activeRaceViewModelForSession,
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

  it('契约 74/516：手机维持两步 3s 武装确认，桌面中止/放行直连、剔除共守 3s 武装确认', () => {
    const vm = makeViewModel();
    const d = resolveRaceSurfaceActions(vm, { platform: 'desktop' }).stageBody;
    const m = resolveRaceSurfaceActions(vm, { platform: 'mobile' }).stageBody;
    expect(d.abortConfirmMode).toBe('direct');
    expect(d.overrideConfirmMode).toBe('direct');
    expect(d.eliminateConfirmMode).toBe('two-step-3s');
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
  });
});
