import type { PromptResponse } from '@agentclientprotocol/sdk';

import { antigravityChannelForModel } from '@shared/antigravity';
import { log } from '../../log/logger';
import { hasAntigravityQuotaReachedHeader } from '../../providers/antigravity/antigravityQuota';
import type { AntigravityQuotaClassifier } from '../../providers/antigravity/ports';
import { compatAudit } from '../compatAudit';
import {
  antigravityFailureError,
  antigravityTerminalFailure,
  parseAntigravityFailureLog,
  parseAntigravityTerminalNotice,
  readAntigravityFailureLog,
  type AntigravityFailureDetail,
  type AntigravityFailureLogMark,
} from './antigravityFailure';
import { antigravityDiagnostic } from './antigravityProtocol';
import type { SelfResumedWaitOutcome } from './antigravitySelfResumedQuiet';
import { decidePromptStop } from './antigravityStopPolicy';
import {
  isAntigravityGenericResourceExhausted,
  type AntigravityTurnError,
} from './antigravityTurnError';

/** 后台任务/子代理全结清后，等待 agy 将接续 PLANNER_RESPONSE 写入转录的保鲜期限。
 *  不同于 claude/KAP 在唤醒瞬间即播 turn.started（30s 足够），agy 只在整步 DONE 后
 *  才一次性落盘转录行且生成流期间不写日志文件；xhigh 深度推理或大报告合成常超过 30s，
 *  过早超时会停止 transcriptWatcher 并误触发 deferred completion 提前落幕。 */
export const ANTIGRAVITY_BG_PENDING_TIMEOUT_MS = 5 * 60_000;
/** 自起回合 ACP 静默期若检测到转录仍在进行中，转入短周期复检间隔，避免干等整轮 30s。 */
export const SELF_RESUMED_TRANSCRIPT_RECHECK_MS = 2_000;
/** 自起回合已收到官方配额/终态通知文本时的短静默确认窗：既避免后续仍有正常帧时误截断，又不必干等整轮 30s~5min。 */
export const SELF_RESUMED_STOP_NOTICE_CONFIRM_MS = 1_500;

export type SelfResumedTranscriptPhase = 'no-transcript' | 'active' | 'completed';

export interface SelfResumedTranscriptPeek {
  readonly phase: SelfResumedTranscriptPhase;
  readonly watermark: string;
}

const SUBAGENT_SENDER_RE = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\b(?!\/)/i;
const MESSAGE_CONTENT_RE = /\bcontent=([\s\S]*)$/;
const TRAILING_TAG_RE = /\s*<\/SYSTEM_MESSAGE>\s*$/i;

export interface AntigravitySubagentMessage {
  childId: string;
  text: string;
}

/** agy 的 send_message 在父会话里以 SYSTEM_MESSAGE 包装；只认带子会话 UUID 的
 * 发送者，task-<n> 的后台任务通知与普通用户回声都不能冒充子代理唤醒通知。 */
export function parseAntigravitySubagentMessage(text: string): AntigravitySubagentMessage | undefined {
  if (!text.includes('<SYSTEM_MESSAGE>') || !text.includes('[Message]')) return undefined;
  const sender = SUBAGENT_SENDER_RE.exec(text);
  if (!sender?.[1]) return undefined;
  const content = MESSAGE_CONTENT_RE.exec(text);
  if (!content) return undefined;
  const cleaned = (content[1] ?? '').replace(TRAILING_TAG_RE, '').trim();
  return { childId: sender[1], text: cleaned };
}

export interface AntigravitySubagentFailure {
  childId: string;
  workerName: string;
  detail: string;
}

const SUBAGENT_FAILURE_RE =
  /^The subagent Swarm Worker \(([^()\r\n]+)\) \(worker\) with id "([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})" encountered an error and has either stopped or failed to start execution:\s*([\s\S]+)$/i;
const GENERIC_SUBAGENT_FAILURE_RE =
  /^The subagent ([^\r\n]+?) with id "([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})" encountered an error and has either stopped or failed to start execution:\s*([\s\S]+)$/i;
