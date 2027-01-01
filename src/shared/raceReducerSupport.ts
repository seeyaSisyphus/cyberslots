/**
 * raceReducerSupport — `raceReducer` 纯状态迁移支撑函数与复合迁移分支（P0-1 / P0-4 / P1-1 / P1-2 / P2-3）。
 *
 * 与 `raceReducer.ts` 保持单向依赖（仅 `import type` 引用接口），严禁产生值级环依赖。
 */

import type {
  AuditorRole,
  RaceAdoptStrategy,
  RaceAuditRoleBinding,
  RaceEvent,
  RaceGroup,
  RacePendingSteer,
  RacePendingSteerReturnReason,
  RacePreJudgeMode,
  RaceRepairRound,
  RaceRole,
  RaceRoleConfig,
  RaceStageNote,
  RaceSteerableRole,
  RacerRole,
} from './race';
import {
  AUDITOR_ROLES,
  RACER_ROLES,
  STEERABLE_ROLES,
  clampReopenRounds,
  isAuditorRole,
  isSteerableRole,
  strategyTargetRacer,
} from './race';
import { raceRoleConfigOf, updatePreparingRoles } from './raceRoleState';
import { raceCommandAllowed } from './raceMachine';
import type { RaceRuntimeState, RaceTransition, RaceTransitionContext, RaceTransitionResult } from './raceReducer';

export function planKeyOf(r: RacerRole): 'planA' | 'planB' | 'planC' {
  return r === 'racerA' ? 'planA' : r === 'racerB' ? 'planB' : 'planC';
}

export function rebutKeyOf(r: RacerRole): 'rebuttalA' | 'rebuttalB' | 'rebuttalC' {
  return r === 'racerA' ? 'rebuttalA' : r === 'racerB' ? 'rebuttalB' : 'rebuttalC';
}

export function sameRaceRoleConfig(a?: RaceRoleConfig, b?: RaceRoleConfig): boolean {
  return (
    a?.engine === b?.engine &&
    (a?.modelId ?? '') === (b?.modelId ?? '') &&
    (a?.effort ?? '') === (b?.effort ?? '') &&
    (a?.agentPreset ?? '') === (b?.agentPreset ?? '')
  );
}

/** 被退场角色是否正是当前阶段的在飞/活跃拥有者（只有此时更新其会话才须递增全局 generation）。 */
export function isActiveRoleStageOwner(record: RaceGroup, role: RaceRole): boolean {
  if (role === 'builder') return record.stage === 'building' || record.stage === 'repairing';
  if (isAuditorRole(role)) return record.stage === 'auditing';
  if (role === 'judge') return record.stage === 'judging' && Boolean(record.adopt);
  if (role === 'preJudge') {
    return (
      record.stage === 'judging' &&
      !record.adopt &&
      (record.preJudgeMode === 'suggest' || record.preJudgeMode === 'auto')
    );
  }
  return false;
}

/** 换执行者或干净回退重做时，若当前未出审计结果的修复轮次已写完 decision/endedAt，则重置回待执行状态以防 resume 跳过新执行者。 */
export function reopenTailRepairRoundIfUnaudited(
  repairHistory: readonly RaceRepairRound[] | undefined,
): RaceRepairRound[] | undefined {
  if (!repairHistory?.length) return undefined;
  const lastIdx = repairHistory.length - 1;
  const last = repairHistory[lastIdx]!;
  if (last.outcome) return undefined;
  if (
    last.decision === undefined &&
    last.endedAt === undefined &&
    last.builderStartedFor === undefined &&
    last.triggerReconciledPending === undefined
  ) {
    return undefined;
  }
  return repairHistory.map((r, i) =>
    i === lastIdx
      ? {
          ...r,
          decision: undefined,
          endedAt: undefined,
          builderStartedFor: undefined,
          triggerReconciledPending: undefined,
        }
      : r,
  );
}

export function appendUniqueId(list: readonly string[] | undefined, id: string): string[] {
  if (!id) return list ? [...list] : [];
  if (list?.includes(id)) return [...list];
  return [...(list ?? []), id];
}

export function removeId(list: readonly string[] | undefined, id: string): string[] | undefined {
  if (!list?.includes(id)) return list ? [...list] : undefined;
  const next = list.filter((x) => x !== id);
  return next.length > 0 ? next : undefined;
}

