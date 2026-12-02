/**
 * turnStatsViewModel — 桌面与移动端 TurnStats 共享统计行派生真源（契约 24 / 契约 86）。
 *
 * 统一两侧原本重复的 token 归一（`normalizeTurnUsage`）、缓存命中率、t/s 输出速率
 * （仅按 `outputDurationMs ?? apiDurationMs > 500`）、中止前缀与统计口径
 * tooltip（`hintKind`）。布局排版（桌面单行拼接 vs 移动两行自适应折行）留各端渲染层。
 */
import { shouldShowTurnTokens } from './engineCapabilities';
import { fmtCostNative, fmtDurationShort, fmtElapsed, fmtTokens } from './format';
import { isUserStoppedTurn } from './turnFold';
import { normalizeTurnUsage } from './usageSummary';

export interface TurnStatsUsageInput {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  contextUsed?: number;
  approx?: boolean;
  untimedOutputTokens?: number;
  untimedSubagentOutputTokens?: number;
}

export interface DeriveTurnStatsInput {
  usage?: TurnStatsUsageInput;
  engine?: string;
  durationMs?: number;
  outputDurationMs?: number;
  apiDurationMs?: number;
  stopReason?: string;
  turnCost?: { cost: number; currency: 'usd' | 'cny' };
  stoppedLabel: string;
  /** 用时格式化器：桌面端传 `fmtElapsed`（12.3s / 3m 12s），移动端传 `fmtDurationShort`。 */
  formatDuration?: (ms: number) => string;
  /** 是否在行内拼接费用（桌面端显式内联，移动端仅在信息卡展开）。 */
  includeCostInInline?: boolean;
  /** 当 usage.approx=true 时非 kimi 引擎是否仍回退显示 contextUsed（桌面端历史口径为 true，移动端为 false）。 */
  allowApproxContext?: boolean;
}

export type TurnStatsHintKind = 'tokens' | 'ctx' | undefined;

export interface TurnStatsViewModel {
  tokenParts: string[];
  metaParts: string[];
  inlineParts: string[];
  hintKind: TurnStatsHintKind;
}

export function deriveTurnStatsViewModel(input: DeriveTurnStatsInput): TurnStatsViewModel {
  const {
    usage: u,
    engine,
    durationMs,
    outputDurationMs,
    apiDurationMs,
    stopReason,
    turnCost,
    stoppedLabel,
    formatDuration = fmtElapsed,
    includeCostInInline = false,
    allowApproxContext = true,
  } = input;

  const normalized = u ? normalizeTurnUsage(u) : undefined;
  const showTokens = allowApproxContext
    ? shouldShowTurnTokens(engine, u?.approx)
    : !u?.approx && shouldShowTurnTokens(engine, u?.approx);

  const tokenParts: string[] = [];
  let hintKind: TurnStatsHintKind;

  if (showTokens && normalized && normalized.input > 0) {
    const cachePct =
      normalized.cached > 0 ? ` (${((normalized.cached / normalized.input) * 100).toFixed(1)}%)` : '';
    tokenParts.push(`↑ ${fmtTokens(normalized.input)}${cachePct}`);
    hintKind = 'tokens';
  } else if (showTokens && u?.contextUsed != null && u.contextUsed > 0) {
    tokenParts.push(`↑ ${fmtTokens(u.contextUsed)}`);
    hintKind = 'ctx';
  }

  if (showTokens && !u?.approx) {
    if (u?.outputTokens != null && u.outputTokens > 0) {
      tokenParts.push(`↓ ${fmtTokens(u.outputTokens)}`);
      // t/s 只按 LLM 实际输出流或引擎实测模型流耗时；不可测不得回退墙钟冒算（契约 412），
      // 并扣除未计时的下行 token 子集（避免未计时步骤/子代理污染速率）。
      const hasExplicitOutputDuration =
        typeof outputDurationMs === 'number' && Number.isFinite(outputDurationMs);
      const rateMs = hasExplicitOutputDuration ? outputDurationMs : apiDurationMs;
      if (typeof rateMs === 'number' && Number.isFinite(rateMs) && rateMs > 500) {
        const excludedUntimed = hasExplicitOutputDuration
          ? (u.untimedSubagentOutputTokens ?? 0)
          : (u.untimedOutputTokens ?? 0);
        const safeUntimed =
          typeof excludedUntimed === 'number' && Number.isFinite(excludedUntimed) && excludedUntimed > 0
            ? excludedUntimed
            : 0;
        const rateOutput = Math.max(0, u.outputTokens - safeUntimed);
        if (rateOutput > 0) {
          tokenParts.push(`${(rateOutput / (rateMs / 1000)).toFixed(1)} t/s`);
        }
      }
    }
  }

  const metaParts: string[] = [];
  const stopped = isUserStoppedTurn(stopReason);
  if (stopped) metaParts.push(stoppedLabel);
  const durationText = durationMs ? formatDuration(durationMs) : undefined;
  if (durationText) metaParts.push(durationText);

  const inlineParts: string[] = [...tokenParts];
  if (durationText) inlineParts.push(durationText);
  if (includeCostInInline && turnCost && turnCost.cost > 0) {
    inlineParts.push(fmtCostNative(turnCost.cost, turnCost.currency));
  }
  if (stopped) inlineParts.unshift(stoppedLabel);

  return { tokenParts, metaParts, inlineParts, hintKind };
}

export { fmtDurationShort, fmtElapsed };
