import type { AntigravityAccountSlotId } from '@shared/antigravity';
import type { EngineEvent } from '@shared/types';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { TURN_RETRY_TEXT } from '../turnRetry';
import type { AntigravityFailoverResult } from '../../providers/antigravity/ports';

interface Attempt {
  text: string;
  attachments?: string[];
  effort?: string;
  toolSeen: boolean;
  turnId?: number;
  failedTurnId?: number;
  goalObjective?: string;
}

interface Failure {
  code?: string;
  turnId?: number;
  quotaExhausted?: boolean;
}

export type AntigravityRecoveryOutcome = 'resumed' | 'cancelled' | 'failed';

export interface AntigravityRecoveryHost {
  session(sessionId: string): { slot?: AntigravityAccountSlotId; modelId: string } | undefined;
  autoSwitchEnabled(sessionId: string): boolean;
  multiAccountSupported?: () => boolean;
  findFailover(slot: AntigravityAccountSlotId, modelId: string): Promise<AntigravityFailoverResult>;
  cancelProbe(slot: AntigravityAccountSlotId): Promise<void>;
  markRestricted(slot: AntigravityAccountSlotId): void;
  activateSlot?: (slot: AntigravityAccountSlotId) => void;
  handover(sessionId: string, slot: AntigravityAccountSlotId, replayOriginal: boolean): Promise<void>;
  announce(sessionId: string, text: string): Promise<void>;
  resume(sessionId: string, text: string, attachments: string[] | undefined, effort: string | undefined): Promise<void>;
  resumeGoal(sessionId: string, objective: string, attachments: string[] | undefined): Promise<void>;
}

export class AntigravityRecovery {
  private readonly attempts = new Map<string, Attempt>();
  private readonly failures = new Map<string, Failure>();
  private readonly queuedFailures = new Map<string, { failure: Failure; attempt?: Attempt }>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly inFlightOutcomes = new Map<string, Promise<AntigravityRecoveryOutcome>>();
  private readonly handovering = new Set<string>();
  private readonly cancelled = new Set<string>();
  private disposed = false;

  constructor(private readonly host: AntigravityRecoveryHost) {}

  notePrompt(sessionId: string, input: { text: string; attachments?: string[]; effort?: string }): void {
    this.attempts.set(sessionId, { ...input, toolSeen: false });
    this.failures.delete(sessionId);
    this.queuedFailures.delete(sessionId);
    this.cancelled.delete(sessionId);
  }

  noteSteer(sessionId: string, text: string, attachments?: string[], effort?: string): void {
    const attempt = this.attempts.get(sessionId);
    if (!attempt) return;
    attempt.text = text;
    attempt.attachments = attachments;
    attempt.effort = effort ?? attempt.effort;
  }

  noteGoal(sessionId: string, objective: string, attachments?: string[]): void {
    this.attempts.set(sessionId, { text: `/goal ${objective}`, attachments, toolSeen: false, goalObjective: objective });
    this.failures.delete(sessionId);
    this.queuedFailures.delete(sessionId);
    this.cancelled.delete(sessionId);
  }

  private canContinue(sessionId: string, attempt: Attempt): boolean {
    return !this.disposed && !this.cancelled.has(sessionId) && this.attempts.get(sessionId) === attempt && !!this.host.session(sessionId) && this.host.autoSwitchEnabled(sessionId);
  }

