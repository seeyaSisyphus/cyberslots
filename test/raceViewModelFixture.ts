/**
 * 纯共享层的 `RaceViewModel` 测试夹具构造器（供桌面 / 移动端 / 跨端测试共用）。
 *
 * 依赖纪律：仅依赖 `@shared/*`，绝不引入 `src/main`（`tsconfig.web.json` 与
 * `mobile/tsconfig.json` 可直接纳入编译而不拖入主进程依赖）。
 */

import {
  RACE_ROLES,
  isTerminalStage,
  isWorkStage,
  roleStageAccumulatedMs,
  stageAccumulatedMs,
  type RaceGroup,
  type RaceRole,
  type RaceRoleConfigs,
} from '@shared/race';
import { usesClaudeModelLabels } from '@shared/claudeModelLabels';
import {
  RACE_MEMBER_BUSY_STATUSES,
  isRaceRoleBackgroundPending,
} from '@shared/raceMemberStatus';
import { raceRoleActive, raceRoleConfigOf, raceRoleFinished } from '@shared/raceRoleState';
import { deriveRacePill } from '@shared/raceView';
import {
  buildRaceRoleViewModelFields,
  computeRaceViewStaticMeta,
  type RaceRoleViewModel,
  type RaceViewEnvelopeHead,
  type RaceViewModel,
  type RaceViewRoleConfig,
} from '@shared/raceViewModel';
import type { RemoteRaceGroup } from '@shared/remote';
import type { EngineId, SessionStatus } from '@shared/types';

export interface MakeTestRaceViewModelOptions {
  /** 各角色底层会话状态覆盖（模拟主进程 SessionQueryPort.metaOf）。 */
  sessionStatuses?: Partial<Record<RaceRole, SessionStatus>>;
  /** 各角色后台挂起状态覆盖。 */
  backgroundPendingRoles?: readonly RaceRole[];
  /** 各角色最新活动摘要覆盖。 */
  activities?: Partial<Record<RaceRole, string>>;
  /** 各角色展示模型名覆盖。 */
  displayModelLabels?: Partial<Record<RaceRole, string>>;
  /** Claude 网关模型别名表（`{ sonnet: 'deepseek-v4-pro' }`）。 */
  claudeModelLabels?: Record<string, string>;
  /** 角色错误标记覆盖（缺省按 `sessionStatuses` 中是否有 `'error'` 推断）。 */
  roleError?: boolean;
  /** 是否附带桌面本机 `bodies` / `cwd` / `workspace`（默认 true；移动端测试传 false）。 */
  includeBodies?: boolean;
  workspace?: string;
  head?: RaceViewEnvelopeHead;
  now?: number;
}

const DEFAULT_ROLES: RaceRoleConfigs = {
  racerA: { engine: 'codex', modelId: 'gpt-5' },
  racerB: { engine: 'kimi', modelId: 'k3' },
  judge: { engine: 'codex', modelId: 'gpt-5' },
  builder: { engine: 'codex', modelId: 'gpt-5' },
  auditor: { engine: 'omp', modelId: 'deepseek' },
};

export type TestRaceRoleOverrides = Partial<
  Record<
    RaceRole,
    { engine: EngineId; modelId?: string; effort?: string; agentPreset?: string; presetLocked?: boolean }
  >
>;

export type TestRaceGroupOverrides = Omit<Partial<RaceGroup>, 'roles'> & {
  roles?: TestRaceRoleOverrides;
};

