/**
 * usageSummary — 单回合 / 单会话 token 用量归一与累计（纯函数，可单测）。
 *
 * 口径 SSOT：全局用量统计（SessionManager.usageRows）与会话顶栏累计
 * （渲染层 SessionUsageChip）共用此处归一逻辑，禁止各自另写：
 * - approx 行（字符估算，kimi ACP 降级 / claude 兜底）→ null 不入统计；
 *   无 usage 的行与旧口径一致保留为 0 值行（calls 按 1 + 工具调用数）；
 * - 部分引擎（omp）透传 API 原始值：inputTokens 不含缓存、
 *   cachedInputTokens 单列；cached > rawInput 判定后归一成 codex 语义
 *   （input 含缓存、cached 为其子集）；
 * - calls：引擎无逐调用信号（omp/老数据）按
 *   1 + 回合内工具调用数估算并标 estimated；omp 适配器写的工具循环
 *   估算（apiCallsEstimated）与引擎真实逐调用信号按原值计入。
 * - 单回合出口 summarizeTurnMetrics（回答信息 tip 的双端指标）：与
 *   summarizeMessages 共用同一份中间态与耗时算术，撞号 turnId 按「代」切分。
 * - 计时口径（2026-10-09 收口）：工具耗时 = 工具卡区间**并集**，且只计落在本
 *   回合墙钟窗口内的部分（并行卡不叠加、跨回合的 background/子代理卡不吃掉
 *   LLM 栏）；totals 与 byTurn 同源（同一份**代级**中间态），面板与单回合 tip
 *   不再打架；速率分子分母同 scope，并另暴露 wallMs 供面板交叉验算。
 * - 面板 LLM 耗时与生成速率走统一加性三元组 `(genMs, rateMs, rateOutput)`：
 *   `genMs = llmMs + subagentMs + ledger.genMs + race.genMs`（含全部已测模型流，
 *   并行流按串行累加可超墙钟）；速率只在同时拥有 `genMs > 0` 与已计时下行
 *   的样本子集上计算（显式扣除 `untimedOutputTokens`），合并出口仅在有效计时
 *   覆盖率 ≥ 50% 时展示 `tokensPerSec`。`outputDurationMs` 只供单回合 tip。
 * - `splitTurnDurations()` 恒取实测工具区间并集 `toolUnionMs`，严禁再用
 *   `wallMs - llmMs` 反推工具耗时；墙钟残差单列为 `otherMs`。
 */

import type { SessionUsageCost, UnifiedMessage, UsageInfo } from './types';

function safeNonNeg(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}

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

/** 单个会话的累计用量（由调用方传进来的 turn_end 行求和）。
 *  **剔除继承行是调用方的责任**：fork / 切引擎会把完整历史复制进新会话文件，
 *  调用方必须先经 `isInheritedTurnEnd` 过滤掉早于本会话创建的 turn_end 行
 *  （否则同一批 API 调用被计两次，见该函数注释）—— 桌面 SessionUsageChip、
 *  手机端 SessionUsageSheet 与全局统计三条路都是这么做的；本函数只对传进来的
 *  行求和，自己不判继承。 */
