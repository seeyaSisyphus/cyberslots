import { describe, expect, it } from 'vitest';

import {
  applyRaceModelLabelResolver,
  classifyRaceSnapshotPull,
  classifyRaceSnapshotPush,
  fallbackRemoteGroupToViewModel,
  viewModelToRemoteRaceGroup,
} from './raceSnapshotSync';
import { computeRaceViewStaticMeta, type RaceViewModel } from './raceViewModel';
import type { RemoteRaceGroup } from './remote';

describe('raceSnapshotSync · 单调序列判定', () => {
  it('push：旧 epoch、重复 seq、乱序 seq <= cur 均丢弃；连续递增应用；跳号触发 gap', () => {
    const cur = { producerEpoch: 2, seq: 3, revision: 1 };
    expect(classifyRaceSnapshotPush(cur, { producerEpoch: 1, seq: 99 })).toEqual({ kind: 'discard' });
    expect(classifyRaceSnapshotPush(cur, { producerEpoch: 2, seq: 3 })).toEqual({ kind: 'discard' });
    expect(classifyRaceSnapshotPush(cur, { producerEpoch: 2, seq: 2 })).toEqual({ kind: 'discard' });

    expect(classifyRaceSnapshotPush(cur, { producerEpoch: 2, seq: 4, revision: 2 })).toEqual({
      kind: 'apply',
      nextCursor: { producerEpoch: 2, seq: 4, revision: 2 },
    });
    expect(classifyRaceSnapshotPush(cur, { producerEpoch: 2, seq: 5 })).toEqual({ kind: 'gap' });

    // 新代际从 seq 1 起直接重锚应用；若首帧已跳过 seq 1 则触发 gap 补全
    expect(classifyRaceSnapshotPush(cur, { producerEpoch: 3, seq: 1, revision: 5 })).toEqual({
      kind: 'apply',
      nextCursor: { producerEpoch: 3, seq: 1, revision: 5 },
    });
    expect(classifyRaceSnapshotPush(cur, { producerEpoch: 3, seq: 4 })).toEqual({ kind: 'gap' });
  });

  it('push：无序列与无快照 payload 的跨版本兼容退化', () => {
    expect(classifyRaceSnapshotPush(undefined, { hasSnapshot: false })).toEqual({ kind: 'refetchAll' });
    expect(classifyRaceSnapshotPush(undefined, { hasSnapshot: true })).toEqual({ kind: 'apply' });
  });

  it('pull：过期 epoch 或严格落后的 seq 不覆盖新推送；同 seq 或新 seq 可覆盖', () => {
    const cur = { producerEpoch: 2, seq: 4, revision: 2 };
    expect(classifyRaceSnapshotPull(cur, { producerEpoch: 1, seq: 10 })).toEqual({ apply: false });
    expect(classifyRaceSnapshotPull(cur, { producerEpoch: 2, seq: 3 })).toEqual({ apply: false });
    expect(classifyRaceSnapshotPull(cur, { producerEpoch: 2, seq: 4, revision: 1 })).toEqual({ apply: false });
    expect(classifyRaceSnapshotPull(cur, { producerEpoch: 2, seq: 4, revision: 3 })).toEqual({
      apply: true,
      nextCursor: { producerEpoch: 2, seq: 4, revision: 3 },
    });
    expect(classifyRaceSnapshotPull(cur, { producerEpoch: 3, seq: 0, revision: 3 })).toEqual({
      apply: true,
      nextCursor: { producerEpoch: 3, seq: 0, revision: 3 },
    });
  });

  it('fallbackRemoteGroupToViewModel：老版无 viewModel 时精准保持 backgroundPending / failed 口径', () => {
    const legacy: RemoteRaceGroup = {
      id: 'r-legacy',
      prompt: 'test',
      stage: 'building',
      repairRound: 0,
      roles: {
        builder: { engine: 'dsh', modelId: 'm1', agentPreset: 'minimal' },
        preJudge: { engine: 'codex', modelId: 'gpt-5' },
      },
      sessions: { builder: 'sb' },
      roleViews: {
        builder: { status: 'idle', backgroundPending: true, active: true, finished: false },
        preJudge: { status: 'running', active: false, finished: false, failed: true },
      },
      finalPlanVersion: 1,
      hasFinalPlan: true,
      awaitingDecision: false,
      awaitingFinalize: false,
      preJudgeReviewing: false,
      maxRepairRounds: 3,
      createdAt: 1,
      updatedAt: 2,
    };
    const vm = fallbackRemoteGroupToViewModel(legacy);
    expect(vm.roleViews.builder?.memberStatus).toBe('running');
    expect(vm.roleViews.builder?.backgroundPending).toBe(true);
    expect(vm.roleViews.builder?.presetLocked).toBe(true);
    expect(vm.roleViews.preJudge?.memberStatus).toBe('stopped');
    expect(vm.roleViews.preJudge?.failed).toBe(true);
  });

  it('老快照支持目录就绪后的延迟别名解析，目录未命中保留有效投影', () => {
    const legacy: RemoteRaceGroup = {
      id: 'r-labels',
      prompt: 'labels',
      stage: 'building',
      repairRound: 0,
      roles: {
        builder: { engine: 'dsh', modelId: 'common-agent' },
        racerA: { engine: 'kimi', modelId: 'kimi-user-alias' },
        racerB: { engine: 'opencode', modelId: 'oc/raw-id' },
        judge: { engine: 'omp', modelId: 'omp/raw-id' },
        auditor: { engine: 'pi', modelId: 'pi/raw-id' },
      },
      sessions: {},
      roleViews: {},
      finalPlanVersion: 1,
      hasFinalPlan: true,
      awaitingDecision: false,
      awaitingFinalize: false,
      preJudgeReviewing: false,
      maxRepairRounds: 3,
      createdAt: 1,
      updatedAt: 1,
    };
    const resolved = fallbackRemoteGroupToViewModel(legacy, (_engine, modelId) => `alias:${modelId}`);
    expect(resolved.roleViews.builder?.displayModelLabel).toBe('alias:common-agent');
    expect(resolved.roleViews.racerA?.displayModelLabel).toBe('alias:kimi-user-alias');
    expect(resolved.roleViews.racerB?.displayModelLabel).toBe('alias:oc/raw-id');
    expect(resolved.roleViews.judge?.displayModelLabel).toBe('alias:omp/raw-id');
    expect(resolved.roleViews.auditor?.displayModelLabel).toBe('alias:pi/raw-id');
    const fallback = fallbackRemoteGroupToViewModel(legacy);
    const deferred = applyRaceModelLabelResolver(fallback, (_engine, modelId) => `alias:${modelId}`);
    expect(deferred.roleViews.builder?.displayModelLabel).toBe('alias:common-agent');
    expect(applyRaceModelLabelResolver(resolved, () => undefined).roleViews.builder?.displayModelLabel).toBe('alias:common-agent');
  });

  it('fallbackRemoteGroupToViewModel：打断态开放 haltedBanner 并抑制单角色 canTune；正常审计态仅审计可调', () => {
    const auditing: RemoteRaceGroup = {
      id: 'r-audit',
      prompt: 'audit race',
      stage: 'auditing',
      repairRound: 0,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'omp', modelId: 'deepseek' },
      },
      sessions: { builder: 'sb', auditor: 'saud' },
      roleViews: {
        auditor: { status: 'running', active: true, finished: false },
      },
      finalPlanVersion: 1,
      hasFinalPlan: true,
      awaitingDecision: false,
      awaitingFinalize: false,
      preJudgeReviewing: false,
      maxRepairRounds: 3,
      createdAt: 1,
      updatedAt: 2,
    };
    const liveVm = fallbackRemoteGroupToViewModel(auditing);
    expect(liveVm.banner.haltedAvailable).toBe(false);
    expect(liveVm.roleViews.auditor?.canTune).toBe(true);
    expect(liveVm.roleViews.builder?.canTune).toBe(false);

    const haltedVm = fallbackRemoteGroupToViewModel({ ...auditing, interrupted: true });
    expect(haltedVm.banner.haltedAvailable).toBe(true);
    expect(haltedVm.roleViews.auditor?.canTune).toBe(false);
  });

  it('fallbackRemoteGroupToViewModel 与 viewModelToRemoteRaceGroup 透传 designateStrategy / designateFallbackReason / isDesignatedTarget', () => {
    const legacyDesignate: RemoteRaceGroup = {
      id: 'r-designate',
      prompt: 'designate race',
      stage: 'planning',
      repairRound: 0,
      designateStrategy: 'preferC',
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        racerC: { engine: 'claude', modelId: 'sonnet' },
      },
      sessions: { racerA: 'sa', racerB: 'sb', racerC: 'sc' },
      roleViews: {},
      finalPlanVersion: 0,
      hasFinalPlan: false,
      awaitingDecision: false,
      awaitingFinalize: false,
      preJudgeReviewing: false,
      maxRepairRounds: 3,
      createdAt: 1,
      updatedAt: 2,
    };
    const vm = fallbackRemoteGroupToViewModel(legacyDesignate);
    expect(vm.preJudgeMode).toBe('designate');
    expect(vm.designateStrategy).toBe('preferC');
    expect(vm.roleViews.racerC?.isDesignatedTarget).toBe(true);
    expect(vm.roleViews.racerA?.isDesignatedTarget).toBeUndefined();
    expect(vm.pitRoles).not.toContain('preJudge');

    const roundTrip = viewModelToRemoteRaceGroup(vm as RaceViewModel);
    expect(roundTrip.designateStrategy).toBe('preferC');

    // 剔除目标选手后清除 designateStrategy 并保留 designateFallbackReason
    const fallbackVm = fallbackRemoteGroupToViewModel({
      ...legacyDesignate,
      designateStrategy: undefined,
      designateFallbackReason: 'eliminated',
      eliminated: ['racerC'],
    });
    expect(fallbackVm.designateStrategy).toBeUndefined();
    expect(fallbackVm.designateFallbackReason).toBe('eliminated');
    expect(fallbackVm.roleViews.racerC?.isDesignatedTarget).toBeUndefined();
    expect(viewModelToRemoteRaceGroup(fallbackVm as RaceViewModel).designateFallbackReason).toBe('eliminated');
    expect(computeRaceViewStaticMeta).toBeDefined();
  });
});
