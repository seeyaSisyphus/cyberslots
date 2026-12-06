/**
 * Codex multi-agent v1/v2 subagent card lifecycle, rollout metadata/task-prompt
 * fetch, role-model convergence, usage pooling, and degraded background ledger.
 */

import type {
  CodexMultiAgentVersion,
  ToolCallContent,
  ToolCallStatus,
  UsageInfo,
  UsageModelSegment,
} from '@shared/types';
import { shellCommandLabel } from '@shared/shellCommand';
import type { CapturedTaskPrompt } from '@shared/subagentTranscript';
import { appendBoundedTailWindow } from '@shared/text';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withTimeout } from '../../util/async';
import { BackgroundLedger } from '../backgroundLedger';
import { compatAudit } from '../compatAudit';
import {
  SubagentCardKernelController,
  type BackgroundKernelProfile,
  type CanonicalFrameSink,
  type SubagentCardKernelProfile,
  type UsageKernelProfile,
} from '../ir';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { consumeSubagentFallbackText, SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { buildToolContent } from '../toolCard';
import {
  TurnUsageAccumulator,
  addBreakdown,
  breakdownOf,
  diffBreakdown,
  modelSegments,
  normalizeBreakdown,
  usageFromBreakdown,
  type UsageBreakdown,
} from '../turnUsage';
import { codexHomeDir } from './codexHome';
import { errorMessage, readNextCursor, type NdjsonRpc } from './rpc';
import {
  extractSubagentTaskPrompt,
  isForkedRolloutHead,
  isInsideCodexHome,
  parseThreadListMeta,
  type CodexThreadMeta,
} from './subagentMeta';
import {
  agentDisplayName,
  DEFAULT_AGENT_ROLE,
  readRolloutText,
  SUBAGENT_META_MAX_PAGES,
  SUBAGENT_META_PAGE_SIZE,
  SUBAGENT_META_TIMEOUT_MS,
  SUBAGENT_PROGRESS_LINE_TAIL,
  V1_ONLY_COLLAB_TOOLS,
  V2_ONLY_COLLAB_TOOLS,
  lastLine,
  type CodexJson,
  type SubagentCard,
} from './codexWire';
import type { CodexDecodedItem, CodexDecodedSubagentEvent } from './dialect';
export type CodexBgEmitPayload = Parameters<ConstructorParameters<typeof BackgroundLedger>[0]['emit']>[0];

export interface CodexSubagentsHost {
  readonly emitFrame: CanonicalFrameSink;
  readonly toolCards: ToolCardController;
  emitBackgroundStatus(status: CodexBgEmitPayload): void;
  emitTaskCardOpen(card: { turnId: number; toolCallId: string; title: string; content?: ToolCallContent }): void;
  captureTaskPrompt(raw: unknown): CapturedTaskPrompt | undefined;
  getCwd(): string;
  getThreadId(): string;
  getTurnId(): number;
  getModelId(): string;
  isDisposed(): boolean;
  requireRpc(): NdjsonRpc;
  usageProfile?: UsageKernelProfile;
  backgroundProfile?: BackgroundKernelProfile;
  subagentCardProfile?: SubagentCardKernelProfile;
}

type ModelUsageBucket = Map<string, { b: UsageBreakdown; calls: number }>;

export class CodexSubagents {
  private readonly subagentCards = new Map<string, SubagentCard>();
  private readonly guardianThreads = new Set<string>();
  private readonly pendingSubagentByTurn = new Map<number, ModelUsageBucket>();
  private readonly settledTurns = new Set<number>();
  private readonly backgroundUsage: TurnUsageAccumulator;
  private readonly roleModels: Record<string, string> = {};
  private readonly bg: BackgroundLedger;
  readonly cardKernel: SubagentCardKernelController;
  private readonly pendingMissingTaskPromptIds = new Set<string>();
  private curMultiAgentVersion: CodexMultiAgentVersion | undefined;
  private subagentMetaFetch: Promise<void> | undefined;
  private subagentMetaUnsupported = false;
  private readonly subagentMetaDone = new Set<string>();
  private subagentMetaCursor = '';
  private readonly subagentMetaPending = new Set<string>();
  private readonly closedWavesByThread = new Map<string, number>();
  private readonly priorStatsTokensByThread = new Map<string, number>();

  constructor(
    private readonly host: CodexSubagentsHost,
    subagentRoleModels?: Record<string, string>,
  ) {
    Object.assign(this.roleModels, subagentRoleModels ?? {});
    this.backgroundUsage = new TurnUsageAccumulator({ profile: host.usageProfile });
    this.bg = new BackgroundLedger(
      {
        emit: (s) => this.host.emitBackgroundStatus(s),
        log: (message, fields) => log.info('engine.codex', message, fields),
      },
      // retiredMax: 0 = 关闭 tombstone：codex 终态按线程 id 锚定（见 BackgroundLedger 注释）。
      host.backgroundProfile ?? { retiredMax: 0 },
    );
    this.cardKernel = new SubagentCardKernelController(
      host.subagentCardProfile ?? {
        cardMode: 'patch',
        closeDebounceMs: 0,
        splitCardsSupported: false,
        defaultBackground: true,
      },
      (frame) => {
        if (frame.kind !== 'tool.upsert') return;
        if (frame.status === 'in_progress') return;
        const missingTaskPrompt = this.pendingMissingTaskPromptIds.delete(frame.toolCallId);
        const settledSub = frame.content?.subagent;
        const subagentMeta =
          settledSub && (settledSub.stats !== undefined || settledSub.wave !== undefined)
            ? {
                ...(settledSub.stats !== undefined ? { stats: settledSub.stats } : {}),
                ...(settledSub.wave !== undefined ? { wave: settledSub.wave } : {}),
              }
            : undefined;
        const content = buildToolContent({
          ...(frame.content?.text !== undefined ? { text: frame.content.text } : {}),
          ...(subagentMeta !== undefined ? { subagent: subagentMeta } : {}),
          ...(missingTaskPrompt ? { taskPromptMissing: true } : {}),
        });
        this.host.toolCards.emitSettle(
          {
            turnId: frame.turnId,
            toolCallId: frame.toolCallId,
            mode: frame.mode ?? 'patch',
            status: frame.status,
            ...(content !== undefined ? { content } : {}),
          },
          { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
        );
      },
    );
  }

  hasGuardianThread(threadId: string): boolean {
    return this.guardianThreads.has(threadId);
  }

  hasPendingBackground(): boolean {
    return this.bg.hasPending();
  }

  resetBackgroundLedger(): void {
    this.bg.rollback();
  }

  settleBackgroundLedgerOnTurnStart(): void {
    this.bg.drain();
  }

  private bucketsFor(turnId?: number): Iterable<ModelUsageBucket> {
    if (turnId !== undefined) {
      const bucket = this.pendingSubagentByTurn.get(turnId);
      return bucket ? [bucket] : [];
    }
    return this.pendingSubagentByTurn.values();
  }

  pendingSubagentTotal(turnId?: number): { b: UsageBreakdown | undefined; calls: number } {
    let b: UsageBreakdown | undefined;
    let calls = 0;
    for (const bucket of this.bucketsFor(turnId)) {
      for (const v of bucket.values()) {
        b = addBreakdown(b, v.b);
        calls += v.calls;
      }
    }
    return { b, calls };
  }

  pendingSubagentSegments(turnId?: number): UsageModelSegment[] | undefined {
    const merged = new Map<string, { model: string; breakdown: UsageBreakdown; calls: number }>();
    for (const bucket of this.bucketsFor(turnId)) {
      for (const [model, v] of bucket) {
        if (!model) continue;
        const cur = merged.get(model);
        merged.set(model, cur
          ? { model, breakdown: addBreakdown(cur.breakdown, v.b), calls: cur.calls + v.calls }
          : { model, breakdown: v.b, calls: v.calls });
      }
    }
    return merged.size ? modelSegments([...merged.values()]) : undefined;
  }

  mergeSubagentUsage(usage: UsageInfo | undefined, turnId?: number): UsageInfo | undefined {
    const { b: sub, calls: subCalls } = this.pendingSubagentTotal(turnId);
    const segs = this.pendingSubagentSegments(turnId);
    if (turnId !== undefined) {
      this.pendingSubagentByTurn.delete(turnId);
      this.settledTurns.add(turnId);
      while (this.settledTurns.size > 128) {
        const oldest = this.settledTurns.values().next().value;
        if (oldest === undefined) break;
        this.settledTurns.delete(oldest);
      }
    } else {
      this.pendingSubagentByTurn.clear();
    }
    if (!sub && !subCalls) return usage;
    const base = breakdownOf(usage?.inputTokens ?? 0, usage?.cachedInputTokens ?? 0, usage?.outputTokens ?? 0);
    const subOut = sub?.outputTokens ?? 0;
    const mainGenMs = usage?.mainGenMs ?? 0;
    const subGenMs = usage?.subagentGenMs ?? 0;
    const genMs = usage?.genMs ?? mainGenMs + subGenMs;
    const prevUntimedSub = usage?.untimedSubagentOutputTokens ?? 0;
    const untimedSub = subGenMs > 0 ? prevUntimedSub : prevUntimedSub + subOut;
    const untimedTotal = (usage?.untimedOutputTokens ?? 0) + (subGenMs > 0 ? 0 : subOut);
    return usageFromBreakdown(addBreakdown(base, sub), {
      apiCalls: (usage?.apiCalls ?? 0) + subCalls || undefined,
      contextUsed: usage?.contextUsed,
      contextMax: usage?.contextMax,
      byModel: segs,
      ...(genMs > 0 ? { genMs } : {}),
      ...(mainGenMs > 0 ? { mainGenMs } : {}),
      ...(subGenMs > 0 ? { subagentGenMs: subGenMs } : {}),
      ...(untimedTotal > 0 ? { untimedOutputTokens: untimedTotal } : {}),
      ...(untimedSub > 0 ? { untimedSubagentOutputTokens: untimedSub } : {}),
    });
  }

  takeBackgroundUsage(): UsageInfo | undefined {
    return this.backgroundUsage.takeBackground();
  }

  dispose(): void {
    for (const card of this.subagentCards.values()) {
      card.stream.cancel();
    }
    this.subagentCards.clear();
    this.pendingMissingTaskPromptIds.clear();
    this.cardKernel.submit({ kind: 'subagent.control', op: 'reset' });
    this.guardianThreads.clear();
    this.subagentMetaUnsupported = false;
    this.subagentMetaDone.clear();
    this.subagentMetaPending.clear();
  }

  subagentTagForThread(reqThread: string): string {
    const parentThread = this.host.getThreadId();
    return reqThread && parentThread && reqThread !== parentThread
      ? `[${agentDisplayName(this.subagentCards.get(reqThread)?.path ?? '')}] `
      : '';
  }

  onSubagentEvent(thread: string, event: CodexDecodedSubagentEvent): void {
    switch (event.kind) {
      case 'thread.started': {
        if (event.isGuardian) {
          this.guardianThreads.add(thread);
          return;
        }
        this.setSubagentRole(thread, event.agentRole);
        if (event.preview) {
          this.attachSubagentTaskPrompt(thread, event.preview, { truncated: true });
        }
        return;
      }
      case 'turn.started': {
        const subCard = this.subagentCard(thread);
        if (event.codexTurnId) subCard.codexTurnId = event.codexTurnId;
        // codex >=0.173 在 subAgentActivity(started) 时子线程尚未落盘 state_db，
        // 若前置 thread/list 未命中（未进 subagentMetaDone），于子线程首个 turn/started 补拉一次。
        if (!this.subagentMetaDone.has(thread)) {
          this.ensureSubagentMeta(thread);
        }
        return;
      }
      case 'tokenUsage.updated': {
        if (event.totalBreakdown) {
          const subCard = this.subagentCard(thread);
          if (event.hasLast) subCard.apiCalls += 1;
          if (!subCard.usageBaseline) {
            subCard.usageBaseline = event.lastBreakdown
              ? diffBreakdown(event.totalBreakdown, event.lastBreakdown)
              : event.totalBreakdown;
          }
          subCard.usageAccum = diffBreakdown(event.totalBreakdown, subCard.usageBaseline);
        }
        return;
      }
      case 'text.delta': {
        this.freezeSubagentTaskPrompt(thread);
        const card = this.subagentCard(thread);
        card.fallbackChunks.push(event.delta);
        card.progressLineBuf = appendBoundedTailWindow(
          card.progressLineBuf,
          event.delta,
          SUBAGENT_PROGRESS_LINE_TAIL,
        );
        const line = lastLine(card.progressLineBuf);
        if (line) card.stream.setLine(line);
        card.stream.pushText(event.delta, { line: false });
        return;
      }
      case 'thinking.delta': {
        this.freezeSubagentTaskPrompt(thread);
        const card = this.subagentCard(thread);
        card.thinkBuf = appendBoundedTailWindow(card.thinkBuf, event.delta, 1000);
        const line = lastLine(card.thinkBuf);
        if (line) card.stream.setLine(line);
        card.stream.pushThink(event.delta, { line: false });
        return;
      }
      case 'item.started.userMessage': {
        if (event.text) this.attachSubagentTaskPrompt(thread, event.text);
        return;
      }
      case 'item.started.commandExecution': {
        this.freezeSubagentTaskPrompt(thread);
        const cmd = shellCommandLabel(event.command, { cwd: this.host.getCwd() }).split(/\r?\n/, 1)[0]?.trim() ?? '';
        const card = this.subagentCard(thread);
        if (cmd) card.stream.setLine(`⚙ ${cmd}`, { force: true });
        card.stream.pushToolCall({
          text: cmd || event.command || 'command',
          input: event.command,
          toolCallId: event.id || undefined,
          toolKind: 'execute',
        });
        return;
      }
      case 'item.completed.commandExecution': {
        this.subagentCard(thread).stream.patchTool(event.id, { output: event.aggregatedOutput, ok: true });
        return;
      }
      case 'turn.completed': {
        const status = event.status;
        this.closeSubagentCard(
          thread,
          status === 'completed'
            ? 'completed'
            : status === 'interrupted' || status === 'cancelled'
              ? 'canceled'
              : 'failed',
        );
        this.releaseBackgroundAgent(thread);
        return;
      }
      case 'ignored':
        return;
    }
  }

  handleCollabToolCall(item: Extract<CodexDecodedItem, { kind: 'collabToolCall' }>): void {
    const { id, turnId, tool, status, receiverThreadIds, prompt, model: engineModel } = item;
    this.noteCollabTool(tool);
    if (tool === 'spawn_agent') {
      const taskPrompt = this.host.captureTaskPrompt(prompt);
      const modelId = this.host.getModelId();
      const fallbackModel = engineModel ?? (modelId || undefined);
      const subagentMeta: { model: string; modelSource: 'engine' | 'inherited' } | undefined = fallbackModel
        ? { model: fallbackModel, modelSource: engineModel ? 'engine' : 'inherited' }
        : undefined;
      for (const thread of receiverThreadIds) {
        this.subagentCard(thread, subagentMeta, taskPrompt);
        this.countBackgroundAgent(thread);
        this.ensureSubagentMeta(thread);
      }
      return;
    }
    this.host.toolCards.emitUpsert(
      {
        turnId,
        toolCallId: id,
        mode: 'patch',
        title: `Agent ${tool}`,
        toolKind: 'other',
        status,
      },
      { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
    );
  }

  handleSubAgentActivity(item: Extract<CodexDecodedItem, { kind: 'subAgentActivity' }>, _turnId: number): void {
    const agentThread = item.agentThreadId;
    if (!agentThread) return;
    const kind = item.activityKind;
    if (kind === 'started') {
      const card = this.subagentCard(agentThread);
      if (item.model) card.activityModel = item.model;
      const path = item.agentPath;
      this.countBackgroundAgent(agentThread, path ? agentDisplayName(path) : undefined);
      if (path && card.path !== path) {
        card.path = path;
        this.host.toolCards.emitOpen(
          { turnId: card.localTurnId, toolCallId: card.toolCallId, mode: 'patch', title: agentDisplayName(path) },
          { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
        );
      }
      this.subagentMetaDone.delete(agentThread);
      this.ensureSubagentMeta(agentThread);
    } else if (kind === 'interrupted') {
      this.closeSubagentCard(agentThread, 'canceled');
      this.releaseBackgroundAgent(agentThread);
    } else if (kind === 'completed') {
      this.releaseBackgroundAgent(agentThread);
    }
  }
  ensureSubagentMeta(thread: string): void {
    if (!thread || this.host.isDisposed() || this.subagentMetaUnsupported) return;
    if (this.subagentMetaDone.has(thread)) return;
    if (this.subagentMetaFetch) {
      this.subagentMetaPending.add(thread);
      return;
    }
    const parent = this.host.getThreadId();
    if (!parent) return;
    this.subagentMetaCursor = '';
    this.subagentMetaFetch = this.fetchSubagentMeta(parent)
      .catch(() => undefined)
      .finally(() => {
        this.subagentMetaFetch = undefined;
        if (!this.subagentMetaPending.size || this.host.isDisposed()) return;
        const waiting = [...this.subagentMetaPending];
        this.subagentMetaPending.clear();
        for (const id of waiting) this.ensureSubagentMeta(id);
      });
  }

  interruptSubagents(): void {
    if (!this.subagentCards.size) return;
    let rpc: NdjsonRpc;
    try {
      rpc = this.host.requireRpc();
    } catch {
      return;
    }
    for (const [subThread, card] of this.subagentCards) {
      if (!card.codexTurnId) continue;
      void rpc.request('turn/interrupt', { threadId: subThread, turnId: card.codexTurnId }).catch(() => {});
    }
  }

  private subagentCard(
    thread: string,
    meta?: { model?: string; modelSource?: 'engine' | 'inherited' | 'configured' },
    taskPrompt?: CapturedTaskPrompt,
  ): SubagentCard {
    let card = this.subagentCards.get(thread);
    if (card) {
      if (meta?.model && this.takeSubagentModel(card, meta.model, meta.modelSource)) {
        this.emitSubagentMeta(card);
      }
      if (taskPrompt && !card.taskPromptSent) {
        card.taskPromptSent = true;
        this.host.toolCards.emitOpen(
          {
            turnId: card.localTurnId,
            toolCallId: card.toolCallId,
            mode: 'patch',
            content: buildToolContent({
              taskPrompt: taskPrompt.taskPrompt,
              taskPromptTruncated: taskPrompt.taskPromptTruncated,
            }),
          },
          { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
        );
      }
      return card;
    }
    const turnId = this.host.getTurnId();
    card = {
      toolCallId: `subagent:${thread}`,
      localTurnId: turnId,
      path: '',
      fallbackChunks: [],
      progressLineBuf: '',
      thinkBuf: '',
      apiCalls: 0,
      taskPromptSent: taskPrompt != null,
      ...(meta?.model ? { model: meta.model, modelSource: meta.modelSource ?? 'engine' } : {}),
      stream: new SubagentStream({
        emit: (frame) => this.emitSubagentProgress(thread, frame),
      }),
    };
    this.subagentCards.set(thread, card);
    const wave = (this.closedWavesByThread.get(thread) ?? 0) + 1;
    log.debug('engine.codex', 'subagent card opened', { threadId: thread });
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'opened',
      toolCallId: card.toolCallId,
      turnId,
      subagentId: thread,
      title: L('子代理', 'Subagent'),
      toolName: 'subagent',
      isBackground: true,
      ...(wave > 1 ? { wave } : {}),
      ...(taskPrompt ? { taskPrompt: taskPrompt.taskPrompt, taskPromptTruncated: taskPrompt.taskPromptTruncated } : {}),
      ...(meta?.model ? { model: meta.model, modelSource: meta.modelSource ?? 'engine' } : {}),
      emitFrame: false,
    });
    const openSubagent =
      meta?.model || wave > 1
        ? {
            ...(meta?.model ? { model: meta.model, modelSource: meta.modelSource ?? 'engine' } : {}),
            ...(wave > 1 ? { wave } : {}),
          }
        : undefined;
    this.host.emitTaskCardOpen({
      turnId,
      toolCallId: card.toolCallId,
      title: L('子代理', 'Subagent'),
      content: buildToolContent({
        background: true,
        taskPrompt: taskPrompt?.taskPrompt,
        taskPromptTruncated: taskPrompt?.taskPromptTruncated,
        ...(openSubagent ? { subagent: openSubagent } : {}),
      }),
    });
    return card;
  }

  private takeSubagentModel(card: SubagentCard, model: string, source?: 'engine' | 'inherited' | 'configured'): boolean {
    const next = source ?? 'engine';
    if (card.model === model && (card.modelSource ?? 'engine') === next) return false;
    if (next === 'inherited' && card.modelSource === 'engine') return false;
    card.model = model;
    card.modelSource = next;
    return true;
  }

  private setSubagentRole(thread: string, role: string | undefined): void {
    const card = this.subagentCards.get(thread);
    if (!card || !role || card.role === role) return;
    card.role = role;
    const configured = this.roleModels[role];
    if (configured) {
      card.configuredModel = configured;
      if (card.modelSource !== 'engine') this.takeSubagentModel(card, configured, 'configured');
      this.auditCodexRoleModelDrift(card);
    }
    this.emitSubagentMeta(card);
  }

  private auditCodexRoleModelDrift(card: SubagentCard): void {
    if (card.driftNoted || !card.role || !card.model || !card.configuredModel) return;
    if (card.modelSource !== 'engine' || card.model === card.configuredModel) return;
    card.driftNoted = true;
    compatAudit.record('codex', 'model-drift', card.role + ': 配置 ' + card.configuredModel + '，引擎回报 ' + card.model, {
      slug: card.role,
      configured: card.configuredModel,
      actual: card.model,
    });
  }

  private attachSubagentTaskPrompt(
    thread: string,
    text: string,
    opts: { truncated?: boolean; authoritative?: boolean } = {},
  ): void {
    if (this.host.isDisposed()) return;
    const card = this.subagentCards.get(thread);
    if (!card) return;
    if (opts.authoritative) {
      if (card.taskPromptAuthoritative) return;
    } else if (card.taskPromptFrozen || card.taskPromptAuthoritative) {
      return;
    }
    const captured = this.host.captureTaskPrompt(text);
    if (!captured) return;
    const payload =
      !opts.authoritative && opts.truncated && !captured.taskPromptTruncated
        ? { ...captured, taskPromptTruncated: true }
        : captured;
    card.taskPromptSent = true;
    if (opts.authoritative) card.taskPromptAuthoritative = true;
    this.host.toolCards.emitOpen(
      {
        turnId: card.localTurnId,
        toolCallId: card.toolCallId,
        mode: 'patch',
        content: buildToolContent({
          taskPrompt: payload.taskPrompt,
          taskPromptTruncated: payload.taskPromptTruncated,
          ...(opts.authoritative ? { taskPromptMissing: false } : {}),
        }),
      },
      { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
    );
  }

  private freezeSubagentTaskPrompt(thread: string): void {
    const card = this.subagentCards.get(thread);
    if (card) card.taskPromptFrozen = true;
  }

  private emitSubagentMeta(card: SubagentCard): void {
    if (this.host.isDisposed()) return;
    const showRole = card.role && card.role !== DEFAULT_AGENT_ROLE ? card.role : undefined;
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'meta',
      toolCallId: card.toolCallId,
      ...(card.model ? { model: card.model, modelSource: card.modelSource ?? 'engine' } : {}),
      ...(showRole ? { agentType: showRole } : {}),
      emitFrame: false,
    });
    this.host.toolCards.emitOpen(
      {
        turnId: card.localTurnId,
        toolCallId: card.toolCallId,
        mode: 'patch',
        content: buildToolContent({
          subagent: {
            ...(card.model ? { model: card.model, modelSource: card.modelSource ?? 'engine' } : {}),
            ...(showRole ? { agentType: showRole } : {}),
            ...(card.configuredModel && card.model ? { configured: card.configuredModel } : {}),
            ...(card.driftNoted ? { drift: true } : {}),
          },
        }),
      },
      { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
    );
  }

  private emitSubagentProgress(thread: string, frame: SubagentProgressFrame): void {
    const card = this.subagentCards.get(thread);
    if (!card) return;
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'progress',
      toolCallId: card.toolCallId,
      turnId: card.localTurnId,
      ...(frame.line !== undefined ? { line: frame.line } : {}),
      ...(frame.transcript ? { transcript: frame.transcript } : {}),
      emitFrame: false,
    });
    this.host.toolCards.emitOpen(
      {
        turnId: card.localTurnId,
        toolCallId: card.toolCallId,
        mode: 'patch',
        content: buildToolContent({ progress: frame }),
      },
      { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
    );
  }

  private async fetchSubagentMeta(parentThreadId: string): Promise<void> {
    const rpc = this.host.requireRpc();
    for (let page = 0; page < SUBAGENT_META_MAX_PAGES; page += 1) {
      let result: unknown;
      try {
        result = await withTimeout(
          rpc.request<CodexJson>('thread/list', {
            parentThreadId,
            limit: SUBAGENT_META_PAGE_SIZE,
            ...(page > 0 ? { cursor: this.subagentMetaCursor } : {}),
          }),
          SUBAGENT_META_TIMEOUT_MS,
          `thread/list timed out after ${SUBAGENT_META_TIMEOUT_MS}ms`,
        );
      } catch (err) {
        const code = (err as { code?: number } | null | undefined)?.code;
        if (code === -32600 || code === -32601) {
          this.subagentMetaUnsupported = true;
        }
        if (code === -32600) {
          compatAudit.record('codex', 'rejected-method', `thread/list(${parentThreadId}): invalid_request`, {
            code,
            hint: 'experimentalApi / parentThreadId 字段门控',
          });
        }
        log.debug('engine.codex', 'subagent meta fetch unavailable (degraded)', {
          reason: errorMessage(err),
          code,
        });
        return;
      }
      if (this.host.isDisposed()) return;
      const metas = parseThreadListMeta(result);
      for (const meta of metas) {
        if (this.host.isDisposed()) return;
        if (this.subagentMetaDone.has(meta.threadId)) continue;
        const card = this.subagentCards.get(meta.threadId);
        if (!card) continue;
        this.subagentMetaDone.add(meta.threadId);
        await this.applySubagentRollout(card, meta);
      }
      const next = readNextCursor(result);
      if (!next || next === this.subagentMetaCursor) return;
      if (page === SUBAGENT_META_MAX_PAGES - 1) {
        log.debug('engine.codex', 'subagent meta page cap reached (some agents not fetched)', {
          pages: SUBAGENT_META_MAX_PAGES,
          pageSize: SUBAGENT_META_PAGE_SIZE,
        });
        return;
      }
      this.subagentMetaCursor = next;
    }
  }

  private applySubagentMeta(card: SubagentCard, meta: CodexThreadMeta, forked = false): void {
    if (this.host.isDisposed()) return;
    let changed = false;
    if (meta.model && this.takeSubagentModel(card, meta.model, forked ? 'inherited' : 'engine')) changed = true;
    if (meta.role && card.role !== meta.role) {
      card.role = meta.role;
      const configured = this.roleModels[meta.role];
      if (configured) {
        card.configuredModel = configured;
        this.auditCodexRoleModelDrift(card);
      }
      changed = true;
    }
    if (changed) this.emitSubagentMeta(card);
  }

  private async applySubagentRollout(card: SubagentCard, meta: CodexThreadMeta): Promise<void> {
    const path = meta.rolloutPath;
    const agentPath = meta.agentPath;
    let text: string | undefined;
    if (path && isInsideCodexHome(path, codexHomeDir())) {
      try {
        text = await readRolloutText(path);
      } catch {
        text = undefined;
      }
    }
    if (this.host.isDisposed()) return;
    const live = this.subagentCards.get(meta.threadId);
    if (!live || live !== card) return;
    const forked = text ? isForkedRolloutHead(text) : false;
    this.applySubagentMeta(card, meta, forked);
    if (!text || !agentPath) return;
    const body = extractSubagentTaskPrompt(text, agentPath);
    if (!body) return;
    this.attachSubagentTaskPrompt(meta.threadId, body, { authoritative: true });
  }

  private closeSubagentCard(thread: string, status: ToolCallStatus): void {
    const card = this.subagentCards.get(thread);
    if (!card) return;
    if ((!card.model || card.modelSource === 'configured') && card.activityModel) {
      if (this.takeSubagentModel(card, card.activityModel, 'engine')) {
        this.auditCodexRoleModelDrift(card);
        this.emitSubagentMeta(card);
      }
    }
    card.stream.close();
    const ownerTurn = card.localTurnId;
    let turnTokens: number | undefined;
    if (card.usageAccum || card.apiCalls) {
      const nb = card.usageAccum ? normalizeBreakdown(card.usageAccum) : undefined;
      if (nb) turnTokens = nb.inputTokens + nb.outputTokens;
      const calls = card.apiCalls ?? 0;
      if (this.settledTurns.has(ownerTurn)) {
        this.backgroundUsage.addBackground(nb, {
          calls,
          ...(card.model ? { model: card.model } : {}),
          timing: { untimed: 'engine-no-signal' },
        });
      } else {
        let bucket = this.pendingSubagentByTurn.get(ownerTurn);
        if (!bucket) {
          bucket = new Map();
          this.pendingSubagentByTurn.set(ownerTurn, bucket);
        }
        const key = card.model ?? '';
        const cur = bucket.get(key);
        bucket.set(key, {
          b: addBreakdown(cur?.b, nb),
          calls: (cur?.calls ?? 0) + calls,
        });
      }
    }
    const prevTokens = this.priorStatsTokensByThread.get(thread);
    const totalTokens = turnTokens !== undefined ? (prevTokens ?? 0) + turnTokens : prevTokens;
    if (totalTokens !== undefined) this.priorStatsTokensByThread.set(thread, totalTokens);
    const closedWave = (this.closedWavesByThread.get(thread) ?? 0) + 1;
    this.closedWavesByThread.set(thread, closedWave);
    this.subagentCards.delete(thread);
    log.debug('engine.codex', 'subagent card closed', { threadId: thread, status });
    const summary = consumeSubagentFallbackText(card, true);
    if (!card.taskPromptSent) {
      this.pendingMissingTaskPromptIds.add(card.toolCallId);
    }
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'settled',
      toolCallId: card.toolCallId,
      turnId: ownerTurn,
      status: status === 'completed' || status === 'failed' || status === 'canceled' ? status : 'completed',
      summary: summary ? summary : undefined,
      ...(closedWave > 1 ? { wave: closedWave } : {}),
      ...(totalTokens !== undefined ? { stats: { totalTokens } } : {}),
      immediate: true,
    });
  }

  private countBackgroundAgent(agentThread: string, title?: string): void {
    if (!agentThread) return;
    if (!this.bg.register(agentThread, { title })) return;
    log.info('engine.codex', 'background subagent start sniffed (degraded)', {
      alive: this.bg.alive,
      agentThreadId: agentThread,
    });
  }

  private releaseBackgroundAgent(agentThread: string): void {
    if (!agentThread) return;
    if (!this.bg.settle({ key: agentThread, onUnderflow: 'ignore' })) return;
    log.info('engine.codex', 'background subagent terminated (degraded)', {
      alive: this.bg.alive,
      agentThreadId: agentThread,
    });
  }

  private noteCollabTool(tool: string): void {
    const t = tool.trim().toLowerCase();
    let next: CodexMultiAgentVersion | undefined;
    if (V1_ONLY_COLLAB_TOOLS.has(t)) next = 'v1';
    else if (V2_ONLY_COLLAB_TOOLS.has(t)) next = 'v2';
    if (!next || next === this.curMultiAgentVersion) return;
    this.curMultiAgentVersion = next;
    this.host.emitFrame({ kind: 'session.meta', patch: { codexMultiAgentVersion: next } });
    log.info('engine.codex', 'multi-agent version inferred from collab tool', { tool: t, version: next });
  }
}