export function nextRevision(record: RaceGroup, now: number, patch: Partial<RaceGroup>): RaceGroup {
  return {
    ...record,
    ...patch,
    revision: (record.revision ?? 0) + 1,
    updatedAt: now,
  };
}

function rejectResult(record: RaceGroup, runtime: RaceRuntimeState, rejectionReason: string): RaceTransitionResult {
  return {
    record,
    runtime,
    events: [],
    changed: false,
    runtimeChanged: false,
    rejectionReason,
  };
}

const MAX_STAGE_NOTES = 12;
const MAX_STAGE_NOTE_CHARS = 2000;

export function appendStageNotes(
  cur: Partial<Record<RaceSteerableRole, RaceStageNote[]>> | undefined,
  role: RaceSteerableRole,
  entries: readonly RaceStageNote[],
): Partial<Record<RaceSteerableRole, RaceStageNote[]>> | undefined {
  const cleaned: RaceStageNote[] = [];
  for (const e of entries) {
    const text = e.text.trim().slice(0, MAX_STAGE_NOTE_CHARS);
    if (text) cleaned.push({ id: e.id, text });
  }
  if (!cleaned.length) return cur;
  const existing = cur?.[role] ? [...cur[role]!] : [];
  let changed = false;
  for (const e of cleaned) {
    if (existing.some((x) => x.id === e.id || x.text === e.text)) continue;
    existing.push(e);
    changed = true;
  }
  if (!changed) return cur;
  const bounded = existing.length > MAX_STAGE_NOTES ? existing.slice(-MAX_STAGE_NOTES) : existing;
  return { ...(cur ?? {}), [role]: bounded };
}

export function clearStageNotesForRole(
  cur: Partial<Record<RaceSteerableRole, RaceStageNote[]>> | undefined,
  role: RaceSteerableRole,
): Partial<Record<RaceSteerableRole, RaceStageNote[]>> | undefined {
  if (!cur?.[role]?.length) return cur;
  const next = { ...cur };
  delete next[role];
  return Object.keys(next).length > 0 ? next : undefined;
}

export { STEERABLE_ROLES };

export function clearAuditorStageNotes(
  cur: Partial<Record<RaceSteerableRole, RaceStageNote[]>> | undefined,
): Partial<Record<RaceSteerableRole, RaceStageNote[]>> | undefined {
  let next = cur;
  for (const role of AUDITOR_ROLES) {
    next = clearStageNotesForRole(next, role);
  }
  return next;
}

export function returnAcceptedSteers(
  pendingSteers: Partial<Record<RaceSteerableRole, RacePendingSteer[]>>,
  reason: RacePendingSteerReturnReason,
  now: number,
  predicate: (role: RaceSteerableRole, item: RacePendingSteer) => boolean,
): { pendingSteers: Partial<Record<RaceSteerableRole, RacePendingSteer[]>>; events: RaceEvent[]; changed: boolean } {
  let changed = false;
  const next: Partial<Record<RaceSteerableRole, RacePendingSteer[]>> = { ...pendingSteers };
  const events: RaceEvent[] = [];
  for (const role of STEERABLE_ROLES) {
    const list = pendingSteers[role];
    if (!list?.length) continue;
    let roleChanged = false;
    const nextList = list.map((item) => {
      if ((item.status !== 'accepted' && item.status !== 'queued_after_turn') || !predicate(role, item)) return item;
      roleChanged = true;
      return {
        ...item,
        status: 'returned' as const,
        returnReason: reason,
        elapsedMs: Math.max(0, now - item.createdAt),
      };
    });
    if (roleChanged) {
      changed = true;
      next[role] = nextList;
      events.push({ type: 'race.steerPending', role, items: nextList });
    }
  }
  return { pendingSteers: changed ? next : pendingSteers, events, changed };
}

