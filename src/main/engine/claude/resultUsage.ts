/**
 * Claude `result` 用量归一 — 适配器之外的叶子模块（契约 448/452：体量棘轮只减不增）。
 *
 * 这里只做纯算术与形状归一，不认识协议事件、不碰适配器状态：
 *   · `modelUsage` 是**进程累计**（契约 218，必须按帧差分）；
 *   · `model_usage_since_last_result` 是 2.1.311 的**逐 result 增量**（对 results
 *     求和，不要拿累计相减）—— 在场时优先用它，缺席才走差分。
 *
 * 2.1.311 二进制 schema 原文：该字段是「本进程自上一个 result 以来」各模型用量与
 * 费用、覆盖与 `modelUsage` 相同的调用；`{}` = 本 result 没有计数；缺席 = 不支持 /
 * 非 stream-json / 错误 result；跨进程不携带。
 */

import type { UsageInfo } from '@shared/types';
import { stripGatewaySegments } from '@shared/modelName';

import {
  addBreakdown,
  addCumulativeDelta,
  breakdownOf,
  bucketsToBreakdown,
  bucketsToCumulative,
  cumulativeOf,
  diffCumulative,
  isZeroBreakdown,
  isZeroCumulative,
  modelSegments,
  TurnUsageAccumulator,
  usageFromBreakdown,
  ZERO_BREAKDOWN,
  type CumulativeUsageSnapshot,
  type UsageBreakdown,
} from '../turnUsage';
import { claudeModelBaseId } from './resolveClaude';

export interface ModelUsageMap {
  [model: string]: Record<string, unknown> | undefined;
}

export interface UsageEntry {
  model: string;
  breakdown: UsageBreakdown;
}

/** `inputTokens` 等字段 → 三桶互斥原始值 → 已归一二元组（口径唯一入口）。 */
export function readModelBreakdown(mu: Record<string, unknown> | undefined): UsageBreakdown {
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return bucketsToBreakdown({
    input: n(mu?.inputTokens),
    cacheRead: n(mu?.cacheReadInputTokens),
    cacheWrite: n(mu?.cacheCreationInputTokens),
    output: n(mu?.outputTokens),
  });
}

/** 读出进程累计型号用量快照（只可进差分/水位推进，禁止混入增量求和）。 */
export function readModelCumulative(mu: Record<string, unknown> | undefined): CumulativeUsageSnapshot {
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return bucketsToCumulative({
    input: n(mu?.inputTokens),
    cacheRead: n(mu?.cacheReadInputTokens),
    cacheWrite: n(mu?.cacheCreationInputTokens),
    output: n(mu?.outputTokens),
  });
}

/**
 * 一次 `result` 的逐模型增量条目。
 *
 * - 增量在场：直接采增量；`modelUsage` 只推进基线（后续帧偶发缺字段时差分仍正确）。
 * - 增量缺席：维持契约 218 的累计差分；`resumeBaselinePending` 时只种基线不产账。
 * - `emptyDeltaWithUsage` = 增量 `{}` 但 `result.usage` 有量（协议自相矛盾），
 *   由调用方留痕并按帧流/主线程兜底。
 */
export function collectUsageEntries(opts: {
  modelUsage: ModelUsageMap;
  usageDelta: ModelUsageMap;
  hasDelta: boolean;
  baseline: Map<string, CumulativeUsageSnapshot>;
  resumeBaselinePending: boolean;
  resultHasUsage: boolean;
  supportsNegativeResetDetection?: boolean;
}): { entries: UsageEntry[]; emptyDeltaWithUsage: boolean } {
  const entries: UsageEntry[] = [];
  if (opts.hasDelta) {
    // 增量与累计**同时**推进水位：累计停更（代理缓存/丢字段）时，直接用累计会把
    // 已计入增量的调用在下一帧差分里再记一遍。水位取两者较大值 —— 宁可少计一次，
    // 也绝不双计（契约 213/426 的容错方向）。
    const ids = new Set([...Object.keys(opts.modelUsage), ...Object.keys(opts.usageDelta)]);
    for (const id of ids) {
      const delta = readModelBreakdown(opts.usageDelta[id]);
      const cumulative = id in opts.modelUsage ? readModelCumulative(opts.modelUsage[id]) : undefined;
      if (!isZeroBreakdown(delta)) entries.push({ model: id, breakdown: delta });
      const synthetic = addCumulativeDelta(opts.baseline.get(id), delta);
      const next = cumulative ? maxCumulative(cumulative, synthetic) : synthetic;
      if (!isZeroCumulative(next)) opts.baseline.set(id, next);
    }
    return { entries, emptyDeltaWithUsage: entries.length === 0 && opts.resultHasUsage };
  }
  const allowReset = opts.supportsNegativeResetDetection ?? true;
  for (const [id, mu] of Object.entries(opts.modelUsage)) {
    const cur = readModelCumulative(mu);
    const breakdown = opts.resumeBaselinePending ? ZERO_BREAKDOWN : diffCumulative(opts.baseline.get(id), cur, allowReset);
    opts.baseline.set(id, cur);
    if (!isZeroBreakdown(breakdown)) entries.push({ model: id, breakdown });
  }
  return { entries, emptyDeltaWithUsage: false };
}

/**
 * ContextRing 窗口来源：累计优先，增量补缺。
 * 代理剥掉累计、或累计条目缺 `contextWindow` 时，同键取增量的窗口（JSON 的键不会
 * 显式写 undefined，但 `mu` 整条缺席/为 null 时仍需兜底）。
 */
