/**
 * antigravityAdapterTurnFlow —— Antigravity 启动失败分类、回合停止裁决与 session/update 投影流。
 * 从 AntigravityAdapter.ts 抽出。
 */
import type { SessionConfigOption, SessionNotification } from '@agentclientprotocol/sdk';

import type { AntigravityAccountSlotId } from '@shared/antigravity';
import type { ToolCallStatus, UsageInfo } from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { AntigravityQuotaClassifier } from '../../providers/antigravity/ports';
import type { AcpSessionCore } from '../acp/acpSessionCore';
import { acpConfigValues as configValues } from '../acp/acpWire';
import { estimateApiCalls, feedUsage, usageFromBreakdown, type UsageBreakdown } from '../turnUsage';
import type { BackgroundLedger } from '../backgroundLedger';
import { compatAudit } from '../compatAudit';
import type { DialectCensusTracker, TurnLifecycleKernel, WireDecodeResult } from '../ir';
import type { buildToolContent } from '../toolCard';
import type { TurnWatchdog } from '../turnWatchdog';
import { parseAntigravityChildToolCallId, resolveAntigravityModelId } from './antigravityAcp';
import type { AntigravityBackgroundCommandTracker } from './antigravityBackgroundCommandTracker';
import {
  antigravityTerminalFailure,
  readAntigravityFailureLog,
  parseAntigravityFailureLog,
  parseAntigravityTerminalNotice,
  antigravityFailureError,
  type AntigravityFailureLogMark,
} from './antigravityFailure';
import { computeSelfResumedStopNoticeDelay } from './antigravityContinuation';
import { isAntigravityAuthRequired } from './antigravityProtocol';
import { decidePromptStop } from './antigravityStopPolicy';
import type { AntigravitySubagentController } from './antigravitySubagentController';
import type { AntigravityTranscriptWatcher } from './antigravityTranscriptWatch';
import { isAntigravityModelUnavailableDetail, type AntigravityTurnError } from './antigravityTurnError';
import {
  hasExistingAntigravityCardFrame,
  isAntigravityToolUpdateKind,
  readAntigravityCompletionForSuppression,
  type AntigravityTurnSuppression,
} from './antigravityTurnSuppression';
import {
  classifyAntigravityStopReason,
  decodeAntigravityInboundUpdate,
  dispatchAntigravityDecodedUpdate,
  emitAntigravityUnknownStopReason,
} from './dialect';
import type { PendingPermission } from './antigravityAdapterInteractions';

/** 值得接管成自起回合的 session/update 种类（排除配置/用量/标题等元信息帧）。 */
const SELF_RESUME_UPDATE_KINDS: ReadonlySet<string> = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
]);

export interface AntigravityStartFailureReport {
  startCode: string;
  statusReason: 'auth-required' | 'account-restricted' | 'model-unavailable' | 'start-failed';
  message: string;
  ingestError: boolean;
  auditKind: 'rejected-method' | 'protocol-mismatch';
  auditSummary: string;
  detail: string;
}

