/**
 * ompTurnLifecycle —— oh-my-pi 回合状态机、消息流/工具卡路由、自发重试与伪转录守卫。
 *
 * 从 `OmpAdapter.ts` 拆出的回合协调层：
 *  - `openTurn` / `ensureTurn` / `settleTurn` 与宿主 `pendingPrompt` 兑现；
 *  - `message_start/update/end`（工具占位过滤 + narration 改判 + 逐消息增量入账）；
 *  - `tool_execution_start/update/end`（拆卡父抑制、标题锁定、`resultScanLens` 与异步作业追踪）；
 *  - `custom` (`async-result`)、`<task-result>` / `details.jobs` 收口；
 *  - `turn_end` / `agent_end` / `prompt_result` / `session_settled` / `auto_retry_*` / 伪工具转录改判。
 */

import type { ToolCallContent, ToolCallStatus, UsageInfo } from '@shared/types';
import { endsWithToolCallEcho } from '@shared/mdFence';
import { classifyOmpCompactRejection } from '@shared/compaction';
import {
  detectOmpTextToolTranscriptStall,
  TEXT_SINCE_TOOL_CAP,
  TEXT_TOOL_TRANSCRIPT_RETRY_MAX_ATTEMPTS,
  TEXT_TOOL_TRANSCRIPT_RETRY_TEXT,
  TEXT_TOOL_TRANSCRIPT_RETRY_TEXT_EN,
} from '../ompShared/textToolTranscriptGuard';
import { ompMessageHasToolCall, OmpToolPlaceholderFilter } from '../ompShared/toolPlaceholder';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import {
  RetryKernelController,
  TurnSettlementController,
  reportProtocolIssue,
  type PromptTurnHandle,
  type RetryKernelProfile,
  type TurnLifecycleKernel,
  type TurnSettlementKernelProfile,
} from '../ir';
import { isHardQuotaMessage } from '../turnRetry';

const DEFAULT_OMP_RETRY_PROFILE: RetryKernelProfile = {
  ownership: 'engine-frames',
  maxEngineAttempts: 3,
  supportsCancelRetry: true,
  retryableStopReasons: ['error'],
  emitsRetryFrames: true,
  noticeMode: 'none',
  settleOpenOnTurnEnd: true,
  defaultMaxAttempts: 10,
  requireActiveOnEnd: true,
  emitsCancelOnAbort: true,
};

const DEFAULT_OMP_TURN_SETTLEMENT_PROFILE: TurnSettlementKernelProfile = {
  quietWindowMs: 2_000,
  selfResumedQuietMs: 0,
  noOpVerifyMs: 45_000,
  supportsSpontaneousTurns: true,
  spontaneousStopReason: 'background',
  continuationFlagMode: 'spontaneous',
  supportsNoOpReplayGuard: false,
  watchdogKillStopReason: 'error',
  settleOpenQuestionsOnTurnEnd: false,
};
import type { BackgroundLedger } from '../backgroundLedger';
import type { QuestionSettleReason } from '../lifecycle/questionFlowController';
import { buildToolContent } from '../toolCard';
import { bucketsToBreakdown, type TurnUsageAccumulator } from '../turnUsage';
import type { TurnWatchdog } from '../turnWatchdog';
import type { OmpApprovalMode } from './approvalMode';
import { OMP_ENGINE_ID, ompAudit } from './identity';
import type { OmpBackgroundJobs } from './ompBackgroundJobs';
import type { OmpControlPlane } from './ompControlPlane';
import type { OmpSubagentBatch } from './ompSubagentBatch';
import type { OmpSubagentCoordinator } from './ompSubagentCoordinator';
import { decodeOmpToolCardPayload, isOmpCustomMessageEndFrame } from './ompWireDecoder';
import {
  extractOmpArgsFields,
  extractOmpAssistantDelta,
  extractOmpDetailsJobs,
  extractOmpErrorFields,
  extractOmpMessageFields,
  extractOmpNarrationTexts,
  extractOmpUsageFields,
  ompMessageHasDeliverableText,
} from './dialect/wireParse';
import {
  type ActiveTurn,
  CONTROL_REQUEST_TIMEOUT_MS,
  GENERATION_FAILED_RE,
  type TurnFailure,
  asyncJobOf,
  mapOmpTodos,
  num,
  parseTaskResultEnvelopes,
  resolvedToolLocationsFor,
  str,
  toolCardContentFor,
} from './ompWire';
import type { OmpFrame, OmpTransport } from './rpcTransport';
import { resultText, toolResultLocationsFor } from './toolResult';

export interface OmpPendingPrompt {
  id: string;
  turnId: number;
  handle: PromptTurnHandle;
  rejectedError?: Error;
  cancelledBeforeAwait?: boolean;
}

export interface OmpTurnLifecycleHost {
  readonly kernel: TurnLifecycleKernel;
  readonly turnWatchdog: TurnWatchdog;
  readonly turnUsage: TurnUsageAccumulator;
  readonly bgLedger: BackgroundLedger;
  readonly approvalMode: OmpApprovalMode;
  readonly background: OmpBackgroundJobs;
  readonly batch: OmpSubagentBatch;
  readonly subagentCoord: OmpSubagentCoordinator;
  readonly controlPlane: OmpControlPlane;
  getCwd: () => string;
  getLastUsageUsed: () => number | undefined;
  getEffectiveContextWindow: () => number | undefined;
  requireTransport: () => Pick<OmpTransport, 'request'>;
  emitError: (
    source: 'client' | 'engine' | 'provider',
    message: string,
    code?: string,
    status?: number,
    transient?: boolean,
    retry?: { text?: string; displayText?: string; maxAttempts?: number },
  ) => void;
  refreshContextUsage: (origin: undefined) => Promise<number | undefined>;
  notifySteerBoundary?: () => void;
  isManualCompactInFlight?: () => boolean;
  isCurrentTransport?: (transport: Pick<OmpTransport, 'request'>) => boolean;
  forceStopBlockedTurn?: (turnId: number, expectedTransport?: Pick<OmpTransport, 'request'>) => Promise<void>;
  settlement?: TurnSettlementController;
  retryKernel?: RetryKernelController;
  turnSettlement?: TurnSettlementKernelProfile;
  retry?: RetryKernelProfile;
}

