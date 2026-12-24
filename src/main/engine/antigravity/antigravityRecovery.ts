import {
  clampAntigravityEffort,
  formatAntigravityAccountLabel,
  type AntigravityAccountSlotId,
} from '@shared/antigravity';
import type {
  ChatSelection,
  EngineEvent,
  WebDebugCard,
} from '@shared/types';
import type { SessionLinkDraftItem, SessionLinkPromptMeta } from '@shared/sessionLink';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { turnRetryText } from '../turnRetry';
import { parseAntigravityQuotaResetMs } from '../../providers/antigravity/antigravityQuota';
import type {
  AntigravityActiveSessionHint,
  AntigravityBalancedSlotOptions,
  AntigravityFailoverContext,
  AntigravityFailoverResult,
  AntigravityPreTurnContext,
  AntigravityPreTurnDecision,
} from '../../providers/antigravity/ports';

export interface AntigravityRecoveryReplayExtras {
  selections?: ChatSelection[];
  webDebugCard?: WebDebugCard;
  xagentDispatch?: XAgentDispatchSpec;
  sessionLinks?: SessionLinkDraftItem[];
  sessionLink?: SessionLinkPromptMeta;
  dispatchContext?: string;
  displayText?: string;
}

interface Attempt {
  text: string;
  attachments?: string[];
  effort?: string;
  unattendedAuto?: boolean;
  commandId?: string;
  extras?: AntigravityRecoveryReplayExtras;
  toolSeen: boolean;
  turnId?: number;
  failedTurnId?: number;
  goalObjective?: string;
}

interface Failure {
  code?: string;
  turnId?: number;
  quotaExhausted?: boolean;
  modelId?: string;
  quotaResetMs?: number;
}

export type AntigravityRecoveryOutcome = 'resumed' | 'cancelled' | 'failed';

export interface AntigravityRecoveryHost {
  session(sessionId: string): { slot?: AntigravityAccountSlotId; modelId: string; effort?: string } | undefined;
  autoSwitchEnabled(sessionId: string): boolean;
  multiAccountSupported?: () => boolean;
  findFailover(
    slot: AntigravityAccountSlotId,
    modelId: string,
    context?: AntigravityFailoverContext,
  ): Promise<AntigravityFailoverResult>;
  pickPreTurnFailover?: (
    current: AntigravityAccountSlotId | undefined,
    modelId: string,
    context?: AntigravityPreTurnContext,
  ) => AntigravityPreTurnDecision;
  markSlotChannelHealthy?: (slot: AntigravityAccountSlotId, modelId: string) => void;
  noteQuotaSuspect?: (slot: AntigravityAccountSlotId, modelId: string) => void;
  activeSessions?: () => readonly AntigravityActiveSessionHint[];
  hasSlot?: (slot: AntigravityAccountSlotId) => boolean;
  isLoggedOut?: (slot: AntigravityAccountSlotId) => boolean;
  isAuthBlocked?: (slot: AntigravityAccountSlotId) => boolean;
  isSlotUsable?: (slot: AntigravityAccountSlotId) => boolean;
  hasRestrictedSlot?: () => boolean;
  pickUsableSlot?: (options?: {
    excludeSlot?: AntigravityAccountSlotId;
    modelId?: string;
    requireCatalogConfirmed?: boolean;
  }) => AntigravityAccountSlotId | undefined;
  pickBalancedSlot?: (options?: AntigravityBalancedSlotOptions) => AntigravityAccountSlotId | undefined;
  noteModelUnavailable?: (slot: AntigravityAccountSlotId, modelId: string) => void;
  isSlotModelUnavailable?: (slot: AntigravityAccountSlotId, modelId: string) => boolean;
  catalogSupportForSlot?: (slot: AntigravityAccountSlotId, modelId: string) => 'yes' | 'no' | 'unknown';
  hasConfirmedModelSlot?: (modelId: string, excludeSlot?: AntigravityAccountSlotId) => boolean;
  slotEffortsForModel?: (
    slot: AntigravityAccountSlotId,
    modelId: string,
  ) => { efforts: string[]; defaultEffort?: string } | undefined;
  slotEmail?: (slot: AntigravityAccountSlotId) => string | undefined;
  onSlotInvalidated?: (listener: (slot: AntigravityAccountSlotId, reason: 'removed' | 'logged-out') => void) => () => void;
  onSlotCredentialsChanged?: (listener: (slot: AntigravityAccountSlotId) => void) => () => void;
  cancelProbe(slot: AntigravityAccountSlotId): Promise<void>;
  markRestricted(slot: AntigravityAccountSlotId): void;
  activateSlot?: (slot: AntigravityAccountSlotId) => void;
  handover(
    sessionId: string,
    slot: AntigravityAccountSlotId,
    replayOriginal: boolean,
    options?: { activateSlot?: boolean; skipSeed?: boolean },
  ): Promise<void>;
  announce(sessionId: string, text: string): Promise<void>;
  resume(
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    effort: string | undefined,
    commandId?: string,
    extras?: AntigravityRecoveryReplayExtras,
  ): Promise<void>;
  resumeGoal(
    sessionId: string,
    objective: string,
    attachments: string[] | undefined,
    commandId?: string,
  ): Promise<void>;
  onRecoveryAborted?: (sessionId: string, reason: 'error' | 'cancelled', commandId?: string) => void;
}