export function reducePreJudgeSetMode(
  record: RaceGroup,
  runtime: RaceRuntimeState,
  transition: {
    mode: RacePreJudgeMode;
    designateStrategy?: RaceAdoptStrategy;
    designateComment?: string;
    preJudgeConfig?: RaceRoleConfig;
  },
  ctx: RaceTransitionContext,
): RaceTransitionResult {
  if (!raceCommandAllowed(record, { type: 'setPreJudgeMode' }).ok) return rejectResult(record, runtime, 'invalid_state');
  if (transition.mode === 'designate') {
    if (!transition.designateStrategy) return rejectResult(record, runtime, 'invalid_designate_strategy');
    const target = strategyTargetRacer(transition.designateStrategy);
    if (target === 'source') {
      if (!record.planSubject?.trim()) return rejectResult(record, runtime, 'invalid_designate_strategy');
    } else if (target && (!record.roles[target] || record.eliminated?.includes(target))) {
      return rejectResult(record, runtime, 'eliminated_racer');
    }
  }
  const clearsPreJudge = transition.mode === 'off' || transition.mode === 'designate';
  const applyPreJudgeConfig = !clearsPreJudge ? transition.preJudgeConfig : undefined;
  const prevPreJudgeConfig = raceRoleConfigOf(record.roles, 'preJudge');
  const preJudgeConfigChanged = Boolean(
    applyPreJudgeConfig && !sameRaceRoleConfig(prevPreJudgeConfig, applyPreJudgeConfig),
  );
  const preJudgeRespawn = Boolean(
    applyPreJudgeConfig &&
      (!prevPreJudgeConfig ||
        prevPreJudgeConfig.engine !== applyPreJudgeConfig.engine ||
        (prevPreJudgeConfig.modelId ?? '') !== (applyPreJudgeConfig.modelId ?? '')),
  );
  let nextSessions = record.sessions;
  if ((clearsPreJudge || preJudgeRespawn) && record.sessions.preJudge !== undefined) {
    nextSessions = { ...record.sessions };
    delete nextSessions.preJudge;
  }
  const resetRecommendation =
    !clearsPreJudge &&
    preJudgeConfigChanged &&
    (preJudgeRespawn || (record.stage === 'judging' && !record.adopt));
  const bumpGen =
    record.stage === 'judging' &&
    !record.adopt &&
    (clearsPreJudge || preJudgeRespawn);
  const nextPreparing = bumpGen
    ? updatePreparingRoles(record.preparingRoles, 'preJudge', false)
    : record.preparingRoles;
  const nextRec = nextRevision(record, ctx.now, {
    preJudgeMode: transition.mode,
    designateFallbackReason: undefined,
    ...(nextPreparing !== record.preparingRoles ? { preparingRoles: nextPreparing } : {}),
    ...(applyPreJudgeConfig ? { roles: { ...record.roles, preJudge: applyPreJudgeConfig } } : {}),
    ...(transition.mode === 'designate'
      ? {
          designateStrategy: transition.designateStrategy,
          designateComment: transition.designateComment,
        }
      : {
          designateStrategy: undefined,
          designateComment: undefined,
        }),
    ...(clearsPreJudge
      ? { preJudgeRecommendation: undefined, preJudgeSettled: undefined }
      : resetRecommendation || !record.preJudgeRecommendation
        ? { preJudgeRecommendation: undefined, preJudgeSettled: false }
        : {}),
    ...(nextSessions !== record.sessions ? { sessions: nextSessions } : {}),
  });
  return {
    record: nextRec,
    runtime: bumpGen
      ? { ...runtime, generation: runtime.generation + 1, resuming: false, resumingGeneration: undefined }
      : runtime,
    events: [{ type: 'race.sync' }],
    changed: true,
    runtimeChanged: bumpGen,
  };
}

