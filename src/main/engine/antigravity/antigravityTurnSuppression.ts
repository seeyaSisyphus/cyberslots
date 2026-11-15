import { parseAntigravityTaskCompletion, type AntigravityTaskCompletion } from './antigravityBackgroundTask';
import { parseAntigravitySubagentMessage, type AntigravitySubagentMessage } from './antigravityContinuation';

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
}

export function readAntigravityCompletionForSuppression(text: string | undefined): AntigravityCompletionFrame | undefined {
  if (!text) return undefined;
  const task = parseAntigravityTaskCompletion(text);
  const subagent = parseAntigravitySubagentMessage(text);
  if (!task && !subagent) return undefined;
  return { text, ...(task ? { task } : {}), ...(subagent ? { subagent } : {}) };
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
  const subagent = input.completion?.subagent;
  return subagent !== undefined && input.hasChild(subagent.childId);
}

export class AntigravityTurnSuppression {
  private replaySuppression = 0;
  private readonly replaySettleTimers = new Set<ReturnType<typeof setTimeout>>();
  private postCancelSuppressed = false;
  private postCancelSuppressionDrops = 0;
  private idleUpdatesSuppressed = false;

  constructor(private readonly host: AntigravitySuppressionHost) {}

  get idleSuppressed(): boolean {
    return this.idleUpdatesSuppressed;
  }

  setIdleSuppressed(value: boolean): void {
    this.idleUpdatesSuppressed = value;
  }

  get replay(): number {
    return this.replaySuppression;
  }

  get postCancel(): boolean {
    return this.postCancelSuppressed;
  }

  beginReplay(): void {
    this.replaySuppression += 1;
  }

  endReplay(): void {
    const timer = setTimeout(() => {
      this.replaySettleTimers.delete(timer);
      this.replaySuppression = Math.max(0, this.replaySuppression - 1);
      this.idleUpdatesSuppressed = true;
    }, 50);
    timer.unref?.();
    this.replaySettleTimers.add(timer);
  }

  cancelReplaySettlements(): void {
    const pending = this.replaySettleTimers.size;
    for (const timer of this.replaySettleTimers) clearTimeout(timer);
    this.replaySettleTimers.clear();
    this.replaySuppression = Math.max(0, this.replaySuppression - pending);
  }

  suppressPostCancel(turnId: number): void {
    if (!this.postCancelSuppressed) {
      this.postCancelSuppressed = true;
      this.host.info('post-cancel suppression engaged', { turnId, reason: 'cancel', source: 'adapter' });
    }
  }

  clearPostCancel(): void {
    this.postCancelSuppressed = false;
  }

  adoptionBlocked(): boolean {
    return this.postCancelSuppressed || this.replaySuppression > 0;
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
    if (input.isMetaUpdate || input.existingToolUpdate) return undefined;
    if (this.replaySuppression > 0 || (this.postCancelSuppressed && !input.turnActive)) {
      return { reason: 'post-cancel-or-replay' };
    }
    if (input.idleUpdatesSuppressed && !input.turnActive && !input.backgroundPending) {
      return { reason: 'idle-replay' };
    }
    return undefined;
  }
}
