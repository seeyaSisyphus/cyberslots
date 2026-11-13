/**
 * 一条 assistant 响应的用量是否**计一次调用**（纯函数）。
 *
 * 为什么要有这条判定：Pi 在中止/出错时也会发一条 `message_end`，但那条的 `usage` 是
 * **全零**。若照单收下，`apiCalls` 会虚增、每回合的均价被摊薄，用量面板于是显示
 * 「花了 3 次调用的钱，做了 1 次事」。
 *
 * 判定用 `breakdown` 而不是原始字段：`bucketsToBreakdown` 已经把 cacheRead / cacheWrite
 * 折进 `inputTokens`（三桶互斥求和），所以「只有缓存命中、input 为 0」的真调用**仍会**
 * 被算进 `inputTokens` —— 若有人把它「简化」成只看 `usage.input > 0`，缓存命中的调用会被
 * 静默漏计。这条规则由 `piTurnAccounting.test.ts` 里那条 cache-only 用例钉住。
 */
import { bucketsToBreakdown, type UsageBreakdown } from '../turnUsage';
import { piUsageBuckets, piUsageCost, piUsageTotals, type PiUsage } from './piProtocol';

export interface PiMessageUsage {
  /** 本帧是否计一次 API 调用（全零帧 = 中止/错误，不计）。 */
  countable: boolean;
  /** 计入 `turnUsage` 的三桶（不可计时为 undefined）。 */
  breakdown?: UsageBreakdown;
  /** 上下文水位口径的总 token（不可计时为 undefined）。 */
  totals?: { billedInput: number; total: number };
  /** 本帧自报费用（缺省 undefined —— 不编造 0）。 */
  costUsd?: number;
}

export function piMessageUsage(usage: PiUsage | undefined): PiMessageUsage {
  const buckets = piUsageBuckets(usage);
  const breakdown = buckets ? bucketsToBreakdown(buckets) : undefined;
  const countable = !!breakdown && (breakdown.inputTokens > 0 || breakdown.outputTokens > 0);
  if (!countable) return { countable: false };
  const totals = piUsageTotals(usage);
  const costUsd = piUsageCost(usage);
  return {
    countable: true,
    ...(breakdown === undefined ? {} : { breakdown }),
    ...(totals === undefined ? {} : { totals }),
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}