export class OmpTurnLifecycle {
  sessionSettled = false;
  promptSettled = false;
  pendingPrompt: OmpPendingPrompt | undefined;
  readonly toolTitles = new Map<string, string>();
  readonly turnSettlement: TurnSettlementController;
  readonly retryKernel: RetryKernelController;

  private activeBackgroundPending = false;
  private currentMessageId: string | undefined;
  private lastCompletedStopMessage: { turnId: number; messageId: string } | undefined;
  private turnTextBuffer = '';
  private turnTextTail = '';
  private turnTextSinceTool = '';
  private readonly turnToolCallIds = new Set<string>();
  private turnFailure: TurnFailure | undefined;
  private hardQuotaAbortedRetry = false;
  private hardQuotaAbortState:
    | {
        turnId: number;
        status: 'in-flight' | 'confirmed' | 'escalated';
        attempt: number;
        transport?: Pick<OmpTransport, 'request'>;
      }
    | undefined;
  private readonly seenUsageKeys = new Set<string>();
  private readonly toolPlaceholders: OmpToolPlaceholderFilter;

  get turnId(): number {
    return this.turnSettlement.turnId;
  }

  get activeTurn(): ActiveTurn | undefined {
    const rec = this.turnSettlement.activeTurn;
    if (!rec) return undefined;
    return {
      id: rec.turnId,
      host: rec.origin === 'user',
      startedAt: rec.startedAtMs,
      backgroundPending: this.activeBackgroundPending,
    };
  }

  set activeTurn(value: ActiveTurn | undefined) {
    if (value === undefined) {
      this.activeBackgroundPending = false;
      this.lastCompletedStopMessage = undefined;
      this.turnSettlement.submit({ kind: 'turn.settlement', op: 'turn-abandoned' });
      return;
    }
    this.activeBackgroundPending = value.backgroundPending;
  }

  constructor(private readonly host: OmpTurnLifecycleHost) {
    this.turnSettlement =
      host.settlement ??
      new TurnSettlementController(
        host.turnSettlement ?? DEFAULT_OMP_TURN_SETTLEMENT_PROFILE,
        host.kernel,
      );
    this.retryKernel =
      host.retryKernel ??
      new RetryKernelController(
        host.retry ?? DEFAULT_OMP_RETRY_PROFILE,
        host.kernel,
      );
    this.toolPlaceholders = new OmpToolPlaceholderFilter({
      emit: (event) =>
        this.host.kernel.applyIntent({
          kind: event.type,
          turnId: event.turnId,
          text: event.text,
          ...(event.messageId !== undefined ? { messageId: event.messageId } : {}),
        }),
      accumulateText: (text) => this.accumulateTurnText(text),
    });
  }

  dropLateAfterSettle(type: string, frame?: OmpFrame): boolean {
    if (!this.promptSettled || this.activeTurn !== undefined) return false;
    if (
      type === 'message_end' &&
      (isOmpCustomMessageEndFrame(frame) ||
        !this.sessionSettled ||
        this.host.bgLedger.alive > 0)
    ) {
      return false;
    }
    // 异步后台作业在 Turn 1 结算后、Turn 2 启动前仍会推送 tool_execution_update 进度：
    // 仅拦截防误开幽灵回合，记 safe-ignore 而非 protocol-mismatch 误报。
    if (type === 'tool_execution_update' && !this.sessionSettled && this.host.bgLedger.alive > 0) {
      reportProtocolIssue({
        engine: OMP_ENGINE_ID,
        kind: 'safe-ignore',
        detail: 'inter-turn-tool-update',
        severity: 'info',
        raw: { frameType: type },
      });
      return true;
    }
    ompAudit('protocol-mismatch', 'frame-after-settle', { frameType: type });
    return true;
  }

  ensureTurn(host: boolean): number {
    if (this.activeTurn) return this.activeTurn.id;
    return this.openTurn(host);
  }

  beginPrompt(promptId: string): OmpPendingPrompt {
    this.openTurn(true, promptId);
    return this.pendingPrompt!;
  }

  async waitPromptSettled(pendingRef: OmpPendingPrompt): Promise<void> {
    const outcome = await pendingRef.handle.whenSettled();
    if (this.pendingPrompt === pendingRef) this.pendingPrompt = undefined;
    if (outcome.status !== 'commandRejected' || pendingRef.cancelledBeforeAwait || outcome.reason === 'disposed') {
      return;
    }
    throw pendingRef.rejectedError ?? new Error(outcome.reason);
  }

  abortUnsentPrompt(pendingRef: OmpPendingPrompt, reason: string): void {
    pendingRef.cancelledBeforeAwait = true;
    if (this.pendingPrompt === pendingRef) this.pendingPrompt = undefined;
    pendingRef.handle.reject(reason);
  }

  rejectPendingPrompt(error: Error, reason = error.message): void {
    const pending = this.pendingPrompt;
    if (!pending) return;
    this.pendingPrompt = undefined;
    pending.rejectedError = error;
    pending.handle.reject(reason);
  }