export function classifyAntigravityStartFailure(input: {
  error: unknown;
  quota: AntigravityQuotaClassifier;
  accountSlot?: AntigravityAccountSlotId;
  stderrTail: readonly string[];
}): AntigravityStartFailureReport {
  const auth = isAntigravityAuthRequired(input.error);
  const detail = input.error instanceof Error ? input.error.message : String(input.error);
  const restricted = input.quota.classifyAccountError(detail) === 'restricted';
  const modelUnavailable = !auth && !restricted && isAntigravityModelUnavailableDetail(detail);
  const stderr = input.stderrTail.slice(-8).join('\n');
  const authHint =
    input.accountSlot && input.accountSlot > 1
      ? L(
          `请在设置 → Antigravity → #${input.accountSlot} 完成隔离账号登录`,
          `Sign in to isolated account #${input.accountSlot} under Settings → Antigravity`,
        )
      : L('请先运行 agy acp --login 完成官方登录', 'Run agy acp --login to sign in');
  const startCode = auth
    ? 'antigravity-auth-required'
    : restricted
      ? 'antigravity-account-restricted'
      : modelUnavailable
        ? 'antigravity-model-unavailable'
        : 'antigravity-start-failed';
  const message = auth
    ? L(`Antigravity CLI 未登录：${authHint}，然后重试`, `Antigravity CLI is not signed in. ${authHint}, then retry`)
    : modelUnavailable
      ? L(
          `Antigravity 当前账号不支持所选模型或思考深度（可能 Pro 会员已失效）：${detail}`,
          `Antigravity current account does not support the requested model or thinking level (Pro membership may have expired): ${detail}`,
        )
      : L(
          `Antigravity ACP 启动失败：${detail}${stderr ? `\n${stderr}` : ''}`,
          `Failed to start Antigravity ACP: ${detail}${stderr ? `\n${stderr}` : ''}`,
        );
  return {
    startCode,
    statusReason: auth
      ? 'auth-required'
      : restricted
        ? 'account-restricted'
        : modelUnavailable
          ? 'model-unavailable'
          : 'start-failed',
    message,
    ingestError: !modelUnavailable,
    auditKind: auth || restricted || modelUnavailable ? 'rejected-method' : 'protocol-mismatch',
    auditSummary: auth
      ? 'authentication required'
      : restricted
        ? 'account restricted'
        : modelUnavailable
          ? 'model unavailable'
          : 'ACP start failed',
    detail,
  };
}

export interface AntigravityTurnFlowHost {
  readonly core: AcpSessionCore<PendingPermission, SessionConfigOption>;
  readonly kernel: TurnLifecycleKernel;
  /** 统一解码入口（= `pipeline.applyDecodeResult`）。 */
  applyDecodeResult(result: WireDecodeResult): void;
  readonly turnWatchdog: TurnWatchdog;
  readonly dialectCensus: DialectCensusTracker;
  readonly suppression: AntigravityTurnSuppression;
  readonly background: BackgroundLedger;
  readonly bgCommands: AntigravityBackgroundCommandTracker;
  readonly subagents: AntigravitySubagentController;
  readonly transcriptWatcher: AntigravityTranscriptWatcher;
  readonly quota: AntigravityQuotaClassifier;
  readonly seenToolCallIds: Set<string>;
  hasActiveWorkflowRuns(): boolean;
  readonly disposed: boolean;
  readonly sessionId: string;
  readonly turnId: number;
  readonly turnActive: boolean;
  readonly selfResumed: boolean;
  readonly hasTurnResponse: boolean;
  getModel(): string;
  setModelValue(model: string): void;
  getModels(): string[];
  getDroppedModelExpected(): string | undefined;
  setDroppedModelExpected(model: string | undefined): void;
  getTurnTextTail(): string;
  appendTurnTextTail(text: string): void;
  getTurnUsageUpdateSeen(): boolean;
  markTurnUsageUpdateSeen(): void;
  setTurnError(error: { message: string; code?: string; transient?: boolean; quotaExhausted?: boolean }): void;
  getTurnFailureLogMark(): AntigravityFailureLogMark | undefined;
  getStderrTail(): readonly string[];
  markNeedsTranscriptCursorSync(): void;
  classifyTurnError(detail: string): AntigravityTurnError;
  adoptSelfResumedTurn(reason: string): void;
  getSelfResumedQuietMs(): number;
  armSelfResumedQuiet(initialDelayMs?: number): void;
  onAcpFrameForMonitor(): void;
  markTurnVisibleOutput(): void;
  applyInFlightUsageUpdate(turnUsage: UsageBreakdown): void;
  syncUsageContext(): void;
  applyTurnSummaryUsage(summary: { contextUsed?: number; usage?: UsageInfo }): void;
  settleSpontaneousTurnStop(
    tail: string,
    opts?: { skipTranscriptSync?: boolean; onNormalEnd?: () => void },
  ): void;
  onTurnFinishedFromTranscript(): void;
  onUserMessage(text: string): void;
  upsertTool(
    update: Record<string, unknown>,
    isUpdate: boolean,
    extraContent?: Parameters<typeof buildToolContent>[0],
    forcedStatus?: ToolCallStatus,
  ): void;
  announceModels(): void;
  announceThinking(): void;
  announceModes(): void;
  emitUsageUpdate(): void;
  markCommandsReady(): void;
  finishTurn(stopReason: string): void;
}

