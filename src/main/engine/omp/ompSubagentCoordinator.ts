/**
 * ompSubagentCoordinator —— oh-my-pi 子代理协议帧分发、过程流、拆卡发卡与控制面查询。
 *
 * 从 `OmpAdapter.ts` 拆出的子代理协调层（视图与槽位台账在 `./ompSubagentBatch`，后台 rail 在
 * `./ompBackgroundJobs`）：
 *  - `subagent_lifecycle` / `subagent_progress` / `subagent_event` 解析与视图归属；
 *  - `SubagentStream` delta/tool/notice/agent_end 归一与签名去重发卡；
 *  - `cancelSubagent` / `readSubagentTranscript` / `listSubagents` RPC 查询。
 */

import type {
  SubagentTranscriptEntry,
  ToolCallContent,
  ToolCallStatus,
  WorkflowAgentTranscript,
} from '@shared/types';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { ompToolKind, ompToolTarget } from '@shared/ompTool';

import { L } from '../../i18n';
import { SubagentCardKernelController, type SubagentCardKernelProfile } from '../ir';
import { SubagentStream, SUBAGENT_LINE_MAX, type SubagentProgressFrame } from '../subagentStream';
import { buildToolContent, type SettledTools } from '../toolCard';
import { ompAudit } from './identity';
import { parseOmpSubagentEntries } from './subagentTranscript';
import { resultText } from './toolResult';
import type { OmpFrame, OmpTransport } from './rpcTransport';
import type { OmpBackgroundJobs } from './ompBackgroundJobs';
import type { OmpSubagentBatch } from './ompSubagentBatch';
import {
  CONTROL_REQUEST_TIMEOUT_MS,
  engineProgressLine,
  isRecord,
  num,
  str,
  subagentCardSig,
  type SubagentView,
} from './ompWire';

export interface OmpSubagentCoordinatorHost {
  readonly batch: OmpSubagentBatch;
  readonly background: OmpBackgroundJobs;
  readonly settledTools: SettledTools;
  getCwd: () => string;
  getTurnId: () => number;
  getActiveTurnId: () => number | undefined;
  isSessionSettled: () => boolean;
  requireTransport: () => Pick<OmpTransport, 'request'>;
  emitTaskToolCard: (input: {
    turnId: number;
    toolCallId: string;
    title?: string;
    status?: ToolCallStatus;
    content?: ToolCallContent;
  }) => void;
  subagentCardProfile?: SubagentCardKernelProfile;
}

export class OmpSubagentCoordinator {
  readonly cardKernel: SubagentCardKernelController;

  constructor(private readonly host: OmpSubagentCoordinatorHost) {
    this.cardKernel = new SubagentCardKernelController(
      host.subagentCardProfile ?? {
        cardMode: 'patch',
        closeDebounceMs: 0,
        splitCardsSupported: true,
      },
    );
  }

  async cancelSubagent(subagentId: string): Promise<boolean> {
    const transport = this.host.requireTransport();
    const res = await transport.request(
      { type: 'cancel_subagent', subagentId },
      { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS },
    );
    if (res.success !== true) {
      throw new Error(str(res.error) ?? L('取消子代理被引擎拒绝', 'Subagent cancel rejected by the engine'));
    }
    const data = isRecord(res.data) ? res.data : undefined;
    return data?.cancelled === true;
  }