export interface SessionUsageSummary {
  /** 全部已结束回合数（含无 token 数据的回合）。 */
  turns: number;
  /** 有真实 token 数据（input+output+cached > 0）的回合数。 */
  countableTurns: number;
  /** 无逐调用信号、按 1 + 工具调用数估算计入 calls 的回合数（omp/老数据）。 */
  fallbackCallsTurns: number;
  /** API 请求次数合计（countable 行）。 */
  calls: number;
  /** 上行 token 总量（含缓存命中子集）。 */
  input: number;
  output: number;
  cached: number;
  /** 墙钟合计（turn_end.durationMs；mergeSessionUsageTotals 另并入台账 wallMs）。 */
  wallMs: number;
  /** LLM/API 纯模型耗时合计。优先 apiDurationMs；缺失时按
   *  墙钟 − 工具耗时**区间并集** − 独立提问/审批等待折算；老数据既无
   *  apiDuration 也无工具耗时且回合内有工具调用时，该回合两栏都
   *  不折算（避免把工具时间误算成 LLM 时间）。**仅父级主线**（派生流时长在
   *  subagentMs / genMs）。 */
  llmMs: number;
  /** 派生模型流（异步子代理等）的实测生成时长合计（ms）：Σ turn_end.subagentDurationMs
   * （只累计对应回合有 token 入账的行 —— 时长与 token 同集合）。 */
  subagentMs: number;
  /** 面板「LLM 耗时」分母钟：`llmMs + subagentMs`（本对话全部模型流；
   *  无派生流时退化为 llmMs）。含台账/赛马段的合并版见 `SessionUsageTotals.genMs`。 */
  genMs: number;
  /** 工具调用耗时合计（实测工具卡 durationMs 的**区间并集**，并行工具卡不叠加，
   *  且只计落在本回合墙钟窗口内的部分；不再用 `wallMs - llmMs` 反推）。 */
  toolMs: number;
  /** 工具调用总次数（tool_call 消息总数）。 */
  toolCallsCount: number;
  /** 首 token 平均耗时（ms）。仅统计同时有回合起点与首个文本/思考输出的
   *  可计 token 回合；缺省 = 无样本。 */
  firstTokenAvgMs?: number;
  /** 会话内速率样本分母：有实测模型流时长且有已计时输出的回合 genMs 之和。 */
  rateMs: number;
  /** 与 rateMs 同回合集合的已计时下行 token（已扣除 untimedOutput）。 */
  rateOutput: number;
  /** 会话内生成速率 = rateOutput / (rateMs / 1000)；无有效计时样本时缺省。 */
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
  wallMs: 0,
  llmMs: 0,
  subagentMs: 0,
  genMs: 0,
  toolMs: 0,
  toolCallsCount: 0,
  rateMs: 0,
  rateOutput: 0,
};

/** 具有统计必要字段的最小消息抽象，兼容 UnifiedMessage 与移动端 RemoteMessage。
 *  `id` 供单回合出口按 turn_end 消息 id 建表；老的最小结构可缺省。 */
export type UsageSummarizableMessage = {
  id?: string;
  kind: string;
  turnId: number;
  durationMs?: number;
  apiDurationMs?: number;
  /** 引擎/主进程 tracker 给的输出流区间（含主线与派生流），只供单回合 tip；
   *  面板聚合不消费它，避免与 llmMs 重复计算主线时长。 */
  outputDurationMs?: number;
  /** 本回合派生模型流（异步子代理等）的实测生成时长（ms；主进程 outputDuration
   *  tracker 透出）。genMs = llmMs + 本字段的逐回合合计；缺省 = 无派生流。 */
  subagentDurationMs?: number;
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
    /** 子会话工具调用次数（dsh 补读；缺省 = 0）。 */
    toolCalls?: number;
    /** 本回合未计时的下行 token 总量（主线 + 派生流）。 */
    untimedOutputTokens?: number;
    /** 本回合未计时下行 token 中属于派生流/后台的子集。 */
    untimedSubagentOutputTokens?: number;
  };
};

/** 单回合过程指标（键 = turn_end 消息 id；桌面/移动端回答信息 tip 共用）。
 *  与 summarizeMessages 同源：同一份按回合中间态、同一套耗时拆分算术。 */
export interface TurnMetrics {
  /** API 调用次数（无逐调用信号时按 1 + 回合内工具调用数估算）。 */
  calls: number;
  /** true = calls 非真实逐调用信号（按回合/工具调用估算）。 */
  estimatedCalls: boolean;
  /** LLM/API 纯模型耗时（ms）。undefined = 该回合数据不足以可靠拆分。 */
  llmMs?: number;
  /** 工具调用次数（该回合 tool_call 消息数）。 */
  toolCalls: number;
  /** 工具调用耗时（ms）。undefined = 该回合工具卡无实测耗时。 */
  toolMs?: number;
  /** 该回合墙钟（turn_end.durationMs）。undefined = 引擎未上报。 */
  wallMs?: number;
}