export function reduceRoleUpdateConfig(
  record: RaceGroup,
  runtime: RaceRuntimeState,
  transition: Extract<RaceTransition, { type: 'role.updateConfig' }>,
  ctx: RaceTransitionContext,
): RaceTransitionResult {
  if (!raceCommandAllowed(record, { type: 'updateRole', role: transition.role }).ok) {
    return rejectResult(record, runtime, 'invalid_state');
  }
  const nextRoles = { ...record.roles, [transition.role]: transition.config };
  let nextAuditBindings = record.auditRoleBindings;
  if (isAuditorRole(transition.role) && transition.auditRoleBinding) {
    nextAuditBindings = { ...(record.auditRoleBindings ?? {}), [transition.role]: transition.auditRoleBinding };
  }
  let nextPendingSubAudits = record.pendingSubAudits;
  let nextAuditSlotFaults = record.auditSlotFaults;
  if (isAuditorRole(transition.role) && transition.clearAuditorSlotState) {
    if (record.pendingSubAudits?.[transition.role]) {
      const cp = { ...record.pendingSubAudits };
      delete cp[transition.role];
      nextPendingSubAudits = Object.keys(cp).length > 0 ? cp : undefined;
    }
    if (record.auditSlotFaults?.[transition.role]) {
      const cp = { ...record.auditSlotFaults };
      delete cp[transition.role];
      nextAuditSlotFaults = Object.keys(cp).length > 0 ? cp : undefined;
    }
  }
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
  const resetPreJudge =
    transition.invalidateStageArtifacts &&
    transition.role === 'preJudge' &&
    record.stage === 'judging' &&
    !record.adopt;
  const lockRevert = transition.role === 'builder' && Boolean(transition.revertingBuilder);
  const clearOnProgressReset = transition.role === 'builder' && Boolean(transition.clearBuilderProgress) && !lockRevert;
  const retiredBuilderId =
    transition.retireSession && transition.role === 'builder' ? record.sessions.builder : undefined;
  const nextPreparing = lockRevert
    ? updatePreparingRoles(record.preparingRoles, 'builder', true)
    : clearOnProgressReset
      ? updatePreparingRoles(record.preparingRoles, 'builder', false)
      : transition.role === 'judge' && Boolean(transition.retireSession)
        ? record.adopt
          ? updatePreparingRoles(updatePreparingRoles(record.preparingRoles, 'judge', false), 'preJudge', false)
          : updatePreparingRoles(record.preparingRoles, 'judge', false)
        : transition.role === 'preJudge' && Boolean(transition.retireSession)
          ? updatePreparingRoles(record.preparingRoles, 'preJudge', false)
          : record.preparingRoles;
  const nextRepairHistory =
    record.stage === 'repairing' &&
    transition.role === 'builder' &&
    (clearOnProgressReset || transition.reopenUnfinishedRepair)
      ? reopenTailRepairRoundIfUnaudited(record.repairHistory)
      : undefined;
  if (nextRepairHistory) {
    events.push({ type: 'race.repair', repairHistory: nextRepairHistory });
  }
  const nextRec = nextRevision(record, ctx.now, {
    roles: nextRoles,
    sessions: nextSessions,
    ...(nextAuditBindings !== record.auditRoleBindings ? { auditRoleBindings: nextAuditBindings } : {}),
    ...(nextPendingSubAudits !== record.pendingSubAudits ? { pendingSubAudits: nextPendingSubAudits } : {}),
    ...(nextAuditSlotFaults !== record.auditSlotFaults ? { auditSlotFaults: nextAuditSlotFaults } : {}),
    ...(nextPreparing !== record.preparingRoles ? { preparingRoles: nextPreparing } : {}),
    ...(nextRepairHistory ? { repairHistory: nextRepairHistory } : {}),
    ...(lockRevert
      ? {
          revertingBuilder: true,
          interrupted: false,
          error: undefined,
          ...(retiredBuilderId ? { builderSessions: appendUniqueId(record.builderSessions, retiredBuilderId) } : {}),
        }
      : clearOnProgressReset
        ? {
            buildingStartedFor: undefined,
            builderPlanSessions: undefined,
            builderHandoff: undefined,
            builderSessions: undefined,
            externalTargetBaseline: undefined,
            cleanRedo: true,
            revertingBuilder: undefined,
          }
        : retiredBuilderId
          ? { builderSessions: appendUniqueId(record.builderSessions, retiredBuilderId) }
          : {}),
    ...(nextArtifacts !== record.artifacts ? { artifacts: nextArtifacts } : {}),
    ...(resetPreJudge ? { preJudgeRecommendation: undefined, preJudgeSettled: false } : {}),
  });
  const steerRes =
    transition.retireSession && isSteerableRole(transition.role)
      ? returnAcceptedSteers(runtime.pendingSteers, 'halted', ctx.now, (role) => role === transition.role)
      : { pendingSteers: runtime.pendingSteers, events: [] as RaceEvent[], changed: false };
  const bumpGen =
    lockRevert ||
    (!transition.skipGenerationBump && Boolean(transition.retireSession) && isActiveRoleStageOwner(record, transition.role));
  const nextGen = bumpGen ? runtime.generation + 1 : runtime.generation;
  const runtimeNext: RaceRuntimeState =
    bumpGen || lockRevert || clearOnProgressReset || steerRes.changed
      ? {
          ...runtime,
          generation: nextGen,
          ...(bumpGen ? { resuming: false, resumingGeneration: undefined } : {}),
          pendingSteers: steerRes.pendingSteers,
          ...(lockRevert
            ? { revertingBuilder: true, revertingBuilderGeneration: nextGen }
            : clearOnProgressReset
              ? { revertingBuilder: false, revertingBuilderGeneration: undefined }
              : {}),
        }
      : runtime;
  const rtChanged =
    steerRes.changed ||
    nextGen !== runtime.generation ||
    runtimeNext.revertingBuilder !== runtime.revertingBuilder ||
    runtimeNext.revertingBuilderGeneration !== runtime.revertingBuilderGeneration;
  // 兜底补发 race.sync 让纯 reducer 消费者自洽；生产链路上 RaceManager.runSynchronizedCommand 经 lastRevisionSent 去重不会双发。
  const outEvents = [...events, ...steerRes.events];
  if (outEvents.length === 0) outEvents.push({ type: 'race.sync' });
  return {
    record: nextRec,
    runtime: runtimeNext,
    events: outEvents,
    changed: true,
    runtimeChanged: rtChanged,
  };
}

