/**
 * claudeSubagents — Claude Code 子代理（Task/Agent 工具）过程流/防抖收卡/output_file 增量轮询、
 * 后台任务挂起账本（`BackgroundLedger`）、挂起期用量合账与兜底收回合调度。
 */

import type { SubagentProgressEvent, ToolCallContent, UsageInfo } from '@shared/types';
import { appendBoundedTailWindow, cutDetachedText, detachDisplayText } from '@shared/text';

import { log } from '../../log/logger';
import { BackgroundLedger, type BackgroundStatusSnapshot } from '../backgroundLedger';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { consumeSubagentFallbackText, SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { buildToolContent } from '../toolCard';
import { feedUsage, TurnUsageAccumulator } from '../turnUsage';
import { ClaudeOutputPoller, type PolledOutputRecord } from './claudeOutputPoller';
import {
  AGENT_SETTLE_FALLBACK_MS,
  BG_PENDING_TIMEOUT_MS,
  boundedMapSet,
  boundedSetAdd,
  type ClaudeSubagentCard,
  isSubagentTool,
  lastLine,
  SUBAGENT_CLOSE_DELAY_MS,
  SUBAGENT_EVENTS_EMIT,
  SUBAGENT_EVENTS_MAX,
  SUBAGENT_PROGRESS_LINE_TAIL,
  SUBAGENT_TAIL_EMIT,
  SUBAGENT_TAIL_MAX,
  toSubagentMeta,
} from './claudeWire';
import type { ClaudeDecodedMonitorNotification, ClaudeDecodedSystemEvent } from './claudeWireDecoder';
import {
  SubagentCardKernelController,
  type BackgroundKernelProfile,
  type SubagentCardKernelProfile,
  type UsageKernelProfile,
} from '../ir';

export interface ClaudeSubagentsHost {
  readonly toolCards: ToolCardController;
  getSessionId: () => string;
  getTurnId: () => number;
  isDisposed: () => boolean;
  isTurnActive: () => boolean;
  hasOpenPermissionsOrQuestions?: () => boolean;
  hasInFlightForegroundWork: () => boolean;
  getLastActivityAt: () => number;
  getLastUsage: () => UsageInfo | undefined;
  tryHandleMonitorNotification: (ev: ClaudeDecodedMonitorNotification) => boolean;
  cancelOpenMonitorCards: (onCleanIds: (id: string) => void) => void;
  countAliveMonitors: () => number;
  emitBackgroundStatus: (status: BackgroundStatusSnapshot) => void;
  backgroundProfile?: BackgroundKernelProfile;
  usageProfile?: UsageKernelProfile;
  subagentCardProfile?: SubagentCardKernelProfile;
  /** 本次运行是否启用 CLI `--forward-subagent-text`；启用时不启动 `.output` 文件轮询。 */
  supportsForwardSubagentText?: () => boolean;
  finishTurn: (stopReason: string, startedAt?: number, usage?: UsageInfo, durationMs?: number, emitIdle?: boolean) => void;
}

function subagentMetaSignalFields(meta: ToolCallContent['subagent'] | undefined) {
  return {
    ...(meta?.agentType !== undefined ? { agentType: meta.agentType } : {}),
    ...(meta?.model !== undefined
      ? { model: meta.model, ...(meta.modelSource !== undefined ? { modelSource: meta.modelSource } : {}) }
      : {}),
    ...(meta?.modelsUsed ? { modelsUsed: meta.modelsUsed } : {}),
    ...(meta?.stats ? { stats: meta.stats } : {}),
  };
}

export class ClaudeSubagents {
  readonly turnUsage: TurnUsageAccumulator;
  readonly backgroundUsage: TurnUsageAccumulator;
  heldDurationMs = 0;
  turnHeld = false;
  agentSettleTimer: NodeJS.Timeout | undefined;
  lastUsage: UsageInfo | undefined;

  readonly subagentCards = new Map<string, ClaudeSubagentCard>();
  readonly closedSubagentToolUses = new Map<string, ToolCallContent['subagent']>();
  asyncTaskIds = new Set<string>();
  readonly taskIdToToolUse = new Map<string, string>();
  readonly bgSniffedToolUses = new Set<string>();
  readonly bgTaskToolUses = new Set<string>();
  readonly bgToolTurnIds = new Map<string, number>();
  readonly bgTaskTitles = new Map<string, string>();
  readonly bgReceiptTombstones = new Set<string>();
  readonly pendingClose = new Map<
    string,
    { isError: boolean; summary: string | undefined; turnId: number; timer: NodeJS.Timeout; meta?: ToolCallContent['subagent'] }
  >();
  private readonly drainingTaskNotifications = new Map<string, ClaudeSubagentCard>();
  private readonly poller: ClaudeOutputPoller;

  readonly bg: BackgroundLedger;
  readonly cardKernel: SubagentCardKernelController;

  constructor(private readonly host: ClaudeSubagentsHost) {
    this.poller = new ClaudeOutputPoller({
      isDisposed: () => this.host.isDisposed(),
      onRecord: (toolUseId, rec) => this.handlePolledRecord(toolUseId, rec),
      onReset: (toolUseId) => this.handlePolledReset(toolUseId),
    });
    this.turnUsage = new TurnUsageAccumulator({ profile: host.usageProfile });
    this.backgroundUsage = new TurnUsageAccumulator({ profile: host.usageProfile });
    this.bg = new BackgroundLedger(
      {
        emit: (s) => this.host.emitBackgroundStatus(s),
        log: (message, fields) => log.info('engine.claude', message, { sessionId: this.host.getSessionId(), ...fields }),
      },
      this.host.backgroundProfile ?? { pendingChannel: true, pendingTtlMs: BG_PENDING_TIMEOUT_MS },
    );
    this.cardKernel = new SubagentCardKernelController(
      this.host.subagentCardProfile ?? {
        cardMode: 'patch',
        closeDebounceMs: SUBAGENT_CLOSE_DELAY_MS,
        splitCardsSupported: false,
        boundedClosedMax: 64,
        emitCancelOnInterrupt: true,
      },
      (frame) => {
        if (frame.kind !== 'tool.upsert') return;
        const { kind: _kind, toolName, toolKind, ...rest } = frame;
        const existing = this.host.toolCards.get(frame.toolCallId);
        const cardFrame = {
          ...rest,
          ...(existing ? {} : { toolName, toolKind }),
          mode: frame.mode ?? 'patch',
        };
        if (frame.status === 'in_progress') {
          this.host.toolCards.emitOpen(cardFrame);
        } else {
          this.host.toolCards.emitSingle({ ...cardFrame, status: frame.status ?? 'completed' });
        }
      },
    );
  }

  // --------------------------------------------------- held/background usage

  holdResultUsage(usage: UsageInfo | undefined): void {
    feedUsage(this.turnUsage, usage, {
      mode: 'hold',
      timing: usage?.genMs && usage.genMs > 0 ? { genMs: usage.genMs } : { untimed: 'engine-no-signal' },
    });
  }

  accumulateHeldResult(usage: UsageInfo, durationMs: number | undefined): void {
    this.holdResultUsage(usage);
    this.heldDurationMs += durationMs ?? 0;
  }

  mergeHeldUsage(
    usage: UsageInfo | undefined,
    durationMs: number | undefined,
  ): { usage: UsageInfo | undefined; durationMs: number | undefined } {
    const d = this.heldDurationMs;
    this.heldDurationMs = 0;
    this.holdResultUsage(usage);
    const merged = this.turnUsage.finish();
    const totalDuration = (durationMs ?? 0) + d;
    return { usage: merged, durationMs: totalDuration > 0 ? totalDuration : undefined };
  }

  takeBackgroundUsage(): UsageInfo | undefined {
    const u = this.backgroundUsage.finish();
    this.backgroundUsage.reset();
    return u;
  }

  // -------------------------------------------------------- background ledger

  recordBgToolTurn(id: string, turnId = this.host.getTurnId()): void {
    if (!id || this.bgToolTurnIds.has(id)) return;
    this.bgToolTurnIds.set(id, turnId);
  }

  ownerTurnOf(toolUseId: string): number {
    return (
      this.subagentCards.get(toolUseId)?.turnId ??
      this.bgToolTurnIds.get(toolUseId) ??
      this.cardKernel.getTurnId(toolUseId) ??
      this.host.getTurnId()
    );
  }

  /** 后台任务启动嗅探（started 支路）：主线程 Bash / Agent（Task）入参 run_in_background 或 Monitor。 */
  sniffBackgroundToolUse(id: string, name: string, input: Record<string, unknown>, title: string): void {
    const isMonitor = name.toLowerCase() === 'monitor';
    if (!isMonitor && input.run_in_background !== true) return;
    if (!isMonitor && !/^bash$/i.test(name) && !isSubagentTool(name)) return;
    if (!this.bg.register(id, { title })) return;
    this.bgSniffedToolUses.add(id);
    this.bgTaskToolUses.add(id);
    this.recordBgToolTurn(id);
    this.bgTaskTitles.set(id, title);
    log.info('engine.claude', 'background task start sniffed from tool args', {
      alive: this.bg.alive,
      toolUseId: id,
      monitor: isMonitor || undefined,
    });
  }

  /** 后台任务终态（task_notification = terminated 支路）。 */
  onTaskTerminated(toolUseId: string): void {
    const title = this.bgTaskTitles.get(toolUseId);
    this.bgTaskTitles.delete(toolUseId);
    this.bg.settle({ title, onUnderflow: 'compensate' });
  }

  /** 注入/接续回合开始 = 认领一个待接续结果。 */
  settleBackgroundOnContinuation(): void {
    this.bg.settleOnContinuation();
  }

  /** 账本归零并广播 reset（重 spawn 或用户中止收尾用）。 */
  resetBackgroundLedger(reason: 'spawn' | 'interrupted' = 'spawn'): void {
    const had = this.bg.hasPending();
    this.bg.rollback();
    this.bgTaskTitles.clear();
    this.bgTaskToolUses.clear();
    if (had) log.info('engine.claude', 'background ledger reset', { reason });
  }

  /** 回合收尾快照：是否仍有未完结后台工作（Monitor 仅计活性不计未消停）。 */
  hasBackgroundPending(): boolean {
    if (this.bg.pending > 0) return true;
    const aliveMonitors = this.host.countAliveMonitors();
    return this.bg.alive > aliveMonitors;
  }

  /** system/task_notification → 更新/收掉异步子代理或后台 bash / Monitor 卡。 */
  handleTaskNotification(ev: Extract<ClaudeDecodedSystemEvent, { subtype: 'task_notification' }>): void {
    if (this.host.tryHandleMonitorNotification(ev)) return;
    const taskId = ev.taskId;
    const toolUseId = ev.toolUseId ?? (taskId ? this.taskIdToToolUse.get(taskId) : undefined);
    if (!toolUseId) return;
    const card = this.subagentCards.get(toolUseId);
    if (!ev.summary && card && this.poller.has(toolUseId)) {
      if (this.drainingTaskNotifications.get(toolUseId) === card) return;
      this.drainingTaskNotifications.set(toolUseId, card);
      void this.drainAndFinalizeTaskNotification(toolUseId, ev, taskId, card);
      return;
    }
    this.poller.stop(toolUseId, false);
    this.finalizeTaskNotification(toolUseId, ev, taskId);
  }

  private async drainAndFinalizeTaskNotification(
    toolUseId: string,
    ev: Extract<ClaudeDecodedSystemEvent, { subtype: 'task_notification' }>,
    taskId: string | undefined,
    card: ClaudeSubagentCard,
  ): Promise<void> {
    try {
      await this.poller.stopAndDrain(toolUseId);
    } finally {
      if (this.drainingTaskNotifications.get(toolUseId) === card) {
        this.drainingTaskNotifications.delete(toolUseId);
      }
    }
    if (this.host.isDisposed() || this.subagentCards.get(toolUseId) !== card) return;
    this.finalizeTaskNotification(toolUseId, ev, taskId);
  }

  private finalizeTaskNotification(
    toolUseId: string,
    ev: Extract<ClaudeDecodedSystemEvent, { subtype: 'task_notification' }>,
    taskId: string | undefined,
  ): void {
    this.asyncTaskIds.delete(toolUseId);
    if (taskId) this.taskIdToToolUse.delete(taskId);
    const wasBackground = this.bgTaskToolUses.delete(toolUseId);
    if (wasBackground) this.onTaskTerminated(toolUseId);
    this.bgTaskTitles.delete(toolUseId);
    const card = this.subagentCards.get(toolUseId);
    const ownerTurn = card?.turnId ?? this.ownerTurnOf(toolUseId);
    this.bgToolTurnIds.delete(toolUseId);
    const engineSummary = ev.summary;
    const status = ev.status;
    if (card) {
      const pc = this.pendingClose.get(toolUseId);
      if (pc) {
        clearTimeout(pc.timer);
        this.pendingClose.delete(toolUseId);
      }
      if (ev.totalTokens != null || ev.toolUses != null || ev.durationMs != null) {
        card.stats = {
          totalTokens: ev.totalTokens ?? card.stats?.totalTokens,
          totalToolUseCount: ev.toolUses ?? card.stats?.totalToolUseCount,
          totalDurationMs: ev.durationMs ?? card.stats?.totalDurationMs,
        };
      }
      const meta = toSubagentMeta(card);
      this.closeCardStream(toolUseId, card);
      boundedMapSet(this.closedSubagentToolUses, toolUseId, meta, 64);
      this.subagentCards.delete(toolUseId);
      if (this.bgSniffedToolUses.delete(toolUseId)) boundedSetAdd(this.bgReceiptTombstones, toolUseId, 64);
      const fallback = consumeSubagentFallbackText(card, !engineSummary);
      const summary = engineSummary ? engineSummary : fallback;
      this.cardKernel.submit({
        kind: 'subagent.signal',
        phase: 'settled',
        toolCallId: toolUseId,
        turnId: ownerTurn,
        status: status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'canceled',
        summary,
        isBackground: false,
        receipt: false,
        immediate: true,
        ...(card.agentType !== undefined ? { agentType: card.agentType } : {}),
        ...(card.model !== undefined ? { model: card.model } : {}),
        ...(card.modelsUsed ? { modelsUsed: card.modelsUsed } : {}),
        ...(card.stats ? { stats: card.stats } : {}),
      });
    } else if (this.bgSniffedToolUses.delete(toolUseId)) {
      boundedSetAdd(this.bgReceiptTombstones, toolUseId, 64);
      const summary = ev.summary;
      this.host.toolCards.emitSingle({
        turnId: ownerTurn,
        toolCallId: toolUseId,
        mode: 'patch',
        status: status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'canceled',
        content: buildToolContent({
          background: false,
          receipt: false,
          text: summary ? summary : undefined,
        }),
      });
    }
    if (this.asyncTaskIds.size === 0 && this.turnHeld) this.armAgentSettleFallback();
  }

  /** 全部后台 Agent 收卡后的兜底收回合：静默满窗才真正收尾。 */
  armAgentSettleFallback(): void {
    if (this.agentSettleTimer) clearTimeout(this.agentSettleTimer);
    this.agentSettleTimer = setTimeout(() => {
      this.agentSettleTimer = undefined;
      if (!this.turnHeld || !this.host.isTurnActive() || this.asyncTaskIds.size > 0) return;
      if (this.host.hasOpenPermissionsOrQuestions?.()) {
        this.armAgentSettleFallback();
        return;
      }
      if (this.host.hasInFlightForegroundWork()) {
        this.armAgentSettleFallback();
        return;
      }
      if (Date.now() - this.host.getLastActivityAt() < AGENT_SETTLE_FALLBACK_MS) {
        this.armAgentSettleFallback();
        return;
      }
      log.warn('engine.claude', 'background agents settled but no injected turn followed — finishing turn', {
        turnId: this.host.getTurnId(),
      });
      const merged = this.mergeHeldUsage(undefined, undefined);
      this.host.finishTurn('end_turn', undefined, merged.usage ?? this.host.getLastUsage(), merged.durationMs);
    }, AGENT_SETTLE_FALLBACK_MS);
    this.agentSettleTimer.unref?.();
  }

  clearAgentSettleTimer(): void {
    if (!this.agentSettleTimer) return;
    clearTimeout(this.agentSettleTimer);
    this.agentSettleTimer = undefined;
  }

  /** 清理在途 Monitor 占用标记时的回调。 */
  cleanMonitorIds(id: string): void {
    this.bgSniffedToolUses.delete(id);
    this.bgTaskToolUses.delete(id);
    this.bgTaskTitles.delete(id);
    this.asyncTaskIds.delete(id);
    this.stopOutputPolling(id);
  }

  /** 进程退出/reset/dispose 时收掉所有未收尾子代理卡与后台命令卡。 */
  cancelOpenSubagentCards(): void {
    this.host.cancelOpenMonitorCards((id) => this.cleanMonitorIds(id));
    this.stopAllOutputPollers();
    this.drainingTaskNotifications.clear();
    const preCanceled = new Set<string>();
    for (const [id, card] of this.subagentCards) {
      consumeSubagentFallbackText(card, false);
      const meta = toSubagentMeta(card);
      this.closeCardStream(id, card);
      if (card.polledLineCleared) {
        this.cardKernel.submit({
          kind: 'subagent.signal',
          phase: 'cancelled',
          toolCallId: id,
          turnId: card.turnId ?? this.ownerTurnOf(id),
          isBackground: false,
          immediate: true,
          ...subagentMetaSignalFields(meta),
        });
        preCanceled.add(id);
      }
    }
    this.subagentCards.clear();
    const cancelRes = this.cardKernel.submit({
      kind: 'subagent.control',
      op: 'cancel-all',
      turnId: this.host.getTurnId(),
    });
    const canceledByKernel = new Set(cancelRes.settledIds);
    for (const id of this.bgSniffedToolUses) {
      if (canceledByKernel.has(id) || preCanceled.has(id)) continue;
      this.host.toolCards.emitSingle({
        turnId: this.ownerTurnOf(id),
        toolCallId: id,
        mode: 'patch',
        status: 'canceled',
        content: buildToolContent({ background: false, receipt: false }),
      });
    }
    this.bgSniffedToolUses.clear();
    this.bgTaskTitles.clear();
    this.bgToolTurnIds.clear();
    this.bgReceiptTombstones.clear();
    for (const pc of this.pendingClose.values()) clearTimeout(pc.timer);
    this.pendingClose.clear();
    this.asyncTaskIds.clear();
    this.taskIdToToolUse.clear();
    this.closedSubagentToolUses.clear();
  }

  /** 冲刷处于 500ms 去抖窗的同步子代理收卡，确保回合收尾前完成终态落盘。 */
  flushPendingCloses(): void {
    if (this.pendingClose.size === 0) return;
    for (const pc of this.pendingClose.values()) clearTimeout(pc.timer);
    this.pendingClose.clear();
    this.cardKernel.submit({
      kind: 'subagent.control',
      op: 'flush-due',
      atMs: Number.MAX_SAFE_INTEGER,
    });
  }

  /** 回合收尾时同步结算尚未收到 tool_result 的前台子代理卡，保持 K7 与工具卡一致。 */
  settleOpenForegroundSubagentCard(toolCallId: string, turnId: number, status: 'canceled' | 'failed'): boolean {
    const card = this.subagentCards.get(toolCallId);
    if (!card) return false;
    const pc = this.pendingClose.get(toolCallId);
    if (pc) {
      clearTimeout(pc.timer);
      this.pendingClose.delete(toolCallId);
    }
    this.closeCardStream(toolCallId, card);
    this.subagentCards.delete(toolCallId);
    const meta = toSubagentMeta(card);
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'settled',
      toolCallId,
      turnId,
      status,
      isBackground: false,
      immediate: true,
      ...(meta?.agentType !== undefined ? { agentType: meta.agentType } : {}),
      ...(meta?.model !== undefined ? { model: meta.model, ...(meta.modelSource !== undefined ? { modelSource: meta.modelSource } : {}) } : {}),
      ...(meta?.modelsUsed ? { modelsUsed: meta.modelsUsed } : {}),
      ...(meta?.stats ? { stats: meta.stats } : {}),
    });
    return true;
  }

  // ------------------------------------------------------- subagent cards/io

  /** 同步子代理收卡去抖。 */
  scheduleSubagentClose(
    id: string,
    isError: boolean,
    summary: string | undefined,
    turnId: number,
    meta?: ToolCallContent['subagent'],
  ): void {
    const prev = this.pendingClose.get(id);
    if (prev) clearTimeout(prev.timer);
    const delayMs = this.cardKernel.currentProfile.closeDebounceMs;
    const step = this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'settled',
      toolCallId: id,
      turnId,
      status: isError ? 'failed' : 'completed',
      summary,
      immediate: delayMs <= 0,
      ...(meta?.agentType !== undefined ? { agentType: meta.agentType } : {}),
      ...(meta?.model !== undefined ? { model: meta.model, ...(meta.modelSource !== undefined ? { modelSource: meta.modelSource } : {}) } : {}),
      ...(meta?.modelsUsed ? { modelsUsed: meta.modelsUsed } : {}),
      ...(meta?.stats ? { stats: meta.stats } : {}),
    });
    if (!step.debouncedCloseScheduled) return;
    const deadline = this.cardKernel.getCard(id)?.pendingCloseUntilMs ?? Date.now() + delayMs;
    const timer = setTimeout(() => {
      this.pendingClose.delete(id);
      this.cardKernel.submit({ kind: 'subagent.control', op: 'flush-due', atMs: Math.max(Date.now(), deadline) });
    }, delayMs);
    timer.unref?.();
    this.pendingClose.set(id, { isError, summary, turnId, timer, meta });
  }

  private closeCardStream(toolUseId: string, card: ClaudeSubagentCard): void {
    card.stream.close();
    if (card.tailResetPending) this.emitSubagentFrame(toolUseId, { line: card.stream.line });
  }

  subagentCard(taskToolUseId: string): ClaudeSubagentCard {
    let card = this.subagentCards.get(taskToolUseId);
    if (card) return card;
    const birthTurn = this.bgToolTurnIds.get(taskToolUseId) ?? this.host.getTurnId();
    card = {
      turnId: birthTurn,
      fallbackChunks: [],
      progressLineBuf: '',
      thinkBuf: '',
      tail: [],
      events: [],
      stream: new SubagentStream({ emit: (frame) => this.emitSubagentFrame(taskToolUseId, frame) }),
    };
    this.subagentCards.set(taskToolUseId, card);
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'opened',
      toolCallId: taskToolUseId,
      turnId: birthTurn,
      emitFrame: false,
    });
    return card;
  }

  subagentStream(subagentId: string): SubagentStream | undefined {
    return this.subagentCards.get(subagentId)?.stream;
  }

  pushSubagentLine(
    taskToolUseId: string,
    text: string,
    force: boolean,
    source: 'text' | 'think' | 'tool',
    event?: SubagentProgressEvent,
    writer: 'forward' | 'poll' | 'notice' = 'forward',
  ): void {
    const card = this.subagentCards.get(taskToolUseId);
    if (!card) return;
    if (writer === 'poll') {
      if (card.progressLineSource === 'forward') return;
      if (card.progressLineSource === undefined) card.progressLineSource = 'poll';
    } else if (writer === 'forward' && card.progressLineSource !== 'forward') {
      card.progressLineSource = 'forward';
      this.poller.stop(taskToolUseId, false);
    }
    let line: string;
    if (source === 'tool') {
      line = cutDetachedText(text, SUBAGENT_PROGRESS_LINE_TAIL);
      if (!line) return;
    } else {
      if (source === 'text') {
        card.fallbackChunks.push(text);
        card.progressLineBuf = appendBoundedTailWindow(
          card.progressLineBuf,
          text,
          SUBAGENT_PROGRESS_LINE_TAIL,
        );
        line = lastLine(card.progressLineBuf);
      } else {
        card.thinkBuf = appendBoundedTailWindow(card.thinkBuf, text, 1000);
        line = lastLine(card.thinkBuf);
      }
      if (!line) return;
      line = detachDisplayText(line);
    }
    if (card.tail[card.tail.length - 1] !== line) {
      card.tail.push(line);
      if (card.tail.length > SUBAGENT_TAIL_MAX) card.tail.shift();
    }
    if (event) {
      const safeEvent: SubagentProgressEvent = {
        ...event,
        title: cutDetachedText(event.title, 200),
        ...(event.detail !== undefined ? { detail: cutDetachedText(event.detail, 300) } : {}),
      };
      card.events.push(safeEvent);
      if (card.events.length > SUBAGENT_EVENTS_MAX) card.events.splice(0, card.events.length - SUBAGENT_EVENTS_MAX);
    }
    if (!force) {
      const pc = this.pendingClose.get(taskToolUseId);
      if (pc) this.scheduleSubagentClose(taskToolUseId, pc.isError, pc.summary, pc.turnId, pc.meta);
    }
    card.stream.setLine(line, { force });
  }

  markSubagentDelta(taskToolUseId: string, kind: 'text' | 'think'): void {
    const card = this.subagentCards.get(taskToolUseId);
    if (!card) return;
    if (card.progressLineSource !== 'forward') {
      card.progressLineSource = 'forward';
      this.poller.stop(taskToolUseId, false);
    }
    if (kind === 'text') card.sawTextDelta = true;
    else card.sawThinkDelta = true;
  }

  private emitSubagentFrame(taskToolUseId: string, frame: SubagentProgressFrame): void {
    const card = this.subagentCards.get(taskToolUseId);
    if (!card) return;
    const ownerTurn = card.turnId ?? this.ownerTurnOf(taskToolUseId);
    const meta = frame.transcript ? undefined : toSubagentMeta(card);
    if (frame.line) card.polledLineCleared = false;
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'progress',
      toolCallId: taskToolUseId,
      turnId: ownerTurn,
      ...(frame.line ? { line: frame.line } : {}),
      ...(frame.transcript ? { transcript: frame.transcript } : {}),
      ...subagentMetaSignalFields(meta),
      emitFrame: false,
    });
    this.host.toolCards.emitOpen({
      turnId: ownerTurn,
      toolCallId: taskToolUseId,
      mode: 'patch',
      content: buildToolContent({
        progress: frame.transcript
          ? frame
          : {
              ...(frame.line ? { line: frame.line } : {}),
              tail: card.tail.slice(-SUBAGENT_TAIL_EMIT),
              tailMode: 'snapshot',
              ...(card.tailResetPending ? { tailReset: true } : {}),
              events: card.events.slice(-SUBAGENT_EVENTS_EMIT),
            },
        subagent: meta,
      }),
    });
    if (!frame.transcript && card.tailResetPending) card.tailResetPending = false;
  }

  isForwardSubagentTextSupported(): boolean {
    return this.host.supportsForwardSubagentText?.() === true;
  }

  isOutputPolling(toolUseId: string): boolean {
    return this.poller.has(toolUseId);
  }

  startOutputPolling(toolUseId: string, path: string): void {
    if (this.isForwardSubagentTextSupported()) return;
    this.poller.start(toolUseId, path);
  }

  pollOutputFile(toolUseId: string): Promise<void> {
    return this.poller.pollOnce(toolUseId);
  }

  stopOutputPolling(toolUseId: string, flushBuffered = false): void {
    this.poller.stop(toolUseId, flushBuffered);
  }

  async stopAndDrainOutputPolling(toolUseId: string): Promise<void> {
    await this.poller.stopAndDrain(toolUseId);
    const card = this.subagentCards.get(toolUseId);
    if (!card) return;
    card.stream.flushPendingLine();
    if (card.tailResetPending) this.emitSubagentFrame(toolUseId, { line: card.stream.line });
  }

  stopAllOutputPollers(): void {
    this.poller.stopAll(false);
  }

  private handlePolledReset(toolUseId: string): void {
    const card = this.subagentCards.get(toolUseId);
    if (!card || card.progressLineSource === 'forward') return;
    card.fallbackChunks = [];
    card.progressLineBuf = '';
    card.tail = [];
    card.events = [];
    card.tailResetPending = true;
    card.polledLineCleared = true;
    card.stream.resetLineState();
  }

  private handlePolledRecord(toolUseId: string, rec: PolledOutputRecord): void {
    if (rec.kind === 'tool') {
      this.pushSubagentLine(
        toolUseId,
        rec.text,
        false,
        'tool',
        { kind: 'tool_call', title: rec.text, ts: Date.now() },
        'poll',
      );
      return;
    }
    this.pushSubagentLine(
      toolUseId,
      `${rec.text}\n`,
      false,
      'text',
      { kind: 'text', title: rec.text, ts: Date.now() },
      'poll',
    );
  }

  /** 会话销毁静默清账（不广播取消卡与 reset）。 */
  disposeOnSessionEnd(): void {
    this.clearAgentSettleTimer();
    this.stopAllOutputPollers();
    this.drainingTaskNotifications.clear();
    for (const pc of this.pendingClose.values()) clearTimeout(pc.timer);
    this.pendingClose.clear();
    for (const card of this.subagentCards.values()) card.stream.cancel();
    this.subagentCards.clear();
    this.asyncTaskIds.clear();
    this.taskIdToToolUse.clear();
    this.closedSubagentToolUses.clear();
    this.bg.quietReset();
    this.cardKernel.submit({ kind: 'subagent.control', op: 'reset' });
    this.bgSniffedToolUses.clear();
    this.bgTaskTitles.clear();
    this.bgTaskToolUses.clear();
    this.bgReceiptTombstones.clear();
    this.turnUsage.reset();
    this.heldDurationMs = 0;
    this.turnHeld = false;
  }
}