export function syncAntigravityUsageContext(
  core: AcpSessionCore<PendingPermission, SessionConfigOption>,
): void {
  core.turnUsage.setContext({
    used: core.contextUsed || undefined,
    max: core.contextSize || undefined,
  });
}

export function applyAntigravityInFlightUsage(input: {
  core: AcpSessionCore<PendingPermission, SessionConfigOption>;
  turnActive: boolean;
  turnUsage: UsageBreakdown;
  toolCallCount: number;
  model: string;
}): void {
  if (!input.turnActive) return;
  input.core.turnUsage.clearInFlight();
  input.core.turnUsage.addInFlight(input.turnUsage, {
    calls: estimateApiCalls(input.toolCallCount),
    model: input.model || undefined,
  });
  syncAntigravityUsageContext(input.core);
}

export function applyAntigravitySummaryUsage(input: {
  core: AcpSessionCore<PendingPermission, SessionConfigOption>;
  model: string;
  turnUsageUpdateSeen: boolean;
  summary: { contextUsed?: number; usage?: UsageInfo };
}): void {
  if (!input.turnUsageUpdateSeen && input.summary.contextUsed !== undefined) {
    input.core.contextUsed = input.summary.contextUsed;
  }
  if (!input.summary.usage) return;
  input.core.turnUsage.clearInFlight();
  feedUsage(input.core.turnUsage, input.summary.usage, {
    model: input.model || undefined,
    timing:
      input.summary.usage.genMs && input.summary.usage.genMs > 0
        ? { genMs: input.summary.usage.genMs }
        : { untimed: 'engine-no-signal' },
  });
}

/** 崩溃/取消时 PromptResponse 未抵达：把途中收到的 `_meta.antigravity.turnUsage` 落入 settled 账本。 */
export function promoteAntigravityInFlightUsage(
  core: AcpSessionCore<PendingPermission, SessionConfigOption>,
  model: string,
): void {
  if (core.turnUsage.peek()) return;
  const inFlight = core.turnUsage.peekInFlight();
  if (!inFlight) return;
  const promoted = usageFromBreakdown(inFlight.total, {
    apiCalls: inFlight.calls,
    apiCallsEstimated: true,
    contextUsed: core.contextUsed || undefined,
    contextMax: core.contextSize || undefined,
  });
  applyAntigravitySummaryUsage({
    core,
    model,
    turnUsageUpdateSeen: true,
    summary: { usage: promoted },
  });
}