export function reduceBuilderSetReverting(
  record: RaceGroup,
  runtime: RaceRuntimeState,
  transition: Extract<RaceTransition, { type: 'builder.setReverting' }>,
  ctx: RaceTransitionContext,
): RaceTransitionResult {
  if (transition.active) {
    if (record.stage === 'done') return rejectResult(record, runtime, 'terminal_stage_locked');
    const nextGen = runtime.generation + 1;
    const nextPreparing = updatePreparingRoles(record.preparingRoles, 'builder', true);
    const nextRec = nextRevision(record, ctx.now, {
      revertingBuilder: true,
      ...(nextPreparing !== record.preparingRoles ? { preparingRoles: nextPreparing } : {}),
    });
    const nextRuntime: RaceRuntimeState = {
      ...runtime,
      generation: nextGen,
      resuming: false,
      resumingGeneration: undefined,
      revertingBuilder: true,
      revertingBuilderGeneration: nextGen,
    };
    return { record: nextRec, runtime: nextRuntime, events: [], changed: true, runtimeChanged: true };
  }
  if (
    runtime.revertingBuilderGeneration !== undefined &&
    transition.generation !== undefined &&
    transition.generation !== runtime.revertingBuilderGeneration
  ) {
    return rejectResult(record, runtime, 'stale_generation');
  }
  if (!runtime.revertingBuilder && !record.revertingBuilder && !transition.cleanRedo) {
    return rejectResult(record, runtime, 'noop');
  }
  const nextPreparing = updatePreparingRoles(record.preparingRoles, 'builder', false);
  const nextRepairHistory =
    transition.cleanRedo === true && record.stage === 'repairing'
      ? reopenTailRepairRoundIfUnaudited(record.repairHistory)
      : undefined;
  const nextRec = nextRevision(record, ctx.now, {
    revertingBuilder: undefined,
    ...(nextPreparing !== record.preparingRoles ? { preparingRoles: nextPreparing } : {}),
    ...(nextRepairHistory ? { repairHistory: nextRepairHistory } : {}),
    ...(transition.cleanRedo !== undefined
      ? transition.cleanRedo
        ? {
            cleanRedo: true,
            externalTargetBaseline: undefined,
            builderHandoff: undefined,
            builderSessions: undefined,
            builderPlanSessions: undefined,
          }
        : { cleanRedo: undefined }
      : {}),
  });
  const rtChanged = runtime.revertingBuilder || runtime.revertingBuilderGeneration !== undefined;
  const nextRuntime: RaceRuntimeState = rtChanged
    ? { ...runtime, revertingBuilder: false, revertingBuilderGeneration: undefined }
    : runtime;
  return {
    record: nextRec,
    runtime: nextRuntime,
    events: nextRepairHistory ? [{ type: 'race.repair', repairHistory: nextRepairHistory }] : [],
    changed: true,
    runtimeChanged: rtChanged,
  };
}

