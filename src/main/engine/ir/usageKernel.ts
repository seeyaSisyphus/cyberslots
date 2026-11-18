import type { EngineEvent, UsageInfo, UsageModelSegment } from '@shared/types';
import type { UsageSampleEvidence } from './evidenceTypes';
import type { UsageKernelProfile } from './protocolProfile';
import type { ShadowDualRunComparator } from './shadowComparator';
import type { CanonicalFrame } from './types';

/**
 * UsageKernel (K3) — 跨 8 引擎统一的纯状态机用量归一、累积、差分与挂起/后台账核。
 *
 * 硬规则 R2 / R3：
 *  - 零引擎 id 字面量、零 wall clock / 定时器依赖（时间一律以 `clockMs` / `atMs` 注入）；
 *  - 缓存包容口径（`rawInputIncludesCache`）、累计回退重置检测（`supportsNegativeResetDetection`）、
 *    子代理并入父回合（`foldSubagentIntoParent`）、近似字符估算兜底（`allowApproxFallback`）、
 *    压缩清零上下文水位（`contextResetOnCompaction`）与主来源模式（`accountingSource`）
 *    全部由 `UsageKernelProfile` 数据驱动。
 */

export interface RawTokenBuckets {
  /** 不含缓存的输入（`rawInputIncludesCache: true` 时则为已含缓存 reads 的上行）。 */
  input?: number;
  /** 缓存命中读取。 */
  cacheRead?: number;
  /** 缓存写入。 */
  cacheWrite?: number;
  /** 输出（须已含 reasoning）。 */
  output?: number;
}

declare const USAGE_KIND_BRAND: unique symbol;

/** 已归一的三元组增量：`inputTokens` 含缓存，`cachedInputTokens` 是其子集。
 *  与 `CumulativeUsageSnapshot` 通过品牌字面量隔离，禁止混加或反向差分。 */
export interface NormalizedUsageDelta {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  readonly [USAGE_KIND_BRAND]?: 'delta';
}

export type UsageBreakdown = NormalizedUsageDelta;

/** 进程级累计计数快照（如 Claude `result.modelUsage` / Codex `totalBreakdown` / OpenCode 累计水位）：
 *  只可喂入 `diffCumulative` / `settleUsageFromSnapshotsWithProfile` 或用 `addCumulativeDelta` 推进基线，
 *  严禁直接当成增量丢进 `addBreakdown`。 */
export interface CumulativeUsageSnapshot {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  readonly [USAGE_KIND_BRAND]: 'cumulative';
}

export function cumulativeOf(
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
): CumulativeUsageSnapshot {
  return { inputTokens, cachedInputTokens, outputTokens } as CumulativeUsageSnapshot;
}

function toCumulativeSnapshot(b: {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}): CumulativeUsageSnapshot {
  return cumulativeOf(
    Math.max(0, Math.round(b.inputTokens)),
    Math.max(0, Math.round(b.cachedInputTokens)),
    Math.max(0, Math.round(b.outputTokens)),
  );
}

export interface UsageInFlightSnapshot {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  apiCalls: number;
  contextUsed?: number;
  byModel?: UsageModelSegment[];
  toolCalls?: number;
}

export const ZERO_BREAKDOWN: Readonly<UsageBreakdown> = Object.freeze({
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
});

export const DEFAULT_USAGE_KERNEL_PROFILE: UsageKernelProfile = {
  accountingSource: 'step-snapshot',
  rawInputIncludesCache: false,
  foldSubagentIntoParent: true,
  allowApproxFallback: false,
  contextResetOnCompaction: false,
  supportsNegativeResetDetection: true,
};

export function breakdownOf(inputTokens: number, cachedInputTokens: number, outputTokens: number): UsageBreakdown {
  return { inputTokens, cachedInputTokens, outputTokens };
}

export function isZeroBreakdown(b: UsageBreakdown | undefined): boolean {
  return !b || (b.inputTokens === 0 && b.cachedInputTokens === 0 && b.outputTokens === 0);
}

export function isZeroCumulative(c: CumulativeUsageSnapshot | undefined): boolean {
  return !c || (c.inputTokens === 0 && c.cachedInputTokens === 0 && c.outputTokens === 0);
}

