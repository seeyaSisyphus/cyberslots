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
  addCumulativeDelta,
  approxUsage,
  breakdownOf,
  bucketsToBreakdown,
  bucketsToCumulative,
  cumulativeOf,
  diffBreakdown,
  diffCumulative,
  estimateApiCalls,
  estimateTokens,
  isZeroBreakdown,
  isZeroCumulative,
  modelSegments,
  normalizeBreakdown,
  seedCumulativeBeforeDelta,
  snapshotFromBreakdown,
  usageFromBreakdown,
  type CumulativeUsageSnapshot,
  type NormalizedUsageDelta,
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
  addCumulativeDelta,
  approxUsage,
  breakdownOf,
  bucketsToBreakdown,
  bucketsToCumulative,
  cumulativeOf,
  diffBreakdown,
  diffCumulative,
  estimateApiCalls,
  estimateTokens,
  isZeroBreakdown,
  isZeroCumulative,
  modelSegments,
  normalizeBreakdown,
  seedCumulativeBeforeDelta,
  snapshotFromBreakdown,
  usageFromBreakdown,
  type CumulativeUsageSnapshot,
  type NormalizedUsageDelta,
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
  opts?: { mode?: 'add' | 'hold'; model?: string; callsEstimated?: boolean; turnId?: number },
): void {
  if (!usage) return;
  const mode = opts?.mode ?? 'add';
  const feed = (
    b: UsageBreakdown | undefined,
    o: { calls?: number; model?: string; callsEstimated?: boolean },
  ): void => {
    const withTurn = { ...o, ...(opts?.turnId !== undefined ? { turnId: opts.turnId } : {}) };
    if (mode === 'hold') acc.hold(b, withTurn);
    else acc.add(b, withTurn);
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

  openTurn(turnId: number, opts?: { clearBaseline?: boolean; preserveHeld?: boolean }): void {
    this.controller.submit({
      kind: 'usage.control',
      op: 'turn-started',
      turnId,
      ...(opts?.clearBaseline !== undefined ? { clearBaseline: opts.clearBaseline } : {}),
      ...(opts?.preserveHeld !== undefined ? { preserveHeld: opts.preserveHeld } : {}),
    });
  }

  hasOpenTurn(turnId: number): boolean {
    return this.controller.currentState.turnSlots?.[turnId] !== undefined;
  }

  private slotView(turnId?: number) {
    const s = this.controller.currentState;
    return turnId !== undefined && s.turnSlots?.[turnId] ? s.turnSlots[turnId]! : s;
  }

  add(
    b: UsageBreakdown | undefined,
    opts?: { calls?: number; callsEstimated?: boolean; model?: string; toolCalls?: number; turnId?: number },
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
      ...(opts?.turnId !== undefined ? { turnId: opts.turnId } : {}),
    });
  }

  addRaw(
    raw: RawTokenBuckets,
    opts?: { calls?: number; callsEstimated?: boolean; model?: string; toolCalls?: number; turnId?: number },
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
      ...(opts?.turnId !== undefined ? { turnId: opts.turnId } : {}),
    });
  }

  addSubagent(
    b: UsageBreakdown | undefined,
    opts?: {
      calls?: number;
      callsEstimated?: boolean;
      model?: string;
      toolCalls?: number;
      mode?: 'acc' | 'held';
      turnId?: number;
    },
  ): void {
    this.controller.submit({
      kind: 'usage.sample',
      lane: 'subagent',
      mode: opts?.mode ?? 'acc',
      ...(b !== undefined ? { breakdown: b } : {}),
      ...(opts?.calls !== undefined ? { calls: opts.calls } : {}),
      ...(opts?.callsEstimated !== undefined ? { callsEstimated: opts.callsEstimated } : {}),
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
      ...(opts?.toolCalls !== undefined ? { toolCalls: opts.toolCalls } : {}),
      ...(opts?.turnId !== undefined ? { turnId: opts.turnId } : {}),
    });
  }

  addSubagentRaw(
    raw: RawTokenBuckets,
    opts?: {
      calls?: number;
      callsEstimated?: boolean;
      model?: string;
      toolCalls?: number;
      mode?: 'acc' | 'held';
      turnId?: number;
    },
  ): void {
    this.controller.submit({
      kind: 'usage.sample',
      lane: 'subagent',
      mode: opts?.mode ?? 'acc',
      raw,
      ...(opts?.calls !== undefined ? { calls: opts.calls } : {}),
      ...(opts?.callsEstimated !== undefined ? { callsEstimated: opts.callsEstimated } : {}),
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
      ...(opts?.toolCalls !== undefined ? { toolCalls: opts.toolCalls } : {}),
      ...(opts?.turnId !== undefined ? { turnId: opts.turnId } : {}),
    });
  }

  addCumulative(
    breakdown: UsageBreakdown,
    opts?: {
      calls?: number;
      model?: string;
      mode?: 'acc' | 'held' | 'in-flight';
      origin?: 'model-switch' | 'resume-seed' | 'compaction';
      turnId?: number;
    },
  ): void {
    this.controller.submit({
      kind: 'usage.sample',
      lane: 'main-cumulative',
      breakdown,
      ...(opts?.mode !== undefined ? { mode: opts.mode } : {}),
      ...(opts?.calls !== undefined ? { calls: opts.calls } : {}),
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
      ...(opts?.origin !== undefined ? { origin: opts.origin } : {}),
      ...(opts?.turnId !== undefined ? { turnId: opts.turnId } : {}),
    });
  }

  addBackground(
    b: UsageBreakdown | undefined,
    opts?: { calls?: number; callsEstimated?: boolean; model?: string },
  ): void {
    this.controller.submit({
      kind: 'usage.sample',
      lane: 'background-pool',
      ...(b !== undefined ? { breakdown: b } : {}),
      ...(opts?.calls !== undefined ? { calls: opts.calls } : {}),
      ...(opts?.callsEstimated !== undefined ? { callsEstimated: opts.callsEstimated } : {}),
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
    });
  }

  peekInFlight(turnId?: number):
    | {
        total: UsageBreakdown;
        calls: number;
        byModel: Array<{ model: string; breakdown: UsageBreakdown; calls: number }>;
      }
    | undefined {
    const s = this.slotView(turnId);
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

  addInFlight(b: UsageBreakdown | undefined, opts?: { calls?: number; model?: string; turnId?: number }): void {
    this.controller.submit({
      kind: 'usage.sample',
      lane: 'main-step',
      mode: 'in-flight',
      ...(b !== undefined ? { breakdown: b } : {}),
      ...(opts?.calls !== undefined ? { calls: opts.calls } : {}),
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
      ...(opts?.turnId !== undefined ? { turnId: opts.turnId } : {}),
    });
  }

  clearInFlight(turnId?: number): void {
    this.controller.submit({
      kind: 'usage.control',
      op: 'clear-in-flight',
      ...(turnId !== undefined ? { turnId } : {}),
    });
  }

  addDelta(delta: UsageBreakdown, opts?: { calls?: number; callsEstimated?: boolean; model?: string; turnId?: number }): void {
    this.add(delta, opts);
  }

  bumpCalls(n = 1, opts?: { estimated?: boolean; turnId?: number }): void {
    this.add(undefined, { calls: n, callsEstimated: opts?.estimated, turnId: opts?.turnId });
  }

  hold(
    b: UsageBreakdown | undefined,
    opts?: { calls?: number; callsEstimated?: boolean; model?: string; turnId?: number },
  ): void {
    this.controller.submit({
      kind: 'usage.sample',
      lane: 'main-step',
      mode: 'held',
      ...(b !== undefined ? { breakdown: b } : {}),
      ...(opts?.calls !== undefined ? { calls: opts.calls } : {}),
      ...(opts?.callsEstimated !== undefined ? { callsEstimated: opts.callsEstimated } : {}),
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
      ...(opts?.turnId !== undefined ? { turnId: opts.turnId } : {}),
    });
  }

  peekHeld(turnId?: number): UsageBreakdown | undefined {
    const h = this.slotView(turnId).held;
    return h ? { ...h } : undefined;
  }

  takeHeld(turnId?: number): UsageBreakdown | undefined {
    const h = this.peekHeld(turnId);
    this.controller.submit({
      kind: 'usage.control',
      op: 'take-held',
      ...(turnId !== undefined ? { turnId } : {}),
    });
    return h;
  }

  peek(turnId?: number): UsageBreakdown | undefined {
    const a = this.slotView(turnId).acc;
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

  isEmpty(turnId?: number): boolean {
    const s = this.slotView(turnId);
    return isZeroBreakdown(s.acc) && isZeroBreakdown(s.held) && s.calls === 0;
  }

  snapshot(opts?: { includeHeld?: boolean; turnId?: number }): InFlightUsageSnapshot | null {
    return this.controller.snapshot(opts);
  }

  snapshotTurnInFlight(turnId: number, opts?: { includeHeld?: boolean }): InFlightUsageSnapshot | null {
    return this.controller.snapshot({ ...opts, turnId });
  }

  finish(opts?: {
    turnId?: number;
    takeHeld?: boolean;
    apiCalls?: number;
    apiCallsEstimated?: boolean;
    fallbackSnapshot?: UsageInfo;
    compactBeforeUsed?: number;
  }): UsageInfo | undefined {
    return this.controller.finish(opts);
  }

  finishTurn(
    turnId: number,
    opts?: {
      takeHeld?: boolean;
      apiCalls?: number;
      apiCallsEstimated?: boolean;
      fallbackSnapshot?: UsageInfo;
      compactBeforeUsed?: number;
    },
  ): UsageInfo | undefined {
    return this.controller.finish({ ...opts, turnId });
  }

  takeBackground(): UsageInfo | undefined {
    return this.controller.takeBackground();
  }
}
