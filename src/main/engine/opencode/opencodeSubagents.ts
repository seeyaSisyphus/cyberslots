/**
 * opencodeSubagents — opencode 子会话实时订阅、过程流归并、子代理自耗用量与卡面结算。
 *
 * 从 `OpencodeAdapter` 抽出的独立子代理运行时：持有子会话台账（`childSessions` /
 * `childUnsubs`）、后台任务卡台账（`bgTaskCards`）、跨终态存活的自报模型与累计用量
 * （`childModels` / `childUsage`），以及 v2 子会话 SSE 投影与 synthetic 终态结算。
 */

import type { ToolCallContent, ToolCallStatus } from '@shared/types';
import {
  SubagentCardKernelController,
  type CanonicalFrameSink,
  type DialectCensusTracker,
  type SubagentCardKernelProfile,
  type WireDecodeResult,
} from '../ir';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { ThinkSplitter } from '../thinkSplitter';
import { buildToolContent } from '../toolCard';
import { addBreakdown, bucketsToBreakdown, type UsageBreakdown } from '../turnUsage';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { OpencodeEventHub, OpencodeSseEvent } from './OpencodeEventHub';
import { SUBAGENT_TOOL, mapToolKind, stripSubagentEnvelope } from './opencodeFrames';
import {
  decodeOpencodeInboundSse,
  type OpencodeDecodedFormEvent,
  type OpencodeDecodedPermissionAsked,
  type OpencodeDecodedSseEvent,
  type OpencodeDecodedSyntheticPayload,
  type OpencodeTokenBucket,
} from './opencodeWireDecoder';
export interface ChildSubagentView {
  toolCallId: string;
  splitter: ThinkSplitter;
  stream: SubagentStream;
  model?: string;
  agentType?: string;
  lastUsage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  sawStepUsage?: boolean;
  stepStartMs?: number;
}

export interface BgTaskCardEntry {
  desc: string | undefined;
  childId: string | undefined;
  turnId: number;
  settled: boolean;
}

export interface OpencodeSubagentsHost {
  getDirectory: () => string;
  getSessionId: () => string;
  getTurnId: () => number;
  getTurnStartedAt: () => number;
  isDisposed: () => boolean;
  subscribeHub: OpencodeEventHub['subscribe'];
  readonly toolCards: ToolCardController;
  readonly emitFrame: CanonicalFrameSink;
  readonly applyDecodeResult?: (result: WireDecodeResult) => void;
  readonly census?: DialectCensusTracker;
  emitToolSingle: (frame: {
    turnId: number;
    toolCallId: string;
    title?: string;
    toolName?: string;
    toolKind?: string;
    status: ToolCallStatus;
    content?: ToolCallContent;
  }) => void;
  registerBg: (id: string, opts: { title?: string }) => void;
  settleBg: (opts: { key: string; title?: string; onUnderflow: 'ignore' }) => void;
  addTurnUsage: (raw: { input: number; cacheRead: number; cacheWrite: number; output: number }, opts: { calls: number; model?: string }) => void;
  addBackgroundUsage: (raw: { input: number; cacheRead: number; cacheWrite: number; output: number }, opts: { calls: number; model?: string }) => void;
  addBackgroundDurationMs: (ms: number) => void;
  markStepUsage: () => void;
  onChildPermissionAsked: (childSessionId: string, permission: OpencodeDecodedPermissionAsked) => void;
  onChildFormEvent: (childSessionId: string, event: OpencodeDecodedFormEvent) => void;
  onSseTap?: (event: { type: string; data: Record<string, unknown> }) => void;
  subagentCardProfile?: SubagentCardKernelProfile;
}
export class OpencodeSubagents {
  readonly childSessions = new Map<string, ChildSubagentView>();
  readonly childUnsubs = new Map<string, () => void>();
  readonly openedChildCards = new Set<string>();
  readonly childCardTurn = new Map<string, number>();
  readonly bgTaskCards = new Map<string, BgTaskCardEntry>();
  /** 跨 releaseChild 存活（父卡终态帧常晚到）。 */
  readonly childModels = new Map<string, string>();
  readonly childUsage = new Map<string, { b: UsageBreakdown; calls: number; model?: string }>();
  /** 子会话 parentID 待用锚点（`session.created` announce）。 */
  readonly pendingChildIds = new Map<string, string>();
  readonly cardKernel: SubagentCardKernelController;

