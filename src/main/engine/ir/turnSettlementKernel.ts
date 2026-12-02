import type { EngineEvent, SessionStatus, TurnOrigin as SharedTurnOrigin, UsageInfo } from '@shared/types';
import type { TurnSettlementKernelProfile } from './protocolProfile';
import type { CanonicalFrame as IrCanonicalFrame } from './types';
import type { ShadowDualRunComparator } from './shadowComparator';

/**
 * TurnSettlementKernel (K2) — 跨 8 引擎统一的纯回合结算 & 静默窗归约器。
 *
 * 收编目标（K2）：
 *  - 8 份私有回合收尾（finishTurn / settleTurn / emitActivePromptEnded / antigravityTurnEnd / piTurnEnd 等）
 *  - 6 份私有自起接续回合标志（spontaneous / selfResumed / injectedTurnActive / bgTurn / backgroundTurnActive）
 *  - `session/turnOrdering.ts` 与 `infra/turnSettle.ts` 的静默窗启发式
 *  - `turn.started` 显式携带可选 `origin?: TurnOrigin`
 *
 * 硬规则 R2 / R3：零引擎 id、零墙钟/Timer 副作用，所有时间均通过 `clockMs` 参数注入。
 */

export type TurnBackgroundKind = 'compact' | 'goal-idle' | 'task';

export interface ActiveTurnRecord {
  readonly turnId: number;
  readonly origin: SharedTurnOrigin;
  readonly startedAtMs: number;
  readonly backgroundKind?: TurnBackgroundKind;
  readonly quietDeadlineMs?: number;
  readonly watchdogDeadlineMs?: number;
  readonly keepDurationKey?: boolean;
}

export interface TurnSettlementState {
  readonly nextTurnId: number;
  readonly activeTurn: ActiveTurnRecord | undefined;
  readonly activeSpontaneousTurn?: ActiveTurnRecord | undefined;
  readonly spontaneousTurns?: readonly ActiveTurnRecord[];
  readonly settledTurnIds: readonly number[];
  readonly cancelRequested: boolean;
  readonly turnHadError: boolean;
  readonly pendingBackgroundKind: TurnBackgroundKind | undefined;
  readonly disposed: boolean;
}

export type TurnSettlementEvidence =
  | {
      readonly kind: 'turn.settlement';
      readonly op: 'prompt-dispatched';
      readonly turnId?: number;
      readonly exactTurnId?: boolean;
      readonly origin?: SharedTurnOrigin;
      readonly emitFrames?: boolean;
      readonly preemptSpontaneous?: boolean;
      readonly backgroundPending?: boolean;
      readonly activeGoal?: boolean;
      readonly keepDurationKey?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'turn.settlement';
      readonly op: 'spontaneous-started';
      readonly turnId?: number;
      readonly exactTurnId?: boolean;
      readonly allowOverlap?: boolean;
      readonly origin?: SharedTurnOrigin;
      readonly backgroundKind?: TurnBackgroundKind;
      readonly watchdogMs?: number;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'turn.settlement';
      readonly op: 'pending-background-kind';
      readonly backgroundKind: TurnBackgroundKind | undefined;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'turn.settlement';
      readonly op: 'activity';
      readonly watchdogMs?: number;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'turn.settlement';
      readonly op: 'cancel-requested';
      readonly atMs?: number;
    }
  | {
      readonly kind: 'turn.settlement';
      readonly op: 'cancel-cleared';
      readonly atMs?: number;
    }
  | {
      readonly kind: 'turn.settlement';
      readonly op: 'error-flagged';
      readonly atMs?: number;
    }
  | {
      readonly kind: 'turn.settlement';
      readonly op: 'watchdog-fired';
      readonly idleMin: number;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'turn.settlement';
      readonly op: 'watchdog-killed';
      readonly message: string;
      readonly code?: string;
      readonly backgroundPending?: boolean;
      readonly usage?: UsageInfo;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'turn.settlement';
      readonly op: 'turn-finished';
      readonly turnId?: number;
      readonly stopReason?: string;
      readonly backgroundKind?: TurnBackgroundKind;
      readonly activeGoal?: boolean;
      readonly showStats?: boolean;
      readonly backgroundPending?: boolean;
      readonly usage?: UsageInfo;
      readonly durationMs?: number;
      readonly apiDurationMs?: number;
      readonly outputDurationMs?: number;
      readonly subagentDurationMs?: number;
      readonly resolvedModel?: string;
      readonly quotaExhausted?: boolean;
      readonly userStopped?: boolean;
      readonly emitIdle?: boolean;
      readonly errorMessage?: string;
      readonly errorCode?: string;
      readonly errorTransient?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'turn.settlement';
      readonly op: 'clock-tick';
      readonly backgroundPending?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'turn.settlement';
      readonly op: 'disposed';
      readonly settleOpenTurn?: boolean;
      readonly stopReason?: string;
      readonly backgroundPending?: boolean;
      readonly usage?: UsageInfo;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'turn.settlement';
      readonly op: 'turn-abandoned';
      readonly atMs?: number;
    };

