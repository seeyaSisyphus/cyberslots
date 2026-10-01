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
  /** 请求上下文长度（tokens；用于按上下文分档计费）。缺省 = 引擎未上报。 */
  contextUsed?: number;
  /** true = calls 非真实逐调用信号（按回合/工具调用估算）。 */
  estimatedCalls: boolean;
}

/**
 * 上行 token 归一：`cached > rawInput` → 端点把缓存**单列**（input 不含 cacheRead），
 * 两者相加才是总上行；已含缓存的端点 `cached ≤ input`，不触发。**幂等**。
 *
 * 这里是这条规则**在渲染层 / 移动端唯一可用的真源**：进程边界另一侧的
 * `src/main/engine/turnUsage.ts` 有同一实现（适配器出口用），但渲染层/移动端
 * 不能 import 主进程模块，`shared` 又是被四者共用的那一层。
 * 任何地方再手写一遍 `if (cached > input) …` 都是退化 —— 门禁 denylist
 * （`deny.cached-over-input-sniff`）会拦。
 */
export function normalizeInputTokens(rawInput: number | undefined, cached: number | undefined): number {
  const input = rawInput ?? 0;
  const hit = cached ?? 0;
  return hit > input ? input + hit : input;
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
  const cached = u?.cachedInputTokens ?? 0;
  const input = normalizeInputTokens(u?.inputTokens, cached);
  const explicit = u?.apiCalls;
  const calls = explicit != null ? Math.max(1, explicit) : Math.max(1, 1 + toolCallsInTurn);
  return {
    calls,
    input,
    output: u?.outputTokens ?? 0,
    cached,
    contextUsed:
      typeof u?.contextUsed === 'number' && Number.isFinite(u.contextUsed) && u.contextUsed >= 0
        ? u.contextUsed
        : undefined,
    estimatedCalls: explicit == null || u?.apiCallsEstimated === true,
  };
}

/** 单个会话的累计用量（由该会话消息文件里的 turn_end 行求和）。
 *  fork / 切引擎会把完整历史复制进新会话文件，故本和天然含切换前历史 ——
 *  全局统计必须用 `isInheritedTurnEnd` 把它剔掉（否则同一批 API 调用被计两次，
 *  见该函数注释）；会话自身的面板仍显示完整历史（用户在该分支里看到的就是这些）。 */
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
  /** 可统计的回合墙钟合计（仅 durationMs 有值的行）。 */
  durationMs: number;
  /** LLM/API 纯模型耗时合计。优先 apiDurationMs；缺失时按
   *  墙钟 − 工具耗时 − 无工具绑定的审批等待折算；老数据既无
   *  apiDuration 也无工具耗时且回合内有工具调用时，该回合两栏都
   *  不折算（避免把工具时间误算成 LLM 时间）。 */
  llmMs: number;
  /** 工具调用耗时合计。优先工具卡 durationMs；仅 apiDuration 可用时按
   *  墙钟 − LLM 反推。 */
  toolMs: number;
  /** 工具调用总次数（tool_call 消息总数）。 */
  toolCallsCount: number;
  /** 首 token 平均耗时（ms）。仅统计同时有回合起点与首个文本/思考输出的
   *  可计 token 回合；缺省 = 无样本。 */
  firstTokenAvgMs?: number;
  /** 下行 token / LLM 输出流秒（优先 outputDurationMs；旧数据退回 LLM 秒，
   *  与回合统计行同口径）。 */
  tokensPerSec?: number;
}

export const EMPTY_SESSION_USAGE: SessionUsageSummary = {
  turns: 0,
  countableTurns: 0,
  fallbackCallsTurns: 0,
  calls: 0,
  input: 0,
  output: 0,
  cached: 0,
  durationMs: 0,
  llmMs: 0,
  toolMs: 0,
  toolCallsCount: 0,
};

/** 具有统计必要字段的最小消息抽象，兼容 UnifiedMessage 与移动端 RemoteMessage。 */
export type UsageSummarizableMessage = {
  kind: string;
  turnId: number;
  durationMs?: number;
  apiDurationMs?: number;
  outputDurationMs?: number;
  createdAt: number;
  resolvedAt?: number;
  toolCallId?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    contextUsed?: number;
    apiCalls?: number;
    approx?: boolean;
    apiCallsEstimated?: boolean;
  };
};

