/**
 * G3 `usage.timing-conservation` — per-call 引擎的回合耗时区间采样与守恒判定。
 *
 * 从 `turnInvariantLedger` 拆出独立有界状态器，使主台账分支体量留在预算阈值内，
 * 同时保持工具并集（`@shared/usageSummary.toolUnionMs`）与独立审批等待的精确闭环。
 */
import { isAbortingTurnStopReason } from '@shared/steerPolicy';
import type { EngineEvent, EngineId } from '@shared/types';
import { toolUnionMs, type ToolInterval } from '@shared/usageSummary';
import type { UsageTimingProfile } from './ir';

const TIMING_API_OVERSHOOT_SLACK_MS = 1_000;
const TIMING_CONSERVATION_ABS_TOL_MS = 3_000;
const TIMING_CONSERVATION_REL_TOL = 0.01;
const DEFAULT_PER_CALL_TIMING_ENGINES: ReadonlySet<EngineId> = new Set(['omp', 'pi']);

export interface ToolTimingState {
  openedAt?: number;
  closedAt?: number;
  durationKnown: boolean;
  terminal: boolean;
  background: boolean;
  /** 前台工具途中转后台（如 async bash/task）：保留其分离前的前台阻塞区间，不被 background=true 整段抹零。 */
  detachedToBackground?: boolean;
}

export interface TurnTimingState {
  startedAt: number;
  tools: Map<string, ToolTimingState>;
  hasUnknownTool: boolean;
  hasRetry: boolean;
  hasCompactionNotice: boolean;
  waitIntervals: ToolInterval[];
  openWaits: Map<string, number>;
}

export type TimingConservationViolation = {
  reason: 'api-exceeds-wall' | 'non-conserving-sum';
  turnId: number;
  apiMs: number;
  toolUnionMs: number;
  waitMs: number;
  busyUnionMs?: number;
  wallMs: number;
  residualMs?: number;
  toleranceMs?: number;
};

export interface TimingConservationEvalOptions {
  /** 是否检查 `wallMs - (api + busy) > tolerance` 下界亏空（确定性测试为 true；生产运行时仅检物理超界，合法 `otherMs` 不误报）。 */
  checkDeficit?: boolean;
}

export interface TimingProfileResolver {
  staticEngine?: EngineId;
  usageTimingProfile?: UsageTimingProfile;
  usageTimingProfileOf?: (sessionId: string, engine?: EngineId) => UsageTimingProfile | undefined;
}

export function isPerCallTimingEngine(
  resolver: TimingProfileResolver,
  sessionId: string,
  engine: EngineId | undefined,
): boolean {
  if (resolver.usageTimingProfile !== undefined) {
    return resolver.usageTimingProfile.main === 'per-call';
  }
  const resolvedEngine = engine ?? resolver.staticEngine;
  if (resolver.usageTimingProfileOf !== undefined) {
    try {
      const profile = resolver.usageTimingProfileOf(sessionId, resolvedEngine);
      if (profile !== undefined) return profile.main === 'per-call';
    } catch {
      /* 回调异常时退回保守判定 */
    }
  }
  return resolvedEngine !== undefined && DEFAULT_PER_CALL_TIMING_ENGINES.has(resolvedEngine);
}

export function createTurnTimingState(startedAt: number): TurnTimingState {
  return {
    startedAt,
    tools: new Map(),
    hasUnknownTool: false,
    hasRetry: false,
    hasCompactionNotice: false,
    waitIntervals: [],
    openWaits: new Map(),
  };
}

export function recordTurnToolTiming(
  turnTiming: TurnTimingState | undefined,
  event: Extract<EngineEvent, { type: 'tool.upsert' }>,
  terminal: boolean,
  prevBackground: boolean,
  now: number,
  maxActiveTools: number,
): void {
  if (turnTiming === undefined) return;
  const isBg = event.content?.background === true || prevBackground;
  const existing = turnTiming.tools.get(event.toolCallId);
  if (existing === undefined) {
    if (isBg) return;
    if (turnTiming.tools.size >= maxActiveTools) {
      turnTiming.hasUnknownTool = true;
      return;
    }
    turnTiming.tools.set(event.toolCallId, {
      ...(terminal ? {} : { openedAt: now }),
      durationKnown: false,
      terminal,
      background: false,
    });
    return;
  }
  if (isBg) {
    if (!existing.background && !existing.terminal && existing.openedAt !== undefined) {
      existing.terminal = true;
      existing.detachedToBackground = true;
      existing.closedAt = Math.max(existing.openedAt, now);
      existing.durationKnown = true;
    }
    existing.background = true;
    return;
  }
  if (terminal && !existing.terminal) {
    existing.terminal = true;
    if (existing.openedAt !== undefined) {
      existing.closedAt = Math.max(existing.openedAt, now);
      existing.durationKnown = true;
    }
  } else if (!terminal && existing.terminal && !existing.detachedToBackground) {
    existing.terminal = false;
    existing.durationKnown = false;
    existing.closedAt = undefined;
    existing.openedAt = existing.openedAt ?? now;
  }
}

