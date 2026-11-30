export type SteerAckMode = 'confirmable' | 'boundary-emulated' | 'unsupported';
export type SteerTurnTopology = 'in-turn' | 'turn-splitting' | 'hybrid';

export interface SteerPolicy {
  readonly ackMode: SteerAckMode;
  readonly turnTopology: SteerTurnTopology;
  readonly handoffTimeoutMs?: number;
}

export interface SteerPendingEntry {
  readonly messageId: string;
  readonly acceptedTurnId?: number;
  readonly hasNewOutput?: boolean;
}

export type SteerTurnEndDecision =
  | { readonly action: 'cancel'; readonly reason: 'engine' }
  | { readonly action: 'split-handoff' }
  | { readonly action: 'boundary-after-turn-end'; readonly bindNextTurnOwner: boolean }
  | { readonly action: 'none' };

export interface SteerHandoffState {
  readonly active: boolean;
}

export interface SteerCommandState {
  readonly status: 'queued' | 'dispatched' | 'bound' | 'steered';
  readonly turnKey?: string;
}

export interface SteerTurnEndCtx {
  readonly stopReason?: string;
  readonly userStopped?: boolean;
  readonly handoffActive?: boolean;
  readonly nextTurnClaimPending?: boolean;
}

export interface SteerEchoState extends SteerPendingEntry {
  readonly ackMode: SteerAckMode;
  readonly confirmedTurnId?: number;
  readonly activeTurnId?: number;
  readonly turnEnded?: boolean;
  readonly stopReason?: string;
  readonly userStopped?: boolean;
  readonly boundaryReady?: boolean;
  readonly hasOpenForegroundTools?: boolean;
}

export type SteerEchoPlacement =
  | { readonly action: 'echo-confirmed'; readonly turnId: number }
  | { readonly action: 'echo-in-turn'; readonly turnId: number }
  | { readonly action: 'echo-after-turn-end'; readonly turnId: 0; readonly bindNextTurnOwner: boolean }
  | { readonly action: 'cancel'; readonly reason: 'engine' }
  | { readonly action: 'hold' };

export interface SteerOwnerClaim<T extends { readonly activeTurnId?: number }> {
  readonly claimed: readonly (T & { readonly activeTurnId: number })[];
  readonly remaining: readonly T[];
}

export interface SteerMorphologyMessage {
  readonly id?: string;
  readonly kind: string;
  readonly turnId: number;
  readonly stopReason?: string;
  readonly userStopped?: boolean;
}

export interface SteerMorphologyAnomaly {
  readonly code: 'orphan-echo' | 'turn-end-order-inversion' | 'background-steer-continuation' | 'user-before-substantive-turn-end';
  readonly index: number;
  readonly messageId?: string;
  readonly turnId?: number;
}

export const DEFAULT_STEER_HANDOFF_TIMEOUT_MS = 4_000;

export function isAbortingTurnStopReason(stopReason?: string, userStopped?: boolean): boolean {
  if (userStopped === true) return true;
  if (stopReason === undefined || stopReason === '') return true;
  return stopReason === 'cancelled' || stopReason === 'interrupted' || stopReason === 'aborted' || stopReason === 'error';
}

export function decideSteerOnTurnEnd(
  policy: SteerPolicy,
  pendingEntry: SteerPendingEntry,
  stopReason?: string,
  userStopped?: boolean,
): SteerTurnEndDecision {
  if (policy.ackMode === 'unsupported') return { action: 'none' };
  if (policy.ackMode === 'boundary-emulated') {
    if (pendingEntry.hasNewOutput === true) return { action: 'none' };
    if (isAbortingTurnStopReason(stopReason, userStopped)) {
      return { action: 'cancel', reason: 'engine' };
    }
    return {
      action: 'boundary-after-turn-end',
      bindNextTurnOwner: true,
    };
  }
  if (isAbortingTurnStopReason(stopReason, userStopped)) return { action: 'cancel', reason: 'engine' };
  return policy.turnTopology === 'in-turn'
    ? { action: 'cancel', reason: 'engine' }
    : { action: 'split-handoff' };
}

export function shouldHoldAutoDispatchOnTurnEnd(
  policy: SteerPolicy,
  handoffState: SteerHandoffState,
): boolean {
  return policy.ackMode === 'confirmable' && policy.turnTopology !== 'in-turn' && handoffState.active;
}

export function shouldSettleSteeredCommandOnTurnEnd(
  policy: SteerPolicy,
  commandState: SteerCommandState,
  turnEndCtx: SteerTurnEndCtx,
): boolean {
  if (commandState.status !== 'steered' || policy.ackMode === 'unsupported') return true;
  if (turnEndCtx.nextTurnClaimPending === true) return false;
  if (isAbortingTurnStopReason(turnEndCtx.stopReason, turnEndCtx.userStopped)) return true;
  if (policy.ackMode !== 'confirmable' || policy.turnTopology === 'in-turn') return true;
  return turnEndCtx.handoffActive !== true;
}

