/**
 * antigravityPromptUsage — 回合结束时的用量归一（P3 第十五刀）。
 *
 * 从 `awaitTurn` 搬出两段纯计算：
 *   · 上下文占用回退：旧 agy 没有 `usage_update` 时，取 `PromptResponse.usage.inputTokens`；
 *     agy 1.5.8 起由适配器优先采用 `usage_update.used/size`，避免把多次模型调用的累计输入
 *     误当成当前上下文水位。
 *   · 回合用量：`usageFromBreakdown` + `apiCalls = 1 + 去重工具调用数`（标 `apiCallsEstimated`：
 *     agy 不报调用次数，这是估算）。
 */
import type { UsageInfo } from '@shared/types';

import { acpCumulativeBreakdown } from '../acp/acpWire';
import { estimateApiCalls, usageFromBreakdown } from '../turnUsage';

export interface PromptTurnUsage {
  /** 旧协议回退的上下文占用；窗口上限由 agy 1.5.8+ 的 usage_update.size 提供。 */
  contextUsed?: number;
  /** 可直接喂给 `feedUsage` 的回合用量；引擎没报 usage 时为 undefined。 */
  usage?: UsageInfo;
}

export function buildPromptTurnUsage(
  /** ACP `PromptResponse`（或任意带 `usage` 的载荷）；字段按 wire 实际形状宽松读取。 */
  response: { usage?: unknown },
  dedupToolCalls: number,
): PromptTurnUsage {
  const out: PromptTurnUsage = {};
  const raw = response.usage;
  if (raw !== null && typeof raw === 'object' && 'inputTokens' in raw) {
    const rawInput = (raw as { inputTokens?: unknown }).inputTokens;
    if (typeof rawInput === 'number' && Number.isFinite(rawInput)) {
      const rounded = Math.round(rawInput);
      if (rounded > 0) out.contextUsed = rounded;
    }
  }
  const breakdown = acpCumulativeBreakdown(response);
  if (breakdown) {
    out.usage = usageFromBreakdown(breakdown, {
      apiCalls: estimateApiCalls(dedupToolCalls),
      apiCallsEstimated: true,
    });
  }
  return out;
}
