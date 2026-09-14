/**
 * raceProjection — RaceGroup → 手机可渲染投影（race.list RPC 专用）。
 *
 * 只外发赛马状态与角色会话的「状态/活动/token 摘要」，不外发方案全文、
 * 角色消息历史（后续 race.messages 单独按需拉取）、权限配置等。
 */

import type { RaceGroup, RaceRole, RaceStage } from '@shared/race';
import { RACE_ROLES, raceAwaitingDecision } from '@shared/race';
import type { RemoteRaceGroup, RemoteRaceRoleView } from '@shared/remote';
import type { UnifiedMessage } from '@shared/types';

import type { SessionManager } from '../engine/SessionManager';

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
  if (g.stage === 'repairing') return role === 'builder';
  return false;
}

/** 角色当前阶段产物是否已落盘（与桌面 RacePitWall 同口径）。 */
function roleFinished(g: RaceGroup, role: RaceRole): boolean {
  // 赛后回看：只要该角色真实跑过（有会话）就按冲线显示，避免选手等
  // 阶段产物判定在 done 阶段落到 false，手机端 lane 卡误显示「等待中」。
  if (g.stage === 'done') return !!g.sessions[role];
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
      return g.preJudgeSettled === true || !!g.preJudgeRecommendation || !!g.adopt;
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

function truncate(text: string, max: number): string {
  const one = text.trim().replace(/\s+/g, ' ');
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/** 最新活动摘要：与桌面 RacePitWall.latestChipActivity 同口径（截 60 字）。 */
function latestRaceActivity(messages: readonly UnifiedMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.kind === 'tool_call') return `⚙ ${m.toolName ?? m.title}`;
    if (m.kind === 'text' && m.text.trim()) return truncate(m.text, 60);
    if (m.kind === 'thinking' && m.text.trim()) return `💭 ${truncate(m.text, 48)}`;
    if (m.kind === 'user' && m.text.trim()) return `↑ ${truncate(m.text, 48)}`;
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
    ...tokens,
  };
}

/** 手机发令时自动生成宿主上下文摘录（与桌面 RaceSetup.buildContextSeed 同口径）。 */
export function buildRaceContextSeed(messages: readonly UnifiedMessage[]): string {
  if (!messages.length) return '';
  const lines: string[] = [];
  for (const m of messages) {
    if (m.kind === 'user') lines.push(`用户: ${m.text}`);
    else if (m.kind === 'text') lines.push(`助手: ${m.text}`);
  }
  let t = lines.join('\n\n');
  if (t.length > 8000) t = `…（更早内容已截断）\n${t.slice(-8000)}`;
  return t;
}
export function toRemoteRaceGroup(g: RaceGroup, sessions: SessionManager): RemoteRaceGroup {
  const roles: RemoteRaceGroup['roles'] = {};
  const roleViews: RemoteRaceGroup['roleViews'] = {};
  for (const role of RACE_ROLES) {
    const cfg = g.roles[role];
    if (cfg) {
      roles[role] = {
        engine: cfg.engine,
        modelId: cfg.modelId || undefined,
        effort: cfg.effort || undefined,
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
      };
    }
    roleViews.preJudge = roleView(g, 'preJudge', sessions);
  }
  const art = g.artifacts ?? {};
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
    stats: g.stats,
    preJudgeRecommendation: g.preJudgeRecommendation
      ? { strategy: g.preJudgeRecommendation.strategy, summary: g.preJudgeRecommendation.summary }
      : undefined,
    maxRepairRounds: g.maxRepairRounds,
    delivered: g.delivered,
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
  };
}