const SYSTEM_SENDER_RE = /\bsender=system\b/i;
const SYSTEM_MESSAGE_ENVELOPE_RE =
  /^\s*(?:The following is a <SYSTEM_MESSAGE>[^\n]*\s*)?<SYSTEM_MESSAGE>\s*\[Message\]/i;

/** 严格判断子代理报错正文是否属于 Antigravity 平台级确凿硬额度耗尽（排除通用 429 与普通业务/磁盘/第三方 quota 字样）。 */
export function isAntigravitySubagentHardQuotaDetail(detail: string): boolean {
  const trimmed = detail.trim();
  if (!trimmed || isAntigravityGenericResourceExhausted(trimmed)) return false;
  if (hasAntigravityQuotaReachedHeader(trimmed)) return true;
  if (/\bRESOURCE_EXHAUSTED\b/i.test(trimmed) && /(?:quota|usage limit|resets?\s+in)/i.test(trimmed)) {
    return true;
  }
  return false;
}

export function parseAntigravitySubagentFailure(text: string): AntigravitySubagentFailure | undefined {
  if (!SYSTEM_MESSAGE_ENVELOPE_RE.test(text) || !SYSTEM_SENDER_RE.test(text)) return undefined;
  const content = MESSAGE_CONTENT_RE.exec(text);
  if (!content) return undefined;
  const cleaned = (content[1] ?? '').replace(TRAILING_TAG_RE, '').trim();
  const match = SUBAGENT_FAILURE_RE.exec(cleaned);
  if (!match?.[1] || !match[2] || !match[3]) return undefined;
  return { workerName: match[1], childId: match[2], detail: match[3].trim() };
}

/** 识别非 Swarm Worker 的普通原生 subagent 硬额度耗尽通知（严格限定官方 SYSTEM_MESSAGE 信封 + system 发送者 + 平台确凿硬额度，排除通用 429）。 */
export function parseAntigravitySubagentQuotaFailure(text: string): AntigravitySubagentFailure | undefined {
  if (!SYSTEM_MESSAGE_ENVELOPE_RE.test(text) || !SYSTEM_SENDER_RE.test(text)) {
    return undefined;
  }
  if (parseAntigravitySubagentFailure(text)) return undefined;
  const content = MESSAGE_CONTENT_RE.exec(text);
  if (!content) return undefined;
  const cleaned = (content[1] ?? '').replace(TRAILING_TAG_RE, '').trim();
  const match = GENERIC_SUBAGENT_FAILURE_RE.exec(cleaned);
  if (!match?.[1] || !match[2] || !match[3]) return undefined;
  const detail = match[3].trim();
  if (!isAntigravitySubagentHardQuotaDetail(detail)) return undefined;
  return { workerName: match[1].trim(), childId: match[2], detail };
}

export interface IdleTranscriptWatchState {
  disposed: boolean;
  started: boolean;
  turnActive: boolean;
  postCancel: boolean;
  adoptionBlocked?: boolean;
  respawning?: boolean;
  subagentBindingPending: boolean;
  backgroundPending: boolean;
}

export function canResumeIdleTranscriptWatch(s: IdleTranscriptWatchState): boolean {
  return (
    !s.disposed &&
    s.started &&
    !s.turnActive &&
    !s.postCancel &&
    !s.adoptionBlocked &&
    !s.respawning &&
    !s.subagentBindingPending &&
    s.backgroundPending
  );
}

export interface AntigravityCancelHost {
  turnActive: boolean;
  selfResumed: boolean;
  backgroundPending: boolean;
  subagentPending: boolean;
  bgCommandsByTask: number;
  bgCommandsUnlinked: number;
  suppressPostCancel: () => void;
  cancelPendingRequests: () => void;
  cancelSession: () => Promise<void>;
  notifyTurnCancel: () => void;
  cancelBackgroundWork: () => void;
  finishSelfResumedCancelled: () => void;
}

/** 适配器停止收口：既覆盖活动回合，也覆盖回合已空闲但后台 Swarm/子代理/命令仍在挂起等待的场景（契约 303/506）。 */
export async function cancelAntigravityAdapter(host: AntigravityCancelHost): Promise<void> {
  if (!host.turnActive) {
    const hasBg =
      host.backgroundPending ||
      host.subagentPending ||
      host.bgCommandsByTask > 0 ||
      host.bgCommandsUnlinked > 0;
    if (!hasBg) return;
    host.suppressPostCancel();
    host.cancelPendingRequests();
    await host.cancelSession().catch(() => undefined);
    host.cancelBackgroundWork();
    return;
  }
  host.suppressPostCancel();
  host.cancelPendingRequests();
  await host.cancelSession();
  host.notifyTurnCancel();
  if (host.selfResumed) host.finishSelfResumedCancelled();
}

