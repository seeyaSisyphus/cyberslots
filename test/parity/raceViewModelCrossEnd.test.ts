/**
 * 赛马双端跨层一致性（Cross-End Conformance）测试：
 * 从真实主进程 `buildRaceViewModel` + 远程 `toRemoteRaceGroup` 出发，遍历
 * `stage × role × surface × platform` 全矩阵验证 `resolveRaceSurfaceActions`、
 * 正交 `backgroundPending` / `preJudgeFailed`、走针时钟、横幅让位、单调快照消费
 * 以及契约 271 / 94 / 74 / 516 / 569 / 339 的跨端故意差异边界。
 */

import { describe, expect, it } from 'vitest';
import {
  RACE_ROLES,
  allTuneableRoles,
  raceCwdGroupId,
  sameCwdActiveRaces,
  tuneableRolesForStage,
  type RaceAdoptStrategy,
  type RaceGroup,
  type RacePreJudgeMode,
  type RaceRole,
  type RaceStage,
} from '@shared/race';
import { raceCommandAllowed } from '@shared/raceMachine';
import { applyRaceTransition, createInitialRaceRuntimeState } from '@shared/raceReducer';
import { preJudgeVisible, racePitRolesForStage } from '@shared/raceRoleState';
import {
  pitRolesForStageView,
  resolveRaceSurfaceActions,
  resolveTuneDialogRoles,
  type RaceSurfacePlatform,
  type RaceViewModel,
} from '@shared/raceViewModel';
import { fallbackRemoteGroupToViewModel, viewModelToRemoteRaceGroup } from '@shared/raceSnapshotSync';
import { makeTestRaceViewModel, toTestRemoteRaceGroup } from '../raceViewModelFixture';
import type { SessionQueryPort } from '../../src/main/app/sessionPort';
import { buildRaceViewModel, clearRaceViewModelCacheForTest } from '../../src/main/race/raceViewModel';
import { toRemoteRaceGroup } from '../../src/main/remote/raceProjection';
import type { RemoteRaceUpdatedEvent } from '../../src/shared/remote';
import {
  applyRacePullSingle,
  reduceRaceUpdatedPush,
  type MobileRaceStateSlice,
} from '../../mobile/src/store/raceSnapshotReducer';
import type { SessionMeta } from '@shared/types';

const ALL_STAGES: readonly RaceStage[] = [
  'config',
  'planning',
  'rebuttal',
  'judging',
  'building',
  'auditing',
  'repairing',
  'done',
];

function makeGroup(overrides: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-parity-1',
    prompt: 'Implement cross-end conformance harness',
    cwd: '/repo/project',
    parentSessionId: 'host-session-1',
    stage: 'planning',
    revision: 3,
    stageAt: 1_000,
    repairRound: 0,
    maxRepairRounds: 2,
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'claude', modelId: 'opus' },
    },
    sessions: {
      racerA: 's-racerA',
      racerB: 's-racerB',
      judge: 's-judge',
      builder: 's-builder',
      auditor: 's-auditor',
    },
    artifacts: {},
    annotations: [],
    finalPlanVersion: 0,
    createdAt: 900,
    updatedAt: 2_000,
    ...overrides,
  };
}

function makeSessionPort(
  statuses: Partial<Record<RaceRole, SessionMeta['status']>> = {},
): Partial<SessionQueryPort> {
  const metas = new Map<string, SessionMeta>();
  const roles: RaceRole[] = ['racerA', 'racerB', 'racerC', 'judge', 'builder', 'auditor', 'preJudge'];
  for (const role of roles) {
    const status = statuses[role];
    if (!status) continue;
    const id = `s-${role}`;
    metas.set(id, {
      id,
      engine: 'codex',
      cwd: '/repo/project',
      title: role,
      status,
      chatMode: 'work',
      permissionMode: 'default',
      planMode: false,
      pinned: false,
      createdAt: 900,
      updatedAt: 2_000,
      modelId: 'gpt-5',
    });
  }
  return {
    metaOf: (id: string) => metas.get(id),
    getMessages: () => [],
  };
}

function buildPair(
  group: RaceGroup,
  sessions: Partial<SessionQueryPort>,
  opts?: { isAwaitingBgDrain?: (sessionId: string) => boolean; now?: () => number },
): { desktop: RaceViewModel; mobile: RaceViewModel<string> } {
  clearRaceViewModelCacheForTest();
  const head = { producerEpoch: 1, seq: 7, revision: group.revision ?? 0 };
  const desktop = buildRaceViewModel(group, sessions, {
    includeBodies: true,
    workspace: 'project',
    head,
    isAwaitingBgDrain: opts?.isAwaitingBgDrain,
    now: opts?.now,
  });
  const remote = toRemoteRaceGroup(
    group,
    sessions,
    opts?.isAwaitingBgDrain,
    undefined,
    head,
  );
  if (!remote.viewModel) throw new Error('expected remote.viewModel to be populated');
  return { desktop, mobile: remote.viewModel };
}

