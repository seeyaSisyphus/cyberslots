/**
 * raceSnapshotSync — 双端共用的赛马快照单调顺序仲裁器与老版本投影兼容转换器。
 *
 * 纪律（R2 / D1）：只依赖 `@shared/*` 纯类型与纯函数，桌面 `raceStore` 与手机
 * `remoteStore` 共同消费同一份判据，禁止在两端各写一份游标比对与老数据兼容逻辑。
 */

import {
  AUDITOR_ROLES,
  RACE_ROLES,
  RACE_RUNTIME_ROLES,
  RACER_ROLES,
  isAuditorRole,
  isTerminalStage,
  isWorkStage,
  raceOutcome,
  raceResumeDirectly,
  raceTerminalNeedsAttention,
  resolveRaceCircuitProgress,
  resolveRaceWorkflowMode,
  strategyTargetRacerOnly,
  tuneableRolesForStage,
  type RaceGroup,
  type RaceRole,
  type RacerRole,
} from './race';
import { usesClaudeModelLabels } from './claudeModelLabels';
import { modelDisplayLabel } from './engineModelCatalog';
import { raceAvailableCommands, raceCommandAllowed } from './raceMachine';
import { isRaceRoleLiveBusy, raceMemberStatus } from './raceMemberStatus';
import { raceNoticeSignature } from './raceNotice';
import { racePitRolesForStage, raceStageRank, resolveTerminalRoleState } from './raceRoleState';
import { deriveRacePill } from './raceView';
import type { RaceRoleViewModel, RaceViewModel, RaceViewRoleConfig } from './raceViewModel';
import type { EngineId } from './types';
import type { RemoteRaceGroup, RemoteRaceRoleView } from './remote';

export interface RaceSnapshotCursor {
  producerEpoch: number;
  seq: number;
  revision: number;
}

export type RaceSnapshotPushDecision =
  | { kind: 'apply'; nextCursor?: RaceSnapshotCursor }
  | { kind: 'discard' }
  | { kind: 'gap' }
  | { kind: 'refetchAll' };

export interface RaceSnapshotPullDecision {
  apply: boolean;
  nextCursor?: RaceSnapshotCursor;
}

/** 判别推送通道（`IPC.raceEvent` / WS `race.updated`）的 `(producerEpoch, seq)` 是否单调、丢帧或过期。 */
export function classifyRaceSnapshotPush(
  cursor: RaceSnapshotCursor | undefined,
  incoming: { producerEpoch?: number; seq?: number; revision?: number; hasSnapshot?: boolean },
): RaceSnapshotPushDecision {
  const { producerEpoch, seq, revision = 0, hasSnapshot = true } = incoming;
  if (producerEpoch === undefined || seq === undefined) {
    return hasSnapshot ? { kind: 'apply' } : { kind: 'refetchAll' };
  }
  const nextCursor: RaceSnapshotCursor = { producerEpoch, seq, revision };
  if (!cursor) {
    if (!hasSnapshot) return { kind: 'gap' };
    return { kind: 'apply', nextCursor };
  }
  if (producerEpoch < cursor.producerEpoch) {
    return { kind: 'discard' };
  }
  if (producerEpoch > cursor.producerEpoch) {
    // 服务端新代际重启：首帧（<=1）直接重锚覆盖；若一上来 seq > 1 或无快照 payload 则触发现场校准。
    if (!hasSnapshot || seq > 1) return { kind: 'gap' };
    return { kind: 'apply', nextCursor };
  }
  // 同代际严格单调消费
  if (seq <= cursor.seq) {
    return { kind: 'discard' };
  }
  if (seq > cursor.seq + 1 || !hasSnapshot) {
    return { kind: 'gap' };
  }
  return { kind: 'apply', nextCursor };
}