export interface SelfResumedBusyState {
  pendingPermissions: number;
  questionFlows: number;
  liveTools: number;
  hasTurnResponse: boolean;
  waitingOnStall: boolean;
}

export function isSelfResumedTurnBusy(s: SelfResumedBusyState): boolean {
  return s.pendingPermissions > 0 || s.questionFlows > 0 || s.liveTools > 0 || s.hasTurnResponse || s.waitingOnStall;
}

export interface AntigravityContinuationHost {
  adoptionBlocked: () => boolean;
  noteSuppressedFrame: (turnId: number) => void;
  turnId: () => number;
  continuationInFlight: () => boolean;
  setContinuationInFlight: (active: boolean) => void;
  disposed: () => boolean;
  started: () => boolean;
  sessionId: () => string | undefined;
  turnActive: () => boolean;
  selfResumed: () => boolean;
  hasTurnResponse: () => boolean;
  transcriptProjecting: () => boolean;
  stopTranscriptWatcher: () => void;
  clearIdleSuppressed: () => void;
  clearSelfResumedQuiet: () => void;
  startSelfResumedTurn: () => void;
  markPromptDispatch: () => void;
  dispatchContinuePrompt: (sessionId: string) => Promise<PromptResponse>;
  attachTurnResponse: (response: Promise<PromptResponse>) => Promise<void>;
  finishTurnError: () => void;
}

/** 唤醒回合交互挂起时的 continuation prompt 接管：复用已打开的 self-resumed 转录回合或开启新合成回合，避免重复开卡或双发 turn.started。 */
export async function runAntigravityInteractionContinuation(host: AntigravityContinuationHost): Promise<void> {
  if (host.adoptionBlocked()) {
    host.noteSuppressedFrame(host.turnId());
    return;
  }
  const sessionId = host.sessionId();
  if (host.continuationInFlight() || host.disposed() || !host.started() || !sessionId) return;
  const continuingMidTurn = host.turnActive() && host.selfResumed() && !host.hasTurnResponse();
  if (host.turnActive() && !continuingMidTurn) return;
  host.setContinuationInFlight(true);
  try {
    log.info('engine.antigravity', 'attaching continuation prompt for stalled interaction', {
      nextTurnId: continuingMidTurn ? host.turnId() : host.turnId() + 1,
      midTurn: continuingMidTurn,
    });
    host.clearIdleSuppressed();
    host.clearSelfResumedQuiet();
    if (continuingMidTurn) {
      if (host.transcriptProjecting()) host.stopTranscriptWatcher();
    } else {
      host.startSelfResumedTurn();
    }
    host.markPromptDispatch();
    let response: Promise<PromptResponse>;
    try {
      response = host.dispatchContinuePrompt(sessionId);
    } catch (err) {
      log.error('engine.antigravity', 'interaction continuation prompt dispatch failed', undefined, err);
      if (host.turnActive()) host.finishTurnError();
      return;
    }
    await host.attachTurnResponse(response);
  } finally {
    host.setContinuationInFlight(false);
  }
}

export function hasAntigravitySpontaneousStopNotice(tail: string, quota: AntigravityQuotaClassifier): boolean {
  return Boolean(quota.quotaNotice(tail) || antigravityTerminalFailure(tail));
}

export function computeSelfResumedStopNoticeDelay(
  selfResumed: boolean,
  hasTurnResponse: boolean,
  tail: string,
  quota: AntigravityQuotaClassifier,
  quietMs: number,
): number | undefined {
  if (!selfResumed || hasTurnResponse || !hasAntigravitySpontaneousStopNotice(tail, quota)) {
    return undefined;
  }
  return Math.min(quietMs, SELF_RESUMED_STOP_NOTICE_CONFIRM_MS);
}

