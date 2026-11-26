/**
 * raceReducer — 赛马领域唯一纯函数状态迁移引擎（合流自 raceMachine）。
 *
 * 纪律（契约 202 / 350 / 448）：
 *  - 零 I/O、零 `Date.now()`、零 `Math.random()`；一切时间/代际由 `ctx` 注入
 *  - 持久态 `RaceGroup` 与内存运行态 `RaceRuntimeState` 彻底分离：
 *    - 每次业务写操作校验代际与 `done` 硬终态不变量，并单调递增 `revision`
 *    - `interrupted` 与 `error` 成对迁移；`undelivered → overridden` 为终态唯一合法翻案
 *    - `toPersistedRaceGroup` 产出纯净落盘记录，绝不夹带 `bgDrainSessions / roleAt / stageAt`
 */

import type {
  RaceAdoptStrategy,
  RaceArtifacts,
  RaceAuditResult,
  RaceEvent,
  RaceGroup,
  RaceOutcome,
  RacePendingSteer,
  RacePendingSteerReturnReason,
  RacePreJudgeMode,
  RacePreJudgeRecommendation,
  RaceRepairDecision,
  RaceRepairRound,
  RaceRole,
  RaceRoleConfig,
  RaceRoleHandoffNote,
  RaceStage,
  RaceSteerableRole,
  RacerRole,
} from './race';
import { RACER_ROLES, strategyTargetRacer } from './race';
import { preJudgeModeHasRole } from './raceSpec';
import { updatePreparingRoles } from './raceRoleState';
import {
  RACE_INVALID_STATE,
  raceAvailableCommands,
  raceCommandAllowed,
  raceTerminalPatch,
  type RaceCommand,
  type RaceCommandType,
  type RaceCommandVerdict,
  type RaceMachineState,
} from './raceMachine';
import {
  STEERABLE_ROLES,
  appendStageNotes,
  appendUniqueId,
  clearStageNotesForRole,
  nextRevision,
  reduceBuilderSetReverting,
  reducePreJudgeSetMode,
  reduceRepairReopen,
  reduceRoleUpdateConfig,
  removeId,
  returnAcceptedSteers,
} from './raceReducerSupport';

export {
  RACE_INVALID_STATE,
  raceAvailableCommands,
  raceCommandAllowed,
  raceTerminalPatch,
  type RaceCommand,
  type RaceCommandType,
  type RaceCommandVerdict,
  type RaceMachineState,
};

/** 仅驻留内存的赛马运行态（绝不写入 races.json）。 */
export interface RaceRuntimeState {
  chainActive: boolean;
  resuming: boolean;
  /** 当前持有 `resuming` 锁的阶段链代际；旧代链退出时不得误清新一代的 `resuming`。 */
  resumingGeneration?: number;
  /** 是否正在异步回退前任执行者改动（P0-4）；阻塞并发非 `forceTakeover` 的 `resume`。 */
  revertingBuilder: boolean;
  /** 当前持有 `revertingBuilder` 锁的代际，防旧异步回退收尾误清新一轮锁。 */
  revertingBuilderGeneration?: number;
  retryingRoles: RacerRole[];
  generation: number;
  activeAttempts: Partial<Record<RaceRole, string>>;
  bgDrainSessions: string[];
  stageAt?: number;
  roleAt: Partial<Record<RaceRole, number>>;
  pendingSteers: Partial<Record<RaceSteerableRole, RacePendingSteer[]>>;
}

function clonePendingSteers(
  src?: Partial<Record<RaceSteerableRole, RacePendingSteer[]>>,
): Partial<Record<RaceSteerableRole, RacePendingSteer[]>> {
  const out: Partial<Record<RaceSteerableRole, RacePendingSteer[]>> = {};
  if (src?.builder?.length) out.builder = src.builder.map((item) => ({ ...item }));
  if (src?.auditor?.length) out.auditor = src.auditor.map((item) => ({ ...item }));
  return out;
}

export function createInitialRaceRuntimeState(g?: Partial<RaceGroup>): RaceRuntimeState {
  return {
    chainActive: false,
    resuming: false,
    revertingBuilder: Boolean(g?.revertingBuilder),
    retryingRoles: [],
    generation: 0,
    activeAttempts: {},
    bgDrainSessions: g?.bgDrainSessions ? [...g.bgDrainSessions] : [],
    stageAt: g?.stageAt,
    roleAt: g?.roleAt ? { ...g.roleAt } : {},
    pendingSteers: clonePendingSteers(g?.pendingSteers),
  };
}

/** 恢复链锁是否对当前 generation 仍然有效（跨代推进后旧代 resuming 自动失效）。 */
export function isRaceResumingActive(
  runtime: Pick<RaceRuntimeState, 'generation' | 'resuming' | 'resumingGeneration'>,
): boolean {
  return runtime.resuming && (runtime.resumingGeneration === undefined || runtime.resumingGeneration === runtime.generation);
}

export interface RaceTransitionContext {
  now: number;
  /** 若调用来自异步阶段链/回合回调，传入启动期捕获的 generation；不符时纯 reducer 直接拒写。 */
  generation?: number;
}