  observe(sessionId: string, event: EngineEvent): void {
    const attempt = this.attempts.get(sessionId);
    if (event.type === 'turn.started' && attempt) attempt.turnId = event.turnId;
    if (event.type === 'tool.upsert' && attempt && event.toolKind !== 'think' && event.toolKind !== 'compact') attempt.toolSeen = true;
    if (event.type === 'error') {
      if (attempt?.turnId !== undefined && event.turnId !== undefined && attempt.turnId !== event.turnId) return;
      this.failures.set(sessionId, { code: event.code, turnId: event.turnId, quotaExhausted: event.quotaExhausted });
      return;
    }
    if (event.type !== 'turn.ended') return;
    if (event.userStopped === true) {
      void this.cancel(sessionId);
      return;
    }
    if (event.stopReason !== 'error') {
      if (!this.inFlight.has(sessionId)) {
        this.attempts.delete(sessionId);
        this.failures.delete(sessionId);
      }
      return;
    }
    if (attempt?.turnId !== undefined && attempt.turnId !== event.turnId) return;
    if (attempt?.failedTurnId === event.turnId) return;
    if (attempt) attempt.failedTurnId = event.turnId;
    const previous = this.failures.get(sessionId);
    const failure = previous && (previous.turnId === undefined || event.turnId === undefined || previous.turnId === event.turnId)
      ? previous
      : { quotaExhausted: event.quotaExhausted };
    this.failures.delete(sessionId);
    if (this.inFlight.has(sessionId)) {
      this.queuedFailures.set(sessionId, { failure, attempt });
      return;
    }
    void this.recover(sessionId, failure);
  }

  pending(sessionId: string): Promise<void> | undefined {
    return this.inFlight.get(sessionId);
  }

  pendingOutcome(sessionId: string): Promise<AntigravityRecoveryOutcome> | undefined {
    return this.inFlightOutcomes.get(sessionId);
  }

  isHandovering(sessionId: string): boolean {
    return this.handovering.has(sessionId);
  }

  activateSlot(slot: AntigravityAccountSlotId): void {
    this.host.activateSlot?.(slot);
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelled.add(sessionId);
    this.attempts.delete(sessionId);
    this.failures.delete(sessionId);
    this.queuedFailures.delete(sessionId);
    const slot = this.host.session(sessionId)?.slot ?? 1;
    await this.host.cancelProbe(slot).catch((error: unknown) => {
      log.warn('engine.antigravity', 'cancel account probe failed', { sessionId, error: error instanceof Error ? error.message : String(error) });
    });
  }

