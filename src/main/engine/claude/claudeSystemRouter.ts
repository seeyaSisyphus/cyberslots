/**
 * claudeSystemRouter — Claude Code `system/*` 帧路由与回合/压缩标志态管理：
 *  - `init`（能力位、表面漂移审计、注入回合启动、`/goal` 首回合认领、MCP 健康、斜杠命令过滤）
 *  - `status` / `compact_boundary` / `compact_result`（手输与自动压缩状态卡及超窗回灌）
 *  - `task_started` / `task_progress` / `task_notification`（主会话认领与后台/Workflow 分流）
 *  - `api_retry` / `api_error` / `turn_preempted` / `notification(stop-hook-error)` / `command_lifecycle` / `active_goal`
 */

import type { ErrorRetryRateLimitPolicy } from '@shared/types';
import { truncateOneLine } from '@shared/text';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { parseContextOverflowError } from '../contextOverflowError';
import { BlockedRetryTurnGuard, evaluateBlockedEngineRetry } from '../turnRetry';
import {
  CompactionKernelController,
  RetryKernelController,
  type CanonicalFrameSink,
  type CompactionKernelProfile,
  type RetryKernelProfile,
} from '../ir';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { buildToolContent } from '../toolCard';
import { API_ERROR_NOTICE_THRESHOLD } from './claudeWire';

const DEFAULT_CLAUDE_COMPACTION_PROFILE: CompactionKernelProfile = {
  mode: 'prompt-command',
  autoTriggersSpontaneousTurn: false,
  noopMeansCancel: true,
  requiresProjectionRefreshAfter: false,
  openCardMode: 'snapshot',
  settleCardMode: 'patch',
  reuseCardWithinTurn: true,
};

const DEFAULT_CLAUDE_RETRY_PROFILE: RetryKernelProfile = {
  ownership: 'hybrid',
  maxEngineAttempts: 3,
  supportsCancelRetry: false,
  retryableStopReasons: ['error'],
  emitsRetryFrames: false,
  noticeMode: 'threshold',
  noticeThreshold: API_ERROR_NOTICE_THRESHOLD,
  settleOpenOnTurnEnd: false,
};
import type { ClaudeAgentInit } from './claudeAgentInit';
import type { ClaudeControlPlane } from './claudeControlPlane';
import type { ClaudeGoalRuntime } from './claudeGoalRuntime';
import type { ClaudeMessageRouter } from './claudeMessageRouter';
import type { ClaudeSubagents } from './claudeSubagents';
import type { ClaudeDecodedSystemEvent } from './claudeWireDecoder';
import type { ClaudeWorkflows } from './claudeWorkflows';
const TUI_ONLY_COMMANDS = new Set(['color', 'theme', 'config', 'heapdump', 'team-onboarding']);

export interface ClaudeSystemRouterHost {
  readonly emitFrame: CanonicalFrameSink;
  readonly toolCards: ToolCardController;
  readonly compactionProfile?: CompactionKernelProfile;
  readonly retryProfile?: RetryKernelProfile;
  readonly agentInit: ClaudeAgentInit;
  readonly controlPlane: ClaudeControlPlane;
  readonly goalRuntime: ClaudeGoalRuntime;
  readonly messageRouter: ClaudeMessageRouter;
  readonly subagents: ClaudeSubagents;
  readonly workflows: ClaudeWorkflows;
  captureSession: (rawId: unknown) => boolean | void;
  setEngineCapabilities: (caps: Set<string>) => void;
  clearOwnSessionId: () => void;
  setResolvedModel: (model: string) => void;
  beginInjectedTurn: (userMessageUuids?: readonly string[]) => void;
  getTurnId: () => number;
  isPromptActive: () => boolean;
  isTurnHeld: () => boolean;
  setTurnHeld: (held: boolean) => void;
  recordCompactOverflowTokens: (used: number) => void;
  getRateLimitPolicy?: () => ErrorRetryRateLimitPolicy;
  abortBlockedRetry?: (turnId: number, opts?: { escalate?: boolean }) => Promise<void> | void;
}

export class ClaudeSystemRouter {
  requestInFlight = false;
  preemptedTurn = false;
  compactTurnActive = false;
  private readonly blockedRetries = new BlockedRetryTurnGuard();
  readonly compaction: CompactionKernelController;
  readonly retry: RetryKernelController;

  hasBlockedRetryAbort(turnId: number): boolean {
    return this.blockedRetries.has(turnId);
  }

  consumeBlockedRetryAbort(turnId: number): boolean {
    return this.blockedRetries.consume(turnId);
  }

