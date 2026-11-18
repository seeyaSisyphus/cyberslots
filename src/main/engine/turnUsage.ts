/**
 * turnUsage — 回合用量累积、口径归一与 `UsageInfo` 构造的兼容门面（由 K3 UsageKernel 驱动）。
 *
 * 所有纯数学归一、累计回退检测（`supportsNegativeResetDetection`）、缓存口径
 * （`rawInputIncludesCache`）、近似字符估算兜底（`allowApproxFallback`）、子代理合账
 * （`foldSubagentIntoParent`）及状态机归约均收敛于 `ir/usageKernel.ts`；本文件保留
 * 既有导出签名并在 `TurnUsageAccumulator` 内委托 `UsageKernelController`。
 */

import type { UsageInfo } from '@shared/types';
import type { InFlightUsageSnapshot } from './EngineAdapter';
import {
  DEFAULT_USAGE_KERNEL_PROFILE,
  UsageKernelController,
  ZERO_BREAKDOWN,
  addBreakdown,
  approxUsage,
  breakdownOf,
  bucketsToBreakdown,
  diffBreakdown,
  diffCumulative,
  estimateApiCalls,
  estimateTokens,
  isZeroBreakdown,
  modelSegments,
  normalizeBreakdown,
  snapshotFromBreakdown,
  usageFromBreakdown,
  type RawTokenBuckets,
  type UsageBreakdown,
  type UsageExtras,
  type UsageKernelSignal,
} from './ir/usageKernel';
import type { UsageKernelProfile } from './ir/protocolProfile';
import type { ShadowDualRunComparator } from './ir/shadowComparator';
import type { CanonicalFrame } from './ir/types';

export {
  ZERO_BREAKDOWN,
  addBreakdown,
  approxUsage,
  breakdownOf,
  bucketsToBreakdown,
  diffBreakdown,
  diffCumulative,
  estimateApiCalls,
  estimateTokens,
  isZeroBreakdown,
  modelSegments,
  normalizeBreakdown,
  snapshotFromBreakdown,
  usageFromBreakdown,
  type RawTokenBuckets,
  type UsageBreakdown,
  type UsageExtras,
};

/**
 * 把一份已成型的 `UsageInfo` 整份喂进账（`add` / `hold` 两槽共用一套算法）。
 */