export async function resolveAntigravityTurnDecision(
  host: AntigravityTurnFlowHost,
  response: unknown,
  stopReason: string,
): Promise<void> {
  const tail = host.getTurnTextTail();
  const terminalFailure = antigravityTerminalFailure(tail);
  const decision = decidePromptStop({
    stopReason,
    tail,
    quotaNotice: host.quota.quotaNotice(tail) ?? undefined,
    terminalFailure,
  });
  if (decision.kind !== 'unknown') {
    host.applyDecodeResult(
      classifyAntigravityStopReason(stopReason, response, host.dialectCensus),
    );
  }
  if (decision.kind === 'end') {
    if (decision.unrecognizedQuota) {
      compatAudit.record('antigravity', 'protocol-mismatch', 'unrecognized quota notice suffix', tail.length);
    }
    const runningTaskIds = host.transcriptWatcher.collectTurnEndRunningTaskIds();
    const turnEndTasks = host.transcriptWatcher.turnEndTaskState();
    host.subagents.bindFromTranscript();
    host.subagents.scheduleBinding();
    host.bgCommands.promoteAtTurnEnd(runningTaskIds, turnEndTasks);
    host.finishTurn(host.selfResumed ? 'background' : 'end_turn');
    return;
  }
  if (decision.kind === 'cancelled') {
    host.finishTurn('cancelled');
    return;
  }
  if (decision.kind === 'quota') {
    compatAudit.record('antigravity', 'protocol-mismatch', 'quota notice returned as assistant text', host.getModel());
    host.setTurnError(host.classifyTurnError(decision.notice));
    host.finishTurn('error');
    return;
  }
  if (decision.kind === 'terminal') {
    const mark = host.getTurnFailureLogMark();
    let detail = mark ? readAntigravityFailureLog(mark) : undefined;
    if (!detail && mark) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      detail = readAntigravityFailureLog(mark);
    }
    detail ??= parseAntigravityFailureLog(host.getStderrTail().slice(-12).join('\n'));
    detail ??= parseAntigravityTerminalNotice(terminalFailure);
    compatAudit.record('antigravity', 'protocol-mismatch', 'agent terminated notice', detail?.kind ?? 'unknown');
    host.setTurnError(antigravityFailureError(detail));
    host.finishTurn('error');
    return;
  }
  if (decision.kind === 'unknown') {
    emitAntigravityUnknownStopReason(decision.stopReason, host.applyDecodeResult, host.dialectCensus);
    host.setTurnError({
      message: L(
        `Antigravity 返回未知停止原因：${decision.stopReason}`,
        `Antigravity returned an unknown stop reason: ${decision.stopReason}`,
      ),
      code: 'antigravity-stop-unknown',
    });
    host.finishTurn('error');
    return;
  }
  host.setTurnError({ message: decision.message, code: decision.code });
  host.finishTurn('error');
}

export function finishAntigravityTranscriptTurn(
  host: AntigravityTurnFlowHost,
  summary: { contextUsed?: number; usage?: UsageInfo; tailText: string },
): void {
  host.markNeedsTranscriptCursorSync();
  host.applyTurnSummaryUsage(summary);
  host.settleSpontaneousTurnStop(summary.tailText, {
    skipTranscriptSync: true,
    onNormalEnd: () => {
      host.bgCommands.promoteAtTurnEnd([]);
      host.onTurnFinishedFromTranscript();
    },
  });
}

