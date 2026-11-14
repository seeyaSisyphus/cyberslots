/**
 * claudeMessageRouter — Claude Code 流式与消息帧路由：
 *  - `stream_event`（单次上下文占用、主/子代理 text/thinking 增量）
 *  - `assistant` / `user` 消息块（`tool_use` / `tool_result` / 子代理转发文本与思考、在途 `turnUsage` 去重入账）
 *  - `tool_progress`（耗时与子代理重试微标）与 `tool_use_summary`（折叠组摘要）
 *  - Claude 2.1.x `Task*` 工具清单聚合 → `plan.update`
 */

import type { PlanEntry, ToolCallContent } from '@shared/types';
import { shellCommandTitle } from '@shared/shellCommand';
import type { captureTaskPrompt as CaptureTaskPromptFn } from '@shared/subagentTranscript';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { EngineEventSink } from '../EngineAdapter';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { buildToolCard, buildToolContent } from '../toolCard';
import { bucketsToBreakdown } from '../turnUsage';
import { isWorkflowToolName } from '../workflowView';
import type { ClaudeAgentInit } from './claudeAgentInit';
import type { ClaudeSubagents } from './claudeSubagents';
import {
  backgroundTaskTitle,
  boundedSetAdd,
  extractAgentOutputMeta,
  isSubagentTool,
  mapToolKind,
  MAX_EMITTED_TOOL_IDS,
  MAX_SUBAGENT_TOOL_IDS,
  MAX_TOOL_SUMMARIES,
  normalizeTodoStatus,
  num,
  str,
  toolInputContent,
  toolSubject,
  toSubagentMeta,
} from './claudeWire';
import type { ClaudeWorkflows } from './claudeWorkflows';
import { extractResultText } from './resultText';
import { callMatchKey } from './resultUsage';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

export interface ClaudeMessageRouterHost {
  readonly emit: EngineEventSink;
  readonly toolCards: ToolCardController;
  readonly subagents: ClaudeSubagents;
  readonly workflows: ClaudeWorkflows;
  readonly agentInit: ClaudeAgentInit;
  getCwd: () => string;
  getTurnId: () => number;
  isInternalCommandDone: () => boolean;
  updateLastApiInputTokens: (tokens: number) => void;
  emitPlanUpdate: (turnId: number, entries: PlanEntry[]) => void;
  captureTaskPrompt?: typeof CaptureTaskPromptFn;
}

export class ClaudeMessageRouter {
  readonly apiCallIdsByModel = new Map<string, Set<string>>();
  readonly inFlightFrameIds = new Set<string>();
  readonly toolCallSeen = new Set<string>();
  readonly emittedToolIds = new Set<string>();
  readonly subagentToolUseIds = new Set<string>();
  readonly toolProgressSeen = new Map<string, number>();
  readonly retryToolUses = new Set<string>();
  readonly toolSummarySeen = new Set<string>();
  readonly taskEntries = new Map<string, PlanEntry>();
  readonly pendingTaskCreates = new Map<string, { subject: string; description?: string }>();
  readonly taskToolCalls = new Set<string>();
  turnOutputChars = 0;

  constructor(private readonly host: ClaudeMessageRouterHost) {}

  resetOnSpawn(): void {
    this.emittedToolIds.clear();
    this.subagentToolUseIds.clear();
    this.toolProgressSeen.clear();
    this.toolSummarySeen.clear();
    this.retryToolUses.clear();
  }

  resetOnTurnStart(): void {
    this.turnOutputChars = 0;
    this.toolCallSeen.clear();
    this.host.toolCards.clear();
    this.retryToolUses.clear();
  }

  resetOnTurnFinish(): void {
    this.apiCallIdsByModel.clear();
    this.inFlightFrameIds.clear();
    this.toolProgressSeen.clear();
  }

