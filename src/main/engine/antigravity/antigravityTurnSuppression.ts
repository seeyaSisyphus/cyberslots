import { parseAntigravityTaskCompletion, type AntigravityTaskCompletion } from './antigravityBackgroundTask';
import {
  parseAntigravitySubagentFailure,
  parseAntigravitySubagentMessage,
  parseAntigravitySubagentQuotaFailure,
  type AntigravitySubagentFailure,
  type AntigravitySubagentMessage,
} from './antigravityContinuation';

export interface AntigravitySuppressionHost {
  info(message: string, data: Record<string, unknown>): void;
  debug(message: string, data: Record<string, unknown>): void;
}

export function isAntigravityToolUpdateKind(kind: string | undefined): boolean {
  return kind === 'tool_call' || kind === 'tool_call_update';
}

interface AntigravityCompletionFrame {
  text: string;
  task?: AntigravityTaskCompletion;
  subagent?: AntigravitySubagentMessage;
  subagentFailure?: AntigravitySubagentFailure;
}

export function readAntigravityCompletionForSuppression(text: string | undefined): AntigravityCompletionFrame | undefined {
  if (!text) return undefined;
  const subagentFailure = parseAntigravitySubagentFailure(text) ?? parseAntigravitySubagentQuotaFailure(text);
  const task = subagentFailure ? undefined : parseAntigravityTaskCompletion(text);
  const subagent = subagentFailure || task ? undefined : parseAntigravitySubagentMessage(text);
  if (!task && !subagent && !subagentFailure) return undefined;
  return {
    text,
    ...(task ? { task } : {}),
    ...(subagent ? { subagent } : {}),
    ...(subagentFailure ? { subagentFailure } : {}),
  };
}

export function hasExistingAntigravityCardFrame(input: {
  kind: string | undefined;
  toolCallId: string | undefined;
  seenToolCallIds: ReadonlySet<string>;
  completion: AntigravityCompletionFrame | undefined;
  backgroundCommandsByTask: ReadonlyMap<string, unknown>;
  unlinkedBackgroundCommands: readonly unknown[];
  hasChild: (childId: string) => boolean;
}): boolean {
  if (isAntigravityToolUpdateKind(input.kind) && input.seenToolCallIds.has(input.toolCallId ?? '')) return true;
  const task = input.completion?.task;
  if (task && (input.backgroundCommandsByTask.has(task.taskId) || input.unlinkedBackgroundCommands.length > 0)) return true;
  const subagentFailure = input.completion?.subagentFailure;
  if (subagentFailure !== undefined && input.hasChild(subagentFailure.childId)) return true;
  const subagent = input.completion?.subagent;
  return subagent !== undefined && input.hasChild(subagent.childId);
}

const DEFAULT_INITIAL_REPLAY_QUIET_MS = 50;
const DEFAULT_ACTIVE_REPLAY_QUIET_MS = 1_200;
const DEFAULT_MAX_REPLAY_SETTLE_MS = 25_000;

export interface AntigravitySuppressionTiming {
  /** Idle grace after a resume/load RPC resolves with zero replay content frames (ms, default 50). */
  initialQuietMs?: number;
  /** Sliding quiet window refreshed on every non-meta frame during replay (ms, default 1200). */
  activeQuietMs?: number;
  /** Hard ceiling on post-RPC settlement duration under sustained traffic (ms, default 25_000). */
  maxSettleMs?: number;
}

export class AntigravityTurnSuppression {
  private readonly initialQuietMs: number;
  private readonly activeQuietMs: number;
  private readonly maxSettleMs: number;
  private replayRpcsInFlight = 0;
  private replaySettling = false;
  private sawReplayContent = false;
  private replayDeadlineAt = 0;
  private replaySettleTimer: ReturnType<typeof setTimeout> | undefined;
  private replayMaxTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly replayWaiters = new Set<() => void>();
  private postCancelSuppressed = false;
  private cancelGen = 0;
  private postCancelSuppressionDrops = 0;
  private idleUpdatesSuppressed = false;
  private promptPreparing = 0;

  constructor(
    private readonly host: AntigravitySuppressionHost,
    timing: AntigravitySuppressionTiming = {},
  ) {
    this.initialQuietMs = timing.initialQuietMs ?? DEFAULT_INITIAL_REPLAY_QUIET_MS;
    this.activeQuietMs = timing.activeQuietMs ?? DEFAULT_ACTIVE_REPLAY_QUIET_MS;
    this.maxSettleMs = timing.maxSettleMs ?? DEFAULT_MAX_REPLAY_SETTLE_MS;
  }

  get idleSuppressed(): boolean {
    return this.idleUpdatesSuppressed;
  }

  setIdleSuppressed(value: boolean): void {
    this.idleUpdatesSuppressed = value;
  }

  get replay(): number {
    return this.replayRpcsInFlight + (this.replaySettling ? 1 : 0);
  }

  get postCancel(): boolean {
    return this.postCancelSuppressed;
  }

  get cancelGeneration(): number {
    return this.cancelGen;
  }

  beginReplay(): void {
    if (this.replayRpcsInFlight === 0 && !this.replaySettling) {
      this.sawReplayContent = false;
    }
    this.clearReplayTimers();
    this.replaySettling = false;
    this.replayDeadlineAt = 0;
    this.replayRpcsInFlight += 1;
  }

  /** Extend active replay settlement whenever non-meta replay traffic arrives on wire. */
  noteReplayActivity(): void {
    if (this.replay === 0) return;
    this.sawReplayContent = true;
    if (this.replaySettling) {
      this.armReplaySettleTimer(this.activeQuietMs);
    }
  }

