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
  RacePreJudgeRecommendation,
  RaceRepairDecision,
  RaceRepairRound,
  RaceRole,
  RaceRoleConfig,
  RaceStage,
  RacerRole,
} from './race';
import { RACER_ROLES } from './race';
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
  retryingRoles: RacerRole[];
  generation: number;
  activeAttempts: Partial<Record<RaceRole, string>>;
  bgDrainSessions: string[];
  stageAt?: number;
  roleAt: Partial<Record<RaceRole, number>>;
}

export function createInitialRaceRuntimeState(g?: Partial<RaceGroup>): RaceRuntimeState {
  return {
    chainActive: false,
    resuming: false,
    retryingRoles: [],
    generation: 0,
    activeAttempts: {},
    bgDrainSessions: g?.bgDrainSessions ? [...g.bgDrainSessions] : [],
    stageAt: g?.stageAt,
    roleAt: g?.roleAt ? { ...g.roleAt } : {},
  };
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
  | { type: 'finalPlan.invalidateForRerun' }
  | { type: 'finalPlan.set'; plan: string }
  | { type: 'annotation.push'; annotation: string }
  | {
      type: 'role.updateConfig';
      role: RaceRole;
      config: RaceRoleConfig;
      invalidateStageArtifacts?: boolean;
      retireSession?: boolean;
    }
  | { type: 'role.sessionAssigned'; role: RaceRole; sessionId: string }
  | { type: 'role.sessionUnlinked'; role: RaceRole; expectedSessionId?: string }
  | { type: 'role.setPreparing'; role: RaceRole; preparing: boolean }
  | { type: 'racer.eliminate'; role: RacerRole; clearInterrupted?: boolean }
  | { type: 'racer.artifactStored'; key: keyof RaceArtifacts; value: string }
  | { type: 'planning.restart' }
  | { type: 'error.set'; message: string; role?: RaceRole }
  | { type: 'halt.markInterrupted'; message: string; clearChain?: boolean; pairError?: boolean }
  | { type: 'resume.clearInterrupted'; clearError?: boolean }
  | { type: 'resume.begin' }
  | { type: 'resume.end' }
  | { type: 'building.markStarted'; sessionId: string }
  | { type: 'building.rollbackStarted'; sessionId: string }
  | { type: 'repair.openRound'; trigger: RaceAuditResult; startedAt?: number }
  | { type: 'repair.ensureRoundFromAudit'; startedAt?: number }
  | { type: 'repair.startTurn'; round: number; builderMessageId: string; builderSessionId: string }
  | { type: 'repair.rollbackStart'; round: number; builderSessionId: string }
  | { type: 'repair.finishTurn'; round: number; decision?: RaceRepairDecision; endedAt?: number }
  | { type: 'repair.recordOutcome'; audit: RaceAuditResult }
  | { type: 'audit.record'; audit: RaceAuditResult }
  | { type: 'audit.override' }
  | { type: 'finish'; outcome: RaceOutcome }
  | { type: 'receipt.recorded'; receiptKey: string }
  | { type: 'runtime.setChainActive'; active: boolean }
  | { type: 'runtime.setRetrying'; role: RacerRole; active: boolean }
  | { type: 'runtime.setBgDrain'; sessionId: string; awaiting: boolean }
  | { type: 'runtime.bumpGeneration' }
  | { type: 'runtime.setAttempt'; role: RaceRole; attemptId?: string }
  | { type: 'runtime.setClocks'; stageAt?: number; roleAt?: Partial<Record<RaceRole, number>> };

export interface RaceTransitionResult {
  record: RaceGroup;
  runtime: RaceRuntimeState;
  events: RaceEvent[];
  changed: boolean;
  runtimeChanged: boolean;
  rejectionReason?: string;
}

function planKeyOf(r: RacerRole): 'planA' | 'planB' | 'planC' {
  return r === 'racerA' ? 'planA' : r === 'racerB' ? 'planB' : 'planC';
}

function rebutKeyOf(r: RacerRole): 'rebuttalA' | 'rebuttalB' | 'rebuttalC' {
  return r === 'racerA' ? 'rebuttalA' : r === 'racerB' ? 'rebuttalB' : 'rebuttalC';
}

function nextRevision(record: RaceGroup, now: number, patch: Partial<RaceGroup>): RaceGroup {
  return {
    ...record,
    ...patch,
    revision: (record.revision ?? 0) + 1,
    updatedAt: now,
  };
}

/** 从内存记录中构造纯持久化业务快照，彻底剥离 `bgDrainSessions / roleAt / stageAt / preparingRoles` 等运行态字段。 */
export function toPersistedRaceGroup(g: RaceGroup): RaceGroup {
  if (
    !Object.hasOwn(g, 'bgDrainSessions') &&
    !Object.hasOwn(g, 'roleAt') &&
    !Object.hasOwn(g, 'stageAt') &&
    !Object.hasOwn(g, 'preparingRoles')
  ) {
    return g;
  }
  const { bgDrainSessions: _bg, roleAt: _roleAt, stageAt: _stageAt, preparingRoles: _preparing, ...persisted } = g;
  return persisted;
}

const GENERATION_GUARDED_TYPES: ReadonlySet<RaceTransition['type']> = new Set([
  'stage.set',
  'preJudge.recommend',
  'preJudge.fallback',
  'finalPlan.set',
  'role.sessionAssigned',
  'racer.artifactStored',
  'halt.markInterrupted',
  'building.markStarted',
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
      return { record, runtime: { ...runtime, generation: runtime.generation + 1 }, events: [], changed: false, runtimeChanged: true };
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

    case 'stage.set': {
      if (record.stage === 'done') {
        return reject('terminal_stage_locked');
      }
      if (transition.stage === 'config') {
        return reject('invalid_state');
      }
      const isTerminalTarget = transition.stage === 'done';
      const terminal = isTerminalTarget ? raceTerminalPatch(record.outcome ?? 'aborted') : undefined;
      const nextRuntime: RaceRuntimeState = {
        ...runtime,
        stageAt: undefined,
        roleAt: {},
        chainActive:
          transition.stage === 'planning' || transition.stage === 'rebuttal'
            ? true
            : transition.stage === 'judging' || isTerminalTarget
              ? false
              : runtime.chainActive,
        ...(isTerminalTarget ? { bgDrainSessions: [], activeAttempts: {}, retryingRoles: [] } : {}),
      };
      const nextRec = nextRevision(record, ctx.now, {
        stage: transition.stage,
        ...(terminal ? { outcome: terminal.outcome, delivered: terminal.delivered } : {}),
        interrupted: false,
        error: undefined,
        preparingRoles: undefined,
        ...(transition.stage !== 'building' ? { buildingStartedFor: undefined } : {}),
      });
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [{ type: 'race.stage', stage: transition.stage, stageAt: undefined }],
        changed: true,
        runtimeChanged: true,
      };
    }

    case 'adopt.set': {
      if (!raceCommandAllowed(record, { type: 'adopt' }).ok) return reject('invalid_state');
      const nextRec = nextRevision(record, ctx.now, {
        adopt: { strategy: transition.strategy, comment: transition.comment },
        error: undefined,
        interrupted: false,
      });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'adopt.revoke': {
      if (!raceCommandAllowed(record, { type: 'revokeAdopt' }).ok) return reject('invalid_state');
      const nextRec = nextRevision(record, ctx.now, {
        adopt: undefined,
        error: undefined,
        interrupted: false,
      });
      return {
        record: nextRec,
        runtime,
        events: [{ type: 'race.stage', stage: 'judging', stageAt: runtime.stageAt }],
        changed: true,
        runtimeChanged: false,
      };
    }

    case 'preJudge.reviewing': {
      if (record.stage === 'done' || record.preJudgeRecommendation || record.adopt) return reject('invalid_state');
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

    case 'finalPlan.invalidateForRerun': {
      if (!raceCommandAllowed(record, { type: 'rerunJudge' }).ok) return reject('invalid_state');
      if (!record.finalPlan && !record.error && !record.interrupted) return reject('noop');
      const nextRec = nextRevision(record, ctx.now, {
        finalPlan: undefined,
        error: undefined,
        interrupted: false,
        ...(record.finalPlan ? { finalPlanVersion: record.finalPlanVersion + 1 } : {}),
      });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'finalPlan.set': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const version = record.finalPlan ? record.finalPlanVersion + 1 : record.finalPlanVersion;
      const nextRec = nextRevision(record, ctx.now, {
        finalPlan: transition.plan,
        finalPlanVersion: version,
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
      const nextRec = nextRevision(record, ctx.now, {
        annotations: [...record.annotations, transition.annotation],
        error: undefined,
        interrupted: false,
      });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'role.updateConfig': {
      if (!raceCommandAllowed(record, { type: 'updateRole', role: transition.role }).ok) {
        return reject('invalid_state');
      }
      const nextRoles = { ...record.roles, [transition.role]: transition.config };
      let nextSessions = record.sessions;
      if (transition.retireSession && record.sessions[transition.role] !== undefined) {
        nextSessions = { ...record.sessions };
        delete nextSessions[transition.role];
      }
      let nextArtifacts = record.artifacts;
      const events: RaceEvent[] = [];
      if (transition.invalidateStageArtifacts && (RACER_ROLES as readonly string[]).includes(transition.role)) {
        const racer = transition.role as RacerRole;
        const art = { ...(record.artifacts ?? {}) };
        if (record.stage === 'planning') {
          delete art[planKeyOf(racer)];
          delete art[rebutKeyOf(racer)];
        } else if (record.stage === 'rebuttal') {
          delete art[rebutKeyOf(racer)];
        }
        nextArtifacts = art;
        events.push({ type: 'race.artifacts', artifacts: art });
      }
      const nextRec = nextRevision(record, ctx.now, {
        roles: nextRoles,
        sessions: nextSessions,
        ...(nextArtifacts !== record.artifacts ? { artifacts: nextArtifacts } : {}),
      });
      return { record: nextRec, runtime, events, changed: true, runtimeChanged: false };
    }

    case 'role.sessionAssigned': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const nextRec = nextRevision(record, ctx.now, {
        sessions: { ...record.sessions, [transition.role]: transition.sessionId },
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
      const nextRec = nextRevision(record, ctx.now, { sessions: nextSessions });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'racer.eliminate': {
      if (!raceCommandAllowed(record, { type: 'eliminateRacer', role: transition.role }).ok) {
        return reject('invalid_state');
      }
      const eliminated = [...(record.eliminated ?? []), transition.role];
      const nextRec = nextRevision(record, ctx.now, {
        eliminated,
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
      const artifacts: RaceArtifacts = {};
      const nextRec = nextRevision(record, ctx.now, {
        sessions: nextSessions,
        artifacts,
        interrupted: false,
        error: undefined,
        buildingStartedFor: undefined,
        stage: 'planning',
      });
      const nextRuntime: RaceRuntimeState = {
        ...runtime,
        generation: runtime.generation + 1,
        chainActive: false,
        stageAt: undefined,
        roleAt: {},
      };
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [
          { type: 'race.artifacts', artifacts },
          { type: 'race.stage', stage: 'planning', stageAt: undefined },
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
        ...(pairError ? { error: transition.message } : {}),
      });
      const nextRuntime = transition.clearChain ? { ...runtime, chainActive: false } : runtime;
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [{ type: 'race.error', message: transition.message }],
        changed: true,
        runtimeChanged: Boolean(transition.clearChain),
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
      if (!raceCommandAllowed(record, { type: 'resume' }).ok) return reject('invalid_state');
      const shouldClear = Boolean(record.interrupted || record.error);
      const nextRec = shouldClear
        ? nextRevision(record, ctx.now, { interrupted: false, error: undefined })
        : record;
      const nextRuntime: RaceRuntimeState = { ...runtime, resuming: true };
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [],
        changed: shouldClear,
        runtimeChanged: !runtime.resuming,
      };
    }

    case 'resume.end': {
      if (!runtime.resuming) return reject('noop');
      return { record, runtime: { ...runtime, resuming: false }, events: [], changed: false, runtimeChanged: true };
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
      const nextRec = nextRevision(record, ctx.now, { buildingStartedFor: transition.sessionId });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'building.rollbackStarted': {
      if (record.buildingStartedFor !== transition.sessionId) return reject('noop');
      const nextRec = nextRevision(record, ctx.now, { buildingStartedFor: undefined });
      return { record: nextRec, runtime, events: [], changed: true, runtimeChanged: false };
    }

    case 'repair.openRound': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
      const round = record.repairRound + 1;
      const entry: RaceRepairRound = { round, trigger: transition.trigger, startedAt: transition.startedAt ?? ctx.now };
      const repairHistory = [...(record.repairHistory ?? []), entry];
      const nextRec = nextRevision(record, ctx.now, {
        repairRound: round,
        repairHistory,
        stage: 'repairing',
        interrupted: false,
        error: undefined,
        buildingStartedFor: undefined,
      });
      const nextRuntime: RaceRuntimeState = { ...runtime, stageAt: undefined, roleAt: {} };
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [
          { type: 'race.stage', stage: 'repairing', stageAt: undefined },
          { type: 'race.repair', repairHistory },
        ],
        changed: true,
        runtimeChanged: true,
      };
    }

    case 'repair.ensureRoundFromAudit': {
      if (record.stage === 'done') return reject('terminal_stage_locked');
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
      const nextRec = nextRevision(record, ctx.now, { repairHistory });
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
      const nextRec = nextRevision(record, ctx.now, { repairHistory });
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
      const nextRec = nextRevision(record, ctx.now, { repairHistory });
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
      });
      const nextRuntime: RaceRuntimeState = {
        ...runtime,
        chainActive: false,
        stageAt: undefined,
        roleAt: {},
        bgDrainSessions: [],
        activeAttempts: {},
        retryingRoles: [],
      };
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [
          { type: 'race.stage', stage: 'done', stageAt: undefined },
          { type: 'race.done', delivered: true, overridden: true },
        ],
        changed: true,
        runtimeChanged: true,
      };
    }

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
        buildingStartedFor: undefined,
      });
      const nextRuntime: RaceRuntimeState = {
        ...runtime,
        generation: transition.outcome === 'aborted' ? runtime.generation + 1 : runtime.generation,
        chainActive: false,
        stageAt: undefined,
        roleAt: {},
        bgDrainSessions: [],
        activeAttempts: {},
        retryingRoles: [],
      };
      return {
        record: nextRec,
        runtime: nextRuntime,
        events: [
          { type: 'race.stage', stage: 'done', stageAt: undefined },
          { type: 'race.done', delivered: terminal.delivered, overridden: nextRec.auditOverridden },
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