  constructor(private readonly host: ClaudeSystemRouterHost) {
    this.compaction = new CompactionKernelController(
      host.compactionProfile ?? DEFAULT_CLAUDE_COMPACTION_PROFILE,
      host.emitFrame,
      { cardPrefix: 'compact', autoCardPrefix: 'auto-compact' },
    );
    this.retry = new RetryKernelController(
      host.retryProfile ?? DEFAULT_CLAUDE_RETRY_PROFILE,
      host.emitFrame,
    );
  }

  get consecutiveApiErrors(): number {
    return this.retry.currentState.consecutiveFailures;
  }

  get apiRetryNoticeSent(): boolean {
    return this.retry.currentState.thresholdNoticed;
  }

  get compactPromptActive(): boolean {
    return this.compaction.isManualPromptActive;
  }

  set compactPromptActive(active: boolean) {
    if (active) {
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'requested',
        turnId: this.host.getTurnId(),
      });
    } else {
      this.compaction.submit({
        kind: 'compaction.control',
        op: 'turn-ended',
        turnId: this.host.getTurnId(),
        turnStatus: 'canceled',
      });
    }
  }

  get compactStatusSeen(): boolean {
    return this.compaction.currentState.manualStatusSeen;
  }

  get compactCardSettled(): boolean {
    return !this.compaction.activeCard;
  }

  startManualCompactPrompt(active: boolean, turnId: number): void {
    if (active) {
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'requested',
        turnId,
      });
    } else {
      this.compaction.submit({
        kind: 'compaction.control',
        op: 'turn-ended',
        turnId,
        turnStatus: 'canceled',
      });
    }
  }

  finishManualCompactTurn(stopReason: string, turnId: number): void {
    const turnStatus: 'failed' | 'interrupted' | 'completed' =
      stopReason === 'error' ? 'failed' : stopReason === 'interrupted' ? 'interrupted' : 'completed';
    this.compaction.submit({
      kind: 'compaction.control',
      op: 'turn-ended',
      turnId,
      turnStatus,
    });
  }

  resetOnTurnStart(): void {
    this.retry.submit({ kind: 'retry.control', op: 'turn-started' });
    this.preemptedTurn = false;
    this.requestInFlight = false;
  }

  resetOnInjectedTurnStart(): void {
    this.retry.submit({ kind: 'retry.control', op: 'turn-started' });
    this.preemptedTurn = false;
  }

  resetOnProgressFrame(): void {
    this.requestInFlight = false;
    this.retry.submit({ kind: 'retry.control', op: 'progress' });
  }

  resetOnConversationReset(): void {
    this.compaction.submit({
      kind: 'compaction.control',
      op: 'conversation-reset',
      turnId: this.host.getTurnId(),
      clearFailedAutoTurns: true,
    });
    this.retry.submit({ kind: 'retry.control', op: 'reset' });
    this.blockedRetries.clear();
    this.requestInFlight = false;
    this.preemptedTurn = false;
  }

  dispose(): void {
    this.requestInFlight = false;
  }

  handleSystem(ev: ClaudeDecodedSystemEvent, sessionId?: string): void {
    if (this.host.captureSession(sessionId) === false) return;
    switch (ev.subtype) {
      case 'command_lifecycle':
        if (this.host.goalRuntime.handleInternalCommandLifecycle(ev.payload)) return;
        this.host.controlPlane.handleCommandLifecycle(ev.payload);
        return;
      case 'active_goal':
        this.host.goalRuntime.handleActiveGoal(ev.payload);
        return;
      case 'api_retry':
      case 'api_error':
        this.handleApiRetryFrame(ev);
        return;
      case 'turn_preempted':
        this.preemptedTurn = true;
        log.info('engine.claude', 'turn preempted by rapid follow-up', {
          turnId: this.host.getTurnId(),
          reason: ev.reason,
          preemptedBy: ev.preemptedBy,
          preemptedCount: ev.preemptedCount,
        });
        return;
      case 'init':
        this.handleInitFrame(ev);
        return;
      case 'status':
        if (ev.status === 'requesting') this.requestInFlight = true;
        if (!this.compactPromptActive && ev.compactResult === 'failed') {
          this.handleAutoCompactFailed(ev.compactError ?? '');
          return;
        }
        if (this.compactPromptActive) {
          this.handleManualCompactStatus(ev);
        }
        return;
      case 'compact_boundary':
      case 'compact_result':
        this.handleCompactBoundary(ev.preTokens, ev.postTokens, !this.compactPromptActive);
        return;
      case 'task_started':
        this.handleTaskStarted(ev);
        return;
      case 'task_progress':
        this.host.workflows.handleWorkflowTaskProgress(ev);
        return;
      case 'task_notification':
        if (this.host.workflows.isWorkflowTask(ev)) {
          this.host.workflows.handleWorkflowTaskNotification(ev);
          return;
        }
        this.host.subagents.handleTaskNotification(ev);
        return;
      case 'notification':
        if (ev.key === 'stop-hook-error' && this.host.goalRuntime.goal?.status === 'active') {
          if (!this.host.goalRuntime.recordStopHookFailure()) return;
          log.warn('engine.claude', 'stop hook error while goal active — continuation may not work');
          this.host.emitFrame({
            kind: 'system.notice',
            turnId: -1,
            text: L(
              '⚠ 引擎 Stop hook 报错，目标的自动续跑可能失效（常见于评估小模型不被当前代理支持）。',
              '⚠ Engine Stop hook error — automatic goal continuation may not work (often the evaluator model is unsupported by the proxy).',
            ),
          });
        }
        return;
      case 'other':
        return;
    }
  }

  private handleApiRetryFrame(
    ev: Extract<ClaudeDecodedSystemEvent, { subtype: 'api_retry' | 'api_error' }>,
  ): void {
    const turnId = this.host.getTurnId();
    const policy = this.host.getRateLimitPolicy?.() ?? 'delay';
    const decision = evaluateBlockedEngineRetry({
      message: ev.errorText,
      status: ev.errorStatus,
      rateLimitPolicy: policy,
    });
    if (decision.blocked) {
      this.blockedRetries.intercept(turnId, {
        attempt: ev.attempt,
        emitError: () => {
          this.host.emitFrame({
            kind: 'error',
            turnId,
            source: 'provider',
            message: ev.errorText,
            ...(decision.status !== undefined ? { status: decision.status } : {}),
            transient: false,
          });
          log.warn('engine.claude', 'blocked retry frame by quota/rateLimit policy', {
            subtype: ev.subtype,
            hardQuota: decision.hardQuota,
            rateLimitPolicy: policy,
            errorStatus: ev.errorStatus,
            error: ev.errorText.slice(0, 200),
          });
        },
        runCancel: this.host.abortBlockedRetry
          ? (_attempt, meta) => this.host.abortBlockedRetry?.(turnId, meta)
          : undefined,
        onCancelError: (err, attempt) => {
          log.warn('engine.claude', 'abortBlockedRetry failed', { turnId, attempt, error: String(err) });
        },
      });
      return;
    }
    const retryMessage =
      ev.errorStatus === 429 && decision.status === undefined
        ? `HTTP 429 ${ev.errorText}`
        : ev.errorText;
    const attempt = ev.attempt;
    const res = this.retry.submit({
      kind: 'retry.signal',
      phase: 'scheduled',
      turnId,
      ...(attempt !== undefined ? { attempt } : {}),
      ...(ev.maxRetries !== undefined ? { maxAttempts: ev.maxRetries } : {}),
      ...(ev.retryDelayMs !== undefined ? { delayMs: ev.retryDelayMs } : {}),
      message: retryMessage,
      source: 'provider',
    });
    log.warn('engine.claude', 'api retry frame', {
      subtype: ev.subtype,
      count: res.state.consecutiveFailures,
      attempt,
      maxRetries: ev.maxRetries,
      retryDelayMs: ev.retryDelayMs,
      errorStatus: ev.errorStatus,
      error: ev.errorText.slice(0, 200),
    });
  }

  private handleInitFrame(ev: Extract<ClaudeDecodedSystemEvent, { subtype: 'init' }>): void {
    this.host.setEngineCapabilities(new Set(ev.capabilities));
    this.host.agentInit.auditInitSurface(ev);
    if (
      !this.host.isPromptActive() &&
      !this.host.goalRuntime.internalCommandDone &&
      !this.host.goalRuntime.injectedTurnActive &&
      (this.host.getTurnId() > 0 || this.host.goalRuntime.goalCommandPending)
    ) {
      this.host.goalRuntime.settleGoalCommand(true);
      if (this.host.goalRuntime.goal && this.host.subagents.bg.pending === 0) {
        this.host.goalRuntime.handleGoalContinuationInit();
      }
      this.host.beginInjectedTurn(ev.userMessageUuids);
    } else if (this.host.isTurnHeld()) {
      this.host.subagents.settleBackgroundOnContinuation();
    }
    this.host.clearOwnSessionId();
    if (ev.model) this.host.setResolvedModel(ev.model);
    this.host.agentInit.reportMcpStatus(ev.mcpFailedServers, ev.mcpInvalidErrors);
    const cmds = [...ev.slashCommands, ...ev.skills].filter(
      (n) => !TUI_ONLY_COMMANDS.has(n) && !n.startsWith('__'),
    );
    const unique = [...new Set(cmds)];
    if (unique.length) {
      this.host.emitFrame({
        kind: 'commands.update',
        commands: unique.map((name) => ({ name })),
      });
    }
  }

  private handleAutoCompactFailed(errText: string): void {
    const turnId = this.host.getTurnId();
    const res = this.compaction.submit({
      kind: 'compaction.signal',
      phase: 'failed',
      isAuto: true,
      turnId,
      title: L('自动压缩失败', 'Auto-compaction failed'),
      reason: errText,
    });
    if (res.dedupSkipped) return;
    const overflow = parseContextOverflowError(errText);
    if (overflow?.used !== undefined) this.host.recordCompactOverflowTokens(overflow.used);
    log.warn('engine.claude', 'auto compact failed — card settled as failed', {
      turnId,
      used: overflow?.used,
      max: overflow?.max,
      error: errText.slice(0, 160),
    });
  }

  private handleManualCompactStatus(ev: Extract<ClaudeDecodedSystemEvent, { subtype: 'status' }>): void {
    const turnId = this.host.getTurnId();
    if (ev.status === 'compacting' && !this.compaction.currentState.manualStatusSeen) {
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'started',
        isAuto: false,
        turnId,
      });
    } else if (ev.compactResult === 'failed') {
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'failed',
        isAuto: false,
        turnId,
        title: L('上下文压缩失败', 'Context compaction failed'),
        reason: ev.compactError,
      });
      const errText = ev.compactError ?? '';
      const overflow = parseContextOverflowError(errText);
      if (overflow?.used !== undefined) this.host.recordCompactOverflowTokens(overflow.used);
      log.warn('engine.claude', 'manual /compact failed — card settled as failed, true usage fed back', {
        turnId,
        used: overflow?.used,
        max: overflow?.max,
        error: errText.slice(0, 160),
      });
    }
  }

  private handleCompactBoundary(pre: number | undefined, post: number | undefined, auto: boolean): void {
    const contextMax = this.host.goalRuntime.lastContextSize || undefined;
    this.compaction.submit({
      kind: 'compaction.signal',
      phase: 'completed',
      isAuto: auto,
      turnId: this.host.getTurnId(),
      ...(pre !== undefined ? { tokensBefore: pre } : {}),
      ...(post !== undefined ? { tokensAfter: post } : {}),
      ...(contextMax !== undefined ? { contextMax } : {}),
    });
    this.host.goalRuntime.applyCompactTokens(post);
  }

  private handleTaskStarted(ev: Extract<ClaudeDecodedSystemEvent, { subtype: 'task_started' }>): void {
    const toolUseId = ev.toolUseId;
    const taskId = ev.taskId;
    if (ev.parentTaskId || (toolUseId && this.host.messageRouter.subagentToolUseIds.has(toolUseId))) return;
    const workflowName = ev.workflowName;
    if ((workflowName != null && workflowName !== '') || ev.taskType === 'local_workflow') {
      this.host.workflows.handleWorkflowTaskStarted(ev);
      return;
    }
    const monitorTaskType = ev.taskType ?? '';
    const isMonitorTask =
      (toolUseId != null && this.host.workflows.monitorCards.has(toolUseId)) ||
      /(^|_)monitor/i.test(monitorTaskType) ||
      ev.shellKind === 'monitor';
    if (isMonitorTask) {
      if (toolUseId && taskId) {
        this.host.workflows.monitorTaskIdToToolUse.set(taskId, toolUseId);
        const entry = this.host.workflows.monitorCards.get(toolUseId);
        if (entry) entry.taskId = taskId;
      }
      return;
    }
    const isForeground = ev.isBackgrounded === false;
    if (toolUseId && !isForeground) this.host.subagents.asyncTaskIds.add(toolUseId);
    if (toolUseId && taskId) this.host.subagents.taskIdToToolUse.set(taskId, toolUseId);
    if (toolUseId && ev.isBackgrounded === true) {
      this.host.subagents.bgTaskToolUses.add(toolUseId);
      this.host.subagents.recordBgToolTurn(toolUseId);
    }
    if (
      toolUseId &&
      ev.isBackgrounded === true &&
      ev.taskType === 'local_bash' &&
      !this.host.subagents.bgSniffedToolUses.has(toolUseId)
    ) {
      const description = ev.description;
      this.host.toolCards.emitOpen({
        turnId: this.host.subagents.ownerTurnOf(toolUseId),
        toolCallId: toolUseId,
        mode: 'patch',
        ...(description && !this.host.messageRouter.emittedToolIds.has(toolUseId)
          ? { title: truncateOneLine(description, 60) }
          : {}),
        content: buildToolContent({ background: true }),
      });
    }
  }
}