  /** `conversation_reset` 时清掉工具与任务台账；返回 reset 前是否有非空任务清单。 */
  resetOnConversationReset(clearInFlightUsage: boolean): boolean {
    if (clearInFlightUsage) {
      this.apiCallIdsByModel.clear();
      this.inFlightFrameIds.clear();
    }
    this.toolCallSeen.clear();
    this.host.toolCards.clear();
    this.emittedToolIds.clear();
    this.subagentToolUseIds.clear();
    this.toolProgressSeen.clear();
    this.toolSummarySeen.clear();
    this.retryToolUses.clear();
    const hadPlan = this.taskEntries.size > 0;
    this.taskEntries.clear();
    this.pendingTaskCreates.clear();
    this.taskToolCalls.clear();
    return hadPlan;
  }

  dispose(): void {
    this.toolCallSeen.clear();
    this.emittedToolIds.clear();
    this.subagentToolUseIds.clear();
    this.toolProgressSeen.clear();
    this.toolSummarySeen.clear();
    this.retryToolUses.clear();
    this.host.toolCards.clear();
    this.apiCallIdsByModel.clear();
    this.inFlightFrameIds.clear();
  }

  hasTurnActivity(): boolean {
    return this.turnOutputChars > 0 || this.toolCallSeen.size > 0 || this.apiCallIdsByModel.size > 0;
  }

  // ------------------------------------------------ tool_progress & summary

  handleToolProgress(ev: Record<string, unknown>): void {
    const toolUseId = str(ev.tool_use_id);
    const parentId = str(ev.parent_tool_use_id);
    const retryRaw = asRecord(ev.subagent_retry);
    const retry = retryRaw
      ? {
          attempt: num(retryRaw.attempt) ?? 0,
          maxRetries: num(retryRaw.max_retries) ?? 0,
          ...(num(retryRaw.retry_delay_ms) !== undefined ? { delayMs: num(retryRaw.retry_delay_ms) } : {}),
        }
      : undefined;

    if (parentId) {
      if (retry) {
        if (this.host.subagents.subagentCards.has(parentId)) this.emitToolRetry(parentId, retry);
      } else {
        this.clearToolRetry(parentId);
      }
      return;
    }
    if (!toolUseId) return;
    if (!this.toolCallSeen.has(toolUseId) && !this.host.subagents.bgTaskToolUses.has(toolUseId)) {
      if (retry) {
        if (this.host.subagents.subagentCards.has(toolUseId)) this.emitToolRetry(toolUseId, retry);
      } else if (this.host.subagents.subagentCards.has(toolUseId)) {
        this.clearToolRetry(toolUseId);
      }
      return;
    }

    const seconds = num(ev.elapsed_time_seconds);
    const elapsedSec =
      seconds != null && Number.isFinite(seconds) && seconds >= 0 && seconds <= 86_400
        ? Math.floor(seconds)
        : undefined;
    const prev = this.toolProgressSeen.get(toolUseId);
    const elapsedChanged = elapsedSec !== undefined && elapsedSec !== prev;
    if (elapsedChanged) this.toolProgressSeen.set(toolUseId, elapsedSec);
    const clearedRetry = retry ? false : this.retryToolUses.delete(toolUseId);
    if (retry) this.retryToolUses.add(toolUseId);
    if (!elapsedChanged && !retry && !clearedRetry) return;
    const isBg =
      this.host.subagents.bgTaskToolUses.has(toolUseId) || this.host.subagents.bgSniffedToolUses.has(toolUseId);
    const card = buildToolCard({
      turnId: this.host.getTurnId(),
      toolCallId: toolUseId,
      content: {
        ...(elapsedChanged ? { elapsedMs: elapsedSec * 1000 } : {}),
        ...(retry ? { retry } : {}),
        ...(clearedRetry ? { retry: undefined } : {}),
        ...(isBg ? { background: true } : {}),
      },
    });
    if (card) this.host.emit(card);
  }

  private emitToolRetry(toolCallId: string, retry: NonNullable<ToolCallContent['retry']>): void {
    this.retryToolUses.add(toolCallId);
    const isBg =
      this.host.subagents.bgTaskToolUses.has(toolCallId) || this.host.subagents.bgSniffedToolUses.has(toolCallId);
    const card = buildToolCard({
      turnId: this.host.getTurnId(),
      toolCallId,
      content: buildToolContent({ retry, ...(isBg ? { background: true } : {}) }),
    });
    if (card) this.host.emit(card);
  }

