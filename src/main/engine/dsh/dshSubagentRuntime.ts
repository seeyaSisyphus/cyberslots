/**
 * dshSubagentRuntime — DSH 子代理派发认领、子会话实时流、结算补明细与累计用量台账。
 *
 * 把 `DshAdapter` 中的 `subagents` / `pendingSubagents` / `childStreams` /
 * `childUsageTotals` 及其全套生命周期收口为独立运行时模块；父适配器的工作流协调器
 * 也复用本模块提供的 `bookChildUsage` / `childTotalTokens`。
 */

import { pickStructuredEditPayload } from '@shared/subagentEditExtract';
import { compatAudit } from '../compatAudit';
import {
  reportProtocolIssue,
  SubagentCardKernelController,
  type SubagentCardKernelProfile,
} from '../ir';
import { SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { buildToolContent, type ToolCardFrame } from '../toolCard';
import { dshPatchCardParts } from './dshPatchCard';
import type { DshServerHost } from './DshServerHost';
import type { DshSubagentBackground } from './DshSubagentBackground';
import { dshSubagentClaimCard } from './dshSubagentCard';
import { dshSubagentToolCallMeta } from './dshTranscript';
import {
  jobSettlementStatus,
  normalizeSubagentMode,
  subagentSettlementStatus,
  type DshModelSelection,
  type DshNormalizedEvent,
  type DshSubagentDetail,
} from './protocol';

/** 一次子代理派发的台账（父流上 tool/call ↔ subagent/catalog ↔ 结算通知的缝合点）。 */
export interface DshSubagentView {
  /** 父会话里的派发工具卡 id（`tool/call` 的 callId）—— 一切 upsert 都打到这张卡。 */
  callId: string;
  /** 派发描述（tool/call 的 `description` 入参）—— 卡标题、与 catalog 的关联键。 */
  label: string;
  /** 引擎侧同级唯一子代理名（catalog v3 的 `name`；0.2.2-alpha.3 起）。 */
  name?: string;
  /** 派发时的回合（开卡时定格：子代理卡跨回合存活，收卡要回到原回合）。 */
  turnId: number;
  /** 已收终态（幂等闸：迟到帧不得把终态翻回去）。 */
  settled: boolean;
}

/** 一个子代理的**子会话实时流**状态。 */
export interface DshChildStreamState {
  /** 父卡 id（一切 upsert 的目标；开流时定格）。 */
  callId: string;
  /** 共享件过程流组装器（emit → 本卡的 `content.progress` upsert）。 */
  stream: SubagentStream;
  /** 退订句柄（宿主重连会自动重开本流；收卡时退订即关）。 */
  unsub: () => void;
  /** 断线重连补档去重。 */
  lastSeq: number;
  /** 双通道防双显：本段（attempt）是否已收到增量。 */
  deltaSeen: boolean;
  thinkDeltaSeen: boolean;
  /** 活跃 attempt 的增量台账（与父流 `liveAttempt` 同策）。 */
  attemptId: string | undefined;
  attemptText: string;
  attemptThinking: string;
  /** 是否向卡面落过过程条目 —— 结算补明细据此跳过 transcript/line。 */
  sawEntries: boolean;
  /** 已关（尾条冲刷后置位；此后任何迟到帧不得再 upsert）。 */
  closed: boolean;
}

/** 已开卡、等待 `subagent/catalog` 认领的派发。 */
export interface DshPendingSubagent {
  callId: string;
  label: string;
  turnId: number;
}

/** 一次子会话累计差记账传给 `turnUsage` / `backgroundUsage` 的元数据选项。 */
export interface DshChildUsageAccOpts {
  calls?: number;
  callsEstimated?: boolean;
  toolCalls?: number;
  model?: string;
}

/** 一批子会话自耗四桶增量（传给 `TurnUsageAccumulator.addRaw`）。 */
export interface DshChildUsageBuckets {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface DshSubagentRuntimeHost {
  subscribeSubagent: DshServerHost['subscribeSubagent'];
  isDisposed: () => boolean;
  getSessionId: () => string;
  getTurnId: () => number;
  isTurnRunning: () => boolean;
  emitToolOpen: (frame: ToolCardFrame) => void;
  emitToolSettle: (frame: ToolCardFrame) => void;
  registerBg: (id: string, opts: { title: string }) => void;
  railSubagentStart: (id: string, label: string) => void;
  subagentBg: Pick<DshSubagentBackground, 'register' | 'settle' | 'onTurnBoundary' | 'settleJobNotice'>;
  addTurnUsage: (raw: DshChildUsageBuckets, opts: DshChildUsageAccOpts) => void;
  addBackgroundUsage: (raw: DshChildUsageBuckets, opts: DshChildUsageAccOpts) => void;
  hydrateSubagent: (childId: string, callId: string, opts?: { skipProgress?: boolean; usageOnly?: boolean }) => Promise<void>;
  subagentCardProfile?: SubagentCardKernelProfile;
}

/** continuable 派发回执：`started subagent <name>`（或旧版 `<childId>`）。 */
const SUBAGENT_CREATED_RE = /^started subagent (\S+)$/;
/** 后台 one-shot 作业回执：jobId 是后台任务账本 id（不是子会话 id）。 */
const SUBAGENT_BACKGROUND_RE = /^started background subagent job (\S+)$/;
/** 前台（`run_in_background: false`）派发回执。 */
const SUBAGENT_FOREGROUND_RE = /^started foreground subagent /;
/** 旧版 `started subagent <childId>` 的 UUID 形态判据。 */
const SUBAGENT_LEGACY_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class DshSubagentRuntime {
  /** 已认领的子代理（childId → 派发视图）。 */
  readonly subagents = new Map<string, DshSubagentView>();
  /** 已开卡、尚未收到 catalog 认领的子代理派发队列。 */
  readonly pendingSubagents: DshPendingSubagent[] = [];
  /** 在途子会话实时流（childId → 状态）。 */
  private readonly childStreams = new Map<string, DshChildStreamState>();
  /** 每个子会话已入账的**累计**自耗用量快照（普通子代理与 workflow 成员共用）。 */
  private readonly childUsageTotals = new Map<
    string,
    { input: number; cacheRead: number; cacheWrite: number; output: number; calls: number; toolCalls: number }
  >();

  readonly cardKernel: SubagentCardKernelController;

  constructor(private readonly host: DshSubagentRuntimeHost) {
    this.cardKernel = new SubagentCardKernelController(
      host.subagentCardProfile ?? {
        cardMode: 'snapshot',
        closeDebounceMs: 0,
        splitCardsSupported: false,
      },
      (frame) => {
        if (frame.kind !== 'tool.upsert' || frame.status === 'in_progress') return;
        const text = frame.content?.text;
        this.host.emitToolSettle({
          turnId: frame.turnId,
          toolCallId: frame.toolCallId,
          status: frame.status,
          content: buildToolContent({
            background: false,
            receipt: false,
            ...(text ? { text } : {}),
          }),
        });
      },
    );
  }

  /** 记录一张新开的子代理派发卡，等待 `subagent/catalog` 按 label 认领。 */
  recordPending(entry: DshPendingSubagent): void {
    this.pendingSubagents.push(entry);
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'opened',
      toolCallId: entry.callId,
      turnId: entry.turnId,
      title: entry.label,
      emitFrame: false,
    });
  }

  /** `subagent/catalog` 认领等待队列里的派发卡 + 按 `mode` 开子会话实时流（detached 标记同步补发）。 */
  attachSubagentCatalog(childId: string, label: string | undefined, mode: string, name?: string): void {
    const at = label === undefined ? -1 : this.pendingSubagents.findIndex((p) => p.label === label);
    const pending = at >= 0 ? this.pendingSubagents[at] : undefined;
    if (!pending) {
      const auditKey = this.pendingSubagents.length === 0
        ? 'subagent/catalog:no-pending-call'
        : 'subagent/catalog:unclaimed';
      reportProtocolIssue({ kind: 'unknown', engine: 'dsh', detail: auditKey, raw: { childId, label, mode } });
      return;
    }
    this.pendingSubagents.splice(at, 1);
    this.subagents.set(childId, {
      callId: pending.callId,
      label: pending.label,
      name,
      turnId: pending.turnId,
      settled: false,
    });
    if (mode !== 'one-shot') this.host.subagentBg.register(childId, pending.label);
    const frame = dshSubagentClaimCard(pending.turnId, pending.callId, name, mode);
    if (frame) this.host.emitToolOpen(frame);
    if (mode !== 'external') this.startChildStream(childId, pending.callId, mode);
  }

  /**
   * 子代理派发的工具结果。
   * @returns 是否已由子代理路径消费（true = 调用方不再走普通工具卡）。
   */
  settleSubagentDispatch(callId: string, text: string, isError: boolean): boolean {
    if (!callId) return false;
    const view = this.entryByCallId(callId)?.view;
    if (!view && !this.pendingSubagents.some((p) => p.callId === callId)) return false;
    const body = text.trim();
    const backgroundJob = SUBAGENT_BACKGROUND_RE.exec(body);
    if (backgroundJob) {
      this.host.registerBg(backgroundJob[1]!, { title: view?.label ?? 'background subagent' });
      this.host.railSubagentStart(backgroundJob[1]!, view?.label ?? 'background subagent');
      this.host.emitToolOpen({
        turnId: view?.turnId ?? this.host.getTurnId(),
        toolCallId: callId,
        content: buildToolContent({ receipt: true, text }),
      });
      return true;
    }
    const continuable = SUBAGENT_CREATED_RE.exec(body);
    if (continuable || SUBAGENT_FOREGROUND_RE.test(body)) {
      const legacyId = continuable?.[1];
      if (legacyId && view === undefined && SUBAGENT_LEGACY_ID_RE.test(legacyId)) {
        this.host.subagentBg.register(legacyId, 'background subagent');
      }
      this.host.emitToolOpen({
        turnId: view?.turnId ?? this.host.getTurnId(),
        toolCallId: callId,
        content: buildToolContent({ receipt: true, text }),
      });
      return true;
    }
    this.settleSubagentByCallId(callId, isError ? 'failed' : 'completed', text);
    return true;
  }

  /** 子代理终态（结算通知）：收卡 + 落结果正文（`text` 已剥宿主信封）。 */
  settleSubagent(childId: string, summary: string, text: string): void {
    this.host.subagentBg.settle(childId);
    const view = this.subagents.get(childId);
    if (!view) {
      reportProtocolIssue({ kind: 'unknown', engine: 'dsh', detail: 'subagent-settled:unknown-child', raw: { childId, summary } });
      return;
    }
    const status = subagentSettlementStatus(summary);
    const body = text || summary;
    this.settleSubagentByCallId(view.callId, status === 'completed' ? 'completed' : status === 'canceled' ? 'canceled' : 'failed', body);
  }

  /** 后台**作业**结算通知（`tool-jobs`）：按 summary 的 `subagent <label>` 段回找卡片。 */
  settleJobNotice(summary: string, text?: string): void {
    const status = jobSettlementStatus(summary);
    if (!status || status === 'running') return;
    this.host.subagentBg.settleJobNotice(text);
    const view = [...this.subagents.values()].find((v) => !v.settled && summary.includes(v.label));
    if (!view) return;
    this.settleSubagentByCallId(
      view.callId,
      status === 'completed' ? 'completed' : status === 'canceled' ? 'canceled' : 'failed',
      '',
    );
  }

  /** 把子会话的自耗用量按**累计差**入账（普通子代理与 workflow 成员共用）。 */
  bookChildUsage(
    childId: string,
    detail: DshSubagentDetail,
    lane: 'turn-or-background' | 'background',
  ): void {
    const usage = detail.usage;
    const cur = {
      input: usage?.input ?? 0,
      cacheRead: usage?.cacheRead ?? 0,
      cacheWrite: usage?.cacheWrite ?? 0,
      output: usage?.output ?? 0,
      calls: detail.calls ?? 0,
      toolCalls: detail.toolCalls ?? 0,
    };
    const prev = this.childUsageTotals.get(childId);
    const curTotal = cur.input + cur.cacheRead + cur.cacheWrite + cur.output;
    const prevTotal = prev ? prev.input + prev.cacheRead + prev.cacheWrite + prev.output : 0;
    const reset = prev ? curTotal < prevTotal && cur.input < prev.input && cur.output < prev.output : false;
    const delta = reset || !prev
      ? cur
      : {
          input: Math.max(0, cur.input - prev.input),
          cacheRead: Math.max(0, cur.cacheRead - prev.cacheRead),
          cacheWrite: Math.max(0, cur.cacheWrite - prev.cacheWrite),
          output: Math.max(0, cur.output - prev.output),
          calls: Math.max(0, cur.calls - prev.calls),
          toolCalls: Math.max(0, cur.toolCalls - prev.toolCalls),
        };
    this.childUsageTotals.set(childId, cur);
    const estimatedCalls = detail.calls === undefined && !prev ? 1 : 0;
    const calls = delta.calls + estimatedCalls;
    if (delta.input + delta.cacheRead + delta.cacheWrite + delta.output <= 0 && calls <= 0 && delta.toolCalls <= 0) return;
    const opts: DshChildUsageAccOpts = {
      ...(calls > 0 ? { calls } : {}),
      ...(estimatedCalls > 0 ? { callsEstimated: true } : {}),
      ...(delta.toolCalls > 0 ? { toolCalls: delta.toolCalls } : {}),
      ...(detail.model !== undefined ? { model: detail.model } : {}),
    };
    if (lane === 'background') {
      this.host.addBackgroundUsage(delta, opts);
      return;
    }
    const view = this.subagents.get(childId);
    if (this.host.isTurnRunning() && view && view.turnId === this.host.getTurnId()) {
      this.host.addTurnUsage(delta, opts);
      return;
    }
    this.host.addBackgroundUsage(delta, opts);
  }

  /** 子会话**已入账**的累计 token（四桶求和）—— 卡面读数与 run 收尾共用。 */
  childTotalTokens(childId: string): number {
    const t = this.childUsageTotals.get(childId);
    if (!t) return 0;
    return t.input + t.cacheRead + t.cacheWrite + t.output;
  }

  /** 关停全部子会话实时流并清空累计用量台账（供宿主 dispose）。 */
  disposeAll(): void {
    for (const childId of [...this.childStreams.keys()]) this.stopChildStream(childId);
    this.childUsageTotals.clear();
    this.cardKernel.submit({ kind: 'subagent.control', op: 'reset' });
  }

  /** 开一个子代理的**子会话实时流**（认领时调用一次）。 */
  private startChildStream(childId: string, callId: string, mode: string): void {
    if (this.host.isDisposed() || this.childStreams.has(childId)) return;
    const stream = new SubagentStream({
      emit: (frame) => {
        const cur = this.childStreams.get(childId);
        if (cur) this.emitChildFrame(childId, cur, frame);
      },
    });
    const state: DshChildStreamState = {
      callId,
      stream,
      unsub: () => {},
      lastSeq: -1,
      deltaSeen: false,
      thinkDeltaSeen: false,
      attemptId: undefined,
      attemptText: '',
      attemptThinking: '',
      sawEntries: false,
      closed: false,
    };
    // Register state before subscribing so synchronous initial events are never dropped
    this.childStreams.set(childId, state);
    state.unsub = this.host.subscribeSubagent(
      this.host.getSessionId(),
      childId,
      normalizeSubagentMode(mode),
      (evt) => this.onChildEvent(childId, evt),
    );
  }

  /** 收一个子代理流：退订 → 先冲刷尾条再停表 → 置关闸。 */
  private stopChildStream(childId: string): void {
    const state = this.childStreams.get(childId);
    if (!state) return;
    this.childStreams.delete(childId);
    state.unsub();
    state.stream.close();
    state.closed = true;
  }

  /** 子流一帧进度 → 父卡 `content.progress` upsert（唯一出口，含 sawEntries 记账）。 */
  private emitChildFrame(childId: string, state: DshChildStreamState, frame: SubagentProgressFrame): void {
    if (state.closed || this.host.isDisposed()) return;
    if (frame.transcript?.length) state.sawEntries = true;
    const turnId = this.subagents.get(childId)?.turnId ?? this.host.getTurnId();
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'progress',
      toolCallId: state.callId,
      turnId,
      ...(frame.line !== undefined ? { line: frame.line } : {}),
      ...(frame.transcript ? { transcript: frame.transcript } : {}),
      emitFrame: false,
    });
    this.host.emitToolOpen({
      turnId,
      toolCallId: state.callId,
      content: buildToolContent({ progress: frame }),
    });
  }

  /** 子会话流事件 → 卡面与后台计次。 */
  private onChildEvent(childId: string, evt: DshNormalizedEvent): void {
    const state = this.childStreams.get(childId);
    if (!state || state.closed || this.host.isDisposed()) return;
    const seq = 'seq' in evt ? evt.seq : undefined;
    if (seq !== undefined) {
      if (seq <= state.lastSeq) return;
      state.lastSeq = seq;
    }
    this.host.subagentBg.onTurnBoundary(childId, evt.kind);
    switch (evt.kind) {
      case 'followSnapshot': {
        if (evt.modelSelection) this.emitChildModel(childId, state, evt.modelSelection);
        if (state.lastSeq >= 0) {
          for (const e of evt.events) this.onChildEvent(childId, e);
        } else {
          for (const e of evt.events) {
            if (e.kind === 'assistantBaseline') this.onChildEvent(childId, e);
          }
        }
        if (evt.cursor > state.lastSeq) state.lastSeq = evt.cursor;
        return;
      }
      case 'textDelta': {
        if (evt.attemptId && evt.attemptId !== state.attemptId) {
          state.attemptId = evt.attemptId;
          state.attemptText = '';
          state.attemptThinking = '';
        }
        state.deltaSeen = true;
        state.attemptText += evt.text;
        state.stream.pushText(evt.text);
        return;
      }
      case 'thinkingDelta': {
        if (evt.attemptId && evt.attemptId !== state.attemptId) {
          state.attemptId = evt.attemptId;
          state.attemptText = '';
          state.attemptThinking = '';
        }
        state.thinkDeltaSeen = true;
        state.attemptThinking += evt.text;
        state.stream.pushThink(evt.text);
        return;
      }
      case 'assistantBaseline': {
        if (!evt.attemptId) {
          state.attemptId = undefined;
          state.attemptText = '';
          state.attemptThinking = '';
          return;
        }
        if (state.attemptId !== evt.attemptId) {
          state.attemptId = evt.attemptId;
          state.attemptText = '';
          state.attemptThinking = '';
        }
        const text = evt.text ?? '';
        if (text.startsWith(state.attemptText) && text.length > state.attemptText.length) {
          state.stream.pushText(text.slice(state.attemptText.length));
          state.attemptText = text;
        }
        const think = evt.thinking ?? '';
        if (think.startsWith(state.attemptThinking) && think.length > state.attemptThinking.length) {
          state.stream.pushThink(think.slice(state.attemptThinking.length));
          state.attemptThinking = think;
        }
        return;
      }
      case 'assistantSettled': {
        if (!state.deltaSeen && evt.text) state.stream.pushText(evt.text);
        if (!state.thinkDeltaSeen && evt.thinking) state.stream.pushThink(evt.thinking);
        state.deltaSeen = false;
        state.thinkDeltaSeen = false;
        state.attemptId = undefined;
        state.attemptText = '';
        state.attemptThinking = '';
        return;
      }
      case 'toolCall':
        state.deltaSeen = false;
        state.thinkDeltaSeen = false;
        state.attemptId = undefined;
        state.attemptText = '';
        state.attemptThinking = '';
        state.stream.clearLineSource();
        state.stream.pushToolCall({
          toolCallId: evt.callId,
          toolName: evt.name,
          input: evt.argumentsText,
          ...dshSubagentToolCallMeta(evt.name, evt.argumentsText),
        });
        return;
      case 'toolResult': {
        const editPatch = pickStructuredEditPayload(dshPatchCardParts(evt.meta));
        if (!state.stream.patchTool(evt.callId, { ok: !evt.isError, output: evt.text, ...editPatch })) {
          state.stream.pushToolResult({ toolCallId: evt.callId, output: evt.text, ok: !evt.isError, ...editPatch });
        }
        return;
      }
      case 'streamError': {
        if (evt.sessionId !== childId) return;
        compatAudit.record('dsh', 'rejected-method', 'session/follow(subagent)', evt.message);
        state.closed = true;
        this.stopChildStream(childId);
        return;
      }
      case 'eventsReset':
        return;
      default:
        return;
    }
  }

  /** 路由模型早出（子流快照投影 → 卡面模型徽标）。 */
  private emitChildModel(childId: string, state: DshChildStreamState, sel: DshModelSelection): void {
    if (!sel.provider || !sel.model) return;
    const model = `${sel.provider}/${sel.model}`;
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'meta',
      toolCallId: state.callId,
      model,
      modelSource: 'engine',
      emitFrame: false,
    });
    this.host.emitToolOpen({
      turnId: this.subagents.get(childId)?.turnId ?? this.host.getTurnId(),
      toolCallId: state.callId,
      content: buildToolContent({ subagent: { model, modelSource: 'engine' } }),
    });
  }

  /** 收一张子代理卡：终态 + 结果正文 + 补明细。 */
  private settleSubagentByCallId(callId: string, status: 'completed' | 'failed' | 'canceled', text: string): void {
    const childId = this.entryByCallId(callId)?.childId;
    const view = this.entryByCallId(callId)?.view;
    if (view?.settled) {
      if (childId) {
        void this.host.hydrateSubagent(childId, callId, { skipProgress: true, usageOnly: true }).catch(() => undefined);
      }
      return;
    }
    if (view) view.settled = true;
    else {
      const at = this.pendingSubagents.findIndex((p) => p.callId === callId);
      if (at < 0) return;
      this.pendingSubagents.splice(at, 1);
    }
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'settled',
      toolCallId: callId,
      turnId: view?.turnId ?? this.host.getTurnId(),
      status,
      ...(text ? { summary: text } : {}),
      isBackground: false,
      receipt: false,
      immediate: true,
    });
    if (childId) {
      const state = this.childStreams.get(childId);
      this.stopChildStream(childId);
      const streamed = state?.sawEntries === true;
      void this.host.hydrateSubagent(childId, callId, { skipProgress: streamed }).catch(() => undefined);
    }
  }

  /** 按派发卡 id 找已认领台账项（未认领返回 undefined）。 */
  private entryByCallId(callId: string): { childId: string; view: DshSubagentView } | undefined {
    for (const [childId, view] of this.subagents) if (view.callId === callId) return { childId, view };
  }
}