export interface TurnSettlementStepResult {
  readonly state: TurnSettlementState;
  readonly frames: readonly IrCanonicalFrame[];
  readonly nextDeadlineMs: number | null | undefined;
}

const MAX_SETTLED_TURNS = 256;
const MAX_SPONTANEOUS_TURNS = 16;

export function createInitialTurnSettlementState(initialTurnId = 0): TurnSettlementState {
  return {
    nextTurnId: initialTurnId,
    activeTurn: undefined,
    activeSpontaneousTurn: undefined,
    spontaneousTurns: undefined,
    settledTurnIds: [],
    cancelRequested: false,
    turnHadError: false,
    pendingBackgroundKind: undefined,
    disposed: false,
  };
}

function allSpontaneous(state: TurnSettlementState): readonly ActiveTurnRecord[] {
  if (state.spontaneousTurns && state.spontaneousTurns.length > 0) return state.spontaneousTurns;
  return state.activeSpontaneousTurn ? [state.activeSpontaneousTurn] : [];
}

function withSpontaneousList(
  state: TurnSettlementState,
  list: readonly ActiveTurnRecord[],
): Pick<TurnSettlementState, 'activeSpontaneousTurn' | 'spontaneousTurns'> {
  return {
    activeSpontaneousTurn: list[0],
    spontaneousTurns: list.length > 0 ? list : undefined,
  };
}

function recordSettledTurnId(settled: readonly number[], turnId: number): readonly number[] {
  if (settled.includes(turnId)) return settled;
  const next = [...settled, turnId];
  if (next.length > MAX_SETTLED_TURNS) next.shift();
  return next;
}