/** 从部分 `RaceGroup` 覆盖项构建完全自洽的 `RaceViewModel` 测试夹具。 */
export function makeTestRaceViewModel(
  groupOverrides: TestRaceGroupOverrides = {},
  vmOverrides: Partial<RaceViewModel<EngineId>> = {},
  options: MakeTestRaceViewModelOptions = {},
): RaceViewModel<EngineId> {
  const nowMs = options.now ?? Date.now();
  const includeBodies = options.includeBodies ?? true;
  const { roles: rawRoles, ...restGroupOverrides } = groupOverrides;
  const normalizedRoles = ((): RaceRoleConfigs => {
    if (!rawRoles) return DEFAULT_ROLES;
    const out: Record<string, unknown> = {};
    for (const [role, cfg] of Object.entries(rawRoles)) {
      if (cfg) {
        out[role] = {
          engine: cfg.engine,
          modelId: cfg.modelId ?? '',
          ...(cfg.effort !== undefined ? { effort: cfg.effort } : {}),
          ...(cfg.agentPreset !== undefined ? { agentPreset: cfg.agentPreset } : {}),
        };
      }
    }
    return out as unknown as RaceRoleConfigs;
  })();
  const g: RaceGroup = {
    id: 'r1',
    prompt: 'test race',
    cwd: '/repo',
    roles: normalizedRoles,
    stage: 'planning',
    sessions: {},
    annotations: [],
    finalPlanVersion: 0,
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 100,
    updatedAt: 200,
    ...restGroupOverrides,
  };

  const staticMeta = computeRaceViewStaticMeta(g);
  const roles: Partial<Record<RaceRole, RaceViewRoleConfig<EngineId>>> = {};
  const roleViews: Partial<Record<RaceRole, RaceRoleViewModel>> = {};
  const claudeLabels = options.claudeModelLabels;

  const projectRole = (role: RaceRole): RaceRoleViewModel => {
    const sid = g.sessions[role];
    const status = options.sessionStatuses?.[role];
    const liveBusy = status !== undefined && RACE_MEMBER_BUSY_STATUSES.has(status);
    const backgroundPending =
      sid && !g.interrupted && !isTerminalStage(g.stage)
        ? Boolean(options.backgroundPendingRoles?.includes(role)) ||
          isRaceRoleBackgroundPending(sid, g.bgDrainSessions)
        : false;
    const preparing = Boolean(!g.interrupted && !isTerminalStage(g.stage) && g.preparingRoles?.includes(role));
    const finished = raceRoleFinished(g, role, g.stage);
    const active = raceRoleActive(g, role, g.stage);
    const canTick =
      active &&
      !finished &&
      (!g.interrupted || liveBusy) &&
      status !== 'error' &&
      status !== 'closed';
    const roleStartedAt = canTick ? g.roleAt?.[role] : undefined;
    const settledRoleMs = isWorkStage(g.stage) ? roleStageAccumulatedMs(g.stats, g.stage, role) : 0;
    const turnElapsedMs = roleStartedAt != null ? Math.max(0, nowMs - roleStartedAt) : undefined;
    const stageRoleDurationMs =
      roleStartedAt != null || settledRoleMs > 0 ? settledRoleMs + (turnElapsedMs ?? 0) : undefined;
    const cfg = g.roles[role];
    const displayModelLabel =
      options.displayModelLabels?.[role] ??
      (cfg && usesClaudeModelLabels(cfg.engine) && cfg.modelId
        ? claudeLabels?.[cfg.modelId] ?? cfg.modelId
        : cfg?.modelId || undefined);
    const rawPendingSteers = role === 'builder' || role === 'auditor' ? g.pendingSteers?.[role] : undefined;
    const pendingSteers = rawPendingSteers?.length
      ? rawPendingSteers.map((item) => {
          const elapsedMs = item.status === 'accepted' ? Math.max(0, nowMs - item.createdAt) : item.elapsedMs;
          if (!includeBodies && item.attachments !== undefined) {
            const { attachments: _omitted, ...rest } = item;
            return { ...rest, ...(elapsedMs !== undefined ? { elapsedMs } : {}) };
          }
          return { ...item, ...(elapsedMs !== undefined ? { elapsedMs } : {}) };
        })
      : undefined;
    return buildRaceRoleViewModelFields({
      group: g,
      role,
      sessionId: sid,
      status,
      backgroundPending,
      preparing,
      activity: options.activities?.[role],
      finished,
      active,
      displayModelLabel,
      turnStartedAt: roleStartedAt,
      turnElapsedMs,
      turnClockId: roleStartedAt != null ? `${g.id}:${g.stage}:${role}:${roleStartedAt}` : undefined,
      stageRoleDurationMs,
      pendingSteers,
    });
  };

  for (const role of RACE_ROLES) {
    const cfg = g.roles[role];
    if (cfg) {
      roles[role] = {
        engine: cfg.engine,
        modelId: cfg.modelId || undefined,
        effort: cfg.effort || undefined,
        agentPreset: cfg.agentPreset || undefined,
        ...(role === 'builder' && g.sessions.builder ? { presetLocked: true } : {}),
      };
    }
    roleViews[role] = projectRole(role);
  }

  if (g.roles.preJudge || g.sessions.preJudge || (g.preJudgeMode && g.preJudgeMode !== 'off')) {
    const cfg =
      g.preJudgeMode && g.preJudgeMode !== 'off' && g.preJudgeMode !== 'designate'
        ? raceRoleConfigOf(g.roles, 'preJudge')
        : g.roles.preJudge;
    if (cfg) {
      roles.preJudge = {
        engine: cfg.engine,
        modelId: cfg.modelId || undefined,
        effort: cfg.effort || undefined,
        agentPreset: cfg.agentPreset || undefined,
      };
    }
    roleViews.preJudge = projectRole('preJudge');
  }

  const workStage = isWorkStage(g.stage) ? g.stage : undefined;
  const stageElapsedMs = workStage
    ? stageAccumulatedMs(g.stats, workStage) +
      (g.stageAt != null && !g.interrupted ? Math.max(0, nowMs - g.stageAt) : 0)
    : 0;
  const stageClockId = workStage ? `${g.id}:${workStage}` : `${g.id}:${g.stage}`;
  const stageRunning = Boolean(workStage && g.stageAt != null && !g.interrupted && !g.error);

  const roleError = options.roleError ?? Object.values(roleViews).some((rv) => rv?.status === 'error');
  const pillDerived = deriveRacePill({
    stage: g.stage,
    error: g.error,
    roleError,
    interrupted: g.interrupted,
    awaitingDecision: staticMeta.awaitingDecision,
    awaitingFinalize: staticMeta.awaitingFinalize,
    terminalNeedsAttention: staticMeta.needsAttention,
    hasFinalPlan: staticMeta.hasFinalPlan,
    delivered: g.delivered,
  });

  const running =
    g.stage !== 'done' &&
    g.stage !== 'config' &&
    !g.interrupted &&
    !g.error &&
    !staticMeta.awaitingDecision &&
    !staticMeta.awaitingFinalize &&
    !staticMeta.needsAttention;

  return {
    head: options.head ?? { producerEpoch: 1, seq: 1, revision: g.revision ?? 0 },
    id: g.id,
    prompt: g.prompt,
    ...(staticMeta.cwdGroupId ? { cwdGroupId: staticMeta.cwdGroupId } : {}),
    ...(includeBodies ? { cwd: g.cwd, ...(options.workspace ? { workspace: options.workspace } : {}) } : {}),
    parentSessionId: g.parentSessionId,
    stage: g.stage,
    circuitRank: staticMeta.circuitRank,
    fillRank: staticMeta.fillRank,
    stageClock: {
      running: stageRunning,
      ...(g.stageAt != null ? { startedAt: g.stageAt } : {}),
      elapsedMs: stageElapsedMs,
      clockId: stageClockId,
    },
    stageAt: g.stageAt,
    ...(workStage ? { stageElapsedMs, stageClockId } : {}),
    interrupted: g.interrupted,
    ...(g.revertingBuilder ? { revertingBuilder: true } : {}),
    error: g.error,
    outcomeKind: staticMeta.outcomeKind,
    delivered: g.delivered,
    running,
    needsAttention: staticMeta.needsAttention,
    canResumeDirectly: staticMeta.canResumeDirectly,
    awaitingDecision: staticMeta.awaitingDecision,
    awaitingFinalize: staticMeta.awaitingFinalize,
    preJudgeReviewing: staticMeta.preJudgeReviewing,
    ...(g.preJudgeMode ? { preJudgeMode: g.preJudgeMode } : {}),
    ...(staticMeta.designateStrategy ? { designateStrategy: staticMeta.designateStrategy } : {}),
    ...(staticMeta.designateFallbackReason ? { designateFallbackReason: staticMeta.designateFallbackReason } : {}),
    ...(g.preJudgeRecommendation
      ? {
          preJudgeRecommendation: {
            strategy: g.preJudgeRecommendation.strategy,
            summary: g.preJudgeRecommendation.summary,
            hasDetail: Boolean(g.preJudgeRecommendation.detail?.trim()),
          },
        }
      : {}),
    ...(g.adopt
      ? {
          adoptStrategy: g.adopt.strategy,
          ...(g.adopt.comment ? { adoptComment: g.adopt.comment } : {}),
        }
      : {}),
    ...(g.annotations.length > 0 ? { lastAnnotation: g.annotations[g.annotations.length - 1] } : {}),
    annotationsCount: g.annotations.length,
    artifacts: staticMeta.artifacts,
    ...(staticMeta.hasContextSeed ? { hasContextSeed: true } : {}),
    ...(staticMeta.contextSeedCount !== undefined ? { contextSeedCount: staticMeta.contextSeedCount } : {}),
    finalPlanVersion: g.finalPlanVersion,
    hasFinalPlan: staticMeta.hasFinalPlan,
    ...(g.audit
      ? {
          audit: {
            passed: g.audit.passed,
            issues: g.audit.issues,
            hasBody: Boolean(g.audit.body?.trim()),
          },
        }
      : {}),
    ...(g.auditOverridden ? { auditOverridden: true } : {}),
    repairRound: g.repairRound,
    maxRepairRounds: g.maxRepairRounds,
    ...(g.repairHistory
      ? {
          repairHistory: includeBodies
            ? g.repairHistory
            : g.repairHistory.map((r) => ({
                ...r,
                trigger: { passed: r.trigger.passed, issues: r.trigger.issues },
                ...(r.outcome
                  ? { outcome: { passed: r.outcome.passed, issues: r.outcome.issues } }
                  : {}),
              })),
        }
      : {}),
    ...(staticMeta.repairReviewRound !== undefined ? { repairReviewRound: staticMeta.repairReviewRound } : {}),
    roles,
    sessions: { ...g.sessions },
    eliminated: g.eliminated ? [...g.eliminated] : [],
    availableRoles: staticMeta.availableRoles,
    pitRoles: staticMeta.pitRoles,
    roleViews,
    availableCommands: staticMeta.availableCommands,
    banner: staticMeta.banner,
    pill: {
      kind: pillDerived.kind,
      action: pillDerived.action,
      ...(pillDerived.shortAction ? { shortAction: pillDerived.shortAction } : {}),
      roleError,
    },
    noticeSignature: staticMeta.noticeSignature,
    ...(g.stats ? { stats: g.stats } : {}),
    ...(claudeLabels ? { modelLabels: claudeLabels } : {}),
    ...(includeBodies
      ? {
          bodies: {
            ...(g.artifacts ? { artifacts: { ...g.artifacts } } : {}),
            ...(g.finalPlan !== undefined ? { finalPlan: g.finalPlan } : {}),
            ...(g.annotations.length > 0 ? { annotations: [...g.annotations] } : {}),
            ...(g.audit?.body !== undefined ? { auditBody: g.audit.body } : {}),
            ...(g.preJudgeRecommendation?.detail !== undefined
              ? { preJudgeDetail: g.preJudgeRecommendation.detail }
              : {}),
            ...(g.designateComment !== undefined ? { designateComment: g.designateComment } : {}),
            ...(g.contextSeed !== undefined ? { contextSeed: g.contextSeed } : {}),
          },
        }
      : {}),
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
    ...vmOverrides,
  };
}