export type RaceTransition =
  | { type: 'stage.set'; stage: RaceStage }
  | { type: 'adopt.set'; strategy: RaceAdoptStrategy; comment?: string }
  | { type: 'adopt.revoke' }
  | { type: 'preJudge.reviewing' }
  | { type: 'preJudge.recommend'; recommendation: RacePreJudgeRecommendation }
  | { type: 'preJudge.fallback'; reason: string }
  | { type: 'preJudge.dismiss' }
  | {
      type: 'preJudge.setMode';
      mode: RacePreJudgeMode;
      designateStrategy?: RaceAdoptStrategy;
      designateComment?: string;
      preJudgeConfig?: RaceRoleConfig;
    }
  | { type: 'finalPlan.invalidateForRerun' }
  | { type: 'finalPlan.set'; plan: string }
  | { type: 'annotation.push'; annotation: string }
  | {
      type: 'role.updateConfig';
      role: RaceRole;
      config: RaceRoleConfig;
      invalidateStageArtifacts?: boolean;
      retireSession?: boolean;
      clearBuilderProgress?: boolean;
      revertingBuilder?: boolean;
      reopenUnfinishedRepair?: boolean;
    }
  | { type: 'role.sessionAssigned'; role: RaceRole; sessionId: string }
  | { type: 'role.sessionUnlinked'; role: RaceRole; expectedSessionId?: string }
  | { type: 'role.setPreparing'; role: RaceRole; preparing: boolean }
  | { type: 'role.recordHandoff'; handoff: RaceRoleHandoffNote }
  | { type: 'role.consumeHandoff' }
  | { type: 'stageNotes.append'; role: RaceSteerableRole; id: string; text: string }
  | { type: 'racer.eliminate'; role: RacerRole; clearInterrupted?: boolean }
  | { type: 'racer.artifactStored'; key: keyof RaceArtifacts; value: string }
  | { type: 'planning.restart' }
  | { type: 'error.set'; message: string; role?: RaceRole }
  | { type: 'halt.markInterrupted'; message: string; clearChain?: boolean; pairError?: boolean }
  | { type: 'resume.clearInterrupted'; clearError?: boolean }
  | { type: 'resume.begin'; forceTakeover?: boolean }
  | { type: 'resume.end'; generation?: number }
  | { type: 'building.markStarted'; sessionId: string }
  | { type: 'building.rollbackStarted'; sessionId: string }
  | { type: 'builder.setReverting'; active: boolean; generation?: number; cleanRedo?: boolean }
  | { type: 'repair.openRound'; trigger: RaceAuditResult; startedAt?: number }
  | { type: 'repair.ensureRoundFromAudit'; startedAt?: number }
  | { type: 'repair.startTurn'; round: number; builderMessageId: string; builderSessionId: string; deliveredPlan?: boolean }
  | { type: 'repair.rollbackStart'; round: number; builderSessionId: string; rollbackPlan?: boolean }
  | { type: 'repair.finishTurn'; round: number; decision?: RaceRepairDecision; endedAt?: number }
  | { type: 'repair.recordOutcome'; audit: RaceAuditResult }
  | { type: 'audit.record'; audit: RaceAuditResult }
  | { type: 'audit.override' }
  | {
      type: 'repair.reopen';
      addRounds?: number;
      builderConfig?: RaceRoleConfig;
      retireBuilderSession?: boolean;
      revertBuilderChanges?: boolean;
      revertingBuilder?: boolean;
    }
  | { type: 'finish'; outcome: RaceOutcome }
  | { type: 'receipt.recorded'; receiptKey: string }
  | { type: 'runtime.setChainActive'; active: boolean }
  | { type: 'runtime.setRetrying'; role: RacerRole; active: boolean }
  | { type: 'runtime.setBgDrain'; sessionId: string; awaiting: boolean }
  | { type: 'runtime.bumpGeneration' }
  | { type: 'runtime.setAttempt'; role: RaceRole; attemptId?: string }
  | { type: 'runtime.setClocks'; stageAt?: number; roleAt?: Partial<Record<RaceRole, number>> }
  | { type: 'runtime.steerAccepted'; role: RaceSteerableRole; item: RacePendingSteer; replaceId?: string }
  | { type: 'runtime.steerDequeueAfterTurn'; role: RaceSteerableRole; sessionId: string }
  | { type: 'runtime.steerConsumed'; sessionId: string; messageId: string }
  | { type: 'runtime.steerReturned'; sessionId: string; messageId: string; reason: RacePendingSteerReturnReason }
  | { type: 'runtime.steerDismissed'; role: RaceSteerableRole; steerId: string };

export interface RaceTransitionResult {
  record: RaceGroup;
  runtime: RaceRuntimeState;
  events: RaceEvent[];
  changed: boolean;
  runtimeChanged: boolean;
  rejectionReason?: string;
}

/** 从内存记录中构造纯持久化业务快照，彻底剥离 `bgDrainSessions / roleAt / stageAt / preparingRoles / revertingBuilder / pendingSteers` 等运行态字段。 */
export function toPersistedRaceGroup(g: RaceGroup): RaceGroup {
  if (
    !Object.hasOwn(g, 'bgDrainSessions') &&
    !Object.hasOwn(g, 'roleAt') &&
    !Object.hasOwn(g, 'stageAt') &&
    !Object.hasOwn(g, 'preparingRoles') &&
    !Object.hasOwn(g, 'revertingBuilder') &&
    !Object.hasOwn(g, 'pendingSteers')
  ) {
    return g;
  }
  const {
    bgDrainSessions: _bg,
    roleAt: _roleAt,
    stageAt: _stageAt,
    preparingRoles: _preparing,
    revertingBuilder: _rev,
    pendingSteers: _steers,
    ...persisted
  } = g;
  return persisted;
}

const GENERATION_GUARDED_TYPES: ReadonlySet<RaceTransition['type']> = new Set([
  'stage.set',
  'preJudge.recommend',
  'preJudge.fallback',
  'finalPlan.set',
  'role.sessionAssigned',
  'racer.artifactStored',
  'error.set',
  'halt.markInterrupted',
  'building.markStarted',
  'builder.setReverting',
  'repair.openRound',
  'repair.startTurn',
  'repair.finishTurn',
  'audit.record',
]);

