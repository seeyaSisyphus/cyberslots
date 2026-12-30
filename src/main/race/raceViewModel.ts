/**
 * raceViewModel — 赛马主进程唯一权威只读投影器、缓存、主进程算价门卫与推送节流器。
 *
 * 设计纪律：
 *  - D4 feature-type-only：`src/main/race` 只 `import type` 会话端口，值能力（Claude 别名读取、
 *    awaitingBgDrain 查询等）一律经构造函数/选项注入；
 *  - 契约 376 主进程算价：`sessionUsageCost` 仅在终态（`isTerminalStage`）或真正定格打断
 *    （`interrupted === true && !liveBusy`）时计算，禁止在流式热路径重算；
 *  - `backgroundPending` 与 `memberStatus` 正交保持，失败态保持 `'stopped'`；
 *  - `RaceViewPushCoalescer` 对高频计时/统计/同步脉冲做 250ms 尾沿合并，关键阶段/决策/错误/
 *    终态跃迁零延迟立即推送。
 */

import type { RaceAuditResult, RaceEvent, RaceGroup, RaceRole } from '@shared/race';
import {
  AUDITOR_ROLES,
  RACE_RUNTIME_ROLES,
  hasAuditBody,
  isSteerableRole,
  isTerminalStage,
  isWorkStage,
  raceOutcome,
  raceRoleSupportsNativeSteer,
  roleStageAccumulatedMs,
  stageAccumulatedMs,
  type AuditorRole,
} from '@shared/race';
import type { RaceSubAuditSummary } from '@shared/raceAuditRoles';
import { usesClaudeModelLabels } from '@shared/claudeModelLabels';
import { sliceInheritedHistory, type RaceHandoverReceipt } from '@shared/raceContext';
import {
  RACE_MEMBER_BUSY_STATUSES,
  isRaceRoleBackgroundPending,
} from '@shared/raceMemberStatus';
import { raceLatestActivity, raceRoleActive, raceRoleConfigOf, raceRoleFinished } from '@shared/raceRoleState';
import { deriveRacePill } from '@shared/raceView';
import {
  buildRaceRoleViewModelFields,
  computeRaceViewStaticMeta,
  type RaceRoleViewModel,
  type RaceViewEnvelopeHead,
  type RaceViewModel,
  type RaceViewRoleConfig,
} from '@shared/raceViewModel';
import type { EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import type { SessionQueryPort } from '../app/sessionPort';

export type ClaudeAliasModelMap = Record<string, { actualId: string; label?: string }>;
export type ReadClaudeAliasesFn = () => ClaudeAliasModelMap;
export type ResolveModelLabelFn = (engine: EngineId, modelId: string) => string | undefined;

function stripAuditBodies(audit: RaceAuditResult): RaceAuditResult {
  return {
    passed: audit.passed,
    issues: audit.issues,
    ...(audit.issuesTruncated ? { issuesTruncated: true } : {}),
    ...(audit.subAudits?.length
      ? {
          subAudits: audit.subAudits.map((s) => {
            const { body: _body, ...rest } = s;
            return rest;
          }),
        }
      : {}),
  };
}

function projectAuditSummary(audit: RaceAuditResult): {
  passed: boolean;
  issues: string[];
  issuesTruncated?: boolean;
  hasBody: boolean;
  subAudits?: RaceSubAuditSummary[];
} {
  return {
    passed: audit.passed,
    issues: audit.issues,
    ...(audit.issuesTruncated ? { issuesTruncated: true } : {}),
    hasBody: hasAuditBody(audit.body),
    ...(audit.subAudits?.length
      ? {
          subAudits: audit.subAudits.map((s) => ({
            role: s.role,
            ...(s.presetId ? { presetId: s.presetId } : {}),
            ...(s.label ? { label: s.label } : {}),
            passed: s.passed,
            issues: s.issues,
            ...(s.issuesTruncated ? { issuesTruncated: true } : {}),
            hasBody: hasAuditBody(s.body),
            ...(s.fault ? { fault: s.fault } : {}),
          })),
        }
      : {}),
  };
}

function collectPendingSubAuditBodies(g: RaceGroup): Partial<Record<AuditorRole, string>> | undefined {
  if (!g.pendingSubAudits) return undefined;
  const out: Partial<Record<AuditorRole, string>> = {};
  for (const role of AUDITOR_ROLES) {
    const body = g.pendingSubAudits[role]?.body;
    if (typeof body === 'string') out[role] = body;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const ROLE_SUMMARY_CACHE_MAX = 512;
const DEFAULT_COALESCE_WINDOW_MS = 250;

const IMMEDIATE_EVENT_TYPES = new Set<string>([
  'race.stage',
  'race.role',
  'race.eliminated',
  'race.artifacts',
  'race.finalPlan',
  'race.audit',
  'race.auditSubRecorded',
  'race.auditSlotFault',
  'race.auditorEliminated',
  'race.auditorRoster',
  'race.repair',
  'race.bgDrain',
  'race.steerPending',
  'race.error',
  'race.done',
  'race.preJudgeRecommendation',
  'race.preJudgeAutoAdopted',
  'race.preJudgeUnavailable',
  'race.autoFinalized',
]);

interface RoleMessageSummaryCacheEntry {
  stampA: string;
  stampB: string;
  forkSeedCount: number | undefined;
  inputTokens?: number;
  outputTokens?: number;
  activity?: string;
}

const roleSummaryCaches = new WeakMap<
  object,
  { epoch: number; map: Map<string, RoleMessageSummaryCacheEntry> }
>();
let roleSummaryCacheEpoch = 0;

/** 清理进程内角色消息摘要 LRU（仅单测用，与 `raceProjection.clearRaceProjectionCacheForTest` 同源）。 */
export function clearRaceViewModelCacheForTest(): void {
  roleSummaryCacheEpoch += 1;
}

function cacheForSessions(sessions: Partial<SessionQueryPort>): Map<string, RoleMessageSummaryCacheEntry> {
  const existing = roleSummaryCaches.get(sessions);
  if (existing && existing.epoch === roleSummaryCacheEpoch) return existing.map;
  const fresh = new Map<string, RoleMessageSummaryCacheEntry>();
  roleSummaryCaches.set(sessions, { epoch: roleSummaryCacheEpoch, map: fresh });
  return fresh;
}

/** 读取某个赛马角色会话（已剔除继承自宿主的种子气泡）的消息视图与上下文交接回执。 */
export function raceRoleMessages(
  sessions: Partial<SessionQueryPort>,
  sessionId: string | undefined,
  knownMeta?: SessionMeta,
): { messages: UnifiedMessage[]; handover?: RaceHandoverReceipt } {
  const meta = knownMeta ?? (sessionId ? sessions.metaOf?.(sessionId) : undefined);
  return {
    messages: sessionId ? sliceInheritedHistory(sessions.getMessages?.(sessionId) ?? [], meta?.forkSeedCount) : [],
    handover: meta?.raceHandoverReceipt,
  };
}

function roleTokens(messages: readonly UnifiedMessage[]): { inputTokens?: number; outputTokens?: number } {
  let input: number | undefined;
  let output: number | undefined;
  for (const m of messages) {
    if (!m || m.kind !== 'turn_end' || !m.usage) continue;
    if (m.usage.inputTokens !== undefined) input = (input ?? 0) + m.usage.inputTokens;
    if (m.usage.outputTokens !== undefined) output = (output ?? 0) + m.usage.outputTokens;
  }
  return { inputTokens: input, outputTokens: output };
}

function readRoleMessageSummary(
  sessions: Partial<SessionQueryPort>,
  sessionId: string | undefined,
  meta: SessionMeta | undefined,
): { inputTokens?: number; outputTokens?: number; activity?: string; handover?: RaceHandoverReceipt } {
  const handover = meta?.raceHandoverReceipt;
  if (!sessionId) return { handover };
  const cache = cacheForSessions(sessions);
  const preStamp = sessions.messageStampForRemote?.(sessionId);
  if (preStamp !== undefined) {
    const hit = cache.get(sessionId);
    if (hit && (hit.stampA === preStamp || hit.stampB === preStamp) && hit.forkSeedCount === meta?.forkSeedCount) {
      cache.delete(sessionId);
      cache.set(sessionId, hit);
      return {
        inputTokens: hit.inputTokens,
        outputTokens: hit.outputTokens,
        activity: hit.activity,
        handover,
      };
    }
  }
  const { messages, handover: resolvedHandover } = raceRoleMessages(sessions, sessionId, meta);
  const tokens = roleTokens(messages);
  const activity = raceLatestActivity(messages) ?? undefined;
  if (preStamp !== undefined) {
    const postStamp = sessions.messageStampForRemote?.(sessionId) ?? preStamp;
    if (cache.has(sessionId)) cache.delete(sessionId);
    else if (cache.size >= ROLE_SUMMARY_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(sessionId, {
      stampA: preStamp,
      stampB: postStamp,
      forkSeedCount: meta?.forkSeedCount,
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      activity,
    });
  }
  return {
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    activity,
    handover: resolvedHandover,
  };
}

function claudeRaceLabels(
  roles: RaceGroup['roles'],
  readAliases?: ReadClaudeAliasesFn,
): Record<string, string> | undefined {
  if (!readAliases) return undefined;
  const hasClaude = Object.values(roles).some((c) => usesClaudeModelLabels(c?.engine));
  if (!hasClaude) return undefined;
  const labels: Record<string, string> = {};
  for (const [alias, mapping] of Object.entries(readAliases())) {
    if (mapping.label) labels[alias] = mapping.label;
  }
  return Object.keys(labels).length ? labels : undefined;
}

function projectRoleView(
  g: RaceGroup,
  role: RaceRole,
  sessions: Partial<SessionQueryPort>,
  claudeLabels: Record<string, string> | undefined,
  nowMs: number,
  isAwaitingBgDrain?: (sessionId: string) => boolean,
  includeBodies = true,
  isRoleTurnSettling?: (raceId: string, role: RaceRole, sessionId: string) => boolean,
  resolveModelLabel?: ResolveModelLabelFn,
): RaceRoleViewModel {
  const sessionId = g.sessions[role];
  const meta = sessionId ? sessions.metaOf?.(sessionId) : undefined;
  const { inputTokens, outputTokens, activity, handover } = readRoleMessageSummary(sessions, sessionId, meta);
  const liveBusy = meta?.status !== undefined && RACE_MEMBER_BUSY_STATUSES.has(meta.status);

  // 契约 376 + 性能热路径红线：仅在终态（done）或真正定格的打断（interrupted && !liveBusy）时
  // 调用主进程算价 `sessionUsageCost`；进行期或底层仍在飞的会话一律跳过。
  const cost =
    sessionId && (isTerminalStage(g.stage) || (g.interrupted === true && !liveBusy))
      ? sessions.sessionUsageCost?.(sessionId)
      : undefined;

  const backgroundPending =
    sessionId && !g.interrupted && !isTerminalStage(g.stage)
      ? Boolean(isAwaitingBgDrain?.(sessionId)) ||
        isRaceRoleBackgroundPending(
          sessionId,
          g.bgDrainSessions,
          sessions.remoteBackgroundCounts?.(sessionId),
          sessions.backgroundTasksSnapshot?.(sessionId)?.tasks,
        )
      : false;

  const preparing = Boolean(!g.interrupted && !isTerminalStage(g.stage) && g.preparingRoles?.includes(role));
  const settling = Boolean(sessionId && !g.interrupted && !isTerminalStage(g.stage) && isRoleTurnSettling?.(g.id, role, sessionId));
  const finished = raceRoleFinished(g, role, g.stage);
  const active = raceRoleActive(g, role, g.stage);
  const canTick =
    active &&
    !finished &&
    (!g.interrupted || liveBusy) &&
    meta?.status !== 'error' &&
    meta?.status !== 'closed';
  const roleStartedAt = canTick ? g.roleAt?.[role] : undefined;
  const roleClock =
    roleStartedAt != null
      ? {
          startedAt: roleStartedAt,
          ms: Math.max(0, nowMs - roleStartedAt),
          id: `${g.id}:${g.stage}:${role}:${roleStartedAt}`,
        }
      : undefined;
  const sessionTurnClock = canTick && sessionId ? sessions.turnElapsedFor?.(sessionId) : undefined;
  const turnClock = roleClock
    ? roleClock
    : sessionTurnClock
      ? { startedAt: undefined, ms: sessionTurnClock.ms, id: sessionTurnClock.id }
      : undefined;
  const settledRoleMs = roleStageAccumulatedMs(g.stats, g.stage, role);
  const stageRoleDurationMs =
    turnClock || settledRoleMs > 0 ? settledRoleMs + (turnClock?.ms ?? 0) : undefined;

  const cfg = g.roles[role];
  const displayModelLabel = (() => {
    if (!cfg?.modelId) return undefined;
    if (usesClaudeModelLabels(cfg.engine)) {
      return claudeLabels?.[cfg.modelId] ?? cfg.modelId;
    }
    const resolved = resolveModelLabel?.(cfg.engine, cfg.modelId)?.trim();
    return resolved || cfg.modelId;
  })();

  const rawPendingSteers = isSteerableRole(role) ? g.pendingSteers?.[role] : undefined;
  const pendingSteers = rawPendingSteers?.length
    ? rawPendingSteers.map((item) => {
        const elapsedMs =
          item.status === 'accepted' || item.status === 'queued_after_turn'
            ? Math.max(0, nowMs - item.createdAt)
            : item.elapsedMs;
        if (!includeBodies && item.attachments !== undefined) {
          const { attachments: _omitted, ...rest } = item;
          return { ...rest, ...(elapsedMs !== undefined ? { elapsedMs } : {}) };
        }
        return { ...item, ...(elapsedMs !== undefined ? { elapsedMs } : {}) };
      })
    : undefined;
  const steerNative = isSteerableRole(role)
    ? raceRoleSupportsNativeSteer(cfg?.engine, meta?.capabilities?.steer)
    : undefined;
  let builderChangeSummary: ReturnType<NonNullable<SessionQueryPort['sessionTouchedSummary']>>;
  if (
    role === 'builder' &&
    (g.stage === 'building' ||
      g.stage === 'repairing' ||
      g.stage === 'auditing' ||
      (g.stage === 'done' && raceOutcome(g) === 'undelivered'))
  ) {
    const builderIds: string[] = [];
    for (const id of g.builderSessions ?? []) {
      if (id && !builderIds.includes(id)) builderIds.push(id);
    }
    if (sessionId && !builderIds.includes(sessionId)) builderIds.push(sessionId);
    if (builderIds.length > 0) {
      builderChangeSummary = sessions.sessionTouchedSummary?.(builderIds, g.cwd);
    }
  }

  return buildRaceRoleViewModelFields({
    group: g,
    role,
    sessionId,
    status: meta?.status,
    backgroundPending,
    preparing,
    settling,
    activity,
    finished,
    active,
    displayModelLabel,
    inputTokens,
    outputTokens,
    costUsd: cost && cost.costUsd > 0 ? cost.costUsd : undefined,
    costPartial: cost && cost.costUsd > 0 && cost.costPartial ? true : undefined,
    contextHandover: handover,
    turnStartedAt: turnClock?.startedAt,
    turnElapsedMs: turnClock?.ms,
    turnClockId: turnClock?.id,
    stageRoleDurationMs,
    pendingSteers,
    steerNative,
    builderChangeSummary,
  });
}

export interface BuildRaceViewModelOptions {
  isAwaitingBgDrain?: (sessionId: string) => boolean;
  isRoleTurnSettling?: (raceId: string, role: RaceRole, sessionId: string) => boolean;
  readClaudeAliases?: ReadClaudeAliasesFn;
  resolveModelLabel?: ResolveModelLabelFn;
  /** 是否在 `bodies` 携带完整产物正文（桌面本机 IPC 启用；远程中继禁止下发）。 */
  includeBodies?: boolean;
  /** 本机 workspace 显示名（仅供桌面侧栏按工作区筛选）。 */
  workspace?: string;
  /** 显式信封头（由 `RaceViewModelProjector` 注入）；无投影器单调序列时回落 revision=g.revision??0。 */
  head?: RaceViewEnvelopeHead;
  now?: () => number;
}

/** 根据权威 `RaceGroup` 与实时会话端口构建完整 `RaceViewModel` 只读快照。 */
export function buildRaceViewModel(
  g: RaceGroup,
  sessions: Partial<SessionQueryPort>,
  options: BuildRaceViewModelOptions = {},
): RaceViewModel {
  const nowMs = options.now ? options.now() : Date.now();
  const includeBodies = Boolean(options.includeBodies);
  const claudeLabels = claudeRaceLabels(g.roles, options.readClaudeAliases);
  const staticMeta = computeRaceViewStaticMeta(g);

  const roles: Partial<Record<RaceRole, RaceViewRoleConfig>> = {};
  const roleViews: Partial<Record<RaceRole, RaceRoleViewModel>> = {};

  for (const role of RACE_RUNTIME_ROLES) {
    if (role === 'preJudge') continue;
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
    if (!cfg && !g.sessions[role] && (role === 'auditor2' || role === 'auditor3')) continue;
    roleViews[role] = projectRoleView(
      g,
      role,
      sessions,
      claudeLabels,
      nowMs,
      options.isAwaitingBgDrain,
      includeBodies,
      options.isRoleTurnSettling,
      options.resolveModelLabel,
    );
  }

  if (g.roles.preJudge || g.sessions.preJudge || g.preJudgeMode === 'suggest' || g.preJudgeMode === 'auto') {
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
    roleViews.preJudge = projectRoleView(
      g,
      'preJudge',
      sessions,
      claudeLabels,
      nowMs,
      options.isAwaitingBgDrain,
      includeBodies,
      options.isRoleTurnSettling,
      options.resolveModelLabel,
    );
  }

  let activeAt: number | undefined;
  for (const sid of Object.values(g.sessions)) {
    if (!sid) continue;
    const m = sessions.metaOf?.(sid);
    if (m && (activeAt === undefined || m.updatedAt > activeAt)) activeAt = m.updatedAt;
  }

  const workStage = isWorkStage(g.stage) ? g.stage : undefined;
  const stageElapsedMs = workStage
    ? stageAccumulatedMs(g.stats, workStage) +
      (g.stageAt != null && !g.interrupted ? Math.max(0, nowMs - g.stageAt) : 0)
    : 0;
  const stageClockId = workStage ? `${g.id}:${workStage}` : `${g.id}:${g.stage}`;
  const stageRunning = Boolean(workStage && g.stageAt != null && !g.interrupted && !g.error);

  const roleError = Object.values(roleViews).some((rv) => rv?.status === 'error');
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

  const head: RaceViewEnvelopeHead = options.head ?? {
    producerEpoch: 1,
    seq: 0,
    revision: g.revision ?? 0,
  };

  return {
    head,
    id: g.id,
    mode: staticMeta.mode,
    prompt: g.prompt,
    ...(staticMeta.hasSourcePlan ? { hasSourcePlan: true, ...(staticMeta.sourcePlanChars !== undefined ? { sourcePlanChars: staticMeta.sourcePlanChars } : {}) } : {}),
    ...(g.continuation ? { continuation: g.continuation } : {}),
    ...(g.auditWorkspaceMoved ? { auditWorkspaceMoved: true } : {}),
    ...(staticMeta.cwdGroupId ? { cwdGroupId: staticMeta.cwdGroupId } : {}),
    ...(includeBodies ? { cwd: g.cwd, ...(options.workspace ? { workspace: options.workspace } : {}) } : {}),
    parentSessionId: g.parentSessionId,
    stage: g.stage,
    circuitRank: staticMeta.circuitRank,
    circuitActiveRank: staticMeta.circuitActiveRank,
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
    ...(g.adopt ? { adoptStrategy: g.adopt.strategy, ...(g.adopt.comment ? { adoptComment: g.adopt.comment } : {}) } : {}),
    ...(g.annotations.length > 0 ? { lastAnnotation: g.annotations[g.annotations.length - 1] } : {}),
    annotationsCount: g.annotations.length,
    artifacts: staticMeta.artifacts,
    ...(staticMeta.hasContextSeed ? { hasContextSeed: true } : {}),
    ...(staticMeta.contextSeedCount !== undefined ? { contextSeedCount: staticMeta.contextSeedCount } : {}),
    ...(staticMeta.inputRoute ? { inputRoute: staticMeta.inputRoute } : {}),
    ...(staticMeta.promptDerived ? { promptDerived: true } : {}),
    ...(staticMeta.hasStagedContext ? { hasStagedContext: true } : {}),
    ...(staticMeta.stagedTurnCount !== undefined ? { stagedTurnCount: staticMeta.stagedTurnCount } : {}),
    ...(staticMeta.hasLaunchSupplement ? { hasLaunchSupplement: true } : {}),
    ...(staticMeta.hasStagedBundle ? { hasStagedBundle: true } : {}),
    finalPlanVersion: g.finalPlanVersion,
    hasFinalPlan: staticMeta.hasFinalPlan,
    ...(g.audit
      ? {
          audit: projectAuditSummary(g.audit),
        }
      : {}),
    ...(g.auditOverridden ? { auditOverridden: true } : {}),
    ...(staticMeta.auditRoleBindings ? { auditRoleBindings: staticMeta.auditRoleBindings } : {}),
    ...(staticMeta.eliminatedAuditors ? { eliminatedAuditors: staticMeta.eliminatedAuditors } : {}),
    ...(staticMeta.auditSlotFaults ? { auditSlotFaults: staticMeta.auditSlotFaults } : {}),
    ...(staticMeta.auditActiveCount !== undefined
      ? { auditActiveCount: staticMeta.auditActiveCount, auditSettledCount: staticMeta.auditSettledCount ?? 0 }
      : {}),
    repairRound: g.repairRound,
    maxRepairRounds: g.maxRepairRounds,
    ...(g.repairHistory
      ? {
          repairHistory: includeBodies
            ? g.repairHistory
            : g.repairHistory.map((r) => {
                const { builderReplySummary: _reply, ...rest } = r;
                return {
                  ...rest,
                  trigger: stripAuditBodies(r.trigger),
                  ...(r.outcome ? { outcome: stripAuditBodies(r.outcome) } : {}),
                };
              }),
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
            ...(typeof g.audit?.body === 'string' ? { auditBody: g.audit.body } : {}),
            ...(g.audit?.subAudits?.length ? { auditSubAudits: g.audit.subAudits } : {}),
            ...(collectPendingSubAuditBodies(g) ? { pendingSubAuditBodies: collectPendingSubAuditBodies(g) } : {}),
            ...(g.preJudgeRecommendation?.detail !== undefined ? { preJudgeDetail: g.preJudgeRecommendation.detail } : {}),
            ...(g.contextSeed !== undefined ? { contextSeed: g.contextSeed } : {}),
            ...(g.planSubject !== undefined ? { sourcePlan: g.planSubject } : {}),
            ...(g.designateComment ? { designateComment: g.designateComment } : {}),
          },
        }
      : {}),
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
    ...(activeAt !== undefined ? { activeAt } : {}),
  };
}

export interface RaceViewModelProjectorOptions {
  isAwaitingBgDrain?: (sessionId: string) => boolean;
  isRoleTurnSettling?: (raceId: string, role: RaceRole, sessionId: string) => boolean;
  readClaudeAliases?: ReadClaudeAliasesFn;
  resolveModelLabel?: ResolveModelLabelFn;
  resolveWorkspace?: (cwd: string) => string | undefined;
  initialEpoch?: number;
  now?: () => number;
}

/** 维护主进程单调 `(producerEpoch, seq)` 并向 IPC / RPC 提供一致的 `RaceViewModel` 快照。 */
export class RaceViewModelProjector {
  private epoch: number;
  private readonly seqByRace = new Map<string, number>();
  private readonly nowFn: () => number;

  constructor(
    private readonly sessions: Partial<SessionQueryPort>,
    private readonly options: RaceViewModelProjectorOptions = {},
  ) {
    this.nowFn = options.now ?? Date.now;
    this.epoch = options.initialEpoch ?? Math.max(1, this.nowFn());
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  /** 前进并分配下一个严格递增 `(producerEpoch, seq)`（每次推送/广播调用）。 */
  nextHead(raceId: string, revision = 0): RaceViewEnvelopeHead {
    const seq = (this.seqByRace.get(raceId) ?? 0) + 1;
    this.seqByRace.set(raceId, seq);
    return { producerEpoch: this.epoch, seq, revision };
  }

  /** 读取当前已发布的最新序列号（供只读 query `raceList / raceGet / race.list / race.get` 使用，不跳号）。 */
  currentHead(raceId: string, revision = 0): RaceViewEnvelopeHead {
    return {
      producerEpoch: this.epoch,
      seq: this.seqByRace.get(raceId) ?? 0,
      revision,
    };
  }

  /** 主进程重置/重启语义下推进代际并清零序列账本。 */
  bumpEpoch(): number {
    this.epoch = Math.max(this.epoch + 1, this.nowFn());
    this.seqByRace.clear();
    return this.epoch;
  }

  forget(raceId: string): void {
    this.seqByRace.delete(raceId);
  }

  /** 为推送事件构建带下一严格递增序号的 `RaceViewModel`。 */
  projectNext(g: RaceGroup, opts: { includeBodies?: boolean } = {}): RaceViewModel {
    const head = this.nextHead(g.id, g.revision ?? 0);
    return buildRaceViewModel(g, this.sessions, {
      isAwaitingBgDrain: this.options.isAwaitingBgDrain,
      isRoleTurnSettling: this.options.isRoleTurnSettling,
      readClaudeAliases: this.options.readClaudeAliases,
      resolveModelLabel: this.options.resolveModelLabel,
      workspace: opts.includeBodies ? this.options.resolveWorkspace?.(g.cwd) : undefined,
      includeBodies: opts.includeBodies,
      head,
      now: this.nowFn,
    });
  }

  /** 为只读查询构建指定或当前序号的 `RaceViewModel`（不自增 `seq`）。 */
  projectCurrent(
    g: RaceGroup,
    opts: { includeBodies?: boolean; head?: RaceViewEnvelopeHead } = {},
  ): RaceViewModel {
    const head = opts.head ?? this.currentHead(g.id, g.revision ?? 0);
    return buildRaceViewModel(g, this.sessions, {
      isAwaitingBgDrain: this.options.isAwaitingBgDrain,
      isRoleTurnSettling: this.options.isRoleTurnSettling,
      readClaudeAliases: this.options.readClaudeAliases,
      resolveModelLabel: this.options.resolveModelLabel,
      workspace: opts.includeBodies ? this.options.resolveWorkspace?.(g.cwd) : undefined,
      includeBodies: opts.includeBodies,
      head,
      now: this.nowFn,
    });
  }
}

export type RaceCoalescedEvent = RaceEvent | { type: 'race.sync' };

export interface RaceViewPushCoalescerOptions {
  windowMs?: number;
  onFlush: (raceId: string, event: RaceCoalescedEvent) => void;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}

/**
 * 赛马投影推送 250ms 尾沿合并节流器：
 *  - `race.timer / race.roleTimer / race.stats / race.preJudgeReviewing / race.sync` 进入 250ms 尾沿窗口合并；
 *  - `race.stage / race.done / race.error / race.finalPlan / race.audit / race.bgDrain` 等关键事件立即冲刷并清窗。
 */
export class RaceViewPushCoalescer {
  private readonly windowMs: number;
  private readonly timers = new Map<string, { handle: ReturnType<typeof setTimeout>; event: RaceCoalescedEvent }>();
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private disposed = false;

  constructor(private readonly options: RaceViewPushCoalescerOptions) {
    this.windowMs = options.windowMs ?? DEFAULT_COALESCE_WINDOW_MS;
    this.setTimer = options.setTimeoutFn ?? setTimeout;
    this.clearTimer = options.clearTimeoutFn ?? clearTimeout;
  }

  static isImmediateEvent(event: RaceCoalescedEvent): boolean {
    return IMMEDIATE_EVENT_TYPES.has(event.type);
  }

  schedule(raceId: string, event: RaceCoalescedEvent, immediate = false): void {
    if (this.disposed) return;
    if (immediate || RaceViewPushCoalescer.isImmediateEvent(event)) {
      this.cancel(raceId);
      this.options.onFlush(raceId, event);
      return;
    }
    const existing = this.timers.get(raceId);
    if (existing) {
      existing.event = event;
      return;
    }
    const handle = this.setTimer(() => {
      const entry = this.timers.get(raceId);
      this.timers.delete(raceId);
      if (!this.disposed && entry) {
        this.options.onFlush(raceId, entry.event);
      }
    }, this.windowMs);
    if (typeof (handle as { unref?: () => void }).unref === 'function') {
      (handle as { unref: () => void }).unref();
    }
    this.timers.set(raceId, { handle, event });
  }

  cancel(raceId: string): void {
    const existing = this.timers.get(raceId);
    if (!existing) return;
    this.clearTimer(existing.handle);
    this.timers.delete(raceId);
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.timers.values()) {
      this.clearTimer(entry.handle);
    }
    this.timers.clear();
  }
}