export function dispatchAntigravitySessionUpdate(
  host: AntigravityTurnFlowHost,
  params: SessionNotification,
): void {
  if (host.disposed || (params.sessionId && params.sessionId !== host.sessionId)) return;
  const inbound = decodeAntigravityInboundUpdate(params, host.dialectCensus);
  host.applyDecodeResult(inbound.result);
  if (inbound.decoded.kind === 'invalid') return;
  host.turnWatchdog.feed();
  const kind = inbound.updateKind;
  const isMetaUpdate =
    kind === 'config_option_update' ||
    kind === 'available_commands_update' ||
    kind === 'current_mode_update' ||
    kind === 'usage_update' ||
    kind === 'session_info_update';
  const rawCompletion = readAntigravityCompletionForSuppression(inbound.textPreview);
  // agent_message_chunk 可能是助手正文引用/讨论 <SYSTEM_MESSAGE> 失败样本：
  // 仅当 failure 指向本控制器正在追踪的子会话时才按系统通知拦截，避免误吞正文或误切号。
  const completion =
    rawCompletion?.subagentFailure &&
    kind !== 'user_message_chunk' &&
    !host.subagents.hasChild(rawCompletion.subagentFailure.childId)
      ? undefined
      : rawCompletion;
  const existingToolUpdate = hasExistingAntigravityCardFrame({
    kind,
    toolCallId: inbound.toolCallId,
    seenToolCallIds: host.seenToolCallIds,
    completion,
    backgroundCommandsByTask: host.bgCommands.byTask,
    unlinkedBackgroundCommands: host.bgCommands.unlinked,
    hasChild: (childId) => host.subagents.hasChild(childId),
  });
  const suppressed = host.suppression.shouldSuppressUpdate({
    turnActive: host.turnActive,
    backgroundPending: host.background.hasPending() || host.hasActiveWorkflowRuns(),
    idleUpdatesSuppressed: host.suppression.idleSuppressed,
    isMetaUpdate,
    existingToolUpdate,
  });
  if (suppressed) {
    host.suppression.noteSuppressedFrame(host.turnId, suppressed.reason, kind);
    return;
  }
  if (completion) {
    host.onUserMessage(completion.text);
    return;
  }
  const childToolFrame =
    isAntigravityToolUpdateKind(kind) &&
    Boolean(inbound.toolCallId && parseAntigravityChildToolCallId(inbound.toolCallId, host.sessionId));
  if (!host.turnActive && childToolFrame) {
    return;
  }
  if (!host.turnActive && kind && SELF_RESUME_UPDATE_KINDS.has(kind)) {
    host.adoptSelfResumedTurn(kind);
  } else if (host.selfResumed && !host.hasTurnResponse) {
    host.onAcpFrameForMonitor();
    host.armSelfResumedQuiet();
  }

  dispatchAntigravityDecodedUpdate(inbound.decoded, {
    onAgentText: (text) => {
      host.markTurnVisibleOutput();
      host.appendTurnTextTail(text);
      host.kernel.applyIntent({ kind: 'text.delta', turnId: host.turnId, text });
      const noticeDelay = computeSelfResumedStopNoticeDelay(
        host.selfResumed,
        host.hasTurnResponse,
        host.getTurnTextTail(),
        host.quota,
        host.getSelfResumedQuietMs(),
      );
      if (noticeDelay !== undefined) host.armSelfResumedQuiet(noticeDelay);
    },
    onAgentThought: (text) => {
      host.markTurnVisibleOutput();
      host.kernel.applyIntent({ kind: 'thinking.delta', turnId: host.turnId, text });
    },
    onUserText: (text) => host.onUserMessage(text),
    onToolCall: (update, isUpdate) => host.upsertTool(update, isUpdate),
    onPlanEntries: (entries) => {
      if (entries.length > 0) host.markTurnVisibleOutput();
      host.kernel.applyIntent({ kind: 'plan.update', turnId: host.turnId, entries });
    },
    onCommands: (commands) => {
      host.kernel.applyIntent({ kind: 'commands.update', commands });
      host.markCommandsReady();
    },
    onCurrentMode: () => host.announceModes(),
    onConfigOptions: (raw) => {
      const previousModel = host.getDroppedModelExpected() ?? host.getModel();
      host.core.setConfigOptions(Array.isArray(raw) ? (raw as SessionConfigOption[]) : []);
      const modelOption = host.core.findConfigOption('model');
      const thoughtOption = host.core.findConfigOption('thought_level');
      const available = configValues(modelOption);
      const rawCurrent = typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined;
      const resolved = resolveAntigravityModelId(
        rawCurrent,
        typeof thoughtOption?.currentValue === 'string' ? thoughtOption.currentValue : undefined,
        host.getModels(),
        host.getModel(),
      );
      if (
        previousModel &&
        rawCurrent &&
        available.length > 0 &&
        resolved !== previousModel &&
        !available.includes(previousModel)
      ) {
        host.setDroppedModelExpected(previousModel);
        log.warn('engine.antigravity', 'config_option_update dropped active model', {
          from: previousModel,
          to: resolved,
        });
      } else if (rawCurrent && resolved === previousModel) {
        host.setDroppedModelExpected(undefined);
      }
      host.setModelValue(resolved);
      if (!host.getDroppedModelExpected()) {
        host.announceModels();
        host.announceThinking();
      }
      host.announceModes();
    },
    onUsage: (usage) => {
      if (host.turnActive && usage.used > 0) host.markTurnUsageUpdateSeen();
      host.core.applyUsageUpdate(usage);
      host.syncUsageContext();
      if (usage.turnUsage) host.applyInFlightUsageUpdate(usage.turnUsage);
      host.emitUsageUpdate();
    },
    onSessionInfo: (title) => host.kernel.applyIntent({ kind: 'session.meta', patch: { title } }),
  });
}