  private clearToolRetry(toolCallId: string): void {
    if (!this.retryToolUses.delete(toolCallId)) return;
    const isBg =
      this.host.subagents.bgTaskToolUses.has(toolCallId) || this.host.subagents.bgSniffedToolUses.has(toolCallId);
    const card = buildToolCard({
      turnId: this.host.getTurnId(),
      toolCallId,
      content: { retry: undefined, ...(isBg ? { background: true } : {}) },
    });
    if (card) this.host.emit(card);
  }

  handleToolUseSummary(ev: Record<string, unknown>): void {
    const summary = str(ev.summary)?.trim();
    if (!summary) return;
    const rawIds = ev.preceding_tool_use_ids;
    const ids = Array.isArray(rawIds) ? rawIds.map((v) => String(v)) : [];
    let target: string | undefined;
    for (let i = ids.length - 1; i >= 0; i -= 1) {
      if (this.emittedToolIds.has(ids[i]!)) {
        target = ids[i];
        break;
      }
    }
    if (!target) return;
    const key = `${target}\u0000${summary}`;
    if (this.toolSummarySeen.has(key)) return;
    boundedSetAdd(this.toolSummarySeen, key, MAX_TOOL_SUMMARIES);
    const card = buildToolCard({
      turnId: this.host.getTurnId(),
      toolCallId: target,
      content: buildToolContent({ groupSummary: summary }),
    });
    if (card) this.host.emit(card);
  }

  // ------------------------------------------------ stream_event & message

  handleStreamEvent(event: Record<string, unknown> | undefined, subagentId?: string): void {
    if (!event) return;
    if (this.host.isInternalCommandDone()) return;
    const turnId = this.host.getTurnId();
    const etype = String(event.type ?? '');
    if (!subagentId && (etype === 'message_start' || etype === 'message_delta')) {
      const msg = etype === 'message_start' ? asRecord(event.message) : undefined;
      const su = asRecord(msg ? msg.usage : event.usage);
      const input = num(su?.input_tokens) ?? 0;
      const cacheRead = num(su?.cache_read_input_tokens) ?? 0;
      const cacheCreate = num(su?.cache_creation_input_tokens) ?? 0;
      if (input + cacheRead + cacheCreate > 0) {
        this.host.updateLastApiInputTokens(input + cacheRead + cacheCreate);
      }
    }
    if (etype !== 'content_block_delta') return;
    const delta = asRecord(event.delta);
    if (!delta) return;
    const dtype = String(delta.type ?? '');
    if (dtype === 'text_delta') {
      const text = String(delta.text ?? '');
      if (text) {
        this.turnOutputChars += text.length;
        if (subagentId) {
          this.host.subagents.markSubagentDelta(subagentId, 'text');
          this.host.subagents.pushSubagentLine(subagentId, text, false, 'text', {
            kind: 'text',
            title: text.slice(0, 200),
            ts: Date.now(),
          });
          this.host.subagents.subagentStream(subagentId)?.pushText(text, { line: false });
        } else {
          this.host.emit({ type: 'text.delta', turnId, text });
        }
      }
    } else if (dtype === 'thinking_delta') {
      const text = String(delta.thinking ?? '');
      if (text) {
        if (subagentId) {
          this.host.subagents.markSubagentDelta(subagentId, 'think');
          this.host.subagents.pushSubagentLine(subagentId, text, false, 'think', {
            kind: 'think',
            title: text.slice(0, 200),
            ts: Date.now(),
          });
          this.host.subagents.subagentStream(subagentId)?.pushThink(text, { line: false });
        } else {
          this.host.emit({ type: 'thinking.delta', turnId, text });
        }
      }
    }
  }