/** 工具卡实测耗时区间 [createdAt, createdAt + durationMs]：工具耗时按**并集**记账，
 *  并行工具卡的重叠部分只计一次（逐卡求和会把并行放大成墙钟的数倍）。 */
export interface ToolInterval {
  start: number;
  end: number;
}

/** 单个「代」的按回合中间态（tool_call 计数/耗时区间、回合起点、审批等待）。 */
interface TurnAggregate {
  toolCalls: number;
  /** 有实测 durationMs 的工具卡区间。 */
  toolIntervals: ToolInterval[];
  toolDurationKnown: number;
  /** 本代全部 user 消息时刻（首 token 起点取「首个输出之前最近的一次提问」）。 */
  userAts: number[];
  firstOutputAt?: number;
  /** 非 LLM 边界候选时刻（工具卡收终态 / 无工具绑定的审批答复）：首个输出之前的
   *  最后一个边界才是这次生成真正的起跑点。 */
  boundaries: number[];
  standaloneWaitMs: number;
}

function emptyTurnAggregate(): TurnAggregate {
  return { toolCalls: 0, toolIntervals: [], toolDurationKnown: 0, userAts: [], boundaries: [], standaloneWaitMs: 0 };
}

/** 把一条消息并入按回合中间态（只有「代」级一份，totals 与 byTurn 共用）。 */
function accumulateTurnMessage(agg: TurnAggregate, m: UnifiedMessage | UsageSummarizableMessage): void {
  if (m.kind === 'tool_call') {
    agg.toolCalls += 1;
    if (m.durationMs !== undefined && Number.isFinite(m.durationMs) && Number.isFinite(m.createdAt)) {
      const duration = Math.max(0, m.durationMs);
      agg.toolIntervals.push({ start: m.createdAt, end: m.createdAt + duration });
      agg.boundaries.push(m.createdAt + duration);
      agg.toolDurationKnown += 1;
    }
  } else if (m.kind === 'user') {
    agg.userAts.push(m.createdAt);
  } else if (m.kind === 'text' || m.kind === 'thinking') {
    if (agg.firstOutputAt === undefined || m.createdAt < agg.firstOutputAt) agg.firstOutputAt = m.createdAt;
  } else if (m.kind === 'permission' || m.kind === 'ask_user') {
    const resAt = 'resolvedAt' in m ? (m.resolvedAt as number | undefined) : undefined;
    if (!resAt || resAt <= m.createdAt) return;
    const tcId = 'toolCallId' in m ? (m.toolCallId as string | undefined) : undefined;
    if (m.kind === 'permission' && tcId) return; // 已含在该工具卡耗时内
    agg.standaloneWaitMs += resAt - m.createdAt;
    agg.boundaries.push(resAt);
  }
}

/** 工具耗时 = 各卡区间并集，并夹到本回合墙钟窗口 [turnEndAt − wallMs, turnEndAt]：
 *  跨回合的 background/子代理卡、继承历史里更早的卡只计与本回合重叠的部分 ——
 *  否则「llm = 墙钟 − 工具」会被这些卡吃成 0（面板 LLM 栏被并行/跨回合卡清空，
 *  M2 复现 A / D）。墙钟未知时无窗口可夹，按原始区间求并。 */
export function toolUnionMs(intervals: readonly ToolInterval[], turnEndAt: number, wallMs: number): number {
  if (intervals.length === 0) return 0;
  const clamp = wallMs > 0 && Number.isFinite(turnEndAt);
  const lo = clamp ? turnEndAt - wallMs : Number.NEGATIVE_INFINITY;
  const hi = clamp ? turnEndAt : Number.POSITIVE_INFINITY;
  const spans: ToolInterval[] = [];
  for (const iv of intervals) {
    const start = Math.max(iv.start, lo);
    const end = Math.min(iv.end, hi);
    if (end > start) spans.push({ start, end });
  }
  if (spans.length === 0) return 0;
  spans.sort((a, b) => a.start - b.start);
  let total = 0;
  let curStart = spans[0]!.start;
  let curEnd = spans[0]!.end;
  for (let i = 1; i < spans.length; i++) {
    const span = spans[i]!;
    if (span.start <= curEnd) {
      if (span.end > curEnd) curEnd = span.end;
    } else {
      total += curEnd - curStart;
      curStart = span.start;
      curEnd = span.end;
    }
  }
  return total + (curEnd - curStart);
}