  async readSubagentTranscript(
    ref: { subagentId?: string; sessionFile?: string },
    fromByte = 0,
  ): Promise<WorkflowAgentTranscript> {
    const transport = this.host.requireTransport();
    const res = await transport.request(
      {
        type: 'get_subagent_messages',
        ...(ref.subagentId !== undefined ? { subagentId: ref.subagentId } : {}),
        ...(ref.sessionFile !== undefined ? { sessionFile: ref.sessionFile } : {}),
        ...(fromByte > 0 ? { fromByte } : {}),
      },
      { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS },
    );
    if (res.success !== true) return { entries: [], unavailable: true, source: 'rpc-fallback' };
    const data = isRecord(res.data) ? res.data : undefined;
    const rawEntries = Array.isArray(data?.entries) ? data.entries : [];
    const parsed = parseOmpSubagentEntries(rawEntries, { cwd: this.host.getCwd() });
    const nextByte = num(data?.nextByte);
    return {
      entries: parsed.entries,
      ...(parsed.taskPrompt !== undefined ? { taskPrompt: parsed.taskPrompt } : {}),
      ...(nextByte !== undefined ? { nextByte } : {}),
      nextSeq: parsed.nextSeq,
      ...(parsed.truncated ? { tooLarge: true } : {}),
      source: 'rpc-fallback',
    };
  }

  async listSubagents(): Promise<Array<{ id: string; parentToolCallId?: string; sessionFile?: string }>> {
    const transport = this.host.requireTransport();
    const res = await transport.request({ type: 'get_subagents' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS });
    if (res.success !== true) return [];
    const data = isRecord(res.data) ? res.data : undefined;
    const list = Array.isArray(data?.subagents) ? data.subagents : [];
    const out: Array<{ id: string; parentToolCallId?: string; sessionFile?: string }> = [];
    for (const item of list) {
      if (!isRecord(item)) continue;
      const id = str(item.id);
      if (id === undefined) continue;
      const parentToolCallId = str(item.parentToolCallId);
      const sessionFile = str(item.sessionFile);
      out.push({
        id,
        ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
        ...(sessionFile !== undefined ? { sessionFile } : {}),
      });
    }
    return out;
  }

  onSubagentFrame(type: string, frame: OmpFrame): void {
    const payload = isRecord(frame.payload) ? frame.payload : undefined;
    if (!payload) {
      ompAudit('parse-error', `subagent-frame:${type}`, frame);
      return;
    }
    const progress = isRecord(payload.progress) ? payload.progress : undefined;
    const id = str(payload.id) ?? (progress ? str(progress.id) : undefined);
    if (!id) return;
    const view = this.resolveSubagentView(id, payload, progress);
    if (!view) return;
    if (type === 'subagent_lifecycle') {
      this.onSubagentLifecycle(view, str(payload.status), payload);
      return;
    }
    if (type === 'subagent_progress') {
      this.onSubagentProgress(view, progress);
      return;
    }
    const event = isRecord(payload.event) ? payload.event : undefined;
    if (event) this.onSubagentEvent(view, event);
  }

  private resolveSubagentView(
    id: string,
    payload: Record<string, unknown>,
    progress: Record<string, unknown> | undefined,
  ): SubagentView | undefined {
    const parentToolCallId = str(payload.parentToolCallId);
    const index = num(payload.index) ?? (progress ? num(progress.index) : undefined);
    if (this.host.isSessionSettled() && parentToolCallId === undefined && index === undefined) {
      ompAudit('protocol-mismatch', 'late-subagent-frame-after-settle', { id });
      return undefined;
    }
    const batch = this.host.batch;
    const batchParent =
      parentToolCallId !== undefined && batch.batchTaskParents.has(parentToolCallId)
        ? parentToolCallId
        : undefined;
    if (batchParent !== undefined) {
      if (index !== undefined) {
        const existing = batch.subagents.get(batch.splitCardId(batchParent, index));
        if (existing) {
          batch.setViewId(existing, id);
          existing.confirmed = true;
          return batch.fillSplitViewFromPayload(existing, payload);
        }
      }
      const byId = batch.findViewByEngineId(id);
      if (byId?.splitCard) {
        byId.confirmed = true;
        return batch.fillSplitViewFromPayload(byId, payload);
      }
      if (batch.ambiguousIds.has(id) && index === undefined) {
        ompAudit('protocol-mismatch', 'subagent-frame-ambiguous', { id });
        return undefined;
      }
      const slot = index ?? batch.nextSplitSlot(batchParent);
      const captured = captureTaskPrompt(payload.assignment) ?? captureTaskPrompt(payload.task);
      const view = batch.ensureSplitView(batchParent, slot, {
        id,
        ...(str(payload.agent) !== undefined ? { agent: str(payload.agent)! } : {}),
        ...(captured !== undefined ? { taskPrompt: captured.taskPrompt } : {}),
      });
      view.confirmed = true;
      return batch.fillSplitViewFromPayload(view, payload);
    }
    const byId = batch.findViewByEngineId(id);
    if (byId?.splitCard) {
      byId.confirmed = true;
      return batch.fillSplitViewFromPayload(byId, payload);
    }
    if (batch.ambiguousIds.has(id) && index === undefined) {
      ompAudit('protocol-mismatch', 'subagent-frame-ambiguous', { id });
      return undefined;
    }
    return this.ensureSubagent(id, payload);
  }