export function reduceRepairReopen(
  record: RaceGroup,
  runtime: RaceRuntimeState,
  transition: Extract<RaceTransition, { type: 'repair.reopen' }>,
  ctx: RaceTransitionContext,
): RaceTransitionResult {
  if (!raceCommandAllowed(record, { type: 'reopen' }).ok) return rejectResult(record, runtime, 'invalid_state');
  const addRounds = clampReopenRounds(transition.addRounds);
  const nextMaxRepairRounds = Math.max(record.maxRepairRounds, record.repairRound) + addRounds;
  const nextRoles = transition.builderConfig
    ? { ...record.roles, builder: transition.builderConfig }
    : record.roles;
  let nextSessions = record.sessions;
  let nextBuilderSessions = record.builderSessions;
  let nextBuilderPlanSessions = record.builderPlanSessions;
  if (transition.retireBuilderSession && record.sessions.builder) {
    const retired = record.sessions.builder;
    nextSessions = { ...record.sessions };
    delete nextSessions.builder;
    nextBuilderSessions = appendUniqueId(nextBuilderSessions, retired);
    if (nextBuilderPlanSessions?.length) {
      const remaining = nextBuilderPlanSessions.filter((id) => id !== retired);
      nextBuilderPlanSessions = remaining.length > 0 ? remaining : undefined;
    }
  }
  const lockRevert = Boolean(transition.revertBuilderChanges && transition.revertingBuilder);
  if (transition.revertBuilderChanges && !lockRevert) {
    nextBuilderPlanSessions = undefined;
  }
  const nextGen = runtime.generation + 1;
  const steerRes = returnAcceptedSteers(runtime.pendingSteers, 'stage-changed', ctx.now, () => true);
  const legacyHistory: RaceRepairRound[] | undefined =
    !record.repairHistory?.length && record.repairRound > 0 && record.audit
      ? [
          {
            round: record.repairRound,
            trigger: record.audit,
            startedAt: record.createdAt,
            outcome: record.audit,
          },
        ]
      : undefined;
  const nextRec = nextRevision(record, ctx.now, {
    stage: 'repairing',
    maxRepairRounds: nextMaxRepairRounds,
    outcome: undefined,
    decisionReason: undefined,
    unaudited: undefined,
    delivered: false,
    auditOverridden: undefined,
    deliveredReceiptKey: undefined,
    pendingSubAudits: undefined,
    auditSlotFaults: undefined,
    error: undefined,
    interrupted: false,
    buildingStartedFor: undefined,
    buildingAcceptedFor: undefined,
    stageNotes: undefined,
    roles: nextRoles,
    sessions: nextSessions,
    ...(legacyHistory ? { repairHistory: legacyHistory } : {}),
    ...(lockRevert
      ? {
          preparingRoles: ['builder' as const],
          revertingBuilder: true,
          cleanRedo: undefined,
          ...(nextBuilderSessions !== record.builderSessions ? { builderSessions: nextBuilderSessions } : {}),
        }
      : transition.revertBuilderChanges
        ? {
            preparingRoles: undefined,
            revertingBuilder: undefined,
            cleanRedo: true,
            externalTargetBaseline: undefined,
            builderHandoff: undefined,
            builderSessions: undefined,
            builderPlanSessions: undefined,
          }
        : {
            preparingRoles: undefined,
            revertingBuilder: undefined,
            cleanRedo: undefined,
            ...(nextBuilderSessions !== record.builderSessions ? { builderSessions: nextBuilderSessions } : {}),
            ...(nextBuilderPlanSessions !== record.builderPlanSessions
              ? { builderPlanSessions: nextBuilderPlanSessions }
              : {}),
          }),
  });
  const nextRuntime: RaceRuntimeState = {
    ...runtime,
    generation: nextGen,
    chainActive: false,
    resuming: false,
    resumingGeneration: undefined,
    revertingBuilder: lockRevert,
    revertingBuilderGeneration: lockRevert ? nextGen : undefined,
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
      { type: 'race.stage', stage: 'repairing', stageAt: undefined },
      ...(legacyHistory ? [{ type: 'race.repair' as const, repairHistory: legacyHistory }] : []),
      ...steerRes.events,
    ],
    changed: true,
    runtimeChanged: true,
  };
}