export function evaluateTurnTimingConservation(
  turnTiming: TurnTimingState | undefined,
  event: Extract<EngineEvent, { type: 'turn.ended' }>,
  turnEndAt: number,
  perCall: boolean,
  options: TimingConservationEvalOptions = {},
): TimingConservationViolation | undefined {
  if (!perCall || turnTiming === undefined) return undefined;
  const wallMs = event.durationMs;
  const apiMs = event.apiDurationMs;
  if (
    typeof wallMs !== 'number' ||
    !Number.isFinite(wallMs) ||
    wallMs < 0 ||
    typeof apiMs !== 'number' ||
    !Number.isFinite(apiMs) ||
    apiMs < 0
  ) {
    return undefined;
  }

  const intervals: ToolInterval[] = [];
  let hasIncompleteForegroundTool = turnTiming.hasUnknownTool;
  for (const tool of turnTiming.tools.values()) {
    if (tool.background && !tool.detachedToBackground) continue;
    if (!tool.terminal || !tool.durationKnown || tool.openedAt === undefined || tool.closedAt === undefined) {
      hasIncompleteForegroundTool = true;
      continue;
    }
    intervals.push({ start: tool.openedAt, end: tool.closedAt });
  }

  const toolUnion = intervals.length > 0 ? toolUnionMs(intervals, turnEndAt, wallMs) : 0;
  const waitMs =
    turnTiming.waitIntervals.length > 0 ? toolUnionMs(turnTiming.waitIntervals, turnEndAt, wallMs) : 0;
  const busyUnion =
    intervals.length > 0 || turnTiming.waitIntervals.length > 0
      ? toolUnionMs([...intervals, ...turnTiming.waitIntervals], turnEndAt, wallMs)
      : 0;

  // `apiMs > wallMs` 不依赖任何工具/等待完整性，必须在未知/未闭环工具提前返回前先判（防漏报）。
  if (apiMs > wallMs + TIMING_API_OVERSHOOT_SLACK_MS) {
    return {
      reason: 'api-exceeds-wall',
      turnId: event.turnId,
      apiMs: Math.round(apiMs),
      toolUnionMs: Math.round(toolUnion),
      waitMs: Math.round(waitMs),
      busyUnionMs: Math.round(busyUnion),
      wallMs: Math.round(wallMs),
    };
  }

  if (hasIncompleteForegroundTool) return undefined;

  const aborted = isAbortingTurnStopReason(event.stopReason) || event.userStopped === true;
  const hasUntimed =
    typeof event.usage?.untimedOutputTokens === 'number' &&
    Number.isFinite(event.usage.untimedOutputTokens) &&
    event.usage.untimedOutputTokens > 0;
  if (aborted || hasUntimed || turnTiming.openWaits.size > 0) return undefined;

  const toleranceMs = Math.max(TIMING_CONSERVATION_ABS_TOL_MS, wallMs * TIMING_CONSERVATION_REL_TOL);
  const signedResidual = apiMs + busyUnion - wallMs;
  if (signedResidual > toleranceMs) {
    return {
      reason: 'non-conserving-sum',
      turnId: event.turnId,
      apiMs: Math.round(apiMs),
      toolUnionMs: Math.round(toolUnion),
      waitMs: Math.round(waitMs),
      busyUnionMs: Math.round(busyUnion),
      wallMs: Math.round(wallMs),
      residualMs: Math.round(signedResidual),
      toleranceMs: Math.round(toleranceMs),
    };
  }

  const checkDeficit = options.checkDeficit !== false;
  if (
    checkDeficit &&
    !turnTiming.hasRetry &&
    !turnTiming.hasCompactionNotice &&
    event.stopReason !== 'error' &&
    -signedResidual > toleranceMs
  ) {
    return {
      reason: 'non-conserving-sum',
      turnId: event.turnId,
      apiMs: Math.round(apiMs),
      toolUnionMs: Math.round(toolUnion),
      waitMs: Math.round(waitMs),
      busyUnionMs: Math.round(busyUnion),
      wallMs: Math.round(wallMs),
      residualMs: Math.round(-signedResidual),
      toleranceMs: Math.round(toleranceMs),
    };
  }
  return undefined;
}