export function summarizeMessages(
  msgs: readonly (UnifiedMessage | UsageSummarizableMessage)[],
): SessionUsageSummary {
  const s: SessionUsageSummary = { ...EMPTY_SESSION_USAGE };
  // 工具调用消息按 turnId 计数（tool.upsert 语义 = 每 toolCallId 一条消息）。
  const toolCallsByTurn = new Map<number, number>();
  /** 工具卡实测耗时（chatStore 在终态 status 到达时定格）。 */
  const toolMsByTurn = new Map<number, number>();
  /** 回合内已定格耗时的工具卡数（全部工具卡都有值时才能可靠扣减）。 */
  const toolDurationKnownByTurn = new Map<number, number>();
  /** 回合起点：取本回合最早一条用户消息（steer 补充消息不顶掉原始提问）。 */
  const promptAtByTurn = new Map<number, number>();
  /** 首个可见模型输出（文本/思考，取最早一条）。 */
  const firstOutputAtByTurn = new Map<number, number>();
  /** 无工具绑定的审批/提问等待（不重复扣工具卡已包含的等待）。 */
  const standaloneWaitByTurn = new Map<number, number>();
  for (const m of msgs) {
    if (m.kind === 'tool_call') {
      s.toolCallsCount += 1;
      toolCallsByTurn.set(m.turnId, (toolCallsByTurn.get(m.turnId) ?? 0) + 1);
      if (m.durationMs !== undefined) {
        toolMsByTurn.set(m.turnId, (toolMsByTurn.get(m.turnId) ?? 0) + Math.max(0, m.durationMs));
        toolDurationKnownByTurn.set(m.turnId, (toolDurationKnownByTurn.get(m.turnId) ?? 0) + 1);
      }
    } else if (m.kind === 'user') {
      const prev = promptAtByTurn.get(m.turnId);
      if (prev === undefined || m.createdAt < prev) promptAtByTurn.set(m.turnId, m.createdAt);
    } else if (m.kind === 'text' || m.kind === 'thinking') {
      const prev = firstOutputAtByTurn.get(m.turnId);
      if (prev === undefined || m.createdAt < prev) firstOutputAtByTurn.set(m.turnId, m.createdAt);
    } else if (m.kind === 'permission' || m.kind === 'ask_user') {
      const resAt = 'resolvedAt' in m ? (m.resolvedAt as number | undefined) : undefined;
      if (!resAt || resAt <= m.createdAt) continue;
      const tcId = 'toolCallId' in m ? (m.toolCallId as string | undefined) : undefined;
      if (m.kind === 'permission' && tcId) continue; // 已含在该工具卡耗时内
      const wait = resAt - m.createdAt;
      standaloneWaitByTurn.set(m.turnId, (standaloneWaitByTurn.get(m.turnId) ?? 0) + wait);
    }
  }

  let firstTokenSum = 0;
  let firstTokenTurns = 0;
  /** t/s 分母：新数据优先 LLM 实际输出流耗时，旧数据退回该回合 LLM 耗时。 */
  let rateMs = 0;
  for (const m of msgs) {
    if (m.kind !== 'turn_end') continue;
    s.turns += 1;
    const row = normalizeTurnUsage(m.usage, toolCallsByTurn.get(m.turnId) ?? 0);
    if (!row) continue;
    // 仅 contextUsed 快照的行（kimi ACP 无 token 亦无 apiCalls）不算有数据，
    // 但 apiCalls 明确存在（omp fallback 路径只有上下文窗口 + 调用计数、无
    // token 数据）时仍须计入请求次数——否则重启后该回合的 calls 丢失。
    const hasTokens = row.input + row.output + row.cached > 0;
    const hasExplicitCalls = m.usage?.apiCalls != null;
    if (!hasTokens && !hasExplicitCalls) continue;
    s.countableTurns += 1;
    if (row.estimatedCalls) s.fallbackCallsTurns += 1;
    s.calls += row.calls;
    if (!hasTokens) continue; // apiCalls 已计入，但 token/耗时/速率无数据可累加
    s.input += row.input;
    s.output += row.output;
    s.cached += row.cached;

    // ---- 耗时口径：优先引擎/工具卡实测，老数据只在能可靠拆分时折算 ----
    const turnId = m.turnId;
    const wallMs = m.durationMs ?? 0;
    const waitMs = standaloneWaitByTurn.get(turnId) ?? 0;
    const explicitToolMs = toolMsByTurn.get(turnId) ?? 0;
    const toolCallCount = toolCallsByTurn.get(turnId) ?? 0;
    const hasToolCalls = toolCallCount > 0;
    const allToolDurationsKnown = hasToolCalls && toolDurationKnownByTurn.get(turnId) === toolCallCount;
    let llmMs = m.apiDurationMs ?? 0;
    let toolMs = explicitToolMs;
    if (wallMs > 0) {
      s.durationMs += wallMs;
      if (llmMs > 0) {
        // apiDuration 是「墙钟 − 工具/审批区间并集」：反推的工具时间
        // 不会因并行工具被重复累计，优先于工具卡逐卡求和。
        if (hasToolCalls) toolMs = Math.max(0, wallMs - llmMs);
      } else if (!hasToolCalls || allToolDurationsKnown) {
        // 新数据有工具卡耗时可扣（工具卡耗已含工具审批等待）；
        // 纯文本/纯提问回合没有工具区间，墙钟扣独立提问等待后即 LLM。
        const subtractWait = hasToolCalls ? 0 : waitMs;
        llmMs = Math.max(0, wallMs - explicitToolMs - subtractWait);
      }
      // 有工具调用但既无 apiDuration 也无工具卡耗时（历史行）→ 无法拆分，跳过。
      // 无墙钟的行仍可计入引擎已给的单侧值（apiDuration / 工具卡耗时）。
    }
    s.llmMs += Math.max(0, llmMs);
    s.toolMs += Math.max(0, toolMs);
    const turnRateMs = m.outputDurationMs != null && m.outputDurationMs > 0 ? m.outputDurationMs : llmMs;
    if (turnRateMs > 0) rateMs += turnRateMs;

    // ---- 首 token 平均：回合起点 → 首个文本/思考块 ----
    const outputAt = firstOutputAtByTurn.get(turnId);
    const promptAt = promptAtByTurn.get(turnId);
    const startAt = promptAt ?? (wallMs > 0 ? m.createdAt - wallMs : undefined);
    if (startAt !== undefined && outputAt !== undefined && outputAt >= startAt) {
      firstTokenSum += outputAt - startAt;
      firstTokenTurns += 1;
    }
  }
  if (firstTokenTurns > 0) s.firstTokenAvgMs = firstTokenSum / firstTokenTurns;
  if (rateMs > 0 && s.output > 0) s.tokensPerSec = s.output / (rateMs / 1000);
  return s;
}

