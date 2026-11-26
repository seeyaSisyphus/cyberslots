/**
 * raceM3Ui — M3 共享纯派生与状态判定单测（§4.2 / §4.3A / §4.3B / §4.4）。
 */
import { describe, expect, it } from 'vitest';
import type { RaceRole, RaceRoleConfig } from './race';
import {
  availableDesignateStrategies,
  buildRaceCloneSource,
  hasActiveHostRace,
  isRaceCwdConflictError,
  isRaceHostConflictError,
  isRaceInvalidStateError,
  orderRolesForBatchSave,
  partitionHostRaces,
  raceHostLockKey,
  resolveBuilderSwapRollbackState,
  resolveEffectiveHostRaceLock,
  resolveRaceHistoryOutcomeKey,
  stepReopenRounds,
} from './raceM3Ui';
import type { RaceRoleViewModel, RaceViewModel } from './raceViewModel';

function stubBuilderRoleView(
  summary: NonNullable<RaceRoleViewModel['builderChangeSummary']>,
): RaceRoleViewModel {
  return {
    role: 'builder',
    memberStatus: 'waiting',
    finished: false,
    active: true,
    hasSession: true,
    presetLocked: false,
    canStop: false,
    canRetry: false,
    canTune: true,
    canEliminate: false,
    builderChangeSummary: summary,
  };
}

function stubVm(overrides: Partial<RaceViewModel<string>> = {}): RaceViewModel<string> {
  return {
    id: 'r1',
    prompt: 'Fix bug X',
    cwd: '/repo/app',
    parentSessionId: 'host-1',
    stage: 'building',
    interrupted: false,
    updatedAt: 100,
    maxRepairRounds: 3,
    preJudgeMode: 'off',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'kimi', modelId: 'k3' },
    },
    roleViews: {
      builder: stubBuilderRoleView({
        fileCount: 2,
        canRollback: true,
        files: ['src/a.ts', 'src/b.ts'],
      }),
    },
    ...overrides,
  } as unknown as RaceViewModel<string>;
}

