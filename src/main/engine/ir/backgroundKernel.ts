import type { BackgroundEvidence } from './evidenceTypes';
import type { BackgroundKernelProfile } from './protocolProfile';

/**
 * BackgroundKernel (K1) — 跨 8 引擎统一的纯状态机后台台账归约器。
 *
 * 硬规则 R2 / R3：
 *  - 零引擎 id 字面量、零 `setTimeout`/墙钟依赖（时间一律以 `nowMs` 注入）；
 *  - 键控去重、按 kind 豁免、逐作业到期（ceiling）、待接续通道 TTL、下溢策略与
 *    tombstone 上限全部由 `BackgroundKernelProfile` 数据驱动。
 */

export type BackgroundStatusChange = 'started' | 'terminated' | 'timeout' | 'reset';

export interface BackgroundLiveEntry {
  readonly key: string;
  readonly taskKind?: string;
  readonly title?: string;
  readonly registeredAtMs: number;
  readonly expiresAtMs?: number;
}

export interface BackgroundKernelState {
  readonly aliveCount: number;
  readonly pendingCount: number;
  readonly pendingExpiresAtMs: number | undefined;
  readonly live: ReadonlyMap<string, BackgroundLiveEntry>;
  readonly retired: readonly string[];
}

export interface BackgroundStatusConclusion {
  readonly kind: 'background.status';
  readonly change: BackgroundStatusChange;
  readonly alive: number;
  readonly pending: number;
  readonly title?: string;
  readonly expectContinuation?: false;
}

export interface BackgroundCeilingExpiredInfo {
  readonly key: string;
  readonly taskKind?: string;
  readonly title?: string;
}

export interface BackgroundKernelStepResult {
  readonly state: BackgroundKernelState;
  readonly events: readonly BackgroundStatusConclusion[];
  readonly expiredKeys: readonly BackgroundCeilingExpiredInfo[];
  /** 若需调度/重排待接续 TTL 或逐作业 ceiling，返回下一次最近到期时刻（ms）；`null` = 清定时器。 */
  readonly nextDeadlineMs: number | null | undefined;
}

export interface BackgroundSnapshotItem {
  readonly key: string;
  readonly kind?: string;
  readonly status: string;
  readonly title?: string;
}

export type ExtendedBackgroundEvidence =
  | BackgroundEvidence
  | {
      readonly kind: 'bg.evidence.ext';
      readonly op: 'drain';
      readonly exceptTaskKinds?: readonly string[];
      readonly keepKeys?: ReadonlySet<string>;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'bg.evidence.ext';
      readonly op: 'quiet-reset';
      readonly atMs?: number;
    }
  | {
      readonly kind: 'bg.evidence.ext';
      readonly op: 'settle-on-continuation';
      readonly atMs?: number;
    }
  | {
      readonly kind: 'bg.evidence.ext';
      readonly op: 'snapshot-reconcile';
      readonly items: readonly BackgroundSnapshotItem[];
      readonly atMs?: number;
    }
  | {
      readonly kind: 'bg.evidence.ext';
      readonly op: 'dispatched-with-opts';
      readonly key?: string;
      readonly taskKind?: string;
      readonly title?: string;
      readonly ceilingMs?: number;
      readonly atMs?: number;
    };

export function createInitialBackgroundState(): BackgroundKernelState {
  return {
    aliveCount: 0,
    pendingCount: 0,
    pendingExpiresAtMs: undefined,
    live: new Map(),
    retired: [],
  };
}

function appendRetired(
  retired: readonly string[],
  key: string,
  retiredMax: number,
): readonly string[] {
  if (retiredMax <= 0) return retired;
  const next = retired.filter((k) => k !== key);
  while (next.length >= retiredMax) next.shift();
  next.push(key);
  return next;
}

function nextWakeupMs(state: BackgroundKernelState): number | null {
  let min: number | undefined;
  if (state.pendingCount > 0 && state.pendingExpiresAtMs !== undefined) {
    min = state.pendingExpiresAtMs;
  }
  for (const entry of state.live.values()) {
    if (entry.expiresAtMs !== undefined && (min === undefined || entry.expiresAtMs < min)) {
      min = entry.expiresAtMs;
    }
  }
  return min ?? null;
}

