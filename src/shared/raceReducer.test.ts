/**
 * raceReducer — 赛马领域纯函数状态迁移单测（P0-1 / P0-4 / P1-2 等核心转换语义）。
 */
import { describe, expect, it } from 'vitest';
import type { RaceGroup } from './race';
import {
  applyRaceTransition,
  createInitialRaceRuntimeState,
  toPersistedRaceGroup,
  type RaceRuntimeState,
} from './raceReducer';

function makeGroup(overrides: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-1',
    prompt: 'implement feature',
    cwd: '/repo/demo',
    parentSessionId: 'host-1',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k2' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'kimi', modelId: 'k2' },
    },
    stage: 'planning',
    sessions: {
      racerA: 's-a',
      racerB: 's-b',
      judge: 's-j',
      builder: 's-bld',
      auditor: 's-aud',
    },
    finalPlanVersion: 0,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 2,
    createdAt: 1000,
    updatedAt: 1000,
    revision: 0,
    ...overrides,
  };
}

describe('raceReducer · P0-1 preJudge.setMode 原子切换', () => {
  it('切入 suggest/auto 时可原子更新 roles.preJudge 且不被旧模式 off 拦住', () => {
    const g = makeGroup({ stage: 'planning', preJudgeMode: 'off' });
    const rt = createInitialRaceRuntimeState(g);

    const res = applyRaceTransition(
      g,
      rt,
      {
        type: 'preJudge.setMode',
        mode: 'suggest',
        preJudgeConfig: { engine: 'claude', modelId: 'opus', effort: 'high' },
      },
      { now: 2000 },
    );

    expect(res.changed).toBe(true);
    expect(res.record.preJudgeMode).toBe('suggest');
    expect(res.record.roles.preJudge).toEqual({ engine: 'claude', modelId: 'opus', effort: 'high' });
    expect(res.record.preJudgeSettled).toBe(false);
  });

  it('judging 已有推荐时切 suggest -> auto 且配置未变，保留原推荐以便直接自动采纳', () => {
    const rec = { strategy: 'adoptA' as const, summary: 'A 更稳妥', detail: 'detail' };
    const g = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      preJudgeRecommendation: rec,
      preJudgeSettled: true,
      roles: {
        ...makeGroup().roles,
        preJudge: { engine: 'claude', modelId: 'sonnet' },
      },
      sessions: { ...makeGroup().sessions, preJudge: 's-pj' },
    });
    const rt = createInitialRaceRuntimeState(g);

    const res = applyRaceTransition(
      g,
      rt,
      {
        type: 'preJudge.setMode',
        mode: 'auto',
        preJudgeConfig: { engine: 'claude', modelId: 'sonnet' },
      },
      { now: 2100 },
    );

    expect(res.changed).toBe(true);
    expect(res.record.preJudgeMode).toBe('auto');
    expect(res.record.preJudgeRecommendation).toEqual(rec);
    expect(res.record.preJudgeSettled).toBe(true);
    expect(res.record.sessions.preJudge).toBe('s-pj');
  });

  it('judging 已有推荐时若原子切换模型/引擎，淘汰旧 preJudge 会话并重置推荐重新评审', () => {
    const g = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      preJudgeRecommendation: { strategy: 'adoptA', summary: 'old', detail: 'old detail' },
      preJudgeSettled: true,
      roles: {
        ...makeGroup().roles,
        preJudge: { engine: 'claude', modelId: 'sonnet' },
      },
      sessions: { ...makeGroup().sessions, preJudge: 's-pj' },
    });
    const rt = createInitialRaceRuntimeState(g);

    const res = applyRaceTransition(
      g,
      rt,
      {
        type: 'preJudge.setMode',
        mode: 'auto',
        preJudgeConfig: { engine: 'codex', modelId: 'gpt-5' },
      },
      { now: 2200 },
    );

    expect(res.changed).toBe(true);
    expect(res.record.preJudgeMode).toBe('auto');
    expect(res.record.roles.preJudge).toEqual({ engine: 'codex', modelId: 'gpt-5' });
    expect(res.record.sessions.preJudge).toBeUndefined();
    expect(res.record.preJudgeRecommendation).toBeUndefined();
    expect(res.record.preJudgeSettled).toBe(false);
  });

  it('切回 off/designate 时忽略 preJudgeConfig 且清理推荐与会话', () => {
    const g = makeGroup({
      stage: 'planning',
      preJudgeMode: 'suggest',
      roles: { ...makeGroup().roles, preJudge: { engine: 'kimi', modelId: 'k2' } },
      sessions: { ...makeGroup().sessions, preJudge: 's-pj' },
      preJudgeSettled: false,
    });
    const rt = createInitialRaceRuntimeState(g);

    const res = applyRaceTransition(
      g,
      rt,
      {
        type: 'preJudge.setMode',
        mode: 'designate',
        designateStrategy: 'adoptB',
        preJudgeConfig: { engine: 'codex', modelId: 'gpt-5' },
      },
      { now: 2300 },
    );

    expect(res.changed).toBe(true);
    expect(res.record.preJudgeMode).toBe('designate');
    expect(res.record.designateStrategy).toBe('adoptB');
    expect(res.record.roles.preJudge).toEqual({ engine: 'kimi', modelId: 'k2' });
    expect(res.record.sessions.preJudge).toBeUndefined();
    expect(res.record.preJudgeSettled).toBeUndefined();
  });
});

