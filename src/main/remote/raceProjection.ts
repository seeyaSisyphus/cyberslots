/**
 * raceProjection — RaceGroup → 手机可渲染投影（race.list RPC 专用）。
 *
 * 只外发赛马状态与角色会话的「状态/活动/token 摘要」，不外发方案全文、
 * 角色消息历史（后续 race.messages 单独按需拉取）、权限配置等。
 */

import type { RaceGroup, RaceRole, RaceStage } from '@shared/race';
import { RACE_ROLES, preJudgeFailed, raceAwaitingDecision } from '@shared/race';
import { buildSeedItems, serializeContextSeed } from '@shared/raceSeed';
import type { RemoteRaceGroup, RemoteRaceRoleView } from '@shared/remote';
import { truncateOneLine } from '@shared/text';
import type { UnifiedMessage } from '@shared/types';

import type { SessionManager } from '../engine/SessionManager';
import { readClaudeAliasModelMap } from '../engine/claude/resolveClaude';

const STAGE_ORDER: readonly RaceStage[] = [
  'config',
  'planning',
  'rebuttal',
  'judging',
  'building',
  'auditing',
  'repairing',
  'done',
];

/** 角色在当前实际阶段是否处于工作态（与桌面 RacePitWall 同口径）。 */
function roleActive(g: RaceGroup, role: RaceRole): boolean {
  if (g.stage === 'planning' || g.stage === 'rebuttal') {
    if (role !== 'racerA' && role !== 'racerB' && role !== 'racerC') return false;
    return !g.eliminated?.includes(role);
  }
  if (g.stage === 'judging') {
    if (role === 'preJudge') {
      return !!g.preJudgeMode && g.preJudgeMode !== 'off' && !g.preJudgeSettled && !g.preJudgeRecommendation && !g.adopt;
    }
    if (role === 'judge') return !!g.adopt && !g.finalPlan;
    return false;
  }
  if (g.stage === 'building') return role === 'builder';
  if (g.stage === 'auditing') return role === 'auditor';
  // 修复回环：执行者修 + 审计员随后重审，二者都算环节相关角色（与桌面
  // RaceView 修复阶段同时呈现执行者/审计两栏同口径）。此前只认 builder，
  // 会让「修复中调整审计员」在手机端角色行被标成非活跃。
  if (g.stage === 'repairing') return role === 'builder' || role === 'auditor';
  return false;
}

/** 角色当前阶段产物是否已落盘（与桌面 RacePitWall 同口径）。 */
function roleFinished(g: RaceGroup, role: RaceRole): boolean {
  // 赛后回看：只要该角色真实跑过（有会话）就按冲线显示，避免选手等
  // 阶段产物判定在 done 阶段落到 false，手机端 lane 卡误显示「等待中」。
  if (g.stage === 'done') return !!g.sessions[role] && !(role === 'preJudge' && preJudgeFailed(g));
  const art = g.artifacts ?? {};
  switch (role) {
    case 'racerA':
      return g.stage === 'planning' ? !!art.planA : g.stage === 'rebuttal' ? !!art.rebuttalA : false;
    case 'racerB':
      return g.stage === 'planning' ? !!art.planB : g.stage === 'rebuttal' ? !!art.rebuttalB : false;
    case 'racerC':
      return g.stage === 'planning' ? !!art.planC : g.stage === 'rebuttal' ? !!art.rebuttalC : false;
    case 'judge':
      return !!g.finalPlan;
    case 'preJudge':
      // 降级收场（失败）不算冲线 —— 由 roleView.failed 承载停止态。
      return !preJudgeFailed(g) && (g.preJudgeSettled === true || !!g.preJudgeRecommendation || !!g.adopt);
    case 'builder': {
      if (g.stage === 'repairing') return false;
      return STAGE_ORDER.indexOf(g.stage) > STAGE_ORDER.indexOf('building');
    }
    case 'auditor':
      return !!g.audit;
    default:
      return false;
  }
}