export function mergeWindowUsage(modelUsage: ModelUsageMap, usageDelta: ModelUsageMap, hasDelta: boolean): ModelUsageMap {
  if (!hasDelta) return modelUsage;
  const merged: ModelUsageMap = { ...usageDelta };
  for (const [id, mu] of Object.entries(modelUsage)) {
    const prev = merged[id];
    const next: Record<string, unknown> = { ...prev, ...mu };
    if (next.contextWindow == null && prev?.contextWindow != null) next.contextWindow = prev.contextWindow;
    merged[id] = next;
  }
  return merged;
}

/** 模型身份键（剥变体后缀 / 网关前缀 + 小写）—— 分账、帧归属、窗口匹配共用。 */
export function callMatchKey(model: string): string {
  return stripGatewaySegments(claudeModelBaseId(model))
    .toLowerCase()
    .replace(/^.*\//, '');
}

export interface InFlightUsage {
  total: UsageBreakdown;
  calls: number;
  byModel: Array<{ model: string; breakdown: UsageBreakdown; calls: number }>;
}

export interface ComputeTurnUsageInput {
  entries: UsageEntry[];
  segs: Array<{ model: string; breakdown: UsageBreakdown; calls?: number }>;
  apiCalls: number;
  numTurns: number;
  totalInput: number;
  cacheRead: number;
  output: number;
  resumeBaselinePending: boolean;
  hasCumulativeUsage: boolean;
  resumeInFlight?: InFlightUsage | null;
  deltaInFlight?: InFlightUsage | null;
  hasDelta: boolean;
  windowUsage: ModelUsageMap;
  mainBases: ReadonlySet<string>;
  mainModelFallback: string;
}

/**
 * 一个 `result` 的最终回合账 + ContextRing 窗口。
 *
 * 三条出口的顺序即优先级：resume 首帧帧流 → 增量 `{}` 的帧流兜底 → 条目 Σ
 * （无条目时退 `result.usage`，仅主线程 —— 只向少计方向容错）。
 */
export function computeTurnUsage(input: ComputeTurnUsageInput): { usage: UsageInfo; reportedCw: number } {
  let usage: UsageInfo;
  const frameTotal = input.resumeInFlight?.total;
  const hasFrameUsage = !!frameTotal && !isZeroBreakdown(frameTotal);
  if (input.resumeBaselinePending && (input.hasCumulativeUsage || hasFrameUsage)) {
    if (hasFrameUsage) {
      const actualCalls = Math.max(input.apiCalls, input.resumeInFlight?.calls ?? 0);
      usage = usageFromBreakdown(frameTotal!, {
        apiCalls: actualCalls || undefined,
        byModel: modelSegments(
          (input.resumeInFlight?.byModel ?? []).map((s) => ({ model: s.model, breakdown: s.breakdown, calls: s.calls || undefined })),
        ),
      });
    } else {
      const fallback = breakdownOf(input.totalInput, input.cacheRead, input.output);
      usage = usageFromBreakdown(fallback, {
        apiCalls: input.apiCalls || undefined,
        byModel: !isZeroBreakdown(fallback)
          ? modelSegments([{ model: input.mainModelFallback, breakdown: fallback, calls: input.apiCalls || undefined }])
          : undefined,
      });
    }
  } else if (input.hasDelta && input.entries.length === 0 && input.deltaInFlight && !isZeroBreakdown(input.deltaInFlight.total)) {
    usage = usageFromBreakdown(input.deltaInFlight.total, {
      apiCalls: Math.max(input.apiCalls, input.deltaInFlight.calls) || undefined,
      byModel: modelSegments(
        input.deltaInFlight.byModel.map((s) => ({ model: s.model, breakdown: s.breakdown, calls: s.calls || undefined })),
      ),
    });
  } else {
    const total = input.entries.reduce((acc, e) => addBreakdown(acc, e.breakdown), ZERO_BREAKDOWN);
    usage = input.entries.length
      ? usageFromBreakdown(total, { apiCalls: input.apiCalls || undefined, byModel: modelSegments(input.segs) })
      : usageFromBreakdown(breakdownOf(input.totalInput, input.cacheRead, input.output), { apiCalls: input.numTurns || undefined });
  }

  let fallbackCw = 0;
  let mainCw = 0;
  for (const [id, mu] of Object.entries(input.windowUsage)) {
    const cw = typeof mu?.contextWindow === 'number' && Number.isFinite(mu.contextWindow) ? Math.round(mu.contextWindow) : 0;
    if (cw <= 0) continue;
    fallbackCw = cw;
    if (!mainCw && input.mainBases.has(callMatchKey(id))) mainCw = cw;
  }
  return { usage, reportedCw: mainCw || fallbackCw };
}

/** 逐字段取大（水位只许前进；用于「累计停更 vs 增量已入账」的对账）。 */
function maxCumulative(a: CumulativeUsageSnapshot, b: CumulativeUsageSnapshot): CumulativeUsageSnapshot {
  return cumulativeOf(
    Math.max(a.inputTokens, b.inputTokens),
    Math.max(a.cachedInputTokens, b.cachedInputTokens),
    Math.max(a.outputTokens, b.outputTokens),
  );
}

/**
 * 被吞掉的本地命令 result 可能带增量（官方语义：迟到 title call 等调用落在
 * **下一条 result** 上）。result.usage/num_turns 看不见它们，但增量看得见 ——
 * 吞帧可以，账不能丢：转进后台携带池，由编排层 `takeBackgroundUsage` 冲账。
 */
export function absorbResultDelta(usageDelta: ModelUsageMap | undefined, target: TurnUsageAccumulator): void {
  if (!usageDelta || typeof usageDelta !== 'object') return;
  for (const [model, mu] of Object.entries(usageDelta)) {
    const breakdown = readModelBreakdown(mu);
    if (!isZeroBreakdown(breakdown)) {
      target.add(breakdown, { model, timing: { untimed: 'engine-no-signal' } });
    }
  }
}