export interface SpontaneousTurnStopHost {
  readonly tail: string;
  readonly model: string;
  readonly quota: AntigravityQuotaClassifier;
  readonly failureLogMark?: AntigravityFailureLogMark;
  readonly stderrTail?: readonly string[];
  readonly classifyTurnError: (notice: string) => AntigravityTurnError;
  readonly setTurnError: (error: AntigravityTurnError) => void;
  readonly finishTurn: (stopReason: 'error' | 'background') => void;
  readonly onNormalEnd?: () => void;
}

export function settleAntigravitySpontaneousTurnStop(host: SpontaneousTurnStopHost): void {
  const terminalFailure = antigravityTerminalFailure(host.tail);
  const decision = decidePromptStop({
    stopReason: 'end_turn',
    tail: host.tail,
    quotaNotice: host.quota.quotaNotice(host.tail) ?? undefined,
    terminalFailure,
  });
  if (decision.kind === 'quota') {
    compatAudit.record('antigravity', 'protocol-mismatch', 'quota notice returned as assistant text', host.model);
    host.setTurnError(host.classifyTurnError(decision.notice));
    host.finishTurn('error');
    return;
  }
  if (decision.kind === 'terminal') {
    const detail =
      (host.failureLogMark ? readAntigravityFailureLog(host.failureLogMark) : undefined) ??
      parseAntigravityFailureLog((host.stderrTail ?? []).slice(-12).join('\n')) ??
      parseAntigravityTerminalNotice(terminalFailure);
    compatAudit.record('antigravity', 'protocol-mismatch', 'agent terminated notice', detail?.kind ?? 'unknown');
    host.setTurnError(antigravityFailureError(detail));
    host.finishTurn('error');
    return;
  }
  if (decision.kind === 'end' && decision.unrecognizedQuota) {
    compatAudit.record('antigravity', 'protocol-mismatch', 'unrecognized quota notice suffix', host.tail.length);
  }
  host.onNormalEnd?.();
  host.finishTurn('background');
}

export interface SelfResumedQuietEvaluateContext {
  readonly processAlive: boolean;
  readonly acpBusy: boolean;
  readonly quietMs: number;
  readonly peekTranscript: () => SelfResumedTranscriptPeek;
  readonly pollExecutorFailure: () => AntigravityFailureDetail | undefined;
  readonly onExecutorFailure: (detail: AntigravityFailureDetail) => void;
  readonly hasStopNotice?: () => boolean;
  readonly onProgress?: () => void;
  readonly onMaxWaitExceeded?: (silentMs: number) => void;
}

/**
 * SelfResumedQuietMonitor — ACP 自起接续回合静默判停状态机：
 *   · 有在途审批/提问/ACP工具 → 按 quietMs 继续等待；
 *   · 否则先查 acp-server 终态报错（避免静默等死），再只读探测本地转录状态；
 *   · 无转录文件（含测试替身）→ 立刻收口，保持原 quietMs 语义；
 *   · 转录仍处中间态（工具未出 GENERIC / 思考中尚未写完 PLANNER）→ 切 2s 短复检；
 *     转录水印有增长即重置停滞起点（多步工具可安全跨越总时长 5 分钟），同时无增量超过
 *     maxWaitMs 才兜底放行；
 *   · 从中间态等待后首次看到 PLANNER_RESPONSE(toolCalls: []) → 留一次 2s 静默确认窗，
 *     防转录先行写盘时抢在尾段 text.delta / usage_update 之前关闭回合。
 */
export class SelfResumedQuietMonitor {
  private active = false;
  private lastProgressAt = 0;
  private lastWatermark: string | undefined;
  private hadDeferredFromAcpQuiet = false;
  private completedSince: number | undefined;

