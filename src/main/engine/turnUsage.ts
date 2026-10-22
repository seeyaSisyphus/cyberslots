/**
 * turnUsage — 回合用量累积、口径归一与 `UsageInfo` 构造的唯一实现（六引擎共用）。
 *
 * 背景：用量口径在 6 个适配器里各写一遍，于是同一类错被独立地写对又写错：
 *   · **缓存语义两套**：Anthropic / opencode / dsh / KAP 的 `input` **不含**缓存
 *     （三桶互斥），codex 第三方端点 `cached > input`，只有 codex 有 `normalizeBreakdown`
 *     嗅探；omp 至今**完全没归一** → 同一回合在「消息行」与「检查点行」里
 *     `input` 差一份 cache read（`SessionManager.ts:5834` 直取 `u.inputTokens`）；
 *   · **`totalTokens` 三种口径**：重算 / 沿用引擎值 / 不设（KAP 从不设）；
 *   · **`chars/1.7` 三份拷贝**，其中 omp 的 usage_update 兜底分支**漏标 `approx`**
 *     → 估算值被当真实数据入账；
 *   · **`snapshotInFlightUsage` 与 `finishTurn` 同口径只靠注释保证**：实际字段差
 *     一截（CX/OC/DSH/KAP 都带 `contextUsed`、CL 不带；CL/KAP/OC 都不带 `contextMax`）；
 *   · **挂起/子代理合并算术三份**（claude 手写四字段相加 / codex 跨回合池 / KAP 就地 `+=`）。
 *
 * 本模块把这些**结构性地**收口：
 *   · 三桶 → 总上行只有一条路径（`bucketsToBreakdown`），且**无条件**应用
 *     `cached > input → input += cached` —— 该规则幂等（已含缓存的端点不触发），
 *     故对全部引擎安全，不再是谁记得写谁写；
 *   · `totalTokens` **恒重算**（`normalizeTurnUsage` 本就不读该字段，零风险）；
 *   · `estimateTokens` / `estimateApiCalls` 单点，估算行**必须**带 `approx`；
 *   · `snapshot()` 与 `finish()` **同源构造**：字段集差异不再靠注释，靠一次调用；
 *   · 挂起池（`hold` / `takeHeld`）把 claude 的 heldUsage、codex 的跨回合子代理池、
 *     KAP 的子代理并入口径收敛成同一套算术。
 *
 * **子代理用量一律并入父回合**（用户 2026-09-20 定的产品口径，取代此前
 * 「CX/KAP 并入、CL/OC 不并入」的分裂）：一个回合烧掉的 token 就是它烧掉的，
 * 「谁烧的」由**按模型分账**回答 —— `add/hold` 带 `opts.model` 即同时记进分账槽，
 * 「各段之和 ≡ 总量」由**同一次调用的同一份已归一三元组**保证，不靠调用方自觉。
 *
 * **刻意不做的事**（属协议知识，留在适配器）：
 *   · `total`/`last` 的**基线选取与反推**（codex 双基线、`total − last` 首回合推导）——
 *     累积器只收**已算好的**基线/差值，绝不猜；
 *   · 「子代理用量从哪条帧读」（claude 读 `result.modelUsage` 逐条目、
 *     其它引擎读各自完成帧）—— 本模块只收**已定来源**的三元组 + 模型名；
 *   · `contextUsed` / `contextMax` 的**来源链**（习得表 / 静态目录 / 引擎自报）——
 *     只收最终数值；
 *   · 引擎词表（`DshTokenUsage` / `res.usage` / `turn.step.completed`）到三桶的映射。
 */

import type { UsageInfo, UsageModelSegment } from '@shared/types';
import type { InFlightUsageSnapshot } from './EngineAdapter';

/**
 * 三桶**互斥**的原始输入 + 输出 —— 各引擎协议字段归一到此形状是适配器的职责。
 *
 * 「互斥」是关键：`input` **不含**缓存命中部分，总上行 = `input + cacheRead + cacheWrite`。
 * 若某引擎的 `input` 已含缓存（codex 官方端点），**不要**用本类型 ——
 * 那是已归一语义，见 `UsageBreakdown`。
 */