  handleMessage(
    role: string,
    message: Record<string, unknown> | undefined,
    subagentId?: string,
    structuredToolUseResult?: unknown,
  ): void {
    if (!message) return;
    if (this.host.isInternalCommandDone()) return;
    if (role === 'assistant') {
      this.recordAssistantUsage(message, subagentId);
    }
    const turnId = this.host.getTurnId();
    const content = message.content;
    if (!Array.isArray(content)) return;
    for (const rawBlock of content) {
      const block = asRecord(rawBlock);
      if (!block) continue;
      const btype = String(block.type ?? '');
      if (btype === 'tool_use') {
        this.emitToolUse(block, turnId, subagentId);
      } else if (btype === 'tool_result') {
        this.emitToolResult(block, turnId, subagentId, structuredToolUseResult);
      } else if (btype === 'text' && role === 'assistant') {
        if (subagentId && !this.host.subagents.subagentCards.get(subagentId)?.sawTextDelta) {
          const text = String(block.text ?? '');
          this.host.subagents.pushSubagentLine(subagentId, text, false, 'text', {
            kind: 'text',
            title: text.slice(0, 200),
            ts: Date.now(),
          });
          this.host.subagents.subagentStream(subagentId)?.pushText(text, { line: false });
        }
        return;
      } else if (btype === 'thinking') {
        if (subagentId && !this.host.subagents.subagentCards.get(subagentId)?.sawThinkDelta) {
          const thinking = String(block.thinking ?? '');
          if (thinking) {
            this.host.subagents.pushSubagentLine(subagentId, thinking, false, 'think', {
              kind: 'think',
              title: thinking.slice(0, 200),
              ts: Date.now(),
            });
            this.host.subagents.subagentStream(subagentId)?.pushThink(thinking, { line: false });
          }
        }
        return;
      }
    }
  }

  private recordAssistantUsage(message: Record<string, unknown>, subagentId?: string): void {
    const msgId = str(message.id);
    const frameModel = str(message.model);
    if (msgId && frameModel && frameModel !== '<synthetic>') {
      const base = callMatchKey(frameModel);
      let ids = this.apiCallIdsByModel.get(base);
      if (!ids) {
        ids = new Set();
        this.apiCallIdsByModel.set(base, ids);
      }
      ids.add(msgId);
    }
    const mu = asRecord(message.usage) ?? {};
    const input = num(mu.input_tokens) ?? 0;
    const cacheRead = num(mu.cache_read_input_tokens) ?? 0;
    const cacheCreate = num(mu.cache_creation_input_tokens) ?? 0;
    const output = num(mu.output_tokens) ?? 0;
    if (!subagentId && input + cacheRead + cacheCreate + output > 0) {
      this.host.updateLastApiInputTokens(input + cacheRead + cacheCreate);
    }
    if (input + cacheRead + cacheCreate + output > 0) {
      const model = frameModel || '';
      const dedupeKey = msgId || `${model}|${input}|${cacheRead}|${cacheCreate}|${output}`;
      if (!this.inFlightFrameIds.has(dedupeKey)) {
        this.inFlightFrameIds.add(dedupeKey);
        this.host.subagents.turnUsage.addInFlight(
          bucketsToBreakdown({ input, cacheRead, cacheWrite: cacheCreate, output }),
          { calls: 1, ...(model ? { model } : {}) },
        );
      }
    }
    if (subagentId && frameModel) {
      const card = this.host.subagents.subagentCards.get(subagentId);
      if (card && !card.model) {
        card.model = frameModel;
        this.host.agentInit.auditSubagentModelDrift(subagentId, card);
        const metaFrame = buildToolCard({
          turnId: this.host.getTurnId(),
          toolCallId: subagentId,
          content: buildToolContent({ subagent: toSubagentMeta(card) }),
        });
        if (metaFrame) this.host.emit(metaFrame);
      }
    }
  }

