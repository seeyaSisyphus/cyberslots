/**
 * raceProjection — RaceGroup → 手机可渲染投影（race.list RPC 专用）。
 *
 * 只外发赛马状态与角色会话的「状态/活动/token 摘要」，不外发方案全文、
 * 角色消息历史（后续 race.messages 单独按需拉取）、权限配置等。
 */

import type { RaceGroup, RaceRole } from '@shared/race';
import { RACE_ROLES, isTerminalStage, isWorkStage, preJudgeFailed, raceAwaitingDecision, roleStageAccumulatedMs, stageAccumulatedMs } from '@shared/race';
import { RACE_MEMBER_BUSY_STATUSES, isRaceRoleBackgroundPending } from '@shared/raceMemberStatus';
import { raceLatestActivity, raceRoleActive, raceRoleFinished } from '@shared/raceRoleState';
import { buildSeedItems, serializeContextSeed } from '@shared/raceSeed';
import { sliceInheritedHistory, type RaceHandoverReceipt } from '@shared/raceContext';
import type { RemoteRaceGroup, RemoteRaceRoleView } from '@shared/remote';
import { usesClaudeModelLabels } from '@shared/claudeModelLabels';
import type { SessionMeta, UnifiedMessage } from '@shared/types';

import type { SessionManager } from '../engine/SessionManager';
import { readClaudeAliasModelMap } from '../engine/claude/resolveClaude';

const ROLE_SUMMARY_CACHE_MAX = 512;

interface RoleMessageSummaryCacheEntry {
  stampA: string;
  stampB: string;
  forkSeedCount: number | undefined;
  inputTokens?: number;
  outputTokens?: number;
  activity?: string;
}

const roleSummaryCaches = new WeakMap<SessionManager, { epoch: number; map: Map<string, RoleMessageSummaryCacheEntry> }>();
let roleSummaryCacheEpoch = 0;

export function clearRaceProjectionCacheForTest(): void {
  roleSummaryCacheEpoch += 1;
}

function cacheForManager(sessions: SessionManager): Map<string, RoleMessageSummaryCacheEntry> {
  const existing = roleSummaryCaches.get(sessions);
  if (existing && existing.epoch === roleSummaryCacheEpoch) return existing.map;
  const fresh = new Map<string, RoleMessageSummaryCacheEntry>();
  roleSummaryCaches.set(sessions, { epoch: roleSummaryCacheEpoch, map: fresh });
  return fresh;
}

