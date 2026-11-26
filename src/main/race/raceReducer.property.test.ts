/**
 * raceReducer 属性测试（fast-check 500 组随机并发指令与乱序/陈旧代际回调序列）。
 *
 * 覆盖核心不变量：
 *  1. `stage === 'done'` 硬终态锁定：永不回退工作阶段/config，终态仅允许 `undelivered → overridden` 唯一翻案。
 *  2. 终态清理完备性：`done` 时计时窗（`stageAt` / `roleAt`）、`chainActive`、`bgDrainSessions`、`activeAttempts` 恒关闭/清空。
 *  3. 旧代际零覆盖：携带 `ctx.generation !== runtime.generation` 的异步阶段/产物/回合写入一律拒绝且不改变状态与 `revision`。
 *  4. 单调 `revision`：`changed === true` 时严格 +1，`changed === false` 时保持不变。
 *  5. 持久态纯净：`toPersistedRaceGroup` 恒剥离 `bgDrainSessions / roleAt / stageAt`。
 *  6. 停摆态（`interrupted + error`）成对落账与 `resume` 准入自洽。
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ENGINE_IDS } from '@shared/engines';
import {
  RACE_ROLES,
  RACER_ROLES,
  readOnlyMode,
  resolveRoleMode,
  strategyTargetRacer,
  type RaceAdoptStrategy,
  type RaceGroup,
  type RaceOutcome,
  type RacePreJudgeMode,
  type RaceRole,
  type RaceRoleConfig,
  type RaceStage,
  type RacerRole,
} from '@shared/race';
import {
  applyRaceTransition,
  createInitialRaceRuntimeState,
  raceAvailableCommands,
  raceCommandAllowed,
  toPersistedRaceGroup,
  type RaceRuntimeState,
  type RaceTransition,
} from '@shared/raceReducer';
import { preJudgeModeHasRole } from '@shared/raceSpec';
import { READONLY_GUARD, finalPlanProblems, withGuard } from './racePrompts';

function makeInitialRace(withRacerC = true): RaceGroup {
  const cfg: RaceRoleConfig = { engine: 'codex', modelId: 'gpt-5' };
  return {
    id: 'race-prop',
    prompt: '把 X 改成 Y',
    cwd: '/tmp/repo',
    roles: {
      racerA: cfg,
      racerB: cfg,
      ...(withRacerC ? { racerC: cfg } : {}),
      judge: cfg,
      builder: cfg,
      auditor: cfg,
    },
    stage: 'planning',
    sessions: {},
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 2,
    revision: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

const ARB_STAGE = fc.constantFrom<RaceStage>('config', 'planning', 'rebuttal', 'judging', 'building', 'auditing', 'repairing', 'done');
const ARB_RACER = fc.constantFrom<RacerRole>('racerA', 'racerB', 'racerC');
const ARB_ROLE = fc.constantFrom<RaceRole>('racerA', 'racerB', 'racerC', 'preJudge', 'judge', 'builder', 'auditor');
const ARB_ENGINE = fc.constantFrom<'codex' | 'kimi' | 'omp'>('codex', 'kimi', 'omp');
const ARB_STRATEGY = fc.constantFrom<RaceAdoptStrategy>('adoptA', 'adoptB', 'adoptC', 'preferA', 'preferB', 'preferC');
const ARB_OUTCOME = fc.constantFrom<RaceOutcome>('delivered', 'overridden', 'undelivered', 'aborted');

const ARB_STEP: fc.Arbitrary<{ transition: RaceTransition; useStaleGen: boolean }> = fc.record({
  useStaleGen: fc.boolean(),
  transition: fc.oneof(
    ARB_STAGE.map((stage): RaceTransition => ({ type: 'stage.set', stage })),
    ARB_STRATEGY.map((strategy): RaceTransition => ({ type: 'adopt.set', strategy })),
    fc.constant<RaceTransition>({ type: 'adopt.revoke' }),
    fc.constant<RaceTransition>({ type: 'preJudge.reviewing' }),
    ARB_STRATEGY.map((strategy): RaceTransition => ({
      type: 'preJudge.recommend',
      recommendation: { strategy, summary: 'better', detail: 'better detail' },
    })),
    fc.constant<RaceTransition>({ type: 'preJudge.fallback', reason: 'parse failed' }),
    fc.constant<RaceTransition>({ type: 'preJudge.dismiss' }),
    fc.constant<RaceTransition>({ type: 'finalPlan.invalidateForRerun' }),
    fc.constant<RaceTransition>({ type: 'finalPlan.set', plan: '## Plan\n1. Do X' }),
    fc.constant<RaceTransition>({ type: 'annotation.push', annotation: 'fix edge' }),
    fc.tuple(ARB_ROLE, ARB_ENGINE).map(
      ([role, engine]): RaceTransition => ({
        type: 'role.updateConfig',
        role,
        config: { engine, modelId: 'm-new' },
        invalidateStageArtifacts: true,
        retireSession: true,
      }),
    ),
    ARB_ROLE.map((role): RaceTransition => ({ type: 'role.sessionAssigned', role, sessionId: `sid-${role}` })),
    ARB_ROLE.map((role): RaceTransition => ({ type: 'role.sessionUnlinked', role })),
    ARB_RACER.map((role): RaceTransition => ({ type: 'racer.eliminate', role, clearInterrupted: true })),
    ARB_RACER.map((role): RaceTransition => ({
      type: 'racer.artifactStored',
      key: role === 'racerA' ? 'planA' : role === 'racerB' ? 'planB' : 'planC',
      value: 'artifact',
    })),
    fc.constant<RaceTransition>({ type: 'planning.restart' }),
    fc.constant<RaceTransition>({ type: 'halt.markInterrupted', message: 'stopped or failed', clearChain: true }),
    fc.constant<RaceTransition>({ type: 'resume.clearInterrupted', clearError: true }),
    fc.constant<RaceTransition>({ type: 'resume.begin' }),
    fc.constant<RaceTransition>({ type: 'resume.end' }),
    fc.constant<RaceTransition>({ type: 'building.markStarted', sessionId: 'sid-builder' }),
    fc.constant<RaceTransition>({ type: 'building.rollbackStarted', sessionId: 'sid-builder' }),
    fc.constant<RaceTransition>({
      type: 'repair.openRound',
      trigger: { passed: false, issues: ['issue-1'], body: 'FAIL' },
    }),
    fc.constant<RaceTransition>({
      type: 'repair.startTurn',
      round: 1,
      builderMessageId: 'msg-1',
      builderSessionId: 'sid-builder',
    }),
    fc.constant<RaceTransition>({
      type: 'repair.finishTurn',
      round: 1,
      decision: 'accept_all',
    }),
    fc.boolean().map((passed): RaceTransition => ({
      type: 'audit.record',
      audit: { passed, issues: passed ? [] : ['issue-1'], body: passed ? 'PASS' : 'FAIL' },
    })),
    fc.constant<RaceTransition>({ type: 'audit.override' }),
    ARB_OUTCOME.map((outcome): RaceTransition => ({ type: 'finish', outcome })),
    fc.constant<RaceTransition>({ type: 'receipt.recorded', receiptKey: 'race-prop:1:delivered' }),
    fc.boolean().map((active): RaceTransition => ({ type: 'runtime.setChainActive', active })),
    fc.tuple(ARB_RACER, fc.boolean()).map(([role, active]): RaceTransition => ({ type: 'runtime.setRetrying', role, active })),
    fc.boolean().map((awaiting): RaceTransition => ({ type: 'runtime.setBgDrain', sessionId: 'sid-builder', awaiting })),
    fc.constant<RaceTransition>({ type: 'runtime.bumpGeneration' }),
    fc.tuple(ARB_ROLE, fc.boolean()).map(([role, set]): RaceTransition => ({
      type: 'runtime.setAttempt',
      role,
      attemptId: set ? `att-${role}` : undefined,
    })),
    fc.boolean().map((open): RaceTransition => ({
      type: 'runtime.setClocks',
      stageAt: open ? 500 : undefined,
      roleAt: open ? { builder: 500 } : {},
    })),
  ),
});

describe('raceReducer 并发与乱序属性不变量', () => {
  it('500 组随机并发操作与乱序/旧代回调保持硬终态、计时归零、代际隔离与持久态纯净', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.array(ARB_STEP, { minLength: 10, maxLength: 60 }), (withRacerC, steps) => {
        let record = makeInitialRace(withRacerC);
        let runtime: RaceRuntimeState = createInitialRaceRuntimeState(record);
        let now = 1000;
        let seenDone = false;
        let lockedOutcome: RaceOutcome | undefined;

        for (const step of steps) {
          now += 10;
          const prevRev = record.revision ?? 0;
          const prevRecord = record;
          const prevRuntime = runtime;
          const genArg = step.useStaleGen ? runtime.generation - 1 : runtime.generation;
          const res = applyRaceTransition(record, runtime, step.transition, { now, generation: genArg });

          if (res.changed) {
            expect(res.record.revision).toBe(prevRev + 1);
          } else {
            expect(res.record.revision ?? 0).toBe(prevRev);
            expect(res.record).toBe(prevRecord);
          }

          if (step.useStaleGen && res.rejectionReason === 'stale_generation') {
            expect(res.changed).toBe(false);
            expect(res.runtimeChanged).toBe(false);
            expect(res.record).toBe(prevRecord);
            expect(res.runtime).toBe(prevRuntime);
          }

          record = res.record;
          runtime = res.runtime;

          // 1. 持久态绝不携带运行态字段
          const persisted = toPersistedRaceGroup({
            ...record,
            bgDrainSessions: ['sid-builder'],
            roleAt: { builder: 123 },
            stageAt: 123,
          });
          expect('bgDrainSessions' in persisted).toBe(false);
          expect('roleAt' in persisted).toBe(false);
          expect('stageAt' in persisted).toBe(false);

          // 2. done 硬终态不可逆、终态时钟/挂起/尝试全关闭、仅允许 undelivered -> overridden
          if (seenDone) {
            expect(record.stage).toBe('done');
            if (lockedOutcome === 'delivered' || lockedOutcome === 'overridden' || lockedOutcome === 'aborted') {
              expect(record.outcome).toBe(lockedOutcome);
            } else if (lockedOutcome === 'undelivered') {
              expect(record.outcome === 'undelivered' || record.outcome === 'overridden').toBe(true);
            }
          }
          if (record.stage === 'done') {
            seenDone = true;
            lockedOutcome = record.outcome;
            expect(record.delivered).toBe(record.outcome === 'delivered' || record.outcome === 'overridden');
            expect(record.interrupted).toBe(false);
            expect(record.error).toBeUndefined();
            expect(runtime.stageAt).toBeUndefined();
            expect(Object.keys(runtime.roleAt)).toHaveLength(0);
            expect(runtime.bgDrainSessions).toHaveLength(0);
            expect(Object.keys(runtime.activeAttempts)).toHaveLength(0);
            expect(runtime.chainActive).toBe(false);
            expect(raceCommandAllowed(record, { type: 'resume' }).ok).toBe(false);
            if (record.outcome === 'undelivered') {
              const expected =
                record.audit && !record.audit.passed && !record.delivered
                  ? ['overrideAudit', 'reopen']
                  : ['reopen'];
              expect(raceAvailableCommands(record)).toEqual(expected);
            } else {
              expect(raceAvailableCommands(record)).toEqual([]);
            }
          } else {
            // 非终态允许 resume；No-Dead-End：至少存在 >=1 条推进/恢复/取消命令；halt.markInterrupted 必 paired error
            expect(raceCommandAllowed(record, { type: 'resume' }).ok).toBe(true);
            expect(raceCommandAllowed(record, { type: 'cancel' }).ok).toBe(true);
            expect(raceAvailableCommands(record).length).toBeGreaterThanOrEqual(1);
            if (record.eliminated?.length && record.designateStrategy) {
              const target = strategyTargetRacer(record.designateStrategy);
              expect(record.eliminated.includes(target!)).toBe(false);
            }
            if (step.transition.type === 'halt.markInterrupted' && res.changed) {
              expect(record.interrupted).toBe(true);
              expect(record.error).toBe(step.transition.message);
            }
          }

          // 3. 无活跃尝试且归零时钟后，计时窗必须完全关闭
          if (
            step.transition.type === 'runtime.setClocks' &&
            step.transition.stageAt === undefined &&
            Object.keys(runtime.activeAttempts).length === 0
          ) {
            expect(runtime.stageAt).toBeUndefined();
            expect(Object.keys(runtime.roleAt)).toHaveLength(0);
          }
        }
      }),
      { numRuns: 500 },
    );
  });

  it('G-RACE-3 · No-Dead-End / Mode-Role / Eliminated-Strategy 互斥（500 组随机可达状态属性校验）', () => {
    const ARB_ACTIVE_STAGE = fc.constantFrom<RaceStage>(
      'planning',
      'rebuttal',
      'judging',
      'building',
      'auditing',
      'repairing',
    );
    const ARB_MODE = fc.constantFrom<RacePreJudgeMode>('off', 'suggest', 'designate', 'auto');
    fc.assert(
      fc.property(
        ARB_ACTIVE_STAGE,
        ARB_MODE,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        ARB_RACER,
        (stage, preJudgeMode, withRacerC, interrupted, hasAdopt, hasFinalPlan, elimRole) => {
          const base = makeInitialRace(withRacerC);
          const designateStrategy: RaceAdoptStrategy | undefined =
            preJudgeMode === 'designate'
              ? withRacerC
                ? 'preferC'
                : 'adoptA'
              : undefined;
          let record: RaceGroup = {
            ...base,
            stage,
            preJudgeMode,
            designateStrategy,
            interrupted,
            ...(interrupted ? { error: 'halted' } : {}),
            adopt:
              stage === 'building' || stage === 'auditing' || stage === 'repairing' || (stage === 'judging' && hasAdopt)
                ? { strategy: 'adoptA' }
                : undefined,
            finalPlan:
              stage === 'building' || stage === 'auditing' || stage === 'repairing' || (stage === 'judging' && hasAdopt && hasFinalPlan)
                ? '# Final Plan'
                : undefined,
            audit: stage === 'repairing' ? { passed: false, issues: ['bug'], body: 'FAIL' } : undefined,
          };
          let runtime = createInitialRaceRuntimeState(record);

          // 随机在合法窗口触发一次剔除（仅 3 人时允许）
          if ((stage === 'planning' || stage === 'rebuttal' || (stage === 'judging' && !record.adopt)) && withRacerC) {
            const elimRes = applyRaceTransition(record, runtime, { type: 'racer.eliminate', role: elimRole }, { now: 200 });
            expect(elimRes.changed).toBe(true);
            record = elimRes.record;
            runtime = elimRes.runtime;
            // 剔除后活跃选手严格 >= 2，且策略与被剔除者互斥
            const activeRacers = RACER_ROLES.filter((r) => Boolean(record.roles[r]) && !record.eliminated?.includes(r));
            expect(activeRacers.length).toBeGreaterThanOrEqual(2);
            if (record.designateStrategy) {
              expect(record.eliminated).not.toContain(strategyTargetRacer(record.designateStrategy));
            }
          }

          // No-Dead-End：任何可达非终态均有推进/恢复/取消出口，judging 必有决策或定稿或重跑出口
          const cmds = raceAvailableCommands(record);
          expect(cmds.length).toBeGreaterThanOrEqual(1);
          expect(cmds).toContain('resume');
          expect(cmds).toContain('cancel');
          if (record.stage === 'judging') {
            if (!record.adopt) {
              expect(cmds).toContain('adopt');
              expect(cmds).toContain('restartPlanning');
            } else if (!record.finalPlan) {
              expect(cmds).toContain('rerunJudge');
              expect(cmds).toContain('revokeAdopt');
            } else {
              expect(cmds).toContain('revise');
              expect(cmds).toContain('finalize');
              expect(cmds).toContain('rerunJudge');
            }
          }

          // Mode-Role 隔离：off / designate 时状态机绝不放行 updateRole('preJudge')
          const canUpdatePreJudge = raceCommandAllowed(
            { ...record, roles: { ...record.roles, preJudge: { engine: 'kimi', modelId: 'k3' } } },
            { type: 'updateRole', role: 'preJudge' },
          ).ok;
          expect(canUpdatePreJudge).toBe(preJudgeModeHasRole(record.preJudgeMode));
        },
      ),
      { numRuns: 500 },
    );
  });

  it('G-RACE-3 · Review 只读与零写不变量（全引擎只读沙箱/护栏 + finalPlanProblems 拦截 + 终态零写锁）', () => {
    // 1. 全引擎下非 builder 角色必须走只读沙箱（planMode=true）或明确触发 READONLY_GUARD 护栏；dsh 非 builder 恒锁定 standard
    for (const engine of ENGINE_IDS) {
      const ro = readOnlyMode(engine);
      for (const role of [...RACE_ROLES, 'preJudge'] as RaceRole[]) {
        const mode = resolveRoleMode(role, { engine, modelId: 'm', agentPreset: 'minimal' });
        if (role === 'builder') {
          expect(mode.permissionMode).toBe('auto');
          expect(mode.planMode).toBe(false);
        } else {
          expect(mode.planMode).toBe(ro.planMode);
          expect(mode.permissionMode).toBe(ro.permissionMode);
          expect(mode.planMode === true || ro.planMode === false).toBe(true);
          if (engine === 'dsh') {
            expect(mode.agentPreset).toBe('standard');
          } else {
            expect(mode.agentPreset).toBeUndefined();
          }
          if (ro.planMode === false) {
            expect(withGuard('PROMPT', true)).toContain(READONLY_GUARD);
          }
        }
      }
    }

    // 2. finalPlanProblems 严禁规划内部只读约束、状态声明与引擎私有虚拟引用漏入实施阶段
    expect(finalPlanProblems(undefined).length).toBeGreaterThan(0);
    expect(finalPlanProblems('已完成，待办清零').length).toBeGreaterThan(0);
    expect(
      finalPlanProblems(
        `# 方案\n## 目标\n完成改造\n## 步骤\n1. 修改模块 A\n2. 运行验证\n## 验收\n测试全部通过\n${READONLY_GUARD}\n${'补充说明 '.repeat(40)}`,
      ).some((p) => p.includes('只读')),
    ).toBe(true);
    expect(
      finalPlanProblems(
        `# 方案\n## 目标\n完成改造\n## 步骤\n1. 见 local://plan-1.md\n2. 验证\n## 验收\n通过\n${'详细说明 '.repeat(45)}`,
      ).some((p) => p.includes('虚拟路径')),
    ).toBe(true);

    // 3. delivered / overridden / aborted 终态拒绝所有写变更（含 stage.set / adopt.set / role.updateConfig / racer.eliminate / planning.restart / audit.record / finish）
    const writeTransitions: RaceTransition[] = [
      { type: 'stage.set', stage: 'repairing' },
      { type: 'adopt.set', strategy: 'adoptA' },
      { type: 'adopt.revoke' },
      { type: 'finalPlan.set', plan: 'mutated' },
      { type: 'annotation.push', annotation: 'mutated' },
      { type: 'role.updateConfig', role: 'builder', config: { engine: 'kimi', modelId: 'k3' } },
      { type: 'racer.eliminate', role: 'racerA' },
      { type: 'planning.restart' },
      { type: 'halt.markInterrupted', message: 'boom' },
      { type: 'building.markStarted', sessionId: 's-b' },
      { type: 'repair.openRound', trigger: { passed: false, issues: ['x'], body: 'FAIL' } },
      { type: 'audit.record', audit: { passed: true, issues: [], body: 'PASS' } },
      { type: 'audit.override' },
      { type: 'finish', outcome: 'delivered' },
    ];
    for (const outcome of ['delivered', 'overridden', 'aborted'] as const) {
      const doneRecord: RaceGroup = {
        ...makeInitialRace(true),
        stage: 'done',
        outcome,
        delivered: outcome !== 'aborted',
        auditOverridden: outcome === 'overridden',
        revision: 10,
      };
      const doneRuntime = createInitialRaceRuntimeState(doneRecord);
      for (const tr of writeTransitions) {
        const res = applyRaceTransition(doneRecord, doneRuntime, tr, { now: 999 });
        expect(res.changed, `${outcome} should reject ${tr.type}`).toBe(false);
        expect(res.record).toBe(doneRecord);
      }
    }
  });

  it('显式校验旧代际写入被拒与 undelivered → overridden 唯一翻案规则', () => {
    let record = makeInitialRace(false);
    let runtime = createInitialRaceRuntimeState(record);

    const bumped = applyRaceTransition(record, runtime, { type: 'planning.restart' }, { now: 10 });
    expect(bumped.changed).toBe(true);
    expect(bumped.runtime.generation).toBe(1);
    record = bumped.record;
    runtime = bumped.runtime;

    // 旧代 (generation=0) 迟到产物落盘必须被拒
    const staleArtifact = applyRaceTransition(
      record,
      runtime,
      { type: 'racer.artifactStored', key: 'planA', value: 'stale' },
      { now: 20, generation: 0 },
    );
    expect(staleArtifact.changed).toBe(false);
    expect(staleArtifact.rejectionReason).toBe('stale_generation');
    expect(staleArtifact.record.artifacts?.planA).toBeUndefined();

    // 预算耗尽 undelivered -> overridden 合法；aborted -> overridden / delivered 被拒
    const undelivered = applyRaceTransition(
      { ...record, audit: { passed: false, issues: ['i1'], body: 'FAIL' } },
      runtime,
      { type: 'finish', outcome: 'undelivered' },
      { now: 30 },
    );
    expect(undelivered.record.stage).toBe('done');
    expect(undelivered.record.delivered).toBe(false);

    const overridden = applyRaceTransition(undelivered.record, undelivered.runtime, { type: 'audit.override' }, { now: 40 });
    expect(overridden.changed).toBe(true);
    expect(overridden.record.outcome).toBe('overridden');
    expect(overridden.record.delivered).toBe(true);

    const retryFinish = applyRaceTransition(overridden.record, overridden.runtime, { type: 'finish', outcome: 'aborted' }, { now: 50 });
    expect(retryFinish.changed).toBe(false);
    expect(retryFinish.rejectionReason).toBe('terminal_stage_locked');
  });

  it('剔除 designate 目标选手时自动回退 off + 记录 designateFallbackReason，采纳或重赛后清除标记', () => {
    const initial = {
      ...makeInitialRace(true),
      preJudgeMode: 'designate' as const,
      designateStrategy: 'preferC' as const,
      designateComment: 'prefer C plan',
    };
    const rt = createInitialRaceRuntimeState(initial);

    // 剔除非目标选手（racerA）保留 designate 配置与模式
    const elimOther = applyRaceTransition(initial, rt, { type: 'racer.eliminate', role: 'racerA' }, { now: 10 });
    expect(elimOther.changed).toBe(true);
    expect(elimOther.record.preJudgeMode).toBe('designate');
    expect(elimOther.record.designateStrategy).toBe('preferC');
    expect(elimOther.record.designateFallbackReason).toBeUndefined();

    // 剔除目标选手（racerC）触发自动回退 off 与原因记录
    const withThree = { ...initial };
    const elimTarget = applyRaceTransition(withThree, rt, { type: 'racer.eliminate', role: 'racerC' }, { now: 20 });
    expect(elimTarget.changed).toBe(true);
    expect(elimTarget.record.preJudgeMode).toBe('off');
    expect(elimTarget.record.designateStrategy).toBeUndefined();
    expect(elimTarget.record.designateComment).toBeUndefined();
    expect(elimTarget.record.designateFallbackReason).toBe('eliminated');

    // planning.restart 清除回退原因
    const restarted = applyRaceTransition(elimTarget.record, elimTarget.runtime, { type: 'planning.restart' }, { now: 30 });
    expect(restarted.changed).toBe(true);
    expect(restarted.record.designateFallbackReason).toBeUndefined();

    // judging 阶段人工 adopt.set 同样清除回退原因
    const inJudging = applyRaceTransition(
      elimTarget.record,
      elimTarget.runtime,
      { type: 'stage.set', stage: 'judging' },
      { now: 40 },
    );
    const adopted = applyRaceTransition(
      inJudging.record,
      inJudging.runtime,
      { type: 'adopt.set', strategy: 'adoptA' },
      { now: 50 },
    );
    expect(adopted.changed).toBe(true);
    expect(adopted.record.designateFallbackReason).toBeUndefined();
  });
});