/** 首 token 起点：本代「首个输出之前最近的一次提问」与「首个输出之前最后一个非
 *  LLM 边界」取后者 —— 工具先行回合（正文在工具之后，M2 F1）否则会把整段工具执行
 *  量成首 token 延迟。本代没有落在输出之前的提问时退回最早提问（保持旧口径的保守
 *  跳过），连提问都没有才退回墙钟窗口起点。纯工具回合（无文本/思考）不产样本。 */
function firstTokenStartAt(agg: TurnAggregate, end: { createdAt: number }, wallMs: number): number | undefined {
  const outputAt = agg.firstOutputAt;
  if (outputAt === undefined) return undefined;
  let start: number | undefined;
  let earliest: number | undefined;
  for (const at of agg.userAts) {
    if (earliest === undefined || at < earliest) earliest = at;
    if (at <= outputAt && (start === undefined || at > start)) start = at;
  }
  if (start === undefined) start = earliest ?? (wallMs > 0 ? end.createdAt - wallMs : undefined);
  for (const boundary of agg.boundaries) {
    if (boundary <= outputAt && (start === undefined || boundary > start)) start = boundary;
  }
  return start;
}

/** 回合耗时拆分（唯一算术，summarizeMessages 与 summarizeTurnMetrics 共用）：
 *  - `toolMs` 恒为实测工具区间并集 `toolUnionMs`，严禁以 `wallMs - llmMs` 反推工具耗时；
 *  - `llmMs` 优先 `apiDurationMs`（有墙钟时夹到 `wallMs`）；缺失时且（无工具调用或
 *    全部工具卡都有耗时）按 `max(0, wallMs - toolMs - standaloneWaitMs)` 折算；
 *  - 有工具调用但既无 `apiDurationMs` 也无完整工具卡耗时（老数据）→ `unreliable = true`，
 *    `llmMs = 0`，单回合出口两栏留 undefined（严禁把工具时间误算成 LLM 时间）；
 *  - `otherMs` 为墙钟残差（重试退避/排队/宿主间隙等），`wallMs > 0` 时单列不倒灌进 `toolMs`/`llmMs`。 */
export interface TurnDurationSplit {
  llmMs: number;
  toolMs: number;
  otherMs: number;
  unreliable: boolean;
}

export function splitTurnDurations(args: {
  wallMs: number;
  turnEndAt: number;
  apiDurationMs: number;
  toolIntervals: readonly ToolInterval[];
  toolCalls: number;
  toolDurationKnown: number;
  standaloneWaitMs: number;
}): TurnDurationSplit {
  const {
    wallMs: rawWall,
    turnEndAt,
    apiDurationMs: rawApi,
    toolIntervals,
    toolCalls,
    toolDurationKnown,
    standaloneWaitMs: rawWait,
  } = args;
  const wallMs = Number.isFinite(rawWall) && rawWall > 0 ? rawWall : 0;
  // `!(> 0)` 与非有限值一并视为「无可用 apiDuration」。
  const apiDurationMs = Number.isFinite(rawApi) && rawApi > 0 ? rawApi : 0;
  const waitMs = Number.isFinite(rawWait) && rawWait > 0 ? rawWait : 0;
  const hasToolCalls = toolCalls > 0;
  const allToolDurationsKnown = hasToolCalls && toolDurationKnown === toolCalls;
  const toolMs = toolUnionMs(toolIntervals, turnEndAt, wallMs);

  let llmMs = 0;
  let unreliable = false;
  if (apiDurationMs > 0) {
    llmMs = wallMs > 0 ? Math.min(apiDurationMs, wallMs) : apiDurationMs;
  } else if (wallMs > 0 && (!hasToolCalls || allToolDurationsKnown)) {
    // standaloneWaitMs 已在 accumulateTurnMessage 中排除带 toolCallId 的工具审批。
    llmMs = Math.max(0, wallMs - toolMs - waitMs);
  } else if (wallMs > 0) {
    llmMs = 0;
    unreliable = true;
  } else {
    llmMs = 0;
    unreliable = hasToolCalls && !allToolDurationsKnown;
  }

  const otherMs = wallMs > 0 ? Math.max(0, wallMs - llmMs - toolMs - waitMs) : 0;
  return { llmMs, toolMs, otherMs, unreliable };
}