  private emitToolUse(block: Record<string, unknown>, turnId: number, subagentId?: string): void {
    const id = String(block.id ?? '');
    if (subagentId && id) boundedSetAdd(this.subagentToolUseIds, id, MAX_SUBAGENT_TOOL_IDS);
    const name = String(block.name ?? '');
    const input = asRecord(block.input) ?? {};
    const kind = mapToolKind(name);
    const subject = toolSubject(name, input);
    if (!subagentId) {
      if (name === 'ExitPlanMode' || name === 'exit_plan_mode') {
        const planText = String(input.plan ?? input.planText ?? '');
        if (planText) this.host.emit({ type: 'plan.document', turnId, text: planText });
      }
      if ((name === 'TodoWrite' || name === 'todo_write') && Array.isArray(input.todos)) {
        const entries: PlanEntry[] = [];
        for (const rawTodo of input.todos) {
          const td = asRecord(rawTodo);
          if (!td) continue;
          entries.push({
            content: String(td.content ?? td.activeForm ?? ''),
            status: normalizeTodoStatus(String(td.status ?? 'pending')),
          });
        }
        if (entries.length) this.host.emitPlanUpdate(turnId, entries);
      }
    }
    if (name === 'TaskCreate' || name === 'TaskUpdate' || name === 'TaskGet' || name === 'TaskList') {
      this.handleTaskToolUse(id, name, input, turnId);
      return;
    }
    if (!subagentId && isWorkflowToolName(name)) {
      this.host.workflows.ensureWorkflowView(id, str(input.name) || 'Workflow', str(input.description));
      this.host.workflows.emitWorkflow(id);
      return;
    }
    const baseTitle =
      kind === 'execute' && subject ? shellCommandTitle(subject, { cwd: this.host.getCwd() }) || subject : (subject ?? name);
    if (subagentId) {
      const detail = JSON.stringify(input).slice(0, 300);
      this.host.subagents.pushSubagentLine(subagentId, `↳ ${baseTitle}`, true, 'tool', {
        kind: 'tool_call',
        title: baseTitle,
        detail,
        ts: Date.now(),
      });
      this.host.subagents.subagentStream(subagentId)?.pushToolCall({
        toolCallId: id,
        toolName: name,
        input: JSON.stringify(input),
        toolKind: kind,
      });
      return;
    }

    const isMonitor = name.toLowerCase() === 'monitor';
    const bgTitle =
      isSubagentTool(name) || input.run_in_background === true || isMonitor
        ? (backgroundTaskTitle(name, input, this.host.getCwd()) ?? baseTitle)
        : undefined;
    if (bgTitle) this.host.subagents.bgTaskTitles.set(id, bgTitle);
    this.host.subagents.sniffBackgroundToolUse(id, name, input, bgTitle ?? baseTitle);
    this.toolCallSeen.add(id);
    const cardContent = toolInputContent(name, input, this.host.captureTaskPrompt);
    if (isMonitor && cardContent?.monitor) {
      this.host.workflows.monitorCards.set(id, {
        title: bgTitle ?? baseTitle,
        monitor: cardContent.monitor,
        eventCount: 0,
      });
    }
    boundedSetAdd(this.emittedToolIds, id, MAX_EMITTED_TOOL_IDS);
    const subagent = isSubagentTool(name);
    if (subagent) {
      const subCard = this.host.subagents.subagentCard(id);
      const type = str(input.subagent_type);
      if (type && !subCard.agentType) subCard.agentType = type;
    }
    this.host.toolCards.emitOpen({
      turnId,
      toolCallId: id,
      mode: 'snapshot',
      title: subject ?? name,
      toolKind: subagent ? 'task' : kind,
      toolName: name,
      status: 'in_progress',
      content: cardContent,
      locations: kind === 'read' && subject ? [subject] : undefined,
    });
  }

  private handleTaskToolUse(id: string, name: string, input: Record<string, unknown>, turnId: number): void {
    this.taskToolCalls.add(id);
    if (name === 'TaskCreate') {
      this.pendingTaskCreates.set(id, { subject: String(input.subject ?? ''), description: str(input.description) });
      return;
    }
    if (name === 'TaskUpdate') {
      const taskId = str(input.taskId);
      if (!taskId) return;
      const status = str(input.status);
      const subject = str(input.subject);
      if (status === 'deleted') {
        this.taskEntries.delete(taskId);
      } else {
        const prev = this.taskEntries.get(taskId);
        this.taskEntries.set(taskId, {
          content: subject ?? prev?.content ?? `#${taskId}`,
          status: status ? normalizeTodoStatus(status) : (prev?.status ?? 'pending'),
        });
      }
      this.emitTasksPlan(turnId);
    }
  }