  private ensureSubagent(id: string, payload: Record<string, unknown>): SubagentView {
    const batch = this.host.batch;
    const parentToolCallId = str(payload.parentToolCallId);
    const existing = [...batch.subagents.values()].find((v) => !v.splitCard && v.id === id);
    const incomingStatus = str(payload.status);
    const incomingTerminal =
      incomingStatus === 'completed' || incomingStatus === 'failed' || incomingStatus === 'aborted';
    if (
      existing &&
      existing.terminated &&
      !incomingTerminal &&
      (incomingStatus === 'started' ||
        (parentToolCallId !== undefined && parentToolCallId !== existing.parentToolCallId))
    ) {
      const nextCardId = parentToolCallId ?? `subagent:${id}`;
      batch.recordRecentRun(
        id,
        existing.startedAt ?? Date.now(),
        existing.stats?.totalDurationMs !== undefined
          ? (existing.startedAt ?? Date.now()) + existing.stats.totalDurationMs
          : Date.now(),
      );
      if (nextCardId === existing.cardId) this.host.settledTools.delete(existing.cardId);
      existing.stream.cancel();
      batch.subagents.delete(existing.viewKey);
      if (batch.idIndex.get(id) === existing.viewKey) batch.idIndex.delete(id);
    } else if (existing) {
      if (existing.splitCard) return batch.fillSplitViewFromPayload(existing, payload);
      if (existing.taskPrompt === undefined) {
        const captured = captureTaskPrompt(payload.assignment) ?? captureTaskPrompt(payload.task);
        if (captured) {
          existing.taskPrompt = captured.taskPrompt;
          existing.taskPromptTruncated = captured.taskPromptTruncated;
        }
      }
      if (existing.agentType === undefined && str(payload.agent) !== undefined) existing.agentType = str(payload.agent)!;
      if (existing.sessionFile === undefined && str(payload.sessionFile) !== undefined) {
        existing.sessionFile = str(payload.sessionFile)!;
        batch.subagentUsage.observe(existing.sessionFile, existing.turnId);
      }
      if (typeof payload.detached === 'boolean') existing.detached = payload.detached;
      if (existing.title === undefined) {
        const title = str(payload.title) ?? str(payload.description) ?? str(payload.name);
        if (title) existing.title = title;
      }
      existing.confirmed = true;
      return existing;
    }
    const activeTurnId = this.host.getActiveTurnId();
    const turnId = activeTurnId !== undefined ? activeTurnId : this.host.getTurnId();
    const cardId = parentToolCallId ?? `subagent:${id}`;
    const viewKey = batch.viewKeyFor(cardId, id, false);
    const ordinal = batch.cardMemberSeq.get(cardId) ?? 0;
    batch.cardMemberSeq.set(cardId, ordinal + 1);
    const stream = new SubagentStream(
      { emit: (f) => this.onSubagentStream(viewKey, f) },
      { seqBase: ordinal * 1_000_000 },
    );
    const captured =
      captureTaskPrompt(payload.assignment) ?? captureTaskPrompt(payload.task);
    const title = str(payload.title) ?? str(payload.description) ?? str(payload.name);
    const view: SubagentView = {
      id,
      viewKey,
      cardId,
      ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
      turnId,
      ...(str(payload.agent) !== undefined ? { agentType: str(payload.agent)! } : {}),
      ...(captured ? { taskPrompt: captured.taskPrompt, taskPromptTruncated: captured.taskPromptTruncated } : {}),
      ...(str(payload.sessionFile) !== undefined ? { sessionFile: str(payload.sessionFile)! } : {}),
      ...(typeof payload.detached === 'boolean' ? { detached: payload.detached } : {}),
      startedAt: Date.now(),
      ...(title !== undefined ? { title } : {}),
      stream,
      line: '',
      confirmed: true,
      resultLen: 0,
      terminated: false,
    };
    batch.subagents.set(viewKey, view);
    batch.setViewId(view, id);
    batch.subagentUsage.observe(view.sessionFile, view.turnId);
    return view;
  }