export interface TurnTimingResolution {
  /** 本回合全部模型流生成时长（ms）：split.llmMs + subagentDurationMs。 */
  genMs: number;
  /** 本回合仍未计时的下行 token 数（wall - toolUnion 补测出主线时只保留 untimedSubagentOutputTokens）。 */
  untimedOutput: number;
  /** 给定本回合总下行 token，返回计入速率分子的已计时下行 token。 */
  timedOutput: (rowOutput: number) => number;
}

/**
 * 单回合计时与未计时下行收敛（`accumulate()` 与 `extractUsageRows()` 共用唯一真源，契约 202）：
 * - 当无 `apiDurationMs` 但 `split.llmMs > 0`（由 `wall - toolUnion` 补测主线耗时）时，
 *   主线输出视为已计时，只扣除 `untimedSubagentOutputTokens`；
 * - 否则（`apiDurationMs > 0` 或 `split.llmMs === 0` 含 `unreliable`）扣除全部 `untimedOutputTokens`，
 *   避免未计时主线输出被错误归入派生流时长拉高速率。
 */
export function resolveTurnTiming(
  end: Pick<UsageSummarizableMessage, 'apiDurationMs' | 'subagentDurationMs' | 'usage'>,
  split: Pick<TurnDurationSplit, 'llmMs'> | { llmMs?: number } | undefined,
): TurnTimingResolution {
  const llmMs = split?.llmMs !== undefined && Number.isFinite(split.llmMs) ? Math.max(0, split.llmMs) : 0;
  const subMs =
    typeof end.subagentDurationMs === 'number' && Number.isFinite(end.subagentDurationMs)
      ? Math.max(0, end.subagentDurationMs)
      : 0;
  const genMs = llmMs + subMs;
  const hasApiDuration =
    typeof end.apiDurationMs === 'number' && Number.isFinite(end.apiDurationMs) && end.apiDurationMs > 0;
  const rawUntimed =
    !hasApiDuration && llmMs > 0
      ? (end.usage?.untimedSubagentOutputTokens ?? 0)
      : (end.usage?.untimedOutputTokens ?? 0);
  const untimedOutput =
    typeof rawUntimed === 'number' && Number.isFinite(rawUntimed) ? Math.max(0, rawUntimed) : 0;
  return {
    genMs,
    untimedOutput,
    timedOutput: (rowOutput: number): number => {
      if (genMs <= 0 || !Number.isFinite(rowOutput)) return 0;
      return Math.max(0, rowOutput - untimedOutput);
    },
  };
}