describe('raceM3Ui shared derivations', () => {
  it('resolveBuilderSwapRollbackState enforces all 4 conditions', () => {
    const vm = stubVm();
    const diffModel: Partial<Record<RaceRole, RaceRoleConfig>> = {
      builder: { engine: 'kimi', modelId: 'k3' },
    };

    // 1. Not tuning builder -> hidden
    expect(resolveBuilderSwapRollbackState({ ...vm, surfaceCanReopen: false }, ['auditor'], diffModel.builder).visible).toBe(false);

    // 2. Wrong stage (planning) -> hidden
    const planningVm = stubVm({ stage: 'planning' });
    expect(resolveBuilderSwapRollbackState({ ...planningVm, surfaceCanReopen: false }, ['builder'], diffModel.builder).visible).toBe(false);

    // 3. Same engine + modelId (only effort change) -> hidden
    expect(resolveBuilderSwapRollbackState({ ...vm, surfaceCanReopen: false }, ['builder'], { engine: 'codex', modelId: 'gpt-5' }).visible).toBe(false);

    // 4. Zero touched files -> hidden
    const emptyFilesVm = stubVm({
      roleViews: {
        builder: stubBuilderRoleView({ fileCount: 0, canRollback: false }),
      },
    });
    expect(resolveBuilderSwapRollbackState({ ...emptyFilesVm, surfaceCanReopen: false }, ['builder'], diffModel.builder).visible).toBe(false);

    // All 4 satisfied (in building & also in done with surfaceCanReopen=true)
    const active = resolveBuilderSwapRollbackState({ ...vm, surfaceCanReopen: false }, ['builder'], diffModel.builder);
    expect(active).toEqual({
      visible: true,
      fileCount: 2,
      canRollback: true,
      unavailableReason: undefined,
      files: ['src/a.ts', 'src/b.ts'],
    });

    const reopenVm = stubVm({ stage: 'done' });
    expect(resolveBuilderSwapRollbackState({ ...reopenVm, surfaceCanReopen: true }, ['builder'], diffModel.builder).visible).toBe(true);
  });

  it('resolveEffectiveHostRaceLock tracks write stages and auto-relocks on stage advance', () => {
    const buildVm = stubVm({ id: 'r-build', stage: 'building', updatedAt: 200 });
    const lock1 = resolveEffectiveHostRaceLock([buildVm], 'host-1', {});
    expect(lock1?.locked).toBe(true);
    expect(lock1?.lock.targetRole).toBe('builder');
    expect(lock1?.lockKey).toBe(raceHostLockKey({ raceId: 'r-build', stage: 'building' }));

    // Unlocking building clears lock for building
    const unlocked = { [lock1!.lockKey]: true };
    expect(resolveEffectiveHostRaceLock([buildVm], 'host-1', unlocked)?.locked).toBe(false);

    // Moving to auditing auto-relocks because lockKey includes stage
    const auditVm = stubVm({ id: 'r-build', stage: 'auditing', updatedAt: 300 });
    const lock2 = resolveEffectiveHostRaceLock([auditVm], 'host-1', unlocked);
    expect(lock2?.locked).toBe(true);
    expect(lock2?.lock.targetRole).toBe('auditor');

    // Interrupted race does NOT lock host
    expect(resolveEffectiveHostRaceLock([stubVm({ stage: 'repairing', interrupted: true })], 'host-1', {})).toBeNull();
    // Non-host session does NOT lock
    expect(resolveEffectiveHostRaceLock([buildVm], 'host-2', {})).toBeNull();
  });

  it('partitionHostRaces, hasActiveHostRace, and buildRaceCloneSource behave consistently', () => {
    const rActive = stubVm({ id: 'r-active', stage: 'planning', updatedAt: 500 });
    const rOld = stubVm({ id: 'r-old', stage: 'done', updatedAt: 100 });
    const rNewDone = stubVm({
      id: 'r-done',
      stage: 'done',
      updatedAt: 300,
      preJudgeMode: 'designate',
      designateStrategy: 'adoptB',
      maxRepairRounds: 5,
    });
    const partitioned = partitionHostRaces([rOld, rActive, rNewDone], 'host-1');
    expect(partitioned.unfinished.map((r) => r.id)).toEqual(['r-active']);
    expect(partitioned.finished.map((r) => r.id)).toEqual(['r-done', 'r-old']);

    expect(hasActiveHostRace([rActive, rNewDone], 'host-1')).toBe(true);
    expect(hasActiveHostRace([rNewDone], 'host-1')).toBe(false);

    const cloned = buildRaceCloneSource(rNewDone);
    expect(cloned.raceId).toBe('r-done');
    expect(cloned.preJudgeMode).toBe('designate');
    expect(cloned.designateStrategy).toBe('adoptB');
    expect(cloned.maxRepairRounds).toBe(5);
    expect(cloned.includeC).toBe(false);
    expect(cloned.prompt).toBe('Fix bug X');
  });

  it('stepReopenRounds clamps to 1..10 and error classifiers detect conflict codes', () => {
    expect(stepReopenRounds(1, -1)).toBe(1);
    expect(stepReopenRounds(10, 1)).toBe(10);
    expect(stepReopenRounds(2, 1)).toBe(3);
    expect(isRaceCwdConflictError(new Error("Error invoking remote method 'race:finalize': Error: race_cwd_write_conflict"))).toBe(true);
    expect(isRaceHostConflictError(new Error('race_host_active_conflict'))).toBe(true);
    expect(isRaceCwdConflictError(new Error('other error'))).toBe(false);
  });

  it('availableDesignateStrategies filters disabled C and eliminated racers; baselineBuilder prevents catalog-default false swap; resolveRaceHistoryOutcomeKey covers all 4 outcomes', () => {
    expect(availableDesignateStrategies(false)).toEqual(['adoptA', 'adoptB', 'preferA', 'preferB']);
    expect(availableDesignateStrategies(false, ['racerA'])).toEqual(['adoptB', 'preferB']);
    expect(availableDesignateStrategies(true, ['racerB'])).toEqual(['adoptA', 'adoptC', 'preferA', 'preferC']);

    const emptyModelBuilderVm = stubVm({
      stage: 'building',
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: '' },
        auditor: { engine: 'kimi', modelId: 'k3' },
      },
      roleViews: {
        builder: stubBuilderRoleView({ fileCount: 2, canRollback: true, files: ['a.ts', 'b.ts'] }),
      },
    });
    expect(
      resolveBuilderSwapRollbackState(
        { stage: 'building', roles: emptyModelBuilderVm.roles, roleViews: emptyModelBuilderVm.roleViews, surfaceCanReopen: false },
        ['builder'],
        { engine: 'codex', modelId: 'gpt-5' },
        { engine: 'codex', modelId: 'gpt-5' },
      ).visible,
    ).toBe(false);
    expect(
      resolveBuilderSwapRollbackState(
        { stage: 'building', roles: emptyModelBuilderVm.roles, roleViews: emptyModelBuilderVm.roleViews, surfaceCanReopen: false },
        ['builder'],
        { engine: 'kimi', modelId: 'k3' },
        { engine: 'codex', modelId: 'gpt-5' },
      ).visible,
    ).toBe(true);

    expect(resolveRaceHistoryOutcomeKey({ outcomeKind: 'delivered', delivered: true })).toBe('raceResultDelivered');
    expect(resolveRaceHistoryOutcomeKey({ outcomeKind: 'delivered', delivered: true, auditOverridden: true })).toBe('raceResultDeliveredOverride');
    expect(resolveRaceHistoryOutcomeKey({ outcomeKind: 'undelivered', delivered: false })).toBe('raceResultNotDelivered');
    expect(resolveRaceHistoryOutcomeKey({ outcomeKind: 'aborted', delivered: false })).toBe('raceResultAborted');
  });

  it('P1-6：builder 会话已清且 fileCount > 0 时，即使未换第三模型仍保留回退重试栏', () => {
    const failedRollbackVm = stubVm({
      stage: 'repairing',
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'kimi', modelId: 'k3' },
        auditor: { engine: 'kimi', modelId: 'k3' },
      },
      sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', auditor: 'saud' },
      roleViews: {
        builder: {
          ...stubBuilderRoleView({ fileCount: 3, canRollback: true, files: ['a.ts', 'b.ts', 'c.ts'] }),
          hasSession: false,
        },
      },
    });
    const retryState = resolveBuilderSwapRollbackState(
      {
        stage: 'repairing',
        roles: failedRollbackVm.roles,
        sessions: failedRollbackVm.sessions,
        roleViews: failedRollbackVm.roleViews,
        surfaceCanReopen: false,
      },
      ['builder'],
      { engine: 'kimi', modelId: 'k3' },
    );
    expect(retryState.visible).toBe(true);
    expect(retryState.canRollback).toBe(true);
    expect(retryState.fileCount).toBe(3);
    expect(retryState.files).toEqual(['a.ts', 'b.ts', 'c.ts']);

    // 正常仍持有 builder 会话且未更换引擎/模型时，不误显回退重试栏
    const healthyVm = stubVm({
      stage: 'repairing',
      roles: failedRollbackVm.roles,
      sessions: { ...failedRollbackVm.sessions, builder: 'sbld' },
      roleViews: {
        builder: stubBuilderRoleView({ fileCount: 3, canRollback: true, files: ['a.ts', 'b.ts', 'c.ts'] }),
      },
    });
    expect(
      resolveBuilderSwapRollbackState(
        {
          stage: 'repairing',
          roles: healthyVm.roles,
          sessions: healthyVm.sessions,
          roleViews: healthyVm.roleViews,
          surfaceCanReopen: false,
        },
        ['builder'],
        { engine: 'kimi', modelId: 'k3' },
      ).visible,
    ).toBe(false);
  });

  it('P2-4：buildRaceCloneSource 透传 cwdGroupId 与 bodies.designateComment', () => {
    const src = buildRaceCloneSource(
      stubVm({
        cwd: '/repo/demo',
        cwdGroupId: 'cwd_deadbeefcafebabe',
        preJudgeMode: 'designate',
        designateStrategy: 'preferA',
        bodies: { designateComment: '聚焦边界测试' },
      }),
    );
    expect(src.cwdGroupId).toBe('cwd_deadbeefcafebabe');
    expect(src.designateComment).toBe('聚焦边界测试');
  });

  it('P1-2 / P2-3：orderRolesForBatchSave 与 isRaceInvalidStateError 覆盖全阶段排序与错误识别', () => {
    // 1. repairing 同时改 builder(回退) + auditor：先 deferResume 保存 auditor，最后发 builder 回退
    expect(orderRolesForBatchSave(['builder', 'auditor'], { stage: 'repairing', revertBuilderChanges: true })).toEqual([
      { role: 'auditor', opts: { deferResume: true } },
      { role: 'builder', opts: { revertBuilderChanges: true } },
    ]);

    // 2. repairing 同时改 builder(保留改动) + auditor：同样把 builder 放最后避免并发双 resume
    expect(orderRolesForBatchSave(['builder', 'auditor'], { stage: 'repairing', revertBuilderChanges: false })).toEqual([
      { role: 'auditor', opts: { deferResume: true } },
      { role: 'builder' },
    ]);

    // 3. building 总控多角色含 builder(回退)：全部前置角色挂 deferResume，builder 放末尾
    expect(
      orderRolesForBatchSave(['racerA', 'judge', 'builder', 'auditor'], { stage: 'building', revertBuilderChanges: true }),
    ).toEqual([
      { role: 'racerA', opts: { deferResume: true } },
      { role: 'judge', opts: { deferResume: true } },
      { role: 'auditor', opts: { deferResume: true } },
      { role: 'builder', opts: { revertBuilderChanges: true } },
    ]);

    // 4. 仅改单个 builder(回退)：不产生多余 deferResume
    expect(orderRolesForBatchSave(['builder'], { stage: 'repairing', revertBuilderChanges: true })).toEqual([
      { role: 'builder', opts: { revertBuilderChanges: true } },
    ]);

    // 5. planning / judging / auditing 等非写盘阶段不重排也不挂 deferResume
    expect(orderRolesForBatchSave(['racerA', 'builder'], { stage: 'planning', revertBuilderChanges: false })).toEqual([
      { role: 'racerA' },
      { role: 'builder' },
    ]);
    expect(orderRolesForBatchSave(['builder', 'auditor'], { stage: 'auditing', revertBuilderChanges: false })).toEqual([
      { role: 'builder' },
      { role: 'auditor' },
    ]);

    // 6. isRaceInvalidStateError 识别裸码与 Electron IPC 包装串
    expect(isRaceInvalidStateError(new Error('race_invalid_state'))).toBe(true);
    expect(
      isRaceInvalidStateError(new Error("Error invoking remote method 'race:update-role': Error: race_invalid_state")),
    ).toBe(true);
    expect(isRaceInvalidStateError(new Error('race_cwd_write_conflict'))).toBe(false);
  });
});