/** 最新活动摘要：与桌面 RacePitWall.latestChipActivity 同口径（截 60 字）。 */
function latestRaceActivity(messages: readonly UnifiedMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.kind === 'tool_call') return `⚙ ${m.toolName ?? m.title}`;
    if (m.kind === 'text' && m.text.trim()) return truncateOneLine(m.text, 60);
    if (m.kind === 'thinking' && m.text.trim()) return `💭 ${truncateOneLine(m.text, 48)}`;
    if (m.kind === 'user' && m.text.trim()) return `↑ ${truncateOneLine(m.text, 48)}`;
  }
  return undefined;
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

function roleView(g: RaceGroup, role: RaceRole, sessions: SessionManager): RemoteRaceRoleView {
  const sessionId = g.sessions[role];
  const meta = sessions.list().find((s) => s.id === sessionId);
  const messages = sessionId ? sessions.getMessages(sessionId) : [];
  const tokens = roleTokens(messages);
  return {
    status: meta?.status,
    activity: latestRaceActivity(messages),
    finished: roleFinished(g, role),
    active: roleActive(g, role),
    failed: role === 'preJudge' && preJudgeFailed(g) ? true : undefined,
    ...tokens,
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
export function buildRaceContextSeed(messages: readonly UnifiedMessage[]): string {
  if (!messages.length) return '';
  return serializeContextSeed(buildSeedItems(messages, ''), 'zh');
}
/** 赛马角色里出现 claude 时返回「别名槽位 → 展示名」表（无映射 = undefined，
 *  客户端回落内置友好名）。惰性求值：非 claude 赛马不读盘（readClaudeAliasModelMap
 *  每次都要 stat settings.json）。 */
function claudeRaceLabels(roles: RaceGroup['roles']): Record<string, string> | undefined {
  const hasClaude = Object.values(roles).some((c) => c?.engine === 'claude');
  if (!hasClaude) return undefined;
  const labels: Record<string, string> = {};
  for (const [alias, mapping] of Object.entries(readClaudeAliasModelMap())) {
    if (mapping.label) labels[alias] = mapping.label;
  }
  return Object.keys(labels).length ? labels : undefined;
}

export function toRemoteRaceGroup(g: RaceGroup, sessions: SessionManager): RemoteRaceGroup {
  // claude 别名槽位 → 展示名：与桌面 claudeModelLabels / 手机端 SessionToolbar
  // 同源（同一个 readClaudeAliasModelMap）。角色行与产物芯片的「引擎 · 模型」位
  // 据此把 sonnet 等槽位别名显示为转接后的真实模型名 —— 少了这份投影，手机端
  // 只能显示裸别名（桌面显示真实模型名），正是本轮要消灭的跨端口径分叉。
  // 单次求值：readClaudeAliasModelMap 每次都要 stat settings.json，别读两遍。
  const claudeLabels = claudeRaceLabels(g.roles);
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
    roleViews[role] = roleView(g, role, sessions);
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
    roleViews.preJudge = roleView(g, 'preJudge', sessions);
  }
  const art = g.artifacts ?? {};
  // 角色会话最大 updatedAt → 手机端家族冒泡的唯一信号源。角色会话不进手机端
  // session.list（`isRemoteVisible` 一律滤掉），少了这条血统边，客户端算家族时间
  // 时看不见「宿主有后代在跑」，赛马活跃的宿主只能按自身旧时间排序（实测：
  // 宿主 09:48、builder 跑到 11:25，宿主却沉在第 7 位）。口径与桌面角色会话挂接
  // 宿主后的冒泡严格同源：只读真实活动时间，绝不改写任何会话的 updatedAt。
  const sessionById = new Map(sessions.list().map((s) => [s.id, s]));
  let activeAt: number | undefined;
  for (const sid of Object.values(g.sessions)) {
    if (!sid) continue;
    const m = sessionById.get(sid);
    if (m && (activeAt === undefined || m.updatedAt > activeAt)) activeAt = m.updatedAt;
  }
  return {
    id: g.id,
    prompt: g.prompt,
    stage: g.stage,
    stageAt: g.stageAt,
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