/** 单回合出口的一条指标：approx 行不产出；无 token 的行 calls 照给、耗时留 undefined。 */
function turnMetricsOf(
  end: Extract<UnifiedMessage, { kind: 'turn_end' }> | UsageSummarizableMessage,
  agg: TurnAggregate,
): TurnMetrics | undefined {
  const row = normalizeTurnUsage(end.usage, agg.toolCalls);
  if (!row) return undefined; // approx 行（字符估算）不产出条目
  const wallMs = typeof end.durationMs === 'number' && Number.isFinite(end.durationMs) ? end.durationMs : 0;
  const metrics: TurnMetrics = {
    calls: row.calls,
    estimatedCalls: row.estimatedCalls,
    toolCalls: agg.toolCalls,
    ...(wallMs > 0 ? { wallMs } : {}),
  };
  const hasTokens = row.input + row.output + row.cached > 0;
  if (!hasTokens) return metrics; // 仅 apiCalls（或无 usage）→ token/耗时无数据
  const split = splitTurnDurations({
    wallMs,
    turnEndAt: end.createdAt,
    apiDurationMs: end.apiDurationMs ?? 0,
    toolIntervals: agg.toolIntervals,
    toolCalls: agg.toolCalls,
    toolDurationKnown: agg.toolDurationKnown,
    standaloneWaitMs: agg.standaloneWaitMs,
  });
  if (!split.unreliable) {
    metrics.llmMs = Math.max(0, split.llmMs);
    metrics.toolMs = Math.max(0, split.toolMs);
  }
  return metrics;
}

/**
 * 全量聚合（内部共用实现，唯一中间态）：一次遍历把每条消息并入「代」级按回合
 * 中间态；turnId 撞号（引擎重启/切引擎后从 1 重计）时按消息顺序以 turn_end
 * 封闭当前代、代号自增（同 turnConclusion buildTurnGenerationKeys 的算法），
 * 每条消息归属其所在代。
 * - totals：summarizeMessages 的累计口径 —— **与 byTurn 同源**：每个 turn_end 行
 *   只用它自己封闭的那一代中间态做拆分（fork/切引擎的上一代工具卡不再并进本代
 *   回合，面板 totals 与单回合 tip 因此同值）。
 * - byTurn：每个非 approx turn_end 一条单回合指标，键 = 该代 turn_end 消息 id
 */
function accumulate(
  msgs: readonly (UnifiedMessage | UsageSummarizableMessage)[],
): { totals: SessionUsageSummary; byTurn: Map<string, TurnMetrics> } {
  const s: SessionUsageSummary = { ...EMPTY_SESSION_USAGE };
  /** 代级中间态：键 `${turnId}#${generation}`。 */
  const generationAggregates = new Map<string, TurnAggregate>();
  /** 各 turnId 当前代号（遇 turn_end 自增）。 */
  const nextGeneration = new Map<number, number>();
  const byTurn = new Map<string, TurnMetrics>();
  /** 每个 turn_end 行 + 它封闭的那一代中间态（totals 逐代求和，与 byTurn 同源）。 */
  const closures: Array<{
    end: Extract<UnifiedMessage, { kind: 'turn_end' }> | UsageSummarizableMessage;
    agg: TurnAggregate;
  }> = [];
  for (const m of msgs) {
    const generation = nextGeneration.get(m.turnId) ?? 0;
    const generationKey = `${m.turnId}#${generation}`;
    let generationAgg = generationAggregates.get(generationKey);
    if (!generationAgg) {
      generationAgg = emptyTurnAggregate();
      generationAggregates.set(generationKey, generationAgg);
    }
    accumulateTurnMessage(generationAgg, m);
    if (m.kind === 'tool_call') s.toolCallsCount += 1;
    if (m.kind === 'turn_end') {
      closures.push({ end: m, agg: generationAgg });
      // 封闭当前代：Map 键 = 该代 turn_end 消息 id（撞号 turnId 各自独立）。
      if (m.id !== undefined) {
        const metrics = turnMetricsOf(m, generationAgg);
        if (metrics) byTurn.set(m.id, metrics);
      }
      nextGeneration.set(m.turnId, generation + 1);
    }
  }

  let firstTokenSum = 0;
  let firstTokenTurns = 0;
  for (const { end: m, agg } of closures) {
    s.turns += 1;
    const toolCalls = agg.toolCalls;
    const row = normalizeTurnUsage(m.usage, toolCalls);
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
    // 子会话工具调用次数（dsh 子代理/workflow 成员补读）随回合行入账；缺省 = 0。
    s.toolCallsCount += Math.max(0, m.usage?.toolCalls ?? 0);
    if (!hasTokens) continue; // apiCalls 已计入，但 token/耗时/速率无数据可累加
    s.input += row.input;
    s.output += row.output;
    s.cached += row.cached;

    // ---- 耗时口径：优先引擎/工具卡实测，老数据只在能可靠拆分时折算 ----
    const wallMs = typeof m.durationMs === 'number' && Number.isFinite(m.durationMs) && m.durationMs > 0 ? m.durationMs : 0;
    const split = splitTurnDurations({
      wallMs,
      turnEndAt: m.createdAt,
      apiDurationMs: m.apiDurationMs ?? 0,
      toolIntervals: agg.toolIntervals,
      toolCalls,
      toolDurationKnown: agg.toolDurationKnown,
      standaloneWaitMs: agg.standaloneWaitMs,
    });
    if (wallMs > 0) s.wallMs += wallMs;
    const llmMs = Math.max(0, split.llmMs);
    s.llmMs += llmMs;
    s.toolMs += Math.max(0, split.toolMs);
    const subMs =
      typeof m.subagentDurationMs === 'number' && Number.isFinite(m.subagentDurationMs)
        ? Math.max(0, m.subagentDurationMs)
        : 0;
    s.subagentMs += subMs;
    const timing = resolveTurnTiming(m, split);
    const timedOut = timing.timedOutput(row.output);
    // 面板速率只在同时有 genMs > 0 与已计时下行输出的样本子集上计算（契约 391）；outputDurationMs 只供单回合提示。
    if (timing.genMs > 0 && timedOut > 0) {
      s.rateMs += timing.genMs;
      s.rateOutput += timedOut;
    }

    // ---- 首 token 平均：本代回合起点（上一个非 LLM 边界之后）→ 首个文本/思考块 ----
    const startAt = firstTokenStartAt(agg, m, wallMs);
    const outputAt = agg.firstOutputAt;
    if (startAt !== undefined && outputAt !== undefined && outputAt >= startAt) {
      firstTokenSum += outputAt - startAt;
      firstTokenTurns += 1;
    }
  }
  if (firstTokenTurns > 0) s.firstTokenAvgMs = firstTokenSum / firstTokenTurns;
  s.genMs = s.llmMs + s.subagentMs;
  if (s.rateMs > 0 && s.rateOutput > 0) s.tokensPerSec = s.rateOutput / (s.rateMs / 1000);
  return { totals: s, byTurn };
}