function computeNextDeadline(
  active: ActiveTurnRecord | undefined,
  spontaneousList: readonly ActiveTurnRecord[] = [],
): number | null {
  const candidates: number[] = [];
  if (active?.quietDeadlineMs !== undefined) candidates.push(active.quietDeadlineMs);
  if (active?.watchdogDeadlineMs !== undefined) candidates.push(active.watchdogDeadlineMs);
  for (const sp of spontaneousList) {
    if (sp.quietDeadlineMs !== undefined) candidates.push(sp.quietDeadlineMs);
    if (sp.watchdogDeadlineMs !== undefined) candidates.push(sp.watchdogDeadlineMs);
  }
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

function resolveBackgroundKind(
  explicit: TurnBackgroundKind | undefined,
  turnBgKind: TurnBackgroundKind | undefined,
  origin: SharedTurnOrigin,
  stopReason: string,
  activeGoal: boolean | undefined,
): TurnBackgroundKind | undefined {
  const candidate =
    explicit ??
    (origin !== 'user' && stopReason === 'background' ? (turnBgKind ?? 'task') : undefined);
  if (candidate !== 'task') return candidate;
  if (activeGoal === true) return undefined;
  if (activeGoal === false) return 'goal-idle';
  return 'task';
}

interface SettleActiveTurnOpts {
  turnId?: number;
  stopReason?: string;
  backgroundKind?: TurnBackgroundKind;
  activeGoal?: boolean;
  showStats?: boolean;
  backgroundPending?: boolean;
  usage?: UsageInfo;
  durationMs?: number;
  apiDurationMs?: number;
  outputDurationMs?: number;
  subagentDurationMs?: number;
  resolvedModel?: string;
  quotaExhausted?: boolean;
  userStopped?: boolean;
  emitIdle?: boolean;
  errorMessage?: string;
  errorCode?: string;
  errorTransient?: boolean;
}

function settleTurnSlot(
  state: TurnSettlementState,
  slot: 'activeTurn' | 'activeSpontaneousTurn',
  profile: TurnSettlementKernelProfile,
  nowMs: number,
  opts: SettleActiveTurnOpts,
): { state: TurnSettlementState; frames: IrCanonicalFrame[] } {
  const spList = allSpontaneous(state);
  const active =
    slot === 'activeSpontaneousTurn'
      ? (opts.turnId !== undefined ? spList.find((t) => t.turnId === opts.turnId) : spList[0])
      : state.activeTurn;
  if (!active) {
    return { state, frames: [] };
  }
  const targetTurnId = opts.turnId ?? active.turnId;
  if (state.settledTurnIds.includes(targetTurnId)) {
    return { state, frames: [] };
  }

  let stopReason = opts.stopReason;
  if (!stopReason) {
    if (slot === 'activeTurn' && state.cancelRequested) stopReason = 'cancelled';
    else if ((slot === 'activeTurn' && state.turnHadError) || opts.errorMessage) stopReason = 'error';
    else if (active.origin !== 'user' && active.origin !== 'compaction') stopReason = profile.spontaneousStopReason;
    else stopReason = 'end_turn';
  }

  const rawBackgroundKind =
    opts.backgroundKind ??
    (active.origin !== 'user' && stopReason === 'background' ? (active.backgroundKind ?? 'task') : undefined);
  const backgroundKind = resolveBackgroundKind(
    opts.backgroundKind,
    active.backgroundKind,
    active.origin,
    stopReason,
    opts.activeGoal,
  );
  const computedDuration =
    opts.durationMs !== undefined
      ? opts.durationMs
      : active.startedAtMs > 0
        ? Math.max(0, nowMs - active.startedAtMs)
        : undefined;

  const frames: IrCanonicalFrame[] = [];
  if (opts.errorMessage) {
    const resolvedCode = opts.errorCode ?? (profile.errorCodeFallbackToMessage ? opts.errorMessage : undefined);
    frames.push({
      kind: 'error',
      turnId: targetTurnId,
      source: 'provider',
      message: opts.errorMessage,
      ...(resolvedCode !== undefined ? { code: resolvedCode } : {}),
      ...(opts.errorTransient !== undefined ? { transient: opts.errorTransient } : {}),
      ...(opts.quotaExhausted ? { quotaExhausted: true } : {}),
    });
  }

  const keepDuration = Boolean(active.keepDurationKey || profile.keepDurationKey);
  const keepUsage = Boolean(profile.keepUsageKey);
  const showStats =
    opts.showStats === true ||
    (opts.showStats !== false &&
      profile.spontaneousShowStats !== false &&
      stopReason === 'background' &&
      (rawBackgroundKind === 'task' || rawBackgroundKind === 'goal-idle'))
      ? true
      : undefined;

  const resolvedSubagentDurationMs =
    opts.subagentDurationMs !== undefined
      ? opts.subagentDurationMs
      : opts.usage?.subagentGenMs !== undefined &&
          Number.isFinite(opts.usage.subagentGenMs) &&
          opts.usage.subagentGenMs > 0
        ? opts.usage.subagentGenMs
        : undefined;

  const turnEndedFrame: Extract<IrCanonicalFrame, { kind: 'turn.ended' }> = {
    kind: 'turn.ended',
    turnId: targetTurnId,
    stopReason,
    ...(opts.usage !== undefined || keepUsage ? { usage: opts.usage } : {}),
    ...(keepDuration || computedDuration !== undefined ? { durationMs: computedDuration } : {}),
    ...(opts.apiDurationMs !== undefined ? { apiDurationMs: opts.apiDurationMs } : {}),
    ...(opts.outputDurationMs !== undefined ? { outputDurationMs: opts.outputDurationMs } : {}),
    ...(resolvedSubagentDurationMs !== undefined ? { subagentDurationMs: resolvedSubagentDurationMs } : {}),
    ...(opts.resolvedModel ? { resolvedModel: opts.resolvedModel } : {}),
    ...(showStats !== undefined ? { showStats } : {}),
    ...(backgroundKind !== undefined ? { backgroundKind } : {}),
    ...(opts.backgroundPending !== undefined ? { backgroundPending: opts.backgroundPending } : {}),
    ...(opts.quotaExhausted ? { quotaExhausted: true } : {}),
    ...(opts.userStopped !== undefined ? { userStopped: opts.userStopped } : {}),
  };
  frames.push(turnEndedFrame);
  const remainingSp = slot === 'activeSpontaneousTurn' ? spList.filter((t) => t.turnId !== active.turnId) : spList;
  const otherOpen =
    slot === 'activeSpontaneousTurn'
      ? state.activeTurn !== undefined || remainingSp.length > 0
      : remainingSp.length > 0;
  if (opts.emitIdle !== false && !state.disposed && !otherOpen) {
    frames.push({ kind: 'session.status', status: 'idle' });
  }

  const nextState: TurnSettlementState =
    slot === 'activeSpontaneousTurn'
      ? {
          ...state,
          ...withSpontaneousList(state, remainingSp),
          settledTurnIds: recordSettledTurnId(state.settledTurnIds, targetTurnId),
        }
      : {
          ...state,
          activeTurn: undefined,
          cancelRequested: false,
          turnHadError: false,
          settledTurnIds: recordSettledTurnId(state.settledTurnIds, targetTurnId),
        };
  return { state: nextState, frames };
}

function settleActiveTurn(
  state: TurnSettlementState,
  profile: TurnSettlementKernelProfile,
  nowMs: number,
  opts: SettleActiveTurnOpts,
): { state: TurnSettlementState; frames: IrCanonicalFrame[] } {
  return settleTurnSlot(state, 'activeTurn', profile, nowMs, opts);
}

export function reduceTurnSettlement(
  state: TurnSettlementState,
  signal: TurnSettlementEvidence,
  profile: TurnSettlementKernelProfile,
  clockMs: number,
): TurnSettlementStepResult {
  const nowMs = signal.atMs ?? clockMs;

  if (state.disposed && signal.op !== 'disposed') {
    return { state, frames: [], nextDeadlineMs: undefined };
  }

  switch (signal.op) {
    case 'pending-background-kind': {
      const spList = allSpontaneous(state);
      if (spList.length > 0) {
        const lastIdx = spList.length - 1;
        const nextSp = spList.map((rec, i) => (i === lastIdx ? { ...rec, backgroundKind: signal.backgroundKind } : rec));
        return {
          state: { ...state, ...withSpontaneousList(state, nextSp) },
          frames: [],
          nextDeadlineMs: undefined,
        };
      }
      const active = state.activeTurn;
      if (active && active.origin !== 'user') {
        return {
          state: {
            ...state,
            activeTurn: { ...active, backgroundKind: signal.backgroundKind },
          },
          frames: [],
          nextDeadlineMs: undefined,
        };
      }
      return {
        state: { ...state, pendingBackgroundKind: signal.backgroundKind },
        frames: [],
        nextDeadlineMs: undefined,
      };
    }
    case 'prompt-dispatched': {
      let cur = state;
      const frames: IrCanonicalFrame[] = [];
      if (cur.activeTurn && cur.activeTurn.origin !== 'user') {
        if (signal.preemptSpontaneous === false) {
          let spList = allSpontaneous(cur);
          if (spList.length >= MAX_SPONTANEOUS_TURNS) {
            const oldSp = settleTurnSlot(cur, 'activeSpontaneousTurn', profile, nowMs, {
              turnId: spList[0]!.turnId,
              stopReason: profile.spontaneousStopReason,
              backgroundKind: spList[0]!.backgroundKind ?? 'task',
              activeGoal: signal.activeGoal,
              backgroundPending: signal.backgroundPending,
              emitIdle: false,
            });
            cur = oldSp.state;
            frames.push(...oldSp.frames);
            spList = allSpontaneous(cur);
          }
          const nextSp = cur.activeTurn ? [...spList, cur.activeTurn] : spList;
          cur = {
            ...cur,
            ...withSpontaneousList(cur, nextSp),
            activeTurn: undefined,
          };
        } else {
          for (const sp of [...allSpontaneous(cur)]) {
            const closedSp = settleTurnSlot(cur, 'activeSpontaneousTurn', profile, nowMs, {
              turnId: sp.turnId,
              stopReason: profile.spontaneousStopReason,
              backgroundKind: sp.backgroundKind ?? 'task',
              activeGoal: signal.activeGoal,
              backgroundPending: signal.backgroundPending,
              emitIdle: false,
            });
            cur = closedSp.state;
            frames.push(...closedSp.frames);
          }
          const closed = settleActiveTurn(cur, profile, nowMs, {
            stopReason: profile.spontaneousStopReason,
            backgroundKind: cur.activeTurn!.backgroundKind ?? 'task',
            activeGoal: signal.activeGoal,
            backgroundPending: signal.backgroundPending,
            emitIdle: false,
          });
          cur = closed.state;
          frames.push(...closed.frames);
        }
      }
      if (cur.activeTurn) {
        // 已有活跃 prompt 回合时不重复建回合，保持单活跃回合不变量。
        return { state: cur, frames, nextDeadlineMs: computeNextDeadline(cur.activeTurn, allSpontaneous(cur)) };
      }
      const turnId =
        signal.exactTurnId && signal.turnId !== undefined
          ? signal.turnId
          : signal.turnId !== undefined
            ? Math.max(cur.nextTurnId + 1, signal.turnId)
            : cur.nextTurnId + 1;
      const nextTurnId = Math.max(cur.nextTurnId, turnId);
      const origin: SharedTurnOrigin = signal.origin ?? 'user';
      const activeTurn: ActiveTurnRecord = {
        turnId,
        origin,
        startedAtMs: nowMs,
        ...(signal.keepDurationKey ? { keepDurationKey: true } : {}),
      };
      const nextState: TurnSettlementState = {
        ...cur,
        nextTurnId,
        activeTurn,
        cancelRequested: false,
        turnHadError: false,
      };
      if (signal.emitFrames !== false) {
        frames.push({ kind: 'turn.started', turnId, origin });
        frames.push({ kind: 'session.status', status: 'running' });
      }
      return {
        state: nextState,
        frames,
        nextDeadlineMs: computeNextDeadline(activeTurn, allSpontaneous(cur)),
      };
    }

    case 'spontaneous-started': {
      const spList = allSpontaneous(state);
      const duplicateTurnId =
        signal.turnId !== undefined &&
        (state.activeTurn?.turnId === signal.turnId ||
          spList.some((t) => t.turnId === signal.turnId) ||
          state.settledTurnIds.includes(signal.turnId));
      if (!profile.supportsSpontaneousTurns || duplicateTurnId) {
        return { state, frames: [], nextDeadlineMs: undefined };
      }
      const hasOpen = state.activeTurn !== undefined || spList.length > 0;
      if (hasOpen && signal.allowOverlap !== true) {
        return { state, frames: [], nextDeadlineMs: undefined };
      }
      const turnId =
        signal.exactTurnId && signal.turnId !== undefined
          ? signal.turnId
          : signal.turnId !== undefined
            ? Math.max(state.nextTurnId + 1, signal.turnId)
            : state.nextTurnId + 1;
      const origin: SharedTurnOrigin =
        signal.origin ?? (signal.backgroundKind === 'compact' ? 'compaction' : 'continuation');
      const backgroundKind = signal.backgroundKind ?? state.pendingBackgroundKind ?? 'task';
      const quietDeadlineMs = profile.selfResumedQuietMs > 0 ? nowMs + profile.selfResumedQuietMs : undefined;
      const watchdogDeadlineMs = signal.watchdogMs && signal.watchdogMs > 0 ? nowMs + signal.watchdogMs : undefined;
      const rec: ActiveTurnRecord = {
        turnId,
        origin,
        startedAtMs: nowMs,
        backgroundKind,
        ...(quietDeadlineMs !== undefined ? { quietDeadlineMs } : {}),
        ...(watchdogDeadlineMs !== undefined ? { watchdogDeadlineMs } : {}),
      };
      if (!hasOpen) {
        const nextState: TurnSettlementState = {
          ...state,
          nextTurnId: Math.max(state.nextTurnId, turnId),
          activeTurn: rec,
          pendingBackgroundKind: undefined,
          cancelRequested: false,
          turnHadError: false,
        };
        return {
          state: nextState,
          frames: [
            { kind: 'turn.started', turnId, origin },
            { kind: 'session.status', status: 'running' },
          ],
          nextDeadlineMs: computeNextDeadline(rec),
        };
      }
      const nextSp = spList.length >= MAX_SPONTANEOUS_TURNS ? [...spList.slice(1), rec] : [...spList, rec];
      const nextState: TurnSettlementState = {
        ...state,
        nextTurnId: Math.max(state.nextTurnId, turnId),
        ...withSpontaneousList(state, nextSp),
        pendingBackgroundKind: undefined,
      };
      return {
        state: nextState,
        frames: [
          { kind: 'turn.started', turnId, origin },
          { kind: 'session.status', status: 'running' },
        ],
        nextDeadlineMs: computeNextDeadline(nextState.activeTurn, nextSp),
      };
    }

    case 'activity': {
      const active = state.activeTurn;
      const spList = allSpontaneous(state);
      if (!active && spList.length === 0) return { state, frames: [], nextDeadlineMs: undefined };
      const updateRec = (rec: ActiveTurnRecord): ActiveTurnRecord => {
        const quietDeadlineMs =
          rec.origin !== 'user' && profile.selfResumedQuietMs > 0 ? nowMs + profile.selfResumedQuietMs : rec.quietDeadlineMs;
        const watchdogDeadlineMs =
          signal.watchdogMs && signal.watchdogMs > 0 ? nowMs + signal.watchdogMs : rec.watchdogDeadlineMs;
        return {
          ...rec,
          ...(quietDeadlineMs !== undefined ? { quietDeadlineMs } : {}),
          ...(watchdogDeadlineMs !== undefined ? { watchdogDeadlineMs } : {}),
        };
      };
      const nextActive = active ? updateRec(active) : undefined;
      const nextSp = spList.map(updateRec);
      return {
        state: { ...state, activeTurn: nextActive, ...withSpontaneousList(state, nextSp) },
        frames: [],
        nextDeadlineMs: computeNextDeadline(nextActive, nextSp),
      };
    }

    case 'cancel-requested':
      return {
        state: { ...state, cancelRequested: true },
        frames: [],
        nextDeadlineMs: undefined,
      };

    case 'cancel-cleared':
      return {
        state: { ...state, cancelRequested: false },
        frames: [],
        nextDeadlineMs: undefined,
      };

    case 'error-flagged':
      return {
        state: { ...state, turnHadError: true },
        frames: [],
        nextDeadlineMs: undefined,
      };

    case 'watchdog-fired': {
      const active = state.activeTurn ?? allSpontaneous(state)[0];
      if (!active) return { state, frames: [], nextDeadlineMs: undefined };
      return {
        state,
        frames: [
          {
            kind: 'error',
            turnId: active.turnId,
            source: 'client',
            code: 'watchdog-idle-timeout',
            transient: true,
            message: `Turn unresponsive (no activity for ${signal.idleMin} min) — interrupt sent`,
          },
        ],
        nextDeadlineMs: undefined,
      };
    }

    case 'watchdog-killed': {
      const spList = allSpontaneous(state);
      const targetSlot: 'activeTurn' | 'activeSpontaneousTurn' | undefined = state.activeTurn
        ? 'activeTurn'
        : spList.length > 0
          ? 'activeSpontaneousTurn'
          : undefined;
      if (!targetSlot) return { state, frames: [], nextDeadlineMs: undefined };
      const killed = settleTurnSlot(state, targetSlot, profile, nowMs, {
        ...(targetSlot === 'activeSpontaneousTurn' ? { turnId: spList[0]!.turnId } : {}),
        stopReason: profile.watchdogKillStopReason,
        userStopped: false,
        backgroundPending: signal.backgroundPending,
        usage: signal.usage,
        errorMessage: signal.message,
        errorCode: signal.code ?? 'watchdog-kill-escalated',
      });
      return {
        state: killed.state,
        frames: killed.frames,
        nextDeadlineMs: computeNextDeadline(killed.state.activeTurn, allSpontaneous(killed.state)),
      };
    }

    case 'turn-finished': {
      const spList = allSpontaneous(state);
      if (signal.turnId !== undefined) {
        if (state.activeTurn?.turnId === signal.turnId) {
          const settled = settleTurnSlot(state, 'activeTurn', profile, nowMs, signal);
          return {
            state: settled.state,
            frames: settled.frames,
            nextDeadlineMs: computeNextDeadline(settled.state.activeTurn, allSpontaneous(settled.state)),
          };
        }
        if (spList.some((t) => t.turnId === signal.turnId)) {
          const settled = settleTurnSlot(state, 'activeSpontaneousTurn', profile, nowMs, signal);
          return {
            state: settled.state,
            frames: settled.frames,
            nextDeadlineMs: computeNextDeadline(settled.state.activeTurn, allSpontaneous(settled.state)),
          };
        }
        return {
          state,
          frames: [],
          nextDeadlineMs: computeNextDeadline(state.activeTurn, spList),
        };
      }
      const targetSlot: 'activeTurn' | 'activeSpontaneousTurn' | undefined = state.activeTurn
        ? 'activeTurn'
        : spList.length > 0
          ? 'activeSpontaneousTurn'
          : undefined;
      if (!targetSlot) {
        return { state, frames: [], nextDeadlineMs: undefined };
      }
      const settled = settleTurnSlot(state, targetSlot, profile, nowMs, signal);
      return {
        state: settled.state,
        frames: settled.frames,
        nextDeadlineMs: computeNextDeadline(settled.state.activeTurn, allSpontaneous(settled.state)),
      };
    }

    case 'clock-tick': {
      let cur = state;
      const frames: IrCanonicalFrame[] = [];
      for (const rec of [...allSpontaneous(cur)]) {
        if (rec.quietDeadlineMs !== undefined && nowMs >= rec.quietDeadlineMs) {
          const quietSettled = settleTurnSlot(cur, 'activeSpontaneousTurn', profile, nowMs, {
            turnId: rec.turnId,
            stopReason: profile.spontaneousStopReason,
            backgroundKind: rec.backgroundKind ?? 'task',
            backgroundPending: signal.backgroundPending,
          });
          cur = quietSettled.state;
          frames.push(...quietSettled.frames);
          continue;
        }
        if (rec.watchdogDeadlineMs !== undefined && nowMs >= rec.watchdogDeadlineMs) {
          const wdSettled = settleTurnSlot(cur, 'activeSpontaneousTurn', profile, nowMs, {
            turnId: rec.turnId,
            stopReason: profile.watchdogKillStopReason,
            userStopped: false,
            backgroundPending: signal.backgroundPending,
            errorMessage: 'Turn watchdog ceiling exceeded',
            errorCode: 'watchdog-kill-escalated',
            errorTransient: true,
          });
          cur = wdSettled.state;
          frames.push(...wdSettled.frames);
        }
      }
      if (cur.activeTurn) {
        const rec = cur.activeTurn;
        if (rec.quietDeadlineMs !== undefined && nowMs >= rec.quietDeadlineMs) {
          const quietSettled = settleTurnSlot(cur, 'activeTurn', profile, nowMs, {
            stopReason: profile.spontaneousStopReason,
            backgroundKind: rec.backgroundKind ?? 'task',
            backgroundPending: signal.backgroundPending,
          });
          cur = quietSettled.state;
          frames.push(...quietSettled.frames);
        } else if (rec.watchdogDeadlineMs !== undefined && nowMs >= rec.watchdogDeadlineMs) {
          const wdSettled = settleTurnSlot(cur, 'activeTurn', profile, nowMs, {
            stopReason: profile.watchdogKillStopReason,
            userStopped: false,
            backgroundPending: signal.backgroundPending,
            errorMessage: 'Turn watchdog ceiling exceeded',
            errorCode: 'watchdog-kill-escalated',
            errorTransient: true,
          });
          cur = wdSettled.state;
          frames.push(...wdSettled.frames);
        }
      }
      return {
        state: cur,
        frames,
        nextDeadlineMs: computeNextDeadline(cur.activeTurn, allSpontaneous(cur)),
      };
    }

    case 'disposed': {
      let cur: TurnSettlementState = { ...state, disposed: true };
      const frames: IrCanonicalFrame[] = [];
      if (signal.settleOpenTurn !== false) {
        for (const sp of [...allSpontaneous(cur)]) {
          const closed = settleTurnSlot(cur, 'activeSpontaneousTurn', profile, nowMs, {
            turnId: sp.turnId,
            stopReason: signal.stopReason ?? 'cancelled',
            backgroundPending: signal.backgroundPending,
            usage: signal.usage,
            emitIdle: false,
          });
          cur = closed.state;
          frames.push(...closed.frames);
        }
        if (cur.activeTurn) {
          const closed = settleTurnSlot(cur, 'activeTurn', profile, nowMs, {
            stopReason: signal.stopReason ?? 'cancelled',
            backgroundPending: signal.backgroundPending,
            usage: signal.usage,
            emitIdle: false,
          });
          cur = closed.state;
          frames.push(...closed.frames);
        }
      } else {
        cur = {
          ...cur,
          activeTurn: undefined,
          activeSpontaneousTurn: undefined,
          spontaneousTurns: undefined,
          cancelRequested: false,
          turnHadError: false,
        };
      }
      return { state: cur, frames, nextDeadlineMs: null };
    }

    case 'turn-abandoned':
      return {
        state: {
          ...state,
          activeTurn: undefined,
          activeSpontaneousTurn: undefined,
          spontaneousTurns: undefined,
          cancelRequested: false,
          turnHadError: false,
        },
        frames: [],
        nextDeadlineMs: null,
      };
  }
}

/**
 * 宿主级回合静默窗 / 空转重放延窗纯状态机（吸收 `infra/turnSettle.ts` 与 `session/turnOrdering.ts` 的静默窗启发式）。
 */
export type SettleWindowPhase = 'idle' | 'waiting-bg' | 'waiting-quiet' | 'waiting-recovery' | 'settled';

export interface SettleWindowState {
  readonly phase: SettleWindowPhase;
  readonly deadlineMs: number | undefined;
  readonly stopReason: string | undefined;
  readonly quotaExhausted: boolean | undefined;
  readonly recoveryToken: number;
}

export function createInitialSettleWindowState(): SettleWindowState {
  return {
    phase: 'idle',
    deadlineMs: undefined,
    stopReason: undefined,
    quotaExhausted: undefined,
    recoveryToken: 0,
  };
}

export function isNoOpTurnEndSignal(
  usage: UsageInfo | undefined,
  durationMs: number | undefined,
  profile: Pick<TurnSettlementKernelProfile, 'supportsNoOpReplayGuard'>,
): boolean {
  if (!profile.supportsNoOpReplayGuard || durationMs === undefined) return false;
  const tokens = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) + (usage?.cachedInputTokens ?? 0);
  return tokens === 0 && durationMs < 1_000;
}