export class AntigravityRecovery {
  private readonly attempts = new Map<string, Attempt>();
  private readonly lastContext = new Map<string, { effort?: string; unattendedAuto?: boolean }>();
  private readonly failures = new Map<string, Failure>();
  private readonly queuedFailures = new Map<string, { failure: Failure; attempt?: Attempt }>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly manualInFlight = new Map<string, Promise<unknown>>();
  private readonly inFlightOutcomes = new Map<string, Promise<AntigravityRecoveryOutcome>>();
  private readonly handovering = new Set<string>();
  private readonly cancelled = new Set<string>();
  private disposed = false;

  constructor(private readonly host: AntigravityRecoveryHost) {}

  notePrompt(
    sessionId: string,
    input: {
      text: string;
      attachments?: string[];
      effort?: string;
      unattendedAuto?: boolean;
      commandId?: string;
      extras?: AntigravityRecoveryReplayExtras;
    },
  ): void {
    this.attempts.set(sessionId, { ...input, toolSeen: false });
    this.lastContext.set(sessionId, {
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.unattendedAuto ? { unattendedAuto: true } : {}),
    });
    this.failures.delete(sessionId);
    this.queuedFailures.delete(sessionId);
    this.cancelled.delete(sessionId);
  }

  /** 将正在进行的自动切号尝试绑定回原回合的因果 commandId（覆盖自起接续回合等无 notePrompt 入参场景）。 */
  bindCommandId(sessionId: string, commandId: string): void {
    const attempt = this.attempts.get(sessionId);
    if (attempt && !attempt.commandId) attempt.commandId = commandId;
  }

  noteSteer(sessionId: string, text: string, attachments?: string[], effort?: string): void {
    if (effort !== undefined) {
      const prev = this.lastContext.get(sessionId);
      this.lastContext.set(sessionId, { ...prev, effort });
    }
    const attempt = this.attempts.get(sessionId);
    if (!attempt) return;
    attempt.text = text;
    attempt.attachments = attachments;
    attempt.effort = effort ?? attempt.effort;
  }

  noteGoal(
    sessionId: string,
    objective: string,
    attachments?: string[],
    options?: { unattendedAuto?: boolean; commandId?: string },
  ): void {
    const prev = this.lastContext.get(sessionId);
    this.lastContext.set(sessionId, {
      ...(prev?.effort !== undefined ? { effort: prev.effort } : {}),
      ...(options?.unattendedAuto ? { unattendedAuto: true } : {}),
    });
    this.attempts.set(sessionId, {
      text: `/goal ${objective}`,
      attachments,
      toolSeen: false,
      goalObjective: objective,
      ...(options?.unattendedAuto ? { unattendedAuto: true } : {}),
      ...(options?.commandId ? { commandId: options.commandId } : {}),
    });
    this.failures.delete(sessionId);
    this.queuedFailures.delete(sessionId);
    this.cancelled.delete(sessionId);
  }

  private canContinue(sessionId: string, attempt: Attempt): boolean {
    return (
      !this.disposed &&
      !attempt.unattendedAuto &&
      !this.cancelled.has(sessionId) &&
      this.attempts.get(sessionId) === attempt &&
      !!this.host.session(sessionId) &&
      this.host.autoSwitchEnabled(sessionId)
    );
  }

  observe(sessionId: string, event: EngineEvent): void {
    let attempt = this.attempts.get(sessionId);
    if (event.type === 'turn.started') {
      if (event.origin === 'continuation' && this.inFlight.has(sessionId) && !this.cancelled.has(sessionId)) {
        const current = this.host.session(sessionId);
        if (current) {
          const prev = this.lastContext.get(sessionId);
          const effort = prev?.effort ?? current.effort;
          this.attempts.set(sessionId, {
            text: turnRetryText(),
            ...(effort !== undefined ? { effort } : {}),
            ...(prev?.unattendedAuto ? { unattendedAuto: true } : {}),
            ...(attempt?.commandId ? { commandId: attempt.commandId } : {}),
            toolSeen: true,
            turnId: event.turnId,
          });
          this.failures.delete(sessionId);
          this.queuedFailures.delete(sessionId);
          void this.host.cancelProbe(current.slot ?? 1).catch((error: unknown) => {
            log.warn('engine.antigravity', 'cancel superseded account probe failed', {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
        return;
      }
      if (attempt) {
        attempt.turnId = event.turnId;
      } else if (!this.inFlight.has(sessionId) && !this.cancelled.has(sessionId)) {
        const current = this.host.session(sessionId);
        if (current) {
          const prev = this.lastContext.get(sessionId);
          const effort = prev?.effort ?? current.effort;
          attempt = {
            text: turnRetryText(),
            ...(effort !== undefined ? { effort } : {}),
            ...(prev?.unattendedAuto ? { unattendedAuto: true } : {}),
            toolSeen: true,
            turnId: event.turnId,
          };
          this.attempts.set(sessionId, attempt);
        }
      }
      return;
    }
    if (event.type === 'tool.upsert' && attempt && event.toolKind !== 'think' && event.toolKind !== 'compact') attempt.toolSeen = true;
    if (event.type === 'error') {
      if (attempt?.turnId !== undefined && event.turnId !== undefined && attempt.turnId !== event.turnId) return;
      const quotaResetMs = parseAntigravityQuotaResetMs(event.message);
      this.failures.set(sessionId, {
        code: event.code,
        turnId: event.turnId,
        quotaExhausted: event.quotaExhausted,
        ...(quotaResetMs !== undefined ? { quotaResetMs } : {}),
      });
      return;
    }
    if (event.type !== 'turn.ended') return;
    const endedFailure = this.failures.get(sessionId);
    const endedFailureMatches =
      endedFailure !== undefined &&
      (endedFailure.turnId === undefined || event.turnId === undefined || endedFailure.turnId === event.turnId);
    if (
      event.stopReason === 'error' &&
      (attempt?.turnId === undefined || event.turnId === undefined || attempt.turnId === event.turnId) &&
      ((endedFailureMatches && (endedFailure?.quotaExhausted === true || endedFailure?.code === 'antigravity-quota-exhausted')) ||
        event.quotaExhausted === true)
    ) {
      const current = this.host.session(sessionId);
      if (current) {
        this.host.noteQuotaSuspect?.(current.slot ?? 1, event.resolvedModel || current.modelId);
      }
    }
    if (event.userStopped === true) {
      void this.cancel(sessionId);
      return;
    }
    if (event.stopReason !== 'error') {
      const prevFailure = this.failures.get(sessionId);
      const hadFailureForThisTurn =
        prevFailure !== undefined &&
        (prevFailure.turnId === undefined || event.turnId === undefined || prevFailure.turnId === event.turnId);
      if (!this.inFlight.has(sessionId)) {
        this.attempts.delete(sessionId);
        this.failures.delete(sessionId);
      }
      const current = this.host.session(sessionId);
      const healthyStop =
        event.stopReason === 'end_turn' ||
        (event.stopReason === 'background' &&
          (event.showStats === true ||
            (event.usage !== undefined && ((event.usage.inputTokens ?? 0) > 0 || (event.usage.outputTokens ?? 0) > 0))));
      if (
        !this.disposed &&
        !this.cancelled.has(sessionId) &&
        !this.handovering.has(sessionId) &&
        !hadFailureForThisTurn &&
        event.quotaExhausted !== true &&
        healthyStop &&
        current?.slot !== undefined
      ) {
        this.host.markSlotChannelHealthy?.(current.slot, event.resolvedModel || current.modelId);
      }
      return;
    }
    if (attempt?.turnId !== undefined && attempt.turnId !== event.turnId) return;
    if (attempt?.failedTurnId === event.turnId) return;
    if (attempt) attempt.failedTurnId = event.turnId;
    const previous = this.failures.get(sessionId);
    const previousFailure = previous && (previous.turnId === undefined || event.turnId === undefined || previous.turnId === event.turnId)
      ? previous
      : { quotaExhausted: event.quotaExhausted };
    const failure: Failure = {
      ...previousFailure,
      ...(event.resolvedModel ? { modelId: event.resolvedModel } : {}),
    };
    this.failures.delete(sessionId);
    if (this.inFlight.has(sessionId)) {
      this.queuedFailures.set(sessionId, { failure, attempt });
      return;
    }
    void this.recover(sessionId, failure);
  }

  pending(sessionId: string): Promise<void> | undefined {
    const auto = this.inFlight.get(sessionId);
    const manual = this.manualInFlight.get(sessionId);
    if (!auto) return manual?.then(() => undefined, () => undefined);
    if (!manual) return auto;
    return Promise.allSettled([auto, manual]).then(() => undefined);
  }

  pendingOutcome(sessionId: string): Promise<AntigravityRecoveryOutcome> | undefined {
    return this.inFlightOutcomes.get(sessionId);
  }

  isHandovering(sessionId: string): boolean {
    return this.handovering.has(sessionId);
  }

  private async runTrackedHandover<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    this.handovering.add(sessionId);
    let run!: Promise<T>;
    run = (async () => {
      try {
        return await fn();
      } finally {
        this.handovering.delete(sessionId);
        if (this.manualInFlight.get(sessionId) === run) this.manualInFlight.delete(sessionId);
      }
    })();
    this.manualInFlight.set(sessionId, run);
    return run;
  }

  async runManualHandover<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    if (this.disposed) {
      throw new Error(L('应用正在退出，无法切换账号', 'App is shutting down; cannot switch account'));
    }
    if (this.inFlight.has(sessionId) || this.manualInFlight.has(sessionId) || this.handovering.has(sessionId)) {
      throw new Error(L('该对话正在切换账号，请稍候', 'This conversation is already switching accounts; please wait'));
    }
    return this.runTrackedHandover(sessionId, fn);
  }

  isSlotModelUnavailable(slot: AntigravityAccountSlotId, modelId: string): boolean {
    return this.host.isSlotModelUnavailable ? this.host.isSlotModelUnavailable(slot, modelId) : false;
  }

  slotEmail(slot: AntigravityAccountSlotId): string | undefined {
    return this.host.slotEmail?.(slot);
  }

  private accountLabel(slot: AntigravityAccountSlotId): string {
    return formatAntigravityAccountLabel(slot, this.host.slotEmail?.(slot));
  }

  activateSlot(slot: AntigravityAccountSlotId): void {
    this.host.activateSlot?.(slot);
  }

  hasSlot(slot: AntigravityAccountSlotId): boolean {
    return this.host.hasSlot ? this.host.hasSlot(slot) : true;
  }

  isLoggedOut(slot: AntigravityAccountSlotId): boolean {
    return this.host.isLoggedOut ? this.host.isLoggedOut(slot) : false;
  }

  isAuthBlocked(slot: AntigravityAccountSlotId): boolean {
    return this.host.isAuthBlocked ? this.host.isAuthBlocked(slot) : false;
  }

  isSlotUsable(slot: AntigravityAccountSlotId): boolean {
    return this.host.isSlotUsable ? this.host.isSlotUsable(slot) : true;
  }

  hasRestrictedSlot(): boolean {
    return this.host.hasRestrictedSlot ? this.host.hasRestrictedSlot() : false;
  }

  slotEffortsForModel(
    slot: AntigravityAccountSlotId,
    modelId: string,
  ): { efforts: string[]; defaultEffort?: string } | undefined {
    return this.host.slotEffortsForModel?.(slot, modelId);
  }

  clampEffortForSlot(
    slot: AntigravityAccountSlotId,
    modelId: string,
    effort: string | undefined,
  ): string | undefined {
    if (!effort) return effort;
    const trimmedModel = modelId.trim();
    if (!trimmedModel) return effort;
    const slotEfforts = this.slotEffortsForModel(slot, trimmedModel);
    if (!slotEfforts || slotEfforts.efforts.length === 0) return effort;
    return clampAntigravityEffort(effort, slotEfforts.efforts, slotEfforts.defaultEffort);
  }

  catalogSupportForSlot(slot: AntigravityAccountSlotId, modelId: string): 'yes' | 'no' | 'unknown' {
    return this.host.catalogSupportForSlot?.(slot, modelId) ?? 'unknown';
  }

  hasConfirmedModelSlot(modelId: string, excludeSlot?: AntigravityAccountSlotId): boolean {
    return this.host.hasConfirmedModelSlot?.(modelId, excludeSlot) ?? false;
  }

  /** 为复用会话（XAgent retask / Cron 同引擎切模型）选出需要换绑的目标槽位；当前槽可用或触发 403 熔断则返回 undefined。 */
  pickRehomeSlotForModel(
    sessionId: string,
    currentSlot: AntigravityAccountSlotId,
    modelId: string,
    effort?: string,
  ): AntigravityAccountSlotId | undefined {
    if (this.disposed || this.hasRestrictedSlot()) return undefined;
    const unusable = !this.isSlotUsable(currentSlot);
    const unsupported = this.isSlotModelUnavailable(currentSlot, modelId);
    const unknownYieldsToConfirmed =
      !unusable &&
      !unsupported &&
      this.catalogSupportForSlot(currentSlot, modelId) === 'unknown' &&
      this.hasConfirmedModelSlot(modelId, currentSlot);
    if (!unusable && !unsupported && !unknownYieldsToConfirmed) return undefined;
    const isAcceptable = (candidate: AntigravityAccountSlotId): boolean =>
      candidate !== currentSlot &&
      !this.isSlotModelUnavailable(candidate, modelId) &&
      (!unknownYieldsToConfirmed || this.catalogSupportForSlot(candidate, modelId) === 'yes');
    const balanced = this.pickBalancedSlot({
      sessionId,
      modelId,
      excludeSlot: currentSlot,
      recordLease: false,
      ...(effort ? { effort } : {}),
      ...(unknownYieldsToConfirmed ? { requireCatalogConfirmed: true } : {}),
    });
    if (balanced !== undefined && isAcceptable(balanced)) return balanced;
    // 仅因当前槽冷态（unknown）向实证槽让位时，若全部实证槽在冷却/耗尽/登录中，保留当前健康槽
    if (unknownYieldsToConfirmed) return undefined;
    const usable = this.pickUsableSlot({
      excludeSlot: currentSlot,
      modelId,
    });
    return usable !== undefined && isAcceptable(usable) ? usable : undefined;
  }

  pickUsableSlot(options?: {
    excludeSlot?: AntigravityAccountSlotId;
    modelId?: string;
    requireCatalogConfirmed?: boolean;
  }): AntigravityAccountSlotId | undefined {
    return this.host.pickUsableSlot?.(options);
  }

  pickBalancedSlot(options?: {
    sessionId?: string;
    modelId?: string;
    effort?: string;
    preferredSlot?: AntigravityAccountSlotId;
    excludeSlot?: AntigravityAccountSlotId;
    requireCatalogConfirmed?: boolean;
    recordLease?: boolean;
  }): AntigravityAccountSlotId | undefined {
    if (this.disposed || !this.host.pickBalancedSlot) return undefined;
    if (this.host.multiAccountSupported && !this.host.multiAccountSupported()) return undefined;
    const activeSessions = this.host.activeSessions?.();
    return this.host.pickBalancedSlot({
      ...options,
      ...(activeSessions !== undefined ? { activeSessions } : {}),
    });
  }

  autoSwitchEnabled(sessionId: string): boolean {
    return !this.disposed && this.host.autoSwitchEnabled(sessionId);
  }

  /** 读取当前会话的无人值守 Cron 标记：优先读活跃 Attempt，无 Attempt 时回落 lastContext（覆盖自起/错误清理后的瞬时重试起链）。 */
  unattendedAutoFor(sessionId: string): boolean {
    const attempt = this.attempts.get(sessionId);
    if (attempt) return attempt.unattendedAuto === true;
    return this.lastContext.get(sessionId)?.unattendedAuto === true;
  }

  onSlotInvalidated(
    listener: (slot: AntigravityAccountSlotId, reason: 'removed' | 'logged-out') => void,
  ): () => void {
    return this.host.onSlotInvalidated?.(listener) ?? (() => undefined);
  }

  onSlotCredentialsChanged(listener: (slot: AntigravityAccountSlotId) => void): () => void {
    return this.host.onSlotCredentialsChanged?.(listener) ?? (() => undefined);
  }

  private failoverFailureNotice(
    reason: 'quota' | 'model-unavailable',
    modelId: string,
    decision: AntigravityFailoverResult,
  ): string | undefined {
    if (decision.kind === 'restricted') {
      return L(
        '⚠ Antigravity 检测到账号限制，自动切号链已熔断。未继续尝试其他账号。',
        '⚠ Antigravity detected a restricted account. Automatic failover has stopped; no further accounts were tried.',
      );
    }
    if (decision.kind === 'model-unavailable') {
      return L(
        `⚠ Antigravity 当前账号及备用账号均不支持模型 ${modelId}（可能 Pro 会员已失效），未自动切号。请切换到 Pro 账号或更换可用模型后重试。`,
        `⚠ No Antigravity account currently supports model ${modelId} (Pro membership may have expired). Switch to a Pro account or select another model and retry.`,
      );
    }
    if (decision.kind === 'exhausted') {
      return L(
        '⚠ Antigravity 当前账号及备用账号均没有已坐实的可用额度，未执行切号。请等待额度重置或登录其他账号。',
        '⚠ No Antigravity account has confirmed available quota. No switch was made; wait for a reset or sign in to another account.',
      );
    }
    if (decision.kind === 'candidates-unconfirmed') {
      return reason === 'model-unavailable'
        ? L(
            `⚠ Antigravity 未能找到可运行模型 ${modelId} 的可用账号（部分备用账号探测失败），未执行自动切号。`,
            `⚠ Antigravity could not find an available account supporting model ${modelId} (some backup account probes failed); no automatic switch was made.`,
          )
        : L(
            '⚠ Antigravity 未能核实备用账号的可用额度（部分备用账号 /usage 探测失败），未执行切号。请稍后重试或手动检查账号额度。',
            '⚠ Antigravity could not confirm available quota on backup accounts (some /usage probes failed); no account switch was made. Please retry shortly or check account quotas manually.',
          );
    }
    if (decision.kind === 'unconfirmed') {
      return reason === 'model-unavailable'
        ? L(
            `⚠ Antigravity 未能找到可运行模型 ${modelId} 的可用账号，未执行自动切号。`,
            `⚠ Antigravity could not find an available account supporting model ${modelId}; no automatic switch was made.`,
          )
        : L(
            '⚠ Antigravity 未能通过当前账号的 /usage 坐实额度耗尽，未自动切号，也未重放原任务。',
            '⚠ Antigravity could not confirm quota exhaustion via /usage on the current account. No account switch or task replay was performed.',
          );
    }
    return undefined;
  }

  /** 判定当前槽位模型不可用恢复是否受无人值守 Cron 禁令约束：
   *  - 显式 `unattendedAuto: true`（如 `origin:'cron'` Prompt 启动期）：恒拦截（即便 Attempt 已被旁路 turn.ended 清理）；
   *  - 显式 `unattendedAuto: false` 或未传且未开 `includeLastContext`（如用户冷唤醒 `warmUp` / 手动压缩等非 Prompt 启动）：
   *    仅检查当前活跃 Attempt，绝不读取历史 `lastContext`（防止上轮 Cron 结束后误拦用户操作）；
   *  - `includeLastContext: true`（Prompt 回合前预切路径）：沿用 `unattendedAutoFor()` 覆盖 Attempt 清理窗口。 */
  private isUnattendedAutoRestricted(
    sessionId: string,
    options?: { unattendedAuto?: boolean | (() => boolean | undefined); includeLastContext?: boolean },
  ): boolean {
    const explicit =
      typeof options?.unattendedAuto === 'function' ? options.unattendedAuto() : options?.unattendedAuto;
    if (explicit === true) return true;
    if (explicit === false) return this.attempts.get(sessionId)?.unattendedAuto === true;
    if (options?.includeLastContext === true) return this.unattendedAutoFor(sessionId);
    return this.attempts.get(sessionId)?.unattendedAuto === true;
  }

  async failoverModelUnavailableSlot(
    sessionId: string,
    options?: { deferNotice?: boolean; unattendedAuto?: boolean | (() => boolean | undefined); includeLastContext?: boolean },
  ): Promise<
    | { kind: 'switch'; fromSlot: AntigravityAccountSlotId; toSlot: AntigravityAccountSlotId; modelId: string }
    | { kind: 'failed'; reason?: Exclude<AntigravityFailoverResult['kind'], 'switch'>; notice?: string }
  > {
    if (this.disposed || this.cancelled.has(sessionId) || this.inFlight.has(sessionId)) return { kind: 'failed' };
    if (this.isUnattendedAutoRestricted(sessionId, options)) return { kind: 'failed' };
    const current = this.host.session(sessionId);
    if (!current) return { kind: 'failed' };
    const slot = current.slot ?? 1;
    if (!this.host.autoSwitchEnabled(sessionId)) {
      this.host.noteModelUnavailable?.(slot, current.modelId);
      if (this.host.multiAccountSupported && !this.host.multiAccountSupported()) {
        return { kind: 'failed', reason: 'model-unavailable' };
      }
      return { kind: 'failed' };
    }
    this.host.noteModelUnavailable?.(slot, current.modelId);
    const activeSessions = this.host.activeSessions?.();
    const decision = await this.host.findFailover(slot, current.modelId, {
      reason: 'model-unavailable',
      sessionId,
      ...(activeSessions !== undefined ? { activeSessions } : {}),
    });
    if (this.disposed || this.cancelled.has(sessionId) || this.isUnattendedAutoRestricted(sessionId, options)) {
      return { kind: 'failed' };
    }
    if (decision.kind !== 'switch') {
      const notice = this.failoverFailureNotice('model-unavailable', current.modelId, decision);
      if (notice && !options?.deferNotice) await this.host.announce(sessionId, notice);
      return { kind: 'failed', reason: decision.kind, ...(notice ? { notice } : {}) };
    }
    return { kind: 'switch', fromSlot: slot, toSlot: decision.slot, modelId: current.modelId };
  }

  async recoverModelUnavailableBeforeTurn(sessionId: string): Promise<boolean> {
    const res = await this.failoverModelUnavailableSlot(sessionId, { includeLastContext: true });
    if (res.kind !== 'switch') return false;
    if (
      this.disposed ||
      this.cancelled.has(sessionId) ||
      this.unattendedAutoFor(sessionId) ||
      this.inFlight.has(sessionId) ||
      this.manualInFlight.has(sessionId) ||
      this.handovering.has(sessionId)
    ) {
      return false;
    }
    try {
      await this.runTrackedHandover(sessionId, () => this.host.handover(sessionId, res.toSlot, false));
    } catch (err) {
      log.warn('engine.antigravity', 'pre-turn model-unavailable handover aborted', {
        sessionId,
        toSlot: res.toSlot,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    if (this.disposed || this.cancelled.has(sessionId)) return false;
    const fromLabel = this.accountLabel(res.fromSlot);
    const toLabel = this.accountLabel(res.toSlot);
    await this.host.announce(
      sessionId,
      L(
        `⚠ Antigravity ${fromLabel} 的模型 ${res.modelId} 不可用（可能 Pro 会员已失效），已自动切换到 ${toLabel} 并交接上下文。`,
        `⚠ Model ${res.modelId} is unavailable on Antigravity ${fromLabel} (Pro membership may have expired). Automatically switched to ${toLabel} and handed over context.`,
      ),
    );
    return true;
  }

  async recoverCooledSlotBeforeTurn(
    sessionId: string,
    opts: { replayOriginal: boolean; skipSeed: boolean; modelId?: string },
  ): Promise<boolean> {
    if (
      this.disposed ||
      this.cancelled.has(sessionId) ||
      this.inFlight.has(sessionId) ||
      this.manualInFlight.has(sessionId) ||
      this.handovering.has(sessionId)
    ) {
      return false;
    }
    if (this.unattendedAutoFor(sessionId)) return false;
    if (!this.host.autoSwitchEnabled(sessionId)) return false;
    if (this.host.multiAccountSupported && !this.host.multiAccountSupported()) return false;
    const current = this.host.session(sessionId);
    if (!current || !this.host.pickPreTurnFailover) return false;
    const effectiveModel = opts.modelId || current.modelId;
    const activeSessions = this.host.activeSessions?.();
    const decision = this.host.pickPreTurnFailover(current.slot, effectiveModel, {
      sessionId,
      ...(activeSessions !== undefined ? { activeSessions } : {}),
    });
    if (decision.kind !== 'switch') return false;
    await this.runTrackedHandover(sessionId, () =>
      this.host.handover(sessionId, decision.toSlot, opts.replayOriginal, {
        activateSlot: false,
        skipSeed: opts.skipSeed,
      }),
    );
    log.info('engine.antigravity', 'pre-turn silent handover', {
      sessionId,
      fromSlot: decision.fromSlot,
      toSlot: decision.toSlot,
      modelId: effectiveModel,
      reason: decision.reason,
      skipSeed: opts.skipSeed,
    });
    if (!opts.skipSeed && !this.disposed && !this.cancelled.has(sessionId)) {
      const fromLabel = this.accountLabel(decision.fromSlot);
      const toLabel = this.accountLabel(decision.toSlot);
      try {
        await this.host.announce(
          sessionId,
          L(
            `⇄ Antigravity ${fromLabel} 当前通道仍在额度冷却中，已自动切换到 ${toLabel} 并交接上下文。`,
            `⇄ Antigravity ${fromLabel} is cooling down on this channel. Automatically switched to ${toLabel} and handed over context.`,
          ),
        );
      } catch (err) {
        log.warn('engine.antigravity', 'pre-turn handover announce failed', { sessionId }, err);
      }
    }
    return true;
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
    const modelUnavailableFailure = failure.code === 'antigravity-model-unavailable';
    if (!restrictedFailure && ((!quotaFailure && !modelUnavailableFailure) || !this.canContinue(sessionId, attempt))) {
      if (this.attempts.get(sessionId) === attempt) {
        this.attempts.delete(sessionId);
        this.failures.delete(sessionId);
      }
      return;
    }
    const reason: 'quota' | 'model-unavailable' = modelUnavailableFailure ? 'model-unavailable' : 'quota';
    const slot = current.slot ?? 1;
    const modelId = failure.modelId || current.modelId;
    let outcome: AntigravityRecoveryOutcome = 'failed';
    let resumeStarted = false;
    let resumeAborted = false;
    let resolveOutcome!: (value: AntigravityRecoveryOutcome) => void;
    const outcomePromise = new Promise<AntigravityRecoveryOutcome>((resolve) => {
      resolveOutcome = resolve;
    });
    const task = (async () => {
      if (restrictedFailure) {
        this.host.markRestricted(slot);
        const multiAccount = this.host.multiAccountSupported?.() ?? true;
        const restrictedLabel = this.accountLabel(slot);
        await this.host.announce(sessionId, multiAccount
          ? L(
              `⚠ Antigravity ${restrictedLabel} 返回账号限制（403 / ToS / suspended），自动切号链已熔断。请检查账号状态后再手动重试。`,
              `⚠ Antigravity ${restrictedLabel} is restricted (403 / ToS / suspended). Automatic failover has stopped; check the account before retrying manually.`,
            )
          : L(
              '⚠ Antigravity 默认账号返回账号限制（403 / ToS / suspended），请检查账号状态后再手动重试。',
              '⚠ Antigravity default account is restricted (403 / ToS / suspended). Check your account status before retrying manually.',
            ));
        return;
      }
      if (modelUnavailableFailure) this.host.noteModelUnavailable?.(slot, modelId);
      const activeSessions = this.host.activeSessions?.();
      const decision = await this.host.findFailover(slot, modelId, {
        ...(modelUnavailableFailure ? { reason: 'model-unavailable' as const } : {}),
        ...(failure.quotaResetMs !== undefined ? { quotaResetMs: failure.quotaResetMs } : {}),
        sessionId,
        ...(activeSessions !== undefined ? { activeSessions } : {}),
      });
      if (!this.canContinue(sessionId, attempt)) {
        if (this.cancelled.has(sessionId) || this.disposed) outcome = 'cancelled';
        return;
      }
      if (decision.kind !== 'switch') {
        const notice = this.failoverFailureNotice(reason, modelId, decision);
        if (notice) await this.host.announce(sessionId, notice);
        return;
      }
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
      resumeStarted = true;
      const clampedResumeEffort = this.clampEffortForSlot(decision.slot, modelId, attempt.effort);
      if (attempt.goalObjective && !attempt.toolSeen) {
        if (attempt.commandId !== undefined) {
          await this.host.resumeGoal(sessionId, attempt.goalObjective, attempt.attachments, attempt.commandId);
        } else {
          await this.host.resumeGoal(sessionId, attempt.goalObjective, attempt.attachments);
        }
      } else if (!attempt.toolSeen && attempt.extras !== undefined) {
        await this.host.resume(
          sessionId,
          attempt.text,
          attempt.attachments,
          clampedResumeEffort,
          attempt.commandId,
          attempt.extras,
        );
      } else if (attempt.commandId !== undefined) {
        await this.host.resume(
          sessionId,
          attempt.toolSeen ? turnRetryText() : attempt.text,
          attempt.toolSeen ? undefined : attempt.attachments,
          clampedResumeEffort,
          attempt.commandId,
        );
      } else {
        await this.host.resume(
          sessionId,
          attempt.toolSeen ? turnRetryText() : attempt.text,
          attempt.toolSeen ? undefined : attempt.attachments,
          clampedResumeEffort,
        );
      }
      if (this.cancelled.has(sessionId) || this.disposed) {
        outcome = 'cancelled';
        return;
      }
      outcome = 'resumed';
      const fromLabel = this.accountLabel(slot);
      const toLabel = this.accountLabel(decision.slot);
      await this.host.announce(
        sessionId,
        modelUnavailableFailure
          ? L(
              `⚠ Antigravity ${fromLabel} 的模型 ${modelId} 已不可用（可能 Pro 会员已失效），已切换到 ${toLabel}，并在原会话内交接续跑。`,
              `⚠ Antigravity confirmed model ${modelId} is unavailable on ${fromLabel} (Pro membership may have expired). Switched to ${toLabel} and resumed in the same chat.`,
            )
          : L(
              `⚠ Antigravity 已坐实 ${fromLabel} 的当前模型通道额度耗尽，切换到 ${toLabel}，并在原会话内交接续跑。`,
              `⚠ Antigravity confirmed quota exhaustion on ${fromLabel}. Switched to ${toLabel} and resumed in the same chat.`,
            ),
      );
    })().catch((error: unknown) => {
      if (error instanceof Error && error.name === 'AbortError') {
        resumeAborted = true;
      }
      log.warn('engine.antigravity', 'automatic account failover failed', { sessionId, error: error instanceof Error ? error.message : String(error) });
    }).finally(() => {
      this.inFlight.delete(sessionId);
      this.inFlightOutcomes.delete(sessionId);
      const wasCancelled = this.cancelled.has(sessionId);
      const superseded = !resumeStarted && this.attempts.get(sessionId) !== attempt;
      this.cancelled.delete(sessionId);
      if (wasCancelled || resumeAborted || this.disposed || superseded) outcome = 'cancelled';
      const next = this.queuedFailures.get(sessionId);
      this.queuedFailures.delete(sessionId);
      if (next && !this.disposed && !wasCancelled && !resumeAborted && this.attempts.get(sessionId) === next.attempt) {
        void this.recover(sessionId, next.failure);
        outcome = this.inFlightOutcomes.has(sessionId) ? 'resumed' : 'failed';
      } else if (this.attempts.get(sessionId) === attempt) {
        this.attempts.delete(sessionId);
        this.failures.delete(sessionId);
      } else if (resumeStarted && outcome !== 'resumed') {
        const liveAttempt = this.attempts.get(sessionId);
        if (liveAttempt && liveAttempt.commandId === attempt.commandId) {
          this.attempts.delete(sessionId);
          this.failures.delete(sessionId);
        }
      }
      if (outcome !== 'resumed' && attempt.commandId && !this.inFlight.has(sessionId)) {
        this.host.onRecoveryAborted?.(
          sessionId,
          outcome === 'cancelled' ? 'cancelled' : 'error',
          attempt.commandId,
        );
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
    await withDeadline(
      Promise.allSettled([...this.inFlight.values(), ...this.manualInFlight.values()]),
      5_000,
      () => new Error('Antigravity recovery dispose timed out'),
    ).catch((error: unknown) => {
      log.warn('engine.antigravity', 'recovery dispose deadline', { error: error instanceof Error ? error.message : String(error) });
    });
    this.attempts.clear();
    this.lastContext.clear();
    this.failures.clear();
    this.cancelled.clear();
  }
}