/** 单个会话的累计用量（口径与返回值见 SessionUsageSummary / EMPTY_SESSION_USAGE）。 */
export function summarizeMessages(
  msgs: readonly (UnifiedMessage | UsageSummarizableMessage)[],
): SessionUsageSummary {
  return accumulate(msgs).totals;
}

/** 按 turn_end 消息 id 聚合的单回合指标（双端回答信息 tip 共用）。
 *  与 summarizeMessages 同源（同一份中间态与耗时拆分算术）；approx 行不产出条目。 */
export function summarizeTurnMetrics(
  msgs: readonly (UnifiedMessage | UsageSummarizableMessage)[],
): Map<string, TurnMetrics> {
  return accumulate(msgs).byTurn;
}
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

/** 会话用量面板的合计（本会话自有回合 + 台账兜底 + 赛马归并）。 */
export interface SessionUsageTotals {
  /** API 请求次数合计（含台账/赛马归并）。 */
  calls: number;
  /** 上行 token 总量（含缓存命中子集）。 */
  input: number;
  output: number;
  cached: number;
  /** 上行 − 缓存命中（计费净增，夹到 ≥ 0）。 */
  fresh: number;
  /** 上行 + 下行（面板 chip 与「总 Token」栏）。 */
  total: number;
  /** 墙钟合计（本会话引擎回合 + 台账兜底 wallMs）。 */
  wallMs: number;
  /** LLM/API 纯模型耗时合计（仅本会话引擎回合的**父级主线**，
   *  派生流时长不在此列 —— 面板「LLM 耗时」栏读 genMs，不读本字段）。 */
  llmMs: number;
  /** 面板「LLM 耗时」栏：本会话 genMs（llmMs + 派生流时长）+ 台账行 genMs +
   *  赛马角色会话 genMs。派生流按串行累加，并行流总和可超墙钟。 */
  genMs: number;
  /** 合并后的已计时速率样本分母（ms）：summary.rateMs + ledger.rateMs + race.rateMs。 */
  rateMs: number;
  /** 合并后的已计时速率样本分子（tokens）：summary.rateOutput + ledger.rateOutput + race.rateOutput。 */
  rateOutput: number;
  /** 工具调用耗时合计（仅本会话引擎回合）。 */
  toolMs: number;
  /** 工具调用次数合计：本会话回合行（父级工具卡 + 子会话补读）+ 台账段。
   *  面板「工具调用」格读本字段（不再是 summary.toolCallsCount —— 那样会漏台账段）。 */
  toolCalls: number;
  /** 生成速率（tok/s）：仅在已计时子集 rateOutput / (rateMs / 1000) 上计算，
   *  且要求有效计时覆盖率（rateOutput / output）>= 50%；不达标时缺省隐藏。 */
  tokensPerSec?: number;
  /** 台账兜底是否有量：面板据此决定是否披露「其中台账补账」行（任一项 > 0）。 */
  ledgerActive: boolean;
  /** 赛马归并是否含角色会话：面板据此决定是否拆「其中赛马」行。 */
  raceActive: boolean;
}