/** 将 `RaceViewModel` 包装为带权威 `viewModel` 的 `RemoteRaceGroup` wire 投影（供单测 RPC mock 使用）。 */
export function toTestRemoteRaceGroup(vm: RaceViewModel<string>): RemoteRaceGroup {
  return {
    id: vm.id,
    prompt: vm.prompt,
    stage: vm.stage,
    stageAt: vm.stageAt,
    ...(vm.stageElapsedMs !== undefined ? { stageElapsedMs: vm.stageElapsedMs, stageClockId: vm.stageClockId } : {}),
    interrupted: vm.interrupted,
    ...(vm.revertingBuilder ? { revertingBuilder: true } : {}),
    error: vm.error,
    repairRound: vm.repairRound,
    parentSessionId: vm.parentSessionId,
    ...(vm.cwdGroupId ? { cwdGroupId: vm.cwdGroupId } : {}),
    eliminated: vm.eliminated.length > 0 ? vm.eliminated : undefined,
    roles: vm.roles as RemoteRaceGroup['roles'],
    sessions: { ...vm.sessions },
    roleViews: vm.roleViews as RemoteRaceGroup['roleViews'],
    artifacts: { ...vm.artifacts },
    finalPlanVersion: vm.finalPlanVersion,
    hasFinalPlan: vm.hasFinalPlan,
    awaitingDecision: vm.awaitingDecision,
    awaitingFinalize: vm.awaitingFinalize,
    preJudgeReviewing: vm.preJudgeReviewing,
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
    producerEpoch: vm.head.producerEpoch,
    seq: vm.head.seq,
    revision: vm.head.revision,
    viewModel: vm as RemoteRaceGroup['viewModel'],
  };
}