  private onSubagentLifecycle(
    view: SubagentView,
    status: string | undefined,
    detail?: Record<string, unknown>,
  ): void {
    const batch = this.host.batch;
    const terminal = status === 'completed' || status === 'failed' || status === 'aborted';
    if (!terminal) {
      if (view.splitCard && view.terminated && status === 'started') {
        batch.rebuildView(view);
        view.confirmed = true;
        if (detail) batch.fillSplitViewFromPayload(view, detail);
      }
      view.confirmed = true;
      this.emitSubagentCard(view, { status: 'in_progress', background: view.detached === true });
      this.host.background.ensureSubagentBackgroundTask(view);
      return;
    }
    view.terminated = true;
    const now = Date.now();
    batch.recordRecentRun(
      view.id,
      view.startedAt ?? now,
      view.stats?.totalDurationMs !== undefined ? (view.startedAt ?? now) + view.stats.totalDurationMs : now,
    );
    const toolStatus: ToolCallStatus =
      status === 'failed' ? 'failed' : status === 'aborted' ? 'canceled' : 'completed';
    view.stream.close();
    const siblingsRunning = [...batch.subagents.values()].some(
      (v) => v !== view && v.cardId === view.cardId && !v.terminated,
    );
    this.emitSubagentCard(view, {
      status: siblingsRunning ? 'in_progress' : toolStatus,
      background: siblingsRunning ? view.detached === true : false,
      receipt: false,
      transcript: [...view.stream.transcript],
    });
    this.host.background.settleSubagentBackgroundTask(view, status, detail);
    batch.harvestSubagentUsage();
  }

  private onSubagentProgress(view: SubagentView, progress: Record<string, unknown> | undefined): void {
    if (!progress) return;
    const status = str(progress.status);
    const terminalProgress = status === 'completed' || status === 'failed' || status === 'aborted';
    if (view.terminated && !terminalProgress) return;
    view.confirmed = true;
    const model = str(progress.resolvedModel) ?? str(progress.resolvedModelIdentity);
    if (model) {
      view.model = model;
      view.modelSource = 'engine';
    }
    const tokens = num(progress.tokens);
    const durationMs = num(progress.durationMs);
    const toolCount = num(progress.toolCount);
    if (tokens !== undefined || durationMs !== undefined || toolCount !== undefined) {
      view.stats = {
        ...(tokens !== undefined ? { totalTokens: tokens } : {}),
        ...(durationMs !== undefined ? { totalDurationMs: durationMs } : {}),
        ...(toolCount !== undefined ? { totalToolUseCount: toolCount } : {}),
      };
    }
    this.host.batch.subagentUsage.observe(str(view.sessionFile) ?? str(progress.sessionFile), view.turnId);
    const intent = str(progress.lastIntent);
    if (intent) {
      view.lineLockedToEngine = true;
      const line = intent.slice(0, SUBAGENT_LINE_MAX);
      view.line = line;
      view.stream.setLine(line);
    } else if (view.line === '') {
      const fallback = engineProgressLine(progress);
      if (fallback) {
        view.line = fallback.slice(0, SUBAGENT_LINE_MAX);
        view.stream.setLine(view.line);
      }
    }
    if (terminalProgress) {
      this.onSubagentLifecycle(view, status, progress);
      return;
    }
    const sig = subagentCardSig(view);
    if (sig !== view._emitSig) {
      view._emitSig = sig;
      this.emitSubagentCard(view, {
        status: 'in_progress',
        background: view.detached === true,
        ...(view.stats !== undefined ? { stats: view.stats } : {}),
      });
    }
    this.host.background.emitSubagentBackgroundProgress(view, progress);
  }