export function applyRaceTransition(
  record: RaceGroup,
  runtime: RaceRuntimeState,
  transition: RaceTransition,
  ctx: RaceTransitionContext,
): RaceTransitionResult {
  const reject = (rejectionReason: string): RaceTransitionResult => ({
    record,
    runtime,
    events: [],
    changed: false,
    runtimeChanged: false,
    rejectionReason,
  });

  if (
    ctx.generation !== undefined &&
    ctx.generation !== runtime.generation &&
    GENERATION_GUARDED_TYPES.has(transition.type)
  ) {
    return reject('stale_generation');
  }

  switch (transition.type) {
    case 'runtime.setChainActive': {
      if (record.stage === 'done' && transition.active) return reject('terminal_stage_locked');
      if (runtime.chainActive === transition.active) return reject('noop');
      return { record, runtime: { ...runtime, chainActive: transition.active }, events: [], changed: false, runtimeChanged: true };
    }
    case 'runtime.setRetrying': {
      if (record.stage === 'done' && transition.active) return reject('terminal_stage_locked');
      const has = runtime.retryingRoles.includes(transition.role);
      if (has === transition.active) return reject('noop');
      const retryingRoles = transition.active
        ? [...runtime.retryingRoles, transition.role]
        : runtime.retryingRoles.filter((r) => r !== transition.role);
      return { record, runtime: { ...runtime, retryingRoles }, events: [], changed: false, runtimeChanged: true };
    }
    case 'runtime.setBgDrain': {
      if (record.stage === 'done' && transition.awaiting) return reject('terminal_stage_locked');
      const has = runtime.bgDrainSessions.includes(transition.sessionId);
      if (has === transition.awaiting) return reject('noop');
      const bgDrainSessions = transition.awaiting
        ? [...runtime.bgDrainSessions, transition.sessionId]
        : runtime.bgDrainSessions.filter((id) => id !== transition.sessionId);
      return { record, runtime: { ...runtime, bgDrainSessions }, events: [], changed: false, runtimeChanged: true };
    }
    case 'runtime.bumpGeneration': {
      return {
        record,
        runtime: { ...runtime, generation: runtime.generation + 1, resuming: false, resumingGeneration: undefined },
        events: [],
        changed: false,
        runtimeChanged: true,
      };
    }
    case 'runtime.setAttempt': {
      if (record.stage === 'done' && transition.attemptId) return reject('terminal_stage_locked');
      const next = { ...runtime.activeAttempts };
      if (transition.attemptId) next[transition.role] = transition.attemptId;
      else delete next[transition.role];
      return { record, runtime: { ...runtime, activeAttempts: next }, events: [], changed: false, runtimeChanged: true };
    }
    case 'runtime.setClocks': {
      if (
        record.stage === 'done' &&
        (transition.stageAt !== undefined || (transition.roleAt && Object.keys(transition.roleAt).length > 0))
      ) {
        return reject('terminal_stage_locked');
      }
      return {
        record,
        runtime: {
          ...runtime,
          stageAt: transition.stageAt,
          roleAt: transition.roleAt ? { ...transition.roleAt } : {},
        },
        events: [],
        changed: false,
        runtimeChanged: true,
      };
    }

    case 'runtime.steerAccepted': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const curList = runtime.pendingSteers[transition.role] ?? [];
      const filtered = curList.filter(
        (it) => it.id !== transition.item.id && (!transition.replaceId || it.id !== transition.replaceId),
      );
      const nextList = [...filtered, transition.item];
      const nextPending = { ...runtime.pendingSteers, [transition.role]: nextList };
      return {
        record,
        runtime: { ...runtime, pendingSteers: nextPending },
        events: [{ type: 'race.steerPending', role: transition.role, items: nextList }],
        changed: false,
        runtimeChanged: true,
      };
    }

    case 'runtime.steerDequeueAfterTurn': {
      const list = runtime.pendingSteers[transition.role];
      if (!list?.length) return reject('noop');
      const dequeued: RacePendingSteer[] = [];
      const kept: RacePendingSteer[] = [];
      for (const item of list) {
        if (item.status === 'queued_after_turn' && item.sessionId === transition.sessionId) {
          dequeued.push(item);
        } else {
          kept.push(item);
        }
      }
      if (!dequeued.length) return reject('noop');
      const nextPending = { ...runtime.pendingSteers };
      if (kept.length > 0) nextPending[transition.role] = kept;
      else delete nextPending[transition.role];
      const nextNotes = appendStageNotes(
        record.stageNotes,
        transition.role,
        dequeued.map((it) => ({ id: it.id, text: it.text })),
      );
      const notesChanged = nextNotes !== record.stageNotes;
      const nextRec = notesChanged ? nextRevision(record, ctx.now, { stageNotes: nextNotes }) : record;
      return {
        record: nextRec,
        runtime: { ...runtime, pendingSteers: nextPending },
        events: [{ type: 'race.steerPending', role: transition.role, items: kept }],
        changed: notesChanged,
        runtimeChanged: true,
      };
    }

    case 'runtime.steerConsumed': {
      let anyChanged = false;
      const nextPending: Partial<Record<RaceSteerableRole, RacePendingSteer[]>> = { ...runtime.pendingSteers };
      const events: RaceEvent[] = [];
      let nextNotes = record.stageNotes;
      for (const role of STEERABLE_ROLES) {
        const list = runtime.pendingSteers[role];
        if (!list?.length) continue;
        const consumed: RacePendingSteer[] = [];
        const nextList: RacePendingSteer[] = [];
        for (const it of list) {
          if (it.sessionId === transition.sessionId && it.id === transition.messageId) consumed.push(it);
          else nextList.push(it);
        }
        if (consumed.length > 0) {
          anyChanged = true;
          nextNotes = appendStageNotes(
            nextNotes,
            role,
            consumed.map((it) => ({ id: it.id, text: it.text })),
          );
          if (nextList.length > 0) nextPending[role] = nextList;
          else delete nextPending[role];
          events.push({ type: 'race.steerPending', role, items: nextList });
        }
      }
      if (!anyChanged) return reject('noop');
      const notesChanged = nextNotes !== record.stageNotes;
      const nextRec = notesChanged ? nextRevision(record, ctx.now, { stageNotes: nextNotes }) : record;
      return {
        record: nextRec,
        runtime: { ...runtime, pendingSteers: nextPending },
        events,
        changed: notesChanged,
        runtimeChanged: true,
      };
    }

    case 'runtime.steerReturned': {
      const steerRes = returnAcceptedSteers(
        runtime.pendingSteers,
        transition.reason,
        ctx.now,
        (_role, item) => item.sessionId === transition.sessionId && item.id === transition.messageId,
      );
      if (!steerRes.changed) return reject('noop');
      return {
        record,
        runtime: { ...runtime, pendingSteers: steerRes.pendingSteers },
        events: steerRes.events,
        changed: false,
        runtimeChanged: true,
      };
    }

    case 'runtime.steerDismissed': {
      const list = runtime.pendingSteers[transition.role];
      if (!list?.length) return reject('noop');
      const target = list.find((it) => it.id === transition.steerId);
      if (!target) return reject('noop');
      if (target.status !== 'returned') return reject('invalid_state');
      const nextList = list.filter((it) => it.id !== transition.steerId);
      const nextPending = { ...runtime.pendingSteers };
      if (nextList.length > 0) nextPending[transition.role] = nextList;
      else delete nextPending[transition.role];
      return {
        record,
        runtime: { ...runtime, pendingSteers: nextPending },
        events: [{ type: 'race.steerPending', role: transition.role, items: nextList }],
        changed: false,
        runtimeChanged: true,
      };
    }

    case 'stage.set': {
      if (record.stage === 'done') {
        return reject('terminal_stage_locked');
      }
      if (transition.stage === 'config') {
        return reject('invalid_state');
      }
      const isTerminalTarget = transition.stage === 'done';
      const terminal = isTerminalTarget ? raceTerminalPatch(record.outcome ?? 'aborted') : undefined;
      const steerRes = returnAcceptedSteers(runtime.pendingSteers, 'stage-changed', ctx.now, (role) =>
        role === 'builder'
          ? transition.stage !== 'building' && transition.stage !== 'repairing'
          : transition.stage !== 'auditing',
      );
      const nextRuntime: RaceRuntimeState = {
        ...runtime,
        revertingBuilder: false,
        revertingBuilderGeneration: undefined,
        stageAt: undefined,
        roleAt: {},
        pendingSteers: steerRes.pendingSteers,
        chainActive:
          transition.stage === 'planning' || transition.stage === 'rebuttal'
            ? true
            : transition.stage === 'judging' || isTerminalTarget
              ? false
              : runtime.chainActive,
        ...(transition.stage !== record.stage ? { retryingRoles: [] } : {}),
        ...(isTerminalTarget ? { resuming: false, resumingGeneration: undefined, bgDrainSessions: [], activeAttempts: {} } : {}),
      };
      let nextStageNotes = record.stageNotes;
      if (transition.stage !== 'building' && transition.stage !== 'repairing') {
        nextStageNotes = clearStageNotesForRole(nextStageNotes, 'builder');
      }
      if (transition.stage !== 'auditing') {
        nextStageNotes = clearStageNotesForRole(nextStageNotes, 'auditor');
      }
      const nextRec = nextRevision(record, ctx.now, {
        stage: transition.stage,
        ...(terminal ? { outcome: terminal.outcome, delivered: terminal.delivered } : {}),
        interrupted: false,
        error: undefined,
        preparingRoles: undefined,
        revertingBuilder: undefined,
        ...(transition.stage !== 'judging' ? { revisionPending: undefined } : {}),
        ...(transition.stage !== 'building' ? { buildingStartedFor: undefined } : {}),
        ...(transition.stage !== 'building' && transition.stage !== 'repairing'
          ? { builderHandoff: undefined, cleanRedo: undefined }
          : {}),
        ...(nextStageNotes !== record.stageNotes ? { stageNotes: nextStageNotes } : {}),
      });
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [{ type: 'race.stage', stage: transition.stage, stageAt: undefined }, ...steerRes.events],
        changed: true,
        runtimeChanged: true,
      };
    }

    case 'adopt.set': {
      if (!raceCommandAllowed(record, { type: 'adopt' }).ok) return reject('invalid_state');
      const nextPreparing = updatePreparingRoles(record.preparingRoles, 'preJudge', false);
      const settlePreJudge =
        preJudgeModeHasRole(record.preJudgeMode) && !record.preJudgeRecommendation && !record.preJudgeSettled;
      const nextRec = nextRevision(record, ctx.now, {
        adopt: { strategy: transition.strategy, comment: transition.comment },
        designateFallbackReason: undefined,
        error: undefined,
        interrupted: false,
        ...(nextPreparing !== record.preparingRoles ? { preparingRoles: nextPreparing } : {}),
        ...(settlePreJudge ? { preJudgeSettled: true } : {}),
      });
      return {
        record: nextRec,
        runtime: { ...runtime, generation: runtime.generation + 1, resuming: false, resumingGeneration: undefined },
        events: [],
        changed: true,
        runtimeChanged: true,
      };
    }

    case 'adopt.revoke': {
      if (!raceCommandAllowed(record, { type: 'revokeAdopt' }).ok) return reject('invalid_state');
      const nextPreparing = updatePreparingRoles(
        updatePreparingRoles(record.preparingRoles, 'judge', false),
        'preJudge',
        false,
      );
      const settlePreJudge =
        preJudgeModeHasRole(record.preJudgeMode) && !record.preJudgeRecommendation && !record.preJudgeSettled;
      const nextRec = nextRevision(record, ctx.now, {
        adopt: undefined,
        revisionPending: undefined,
        error: undefined,
        interrupted: false,
        ...(nextPreparing !== record.preparingRoles ? { preparingRoles: nextPreparing } : {}),
        ...(settlePreJudge ? { preJudgeSettled: true } : {}),
      });
      return {
        record: nextRec,
        runtime: { ...runtime, generation: runtime.generation + 1, resuming: false, resumingGeneration: undefined },
        events: [{ type: 'race.stage', stage: 'judging', stageAt: runtime.stageAt }],
        changed: true,
        runtimeChanged: true,
      };
    }

    case 'preJudge.reviewing': {
      if (
        record.stage !== 'judging' ||
        record.preJudgeRecommendation ||
        record.adopt ||
        record.preparingRoles?.includes('preJudge')
      ) {
        return reject('invalid_state');
      }
      const nextRec = nextRevision(record, ctx.now, { preJudgeSettled: false });
      return {
        record: nextRec,
        runtime,
        events: [{ type: 'race.preJudgeReviewing' }],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'preJudge.recommend': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const nextRec = nextRevision(record, ctx.now, {
        preJudgeRecommendation: transition.recommendation,
        preJudgeSettled: true,
      });
      return {
        record: nextRec,
        runtime,
        events: [{ type: 'race.preJudgeRecommendation', recommendation: transition.recommendation }],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'preJudge.fallback': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const nextRec = nextRevision(record, ctx.now, { preJudgeSettled: true });
      return {
        record: nextRec,
        runtime,
        events: [{ type: 'race.preJudgeUnavailable', reason: transition.reason }],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'preJudge.dismiss': {
      if (!raceCommandAllowed(record, { type: 'dismissPreJudge' }).ok) return reject('invalid_state');
      const nextRec = nextRevision(record, ctx.now, { preJudgeRecommendation: undefined });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'preJudge.setMode':
      return reducePreJudgeSetMode(record, runtime, transition, ctx);

    case 'finalPlan.invalidateForRerun': {
      if (!raceCommandAllowed(record, { type: 'rerunJudge' }).ok) return reject('invalid_state');
      const nextPreparing = updatePreparingRoles(
        updatePreparingRoles(record.preparingRoles, 'judge', false),
        'preJudge',
        false,
      );
      const nextRec = nextRevision(record, ctx.now, {
        finalPlan: undefined,
        revisionPending: undefined,
        builderPlanSessions: undefined,
        error: undefined,
        interrupted: false,
        ...(nextPreparing !== record.preparingRoles ? { preparingRoles: nextPreparing } : {}),
        ...(record.finalPlan ? { finalPlanVersion: record.finalPlanVersion + 1 } : {}),
      });
      return {
        record: nextRec,
        runtime: { ...runtime, generation: runtime.generation + 1, resuming: false, resumingGeneration: undefined },
        events: [],
        changed: true,
        runtimeChanged: true,
      };
    }

    case 'finalPlan.set': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const version = record.finalPlan ? record.finalPlanVersion + 1 : record.finalPlanVersion;
      const nextRec = nextRevision(record, ctx.now, {
        finalPlan: transition.plan,
        finalPlanVersion: version,
        revisionPending: false,
        builderPlanSessions: undefined,
        error: undefined,
        interrupted: false,
      });
      return {
        record: nextRec,
        runtime,
        events: [{ type: 'race.finalPlan', version, text: transition.plan }],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'annotation.push': {
      if (!raceCommandAllowed(record, { type: 'revise' }).ok) return reject('invalid_state');
      const nextPreparing = updatePreparingRoles(record.preparingRoles, 'judge', false);
      const nextRec = nextRevision(record, ctx.now, {
        annotations: [...record.annotations, transition.annotation],
        revisionPending: true,
        error: undefined,
        interrupted: false,
        ...(nextPreparing !== record.preparingRoles ? { preparingRoles: nextPreparing } : {}),
      });
      return {
        record: nextRec,
        runtime: { ...runtime, generation: runtime.generation + 1, resuming: false, resumingGeneration: undefined },
        events: [],
        changed: true,
        runtimeChanged: true,
      };
    }

    case 'role.updateConfig':
      return reduceRoleUpdateConfig(record, runtime, transition, ctx);

    case 'role.sessionAssigned': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const nextRec = nextRevision(record, ctx.now, {
        sessions: { ...record.sessions, [transition.role]: transition.sessionId },
        ...(transition.role === 'builder'
          ? { builderSessions: appendUniqueId(record.builderSessions, transition.sessionId) }
          : {}),
      });
      return {
        record: nextRec,
        runtime,
        events: [{ type: 'race.role', role: transition.role, sessionId: transition.sessionId }],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'role.sessionUnlinked': {
      const existing = record.sessions[transition.role];
      if (!existing) return reject('noop');
      if (transition.expectedSessionId && existing !== transition.expectedSessionId) return reject('noop');
      const nextSessions = { ...record.sessions };
      delete nextSessions[transition.role];
      const nextRec = nextRevision(record, ctx.now, {
        sessions: nextSessions,
        ...(transition.role === 'builder'
          ? { builderSessions: appendUniqueId(record.builderSessions, existing) }
          : {}),
      });
      const steerRes =
        transition.role === 'builder' || transition.role === 'auditor'
          ? returnAcceptedSteers(
              runtime.pendingSteers,
              'halted',
              ctx.now,
              (role, item) => role === transition.role && (!transition.expectedSessionId || item.sessionId === transition.expectedSessionId),
            )
          : { pendingSteers: runtime.pendingSteers, events: [] as RaceEvent[], changed: false };
      return {
        record: nextRec,
        runtime: steerRes.changed ? { ...runtime, pendingSteers: steerRes.pendingSteers } : runtime,
        events: steerRes.events,
        changed: true,
        runtimeChanged: steerRes.changed,
      };
    }

    case 'racer.eliminate': {
      if (!raceCommandAllowed(record, { type: 'eliminateRacer', role: transition.role }).ok) {
        return reject('invalid_state');
      }
      const eliminated = [...(record.eliminated ?? []), transition.role];
      const hitDesignatedTarget =
        (record.preJudgeMode === 'designate' ||
          (record.preJudgeMode === undefined && record.designateStrategy !== undefined)) &&
        strategyTargetRacer(record.designateStrategy) === transition.role;
      const nextRec = nextRevision(record, ctx.now, {
        eliminated,
        ...(hitDesignatedTarget
          ? {
              designateStrategy: undefined,
              designateComment: undefined,
              preJudgeMode: 'off' as const,
              designateFallbackReason: 'eliminated' as const,
            }
          : {}),
        ...(transition.clearInterrupted ? { interrupted: false, error: undefined } : {}),
      });
      return {
        record: nextRec,
        runtime,
        events: [{ type: 'race.eliminated', role: transition.role }],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'racer.artifactStored': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const artifacts: RaceArtifacts = { ...record.artifacts, [transition.key]: transition.value };
      const nextRec = nextRevision(record, ctx.now, { artifacts });
      return {
        record: nextRec,
        runtime,
        events: [{ type: 'race.artifacts', artifacts }],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'planning.restart': {
      if (!raceCommandAllowed(record, { type: 'restartPlanning' }).ok) return reject('invalid_state');
      const nextSessions = { ...record.sessions };
      for (const r of RACER_ROLES) {
        if (record.roles[r] && !record.eliminated?.includes(r)) {
          delete nextSessions[r];
        }
      }
      delete nextSessions.preJudge;
      const artifacts: RaceArtifacts = {};
      const nextRec = nextRevision(record, ctx.now, {
        sessions: nextSessions,
        artifacts,
        interrupted: false,
        error: undefined,
        designateFallbackReason: undefined,
        preJudgeRecommendation: undefined,
        preJudgeSettled: undefined,
        revisionPending: undefined,
        buildingStartedFor: undefined,
        builderPlanSessions: undefined,
        builderSessions: undefined,
        builderHandoff: undefined,
        cleanRedo: undefined,
        preparingRoles: undefined,
        revertingBuilder: undefined,
        stageNotes: undefined,
        stage: 'planning',
      });
      const steerRes = returnAcceptedSteers(runtime.pendingSteers, 'stage-changed', ctx.now, () => true);
      const nextRuntime: RaceRuntimeState = {
        ...runtime,
        generation: runtime.generation + 1,
        resuming: false,
        resumingGeneration: undefined,
        chainActive: false,
        revertingBuilder: false,
        revertingBuilderGeneration: undefined,
        stageAt: undefined,
        roleAt: {},
        retryingRoles: [],
        pendingSteers: steerRes.pendingSteers,
      };
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [
          { type: 'race.artifacts', artifacts },
          { type: 'race.stage', stage: 'planning', stageAt: undefined },
          ...steerRes.events,
        ],
        changed: true,
        runtimeChanged: true,
      };
    }

    case 'error.set': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const nextRec = nextRevision(record, ctx.now, { error: transition.message });
      return {
        record: nextRec,
        runtime,
        events: [
          {
            type: 'race.error',
            message: transition.message,
            ...(transition.role ? { role: transition.role } : {}),
          },
        ],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'halt.markInterrupted': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const pairError = transition.pairError !== false;
      const nextRec = nextRevision(record, ctx.now, {
        interrupted: true,
        preparingRoles: undefined,
        revertingBuilder: undefined,
        ...(pairError ? { error: transition.message } : {}),
      });
      const steerRes = returnAcceptedSteers(runtime.pendingSteers, 'halted', ctx.now, () => true);
      const clearedRevert = runtime.revertingBuilder || runtime.revertingBuilderGeneration !== undefined;
      const nextRuntime =
        transition.clearChain || steerRes.changed || clearedRevert
          ? {
              ...runtime,
              ...(transition.clearChain ? { chainActive: false } : {}),
              revertingBuilder: false,
              revertingBuilderGeneration: undefined,
              pendingSteers: steerRes.pendingSteers,
            }
          : runtime;
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [{ type: 'race.error', message: transition.message }, ...steerRes.events],
        changed: true,
        runtimeChanged: Boolean(transition.clearChain) || steerRes.changed || clearedRevert,
      };
    }

    case 'resume.clearInterrupted': {
      if (!record.interrupted && !record.error) return reject('noop');
      const nextRec = nextRevision(record, ctx.now, {
        interrupted: false,
        ...(transition.clearError !== false ? { error: undefined } : {}),
      });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'resume.begin': {
      if (!raceCommandAllowed(record, { type: 'resume', forceTakeover: transition.forceTakeover }).ok) {
        return reject('invalid_state');
      }
      if (
        !transition.forceTakeover &&
        (isRaceResumingActive(runtime) ||
          runtime.revertingBuilder ||
          record.revertingBuilder ||
          Boolean(record.preparingRoles?.length))
      ) {
        return reject('invalid_state');
      }
      const hadRevertLock = Boolean(
        record.revertingBuilder || runtime.revertingBuilder || runtime.revertingBuilderGeneration !== undefined,
      );
      const shouldClear = Boolean(
        record.interrupted ||
          record.error ||
          (transition.forceTakeover && (record.preparingRoles?.length || record.revertingBuilder)),
      );
      const nextGen = transition.forceTakeover ? runtime.generation + 1 : runtime.generation;
      const nextRec = shouldClear
        ? nextRevision(record, ctx.now, {
            interrupted: false,
            error: undefined,
            ...(transition.forceTakeover ? { preparingRoles: undefined, revertingBuilder: undefined } : {}),
          })
        : record;
      const nextRuntime: RaceRuntimeState = {
        ...runtime,
        generation: nextGen,
        resuming: true,
        resumingGeneration: nextGen,
        ...(transition.forceTakeover ? { revertingBuilder: false, revertingBuilderGeneration: undefined } : {}),
      };
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [],
        changed: shouldClear,
        runtimeChanged:
          !runtime.resuming ||
          runtime.generation !== nextGen ||
          runtime.resumingGeneration !== nextGen ||
          (Boolean(transition.forceTakeover) && hadRevertLock),
      };
    }

    case 'resume.end': {
      if (!runtime.resuming) return reject('noop');
      if (
        transition.generation !== undefined &&
        runtime.resumingGeneration !== undefined &&
        runtime.resumingGeneration !== transition.generation
      ) {
        return reject('stale_generation');
      }
      return {
        record,
        runtime: { ...runtime, resuming: false, resumingGeneration: undefined },
        events: [],
        changed: false,
        runtimeChanged: true,
      };
    }

    case 'role.recordHandoff': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const nextRec = nextRevision(record, ctx.now, { builderHandoff: transition.handoff, cleanRedo: undefined });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'role.consumeHandoff': {
      if (!record.builderHandoff) return reject('noop');
      const nextRec = nextRevision(record, ctx.now, { builderHandoff: undefined });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'stageNotes.append': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const nextNotes = appendStageNotes(record.stageNotes, transition.role, [
        { id: transition.id, text: transition.text },
      ]);
      if (nextNotes === record.stageNotes) return reject('noop');
      const nextRec = nextRevision(record, ctx.now, { stageNotes: nextNotes });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'role.setPreparing': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const next = updatePreparingRoles(record.preparingRoles, transition.role, transition.preparing);
      if (next === record.preparingRoles) return reject('noop');
      const nextRec = nextRevision(record, ctx.now, { preparingRoles: next });
      return {
        record: nextRec,
        runtime,
        events: [{ type: 'race.preparing', preparingRoles: next }],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'building.markStarted': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const nextRec = nextRevision(record, ctx.now, {
        buildingStartedFor: transition.sessionId,
        builderPlanSessions: appendUniqueId(record.builderPlanSessions, transition.sessionId),
        builderSessions: appendUniqueId(record.builderSessions, transition.sessionId),
      });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'building.rollbackStarted': {
      if (record.buildingStartedFor !== transition.sessionId) return reject('noop');
      const nextRec = nextRevision(record, ctx.now, {
        buildingStartedFor: undefined,
        builderPlanSessions: removeId(record.builderPlanSessions, transition.sessionId),
      });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'builder.setReverting':
      return reduceBuilderSetReverting(record, runtime, transition, ctx);

    case 'repair.openRound': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const round = record.repairRound + 1;
      const entry: RaceRepairRound = { round, trigger: transition.trigger, startedAt: transition.startedAt ?? ctx.now };
      const repairHistory = [...(record.repairHistory ?? []), entry];
      const nextStageNotes = clearStageNotesForRole(record.stageNotes, 'auditor');
      const nextRec = nextRevision(record, ctx.now, {
        repairRound: round,
        repairHistory,
        stage: 'repairing',
        interrupted: false,
        error: undefined,
        buildingStartedFor: undefined,
        ...(nextStageNotes !== record.stageNotes ? { stageNotes: nextStageNotes } : {}),
      });
      const steerRes = returnAcceptedSteers(runtime.pendingSteers, 'stage-changed', ctx.now, (role) => role === 'auditor');
      const nextRuntime: RaceRuntimeState = { ...runtime, stageAt: undefined, roleAt: {}, pendingSteers: steerRes.pendingSteers };
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [
          { type: 'race.stage', stage: 'repairing', stageAt: undefined },
          { type: 'race.repair', repairHistory },
          ...steerRes.events,
        ],
        changed: true,
        runtimeChanged: true,
      };
    }

    case 'repair.ensureRoundFromAudit': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      if (record.repairRound <= 0) return reject('noop');
      const hist = record.repairHistory ?? [];
      if (hist.length > 0) return reject('noop');
      const audit = record.audit;
      if (!audit || audit.passed || audit.issues.length === 0) return reject('noop');
      const entry: RaceRepairRound = {
        round: record.repairRound,
        trigger: audit,
        startedAt: transition.startedAt ?? ctx.now,
      };
      const repairHistory = [entry];
      const nextRec = nextRevision(record, ctx.now, { repairHistory });
      return {
        record: nextRec,
        runtime,
        events: [{ type: 'race.repair', repairHistory }],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'repair.startTurn': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const hist = record.repairHistory ?? [];
      const idx = hist.findIndex((r) => r.round === transition.round);
      if (idx < 0) return reject('missing_round');
      const updated: RaceRepairRound = {
        ...hist[idx]!,
        builderMessageId: transition.builderMessageId,
        builderStartedFor: transition.builderSessionId,
        decision: undefined,
        endedAt: undefined,
      };
      const repairHistory = hist.map((r, i) => (i === idx ? updated : r));
      const nextRec = nextRevision(record, ctx.now, {
        repairHistory,
        builderSessions: appendUniqueId(record.builderSessions, transition.builderSessionId),
        ...(transition.deliveredPlan
          ? { builderPlanSessions: appendUniqueId(record.builderPlanSessions, transition.builderSessionId) }
          : {}),
      });
      return {
        record: nextRec,
        runtime,
        events: [{ type: 'race.repair', repairHistory }],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'repair.rollbackStart': {
      const hist = record.repairHistory ?? [];
      const idx = hist.findIndex((r) => r.round === transition.round);
      if (idx < 0 || hist[idx]!.builderStartedFor !== transition.builderSessionId) return reject('noop');
      const repairHistory = hist.map((r, i) => (i === idx ? { ...r, builderStartedFor: undefined } : r));
      const nextRec = nextRevision(record, ctx.now, {
        repairHistory,
        ...(transition.rollbackPlan
          ? { builderPlanSessions: removeId(record.builderPlanSessions, transition.builderSessionId) }
          : {}),
      });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'repair.finishTurn': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const hist = record.repairHistory ?? [];
      const idx = hist.findIndex((r) => r.round === transition.round);
      if (idx < 0) return reject('missing_round');
      const repairHistory = hist.map((r, i) =>
        i === idx ? { ...r, decision: transition.decision, endedAt: transition.endedAt ?? ctx.now } : r,
      );
      const nextRec = nextRevision(record, ctx.now, { repairHistory, cleanRedo: undefined });
      return {
        record: nextRec,
        runtime,
        events: [{ type: 'race.repair', repairHistory }],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'repair.recordOutcome': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const hist = record.repairHistory ?? [];
      if (hist.length === 0) return reject('noop');
      const lastIdx = hist.length - 1;
      if (hist[lastIdx]!.outcome) return reject('noop');
      const repairHistory = hist.map((r, i) => (i === lastIdx ? { ...r, outcome: transition.audit } : r));
      const nextRec = nextRevision(record, ctx.now, { repairHistory });
      return {
        record: nextRec,
        runtime,
        events: [{ type: 'race.repair', repairHistory }],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'audit.record': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const audit: RaceAuditResult = {
        passed: transition.audit.passed,
        issues: transition.audit.issues,
        body: transition.audit.body,
      };
      const hist = record.repairHistory;
      let repairHistory = hist;
      const events: RaceEvent[] = [];
      if (hist && hist.length > 0 && !hist[hist.length - 1]!.outcome) {
        repairHistory = hist.map((r, i) => (i === hist.length - 1 ? { ...r, outcome: audit } : r));
        events.push({ type: 'race.repair', repairHistory });
      }
      const nextRec = nextRevision(record, ctx.now, {
        audit,
        ...(repairHistory !== hist ? { repairHistory } : {}),
      });
      events.push({
        type: 'race.audit',
        passed: audit.passed,
        issues: audit.issues,
        body: audit.body,
        repairRound: record.repairRound,
      });
      return { record: nextRec, runtime, events, changed: true, runtimeChanged: false };
    }

    case 'audit.override': {
      if (!raceCommandAllowed(record, { type: 'overrideAudit' }).ok) return reject('invalid_state');
      const terminal = raceTerminalPatch('overridden');
      const nextRec = nextRevision(record, ctx.now, {
        auditOverridden: true,
        outcome: terminal.outcome,
        delivered: terminal.delivered,
        stage: terminal.stage,
        interrupted: false,
        error: undefined,
        buildingStartedFor: undefined,
        builderHandoff: undefined,
        cleanRedo: undefined,
        preparingRoles: undefined,
        revertingBuilder: undefined,
        stageNotes: undefined,
      });
      const steerRes = returnAcceptedSteers(runtime.pendingSteers, 'stage-changed', ctx.now, () => true);
      const nextRuntime: RaceRuntimeState = {
        ...runtime,
        resuming: false,
        resumingGeneration: undefined,
        chainActive: false,
        revertingBuilder: false,
        revertingBuilderGeneration: undefined,
        stageAt: undefined,
        roleAt: {},
        bgDrainSessions: [],
        activeAttempts: {},
        retryingRoles: [],
        pendingSteers: steerRes.pendingSteers,
      };
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [
          { type: 'race.stage', stage: 'done', stageAt: undefined },
          { type: 'race.done', delivered: true, overridden: true },
          ...steerRes.events,
        ],
        changed: true,
        runtimeChanged: true,
      };
    }

    case 'repair.reopen':
      return reduceRepairReopen(record, runtime, transition, ctx);

    case 'finish': {
      // 硬终态不变量：done 后唯一合法翻案是 undelivered → overridden。
      if (record.stage === 'done' && !(transition.outcome === 'overridden' && record.outcome === 'undelivered')) {
        return reject('terminal_stage_locked');
      }
      const terminal = raceTerminalPatch(transition.outcome);
      const nextRec = nextRevision(record, ctx.now, {
        outcome: terminal.outcome,
        delivered: terminal.delivered,
        stage: terminal.stage,
        interrupted: false,
        error: undefined,
        preparingRoles: undefined,
        revisionPending: undefined,
        buildingStartedFor: undefined,
        builderHandoff: undefined,
        cleanRedo: undefined,
        revertingBuilder: undefined,
        stageNotes: undefined,
      });
      const steerRes = returnAcceptedSteers(runtime.pendingSteers, 'stage-changed', ctx.now, () => true);
      const nextRuntime: RaceRuntimeState = {
        ...runtime,
        generation: transition.outcome === 'aborted' ? runtime.generation + 1 : runtime.generation,
        resuming: false,
        resumingGeneration: undefined,
        chainActive: false,
        revertingBuilder: false,
        revertingBuilderGeneration: undefined,
        stageAt: undefined,
        roleAt: {},
        bgDrainSessions: [],
        activeAttempts: {},
        retryingRoles: [],
        pendingSteers: steerRes.pendingSteers,
      };
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [
          { type: 'race.stage', stage: 'done', stageAt: undefined },
          { type: 'race.done', delivered: terminal.delivered, overridden: nextRec.auditOverridden },
          ...steerRes.events,
        ],
        changed: true,
        runtimeChanged: true,
      };
    }

    case 'receipt.recorded': {
      if (record.deliveredReceiptKey === transition.receiptKey) return reject('noop');
      const nextRec = nextRevision(record, ctx.now, { deliveredReceiptKey: transition.receiptKey });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }
  }
}