function statusEvent(
  change: BackgroundStatusChange,
  state: BackgroundKernelState,
  title?: string,
  expectContinuation?: false,
): BackgroundStatusConclusion {
  return {
    kind: 'background.status',
    change,
    alive: state.aliveCount,
    pending: state.pendingCount,
    ...(title !== undefined ? { title } : {}),
    ...(expectContinuation === false ? { expectContinuation: false } : {}),
  };
}

function isExemptKind(profile: BackgroundKernelProfile, taskKind: string | undefined): boolean {
  return taskKind !== undefined && profile.exemptTaskKinds.includes(taskKind);
}

function applyDispatch(
  state: BackgroundKernelState,
  profile: BackgroundKernelProfile,
  nowMs: number,
  key: string | undefined,
  taskKind: string | undefined,
  title: string | undefined,
  ceilingOverrideMs?: number,
): BackgroundKernelStepResult {
  if (isExemptKind(profile, taskKind)) {
    return { state, events: [], expiredKeys: [], nextDeadlineMs: undefined };
  }
  const effectiveKey = profile.keyed ? key : undefined;
  const nextLive = new Map(state.live);
  if (effectiveKey !== undefined) {
    if (nextLive.has(effectiveKey) || (profile.retiredMax > 0 && state.retired.includes(effectiveKey))) {
      return { state, events: [], expiredKeys: [], nextDeadlineMs: undefined };
    }
    const ceilingMs = ceilingOverrideMs ?? profile.perJobCeilingMs ?? 0;
    nextLive.set(effectiveKey, {
      key: effectiveKey,
      ...(taskKind !== undefined ? { taskKind } : {}),
      ...(title !== undefined ? { title } : {}),
      registeredAtMs: nowMs,
      ...(ceilingMs > 0 ? { expiresAtMs: nowMs + ceilingMs } : {}),
    });
  }
  const nextState: BackgroundKernelState = {
    ...state,
    aliveCount: state.aliveCount + 1,
    live: nextLive,
  };
  return {
    state: nextState,
    events: [statusEvent('started', nextState, title)],
    expiredKeys: [],
    nextDeadlineMs: nextWakeupMs(nextState),
  };
}

function applyTerminal(
  state: BackgroundKernelState,
  profile: BackgroundKernelProfile,
  nowMs: number,
  key: string | undefined,
  taskKind: string | undefined,
  title: string | undefined,
  expectContinuation: boolean | undefined,
  underflowOverride: 'compensate' | 'ignore' | undefined,
): BackgroundKernelStepResult {
  if (isExemptKind(profile, taskKind)) {
    return { state, events: [], expiredKeys: [], nextDeadlineMs: undefined };
  }
  const effectiveKey = profile.keyed ? key : undefined;
  const liveEntry = effectiveKey !== undefined ? state.live.get(effectiveKey) : undefined;
  const resolvedTitle = title ?? liveEntry?.title;
  const underflow = underflowOverride ?? profile.underflowPolicy;
  let nextLive = state.live;
  let nextRetired = state.retired;

  if (effectiveKey !== undefined) {
    if (!state.live.has(effectiveKey)) {
      return { state, events: [], expiredKeys: [], nextDeadlineMs: undefined };
    }
    const mutableLive = new Map(state.live);
    mutableLive.delete(effectiveKey);
    nextLive = mutableLive;
    nextRetired = appendRetired(state.retired, effectiveKey, profile.retiredMax);
  } else if (underflow === 'ignore' && state.aliveCount <= 0) {
    return { state, events: [], expiredKeys: [], nextDeadlineMs: undefined };
  }

  const nextAlive = Math.max(0, state.aliveCount - 1);
  const bumpPending = profile.pendingChannel && expectContinuation !== false;
  const nextPending = bumpPending ? state.pendingCount + 1 : state.pendingCount;
  const nextPendingExpiresAtMs = bumpPending
    ? profile.pendingTtlMs > 0
      ? nowMs + profile.pendingTtlMs
      : state.pendingExpiresAtMs
    : state.pendingExpiresAtMs;

  const nextState: BackgroundKernelState = {
    aliveCount: nextAlive,
    pendingCount: nextPending,
    pendingExpiresAtMs: nextPendingExpiresAtMs,
    live: nextLive,
    retired: nextRetired,
  };
  return {
    state: nextState,
    events: [statusEvent('terminated', nextState, resolvedTitle, expectContinuation === false ? false : undefined)],
    expiredKeys: [],
    nextDeadlineMs: nextWakeupMs(nextState),
  };
}