/**
 * fork / 换引擎产生的会话会把父会话的历史消息**原样复制**进自己的消息文件
 * （`SessionManager.fork` 的 `saveMessages(id, history)`、`forkToEngineInner` 的
 * `saveMessages(id, [...history, divider])`）。那些 `turn_end` 行连 `id` 一起复制，
 * 于是同一批 API 调用在两条会话里各存一份 —— **全局统计按 sessionId 去重，识别
 * 不出这个重复**（实测 2026-09-23：86 条行里 42 条是重复行，全局总量虚高 43%）。
 *
 * 用户裁决（2026-09-24）：「fork 会话，原会话的 token 消耗不计入新对话，不然会重复」。
 * 故全局统计必须把继承行剔除，只在**原始会话**里计一次。
 *
 * 判据 = 该 `turn_end` 的落盘时刻早于**本会话的创建时刻**：本会话自己产生的回合
 * 必然晚于创建；复制来的历史必然早于（原会话产生它们时本会话还不存在）。
 * 实测 300+ 会话零重叠：继承行的 createdAt 均 ≤ 创建时刻 − 1ms，自有行均 ≥ 创建
 * 时刻 + 数秒。
 *
 * 边界（如实声明）：① `sessionCreatedAt` 缺省（老数据 / 会话已删）→ 不剔除，
 * 退回旧口径；② 父会话自身若是 fork 产物，它的继承行同样被本判据剔除，故跨代
 * fork 只计一次（判据是「本会话创建」而非「父会话创建」，天然递归成立）。
 */
export function isInheritedTurnEnd(
  // 结构最小面：桌面传 `UnifiedMessage`、手机端传 `RemoteMessage`（两端的消息
  // 联合体在 `selections` 等字段上不同构），二者都满足 `kind` + `createdAt`。
  // 收窄到这里，双端共用同一实现而无需强转 —— 强转（`as unknown as`）会让
  // 「判据漂移」换个地方复发。
  m: { kind: string; createdAt: number },
  sessionCreatedAt: number | undefined,
): boolean {
  if (sessionCreatedAt === undefined || !Number.isFinite(sessionCreatedAt)) return false;
  return m.kind === 'turn_end' && m.createdAt < sessionCreatedAt;
}