describe('raceReducer · P0-4 异步回退并发锁与 P1-2 cleanRedo 生命周期', () => {
  it('role.updateConfig 带 revertingBuilder 时递增代际、持锁禁普通 resume、成功后置 cleanRedo 并持久化剥离瞬态字段', () => {
    const g = makeGroup({
      stage: 'building',
      sessions: { ...makeGroup().sessions, builder: 's-b1' },
      builderSessions: ['s-b1'],
      builderHandoff: { reason: 'stopped', fromSessionId: 's-b1', stage: 'building', lastProgress: 'M a.ts' },
    });
    const rt: RaceRuntimeState = createInitialRaceRuntimeState(g);

    // 1. 进入异步回退窗口
    const lockRes = applyRaceTransition(
      g,
      rt,
      {
        type: 'role.updateConfig',
        role: 'builder',
        config: { engine: 'kimi', modelId: 'k2' },
        retireSession: true,
        revertingBuilder: true,
      },
      { now: 3000 },
    );
    expect(lockRes.changed).toBe(true);
    expect(lockRes.runtime.generation).toBe(1);
    expect(lockRes.runtime.revertingBuilder).toBe(true);
    expect(lockRes.runtime.revertingBuilderGeneration).toBe(1);
    expect(lockRes.record.revertingBuilder).toBe(true);
    expect(lockRes.record.preparingRoles).toEqual(['builder']);
    expect(lockRes.record.sessions.builder).toBeUndefined();
    expect(lockRes.record.builderSessions).toEqual(['s-b1']);
    expect(lockRes.record.cleanRedo).toBeUndefined();

    // 落盘裁剪不得夹带瞬态锁字段
    const persisted = toPersistedRaceGroup(lockRes.record);
    expect(persisted.revertingBuilder).toBeUndefined();
    expect(persisted.preparingRoles).toBeUndefined();

    // 2. 回退窗口期间普通 resume 与并发 updateRole/overrideAudit/stopRole 均被拒；stale_generation 异步写入被拒
    const blockedResume = applyRaceTransition(lockRes.record, lockRes.runtime, { type: 'resume.begin' }, { now: 3100 });
    expect(blockedResume.changed).toBe(false);
    expect(blockedResume.rejectionReason).toBe('invalid_state');

    const blockedRoleUpdate = applyRaceTransition(
      lockRes.record,
      lockRes.runtime,
      { type: 'role.updateConfig', role: 'builder', config: { engine: 'codex', modelId: 'gpt-5' } },
      { now: 3110 },
    );
    expect(blockedRoleUpdate.changed).toBe(false);
    expect(blockedRoleUpdate.rejectionReason).toBe('invalid_state');

    const staleWrite = applyRaceTransition(
      lockRes.record,
      lockRes.runtime,
      { type: 'building.markStarted', sessionId: 's-b1' },
      { now: 3150, generation: 0 },
    );
    expect(staleWrite.rejectionReason).toBe('stale_generation');

    // 3. 异步回退成功经 builder.setReverting({ active: false, cleanRedo: true }) 解锁并置 cleanRedo=true
    const finishRevert = applyRaceTransition(
      lockRes.record,
      lockRes.runtime,
      {
        type: 'builder.setReverting',
        active: false,
        generation: 1,
        cleanRedo: true,
      },
      { now: 3200, generation: 1 },
    );
    expect(finishRevert.changed).toBe(true);
    expect(finishRevert.record.revertingBuilder).toBeUndefined();
    expect(finishRevert.record.preparingRoles).toBeUndefined();
    expect(finishRevert.record.cleanRedo).toBe(true);
    expect(finishRevert.record.builderHandoff).toBeUndefined();
    expect(finishRevert.record.builderSessions).toBeUndefined();
    expect(finishRevert.runtime.revertingBuilder).toBe(false);
    expect(finishRevert.runtime.revertingBuilderGeneration).toBeUndefined();

    // 非异步回退分支（未加锁）也支持 role.updateConfig({ clearBuilderProgress: true }) 清零重做
    const syncClear = applyRaceTransition(
      makeGroup({
        stage: 'building',
        sessions: { ...makeGroup().sessions, builder: 's-b1' },
        builderSessions: ['s-b1'],
        builderHandoff: { reason: 'stopped', fromSessionId: 's-b1', stage: 'building' },
      }),
      createInitialRaceRuntimeState(),
      {
        type: 'role.updateConfig',
        role: 'builder',
        config: { engine: 'kimi', modelId: 'k2' },
        retireSession: true,
        clearBuilderProgress: true,
      },
      { now: 3250 },
    );
    expect(syncClear.changed).toBe(true);
    expect(syncClear.record.cleanRedo).toBe(true);
    expect(syncClear.record.builderHandoff).toBeUndefined();

    // 4. 若离开 building/repairing（如进入 auditing），cleanRedo 自动清零
    const toAudit = applyRaceTransition(
      finishRevert.record,
      finishRevert.runtime,
      { type: 'stage.set', stage: 'auditing' },
      { now: 3300 },
    );
    expect(toAudit.record.cleanRedo).toBeUndefined();
  });

  it('repair.reopen 异步回退加锁：成功经 builder.setReverting 置 cleanRedo，失败经 halt.markInterrupted 保留 builderSessions 以支持 P1-6 重试', () => {
    const doneGroup = makeGroup({
      stage: 'done',
      outcome: 'undelivered',
      delivered: false,
      repairRound: 2,
      maxRepairRounds: 2,
      sessions: { ...makeGroup().sessions, builder: 's-b2' },
      builderSessions: ['s-b1', 's-b2'],
      repairHistory: [{ round: 1, trigger: { passed: false, issues: ['e1'] }, startedAt: 1000 }],
    });
    const rt = createInitialRaceRuntimeState(doneGroup);

    const reopenRes = applyRaceTransition(
      doneGroup,
      rt,
      {
        type: 'repair.reopen',
        addRounds: 2,
        builderConfig: { engine: 'claude', modelId: 'sonnet' },
        retireBuilderSession: true,
        revertBuilderChanges: true,
        revertingBuilder: true,
      },
      { now: 4000 },
    );
    expect(reopenRes.record.stage).toBe('repairing');
    expect(reopenRes.record.revertingBuilder).toBe(true);
    expect(reopenRes.record.preparingRoles).toEqual(['builder']);
    expect(reopenRes.record.cleanRedo).toBeUndefined();
    expect(reopenRes.record.builderSessions).toEqual(['s-b1', 's-b2']);
    expect(reopenRes.runtime.revertingBuilder).toBe(true);
    expect(reopenRes.runtime.revertingBuilderGeneration).toBe(1);

    // 路径 A：回退失败 → builder.setReverting(false) + halt.markInterrupted 释放锁但不置 cleanRedo，且保留 builderSessions
    const failRelease = applyRaceTransition(
      reopenRes.record,
      reopenRes.runtime,
      { type: 'builder.setReverting', active: false, generation: 1 },
      { now: 4100, generation: 1 },
    );
    expect(failRelease.record.revertingBuilder).toBeUndefined();
    expect(failRelease.record.preparingRoles).toBeUndefined();
    expect(failRelease.record.cleanRedo).toBeUndefined();
    expect(failRelease.record.builderSessions).toEqual(['s-b1', 's-b2']);
    expect(failRelease.runtime.revertingBuilder).toBe(false);

    const haltRes = applyRaceTransition(
      failRelease.record,
      failRelease.runtime,
      { type: 'halt.markInterrupted', message: 'git revert failed', clearChain: true },
      { now: 4150 },
    );
    expect(haltRes.record.interrupted).toBe(true);
    // 解锁后用户可再次 resume 或在调整弹窗重试回退
    const canResumeAgain = applyRaceTransition(haltRes.record, haltRes.runtime, { type: 'resume.begin' }, { now: 4200 });
    expect(canResumeAgain.runtime.resuming).toBe(true);

    // 路径 B：回退成功 → builder.setReverting(false, cleanRedo: true) 置 cleanRedo=true 并清历史；repair.finishTurn 后清 cleanRedo
    const okRelease = applyRaceTransition(
      reopenRes.record,
      reopenRes.runtime,
      { type: 'builder.setReverting', active: false, generation: 1, cleanRedo: true },
      { now: 4300, generation: 1 },
    );
    expect(okRelease.record.cleanRedo).toBe(true);
    expect(okRelease.record.builderSessions).toBeUndefined();
    expect(okRelease.record.builderHandoff).toBeUndefined();

    const finishTurn = applyRaceTransition(
      okRelease.record,
      okRelease.runtime,
      { type: 'repair.finishTurn', round: 1, endedAt: 4400 },
      { now: 4400 },
    );
    expect(finishTurn.record.cleanRedo).toBeUndefined();
  });

  it('resume.begin({ forceTakeover: true }) 可强行接管并解除卡住的 revertingBuilder 锁', () => {
    const g = makeGroup({ stage: 'repairing', revertingBuilder: true, preparingRoles: ['builder'] });
    const rt: RaceRuntimeState = {
      ...createInitialRaceRuntimeState(g),
      generation: 3,
      revertingBuilder: true,
      revertingBuilderGeneration: 3,
    };
    const takeover = applyRaceTransition(g, rt, { type: 'resume.begin', forceTakeover: true }, { now: 5000 });
    expect(takeover.record.revertingBuilder).toBeUndefined();
    expect(takeover.record.preparingRoles).toBeUndefined();
    expect(takeover.runtime.generation).toBe(4);
    expect(takeover.runtime.revertingBuilder).toBe(false);
    expect(takeover.runtime.revertingBuilderGeneration).toBeUndefined();
  });
});