function applyRevoke(
  state: BackgroundKernelState,
  profile: BackgroundKernelProfile,
  key: string | undefined,
  title: string | undefined,
): BackgroundKernelStepResult {
  const effectiveKey = profile.keyed ? key : undefined;
  let nextLive = state.live;
  let nextRetired = state.retired;

  if (effectiveKey !== undefined) {
    if (!state.live.has(effectiveKey)) {
      return { state, events: [], expiredKeys: [], nextDeadlineMs: undefined };
    }
    const mutableLive = new Map(state.live);
    mutableLive.delete(effectiveKey);
    nextLive = mutableLive;
    nextRetired = appendRetired(state.retired, effectiveKey, profile.retiredMax);
  } else if (state.aliveCount <= 0) {
    return { state, events: [], expiredKeys: [], nextDeadlineMs: undefined };
  }

  const nextState: BackgroundKernelState = {
    ...state,
    aliveCount: Math.max(0, state.aliveCount - 1),
    live: nextLive,
    retired: nextRetired,
  };
  return {
    state: nextState,
    events: [statusEvent('reset', nextState, title)],
    expiredKeys: [],
    nextDeadlineMs: nextWakeupMs(nextState),
  };
}

function applyContinuationClaim(
  state: BackgroundKernelState,
  settleAliveOnEmptyPending: boolean,
): BackgroundKernelStepResult {
  if (state.pendingCount > 0) {
    const nextPending = state.pendingCount - 1;
    const nextState: BackgroundKernelState = {
      ...state,
      pendingCount: nextPending,
      pendingExpiresAtMs: nextPending === 0 ? undefined : state.pendingExpiresAtMs,
    };
    return {
      state: nextState,
      events: nextPending === 0 ? [statusEvent('reset', nextState)] : [],
      expiredKeys: [],
      nextDeadlineMs: nextPending === 0 ? nextWakeupMs(nextState) : undefined,
    };
  }
  if (settleAliveOnEmptyPending && state.aliveCount > 0) {
    const nextState: BackgroundKernelState = {
      ...state,
      aliveCount: 0,
    };
    return {
      state: nextState,
      events: [statusEvent('terminated', nextState, undefined, false)],
      expiredKeys: [],
      nextDeadlineMs: nextWakeupMs(nextState),
    };
  }
  return { state, events: [], expiredKeys: [], nextDeadlineMs: undefined };
}

function applyTtlSweep(
  state: BackgroundKernelState,
  profile: BackgroundKernelProfile,
  nowMs: number,
  targetKey?: string,
): BackgroundKernelStepResult {
  let nextAlive = state.aliveCount;
  let nextPending = state.pendingCount;
  let nextPendingExp = state.pendingExpiresAtMs;
  const nextLive = new Map(state.live);
  let nextRetired = state.retired;
  const expiredKeys: BackgroundCeilingExpiredInfo[] = [];

  for (const [k, entry] of state.live) {
    if (targetKey !== undefined && k !== targetKey) continue;
    if (entry.expiresAtMs !== undefined && nowMs >= entry.expiresAtMs) {
      nextLive.delete(k);
      nextRetired = appendRetired(nextRetired, k, profile.retiredMax);
      nextAlive = Math.max(0, nextAlive - 1);
      expiredKeys.push({
        key: k,
        ...(entry.taskKind !== undefined ? { taskKind: entry.taskKind } : {}),
        ...(entry.title !== undefined ? { title: entry.title } : {}),
      });
    }
  }

  let pendingExpired = false;
  if (targetKey === undefined && nextPending > 0 && nextPendingExp !== undefined && nowMs >= nextPendingExp) {
    nextPending = 0;
    nextPendingExp = undefined;
    pendingExpired = true;
  }

  if (expiredKeys.length === 0 && !pendingExpired) {
    return { state, events: [], expiredKeys: [], nextDeadlineMs: undefined };
  }

  const nextState: BackgroundKernelState = {
    aliveCount: nextAlive,
    pendingCount: nextPending,
    pendingExpiresAtMs: nextPendingExp,
    live: nextLive,
    retired: nextRetired,
  };
  return {
    state: nextState,
    events: [statusEvent('timeout', nextState)],
    expiredKeys,
    nextDeadlineMs: nextWakeupMs(nextState),
  };
}