  private async recover(sessionId: string, failure: Failure): Promise<void> {
    if (this.disposed || this.inFlight.has(sessionId)) return;
    const attempt = this.attempts.get(sessionId);
    const current = this.host.session(sessionId);
    if (!attempt || !current) return;
    const restrictedFailure = failure.code === 'antigravity-account-restricted';
    const quotaFailure = failure.quotaExhausted === true || failure.code === 'antigravity-quota-exhausted';
    if (!restrictedFailure && (!quotaFailure || !this.canContinue(sessionId, attempt))) {
      if (this.attempts.get(sessionId) === attempt) {
        this.attempts.delete(sessionId);
        this.failures.delete(sessionId);
      }
      return;
    }
    const slot = current.slot ?? 1;
    let outcome: AntigravityRecoveryOutcome = 'failed';
    let resolveOutcome!: (value: AntigravityRecoveryOutcome) => void;
    const outcomePromise = new Promise<AntigravityRecoveryOutcome>((resolve) => {
      resolveOutcome = resolve;
    });
    const task = (async () => {
      if (restrictedFailure) {
        this.host.markRestricted(slot);
        const multiAccount = this.host.multiAccountSupported?.() ?? true;
        await this.host.announce(sessionId, multiAccount
          ? L(
              `⚠ Antigravity 账号 ${slot} 返回账号限制（403 / ToS / suspended），自动切号链已熔断。请检查账号状态后再手动重试。`,
              `⚠ Antigravity account ${slot} is restricted (403 / ToS / suspended). Automatic failover has stopped; check the account before retrying manually.`,
            )
          : L(
              '⚠ Antigravity 默认账号返回账号限制（403 / ToS / suspended），请检查账号状态后再手动重试。',
              '⚠ Antigravity default account is restricted (403 / ToS / suspended). Check your account status before retrying manually.',
            ));
        return;
      }
      const decision = await this.host.findFailover(slot, current.modelId);
      if (!this.canContinue(sessionId, attempt)) {
        if (this.cancelled.has(sessionId) || this.disposed) outcome = 'cancelled';
        return;
      }
      if (decision.kind === 'unconfirmed') {
        await this.host.announce(sessionId, L(
          '⚠ Antigravity 未能通过当前账号的 /usage 坐实额度耗尽，未自动切号，也未重放原任务。',
          '⚠ Antigravity could not confirm quota exhaustion via /usage on the current account. No account switch or task replay was performed.',
        ));
        return;
      }
      if (decision.kind === 'restricted') {
        await this.host.announce(sessionId, L(
          '⚠ Antigravity 检测到账号限制，自动切号链已熔断。未继续尝试其他账号。',
          '⚠ Antigravity detected a restricted account. Automatic failover has stopped; no further accounts were tried.',
        ));
        return;
      }
      if (decision.kind === 'exhausted') {
        await this.host.announce(sessionId, L(
          '⚠ Antigravity 当前账号及备用账号均没有已坐实的可用额度，未执行切号。请等待额度重置或登录其他账号。',
          '⚠ No Antigravity account has confirmed available quota. No switch was made; wait for a reset or sign in to another account.',
        ));
        return;
      }
      if (decision.kind !== 'switch') return;
      this.handovering.add(sessionId);
      try {
        await this.host.handover(sessionId, decision.slot, !attempt.toolSeen);
      } finally {
        this.handovering.delete(sessionId);
      }
      if (!this.canContinue(sessionId, attempt)) {
        if (this.cancelled.has(sessionId) || this.disposed) outcome = 'cancelled';
        return;
      }
      if (attempt.goalObjective && !attempt.toolSeen) {
        await this.host.resumeGoal(sessionId, attempt.goalObjective, attempt.attachments);
      } else {
        await this.host.resume(
          sessionId,
          attempt.toolSeen ? TURN_RETRY_TEXT : attempt.text,
          attempt.toolSeen ? undefined : attempt.attachments,
          attempt.effort,
        );
      }
      outcome = 'resumed';
      await this.host.announce(sessionId, L(
        `⚠ Antigravity 已坐实账号 ${slot} 的当前模型通道额度耗尽，切换到账号 ${decision.slot}，并在原会话内交接续跑。`,
        `⚠ Antigravity confirmed quota exhaustion on account ${slot}. Switched to account ${decision.slot} and resumed in the same chat.`,
      ));
    })().catch((error: unknown) => {
      log.warn('engine.antigravity', 'automatic account failover failed', { sessionId, error: error instanceof Error ? error.message : String(error) });
    }).finally(() => {
      this.inFlight.delete(sessionId);
      this.inFlightOutcomes.delete(sessionId);
      const wasCancelled = this.cancelled.has(sessionId);
      this.cancelled.delete(sessionId);
      if (wasCancelled || this.disposed) outcome = 'cancelled';
      const next = this.queuedFailures.get(sessionId);
      this.queuedFailures.delete(sessionId);
      if (next && !this.disposed && !wasCancelled && this.attempts.get(sessionId) === next.attempt) {
        void this.recover(sessionId, next.failure);
        outcome = this.inFlightOutcomes.has(sessionId) ? 'resumed' : 'failed';
      } else if (this.attempts.get(sessionId) === attempt) {
        this.attempts.delete(sessionId);
        this.failures.delete(sessionId);
      }
      resolveOutcome(outcome);
    });
    this.inFlight.set(sessionId, task);
    this.inFlightOutcomes.set(sessionId, outcomePromise);
    await task;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.queuedFailures.clear();
    await Promise.allSettled([...this.inFlight.keys()].map((sessionId) => this.host.cancelProbe(this.host.session(sessionId)?.slot ?? 1)));
    await withDeadline(Promise.allSettled([...this.inFlight.values()]), 5_000, () => new Error('Antigravity recovery dispose timed out')).catch((error: unknown) => {
      log.warn('engine.antigravity', 'recovery dispose deadline', { error: error instanceof Error ? error.message : String(error) });
    });
    this.attempts.clear();
    this.failures.clear();
    this.cancelled.clear();
  }
}