export function feedUsage(
  acc: TurnUsageAccumulator,
  usage: UsageInfo | undefined,
  opts?: { mode?: 'add' | 'hold'; model?: string; callsEstimated?: boolean },
): void {
  if (!usage) return;
  const mode = opts?.mode ?? 'add';
  const feed = (b: UsageBreakdown | undefined, o: { calls?: number; model?: string; callsEstimated?: boolean }): void => {
    if (mode === 'hold') acc.hold(b, { calls: o.calls, callsEstimated: o.callsEstimated, model: o.model });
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

export interface TurnUsageAccumulatorOptions {
  profile?: UsageKernelProfile;
  emit?: ((frame: CanonicalFrame) => void) | { ingest(frame: CanonicalFrame): void };
  shadow?: ShadowDualRunComparator;
  clock?: { now: () => number };
}

/**
 * 单回合用量账 —— 委托 `UsageKernelController`（K3 共享语义内核）。
 */
export class TurnUsageAccumulator {
  readonly controller: UsageKernelController;

  constructor(opts?: TurnUsageAccumulatorOptions) {
    this.controller = new UsageKernelController(
      opts?.profile ?? DEFAULT_USAGE_KERNEL_PROFILE,
      opts?.emit,
      opts?.clock,
      opts?.shadow,
    );
  }

  submitSignal(signal: UsageKernelSignal) {
    return this.controller.submit(signal);
  }

  reset(): void {
    this.controller.submit({ kind: 'usage.control', op: 'reset-turn', preserveHeld: false });
  }

  add(
    b: UsageBreakdown | undefined,
    opts?: { calls?: number; callsEstimated?: boolean; model?: string; toolCalls?: number },
  ): void {
    this.controller.submit({
      kind: 'usage.sample',
      lane: 'main-step',
      mode: 'acc',
      ...(b !== undefined ? { breakdown: b } : {}),
      ...(opts?.calls !== undefined ? { calls: opts.calls } : {}),
      ...(opts?.callsEstimated !== undefined ? { callsEstimated: opts.callsEstimated } : {}),
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
      ...(opts?.toolCalls !== undefined ? { toolCalls: opts.toolCalls } : {}),
    });
  }

  addRaw(
    raw: RawTokenBuckets,
    opts?: { calls?: number; callsEstimated?: boolean; model?: string; toolCalls?: number },
  ): void {
    this.controller.submit({
      kind: 'usage.sample',
      lane: 'main-step',
      mode: 'acc',
      raw,
      ...(opts?.calls !== undefined ? { calls: opts.calls } : {}),
      ...(opts?.callsEstimated !== undefined ? { callsEstimated: opts.callsEstimated } : {}),
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
      ...(opts?.toolCalls !== undefined ? { toolCalls: opts.toolCalls } : {}),
    });
  }

  peekInFlight():
    | {
        total: UsageBreakdown;
        calls: number;
        byModel: Array<{ model: string; breakdown: UsageBreakdown; calls: number }>;
      }
    | undefined {
    const s = this.controller.currentState;
    if (isZeroBreakdown(s.inFlight) && s.inFlightCalls === 0) return undefined;
    return {
      total: { ...(s.inFlight ?? ZERO_BREAKDOWN) },
      calls: s.inFlightCalls,
      byModel: Object.entries(s.inFlightModels).map(([model, v]) => ({
        model,
        breakdown: { ...v.b },
        calls: v.calls,
      })),
    };
  }

  addInFlight(b: UsageBreakdown | undefined, opts?: { calls?: number; model?: string }): void {
    this.controller.submit({
      kind: 'usage.sample',
      lane: 'main-step',
      mode: 'in-flight',
      ...(b !== undefined ? { breakdown: b } : {}),
      ...(opts?.calls !== undefined ? { calls: opts.calls } : {}),
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
    });
  }

  clearInFlight(): void {
    this.controller.submit({ kind: 'usage.control', op: 'clear-in-flight' });
  }

  addDelta(delta: UsageBreakdown, opts?: { calls?: number; callsEstimated?: boolean; model?: string }): void {
    this.add(delta, opts);
  }

  bumpCalls(n = 1, opts?: { estimated?: boolean }): void {
    this.add(undefined, { calls: n, callsEstimated: opts?.estimated });
  }

  hold(b: UsageBreakdown | undefined, opts?: { calls?: number; callsEstimated?: boolean; model?: string }): void {
    this.controller.submit({
      kind: 'usage.sample',
      lane: 'main-step',
      mode: 'held',
      ...(b !== undefined ? { breakdown: b } : {}),
      ...(opts?.calls !== undefined ? { calls: opts.calls } : {}),
      ...(opts?.callsEstimated !== undefined ? { callsEstimated: opts.callsEstimated } : {}),
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
    });
  }

  peekHeld(): UsageBreakdown | undefined {
    const h = this.controller.currentState.held;
    return h ? { ...h } : undefined;
  }

  takeHeld(): UsageBreakdown | undefined {
    const h = this.peekHeld();
    this.controller.submit({ kind: 'usage.control', op: 'take-held' });
    return h;
  }

  peek(): UsageBreakdown | undefined {
    const a = this.controller.currentState.acc;
    return a ? { ...a } : undefined;
  }

  setContext(ctx: { used?: number; max?: number } | undefined): void {
    this.controller.submit({
      kind: 'usage.control',
      op: 'set-context',
      used: ctx?.used,
      max: ctx?.max,
      replace: true,
    });
  }

  isEmpty(): boolean {
    const s = this.controller.currentState;
    return isZeroBreakdown(s.acc) && isZeroBreakdown(s.held) && s.calls === 0;
  }

  snapshot(opts?: { includeHeld?: boolean }): InFlightUsageSnapshot | null {
    return this.controller.snapshot(opts);
  }

  finish(opts?: { takeHeld?: boolean; apiCalls?: number; apiCallsEstimated?: boolean }): UsageInfo | undefined {
    return this.controller.finish(opts);
  }
}
