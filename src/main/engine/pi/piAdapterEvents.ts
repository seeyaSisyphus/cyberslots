/**
 * piAdapterEvents — Pi RPC 入站帧分发（扩展 UI 请求 / 会话事件 / 流式补齐 / 工具卡投影）。
 *
 * 从 `PiAdapter.ts` 抽出，适配器实例继续持有会话与回合状态，路由通过 `PiEventHost`
 * 驱动内核、看门狗与本地台账。
 */

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import { isHardQuotaMessage } from '../turnRetry';
import {
  type CompactionKernelController,
  type DialectCensusTracker,
  type RetryKernelController,
  type TurnLifecycleKernel,
  type TurnSettlementController,
  type WireDecodeResult,
} from '../ir';
import type { QuestionFlowController, QuestionState } from '../lifecycle/questionFlowController';
import { bucketsToBreakdown, diffBreakdown, type TurnUsageAccumulator } from '../turnUsage';
import type { TurnWatchdog } from '../turnWatchdog';
import { decidePiStreamRepair } from './piStreamRepair';
import { piMessageUsage } from './piTurnAccounting';
import { buildPiUiCard } from './piUiCard';
import {
  extractPiToolEndInput,
  isPiExtensionUIRequest,
  isPiResponse,
  type PiEventFrame,
  type PiExtensionUIRequest,
  type PiFrame,
  type PiThinkingLevel,
} from './piProtocol';
import {
  decodePiErrorFrame,
  decodePiEventInbound,
  decodePiNoticeFrame,
  decodePiPermissionResolvedFrame,
  decodePiSessionStatusFrame,
  decodePiStreamDeltaFrame,
  decodePiToolEndFrame,
  decodePiToolStartFrame,
  decodePiToolUpdateFrame,
  decodePiUiInbound,
  decodePiUsageFrame,
  type PiDecodedEventInbound,
} from './piWireDecoder';

/** 工具进度帧最小间隔（同一 toolCallId）。**只限频率、不截断数据**（契约 225）。 */
const TOOL_PROGRESS_MIN_INTERVAL_MS = 200;

/** 本端对 Pi 的挂起扩展 UI 台账。 */
export interface PiPendingUi {
  method: PiExtensionUIRequest['method'];
  requestId: string;
  options?: string[];
  /** 引擎声明的 timeout（ms）：到期由引擎按默认值 resolve、**不发取消帧** ——
   *  本端必须同步本地结算（删 pending + 发 permission.resolved），否则卡片悬挂、
   *  看门狗永久 pause、迟到作答还会回喂一个已不存在的引擎请求。 */
  timer?: ReturnType<typeof setTimeout>;
}

export interface PiStreamBuffer {
  text: string;
  thinking: string;
  usage: ReturnType<typeof bucketsToBreakdown> | undefined;
  repairNoticed: boolean;
  seenUsageKeys?: Set<string>;
}

export interface PiTurnErrorState {
  message: string;
  code?: string;
  transient?: boolean;
}

export interface PiEventHost {
  isDisposed(): boolean;
  readonly kernel: TurnLifecycleKernel;
  /** 统一解码入口（= `pipeline.applyDecodeResult`），turn.ended 时自动收口 K6。 */
  applyDecodeResult(result: WireDecodeResult): void;
  readonly dialectCensus: DialectCensusTracker;
  readonly turnWatchdog: TurnWatchdog;
  readonly compaction: CompactionKernelController;
  readonly retryKernel: RetryKernelController;
  readonly turnSettlement: TurnSettlementController;
  readonly turnUsage: TurnUsageAccumulator;
  readonly questions: QuestionFlowController<never>;
  readonly pendingUi: Map<string, PiPendingUi>;
  readonly toolArgs: Map<string, Record<string, unknown>>;
  readonly toolProgressAt: Map<string, number>;
  readonly stream: PiStreamBuffer;
  getTurnId(): number;
  isTurnActive(): boolean;
  isCompactInFlight(): boolean;
  isTurnCancelRequested(): boolean;
  isSpontaneous(): boolean;
  syncPersistedSessionFile(emitMeta: boolean): void;
  getTurnError(): PiTurnErrorState | undefined;
  setTurnError(err: PiTurnErrorState | undefined): void;
  getModelSlug(): string;
  setThinkingLevelAndEmit(level: PiThinkingLevel): void;
  getContextUsed(): number;
  setContextUsed(used: number): void;
  getContextMax(): number;
  getSessionCostUsd(): number;
  addSessionCostUsd(delta: number): void;
  pauseWatchdog(reason: 'ui' | 'retry' | 'compaction'): void;
  resumeWatchdog(reason: 'ui' | 'retry' | 'compaction'): void;
  clearRetryTimer(): void;
  scheduleRetryResume(delayMs: number): void;
  ensureSpontaneousTurn(): void;
  settleCurrentTurn(stopReason: string, backgroundKind?: 'compact' | 'goal-idle' | 'task'): void;
  refreshSessionStats(): void;
  onSteerBoundary(): void;
  abortEngineRetry?: (attempt?: number) => void;
}

