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
import { cutDetachedText } from '@shared/text';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { CanonicalFrameSink } from '../ir';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { consumeSubagentFallbackText } from '../subagentStream';
import { buildToolContent } from '../toolCard';
import { bucketsToBreakdown } from '../turnUsage';
import { isWorkflowToolName } from '../workflowView';
import type { ClaudeAgentInit } from './claudeAgentInit';
import type { ClaudeSubagents } from './claudeSubagents';
import {
  boundedSetAdd,
  MAX_EMITTED_TOOL_IDS,
  MAX_SUBAGENT_TOOL_IDS,
  MAX_TOOL_SUMMARIES,
  normalizeTodoStatus,
  toSubagentMeta,
} from './claudeWire';
import type {
  ClaudeDecodedEvent,
  ClaudeDecodedMessageBlock,
} from './claudeWireDecoder';
import type { ClaudeWorkflows } from './claudeWorkflows';
import { callMatchKey } from './resultUsage';
export interface ClaudeMessageRouterHost {
  readonly emitFrame: CanonicalFrameSink;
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
  turnHasVisibleOutput = false;

  constructor(private readonly host: ClaudeMessageRouterHost) {}

  markVisibleOutput(): void {
    this.turnHasVisibleOutput = true;
  }

  resetOnSpawn(): void {
    this.turnOutputChars = 0;
    this.turnHasVisibleOutput = false;
    this.emittedToolIds.clear();
    this.subagentToolUseIds.clear();
    this.toolProgressSeen.clear();
    this.toolSummarySeen.clear();
    this.retryToolUses.clear();
  }

  resetOnTurnStart(): void {
    this.turnOutputChars = 0;
    this.turnHasVisibleOutput = false;
    this.toolCallSeen.clear();
    this.host.toolCards.clear();
    this.retryToolUses.clear();
  }

  /** 注入回合开始时清零本回合可见产出与输出字符计数，严禁跨回合沿用上一轮计数（保留跨回合在途工具卡登记）。 */
  resetOnInjectedTurnStart(): void {
    this.turnOutputChars = 0;
    this.turnHasVisibleOutput = false;
    this.toolCallSeen.clear();
    this.retryToolUses.clear();
  }

  resetOnTurnFinish(): void {
    this.apiCallIdsByModel.clear();
    this.inFlightFrameIds.clear();
    this.toolProgressSeen.clear();
  }

  /** 回合终态消费完 `turnOutputChars` / `turnHasVisibleOutput` 后归零，杜绝泄漏到后续注入回合。 */
  clearTurnOutputCountersOnFinish(): void {
    this.turnOutputChars = 0;
    this.turnHasVisibleOutput = false;
  }

  /** `conversation_reset` 时清掉工具与任务台账；返回 reset 前是否有非空任务清单。 */
  resetOnConversationReset(clearInFlightUsage: boolean): boolean {
    if (clearInFlightUsage) {
      this.apiCallIdsByModel.clear();
      this.inFlightFrameIds.clear();
    }
    this.turnOutputChars = 0;
    this.turnHasVisibleOutput = false;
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
    this.turnOutputChars = 0;
    this.turnHasVisibleOutput = false;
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
    return (
      this.turnHasVisibleOutput ||
      this.turnOutputChars > 0 ||
      this.toolCallSeen.size > 0 ||
      this.apiCallIdsByModel.size > 0
    );
  }

  // ------------------------------------------------ tool_progress & summary