describe('RaceViewModel cross-end parity & action matrix (P2.3)', () => {
  it('keeps authoritative projection consistent across all 8 stages while stripping private bodies/cwd remotely', () => {
    for (const stage of ALL_STAGES) {
      const postJudge =
        stage === 'building' || stage === 'auditing' || stage === 'repairing' || stage === 'done';
      const g = makeGroup({
        stage,
        artifacts: { planA: '# Plan A', planB: '# Plan B' },
        finalPlan: postJudge ? '# Final' : undefined,
        finalPlanVersion: stage === 'done' ? 1 : 0,
        adopt: postJudge ? { strategy: 'preferA' } : undefined,
        audit:
          stage === 'repairing'
            ? { passed: false, issues: ['missing test'], body: 'full audit markdown' }
            : undefined,
        outcome: stage === 'done' ? 'delivered' : undefined,
        delivered: stage === 'done' ? true : undefined,
      });
      const sessions = makeSessionPort({
        racerA: stage === 'planning' || stage === 'rebuttal' ? 'running' : 'idle',
        racerB: stage === 'planning' || stage === 'rebuttal' ? 'running' : 'idle',
        judge: stage === 'judging' ? 'running' : 'idle',
        builder: stage === 'building' || stage === 'repairing' ? 'running' : 'idle',
        auditor: stage === 'auditing' ? 'running' : 'idle',
      });

      const { desktop, mobile } = buildPair(g, sessions, { now: () => 5_000 });
      expect(desktop.cwd).toBe('/repo/project');
      expect(desktop.workspace).toBe('project');
      expect(desktop.bodies?.artifacts?.planA).toBe('# Plan A');

      expect(mobile.cwd).toBeUndefined();
      expect(mobile.workspace).toBeUndefined();
      expect(mobile.bodies).toBeUndefined();

      expect(mobile.stage).toBe(desktop.stage);
      expect(mobile.pitRoles).toEqual(desktop.pitRoles);
      expect(mobile.availableCommands).toEqual(desktop.availableCommands);
      expect(mobile.running).toBe(desktop.running);
      expect(mobile.outcomeKind).toBe(desktop.outcomeKind);
      expect(mobile.stageClock.clockId).toBe(`${g.id}:${stage}`);

      const dActions = resolveRaceSurfaceActions(desktop, { platform: 'desktop' });
      const mActions = resolveRaceSurfaceActions(mobile, { platform: 'mobile' });

      expect(dActions.stageBody.primaryStage).toBe(stage);
      expect(mActions.stageBody.primaryStage).toBe(stage);
      expect(dActions.topbar.canStopRace).toBe(mActions.topbar.canStopRace);
      expect(dActions.stageBody.canFinalize).toBe(mActions.stageBody.canFinalize);
      expect(dActions.stageBody.canAdopt).toBe(mActions.stageBody.canAdopt);
      expect(dActions.stageBody.restartPlanningConfirmMode).toBe('two-step-3s');
      expect(mActions.stageBody.restartPlanningConfirmMode).toBe('two-step-3s');
      expect(dActions.stageBody.eliminateConfirmMode).toBe('two-step-3s');
      expect(mActions.stageBody.eliminateConfirmMode).toBe('two-step-3s');
      expect(dActions.stageBody.abortConfirmMode).toBe('two-step-3s');
      expect(mActions.stageBody.abortConfirmMode).toBe('two-step-3s');
      expect(dActions.stageBody.overrideConfirmMode).toBe('two-step-3s');
      expect(mActions.stageBody.overrideConfirmMode).toBe('two-step-3s');

      if (stage === 'auditing') {
        // 契约 271 刻意差异：auditing 阶段手机让位，桌面嵌入审计泳道
        expect(dActions.stageBody.auditCardMode).toBe('embedded-lane');
        expect(mActions.stageBody.auditCardMode).toBe('hidden');
      } else if (stage === 'repairing') {
        expect(dActions.stageBody.auditCardMode).toBe('verdict');
        expect(mActions.stageBody.auditCardMode).toBe('verdict');
      }
    }
  });

  it('preserves orthogonal backgroundPending and preJudgeFailed state + steer/stop affordances', () => {
    const baseNow = Date.now();
    const g = makeGroup({
      stage: 'building',
      preJudgeMode: 'suggest',
      preJudgeSettled: true,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'claude', modelId: 'opus' },
        preJudge: { engine: 'kimi', modelId: 'k3' },
      },
      sessions: {
        racerA: 's-racerA',
        racerB: 's-racerB',
        judge: 's-judge',
        builder: 's-builder',
        auditor: 's-auditor',
        preJudge: 's-preJudge',
      },
      roleAt: {
        builder: baseNow - 3_000,
      },
      stats: {
        building: { durationMs: 4_000, inputTokens: 100, outputTokens: 200, roleDurations: { builder: 2_500 } },
      },
    });
    const sessions = makeSessionPort({ builder: 'idle', preJudge: 'error' });
    const { desktop, mobile } = buildPair(g, sessions, {
      isAwaitingBgDrain: (sid) => sid === 's-builder',
      now: () => baseNow,
    });

    for (const vm of [desktop, mobile]) {
      const builderView = vm.roleViews.builder;
      expect(builderView?.memberStatus).toBe('running');
      expect(builderView?.backgroundPending).toBe(true);
      if (vm === desktop) {
        expect(builderView?.stageRoleDurationMs).toBe(5_500);
      } else {
        expect(builderView?.stageRoleDurationMs).toBeGreaterThanOrEqual(5_500);
      }
      expect(vm.stageClock.clockId).toBe(`${g.id}:building`);

      const actions = resolveRaceSurfaceActions(vm, { platform: vm === desktop ? 'desktop' : 'mobile' });
      expect(actions.laneHeader.builder?.showStop).toBe(true);
      expect(actions.laneHeader.builder?.showSteer).toBe(true);
    }

    // preJudgeFailed (preJudgeSettled=true without recommendation) keeps memberStatus='stopped' and failed=true (Contract 339)
    const gJudging = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      preJudgeSettled: true,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'claude', modelId: 'opus' },
        preJudge: { engine: 'kimi', modelId: 'k3' },
      },
      sessions: {
        racerA: 's-racerA',
        racerB: 's-racerB',
        judge: 's-judge',
        builder: 's-builder',
        auditor: 's-auditor',
        preJudge: 's-preJudge',
      },
    });
    const pairJudging = buildPair(gJudging, makeSessionPort({ judge: 'idle', preJudge: 'error' }));
    for (const vm of [pairJudging.desktop, pairJudging.mobile]) {
      expect(vm.roleViews.preJudge?.memberStatus).toBe('stopped');
      expect(vm.roleViews.preJudge?.failed).toBe(true);
      expect(vm.roleViews.preJudge?.canTune).toBe(true);
    }
  });

  it('implements Contract 94 pill escalation difference and banner error/halted yield on dismiss', () => {
    const g = makeGroup({
      stage: 'planning',
      interrupted: true,
      error: 'racerA API quota exhausted',
    });
    const sessions = makeSessionPort({ racerA: 'error', racerB: 'idle' });
    const { desktop, mobile } = buildPair(g, sessions, { now: () => 5_000 });

    const dErrOpen = resolveRaceSurfaceActions(desktop, { platform: 'desktop', errorDismissed: false });
    const mErrOpen = resolveRaceSurfaceActions(mobile, { platform: 'mobile', errorDismissed: false });
    expect(dErrOpen.banner.showError).toBe(true);
    expect(dErrOpen.banner.showHalted).toBe(false);
    expect(mErrOpen.banner.showError).toBe(true);
    expect(mErrOpen.banner.showHalted).toBe(false);

    const dErrDismissed = resolveRaceSurfaceActions(desktop, { platform: 'desktop', errorDismissed: true });
    const mErrDismissed = resolveRaceSurfaceActions(mobile, { platform: 'mobile', errorDismissed: true });
    expect(dErrDismissed.banner.showError).toBe(false);
    expect(dErrDismissed.banner.showHalted).toBe(true);
    expect(mErrDismissed.banner.showError).toBe(false);
    expect(mErrDismissed.banner.showHalted).toBe(true);

    // 无顶层 error 但有单角色 status='error' 时验证契约 94
    const roleErrGroup = makeGroup({ stage: 'planning', interrupted: false });
    const pair2 = buildPair(roleErrGroup, makeSessionPort({ racerA: 'error', racerB: 'running' }));
    const dPill = resolveRaceSurfaceActions(pair2.desktop, { platform: 'desktop' }).pill;
    const mPill = resolveRaceSurfaceActions(pair2.mobile, { platform: 'mobile' }).pill;
    expect(dPill.kind).toBe('running');
    expect(mPill.kind).toBe('error');
    expect(mPill.shortAction).toBe('error');

    // 打断且无独立顶层 error 时验证手机端独立继续按钮保留（桌面端让位给 go-handle）
    const interruptedOnly = makeGroup({ stage: 'planning', interrupted: true });
    const pair3 = buildPair(interruptedOnly, makeSessionPort({ racerA: 'idle', racerB: 'idle' }));
    const platforms: RaceSurfacePlatform[] = ['desktop', 'mobile'];
    const [dInt, mInt] = platforms.map((p) =>
      resolveRaceSurfaceActions(p === 'desktop' ? pair3.desktop : pair3.mobile, { platform: p }),
    );
    expect(dInt.pill.showIndependentResume).toBe(false);
    expect(mInt.pill.showIndependentResume).toBe(true);
  });

  it('applies snapshots monotonically across duplicate, stale, gap, and producerEpoch re-anchor events', () => {
    const sessions = makeSessionPort({ racerA: 'running', racerB: 'running' });
    const g1 = makeGroup({ stage: 'planning', revision: 1 });
    const remote1 = toRemoteRaceGroup(g1, sessions, undefined, undefined, {
      producerEpoch: 1,
      seq: 1,
      revision: 1,
    });
    let slice: MobileRaceStateSlice = { races: [], raceViewModels: {}, raceCursors: {} };
    slice = applyRacePullSingle(slice, remote1);
    expect(slice.raceCursors['race-parity-1']).toEqual({ producerEpoch: 1, seq: 1, revision: 1 });

    // Stale seq=1 duplicate pushed -> ignored, cursor preserved, no gap pull
    const evDup: RemoteRaceUpdatedEvent = {
      raceId: 'race-parity-1',
      event: { type: 'race.stage', stage: 'planning' },
      race: remote1,
      producerEpoch: 1,
      seq: 1,
      revision: 1,
    };
    const dupRes = reduceRaceUpdatedPush(slice, evDup);
    expect(dupRes.fetchRaceId).toBeUndefined();
    expect(dupRes.refetchAll).toBeUndefined();
    expect(dupRes.nextState).toBeUndefined();

    // Out-of-order seq=3 arrives while at seq=1 -> gap triggers targeted fetchRaceId
    const remote3 = toRemoteRaceGroup(
      makeGroup({ stage: 'rebuttal', revision: 3 }),
      sessions,
      undefined,
      undefined,
      { producerEpoch: 1, seq: 3, revision: 3 },
    );
    const gapRes = reduceRaceUpdatedPush(slice, {
      raceId: 'race-parity-1',
      event: { type: 'race.stage', stage: 'rebuttal' },
      race: remote3,
      producerEpoch: 1,
      seq: 3,
      revision: 3,
    });
    expect(gapRes.fetchRaceId).toBe('race-parity-1');
    expect(gapRes.nextState).toBeUndefined();

    // Higher producerEpoch=2 with seq=1 -> re-anchors cleanly without gap
    const remoteNewEpoch = toRemoteRaceGroup(
      makeGroup({ stage: 'judging', revision: 4 }),
      sessions,
      undefined,
      undefined,
      { producerEpoch: 2, seq: 1, revision: 4 },
    );
    const epochRes = reduceRaceUpdatedPush(slice, {
      raceId: 'race-parity-1',
      event: { type: 'race.stage', stage: 'judging' },
      race: remoteNewEpoch,
      producerEpoch: 2,
      seq: 1,
      revision: 4,
    });
    expect(epochRes.fetchRaceId).toBeUndefined();
    expect(epochRes.nextState?.raceCursors['race-parity-1']).toEqual({
      producerEpoch: 2,
      seq: 1,
      revision: 4,
    });
    expect(epochRes.nextState?.raceViewModels['race-parity-1']?.stage).toBe('judging');
  });

  it('done 阶段下 desktop buildRaceViewModel 与 fallbackRemoteGroupToViewModel 的 terminalRoleState 同源一致', () => {
    const doneAborted = makeGroup({
      stage: 'done',
      outcome: 'aborted',
      delivered: false,
      sessions: { racerA: 'sa', racerB: 'sb' },
      artifacts: { planA: 'Plan A ready' },
    });
    const sessions = {
      getMeta: () => undefined,
      getMessages: () => [],
    };
    const desktop = buildRaceViewModel(doneAborted, sessions, { now: () => 2000 });
    const remote = toRemoteRaceGroup(doneAborted, sessions, undefined, undefined, {
      producerEpoch: 1,
      seq: 1,
      revision: 1,
    });
    const { viewModel: _drop, ...legacyRemote } = remote;
    const fallback = fallbackRemoteGroupToViewModel(legacyRemote);

    expect(desktop.roleViews.racerA?.terminalRoleState).toBe('finished');
    expect(desktop.roleViews.racerB?.terminalRoleState).toBe('stopped');
    expect(desktop.roleViews.racerC?.terminalRoleState).toBe('skipped');
    expect(fallback.roleViews.racerA?.terminalRoleState).toBe(desktop.roleViews.racerA?.terminalRoleState);
    expect(fallback.roleViews.racerB?.terminalRoleState).toBe(desktop.roleViews.racerB?.terminalRoleState);
    expect(fallback.roleViews.racerC?.terminalRoleState).toBe(desktop.roleViews.racerC?.terminalRoleState);
  });
});