function readRoleMessageSummary(
  sessions: SessionManager,
  sessionId: string | undefined,
  meta: SessionMeta | undefined,
): { inputTokens?: number; outputTokens?: number; activity?: string; handover?: RaceHandoverReceipt } {
  const handover = meta?.raceHandoverReceipt;
  if (!sessionId) return { handover };
  const cache = cacheForManager(sessions);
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

function roleView(
  g: RaceGroup,
  role: RaceRole,
  sessions: SessionManager,
  isAwaitingBgDrain?: (sessionId: string) => boolean,
): RemoteRaceRoleView {
  const sessionId = g.sessions[role];
  const meta = sessionId ? sessions.metaOf(sessionId) : undefined;
  const { inputTokens, outputTokens, activity, handover } = readRoleMessageSummary(sessions, sessionId, meta);
  const liveBusy = meta?.status !== undefined && RACE_MEMBER_BUSY_STATUSES.has(meta.status);
  // 角色卡 token 行尾的预估费用：**必须走主进程算价**（费率表恒不外发，
  // 契约 376），且与「本对话累计用量」/宿主赛马归并同一出口 `sessionUsageCost`
  //（同一份 usageRowCache + 台账兜底 + 缓存/错峰折扣）。只投影 >0 的金额：
  // 未匹配费率的角色模型 costUsd=0，展示 ¥0 会被读成「免费」而非「价目未知」。
  //
  // **只在收场后且非 liveBusy 时取数**（done / 真定格的 interrupted）：
  // 若 interrupted=true 而底层会话仍在飞（liveBusy=true），跳过费用计算以免
  // 在热轮询路径里随每次流式 delta 重算 + 落盘 usageRowCache。
  const cost =
    sessionId && (isTerminalStage(g.stage) || (g.interrupted === true && !liveBusy))
      ? sessions.sessionUsageCost(sessionId)
      : undefined;
  const backgroundPending =
    sessionId && !g.interrupted && !isTerminalStage(g.stage)
      ? (isAwaitingBgDrain?.(sessionId) ?? false) ||
        isRaceRoleBackgroundPending(
          sessionId,
          g.bgDrainSessions,
          sessions.remoteBackgroundCounts?.(sessionId),
          sessions.backgroundTasksSnapshot?.(sessionId)?.tasks,
        )
      : false;
  const preparing = Boolean(!g.interrupted && !isTerminalStage(g.stage) && g.preparingRoles?.includes(role));
  const finished = raceRoleFinished(g, role, g.stage);
  const active = raceRoleActive(g, role, g.stage);
  // 角色级在飞时长真源优先取 RaceStatsTracker 的 roleAt（覆盖整轮 runTurn：含冷启动、
  // turn.ended(backgroundPending=true) 后台挂起等 drain、接续子回合与防抖收口窗，
  // 不会因前台子回合落 idle 清空 TurnClock 而丢表或归零）；未开 roleAt 窗（如单测直调）回落 TurnClock。
  // 若 interrupted=true 但底层会话仍真实在飞（liveBusy=true），同样允许继续计时走针。
  const canTick = active && !finished && (!g.interrupted || liveBusy) && meta?.status !== 'error' && meta?.status !== 'closed';
  const roleStartedAt = canTick ? g.roleAt?.[role] : undefined;
  const roleClock =
    roleStartedAt != null
      ? { ms: Math.max(0, Date.now() - roleStartedAt), id: `${g.id}:${g.stage}:${role}:${roleStartedAt}` }
      : undefined;
  const sessionTurnClock = canTick && sessionId ? sessions.turnElapsedFor?.(sessionId) : undefined;
  const turnClock = roleClock ?? sessionTurnClock;
  const settledRoleMs = roleStageAccumulatedMs(g.stats, g.stage, role);
  const stageRoleDurationMs =
    turnClock || settledRoleMs > 0 ? settledRoleMs + (turnClock?.ms ?? 0) : undefined;
  return {
    status: meta?.status,
    ...(backgroundPending ? { backgroundPending: true } : {}),
    ...(preparing ? { preparing: true } : {}),
    // 态势判据一律走 @shared/raceRoleState（与桌面 RacePitWall/RaceStatusPill
    // 同源）：done 恒冲线、在飞工具补「…」都只在那里定义一次。
    activity,
    finished,
    active,
    failed: role === 'preJudge' && preJudgeFailed(g) ? true : undefined,
    contextHandover: handover,
    ...(turnClock ? { turnElapsedMs: turnClock.ms, turnClockId: turnClock.id } : {}),
    ...(stageRoleDurationMs !== undefined ? { stageRoleDurationMs } : {}),
    inputTokens,
    outputTokens,
    ...(cost && cost.costUsd > 0 ? { costUsd: cost.costUsd, ...(cost.costPartial ? { costPartial: true } : {}) } : {}),
  };
}

/**
 * 服务端兜底摘录（**仅**老客户端不传 contextSeed 时使用）。
 *
 * 新客户端（桌面发令面板 / 手机 RaceFireSheet）一律自己生成：摘录内容用户
 * 可见可编辑，见 `@shared/raceSeed`。此处按同一口径兜底 —— 只取用户原话
 * （助手正文不进：它是宿主 agent 的方案，会锚定选手），按条目序列化并带
 * 长度上限，不再做旧的「尾部 8000 字截断」（那会把早期的用户约束切掉、
 * 只留最近的助手论述，正好取反）。
 *
 * 如实标注两处刻意的不一致：标题恒 zh（引擎侧提示词同为 zh 口径）、
 * 不做「与任务书重复」分类（此处没有任务书可比，重复条目被多带而非漏带）。
 */
export function raceRoleMessages(sessions: SessionManager, sessionId: string | undefined, knownMeta?: SessionMeta): { messages: UnifiedMessage[]; handover?: import('@shared/raceContext').RaceHandoverReceipt } {
  const meta = knownMeta ?? (sessionId ? sessions.metaOf(sessionId) : undefined);
  return { messages: sessionId ? sliceInheritedHistory(sessions.getMessages(sessionId), meta?.forkSeedCount) : [], handover: meta?.raceHandoverReceipt };
}

export function buildRaceContextSeed(messages: readonly UnifiedMessage[]): string {
  if (!messages.length) return '';
  return serializeContextSeed(buildSeedItems(messages, ''), 'zh');
}
/** 赛马角色里出现 claude 时返回「别名槽位 → 展示名」表（无映射 = undefined，
 *  客户端回落内置友好名）。惰性求值：非 claude 赛马不读盘（readClaudeAliasModelMap
 *  每次都要 stat settings.json）。 */
function claudeRaceLabels(
  roles: RaceGroup['roles'],
  readAliases: () => ReturnType<typeof readClaudeAliasModelMap> = readClaudeAliasModelMap,
): Record<string, string> | undefined {
  const hasClaude = Object.values(roles).some((c) => usesClaudeModelLabels(c?.engine));
  if (!hasClaude) return undefined;
  const labels: Record<string, string> = {};
  for (const [alias, mapping] of Object.entries(readAliases())) {
    if (mapping.label) labels[alias] = mapping.label;
  }
  return Object.keys(labels).length ? labels : undefined;
}

export function toRemoteRaceGroup(
  g: RaceGroup,
  sessions: SessionManager,
  isAwaitingBgDrain?: (sessionId: string) => boolean,
  readAliases?: () => ReturnType<typeof readClaudeAliasModelMap>,
): RemoteRaceGroup {
  // claude 别名槽位 → 展示名：与桌面 claudeModelLabels / 手机端 SessionToolbar
  // 同源（同一个 readClaudeAliasModelMap）。角色行与产物芯片的「引擎 · 模型」位
  // 据此把 sonnet 等槽位别名显示为转接后的真实模型名 —— 少了这份投影，手机端
  // 只能显示裸别名（桌面显示真实模型名），正是本轮要消灭的跨端口径分叉。
  // 单次求值：readClaudeAliasModelMap 每次都要 stat settings.json，别读两遍。
  const claudeLabels = claudeRaceLabels(g.roles, readAliases);
  const roles: RemoteRaceGroup['roles'] = {};
  const roleViews: RemoteRaceGroup['roleViews'] = {};
  for (const role of RACE_ROLES) {
    const cfg = g.roles[role];
    if (cfg) {
      roles[role] = {
        engine: cfg.engine,
        modelId: cfg.modelId || undefined,
        effort: cfg.effort || undefined,
        // dsh agent preset（仅 builder 有值）。投影漏登记会让手机端看不到
        // 已发令赛马的实际模式（RemoteRaceRoleConfig 已声明该字段）。
        agentPreset: cfg.agentPreset || undefined,
      };
    }
    roleViews[role] = roleView(g, role, sessions, isAwaitingBgDrain);
  }
  // preJudge 不在 RACE_ROLES 配置遍历里，但手机端 AI 初审卡片/直播 lane
  // 需要它的配置与实时视图（activity = 正在输出的一行）。
  if (g.roles.preJudge || g.sessions.preJudge || (g.preJudgeMode && g.preJudgeMode !== 'off')) {
    const cfg = g.roles.preJudge;
    if (cfg) {
      roles.preJudge = {
        engine: cfg.engine,
        modelId: cfg.modelId || undefined,
        effort: cfg.effort || undefined,
        // preJudge 是只读角色，主进程 resolveRoleMode 恒归一到 standard
        //（cfg 里通常无值，此处仍如实投影以防未来放开）。
        agentPreset: cfg.agentPreset || undefined,
      };
    }
    roleViews.preJudge = roleView(g, 'preJudge', sessions, isAwaitingBgDrain);
  }
  const art = g.artifacts ?? {};
  // 角色会话最大 updatedAt → 手机端家族冒泡的唯一信号源。角色会话不进手机端
  // session.list（`isRemoteVisible` 一律滤掉），少了这条血统边，客户端算家族时间
  // 时看不见「宿主有后代在跑」，赛马活跃的宿主只能按自身旧时间排序（实测：
  // 宿主 09:48、builder 跑到 11:25，宿主却沉在第 7 位）。口径与桌面角色会话挂接
  // 宿主后的冒泡严格同源：只读真实活动时间，绝不改写任何会话的 updatedAt。
  let activeAt: number | undefined;
  for (const sid of Object.values(g.sessions)) {
    if (!sid) continue;
    const m = sessions.metaOf(sid);
    if (m && (activeAt === undefined || m.updatedAt > activeAt)) activeAt = m.updatedAt;
  }
  const workStage = isWorkStage(g.stage) ? g.stage : undefined;
  const stageElapsedMs = workStage
    ? stageAccumulatedMs(g.stats, workStage) +
      (g.stageAt != null && !g.interrupted ? Math.max(0, Date.now() - g.stageAt) : 0)
    : undefined;
  const stageClockId = workStage ? `${g.id}:${workStage}` : undefined;
  return {
    id: g.id,
    prompt: g.prompt,
    stage: g.stage,
    stageAt: g.stageAt,
    ...(stageElapsedMs !== undefined ? { stageElapsedMs, stageClockId } : {}),
    interrupted: g.interrupted,
    error: g.error,
    repairRound: g.repairRound,
    parentSessionId: g.parentSessionId,
    eliminated: g.eliminated,
    roles,
    sessions: { ...g.sessions },
    roleViews,
    artifacts: {
      planA: !!art.planA,
      planB: !!art.planB,
      planC: !!art.planC,
      rebuttalA: !!art.rebuttalA,
      rebuttalB: !!art.rebuttalB,
      rebuttalC: !!art.rebuttalC,
    },
    finalPlanVersion: g.finalPlanVersion,
    hasFinalPlan: !!g.finalPlan,
    awaitingDecision: raceAwaitingDecision(g),
    awaitingFinalize: g.stage === 'judging' && !!g.finalPlan && !g.delivered,
    preJudgeReviewing:
      !!g.preJudgeMode && g.preJudgeMode !== 'off' && !g.preJudgeSettled && !g.preJudgeRecommendation && !g.adopt,
    adoptStrategy: g.adopt?.strategy,
    lastAnnotation: g.annotations.length ? g.annotations[g.annotations.length - 1] : undefined,
    audit: g.audit ? { passed: g.audit.passed, issues: g.audit.issues, hasBody: !!g.audit.body?.trim() } : undefined,
    auditOverridden: g.auditOverridden || undefined,
    ...(claudeLabels ? { modelLabels: claudeLabels } : {}),
    stats: g.stats,
    preJudgeRecommendation: g.preJudgeRecommendation
      ? { strategy: g.preJudgeRecommendation.strategy, summary: g.preJudgeRecommendation.summary }
      : undefined,
    maxRepairRounds: g.maxRepairRounds,
    delivered: g.delivered,
    // 终局性质：手机端判「需要处理 / 已终结」的唯一真源。必须下发 —— 只给
    // delivered 的话，手机端无法区分「用户中止」与「修复预算耗尽未交付」，
    // 只能靠 repairRound>=max 之类拼凑（末轮取消窗口会误判）。
    outcome: g.outcome,
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
    activeAt,
  };
}