  private onSubagentEvent(view: SubagentView, event: Record<string, unknown>): void {
    if (view.terminated) return;
    view.confirmed = true;
    const eventType = str(event.type);
    switch (eventType) {
      case 'message_start':
      case 'message_update': {
        const inner = isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent : undefined;
        const innerType = str(inner?.type);
        const delta = inner ? str(inner.delta) : undefined;
        if (delta !== undefined) {
          const lineOpt = view.lineLockedToEngine ? { line: false as const } : undefined;
          if (innerType === 'thinking_delta') view.stream.pushThink(delta, lineOpt);
          else if (innerType === 'text_delta') view.stream.pushText(delta, lineOpt);
        }
        return;
      }
      case 'tool_execution_start': {
        const toolCallId = str(event.toolCallId);
        const toolName = str(event.toolName);
        const args = isRecord(event.args) ? event.args : undefined;
        const target = toolName !== undefined ? ompToolTarget(toolName, args, this.host.getCwd()) : undefined;
        const toolKind = toolName !== undefined ? ompToolKind(toolName) : undefined;
        view.stream.clearLineSource();
        view.stream.pushToolCall({
          ...(toolCallId !== undefined ? { toolCallId } : {}),
          ...(toolName !== undefined ? { toolName } : {}),
          ...(target !== undefined ? { text: target } : {}),
          ...(args !== undefined ? { input: JSON.stringify(args) } : {}),
          ...(toolKind !== undefined && toolKind !== 'task' ? { toolKind } : {}),
        });
        return;
      }
      case 'tool_execution_end': {
        const toolCallId = str(event.toolCallId);
        const text = resultText(event.result);
        view.stream.pushToolResult({
          ...(toolCallId !== undefined ? { toolCallId } : {}),
          ...(str(event.toolName) !== undefined ? { toolName: str(event.toolName) } : {}),
          ...(text !== undefined ? { output: text } : {}),
          ok: event.isError !== true,
        });
        return;
      }
      case 'tool_execution_update': {
        const toolCallId = str(event.toolCallId);
        const text = resultText(event.partialResult);
        if (toolCallId !== undefined && text !== undefined) {
          view.stream.patchTool(toolCallId, { output: text, streaming: true });
        }
        return;
      }
      case 'auto_compaction_start': {
        const text = 'Compacting context…';
        view.stream.setLine(text, { force: true });
        view.stream.pushNotice(text, 'info');
        return;
      }
      case 'auto_compaction_end': {
        const error = str(event.errorMessage);
        const text =
          event.skipped === true
            ? 'Context compaction skipped'
            : event.aborted === true
              ? 'Context compaction aborted'
              : error !== undefined
                ? `Context compaction failed: ${error}`
                : 'Context compacted';
        const level = event.skipped === true ? 'info' : event.aborted === true || error !== undefined ? 'warning' : 'info';
        view.stream.setLine(text, { force: true });
        view.stream.pushNotice(text, level);
        return;
      }
      case 'notice': {
        const message = str(event.message);
        if (message !== undefined) {
          const level = str(event.level);
          view.stream.pushNotice(
            message,
            level === 'error' ? 'error' : level === 'warning' ? 'warning' : 'info',
          );
        }
        return;
      }
      case 'agent_end': {
        if (event.isTerminal === true) {
          view.confirmed = true;
          view.terminated = true;
          const now = Date.now();
          this.host.batch.recordRecentRun(
            view.id,
            view.startedAt ?? now,
            view.stats?.totalDurationMs !== undefined
              ? (view.startedAt ?? now) + view.stats.totalDurationMs
              : now,
          );
          view.stream.close();
          this.emitSubagentCard(view, {
            status: 'completed',
            background: false,
            receipt: false,
            transcript: [...view.stream.transcript],
          });
          this.host.batch.harvestSubagentUsage();
        }
        return;
      }
      default:
        return;
    }
  }