export function computeSettleQuietDelayMs(
  usage: UsageInfo | undefined,
  durationMs: number | undefined,
  profile: Pick<TurnSettlementKernelProfile, 'quietWindowMs' | 'noOpVerifyMs' | 'supportsNoOpReplayGuard'>,
  override?: { settleMs?: number; verifyMs?: number },
): number {
  const noOp = isNoOpTurnEndSignal(usage, durationMs, profile);
  if (noOp) return override?.verifyMs ?? profile.noOpVerifyMs;
  return override?.settleMs ?? profile.quietWindowMs;
}

/**
 * 运行期回合结算控制器（组合纯归约器 `reduceTurnSettlement` + 可注入时钟 + 可选影子双跑器）。
 */
export interface TurnSettlementClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const DEFAULT_TURN_CLOCK: TurnSettlementClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class TurnSettlementController {
  private state: TurnSettlementState;
  private timer: unknown | undefined;
  private engineTurnId: number | string | undefined;
  private promptWaiterResolve: (() => void) | undefined;
  private readonly emitFrame: (frame: IrCanonicalFrame) => void;

  constructor(
    private readonly profile: TurnSettlementKernelProfile,
    emitOrKernel: ((frame: IrCanonicalFrame) => void) | { ingest(frame: IrCanonicalFrame): void },
    private readonly clock: TurnSettlementClock = DEFAULT_TURN_CLOCK,
    private readonly shadow?: ShadowDualRunComparator,
    initialTurnId = 0,
  ) {
    this.emitFrame =
      typeof emitOrKernel === 'function' ? emitOrKernel : (frame) => emitOrKernel.ingest(frame);
    this.state = createInitialTurnSettlementState(initialTurnId);
  }

