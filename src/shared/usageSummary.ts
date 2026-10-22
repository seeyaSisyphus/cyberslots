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
 * - 单回合出口 summarizeTurnMetrics（回答信息 tip 的双端指标）：与
 *   summarizeMessages 共用同一份中间态与耗时算术，撞号 turnId 按「代」切分。
 * - 计时口径（2026-10-09 收口）：工具耗时 = 工具卡区间**并集**，且只计落在本
 *   回合墙钟窗口内的部分（并行卡不叠加、跨回合的 background/子代理卡不吃掉
 *   LLM 栏）；totals 与 byTurn 同源（同一份**代级**中间态），面板与单回合 tip
 *   不再打架；速率分子分母同 scope，并另暴露 wallMs 供面板交叉验算。
 * - 生成口径 genMs（2026-10-16，契约 412）：面板的「LLM 耗时」与「生成速率」
 *   分母 = **本对话全部模型流**的实测生成时长 = 父级回合 `llmMs` + 各回合派生流
 *   时长 `subagentDurationMs`（异步子代理等，适配器经 `usage.subagent-duration`
 *   上报）+ 台账行 `genMs` + 赛马角色会话同口径 genMs + 存量回算。派生流按
 *   串行累加进分母（并行流总和可超墙钟）；分子（↓ 下行）一个 token 不削 ——
 *   「速率 × LLM 耗时 = ↓ 下行」在面板内部逐位成立。`outputDurationMs` 面板
 *   **不消费**（其含主线时长，与 llmMs 双计），单回合 tip 仍直读消息字段。
 * - 面板合计出口 mergeSessionUsageTotals（文件末）：本会话自有回合 + 台账兜底
 *   （中断/回退）+ 赛马归并三源合并的**唯一算术**，桌面 SessionUsageChip 与
 *   手机端 SessionUsageSheet 共用；速率在合并集上重算，分子与面板「↓ 下行」
 *   同一集合、分母与面板「LLM」栏同一只钟（genMs）。
 */

import type { SessionUsageCost, UnifiedMessage, UsageInfo } from './types';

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
  /** 无逐调用信号、按 1 + 工具调用数估算计入 calls 的回合数（omp/antigravity/老数据）。 */
  fallbackCallsTurns: number;
  /** API 请求次数合计（countable 行）。 */
  calls: number;
  /** 上行 token 总量（含缓存命中子集）。 */
  input: number;
  output: number;
  cached: number;
  /** 墙钟合计（仅 durationMs 有值的行）：面板「墙钟合计」行，供用户交叉验算
   *  llmMs / toolMs / tokensPerSec 三行（llmMs + toolMs ≤ wallMs）。 */
  wallMs: number;
  /** LLM/API 纯模型耗时合计。优先 apiDurationMs；缺失时按
   *  墙钟 − 工具耗时**区间并集** − 无工具绑定的审批等待折算；老数据既无
   *  apiDuration 也无工具耗时且回合内有工具调用时，该回合两栏都
   *  不折算（避免把工具时间误算成 LLM 时间）。**仅父级主线**（派生流时长在
   *  subagentMs / genMs）。 */
  llmMs: number;
  /** 派生模型流（异步子代理等）的实测生成时长合计（ms）：Σ turn_end.subagentDurationMs
   * （只累计对应回合有 token 入账的行 —— 时长与 token 同集合）。 */
  subagentMs: number;
  /** 面板「LLM 耗时」与生成速率的分母钟：`llmMs + subagentMs`（本对话全部模型流
   *  的实测生成时长；无派生流时退化为 llmMs）。含台账/赛马/回算段的合并版见
   *  `SessionUsageTotals.genMs`。 */
  genMs: number;
  /** 工具调用耗时合计。优先工具卡 durationMs 的**区间并集**（并行工具卡不叠加，
   *  且只计落在本回合墙钟窗口内的部分）；仅 apiDuration 可用时按墙钟 − LLM 反推。 */
  toolMs: number;
  /** 工具调用总次数（tool_call 消息总数）。 */
  toolCallsCount: number;
  /** 首 token 平均耗时（ms）。仅统计同时有回合起点与首个文本/思考输出的
   *  可计 token 回合；缺省 = 无样本。 */
  firstTokenAvgMs?: number;
  /** 下行 token / 生成秒。**分子分母同 scope**：分子只累计同时贡献了生成时长的
   *  那些回合（分母 = 这些回合的逐回合 genMs = `llmMs + subagentDurationMs`，与
   *  面板 LLM 栏同一只钟），故「生成速率 × 生成时长 ≈ ↓ 输出」可被用户逐项验算；
   *  分母为 0 的回合（数据不足以拆分）整回合不进分子也不进分母。 */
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
};