  constructor(private readonly host: OpencodeSubagentsHost) {
    this.cardKernel = new SubagentCardKernelController(
      host.subagentCardProfile ?? {
        cardMode: 'patch',
        closeDebounceMs: 0,
        splitCardsSupported: false,
        emitCancelOnInterrupt: true,
      },
      (frame) => {
        if (frame.kind !== 'tool.upsert') return;
        if (frame.status === 'in_progress') {
          this.host.toolCards.emitOpen({
            turnId: frame.turnId,
            toolCallId: frame.toolCallId,
            mode: frame.mode ?? 'patch',
            ...(frame.title !== undefined ? { title: frame.title } : {}),
            ...(frame.toolName !== undefined ? { toolName: frame.toolName } : {}),
            ...(frame.toolKind !== undefined ? { toolKind: frame.toolKind } : {}),
            status: 'in_progress',
            ...(frame.content !== undefined ? { content: frame.content } : {}),
          });
          return;
        }
        this.host.emitToolSingle({
          turnId: frame.turnId,
          toolCallId: frame.toolCallId,
          ...(frame.title !== undefined ? { title: frame.title } : {}),
          ...(frame.toolName !== undefined ? { toolName: frame.toolName } : {}),
          ...(frame.toolKind !== undefined ? { toolKind: frame.toolKind } : {}),
          status: frame.status ?? 'completed',
          ...(frame.content !== undefined ? { content: frame.content } : {}),
        });
      },
    );
  }