/** 分发一条 Pi RPC 入站帧。 */
export function handlePiFrame(host: PiEventHost, frame: PiFrame): void {
  // 旧代隔离：terminate/dispose 之后到达的帧一律丢弃（进程树可能尚未死透，
  // 迟到 delta/工具帧不得写进已结束或新回合）。
  if (host.isDisposed()) return;
  if (isPiResponse(frame)) {
    // 无主响应（无 id 的 parse 失败帧 / 迟到的已超时响应）：留痕不崩。
    compatAudit.record('pi', 'protocol-mismatch', `unsolicited-response:${frame.command}`, frame.error);
    return;
  }
  if (isPiExtensionUIRequest(frame)) {
    handlePiUiRequest(host, frame);
    return;
  }
  handlePiEvent(host, frame);
}

/** 分发一条 Pi 扩展 UI 请求帧。 */
export function handlePiUiRequest(host: PiEventHost, req: PiExtensionUIRequest): void {
  const decoded = decodePiUiInbound(req, { census: host.dialectCensus });
  host.applyDecodeResult(decoded.result);
  const e = decoded.event;
  switch (e.kind) {
    case 'prompt': {
      const requestId = e.requestId;
      // 已答 / 已取消卡的服务端重放：K6 保留原结论（duplicateIgnored），绝不再出卡、
      // 也不把会话切回 awaiting —— 否则前端会看到一张「复活」的旧卡。
      if (host.questions.getQuestion(requestId)?.status === 'settled') return;
      const turnId = host.getTurnId();
      const card = buildPiUiCard(e.req, turnId)!;
      let opened: QuestionState;
      try {
        opened = host.questions.openQuestion(requestId, {
          options: card.options,
          turnId,
          ...(e.title ? { header: e.title } : {}),
        });
      } catch (err) {
        // 同 id 跨回合/跨流冲突（协议异常）：留痕不出卡，绝不把旧账改成新回合。
        compatAudit.record('pi', 'protocol-mismatch', 'question-open-conflict', {
          requestId,
          message: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      if (opened.status !== 'pending') return;
      const prior = host.pendingUi.get(requestId);
      if (prior?.timer) clearTimeout(prior.timer);
      const pending: PiPendingUi = { method: e.method, requestId, options: e.options };
      host.pendingUi.set(requestId, pending);
      if (e.timeout !== undefined) {
        pending.timer = setTimeout(() => {
          pending.timer = undefined;
          if (!host.pendingUi.has(requestId)) return;
          host.pendingUi.delete(requestId);
          host.questions.settle(requestId, 'skipped');
          host.kernel.applyIntent(decodePiPermissionResolvedFrame(requestId));
          if (host.pendingUi.size === 0) host.resumeWatchdog('ui');
          if (host.isTurnActive()) {
            host.kernel.applyIntent(decodePiSessionStatusFrame('running'));
            host.turnWatchdog.feed();
          }
        }, e.timeout);
        pending.timer.unref?.();
      }
      // true = 合法「返回上一题」重开（折叠层复位旧卡）；普通 requested 省略该键，
      // 保持既有卡帧/快照逐字段不变。
      host.kernel.applyIntent(opened.reopened === true ? { ...card.frame, reopen: true } : card.frame);
      if (host.isTurnActive()) host.kernel.applyIntent(decodePiSessionStatusFrame('awaiting'));
      host.pauseWatchdog('ui');
      return;
    }
    case 'notify':
      host.kernel.applyIntent(decodePiNoticeFrame(host.getTurnId(), e.message));
      return;
    case 'ignored':
      log.debug('engine.pi', 'extension ui display request ignored', { method: e.method });
      return;
    default:
      return;
  }
}

/** 分发一条 Pi 会话事件帧。 */
export function handlePiEvent(host: PiEventHost, frame: PiEventFrame): void {
  const modelSlug = host.getModelSlug();
  const decoded = decodePiEventInbound(frame, { census: host.dialectCensus, fallbackModel: modelSlug || undefined });
  const e = decoded.event;
  // 硬配额会在下方 auto_retry_start 分支统一置 terminal turnError 并单次调用 abortEngineRetry，
  // 此处剥离 turn.retry.scheduled 避免 SessionEventRouter 再触发 cancelEngineRetry 双发 abort_retry。
  const resultToApply =
    e.kind === 'auto_retry_start' && isHardQuotaMessage(e.message)
      ? {
          ...decoded.result,
          intents: decoded.result.intents.filter((intent) => intent.kind !== 'turn.retry.scheduled'),
        }
      : decoded.result;
  host.applyDecodeResult(resultToApply);
  switch (e.kind) {
    case 'agent_start':
      host.ensureSpontaneousTurn();
      host.turnWatchdog.feed();
      return;
    case 'agent_end':
      if (e.willRetry && host.isTurnActive()) {
        const turnErr = host.getTurnError();
        if (turnErr && isHardQuotaMessage(turnErr.message, turnErr.code)) {
          host.setTurnError({ ...turnErr, transient: false });
          host.abortEngineRetry?.();
        } else {
          host.kernel.applyIntent(
            decodePiNoticeFrame(host.getTurnId(), L('Pi 将自动重试本次调用', 'Pi will retry this call automatically')),
          );
        }
      }
      host.turnWatchdog.feed();
      return;
    case 'agent_settled': {
      host.clearRetryTimer();
      host.syncPersistedSessionFile(true);
      if (host.isCompactInFlight() || !host.isTurnActive()) return;
      const cancelRequested = host.isTurnCancelRequested();
      const turnError = host.getTurnError();
      const hardQuotaTerminal =
        turnError?.transient === false && isHardQuotaMessage(turnError.message, turnError.code);
      const spontaneous = host.isSpontaneous();
      host.settleCurrentTurn(
        cancelRequested || (e.aborted && !hardQuotaTerminal)
          ? 'cancelled'
          : turnError
            ? 'error'
            : spontaneous
              ? 'background'
              : 'end_turn',
        spontaneous && !(cancelRequested || (e.aborted && !hardQuotaTerminal) || turnError) ? 'task' : undefined,
      );
      return;
    }
    case 'turn_start':
      host.resumeWatchdog('retry');
      host.turnWatchdog.feed();
      return;
    case 'turn_end':
      if (!host.isTurnActive()) return;
      for (const r of e.toolResults) settleToolFromResult(host, r);
      host.turnWatchdog.feed();
      host.onSteerBoundary();
      return;
    case 'message_start':
      host.syncPersistedSessionFile(true);
      host.resumeWatchdog('retry');
      host.turnWatchdog.feed();
      if (e.role === 'assistant') {
        host.stream.text = '';
        host.stream.thinking = '';
        host.stream.usage = undefined;
      } else if (host.isTurnActive() && e.role === 'user') {
        host.onSteerBoundary();
      }
      return;
    case 'message_update':
      handleMessageUpdate(host, e);
      return;
    case 'message_end':
      handleMessageEnd(host, e);
      return;
    case 'tool_execution_start':
      handleToolStart(host, e);
      return;
    case 'tool_execution_update':
      handleToolUpdate(host, e);
      return;
    case 'tool_execution_end':
      handleToolEnd(host, e);
      return;
    case 'queue_update':
      host.turnWatchdog.feed();
      return;
    case 'thinking_level_changed':
      if (e.level !== undefined) {
        host.setThinkingLevelAndEmit(e.level as PiThinkingLevel);
      }
      return;
    case 'compaction_start':
      if (host.isTurnActive()) {
        const turnId = host.getTurnId();
        host.compaction.submit({
          kind: 'compaction.signal',
          phase: 'started',
          isAuto: e.reason !== 'manual',
          turnId,
        });
        host.kernel.applyIntent(
          decodePiNoticeFrame(turnId, L(`Pi 正在压缩上下文（${e.reason}）`, `Pi is compacting context (${e.reason})`)),
        );
        host.pauseWatchdog('compaction');
      }
      return;
    case 'compaction_end': {
      const isAuto = e.reason !== 'manual';
      const turnId = host.getTurnId();
      if (e.errorMessage) {
        host.compaction.submit({ kind: 'compaction.signal', phase: 'failed', isAuto, turnId, reason: e.errorMessage });
        if (e.willRetry) {
          host.kernel.applyIntent(
            decodePiNoticeFrame(
              turnId,
              L(`Pi 压缩失败，将自动重试：${e.errorMessage}`, `Pi compaction failed and will retry: ${e.errorMessage}`),
            ),
          );
        } else {
          host.kernel.applyIntent(
            decodePiErrorFrame({
              turnId,
              message: L(`Pi 压缩失败：${e.errorMessage}`, `Pi compaction failed: ${e.errorMessage}`),
              code: e.errorMessage,
            }),
          );
        }
      } else if (e.aborted) {
        host.compaction.submit({ kind: 'compaction.signal', phase: 'canceled', isAuto, turnId });
        host.kernel.applyIntent(
          decodePiNoticeFrame(turnId, L('Pi 上下文压缩已中止', 'Pi compaction was aborted')),
        );
      } else {
        const validAfter =
          e.usageTotals && typeof e.estimatedTokensAfter === 'number' && Number.isFinite(e.estimatedTokensAfter) && e.estimatedTokensAfter >= 0
            ? e.estimatedTokensAfter
            : undefined;
        const settled = host.compaction.submit({
          kind: 'compaction.signal',
          phase: 'completed',
          isAuto,
          turnId,
          ...(validAfter !== undefined ? { tokensAfter: validAfter } : {}),
        });
        if (host.isTurnActive() && isAuto && e.usageBuckets && settled.contextResetUsed !== undefined) {
          host.setContextUsed(settled.contextResetUsed);
        }
      }
      host.resumeWatchdog('compaction');
      if (host.isTurnActive()) {
        if (e.reason !== 'manual' && e.usageBuckets) {
          host.turnUsage.add(bucketsToBreakdown(e.usageBuckets), {
            calls: 1,
            model: modelSlug || undefined,
            timing: { untimed: 'engine-no-signal' },
          });
          if (e.usageCost !== undefined) host.addSessionCostUsd(e.usageCost);
        }
        host.turnWatchdog.feed();
        host.refreshSessionStats();
      }
      return;
    }
    case 'auto_retry_start': {
      if (isHardQuotaMessage(e.message)) {
        if (!host.isTurnActive()) return;
        host.setTurnError({ message: e.message, code: 'rate_limit_error', transient: false });
        host.clearRetryTimer();
        host.abortEngineRetry?.(e.attempt);
        return;
      }
      host.retryKernel.submit({
        kind: 'retry.signal',
        phase: 'scheduled',
        turnId: host.getTurnId(),
        retryId: `pi-retry-${host.getTurnId()}`,
        attempt: e.attempt,
        maxAttempts: e.maxAttempts,
        delayMs: e.delayMs,
        message: e.message,
        source: 'engine',
      });
      host.clearRetryTimer();
      host.pauseWatchdog('retry');
      host.scheduleRetryResume(e.delayMs);
      return;
    }
    case 'auto_retry_end':
      host.clearRetryTimer();
      if (e.success) {
        host.setTurnError(undefined);
        host.retryKernel.submit({
          kind: 'retry.signal',
          phase: 'recovered',
          turnId: host.getTurnId(),
          retryId: `pi-retry-${host.getTurnId()}`,
          attempt: e.attempt,
          source: 'engine',
        });
      } else {
        host.retryKernel.submit({
          kind: 'retry.signal',
          phase: 'exhausted',
          turnId: host.getTurnId(),
          retryId: `pi-retry-${host.getTurnId()}`,
          attempt: e.attempt,
          ...(e.finalError !== undefined ? { message: e.finalError } : {}),
          source: 'engine',
        });
      }
      host.resumeWatchdog('retry');
      host.turnWatchdog.feed();
      return;
    case 'summarization_retry_scheduled': {
      host.retryKernel.submit({
        kind: 'retry.signal',
        phase: 'scheduled',
        turnId: host.getTurnId(),
        noticeOnly: true,
        noticeKey: `summarization:${e.attempt}|${e.message}`,
        noticeText: L(
          `Pi 摘要重试 ${e.attempt}/${e.maxAttempts}：${e.message}（${Math.round(e.delayMs / 1000)}s 后）`,
          `Pi summarization retry ${e.attempt}/${e.maxAttempts}: ${e.message} (in ${Math.round(e.delayMs / 1000)}s)`,
        ),
      });
      host.turnWatchdog.feed();
      return;
    }
    case 'summarization_retry_attempt_start':
    case 'summarization_retry_finished':
      host.turnWatchdog.feed();
      return;
    case 'extension_error':
      host.kernel.applyIntent(
        decodePiNoticeFrame(
          host.getTurnId(),
          L(`Pi 扩展报错（${e.extensionPath ?? 'unknown'}）：${e.detail}`, `Pi extension error (${e.extensionPath ?? 'unknown'}): ${e.detail}`),
        ),
      );
      return;
    default:
      return;
  }
}

function handleMessageUpdate(
  host: PiEventHost,
  e: Extract<PiDecodedEventInbound, { kind: 'message_update' }>,
): void {
  if (!host.isTurnActive()) return;
  if (e.usageBuckets) {
    const breakdown = bucketsToBreakdown(e.usageBuckets);
    const delta = host.stream.usage ? diffBreakdown(breakdown, host.stream.usage) : breakdown;
    host.stream.usage = breakdown;
    if (delta.inputTokens || delta.outputTokens) {
      host.turnUsage.addInFlight(delta, { model: host.getModelSlug() || undefined });
    }
  }
  const turnId = host.getTurnId();
  if (e.deltaKind === 'text' && e.content) {
    host.stream.text += e.content;
    host.kernel.applyIntent(decodePiStreamDeltaFrame(turnId, 'text', e.content));
    host.turnWatchdog.feed();
    return;
  }
  if (e.deltaKind === 'thinking' && e.content) {
    host.stream.thinking += e.content;
    host.kernel.applyIntent(decodePiStreamDeltaFrame(turnId, 'thinking', e.content));
    host.turnWatchdog.feed();
    return;
  }
  if (e.deltaKind === 'text_end' && e.content !== undefined) {
    repairStream(host, 'text', e.content);
    return;
  }
  if (e.deltaKind === 'thinking_end' && e.content !== undefined) {
    repairStream(host, 'thinking', e.content);
    return;
  }
  if (e.deltaKind === 'error') {
    host.turnWatchdog.feed();
  }
}

/** 权威全文到达时补发缺口（漏收 delta 时的自愈；**只发确定的前缀后缀**）。 */
function repairStream(host: PiEventHost, kind: 'text' | 'thinking', authoritative: string): void {
  const seen = kind === 'text' ? host.stream.text : host.stream.thinking;
  // 判定（相等 / 非前缀 / 只补尾巴）落在 piStreamRepair.ts —— 「不拼接错字」那条
  // 反例在那边有对应用例，适配器只负责留痕与落状态。
  const decision = decidePiStreamRepair(seen, authoritative);
  if (decision.kind === 'noop') return;
  if (decision.kind === 'mismatch') {
    compatAudit.record('pi', 'protocol-mismatch', `${kind}-end-not-prefix`, {
      seen: decision.seenLength,
      authoritative: decision.authoritativeLength,
    });
    if (!host.stream.repairNoticed) {
      host.stream.repairNoticed = true;
      host.kernel.applyIntent(
        decodePiNoticeFrame(
          host.getTurnId(),
          L(
            'Pi 返回的正文与已显示内容不一致，已保留已显示内容（不拼接错字）',
            'Pi returned text that does not match what was shown; keeping the displayed text (no fabricated splice)',
          ),
        ),
      );
    }
    if (kind === 'text') host.stream.text = authoritative;
    else host.stream.thinking = authoritative;
    return;
  }
  if (kind === 'text') host.stream.text = authoritative;
  else host.stream.thinking = authoritative;
  host.kernel.applyIntent(decodePiStreamDeltaFrame(host.getTurnId(), kind, decision.tail));
}

function handleMessageEnd(
  host: PiEventHost,
  e: Extract<PiDecodedEventInbound, { kind: 'message_end' }>,
): void {
  host.syncPersistedSessionFile(true);
  if (!host.isTurnActive() || !e.isAssistant) return;
  const dedupKey = e.responseId
    ? `resp:${e.responseId}`
    : e.messageId
      ? `id:${e.messageId}`
      : e.timestamp !== undefined
        ? `ts:${e.timestamp}`
        : undefined;
  const seen = (host.stream.seenUsageKeys ??= new Set<string>());
  const alreadyAccounted = dedupKey !== undefined && seen.has(dedupKey);
  const accounted = piMessageUsage(
    e.usageBuckets
      ? {
          input: e.usageBuckets.input,
          output: e.usageBuckets.output,
          cacheRead: e.usageBuckets.cacheRead,
          cacheWrite: e.usageBuckets.cacheWrite,
          totalTokens: e.usageTotals?.total,
          cost: e.usageCost !== undefined ? { total: e.usageCost } : undefined,
        }
      : undefined,
  );
  if (!alreadyAccounted) {
    const timing = e.durationMs !== undefined ? { genMs: e.durationMs } : ({ untimed: 'engine-no-signal' } as const);
    if (accounted.countable && accounted.breakdown) {
      if (dedupKey) seen.add(dedupKey);
      host.turnUsage.add(accounted.breakdown, { calls: 1, model: e.messageModel, timing });
      host.turnUsage.clearInFlight();
      host.stream.usage = undefined;
      if (accounted.totals) host.setContextUsed(accounted.totals.total);
      if (accounted.costUsd !== undefined) host.addSessionCostUsd(accounted.costUsd);
      host.kernel.applyIntent(
        decodePiUsageFrame(host.getContextUsed(), host.getContextMax(), host.getSessionCostUsd()),
      );
    } else if (e.durationMs !== undefined) {
      if (dedupKey) seen.add(dedupKey);
      host.turnUsage.add(undefined, { calls: 0, model: e.messageModel, timing: { genMs: e.durationMs } });
      host.turnUsage.clearInFlight();
      host.stream.usage = undefined;
    }
  }
  if (e.text) repairStream(host, 'text', e.text);
  if (e.thinking) repairStream(host, 'thinking', e.thinking);
  for (const call of e.toolCalls) {
    if (host.toolArgs.has(call.id)) continue;
    emitToolStart(host, call.id, call.name, call.args);
  }
  if (e.stopReason === 'error') {
    host.setTurnError({ message: e.errorMessage ?? 'provider error', code: e.rawStopReason });
  } else {
    host.setTurnError(undefined);
    if (e.stopReason === 'aborted') host.turnSettlement.submit({ kind: 'turn.settlement', op: 'cancel-requested' });
  }
}

function handleToolStart(
  host: PiEventHost,
  e: Extract<PiDecodedEventInbound, { kind: 'tool_execution_start' }>,
): void {
  if (!host.isTurnActive() || !e.toolCallId || !e.toolName) return;
  emitToolStart(host, e.toolCallId, e.toolName, e.args, e.parentToolCallId);
  host.turnWatchdog.holdTool(e.toolCallId);
}

function emitToolStart(
  host: PiEventHost,
  id: string,
  name: string,
  args: Record<string, unknown>,
  _parentToolCallId?: string,
): void {
  host.toolArgs.set(id, args);
  host.kernel.applyIntent(decodePiToolStartFrame({ turnId: host.getTurnId(), toolCallId: id, toolName: name, args }));
}

function handleToolUpdate(
  host: PiEventHost,
  e: Extract<PiDecodedEventInbound, { kind: 'tool_execution_update' }>,
): void {
  if (!host.isTurnActive() || !e.toolCallId) return;
  const now = Date.now();
  const last = host.toolProgressAt.get(e.toolCallId) ?? 0;
  if (now - last < TOOL_PROGRESS_MIN_INTERVAL_MS) return;
  host.toolProgressAt.set(e.toolCallId, now);
  const updateFrame = decodePiToolUpdateFrame({
    turnId: host.getTurnId(),
    toolCallId: e.toolCallId,
    toolName: e.toolName,
    partialResult: e.partialResult,
  });
  if (!updateFrame) return;
  host.kernel.applyIntent(updateFrame);
  host.turnWatchdog.feed();
}

function handleToolEnd(
  host: PiEventHost,
  e: Extract<PiDecodedEventInbound, { kind: 'tool_execution_end' }>,
): void {
  if (!host.isTurnActive() || !e.toolCallId) return;
  host.turnWatchdog.releaseTool(e.toolCallId);
  host.toolProgressAt.delete(e.toolCallId);
  host.kernel.applyIntent(
    decodePiToolEndFrame({
      turnId: host.getTurnId(),
      toolCallId: e.toolCallId,
      toolName: e.toolName,
      isError: e.isError,
      result: e.result,
    }),
  );
  host.turnWatchdog.feed();
}

function settleToolFromResult(host: PiEventHost, result: unknown): void {
  const endInput = extractPiToolEndInput(result);
  if (!endInput) return;
  host.turnWatchdog.releaseTool(endInput.toolCallId);
  host.kernel.applyIntent(
    decodePiToolEndFrame({
      turnId: host.getTurnId(),
      ...endInput,
    }),
  );
}