/** 具有统计必要字段的最小消息抽象，兼容 UnifiedMessage 与移动端 RemoteMessage。
 *  `id` 供单回合出口按 turn_end 消息 id 建表；老的最小结构可缺省。 */
export type UsageSummarizableMessage = {
  id?: string;
  kind: string;
  turnId: number;
  durationMs?: number;
  apiDurationMs?: number;
  /** 引擎/主进程 tracker 给的输出流区间（**含主线时长**）。**面板聚合不消费它**
   * （速率分母 = 逐回合 genMs = llmMs + subagentDurationMs，见 tokensPerSec）；
   * 消费端单回合 tip 直接用消息字段。 */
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
interface ToolInterval {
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
    if (m.durationMs !== undefined && Number.isFinite(m.createdAt)) {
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
function toolUnionMs(intervals: readonly ToolInterval[], turnEndAt: number, wallMs: number): number {
  if (intervals.length === 0) return 0;
  const lo = wallMs > 0 ? turnEndAt - wallMs : Number.NEGATIVE_INFINITY;
  const hi = wallMs > 0 ? turnEndAt : Number.POSITIVE_INFINITY;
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
 *  llmMs 优先 apiDurationMs；apiDurationMs 有值且有工具调用时按
 *  max(0, 墙钟 − llm) 反推工具耗时；无 apiDurationMs 且（无工具调用或
 *  全部工具卡都有耗时）时按 墙钟 − 工具耗时区间并集 − 无工具绑定审批等待 折算；
 *  有工具调用但既无 apiDurationMs 也无完整工具卡耗时（老数据）→
 *  `unreliable` 置真：累计口径照旧只计已实测的部分和，单回合出口两栏留
 *  undefined（严禁把工具时间误算成 LLM 时间）。 */
interface TurnDurationSplit {
  llmMs: number;
  toolMs: number;
  unreliable: boolean;
}

function splitTurnDurations(args: {
  wallMs: number;
  turnEndAt: number;
  apiDurationMs: number;
  toolIntervals: readonly ToolInterval[];
  toolCalls: number;
  toolDurationKnown: number;
  standaloneWaitMs: number;
}): TurnDurationSplit {
  const { wallMs, turnEndAt, apiDurationMs, toolIntervals, toolCalls, toolDurationKnown, standaloneWaitMs } = args;
  const hasToolCalls = toolCalls > 0;
  const allToolDurationsKnown = hasToolCalls && toolDurationKnown === toolCalls;
  const toolMs = toolUnionMs(toolIntervals, turnEndAt, wallMs);
  // `!(> 0)` 而非 `<= 0`：NaN 等非法值同样视为「无可用 apiDuration」。
  const unreliable = hasToolCalls && !(apiDurationMs > 0) && !allToolDurationsKnown;
  if (wallMs > 0) {
    if (apiDurationMs > 0) {
      // apiDuration 是「墙钟 − 工具/审批区间并集」：反推的工具时间不会因并行工具
      // 被重复累计，优先于工具卡逐卡求和。apiDuration 超墙钟属引擎侧脏数据，
      // 夹到墙钟以保证 llmMs + toolMs ≤ 墙钟。
      const llmMs = Math.min(apiDurationMs, wallMs);
      return { llmMs, toolMs: hasToolCalls ? Math.max(0, wallMs - llmMs) : toolMs, unreliable };
    }
    if (!hasToolCalls || allToolDurationsKnown) {
      // 新数据有工具卡耗时可扣（工具卡耗已含工具审批等待）；
      // 纯文本/纯提问回合没有工具区间，墙钟扣独立提问等待后即 LLM。
      const subtractWait = hasToolCalls ? 0 : standaloneWaitMs;
      return { llmMs: Math.max(0, wallMs - toolMs - subtractWait), toolMs, unreliable };
    }
    // 有工具调用但既无 apiDuration 也无工具卡耗时（历史行）→ 无法拆分。
    return { llmMs: 0, toolMs, unreliable };
  }
  // 无墙钟的行仍可计入引擎已给的单侧值（apiDuration / 工具卡耗时）。
  return { llmMs: Math.max(0, apiDurationMs), toolMs, unreliable };
}

/** 单回合出口的一条指标：approx 行不产出；无 token 的行 calls 照给、耗时留 undefined。 */
function turnMetricsOf(
  end: Extract<UnifiedMessage, { kind: 'turn_end' }> | UsageSummarizableMessage,
  agg: TurnAggregate,
): TurnMetrics | undefined {
  const row = normalizeTurnUsage(end.usage, agg.toolCalls);
  if (!row) return undefined; // approx 行（字符估算）不产出条目
  const wallMs = end.durationMs ?? 0;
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
  /** t/s：分子（下行 token）与分母（生成时长 genMs）取自**同一批回合** —— 见 tokensPerSec 注释。 */
  let rateMs = 0;
  let rateOutput = 0;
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
    const wallMs = m.durationMs ?? 0;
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
    const subMs = Math.max(0, m.subagentDurationMs ?? 0);
    s.subagentMs += subMs;
    // 速率分母 = 本回合 genMs（llmMs + 派生流时长，与面板 LLM 栏同一只钟）：
    // 分子含子代理分账（output 一个 token 不削），分母必须含同一批派生流的
    // 时长，否则「速率 × LLM 耗时 = ↓」静默破裂（omp 异步子代理 1620 t/s 事故）。
    // 不消费 outputDurationMs（其含主线时长，与 llmMs 双计）；无派生流退化为 llmMs。
    const genMs = llmMs + subMs;
    if (genMs > 0) {
      rateMs += genMs;
      rateOutput += row.output;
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
  if (rateMs > 0 && rateOutput > 0) s.tokensPerSec = rateOutput / (rateMs / 1000);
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
  /** 墙钟合计（**仅本会话引擎回合**：台账/赛马只回合计值，无逐回合墙钟）。 */
  wallMs: number;
  /** LLM/API 纯模型耗时合计（仅本会话引擎回合的**父级主线**，同 wallMs 的边界；
   *  派生流时长不在此列 —— 面板「LLM 耗时」栏读 genMs，不读本字段）。 */
  llmMs: number;
  /** 面板「LLM 耗时」栏与速率分母钟：本会话 genMs（llmMs + 派生流时长）+
   *  台账行 genMs + 赛马角色会话 genMs + 存量回算。派生流按串行累加进分母，
   *  并行流总和可超墙钟；无派生流会话退化为 llmMs。 */
  genMs: number;
  /** 工具调用耗时合计（仅本会话引擎回合）。 */
  toolMs: number;
  /** 工具调用次数合计：本会话回合行（父级工具卡 + 子会话补读）+ 台账段。
   *  面板「工具调用」格读本字段（不再是 summary.toolCallsCount —— 那样会漏台账段）。 */
  toolCalls: number;
  /** 生成速率（tok/s）：分子 = 面板「↓ 下行」**同一集合**（本会话自有回合 +
   *  台账补账 + 赛马归并，一个 token 不削），分母 = 面板「LLM」栏同一只钟
   *  （genMs = 父级 llmMs + 派生流实测时长）。故「速率 × LLM 耗时 = ↓ 行」在
   *  面板上可逐位验算 —— 这正是本条口径存在的理由（M2 用户实测：速率与 ↓
   *  各自只覆盖一部分回合，两行数字互相验算不上，「接近但不吻合」被读成算错；
   *  2026-10-16 omp 异步子代理事故：分子已含子代理分账而分母缺其时长，
   *  速率虚高到 1620 t/s）。拿不到真值时长的来源只向少计容错（旧台账行、
   *  无时间戳转写），速率残差偏高但绝不按 token 反推伪造。分母或分子为 0
   *  时缺省（无样本）。 */
  tokensPerSec?: number;
  /** 台账兜底是否有量：面板据此决定是否披露「其中台账补账」行（任一项 > 0）。 */
  ledgerActive: boolean;
  /** 赛马归并是否含角色会话：面板据此决定是否拆「其中赛马」行。 */
  raceActive: boolean;
}

/**
 * 面板合计的唯一算术（桌面 SessionUsageChip 与手机端 SessionUsageSheet 共用）。
 *
 * 三个来源的合并**只在这里发生**：两端各自内联求和必然漂移（手机端旧判据只看
 * ledger.calls/input，桌面端还看 output/cached，同一份台账在两端一个显示一个不显示）。
 *
 * 边界：台账兜底行（中断/已回退回合）与赛马归并（本对话作为宿主的角色会话
 * 消耗）的计数与 token **全量并入分子**；耗时侧台账行带 genMs（异步批次时长随
 * token 同批入账）、赛马角色会话按同口径回合计 genMs，二者连同存量回算一并
 * 并入分母 —— 「速率 × LLM 耗时 = ↓ 下行」在合并集上仍逐位成立。wallMs /
 * llmMs / toolMs 仍仅是本会话引擎回合的口径（台账/赛马无逐回合墙钟与工具
 * 耗时），面板 LLM 栏读合并后的 genMs。
 */
export function mergeSessionUsageTotals(
  summary: SessionUsageSummary,
  extras: {
    /** 台账兜底（中断/已回退回合）；缺省 = 该会话无台账行。 */
    ledger?: SessionUsageCost['ledger'] | null;
    /** 赛马归并（本对话作为宿主的全部角色会话消耗）。 */
    race?: SessionUsageCost['race'] | null;
    /** 存量回算的派生流时长（omp 历史会话只读回算；只进分母不进分子）。 */
    backfillGenMs?: number;
  } = {},
): SessionUsageTotals {
  const ledger = extras.ledger ?? null;
  const race = extras.race ?? null;
  const calls = summary.calls + (ledger?.calls ?? 0) + (race?.calls ?? 0);
  const input = summary.input + (ledger?.input ?? 0) + (race?.input ?? 0);
  const output = summary.output + (ledger?.output ?? 0) + (race?.output ?? 0);
  const cached = summary.cached + (ledger?.cached ?? 0) + (race?.cached ?? 0);
  const toolCalls = summary.toolCallsCount + (ledger?.toolCalls ?? 0);
  const genMs =
    summary.genMs + (ledger?.genMs ?? 0) + (race?.genMs ?? 0) + Math.max(0, extras.backfillGenMs ?? 0);
  const rateSec = genMs / 1000;
  return {
    calls,
    input,
    output,
    cached,
    fresh: Math.max(0, input - cached),
    total: input + output,
    wallMs: summary.wallMs,
    llmMs: summary.llmMs,
    genMs,
    toolMs: summary.toolMs,
    toolCalls,
    ...(rateSec > 0 && output > 0 ? { tokensPerSec: output / rateSec } : {}),
    ledgerActive: ledger != null && ledger.calls + ledger.input + ledger.output + ledger.cached > 0,
    raceActive: race != null && race.sessions > 0,
  };
}