  get turnId(): number {
    return this.state.nextTurnId;
  }

  get activeTurn(): ActiveTurnRecord | undefined {
    return this.state.activeTurn;
  }

  get startedAtMs(): number {
    return (this.state.activeTurn ?? allSpontaneous(this.state)[0])?.startedAtMs ?? 0;
  }

  isTurnActive(): boolean {
    return this.state.activeTurn !== undefined || allSpontaneous(this.state).length > 0;
  }

  hasOpenTurn(turnId?: number): boolean {
    if (turnId === undefined) return this.isTurnActive();
    return (
      this.state.activeTurn?.turnId === turnId ||
      allSpontaneous(this.state).some((t) => t.turnId === turnId)
    );
  }

  isSpontaneous(): boolean {
    return (
      allSpontaneous(this.state).length > 0 ||
      (this.state.activeTurn !== undefined && this.state.activeTurn.origin !== 'user')
    );
  }

  isPromptPending(): boolean {
    return (
      this.promptWaiterResolve !== undefined ||
      (this.state.activeTurn !== undefined && this.state.activeTurn.origin === 'user')
    );
  }

  origin(): SharedTurnOrigin | undefined {
    return this.state.activeTurn?.origin;
  }

  getEngineTurnId(): number | string | undefined {
    return this.engineTurnId;
  }