export function addBreakdown(a: UsageBreakdown | undefined, b: UsageBreakdown | undefined): UsageBreakdown {
  if (!a) return b ? { ...b } : { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  if (!b) return { ...a };
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

export function diffBreakdown(a: UsageBreakdown, b: UsageBreakdown): UsageBreakdown {
  return {
    inputTokens: Math.max(0, a.inputTokens - b.inputTokens),
    cachedInputTokens: Math.max(0, a.cachedInputTokens - b.cachedInputTokens),
    outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
  };
}

export function diffCumulative(
  prev: CumulativeUsageSnapshot | undefined,
  cur: CumulativeUsageSnapshot,
  supportsNegativeResetDetection = true,
): NormalizedUsageDelta {
  if (!prev) {
    return {
      inputTokens: cur.inputTokens,
      cachedInputTokens: cur.cachedInputTokens,
      outputTokens: cur.outputTokens,
    };
  }
  if (supportsNegativeResetDetection && cur.inputTokens < prev.inputTokens && cur.outputTokens < prev.outputTokens) {
    return {
      inputTokens: cur.inputTokens,
      cachedInputTokens: cur.cachedInputTokens,
      outputTokens: cur.outputTokens,
    };
  }
  return diffBreakdown(cur as unknown as UsageBreakdown, prev as unknown as UsageBreakdown);
}

export function addCumulativeDelta(
  base: CumulativeUsageSnapshot | undefined,
  delta: NormalizedUsageDelta | undefined,
): CumulativeUsageSnapshot {
  const b = addBreakdown(base as unknown as UsageBreakdown | undefined, delta);
  return toCumulativeSnapshot(b);
}

export function seedCumulativeBeforeDelta(
  total: CumulativeUsageSnapshot,
  delta: NormalizedUsageDelta,
): CumulativeUsageSnapshot {
  return cumulativeOf(
    Math.max(0, total.inputTokens - delta.inputTokens),
    Math.max(0, total.cachedInputTokens - delta.cachedInputTokens),
    Math.max(0, total.outputTokens - delta.outputTokens),
  );
}

export function normalizeBreakdown(b: UsageBreakdown): UsageBreakdown {
  const inputTokens = b.cachedInputTokens > b.inputTokens ? b.inputTokens + b.cachedInputTokens : b.inputTokens;
  if (inputTokens === b.inputTokens) return b;
  return { inputTokens, cachedInputTokens: b.cachedInputTokens, outputTokens: b.outputTokens };
}

export function bucketsToBreakdown(raw: RawTokenBuckets, rawInputIncludesCache = false): UsageBreakdown {
  const input = raw.input ?? 0;
  const cacheRead = raw.cacheRead ?? 0;
  const cacheWrite = raw.cacheWrite ?? 0;
  return normalizeBreakdown({
    inputTokens: rawInputIncludesCache ? input + cacheWrite : input + cacheRead + cacheWrite,
    cachedInputTokens: cacheRead,
    outputTokens: raw.output ?? 0,
  });
}

export function bucketsToCumulative(raw: RawTokenBuckets, rawInputIncludesCache = false): CumulativeUsageSnapshot {
  return toCumulativeSnapshot(bucketsToBreakdown(raw, rawInputIncludesCache));
}

export function estimateTokens(chars: number): number {
  return Math.max(1, Math.round(chars / 1.7));
}

export function estimateApiCalls(dedupToolCalls: number): number {
  return Math.max(1, 1 + dedupToolCalls);
}

export interface UsageExtras {
  apiCalls?: number;
  apiCallsEstimated?: boolean;
  contextUsed?: number;
  contextMax?: number;
  byModel?: UsageModelSegment[];
  toolCalls?: number;
}

export function modelSegments(
  entries: ReadonlyArray<{ model: string; breakdown: UsageBreakdown | undefined; calls?: number }>,
): UsageModelSegment[] | undefined {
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

export function approxUsage(chars: number, extras?: UsageExtras): UsageInfo {
  return withExtras({ outputTokens: estimateTokens(chars), approx: true }, extras);
}

export function snapshotFromBreakdown(
  total: UsageBreakdown,
  apiCalls: number,
  contextUsed?: number,
  byModel?: UsageModelSegment[],
  toolCalls = 0,
): UsageInFlightSnapshot | null {
  const n = normalizeBreakdown(total);
  if (isZeroBreakdown(n) && apiCalls === 0 && toolCalls === 0) return null;
  const snap: UsageInFlightSnapshot = {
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

export function settleUsageFromSnapshotsWithProfile(
  latestTotalUsage: CumulativeUsageSnapshot | undefined,
  lastTurnUsage: UsageInfo | undefined,
  baseline: CumulativeUsageSnapshot | undefined,
  apiCalls: number,
  profile: Pick<UsageKernelProfile, 'supportsNegativeResetDetection'> = DEFAULT_USAGE_KERNEL_PROFILE,
): UsageInfo | undefined {
  const extras = {
    apiCalls: apiCalls || undefined,
    contextUsed: lastTurnUsage?.contextUsed,
    contextMax: lastTurnUsage?.contextMax,
  };
  if (latestTotalUsage && baseline) {
    const delta = diffCumulative(baseline, latestTotalUsage, profile.supportsNegativeResetDetection);
    return usageFromBreakdown(delta, extras);
  }
  if (!lastTurnUsage) return undefined;
  return usageFromBreakdown(
    breakdownOf(lastTurnUsage.inputTokens ?? 0, lastTurnUsage.cachedInputTokens ?? 0, lastTurnUsage.outputTokens ?? 0),
    extras,
  );
}

export function applyCompactContextGuardWithProfile(
  usage: UsageInfo | undefined,
  compactBeforeUsed: number | undefined,
  profile: Pick<UsageKernelProfile, 'contextResetOnCompaction'> = DEFAULT_USAGE_KERNEL_PROFILE,
): UsageInfo | undefined {
  if (profile.contextResetOnCompaction || compactBeforeUsed == null) return usage;
  return { ...(usage ?? {}), contextUsed: compactBeforeUsed };
}

export interface ModelCreditEntry {
  readonly b: UsageBreakdown;
  readonly calls: number;
}

export interface TurnUsageSlot {
  readonly acc: UsageBreakdown | undefined;
  readonly calls: number;
  readonly callsEstimated: boolean;
  readonly toolCalls: number;
  readonly models: Readonly<Record<string, ModelCreditEntry>>;
  readonly held: UsageBreakdown | undefined;
  readonly heldCalls: number;
  readonly heldCallsEstimated: boolean;
  readonly heldModels: Readonly<Record<string, ModelCreditEntry>>;
  readonly inFlight: UsageBreakdown | undefined;
  readonly inFlightCalls: number;
  readonly inFlightModels: Readonly<Record<string, ModelCreditEntry>>;
  readonly turnBaseCumulative: CumulativeUsageSnapshot | undefined;
  readonly lastTurnSnapshot: UsageInfo | undefined;
  readonly compactBeforeUsed: number | undefined;
  readonly observedChars: number;
  readonly observedDedupToolCalls: number;
}

export interface UsageKernelState {
  readonly acc: UsageBreakdown | undefined;
  readonly calls: number;
  readonly callsEstimated: boolean;
  readonly toolCalls: number;
  readonly models: Readonly<Record<string, ModelCreditEntry>>;
  readonly held: UsageBreakdown | undefined;
  readonly heldCalls: number;
  readonly heldCallsEstimated: boolean;
  readonly heldModels: Readonly<Record<string, ModelCreditEntry>>;
  readonly inFlight: UsageBreakdown | undefined;
  readonly inFlightCalls: number;
  readonly inFlightModels: Readonly<Record<string, ModelCreditEntry>>;
  readonly background: UsageBreakdown | undefined;
  readonly backgroundCalls: number;
  readonly backgroundCallsEstimated: boolean;
  readonly backgroundModels: Readonly<Record<string, ModelCreditEntry>>;
  readonly backgroundDurationMs: number;
  readonly cumulativeBaselines: Readonly<Record<string, CumulativeUsageSnapshot>>;
  readonly latestTotalCumulative: CumulativeUsageSnapshot | undefined;
  readonly turnBaseCumulative: CumulativeUsageSnapshot | undefined;
  readonly lastTurnSnapshot: UsageInfo | undefined;
  readonly contextUsed: number | undefined;
  readonly contextMax: number | undefined;
  readonly compactBeforeUsed: number | undefined;
  readonly observedChars: number;
  readonly observedDedupToolCalls: number;
  readonly turnSlots?: Readonly<Record<number, TurnUsageSlot>>;
  readonly settledTurnIds?: readonly number[];
  readonly lastUpdatedAtMs: number;
}

export type UsageKernelSignal =
  | (UsageSampleEvidence & {
      readonly mode?: 'acc' | 'held' | 'in-flight';
      readonly toolCalls?: number;
      readonly callsEstimated?: boolean;
      readonly emitFrame?: boolean;
    })
  | {
      readonly kind: 'usage.control';
      readonly op: 'turn-started';
      readonly turnId?: number;
      readonly preserveHeld?: boolean;
      readonly clearBaseline?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'usage.control';
      readonly op: 'reset-turn';
      readonly turnId?: number;
      readonly preserveHeld?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'usage.control';
      readonly op: 'clear-in-flight';
      readonly turnId?: number;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'usage.control';
      readonly op: 'take-held';
      readonly turnId?: number;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'usage.control';
      readonly op: 'set-context';
      readonly used?: number;
      readonly max?: number;
      readonly replace?: boolean;
      readonly emitFrame?: boolean;
      readonly costUsd?: number;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'usage.control';
      readonly op: 'seed-cumulative';
      readonly model: string;
      readonly breakdown: UsageBreakdown;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'usage.control';
      readonly op: 'set-snapshot-fallback';
      readonly turnId?: number;
      readonly snapshot: UsageInfo | undefined;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'usage.control';
      readonly op: 'compact-guard';
      readonly turnId?: number;
      readonly beforeUsed: number | undefined;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'usage.control';
      readonly op: 'background-duration';
      readonly durationMs: number;
      readonly turnId?: number;
      readonly emitFrame?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'usage.control';
      readonly op: 'background-flushed';
      readonly atMs?: number;
    }
  | {
      readonly kind: 'usage.control';
      readonly op: 'turn-settled';
      readonly turnId?: number;
      readonly takeHeld?: boolean;
      readonly apiCalls?: number;
      readonly apiCallsEstimated?: boolean;
      readonly fallbackSnapshot?: UsageInfo;
      readonly compactBeforeUsed?: number;
      readonly atMs?: number;
    };

export interface UsageKernelStepResult {
  readonly state: UsageKernelState;
  readonly frames: readonly CanonicalFrame[];
  readonly settledUsage?: UsageInfo;
  readonly backgroundFlushed?: UsageInfo;
}

export function createInitialUsageState(): UsageKernelState {
  return {
    acc: undefined,
    calls: 0,
    callsEstimated: false,
    toolCalls: 0,
    models: {},
    held: undefined,
    heldCalls: 0,
    heldCallsEstimated: false,
    heldModels: {},
    inFlight: undefined,
    inFlightCalls: 0,
    inFlightModels: {},
    background: undefined,
    backgroundCalls: 0,
    backgroundCallsEstimated: false,
    backgroundModels: {},
    backgroundDurationMs: 0,
    cumulativeBaselines: {},
    latestTotalCumulative: undefined,
    turnBaseCumulative: undefined,
    lastTurnSnapshot: undefined,
    contextUsed: undefined,
    contextMax: undefined,
    compactBeforeUsed: undefined,
    observedChars: 0,
    observedDedupToolCalls: 0,
    turnSlots: undefined,
    settledTurnIds: undefined,
    lastUpdatedAtMs: 0,
  };
}

const EMPTY_TURN_SLOT: TurnUsageSlot = {
  acc: undefined,
  calls: 0,
  callsEstimated: false,
  toolCalls: 0,
  models: {},
  held: undefined,
  heldCalls: 0,
  heldCallsEstimated: false,
  heldModels: {},
  inFlight: undefined,
  inFlightCalls: 0,
  inFlightModels: {},
  turnBaseCumulative: undefined,
  lastTurnSnapshot: undefined,
  compactBeforeUsed: undefined,
  observedChars: 0,
  observedDedupToolCalls: 0,
};

const MAX_SETTLED_USAGE_TURNS = 64;

function extractTurnSlot(s: UsageKernelState): TurnUsageSlot {
  return {
    acc: s.acc,
    calls: s.calls,
    callsEstimated: s.callsEstimated,
    toolCalls: s.toolCalls,
    models: s.models,
    held: s.held,
    heldCalls: s.heldCalls,
    heldCallsEstimated: s.heldCallsEstimated,
    heldModels: s.heldModels,
    inFlight: s.inFlight,
    inFlightCalls: s.inFlightCalls,
    inFlightModels: s.inFlightModels,
    turnBaseCumulative: s.turnBaseCumulative,
    lastTurnSnapshot: s.lastTurnSnapshot,
    compactBeforeUsed: s.compactBeforeUsed,
    observedChars: s.observedChars,
    observedDedupToolCalls: s.observedDedupToolCalls,
  };
}

function projectTurnSlot(s: UsageKernelState, slot: TurnUsageSlot): UsageKernelState {
  return {
    ...s,
    ...slot,
    turnSlots: undefined,
    settledTurnIds: undefined,
  };
}

function appendSettledTurnId(list: readonly number[] | undefined, turnId: number): readonly number[] {
  const filtered = (list ?? []).filter((id) => id !== turnId);
  const next = [...filtered, turnId];
  while (next.length > MAX_SETTLED_USAGE_TURNS) next.shift();
  return next;
}

function stripTurnIdFromSignal(signal: UsageKernelSignal): UsageKernelSignal {
  if (!('turnId' in signal) || signal.turnId === undefined) return signal;
  const copy = { ...signal } as Record<string, unknown>;
  delete copy.turnId;
  return copy as UsageKernelSignal;
}

function creditModelMap(
  map: Readonly<Record<string, ModelCreditEntry>>,
  model: string,
  b: UsageBreakdown,
  calls: number,
): Readonly<Record<string, ModelCreditEntry>> {
  const cur = map[model];
  const next: ModelCreditEntry = cur
    ? { b: addBreakdown(cur.b, b), calls: cur.calls + calls }
    : { b: { ...b }, calls };
  return { ...map, [model]: next };
}

function entriesOfModelMap(
  map: Readonly<Record<string, ModelCreditEntry>>,
): ReadonlyArray<{ model: string; breakdown: UsageBreakdown | undefined; calls?: number }> {
  return Object.entries(map).map(([model, v]) => ({ model, breakdown: v.b, calls: v.calls }));
}

function mergeModelEntries(
  lists: ReadonlyArray<ReadonlyArray<{ model: string; breakdown: UsageBreakdown | undefined; calls?: number }>>,
): Array<{ model: string; breakdown: UsageBreakdown | undefined; calls?: number }> {
  const merged = new Map<string, { model: string; breakdown: UsageBreakdown | undefined; calls: number }>();
  for (const list of lists) {
    for (const e of list) {
      const cur = merged.get(e.model);
      if (!cur) merged.set(e.model, { model: e.model, breakdown: e.breakdown, calls: e.calls ?? 0 });
      else {
        merged.set(e.model, {
          model: e.model,
          breakdown: addBreakdown(cur.breakdown, e.breakdown),
          calls: cur.calls + (e.calls ?? 0),
        });
      }
    }
  }
  return [...merged.values()];
}

function resolveSignalBreakdown(
  signal: Extract<UsageKernelSignal, { kind: 'usage.sample' }>,
  profile: UsageKernelProfile,
): UsageBreakdown | undefined {
  if (signal.raw) return bucketsToBreakdown(signal.raw, profile.rawInputIncludesCache);
  if (signal.breakdown) return normalizeBreakdown(signal.breakdown);
  return undefined;
}

function applySlotCredit(
  state: UsageKernelState,
  slot: 'acc' | 'held' | 'in-flight' | 'background',
  nb: UsageBreakdown | undefined,
  opts: { calls?: number; callsEstimated?: boolean; model?: string; toolCalls?: number },
): UsageKernelState {
  const hasNonZero = nb !== undefined && !isZeroBreakdown(nb);
  const calls = opts.calls ?? 0;
  const est = opts.callsEstimated === true;
  if (slot === 'held') {
    let heldModels = state.heldModels;
    if (hasNonZero && opts.model) heldModels = creditModelMap(heldModels, opts.model, nb, calls);
    else if (opts.model && calls > 0) heldModels = creditModelMap(heldModels, opts.model, ZERO_BREAKDOWN, calls);
    return {
      ...state,
      held: hasNonZero ? addBreakdown(state.held, nb) : state.held,
      heldCalls: state.heldCalls + calls,
      heldCallsEstimated: state.heldCallsEstimated || (calls > 0 && est),
      heldModels,
    };
  }
  if (slot === 'in-flight') {
    let inFlightModels = state.inFlightModels;
    if (hasNonZero && opts.model) inFlightModels = creditModelMap(inFlightModels, opts.model, nb, calls);
    return {
      ...state,
      inFlight: hasNonZero ? addBreakdown(state.inFlight, nb) : state.inFlight,
      inFlightCalls: state.inFlightCalls + calls,
      inFlightModels,
    };
  }
  if (slot === 'background') {
    let backgroundModels = state.backgroundModels;
    if (hasNonZero && opts.model) backgroundModels = creditModelMap(backgroundModels, opts.model, nb, calls);
    else if (opts.model && calls > 0) backgroundModels = creditModelMap(backgroundModels, opts.model, ZERO_BREAKDOWN, calls);
    return {
      ...state,
      background: hasNonZero ? addBreakdown(state.background, nb) : state.background,
      backgroundCalls: state.backgroundCalls + calls,
      backgroundCallsEstimated: state.backgroundCallsEstimated || (calls > 0 && est),
      backgroundModels,
    };
  }
  let models = state.models;
  if (hasNonZero && opts.model) models = creditModelMap(models, opts.model, nb, calls);
  else if (opts.model && calls > 0) models = creditModelMap(models, opts.model, ZERO_BREAKDOWN, calls);
  return {
    ...state,
    acc: hasNonZero ? addBreakdown(state.acc, nb) : state.acc,
    calls: state.calls + calls,
    callsEstimated: state.callsEstimated || (calls > 0 && est),
    toolCalls: state.toolCalls + (opts.toolCalls ?? 0),
    models,
  };
}

export function selectInFlightUsageSnapshot(
  state: UsageKernelState,
  opts?: { includeHeld?: boolean; profile?: UsageKernelProfile; turnId?: number },
): UsageInFlightSnapshot | null {
  let effective = state;
  if (opts?.turnId !== undefined) {
    const slot = state.turnSlots?.[opts.turnId];
    if (slot) effective = projectTurnSlot(state, slot);
    else if (
      state.settledTurnIds?.includes(opts.turnId) ||
      (state.turnSlots !== undefined && Object.keys(state.turnSlots).length > 0)
    ) {
      return null;
    }
  }
  const withHeld = opts?.includeHeld !== false;
  let total = addBreakdown(addBreakdown(effective.acc, withHeld ? effective.held : undefined), effective.inFlight);
  let calls = effective.calls + (withHeld ? effective.heldCalls : 0) + effective.inFlightCalls;
  const segLists: Array<ReadonlyArray<{ model: string; breakdown: UsageBreakdown | undefined; calls?: number }>> = [
    entriesOfModelMap(effective.models),
    ...(withHeld ? [entriesOfModelMap(effective.heldModels)] : []),
    entriesOfModelMap(effective.inFlightModels),
  ];
  if (isZeroBreakdown(total) && effective.latestTotalCumulative && effective.turnBaseCumulative) {
    const supportsReset = opts?.profile?.supportsNegativeResetDetection ?? true;
    total = addBreakdown(
      normalizeBreakdown(diffCumulative(effective.turnBaseCumulative, effective.latestTotalCumulative, supportsReset)),
      withHeld ? effective.held : undefined,
    );
    calls = effective.calls + (withHeld ? effective.heldCalls : 0);
  }
  const segs = modelSegments(mergeModelEntries(segLists));
  return snapshotFromBreakdown(total, calls, effective.contextUsed, segs, effective.toolCalls);
}

export function selectFinishTurnUsage(
  state: UsageKernelState,
  profile: UsageKernelProfile,
  opts?: {
    takeHeld?: boolean;
    apiCalls?: number;
    apiCallsEstimated?: boolean;
    fallbackSnapshot?: UsageInfo;
    compactBeforeUsed?: number;
  },
): UsageInfo | undefined {
  const heldSegEntries = entriesOfModelMap(state.heldModels);
  const held = state.held;
  const totalAccAndHeld = addBreakdown(state.acc, held);
  const calls = opts?.apiCalls ?? state.calls + state.heldCalls;
  const estimated = opts?.apiCallsEstimated ?? (state.callsEstimated || state.heldCallsEstimated);
  const beforeUsed = opts?.compactBeforeUsed ?? state.compactBeforeUsed;

  if (!isZeroBreakdown(totalAccAndHeld) || calls > 0 || state.toolCalls > 0) {
    const info = usageFromBreakdown(totalAccAndHeld, {
      apiCalls: calls,
      apiCallsEstimated: estimated,
      contextUsed: state.contextUsed,
      contextMax: state.contextMax,
      byModel: modelSegments(mergeModelEntries([entriesOfModelMap(state.models), heldSegEntries])),
      toolCalls: state.toolCalls,
    });
    return applyCompactContextGuardWithProfile(info, beforeUsed, profile);
  }

  const snapshot = opts?.fallbackSnapshot ?? state.lastTurnSnapshot;
  if (state.latestTotalCumulative && state.turnBaseCumulative) {
    const settled = settleUsageFromSnapshotsWithProfile(
      state.latestTotalCumulative,
      snapshot,
      state.turnBaseCumulative,
      opts?.apiCalls ?? state.calls,
      profile,
    );
    return applyCompactContextGuardWithProfile(settled, beforeUsed, profile);
  }

  if (snapshot) {
    const settled = settleUsageFromSnapshotsWithProfile(
      undefined,
      snapshot,
      undefined,
      opts?.apiCalls ?? state.calls,
      profile,
    );
    return applyCompactContextGuardWithProfile(settled, beforeUsed, profile);
  }

  if (profile.allowApproxFallback && state.observedChars > 0) {
    const estCalls = opts?.apiCalls ?? (state.calls || estimateApiCalls(state.observedDedupToolCalls));
    return approxUsage(state.observedChars, {
      apiCalls: estCalls,
      apiCallsEstimated: true,
      contextUsed: state.contextUsed,
      contextMax: state.contextMax,
    });
  }

  return beforeUsed != null && !profile.contextResetOnCompaction ? { contextUsed: beforeUsed } : undefined;
}

export function selectBackgroundPoolUsage(state: UsageKernelState): UsageInfo | undefined {
  const calls = state.backgroundCalls;
  const total = state.background;
  if (isZeroBreakdown(total) && !calls) {
    return state.backgroundDurationMs > 0 ? { apiCalls: 0, durationMs: state.backgroundDurationMs } : undefined;
  }
  const u = usageFromBreakdown(total ?? ZERO_BREAKDOWN, {
    apiCalls: calls,
    apiCallsEstimated: state.backgroundCallsEstimated,
    byModel: modelSegments(entriesOfModelMap(state.backgroundModels)),
  });
  return state.backgroundDurationMs > 0 ? { ...u, durationMs: state.backgroundDurationMs } : u;
}

function reduceSettledOrOrphanSample(
  state: UsageKernelState,
  signal: Extract<UsageKernelSignal, { kind: 'usage.sample' }>,
  profile: UsageKernelProfile,
  nowMs: number,
): UsageKernelStepResult {
  const withTime = (next: UsageKernelState): UsageKernelState =>
    next.lastUpdatedAtMs === nowMs ? next : { ...next, lastUpdatedAtMs: nowMs };
  const nb = resolveSignalBreakdown(signal, profile);
  const calls = signal.calls ?? 0;
  if (signal.lane === 'subagent') {
    if (profile.foldSubagentIntoParent === false) return { state: withTime(state), frames: [] };
    return {
      state: withTime(
        applySlotCredit(state, 'background', nb, {
          calls,
          callsEstimated: signal.callsEstimated,
          model: signal.model,
        }),
      ),
      frames: [],
    };
  }
  if (signal.lane === 'main-cumulative' && nb) {
    const cumNb = toCumulativeSnapshot(nb);
    const modelKey = signal.model ?? '__total__';
    if (signal.origin === 'resume-seed') {
      return {
        state: withTime({
          ...state,
          cumulativeBaselines: { ...state.cumulativeBaselines, [modelKey]: cumNb },
          latestTotalCumulative: modelKey === '__total__' ? cumNb : state.latestTotalCumulative,
        }),
        frames: [],
      };
    }
    const delta = diffCumulative(state.cumulativeBaselines[modelKey], cumNb, profile.supportsNegativeResetDetection);
    let next: UsageKernelState = {
      ...state,
      cumulativeBaselines: { ...state.cumulativeBaselines, [modelKey]: cumNb },
      latestTotalCumulative: modelKey === '__total__' ? cumNb : state.latestTotalCumulative,
    };
    if (!isZeroBreakdown(delta) || calls > 0) {
      next = applySlotCredit(next, 'background', delta, {
        calls,
        callsEstimated: signal.callsEstimated,
        model: signal.model,
      });
    }
    return { state: withTime(next), frames: [] };
  }
  if (signal.lane === 'main-step' && signal.mode !== 'in-flight') {
    return {
      state: withTime(
        applySlotCredit(state, 'background', nb, {
          calls,
          callsEstimated: signal.callsEstimated,
          model: signal.model,
        }),
      ),
      frames: [],
    };
  }
  return { state: withTime(state), frames: [] };
}

function reduceTurnScopedSignal(
  state: UsageKernelState,
  signal: UsageKernelSignal & { readonly turnId: number },
  profile: UsageKernelProfile,
  clockMs: number,
): UsageKernelStepResult {
  const nowMs = signal.atMs ?? clockMs;
  const turnId = signal.turnId;
  const withTime = (next: UsageKernelState): UsageKernelState =>
    next.lastUpdatedAtMs === nowMs ? next : { ...next, lastUpdatedAtMs: nowMs };

  if (signal.kind === 'usage.control') {
    if (signal.op === 'turn-started' || signal.op === 'reset-turn') {
      const keepHeld = signal.preserveHeld === true;
      const clearBase = signal.op === 'turn-started' && signal.clearBaseline === true;
      const curSlot = state.turnSlots?.[turnId];
      const nextSlot: TurnUsageSlot = {
        ...EMPTY_TURN_SLOT,
        ...(keepHeld && curSlot
          ? {
              held: curSlot.held,
              heldCalls: curSlot.heldCalls,
              heldCallsEstimated: curSlot.heldCallsEstimated,
              heldModels: curSlot.heldModels,
            }
          : {}),
        turnBaseCumulative: clearBase ? undefined : state.latestTotalCumulative,
      };
      const nextSettled = state.settledTurnIds?.filter((id) => id !== turnId);
      return {
        state: withTime({
          ...state,
          turnSlots: { ...state.turnSlots, [turnId]: nextSlot },
          settledTurnIds: nextSettled && nextSettled.length > 0 ? nextSettled : undefined,
        }),
        frames: [],
      };
    }

    if (signal.op === 'turn-settled') {
      const slot = state.turnSlots?.[turnId] ?? EMPTY_TURN_SLOT;
      const view = projectTurnSlot(state, slot);
      const settledUsage = selectFinishTurnUsage(view, profile, {
        takeHeld: signal.takeHeld !== false,
        apiCalls: signal.apiCalls,
        apiCallsEstimated: signal.apiCallsEstimated,
        fallbackSnapshot: signal.fallbackSnapshot,
        compactBeforeUsed: signal.compactBeforeUsed,
      });
      const restSlots = { ...state.turnSlots };
      delete restSlots[turnId];
      const hasSlots = Object.keys(restSlots).length > 0;
      return {
        state: withTime({
          ...state,
          turnSlots: hasSlots ? restSlots : undefined,
          settledTurnIds: appendSettledTurnId(state.settledTurnIds, turnId),
        }),
        frames: [],
        settledUsage,
      };
    }
  } else {
    if (signal.lane === 'background-pool' || signal.lane === 'context-pressure') {
      return reduceUsageKernel(state, stripTurnIdFromSignal(signal), profile, clockMs);
    }
    const openSlot = state.turnSlots?.[turnId];
    const isSettled = state.settledTurnIds?.includes(turnId) === true;
    const hasAnySlots = state.turnSlots !== undefined && Object.keys(state.turnSlots).length > 0;
    if (!openSlot && (isSettled || hasAnySlots)) {
      return reduceSettledOrOrphanSample(state, signal, profile, nowMs);
    }
  }

  const targetSlot = state.turnSlots?.[turnId];
  if (!targetSlot) {
    return reduceUsageKernel(state, stripTurnIdFromSignal(signal), profile, clockMs);
  }
  const view = projectTurnSlot(state, targetSlot);
  const res = reduceUsageKernel(view, stripTurnIdFromSignal(signal), profile, clockMs);
  const rootSlots = extractTurnSlot(state);
  return {
    ...res,
    state: {
      ...res.state,
      ...rootSlots,
      turnSlots: { ...state.turnSlots, [turnId]: extractTurnSlot(res.state) },
      settledTurnIds: state.settledTurnIds,
    },
  };
}

export function reduceUsageKernel(
  state: UsageKernelState,
  signal: UsageKernelSignal,
  profile: UsageKernelProfile,
  clockMs: number,
): UsageKernelStepResult {
  if (
    'turnId' in signal &&
    signal.turnId !== undefined &&
    !(signal.kind === 'usage.control' && signal.op === 'background-duration')
  ) {
    return reduceTurnScopedSignal(state, signal as UsageKernelSignal & { readonly turnId: number }, profile, clockMs);
  }
  const nowMs = signal.atMs ?? clockMs;
  const withTime = (next: UsageKernelState): UsageKernelState =>
    next.lastUpdatedAtMs === nowMs ? next : { ...next, lastUpdatedAtMs: nowMs };

  if (signal.kind === 'usage.control') {
    switch (signal.op) {
      case 'turn-started':
      case 'reset-turn': {
        const keepHeld = signal.preserveHeld === true;
        const clearBase = signal.op === 'turn-started' && signal.clearBaseline === true;
        return {
          state: withTime({
            ...state,
            acc: undefined,
            calls: 0,
            callsEstimated: false,
            toolCalls: 0,
            models: {},
            held: keepHeld ? state.held : undefined,
            heldCalls: keepHeld ? state.heldCalls : 0,
            heldCallsEstimated: keepHeld ? state.heldCallsEstimated : false,
            heldModels: keepHeld ? state.heldModels : {},
            inFlight: undefined,
            inFlightCalls: 0,
            inFlightModels: {},
            contextUsed: undefined,
            contextMax: undefined,
            compactBeforeUsed: undefined,
            lastTurnSnapshot: undefined,
            turnBaseCumulative: clearBase ? undefined : state.latestTotalCumulative,
            observedChars: 0,
            observedDedupToolCalls: 0,
          }),
          frames: [],
        };
      }

      case 'clear-in-flight':
        return {
          state: withTime({
            ...state,
            inFlight: undefined,
            inFlightCalls: 0,
            inFlightModels: {},
          }),
          frames: [],
        };

      case 'take-held':
        return {
          state: withTime({
            ...state,
            held: undefined,
            heldCalls: 0,
            heldCallsEstimated: false,
            heldModels: {},
          }),
          frames: [],
        };

      case 'set-context': {
        const nextUsed = signal.replace ? signal.used : signal.used !== undefined ? signal.used : state.contextUsed;
        const nextMax = signal.replace ? signal.max : signal.max !== undefined ? signal.max : state.contextMax;
        const frames: CanonicalFrame[] =
          signal.emitFrame === true && (nextUsed !== undefined || nextMax !== undefined)
            ? [
                {
                  kind: 'usage.update',
                  used: nextUsed ?? 0,
                  size: nextMax ?? 0,
                  ...(signal.costUsd !== undefined ? { costUsd: signal.costUsd } : {}),
                },
              ]
            : [];
        return {
          state: withTime({
            ...state,
            contextUsed: nextUsed,
            contextMax: nextMax,
          }),
          frames,
        };
      }

      case 'seed-cumulative':
        return {
          state: withTime({
            ...state,
            cumulativeBaselines: {
              ...state.cumulativeBaselines,
              [signal.model]: toCumulativeSnapshot(normalizeBreakdown(signal.breakdown)),
            },
          }),
          frames: [],
        };

      case 'set-snapshot-fallback':
        return {
          state: withTime({
            ...state,
            lastTurnSnapshot: signal.snapshot,
          }),
          frames: [],
        };

      case 'compact-guard':
        return {
          state: withTime({
            ...state,
            compactBeforeUsed: signal.beforeUsed,
          }),
          frames: [],
        };

      case 'background-duration': {
        const frames: CanonicalFrame[] =
          signal.emitFrame === true
            ? [
                {
                  kind: 'usage.subagent-duration',
                  ...(signal.turnId !== undefined ? { turnId: signal.turnId } : {}),
                  durationMs: Math.max(0, signal.durationMs),
                },
              ]
            : [];
        return {
          state: withTime({
            ...state,
            backgroundDurationMs: state.backgroundDurationMs + Math.max(0, signal.durationMs),
          }),
          frames,
        };
      }

      case 'background-flushed': {
        const backgroundFlushed = selectBackgroundPoolUsage(state);
        return {
          state: withTime({
            ...state,
            background: undefined,
            backgroundCalls: 0,
            backgroundCallsEstimated: false,
            backgroundModels: {},
            backgroundDurationMs: 0,
          }),
          frames: [],
          backgroundFlushed,
        };
      }

      case 'turn-settled': {
        const takeHeld = signal.takeHeld !== false;
        const settledUsage = selectFinishTurnUsage(state, profile, {
          takeHeld,
          apiCalls: signal.apiCalls,
          apiCallsEstimated: signal.apiCallsEstimated,
          fallbackSnapshot: signal.fallbackSnapshot,
          compactBeforeUsed: signal.compactBeforeUsed,
        });
        return {
          state: withTime(
            takeHeld
              ? {
                  ...state,
                  held: undefined,
                  heldCalls: 0,
                  heldCallsEstimated: false,
                  heldModels: {},
                }
              : state,
          ),
          frames: [],
          settledUsage,
        };
      }
    }
  }

  // `usage.sample` Evidence IR
  const nb = resolveSignalBreakdown(signal, profile);
  const calls = signal.calls ?? 0;
  let next = state;
  const frames: CanonicalFrame[] = [];

  switch (signal.lane) {
    case 'main-step': {
      const slot = signal.mode === 'held' ? 'held' : signal.mode === 'in-flight' ? 'in-flight' : 'acc';
      next = applySlotCredit(next, slot, nb, {
        calls,
        callsEstimated: signal.callsEstimated,
        model: signal.model,
        toolCalls: signal.toolCalls,
      });
      if (signal.used !== undefined || signal.size !== undefined) {
        next = {
          ...next,
          contextUsed: signal.used ?? next.contextUsed,
          contextMax: signal.size ?? next.contextMax,
        };
        if (signal.emitFrame === true) {
          frames.push({
            kind: 'usage.update',
            used: next.contextUsed ?? 0,
            size: next.contextMax ?? 0,
            ...(signal.costUsd !== undefined ? { costUsd: signal.costUsd } : {}),
          });
        }
      }
      return { state: withTime(next), frames };
    }

    case 'main-cumulative': {
      if (nb) {
        const cumNb = toCumulativeSnapshot(nb);
        const modelKey = signal.model ?? '__total__';
        if (signal.origin === 'resume-seed') {
          next = {
            ...next,
            cumulativeBaselines: { ...next.cumulativeBaselines, [modelKey]: cumNb },
            latestTotalCumulative: modelKey === '__total__' ? cumNb : next.latestTotalCumulative,
            turnBaseCumulative: modelKey === '__total__' ? cumNb : next.turnBaseCumulative,
          };
          return { state: withTime(next), frames };
        }
        const prev = next.cumulativeBaselines[modelKey];
        const delta = diffCumulative(prev, cumNb, profile.supportsNegativeResetDetection);
        next = {
          ...next,
          cumulativeBaselines: { ...next.cumulativeBaselines, [modelKey]: cumNb },
          latestTotalCumulative: modelKey === '__total__' ? cumNb : next.latestTotalCumulative,
        };
        if (signal.mode === 'in-flight') {
          next = applySlotCredit(next, 'in-flight', delta, { calls, model: signal.model });
        } else if (signal.mode === 'held') {
          next = applySlotCredit(next, 'held', delta, { calls, callsEstimated: signal.callsEstimated, model: signal.model });
        } else {
          next = applySlotCredit(next, 'acc', delta, {
            calls,
            callsEstimated: signal.callsEstimated,
            model: signal.model,
            toolCalls: signal.toolCalls,
          });
        }
      } else if (calls > 0) {
        next = applySlotCredit(next, 'acc', undefined, { calls, callsEstimated: signal.callsEstimated, model: signal.model });
      }
      return { state: withTime(next), frames };
    }

    case 'subagent': {
      if (profile.foldSubagentIntoParent === false) {
        return { state: withTime(next), frames };
      }
      const slot = signal.mode === 'held' ? 'held' : 'acc';
      next = applySlotCredit(next, slot, nb, {
        calls,
        callsEstimated: signal.callsEstimated,
        model: signal.model,
        toolCalls: signal.toolCalls,
      });
      return { state: withTime(next), frames };
    }

    case 'background-pool': {
      next = applySlotCredit(next, 'background', nb, {
        calls,
        callsEstimated: signal.callsEstimated,
        model: signal.model,
      });
      return { state: withTime(next), frames };
    }

    case 'context-pressure': {
      const nextUsed = signal.used !== undefined ? signal.used : signal.origin === 'compaction' && profile.contextResetOnCompaction ? 0 : next.contextUsed;
      const nextMax = signal.size !== undefined ? signal.size : next.contextMax;
      next = {
        ...next,
        contextUsed: nextUsed,
        contextMax: nextMax,
        compactBeforeUsed:
          signal.origin === 'compaction' && profile.contextResetOnCompaction ? undefined : next.compactBeforeUsed,
      };
      if (signal.emitFrame !== false && (nextUsed !== undefined || nextMax !== undefined)) {
        frames.push({
          kind: 'usage.update',
          used: nextUsed ?? 0,
          size: nextMax ?? 0,
          ...(signal.costUsd !== undefined ? { costUsd: signal.costUsd } : {}),
        });
      }
      return { state: withTime(next), frames };
    }

    case 'approx-chars': {
      return {
        state: withTime({
          ...next,
          observedChars: next.observedChars + (signal.chars ?? 0),
          observedDedupToolCalls: next.observedDedupToolCalls + (signal.dedupToolCalls ?? 0),
        }),
        frames,
      };
    }
  }
}

export class UsageKernelController {
  private state: UsageKernelState = createInitialUsageState();
  private readonly emitFrame: (frame: CanonicalFrame) => void;

  constructor(
    private readonly profile: UsageKernelProfile = DEFAULT_USAGE_KERNEL_PROFILE,
    emitOrKernel?: ((frame: CanonicalFrame) => void) | { ingest(frame: CanonicalFrame): void },
    private readonly clock: { now: () => number } = { now: () => Date.now() },
    private readonly shadow?: ShadowDualRunComparator,
  ) {
    this.emitFrame =
      emitOrKernel === undefined
        ? () => undefined
        : typeof emitOrKernel === 'function'
          ? emitOrKernel
          : (frame) => emitOrKernel.ingest(frame);
  }

  get currentState(): UsageKernelState {
    return this.state;
  }

  get currentProfile(): UsageKernelProfile {
    return this.profile;
  }

  submit(signal: UsageKernelSignal): UsageKernelStepResult {
    const res = reduceUsageKernel(this.state, signal, this.profile, this.clock.now());
    this.state = res.state;
    for (const frame of res.frames) {
      if (this.shadow && frame.kind === 'usage.update') {
        const { kind, ...rest } = frame;
        this.shadow.recordKernel({ ...rest, type: kind } as EngineEvent);
      }
      this.emitFrame(frame);
    }
    return res;
  }

  snapshot(opts?: { includeHeld?: boolean; turnId?: number }): UsageInFlightSnapshot | null {
    return selectInFlightUsageSnapshot(this.state, { ...opts, profile: this.profile });
  }

  finish(opts?: {
    turnId?: number;
    takeHeld?: boolean;
    apiCalls?: number;
    apiCallsEstimated?: boolean;
    fallbackSnapshot?: UsageInfo;
    compactBeforeUsed?: number;
  }): UsageInfo | undefined {
    return this.submit({ kind: 'usage.control', op: 'turn-settled', ...opts }).settledUsage;
  }

  takeBackground(): UsageInfo | undefined {
    return this.submit({ kind: 'usage.control', op: 'background-flushed' }).backgroundFlushed;
  }
}
