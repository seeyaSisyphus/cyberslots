/**
 * claudeSystemRouter — Claude Code `system/*` 帧路由与回合/压缩标志态管理：
 *  - `init`（能力位、表面漂移审计、注入回合启动、`/goal` 首回合认领、MCP 健康、斜杠命令过滤）
 *  - `status` / `compact_boundary` / `compact_result`（手输与自动压缩状态卡及超窗回灌）
 *  - `task_started` / `task_progress` / `task_notification`（主会话认领与后台/Workflow 分流）
 *  - `api_retry` / `api_error` / `turn_preempted` / `notification(stop-hook-error)` / `command_lifecycle` / `active_goal`
 */

import { truncateOneLine } from '@shared/text';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { formatCompactionTitle } from '../compactionFormat';
import { parseContextOverflowError } from '../contextOverflowError';
import type { CanonicalFrameSink } from '../ir';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { buildToolContent } from '../toolCard';
import type { ClaudeAgentInit } from './claudeAgentInit';
import type { ClaudeControlPlane } from './claudeControlPlane';
import type { ClaudeGoalRuntime } from './claudeGoalRuntime';
import type { ClaudeMessageRouter } from './claudeMessageRouter';
import type { ClaudeSubagents } from './claudeSubagents';
import { API_ERROR_NOTICE_THRESHOLD } from './claudeWire';
import type { ClaudeDecodedSystemEvent } from './claudeWireDecoder';
import type { ClaudeWorkflows } from './claudeWorkflows';
const TUI_ONLY_COMMANDS = new Set(['color', 'theme', 'config', 'heapdump', 'team-onboarding']);

export interface ClaudeSystemRouterHost {
  readonly ingest: CanonicalFrameSink;
  readonly toolCards: ToolCardController;
  readonly agentInit: ClaudeAgentInit;
  readonly controlPlane: ClaudeControlPlane;
  readonly goalRuntime: ClaudeGoalRuntime;
  readonly messageRouter: ClaudeMessageRouter;
  readonly subagents: ClaudeSubagents;
  readonly workflows: ClaudeWorkflows;
  captureSession: (rawId: unknown) => void;
  setEngineCapabilities: (caps: Set<string>) => void;
  clearOwnSessionId: () => void;
  setResolvedModel: (model: string) => void;
  beginInjectedTurn: () => void;
  getTurnId: () => number;
  isPromptActive: () => boolean;
  isTurnHeld: () => boolean;
  setTurnHeld: (held: boolean) => void;
  recordCompactOverflowTokens: (used: number) => void;
}

export class ClaudeSystemRouter {
  requestInFlight = false;
  consecutiveApiErrors = 0;
  autoCompactFailureTurnId: number | undefined;
  apiRetryNoticeSent = false;
  preemptedTurn = false;
  compactTurnActive = false;
  compactPromptActive = false;
  compactStatusSeen = false;
  compactCardSettled = true;

  constructor(private readonly host: ClaudeSystemRouterHost) {}

  resetOnTurnStart(): void {
    this.apiRetryNoticeSent = false;
    this.consecutiveApiErrors = 0;
    this.preemptedTurn = false;
    this.requestInFlight = false;
  }

  resetOnInjectedTurnStart(): void {
    this.apiRetryNoticeSent = false;
    this.consecutiveApiErrors = 0;
    this.preemptedTurn = false;
  }

  resetOnProgressFrame(): void {
    this.requestInFlight = false;
    this.consecutiveApiErrors = 0;
  }

  resetOnConversationReset(): void {
    if (this.compactStatusSeen && !this.compactCardSettled) {
      this.host.toolCards.emitSingle({
        turnId: this.host.getTurnId(),
        toolCallId: this.host.goalRuntime.compactCardIdFor(),
        mode: 'patch',
        title: L('压缩已中止', 'Compaction cancelled'),
        toolKind: 'compact',
        status: 'canceled',
      });
    }
    this.requestInFlight = false;
    this.consecutiveApiErrors = 0;
    this.apiRetryNoticeSent = false;
    this.preemptedTurn = false;
    this.compactPromptActive = false;
    this.compactStatusSeen = false;
    this.compactCardSettled = true;
  }

