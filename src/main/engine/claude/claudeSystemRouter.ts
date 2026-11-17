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
import { classifyInboundFrame, reportProtocolIssues, type CanonicalFrameSink } from '../ir';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { buildToolContent } from '../toolCard';
import type { ClaudeAgentInit } from './claudeAgentInit';
import type { ClaudeControlPlane } from './claudeControlPlane';
import type { ClaudeGoalRuntime } from './claudeGoalRuntime';
import type { ClaudeMessageRouter } from './claudeMessageRouter';
import type { ClaudeSubagents } from './claudeSubagents';
import { API_ERROR_NOTICE_THRESHOLD, num, readCompactTokens, str } from './claudeWire';
import type { ClaudeWorkflows } from './claudeWorkflows';
import { CLAUDE_SYSTEM_SUBTYPE_CATALOG } from './dialect';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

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

  handleSystem(ev: Record<string, unknown>): void {
    const subtype = String(ev.subtype ?? '');
    this.host.captureSession(ev.session_id);
    if (subtype) {
      const subClass = classifyInboundFrame(CLAUDE_SYSTEM_SUBTYPE_CATALOG, subtype, ev);
      if (subClass.result.issues.length > 0) {
        reportProtocolIssues(subClass.result.issues);
      }
    }
    if (subtype === 'command_lifecycle') {
      this.host.controlPlane.handleCommandLifecycle(ev);
      return;
    }
    if (subtype === 'active_goal') {
      this.host.goalRuntime.handleActiveGoal(ev);
      return;
    }
    if (subtype === 'api_retry' || subtype === 'api_error') {
      this.handleApiRetryFrame(subtype, ev);
      return;
    }
    if (subtype === 'turn_preempted') {
      this.preemptedTurn = true;
      log.info('engine.claude', 'turn preempted by rapid follow-up', {
        turnId: this.host.getTurnId(),
        reason: String(ev.reason ?? ''),
        preemptedBy: String(ev.preempted_by_uuid ?? ''),
        preemptedCount: Array.isArray(ev.preempted_message_uuids) ? ev.preempted_message_uuids.length : 0,
      });
      return;
    }
    if (subtype === 'status' && ev.status === 'requesting') this.requestInFlight = true;
    if (subtype === 'init') {
      this.handleInitFrame(ev);
    }
    if (!this.compactPromptActive && subtype === 'status' && ev.compact_result === 'failed') {
      this.handleAutoCompactFailed(ev);
      return;
    }
    if (subtype === 'status' && this.compactPromptActive) {
      this.handleManualCompactStatus(ev);
      return;
    }
    if ((subtype === 'compact_boundary' || subtype === 'compact_result') && this.compactPromptActive) {
      this.handleCompactBoundary(ev, false);
      this.compactCardSettled = true;
      return;
    }
    if (!this.compactPromptActive && (subtype === 'compact_boundary' || subtype === 'compact_result')) {
      this.handleCompactBoundary(ev, true);
      return;
    }
    if (subtype === 'task_started') {
      this.handleTaskStarted(ev);
      return;
    }
    if (subtype === 'task_progress') {
      this.host.workflows.handleWorkflowTaskProgress(ev);
      return;
    }
    if (subtype === 'task_notification') {
      if (this.host.workflows.isWorkflowTask(ev)) {
        this.host.workflows.handleWorkflowTaskNotification(ev);
        return;
      }
      this.host.subagents.handleTaskNotification(ev);
      return;
    }
    if (subtype === 'notification') {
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
    }
  }

  private handleApiRetryFrame(subtype: string, ev: Record<string, unknown>): void {
    const attempt = num(ev.attempt);
    this.consecutiveApiErrors =
      attempt !== undefined && attempt > 0
        ? Math.max(this.consecutiveApiErrors + 1, attempt)
        : this.consecutiveApiErrors + 1;
    const rawErr = ev.error;
    const errRec = asRecord(rawErr);
    const errText =
      typeof rawErr === 'string'
        ? rawErr
        : errRec
          ? String(errRec.message ?? JSON.stringify(rawErr))
          : String(ev.message ?? '');
    log.warn('engine.claude', 'api retry frame', {
      subtype,
      count: this.consecutiveApiErrors,
      attempt,
      maxRetries: num(ev.max_retries),
      retryDelayMs: num(ev.retry_delay_ms),
      errorStatus: num(ev.error_status),
      error: errText.slice(0, 200),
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

  private handleInitFrame(ev: Record<string, unknown>): void {
    const rawCaps = Array.isArray(ev.capabilities) ? ev.capabilities : [];
    this.host.setEngineCapabilities(new Set(rawCaps.map((c) => String(c)).filter((c) => c.length > 0)));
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
    const resolved = str(ev.model);
    if (resolved) this.host.setResolvedModel(resolved);
    this.host.agentInit.reportMcpStatus(ev.mcp_servers, ev.mcp_server_errors);
    const slashRaw = Array.isArray(ev.slash_commands) ? ev.slash_commands : [];
    const skillsRaw = Array.isArray(ev.skills) ? ev.skills : [];
    const cmds = [...slashRaw, ...skillsRaw]
      .map((c) => String(c))
      .filter((n) => !TUI_ONLY_COMMANDS.has(n) && !n.startsWith('__'));
    const unique = [...new Set(cmds)];
    if (unique.length) {
      this.host.ingest({
        kind: 'commands.update',
        commands: unique.map((name) => ({ name })),
      });
    }
  }

  private handleAutoCompactFailed(ev: Record<string, unknown>): void {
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
    const errText = String(ev.compact_error ?? '');
    const overflow = parseContextOverflowError(errText);
    if (overflow?.used !== undefined) this.host.recordCompactOverflowTokens(overflow.used);
    log.warn('engine.claude', 'auto compact failed — card settled as failed', {
      turnId,
      used: overflow?.used,
      max: overflow?.max,
      error: errText.slice(0, 160),
    });
  }

  private handleManualCompactStatus(ev: Record<string, unknown>): void {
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
    } else if (ev.compact_result === 'failed') {
      this.compactCardSettled = true;
      this.host.toolCards.emitSingle({
        turnId,
        toolCallId: this.host.goalRuntime.compactCardIdFor(),
        mode: 'patch',
        title: L('上下文压缩失败', 'Context compaction failed'),
        toolKind: 'compact',
        status: 'failed',
      });
      const errText = String(ev.compact_error ?? '');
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

  private handleCompactBoundary(ev: Record<string, unknown>, auto: boolean): void {
    const { pre, post } = readCompactTokens(ev);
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

  private handleTaskStarted(ev: Record<string, unknown>): void {
    const toolUseId = str(ev.tool_use_id);
    const taskId = str(ev.task_id);
    if (str(ev.parent_task_id) || (toolUseId && this.host.messageRouter.subagentToolUseIds.has(toolUseId))) return;
    const workflowName = str(ev.workflow_name);
    if ((workflowName != null && workflowName !== '') || str(ev.task_type) === 'local_workflow') {
      this.host.workflows.handleWorkflowTaskStarted(ev);
      return;
    }
    const monitorTaskType = str(ev.task_type) ?? '';
    const isMonitorTask =
      (toolUseId != null && this.host.workflows.monitorCards.has(toolUseId)) ||
      /(^|_)monitor/i.test(monitorTaskType) ||
      str(ev.shell_kind) === 'monitor';
    if (isMonitorTask) {
      if (toolUseId && taskId) {
        this.host.workflows.monitorTaskIdToToolUse.set(taskId, toolUseId);
        const entry = this.host.workflows.monitorCards.get(toolUseId);
        if (entry) entry.taskId = taskId;
      }
      return;
    }
    const isForeground = ev.is_backgrounded === false;
    if (toolUseId && !isForeground) this.host.subagents.asyncTaskIds.add(toolUseId);
    if (toolUseId && taskId) this.host.subagents.taskIdToToolUse.set(taskId, toolUseId);
    if (toolUseId && ev.is_backgrounded === true) this.host.subagents.bgTaskToolUses.add(toolUseId);
    if (
      toolUseId &&
      ev.is_backgrounded === true &&
      str(ev.task_type) === 'local_bash' &&
      !this.host.subagents.bgSniffedToolUses.has(toolUseId)
    ) {
      const description = str(ev.description);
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
