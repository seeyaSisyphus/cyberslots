/**
 * 赛马双端跨层一致性（Cross-End Conformance）测试：
 * 从真实主进程 `buildRaceViewModel` + 远程 `toRemoteRaceGroup` 出发，遍历
 * `stage × role × surface × platform` 全矩阵验证 `resolveRaceSurfaceActions`、
 * 正交 `backgroundPending` / `preJudgeFailed`、走针时钟、横幅让位、单调快照消费
 * 以及契约 271 / 94 / 74 / 516 / 569 / 339 的跨端故意差异边界。
 */

import { describe, expect, it } from 'vitest';
import type { RaceGroup, RaceRole, RaceStage } from '@shared/race';
import {
  resolveRaceSurfaceActions,
  type RaceSurfacePlatform,
  type RaceViewModel,
} from '@shared/raceViewModel';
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
      expect(dActions.stageBody.eliminateConfirmMode).toBe('two-step-3s');
      expect(mActions.stageBody.eliminateConfirmMode).toBe('two-step-3s');
      expect(dActions.stageBody.abortConfirmMode).toBe('direct');
      expect(mActions.stageBody.abortConfirmMode).toBe('two-step-3s');
      expect(dActions.stageBody.overrideConfirmMode).toBe('direct');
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
});