export interface RawTokenBuckets {
  /** 不含缓存的输入（Anthropic `input_tokens` / omp `input` / KAP `inputOther`）。 */
  input?: number;
  /** 缓存命中读取（`cache_read_input_tokens` / omp `cachedReadTokens` / KAP `inputCacheRead`）。 */
  cacheRead?: number;
  /** 缓存写入（`cache_creation_input_tokens` / omp `cachedWriteTokens` / opencode `cache.write`）。 */
  cacheWrite?: number;
  /** 输出。**须已含 reasoning**（opencode 传 `output + reasoning`；omp/dsh 协议本就折叠）。 */
  output?: number;
}

/** 已归一的三元组：`inputTokens` **含**缓存，`cachedInputTokens` 是其**子集**。 */
export interface UsageBreakdown {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export const ZERO_BREAKDOWN: Readonly<UsageBreakdown> = Object.freeze({
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
});

export function breakdownOf(inputTokens: number, cachedInputTokens: number, outputTokens: number): UsageBreakdown {
  return { inputTokens, cachedInputTokens, outputTokens };
}

/** 三元组是否全零（`undefined` 视同零元组）。 */
export function isZeroBreakdown(b: UsageBreakdown | undefined): boolean {
  return !b || (b.inputTokens === 0 && b.cachedInputTokens === 0 && b.outputTokens === 0);
}

/** 逐字段相加；`undefined` 视同零元组。 */
export function addBreakdown(a: UsageBreakdown | undefined, b: UsageBreakdown | undefined): UsageBreakdown {
  if (!a) return b ? { ...b } : { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  if (!b) return { ...a };
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

/** a − b（逐字段，**下限 0**）—— 容错乱序 / 重放导致的短暂回退（会话累计型引擎差分用）。 */
export function diffBreakdown(a: UsageBreakdown, b: UsageBreakdown): UsageBreakdown {
  return {
    inputTokens: Math.max(0, a.inputTokens - b.inputTokens),
    cachedInputTokens: Math.max(0, a.cachedInputTokens - b.cachedInputTokens),
    outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
  };
}

/**
 * 会话累计型口径 → 逐回合增量（claude 的 `result.modelUsage` 实测为**进程累计**，
 * 见 `ClaudeAdapter.handleResult` 的差分注释）。
 *
 * `prev` 缺席（本进程首次见到该模型）→ 整份计入：该模型的累计从进程起跑归零，
 * 首帧值就是它自己的量。
 *
 * 计数器**回退**（输入与输出同时小于上一帧 = 进程内重置 / 端点换号，而非真实
 * 负增量）→ 视为重新开账、整份计入；否则会被夹成 0 而**少计**。只比 input/output
 * 两个恒有值的桶：`cachedInputTokens` 是 input 的子集，波动不构成重置信号。
 */
export function diffCumulative(prev: UsageBreakdown | undefined, cur: UsageBreakdown): UsageBreakdown {
  if (!prev) return cur;
  const reset = cur.inputTokens < prev.inputTokens && cur.outputTokens < prev.outputTokens;
  return reset ? cur : diffBreakdown(cur, prev);
}

/**
 * `cached > rawInput → input += cached`：端点把缓存**单列**（input 不含 cacheRead）时
 * 两者相加才是总上行；已含缓存的端点 `cached ≤ input`，**不触发**。
 *
 * **幂等** —— 归一后的结果再喂一次不改变（`cached ≤ input` 已成立），
 * 因此可以无条件应用：适配器出口归一 + `@shared/usageSummary` 读时归一
 * 叠加也不会重复计数（存量行的安全网）。
 *
 * ⚠ **但对加法不成立**：`normalize(a + b) ≠ normalize(a) + normalize(b)`。
 * 两个**已归一**的量相加必不触发（`a.cached + b.cached ≤ a.input + b.input`）；
 * 一旦掺入**未归一**的量，出口那次归一会把对方已含的 cache 再加一遍。
 * 故一切「池 / 待结算 / 挂起」结构（codex 的跨回合子代理池等）的契约是
 * **只存已归一的量**，原始三方数据必须在入池前先过本函数。
 */
export function normalizeBreakdown(b: UsageBreakdown): UsageBreakdown {
  const inputTokens = b.cachedInputTokens > b.inputTokens ? b.inputTokens + b.cachedInputTokens : b.inputTokens;
  if (inputTokens === b.inputTokens) return b;
  return { inputTokens, cachedInputTokens: b.cachedInputTokens, outputTokens: b.outputTokens };
}

/** 三桶相加 + 无条件归一 —— 所有引擎「原始 token 事实」的唯一入口。 */
export function bucketsToBreakdown(raw: RawTokenBuckets): UsageBreakdown {
  const input = raw.input ?? 0;
  const cacheRead = raw.cacheRead ?? 0;
  const cacheWrite = raw.cacheWrite ?? 0;
  return normalizeBreakdown({
    // 三桶互斥：billed 总上行 = 三者之和。
    inputTokens: input + cacheRead + cacheWrite,
    cachedInputTokens: cacheRead,
    outputTokens: raw.output ?? 0,
  });
}

/** 粗粒度 token 估算（混合中英文 ≈ 1 token / 1.7 字符）—— 仅无真实 usage 时兜底。 */
export function estimateTokens(chars: number): number {
  return Math.max(1, Math.round(chars / 1.7));
}

/** 无逐调用信号时的请求次数估算：1（首轮）+ 回合内**去重**工具调用数。 */
export function estimateApiCalls(dedupToolCalls: number): number {
  return Math.max(1, 1 + dedupToolCalls);
}

/** `UsageInfo` 的可选附加字段（token 三元组之外的来源）。 */
export interface UsageExtras {
  /** 本回合真实/估算的 API 调用次数。 */
  apiCalls?: number;
  /** true = `apiCalls` 是估算值（统计侧照常计入但标 estimatedCalls）。 */
  apiCallsEstimated?: boolean;
  contextUsed?: number;
  contextMax?: number;
  /** 按模型分账（各段之和 ≡ 本回合总量；`undefined` = 单模型回合，不建键）。 */
  byModel?: UsageModelSegment[];
  /** 本回合内**子会话**发生的工具调用次数（dsh 子代理/workflow 成员：父侧无对应
   *  帧，只能从子会话投影补读）。仅作统计列，不参与 token 算术。 */
  toolCalls?: number;
}

/**
 * 分账段构造的**唯一实现**（丢弃零值段、按模型名升序、`calls` 仅 >0 建键）——
 * 段会落进消息文件与台账 JSON，稳定序才可 diff；空输入返回 `undefined`，
 * 与「零值不建键」同一纪律。
 *
 * ⚠ 入参是**已归一**的 `UsageBreakdown`（各段与总量同源归一，见 `normalizeBreakdown`
 * 的「对加法不成立」）：调用方**必须**把喂给总量的那一份原样喂给段，
 * 「各段之和 ≡ 总量」才是结构性事实。多模型条目各自归一是**正确**的 ——
 * 第三方端点（`cached > input`，缓存单列）逐条目归一后再相加，
 * 才等于 `Σ(条目 input + 条目 cached)`；把条目先合成总量再归一会少算。
 *
 * 零值段的取舍：**零 token 且无 calls 的段丢弃**；**零 token 但有 calls 的段保留** ——
 * workflow 成员调用数入账时 token 已由引擎经另一通道（claude `modelUsage` 差分）
 * 收账，段是「这批 calls 属于哪个模型」的唯一载体，丢了会退归主模型名下。
 */
export function modelSegments(entries: ReadonlyArray<{ model: string; breakdown: UsageBreakdown | undefined; calls?: number }>): UsageModelSegment[] | undefined {
  const out: UsageModelSegment[] = [];
  for (const e of entries) {
    const zeroTokens = !e.breakdown || isZeroBreakdown(e.breakdown);
    if (zeroTokens && !(e.calls != null && e.calls > 0)) continue;
    const b = zeroTokens ? ZERO_BREAKDOWN : normalizeBreakdown(e.breakdown!);
    const seg: UsageModelSegment = { model: e.model, inputTokens: b.inputTokens, outputTokens: b.outputTokens };
    if (b.cachedInputTokens > 0) seg.cachedInputTokens = b.cachedInputTokens;
    if (e.calls != null && e.calls > 0) seg.calls = e.calls;
    out.push(seg);
  }
  if (!out.length) return undefined;
  out.sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  return out;
}

/**
 * `UsageInfo` 的**唯一构造点**。零值编码统一：`cachedInputTokens` / `totalTokens` /
 * `apiCalls` 为 0 时**不建键**（`0` 与缺省在全部下游消费点等价，
 * `normalizeTurnUsage` 三者皆 `?? 0`）；`inputTokens` / `outputTokens` 恒为数字。
 */
export function usageFromBreakdown(b: UsageBreakdown, extras?: UsageExtras): UsageInfo {
  const n = normalizeBreakdown(b);
  const total = n.inputTokens + n.outputTokens;
  const out: UsageInfo = {
    inputTokens: n.inputTokens,
    outputTokens: n.outputTokens,
  };
  if (n.cachedInputTokens > 0) out.cachedInputTokens = n.cachedInputTokens;
  if (total > 0) out.totalTokens = total;
  return withExtras(out, extras);
}

/** 估算兜底行（无真实 usage 时）：`chars/1.7`，**必带** `approx`（估算绝不当真实数据入账）。 */
export function approxUsage(chars: number, extras?: UsageExtras): UsageInfo {
  return withExtras({ outputTokens: estimateTokens(chars), approx: true }, extras);
}

/**
 * 在途快照的**唯一字段集定义**。`TurnUsageAccumulator.snapshot()` 与
 * 「自己算总账」的适配器（codex 双基线需要选基线，见模块头「刻意不做的事」）
 * 都走这里 —— 两条入口、一份字段集，`snapshot` 与 `finish` 的同口径从
 * 「靠注释保证」变成结构性事实。
 *
 * 零累计且零调用返回 `null`（`SessionManager` 把全零快照当无数据丢弃）。
 */
export function snapshotFromBreakdown(
  total: UsageBreakdown,
  apiCalls: number,
  contextUsed?: number,
  byModel?: UsageModelSegment[],
  toolCalls = 0,
): InFlightUsageSnapshot | null {
  // 入口归一一次：本函数是「自己算总账」的适配器（codex）的快照出口，与
  // `usageFromBreakdown`（结算行出口）必须同口径 —— 两条出口各归一一次，
  // 「snapshot ≡ finish」才是结构性事实而不是巧合。
  const n = normalizeBreakdown(total);
  if (isZeroBreakdown(n) && apiCalls === 0 && toolCalls === 0) return null;
  const snap: InFlightUsageSnapshot = {
    inputTokens: n.inputTokens,
    outputTokens: n.outputTokens,
    cachedInputTokens: n.cachedInputTokens,
    apiCalls,
  };
  if (contextUsed != null) snap.contextUsed = contextUsed;
  if (byModel?.length) snap.byModel = byModel;
  if (toolCalls > 0) snap.toolCalls = toolCalls;
  return snap;
}

function withExtras(out: UsageInfo, extras?: UsageExtras): UsageInfo {
  if (!extras) return out;
  if (extras.apiCalls) out.apiCalls = extras.apiCalls;
  if (extras.apiCallsEstimated) out.apiCallsEstimated = true;
  if (extras.contextUsed != null) out.contextUsed = extras.contextUsed;
  if (extras.contextMax != null && extras.contextMax > 0) out.contextMax = extras.contextMax;
  if (extras.byModel?.length) out.byModel = extras.byModel;
  if (extras.toolCalls) out.toolCalls = extras.toolCalls;
  return out;
}

/**
 * 把一份**已成型**的 `UsageInfo` 整份喂进账（`add` / `hold` 两槽共用一套算法）——
 * 引擎拿到成型 payload 时的**唯一接入口**，避免「逐段喂 / 行级喂」在 6 个适配器里
 * 各写一遍（那正是本次提取要消灭的形态）。
 *
 *   · 带 `byModel`（多模型回合：主线程 + 子代理 / 次级模型）：**逐段带模型名**喂，
 *     段 `calls` 照抄；行级 `apiCalls` 与段 `calls` 之和的差额再补一次
 *     「只计数、不带三元组」的喂 —— 调用次数绝不为分段让步；
 *   · 无 `byModel`：整份喂（老行为），`opts.model` 是调用方已知的模型名
 *     （单模型引擎把 `usage` 归到该模型名下时用）。
 */
export function feedUsage(
  acc: TurnUsageAccumulator,
  usage: UsageInfo | undefined,
  opts?: { mode?: 'add' | 'hold'; model?: string; callsEstimated?: boolean },
): void {
  if (!usage) return;
  const mode = opts?.mode ?? 'add';
  const feed = (b: UsageBreakdown | undefined, o: { calls?: number; model?: string; callsEstimated?: boolean }): void => {
    if (mode === 'hold') acc.hold(b, { calls: o.calls, model: o.model });
    else acc.add(b, o);
  };
  const segs = usage.byModel;
  if (segs?.length) {
    let segCalls = 0;
    for (const s of segs) {
      const calls = s.calls ?? 0;
      segCalls += calls;
      feed(breakdownOf(s.inputTokens, s.cachedInputTokens ?? 0, s.outputTokens), { model: s.model, calls });
    }
    const rest = (usage.apiCalls ?? 0) - segCalls;
    if (rest > 0) feed(undefined, { calls: rest, callsEstimated: opts?.callsEstimated ?? usage.apiCallsEstimated });
    return;
  }
  feed(breakdownOf(usage.inputTokens ?? 0, usage.cachedInputTokens ?? 0, usage.outputTokens ?? 0), {
    model: opts?.model,
    calls: usage.apiCalls ?? 0,
    callsEstimated: opts?.callsEstimated ?? usage.apiCallsEstimated,
  });
}

/**
 * 单回合用量账 —— 每回合一个实例（适配器字段），`reset()` 开账。
 *
 * 三个独立槽位，**何时取用完全由适配器决定**（本模块不猜任何时机）：
 *   · `acc`   —— 本回合已确定进账的累计；
 *   · `held`  —— 挂起池：本回合已发生但**暂不并入**结算行的量（claude 的后台
 *     子代理等待期、codex 的跨回合子代理池）；
 *   · `ctx`   —— 上下文水位（最后取用，不参与算术）。
 *
 * `finish()` 默认把挂起池并入并**清空**（两个既有实现都这么做）；`snapshot()`
 * 只读，永不消费。
 */
export class TurnUsageAccumulator {
  private acc: UsageBreakdown | undefined;
  private held: UsageBreakdown | undefined;
  private heldCalls = 0;
  /** 挂起池里的调用次数是否为估算值（`hold(..., { callsEstimated: true })`）。 */
  private heldCallsEstimated = false;
  private ctx: { used?: number; max?: number } | undefined;
  private calls = 0;
  private callsEstimated = false;
  /** 本回合内**子会话**发生的工具调用次数（dsh 子代理/workflow 成员补读；只作统计
   *  列，不参与 token 算术，也不进分账段）。与 `calls` 同一生命周期：`reset()` 归零。 */
  private toolCalls = 0;
  /** 按模型分账：与 `acc` / `held` 两个总量槽**一一对应**（本回合 / 挂起池），
   *  `takeHeld` 取走挂起池时分账同步取走 —— 「各段之和 ≡ 总量」由结构保证。 */
  private models = new Map<string, { b: UsageBreakdown; calls: number }>();
  private heldModels = new Map<string, { b: UsageBreakdown; calls: number }>();
  /** **在途槽**（第 4 槽）：帧流里已看到、但引擎还没用累计帧正式汇报的量。
   *
   *  与 `acc` 的语义区别是**互斥不叠加**：`acc` 装的是「引擎已汇报过的量」，
   *  在途槽装的是「还没等到汇报的那一段」—— 累计帧（claude `result`）一到，
   *  适配器必须 `clearInFlight()`，否则同一批调用会被两处各记一次。
   *
   *  存在的理由（2026-09-26 实证）：claude 的 `result` 只在**回合正常收尾**时到达，
   *  而检查点扫描（`snapshotInFlightUsage`）每 30s 就要取一次在途量。此前
   *  `turnUsage` 只由 `result` 喂（`holdResultUsage` 的唯一调用点），于是回合中途
   *  快照恒为 `null` → 进程被杀时该回合消耗**整笔丢失**（实测三回合 1.35 亿上行
   *  token 无账）。逐帧喂在途槽后，中途快照即有真实数据。
   *
   *  只被 `snapshot()` 读取，**永不进 `finish()` 的结算行** —— 结算行的口径是
   *  「引擎汇报值」，在途帧是同一批调用的另一个视角，掺进去就是双计。 */
  private inFlight: UsageBreakdown | undefined;
  private inFlightCalls = 0;
  private inFlightModels = new Map<string, { b: UsageBreakdown; calls: number }>();

  /** 开账（归零）：回合起跑时调用。 */
  reset(): void {
    this.acc = undefined;
    this.held = undefined;
    this.heldCalls = 0;
    this.heldCallsEstimated = false;
    this.ctx = undefined;
    this.calls = 0;
    this.callsEstimated = false;
    this.toolCalls = 0;
    this.models.clear();
    this.heldModels.clear();
    this.clearInFlight();
  }

  /** 分账记账（**同一次调用喂同一个已归一三元组**给总量与分账，别处不许各加一遍）。 */
  private static credit(into: Map<string, { b: UsageBreakdown; calls: number }>, model: string, b: UsageBreakdown, calls: number): void {
    const cur = into.get(model);
    if (!cur) into.set(model, { b: { ...b }, calls });
    else {
      cur.b = addBreakdown(cur.b, b);
      cur.calls += calls;
    }
  }

  /** 分账槽 → `modelSegments` 入参（段序/零值过滤的规则只在 `modelSegments` 一份）。 */
  private static entriesOf(map: ReadonlyMap<string, { b: UsageBreakdown; calls: number }>): ReadonlyArray<{ model: string; breakdown: UsageBreakdown | undefined; calls?: number }> {
    return [...map].map(([model, v]) => ({ model, breakdown: v.b, calls: v.calls }));
  }

  /** 多份分账条目**同名合并成一条** —— `add` 与 `hold` 两槽可能对同一模型各记一笔，
   *  直接拼接会产出同名重复段（下游按名归并能容忍，但落盘 JSON 会重复键名，
   *  diff/审计看着像两笔不同模型的账）。 */
  private static mergeEntries(
    lists: ReadonlyArray<ReadonlyArray<{ model: string; breakdown: UsageBreakdown | undefined; calls?: number }>>,
  ): Array<{ model: string; breakdown: UsageBreakdown | undefined; calls?: number }> {
    const merged = new Map<string, { model: string; breakdown: UsageBreakdown | undefined; calls: number }>();
    for (const list of lists) {
      for (const e of list) {
        const cur = merged.get(e.model);
        if (!cur) merged.set(e.model, { model: e.model, breakdown: e.breakdown, calls: e.calls ?? 0 });
        else merged.set(e.model, { model: e.model, breakdown: addBreakdown(cur.breakdown, e.breakdown), calls: cur.calls + (e.calls ?? 0) });
      }
    }
    return [...merged.values()];
  }

  /** 三元组进账。**入口先做一次幂等归一** —— 调用方喂进来的可能是「未归一」的原始差值
   *  （第三方端点 `cached > input` 的形态）。不归一就与已归一的历史相加，出口那次归一
   *  会把对方已含的 cache **再加一遍**（归一对加法不成立，见 `normalizeBreakdown`）；
   *  且 `snapshot()` 不走出口归一 → 快照与结算行口径分叉。
   *  已归一值过这里零成本（`cached ≤ input` 必不触发），故对所有调用方无条件安全。 */
  add(b: UsageBreakdown | undefined, opts?: { calls?: number; callsEstimated?: boolean; model?: string; toolCalls?: number }): void {
    if (b && !isZeroBreakdown(b)) {
      const nb = normalizeBreakdown(b);
      this.acc = addBreakdown(this.acc, nb);
      // 同一份已归一三元组同时进分账 —— 「各段之和 ≡ 总量」不是靠调用方自觉。
      if (opts?.model) TurnUsageAccumulator.credit(this.models, opts.model, nb, opts.calls ?? 0);
    } else if (opts?.model && opts?.calls) {
      // **只计数、不带三元组**的喂（claude workflow 成员调用数估算：成员的 token 已由
      // 引擎经 `result.modelUsage` 差分收账，再喂 token 必双计 —— 这里只补 calls 且
      // 保住模型归属；段按「零 token 但有 calls」在 `modelSegments` 保留）。
      TurnUsageAccumulator.credit(this.models, opts.model, ZERO_BREAKDOWN, opts.calls);
    }
    if (opts?.calls) {
      this.calls += opts.calls;
      if (opts.callsEstimated) this.callsEstimated = true;
    }
    if (opts?.toolCalls) this.toolCalls += opts.toolCalls;
  }

  /** 三桶互斥原始事实进账（唯一入口：内部相加 + 无条件归一）。 */
  addRaw(raw: RawTokenBuckets, opts?: { calls?: number; callsEstimated?: boolean; model?: string; toolCalls?: number }): void {
    this.add(bucketsToBreakdown(raw), opts);
  }

  /** 只读在途槽（**不含** `acc` / 挂起池）—— 给 ClaudeAdapter 的 resume
   *  首帧基线修复取「本回合逐调用帧真实量」。累计帧到达时 `clearInFlight`
   *  会同步清空，故调用点必须在 clear 之前取值。返回副本，调用方不得改写。 */
  peekInFlight(): {
    total: UsageBreakdown;
    calls: number;
    byModel: Array<{ model: string; breakdown: UsageBreakdown; calls: number }>;
  } | undefined {
    if (isZeroBreakdown(this.inFlight) && this.inFlightCalls === 0) return undefined;
    return {
      total: { ...(this.inFlight ?? ZERO_BREAKDOWN) },
      calls: this.inFlightCalls,
      byModel: [...this.inFlightModels].map(([model, v]) => ({
        model,
        breakdown: { ...v.b },
        calls: v.calls,
      })),
    };
  }

  /** **在途**记账：帧流里已确认发生、但引擎尚未用累计帧汇报的量。
   *
   *  调用方**必须自行去重**（同一批调用的多个帧只能喂一次）—— 累计器的契约是
   *  「喂进来的就是增量」，它无从分辨重复帧。claude 侧按 `message.id` 去重
   *  （同一次 API 调用的 thinking/text/tool_use 多块共用同一份 usage）。
   *
   *  只影响 `snapshot()`；`finish()` 不看这一槽（见 `inFlight` 字段注释）。 */
  addInFlight(b: UsageBreakdown | undefined, opts?: { calls?: number; model?: string }): void {
    if (b && !isZeroBreakdown(b)) {
      const nb = normalizeBreakdown(b);
      this.inFlight = addBreakdown(this.inFlight, nb);
      if (opts?.model) TurnUsageAccumulator.credit(this.inFlightModels, opts.model, nb, opts.calls ?? 0);
    }
    if (opts?.calls) this.inFlightCalls += opts.calls;
  }

  /** 累计帧到达：清空在途槽（该批调用已由累计帧正式汇报，再留在途槽就是双计）。
   *  幂等 —— 重复调用无副作用。 */
  clearInFlight(): void {
    this.inFlight = undefined;
    this.inFlightCalls = 0;
    this.inFlightModels.clear();
  }

  /** 会话累计型引擎：一次真实调用的**增量**（适配器已自行差分）进账。 */
  addDelta(delta: UsageBreakdown, opts?: { calls?: number; callsEstimated?: boolean; model?: string }): void {
    this.add(delta, opts);
  }

  /** 逐调用计数 +1（真实逐 step 信号的引擎用）。 */
  bumpCalls(n = 1, opts?: { estimated?: boolean }): void {
    this.calls += n;
    if (opts?.estimated) this.callsEstimated = true;
  }

  /** 挂起池追加（**不并入**本回合账，等 `finish` 或显式 `takeHeld`）。
   *  与 `add` 同理：**入口先归一**（池的契约是「只存已归一的量」——池里存原始值会
   *  让出口那次归一把已含的 cache 再加一遍）。 */
  hold(b: UsageBreakdown | undefined, opts?: { calls?: number; callsEstimated?: boolean; model?: string }): void {
    if (b && !isZeroBreakdown(b)) {
      const nb = normalizeBreakdown(b);
      this.held = addBreakdown(this.held, nb);
      if (opts?.model) TurnUsageAccumulator.credit(this.heldModels, opts.model, nb, opts.calls ?? 0);
    }
    if (opts?.calls) {
      this.heldCalls += opts.calls;
      // 估算标记同样要跟到挂起池 —— 否则并入结算行时会静默丢掉「calls 是估算值」，
      // 估算数字被当真实数据（与 `add` 的 callsEstimated 同一契约）。
      if (opts.callsEstimated) this.heldCallsEstimated = true;
    }
  }

  /** 挂起池**只读**（不得调用会清槽的 `takeHeld`）。 */
  peekHeld(): UsageBreakdown | undefined {
    return this.held ? { ...this.held } : undefined;
  }

  /** 取走挂起池并清空（幂等：取后再取为 `undefined`）。分账挂起槽同步清空。 */
  takeHeld(): UsageBreakdown | undefined {
    const h = this.held;
    this.held = undefined;
    this.heldCalls = 0;
    this.heldCallsEstimated = false;
    this.heldModels.clear();
    return h;
  }

  /** 本回合已进账（**不含**挂起池）。 */
  peek(): UsageBreakdown | undefined {
    return this.acc ? { ...this.acc } : undefined;
  }

  /** 上下文水位（只存不参与算术）。`undefined` = 引擎未上报，不建键。 */
  setContext(ctx: { used?: number; max?: number } | undefined): void {
    this.ctx = ctx && (ctx.used != null || ctx.max != null) ? { ...ctx } : undefined;
  }

  /** 是否完全无进账（含挂起池）—— 适配器据此决定要不要发 `turn.ended.usage`。 */
  isEmpty(): boolean {
    return isZeroBreakdown(this.acc) && isZeroBreakdown(this.held) && this.calls === 0;
  }

  /**
   * 在途快照 —— 与 `finish()` **同源构造**。纯只读，永不消费挂起池。
   * 零累计且零调用返回 `null`（`SessionManager` 把全零快照当无数据丢弃）。
   *
   *  **`acc` 与在途槽相加**（两者结构上互斥，不重复）：`acc` 是引擎累计帧已汇报
   *  的部分，在途槽是**最后一个累计帧之后**新到的帧 —— 适配器在每次累计帧到达时
   *  调 `clearInFlight()`，故在途槽恒只含「尚未汇报」的那段。相加即得
   *  「本回合到此刻为止的真实消耗」，这是回合中途被杀的**唯一**账源。
   *  结算行（`finish`）**不看在途槽** —— 它的口径是引擎汇报值，掺入帧流视角就是双计。
   */
  snapshot(opts?: { includeHeld?: boolean }): InFlightUsageSnapshot | null {
    const withHeld = opts?.includeHeld !== false;
    const total = addBreakdown(addBreakdown(this.acc, withHeld ? this.held : undefined), this.inFlight);
    const calls = this.calls + (withHeld ? this.heldCalls : 0) + this.inFlightCalls;
    const segs = modelSegments(
      TurnUsageAccumulator.mergeEntries([
        TurnUsageAccumulator.entriesOf(this.models),
        ...(withHeld ? [TurnUsageAccumulator.entriesOf(this.heldModels)] : []),
        TurnUsageAccumulator.entriesOf(this.inFlightModels),
      ]),
    );
    return snapshotFromBreakdown(total, calls, this.ctx?.used, segs, this.toolCalls);
  }

  /**
   * 收尾结算行。默认把挂起池并入并清空。
   * 完全无进账且无调用 → `undefined`（适配器不再发 `usage` 键）。
   */
  finish(opts?: { takeHeld?: boolean; apiCalls?: number; apiCallsEstimated?: boolean }): UsageInfo | undefined {
    const takeHeld = opts?.takeHeld !== false;
    // 必须先读 heldCalls 再 takeHeld —— takeHeld() 会就地清空挂起池计数，
    // 顺序反了会把挂起期（后台子代理 / 等待注入）的调用次数静默丢掉。
    // 分账挂起槽同理（takeHeld 一并清），**读的时机与 heldCalls 一致**：
    // `takeHeld:false` 的语义是「并入但保留池」（`peekHeld` 进总量），
    // 段必须照抄这个语义，否则 Σ段 ≠ 总量。
    const heldCalls = this.heldCalls;
    const heldEstimated = this.heldCallsEstimated; // 同 heldCalls：takeHeld 会一并清掉
    const heldSegEntries = TurnUsageAccumulator.entriesOf(this.heldModels);
    const held = takeHeld ? this.takeHeld() : this.peekHeld();
    const total = addBreakdown(this.acc, held);
    const calls = opts?.apiCalls ?? this.calls + (takeHeld ? heldCalls : this.heldCalls);
    // `calls` 在两种模式下都含挂起池（`this.calls + (takeHeld ? heldCalls : this.heldCalls)`），
    // 故估算标记也必须**对称**地含挂起池 —— 否则 `takeHeld:false` 会把「估算值」当真实数据
    // （Opus 复核指出；当前无生产调用方，属潜伏不一致）。
    const estimated = opts?.apiCallsEstimated ?? (this.callsEstimated || heldEstimated);
    if (isZeroBreakdown(total) && !calls && this.toolCalls === 0) return undefined;
    return usageFromBreakdown(total, {
      apiCalls: calls,
      apiCallsEstimated: estimated,
      contextUsed: this.ctx?.used,
      contextMax: this.ctx?.max,
      byModel: modelSegments(TurnUsageAccumulator.mergeEntries([TurnUsageAccumulator.entriesOf(this.models), heldSegEntries])),
      toolCalls: this.toolCalls,
    });
  }
}