  onSubagentStream(viewKey: string, frame: SubagentProgressFrame): void {
    const view = this.host.batch.subagents.get(viewKey);
    if (!view) return;
    const hasTranscript = frame.transcript !== undefined && frame.transcript.length > 0;
    const lineChanged = frame.line !== '' && frame.line !== view.line;
    if (frame.line) view.line = frame.line;
    const sig = subagentCardSig(view);
    if (!hasTranscript && !lineChanged && sig === view._emitSig) return;
    view._emitSig = sig;
    this.emitSubagentCard(view, {
      ...(view.terminated
        ? {}
        : { status: 'in_progress' as ToolCallStatus, background: view.detached === true }),
      ...(frame.transcript && frame.transcript.length > 0 ? { transcript: frame.transcript } : {}),
    });
  }

  emitSubagentCard(
    view: SubagentView,
    extra: {
      status?: ToolCallStatus;
      background?: boolean;
      receipt?: boolean;
      transcript?: readonly SubagentTranscriptEntry[];
      stats?: Record<string, unknown>;
      text?: string;
    },
  ): void {
    const cardViews = view.splitCard
      ? [view]
      : [...this.host.batch.subagents.values()].filter((v) => v.cardId === view.cardId);
    const isRealId = (v: SubagentView): boolean =>
      !v.splitCard || (v.confirmed && !v.id.startsWith('slot:'));
    const runningIds = cardViews.filter((v) => !v.terminated && isRealId(v)).map((v) => v.id);
    const transcriptIds = cardViews.filter(isRealId).map((v) => v.id);
    const primarySessionFile = cardViews.find(isRealId)?.sessionFile;
    const splitTitle = view.splitCard
      ? (view.title ?? (view.id.startsWith('slot:') ? undefined : view.id))
      : undefined;
    const statsSource =
      view.stats ??
      (extra.stats
        ? {
            totalTokens: num(extra.stats.tokens),
            totalDurationMs: num(extra.stats.durationMs),
            totalToolUseCount: num(extra.stats.toolCount),
          }
        : undefined);
    const hasStats =
      statsSource !== undefined &&
      (statsSource.totalTokens !== undefined ||
        statsSource.totalDurationMs !== undefined ||
        statsSource.totalToolUseCount !== undefined);
    const subagent: NonNullable<ToolCallContent['subagent']> = {
      ...(view.agentType !== undefined ? { agentType: view.agentType } : {}),
      ...(runningIds.length > 0 ? { ids: runningIds } : {}),
      ...(transcriptIds.length > 0 ? { transcriptIds } : {}),
      ...(primarySessionFile !== undefined ? { sessionFile: primarySessionFile } : {}),
      ...(view.model !== undefined
        ? { model: view.model, modelSource: view.modelSource ?? ('engine' as const) }
        : {}),
      ...(hasStats
        ? {
            stats: {
              ...(statsSource.totalTokens !== undefined ? { totalTokens: statsSource.totalTokens } : {}),
              ...(statsSource.totalDurationMs !== undefined
                ? { totalDurationMs: statsSource.totalDurationMs }
                : {}),
              ...(statsSource.totalToolUseCount !== undefined
                ? { totalToolUseCount: statsSource.totalToolUseCount }
                : {}),
            },
          }
        : {}),
      ...(view.splitCard && view.runEpoch !== undefined ? { runEpoch: view.runEpoch } : {}),
      ...(view.resultSource !== undefined ? { resultSource: view.resultSource } : {}),
    };
    const progress: NonNullable<ToolCallContent['progress']> = {
      ...(view.line ? { line: view.line } : {}),
      ...(extra.transcript && extra.transcript.length > 0 ? { transcript: [...extra.transcript] } : {}),
    };
    const hasProgress = Object.keys(progress).length > 0;
    const text = view.resultText ?? extra.text;
    const content = buildToolContent({
      ...(view.taskPrompt !== undefined ? { taskPrompt: view.taskPrompt } : {}),
      ...(view.taskPromptTruncated !== undefined ? { taskPromptTruncated: view.taskPromptTruncated } : {}),
      ...(Object.keys(subagent).length > 0 ? { subagent } : {}),
      ...(hasProgress || view.splitCard ? { progress } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(extra.background !== undefined ? { background: extra.background } : {}),
      ...(extra.receipt !== undefined ? { receipt: extra.receipt } : {}),
    });
    const existingCard = this.cardKernel.getCard(view.cardId);
    const isTerminalExtra =
      extra.status === 'completed' || extra.status === 'failed' || extra.status === 'canceled';
    const isReopenEpoch =
      view.splitCard &&
      existingCard !== undefined &&
      existingCard.status !== 'in_progress' &&
      view.runEpoch !== undefined &&
      view.runEpoch > (existingCard.runEpoch ?? 0);
    const phase: 'opened' | 'progress' | 'settled' = isTerminalExtra
      ? 'settled'
      : !existingCard || isReopenEpoch
        ? 'opened'
        : 'progress';
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase,
      toolCallId: view.cardId,
      turnId: view.turnId,
      subagentId: view.id,
      ...(isTerminalExtra ? { status: extra.status as 'completed' | 'failed' | 'canceled' } : {}),
      ...(splitTitle !== undefined ? { title: splitTitle } : {}),
      ...(subagent.agentType !== undefined ? { agentType: subagent.agentType } : {}),
      ...(subagent.model !== undefined
        ? { model: subagent.model, modelSource: subagent.modelSource ?? 'engine' }
        : {}),
      ...(subagent.ids ? { ids: subagent.ids } : {}),
      ...(subagent.transcriptIds ? { transcriptIds: subagent.transcriptIds } : {}),
      ...(subagent.sessionFile !== undefined ? { sessionFile: subagent.sessionFile } : {}),
      ...(subagent.stats ? { stats: subagent.stats } : {}),
      ...(subagent.runEpoch !== undefined ? { runEpoch: subagent.runEpoch } : {}),
      ...(subagent.resultSource !== undefined ? { resultSource: subagent.resultSource } : {}),
      ...(view.taskPrompt !== undefined ? { taskPrompt: view.taskPrompt } : {}),
      ...(view.taskPromptTruncated !== undefined ? { taskPromptTruncated: view.taskPromptTruncated } : {}),
      ...(view.line ? { line: view.line } : {}),
      ...(extra.transcript && extra.transcript.length > 0 ? { transcript: extra.transcript } : {}),
      ...(text !== undefined ? { summary: text } : {}),
      ...(extra.background !== undefined ? { isBackground: extra.background } : {}),
      ...(extra.receipt !== undefined ? { receipt: extra.receipt } : {}),
      emitFrame: false,
    });
    this.host.emitTaskToolCard({
      turnId: view.turnId,
      toolCallId: view.cardId,
      ...(splitTitle !== undefined ? { title: splitTitle } : {}),
      ...(extra.status !== undefined ? { status: extra.status } : {}),
      ...(content !== undefined ? { content } : {}),
    });
  }
}
