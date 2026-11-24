/**
 * raceSnapshotSync — 双端共用的赛马快照单调顺序仲裁器与老版本投影兼容转换器。
 *
 * 纪律（R2 / D1）：只依赖 `@shared/*` 纯类型与纯函数，桌面 `raceStore` 与手机
 * `remoteStore` 共同消费同一份判据，禁止在两端各写一份游标比对与老数据兼容逻辑。
 */

import {
  RACE_ROLES,
  RACER_ROLES,
  isTerminalStage,
  isWorkStage,
  raceOutcome,
  raceResumeDirectly,
  raceTerminalNeedsAttention,
  tuneableRolesForStage,
  type RaceGroup,
  type RaceRole,
  type RacerRole,
} from './race';
import { raceAvailableCommands, raceCommandAllowed } from './raceMachine';
import { isRaceRoleLiveBusy, raceMemberStatus } from './raceMemberStatus';
import { raceNoticeSignature } from './raceNotice';
import { raceCircuitRank, racePitRolesForStage, raceStageRank } from './raceRoleState';
import { deriveRacePill } from './raceView';
import type { RaceRoleViewModel, RaceViewModel, RaceViewRoleConfig } from './raceViewModel';
import type { RemoteRaceGroup } from './remote';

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
export function fallbackRemoteGroupToViewModel(r: RemoteRaceGroup): RaceViewModel<string> {
  if (r.viewModel) return r.viewModel as RaceViewModel<string>;

  const pseudoGroup: RaceGroup = {
    id: r.id,
    prompt: r.prompt,
    cwd: '',
    roles: r.roles as unknown as RaceGroup['roles'],
    stage: r.stage,
    stageAt: r.stageAt,
    sessions: r.sessions,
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
    audit: r.audit ? { passed: r.audit.passed, issues: r.audit.issues } : undefined,
    auditOverridden: r.auditOverridden,
    delivered: r.delivered,
    outcome: r.outcome,
    eliminated: r.eliminated as RacerRole[] | undefined,
    interrupted: r.interrupted,
    error: r.error,
    repairRound: r.repairRound,
    maxRepairRounds: r.maxRepairRounds,
    preJudgeMode:
      r.preJudgeRecommendation || r.preJudgeReviewing || r.roles.preJudge || r.roleViews.preJudge
        ? 'suggest'
        : undefined,
    preJudgeRecommendation: r.preJudgeRecommendation ? { ...r.preJudgeRecommendation, detail: '' } : undefined,
    stats: r.stats,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };

  const outcomeKind = r.outcome ?? raceOutcome(pseudoGroup);
  const needsAttention = outcomeKind === 'undelivered' || (!r.outcome && raceTerminalNeedsAttention(pseudoGroup));
  const canResumeDirectly = raceResumeDirectly(pseudoGroup);
  const tuneableRoles = (isTerminalStage(r.stage) ? [] : tuneableRolesForStage(r.stage, pseudoGroup.eliminated)).filter(
    (role) => (role === 'preJudge' ? raceCommandAllowed(pseudoGroup, { type: 'updateRole', role: 'preJudge' }).ok : true),
  );
  const availableCommands = raceAvailableCommands(pseudoGroup);
  const canRevokeAdopt =
    r.stage === 'judging' && Boolean(r.adoptStrategy) && !r.hasFinalPlan && availableCommands.includes('revokeAdopt');
  const haltedAvailable = Boolean(r.interrupted && !isTerminalStage(r.stage));
  const bannerKind = r.error ? 'error' : haltedAvailable ? 'halted' : canRevokeAdopt ? 'restarted' : 'none';

  const roles: Partial<Record<RaceRole, RaceViewRoleConfig<string>>> = {};
  const roleViews: Partial<Record<RaceRole, RaceRoleViewModel>> = {};
  const allRoles: RaceRole[] = [...RACE_ROLES];
  if (r.roles.preJudge || r.sessions.preJudge || r.roleViews.preJudge || r.preJudgeReviewing) {
    allRoles.push('preJudge');
  }

  const availableRoles: RaceRole[] = [];
  for (const role of allRoles) {
    const cfg = r.roles[role];
    if (cfg) {
      roles[role] = { ...cfg, presetLocked: role === 'builder' && Boolean(r.sessions.builder) };
      availableRoles.push(role);
    } else if (role === 'preJudge' && (r.sessions.preJudge || r.roleViews.preJudge)) {
      availableRoles.push(role);
    }
    const rv = r.roleViews[role];
    if (!rv && !cfg) continue;
    const isRacer = (RACER_ROLES as readonly string[]).includes(role);
    const eliminated = isRacer && Boolean(r.eliminated?.includes(role));
    const hasSession = Boolean(r.sessions[role]);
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
    roleViews[role] = {
      role,
      memberStatus,
      ...(rv?.status !== undefined ? { status: rv.status } : {}),
      ...(backgroundPending ? { backgroundPending: true } : {}),
      ...(preparing ? { preparing: true } : {}),
      ...(rv?.activity !== undefined ? { activity: rv.activity } : {}),
      finished,
      active,
      ...(failed ? { failed: true } : {}),
      ...(eliminated ? { eliminated: true } : {}),
      hasSession,
      presetLocked: role === 'builder' && Boolean(r.sessions.builder),
      ...(cfg?.modelId ? { displayModelLabel: r.modelLabels?.[cfg.modelId] ?? cfg.modelId } : {}),
      ...(rv?.inputTokens !== undefined ? { inputTokens: rv.inputTokens } : {}),
      ...(rv?.outputTokens !== undefined ? { outputTokens: rv.outputTokens } : {}),
      ...(rv?.costUsd !== undefined ? { costUsd: rv.costUsd } : {}),
      ...(rv?.costPartial ? { costPartial: true } : {}),
      ...(rv?.contextHandover !== undefined ? { contextHandover: rv.contextHandover } : {}),
      ...(rv?.turnElapsedMs !== undefined ? { turnElapsedMs: rv.turnElapsedMs, turnClockId: rv.turnClockId } : {}),
      ...(rv?.stageRoleDurationMs !== undefined ? { stageRoleDurationMs: rv.stageRoleDurationMs } : {}),
      ...(rv?.pendingSteers?.length ? { pendingSteers: rv.pendingSteers } : {}),
      canStop:
        !isTerminalStage(r.stage) &&
        !eliminated &&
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
        tuneableRolesForStage(r.stage, pseudoGroup.eliminated).includes(role) &&
        raceCommandAllowed(pseudoGroup, { type: 'updateRole', role }).ok,
      canEliminate:
        isRacer &&
        !eliminated &&
        raceCommandAllowed(pseudoGroup, { type: 'eliminateRacer', role: role as RacerRole }).ok,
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
    prompt: r.prompt,
    parentSessionId: r.parentSessionId,
    stage: r.stage,
    circuitRank: raceCircuitRank(r.stage),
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
    finalPlanVersion: r.finalPlanVersion,
    hasFinalPlan: r.hasFinalPlan,
    ...(r.audit ? { audit: r.audit } : {}),
    ...(r.auditOverridden ? { auditOverridden: true } : {}),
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