describe('G-RACE-3 · 跨端完备性不变量（No-Dead-End / Mode-Role 隔离 / 剔除互斥 / 终态三态 / 只读禁写）', () => {
  it('No-Dead-End：任意可达非终态在桌面与手机端均有 >=1 个可用推进/恢复/取消出口，undelivered 可放行，其余终态零写命令', () => {
    const activeStages: readonly RaceStage[] = ['planning', 'rebuttal', 'judging', 'building', 'auditing', 'repairing'];
    const modes: readonly RacePreJudgeMode[] = ['off', 'suggest', 'designate', 'auto'];

    for (const stage of activeStages) {
      for (const preJudgeMode of modes) {
        for (const interrupted of [false, true]) {
          const judgingVariants: Array<{ adopt?: { strategy: RaceAdoptStrategy }; finalPlan?: string }> =
            stage === 'judging'
              ? [
                  {},
                  { adopt: { strategy: 'adoptA' } },
                  { adopt: { strategy: 'adoptA' }, finalPlan: '# Final Plan' },
                ]
              : [
                  {
                    adopt: stage === 'building' || stage === 'auditing' || stage === 'repairing' ? { strategy: 'adoptA' } : undefined,
                    finalPlan: stage === 'building' || stage === 'auditing' || stage === 'repairing' ? '# Final Plan' : undefined,
                  },
                ];

          for (const variant of judgingVariants) {
            const g = makeGroup({
              stage,
              preJudgeMode,
              interrupted,
              ...(interrupted ? { error: 'transient stop' } : {}),
              ...variant,
              audit: stage === 'repairing' ? { passed: false, issues: ['i1'], body: 'FAIL' } : undefined,
              sessions: {
                racerA: 's-racerA',
                racerB: 's-racerB',
                judge: 's-judge',
                builder: 's-builder',
                auditor: 's-auditor',
              },
            });
            const sessions = makeSessionPort({
              racerA: interrupted ? 'idle' : 'running',
              racerB: 'idle',
              judge: stage === 'judging' && !interrupted ? 'running' : 'idle',
              builder: stage === 'building' || stage === 'repairing' ? 'running' : 'idle',
              auditor: stage === 'auditing' ? 'running' : 'idle',
            });
            const { desktop, mobile } = buildPair(g, sessions, { now: () => 5_000 });

            expect(desktop.availableCommands.length).toBeGreaterThanOrEqual(1);
            expect(mobile.availableCommands).toEqual(desktop.availableCommands);

            for (const platform of ['desktop', 'mobile'] as const satisfies readonly RaceSurfacePlatform[]) {
              const vm = platform === 'desktop' ? desktop : mobile;
              const surface = resolveRaceSurfaceActions(vm, { platform });
              const hasActionableExit =
                surface.topbar.canStopRace ||
                surface.topbar.showResume ||
                surface.banner.showResume ||
                surface.stageBody.canAdopt ||
                surface.stageBody.canFinalize ||
                surface.stageBody.canRerunJudge ||
                surface.stageBody.canRestartPlanning ||
                surface.stageBody.canOverrideAudit;
              expect(hasActionableExit, `${stage}/${preJudgeMode}/${String(interrupted)}`).toBe(true);
            }
          }
        }
      }
    }

    // 终态 undelivered 允许 overrideAudit + reopen；delivered / overridden / aborted 零可用命令
    const undelivered = makeGroup({
      stage: 'done',
      outcome: 'undelivered',
      delivered: false,
      audit: { passed: false, issues: ['missing test'], body: 'FAIL' },
      repairRound: 2,
      maxRepairRounds: 2,
    });
    const undelivPair = buildPair(undelivered, makeSessionPort({}), { now: () => 5_000 });
    expect(undelivPair.desktop.availableCommands).toEqual(['overrideAudit', 'reopen']);
    expect(undelivPair.mobile.availableCommands).toEqual(['overrideAudit', 'reopen']);
    expect(resolveRaceSurfaceActions(undelivPair.desktop, { platform: 'desktop' }).stageBody.canOverrideAudit).toBe(true);
    expect(resolveRaceSurfaceActions(undelivPair.mobile, { platform: 'mobile' }).stageBody.canOverrideAudit).toBe(true);
    expect(resolveRaceSurfaceActions(undelivPair.desktop, { platform: 'desktop' }).stageBody.canReopen).toBe(true);
    expect(resolveRaceSurfaceActions(undelivPair.mobile, { platform: 'mobile' }).stageBody.canReopen).toBe(true);

    for (const outcome of ['delivered', 'overridden', 'aborted'] as const) {
      const doneGroup = makeGroup({
        stage: 'done',
        outcome,
        delivered: outcome !== 'aborted',
        auditOverridden: outcome === 'overridden',
      });
      const donePair = buildPair(doneGroup, makeSessionPort({}), { now: () => 5_000 });
      expect(donePair.desktop.availableCommands).toEqual([]);
      expect(donePair.mobile.availableCommands).toEqual([]);
    }
  });

  it('Mode-Role 严格隔离：preJudgeMode 为 off 或 designate 时双端严格排除 preJudge（availableRoles / pitRoles / roleViews / tuneable）', () => {
    const offModes: readonly RacePreJudgeMode[] = ['off', 'designate'];
    for (const stage of ALL_STAGES) {
      for (const preJudgeMode of offModes) {
        const g = makeGroup({
          stage,
          preJudgeMode,
          designateStrategy: preJudgeMode === 'designate' ? 'adoptA' : undefined,
        });
        const sessions = makeSessionPort({ racerA: 'idle', racerB: 'idle', judge: 'idle', builder: 'idle', auditor: 'idle' });
        const { desktop, mobile } = buildPair(g, sessions, { now: () => 5_000 });

        for (const vm of [desktop, mobile]) {
          expect(vm.availableRoles).not.toContain('preJudge');
          expect(vm.pitRoles).not.toContain('preJudge');
          expect(vm.roleViews.preJudge).toBeUndefined();
          expect(vm.banner.tuneableRoles).not.toContain('preJudge');
          expect(vm.preJudgeReviewing).toBe(false);
          expect(resolveTuneDialogRoles(vm, false)).not.toContain('preJudge');
          expect(resolveTuneDialogRoles(vm, true)).not.toContain('preJudge');
          for (const viewStage of ALL_STAGES) {
            expect(pitRolesForStageView(vm, viewStage)).not.toContain('preJudge');
          }
        }

        // 即使旧/脏数据里残留 roles.preJudge，调校面与状态机准入在 off/designate 下仍严格隔离 preJudge
        const gWithStaleRole = makeGroup({
          stage,
          preJudgeMode,
          designateStrategy: preJudgeMode === 'designate' ? 'adoptA' : undefined,
          roles: { ...g.roles, preJudge: { engine: 'kimi', modelId: 'k3' } },
        });
        const stalePair = buildPair(gWithStaleRole, sessions, { now: () => 5_000 });
        for (const vm of [stalePair.desktop, stalePair.mobile]) {
          expect(vm.pitRoles).not.toContain('preJudge');
          expect(vm.banner.tuneableRoles).not.toContain('preJudge');
          expect(resolveTuneDialogRoles(vm, false)).not.toContain('preJudge');
          expect(resolveTuneDialogRoles(vm, true)).not.toContain('preJudge');
          expect(vm.roleViews.preJudge?.canTune ?? false).toBe(false);
        }
        expect(raceCommandAllowed(gWithStaleRole, { type: 'updateRole', role: 'preJudge' }).ok).toBe(false);
        expect(preJudgeVisible(gWithStaleRole)).toBe(false);
        expect(racePitRolesForStage(gWithStaleRole, 'judging')).not.toContain('preJudge');
      }
    }

    // 显式对比：suggest / auto 在 judging 阶段正常投影 preJudge 并放行调参（tuneableRolesForStage / allTuneableRoles）
    expect(tuneableRolesForStage('judging')).toContain('preJudge');
    expect(allTuneableRoles('planning')).toContain('preJudge');
    for (const activeMode of ['suggest', 'auto'] as const) {
      const g = makeGroup({
        stage: 'judging',
        preJudgeMode: activeMode,
        roles: { ...makeGroup().roles, preJudge: { engine: 'kimi', modelId: 'k3' } },
        sessions: { ...makeGroup().sessions, preJudge: 's-preJudge' },
      });
      const pair = buildPair(g, makeSessionPort({ judge: 'idle', preJudge: 'running' }), { now: () => 5_000 });
      for (const vm of [pair.desktop, pair.mobile]) {
        expect(vm.availableRoles).toContain('preJudge');
        expect(vm.pitRoles).toContain('preJudge');
        expect(vm.roleViews.preJudge).toBeDefined();
        expect(vm.banner.tuneableRoles).toContain('preJudge');
        expect(resolveTuneDialogRoles(vm, false)).toContain('preJudge');
        expect(resolveTuneDialogRoles(vm, true)).toContain('preJudge');
      }
    }
  });

  it('Eliminated-Strategy 互斥与 designateFallbackReason 跨端投影一致', () => {
    const initial = makeGroup({
      stage: 'planning',
      preJudgeMode: 'designate',
      designateStrategy: 'preferC',
      designateComment: 'trust C',
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        racerC: { engine: 'claude', modelId: 'sonnet' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'claude', modelId: 'opus' },
      },
      sessions: { racerA: 's-racerA', racerB: 's-racerB', racerC: 's-racerC' },
    });
    const rt = createInitialRaceRuntimeState(initial);

    // 未剔除前：目标选手 C 携带 isDesignatedTarget=true 与 designateStrategy='preferC'
    const pairInitial = buildPair(initial, makeSessionPort({ racerA: 'running', racerB: 'running', racerC: 'running' }));
    for (const vm of [pairInitial.desktop, pairInitial.mobile]) {
      expect(vm.designateStrategy).toBe('preferC');
      expect(vm.roleViews.racerC?.isDesignatedTarget).toBe(true);
      expect(vm.roleViews.racerA?.isDesignatedTarget).toBeUndefined();
      expect(vm.roleViews.racerB?.isDesignatedTarget).toBeUndefined();
    }

    // 剔除未指定选手 A：保留 designateStrategy，不落 designateFallbackReason
    const elimA = applyRaceTransition(initial, rt, { type: 'racer.eliminate', role: 'racerA' }, { now: 2_500 });
    expect(elimA.changed).toBe(true);
    const pairA = buildPair(elimA.record, makeSessionPort({ racerB: 'running', racerC: 'running' }));
    expect(pairA.desktop.designateFallbackReason).toBeUndefined();
    expect(pairA.mobile.designateFallbackReason).toBeUndefined();
    expect(pairA.desktop.preJudgeMode).toBe('designate');
    expect(pairA.mobile.preJudgeMode).toBe('designate');
    expect(pairA.desktop.roleViews.racerC?.isDesignatedTarget).toBe(true);
    expect(pairA.mobile.roleViews.racerC?.isDesignatedTarget).toBe(true);

    // 剔除被指定选手 C：自动降级为 off 并投射 designateFallbackReason='eliminated'，进入 judging 保持人工 adopt 可用
    const elimC = applyRaceTransition(initial, rt, { type: 'racer.eliminate', role: 'racerC' }, { now: 2_600 });
    expect(elimC.changed).toBe(true);
    const toJudging = applyRaceTransition(elimC.record, elimC.runtime, { type: 'stage.set', stage: 'judging' }, { now: 2_700 });
    const pairC = buildPair(toJudging.record, makeSessionPort({ judge: 'idle' }), { now: () => 3_000 });

    for (const platform of ['desktop', 'mobile'] as const) {
      const vm = platform === 'desktop' ? pairC.desktop : pairC.mobile;
      expect(vm.preJudgeMode).toBe('off');
      expect(vm.designateStrategy).toBeUndefined();
      expect(vm.designateFallbackReason).toBe('eliminated');
      expect(vm.roleViews.racerA?.isDesignatedTarget).toBeUndefined();
      expect(vm.roleViews.racerB?.isDesignatedTarget).toBeUndefined();
      expect(vm.roleViews.racerC?.isDesignatedTarget).toBeUndefined();
      expect(vm.eliminated).toEqual(['racerC']);
      expect(vm.roleViews.racerC?.eliminated).toBe(true);
      expect(vm.roleViews.racerC?.canEliminate).toBe(false);
      expect(vm.awaitingDecision).toBe(true);
      expect(vm.availableCommands).toContain('adopt');
      expect(vm.availableRoles).not.toContain('preJudge');
      expect(vm.pitRoles).not.toContain('preJudge');
      expect(resolveRaceSurfaceActions(vm, { platform }).stageBody.canAdopt).toBe(true);
    }
  });

  it('done 终态角色三态（finished / stopped / skipped）在桌面、远程 viewModel 与 legacy 回落间严格一致', () => {
    const scenarios: Array<{
      label: string;
      group: RaceGroup;
      expected: Partial<Record<RaceRole, 'finished' | 'stopped' | 'skipped'>>;
    }> = [
      {
        label: 'planning-aborted',
        group: makeGroup({
          stage: 'done',
          outcome: 'aborted',
          delivered: false,
          roles: {
            racerA: { engine: 'codex', modelId: 'gpt-5' },
            racerB: { engine: 'kimi', modelId: 'k3' },
            racerC: { engine: 'claude', modelId: 'sonnet' },
            judge: { engine: 'codex', modelId: 'gpt-5' },
            builder: { engine: 'codex', modelId: 'gpt-5' },
            auditor: { engine: 'claude', modelId: 'opus' },
          },
          sessions: { racerA: 's-racerA', racerB: 's-racerB' },
          artifacts: { planA: 'Plan A ready' },
        }),
        expected: {
          racerA: 'finished',
          racerB: 'stopped',
          racerC: 'skipped',
          judge: 'skipped',
          builder: 'skipped',
          auditor: 'skipped',
        },
      },
      {
        label: 'building-aborted',
        group: makeGroup({
          stage: 'done',
          outcome: 'aborted',
          delivered: false,
          artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
          adopt: { strategy: 'adoptA' },
          finalPlan: '## Final Plan',
          finalPlanVersion: 1,
          sessions: { racerA: 's-racerA', racerB: 's-racerB', judge: 's-judge', builder: 's-builder' },
        }),
        expected: {
          racerA: 'finished',
          racerB: 'finished',
          judge: 'finished',
          builder: 'stopped',
          auditor: 'skipped',
        },
      },
      {
        label: 'undelivered-mid-repair-vs-audited',
        group: makeGroup({
          stage: 'done',
          outcome: 'undelivered',
          delivered: false,
          artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
          adopt: { strategy: 'adoptA' },
          finalPlan: '## Final Plan',
          finalPlanVersion: 1,
          audit: { passed: false, issues: ['bug'], body: 'FAIL' },
          repairRound: 2,
          maxRepairRounds: 2,
          repairHistory: [
            {
              round: 1,
              trigger: { passed: false, issues: ['bug'], body: 'FAIL' },
              outcome: { passed: false, issues: ['bug'], body: 'FAIL' },
              startedAt: 100,
              endedAt: 200,
            },
          ],
          sessions: { racerA: 's-racerA', racerB: 's-racerB', judge: 's-judge', builder: 's-builder', auditor: 's-auditor' },
        }),
        expected: {
          racerA: 'finished',
          racerB: 'finished',
          judge: 'finished',
          builder: 'finished',
          auditor: 'finished',
        },
      },
    ];

    for (const sc of scenarios) {
      const sessions = makeSessionPort({});
      const { desktop, mobile } = buildPair(sc.group, sessions, { now: () => 5_000 });
      const remote = toRemoteRaceGroup(sc.group, sessions, undefined, undefined, {
        producerEpoch: 1,
        seq: 1,
        revision: sc.group.revision ?? 0,
      });
      const { viewModel: _drop, ...legacyRemote } = remote;
      const fallback = fallbackRemoteGroupToViewModel(legacyRemote);

      for (const [role, exp] of Object.entries(sc.expected) as Array<[RaceRole, 'finished' | 'stopped' | 'skipped']>) {
        expect(desktop.roleViews[role]?.terminalRoleState, `${sc.label} desktop ${role}`).toBe(exp);
        expect(mobile.roleViews[role]?.terminalRoleState, `${sc.label} mobile ${role}`).toBe(exp);
        expect(fallback.roleViews[role]?.terminalRoleState, `${sc.label} fallback ${role}`).toBe(exp);
      }
    }
  });

  it('Review 只读与零写不变量：只读阶段禁用 steer，非 undelivered 终态禁用全部写操作，远程投影零正文/路径泄漏', () => {
    // 1. 只读阶段（planning / rebuttal / judging）任何角色都绝不开放 showSteer
    for (const stage of ['planning', 'rebuttal', 'judging'] as const) {
      const g = makeGroup({
        stage,
        sessions: {
          racerA: 's-racerA',
          racerB: 's-racerB',
          judge: 's-judge',
          builder: 's-builder',
          auditor: 's-auditor',
        },
      });
      const { desktop, mobile } = buildPair(
        g,
        makeSessionPort({ racerA: 'running', racerB: 'running', judge: 'running', builder: 'running', auditor: 'running' }),
      );
      for (const platform of ['desktop', 'mobile'] as const) {
        const surface = resolveRaceSurfaceActions(platform === 'desktop' ? desktop : mobile, { platform });
        for (const role of [...RACE_ROLES, 'preJudge'] as RaceRole[]) {
          expect(surface.laneHeader[role]?.showSteer ?? false, `${stage}/${platform}/${role}`).toBe(false);
        }
      }
    }

    // 2. delivered / overridden / aborted 终态回看：零可变命令与动作，且远程投影彻底剥离本地敏感体
    for (const outcome of ['delivered', 'overridden', 'aborted'] as const) {
      const g = makeGroup({
        stage: 'done',
        outcome,
        delivered: outcome !== 'aborted',
        auditOverridden: outcome === 'overridden',
        artifacts: { planA: 'PRIVATE_PLAN_A' },
        finalPlan: 'PRIVATE_FINAL_PLAN',
        audit: { passed: outcome === 'delivered', issues: outcome === 'delivered' ? [] : ['x'], body: 'PRIVATE_AUDIT' },
        contextSeed: 'PRIVATE_SEED',
        sessions: {
          racerA: 's-racerA',
          racerB: 's-racerB',
          judge: 's-judge',
          builder: 's-builder',
          auditor: 's-auditor',
        },
      });
      const { desktop, mobile } = buildPair(g, makeSessionPort({}));
      expect(desktop.cwd).toBe('/repo/project');
      expect(desktop.bodies?.finalPlan).toBe('PRIVATE_FINAL_PLAN');
      const remoteJson = JSON.stringify(mobile);
      expect(remoteJson).not.toContain('PRIVATE_');
      expect(remoteJson).not.toContain('/repo/project');
      expect(mobile.bodies).toBeUndefined();

      for (const platform of ['desktop', 'mobile'] as const) {
        const vm = platform === 'desktop' ? desktop : mobile;
        const surface = resolveRaceSurfaceActions(vm, { platform });
        expect(vm.availableCommands).toEqual([]);
        expect(surface.topbar.canStopRace).toBe(false);
        expect(surface.topbar.canTuneOverall).toBe(false);
        expect(surface.topbar.showResume).toBe(false);
        expect(surface.topbar.canRestartPlanning).toBe(false);
        expect(surface.stageBody.canAdopt).toBe(false);
        expect(surface.stageBody.canRevise).toBe(false);
        expect(surface.stageBody.canFinalize).toBe(false);
        expect(surface.stageBody.canRevokeAdopt).toBe(false);
        expect(surface.stageBody.canRestartPlanning).toBe(false);
        expect(surface.stageBody.canRerunJudge).toBe(false);
        expect(surface.stageBody.canOverrideAudit).toBe(false);
        expect(surface.stageBody.canAcceptPreJudge).toBe(false);
        expect(surface.stageBody.canDismissPreJudge).toBe(false);
        for (const role of [...RACE_ROLES, 'preJudge'] as RaceRole[]) {
          const lh = surface.laneHeader[role];
          if (!lh) continue;
          expect(lh.showStop).toBe(false);
          expect(lh.showRetry).toBe(false);
          expect(lh.showTune).toBe(false);
          expect(lh.showEliminate).toBe(false);
          expect(lh.showSteer).toBe(false);
        }
      }
    }
  });

  it('P0-3 / P0-4 / P2-4：无路径 cwdGroupId 跨端匹配、designateComment 零泄露、revertingBuilder 跨端禁 resume', () => {
    const g = makeGroup({
      id: 'race-cwd-1',
      cwd: '/repo/secret-client',
      stage: 'repairing',
      interrupted: true,
      revertingBuilder: true,
      preJudgeMode: 'designate',
      designateStrategy: 'adoptA',
      designateComment: 'PRIVATE_DESIGNATE_COMMENT',
    });

    const desktopVm = makeTestRaceViewModel(g, {}, { includeBodies: true, workspace: 'secret-client' });
    const remoteVm = makeTestRaceViewModel(g, {}, { includeBodies: false });
    const wire = toTestRemoteRaceGroup(remoteVm);
    const roundtrippedFromWire = fallbackRemoteGroupToViewModel(wire);
    const wireFromDesktop = viewModelToRemoteRaceGroup(desktopVm);

    const expectedCwdGroupId = raceCwdGroupId('/repo/secret-client');
    expect(expectedCwdGroupId).toBeDefined();
    expect(desktopVm.cwdGroupId).toBe(expectedCwdGroupId);
    expect(desktopVm.bodies?.designateComment).toBe('PRIVATE_DESIGNATE_COMMENT');
    expect(remoteVm.cwdGroupId).toBe(expectedCwdGroupId);
    expect(wire.cwdGroupId).toBe(expectedCwdGroupId);
    expect(roundtrippedFromWire.cwdGroupId).toBe(expectedCwdGroupId);
    expect(wireFromDesktop.cwdGroupId).toBe(expectedCwdGroupId);

    // 远程 JSON 绝对不含宿主目录或 PRIVATE_ 正文
    const remotePayload = JSON.stringify({ remoteVm, wire, roundtrippedFromWire, wireFromDesktop });
    expect(remotePayload).not.toContain('/repo/secret-client');
    expect(remotePayload).not.toContain('PRIVATE_DESIGNATE_COMMENT');
    expect(wire.viewModel?.bodies).toBeUndefined();
    expect(wireFromDesktop.viewModel?.bodies).toBeUndefined();

    // 手机端以宿主 session.cwd 计算/匹配同工作区活跃赛马
    expect(sameCwdActiveRaces([wire, roundtrippedFromWire], '/repo/secret-client').map((r) => r.id)).toEqual([
      'race-cwd-1',
      'race-cwd-1',
    ]);

    // P0-4：revertingBuilder 期间，双端 surface 均禁止直接续跑，仅保留 abort/cancel
    for (const platform of ['desktop', 'mobile'] as const) {
      const vm = platform === 'desktop' ? desktopVm : roundtrippedFromWire;
      const surface = resolveRaceSurfaceActions(vm, { platform });
      expect(vm.availableCommands).not.toContain('resume');
      expect(vm.canResumeDirectly).toBe(false);
      expect(surface.topbar.showResume).toBe(false);
      expect(surface.banner.showResume).toBe(false);
      expect(surface.pill.showIndependentResume).toBe(false);
      expect(surface.topbar.canStopRace).toBe(true);
    }
  });
});