/** 判别显式拉取通道（`raceGet` / `race.get` / `raceList` / `race.list` / 命令回执）是否应覆写当前快照。 */
export function classifyRaceSnapshotPull(
  cursor: RaceSnapshotCursor | undefined,
  incoming: { producerEpoch?: number; seq?: number; revision?: number },
): RaceSnapshotPullDecision {
  const { producerEpoch, seq, revision = 0 } = incoming;
  if (producerEpoch === undefined || seq === undefined) {
    return { apply: true };
  }
  const nextCursor: RaceSnapshotCursor = { producerEpoch, seq, revision };
  if (!cursor) {
    return { apply: true, nextCursor };
  }
  if (producerEpoch < cursor.producerEpoch) {
    return { apply: false };
  }
  if (
    producerEpoch === cursor.producerEpoch &&
    (seq < cursor.seq || (seq === cursor.seq && revision < cursor.revision))
  ) {
    return { apply: false };
  }
  return { apply: true, nextCursor };
}

/** 跨版本中继兼容兜底：当老版本桌面尚未下发 `viewModel` 时，按 `RemoteRaceGroup` 字段等价投影为 `RaceViewModel`。 */
export function fallbackRemoteGroupToViewModel(
  r: RemoteRaceGroup,
  resolveModelLabel?: (engine: string, modelId: string) => string | undefined,
): RaceViewModel<string> {
  if (r.viewModel) return r.viewModel as RaceViewModel<string>;

  const mode = resolveRaceWorkflowMode(r.mode);
  const progress = resolveRaceCircuitProgress(mode, r.stage, r.repairRound);
  const rawDesignatedTarget = strategyTargetRacerOnly(r.designateStrategy);
  const designateClearedByElimination = Boolean(
    rawDesignatedTarget && r.eliminated?.includes(rawDesignatedTarget),
  );
  const activeDesignateStrategy = designateClearedByElimination ? undefined : r.designateStrategy;

  const rawRoles = r.roles ?? ({} as RemoteRaceGroup['roles']);
  const rawSessions = r.sessions ?? {};
  const rawRoleViews = r.roleViews ?? {};

  const pseudoGroup: RaceGroup = {
    id: r.id,
    mode,
    prompt: r.prompt,
    ...(r.hasSourcePlan ? { planSubject: '1' } : {}),
    ...(r.continuation ? { continuation: r.continuation } : {}),
    ...(r.auditWorkspaceMoved ? { auditWorkspaceMoved: true } : {}),
    cwd: '',
    roles: rawRoles as unknown as RaceGroup['roles'],
    stage: r.stage,
    stageAt: r.stageAt,
    sessions: rawSessions,
    adopt: r.adoptStrategy ? { strategy: r.adoptStrategy } : undefined,
    artifacts: r.artifacts
      ? {
          planA: r.artifacts.planA ? '1' : undefined,
          planB: r.artifacts.planB ? '1' : undefined,
          planC: r.artifacts.planC ? '1' : undefined,
          rebuttalA: r.artifacts.rebuttalA ? '1' : undefined,
          rebuttalB: r.artifacts.rebuttalB ? '1' : undefined,
          rebuttalC: r.artifacts.rebuttalC ? '1' : undefined,
        }
      : undefined,
    finalPlan: r.hasFinalPlan ? '1' : undefined,
    finalPlanVersion: r.finalPlanVersion,
    annotations: r.lastAnnotation ? [r.lastAnnotation] : [],
    audit: r.audit
      ? {
          passed: r.audit.passed,
          issues: r.audit.issues,
          ...(r.audit.issuesTruncated ? { issuesTruncated: true } : {}),
        }
      : undefined,
    auditOverridden: r.auditOverridden,
    delivered: r.delivered,
    outcome: r.outcome,
    eliminated: r.eliminated as RacerRole[] | undefined,
    ...(r.auditRoleBindings ? { auditRoleBindings: r.auditRoleBindings } : {}),
    ...(r.eliminatedAuditors ? { eliminatedAuditors: r.eliminatedAuditors } : {}),
    ...(r.auditSlotFaults ? { auditSlotFaults: r.auditSlotFaults } : {}),
    interrupted: r.interrupted,
    ...(r.revertingBuilder ? { revertingBuilder: true } : {}),
    error: r.error,
    repairRound: r.repairRound,
    maxRepairRounds: r.maxRepairRounds,
    preJudgeMode:
      r.preJudgeMode ??
      (r.preJudgeRecommendation || r.preJudgeReviewing || rawRoles.preJudge || rawRoleViews.preJudge
        ? 'suggest'
        : activeDesignateStrategy
          ? 'designate'
          : undefined),
    designateStrategy: activeDesignateStrategy,
    designateFallbackReason: r.designateFallbackReason,
    preJudgeRecommendation: r.preJudgeRecommendation ? { ...r.preJudgeRecommendation, detail: '' } : undefined,
    stats: r.stats,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };

  const outcomeKind = r.outcome ?? raceOutcome(pseudoGroup);
  const needsAttention = outcomeKind === 'undelivered' || (!r.outcome && raceTerminalNeedsAttention(pseudoGroup));
  const canResumeDirectly = raceResumeDirectly(pseudoGroup);
  const tuneableRoles = (
    isTerminalStage(r.stage)
      ? []
      : tuneableRolesForStage(r.stage, pseudoGroup.eliminated, pseudoGroup.roles, pseudoGroup.eliminatedAuditors, mode)
  ).filter((role) => raceCommandAllowed(pseudoGroup, { type: 'updateRole', role }).ok);
  const availableCommands = raceAvailableCommands(pseudoGroup);
  const canRevokeAdopt =
    r.stage === 'judging' && Boolean(r.adoptStrategy) && !r.hasFinalPlan && availableCommands.includes('revokeAdopt');
  const haltedAvailable = Boolean(r.interrupted && !isTerminalStage(r.stage));
  const bannerKind = r.error ? 'error' : haltedAvailable ? 'halted' : canRevokeAdopt ? 'restarted' : 'none';

  const roles: Partial<Record<RaceRole, RaceViewRoleConfig<string>>> = {};
  const roleViews: Partial<Record<RaceRole, RaceRoleViewModel>> = {};
  const allRoles: RaceRole[] = [...RACE_RUNTIME_ROLES.filter((role) => role !== 'preJudge')];
  if (rawRoles.preJudge || rawSessions.preJudge || rawRoleViews.preJudge || r.preJudgeReviewing) {
    allRoles.push('preJudge');
  }

  const availableRoles: RaceRole[] = [];
  for (const role of allRoles) {
    const cfg = rawRoles[role];
    if (cfg) {
      roles[role] = { ...cfg, presetLocked: role === 'builder' && Boolean(rawSessions.builder) };
      availableRoles.push(role);
    } else if (role === 'preJudge' && (rawSessions.preJudge || rawRoleViews.preJudge)) {
      availableRoles.push(role);
    }
    const rv = rawRoleViews[role];
    if (!rv && !cfg) continue;
    const isRacer = (RACER_ROLES as readonly string[]).includes(role);
    const isAud = isAuditorRole(role);
    const eliminated =
      (isRacer && Boolean(r.eliminated?.includes(role))) ||
      (isAud && Boolean(r.eliminatedAuditors?.includes(role)));
    const isDesignatedTarget =
      isRacer &&
      !eliminated &&
      pseudoGroup.preJudgeMode === 'designate' &&
      strategyTargetRacerOnly(pseudoGroup.designateStrategy) === role;
    const hasSession = Boolean(rawSessions[role]);
    const backgroundPending = Boolean(rv?.backgroundPending);
    const preparing = Boolean(rv?.preparing && !r.interrupted && !isTerminalStage(r.stage));
    const failed = Boolean(rv?.failed);
    const finished = rv?.finished ?? r.stage === 'done';
    const active = rv?.active ?? false;
    const liveBusy = hasSession && isRaceRoleLiveBusy(rv?.status, backgroundPending, r.interrupted);
    const memberStatus = raceMemberStatus({
      finished,
      failed,
      active,
      hasSession,
      status: rv?.status,
      backgroundPending,
      preparing,
      interrupted: r.interrupted,
    });
    const terminalRoleState = resolveTerminalRoleState(pseudoGroup, role, hasSession);
    roleViews[role] = {
      role,
      memberStatus,
      ...(rv?.status !== undefined ? { status: rv.status } : {}),
      ...(backgroundPending ? { backgroundPending: true } : {}),
      ...(preparing ? { preparing: true } : {}),
      ...(rv?.activity !== undefined ? { activity: rv.activity } : {}),
      finished,
      ...(terminalRoleState !== undefined ? { terminalRoleState } : {}),
      active,
      ...(failed ? { failed: true } : {}),
      ...(eliminated ? { eliminated: true } : {}),
      ...(isDesignatedTarget ? { isDesignatedTarget: true } : {}),
      hasSession,
      presetLocked: role === 'builder' && Boolean(rawSessions.builder),
      ...(cfg?.modelId
        ? {
            displayModelLabel: usesClaudeModelLabels(cfg.engine)
              ? (r.modelLabels?.[cfg.modelId] ?? cfg.modelId)
              : (resolveModelLabel?.(cfg.engine, cfg.modelId) ?? modelDisplayLabel(cfg.engine, cfg.modelId, { lang: 'zh', short: true })),
          }
        : {}),
      ...(rv?.inputTokens !== undefined ? { inputTokens: rv.inputTokens } : {}),
      ...(rv?.outputTokens !== undefined ? { outputTokens: rv.outputTokens } : {}),
      ...(rv?.costUsd !== undefined ? { costUsd: rv.costUsd } : {}),
      ...(rv?.costPartial ? { costPartial: true } : {}),
      ...(rv?.contextHandover !== undefined ? { contextHandover: rv.contextHandover } : {}),
      ...(rv?.turnElapsedMs !== undefined ? { turnElapsedMs: rv.turnElapsedMs, turnClockId: rv.turnClockId } : {}),
      ...(rv?.stageRoleDurationMs !== undefined ? { stageRoleDurationMs: rv.stageRoleDurationMs } : {}),
      ...(rv?.pendingSteers?.length ? { pendingSteers: rv.pendingSteers } : {}),
      ...(rv?.steerNative !== undefined ? { steerNative: rv.steerNative } : {}),
      ...(rv?.builderChangeSummary !== undefined ? { builderChangeSummary: rv.builderChangeSummary } : {}),
      canStop:
        !isTerminalStage(r.stage) &&
        !eliminated &&
        active &&
        hasSession &&
        liveBusy &&
        raceCommandAllowed(pseudoGroup, { type: 'stopRole', role }).ok,
      canRetry:
        isRacer &&
        !eliminated &&
        !finished &&
        !liveBusy &&
        raceCommandAllowed(pseudoGroup, { type: 'retryRacer', role: role as RacerRole }).ok,
      canTune:
        !isTerminalStage(r.stage) &&
        !eliminated &&
        !r.interrupted &&
        tuneableRolesForStage(r.stage, pseudoGroup.eliminated, pseudoGroup.roles, pseudoGroup.eliminatedAuditors, mode).includes(role) &&
        raceCommandAllowed(pseudoGroup, { type: 'updateRole', role }).ok,
      canEliminate:
        isRacer &&
        !eliminated &&
        raceCommandAllowed(pseudoGroup, { type: 'eliminateRacer', role: role as RacerRole }).ok,
      ...(isAud
        ? {
            canRetryAuditor:
              !eliminated &&
              !liveBusy &&
              raceCommandAllowed(pseudoGroup, { type: 'retryAuditor', role }).ok,
            canEliminateAuditor:
              !eliminated &&
              raceCommandAllowed(pseudoGroup, { type: 'eliminateAuditor', role }).ok,
          }
        : {}),
    };
  }

  const roleError = Object.values(roleViews).some((rv) => rv?.status === 'error');
  const pillDerived = deriveRacePill({
    stage: r.stage,
    error: r.error,
    roleError,
    interrupted: r.interrupted,
    awaitingDecision: r.awaitingDecision,
    awaitingFinalize: r.awaitingFinalize,
    terminalNeedsAttention: needsAttention,
    hasFinalPlan: r.hasFinalPlan,
    delivered: r.delivered,
  });

  const workStage = isWorkStage(r.stage) ? r.stage : undefined;

  return {
    head: {
      producerEpoch: r.producerEpoch ?? 0,
      seq: r.seq ?? 0,
      revision: r.revision ?? 0,
    },
    id: r.id,
    mode,
    prompt: r.prompt,
    ...(r.hasSourcePlan ? { hasSourcePlan: true, ...(r.sourcePlanChars !== undefined ? { sourcePlanChars: r.sourcePlanChars } : {}) } : {}),
    ...(r.continuation ? { continuation: r.continuation } : {}),
    ...(r.auditWorkspaceMoved ? { auditWorkspaceMoved: true } : {}),
    ...(r.cwdGroupId ? { cwdGroupId: r.cwdGroupId } : {}),
    parentSessionId: r.parentSessionId,
    stage: r.stage,
    circuitRank: r.circuitRank ?? progress.reachedIdx,
    circuitActiveRank: r.circuitActiveRank ?? progress.activeIdx,
    fillRank: raceStageRank(r.stage),
    stageClock: {
      running: Boolean(workStage && r.stageAt != null && !r.interrupted && !r.error),
      ...(r.stageAt != null ? { startedAt: r.stageAt } : {}),
      elapsedMs: r.stageElapsedMs ?? 0,
      clockId: r.stageClockId ?? `${r.id}:${r.stage}`,
    },
    stageAt: r.stageAt,
    ...(r.stageElapsedMs !== undefined ? { stageElapsedMs: r.stageElapsedMs, stageClockId: r.stageClockId } : {}),
    interrupted: r.interrupted,
    ...(r.revertingBuilder ? { revertingBuilder: true } : {}),
    error: r.error,
    outcomeKind,
    delivered: r.delivered,
    running:
      r.stage !== 'done' &&
      r.stage !== 'config' &&
      !r.interrupted &&
      !r.error &&
      !r.awaitingDecision &&
      !r.awaitingFinalize &&
      !needsAttention,
    needsAttention,
    canResumeDirectly,
    awaitingDecision: r.awaitingDecision,
    awaitingFinalize: r.awaitingFinalize,
    preJudgeReviewing: r.preJudgeReviewing,
    ...(pseudoGroup.preJudgeMode ? { preJudgeMode: pseudoGroup.preJudgeMode } : {}),
    ...(activeDesignateStrategy ? { designateStrategy: activeDesignateStrategy } : {}),
    ...(r.designateFallbackReason ? { designateFallbackReason: r.designateFallbackReason } : {}),
    ...(r.preJudgeRecommendation
      ? {
          preJudgeRecommendation: {
            strategy: r.preJudgeRecommendation.strategy,
            summary: r.preJudgeRecommendation.summary,
            hasDetail: false,
          },
        }
      : {}),
    ...(r.adoptStrategy ? { adoptStrategy: r.adoptStrategy } : {}),
    ...(r.lastAnnotation !== undefined ? { lastAnnotation: r.lastAnnotation } : {}),
    annotationsCount: r.lastAnnotation ? 1 : 0,
    artifacts: { ...(r.artifacts ?? {}) },
    ...(r.hasContextSeed ? { hasContextSeed: true } : {}),
    ...(r.contextSeedCount !== undefined ? { contextSeedCount: r.contextSeedCount } : {}),
    finalPlanVersion: r.finalPlanVersion,
    hasFinalPlan: r.hasFinalPlan,
    ...(r.audit ? { audit: r.audit } : {}),
    ...(r.auditOverridden ? { auditOverridden: true } : {}),
    ...(r.auditRoleBindings ? { auditRoleBindings: r.auditRoleBindings } : {}),
    ...(r.eliminatedAuditors?.length ? { eliminatedAuditors: [...r.eliminatedAuditors] } : {}),
    ...(r.auditSlotFaults && Object.keys(r.auditSlotFaults).length > 0 ? { auditSlotFaults: r.auditSlotFaults } : {}),
    repairRound: r.repairRound,
    maxRepairRounds: r.maxRepairRounds,
    roles,
    sessions: { ...r.sessions },
    eliminated: r.eliminated ? [...r.eliminated] : [],
    availableRoles,
    pitRoles: racePitRolesForStage(pseudoGroup, r.stage),
    roleViews,
    availableCommands,
    banner: {
      kind: bannerKind,
      haltedAvailable,
      message: r.error,
      canResumeDirectly,
      canRevokeAdopt,
      tuneableRoles,
    },
    pill: {
      kind: pillDerived.kind,
      action: pillDerived.action,
      ...(pillDerived.shortAction ? { shortAction: pillDerived.shortAction } : {}),
      roleError,
    },
    noticeSignature: raceNoticeSignature(r),
    ...(r.stats ? { stats: r.stats } : {}),
    ...(r.modelLabels ? { modelLabels: r.modelLabels } : {}),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    ...(r.activeAt !== undefined ? { activeAt: r.activeAt } : {}),
  };
}