export function decideSteerEchoPlacement(state: SteerEchoState): SteerEchoPlacement {
  if (state.ackMode === 'unsupported') return { action: 'hold' };
  if (state.confirmedTurnId !== undefined && state.confirmedTurnId > 0) {
    return { action: 'echo-confirmed', turnId: state.confirmedTurnId };
  }
  if (state.ackMode === 'confirmable') return { action: 'hold' };
  if (state.turnEnded === true) {
    if (state.hasNewOutput === true) return { action: 'hold' };
    if (isAbortingTurnStopReason(state.stopReason, state.userStopped)) {
      return { action: 'cancel', reason: 'engine' };
    }
    return {
      action: 'echo-after-turn-end',
      turnId: 0,
      bindNextTurnOwner: true,
    };
  }
  if (state.boundaryReady === true && state.hasOpenForegroundTools !== true) {
    return { action: 'echo-in-turn', turnId: state.activeTurnId ?? 0 };
  }
  return { action: 'hold' };
}

export function claimBoundarySteerOwners<T extends { readonly activeTurnId?: number }>(
  entries: readonly T[],
  turnId: number,
): SteerOwnerClaim<T> {
  const claimed: Array<T & { readonly activeTurnId: number }> = [];
  const remaining: T[] = [];
  for (const entry of entries) {
    if (entry.activeTurnId === undefined) claimed.push({ ...entry, activeTurnId: turnId });
    else remaining.push(entry);
  }
  return { claimed, remaining };
}

function isPostAbortBoundaryEcho(messages: readonly SteerMorphologyMessage[], index: number): boolean {
  for (let i = index - 1; i >= 0; i -= 1) {
    const prev = messages[i]!;
    if (prev.kind === 'turn_end') {
      return isAbortingTurnStopReason(prev.stopReason, prev.userStopped);
    }
    if (prev.kind === 'user' && prev.turnId <= 0) continue;
    return false;
  }
  return false;
}

export function findSteerMorphologyAnomalies(
  messages: readonly SteerMorphologyMessage[],
): SteerMorphologyAnomaly[] {
  const anomalies: SteerMorphologyAnomaly[] = [];
  let highestEndedTurn = 0;
  let highestEndIndex = -1;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.kind === 'turn_end') {
      if (highestEndIndex >= 0 && message.turnId <= highestEndedTurn) {
        anomalies.push({
          code: 'turn-end-order-inversion',
          index,
          ...(message.id === undefined ? {} : { messageId: message.id }),
          turnId: message.turnId,
        });
      }
      if (message.turnId > highestEndedTurn) {
        highestEndedTurn = message.turnId;
        highestEndIndex = index;
      }
      if (
        message.stopReason === 'background' &&
        messages.some((candidate) => candidate.kind === 'user' && candidate.turnId === message.turnId)
      ) {
        anomalies.push({
          code: 'background-steer-continuation',
          index,
          ...(message.id === undefined ? {} : { messageId: message.id }),
          turnId: message.turnId,
        });
      }
      continue;
    }
    if (message.kind !== 'user') continue;
    const laterSeal = messages.findIndex(
      (candidate, candidateIndex) => candidateIndex > index && candidate.kind === 'turn_end' && candidate.turnId > 0,
    );
    if (message.turnId <= 0 && laterSeal >= 0 && !isPostAbortBoundaryEcho(messages, index)) {
      anomalies.push({
        code: 'orphan-echo',
        index,
        ...(message.id === undefined ? {} : { messageId: message.id }),
        turnId: message.turnId,
      });
      continue;
    }
    const previousSubstantiveEnd = messages.findLastIndex(
      (candidate, candidateIndex) =>
        candidateIndex < index &&
        candidate.kind === 'turn_end' &&
        candidate.turnId > 0 &&
        candidate.stopReason !== 'background' &&
        !(
          (candidate.stopReason !== undefined &&
            isAbortingTurnStopReason(candidate.stopReason, candidate.userStopped)) ||
          candidate.userStopped === true
        ),
    );
    if (
      message.turnId > 0 &&
      previousSubstantiveEnd >= 0 &&
      messages[previousSubstantiveEnd]!.turnId >= message.turnId
    ) {
      anomalies.push({
        code: 'user-before-substantive-turn-end',
        index,
        ...(message.id === undefined ? {} : { messageId: message.id }),
        turnId: message.turnId,
      });
    }
  }
  return anomalies;
}