export function reduceAuditorSetRoster(
  record: RaceGroup,
  runtime: RaceRuntimeState,
  transition: {
    roles: Partial<Record<AuditorRole, RaceRoleConfig>>;
    bindings: Partial<Record<AuditorRole, RaceAuditRoleBinding>>;
    retireRoles?: AuditorRole[];
  },
  ctx: RaceTransitionContext,
): RaceTransitionResult {
  if (!raceCommandAllowed(record, { type: 'setAuditorRoster' }).ok) {
    return rejectResult(record, runtime, 'invalid_state');
  }
  const activeList = AUDITOR_ROLES.filter((role) => Boolean(transition.roles[role]));
  if (activeList.length === 0 || !transition.roles.auditor) {
    return rejectResult(record, runtime, 'invalid_roster');
  }
  const nextRoles = { ...record.roles };
  const nextBindings: Partial<Record<AuditorRole, RaceAuditRoleBinding>> = {};
  const nextSessions = { ...record.sessions };
  const retiredSet = new Set<AuditorRole>(transition.retireRoles ?? []);
  for (const role of AUDITOR_ROLES) {
    const cfg = transition.roles[role];
    if (cfg) {
      nextRoles[role] = cfg;
      const binding = transition.bindings[role];
      if (binding) nextBindings[role] = binding;
      if (retiredSet.has(role)) delete nextSessions[role];
    } else {
      delete nextRoles[role];
      if (record.sessions[role]) {
        retiredSet.add(role);
        delete nextSessions[role];
      }
    }
  }
  const steerRes =
    retiredSet.size > 0
      ? returnAcceptedSteers(runtime.pendingSteers, 'halted', ctx.now, (role) => retiredSet.has(role as AuditorRole))
      : { pendingSteers: runtime.pendingSteers, events: [] as RaceEvent[], changed: false };
  const nextRec = nextRevision(record, ctx.now, {
    roles: nextRoles,
    auditRoleBindings: Object.keys(nextBindings).length > 0 ? nextBindings : undefined,
    sessions: nextSessions,
    eliminatedAuditors: undefined,
    pendingSubAudits: undefined,
    auditSlotFaults: undefined,
  });
  return {
    record: nextRec,
    runtime: steerRes.changed ? { ...runtime, pendingSteers: steerRes.pendingSteers } : runtime,
    events: [{ type: 'race.auditorRoster', roles: activeList }, ...steerRes.events],
    changed: true,
    runtimeChanged: steerRes.changed,
  };
}

export function reduceAuditorEliminate(
  record: RaceGroup,
  runtime: RaceRuntimeState,
  role: AuditorRole,
  ctx: RaceTransitionContext,
): RaceTransitionResult {
  if (!raceCommandAllowed(record, { type: 'eliminateAuditor', role }).ok) {
    return rejectResult(record, runtime, 'invalid_state');
  }
  const eliminatedAuditors = [...(record.eliminatedAuditors ?? []), role];
  const nextPending = record.pendingSubAudits ? { ...record.pendingSubAudits } : undefined;
  if (nextPending) delete nextPending[role];
  const nextFaults = record.auditSlotFaults ? { ...record.auditSlotFaults } : undefined;
  if (nextFaults) delete nextFaults[role];
  const nextPreparing = updatePreparingRoles(record.preparingRoles, role, false);
  const steerRes = returnAcceptedSteers(runtime.pendingSteers, 'halted', ctx.now, (r) => r === role);
  const nextRoleAt = { ...runtime.roleAt };
  delete nextRoleAt[role];
  const nextTokens = { ...runtime.roleRetryTokens, [role]: (runtime.roleRetryTokens[role] ?? 0) + 1 };
  const nextRec = nextRevision(record, ctx.now, {
    eliminatedAuditors,
    pendingSubAudits: nextPending && Object.keys(nextPending).length > 0 ? nextPending : undefined,
    auditSlotFaults: nextFaults && Object.keys(nextFaults).length > 0 ? nextFaults : undefined,
    ...(nextPreparing !== record.preparingRoles ? { preparingRoles: nextPreparing } : {}),
  });
  const nextRuntime: RaceRuntimeState = {
    ...runtime,
    roleAt: nextRoleAt,
    roleRetryTokens: nextTokens,
    retryingRoles: runtime.retryingRoles.filter((r) => r !== role),
    pendingSteers: steerRes.pendingSteers,
  };
  return {
    record: nextRec,
    runtime: nextRuntime,
    events: [{ type: 'race.auditorEliminated', role }, ...steerRes.events],
    changed: true,
    runtimeChanged: true,
  };
}