  handleToolProgress(ev: Extract<ClaudeDecodedEvent, { kind: 'tool_progress' }>): void {
    const toolUseId = ev.toolUseId;
    const parentId = ev.parentId;
    const retry = ev.retry;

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

    const elapsedSec = ev.elapsedSec;
    const prev = this.toolProgressSeen.get(toolUseId);
    const elapsedChanged = elapsedSec !== undefined && elapsedSec !== prev;
    if (elapsedChanged) this.toolProgressSeen.set(toolUseId, elapsedSec);
    const clearedRetry = retry ? false : this.retryToolUses.delete(toolUseId);
    if (retry) this.retryToolUses.add(toolUseId);
    if (!elapsedChanged && !retry && !clearedRetry) return;
    const isBg =
      this.host.subagents.bgTaskToolUses.has(toolUseId) || this.host.subagents.bgSniffedToolUses.has(toolUseId);
    const card = {
      turnId: this.host.subagents.ownerTurnOf(toolUseId),
      toolCallId: toolUseId,
      mode: 'patch' as const,
      content: {
        ...(elapsedChanged ? { elapsedMs: elapsedSec * 1000 } : {}),
        ...(retry ? { retry } : {}),
        ...(clearedRetry ? { retry: undefined } : {}),
        ...(isBg ? { background: true } : {}),
      },
    };
    this.host.toolCards.emitOpen(card);
  }

  private emitToolRetry(toolCallId: string, retry: NonNullable<ToolCallContent['retry']>): void {
    this.retryToolUses.add(toolCallId);
    const isBg =
      this.host.subagents.bgTaskToolUses.has(toolCallId) || this.host.subagents.bgSniffedToolUses.has(toolCallId);
    this.host.toolCards.emitOpen({
      turnId: this.host.subagents.ownerTurnOf(toolCallId),
      toolCallId,
      mode: 'patch',
      content: buildToolContent({ retry, ...(isBg ? { background: true } : {}) }),
    });
  }

  private clearToolRetry(toolCallId: string): void {
    if (!this.retryToolUses.delete(toolCallId)) return;
    const isBg =
      this.host.subagents.bgTaskToolUses.has(toolCallId) || this.host.subagents.bgSniffedToolUses.has(toolCallId);
    this.host.toolCards.emitOpen({
      turnId: this.host.subagents.ownerTurnOf(toolCallId),
      toolCallId,
      mode: 'patch',
      content: { retry: undefined, ...(isBg ? { background: true } : {}) },
    });
  }

  handleToolUseSummary(ev: Extract<ClaudeDecodedEvent, { kind: 'tool_use_summary' }>): void {
    const summary = ev.summary?.trim();
    if (!summary) return;
    const ids = ev.precedingIds;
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
    this.host.toolCards.emitOpen({
      turnId: this.host.getTurnId(),
      toolCallId: target,
      mode: 'patch',
      content: buildToolContent({ groupSummary: summary }),
    });
  }

  // ------------------------------------------------ stream_event & message

  handleStreamEvent(ev: Extract<ClaudeDecodedEvent, { kind: 'stream_event' }>): void {
    if (this.host.isInternalCommandDone()) return;
    const turnId = this.host.getTurnId();
    const subagentId = ev.subagentId;
    if (!subagentId && ev.apiInputTokens !== undefined) {
      this.host.updateLastApiInputTokens(ev.apiInputTokens);
    }
    const text = ev.deltaText ?? '';
    if (!text) return;
    if (ev.deltaKind === 'text') {
      this.turnOutputChars += text.length;
      if (subagentId) {
        this.host.subagents.markSubagentDelta(subagentId, 'text');
        this.host.subagents.pushSubagentLine(subagentId, text, false, 'text', {
          kind: 'text',
          title: cutDetachedText(text, 200),
          ts: Date.now(),
        });
        this.host.subagents.subagentStream(subagentId)?.pushText(text, { line: false });
      } else {
        this.turnHasVisibleOutput = true;
        this.host.emitFrame({ kind: 'text.delta', turnId, text });
      }
    } else if (ev.deltaKind === 'thinking') {
      if (subagentId) {
        this.host.subagents.markSubagentDelta(subagentId, 'think');
        this.host.subagents.pushSubagentLine(subagentId, text, false, 'think', {
          kind: 'think',
          title: cutDetachedText(text, 200),
          ts: Date.now(),
        });
        this.host.subagents.subagentStream(subagentId)?.pushThink(text, { line: false });
      } else {
        this.turnHasVisibleOutput = true;
        this.host.emitFrame({ kind: 'thinking.delta', turnId, text });
      }
    }
  }

