/**
 * usageSummary — 单回合 / 单会话 token 用量归一与累计（纯函数，可单测）。
 *
 * 口径 SSOT：全局用量统计（SessionManager.usageRows）与会话顶栏累计
 * （渲染层 SessionUsageChip）共用此处归一逻辑，禁止各自另写：
 * - approx 行（字符估算，kimi ACP 降级 / claude 兜底）→ null 不入统计；
 *   无 usage 的行与旧口径一致保留为 0 值行（calls 按 1 + 工具调用数）；
 * - 部分引擎（omp/antigravity）透传 API 原始值：inputTokens 不含缓存、
 *   cachedInputTokens 单列；cached > rawInput 判定后归一成 codex 语义
 *   （input 含缓存、cached 为其子集）；
 * - calls：引擎无逐调用信号（omp/antigravity/老数据）按
 *   1 + 回合内工具调用数估算并标 estimated；omp 适配器写的工具循环
 *   估算（apiCallsEstimated）与引擎真实逐调用信号按原值计入。
 */

import type { UnifiedMessage, UsageInfo } from './types';

export interface TurnUsageNumbers {
  /** API 调用次数（无逐调用信号时按 1 + 回合内工具调用数估算）。 */
  calls: number;
  /** 上行 token 总量（含缓存命中子集，归一后语义）。 */
  input: number;
  output: number;
  /** 命中 provider 缓存的上行子集。 */
  cached: number;
  /** true = calls 非真实逐调用信号（按回合/工具调用估算）。 */
  estimatedCalls: boolean;
}

/** 单回合 usage 归一；仅 approx 行（字符估算）返回 null 不入统计。
 *  toolCallsInTurn = 该回合工具调用消息数：仅当引擎无逐调用信号
 *  （apiCalls 缺省）时用于估算 calls = 1 + 工具调用数（存量行读时回填，
 *  与 omp 适配器运行时的估算同口径）。 */
export function normalizeTurnUsage(
  u: UsageInfo | undefined,
  toolCallsInTurn = 0,
): TurnUsageNumbers | null {
  if (u?.approx) return null;
  const rawInput = u?.inputTokens ?? 0;
  const cached = u?.cachedInputTokens ?? 0;
  const input = cached > rawInput ? rawInput + cached : rawInput;
  const explicit = u?.apiCalls;
  const calls = explicit != null ? Math.max(1, explicit) : Math.max(1, 1 + toolCallsInTurn);
  return {
    calls,
    input,
    output: u?.outputTokens ?? 0,
    cached,
    estimatedCalls: explicit == null || u?.apiCallsEstimated === true,
  };
}

/** 单个会话的累计用量（由该会话消息文件里的 turn_end 行求和）。
 *  fork / 切引擎会把完整历史复制进新会话文件，故本和天然含切换前历史。 */
export interface SessionUsageSummary {
  /** 全部已结束回合数（含无 token 数据的回合）。 */
  turns: number;
  /** 有真实 token 数据（input+output+cached > 0）的回合数。 */
  countableTurns: number;
  /** 无逐调用信号、按 1 + 工具调用数估算计入 calls 的回合数（omp/antigravity/老数据）。 */
  fallbackCallsTurns: number;
  /** API 请求次数合计（countable 行）。 */
  calls: number;
  /** 上行 token 总量（含缓存命中子集）。 */
  input: number;
  output: number;
  cached: number;
}

export const EMPTY_SESSION_USAGE: SessionUsageSummary = {
  turns: 0,
  countableTurns: 0,
  fallbackCallsTurns: 0,
  calls: 0,
  input: 0,
  output: 0,
  cached: 0,
};

export function summarizeMessages(msgs: readonly UnifiedMessage[]): SessionUsageSummary {
  const s: SessionUsageSummary = { ...EMPTY_SESSION_USAGE };
  // 工具调用消息按 turnId 计数（tool.upsert 语义 = 每 toolCallId 一条消息）。
  const toolCallsByTurn = new Map<number, number>();
  for (const m of msgs) {
    if (m.kind !== 'tool_call') continue;
    toolCallsByTurn.set(m.turnId, (toolCallsByTurn.get(m.turnId) ?? 0) + 1);
  }
  for (const m of msgs) {
    if (m.kind !== 'turn_end') continue;
    s.turns += 1;
    const row = normalizeTurnUsage(m.usage, toolCallsByTurn.get(m.turnId) ?? 0);
    if (!row) continue;
    // 仅 contextUsed 快照的行（kimi ACP）不算有 token 数据，但仍计入 turns。
    if (row.input + row.output + row.cached === 0) continue;
    s.countableTurns += 1;
    if (row.estimatedCalls) s.fallbackCallsTurns += 1;
    s.calls += row.calls;
    s.input += row.input;
    s.output += row.output;
    s.cached += row.cached;
  }
  return s;
}