  private applyTaskResult(toolUseId: string, content: string, turnId: number): void {
    const created = this.pendingTaskCreates.get(toolUseId);
    if (created) {
      this.pendingTaskCreates.delete(toolUseId);
      const m = /#(\d+)/.exec(content);
      if (m?.[1]) {
        this.taskEntries.set(m[1], { content: created.subject || `#${m[1]}`, status: 'pending' });
        this.emitTasksPlan(turnId);
      }
      return;
    }
    const lines = [...content.matchAll(/^\s*#(\d+)\s+\[(pending|in_progress|completed)\]\s+(.+)$/gm)];
    if (lines.length) {
      this.taskEntries.clear();
      for (const m of lines) {
        this.taskEntries.set(m[1]!, { content: m[3]!.trim(), status: normalizeTodoStatus(m[2]!) });
      }
      this.emitTasksPlan(turnId);
    }
  }

  private emitTasksPlan(turnId: number): void {
    const entries = [...this.taskEntries.entries()]
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([, e]) => e);
    this.host.emitPlanUpdate(turnId, entries);
  }

  private emitToolResult(
    block: Record<string, unknown>,
    turnId: number,
    subagentId?: string,
    structuredToolUseResult?: unknown,
  ): void {
    const id = String(block.tool_use_id ?? '');
    this.toolCallSeen.delete(id);
    this.toolProgressSeen.delete(id);
    this.retryToolUses.delete(id);
    if (!id) return;
    const isError = block.is_error === true;
    const content = extractResultText(block.content);
    if (this.taskToolCalls.delete(id)) {
      if (!isError && content) this.applyTaskResult(id, content, turnId);
      else this.pendingTaskCreates.delete(id);
      return;
    }
    if (this.host.workflows.handleWorkflowToolResult(id, isError, content, structuredToolUseResult)) return;
    if (subagentId) {
      if (content) {
        this.host.subagents.pushSubagentLine(subagentId, `↳ ${content.slice(0, 120)}`, true, 'tool', {
          kind: 'tool_result',
          title: content.slice(0, 120),
          detail: content.slice(0, 300),
          ts: Date.now(),
        });
        this.host.subagents.subagentStream(subagentId)?.pushToolResult({
          toolCallId: id,
          output: content,
          ok: !isError,
        });
      }
      return;
    }
    if (this.host.workflows.handleMonitorToolResult(id, turnId, isError, content, structuredToolUseResult)) return;
    if (isError && this.host.subagents.bgSniffedToolUses.delete(id)) {
      this.host.subagents.bgTaskTitles.delete(id);
      this.host.subagents.bgTaskToolUses.delete(id);
      this.host.subagents.bg.revoke(id);
      log.info('engine.claude', 'sniffed background launch rejected/failed — start rolled back', {
        alive: this.host.subagents.bg.alive,
        toolUseId: id,
      });
    }
    const subCard = this.host.subagents.subagentCards.get(id);
    if (subCard) {
      this.settleSubagentToolResult(id, subCard, block, isError, content, turnId, structuredToolUseResult);
      return;
    }
    if (this.host.subagents.closedSubagentToolUses.has(id)) {
      const prior = this.host.subagents.closedSubagentToolUses.get(id);
      this.host.subagents.closedSubagentToolUses.delete(id);
      const late = extractAgentOutputMeta(block, structuredToolUseResult);
      const pick = <T>(next: T | undefined, prev: T | undefined): T | undefined => (next !== undefined ? next : prev);
      const sub = toSubagentMeta({
        model: pick(late?.model, prior?.model),
        modelsUsed: pick(late?.modelsUsed?.length ? late.modelsUsed : undefined, prior?.modelsUsed),
        agentType: pick(late?.agentType, prior?.agentType),
        stats: {
          totalTokens: pick(late?.totalTokens, prior?.stats?.totalTokens),
          totalDurationMs: pick(late?.totalDurationMs, prior?.stats?.totalDurationMs),
          totalToolUseCount: pick(late?.totalToolUseCount, prior?.stats?.totalToolUseCount),
        },
      });
      if (sub) {
        const lateFrame = buildToolCard({ turnId, toolCallId: id, content: buildToolContent({ subagent: sub }) });
        if (lateFrame) this.host.emit(lateFrame);
      }
    }
    if (this.host.subagents.bgSniffedToolUses.has(id) || this.host.subagents.bgReceiptTombstones.has(id)) {
      if (!this.host.subagents.bgReceiptTombstones.has(id)) {
        const receipt = buildToolCard({
          turnId,
          toolCallId: id,
          content: buildToolContent({
            background: true,
            receipt: true,
            text: L('已在后台运行，完成后自动汇报…', 'Running in background — will report back on completion…'),
          }),
        });
        if (receipt) this.host.emit(receipt);
      }
      return;
    }
    this.host.toolCards.emitSettle({
      turnId,
      toolCallId: id,
      mode: 'patch',
      status: isError ? 'failed' : 'completed',
      content: buildToolContent({
        background: false,
        text: content ? content : undefined,
      }),
    });
  }

  private settleSubagentToolResult(
    id: string,
    subCard: NonNullable<ReturnType<ClaudeSubagents['subagentCards']['get']>>,
    block: Record<string, unknown>,
    isError: boolean,
    content: string | undefined,
    turnId: number,
    structuredToolUseResult: unknown,
  ): void {
    const meta = extractAgentOutputMeta(block, structuredToolUseResult);
    if (meta) {
      if (meta.model) subCard.model = meta.model;
      if (meta.modelsUsed?.length) subCard.modelsUsed = meta.modelsUsed;
      if (meta.agentType) subCard.agentType = meta.agentType;
      if (meta.totalTokens != null || meta.totalDurationMs != null || meta.totalToolUseCount != null) {
        subCard.stats = {
          totalTokens: meta.totalTokens,
          totalDurationMs: meta.totalDurationMs,
          totalToolUseCount: meta.totalToolUseCount,
        };
      }
    }
    this.host.agentInit.auditSubagentModelDrift(id, subCard);
    const structured = asRecord(structuredToolUseResult) ?? {};
    const structuredStatus = typeof structured.status === 'string' ? structured.status : '';
    const structuredSyncResult =
      structured.isAsync !== true &&
      structuredStatus !== 'async_launched' &&
      (structuredStatus === 'completed' ||
        structuredStatus === 'failed' ||
        Object.prototype.hasOwnProperty.call(structured, 'agentId'));
    const explicitAsyncReceipt = !structuredSyncResult && (content ?? '').startsWith('Async agent launched successfully');
    if (this.host.subagents.asyncTaskIds.has(id) || explicitAsyncReceipt) {
      this.host.subagents.asyncTaskIds.add(id);
      if (explicitAsyncReceipt) this.host.subagents.bgTaskToolUses.add(id);
      if (meta?.outputFile && meta.canReadOutputFile !== false) this.host.subagents.startOutputPolling(id, meta.outputFile);
      const dispatch = buildToolCard({
        turnId,
        toolCallId: id,
        content: buildToolContent({ background: true }),
      });
      if (dispatch) this.host.emit(dispatch);
      this.host.subagents.pushSubagentLine(
        id,
        L('已在后台运行，完成后自动汇报…', 'Running in background — will report back on completion…'),
        true,
        'tool',
      );
      return;
    }
    subCard.stream.close();
    this.host.subagents.subagentCards.delete(id);
    const fallback = subCard.textBuf.trim();
    const summary = content ? content : fallback ? fallback : undefined;
    this.host.subagents.scheduleSubagentClose(id, isError, summary, turnId, toSubagentMeta(subCard));
  }
}