  handleMessage(ev: Extract<ClaudeDecodedEvent, { kind: 'assistant' | 'user' }>): void {
    if (this.host.isInternalCommandDone()) return;
    const subagentId = ev.subagentId;
    if (ev.kind === 'assistant') {
      this.recordAssistantUsage(ev, subagentId);
    }
    const turnId = this.host.getTurnId();
    for (const block of ev.blocks) {
      if (block.kind === 'tool_use') {
        this.emitToolUse(block, turnId, subagentId);
      } else if (block.kind === 'tool_result') {
        this.emitToolResult(block, turnId, subagentId);
      } else if (block.kind === 'text' && ev.kind === 'assistant') {
        if (subagentId && !this.host.subagents.subagentCards.get(subagentId)?.sawTextDelta) {
          const text = block.text;
          this.host.subagents.pushSubagentLine(subagentId, text, false, 'text', {
            kind: 'text',
            title: cutDetachedText(text, 200),
            ts: Date.now(),
          });
          this.host.subagents.subagentStream(subagentId)?.pushText(text, { line: false });
        }
        return;
      } else if (block.kind === 'thinking') {
        if (subagentId && !this.host.subagents.subagentCards.get(subagentId)?.sawThinkDelta) {
          const thinking = block.thinking;
          if (thinking) {
            this.host.subagents.pushSubagentLine(subagentId, thinking, false, 'think', {
              kind: 'think',
              title: cutDetachedText(thinking, 200),
              ts: Date.now(),
            });
            this.host.subagents.subagentStream(subagentId)?.pushThink(thinking, { line: false });
          }
        }
        return;
      }
    }
  }