  constructor(
    private readonly maxWaitMs: number,
    private readonly recheckMs: number = SELF_RESUMED_TRANSCRIPT_RECHECK_MS,
    private readonly settleConfirmMs: number = SELF_RESUMED_TRANSCRIPT_RECHECK_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  start(initialWatermark?: string): void {
    this.active = true;
    this.lastProgressAt = this.now();
    this.lastWatermark = initialWatermark;
    this.hadDeferredFromAcpQuiet = false;
    this.completedSince = undefined;
  }

  onAcpFrame(initialWatermark?: string | (() => string)): void {
    if (!this.active) {
      this.start(typeof initialWatermark === 'function' ? initialWatermark() : initialWatermark);
      return;
    }
    this.lastProgressAt = this.now();
    this.lastWatermark = undefined;
    this.hadDeferredFromAcpQuiet = false;
    this.completedSince = undefined;
  }

  reset(): void {
    this.active = false;
    this.lastProgressAt = 0;
    this.lastWatermark = undefined;
    this.hadDeferredFromAcpQuiet = false;
    this.completedSince = undefined;
  }

  evaluate(ctx: SelfResumedQuietEvaluateContext): SelfResumedWaitOutcome {
    if (!this.active || !ctx.processAlive) return 'abort';
    const ts = this.now();
    if (ctx.acpBusy) {
      this.lastProgressAt = ts;
      this.hadDeferredFromAcpQuiet = false;
      this.completedSince = undefined;
      return { waitMs: ctx.quietMs };
    }
    const failure = ctx.pollExecutorFailure();
    if (failure) {
      ctx.onExecutorFailure(failure);
      return 'abort';
    }
    if (ctx.hasStopNotice?.()) return 'settle';
    const tx = ctx.peekTranscript();
    if (tx.phase === 'no-transcript') return 'settle';
    if (this.lastWatermark !== undefined && tx.watermark !== this.lastWatermark) {
      this.lastProgressAt = ts;
      ctx.onProgress?.();
    }
    this.lastWatermark = tx.watermark;

    if (tx.phase === 'completed') {
      if (!this.hadDeferredFromAcpQuiet) return 'settle';
      const confirmMs = Math.min(ctx.quietMs, this.settleConfirmMs);
      if (this.completedSince === undefined) {
        this.completedSince = ts;
        return { waitMs: confirmMs };
      }
      const waited = ts - this.completedSince;
      if (waited < confirmMs) return { waitMs: confirmMs - waited };
      return 'settle';
    }

    const silentMs = ts - this.lastProgressAt;
    if (silentMs >= this.maxWaitMs) {
      ctx.onMaxWaitExceeded?.(silentMs);
      return 'settle';
    }
    this.hadDeferredFromAcpQuiet = true;
    this.completedSince = undefined;
    return { waitMs: Math.min(ctx.quietMs, this.recheckMs, Math.max(1, this.maxWaitMs - silentMs)) };
  }
}

export const EXECUTOR_FAILURE_ATTRIBUTION_WAIT_MS = 1_000;

export function normalizeAntigravityExecutorFailureKey(detail: string): string {
  return antigravityDiagnostic(detail)
    .replace(
      /^(?:RESOURCE_EXHAUSTED|FAILED_PRECONDITION|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT|NOT_FOUND|INTERNAL|UNAVAILABLE)\s*(?:\(code\s+\d{3}\))?:\s*/i,
      '',
    )
    .trim()
    .toLowerCase();
}

/** 判断子代理硬额度失败是否应上浮为父会话切号（要求归属本会话 + 平台硬额度 + 非跨通道独立模型）。 */
export function shouldEscalateAntigravitySubagentQuota(params: {
  owned: boolean;
  detail: string;
  childModel?: string;
  parentModel?: string;
}): boolean {
  if (!params.owned || !isAntigravitySubagentHardQuotaDetail(params.detail)) return false;
  const childChannel = params.childModel ? antigravityChannelForModel(params.childModel) : 'unknown';
  const parentChannel = params.parentModel ? antigravityChannelForModel(params.parentModel) : 'unknown';
  return !(childChannel !== 'unknown' && parentChannel !== 'unknown' && childChannel !== parentChannel);
}

export interface AntigravityExecutorFailureArbiterHost {
  readonly waitMs: () => number;
  readonly isActive: () => boolean;
  readonly isPostCancel: () => boolean;
  readonly isTurnActive: () => boolean;
  readonly hasPendingSubagentWork: () => boolean;
  readonly hasOnlyDifferentChannelWork: () => boolean;
  readonly parentModel: () => string | undefined;
  readonly onUnattributedFailure: (detail: AntigravityFailureDetail) => void;
}

/**
 * AntigravityExecutorFailureArbiter — acp-server 日志报错与子代理失败通知的归属仲裁器。
 *
 * 强制不变量：
 *  - 硬额度（quota）优先级严格高于通用 429（transient），后者绝不降级覆写前者；
 *  - 跨通道子代理/通用 429 的日志行与通知文本经统一归一化键精确抵消；
 *  - 硬额度在单窗归属期内未获跨通道子代理认领、且非纯跨通道子代理工作时上浮父会话切号。
 */
export class AntigravityExecutorFailureArbiter {
  private pending: AntigravityFailureDetail | undefined;
  private pendingAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private readonly workerCredits = new Map<string, number>();