  setEngineTurnId(id: number | string | undefined): void {
    this.engineTurnId = id;
  }

  isCancelRequested(): boolean {
    return this.state.cancelRequested;
  }

  isErrorFlagged(): boolean {
    return this.state.turnHadError;
  }

  /** 确保存在外部协调的 prompt 等待句柄（由 finish/dispose 自动兑现）。 */
  createPromptWaiter(): Promise<void> {
    this.resolvePromptWaiter();
    return new Promise<void>((resolve) => {
      this.promptWaiterResolve = resolve;
    });
  }

  resolvePromptWaiter(): void {
    const resolve = this.promptWaiterResolve;
    this.promptWaiterResolve = undefined;
    resolve?.();
  }

  /** 在适配器重连/reset 等场景重置回合序号或清除陈旧挂起态（不发事件）。 */
  syncNextTurnId(turnId: number): void {
    if (Number.isFinite(turnId) && turnId > this.state.nextTurnId) {
      this.state = { ...this.state, nextTurnId: turnId };
    }
  }

  submit(signal: TurnSettlementEvidence): readonly IrCanonicalFrame[] {
    const res = reduceTurnSettlement(this.state, signal, this.profile, this.clock.now());
    const wasActive = this.state.activeTurn !== undefined;
    this.state = res.state;
    if (res.nextDeadlineMs !== undefined) {
      this.syncTimer(res.nextDeadlineMs);
    }
    for (const frame of res.frames) {
      if (this.shadow && (frame.kind === 'turn.started' || frame.kind === 'turn.ended' || frame.kind === 'session.status')) {
        const { kind, ...rest } = frame;
        this.shadow.recordKernel({ ...rest, type: kind } as EngineEvent);
      }
      this.emitFrame(frame);
    }
    if (wasActive && this.state.activeTurn === undefined) {
      this.engineTurnId = undefined;
      this.resolvePromptWaiter();
    }
    return res.frames;
  }

  private syncTimer(deadlineMs: number | null): void {
    this.clearTimer();
    if (deadlineMs === null) return;
    const delayMs = Math.max(0, deadlineMs - this.clock.now());
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined;
      this.submit({ kind: 'turn.settlement', op: 'clock-tick' });
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    this.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }
}

export type { SharedTurnOrigin as TurnOrigin, SessionStatus };