function toLegacyRoleView(rv: RaceRoleViewModel): RemoteRaceRoleView {
  return {
    status: rv.status,
    ...(rv.backgroundPending ? { backgroundPending: true } : {}),
    ...(rv.preparing ? { preparing: true } : {}),
    activity: rv.activity,
    finished: rv.finished,
    active: rv.active,
    ...(rv.failed ? { failed: true } : {}),
    contextHandover: rv.contextHandover,
    ...(rv.turnElapsedMs !== undefined ? { turnElapsedMs: rv.turnElapsedMs, turnClockId: rv.turnClockId } : {}),
    ...(rv.stageRoleDurationMs !== undefined ? { stageRoleDurationMs: rv.stageRoleDurationMs } : {}),
    ...(rv.pendingSteers?.length ? { pendingSteers: rv.pendingSteers } : {}),
    ...(rv.steerNative !== undefined ? { steerNative: rv.steerNative } : {}),
    ...(rv.builderChangeSummary !== undefined ? { builderChangeSummary: rv.builderChangeSummary } : {}),
    inputTokens: rv.inputTokens,
    outputTokens: rv.outputTokens,
    ...(rv.costUsd !== undefined
      ? { costUsd: rv.costUsd, ...(rv.costPartial ? { costPartial: true } : {}) }
      : {}),
  };
}

