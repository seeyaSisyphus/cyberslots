/**
 * Codex multi-agent v1/v2 subagent card lifecycle, rollout metadata/task-prompt
 * fetch, role-model convergence, usage pooling, and degraded background ledger.
 */

import type {
  CodexMultiAgentVersion,
  EngineEvent,
  ToolCallContent,
  ToolCallStatus,
  UsageInfo,
  UsageModelSegment,
} from '@shared/types';
import { shellCommandLabel } from '@shared/shellCommand';
import type { CapturedTaskPrompt } from '@shared/subagentTranscript';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withTimeout } from '../../util/async';
import { BackgroundLedger } from '../backgroundLedger';
import { compatAudit } from '../compatAudit';
import { SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { buildToolCard, buildToolContent } from '../toolCard';
import {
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
  codexUserMessageText,
  DEFAULT_AGENT_ROLE,
  mapItemStatus,
  readRolloutText,
  SUBAGENT_META_MAX_PAGES,
  SUBAGENT_META_PAGE_SIZE,
  SUBAGENT_META_TIMEOUT_MS,
  SUBAGENT_PROGRESS_LINE_TAIL,
  toBreakdown,
  V1_ONLY_COLLAB_TOOLS,
  V2_ONLY_COLLAB_TOOLS,
  lastLine,
  type CodexJson,
  type SubagentCard,
} from './codexWire';

export type CodexBgEmitPayload = Parameters<ConstructorParameters<typeof BackgroundLedger>[0]['emit']>[0];

export interface CodexSubagentsHost {
  emit(event: EngineEvent): void;
  emitBackgroundStatus(status: CodexBgEmitPayload): void;
  emitTaskCardOpen(card: { turnId: number; toolCallId: string; title: string; content?: ToolCallContent }): void;
  captureTaskPrompt(raw: unknown): CapturedTaskPrompt | undefined;
  getCwd(): string;
  getThreadId(): string;
  getTurnId(): number;
  getModelId(): string;
  isDisposed(): boolean;
  requireRpc(): NdjsonRpc;
}

export class CodexSubagents {
  private readonly subagentCards = new Map<string, SubagentCard>();
  private readonly guardianThreads = new Set<string>();
  private readonly roleModels: Record<string, string> = {};
  private readonly pendingSubagentByModel = new Map<string, { b: UsageBreakdown; calls: number }>();
  private readonly bg: BackgroundLedger;
  private curMultiAgentVersion: CodexMultiAgentVersion | undefined;
  private subagentMetaFetch: Promise<void> | undefined;
  private readonly subagentMetaDone = new Set<string>();
  private subagentMetaCursor = '';
  private readonly subagentMetaPending = new Set<string>();

  constructor(
    private readonly host: CodexSubagentsHost,
    subagentRoleModels?: Record<string, string>,
  ) {
    Object.assign(this.roleModels, subagentRoleModels ?? {});
    this.bg = new BackgroundLedger(
      {
        emit: (s) => this.host.emitBackgroundStatus(s),
        log: (message, fields) => log.info('engine.codex', message, fields),
      },
      // retiredMax: 0 = 关闭 tombstone：codex 终态按线程 id 锚定（见 BackgroundLedger 注释）。
      { retiredMax: 0 },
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

  pendingSubagentTotal(): { b: UsageBreakdown | undefined; calls: number } {
    let b: UsageBreakdown | undefined;
    let calls = 0;
    for (const v of this.pendingSubagentByModel.values()) {
      b = addBreakdown(b, v.b);
      calls += v.calls;
    }
    return { b, calls };
  }

  pendingSubagentSegments(): UsageModelSegment[] | undefined {
    const named = [...this.pendingSubagentByModel]
      .filter(([model]) => model !== '')
      .map(([model, v]) => ({ model, breakdown: v.b, calls: v.calls }));
    return named.length ? modelSegments(named) : undefined;
  }

  mergeSubagentUsage(usage: UsageInfo | undefined): UsageInfo | undefined {
    const { b: sub, calls: subCalls } = this.pendingSubagentTotal();
    const segs = this.pendingSubagentSegments();
    this.pendingSubagentByModel.clear();
    if (!sub && !subCalls) return usage;
    const base = breakdownOf(usage?.inputTokens ?? 0, usage?.cachedInputTokens ?? 0, usage?.outputTokens ?? 0);
    return usageFromBreakdown(addBreakdown(base, sub), {
      apiCalls: (usage?.apiCalls ?? 0) + subCalls || undefined,
      contextUsed: usage?.contextUsed,
      contextMax: usage?.contextMax,
      byModel: segs,
    });
  }

  dispose(): void {
    for (const card of this.subagentCards.values()) {
      card.stream.cancel();
    }
    this.subagentCards.clear();
    this.guardianThreads.clear();
    this.subagentMetaDone.clear();
    this.subagentMetaPending.clear();
  }

  subagentTagFor(params: CodexJson): string {
    const reqThread = String(params.threadId ?? '');
    const parentThread = this.host.getThreadId();
    return reqThread && parentThread && reqThread !== parentThread
      ? `[${agentDisplayName(this.subagentCards.get(reqThread)?.path ?? '')}] `
      : '';
  }

  onSubagentNotification(thread: string, method: string, params: CodexJson): void {
    switch (method) {
      case 'thread/started': {
        const info = params.thread as CodexJson | undefined;
        const sourceJson = info?.source as CodexJson | undefined;
        const subAgentSource = sourceJson?.subAgent as CodexJson | undefined;
        if (String(subAgentSource?.other ?? '') === 'guardian') {
          this.guardianThreads.add(thread);
          return;
        }
        const role = info?.agentRole;
        this.setSubagentRole(thread, role == null || role === '' ? undefined : String(role));
        if (typeof info?.preview === 'string' && info.preview.trim()) {
          this.attachSubagentTaskPrompt(thread, info.preview.trim(), { truncated: true });
        }
        return;
      }
      case 'turn/started': {
        const subCard = this.subagentCard(thread);
        const subStartedTurn = params.turn as CodexJson | undefined;
        if (subStartedTurn?.id) subCard.codexTurnId = String(subStartedTurn.id);
        return;
      }
      case 'thread/tokenUsage/updated': {
        const subUsage = params.tokenUsage as CodexJson | undefined;
        const subTotalNow = toBreakdown(subUsage?.total as CodexJson | undefined);
        if (subTotalNow) {
          const subCard = this.subagentCard(thread);
          if (subUsage?.last) subCard.apiCalls += 1;
          if (!subCard.usageBaseline) {
            const lastBd = toBreakdown(subUsage?.last as CodexJson | undefined);
            subCard.usageBaseline = lastBd ? diffBreakdown(subTotalNow, lastBd) : subTotalNow;
          }
          subCard.usageAccum = diffBreakdown(subTotalNow, subCard.usageBaseline);
        }
        return;
      }
      case 'item/agentMessage/delta': {
        this.freezeSubagentTaskPrompt(thread);
        const card = this.subagentCard(thread);
        const delta = String(params.delta ?? '');
        card.textBuf += delta;
        const line = lastLine(card.textBuf.slice(-SUBAGENT_PROGRESS_LINE_TAIL));
        if (line) card.stream.setLine(line);
        card.stream.pushText(delta, { line: false });
        return;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        this.freezeSubagentTaskPrompt(thread);
        const card = this.subagentCard(thread);
        const delta = String(params.delta ?? '');
        card.thinkBuf = (card.thinkBuf + delta).slice(-1000);
        const line = lastLine(card.thinkBuf);
        if (line) card.stream.setLine(line);
        card.stream.pushThink(delta, { line: false });
        return;
      }
      case 'item/started': {
        const item = params.item as CodexJson | undefined;
        if (item?.type === 'userMessage') {
          const text = codexUserMessageText(item);
          if (text) this.attachSubagentTaskPrompt(thread, text);
          return;
        }
        this.freezeSubagentTaskPrompt(thread);
        if (item?.type === 'commandExecution') {
          const cmd =
            shellCommandLabel(String(item.command ?? ''), { cwd: this.host.getCwd() }).split(/\r?\n/, 1)[0]?.trim() ??
            '';
          const card = this.subagentCard(thread);
          if (cmd) card.stream.setLine(`⚙ ${cmd}`, { force: true });
          card.stream.pushToolCall({
            text: cmd || String(item.command ?? 'command'),
            input: String(item.command ?? ''),
            toolCallId: String(item.id ?? '') || undefined,
            toolKind: 'execute',
          });
        }
        return;
      }
      case 'item/completed': {
        const item = params.item as CodexJson | undefined;
        const itemId = String(item?.id ?? '');
        if (item?.type === 'commandExecution' && itemId) {
          const out = String(item.aggregatedOutput ?? '');
          this.subagentCard(thread).stream.patchTool(itemId, { output: out, ok: true });
        }
        return;
      }
      case 'turn/completed': {
        const status = String((params.turn as CodexJson | undefined)?.status ?? 'completed');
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
      default:
        return;
    }
  }

  handleCollabToolCall(item: CodexJson, id: string, turnId: number): void {
    const tool = String(item.tool ?? '');
    this.noteCollabTool(tool);
    if (tool === 'spawn_agent') {
      const receivers = Array.isArray(item.receiverThreadIds) ? (item.receiverThreadIds as unknown[]) : [];
      const taskPrompt = this.host.captureTaskPrompt(item.prompt);
      const engineModel = item.model == null ? undefined : String(item.model);
      const modelId = this.host.getModelId();
      const fallbackModel = engineModel ?? (modelId || undefined);
      const subagentMeta: { model: string; modelSource: 'engine' | 'inherited' } | undefined = fallbackModel
        ? { model: fallbackModel, modelSource: engineModel ? 'engine' : 'inherited' }
        : undefined;
      for (const r of receivers) {
        const thread = String(r);
        this.subagentCard(thread, subagentMeta, taskPrompt);
        this.countBackgroundAgent(thread);
        this.ensureSubagentMeta(thread);
      }
      return;
    }
    const collabCard = buildToolCard(
      {
        turnId,
        toolCallId: id,
        title: `Agent ${tool}`,
        toolKind: 'other',
        status: mapItemStatus(String(item.status ?? 'inProgress')),
      },
      { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
    );
    if (collabCard) this.host.emit(collabCard);
  }

  handleSubAgentActivity(item: CodexJson, turnId: number): void {
    const agentThread = String(item.agentThreadId ?? '');
    if (!agentThread) return;
    const kind = String(item.kind ?? '');
    if (kind === 'started') {
      const card = this.subagentCard(agentThread);
      const path = String(item.agentPath ?? '');
      this.countBackgroundAgent(agentThread, path ? agentDisplayName(path) : undefined);
      if (path && card.path !== path) {
        card.path = path;
        const titlePatch = buildToolCard(
          { turnId, toolCallId: card.toolCallId, title: agentDisplayName(path) },
          { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
        );
        if (titlePatch) this.host.emit(titlePatch);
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
    if (!thread || this.host.isDisposed()) return;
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
        const attach = buildToolCard(
          {
            turnId: card.localTurnId,
            toolCallId: card.toolCallId,
            content: buildToolContent({
              taskPrompt: taskPrompt.taskPrompt,
              taskPromptTruncated: taskPrompt.taskPromptTruncated,
            }),
          },
          { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
        );
        if (attach) this.host.emit(attach);
      }
      return card;
    }
    const turnId = this.host.getTurnId();
    card = {
      toolCallId: `subagent:${thread}`,
      localTurnId: turnId,
      path: '',
      textBuf: '',
      thinkBuf: '',
      apiCalls: 0,
      taskPromptSent: taskPrompt != null,
      ...(meta?.model ? { model: meta.model, modelSource: meta.modelSource ?? 'engine' } : {}),
      stream: new SubagentStream({
        emit: (frame) => this.emitSubagentProgress(thread, frame),
      }),
    };
    this.subagentCards.set(thread, card);
    log.debug('engine.codex', 'subagent card opened', { threadId: thread });
    this.host.emitTaskCardOpen({
      turnId,
      toolCallId: card.toolCallId,
      title: L('子代理', 'Subagent'),
      content: buildToolContent({
        background: true,
        taskPrompt: taskPrompt?.taskPrompt,
        taskPromptTruncated: taskPrompt?.taskPromptTruncated,
        ...(meta?.model ? { subagent: { model: meta.model, modelSource: meta.modelSource ?? 'engine' } } : {}),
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
    const frame = buildToolCard(
      {
        turnId: card.localTurnId,
        toolCallId: card.toolCallId,
        content: buildToolContent({
          taskPrompt: payload.taskPrompt,
          taskPromptTruncated: payload.taskPromptTruncated,
          ...(opts.authoritative ? { taskPromptMissing: false } : {}),
        }),
      },
      { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
    );
    if (frame) this.host.emit(frame);
  }

  private freezeSubagentTaskPrompt(thread: string): void {
    const card = this.subagentCards.get(thread);
    if (card) card.taskPromptFrozen = true;
  }

  private emitSubagentMeta(card: SubagentCard): void {
    if (this.host.isDisposed()) return;
    const showRole = card.role && card.role !== DEFAULT_AGENT_ROLE ? card.role : undefined;
    const frame = buildToolCard(
      {
        turnId: card.localTurnId,
        toolCallId: card.toolCallId,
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
    if (frame) this.host.emit(frame);
  }

  private emitSubagentProgress(thread: string, frame: SubagentProgressFrame): void {
    const card = this.subagentCards.get(thread);
    if (!card) return;
    const upsert = buildToolCard(
      {
        turnId: this.host.getTurnId(),
        toolCallId: card.toolCallId,
        content: buildToolContent({ progress: frame }),
      },
      { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
    );
    if (upsert) this.host.emit(upsert);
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
    const forked = text ? isForkedRolloutHead(text) : false;
    this.applySubagentMeta(card, meta, forked);
    if (!text || !agentPath) return;
    const body = extractSubagentTaskPrompt(text, agentPath);
    if (!body) return;
    const live = this.subagentCards.get(meta.threadId);
    if (!live || live !== card) return;
    this.attachSubagentTaskPrompt(meta.threadId, body, { authoritative: true });
  }

  private closeSubagentCard(thread: string, status: ToolCallStatus): void {
    const card = this.subagentCards.get(thread);
    if (!card) return;
    card.stream.close();
    if (card.usageAccum) {
      const key = card.model ?? '';
      const cur = this.pendingSubagentByModel.get(key);
      const nb = normalizeBreakdown(card.usageAccum);
      this.pendingSubagentByModel.set(key, {
        b: addBreakdown(cur?.b, nb),
        calls: (cur?.calls ?? 0) + (card.apiCalls ?? 0),
      });
    } else if (card.apiCalls) {
      const key = card.model ?? '';
      const cur = this.pendingSubagentByModel.get(key);
      this.pendingSubagentByModel.set(key, {
        b: cur?.b ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
        calls: (cur?.calls ?? 0) + card.apiCalls,
      });
    }
    this.subagentCards.delete(thread);
    log.debug('engine.codex', 'subagent card closed', { threadId: thread, status });
    const summary = card.textBuf.trim();
    const closed = buildToolCard(
      {
        turnId: this.host.getTurnId(),
        toolCallId: card.toolCallId,
        status,
        content: buildToolContent({
          text: summary ? summary : undefined,
          ...(card.taskPromptSent ? {} : { taskPromptMissing: true }),
        }),
      },
      { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
    );
    if (closed) this.host.emit(closed);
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
    this.host.emit({ type: 'session.meta', patch: { codexMultiAgentVersion: next } });
    log.info('engine.codex', 'multi-agent version inferred from collab tool', { tool: t, version: next });
  }
}