  constructor(private readonly host: AntigravityExecutorFailureArbiterHost) {}

  get hasPending(): boolean {
    return this.pending !== undefined;
  }

  clearPending(): void {
    this.pending = undefined;
    this.pendingAt = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  resetAll(): void {
    this.workerCredits.clear();
    this.clearPending();
  }

  recordWorkerFailure(detail: string): void {
    const failureKey = normalizeAntigravityExecutorFailureKey(detail);
    if (this.pending && normalizeAntigravityExecutorFailureKey(this.pending.detail) === failureKey) {
      this.clearPending();
      return;
    }
    const prev = this.workerCredits.get(failureKey) ?? 0;
    this.workerCredits.delete(failureKey);
    this.workerCredits.set(failureKey, prev + 1);
    while (this.workerCredits.size > 32) {
      const oldest = this.workerCredits.keys().next().value;
      if (oldest === undefined) break;
      this.workerCredits.delete(oldest);
    }
  }

  private consumeWorkerCredit(detail: string): boolean {
    const key = normalizeAntigravityExecutorFailureKey(detail);
    const count = this.workerCredits.get(key) ?? 0;
    if (count <= 0) return false;
    if (count === 1) this.workerCredits.delete(key);
    else this.workerCredits.set(key, count - 1);
    return true;
  }

  private armTimer(): void {
    if (this.timer || !this.host.isActive()) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.pending || !this.host.isActive() || this.host.isPostCancel()) return;
      if (this.pending.kind !== 'quota' && this.host.hasPendingSubagentWork()) {
        this.armTimer();
        return;
      }
      const pending = this.pending;
      this.clearPending();
      if (pending.kind === 'quota' && !this.host.isTurnActive() && this.host.hasOnlyDifferentChannelWork()) {
        log.info('engine.antigravity', 'unattributed quota log ignored: all pending subagents are on another channel', {
          parentModel: this.host.parentModel(),
        });
        return;
      }
      this.host.onUnattributedFailure(pending);
    }, this.host.waitMs());
    this.timer.unref?.();
  }

  arbitrate(detail: AntigravityFailureDetail | undefined, latched: boolean): AntigravityFailureDetail | undefined {
    if (latched) return undefined;
    const waitMs = this.host.waitMs();
    if (detail?.kind === 'quota') {
      if (this.consumeWorkerCredit(detail.detail)) return undefined;
      if (!this.host.hasPendingSubagentWork()) {
        this.clearPending();
        return detail;
      }
      if (this.pending?.kind !== 'quota') {
        this.clearPending();
        this.pending = detail;
        this.pendingAt = Date.now();
        this.armTimer();
        return undefined;
      }
    } else if (detail?.kind === 'transient') {
      if (this.consumeWorkerCredit(detail.detail)) return undefined;
      if (this.pending?.kind !== 'quota') {
        const shouldDefer = this.host.hasPendingSubagentWork() || !this.pending;
        if (shouldDefer) {
          if (!this.pending) this.pendingAt = Date.now();
          this.pending = detail;
          this.armTimer();
          return undefined;
        }
      }
    }
    if (this.pending && this.pending.kind !== 'quota' && this.host.hasPendingSubagentWork()) {
      return undefined;
    }
    if (this.pending && Date.now() - this.pendingAt < waitMs) return undefined;
    if (this.pending) {
      const pending = this.pending;
      this.clearPending();
      if (pending.kind === 'quota' && !this.host.isTurnActive() && this.host.hasOnlyDifferentChannelWork()) {
        return undefined;
      }
      return pending;
    }
    return detail;
  }
}