describe('raceReducer · NEW-P0-1 / NEW-P1-1 / NEW-P1-2 / NEW-P2-3 回归', () => {
  it('NEW-P0-1：非当前阶段活跃拥有者的 role.updateConfig(retireSession) 不递增全局 generation，避免误杀在途链', () => {
    for (const stage of ['planning', 'rebuttal', 'building', 'auditing', 'repairing'] as const) {
      const g = makeGroup({
        stage,
        preJudgeMode: 'suggest',
        roles: { ...makeGroup().roles, preJudge: { engine: 'kimi', modelId: 'k2' } },
        sessions: { ...makeGroup().sessions, preJudge: 's-pj' },
      });
      const rt = createInitialRaceRuntimeState(g);
      const judgeRes = applyRaceTransition(
        g,
        rt,
        { type: 'role.updateConfig', role: 'judge', config: { engine: 'claude', modelId: 'opus' }, retireSession: true },
        { now: 6000 },
      );
      expect(judgeRes.runtime.generation).toBe(0);
      expect(judgeRes.record.sessions.judge).toBeUndefined();

      const pjRes = applyRaceTransition(
        judgeRes.record,
        judgeRes.runtime,
        { type: 'role.updateConfig', role: 'preJudge', config: { engine: 'codex', modelId: 'gpt-5' }, retireSession: true },
        { now: 6010 },
      );
      expect(pjRes.runtime.generation).toBe(0);
    }

    // judging 未采纳时更新 judge 也不递增 generation（免杀 runPreJudge）；已采纳时更新 judge 才递增
    const judgingPre = makeGroup({ stage: 'judging', preJudgeMode: 'suggest', adopt: undefined });
    const rtPre = createInitialRaceRuntimeState(judgingPre);
    expect(
      applyRaceTransition(
        judgingPre,
        rtPre,
        { type: 'role.updateConfig', role: 'judge', config: { engine: 'kimi', modelId: 'k3' }, retireSession: true },
        { now: 6100 },
      ).runtime.generation,
    ).toBe(0);

    const judgingAdopted = makeGroup({ stage: 'judging', adopt: { strategy: 'adoptA' } });
    expect(
      applyRaceTransition(
        judgingAdopted,
        createInitialRaceRuntimeState(judgingAdopted),
        { type: 'role.updateConfig', role: 'judge', config: { engine: 'kimi', modelId: 'k3' }, retireSession: true },
        { now: 6110 },
      ).runtime.generation,
    ).toBe(1);
  });

  it('NEW-P1-1：repairing 未审计末轮已写 decision 后换执行者/干净回退重做，重置末轮表态字段不跳过新执行者', () => {
    const round1 = {
      round: 1,
      trigger: { passed: false, issues: ['e1'] },
      decision: 'accept_all' as const,
      builderMessageId: 'm1',
      builderStartedFor: 's-b1',
      startedAt: 100,
      endedAt: 200,
    };
    const g = makeGroup({
      stage: 'repairing',
      repairRound: 1,
      sessions: { ...makeGroup().sessions, builder: 's-b1' },
      repairHistory: [round1],
    });
    const rt = createInitialRaceRuntimeState(g);

    const lockRes = applyRaceTransition(
      g,
      rt,
      {
        type: 'role.updateConfig',
        role: 'builder',
        config: { engine: 'kimi', modelId: 'k3' },
        retireSession: true,
        revertingBuilder: true,
        reopenUnfinishedRepair: true,
      },
      { now: 7000 },
    );
    expect(lockRes.record.repairHistory?.[0]).toMatchObject({
      round: 1,
      decision: undefined,
      endedAt: undefined,
      builderStartedFor: undefined,
    });

    // 同模型 cleanRedo 成功也重置未审计末轮
    const sameModelGroup = makeGroup({
      stage: 'repairing',
      repairRound: 1,
      sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j', auditor: 's-aud' },
      builderSessions: ['s-b1'],
      revertingBuilder: true,
      preparingRoles: ['builder'],
      repairHistory: [round1],
    });
    const sameModelRt: RaceRuntimeState = {
      ...createInitialRaceRuntimeState(sameModelGroup),
      generation: 2,
      revertingBuilder: true,
      revertingBuilderGeneration: 2,
    };
    const cleanRes = applyRaceTransition(
      sameModelGroup,
      sameModelRt,
      { type: 'builder.setReverting', active: false, generation: 2, cleanRedo: true },
      { now: 7100, generation: 2 },
    );
    expect(cleanRes.record.repairHistory?.[0]).toMatchObject({
      round: 1,
      decision: undefined,
      endedAt: undefined,
      builderStartedFor: undefined,
    });
    expect(cleanRes.events).toContainEqual(expect.objectContaining({ type: 'race.repair' }));
  });

  it('NEW-P1-2：judging 未采纳态 preJudge.setMode 切走或换模型时递增 generation 并清 preparingRoles', () => {
    const g = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      preparingRoles: ['preJudge'],
      roles: { ...makeGroup().roles, preJudge: { engine: 'kimi', modelId: 'k2' } },
      sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j' },
    });
    const rt = createInitialRaceRuntimeState(g);

    const switched = applyRaceTransition(
      g,
      rt,
      { type: 'preJudge.setMode', mode: 'auto', preJudgeConfig: { engine: 'codex', modelId: 'gpt-5' } },
      { now: 8000 },
    );
    expect(switched.runtime.generation).toBe(1);
    expect(switched.record.preparingRoles).toBeUndefined();

    // 旧 spawn 返回的 role.sessionAssigned 被 stale_generation 拦截
    const staleAssign = applyRaceTransition(
      switched.record,
      switched.runtime,
      { type: 'role.sessionAssigned', role: 'preJudge', sessionId: 's-stale-pj' },
      { now: 8010, generation: 0 },
    );
    expect(staleAssign.rejectionReason).toBe('stale_generation');
  });

  it('NEW-P2-3：空台账旧数据 reopen 时补齐历史 closed 轮次；repairRound<=0 拒走 ensureRoundFromAudit', () => {
    const legacyDone = makeGroup({
      stage: 'done',
      outcome: 'undelivered',
      delivered: false,
      repairRound: 2,
      maxRepairRounds: 2,
      audit: { passed: false, issues: ['err'] },
      repairHistory: undefined,
    });
    const reopened = applyRaceTransition(
      legacyDone,
      createInitialRaceRuntimeState(legacyDone),
      { type: 'repair.reopen', addRounds: 1 },
      { now: 9000 },
    );
    expect(reopened.record.repairRound).toBe(2);
    expect(reopened.record.maxRepairRounds).toBe(3);
    expect(reopened.record.repairHistory).toHaveLength(1);
    expect(reopened.record.repairHistory![0]!.outcome).toEqual({ passed: false, issues: ['err'] });

    const zeroRound = makeGroup({
      stage: 'repairing',
      repairRound: 0,
      maxRepairRounds: 1,
      audit: { passed: false, issues: ['err'] },
    });
    const ensured = applyRaceTransition(
      zeroRound,
      createInitialRaceRuntimeState(zeroRound),
      { type: 'repair.ensureRoundFromAudit', startedAt: 9100 },
      { now: 9100 },
    );
    expect(ensured.changed).toBe(false);
    expect(ensured.rejectionReason).toBe('noop');
  });

  it('P1-3 / P1-1：error.set 纳入代际守卫；preJudge.reviewing 拒绝非 judging 阶段与 preparingRoles 并发重入；judge 退场/撤回清 preparingRoles', () => {
    const g = makeGroup({
      stage: 'judging',
      adopt: { strategy: 'adoptA' },
      preparingRoles: ['judge'],
      sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j' },
    });
    const rt: RaceRuntimeState = { ...createInitialRaceRuntimeState(g), generation: 2 };

    // 1. error.set 携带过期 generation 时必须被 stale_generation 拒绝，不污染 record.error
    const staleErr = applyRaceTransition(
      g,
      rt,
      { type: 'error.set', role: 'judge', message: 'stale judge error' },
      { now: 10_000, generation: 1 },
    );
    expect(staleErr.changed).toBe(false);
    expect(staleErr.rejectionReason).toBe('stale_generation');
    expect(staleErr.record.error).toBeUndefined();

    // 同代或未传 generation（如同步 finalize 校验）照常写入 error
    const syncErr = applyRaceTransition(
      g,
      rt,
      { type: 'error.set', role: 'judge', message: 'sync error' },
      { now: 10_010 },
    );
    expect(syncErr.changed).toBe(true);
    expect(syncErr.record.error).toBe('sync error');

    // 2. adopt.revoke 递增 generation 并同步清掉 judge 的 preparingRoles
    const revoked = applyRaceTransition(g, rt, { type: 'adopt.revoke' }, { now: 10_020 });
    expect(revoked.changed).toBe(true);
    expect(revoked.runtimeChanged).toBe(true);
    expect(revoked.runtime.generation).toBe(3);
    expect(revoked.record.preparingRoles).toBeUndefined();

    // 2b. finalPlan.invalidateForRerun 即使 finalPlan/error/interrupted/preparingRoles 全空也不 noop，必递增 generation 并清 judge preparingRoles
    const rerunPrep = applyRaceTransition(g, rt, { type: 'finalPlan.invalidateForRerun' }, { now: 10_022 });
    expect(rerunPrep.changed).toBe(true);
    expect(rerunPrep.runtimeChanged).toBe(true);
    expect(rerunPrep.runtime.generation).toBe(3);
    expect(rerunPrep.record.preparingRoles).toBeUndefined();

    const cleanAdoptG = makeGroup({
      stage: 'judging',
      adopt: { strategy: 'adoptA' },
      finalPlan: undefined,
      error: undefined,
      interrupted: false,
      preparingRoles: undefined,
    });
    const rerunClean = applyRaceTransition(
      cleanAdoptG,
      createInitialRaceRuntimeState(cleanAdoptG),
      { type: 'finalPlan.invalidateForRerun' },
      { now: 10_024 },
    );
    expect(rerunClean.changed).toBe(true);
    expect(rerunClean.runtime.generation).toBe(1);

    // 2c. role.updateConfig(judge, retireSession: true) 清 judge preparingRoles
    const judgeSwap = applyRaceTransition(
      g,
      rt,
      { type: 'role.updateConfig', role: 'judge', config: { engine: 'kimi', modelId: 'k3-new' }, retireSession: true },
      { now: 10_026 },
    );
    expect(judgeSwap.record.preparingRoles).toBeUndefined();
    expect(judgeSwap.runtime.generation).toBe(3);

    // 2d. planning.restart 清理 preJudge 会话、推荐、settled 与 preparingRoles
    const restartFromJudging = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      preJudgeRecommendation: { strategy: 'adoptA', summary: 'A 更好', detail: 'detail' },
      preJudgeSettled: true,
      preparingRoles: ['preJudge'],
      sessions: { racerA: 's-a', racerB: 's-b', preJudge: 's-pj', judge: 's-j' },
    });
    const restarted = applyRaceTransition(
      restartFromJudging,
      createInitialRaceRuntimeState(restartFromJudging),
      { type: 'planning.restart' },
      { now: 10_028 },
    );
    expect(restarted.record.stage).toBe('planning');
    expect(restarted.record.sessions.preJudge).toBeUndefined();
    expect(restarted.record.preJudgeRecommendation).toBeUndefined();
    expect(restarted.record.preJudgeSettled).toBeUndefined();
    expect(restarted.record.preparingRoles).toBeUndefined();

    // 2e. audit.override 清 preparingRoles
    const audOverG = makeGroup({
      stage: 'repairing',
      audit: { passed: false, issues: ['x'] },
      preparingRoles: ['builder'],
    });
    const overridden = applyRaceTransition(
      audOverG,
      createInitialRaceRuntimeState(audOverG),
      { type: 'audit.override' },
      { now: 10_029 },
    );
    expect(overridden.record.preparingRoles).toBeUndefined();

    // 3. preJudge.reviewing 拒绝非 judging 阶段（如 restartPlanning 回到 planning 后）
    const planningG = makeGroup({ stage: 'planning', preJudgeMode: 'suggest' });
    const badStage = applyRaceTransition(
      planningG,
      createInitialRaceRuntimeState(planningG),
      { type: 'preJudge.reviewing' },
      { now: 10_030 },
    );
    expect(badStage.changed).toBe(false);
    expect(badStage.rejectionReason).toBe('invalid_state');

    // 4. preJudge.reviewing 拒绝 preparingRoles 已含 preJudge 的重复进入
    const preppingG = makeGroup({ stage: 'judging', preJudgeMode: 'suggest', preparingRoles: ['preJudge'] });
    const dupReview = applyRaceTransition(
      preppingG,
      createInitialRaceRuntimeState(preppingG),
      { type: 'preJudge.reviewing' },
      { now: 10_040 },
    );
    expect(dupReview.changed).toBe(false);
    expect(dupReview.rejectionReason).toBe('invalid_state');

    // 5. R5 P1-2：adopt.set / adopt.revoke / finalPlan.invalidateForRerun / role.updateConfig(judge) 同步清 preJudge preparingRoles 并收敛未结算 preJudgeSettled
    const reviewingG = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      preJudgeSettled: false,
      preparingRoles: ['preJudge'],
    });
    const adoptedWhileReviewing = applyRaceTransition(
      reviewingG,
      createInitialRaceRuntimeState(reviewingG),
      { type: 'adopt.set', strategy: 'adoptA' },
      { now: 10_050 },
    );
    expect(adoptedWhileReviewing.changed).toBe(true);
    expect(adoptedWhileReviewing.record.preparingRoles).toBeUndefined();
    expect(adoptedWhileReviewing.record.preJudgeSettled).toBe(true);

    const adoptedDirtyG = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      adopt: { strategy: 'adoptA' },
      preJudgeSettled: false,
      preparingRoles: ['judge', 'preJudge'],
    });
    const revokedDirty = applyRaceTransition(
      adoptedDirtyG,
      createInitialRaceRuntimeState(adoptedDirtyG),
      { type: 'adopt.revoke' },
      { now: 10_060 },
    );
    expect(revokedDirty.record.preparingRoles).toBeUndefined();
    expect(revokedDirty.record.preJudgeSettled).toBe(true);

    const rerunDirty = applyRaceTransition(
      adoptedDirtyG,
      createInitialRaceRuntimeState(adoptedDirtyG),
      { type: 'finalPlan.invalidateForRerun' },
      { now: 10_070 },
    );
    expect(rerunDirty.record.preparingRoles).toBeUndefined();

    const judgeSwapDirty = applyRaceTransition(
      adoptedDirtyG,
      createInitialRaceRuntimeState(adoptedDirtyG),
      { type: 'role.updateConfig', role: 'judge', config: { engine: 'kimi', modelId: 'k3-j2' }, retireSession: true },
      { now: 10_080 },
    );
    expect(judgeSwapDirty.record.preparingRoles).toBeUndefined();

    // 5b. R6 P1-3：!adopt 态修改 judge（retireSession: true）不得抹掉在途 preJudge 的 preparingRoles，只清 judge
    const preAdoptPreJudgeG = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      adopt: undefined,
      preJudgeSettled: false,
      preparingRoles: ['judge', 'preJudge'],
    });
    const judgeSwapPreAdopt = applyRaceTransition(
      preAdoptPreJudgeG,
      createInitialRaceRuntimeState(preAdoptPreJudgeG),
      { type: 'role.updateConfig', role: 'judge', config: { engine: 'kimi', modelId: 'k3-j2' }, retireSession: true },
      { now: 10_085 },
    );
    expect(judgeSwapPreAdopt.record.preparingRoles).toEqual(['preJudge']);

    // 5c. R6 P2-2 + R7 P1-1：annotation.push 递增 generation、置 revisionPending=true 并清除 judge preparingRoles；finalPlan.set 收敛 revisionPending=false
    const reviseReadyG = makeGroup({
      stage: 'judging',
      adopt: { strategy: 'adoptA' },
      finalPlan: '## Plan v1',
      finalPlanVersion: 1,
      preparingRoles: ['judge'],
    });
    const pushedAnnotation = applyRaceTransition(
      reviseReadyG,
      createInitialRaceRuntimeState(reviseReadyG),
      { type: 'annotation.push', annotation: '补充边界校验' },
      { now: 10_088 },
    );
    expect(pushedAnnotation.changed).toBe(true);
    expect(pushedAnnotation.runtimeChanged).toBe(true);
    expect(pushedAnnotation.runtime.generation).toBe(1);
    expect(pushedAnnotation.record.preparingRoles).toBeUndefined();
    expect(pushedAnnotation.record.revisionPending).toBe(true);

    const pushedSecond = applyRaceTransition(
      pushedAnnotation.record,
      pushedAnnotation.runtime,
      { type: 'annotation.push', annotation: '二次追加批注' },
      { now: 10_089 },
    );
    expect(pushedSecond.record.annotations).toHaveLength(2);
    expect(pushedSecond.record.revisionPending).toBe(true);
    const settledPlan = applyRaceTransition(
      pushedSecond.record,
      pushedSecond.runtime,
      { type: 'finalPlan.set', plan: '## Plan v2' },
      { now: 10_090 },
    );
    expect(settledPlan.record.finalPlanVersion).toBe(2);
    expect(settledPlan.record.revisionPending).toBe(false);

    // R8 P2-4：finalPlan.invalidateForRerun / adopt.revoke / planning.restart / stage.set(building) / finish 均清 revisionPending
    expect(
      applyRaceTransition(pushedSecond.record, pushedSecond.runtime, { type: 'finalPlan.invalidateForRerun' }, { now: 10_090 }).record
        .revisionPending,
    ).toBeUndefined();
    expect(
      applyRaceTransition(
        makeGroup({ stage: 'judging', adopt: { strategy: 'adoptA' }, revisionPending: true }),
        createInitialRaceRuntimeState(),
        { type: 'adopt.revoke' },
        { now: 10_090 },
      ).record.revisionPending,
    ).toBeUndefined();
    expect(
      applyRaceTransition(
        makeGroup({ stage: 'judging', revisionPending: true }),
        createInitialRaceRuntimeState(),
        { type: 'planning.restart' },
        { now: 10_090 },
      ).record.revisionPending,
    ).toBeUndefined();
    expect(
      applyRaceTransition(pushedSecond.record, pushedSecond.runtime, { type: 'stage.set', stage: 'building' }, { now: 10_090 }).record
        .revisionPending,
    ).toBeUndefined();
    expect(
      applyRaceTransition(pushedSecond.record, pushedSecond.runtime, { type: 'finish', outcome: 'aborted' }, { now: 10_090 }).record
        .revisionPending,
    ).toBeUndefined();

    // 6. R5 P1-1 & R7 P2-2：planning.restart 与 stage.set 跨阶段清空 runtime.retryingRoles；同阶段 stage.set 保留 retryingRoles
    const retryRt = { ...createInitialRaceRuntimeState(restartFromJudging), retryingRoles: ['racerA' as const] };
    const restartedRetry = applyRaceTransition(restartFromJudging, retryRt, { type: 'planning.restart' }, { now: 10_091 });
    expect(restartedRetry.runtime.retryingRoles).toEqual([]);

    const planningRetryG = makeGroup({ stage: 'planning' });
    const planningRetryRt = { ...createInitialRaceRuntimeState(planningRetryG), retryingRoles: ['racerA' as const] };
    const sameStageSet = applyRaceTransition(planningRetryG, planningRetryRt, { type: 'stage.set', stage: 'planning' }, { now: 10_092 });
    expect(sameStageSet.runtime.retryingRoles).toEqual(['racerA']);
    const crossStageSet = applyRaceTransition(planningRetryG, planningRetryRt, { type: 'stage.set', stage: 'rebuttal' }, { now: 10_093 });
    expect(crossStageSet.runtime.retryingRoles).toEqual([]);

    // 7. R9 P1-3：跨代推进与切链迁移必须清空旧代 resuming 锁；非本环节未来角色调参不误清活跃 resuming
    const judgingBase = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      adopt: { strategy: 'adoptA' },
      finalPlan: '# v1',
      finalPlanVersion: 1,
    });
    const lockedRt = { ...createInitialRaceRuntimeState(judgingBase), generation: 3, resuming: true, resumingGeneration: 3 };
    const bumped = applyRaceTransition(judgingBase, lockedRt, { type: 'runtime.bumpGeneration' }, { now: 10_100 });
    expect(bumped.runtime.generation).toBe(4);
    expect(bumped.runtime.resuming).toBe(false);
    expect(bumped.runtime.resumingGeneration).toBeUndefined();

    const adopted = applyRaceTransition(
      makeGroup({ stage: 'judging', preJudgeMode: 'suggest' }),
      lockedRt,
      { type: 'adopt.set', strategy: 'adoptA' },
      { now: 10_101 },
    );
    expect(adopted.runtime.generation).toBe(4);
    expect(adopted.runtime.resuming).toBe(false);

    const revokedRes = applyRaceTransition(
      makeGroup({ stage: 'judging', preJudgeMode: 'suggest', adopt: { strategy: 'adoptA' } }),
      lockedRt,
      { type: 'adopt.revoke' },
      { now: 10_102 },
    );
    expect(revokedRes.changed).toBe(true);
    expect(revokedRes.runtime.resuming).toBe(false);

    const rerunRes = applyRaceTransition(judgingBase, lockedRt, { type: 'finalPlan.invalidateForRerun' }, { now: 10_103 });
    expect(rerunRes.changed).toBe(true);
    expect(rerunRes.runtime.resuming).toBe(false);

    const revisedRes = applyRaceTransition(judgingBase, lockedRt, { type: 'annotation.push', annotation: '改一下' }, { now: 10_104 });
    expect(revisedRes.changed).toBe(true);
    expect(revisedRes.runtime.resuming).toBe(false);

    const restartedRes = applyRaceTransition(
      makeGroup({ stage: 'judging', preJudgeMode: 'suggest' }),
      lockedRt,
      { type: 'planning.restart' },
      { now: 10_105 },
    );
    expect(restartedRes.changed).toBe(true);
    expect(restartedRes.runtime.resuming).toBe(false);

    // 未来角色（planning 中提前改 builder 配置，未推进 generation）不得误清当前活跃 resuming 锁
    const futureTune = applyRaceTransition(
      makeGroup({ stage: 'planning' }),
      lockedRt,
      { type: 'role.updateConfig', role: 'builder', config: { engine: 'kimi', modelId: 'k3-b' } },
      { now: 10_106 },
    );
    expect(futureTune.runtime.generation).toBe(3);
    expect(futureTune.runtime.resuming).toBe(true);
    expect(futureTune.runtime.resumingGeneration).toBe(3);
    // 无产物失效/会话退役时也必须发 race.sync，确保桌面与远端投影即刻刷新最新配置。
    expect(futureTune.events).toEqual([{ type: 'race.sync' }]);

    // 仅改在飞角色思考深度（不失效产物、不退役会话）同样发 race.sync。
    const effortOnlyTune = applyRaceTransition(
      makeGroup({ stage: 'planning', roles: { ...makeGroup().roles, racerA: { engine: 'codex', modelId: 'm', effort: 'high' } } }),
      createInitialRaceRuntimeState(makeGroup({ stage: 'planning' })),
      { type: 'role.updateConfig', role: 'racerA', config: { engine: 'codex', modelId: 'm', effort: 'xhigh' } },
      { now: 10_106 },
    );
    expect(effortOnlyTune.changed).toBe(true);
    expect(effortOnlyTune.record.roles.racerA.effort).toBe('xhigh');
    expect(effortOnlyTune.events).toEqual([{ type: 'race.sync' }]);

    // 若人工构造出跨代滞留的 resuming（resumingGeneration !== generation），resume.begin 必须放行而非误拦
    const staleResumingBegin = applyRaceTransition(
      makeGroup({ stage: 'building', interrupted: true }),
      { ...lockedRt, generation: 5, resuming: true, resumingGeneration: 3 },
      { type: 'resume.begin' },
      { now: 10_107 },
    );
    expect(staleResumingBegin.changed).toBe(true);
    expect(staleResumingBegin.runtime.resuming).toBe(true);
    expect(staleResumingBegin.runtime.resumingGeneration).toBe(5);
  });
});