  /** 登记一张刚开出的父任务卡（幂等；返回是否本次首开）。 */
  markOpened(callId: string, turnId: number): boolean {
    if (this.openedChildCards.has(callId)) return false;
    this.openedChildCards.add(callId);
    this.childCardTurn.set(callId, turnId);
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'opened',
      toolCallId: callId,
      turnId,
      toolName: SUBAGENT_TOOL,
      emitFrame: false,
    });
    return true;
  }

  /** 子会话订阅（幂等）。 */
  subscribeChild(childSessionId: string, toolCallId: string, agentType?: string): void {
    if (this.childSessions.has(childSessionId)) return;
    const view: ChildSubagentView = {
      toolCallId,
      splitter: new ThinkSplitter(),
      stream: new SubagentStream({ emit: (frame) => this.emitChildProgress(toolCallId, frame) }),
      agentType,
    };
    this.childSessions.set(childSessionId, view);
    this.pendingChildIds.delete(childSessionId);
    this.childUnsubs.set(
      childSessionId,
      this.host.subscribeHub(this.host.getDirectory(), childSessionId, (evt) => this.onChildSse(childSessionId, view, evt)),
    );
    log.info('engine.opencode', 'subscribed child session for subagent transcript', { childSessionId, toolCallId });
  }

  /** 子会话收摊唯一出口：冲刷尾段 → 退订 → 摘账 → 必要时收后台卡。幂等。 */
  releaseChild(childId: string, opts?: { flushTail?: boolean }): void {
    const view = this.childSessions.get(childId);
    if (!view) {
      this.childUnsubs.get(childId)?.();
      this.childUnsubs.delete(childId);
      return;
    }
    if (opts?.flushTail !== false) {
      for (const seg of view.splitter.flush()) {
        this.pushChildSeg(view, seg.kind === 'thinking' ? 'think' : 'text', seg.text);
      }
      view.stream.flushIfDirty();
    }
    view.stream.cancel();
    this.childUnsubs.get(childId)?.();
    this.childUnsubs.delete(childId);
    this.childSessions.delete(childId);
    if (!this.host.isDisposed()) {
      const meta = this.bgTaskCards.get(view.toolCallId);
      if (meta && !meta.settled) {
        meta.settled = true;
        this.host.settleBg({ key: view.toolCallId, title: meta.desc, onUnderflow: 'ignore' });
        const subagentMeta = this.subagentMetaFor(view.toolCallId, childId);
        this.cardKernel.submit({
          kind: 'subagent.signal',
          phase: 'settled',
          toolCallId: view.toolCallId,
          turnId: meta.turnId,
          title: meta.desc?.trim() || SUBAGENT_TOOL,
          toolName: SUBAGENT_TOOL,
          status: 'completed',
          summary: L('子代理已结束（结果随后自动汇报）', 'Subagent finished (result follows)'),
          receipt: false,
          isBackground: false,
          immediate: true,
          ...(subagentMeta.model ? { model: subagentMeta.model, modelSource: subagentMeta.modelSource ?? 'engine' } : {}),
          ...(subagentMeta.stats ? { stats: subagentMeta.stats } : {}),
        });
      }
    }
  }

  /** 子会话 SSE 事件 → 父卡过程流 / 子代理用量 / 权限与表单转发。 */
  onChildSse(childSessionId: string, view: ChildSubagentView, evt: OpencodeSseEvent): void {
    if (this.childSessions.get(childSessionId) !== view) return;
    // 录制器旁路：只读透传子会话原始 SSE，不改 evt，也不允许旁路抛错阻断子会话消费。
    try {
      this.host.onSseTap?.({ type: evt.type, data: (evt.data ?? {}) as Record<string, unknown> });
    } catch {
      /* 采集是旁路：失败不许影响真实事件处理 */
    }
    const outcome = decodeOpencodeInboundSse(evt, {
      census: this.host.census,
      isChild: true,
    });
    this.host.applyDecodeResult?.(outcome.result);
    const e = outcome.event;
    switch (e.kind) {
      case 'session.text.delta': {
        if (!e.delta) return;
        for (const seg of view.splitter.push(e.delta)) {
          this.pushChildSeg(view, seg.kind === 'thinking' ? 'think' : 'text', seg.text);
        }
        return;
      }
      case 'session.reasoning.delta': {
        if (e.delta) this.pushChildSeg(view, 'think', e.delta);
        return;
      }
      case 'tool': {
        const te = e.event;
        const callId = te.callId;
        if (!callId) return;
        if (te.kind === 'session.tool.input.started') {
          const name = te.rawName ?? 'tool';
          view.stream.pushToolCall({ toolCallId: callId, text: name, toolKind: mapToolKind(name) });
          return;
        }
        if (te.kind === 'session.tool.called') {
          if (!view.stream.patchTool(callId, {})) {
            view.stream.pushToolCall({ toolCallId: callId, text: te.rawName ?? 'tool', input: te.serializedInput });
          }
          return;
        }
        if (te.kind === 'session.tool.success' || te.kind === 'session.tool.failed') {
          const ok = !te.failed;
          if (!view.stream.patchTool(callId, { output: te.output, ok })) {
            view.stream.pushToolCall({ toolCallId: callId, text: te.rawName ?? 'tool' });
            view.stream.patchTool(callId, { output: te.output, ok });
          }
        }
        return;
      }
      case 'session.model.selected': {
        if (e.model) {
          view.model = e.model;
          this.childModels.set(childSessionId, view.model);
          this.rememberChildModel(view.toolCallId, view.model);
        }
        return;
      }
      case 'session.step.ended': {
        this.addChildStepUsage(view, e.tokens);
        return;
      }
      case 'session.usage.updated': {
        this.addChildCumulativeUsage(view, e.tokens, childSessionId);
        return;
      }
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted':
      case 'session.idle': {
        this.releaseChild(childSessionId);
        return;
      }
      case 'session.created': {
        if (e.agent) view.agentType = e.agent;
        return;
      }
      case 'permission.asked': {
        this.host.onChildPermissionAsked(childSessionId, e.permission);
        return;
      }
      case 'form': {
        this.host.onChildFormEvent(childSessionId, e.event);
        return;
      }
      default:
        return;
    }
  }

  /** 父流 `session.created`：登记子会话模型并绑定首个未绑定后台任务卡（已开订阅补发模型徽标）。 */
  onSessionCreated(ev: Extract<OpencodeDecodedSseEvent, { kind: 'session.created' }>): void {
    const childId = ev.sessionId;
    const parentId = ev.parentId;
    if (ev.model) this.childModels.set(childId, ev.model);
    if (childId && parentId && parentId === this.host.getSessionId()) {
      this.pendingChildIds.set(childId, ev.agent ?? '');
      const existingView = this.childSessions.get(childId);
      for (const [callId, meta] of this.bgTaskCards) {
        if (!meta.childId) {
          meta.childId = childId;
          this.subscribeChild(childId, callId, ev.agent);
          break;
        }
      }
      if (existingView) this.emitChildMeta(existingView.toolCallId, childId);
    }
  }
  private registerBackgroundCard(
    callId: string,
    turnId: number,
    desc: string | undefined,
    childId: string | undefined,
  ): void {
    const existing = this.bgTaskCards.get(callId);
    if (existing) {
      if (childId && !existing.childId) existing.childId = childId;
      return;
    }
    this.host.registerBg(callId, { title: desc });
    this.bgTaskCards.set(callId, { desc, childId, turnId, settled: false });
  }

  /** `session.tool.called` 的后台子代理派发回执卡；命中 background=true 并已 emit 返回 true。 */
  emitBackgroundReceiptIfNeeded(
    callId: string,
    turnId: number,
    name: string,
    input: { description?: string; background: boolean },
    content: ToolCallContent | undefined,
  ): boolean {
    if (!input.background) return false;
    if (this.bgTaskCards.get(callId)?.settled) return true;
    const desc = input.description;
    const childId = this.childIdFor(callId);
    this.registerBackgroundCard(callId, turnId, desc, childId);
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'opened',
      toolCallId: callId,
      turnId,
      title: desc?.trim() || name,
      toolName: name,
      subagentId: childId,
      isBackground: true,
      receipt: true,
      emitFrame: false,
    });
    this.host.toolCards.emitOpen({
      turnId,
      toolCallId: callId,
      mode: 'patch',
      title: desc?.trim() || name,
      toolName: name,
      toolKind: 'task',
      status: 'in_progress',
      content: {
        ...(content ?? {}),
        receipt: true,
        background: true,
        text: desc
          ? L(`已在后台运行，完成后自动汇报 — ${desc}`, `Running in background; will report back when done — ${desc}`)
          : L('已在后台运行，完成后自动汇报', 'Running in background; will report back when done'),
      },
    });
    return true;
  }

  /** `session.tool.success|failed`（name === subagent）：落终态卡并释放前台订阅 / 结算后台台账。 */
  settleToolSubagent(
    callId: string,
    turnId: number,
    name: string,
    settled: { childSessionId?: string; subagentStatus: ToolCallStatus },
    output: string,
    _failed: boolean,
    fallbackTitle?: string,
  ): void {
    const bgMeta = this.bgTaskCards.get(callId);
    if (bgMeta?.settled) return;
    const childId = settled.childSessionId ?? bgMeta?.childId;
    const st = settled.subagentStatus;
    // v2.3.0 起 subagent 恒在后台运行（无 input.background 字段），tool.success 立即返回 status='running'；
    // 在此按后台回执晋级并登记后台账本，保持子会话订阅直到 synthetic/子会话终态到来。
    const promotedToBg = !bgMeta && st === 'in_progress';
    if (promotedToBg) {
      const desc = fallbackTitle && fallbackTitle !== name ? fallbackTitle : undefined;
      if (childId) this.subscribeChild(childId, callId);
      this.registerBackgroundCard(callId, turnId, desc, childId);
    }
    const effectiveBg = bgMeta ?? (promotedToBg ? this.bgTaskCards.get(callId) : undefined);
    const resultText = stripSubagentEnvelope(output);
    const subagentMeta = this.subagentMetaFor(callId, childId);
    const content: ToolCallContent = {
      text: resultText || output,
      ...(promotedToBg ? { receipt: true, background: true } : {}),
      ...(Object.keys(subagentMeta).length ? { subagent: subagentMeta } : {}),
    };
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: st === 'in_progress' ? 'opened' : 'settled',
      toolCallId: callId,
      turnId: effectiveBg?.turnId ?? turnId,
      title: effectiveBg?.desc?.trim() || fallbackTitle || name,
      toolName: name,
      ...(st === 'in_progress' ? {} : { status: st as 'completed' | 'failed' | 'canceled', immediate: true }),
      ...(promotedToBg ? { isBackground: true, receipt: true } : {}),
      ...(subagentMeta.model ? { model: subagentMeta.model, modelSource: subagentMeta.modelSource ?? 'engine' } : {}),
      ...(subagentMeta.stats ? { stats: subagentMeta.stats } : {}),
      summary: resultText || output,
      emitFrame: false,
    });
    this.host.toolCards.emitUpsert({
      turnId: effectiveBg?.turnId ?? turnId,
      toolCallId: callId,
      mode: 'patch',
      title: effectiveBg?.desc?.trim() || fallbackTitle || name,
      toolKind: 'task',
      toolName: name,
      status: st,
      content,
    });
    if (childId && !effectiveBg && st !== 'in_progress') {
      for (const [cid, view] of this.childSessions) {
        if (view.toolCallId === callId || cid === childId) this.releaseChild(cid);
      }
    }
    if (effectiveBg && st !== 'in_progress') {
      effectiveBg.settled = true;
      this.host.settleBg({ key: callId, title: effectiveBg.desc, onUnderflow: 'ignore' });
      if (childId) this.releaseChild(childId);
    }
  }

  /** 子会话 id 查找：已在订阅台账 → `session.created` announce 的待用锚点。 */
  childIdFor(callId: string): string | undefined {
    for (const [childId, view] of this.childSessions) {
      if (view.toolCallId === callId) return childId;
    }
    for (const [childId] of this.pendingChildIds) return childId;
    return undefined;
  }

  /** 子代理终态的合成消息收账（`<subagent sessionID="…" state="…">` 或 v2.3.0 `inbox.enqueued` 元数据）。 */
  settleBackgroundOnSynthetic(ev: OpencodeDecodedSyntheticPayload): void {
    const { text, childId, state } = ev;
    if (!childId || !state) return;
    for (const [callId, meta] of this.bgTaskCards) {
      if (meta.settled || meta.childId !== childId) continue;
      meta.settled = true;
      this.releaseChild(childId);
      this.host.settleBg({ key: callId, title: meta.desc, onUnderflow: 'ignore' });
      const subagentMeta = this.subagentMetaFor(callId, childId);
      this.cardKernel.submit({
        kind: 'subagent.signal',
        phase: 'settled',
        toolCallId: callId,
        turnId: meta.turnId,
        title: meta.desc?.trim() || SUBAGENT_TOOL,
        toolName: SUBAGENT_TOOL,
        status: state === 'completed' ? 'completed' : state === 'error' ? 'failed' : 'canceled',
        summary: stripSubagentEnvelope(text) || text,
        receipt: false,
        isBackground: false,
        immediate: true,
        ...(subagentMeta.model ? { model: subagentMeta.model, modelSource: subagentMeta.modelSource ?? 'engine' } : {}),
        ...(subagentMeta.stats ? { stats: subagentMeta.stats } : {}),
      });
      return;
    }
  }

  /** 子代理元数据（model/stats）单帧下发。 */
  emitChildMeta(toolCallId: string, childId: string | undefined): void {
    if (this.host.isDisposed() || !childId) return;
    if (!this.openedChildCards.has(toolCallId) && !this.bgTaskCards.has(toolCallId)) return;
    const meta = this.subagentMetaFor(toolCallId, childId);
    if (!Object.keys(meta).length) return;
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'meta',
      toolCallId,
      ...(meta.model ? { model: meta.model, modelSource: meta.modelSource ?? 'engine' } : {}),
      ...(meta.stats ? { stats: meta.stats } : {}),
      emitFrame: false,
    });
    this.host.toolCards.emitOpen({
      turnId: this.bgTaskCards.get(toolCallId)?.turnId ?? this.childCardTurn.get(toolCallId) ?? this.host.getTurnId(),
      toolCallId,
      mode: 'patch',
      content: buildToolContent({ subagent: meta }),
    });
  }

  /** 构造子代理卡 `content.subagent` 元数据（模型 + 自耗总 tokens）。 */
  subagentMetaFor(callId: string, childId: string | undefined): NonNullable<ToolCallContent['subagent']> {
    const rec = this.childUsage.get(callId);
    const model = rec?.model ?? (childId ? this.childModels.get(childId) : undefined);
    const cu = rec && rec.calls > 0 ? rec : undefined;
    return {
      ...(model ? { model, modelSource: 'engine' as const } : {}),
      ...(cu ? { stats: { totalTokens: cu.b.inputTokens + cu.b.outputTokens } } : {}),
    };
  }

  /** serve 进程退出：把全部在途后台子代理卡以 canceled 收尾。 */
  interruptBackgroundOnExit(): void {
    for (const [callId, meta] of [...this.bgTaskCards]) {
      this.bgTaskCards.delete(callId);
      if (meta.settled) continue;
      this.cardKernel.submit({
        kind: 'subagent.signal',
        phase: 'cancelled',
        toolCallId: callId,
        turnId: meta.turnId,
        receipt: false,
        isBackground: false,
        summary: L('后台任务随引擎进程停止而中断', 'Background task interrupted: the engine process stopped'),
      });
    }
  }

  /** 销毁全部子会话订阅与台账。 */
  disposeAll(): void {
    for (const childId of [...this.childSessions.keys()]) this.releaseChild(childId, { flushTail: false });
    for (const unsub of this.childUnsubs.values()) unsub();
    this.childUnsubs.clear();
    this.childSessions.clear();
    this.openedChildCards.clear();
    this.childCardTurn.clear();
    this.bgTaskCards.clear();
    this.childModels.clear();
    this.childUsage.clear();
    this.pendingChildIds.clear();
    this.cardKernel.submit({ kind: 'subagent.control', op: 'reset' });
  }

  private ownerTurnOf(toolCallId: string): number {
    return (
      this.bgTaskCards.get(toolCallId)?.turnId ??
      this.childCardTurn.get(toolCallId) ??
      this.cardKernel.getTurnId(toolCallId) ??
      this.host.getTurnId()
    );
  }

  private addChildStepUsage(view: ChildSubagentView, t: OpencodeTokenBucket): void {
    const raw = { input: t.input, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, output: t.output + t.reasoning };
    const ownerTurn = this.ownerTurnOf(view.toolCallId);
    const isCurrentOwner = Boolean(this.host.getTurnStartedAt()) && ownerTurn > 0 && ownerTurn === this.host.getTurnId();
    if (raw.input || raw.cacheRead || raw.cacheWrite || raw.output) {
      view.sawStepUsage = true;
      const now = Date.now();
      let stepDuration = 0;
      if (view.stepStartMs) {
        stepDuration = now - view.stepStartMs;
        if (stepDuration > 0 && isCurrentOwner) {
          this.host.emitFrame({
            kind: 'usage.subagent-duration',
            turnId: ownerTurn,
            durationMs: stepDuration,
          });
        }
      }
      view.stepStartMs = now;
      this.bookChildUsage(view, raw, stepDuration, isCurrentOwner);
      return;
    }
    this.bookChildUsage(view, raw, 0, isCurrentOwner);
  }
  private bookChildUsage(
    view: ChildSubagentView,
    raw: { input: number; cacheRead: number; cacheWrite: number; output: number },
    stepDurationMs = 0,
    isCurrentOwner = Boolean(this.host.getTurnStartedAt()) && this.ownerTurnOf(view.toolCallId) === this.host.getTurnId(),
  ): void {
    if (isCurrentOwner) {
      this.host.addTurnUsage(raw, { calls: 1, model: view.model });
      this.host.markStepUsage();
    } else {
      this.host.addBackgroundUsage(raw, { calls: 1, model: view.model });
      if (stepDurationMs > 0) this.host.addBackgroundDurationMs(stepDurationMs);
      log.info('engine.opencode', 'child usage carried past turn end (will be flushed to ledger)', {
        toolCallId: view.toolCallId,
      });
    }
    const b = bucketsToBreakdown(raw);
    const cur = this.childUsage.get(view.toolCallId) ?? {
      b: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      calls: 0,
    };
    this.childUsage.set(view.toolCallId, {
      b: addBreakdown(cur.b, b),
      calls: cur.calls + 1,
      model: cur.model ?? view.model,
    });
  }

  private rememberChildModel(toolCallId: string, model: string | undefined): void {
    if (!model) return;
    const cur = this.childUsage.get(toolCallId) ?? {
      b: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      calls: 0,
    };
    this.childUsage.set(toolCallId, { ...cur, model });
  }

  private addChildCumulativeUsage(view: ChildSubagentView, t: OpencodeTokenBucket, _childSessionId: string): void {
    const prev = view.lastUsage;
    view.lastUsage = { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite };
    if (!prev || view.sawStepUsage) return;
    const di = Math.max(0, t.input - prev.input);
    const dout = Math.max(0, t.output - prev.output);
    const dr = Math.max(0, t.cacheRead - prev.cacheRead);
    const dw = Math.max(0, t.cacheWrite - prev.cacheWrite);
    if (di || dout || dr || dw) {
      this.bookChildUsage(view, { input: di, cacheRead: dr, cacheWrite: dw, output: dout });
    }
  }

  private pushChildSeg(view: ChildSubagentView, kind: 'text' | 'think', text: string): void {
    const line = text.split(/\r?\n/).filter((l) => l.trim()).pop();
    if (line) view.stream.setLine(line.trim().slice(0, 160));
    view.stream.pushText(text, { line: false, kind });
  }

  private emitChildProgress(toolCallId: string, frame: SubagentProgressFrame): void {
    const ownerTurn = this.ownerTurnOf(toolCallId);
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'progress',
      toolCallId,
      turnId: ownerTurn,
      ...(frame.line !== undefined ? { line: frame.line } : {}),
      ...(frame.transcript ? { transcript: frame.transcript } : {}),
      emitFrame: false,
    });
    this.host.toolCards.emitOpen({
      turnId: ownerTurn,
      toolCallId,
      mode: 'patch',
      content: buildToolContent({ progress: frame }),
    });
  }
}