function applyDrain(
  state: BackgroundKernelState,
  keepKeys?: ReadonlySet<string>,
  exceptTaskKinds?: readonly string[],
): BackgroundKernelStepResult {
  if (state.aliveCount === 0) {
    return { state, events: [], expiredKeys: [], nextDeadlineMs: undefined };
  }
  // 契约：drain 保留 live / retired key 集，使迟到的 started 仍被拒绝，绝不放回幽灵账。
  if (keepKeys || exceptTaskKinds?.length) {
    let keptAlive = 0;
    for (const [k, entry] of state.live) {
      const keepByKey = keepKeys?.has(k) === true;
      const keepByKind = entry.taskKind !== undefined && exceptTaskKinds?.includes(entry.taskKind) === true;
      if (keepByKey || keepByKind) keptAlive += 1;
    }
    const nextAlive = Math.min(state.aliveCount, keptAlive);
    if (nextAlive === state.aliveCount) {
      return { state, events: [], expiredKeys: [], nextDeadlineMs: undefined };
    }
    const nextState: BackgroundKernelState = { ...state, aliveCount: nextAlive };
    return {
      state: nextState,
      events: [statusEvent('timeout', nextState)],
      expiredKeys: [],
      nextDeadlineMs: nextWakeupMs(nextState),
    };
  }
  const nextState: BackgroundKernelState = { ...state, aliveCount: 0 };
  return {
    state: nextState,
    events: [statusEvent('timeout', nextState)],
    expiredKeys: [],
    nextDeadlineMs: nextWakeupMs(nextState),
  };
}

function applyEpochReset(silent: boolean): BackgroundKernelStepResult {
  const nextState = createInitialBackgroundState();
  return {
    state: nextState,
    events: silent ? [] : [statusEvent('reset', nextState)],
    expiredKeys: [],
    nextDeadlineMs: null,
  };
}

export function reduceBackgroundKernel(
  state: BackgroundKernelState,
  evidence: ExtendedBackgroundEvidence,
  profile: BackgroundKernelProfile,
  clockMs: number,
): BackgroundKernelStepResult {
  const nowMs = evidence.atMs ?? clockMs;

  if (evidence.kind === 'bg.evidence.ext') {
    switch (evidence.op) {
      case 'dispatched-with-opts':
        return applyDispatch(state, profile, nowMs, evidence.key, evidence.taskKind, evidence.title, evidence.ceilingMs);
      case 'drain':
        return applyDrain(state, evidence.keepKeys, evidence.exceptTaskKinds);
      case 'quiet-reset':
        return applyEpochReset(true);
      case 'settle-on-continuation':
        return applyContinuationClaim(state, true);
      case 'snapshot-reconcile': {
        let cur = state;
        const events: BackgroundStatusConclusion[] = [];
        let lastDeadline: number | null | undefined;
        for (const item of evidence.items) {
          if (item.status === 'running') continue;
          const step = applyTerminal(cur, profile, nowMs, item.key, item.kind, item.title, false, 'ignore');
          cur = step.state;
          events.push(...step.events);
          if (step.nextDeadlineMs !== undefined) lastDeadline = step.nextDeadlineMs;
        }
        return { state: cur, events, expiredKeys: [], nextDeadlineMs: lastDeadline };
      }
    }
  }

  switch (evidence.action) {
    case 'dispatched':
      return applyDispatch(state, profile, nowMs, evidence.key, evidence.taskKind, evidence.title);
    case 'completed':
    case 'failed':
    case 'canceled':
      return applyTerminal(
        state,
        profile,
        nowMs,
        evidence.key,
        evidence.taskKind,
        evidence.title,
        evidence.expectContinuation,
        evidence.underflowPolicy,
      );
    case 'revoked':
      return applyRevoke(state, profile, evidence.key, evidence.title);
    case 'continuation-claimed':
      return applyContinuationClaim(state, false);
    case 'ttl-sweep':
      return applyTtlSweep(state, profile, nowMs, evidence.key);
    case 'epoch-reset':
      return applyEpochReset(false);
    case 'snapshot-sync':
      if (!evidence.key) return { state, events: [], expiredKeys: [], nextDeadlineMs: undefined };
      return applyTerminal(
        state,
        profile,
        nowMs,
        evidence.key,
        evidence.taskKind,
        evidence.title,
        false,
        evidence.underflowPolicy ?? 'ignore',
      );
  }
}