/**
 * 面板合计的唯一算术（桌面 SessionUsageChip 与手机端 SessionUsageSheet 共用）。
 * 三源走统一加性三元组 `(genMs, rateMs, rateOutput)` 与 `wallMs` 合并，
 * 速率严格仅在已计时子集且覆盖率 ≥ 50% 时计算（未计时下行绝不进入速率分子）。
 */
export function mergeSessionUsageTotals(
  summary: SessionUsageSummary,
  extras: {
    /** 台账兜底（中断/已回退回合）；缺省 = 该会话无台账行。 */
    ledger?: SessionUsageCost['ledger'] | null;
    /** 赛马归并（本对话作为宿主的全部角色会话消耗）。 */
    race?: SessionUsageCost['race'] | null;
  } = {},
): SessionUsageTotals {
  const ledger = extras.ledger ?? null;
  const race = extras.race ?? null;
  const calls = summary.calls + safeNonNeg(ledger?.calls) + safeNonNeg(race?.calls);
  const input = summary.input + safeNonNeg(ledger?.input) + safeNonNeg(race?.input);
  const output = summary.output + safeNonNeg(ledger?.output) + safeNonNeg(race?.output);
  const cached = summary.cached + safeNonNeg(ledger?.cached) + safeNonNeg(race?.cached);
  const toolCalls = summary.toolCallsCount + safeNonNeg(ledger?.toolCalls);
  const genMs = summary.genMs + safeNonNeg(ledger?.genMs) + safeNonNeg(race?.genMs);
  const rateMs = summary.rateMs + safeNonNeg(ledger?.rateMs) + safeNonNeg(race?.rateMs);
  const rateOutput = summary.rateOutput + safeNonNeg(ledger?.rateOutput) + safeNonNeg(race?.rateOutput);
  const wallMs = summary.wallMs + safeNonNeg(ledger?.wallMs);
  const hasSufficientCoverage = output > 0 && rateOutput > 0 && rateOutput / output >= 0.5;
  const tokensPerSec =
    rateMs > 0 && rateOutput > 0 && hasSufficientCoverage
      ? rateOutput / (rateMs / 1000)
      : undefined;
  return {
    calls,
    input,
    output,
    cached,
    fresh: Math.max(0, input - cached),
    total: input + output,
    wallMs,
    llmMs: summary.llmMs,
    genMs,
    rateMs,
    rateOutput,
    toolMs: summary.toolMs,
    toolCalls,
    ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
    ledgerActive: ledger != null && ledger.calls + ledger.input + ledger.output + ledger.cached > 0,
    raceActive: race != null && race.sessions > 0,
  };
}