  endReplay(options?: { expectReplay?: boolean }): void {
    if (this.replayRpcsInFlight === 0) return;
    this.replayRpcsInFlight -= 1;
    if (this.replayRpcsInFlight > 0) return;

    const mayReplay = options?.expectReplay !== false;
    if (!mayReplay && !this.sawReplayContent) {
      this.finishReplaySettlement();
      return;
    }

    const maxMs = Math.max(0, this.maxSettleMs);
    const quietMs = Math.min(maxMs, Math.max(0, this.sawReplayContent ? this.activeQuietMs : this.initialQuietMs));
    if (quietMs === 0) {
      this.finishReplaySettlement();
      return;
    }

    this.replaySettling = true;
    this.replayDeadlineAt = Date.now() + maxMs;
    const maxTimer = setTimeout(() => this.finishReplaySettlement(), maxMs);
    maxTimer.unref?.();
    this.replayMaxTimer = maxTimer;
    this.armReplaySettleTimer(quietMs);
  }

  async runReplay<T>(fn: () => Promise<T>, shouldExpectReplay?: (result: T) => boolean): Promise<T> {
    this.beginReplay();
    let expectReplay = true;
    try {
      const result = await fn();
      if (shouldExpectReplay) expectReplay = shouldExpectReplay(result);
      return result;
    } finally {
      this.endReplay({ expectReplay });
    }
  }

  waitForReplaySettled(): Promise<void> {
    if (this.replay === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.replayWaiters.add(resolve);
    });
  }

  /** Force-clear active replay state on adapter disposal and unblock waiters. */
  cancelReplaySettlements(): void {
    this.clearReplayTimers();
    this.replayRpcsInFlight = 0;
    this.replaySettling = false;
    this.sawReplayContent = false;
    this.replayDeadlineAt = 0;
    this.resolveReplayWaiters();
  }

  private armReplaySettleTimer(quietMs: number): void {
    if (this.replaySettleTimer) {
      clearTimeout(this.replaySettleTimer);
      this.replaySettleTimer = undefined;
    }
    const remaining = Math.max(0, this.replayDeadlineAt - Date.now());
    const delay = Math.min(Math.max(0, quietMs), remaining);
    if (delay === 0) {
      this.finishReplaySettlement();
      return;
    }
    const timer = setTimeout(() => this.finishReplaySettlement(), delay);
    timer.unref?.();
    this.replaySettleTimer = timer;
  }

  private clearReplayTimers(): void {
    if (this.replaySettleTimer) {
      clearTimeout(this.replaySettleTimer);
      this.replaySettleTimer = undefined;
    }
    if (this.replayMaxTimer) {
      clearTimeout(this.replayMaxTimer);
      this.replayMaxTimer = undefined;
    }
  }

  private resolveReplayWaiters(): void {
    for (const resolve of this.replayWaiters) resolve();
    this.replayWaiters.clear();
  }

  private finishReplaySettlement(): void {
    this.clearReplayTimers();
    this.replaySettling = false;
    this.sawReplayContent = false;
    this.replayDeadlineAt = 0;
    if (this.replayRpcsInFlight === 0) {
      this.idleUpdatesSuppressed = true;
    }
    this.resolveReplayWaiters();
  }

  suppressPostCancel(turnId: number): void {
    this.cancelGen += 1;
    if (!this.postCancelSuppressed) {
      this.postCancelSuppressed = true;
      this.host.info('post-cancel suppression engaged', { turnId, reason: 'cancel', source: 'adapter' });
    }
    // Unblock any pending pre-turn replay wait while keeping suppression active.
    this.resolveReplayWaiters();
  }

  clearPostCancel(): void {
    this.postCancelSuppressed = false;
  }

  beginPromptPrepare(): void {
    this.promptPreparing += 1;
  }

  endPromptPrepare(): void {
    this.promptPreparing = Math.max(0, this.promptPreparing - 1);
  }

  clearPromptPrepare(): void {
    this.promptPreparing = 0;
  }

  adoptionBlocked(): boolean {
    return this.postCancelSuppressed || this.replay > 0 || this.promptPreparing > 0;
  }

  noteSuppressedFrame(turnId: number, reason: string, kind?: string): void {
    this.postCancelSuppressionDrops += 1;
    this.host.debug('suppressed antigravity frame', {
      turnId,
      reason,
      source: kind ?? 'session-update',
      count: this.postCancelSuppressionDrops,
    });
  }

  shouldSuppressUpdate(input: {
    turnActive: boolean;
    backgroundPending: boolean;
    idleUpdatesSuppressed: boolean;
    isMetaUpdate: boolean;
    existingToolUpdate: boolean;
  }): { reason: 'post-cancel-or-replay' | 'idle-replay' } | undefined {
    if (input.isMetaUpdate) return undefined;
    // Active replay must suppress every non-meta frame (including existingToolUpdate) and extend quiet settle.
    if (this.replay > 0) {
      this.noteReplayActivity();
      return { reason: 'post-cancel-or-replay' };
    }
    if (input.existingToolUpdate) return undefined;
    if (this.postCancelSuppressed || (this.promptPreparing > 0 && !input.turnActive)) {
      return { reason: 'post-cancel-or-replay' };
    }
    if (input.idleUpdatesSuppressed && !input.turnActive && !input.backgroundPending) {
      return { reason: 'idle-replay' };
    }
    return undefined;
  }
}