/** 将权威 `RaceViewModel`（无正文远程模式）折叠为 `RemoteRaceGroup` 兼容线格式。 */
/** 给已有 RaceViewModel 合并活目录标签，保留原角色状态与兼容字段。 */
export function applyRaceModelLabelResolver(
  race: RaceViewModel<string>,
  resolveModelLabel: (engine: string, modelId: string) => string | undefined,
): RaceViewModel<string> {
  let changed = false;
  const roleViews = { ...race.roleViews };
  for (const role of Object.keys(race.roles) as RaceRole[]) {
    const cfg = race.roles[role];
    const current = roleViews[role];
    if (!cfg?.modelId || !current) continue;
    const next = usesClaudeModelLabels(cfg.engine)
      ? current.displayModelLabel
      : (resolveModelLabel(cfg.engine, cfg.modelId) ?? current.displayModelLabel);
    if (next && next !== current.displayModelLabel) {
      changed = true;
      roleViews[role] = { ...current, displayModelLabel: next };
    }
  }
  return changed ? { ...race, roleViews } : race;
}

export function viewModelToRemoteRaceGroup(vm: RaceViewModel): RemoteRaceGroup {
  const roles: RemoteRaceGroup['roles'] = {};
  const roleViews: RemoteRaceGroup['roleViews'] = {};

  for (const role of [...RACE_ROLES, ...AUDITOR_ROLES.filter((r) => r !== 'auditor')]) {
    const cfg = vm.roles[role];
    if (cfg) {
      roles[role] = {
        engine: cfg.engine,
        modelId: cfg.modelId,
        effort: cfg.effort,
        agentPreset: cfg.agentPreset,
      };
    }
    const rv = vm.roleViews[role];
    if (rv) roleViews[role] = toLegacyRoleView(rv);
  }
  const preCfg = vm.roles.preJudge;
  if (preCfg) {
    roles.preJudge = {
      engine: preCfg.engine,
      modelId: preCfg.modelId,
      effort: preCfg.effort,
      agentPreset: preCfg.agentPreset,
    };
  }
  const preRv = vm.roleViews.preJudge;
  if (preRv) roleViews.preJudge = toLegacyRoleView(preRv);

  let remoteVm = vm;
  if (Object.hasOwn(vm, 'cwd') || Object.hasOwn(vm, 'workspace') || Object.hasOwn(vm, 'bodies')) {
    const { cwd: _cwd, workspace: _ws, bodies: _bodies, ...stripped } = vm;
    remoteVm = stripped;
  }

  return {
    id: vm.id,
    ...(vm.mode ? { mode: vm.mode } : {}),
    ...(vm.hasSourcePlan ? { hasSourcePlan: true, ...(vm.sourcePlanChars !== undefined ? { sourcePlanChars: vm.sourcePlanChars } : {}) } : {}),
    ...(vm.continuation ? { continuation: vm.continuation } : {}),
    ...(vm.auditWorkspaceMoved ? { auditWorkspaceMoved: true } : {}),
    circuitRank: vm.circuitRank,
    ...(vm.circuitActiveRank !== undefined ? { circuitActiveRank: vm.circuitActiveRank } : {}),
    prompt: vm.prompt,
    ...(vm.cwdGroupId ? { cwdGroupId: vm.cwdGroupId } : {}),
    stage: vm.stage,
    stageAt: vm.stageAt,
    ...(vm.stageElapsedMs !== undefined ? { stageElapsedMs: vm.stageElapsedMs, stageClockId: vm.stageClockId } : {}),
    interrupted: vm.interrupted,
    ...(vm.revertingBuilder ? { revertingBuilder: true } : {}),
    error: vm.error,
    repairRound: vm.repairRound,
    parentSessionId: vm.parentSessionId,
    eliminated: vm.eliminated.length > 0 ? vm.eliminated : undefined,
    roles,
    sessions: { ...vm.sessions },
    roleViews,
    artifacts: { ...vm.artifacts },
    ...(vm.hasContextSeed ? { hasContextSeed: true } : {}),
    ...(vm.contextSeedCount !== undefined ? { contextSeedCount: vm.contextSeedCount } : {}),
    ...(vm.inputRoute ? { inputRoute: vm.inputRoute } : {}),
    ...(vm.promptDerived ? { promptDerived: true } : {}),
    ...(vm.hasStagedContext ? { hasStagedContext: true } : {}),
    ...(vm.stagedTurnCount !== undefined ? { stagedTurnCount: vm.stagedTurnCount } : {}),
    ...(vm.hasLaunchSupplement ? { hasLaunchSupplement: true } : {}),
    ...(vm.hasStagedBundle ? { hasStagedBundle: true } : {}),
    finalPlanVersion: vm.finalPlanVersion,
    hasFinalPlan: vm.hasFinalPlan,
    awaitingDecision: vm.awaitingDecision,
    awaitingFinalize: vm.awaitingFinalize,
    preJudgeReviewing: vm.preJudgeReviewing,
    ...(vm.preJudgeMode ? { preJudgeMode: vm.preJudgeMode } : {}),
    ...(vm.designateStrategy ? { designateStrategy: vm.designateStrategy } : {}),
    ...(vm.designateFallbackReason ? { designateFallbackReason: vm.designateFallbackReason } : {}),
    adoptStrategy: vm.adoptStrategy,
    lastAnnotation: vm.lastAnnotation,
    audit: vm.audit,
    auditOverridden: vm.auditOverridden,
    ...(vm.modelLabels ? { modelLabels: vm.modelLabels } : {}),
    stats: vm.stats,
    preJudgeRecommendation: vm.preJudgeRecommendation
      ? { strategy: vm.preJudgeRecommendation.strategy, summary: vm.preJudgeRecommendation.summary }
      : undefined,
    maxRepairRounds: vm.maxRepairRounds,
    delivered: vm.delivered,
    outcome: vm.outcomeKind,
    createdAt: vm.createdAt,
    updatedAt: vm.updatedAt,
    activeAt: vm.activeAt,
    viewModel: remoteVm,
    producerEpoch: vm.head.producerEpoch,
    seq: vm.head.seq,
    revision: vm.head.revision,
  };
}