  private recordAssistantUsage(
    ev: Extract<ClaudeDecodedEvent, { kind: 'assistant' | 'user' }>,
    subagentId?: string,
  ): void {
    const msgId = ev.messageId;
    const frameModel = ev.frameModel;
    if (msgId && frameModel && frameModel !== '<synthetic>') {
      const base = callMatchKey(frameModel);
      let ids = this.apiCallIdsByModel.get(base);
      if (!ids) {
        ids = new Set();
        this.apiCallIdsByModel.set(base, ids);
      }
      ids.add(msgId);
    }
    const mu = ev.apiUsage ?? { input: 0, cacheRead: 0, cacheCreate: 0, output: 0 };
    const { input, cacheRead, cacheCreate, output } = mu;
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
        this.host.toolCards.emitOpen({
          turnId: this.host.subagents.ownerTurnOf(subagentId),
          toolCallId: subagentId,
          mode: 'patch',
          content: buildToolContent({ subagent: toSubagentMeta(card) }),
        });
      }
    }
  }

  private emitToolUse(
    block: Extract<ClaudeDecodedMessageBlock, { kind: 'tool_use' }>,
    turnId: number,
    subagentId?: string,
  ): void {
    const { id, name, toolKind: kind, subject } = block;
    if (subagentId && id) boundedSetAdd(this.subagentToolUseIds, id, MAX_SUBAGENT_TOOL_IDS);
    if (!subagentId) {
      if (block.exitPlanText) {
        this.turnHasVisibleOutput = true;
        this.host.emitFrame({ kind: 'plan.document', turnId, text: block.exitPlanText });
      }
      if (block.todoEntries?.length) {
        this.turnHasVisibleOutput = true;
        this.host.emitPlanUpdate(turnId, [...block.todoEntries]);
      }
    }
    if (block.taskToolAction) {
      this.handleTaskToolUse(id, block.taskToolAction, turnId);
      return;
    }
    if (!subagentId && isWorkflowToolName(name) && block.workflowInput) {
      this.turnHasVisibleOutput = true;
      this.host.workflows.ensureWorkflowView(id, block.workflowInput.name, block.workflowInput.description);
      this.host.workflows.emitWorkflow(id);
      return;
    }
    const baseTitle =
      kind === 'execute' && subject ? shellCommandTitle(subject, { cwd: this.host.getCwd() }) || subject : (subject ?? name);
    if (subagentId) {
      const detail = cutDetachedText(block.subagentSerializedInput, 300);
      this.host.subagents.pushSubagentLine(subagentId, `↳ ${baseTitle}`, true, 'tool', {
        kind: 'tool_call',
        title: cutDetachedText(baseTitle, 200),
        detail,
        ts: Date.now(),
      });
      this.host.subagents.subagentStream(subagentId)?.pushToolCall({
        toolCallId: id,
        toolName: name,
        input: block.subagentSerializedInput,
        toolKind: kind,
      });
      return;
    }

    const bgTitle = block.bgTitle;
    if (bgTitle) this.host.subagents.bgTaskTitles.set(id, bgTitle);
    if (block.isMonitor || (block.isRunInBackground && (/^bash$/i.test(name) || block.isSubagent))) {
      const settledTitle = bgTitle ?? baseTitle;
      if (this.host.subagents.bg.register(id, { title: settledTitle })) {
        this.host.subagents.bgSniffedToolUses.add(id);
        this.host.subagents.bgTaskToolUses.add(id);
        this.host.subagents.recordBgToolTurn(id, turnId);
        this.host.subagents.bgTaskTitles.set(id, settledTitle);
      }
    }
    this.toolCallSeen.add(id);
    const cardContent = block.cardContent;
    if (block.isMonitor && cardContent?.monitor) {
      this.host.workflows.monitorCards.set(id, {
        turnId,
        title: bgTitle ?? baseTitle,
        monitor: cardContent.monitor,
        eventCount: 0,
      });
    }
    boundedSetAdd(this.emittedToolIds, id, MAX_EMITTED_TOOL_IDS);
    if (block.isSubagent) {
      const subCard = this.host.subagents.subagentCard(id);
      if (block.subagentType && !subCard.agentType) subCard.agentType = block.subagentType;
    }
    this.turnHasVisibleOutput = true;
    this.host.toolCards.emitOpen({
      turnId,
      toolCallId: id,
      mode: 'snapshot',
      title: subject ?? name,
      toolKind: block.isSubagent ? 'task' : kind,
      toolName: name,
      status: 'in_progress',
      content: cardContent,
      locations: kind === 'read' && subject ? [subject] : undefined,
    });
  }

  private handleTaskToolUse(
    id: string,
    action: NonNullable<Extract<ClaudeDecodedMessageBlock, { kind: 'tool_use' }>['taskToolAction']>,
    turnId: number,
  ): void {
    this.taskToolCalls.add(id);
    if (action.op === 'TaskCreate') {
      this.pendingTaskCreates.set(id, { subject: action.subject, description: action.description });
      return;
    }
    if (action.op === 'TaskUpdate') {
      const taskId = action.taskId;
      if (!taskId) return;
      const status = action.status;
      const subject = action.subject;
      if (status === 'deleted') {
        this.taskEntries.delete(taskId);
      } else {
        const prev = this.taskEntries.get(taskId);
        this.taskEntries.set(taskId, {
          content: subject ?? prev?.content ?? `#${taskId}`,
          status: status ? (status === 'in_progress' || status === 'completed' ? status : 'pending') : (prev?.status ?? 'pending'),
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
    if (entries.length > 0) this.turnHasVisibleOutput = true;
    this.host.emitPlanUpdate(turnId, entries);
  }

  private emitToolResult(
    block: Extract<ClaudeDecodedMessageBlock, { kind: 'tool_result' }>,
    turnId: number,
    subagentId?: string,
  ): void {
    const id = block.toolUseId;
    this.toolCallSeen.delete(id);
    this.toolProgressSeen.delete(id);
    this.retryToolUses.delete(id);
    if (!id) return;
    const isError = block.isError;
    const content = block.text;
    if (this.taskToolCalls.delete(id)) {
      if (!isError && content) this.applyTaskResult(id, content, turnId);
      else this.pendingTaskCreates.delete(id);
      return;
    }
    if (this.host.workflows.handleWorkflowToolResult(id, isError, content, block.transcriptDir)) return;
    if (subagentId) {
      if (content) {
        const short = cutDetachedText(content, 120);
        this.host.subagents.pushSubagentLine(subagentId, `↳ ${short}`, true, 'tool', {
          kind: 'tool_result',
          title: short,
          detail: cutDetachedText(content, 300),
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
    if (this.host.workflows.handleMonitorToolResult(id, turnId, isError, content, block.monitorResult)) return;
    if (isError && this.host.subagents.bgSniffedToolUses.delete(id)) {
      this.host.subagents.bgTaskTitles.delete(id);
      this.host.subagents.bgTaskToolUses.delete(id);
      this.host.subagents.bgToolTurnIds.delete(id);
      this.host.subagents.bg.revoke(id);
      log.info('engine.claude', 'sniffed background launch rejected/failed — start rolled back', {
        alive: this.host.subagents.bg.alive,
        toolUseId: id,
      });
    }
    const subCard = this.host.subagents.subagentCards.get(id);
    if (subCard) {
      this.settleSubagentToolResult(id, subCard, block, isError, content, turnId);
      return;
    }
    if (this.host.subagents.closedSubagentToolUses.has(id)) {
      const prior = this.host.subagents.closedSubagentToolUses.get(id);
      this.host.subagents.closedSubagentToolUses.delete(id);
      const late = block.agentMeta;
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
        this.host.toolCards.emitOpen({
          turnId,
          toolCallId: id,
          mode: 'patch',
          content: buildToolContent({ subagent: sub }),
        });
      }
    }
    if (this.host.subagents.bgSniffedToolUses.has(id) || this.host.subagents.bgReceiptTombstones.has(id)) {
      if (!this.host.subagents.bgReceiptTombstones.has(id)) {
        this.host.toolCards.emitOpen({
          turnId,
          toolCallId: id,
          mode: 'patch',
          content: buildToolContent({
            background: true,
            receipt: true,
            text: L('已在后台运行，完成后自动汇报…', 'Running in background — will report back on completion…'),
          }),
        });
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
    block: Extract<ClaudeDecodedMessageBlock, { kind: 'tool_result' }>,
    isError: boolean,
    content: string | undefined,
    turnId: number,
  ): void {
    const meta = block.agentMeta;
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
    const explicitAsyncReceipt = !block.structuredSyncResult && (content ?? '').startsWith('Async agent launched successfully');
    if (this.host.subagents.asyncTaskIds.has(id) || block.structuredAsyncLaunched || explicitAsyncReceipt) {
      this.host.subagents.asyncTaskIds.add(id);
      if (explicitAsyncReceipt) {
        this.host.subagents.bgTaskToolUses.add(id);
        this.host.subagents.recordBgToolTurn(id, turnId);
      }
      if (meta?.outputFile && meta.canReadOutputFile !== false && !this.host.subagents.isForwardSubagentTextSupported()) {
        this.host.subagents.startOutputPolling(id, meta.outputFile);
      }
      this.host.toolCards.emitOpen({
        turnId,
        toolCallId: id,
        mode: 'patch',
        content: buildToolContent({ background: true }),
      });
      this.host.subagents.pushSubagentLine(
        id,
        L('已在后台运行，完成后自动汇报…', 'Running in background — will report back on completion…'),
        true,
        'tool',
        undefined,
        'notice',
      );
      return;
    }
    subCard.stream.close();
    this.host.subagents.subagentCards.delete(id);
    const fallback = consumeSubagentFallbackText(subCard, !content);
    const summary = content ? content : fallback;
    this.host.subagents.scheduleSubagentClose(id, isError, summary, turnId, toSubagentMeta(subCard));
  }
}
