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
import type { RaceAdoptStrategy, RaceGroup, RaceOutcome, RaceRole, RaceRoleConfig, RaceStage, RacerRole } from '@shared/race';
import {
  applyRaceTransition,
  createInitialRaceRuntimeState,
  raceCommandAllowed,
  toPersistedRaceGroup,
  type RaceRuntimeState,
  type RaceTransition,
} from '@shared/raceReducer';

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
          } else {
            // 非终态允许 resume；halt.markInterrupted 必 paired error
            expect(raceCommandAllowed(record, { type: 'resume' }).ok).toBe(true);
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
});