  openTurn(host: boolean, promptId?: string): number {
    this.promptSettled = false;
    this.turnTextBuffer = '';
    this.turnTextTail = '';
    this.turnTextSinceTool = '';
    this.turnToolCallIds.clear();
    this.turnFailure = undefined;
    this.hardQuotaAbortedRetry = false;
    this.hardQuotaAbortState = undefined;
    this.seenUsageKeys.clear();
    this.activeBackgroundPending = false;
    this.lastCompletedStopMessage = undefined;
    let id: number;
    if (host) {
      id = this.turnSettlement.turnId + 1;
      const handle = this.host.kernel.beginPrompt({ turnId: id, emitFrames: false });
      this.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'prompt-dispatched',
        turnId: id,
        exactTurnId: true,
        origin: 'user',
      });
      this.pendingPrompt = { id: promptId ?? `turn-${id}`, turnId: id, handle };
    } else {
      this.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'spontaneous-started',
        origin: 'continuation',
      });
      id = this.turnSettlement.turnId;
    }
    this.host.turnUsage.openTurn(id);
    this.host.turnWatchdog.arm();
    return id;
  }

  onMessageFrame(frame: OmpFrame): void {
    const event = extractOmpAssistantDelta(frame);
    if (!event) return;
    const eventType = event.type;
    const delta = event.delta;
    if (delta === undefined) return;
    const turn = this.ensureTurn(false);
    const messageId = str(frame.messageId);
    if (this.lastCompletedStopMessage && messageId !== this.lastCompletedStopMessage.messageId) {
      this.lastCompletedStopMessage = undefined;
    }
    if (messageId !== undefined) this.currentMessageId = messageId;
    this.toolPlaceholders.push(turn, eventType, this.currentMessageId, delta);
  }

  onMessageEnd(frame: OmpFrame): void {
    const message = extractOmpMessageFields(frame);
    if (!message) return;
    if (message.role === 'custom') {
      this.lastCompletedStopMessage = undefined;
      this.onCustomMessage(message);
      return;
    }
    if (message.role !== 'assistant') {
      if (message.role === 'user' || message.role === 'toolResult') {
        this.lastCompletedStopMessage = undefined;
        if (this.activeTurn) {
          this.host.notifySteerBoundary?.();
        }
      }
      return;
    }
    this.toolPlaceholders.end(this.turnId, message);
    const frameMessageId = str(frame.messageId);
    this.promoteNarration(this.turnId, frameMessageId, message);
    this.accountUsage(message, frameMessageId);
    void this.host.refreshContextUsage(undefined);
    const stopReason = str(message.stopReason);
    const hasError = stopReason === 'error' || num(message.errorStatus) !== undefined;
    if (hasError) {
      const errorId = num(message.errorId);
      this.turnFailure = {
        message: str(message.errorMessage) ?? L('上游生成失败', 'Upstream generation failed'),
        code: errorId !== undefined ? `omp-errorId-${errorId}` : 'omp-message-error',
        status: num(message.errorStatus),
      };
    }
    const completedMessageId = str(frame.messageId) ?? this.currentMessageId;
    this.currentMessageId = undefined;
    const activeTurn = this.activeTurn;
    if (
      activeTurn &&
      !hasError &&
      !this.turnFailure &&
      stopReason === 'stop' &&
      completedMessageId !== undefined &&
      !ompMessageHasToolCall(message) &&
      !this.retryKernel.activeChain &&
      ompMessageHasDeliverableText(message)
    ) {
      this.lastCompletedStopMessage = { turnId: activeTurn.id, messageId: completedMessageId };
    } else {
      this.lastCompletedStopMessage = undefined;
    }
  }

  onTodoReminder(frame: OmpFrame): void {
    const completed = this.lastCompletedStopMessage;
    this.lastCompletedStopMessage = undefined;
    const activeTurn = this.activeTurn;
    if (!activeTurn || !completed || completed.turnId !== activeTurn.id) return;
    const entries = Array.isArray(frame.todos) ? mapOmpTodos(frame.todos) : undefined;
    if (!entries || entries.length === 0) return;
    this.host.kernel.applyIntent({
      kind: 'text.continued',
      turnId: activeTurn.id,
      messageId: completed.messageId,
      reason: 'todo_reminder',
    });
  }

  onToolStart(frame: OmpFrame): void {
    const toolCallId = str(frame.toolCallId);
    if (!toolCallId) return;
    this.lastCompletedStopMessage = undefined;
    this.toolPlaceholders.discardPending();
    this.noteRealToolCall(toolCallId);
    const turn = this.ensureTurn(false);
    this.host.turnWatchdog.holdTool(toolCallId);
    const toolName = str(frame.toolName) ?? '';
    const args = extractOmpArgsFields(frame);
    const intent = str(frame.intent);
    const content = buildToolContent(toolCardContentFor(toolName, args, intent) ?? {});
    if (toolName === 'task') {
      const members = this.host.batch.dispatchMembersFromArgs(args);
      if (members.length > 1) {
        this.host.batch.batchTaskParents.add(toolCallId);
        const cardIds: string[] = [];
        members.forEach((member, index) => {
          const view = this.host.batch.ensureSplitView(toolCallId, index, member);
          cardIds.push(view.cardId);
          this.host.subagentCoord.emitSubagentCard(view, {
            status: 'in_progress',
            background: false,
            receipt: true,
          });
        });
        this.host.batch.batchTaskMembers.set(toolCallId, cardIds);
        return;
      }
    }
    const readPath = toolName === 'read' ? str(args?.path) : undefined;
    const title = readPath ?? this.takeToolTitle(toolCallId, intent);
    if (readPath) this.toolTitles.set(toolCallId, readPath);
    this.emitToolCard(turn, toolCallId, toolName, args, {
      ...(title !== undefined ? { title } : {}),
      status: 'in_progress',
      ...(content !== undefined ? { content } : {}),
    });
  }

  onToolUpdate(frame: OmpFrame): void {
    const toolCallId = str(frame.toolCallId);
    if (!toolCallId) return;
    this.noteRealToolCall(toolCallId);
    const toolName = str(frame.toolName) ?? '';
    const text = resultText(frame.partialResult);
    if (text !== undefined) this.host.background.scanToolResultText(toolCallId, toolName, text, 'update');
    const title = this.takeToolTitle(toolCallId, text);
    const railTitle = this.toolTitles.get(toolCallId) ?? title;
    this.host.background.observeAsyncJob(frame.partialResult, {
      toolCallId,
      toolName,
      ...(railTitle !== undefined ? { title: railTitle } : {}),
    });
    const turn = this.ensureTurn(false);
    const content = text !== undefined ? buildToolContent({ text }) : undefined;
    this.emitToolCard(turn, toolCallId, toolName, undefined, {
      ...(title !== undefined ? { title } : {}),
      status: 'in_progress',
      ...(content !== undefined ? { content } : {}),
    });
  }

  onToolEnd(frame: OmpFrame): void {
    const toolCallId = str(frame.toolCallId);
    if (!toolCallId) return;
    this.noteRealToolCall(toolCallId);
    this.host.turnWatchdog.releaseTool(toolCallId);
    const toolName = str(frame.toolName) ?? '';
    if (toolName === 'ask') this.host.controlPlane.clearPendingSelectOtherNote();
    const text = resultText(frame.result);
    const locations = toolResultLocationsFor(toolName, frame.result) ?? resolvedToolLocationsFor(toolName, frame.result);
    if (text !== undefined) this.host.background.scanToolResultText(toolCallId, toolName, text, 'end');
    this.host.batch.applyJobSnapshots(frame.result);
    const title = this.takeToolTitle(toolCallId, text);
    const railTitle = this.toolTitles.get(toolCallId) ?? title;
    this.host.background.observeAsyncJob(frame.result, {
      toolCallId,
      toolName,
      ...(railTitle !== undefined ? { title: railTitle } : {}),
    });
    if (this.host.batch.batchTaskParents.has(toolCallId)) {
      this.host.batch.syncBatchMembersFromAck(toolCallId, frame);
      this.toolTitles.delete(toolCallId);
      this.host.background.clearScanLens(toolCallId);
      return;
    }
    const turn = this.ensureTurn(false);
    const detached = str(asyncJobOf(frame.result)?.state) === 'running';
    const isLoading = detached && toolName === 'task';
    const status: ToolCallStatus = frame.isError === true ? 'failed' : isLoading ? 'in_progress' : 'completed';
    const content = buildToolContent(
      isLoading
        ? { ...(text !== undefined ? { text } : {}), background: true, receipt: true }
        : text !== undefined
          ? { text }
          : {},
    );
    this.emitToolCard(turn, toolCallId, toolName, undefined, {
      ...(title !== undefined ? { title } : {}),
      status,
      ...(content !== undefined ? { content } : {}),
      ...(locations !== undefined ? { locations } : {}),
    });
    this.toolTitles.delete(toolCallId);
    this.host.background.clearScanLens(toolCallId);
  }

  onTurnEnd(frame: OmpFrame): void {
    const message = extractOmpMessageFields(frame);
    if (!message || message.role !== 'assistant') return;
    if (this.activeTurn) this.host.notifySteerBoundary?.();
  }

  onAgentEnd(frame: OmpFrame): void {
    const awaiting = frame.awaitingAsyncWork === true;
    if (this.turnSettlement.isTurnActive()) this.activeBackgroundPending = awaiting;
    if (awaiting) this.host.background.registerAsyncWork();
    else if (frame.isTerminal === true) this.host.background.settleBackgroundJobs({ keepLiveAsyncJobs: true });
  }

  onPromptResult(frame: OmpFrame): void {
    const id = str(frame.id);
    const pending = this.pendingPrompt;
    const turn = this.activeTurn;
    if (!pending || (id !== undefined && id !== pending.id)) {
      log.debug('engine.omp', 'prompt_result for unknown prompt id', { id, status: str(frame.status) });
      return;
    }
    if (!turn) return;
    const status = str(frame.status) ?? 'completed';
    const error = extractOmpErrorFields(frame);
    const hadHardQuotaAbort = this.hardQuotaAbortedRetry;
    this.hardQuotaAbortedRetry = false;
    if (status === 'error' || error || hadHardQuotaAbort) {
      const message = (error ? str(error.message) : undefined) ?? this.turnFailure?.message ?? L('回合失败', 'Turn failed');
      const rawRetryable = error && typeof error.retryable === 'boolean' ? error.retryable : undefined;
      const code = (error ? str(error.code) : undefined) ?? this.turnFailure?.code ?? 'omp-prompt-error';
      const httpStatus = (error ? num(error.httpStatus) : undefined) ?? this.turnFailure?.status;
      const retryable = hadHardQuotaAbort || isHardQuotaMessage(message, code) ? false : rawRetryable;
      this.host.emitError('provider', message, code, httpStatus, retryable);
    }
    const sessionSettled = frame.sessionSettled !== false;
    const stopReason =
      this.turnSettlement.isCancelRequested() || (status === 'aborted' && !hadHardQuotaAbort)
        ? 'cancelled'
        : status === 'error' || hadHardQuotaAbort
          ? 'error'
          : 'end_turn';
    this.settleTurn(stopReason, { backgroundPending: !sessionSettled || turn.backgroundPending });
    this.promptSettled = true;
  }

  onSessionSettled(): void {
    if (this.host.isManualCompactInFlight?.()) return;
    this.sessionSettled = true;
    this.host.background.settleBackgroundJobs();
    this.host.background.settleLostBackgroundTasks();
    this.host.batch.onSessionSettled();
    this.host.background.clearScanLens();
    const turn = this.activeTurn;
    if (!turn) return;
    const hadHardQuotaAbort = this.hardQuotaAbortedRetry;
    this.hardQuotaAbortedRetry = false;
    const cancelRequested = this.turnSettlement.isCancelRequested();
    if (hadHardQuotaAbort && !cancelRequested && this.turnFailure) {
      this.host.emitError(
        'provider',
        this.turnFailure.message,
        this.turnFailure.code,
        this.turnFailure.status,
        false,
      );
    }
    const stopReason = cancelRequested
      ? 'cancelled'
      : hadHardQuotaAbort
        ? 'error'
        : turn.host
          ? 'end_turn'
          : 'background';
    this.settleTurn(stopReason, {
      backgroundPending: false,
      ...(turn.host ? {} : { backgroundKind: 'task' as const, showStats: true }),
    });
  }

  onAutoRetryStart(frame: OmpFrame): void {
    const message = str(frame.errorMessage) ?? '';
    if (isHardQuotaMessage(message)) {
      this.lastCompletedStopMessage = undefined;
      const turnId = this.ensureTurn(false);
      const attempt = num(frame.attempt) ?? 1;
      this.hardQuotaAbortedRetry = true;
      this.turnFailure = this.turnFailure
        ? { ...this.turnFailure, transient: false }
        : { message, code: 'rate_limit_error', status: 429, transient: false };
      const cur =
        this.hardQuotaAbortState &&
        (!this.hardQuotaAbortState.transport || this.isTransportCurrent(this.hardQuotaAbortState.transport))
          ? this.hardQuotaAbortState
          : undefined;
      if (cur?.turnId === turnId) {
        if (cur.status === 'in-flight') return;
        if (cur.status === 'confirmed' && attempt <= cur.attempt) return;
        if (cur.status === 'escalated') {
          // 升级 abort 已执行但引擎仍继续发硬配额重试帧 → 代际+transport 复核后静默强停进程
          let transport: Pick<OmpTransport, 'request'> | undefined;
          try {
            transport = this.host.requireTransport();
          } catch {
            // test seam without live transport
          }
          this.hardQuotaAbortState = { turnId, status: 'in-flight', attempt, transport };
          void this.forceStopBlockedHardQuotaTurn(turnId, transport);
          return;
        }
        // confirmed 后出现更高级 attempt：作废旧确认，直接跳过 abort_retry 升级到通道 abort → 强停
        log.warn('engine.omp', 'hard quota retry progressed after confirmed abort_retry; escalating to abort', {
          turnId,
          prevAttempt: cur.attempt,
          attempt,
        });
        try {
          const transport = this.host.requireTransport();
          this.hardQuotaAbortState = { turnId, status: 'in-flight', attempt, transport };
          void this.escalateHardQuotaAbort(turnId, attempt, transport);
        } catch {
          this.hardQuotaAbortState = { turnId, status: 'in-flight', attempt };
          void this.forceStopBlockedHardQuotaTurn(turnId);
        }
        return;
      }
      log.info('engine.omp', 'hard quota detected in auto_retry_start; aborting engine retry', { turnId, attempt });
      try {
        const transport = this.host.requireTransport();
        this.hardQuotaAbortState = { turnId, status: 'in-flight', attempt, transport };
        void transport
          .request({ type: 'abort_retry' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS })
          .then((res) => {
            if (res && res.success === false) {
              throw new Error(`omp abort_retry rejected: ${str(res.error) ?? 'unknown'}`);
            }
            if (
              this.activeTurn?.id === turnId &&
              this.isTransportCurrent(transport) &&
              this.hardQuotaAbortState?.turnId === turnId &&
              this.hardQuotaAbortState.transport === transport
            ) {
              this.hardQuotaAbortState = { turnId, status: 'confirmed', attempt, transport };
            }
          })
          .catch(async (err: unknown) => {
            log.warn('engine.omp', 'abort_retry on hard quota failed; escalating to abort', { turnId, error: String(err) });
            await this.escalateHardQuotaAbort(turnId, attempt, transport);
          });
      } catch {
        if (this.hardQuotaAbortState?.turnId === turnId) {
          this.hardQuotaAbortState = undefined;
        }
        // test seam without live transport
      }
      return;
    }
    this.lastCompletedStopMessage = undefined;
    const turnId = this.ensureTurn(false);
    const attempt = num(frame.attempt) ?? 1;
    const maxAttempts = num(frame.maxAttempts) ?? 10;
    const delayMs = num(frame.delayMs) ?? 0;
    const errorId = num(frame.errorId);
    const retryId = errorId !== undefined ? `omp-retry-${errorId}` : 'omp-retry';
    this.retryKernel.submit({
      kind: 'retry.signal',
      phase: 'scheduled',
      turnId,
      retryId,
      attempt,
      maxAttempts,
      delayMs,
      nextAt: Date.now() + delayMs,
      message,
      source: 'engine',
    });
  }

  onAutoRetryEnd(frame: OmpFrame): void {
    const active = this.retryKernel.activeChain;
    if (!active) return;
    const attempts = Math.max(1, num(frame.attempt) ?? 1);
    const turnId = this.ensureTurn(false);
    if (frame.success === true) {
      this.retryKernel.submit({
        kind: 'retry.signal',
        phase: 'recovered',
        turnId,
        retryId: active.retryId,
        attempt: attempts,
        source: 'engine',
      });
      return;
    }
    this.retryKernel.submit({
      kind: 'retry.signal',
      phase: 'exhausted',
      turnId,
      retryId: active.retryId,
      attempt: attempts,
      message: str(frame.finalError) ?? L('引擎自动重试失败', 'Engine auto-retry failed'),
      source: 'engine',
    });
  }

  private isTransportCurrent(transport: Pick<OmpTransport, 'request'>): boolean {
    return this.host.isCurrentTransport ? this.host.isCurrentTransport(transport) : true;
  }

  private async escalateHardQuotaAbort(
    turnId: number,
    attempt: number,
    transport: Pick<OmpTransport, 'request'>,
  ): Promise<void> {
    if (this.activeTurn?.id !== turnId || !this.isTransportCurrent(transport)) {
      if (this.hardQuotaAbortState?.transport === transport) this.hardQuotaAbortState = undefined;
      return;
    }
    try {
      const abortRes = await transport.request({ type: 'abort' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS });
      if (abortRes && abortRes.success === false) {
        throw new Error(`omp abort rejected: ${str(abortRes.error) ?? 'unknown'}`);
      }
      if (
        this.activeTurn?.id === turnId &&
        this.isTransportCurrent(transport) &&
        this.hardQuotaAbortState?.turnId === turnId &&
        this.hardQuotaAbortState.transport === transport
      ) {
        this.hardQuotaAbortState = { turnId, status: 'escalated', attempt, transport };
      }
      return;
    } catch (abortErr: unknown) {
      log.warn('engine.omp', 'abort fallback on hard quota failed', { turnId, error: String(abortErr) });
    }
    if (this.activeTurn?.id !== turnId || !this.isTransportCurrent(transport)) {
      if (this.hardQuotaAbortState?.transport === transport) this.hardQuotaAbortState = undefined;
      return;
    }
    await this.forceStopBlockedHardQuotaTurn(turnId, transport);
  }

  private async forceStopBlockedHardQuotaTurn(
    turnId: number,
    expectedTransport?: Pick<OmpTransport, 'request'>,
  ): Promise<void> {
    if (this.activeTurn?.id !== turnId) return;
    if (expectedTransport && !this.isTransportCurrent(expectedTransport)) return;
    if (this.host.forceStopBlockedTurn) {
      await this.host.forceStopBlockedTurn(turnId, expectedTransport);
      return;
    }
    this.settleBlockedTurnAsError(turnId);
  }

  settleBlockedTurnAsError(turnId: number): void {
    if (this.activeTurn?.id !== turnId) return;
    const hadHardQuotaAbort = this.hardQuotaAbortedRetry;
    this.hardQuotaAbortedRetry = false;
    this.hardQuotaAbortState = undefined;
    if (hadHardQuotaAbort && this.turnFailure) {
      this.host.emitError('provider', this.turnFailure.message, this.turnFailure.code, this.turnFailure.status, false);
    }
    this.settleTurn('error', { backgroundPending: false, emitIdle: false });
  }

  async cancelEngineRetry(): Promise<void> {
    if (!this.retryKernel.activeChain) return;
    this.retryKernel.submit({
      kind: 'retry.control',
      op: 'cancel',
      turnId: this.activeTurn?.id ?? this.turnId,
    });
    const res = await this.host.requireTransport()
      .request({ type: 'abort_retry' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS });
    if (res && res.success === false) {
      throw new Error(`omp abort_retry rejected: ${str(res.error) ?? 'unknown'}`);
    }
  }

  settleTurn(
    stopReason: string,
    extra: { backgroundPending?: boolean; backgroundKind?: 'compact' | 'goal-idle' | 'task'; showStats?: boolean; emitIdle?: boolean },
  ): void {
    const turn = this.activeTurn;
    if (!turn) return;
    this.toolPlaceholders.close(turn.id);
    let finalStop = stopReason;
    if (!this.turnFailure) {
      const textFailure = this.detectTurnTextFailure(stopReason);
      if (textFailure) {
        this.turnFailure = textFailure;
        this.host.emitError('provider', textFailure.message, textFailure.code, textFailure.status, textFailure.transient, {
          text: textFailure.retryText,
          displayText: textFailure.retryDisplayText,
          maxAttempts: textFailure.retryMaxAttempts,
        });
        finalStop = 'error';
      }
    }
    this.host.turnWatchdog.disarm();
    const settleReason: QuestionSettleReason =
      finalStop === 'cancelled' ? 'cancel' : finalStop === 'error' ? 'error' : 'turn-end';
    this.host.controlPlane.settleOpenQuestions(settleReason);
    this.settleEngineRetry(finalStop);
    this.currentMessageId = undefined;
    this.lastCompletedStopMessage = undefined;
    const usage = this.finishUsage(turn.id);
    const durationMs = Date.now() - turn.startedAt;
    const bgPending = extra.backgroundPending || this.host.bgLedger.hasPending();
    this.activeBackgroundPending = false;
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'turn-finished',
      turnId: turn.id,
      stopReason: finalStop,
      ...(usage ? { usage } : {}),
      durationMs,
      ...(usage?.mainGenMs !== undefined && usage.mainGenMs > 0 ? { apiDurationMs: usage.mainGenMs } : {}),
      ...(bgPending ? { backgroundPending: true } : {}),
      ...(extra.backgroundKind !== undefined ? { backgroundKind: extra.backgroundKind } : {}),
      ...(extra.emitIdle !== undefined ? { emitIdle: extra.emitIdle } : {}),
      showStats: extra.showStats === true,
    });
    const pending = this.pendingPrompt;
    if (pending && pending.turnId === turn.id) {
      this.pendingPrompt = undefined;
    }
    this.host.approvalMode.turnSettled();
    void this.host.refreshContextUsage(undefined);
  }

  finishUsage(turnId?: number): UsageInfo | undefined {
    this.host.batch.harvestSubagentUsage();
    const used = this.host.getLastUsageUsed();
    const max = this.host.getEffectiveContextWindow();
    this.host.turnUsage.setContext(used !== undefined || max !== undefined ? { used, max } : undefined);
    return turnId !== undefined ? this.host.turnUsage.finishTurn(turnId) : this.host.turnUsage.finish();
  }

  dispose(): void {
    this.toolTitles.clear();
    this.pendingPrompt = undefined;
    this.activeBackgroundPending = false;
    this.lastCompletedStopMessage = undefined;
    this.turnSettlement.submit({ kind: 'turn.settlement', op: 'disposed', settleOpenTurn: false });
  }

  private accumulateTurnText(text: string): void {
    if (this.turnTextBuffer.length < 8 * 1024) this.turnTextBuffer = (this.turnTextBuffer + text).slice(0, 8 * 1024);
    this.turnTextTail = (this.turnTextTail + text).slice(-64 * 1024);
    this.turnTextSinceTool = (this.turnTextSinceTool + text).slice(-TEXT_SINCE_TOOL_CAP);
  }

  private promoteNarration(turnId: number, messageId: string | undefined, message: Record<string, unknown>): void {
    for (const text of extractOmpNarrationTexts(message)) {
      this.host.kernel.applyIntent({
        kind: 'thinking.promote',
        turnId,
        text,
        ...(messageId !== undefined ? { messageId } : {}),
      });
    }
  }

  private onCustomMessage(message: Record<string, unknown>): void {
    if (str(message.customType) !== 'async-result') return;
    const content = str(message.content);
    const results = content ? parseTaskResultEnvelopes(content) : [];
    const resultById = new Map(results.map((r) => [r.id, r] as const));
    const messageTs = num(message.timestamp);
    for (const r of results) {
      const view = this.host.batch.findViewByEngineId(r.id);
      if (!view) {
        ompAudit(
          'protocol-mismatch',
          this.host.batch.ambiguousIds.has(r.id) ? 'subagent-result-ambiguous' : 'task-result-unknown-id',
          { id: r.id },
        );
        continue;
      }
      if (messageTs !== undefined && view.startedAt !== undefined && messageTs < view.startedAt) {
        ompAudit('protocol-mismatch', 'stale-async-result', {
          id: r.id,
          messageTs,
          startedAt: view.startedAt,
        });
        continue;
      }
      if (this.host.batch.isStaleEnvelope(view, messageTs, r.durationMs)) continue;
      const toolStatus: ToolCallStatus =
        r.status === 'failed' ? 'failed' : r.status === 'cancelled' || r.status === 'aborted' ? 'canceled' : 'completed';
      if (r.output !== undefined) {
        this.host.batch.applySubagentResult(view, r.output, {
          status: r.status,
          receivedAt: messageTs,
          durationMs: r.durationMs,
          source: r.source,
        });
      } else {
        view.terminated = true;
        view.stream.close();
        this.host.subagentCoord.emitSubagentCard(view, {
          status: toolStatus,
          background: false,
          receipt: false,
          ...(r.abortReason !== undefined ? { text: r.abortReason } : {}),
        });
      }
      this.host.background.settleSubagentBackgroundTask(view, r.status, {
        ...(r.abortReason !== undefined ? { error: r.abortReason } : {}),
      });
      this.host.background.settleBackgroundJob(this.host.background.asyncTaskId(r.id), 'task');
    }
    this.host.batch.applyJobSnapshots(message);
    for (const job of extractOmpDetailsJobs(message).jobs) {
      if (!this.host.batch.findViewByEngineId(job.id)) {
        this.host.background.settleBackgroundJob(this.host.background.asyncTaskId(job.id), job.type);
        const evidence = resultById.get(job.id)?.status ?? job.status;
        if (evidence !== undefined) this.host.background.settleAsyncBackgroundTask(job.id, evidence);
      }
    }
    this.host.batch.harvestSubagentUsage();
  }

  private accountUsage(message: Record<string, unknown>, frameMessageId?: string): void {
    const role = str(message.role);
    if (role && role !== 'assistant') return;
    const responseId = str(message.responseId);
    const msgId = frameMessageId ?? str(message.id);
    const ts = num(message.timestamp);
    const dedupKey = responseId
      ? `resp:${responseId}`
      : msgId
        ? `id:${msgId}`
        : ts !== undefined
          ? `ts:${ts}`
          : undefined;
    const usage = extractOmpUsageFields(message);
    const rawDuration = num(message.duration);
    const durationMs = rawDuration !== undefined && rawDuration > 0 ? rawDuration : undefined;
    if (!usage && durationMs === undefined) return;
    if (dedupKey) {
      if (this.seenUsageKeys.has(dedupKey)) return;
      this.seenUsageKeys.add(dedupKey);
    }
    const provider = str(message.provider);
    const model = str(message.model);
    const modelKey = provider && model ? `${provider}/${model}` : model;
    const timing = durationMs !== undefined ? { genMs: durationMs } : { untimed: 'engine-no-signal' as const };
    const modelOpt = modelKey ? { model: modelKey } : {};
    if (!this.activeTurn) {
      if (usage) {
        const b = bucketsToBreakdown(
          {
            input: num(usage.input),
            cacheRead: num(usage.cacheRead),
            cacheWrite: num(usage.cacheWrite),
            output: num(usage.output),
          },
          this.host.turnUsage.controller.currentProfile.rawInputIncludesCache,
        );
        this.host.turnUsage.addBackground(b, { calls: 1, ...modelOpt, timing });
      } else if (durationMs !== undefined) {
        this.host.turnUsage.addBackground(undefined, { calls: 1, ...modelOpt, timing });
      }
      return;
    }
    const turnOpt = { turnId: this.activeTurn.id };
    if (usage) {
      this.host.turnUsage.addRaw(
        {
          input: num(usage.input),
          cacheRead: num(usage.cacheRead),
          cacheWrite: num(usage.cacheWrite),
          output: num(usage.output),
        },
        { calls: 1, ...modelOpt, ...turnOpt, timing },
      );
    } else if (durationMs !== undefined) {
      this.host.turnUsage.add(undefined, { calls: 1, ...modelOpt, ...turnOpt, timing });
    }
  }

  private takeToolTitle(toolCallId: string, candidate: string | undefined): string | undefined {
    if (this.toolTitles.has(toolCallId)) return undefined;
    const title = candidate?.split('\n', 1)[0]?.trim();
    if (!title) return undefined;
    this.toolTitles.set(toolCallId, title);
    return title;
  }

  private noteRealToolCall(toolCallId: string): void {
    if (!toolCallId || this.turnToolCallIds.has(toolCallId)) return;
    this.turnToolCallIds.add(toolCallId);
    this.turnTextSinceTool = '';
  }

  private emitToolCard(
    turnId: number,
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown> | undefined,
    extra: { title?: string; status?: ToolCallStatus; content?: ToolCallContent; locations?: readonly string[] },
  ): void {
    if (this.host.batch.batchTaskParents.has(toolCallId)) return;
    this.host.kernel.applyIntent(
      decodeOmpToolCardPayload({
        turnId,
        toolCallId,
        toolName,
        cwd: this.host.getCwd(),
        ...(args !== undefined ? { args } : {}),
        ...(extra.title !== undefined ? { title: extra.title } : {}),
        ...(extra.status !== undefined ? { status: extra.status } : {}),
        ...(extra.content !== undefined ? { content: extra.content } : {}),
        ...(extra.locations !== undefined ? { locations: extra.locations } : {}),
      }),
    );
  }

  private settleEngineRetry(stopReason: string): void {
    if (!this.retryKernel.activeChain) return;
    const turnId = this.activeTurn?.id ?? this.turnId;
    const turnStatus = stopReason === 'cancelled' ? 'cancelled' : stopReason === 'error' ? 'failed' : 'completed';
    this.retryKernel.submit({
      kind: 'retry.control',
      op: 'turn-ended',
      turnId,
      turnStatus,
      exhaustedMessage: L('引擎自动重试未能完成', 'Engine auto-retry did not complete'),
    });
  }

  private detectTurnTextFailure(stopReason: string): TurnFailure | undefined {
    if (stopReason !== 'end_turn' && stopReason !== 'background') return undefined;
    const head = this.turnTextBuffer.trim();
    const generation = GENERATION_FAILED_RE.exec(head);
    if (generation) {
      return { message: L('上游生成失败（模型未产出可用回复）', 'Upstream generation failed'), code: 'omp-generation-failed' };
    }
    if (this.activeTurn?.host) {
      const transcript = detectOmpTextToolTranscriptStall({
        textSinceLastTool: this.turnTextSinceTool,
        realToolCalls: this.turnToolCallIds.size,
        stopReason,
      });
      if (transcript) {
        const claimCount = transcript.claims.commit + transcript.claims.tests + transcript.claims.typecheck;
        if (transcript.reason === 'no-real-tool-calls') {
          log.warn('engine.omp', 'text tool transcript detected in turn text', {
            turnId: this.activeTurn.id,
            blocks: transcript.blocks,
            chars: transcript.chars,
            claims: claimCount,
            realToolCalls: this.turnToolCallIds.size,
          });
          ompAudit('transcript-anomaly', 'text-tool-transcript', {
            blocks: transcript.blocks,
            chars: transcript.chars,
            claims: transcript.claims,
            realToolCalls: this.turnToolCallIds.size,
          });
          return {
            message: claimCount > 0
              ? L(
                  `模型把工具调用写成了文本，且没有真正执行（检测到 ${transcript.blocks} 处伪工具转录；其中 ${claimCount} 处声称测试/提交已完成，未证实）；将自动重试续跑一次。`,
                  `The model wrote tool calls as text without executing them (${transcript.blocks} pseudo tool transcripts; ${claimCount} claimed test/commit completion, unverified); retrying once automatically.`,
                )
              : L(
                  `模型把工具调用写成了文本，且没有真正执行（检测到 ${transcript.blocks} 处伪工具转录）；将自动重试续跑一次。`,
                  `The model wrote tool calls as text without executing them (${transcript.blocks} pseudo tool transcripts); retrying once automatically.`,
                ),
            code: 'omp-text-tool-transcript',
            transient: true,
            retryText: L(TEXT_TOOL_TRANSCRIPT_RETRY_TEXT, TEXT_TOOL_TRANSCRIPT_RETRY_TEXT_EN),
            retryDisplayText: L('自动重试：纠正伪工具转录', 'Auto-retry: correcting pseudo tool transcript'),
            retryMaxAttempts: TEXT_TOOL_TRANSCRIPT_RETRY_MAX_ATTEMPTS,
          };
        }
        log.warn('engine.omp', 'pseudo tool transcript after real tool calls (audit only)', {
          turnId: this.activeTurn.id,
          blocks: transcript.blocks,
          chars: transcript.chars,
          realToolCalls: this.turnToolCallIds.size,
        });
        ompAudit('transcript-anomaly', 'text-tool-transcript-noise', {
          blocks: transcript.blocks,
          chars: transcript.chars,
          claims: transcript.claims,
          realToolCalls: this.turnToolCallIds.size,
        });
      }
    }
    if (endsWithToolCallEcho(this.turnTextTail)) {
      return { message: L('引擎以工具调用回执收尾（疑似畸形调用被当正文）', 'Turn ended on a tool-call echo dump'), code: 'omp-tool-call-echo' };
    }
    return undefined;
  }
}

export { classifyOmpCompactRejection };
