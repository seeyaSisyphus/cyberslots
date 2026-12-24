import { randomUUID } from 'node:crypto';

import type {
  ClientSideConnection,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  LoadSessionResponse,
  NewSessionResponse,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
  McpServer,
} from '@agentclientprotocol/sdk';

import {
  antigravityCanonicalModelId,
  antigravityEffortFromModelId,
  clampAntigravityEffort,
  type AntigravityAccountSlotId,
} from '@shared/antigravity';
import { appendBoundedTailWindow } from '@shared/text';
import type {
  PermissionMode,
  ToolCallContent,
  ToolCallStatus,
  UnifiedMessage,
  UsageInfo,
  WorkflowAgentTranscript,
} from '@shared/types';

import { L } from '../../i18n';
import { announceAntigravityModes, antigravityInitialPermissionMode, antigravityInitialPlanActive, antigravityModeValue, antigravityReadOnlyAttestation, assertAntigravityModeMutable, assertAntigravityReadOnlyPlanAvailable, buildAntigravityLaunchArgs, buildAntigravitySessionParamsFor, observeAntigravityModeOption, reapplyAntigravityReadOnlyModeAfterResume, resolveAntigravitySessionPlanActive, shouldFailMissingAntigravityMode } from './antigravityReadOnly';
import { log } from '../../log/logger';
import { sdkChannelFromConnection, type AcpChannel } from '../acp/acpChannel';
import { acpInitialize, acpOpenSession } from '../acp/acpHandshake';
import { AcpSessionCore } from '../acp/acpSessionCore';
import {
  AcpTurnDriver,
  type BackgroundCommandPlugin,
  type TranscriptSyncPlugin,
} from '../acp/acpTurnDriver';
import { BackgroundLedger } from '../backgroundLedger';
import { compatAudit } from '../compatAudit';
import type {
  CommandCatalogAware,
  ContextWindowAware,
  DialectCensusAware,
  DocumentCapable,
  EngineAdapter,
  Forkable,
  InFlightUsageSnapshot,
  PromptPreparable,
  TelemetryReadable,
} from '../EngineAdapter';
import {
  DialectCensusTracker,
  EngineSessionPipeline,
  TurnLifecycleKernel,
  type DialectCensusSnapshot,
  type EmittedEventSink,
  type ResolvedProtocolProfile,
  type TurnSettlementController,
} from '../ir';
// 单源：profile 定义在插件层，适配器只引用（保留 `DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE`
// 这个既有导出名，测试与 wire 解码仍从本文件取）。插件对适配器只是 createAdapter
// 里的**动态** import，故此处静态引用不构成模块初始化环。
import { DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE } from '../plugins/antigravity.plugin';
import { QuestionFlowController } from '../lifecycle/questionFlowController';
import type { QuestionSettleReason } from '../lifecycle/questionRegistry';
import { isTerminal } from '../lifecycle/toolCardRegistry';
import { SettledTools, type buildToolContent } from '../toolCard';
import { TurnUsageAccumulator, type UsageBreakdown } from '../turnUsage';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import {
  createAntigravityAcpProcess,
  type AntigravityAcpProcess,
  type AntigravityAcpProcessOptions,
} from './AntigravityAcpProcess';
import { acpConfigValues as configValues, acpToolStatus } from '../acp/acpWire';
import {
  acpToolOutputText,
  forkAntigravitySession,
  parseAntigravityChildToolCallId,
  resolveAntigravityModelId,
  resumeOrLoadAntigravitySession,
} from './antigravityAcp';
import { AntigravityBackgroundCommandTracker } from './antigravityBackgroundCommandTracker';
import {
  extractAntigravityManageTaskKill,
  parseAntigravityTaskCompletion,
  parseAntigravityTaskWaitInput,
  type OpenExecuteToolSummary,
} from './antigravityBackgroundTask';
import {
  AntigravityExecutorFailureArbiter,
  cancelAntigravityAdapter,
  ANTIGRAVITY_BG_PENDING_TIMEOUT_MS,
  EXECUTOR_FAILURE_ATTRIBUTION_WAIT_MS,
  SelfResumedQuietMonitor,
  canResumeIdleTranscriptWatch,
  hasAntigravitySpontaneousStopNotice,
  isSelfResumedTurnBusy,
  shouldEscalateAntigravitySubagentQuota,
  parseAntigravitySubagentFailure,
  parseAntigravitySubagentMessage,
  parseAntigravitySubagentQuotaFailure,
  runAntigravityInteractionContinuation,
  settleAntigravitySpontaneousTurnStop,
  type AntigravitySubagentFailure,
  type AntigravitySubagentMessage,
  type SelfResumedTranscriptPeek,
} from './antigravityContinuation';
import {
  prepareAntigravityTurnEndMeta,
  syncAntigravitySpontaneousTurnEnd,
} from './antigravityTurnEnd';
import {
  buildWindowStepRouteCallbacks,
  countNonWhitespace,
} from './antigravityTurnWindowBoundary';
import {
  antigravityCliLogDir,
  antigravityFailureError,
  antigravityFailureLogMark,
  pollAntigravityFailureLog,
  type AntigravityFailureDetail,
  type AntigravityFailureLogMark,
} from './antigravityFailure';
import { antigravityDiagnostic, isAntigravityAuthRequired, parseAntigravityInitialize, str } from './antigravityProtocol';
import {
  rememberAntigravityCatalog,
  rememberAntigravityCatalogTier,
  setAntigravityCatalogAuthority,
} from './antigravityCatalog';
import { extractAntigravityCatalogFromSession } from './antigravityCatalogProbe';
import type { AntigravityQuotaClassifier } from '../../providers/antigravity/ports';
import {
  classifyAntigravityTurnError,
  isAntigravityModelUnavailableDetail,
  type AntigravityTurnError,
} from './antigravityTurnError';
import { buildPromptTurnUsage } from './antigravityPromptUsage';
import { SelfResumedQuiet } from './antigravitySelfResumedQuiet';
import { AntigravityTurnSuppression, type AntigravitySuppressionTiming } from './antigravityTurnSuppression';
import { resolveSessionState } from './antigravitySessionState';
import {
  buildPromptBlocks,
  hasAntigravityNativePdfAttachment,
  preloadAntigravityNativePdfs,
  reconcileAntigravityNativePdfDocs,
  type AntigravitySessionParams,
} from './antigravitySessionInput';
import { subagentViewOf } from './antigravityToolViews';
import {
  decodeAntigravityModelsFrame,
  decodeAntigravityModesFrame,
  decodeAntigravityToolFrame,
} from './antigravityWireDecoder';
import { AntigravityTranscriptWatcher, antigravityTranscriptToolStatus, buildTranscriptToolCallUpdate, DEFAULT_TRANSCRIPT_POLL_MS, type AntigravityTranscriptStep } from './antigravityTranscriptWatch';
import { AntigravitySubagentController, DEFAULT_SUBAGENT_BIND_TIMEOUT_MS } from './antigravitySubagentController';
import {
  coalesceUnreadSubagentSteps,
  routeTranscriptWindowSteps,
  tagSubagentFailureTimestamp,
  tagSubagentMessageTimestamp,
} from './antigravitySubagentLifecycle';
import {
  attachAntigravitySubagentSessionFile,
  readAntigravityAdapterSubagentTranscript,
} from './antigravitySubagentTranscript';
import { AntigravityWorkflowCoordinator } from './antigravityWorkflow';
import {
  clearAntigravityWorkflowIoCache,
  readAntigravityWorkflowChildTranscript,
  readAntigravityWorkflowTaskLog,
} from './antigravityWorkflowIO';
import {
  ANTIGRAVITY_ACP_VERIFIED_VERSION,
  antigravityCliMissingMessage,
  antigravitySpawnEnv,
  resolveAntigravityCli,
  type AntigravitySpawnSpec,
} from './resolveAntigravity';
import {
  acquireAntigravityProcess,
  buildFreshAntigravityLeaseMeta,
  captureAntigravityStandbyToken,
  maybeScheduleAntigravityStandbyReplenish,
  releaseOrRecycleAntigravityProcess,
  resolveAndCheckAntigravityVersion,
  type AntigravityAcpStandbyPool,
  type AntigravityLeaseMeta,
} from './antigravityAcpStandbyPool';
import {
  AntigravityInteractionCoordinator,
  type PendingElicitation,
  type PendingPermission,
} from './antigravityAdapterInteractions';
import {
  applyAntigravityInFlightUsage,
  applyAntigravitySummaryUsage,
  classifyAntigravityStartFailure,
  dispatchAntigravitySessionUpdate,
  finishAntigravityTranscriptTurn,
  promoteAntigravityInFlightUsage,
  resolveAntigravityTurnDecision,
  syncAntigravityUsageContext,
  type AntigravityTurnFlowHost,
} from './antigravityAdapterTurnFlow';

const NOOP_QUOTA_CLASSIFIER: AntigravityQuotaClassifier = {
  quotaNotice: () => undefined,
  classifyAccountError: () => 'unavailable',
};

/** agy 自起接续回合的静默收口窗口。 */
export const SELF_RESUMED_QUIET_MS = 30_000;
/** 后台任务/子代理全结清后，等待 agy 将接续 PLANNER_RESPONSE 写入转录的保鲜期限（SSOT 定义于 `antigravityContinuation`）。 */
export { ANTIGRAVITY_BG_PENDING_TIMEOUT_MS };

type AntigravitySessionState = NewSessionResponse | (LoadSessionResponse & Partial<NewSessionResponse>);

export interface AntigravityAdapterOptions {
  cwd: string;
  modelId?: string;
  effort?: string;
  /** 生产插件路径开启：目标槽不支持请求思考档时沿阶梯向下钳制而非静默跳过。 */
  clampUnsupportedEffort?: boolean;
  permissionMode?: PermissionMode;
  planMode?: boolean;
  resumeSessionId?: string;
  quietResumeFallback?: boolean;
  extraDirs?: string[];
  mcpServers?: McpServer[];
  systemPrompt?: string;
  contextWindow?: number;
  cliPath?: string;
  acpArgs?: string[];
  accountSlot?: AntigravityAccountSlotId;
  /** 可选槽位目录缓存键（生产插件传入）；仅在显式提供时从会话握手被动回写目录与官方 tier。 */
  catalogKey?: string;
  credentialIsolated?: boolean;
  env?: NodeJS.ProcessEnv;
  quota?: AntigravityQuotaClassifier;
  unattended?: boolean;
  readOnly?: boolean;
  turnTimeoutMin?: number;
  selfResumedQuietMs?: number;
  backgroundPendingTimeoutMs?: number;
  transcriptPollMs?: number;
  workflowPollMs?: number;
  workflowDrainMs?: number;
  workflowMaxStallMs?: number;
  subagentDispatchBindTimeoutMs?: number;
  interactionStallMs?: number;
  executorFailureAttributionWaitMs?: number;
  replayQuietMs?: AntigravitySuppressionTiming;
  probeVersion?: (explicitPath?: string) => string | undefined;
  resolveSpawn?: (args: string[], explicitPath?: string) => AntigravitySpawnSpec;
  createProcess?: (options: AntigravityAcpProcessOptions) => AntigravityAcpProcess;
  standbyPool?: AntigravityAcpStandbyPool;
  protocolProfile?: ResolvedProtocolProfile;
}

/** 独立实例化 AntigravityAdapter 未从 plugin 注入时的保底协议画像（单源在 `plugins/antigravity.plugin.ts`）。 */
export { DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE };

export class AntigravityAdapter
  implements
    EngineAdapter,
    Forkable,
    CommandCatalogAware,
    ContextWindowAware,
    PromptPreparable,
    DialectCensusAware,
    TelemetryReadable,
    DocumentCapable
{
  readonly commandsReady: Promise<void>;
  readonly dialectCensus = new DialectCensusTracker('antigravity');
  private readonly nativeDocsSet = new Set<string>(['.pdf']);
  readonly nativeDocumentExtensions: ReadonlySet<string> = this.nativeDocsSet;
  private process: AntigravityAcpProcess | undefined;
  private sessionId: string;
  private started = false;
  private disposed = false;
  private initializeSystemPrompt = false;
  private nativeAudioPrompt = false;
  private initializeAgentVersion: string | undefined;
  private detectedCliVersion: string | undefined;
  private nativeResumeSessions = false;
  private nativeCloseSessions = false;
  private nativeForkSessions = false;
  private models: string[] = [];
  private model: string;
  private permissionMode: PermissionMode;
  private planActive: boolean;
  private turnUsageUpdateSeen = false;
  private turnResponse: Promise<PromptResponse> | undefined;
  private continuationInFlight = false;
  private turnTextTail = '';
  private turnTextNonWsLen = 0;
  /** 当前回合是否发出过任何用户可见输出（文本/思考/新工具卡/计划/交互题），供契约 575 showStats 判定。 */
  private turnHasVisibleOutput = false;
  private readonly seenToolCallIds = new Set<string>();
  private turnFailureLogMark: AntigravityFailureLogMark | undefined;
  private preserveNextFailureLogMark = false;
  private backgroundFailureLatched = false;
  private readonly executorFailure: AntigravityExecutorFailureArbiter;
  private turnError: { message: string; code?: string; transient?: boolean; quotaExhausted?: boolean } | undefined;
  private droppedModelExpected: string | undefined;
  private readonly background: BackgroundLedger;
  /** workflow / 子代理等派生流「不属于任何在途回合」的携带用量池。 */
  private readonly backgroundUsage: TurnUsageAccumulator;
  private readonly workflow: AntigravityWorkflowCoordinator;
  private readonly subagents: AntigravitySubagentController;
  private readonly bgCommands: AntigravityBackgroundCommandTracker;
  private readonly turnToolCallIds = new Set<string>();
  private readonly turnWatchdog: TurnWatchdog;
  private readonly core: AcpSessionCore<PendingPermission, SessionConfigOption>;
  /** 统一会话管线（K1–K7 + 多槽 TurnLifecycleKernel）。 */
  private readonly pipeline: EngineSessionPipeline;
  private readonly kernel: TurnLifecycleKernel;
  private readonly turnDriver: AcpTurnDriver<PendingPermission, SessionConfigOption>;
  private readonly questions: QuestionFlowController<PendingElicitation>;
  private readonly liveToolIds = new Set<string>();
  private readonly selfResumedQuiet: SelfResumedQuiet;
  private readonly selfResumedMonitor: SelfResumedQuietMonitor;

  private get turnSettlement(): TurnSettlementController {
    return this.turnDriver.turnSettlement;
  }

  private get turnId(): number {
    return this.turnDriver.turnId;
  }

  private get turnActive(): boolean {
    return this.turnDriver.turnActive;
  }

  private get selfResumed(): boolean {
    return this.turnDriver.selfResumed;
  }

  private set selfResumed(value: boolean) {
    this.turnDriver.selfResumed = value;
  }

  private readonly suppression: AntigravityTurnSuppression;
  private readonly readOnly: boolean;
  private readOnlyModeApplied = false;
  private readOnlyDriftSeen = false;
  private spawnedSkipPermissions = false;
  private pendingPermissionRespawn = false;
  private needsTranscriptCursorSync = false;
  private pendingModelSystemPromptSync = false;
  private respawning = false;
  private hadProcessError = false;
  private standbyLeaseMeta: AntigravityLeaseMeta | undefined;
  private readonly preparedPromptTokens = new Set<string>();
  private lastPreparedEffortToken: string | undefined;
  private preparedEffortApplied: string | undefined;
  private activeAcpArgs: string[] = [];
  private readonly transcriptWatcher: AntigravityTranscriptWatcher;
  private readonly quota: AntigravityQuotaClassifier;
  private readonly interactions: AntigravityInteractionCoordinator;
  private markCommandsReady: (() => void) | undefined;

  private static nextKernelSeq = 0;

  constructor(
    private readonly opts: AntigravityAdapterOptions,
    emit: EmittedEventSink,
  ) {
    this.suppression = new AntigravityTurnSuppression(
      {
        info: (message, data) => log.info('engine.antigravity', message, data),
        debug: (message, data) => log.debug('engine.antigravity', message, data),
      },
      opts.replayQuietMs,
    );
    this.readOnly = opts.readOnly === true;
    this.sessionId = opts.resumeSessionId ?? '';
    this.model = opts.modelId ?? '';
    this.permissionMode = antigravityInitialPermissionMode(this.readOnly, opts.permissionMode);
    this.planActive = antigravityInitialPlanActive(this.readOnly, opts.planMode);
    this.pipeline = new EngineSessionPipeline({
      engine: 'antigravity',
      sessionId: this.sessionId || `antigravity:${opts.cwd}#${++AntigravityAdapter.nextKernelSeq}`,
      profile: opts.protocolProfile ?? DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE,
      emit,
      // ACP 自起静默计时由 SelfResumedQuiet / TranscriptWatcher 统一驱动（契约 575），
      // 禁用 SettlementController 默认静默计时器避免与 CHECKPOINT 延长窗口竞态提前收口。
      clock: {
        now: () => Date.now(),
        setTimeout: () => 0,
        clearTimeout: () => undefined,
      },
      toolCardOptions: {
        getCwd: () => this.opts.cwd,
        cleanTitle: 'execute-only',
        settledGuard: true,
      },
    });
    this.kernel = this.pipeline.turnKernel;
    this.backgroundUsage = new TurnUsageAccumulator({
      profile: this.pipeline.profile.usage,
    });
    this.questions = new QuestionFlowController<PendingElicitation>({
      // K6 单一权威账：直接复用 pipeline 的提问内核，绝不再 private new 第二个。
      questionKernel: this.pipeline.question,
      emit: (ev) => {
        if (ev.type !== 'permission.resolved') return;
        this.kernel.applyIntent({
          kind: 'permission.resolved',
          requestId: ev.requestId,
          ...(ev.optionId !== undefined ? { optionId: ev.optionId } : {}),
          ...(ev.note !== undefined ? { note: ev.note } : {}),
        });
      },
    });
    this.core = new AcpSessionCore<PendingPermission, SessionConfigOption>({
      toolCards: this.kernel.toolCards,
      getCwd: () => this.opts.cwd,
      initialContextSize: opts.contextWindow ?? 0,
      usageProfile: this.pipeline.profile.usage,
      onToolNonTerminal: (id) => {
        if (this.selfResumed) this.liveToolIds.add(id);
      },
      onToolTerminal: (id) => this.liveToolIds.delete(id),
    });
    this.quota = opts.quota ?? NOOP_QUOTA_CLASSIFIER;
    this.selfResumedQuiet = new SelfResumedQuiet(opts.selfResumedQuietMs ?? SELF_RESUMED_QUIET_MS);
    const bgProfile = this.pipeline.profile.background;
    const bgPendingTtlMs = bgProfile
      ? (opts.backgroundPendingTimeoutMs ?? bgProfile.pendingTtlMs)
      : (opts.backgroundPendingTimeoutMs ?? ANTIGRAVITY_BG_PENDING_TIMEOUT_MS);
    this.selfResumedMonitor = new SelfResumedQuietMonitor(bgPendingTtlMs);
    this.background = new BackgroundLedger(
      {
        emit: (status) => this.kernel.applyIntent({ kind: 'background.status', ...status }),
        log: (msg, fields) => log.info('engine.antigravity', msg, fields),
      },
      bgProfile
        ? {
            ...bgProfile,
            pendingTtlMs: bgPendingTtlMs,
          }
        : {
            pendingChannel: true,
            pendingTtlMs: bgPendingTtlMs,
          },
    );
    this.bgCommands = new AntigravityBackgroundCommandTracker({
      background: this.background,
      emitFrame: (frame) => this.kernel.applyIntent(frame),
      upsertTool: (update, isUpdate, extraContent, forcedStatus) =>
        this.upsertTool(update, isUpdate, extraContent, forcedStatus),
      getCommandArg: (callId) =>
        str(this.core.toolArgs.get(callId)?.CommandLine) ?? str(this.core.toolArgs.get(callId)?.command),
      listOpenExecuteTools: () => {
        const openTools: OpenExecuteToolSummary<ToolCallStatus>[] = [];
        for (const id of this.turnToolCallIds) {
          const state = this.core.toolCards.get(id);
          if (state && !state.terminal && state.toolKind === 'execute' && !this.bgCommands.hasCall(id)) {
            openTools.push({ id, title: state.title ?? id, command: state.content?.command, status: state.status });
          }
        }
        return openTools;
      },
      isTurnActive: () => this.turnActive,
      clearFailureLatch: () => {
        this.backgroundFailureLatched = false;
      },
      continueTurn: (reason) => this.continueBackgroundTurn(reason),
    });
    this.transcriptWatcher = new AntigravityTranscriptWatcher(
      {
        sessionId: () => this.sessionId,
        cwd: opts.cwd,
        acpArgs: () => this.activeAcpArgs,
        ...(opts.env ? { env: opts.env } : {}),
        skipPermissions: () => this.spawnedSkipPermissions,
        isBusyOnAcp: () =>
          this.disposed ||
          !this.started ||
          this.respawning ||
          this.suppression.adoptionBlocked() ||
          (this.turnActive && !this.transcriptWatcher.isProjectingTurn),
        hasBackgroundPending: () =>
          this.background.hasPending() || this.workflow.hasActiveRuns(),
        isSubagentMessageConsumed: (childId, msg) => this.subagents.isCompletionHandled(childId, msg),
        isSubagentFailureConsumed: (failure) => this.subagents.isFailureHandled(failure),
        isTaskActive: (taskId) => this.isTranscriptTaskActive(taskId),
        matchesUnboundSubagentDispatch: (evidence) => this.subagents.matchesUnboundDispatch(evidence),
        getAcpTurnEvidence: () =>
          this.transcriptWatcher.isProjectingTurn
            ? undefined
            : {
                textTail: this.turnTextTail,
                textNonWsLen: this.turnTextNonWsLen,
                toolCallCount: this.turnToolCallIds.size,
              },
        onTaskCompletion: (task) => {
          if (this.workflow.onTaskCompletion(task, false)) return;
          this.bgCommands.settle(task, false);
        },
        onSubagentMessage: (msg) => this.settleSubagentCompletion(msg, false),
        onSubagentFailure: (failure) => this.settleSubagentFailure(failure),
        onOpenTurn: () => this.adoptTranscriptTurn(),
        onThinking: (text) => {
          this.turnWatchdog.feed();
          this.turnHasVisibleOutput = true;
          this.kernel.applyIntent({ kind: 'thinking.delta', turnId: this.turnId, text });
        },
        onText: (text) => {
          this.turnWatchdog.feed();
          this.turnHasVisibleOutput = true;
          this.turnTextTail = appendBoundedTailWindow(this.turnTextTail, text, 2048);
          this.kernel.applyIntent({ kind: 'text.delta', turnId: this.turnId, text });
        },
        onToolCall: (update, isUpdate) => {
          this.turnWatchdog.feed();
          this.upsertTool(update, isUpdate);
        },
        onTurnWindowSteps: (steps) => this.consumeTranscriptWindowSteps(steps),
        onCheckpoint: () => this.turnWatchdog.feed(),
        onTurnComplete: (summary) => this.finishTranscriptTurn(summary),
        onInteractionStall: () => {
          void this.runInteractionContinuationPrompt();
        },
        onBackgroundTaskStarted: (taskId) => this.bgCommands.linkUnlinked(taskId),
        hasPendingExecutorFailure: () => this.executorFailure.hasPending,
        pollExecutorFailure: () => this.pollExecutorFailure(),
        onExecutorFailure: (detail) => this.finishTranscriptFailure(detail),
      },
      {
        ...(opts.transcriptPollMs === undefined ? {} : { pollMs: opts.transcriptPollMs }),
        ...(opts.interactionStallMs === undefined ? {} : { stallMs: opts.interactionStallMs }),
      },
    );
    this.executorFailure = new AntigravityExecutorFailureArbiter({
      waitMs: () => this.opts.executorFailureAttributionWaitMs ?? EXECUTOR_FAILURE_ATTRIBUTION_WAIT_MS,
      isActive: () => !this.disposed && this.started,
      isPostCancel: () => this.suppression.postCancel,
      isTurnActive: () => this.turnActive,
      hasPendingSubagentWork: () => this.subagents.hasPendingWork,
      hasOnlyDifferentChannelWork: () => this.subagents.hasOnlyDifferentChannelWork(this.model),
      parentModel: () => this.model,
      onUnattributedFailure: (detail) => this.finishTranscriptFailure(detail),
    });
    this.subagents = new AntigravitySubagentController(() => ({
      background: this.background,
      transcript: this.transcriptWatcher,
      upsertTool: (update, isUpdate, extraContent, forcedStatus, turnId) =>
        this.upsertTool(update, isUpdate, extraContent, forcedStatus, turnId),
      emitIntent: (frame) => this.kernel.applyIntent(frame),
      getTurnId: () => this.turnId,
      canWatch: () => this.canWatchIdleTranscript(),
      isDisposed: () => this.disposed,
      isTurnActive: () => this.turnActive,
      sessionId: () => this.sessionId,
      cwd: () => this.opts.cwd,
      acpArgs: () => this.acpArgsForSubagent(),
      env: () => this.opts.env,
      pollMs: this.opts.transcriptPollMs ?? DEFAULT_TRANSCRIPT_POLL_MS,
      bindTimeoutMs: this.opts.subagentDispatchBindTimeoutMs ?? DEFAULT_SUBAGENT_BIND_TIMEOUT_MS,
      subagentCardProfile: this.pipeline.profile.subagentCard,
    }));
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin || DEFAULT_TURN_WATCHDOG_MIN,
      (minutes) => this.onWatchdogFire(minutes),
      () => this.onWatchdogKill(),
    );
    this.workflow = new AntigravityWorkflowCoordinator(
      {
        emitFrame: (frame) => this.kernel.applyIntent(frame),
        holdTool: (key) => {
          this.turnWatchdog.holdTool(key);
          if (this.selfResumed) this.liveToolIds.add(key);
        },
        releaseTool: (key) => {
          this.turnWatchdog.releaseTool(key);
          this.liveToolIds.delete(key);
        },
        registerBg: (key, bgOpts) => this.background.register(key, bgOpts),
        revokeBg: (key) => this.background.revoke(key),
        settleBg: (settleOpts) => this.background.settle(settleOpts),
        readTaskLog: (taskId) =>
          readAntigravityWorkflowTaskLog(this.sessionId, taskId, {
            acpArgs: this.acpArgsForSubagent(),
            ...(this.opts.env ? { env: this.opts.env } : {}),
          }),
        readChildTranscript: (childId, knownRevision) =>
          readAntigravityWorkflowChildTranscript(childId, {
            acpArgs: this.acpArgsForSubagent(),
            ...(this.opts.env ? { env: this.opts.env } : {}),
            ...(knownRevision !== undefined ? { knownRevision } : {}),
          }),
        discoverWorkflowBindings: () => this.transcriptWatcher.peekWorkflowTaskBindings(),
        addBackgroundUsage: (delta, usageOpts) =>
          this.backgroundUsage.addRaw(delta, usageOpts),
        isTurnActive: () => this.turnActive,
        isDisposed: () => this.disposed,
        continueTurn: (reason) => this.continueBackgroundTurn(reason),
        now: () => Date.now(),
        setTimeout: (fn, ms) => {
          const timer = setTimeout(fn, ms);
          timer.unref?.();
          return timer;
        },
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        log: (message, data) => log.info('engine.antigravity', message, data),
      },
      {
        pollMs: this.opts.workflowPollMs ?? this.opts.transcriptPollMs ?? DEFAULT_TRANSCRIPT_POLL_MS,
        ...(this.opts.workflowDrainMs === undefined
          ? {}
          : { drainMs: this.opts.workflowDrainMs }),
        ...(this.opts.workflowMaxStallMs === undefined
          ? {}
          : { maxStallMs: this.opts.workflowMaxStallMs }),
      },
    );
    const transcriptSyncPlugin: TranscriptSyncPlugin = {
      name: 'transcript-sync',
      onPromptDispatch: () => this.transcriptWatcher.markPromptTurnStart(),
      onTurnEnd: () => {
        this.resumeIdleTranscriptWatch();
      },
      onDispose: () => this.transcriptWatcher.stop(),
    };
    const backgroundCommandPlugin: BackgroundCommandPlugin = {
      name: 'background-command',
      onBeforeTurnStart: () => {
        this.clearSelfResumed();
        while (this.background.pending > 0) this.background.settleOnContinuation();
      },
      onTurnStart: () => {
        const preserve = this.preserveNextFailureLogMark;
        this.preserveNextFailureLogMark = false;
        this.turnTextTail = '';
        this.turnTextNonWsLen = 0;
        this.turnHasVisibleOutput = false;
        if (!preserve) {
          this.backgroundFailureLatched = false;
          this.resetFailureLogMark();
        }
        this.turnError = undefined;
        this.turnResponse = undefined;
        this.turnUsageUpdateSeen = false;
        this.turnToolCallIds.clear();
        this.subagents.onTurnStarted();
      },
      onBeforeTurnEnd: () => {
        this.workflow.settlePendingOnTurnEnd();
        this.turnResponse = undefined;
        this.subagents.scheduleBinding();
        this.clearSelfResumed();
      },
      onCancel: () => {
        this.workflow.cancelAll('canceled', { broadcast: true });
        this.subagents.interrupt();
        if (this.background.hasPending()) this.background.rollback();
        else this.background.quietReset();
        this.bgCommands.clear();
      },
      onDispose: () => {
        this.workflow.dispose();
        if (this.background.hasPending()) this.background.rollback();
        this.bgCommands.clear();
      },
    };
    this.turnDriver = new AcpTurnDriver<PendingPermission, SessionConfigOption>({
      core: this.core,
      kernel: this.kernel,
      watchdog: this.turnWatchdog,
      turnSettlement: this.pipeline.profile.turnSettlement,
      turnSettlementController: this.pipeline.settlement,
      plugins: [transcriptSyncPlugin, backgroundCommandPlugin],
      onAdoptSelfResumed: (reason, nextTurnId) => {
        log.info('engine.antigravity', 'self-resumed turn adopted', { reason, nextTurnId });
      },
      onCancelPermissions: (reason) => {
        this.cancelPendingRequests(reason);
      },
      prepareTurnEnd: (endCtx) => {
        const error = this.turnError;
        this.turnError = undefined;
        this.emitUsageUpdate();
        return prepareAntigravityTurnEndMeta({
          selfResumed: endCtx.selfResumed,
          stopReason: endCtx.stopReason,
          hasVisibleOutput: this.turnHasVisibleOutput,
          error,
          backgroundPending:
            this.background.hasPending() ||
            this.subagents.hasBindingPending ||
            this.workflow.hasActiveRuns(),
          resolvedModel: this.model || undefined,
        });
      },
    });
    this.interactions = new AntigravityInteractionCoordinator({
      core: this.core,
      kernel: this.kernel,
      applyDecodeResult: (result) => this.pipeline.applyDecodeResult(result),
      questions: this.questions,
      turnWatchdog: this.turnWatchdog,
      dialectCensus: this.dialectCensus,
      getTurnId: () => this.turnId,
      isTurnActive: () => this.turnActive,
      isUnattended: () => this.opts.unattended === true,
      isYolo: () => this.permissionMode === 'yolo',
      isReadOnly: () => this.readOnly,
      getSessionId: () => this.sessionId || 'antigravity',
      adoptSelfResumedTurn: (reason) => this.adoptSelfResumedTurn(reason),
      markTurnVisibleOutput: () => {
        this.turnHasVisibleOutput = true;
      },
      nextElicitationId: () => `elicitation-${randomUUID()}`,
      settleQuestionsOnTurnEnd: (opts) => this.pipeline.settleQuestionsOnTurnEnd(opts),
    });
    this.commandsReady = new Promise<void>((resolve) => {
      this.markCommandsReady = resolve;
    });
  }

  private turnFlowHost(): AntigravityTurnFlowHost {
    const adapter = this;
    return {
      core: this.core,
      kernel: this.kernel,
      applyDecodeResult: (result) => this.pipeline.applyDecodeResult(result),
      turnWatchdog: this.turnWatchdog,
      dialectCensus: this.dialectCensus,
      suppression: this.suppression,
      background: this.background,
      bgCommands: this.bgCommands,
      subagents: this.subagents,
      transcriptWatcher: this.transcriptWatcher,
      quota: this.quota,
      seenToolCallIds: this.seenToolCallIds,
      hasActiveWorkflowRuns: () => this.workflow.hasActiveRuns(),
      get disposed(): boolean {
        return adapter.disposed;
      },
      get sessionId(): string {
        return adapter.sessionId;
      },
      get turnId(): number {
        return adapter.turnId;
      },
      get turnActive(): boolean {
        return adapter.turnActive;
      },
      get selfResumed(): boolean {
        return adapter.selfResumed;
      },
      get hasTurnResponse(): boolean {
        return adapter.turnResponse !== undefined;
      },
      getModel: () => this.model,
      setModelValue: (model) => {
        this.model = model;
      },
      getModels: () => this.models,
      getDroppedModelExpected: () => this.droppedModelExpected,
      setDroppedModelExpected: (model) => {
        this.droppedModelExpected = model;
      },
      getTurnTextTail: () => this.turnTextTail,
      appendTurnTextTail: (text) => {
        this.turnTextTail = appendBoundedTailWindow(this.turnTextTail, text, 2048);
        this.turnTextNonWsLen += countNonWhitespace(text);
      },
      getTurnUsageUpdateSeen: () => this.turnUsageUpdateSeen,
      markTurnUsageUpdateSeen: () => {
        this.turnUsageUpdateSeen = true;
      },
      setTurnError: (error) => {
        this.turnError = error;
      },
      getTurnFailureLogMark: () => this.turnFailureLogMark,
      getStderrTail: () => this.process?.stderrTail ?? [],
      markNeedsTranscriptCursorSync: () => {
        this.needsTranscriptCursorSync = true;
      },
      classifyTurnError: (detail) => this.classifyTurnError(detail),
      adoptSelfResumedTurn: (reason) => this.adoptSelfResumedTurn(reason),
      getSelfResumedQuietMs: () => this.opts.selfResumedQuietMs ?? SELF_RESUMED_QUIET_MS,
      armSelfResumedQuiet: (initialDelayMs) => this.armSelfResumedQuiet(initialDelayMs),
      onAcpFrameForMonitor: () => this.selfResumedMonitor.onAcpFrame(() => this.peekSelfResumedTranscript().watermark),
      markTurnVisibleOutput: () => {
        this.turnHasVisibleOutput = true;
      },
      applyInFlightUsageUpdate: (turnUsage) => this.applyInFlightUsageUpdate(turnUsage),
      syncUsageContext: () => this.syncUsageContext(),
      applyTurnSummaryUsage: (summary) => this.applyTurnSummaryUsage(summary),
      settleSpontaneousTurnStop: (tail, opts) => this.settleSpontaneousTurnStop(tail, opts),
      onTurnFinishedFromTranscript: () => this.subagents.onTurnFinished(true),
      onUserMessage: (text) => this.onUserMessage(text),
      upsertTool: (update, isUpdate, extraContent, forcedStatus) =>
        this.upsertTool(update, isUpdate, extraContent, forcedStatus),
      announceModels: () => this.announceModels(),
      announceThinking: () => this.announceThinking(),
      announceModes: () => this.announceModes(),
      onModeOptionObserved: (mode) => observeAntigravityModeOption(
        {
          sessionId: this.sessionId || 'antigravity',
          readOnly: this.readOnly,
          modeApplied: this.readOnlyModeApplied,
          setDriftSeen: (v) => {
            this.readOnlyDriftSeen = v;
          },
          emitDriftModes: () => this.kernel.applyIntent(decodeAntigravityModesFrame('auto', true, false)),
        },
        mode,
      ),
      emitUsageUpdate: () => this.emitUsageUpdate(),
      markCommandsReady: () => {
        this.markCommandsReady?.();
      },
      finishTurn: (stopReason) => this.finishTurn(stopReason),
    };
  }

  private connection(): ClientSideConnection {
    if (!this.process || this.disposed) {
      throw new Error(L('Antigravity ACP 进程尚未启动', 'Antigravity ACP is not running'));
    }
    return this.process.connection;
  }

  private spawnAcpProcess(spec: AntigravitySpawnSpec): AntigravityAcpProcess {
    return (this.opts.createProcess ?? createAntigravityAcpProcess)({
      command: spec.command,
      args: spec.args,
      cwd: this.opts.cwd,
      env: antigravitySpawnEnv(spec, this.opts.env),
      shell: spec.shell === true,
      handlers: {
        sessionUpdate: async (params) => this.onSessionUpdate(params),
        requestPermission: async (params) => this.onPermissionRequest(params),
        createElicitation: async (params) => this.onElicitation(params),
      },
      onExit: (info) => this.onProcessExit(info),
    });
  }

  private initializeAcpChannel(channel: AcpChannel) {
    return acpInitialize(channel, {
      clientInfo: { name: 'CyberSlots', version: '0.1.0' },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: true,
      },
      timeoutMs: 30_000,
      timeoutError: () => new Error('Antigravity ACP initialize timed out'),
      expectedProtocolVersion: 1,
      onProtocolMismatch: (actual) => {
        compatAudit.record('antigravity', 'protocol-mismatch', 'unsupported ACP protocol', actual);
        return new Error(
          L(
            `不支持的 Antigravity ACP 协议版本：${String(actual)}`,
            `Unsupported Antigravity ACP protocol version: ${String(actual)}`,
          ),
        );
      },
    });
  }

  async start(): Promise<{ engineSessionId: string }> {
    const startAt = Date.now();
    if (this.disposed) throw new Error(L('Antigravity 适配器已释放', 'Antigravity adapter has been disposed'));
    if (this.started) return { engineSessionId: this.sessionId };
    this.core.clearGenerationState();
    this.questions.clear();
    this.pendingModelSystemPromptSync = false;
    this.hadProcessError = false;
    this.standbyLeaseMeta = undefined;
    this.kernel.setStatus('starting');
    if (this.opts.credentialIsolated === false) {
      const message = L(
        '当前 agy 使用系统共享凭据，备用槽不是已验证的独立账号，已阻止启动以避免串号',
        'This agy profile shares OS credentials. The backup slot is not a verified independent account; startup was blocked to prevent account confusion',
      );
      this.kernel.applyIntent({ kind: 'error', source: 'provider', message, code: 'antigravity-account-unverified' });
      this.kernel.setStatus('error', 'account-unverified');
      throw new Error(message);
    }
    const preStartStandbyToken = captureAntigravityStandbyToken(this.opts.standbyPool, this.opts.accountSlot);
    const versionCheck = await resolveAndCheckAntigravityVersion({
      cliPath: this.opts.cliPath,
      minVersion: ANTIGRAVITY_ACP_VERIFIED_VERSION,
      probeVersion: this.opts.probeVersion,
    });
    const { version, versionMs } = versionCheck;
    if (this.disposed) throw new Error(L('Antigravity 适配器已释放', 'Antigravity adapter has been disposed'));
    this.detectedCliVersion = version;
    reconcileAntigravityNativePdfDocs(this.nativeDocsSet, {
      started: this.started,
      nativeAudioPrompt: this.nativeAudioPrompt,
      cliVersion: version,
    });
    if (!versionCheck.ok) {
      const message = L(
        `Antigravity CLI 版本过低（${version ?? '未知'}），本适配器要求 >= ${ANTIGRAVITY_ACP_VERIFIED_VERSION}；请运行 agy update`,
        `Antigravity CLI is too old (${version ?? 'unknown'}); this adapter requires >= ${ANTIGRAVITY_ACP_VERIFIED_VERSION}. Run agy update`,
      );
      this.kernel.applyIntent({ kind: 'error', source: 'engine', message, code: 'antigravity-version-too-old' });
      this.kernel.setStatus('error', 'version-too-old');
      throw new Error(message);
    }

    const args = this.buildAcpArgs();
    this.activeAcpArgs = args;
    this.spawnedSkipPermissions = args.includes('--dangerously-skip-permissions');
    const standbyEligible = Boolean(
      this.opts.standbyPool && !this.readOnly && !(this.opts.extraDirs?.length),
    );
    let spec: AntigravitySpawnSpec | undefined;
    let standbyHit: 'ready' | 'inflight' | 'miss' = 'miss';
    let claimedInitRaw: unknown;
    let freshToken: { readonly generation: number; readonly slotGeneration: number } | undefined;
    let credFingerprint: string | undefined;
    const tSpawn = Date.now();
    try {
      spec = (this.opts.resolveSpawn ?? resolveAntigravityCli)(args, this.opts.cliPath);
      if (spec.missing) throw new Error(antigravityCliMissingMessage(this.opts.cliPath));
      const acquired = await acquireAntigravityProcess({
        spec,
        standbyPool: this.opts.standbyPool,
        standbyEligible,
        accountSlot: this.opts.accountSlot,
        env: this.opts.env,
        cliVersion: this.detectedCliVersion,
        preCapturedToken: preStartStandbyToken,
        handlers: {
          sessionUpdate: async (params) => this.onSessionUpdate(params),
          requestPermission: async (params) => this.onPermissionRequest(params),
          createElicitation: async (params) => this.onElicitation(params),
        },
        onExit: (info) => this.onProcessExit(info),
        isDisposed: () => this.disposed,
        spawnFresh: (spawnSpec) => this.spawnAcpProcess(spawnSpec),
      });
      this.process = acquired.process;
      standbyHit = acquired.standbyHit;
      claimedInitRaw = acquired.claimedInitRaw;
      this.standbyLeaseMeta = acquired.leaseMeta;
      freshToken = acquired.freshToken;
      credFingerprint = acquired.credFingerprint;
    } catch (error) {
      this.hadProcessError = true;
      const message = L(
        `无法启动 agy ACP：${error instanceof Error ? error.message : String(error)}`,
        `Failed to launch agy ACP: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.kernel.applyIntent({ kind: 'error', source: 'client', message, code: 'antigravity-spawn-failed' });
      this.kernel.setStatus('error', 'spawn-failed');
      throw new Error(message);
    }
    const spawnOrClaimMs = Date.now() - tSpawn;

    log.info('engine.antigravity', 'ACP process spawned', {
      command: spec?.label,
      cwd: this.opts.cwd,
      pid: this.process.pid,
      resumed: Boolean(this.opts.resumeSessionId),
      standbyHit,
    });

    try {
      const channel = this.process?.channel ?? sdkChannelFromConnection(this.connection());
      let initMs = 0;
      if (standbyHit !== 'miss') {
        this.applyInitializeCapabilities(claimedInitRaw);
      } else {
        const tInit = Date.now();
        const initialize = await this.initializeAcpChannel(channel);
        initMs = Date.now() - tInit;
        this.applyInitializeCapabilities(initialize.raw);
        this.standbyLeaseMeta = buildFreshAntigravityLeaseMeta({
          standbyEligible,
          spec,
          accountSlot: this.opts.accountSlot,
          env: this.opts.env,
          cliVersion: this.detectedCliVersion,
          credFingerprint,
          token: freshToken,
          initializeRaw: initialize.raw,
        });
      }
      const tOpen = Date.now();
      const session = await this.openSession(channel);
      const openSessionMs = Date.now() - tOpen;
      this.applySessionState(session, this.opts.resumeSessionId);
      const tConfig = Date.now();
      const requestedModel = antigravityCanonicalModelId(this.opts.modelId ?? '', this.models);
      if (requestedModel && requestedModel !== this.model) await this.setModel(requestedModel);
      const requestedEffort = this.opts.effort ?? antigravityEffortFromModelId(this.opts.modelId ?? '', this.models);
      if (requestedEffort) await this.applyEffort(requestedEffort);
      await this.applyMode(this.readOnly);
      const configMs = Date.now() - tConfig;
      this.readOnlyModeApplied = this.readOnly;
      this.readOnlyDriftSeen = false;
      this.started = true;
      this.resetFailureLogMark();
      this.emitUsageUpdate();
      this.kernel.setStatus('idle');
      log.info('engine.antigravity', 'startup timing', {
        resumed: Boolean(this.opts.resumeSessionId),
        standbyHit,
        versionMs,
        spawnOrClaimMs,
        initMs,
        openSessionMs,
        configMs,
        totalMs: Date.now() - startAt,
      });
      maybeScheduleAntigravityStandbyReplenish({
        standbyEligible,
        standbyPool: this.opts.standbyPool,
        spec,
        accountSlot: this.opts.accountSlot,
        env: this.opts.env,
        cliVersion: this.detectedCliVersion,
        credFingerprint,
        leaseMeta: this.standbyLeaseMeta,
        freshToken,
      });
      const commandTimer = setTimeout(() => this.markCommandsReady?.(), 5_000);
      commandTimer.unref?.();
      return { engineSessionId: this.sessionId };
    } catch (error) {
      this.hadProcessError = true;
      this.standbyLeaseMeta = undefined;
      const report = classifyAntigravityStartFailure({
        error,
        quota: this.quota,
        accountSlot: this.opts.accountSlot,
        stderrTail: this.process?.stderrTail ?? [],
      });
      compatAudit.record('antigravity', report.auditKind, report.auditSummary, report.detail);
      if (report.ingestError) {
        this.kernel.applyIntent({
          kind: 'error',
          source: report.statusReason === 'auth-required' || report.statusReason === 'account-restricted' ? 'provider' : 'engine',
          message: report.message,
          code: report.startCode,
        });
      }
      this.kernel.setStatus('error', report.statusReason);
      await this.dispose();
      throw Object.assign(new Error(report.message), { code: report.startCode });
    }
  }

  private sessionParams(): AntigravitySessionParams {
    return buildAntigravitySessionParamsFor({
      cwd: this.opts.cwd,
      ...(this.opts.mcpServers === undefined ? {} : { mcpServers: this.opts.mcpServers }),
      ...(this.opts.extraDirs === undefined ? {} : { extraDirs: this.opts.extraDirs }),
      ...(this.opts.systemPrompt === undefined ? {} : { systemPrompt: this.opts.systemPrompt }),
      readOnly: this.readOnly,
      initializeSystemPrompt: this.initializeSystemPrompt,
    });
  }

  private applyInitializeCapabilities(raw: unknown): void {
    const parsed = parseAntigravityInitialize(raw);
    const capabilities = parsed.capabilities;
    this.initializeAgentVersion = parsed.agentVersion;
    this.initializeSystemPrompt = capabilities.systemPromptAppend;
    this.nativeAudioPrompt = capabilities.prompt.audio;
    this.nativeResumeSessions = capabilities.sessions.resume;
    this.nativeCloseSessions = capabilities.sessions.close;
    this.nativeForkSessions = capabilities.sessions.fork;
    reconcileAntigravityNativePdfDocs(this.nativeDocsSet, {
      started: true,
      nativeAudioPrompt: this.nativeAudioPrompt,
      cliVersion: this.detectedCliVersion,
    });
  }

  private suppressPostCancel(): void {
    this.suppression.suppressPostCancel(this.turnId);
    this.transcriptWatcher.stop();
  }

  private shouldFallbackResume(error: unknown): boolean {
    const detail = error instanceof Error ? error.message : String(error);
    return !isAntigravityAuthRequired(error) && this.quota.classifyAccountError(detail) === 'unavailable';
  }

  private async resumeOrLoadExistingSession(): Promise<AntigravitySessionState> {
    return resumeOrLoadAntigravitySession({
      connection: this.connection(),
      params: { ...this.sessionParams(), sessionId: this.sessionId },
      preferNativeResume: this.nativeResumeSessions,
      suppression: this.suppression,
      shouldFallback: (error) => this.shouldFallbackResume(error),
    });
  }

  private async openSession(channel: AcpChannel): Promise<AntigravitySessionState> {
    return acpOpenSession<AntigravitySessionState>(channel, {
      params: this.sessionParams(),
      resumeSessionId: this.opts.resumeSessionId,
      preferNativeResume: this.nativeResumeSessions,
      shouldFallback: (error) => this.shouldFallbackResume(error),
      onResumeStart: () => this.suppression.beginReplay(),
      onResumeEnd: () => this.suppression.endReplay(),
      onFallback: async (error, createFresh) => {
        const detail = error instanceof Error ? error.message : String(error);
        compatAudit.record('antigravity', 'rejected-method', 'session/resume|load failed; starting a fresh session', detail);
        const session = await createFresh();
        this.suppression.setIdleSuppressed(false);
        this.kernel.applyIntent({ kind: 'session.meta', patch: { resumeDowngraded: true } });
        if (!this.opts.quietResumeFallback) {
          this.kernel.applyIntent({
            kind: 'error',
            source: 'engine',
            message: L(
              'Antigravity 会话恢复失败，已新建会话继续（本地历史将按既有种子路径交接）',
              'Antigravity session resume failed; started a fresh session (local history follows the existing seed path)',
            ),
            code: 'antigravity-resume-missing',
          });
        }
        return session;
      },
    });
  }

  private applySessionState(session: AntigravitySessionState, fallbackId?: string, deferModelAnnounce = false): void {
    // 投影解析下沉为纯函数（`antigravitySessionState`）：模型基名列表优先取
    // `configOptions.model` 的枚举值、plan 粘性只置真 —— 都在那里有单测。
    const resolved = resolveSessionState({
      session,
      ...(fallbackId === undefined ? {} : { fallbackId }),
      currentModel: this.model,
      currentPlanActive: this.planActive,
    });
    this.sessionId = resolved.sessionId;
    this.core.setConfigOptions(resolved.configOptions);
    this.models = resolved.models;
    this.model = resolved.model;
    this.planActive = resolveAntigravitySessionPlanActive(this.readOnly, resolved.planActive);
    if (this.opts.catalogKey) {
      const extracted = extractAntigravityCatalogFromSession(
        session as Parameters<typeof extractAntigravityCatalogFromSession>[0],
      );
      if (extracted.hasVariantMatrix && extracted.models.length > 0) {
        if (this.opts.accountSlot === undefined || this.opts.accountSlot === 1) {
          setAntigravityCatalogAuthority(this.opts.catalogKey);
        }
        const catalogVersion = this.detectedCliVersion ?? this.initializeAgentVersion;
        rememberAntigravityCatalog(
          extracted.models,
          this.opts.catalogKey,
          catalogVersion,
          extracted.tier,
          { skipIfUnchanged: true },
        );
      } else if (extracted.tier) {
        rememberAntigravityCatalogTier(
          this.opts.catalogKey,
          extracted.tier,
          this.detectedCliVersion ?? this.initializeAgentVersion,
        );
      }
    }
    if (!deferModelAnnounce) {
      this.announceModels();
      this.announceThinking();
    }
    this.announceModes();
  }

  private announceModels(): void {
    this.kernel.applyIntent(decodeAntigravityModelsFrame(this.model, this.models));
  }

  private announceThinking(): void {
    const option = this.core.findConfigOption('thought_level');
    const available = configValues(option);
    if (!available.length) return;
    this.kernel.applyIntent({
      kind: 'thinking.update',
      current: typeof option?.currentValue === 'string' ? option.currentValue : '',
      available,
      model: this.model || undefined,
    });
  }

  private announceModes(): void {
    announceAntigravityModes({
      readOnly: this.readOnly,
      permissionMode: this.permissionMode,
      planActive: this.planActive,
      hasModeOption: Boolean(this.core.findConfigOption('mode')),
      apply: (mode, hasModeOption, planMode) =>
        this.kernel.applyIntent(decodeAntigravityModesFrame(mode, hasModeOption, planMode)),
    });
  }

  private acquirePreparedPromptToken(token: string): void {
    if (this.preparedPromptTokens.has(token)) return;
    this.preparedPromptTokens.add(token);
    this.suppression.beginPromptPrepare();
  }

  private releaseAllPreparedPromptTokens(resumeWatch = true): void {
    for (const _ of this.preparedPromptTokens) this.suppression.endPromptPrepare();
    this.preparedPromptTokens.clear();
    this.lastPreparedEffortToken = undefined;
    this.preparedEffortApplied = undefined;
    if (resumeWatch) this.resumeIdleTranscriptWatch();
  }

  private canWatchIdleTranscript(forSubagentBinding = false): boolean {
    return canResumeIdleTranscriptWatch({
      disposed: this.disposed,
      started: this.started,
      turnActive: this.turnActive,
      postCancel: this.suppression.postCancel,
      adoptionBlocked: this.suppression.adoptionBlocked(),
      respawning: this.respawning,
      subagentBindingPending: forSubagentBinding ? false : this.subagents.hasUnboundTranscriptBinding,
      backgroundPending: forSubagentBinding
        ? this.subagents.hasUnboundTranscriptBinding
        : this.background.hasPending() || this.workflow.hasActiveRuns(),
    });
  }

  private resumeIdleTranscriptWatch(): void {
    if (this.canWatchIdleTranscript()) {
      this.transcriptWatcher.startWatching();
    } else if (this.canWatchIdleTranscript(true)) {
      this.subagents.scheduleBinding();
    }
  }

  private needsPermissionRespawn(): boolean {
    const wantSkipPermissions = this.permissionMode === 'yolo' || this.opts.unattended === true;
    return (
      this.pendingPermissionRespawn ||
      (!this.opts.resolveSpawn &&
        !this.opts.unattended &&
        wantSkipPermissions !== this.spawnedSkipPermissions &&
        Boolean(this.sessionId))
    );
  }

  private hasBackgroundWork(): boolean {
    return (
      this.background.hasPending() ||
      this.workflow.hasActiveRuns() ||
      this.subagents.hasPendingWork ||
      this.bgCommands.byTask.size > 0 ||
      this.bgCommands.unlinked.length > 0
    );
  }

  private hasLiveSessionWork(): boolean {
    return (
      this.turnActive ||
      this.continuationInFlight ||
      this.hasBackgroundWork() ||
      this.transcriptWatcher.isProjectingTurn
    );
  }

  private shouldSyncSessionBeforePrompt(): boolean {
    return this.needsTranscriptCursorSync || (this.pendingModelSystemPromptSync && !this.hasBackgroundWork());
  }

  private tagModelUnavailableError(error: unknown): unknown {
    const detail = error instanceof Error ? error.message : String(error);
    if (!isAntigravityModelUnavailableDetail(detail)) return error;
    if (error instanceof Error) {
      (error as Error & { code?: string }).code = 'antigravity-model-unavailable';
      return error;
    }
    return Object.assign(new Error(detail), { code: 'antigravity-model-unavailable' });
  }

  private async verifyRequestedModelAfterServerDrop(expectedModel: string): Promise<void> {
    if (!expectedModel || this.disposed || !this.sessionId) return;
    try {
      await this.connection().unstable_setSessionModel({ sessionId: this.sessionId, modelId: expectedModel });
      this.model = expectedModel;
      this.announceModels();
      this.announceThinking();
    } catch (error) {
      throw this.tagModelUnavailableError(error);
    }
  }

  private async verifyActiveModelAfterConfigRefresh(expectedModel: string): Promise<void> {
    if (!expectedModel || this.disposed) return;
    const modelOption = this.core.findConfigOption('model');
    const available = configValues(modelOption);
    if (available.length === 0) return;
    const rawCurrent = typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined;
    if (!rawCurrent) return;
    const resolvedCurrent = resolveAntigravityModelId(rawCurrent, undefined, this.models, rawCurrent);
    if (resolvedCurrent !== expectedModel && !available.includes(expectedModel)) {
      await this.verifyRequestedModelAfterServerDrop(expectedModel);
    }
  }

  private async prepareSessionBeforePrompt(effort?: string, applyEffortOnlyIfChanged = false): Promise<void> {
    if (this.needsPermissionRespawn()) {
      await this.respawnForPermissions();
    } else if (this.shouldSyncSessionBeforePrompt()) {
      await this.syncTranscriptCursorBeforePrompt();
    }
    if (this.droppedModelExpected) {
      const expected = this.droppedModelExpected;
      this.droppedModelExpected = undefined;
      await this.verifyRequestedModelAfterServerDrop(expected);
    }
    if (effort && (!applyEffortOnlyIfChanged || effort !== this.preparedEffortApplied)) {
      await this.applyEffort(effort);
    }
  }

  private preemptSelfResumed(): void {
    if (this.turnActive && this.selfResumed) {
      this.needsTranscriptCursorSync = true;
      this.finishTurn('background');
    }
    if (this.turnActive) {
      throw new Error(L('Antigravity 引擎正忙（回合进行中）', 'Antigravity is busy (a turn is already running)'));
    }
    if (this.transcriptWatcher.hasConsumedUnseenSteps()) this.needsTranscriptCursorSync = true;
  }

  async preparePrompt(effort?: string, token = '__default__'): Promise<void> {
    if (this.disposed) return;
    this.preemptSelfResumed();
    this.acquirePreparedPromptToken(token);
    this.subagents.detachUnbound();
    this.transcriptWatcher.stop();
    try {
      await this.prepareSessionBeforePrompt(effort);
      if (this.disposed || !this.preparedPromptTokens.has(token)) return;
      this.lastPreparedEffortToken = token;
      this.preparedEffortApplied = effort;
    } catch (error) {
      this.cancelPreparedPrompt(token);
      throw error;
    }
  }

  cancelPreparedPrompt(token?: string): void {
    if (token === undefined) {
      this.releaseAllPreparedPromptTokens();
      return;
    }
    if (!this.preparedPromptTokens.delete(token)) return;
    this.suppression.endPromptPrepare();
    if (this.preparedPromptTokens.size === 0) this.resumeIdleTranscriptWatch();
    if (this.lastPreparedEffortToken === token || this.preparedPromptTokens.size === 0) {
      this.lastPreparedEffortToken = undefined;
      this.preparedEffortApplied = undefined;
    }
  }

  private flushPendingTranscriptNotificationsBeforePrompt(): void {
    const canDrain =
      !this.suppression.postCancel &&
      this.transcriptWatcher.hasWatchCursor &&
      (this.hasBackgroundWork() || this.subagents.hasHistoricalSubagents);
    if (!canDrain) return;
    const steps = coalesceUnreadSubagentSteps(this.transcriptWatcher.drainUnreadTailSteps(), (msg) =>
      this.subagents.markCompletionHandled(msg),
    );
    if (steps.length === 0) return;
    this.consumeTranscriptWindowSteps(steps, { prePrompt: true });
    if (steps.some((step) => step.kind !== 'system')) this.needsTranscriptCursorSync = true;
  }

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    this.preemptSelfResumed();
    const hadPreparedHold = this.preparedPromptTokens.size > 0;
    if (!hadPreparedHold) {
      this.acquirePreparedPromptToken('__prompt__');
    }
    this.flushPendingTranscriptNotificationsBeforePrompt();
    this.subagents.detachUnbound();
    this.transcriptWatcher.stop();
    const needRespawn = this.needsPermissionRespawn();
    const needSync = !needRespawn && this.shouldSyncSessionBeforePrompt();
    const needEffort = Boolean(effort && (!hadPreparedHold || effort !== this.preparedEffortApplied));
    const cancelGen = this.suppression.cancelGeneration;
    let preloadedPdfs: ReadonlyMap<string, { data: string }> | undefined;
    try {
      if (needRespawn || needSync || needEffort || Boolean(this.droppedModelExpected)) {
        await this.prepareSessionBeforePrompt(effort, hadPreparedHold);
      }
      if (this.suppression.replay > 0) {
        await this.suppression.waitForReplaySettled();
      }
      if (hasAntigravityNativePdfAttachment(attachments, this.nativeDocsSet)) {
        preloadedPdfs = await preloadAntigravityNativePdfs(attachments!);
      }
    } catch (error) {
      this.releaseAllPreparedPromptTokens();
      throw error;
    }
    if (this.disposed || this.suppression.cancelGeneration !== cancelGen) {
      this.releaseAllPreparedPromptTokens();
      return;
    }
    this.flushPendingTranscriptNotificationsBeforePrompt();
    this.subagents.detachUnbound();
    this.transcriptWatcher.stop();
    this.releaseAllPreparedPromptTokens(false);
    const blocks = this.promptBlocks(text, attachments, preloadedPdfs);
    this.suppression.clearPostCancel();
    this.suppression.setIdleSuppressed(false);
    this.startTurn();
    this.turnDriver.markPromptDispatch();
    const response = this.connection().prompt({ sessionId: this.sessionId, prompt: blocks });
    this.turnResponse = response;
    await this.awaitTurn(response);
  }

  private promptBlocks(
    text: string,
    attachments?: string[],
    preloadedPdfs?: ReadonlyMap<string, { data: string }>,
  ): ContentBlock[] {
    return buildPromptBlocks({
      text,
      allowNativePdf: this.nativeDocsSet.has('.pdf'),
      ...(preloadedPdfs === undefined ? {} : { preloadedPdfs }),
      ...(attachments === undefined ? {} : { attachments }),
    });
  }

  private async awaitTurn(initial: Promise<PromptResponse>): Promise<void> {
    let current = initial;
    for (;;) {
      try {
        const response = await current;
        if (this.turnResponse !== current) {
          if (!this.turnResponse) return;
          current = this.turnResponse;
          continue;
        }
        const turnUsage = buildPromptTurnUsage(response, this.turnToolCallIds.size);
        this.applyTurnSummaryUsage(turnUsage);
        await resolveAntigravityTurnDecision(this.turnFlowHost(), response, response.stopReason);
        return;
      } catch (error) {
        if (this.turnResponse !== current) {
          if (!this.turnResponse) return;
          current = this.turnResponse;
          continue;
        }
        const detail = error instanceof Error ? error.message : String(error);
        this.turnError = this.classifyTurnError(detail);
        await this.process?.connection.cancel({ sessionId: this.sessionId }).catch(() => undefined);
        this.finishTurn('error', { skipProcessCancel: true });
        return;
      }
    }
  }

  private classifyTurnError(detail: string): AntigravityTurnError {
    return classifyAntigravityTurnError(detail, this.quota);
  }

  private settleBackgroundWork(status: 'canceled' | 'failed', errorMessage?: string): void {
    this.workflow.cancelAll(status, {
      broadcast: true,
      ...(errorMessage !== undefined ? { error: errorMessage } : {}),
    });
    if (status === 'failed') this.subagents.failAll(errorMessage ?? 'Antigravity turn failed');
    else this.subagents.interrupt();
    if (this.background.hasPending()) this.background.rollback();
    else this.background.quietReset();
    this.bgCommands.clear();
  }

  private cancelBackgroundWork(): void {
    this.settleBackgroundWork('canceled');
  }

  async cancel(): Promise<void> {
    this.executorFailure.clearPending();
    await cancelAntigravityAdapter({
      turnActive: this.turnActive,
      selfResumed: this.selfResumed,
      backgroundPending: this.background.hasPending() || this.workflow.hasActiveRuns(),
      subagentPending: this.subagents.hasPendingWork,
      bgCommandsByTask: this.bgCommands.byTask.size,
      bgCommandsUnlinked: this.bgCommands.unlinked.length,
      suppressPostCancel: () => this.suppressPostCancel(),
      cancelPendingRequests: () => this.cancelPendingRequests('cancel'),
      cancelSession: () => this.connection().cancel({ sessionId: this.sessionId }),
      notifyTurnCancel: () => this.turnDriver.notifyCancel(),
      cancelBackgroundWork: () => this.cancelBackgroundWork(),
      finishSelfResumedCancelled: () => {
        // 自起回合没有 PromptResponse(cancelled) 收尾，取消即就地结算。
        this.needsTranscriptCursorSync = true;
        this.finishTurn('cancelled');
      },
    });
  }

  async setModel(modelId: string): Promise<void> {
    const requested = antigravityCanonicalModelId(modelId, this.models);
    if (!requested) return;
    const legacyEffort = antigravityEffortFromModelId(modelId, this.models);
    if (requested === this.model) {
      this.droppedModelExpected = undefined;
      if (legacyEffort) await this.applyEffort(legacyEffort);
      return;
    }
    try {
      await this.connection().unstable_setSessionModel({ sessionId: this.sessionId, modelId: requested });
    } catch (error) {
      compatAudit.record('antigravity', 'rejected-method', 'session/set_model failed', error instanceof Error ? error.message : String(error));
      throw this.tagModelUnavailableError(error);
    }
    if (this.disposed) return;
    this.droppedModelExpected = undefined;
    this.model = requested;
    if (!this.models.includes(requested)) this.models.push(requested);
    if (legacyEffort) await this.applyEffort(legacyEffort);
    if (this.disposed) return;
    if (this.opts.systemPrompt?.trim() && this.initializeSystemPrompt) {
      if (this.hasLiveSessionWork()) {
        // agy closes & cancels active turns/background trees on session/resume and session/load; defer re-sync until idle.
        this.pendingModelSystemPromptSync = true;
      } else {
        this.pendingModelSystemPromptSync = false;
        const session = await this.resumeOrLoadExistingSession();
        this.core.setConfigOptions(session.configOptions ?? this.core.configOptions);
      }
    }
    await reapplyAntigravityReadOnlyModeAfterResume({
      readOnly: this.readOnly,
      applyMode: () => this.applyMode(true),
      onFailure: () => {
        this.readOnlyModeApplied = false;
        this.readOnlyDriftSeen = true;
        this.kernel.applyIntent(decodeAntigravityModesFrame('auto', true, false));
      },
    });
    this.announceModels();
    this.announceThinking();
  }

  private async applyEffort(effort: string): Promise<void> {
    const option = this.core.findConfigOption('thought_level');
    const available = configValues(option);
    let targetEffort = effort;
    if (!option || !available.includes(effort)) {
      if (option && this.opts.clampUnsupportedEffort && available.length > 0) {
        const clamped = clampAntigravityEffort(
          effort,
          available,
          typeof option.currentValue === 'string' ? option.currentValue : undefined,
        );
        if (!clamped || !available.includes(clamped)) {
          log.debug('engine.antigravity', 'thought_level unavailable; effort skipped', { effort, available, model: this.model });
          return;
        }
        log.debug('engine.antigravity', 'thought_level clamped to slot-supported effort', {
          requested: effort,
          clamped,
          available,
          model: this.model,
        });
        targetEffort = clamped;
      } else {
        log.debug('engine.antigravity', 'thought_level unavailable; effort skipped', { effort, available, model: this.model });
        return;
      }
    }
    try {
      const response = await this.connection().setSessionConfigOption({
        sessionId: this.sessionId,
        configId: 'thought_level',
        value: targetEffort,
      });
      this.core.setConfigOptions(response.configOptions);
      this.announceThinking();
    } catch (error) {
      throw this.tagModelUnavailableError(error);
    }
  }

  async setMode(mode: PermissionMode): Promise<void> {
    assertAntigravityModeMutable(this.readOnly, '权限模式');
    const previous = this.permissionMode;
    this.permissionMode = mode;
    try {
      await this.applyMode(true);
      if (this.spawnedSkipPermissions && !this.opts.unattended && mode !== 'yolo') {
        if (this.turnActive) this.pendingPermissionRespawn = true;
        else if (this.started && this.sessionId) await this.respawnForPermissions();
      } else if (mode === 'yolo') {
        this.pendingPermissionRespawn = false;
      }
    } catch (error) {
      this.permissionMode = previous;
      this.announceModes();
      throw error;
    }
  }

  async setPlanMode(active: boolean): Promise<void> {
    assertAntigravityModeMutable(this.readOnly, 'Plan 模式');
    const previous = this.planActive;
    this.planActive = active;
    try {
      await this.applyMode(true);
    } catch (error) {
      this.planActive = previous;
      this.announceModes();
      throw error;
    }
  }

  private async applyMode(required = false): Promise<void> {
    const modeOption = this.core.findConfigOption('mode');
    if (!modeOption) {
      compatAudit.record('antigravity', 'rejected-method', 'session mode config is unavailable');
      if (shouldFailMissingAntigravityMode(required, this.readOnly)) {
        throw new Error(L('当前 Antigravity 会话未提供权限模式配置', 'This Antigravity session does not provide a permission mode config'));
      }
      this.announceModes();
      return;
    }
    const available = configValues(modeOption);
    assertAntigravityReadOnlyPlanAvailable(this.readOnly, available);
    const value = antigravityModeValue({
      readOnly: this.readOnly,
      planActive: this.planActive,
      permissionMode: this.permissionMode,
      available,
    });
    const response = await this.connection().setSessionConfigOption({
      sessionId: this.sessionId,
      configId: 'mode',
      value,
    });
    this.core.setConfigOptions(response.configOptions);
    this.announceModes();
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    this.interactions.answerPermission(requestId, optionId, note);
  }

  async assertReadOnlyEnforced(): Promise<{ enforcement: 'approval-veto'; active: boolean; toolMode?: 'read-only-tools'; detail?: string }> {
    const modeOption = this.core.findConfigOption('mode');
    return antigravityReadOnlyAttestation({
      readOnly: this.readOnly,
      live: Boolean(this.process) && this.started && !this.disposed,
      activeArgs: this.activeAcpArgs,
      modeValue: typeof modeOption?.currentValue === 'string' ? modeOption.currentValue : undefined,
      modeApplied: this.readOnlyModeApplied,
      driftSeen: this.readOnlyDriftSeen,
      hasModeOption: Boolean(modeOption),
    });
  }

  setContextWindow(size: number): void {
    if (this.core.setContextWindow(size)) {
      this.syncUsageContext();
      this.emitUsageUpdate();
    }
  }

  /** 在途回合用量快照（`_meta.antigravity.turnUsage` 推入 `inFlight` 槽，口径与 PromptResponse 一致）。 */
  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    if (!this.turnActive) return null;
    this.syncUsageContext();
    return this.core.turnUsage.snapshot();
  }

  hydrateSubagents(messages: readonly UnifiedMessage[]): void {
    this.subagents.hydrateFromMessages(messages);
  }

  readSubagentTranscript(
    ref: { subagentId?: string; sessionFile?: string },
    fromByte?: number,
  ): Promise<WorkflowAgentTranscript> {
    return readAntigravityAdapterSubagentTranscript({
      ref,
      ...(fromByte !== undefined ? { fromByte } : {}),
      ...(this.sessionId ? { parentSessionId: this.sessionId } : {}),
      cwd: this.opts.cwd,
      acpArgs: this.acpArgsForSubagent(),
      env: this.opts.env,
    });
  }

  /**
   * 携带池取走并清空（workflow 成员自耗 + run 墙钟），交 SessionManager 冲进兜底台账。
   * 取出即清：各轮冲账是互不重叠的增量，不会双计。
   */
  takeBackgroundUsage(): UsageInfo | undefined {
    const usage = this.backgroundUsage.finish();
    this.backgroundUsage.reset();
    return usage;
  }

  async fork(): Promise<{ engineSessionId: string } | null> {
    if (!this.started || this.disposed || !this.process || !this.sessionId) return null;
    return forkAntigravitySession({
      connection: this.connection(),
      params: { ...this.sessionParams(), sessionId: this.sessionId },
      preferNativeFork: this.nativeForkSessions,
      canCloseForkedChild: this.nativeCloseSessions,
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelPreparedPrompt();
    this.suppression.clearPromptPrepare();
    this.suppression.cancelReplaySettlements();
    this.suppression.suppressPostCancel(this.turnId);
    this.executorFailure.resetAll();
    this.subagents.dispose();
    this.transcriptWatcher.stop();
    this.workflow.dispose();
    const leftoverBg = this.backgroundUsage.peek();
    if (
      leftoverBg &&
      (leftoverBg.inputTokens || leftoverBg.outputTokens || leftoverBg.cachedInputTokens)
    ) {
      compatAudit.record(
        'antigravity',
        'usage-dropped',
        `workflow usage dropped at dispose: in=${leftoverBg.inputTokens} out=${leftoverBg.outputTokens} cached=${leftoverBg.cachedInputTokens}`,
      );
      log.warn('engine.antigravity', 'workflow background usage dropped at dispose (not flushed)', {
        input: leftoverBg.inputTokens,
        output: leftoverBg.outputTokens,
        cached: leftoverBg.cachedInputTokens,
      });
    }
    this.backgroundUsage.reset();
    clearAntigravityWorkflowIoCache();
    if (this.background.hasPending()) this.background.rollback();
    this.bgCommands.clear();
    const hadPending =
      this.core.pendingPermissions.size > 0 ||
      this.questions.flowCount > 0 ||
      this.pipeline.question.pendingCount() > 0;
    const wasTurnActive = this.turnActive;
    // dispose 全清：先按 dispose 理由交 pipeline/K6 结清（裸 resolved 由 K6 发），
    // 本地 flow/step 只按结算结果同步；随后 driver/turnKernel 收口，最后才重置本地视图。
    this.cancelPendingRequests('dispose');
    // 再按取消结清在途回合（与 dsh/omp/kimi 的 dispose 同口径）：进程销毁后的
    // exit 回调会把残留回合判成 error，用户看到的却是「停止」——语义不一致。
    this.turnDriver.dispose({ emitIdle: false });
    this.core.clearGenerationState();
    this.pipeline.dispose({ settleOpenTurn: false });
    // K6 已在 pipeline.dispose 里按 dispose 全清（含裸 resolved）；这里只清本地
    // flow/step 视图与 K6 残态，顺序在结算之后，绝不先 clear 把账本 reset 掉。
    this.questions.clear();
    this.turnWatchdog.disarm();
    if (hadPending) await new Promise<void>((resolve) => setImmediate(resolve));
    const process = this.process;
    this.process = undefined;
    const leaseMeta = this.standbyLeaseMeta;
    this.standbyLeaseMeta = undefined;
    await releaseOrRecycleAntigravityProcess({
      process,
      sessionId: this.sessionId,
      nativeCloseSessions: this.nativeCloseSessions,
      canRecycleBase: !this.readOnly && !this.hadProcessError && !this.respawning && this.started && !wasTurnActive,
      standbyPool: this.opts.standbyPool,
      leaseMeta,
      accountSlot: this.opts.accountSlot,
      env: this.opts.env,
    });
  }

  private startTurn(preserveFailureLogMark = false): void {
    this.preserveNextFailureLogMark = preserveFailureLogMark;
    this.turnDriver.startTurn();
  }

  private clearSelfResumedQuietTimer(): void {
    this.selfResumedQuiet.clear();
    this.selfResumedMonitor.reset();
  }

  private clearSelfResumed(): void {
    if (this.turnDriver) this.turnDriver.selfResumed = false;
    this.liveToolIds.clear();
    this.clearSelfResumedQuietTimer();
  }

  private isTranscriptTaskActive(taskId: string): boolean {
    return this.bgCommands.isTaskPotentiallyActive(taskId) || this.workflow.hasActiveRuns();
  }

  private peekSelfResumedTranscript(): SelfResumedTranscriptPeek {
    return this.transcriptWatcher.peekSpontaneousTurnTranscriptState();
  }

  private isIdleSuppressedWithoutBg(): boolean {
    return this.suppression.idleSuppressed && !this.background.hasPending() && !this.workflow.hasActiveRuns();
  }

  private adoptSelfResumedTurn(reason: string): void {
    const adoptionBlocked = this.suppression.adoptionBlocked();
    if (adoptionBlocked || this.isIdleSuppressedWithoutBg()) {
      this.suppression.noteSuppressedFrame(
        this.turnId,
        adoptionBlocked ? 'self-resume-guard' : 'idle-replay',
        reason,
      );
      return;
    }
    if (this.disposed || this.turnActive || !this.started) return;
    this.backgroundFailureLatched = false;
    this.preserveNextFailureLogMark = true;
    this.transcriptWatcher.markSpontaneousTurnStart();
    this.turnDriver.startTurn({ selfResumed: true, adoptReason: reason });
    this.selfResumedMonitor.start(this.peekSelfResumedTranscript().watermark);
    this.armSelfResumedQuiet();
  }

  private syncUsageContext(): void {
    syncAntigravityUsageContext(this.core);
  }

  private applyInFlightUsageUpdate(turnUsage: UsageBreakdown): void {
    applyAntigravityInFlightUsage({
      core: this.core,
      turnActive: this.turnActive,
      turnUsage,
      toolCallCount: this.turnToolCallIds.size,
      model: this.model,
    });
  }

  private applyTurnSummaryUsage(summary: { contextUsed?: number; usage?: UsageInfo }): void {
    applyAntigravitySummaryUsage({
      core: this.core,
      model: this.model,
      turnUsageUpdateSeen: this.turnUsageUpdateSeen,
      summary,
    });
  }

  private settleSpontaneousTurnStop(
    tail: string,
    opts?: { skipTranscriptSync?: boolean; onNormalEnd?: () => void },
  ): void {
    settleAntigravitySpontaneousTurnStop({
      tail,
      model: this.model,
      quota: this.quota,
      failureLogMark: this.turnFailureLogMark,
      stderrTail: this.process?.stderrTail,
      setTurnError: (error) => {
        this.turnError = error;
      },
      finishTurn: (stopReason) => this.finishTurn(stopReason, opts),
      onNormalEnd: opts?.onNormalEnd,
    });
  }

  private armSelfResumedQuiet(initialDelayMs?: number): void {
    // 静默窗口与转录复核协同：ACP 无帧期间核验本地转录是否仍在执行工具/思考，避免长耗时工具被误切收尾。
    const quietMs = this.opts.selfResumedQuietMs ?? SELF_RESUMED_QUIET_MS;
    this.selfResumedQuiet.arm(
      () =>
        this.selfResumedMonitor.evaluate({
          processAlive: !this.disposed && this.turnActive && this.process !== undefined,
          acpBusy: isSelfResumedTurnBusy({
            pendingPermissions: this.core.pendingPermissions.size,
            questionFlows: this.questions.flowCount,
            liveTools: this.liveToolIds.size,
            hasTurnResponse: this.turnResponse !== undefined,
            waitingOnStall: this.transcriptWatcher.isWaitingOnStall,
          }),
          quietMs,
          peekTranscript: () => this.peekSelfResumedTranscript(),
          pollExecutorFailure: () => this.pollExecutorFailure(),
          onExecutorFailure: (detail) => this.finishTranscriptFailure(detail),
          hasStopNotice: () => hasAntigravitySpontaneousStopNotice(this.turnTextTail, this.quota),
          onProgress: () => this.turnWatchdog.feed(),
          onMaxWaitExceeded: (silentMs) =>
            log.warn('engine.antigravity', 'self-resumed turn settled at quiet ceiling without transcript completion', {
              turnId: this.turnId,
              silentMs,
            }),
        }),
      () => {
        log.info('engine.antigravity', 'self-resumed turn settled after quiet window', { turnId: this.turnId });
        this.settleSpontaneousTurnStop(this.turnTextTail);
      },
      initialDelayMs,
    );
  }

  private finishTurn(
    stopReason: string,
    opts?: { emitIdle?: boolean; skipTranscriptSync?: boolean; skipProcessCancel?: boolean },
  ): void {
    if (stopReason === 'cancelled') {
      this.workflow.cancelAll('canceled', { broadcast: true });
      this.suppressPostCancel();
    }
    if (!this.turnDriver.turnActive) {
      this.transcriptWatcher.finishProjectedTurn();
      return;
    }
    const quotaExhausted = stopReason === 'error' && this.turnError?.quotaExhausted === true;
    if (quotaExhausted) {
      // 先停转录尾随器（递增 watchGen 立即跳出同批 pollOnce），防止紧随的 PLANNER_RESPONSE 抢跑 continuation 取消自动切号。
      this.transcriptWatcher.stop();
      this.needsTranscriptCursorSync = true;
    }
    if (!opts?.skipTranscriptSync && !quotaExhausted) {
      syncAntigravitySpontaneousTurnEnd({
        selfResumed: this.selfResumed,
        projectingTranscript: this.transcriptWatcher.isProjectingTurn,
        hasTurnResponse: Boolean(this.turnResponse),
        stopReason,
        syncTranscript: () => this.transcriptWatcher.syncAfterAcpSpontaneousTurn(),
        applyTranscriptUsage: (summary) => this.applyTurnSummaryUsage(summary),
        bindSubagentsFromTranscript: () => this.subagents.bindFromTranscript(),
        scheduleSubagentBinding: () => this.subagents.scheduleBinding(),
        promoteBackgroundAtTurnEnd: (runningTaskIds, taskState) =>
          this.bgCommands.promoteAtTurnEnd(runningTaskIds, taskState),
      });
    }
    const projected = this.transcriptWatcher.finishProjectedTurn();
    if (stopReason !== 'cancelled' && projected) {
      this.applyTurnSummaryUsage(projected);
    }
    // 崩溃/取消时 PromptResponse 可能未抵达：若途中已收到 _meta.antigravity.turnUsage，把最新在途快照落成终账。
    promoteAntigravityInFlightUsage(this.core, this.model);
    if (quotaExhausted) {
      this.settleBackgroundWork('failed', this.turnError!.message);
      // 硬额度收口后抑制旧进程空闲自起帧，阻止其在 /usage 切号探测窗口内发出幽灵 continuation（含旧工具回传）打断恢复。
      this.suppression.setIdleSuppressed(true);
    }
    // 开放提问先按本次真实 stopReason 交 pipeline/K6 结清（正常 end_turn/background 只
    // 收口回合级前台卡；取消/错误全清），再由 driver 发唯一 turn.ended —— K6 自会把裸
    // resolved 推进 turnKernel，本地 flow/step 只按结算结果同步。
    this.settleQuestionsForTurn(stopReason);
    this.turnDriver.finishTurn(stopReason, opts);
    this.subagents.onTurnFinished(false);
    if (quotaExhausted && !opts?.skipProcessCancel) {
      void this.process?.connection.cancel({ sessionId: this.sessionId }).catch(() => undefined);
    }
    if (stopReason === 'error' || stopReason === 'cancelled') {
      this.resetFailureLogMark();
    }
  }

  getDialectCensus(): DialectCensusSnapshot {
    return this.dialectCensus.snapshot();
  }

  private onSessionUpdate(params: SessionNotification): void {
    dispatchAntigravitySessionUpdate(this.turnFlowHost(), params);
  }

  private onUserMessage(text: string): void {
    const subagentFailure = tagSubagentFailureTimestamp(
      parseAntigravitySubagentFailure(text) ?? parseAntigravitySubagentQuotaFailure(text),
      text,
    );
    if (subagentFailure) {
      this.settleSubagentFailure(subagentFailure);
      return;
    }
    const waiting = parseAntigravityTaskWaitInput(text);
    if (waiting) {
      this.bgCommands.markWaiting(waiting);
      return;
    }
    const task = parseAntigravityTaskCompletion(text);
    if (task) {
      if (this.workflow.onTaskCompletion(task, true)) return;
      this.bgCommands.settle(task, true);
      return;
    }
    const message = tagSubagentMessageTimestamp(parseAntigravitySubagentMessage(text), text);
    if (!message) return;
    this.settleSubagentCompletion(message, true);
  }

  private settleSubagentFailure(
    failure: AntigravitySubagentFailure,
    precomputed?: ReturnType<AntigravitySubagentController['failWorker']>,
  ): void {
    const result = precomputed ?? this.subagents.failWorker(failure);
    if (!result.accepted) return;
    const childModel = result.childModel;
    const sanitizedDetail = antigravityDiagnostic(failure.detail);
    // 仅本控制器正在追踪的子代理/Swarm Worker 坐实父会话同通道硬配额耗尽（排除通用 429、未知子代理与跨通道独立模型）→ 上浮触发父会话切号止损。
    if (shouldEscalateAntigravitySubagentQuota({
      owned: result.owned,
      detail: failure.detail,
      childModel,
      parentModel: this.model,
    })) {
      this.executorFailure.clearPending();
      log.warn('engine.antigravity', 'subagent confirmed quota exhaustion; escalating to parent failover', {
        childId: failure.childId,
        workerName: failure.workerName,
        ...(childModel ? { childModel } : {}),
        ...(this.model ? { parentModel: this.model } : {}),
        turnActive: this.turnActive,
      });
      const escalate = (): void => {
        if (this.disposed || !this.started || this.backgroundFailureLatched) return;
        this.finishTranscriptFailure({ kind: 'quota', detail: sanitizedDetail });
      };
      if (this.turnActive) queueMicrotask(escalate);
      else escalate();
      return;
    }
    this.executorFailure.recordWorkerFailure(failure.detail);
    log.info('engine.antigravity', 'subagent failure received', {
      childId: failure.childId,
      turnActive: this.turnActive,
    });
  }

  private settleSubagentCompletion(
    message: AntigravitySubagentMessage,
    adoptOverAcp: boolean,
    opts?: { expectContinuation?: boolean },
  ): void {
    if (!this.subagents.complete(message, opts)) return;
    this.backgroundFailureLatched = false;
    log.info('engine.antigravity', 'subagent completion received', {
      childId: message.childId,
      turnActive: this.turnActive,
      via: adoptOverAcp ? 'acp' : 'transcript',
    });
    if (adoptOverAcp) this.continueBackgroundTurn('subagent');
  }

  private continueBackgroundTurn(reason: string): void {
    if (this.turnActive) {
      while (this.background.pending > 0) this.background.settleOnContinuation();
      return;
    }
    this.adoptSelfResumedTurn(reason);
  }

  private emitUsageUpdate(): void {
    this.kernel.applyIntent({
      kind: 'usage.update',
      ...this.core.usageUpdateSnapshot(),
    });
  }

  private upsertTool(
    update: Record<string, unknown>,
    isUpdate: boolean,
    extraContent?: Parameters<typeof buildToolContent>[0],
    forcedStatus?: ToolCallStatus,
    ownerTurnId?: number,
  ): void {
    const id = str(update.toolCallId);
    if (!id) {
      compatAudit.record('antigravity', 'parse-error', 'tool update without toolCallId');
      return;
    }
    if (parseAntigravityChildToolCallId(id, this.sessionId)) {
      this.turnWatchdog.feed();
      const childStatus = forcedStatus ?? acpToolStatus(update.status);
      if (childStatus !== undefined && isTerminal(childStatus)) {
        this.turnWatchdog.releaseTool(id);
      } else {
        this.turnWatchdog.holdTool(id);
      }
      this.seenToolCallIds.add(id);
      if (this.subagents.hasUnboundTranscriptBinding) {
        this.subagents.bindFromTranscript(this.turnActive ? { activeTurn: true } : undefined);
      }
      return;
    }
    const turnId = this.turnDriver.resolveTurnId(ownerTurnId);
    const rawInput = this.core.mergeToolArgs(id, update.rawInput);
    const incomingStatus = acpToolStatus(update.status);
    const workflowClaimed = this.workflow.handleToolUpdate({
      id,
      update,
      ...(rawInput === undefined ? {} : { rawInput }),
      isUpdate,
      ...(incomingStatus === undefined ? {} : { status: incomingStatus }),
      turnId,
    });
    if (this.turnActive && turnId === this.turnId) {
      this.turnToolCallIds.add(this.workflow.logicalToolCallId(id));
    }
    if (workflowClaimed) {
      this.turnWatchdog.feed();
      this.seenToolCallIds.add(id);
      if (incomingStatus !== undefined && isTerminal(incomingStatus)) this.core.toolArgs.delete(id);
      if (turnId === this.turnId) this.turnHasVisibleOutput = true;
      return;
    }
    const existing = this.core.toolCards.get(id);
    const mergedExtra = this.bgCommands.resolveToolUpdateExtra(id, incomingStatus, update, extraContent);
    const decoded = decodeAntigravityToolFrame({
      turnId,
      id,
      update,
      isUpdate,
      hasExisting: existing !== undefined,
      ...(rawInput === undefined ? {} : { rawInput }),
      existingToolName: existing?.toolName,
      ...(existing?.title === undefined ? {} : { existingTitle: existing.title }),
      ...(existing?.toolKind === undefined ? {} : { existingToolKind: existing.toolKind }),
      ...(mergedExtra === undefined ? {} : { extraContent: mergedExtra }),
      ...(forcedStatus === undefined ? {} : { forcedStatus }),
      subagentOf: (input, up, s) =>
        this.subagentView(input, up, s, existing?.content?.subagent ?? this.subagents.observedSubagentMeta(id)),
      capturePlanDocument:
        this.core.planTextByTool !== undefined && !isUpdate,
    });
    const suppressToolSideEffects =
      this.suppression.postCancel || (!this.turnActive && this.isIdleSuppressedWithoutBg());
    const planText = decoded.built.planText;
    if (!suppressToolSideEffects && planText !== undefined && this.core.capturePlanText(id, planText, isUpdate)) {
      this.turnHasVisibleOutput = true;
      this.kernel.applyIntent({ kind: 'plan.document', turnId, text: planText });
    }
    const status = decoded.toolFrame.status;
    const effectiveTitle = decoded.toolFrame.title ?? id;
    const effectiveKind = decoded.toolFrame.toolKind;
    this.turnWatchdog.feed();
    if (!isTerminal(status)) {
      if (!suppressToolSideEffects) {
        this.turnWatchdog.holdTool(id);
        if (this.selfResumed) this.liveToolIds.add(id);
      }
    } else {
      this.turnWatchdog.releaseTool(id);
      this.liveToolIds.delete(id);
      this.core.toolArgs.delete(id);
    }
    this.kernel.applyIntent(
      decoded.toolFrame,
      !isTerminal(status) && this.subagents.isReopenedCall(id)
        ? { settled: new SettledTools() }
        : undefined,
    );
    if (turnId === this.turnId && !this.seenToolCallIds.has(id)) this.turnHasVisibleOutput = true;
    this.seenToolCallIds.add(id);
    if (!suppressToolSideEffects) {
      const outputText = acpToolOutputText(update);
      const killedTaskId = extractAntigravityManageTaskKill({
        toolName: decoded.toolFrame.toolName ?? existing?.toolName,
        title: effectiveTitle,
        ...(rawInput ? { rawInput } : {}),
        status,
        outputText,
      });
      if (
        killedTaskId &&
        !this.workflow.onTaskCancelled(killedTaskId) &&
        this.bgCommands.byTask.has(killedTaskId)
      ) {
        const output = outputText ?? `Task "${killedTaskId}" cancelled.`;
        this.bgCommands.settle({ taskId: killedTaskId, text: output, output, canceled: true }, false);
      }
      this.subagents.dispatch(update, rawInput, status, effectiveTitle, mergedExtra?.receipt === false);
    }
    if (!suppressToolSideEffects && (this.selfResumed || this.canWatchIdleTranscript(true))) {
      this.subagents.scheduleBinding();
    }
    if (!suppressToolSideEffects && effectiveKind === 'execute' && mergedExtra?.background !== false) {
      this.bgCommands.track(update, status, effectiveTitle);
    }
    if (this.selfResumed && (status === 'in_progress' || status === 'pending') && this.subagents.isDetachedFromTurn(id)) {
      this.liveToolIds.delete(id);
    }
  }

  private consumeTranscriptWindowSteps(
    steps: readonly AntigravityTranscriptStep[],
    opts?: { prePrompt?: boolean },
  ): void {
    routeTranscriptWindowSteps(
      steps,
      buildWindowStepRouteCallbacks(
        {
          cwd: this.opts.cwd,
          turnActive: this.turnActive,
          hasUnboundTranscriptBinding: this.subagents.hasUnboundTranscriptBinding,
          hasSubagentChild: (childId) => this.subagents.hasChild(childId),
          bindFromTranscript: () => this.subagents.bindFromTranscript({ reconcileTurnEnd: false }),
          settleSwarmMessage: (msg, expectContinuation) =>
            this.settleSubagentCompletion(msg, false, expectContinuation === undefined ? undefined : { expectContinuation }),
          markSubagentMessageHandled: (msg) => this.subagents.markCompletionHandled(msg),
          markSubagentFailureHandled: (failure) => this.subagents.markFailureHandled(failure),
          completeSettledWindowWakeup: (msg, stepIndex, wakeupCount) =>
            this.subagents.completeSettledWindowWakeup(msg, undefined, stepIndex, wakeupCount),
          clearBackgroundFailureLatch: () => {
            this.backgroundFailureLatched = false;
          },
          settleSubagentCompletion: (msg, expectContinuation) =>
            this.settleSubagentCompletion(msg, false, expectContinuation === undefined ? undefined : { expectContinuation }),
          failSettledWindowWakeup: (failure, stepIndex, wakeupCount) =>
            this.subagents.failSettledWindowWakeup(failure, stepIndex, wakeupCount),
          failWorker: (failure) => this.subagents.failWorker(failure),
          settleSubagentFailure: (failure, settled) =>
            this.settleSubagentFailure(failure, settled as ReturnType<AntigravitySubagentController['failSettledWindowWakeup']> | undefined),
          reactivateFromTranscriptWindow: (childId, wakeupCount) =>
            this.subagents.reactivateFromTranscriptWindow(childId, wakeupCount),
          upsertPlannerCall: (call) => this.upsertTool(buildTranscriptToolCallUpdate(call, this.opts.cwd), false),
          handleGenericStep: (step) => {
            const text = step.content ?? step.error;
            const status = antigravityTranscriptToolStatus(step.status);
            return this.workflow.handleToolUpdate({
              id: `tx_step_${step.stepIndex}`,
              update: {
                toolCallId: `tx_step_${step.stepIndex}`,
                status,
                ...(text ? { content: [{ type: 'content', content: { type: 'text', text } }] } : {}),
              },
              isUpdate: true,
              status,
              turnId: this.turnDriver.resolveTurnId(),
            });
          },
          linkBackgroundTask: (taskId) => this.bgCommands.linkUnlinked(taskId),
          settleWorkflowTask: (task) => this.workflow.onTaskCompletion(task, false),
          hasCommandTask: (taskId) => this.bgCommands.byTask.has(taskId),
          hasUnlinkedCommandTasks: () => this.bgCommands.unlinked.length > 0,
          settleCommandTask: (task, expectContinuation) =>
            this.bgCommands.settle(task, false, expectContinuation === undefined ? undefined : { expectContinuation }),
        },
        opts?.prePrompt === true,
      ),
    );
  }

  private buildAcpArgs(): string[] {
    return buildAntigravityLaunchArgs({
      baseArgs: this.opts.acpArgs ?? ['acp'],
      ...(this.opts.extraDirs === undefined ? {} : { extraDirs: this.opts.extraDirs }),
      readOnly: this.readOnly,
      permissionMode: this.permissionMode,
      ...(this.opts.unattended === undefined ? {} : { unattended: this.opts.unattended }),
    });
  }

  private adoptTranscriptTurn(): boolean {
    if (this.suppression.adoptionBlocked()) {
      this.suppression.noteSuppressedFrame(this.turnId, 'transcript-adopt-guard', 'transcript');
      return false;
    }
    if (this.disposed || this.turnActive || !this.started) return false;
    // 后台等待期间 transcriptWatcher 为异步轮询，可能已同时写入首步与 executor 报错；沿用既有 logMark 避免跳过错误行。
    this.backgroundFailureLatched = false;
    this.preserveNextFailureLogMark = true;
    this.turnDriver.startTurn({ selfResumed: true, adoptReason: 'transcript' });
    return this.turnActive;
  }

  private finishTranscriptTurn(summary: { contextUsed?: number; usage?: UsageInfo; tailText: string }): void {
    finishAntigravityTranscriptTurn(this.turnFlowHost(), summary);
  }

  private resetFailureLogMark(): void {
    this.executorFailure.resetAll();
    this.turnFailureLogMark = antigravityFailureLogMark(antigravityCliLogDir(this.opts.env), this.process?.pid);
  }

  private pollExecutorFailure(): AntigravityFailureDetail | undefined {
    if (this.disposed || !this.started) return undefined;
    const polled = pollAntigravityFailureLog(
      this.turnFailureLogMark,
      antigravityCliLogDir(this.opts.env),
      this.process?.pid,
    );
    this.turnFailureLogMark = polled.mark;
    return this.executorFailure.arbitrate(polled.detail, this.backgroundFailureLatched);
  }

  private finishTranscriptFailure(detail: AntigravityFailureDetail): void {
    if (this.disposed || !this.started) return;
    log.warn('engine.antigravity', 'executor failure detected via acp log during transcript turn', {
      turnId: this.turnId,
      turnActive: this.turnActive,
      kind: detail.kind,
      location: detail.location,
    });
    // 先停转录尾随器（递增 watchGen 立即跳出同批 pollOnce），防止紧随的 PLANNER_RESPONSE 抢跑 continuation 取消自动切号。
    this.transcriptWatcher.stop();
    this.needsTranscriptCursorSync = true;
    if (!this.turnActive) {
      if (!this.adoptTranscriptTurn()) return;
      this.suppression.setIdleSuppressed(false);
    }
    this.backgroundFailureLatched = true;
    this.turnError = antigravityFailureError(detail);
    const shouldCancelNonQuotaTurn = detail.kind !== 'quota' && this.turnResponse !== undefined;
    this.finishTurn('error', { skipTranscriptSync: true });
    if (shouldCancelNonQuotaTurn) {
      void this.process?.connection.cancel({ sessionId: this.sessionId }).catch(() => undefined);
    }
  }

  private async runInteractionContinuationPrompt(): Promise<void> {
    await runAntigravityInteractionContinuation({
      adoptionBlocked: () => this.suppression.adoptionBlocked(),
      noteSuppressedFrame: (turnId) =>
        this.suppression.noteSuppressedFrame(turnId, 'interaction-continuation-guard', 'transcript'),
      turnId: () => this.turnId,
      continuationInFlight: () => this.continuationInFlight,
      setContinuationInFlight: (active) => {
        this.continuationInFlight = active;
      },
      disposed: () => this.disposed,
      started: () => this.started,
      sessionId: () => this.sessionId,
      turnActive: () => this.turnActive,
      selfResumed: () => this.selfResumed,
      hasTurnResponse: () => this.turnResponse !== undefined,
      transcriptProjecting: () => this.transcriptWatcher.isProjectingTurn,
      stopTranscriptWatcher: () => this.transcriptWatcher.stop(),
      clearIdleSuppressed: () => this.suppression.setIdleSuppressed(false),
      clearSelfResumedQuiet: () => this.clearSelfResumedQuietTimer(),
      startSelfResumedTurn: () => this.turnDriver.startTurn({ selfResumed: true }),
      markPromptDispatch: () => this.turnDriver.markPromptDispatch(),
      dispatchContinuePrompt: (sessionId) =>
        this.connection().prompt({
          sessionId,
          prompt: [{ type: 'text', text: 'Continue.' }],
        }),
      attachTurnResponse: async (response) => {
        this.turnResponse = response;
        await this.awaitTurn(response);
      },
      finishTurnError: () => {
        this.finishTurn('error');
      },
    });
  }

  private async syncTranscriptCursorBeforePrompt(): Promise<void> {
    this.needsTranscriptCursorSync = false;
    this.pendingModelSystemPromptSync = false;
    this.transcriptWatcher.clearConsumedUnseenSteps();
    if (!this.sessionId || !this.process || this.disposed) return;
    const expectedModel = this.droppedModelExpected ?? this.model;
    try {
      const session = await this.resumeOrLoadExistingSession();
      this.core.setConfigOptions(session.configOptions ?? this.core.configOptions);
    } catch (error) {
      log.debug('engine.antigravity', 'transcript cursor sync skipped', { detail: String(error) });
      return;
    }
    await this.verifyActiveModelAfterConfigRefresh(expectedModel);
  }

  private async respawnForPermissions(): Promise<void> {
    if (this.disposed || !this.sessionId || this.respawning) return;
    this.executorFailure.clearPending();
    this.pendingPermissionRespawn = false;
    this.needsTranscriptCursorSync = false;
    this.pendingModelSystemPromptSync = false;
    this.transcriptWatcher.clearConsumedUnseenSteps();
    this.respawning = true;
    this.standbyLeaseMeta = undefined;
    const previousProcess = this.process;
    this.process = undefined;
    this.workflow.cancelAll('canceled', { broadcast: true });
    this.subagents.interrupt();
    if (this.background.hasPending()) this.background.rollback();
    else this.background.quietReset();
    this.bgCommands.clear();
    try {
      await previousProcess?.dispose();
      this.kernel.advanceEpoch();
      const args = this.buildAcpArgs();
      this.activeAcpArgs = args;
      this.spawnedSkipPermissions = args.includes('--dangerously-skip-permissions');
      const spec = (this.opts.resolveSpawn ?? resolveAntigravityCli)(args, this.opts.cliPath);
      if (spec.missing) throw new Error(antigravityCliMissingMessage(this.opts.cliPath));
      this.process = this.spawnAcpProcess(spec);
      const channel = this.process.channel ?? sdkChannelFromConnection(this.connection());
      const initialize = await this.initializeAcpChannel(channel);
      this.applyInitializeCapabilities(initialize.raw);
      const expectedModel = this.droppedModelExpected ?? this.model;
      const session = await this.resumeOrLoadExistingSession();
      this.applySessionState(session, this.sessionId, Boolean(expectedModel));
      if (expectedModel) {
        if (expectedModel !== this.model) await this.setModel(expectedModel);
        else {
          this.droppedModelExpected = undefined;
          this.announceModels();
          this.announceThinking();
        }
      }
      if (this.opts.effort) await this.applyEffort(this.opts.effort);
      await this.applyMode();
    } finally {
      this.respawning = false;
    }
  }

  private acpArgsForSubagent(): readonly string[] {
    return this.activeAcpArgs.length > 0 ? this.activeAcpArgs : (this.opts.acpArgs ?? ['acp']);
  }

  private subagentView(
    rawInput: Record<string, unknown> | undefined,
    update: Record<string, unknown>,
    status: string | undefined,
    existingSubagent?: ToolCallContent['subagent'],
  ): NonNullable<ToolCallContent['subagent']> | undefined {
    return attachAntigravitySubagentSessionFile(
      subagentViewOf(rawInput, update, status, {
        ...(this.model ? { fallbackModel: this.model } : {}),
        ...(existingSubagent ? { existingSubagent } : {}),
      }),
      this.acpArgsForSubagent(),
      this.opts.env,
    );
  }

  private async onPermissionRequest(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    return this.interactions.onPermissionRequest(params);
  }

  private async onElicitation(params: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    return this.interactions.onElicitation(params);
  }

  private cancelPendingRequests(reason: QuestionSettleReason = 'cancel'): void {
    this.interactions.cancelPendingRequests(reason);
  }

  /** 回合终态入口：把真实 stopReason / turnId 交给 pipeline.settleQuestionsOnTurnEnd。 */
  private settleQuestionsForTurn(stopReason: string): void {
    this.interactions.settleQuestionsForTurn(stopReason);
  }

  private onProcessExit(info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: readonly string[];
    error?: Error;
  }): void {
    if (this.disposed || this.respawning) return;
    this.hadProcessError = true;
    this.standbyLeaseMeta = undefined;
    this.executorFailure.clearPending();
    this.transcriptWatcher.stop();
    this.workflow.cancelAll('failed', {
      broadcast: true,
      error: info.error?.message ?? 'Antigravity ACP process exited',
    });
    this.subagents.interrupt();
    if (this.background.hasPending()) this.background.rollback();
    else this.background.quietReset();
    this.bgCommands.clear();
    const process = this.process;
    this.process = undefined;
    void process?.dispose();
    log.warn('engine.antigravity', 'ACP process exited', {
      code: info.code,
      signal: info.signal,
      stderrTail: info.stderrTail.slice(-8),
    });
    this.kernel.setStatus('closed', 'engine-exited');
    if (!this.turnActive) return;
    this.turnError = {
      message: info.error?.message
        ? L(`Antigravity ACP 进程异常退出：${info.error.message}`, `Antigravity ACP process exited: ${info.error.message}`)
        : L(
            `Antigravity ACP 进程意外退出（code=${String(info.code)}）`,
            `Antigravity ACP process exited unexpectedly (code=${String(info.code)})`,
          ),
      code: 'antigravity-process-exited',
      transient: true,
    };
    this.finishTurn('error', { emitIdle: false, skipTranscriptSync: true });
  }

  private onWatchdogFire(minutes: number): void {
    if (!this.turnActive) return;
    this.kernel.applyIntent({
      kind: 'system.notice',
      turnId: this.turnId,
      text: L(
        `Antigravity 回合超过 ${minutes} 分钟无进展，已请求中断`,
        `Antigravity turn made no progress for ${minutes} minutes — requesting cancellation`,
      ),
    });
    void this.connection()
      .cancel({ sessionId: this.sessionId })
      .catch((error) => {
        compatAudit.record(
          'antigravity',
          'rejected-method',
          'watchdog session/cancel failed',
          error instanceof Error ? error.message : String(error),
        );
      });
  }

  private onWatchdogKill(): void {
    if (!this.turnActive) return;
    this.workflow.cancelAll('failed', {
      broadcast: true,
      error: 'Antigravity turn watchdog timed out',
    });
    this.turnError = {
      message: L('Antigravity 回合看门狗超时，已终止进程', 'Antigravity turn watchdog timed out; process terminated'),
      code: 'antigravity-watchdog',
      transient: true,
    };
    const process = this.process;
    this.process = undefined;
    void process?.dispose();
    this.finishTurn('error');
  }
}