  dispose(): void {
    this.requestInFlight = false;
  }

  handleSystem(ev: ClaudeDecodedSystemEvent, sessionId?: string): void {
    this.host.captureSession(sessionId);
    switch (ev.subtype) {
      case 'command_lifecycle':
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
        if (this.compactPromptActive) {
          this.handleCompactBoundary(ev.preTokens, ev.postTokens, false);
          this.compactCardSettled = true;
        } else {
          this.handleCompactBoundary(ev.preTokens, ev.postTokens, true);
        }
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
          this.host.ingest({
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
    const attempt = ev.attempt;
    this.consecutiveApiErrors =
      attempt !== undefined && attempt > 0
        ? Math.max(this.consecutiveApiErrors + 1, attempt)
        : this.consecutiveApiErrors + 1;
    log.warn('engine.claude', 'api retry frame', {
      subtype: ev.subtype,
      count: this.consecutiveApiErrors,
      attempt,
      maxRetries: ev.maxRetries,
      retryDelayMs: ev.retryDelayMs,
      errorStatus: ev.errorStatus,
      error: ev.errorText.slice(0, 200),
    });
    if (!this.apiRetryNoticeSent && this.consecutiveApiErrors >= API_ERROR_NOTICE_THRESHOLD) {
      this.apiRetryNoticeSent = true;
      this.host.ingest({
        kind: 'system.notice',
        turnId: this.host.getTurnId(),
        text: L('引擎连续请求失败，正在自动重试…', 'The engine is retrying after repeated request failures…'),
      });
    }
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
      this.host.beginInjectedTurn();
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
      this.host.ingest({
        kind: 'commands.update',
        commands: unique.map((name) => ({ name })),
      });
    }
  }

  private handleAutoCompactFailed(errText: string): void {
    const turnId = this.host.getTurnId();
    if (this.autoCompactFailureTurnId === turnId) return;
    this.autoCompactFailureTurnId = turnId;
    this.host.toolCards.emitSingle({
      turnId,
      toolCallId: this.host.goalRuntime.autoCompactCardIdFor(),
      mode: 'patch',
      title: L('自动压缩失败', 'Auto-compaction failed'),
      toolKind: 'compact',
      status: 'failed',
    });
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
    if (ev.status === 'compacting' && !this.compactStatusSeen) {
      this.compactStatusSeen = true;
      this.compactCardSettled = false;
      this.host.toolCards.emitOpen({
        turnId,
        toolCallId: this.host.goalRuntime.compactCardIdFor(),
        mode: 'snapshot',
        title: L('正在压缩上下文…', 'Compacting context…'),
        toolKind: 'compact',
        status: 'in_progress',
      });
    } else if (ev.compactResult === 'failed') {
      this.compactCardSettled = true;
      this.host.toolCards.emitSingle({
        turnId,
        toolCallId: this.host.goalRuntime.compactCardIdFor(),
        mode: 'patch',
        title: L('上下文压缩失败', 'Context compaction failed'),
        toolKind: 'compact',
        status: 'failed',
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
    let title = auto
      ? L('已自动压缩上下文', 'Context auto-compacted')
      : L('已压缩上下文', 'Context compacted');
    if (pre != null && post != null) {
      const t = formatCompactionTitle(pre, post, this.host.goalRuntime.lastContextSize || undefined, auto);
      title = L(t.zh, t.en);
    }
    this.host.toolCards.emitSingle({
      turnId: this.host.getTurnId(),
      toolCallId: auto ? this.host.goalRuntime.autoCompactCardIdFor() : this.host.goalRuntime.compactCardIdFor(),
      mode: 'patch',
      title,
      toolKind: 'compact',
      status: 'completed',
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
    if (toolUseId && ev.isBackgrounded === true) this.host.subagents.bgTaskToolUses.add(toolUseId);
    if (
      toolUseId &&
      ev.isBackgrounded === true &&
      ev.taskType === 'local_bash' &&
      !this.host.subagents.bgSniffedToolUses.has(toolUseId)
    ) {
      const description = ev.description;
      this.host.toolCards.emitOpen({
        turnId: this.host.getTurnId(),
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
