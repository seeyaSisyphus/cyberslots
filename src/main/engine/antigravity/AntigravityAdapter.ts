import { randomUUID } from 'node:crypto';

import type {
  ClientSideConnection,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationContentValue,
  LoadSessionResponse,
  McpServer,
  NewSessionResponse,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
} from '@agentclientprotocol/sdk';

import { antigravityCanonicalModelId, antigravityEffortFromModelId, type AntigravityAccountSlotId } from '@shared/antigravity';
import type {
  PermissionMode,
  ToolCallContent,
  ToolCallStatus,
  UsageInfo,
  WorkflowAgentTranscript,
} from '@shared/types';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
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
  EngineAdapter,
  PromptPreparable,
} from '../EngineAdapter';
import {
  DialectCensusTracker,
  EngineSessionPipeline,
  TurnLifecycleKernel,
  defineProtocolProfile,
  type DialectCensusSnapshot,
  type EmittedEventSink,
  type ProtocolProfile,
  type ResolvedProtocolProfile,
  type TurnSettlementController,
} from '../ir';
import { QuestionFlowController } from '../lifecycle/questionFlowController';
import type { QuestionSettleReason } from '../lifecycle/questionRegistry';
import { isTerminal } from '../lifecycle/toolCardRegistry';
import type { buildToolContent } from '../toolCard';
import { feedUsage } from '../turnUsage';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import {
  createAntigravityAcpProcess,
  type AntigravityAcpProcess,
  type AntigravityAcpProcessOptions,
} from './AntigravityAcpProcess';
import {
  acpConfigValues as configValues,
  acpPermissionOptions,
  acpToolStatus,
} from '../acp/acpWire';
import { planAcpPermission } from '../acp/acpPermission';
import { resolveAntigravityModelId, resumeOrLoadAntigravitySession } from './antigravityAcp';
import {
  classifyAntigravityAcpMethod,
  classifyAntigravityStopReason,
  decodeAntigravityInboundUpdate,
  dispatchAntigravityDecodedUpdate,
  emitAntigravityUnknownStopReason,
} from './dialect';
import { AntigravityBackgroundCommandTracker } from './antigravityBackgroundCommandTracker';
import {
  parseAntigravityTaskCompletion,
  parseAntigravityTaskWaitInput,
  type OpenExecuteToolSummary,
} from './antigravityBackgroundTask';
import {
  cancelAntigravityAdapter,
  ANTIGRAVITY_BG_PENDING_TIMEOUT_MS,
  SelfResumedQuietMonitor,
  canResumeIdleTranscriptWatch,
  computeSelfResumedStopNoticeDelay,
  hasAntigravitySpontaneousStopNotice,
  isSelfResumedTurnBusy,
  parseAntigravitySubagentMessage,
  runAntigravityInteractionContinuation,
  settleAntigravitySpontaneousTurnStop,
  type AntigravitySubagentMessage,
  type SelfResumedTranscriptPeek,
} from './antigravityContinuation';
import {
  prepareAntigravityTurnEndMeta,
  syncAntigravitySpontaneousTurnEnd,
} from './antigravityTurnEnd';
import { buildElicitationStep, parseElicitationForm, type ElicitationForm } from './antigravityElicitation';
import {
  antigravityCliLogDir,
  antigravityFailureError,
  antigravityFailureLogMark,
  antigravityTerminalFailure,
  parseAntigravityFailureLog,
  pollAntigravityFailureLog,
  readAntigravityFailureLog,
  type AntigravityFailureDetail,
  type AntigravityFailureLogMark,
} from './antigravityFailure';
import { isAntigravityAuthRequired, parseAntigravityInitialize, str } from './antigravityProtocol';
import { agyRecord } from './dialect/wireParse';
import type { AntigravityQuotaClassifier } from '../../providers/antigravity/ports';

const NOOP_QUOTA_CLASSIFIER: AntigravityQuotaClassifier = {
  quotaNotice: () => undefined,
  classifyAccountError: () => 'unavailable',
};
import {
  classifyAntigravityTurnError,
  isAntigravityModelUnavailableDetail,
  type AntigravityTurnError,
} from './antigravityTurnError';
import { decidePromptStop } from './antigravityStopPolicy';
import { buildPromptTurnUsage } from './antigravityPromptUsage';
import { SelfResumedQuiet } from './antigravitySelfResumedQuiet';
import {
  AntigravityTurnSuppression,
  hasExistingAntigravityCardFrame,
  readAntigravityCompletionForSuppression,
  type AntigravitySuppressionTiming,
} from './antigravityTurnSuppression';
import { resolveSessionState } from './antigravitySessionState';
import { buildPromptBlocks, buildSessionParams, type AntigravitySessionParams } from './antigravitySessionInput';
import {
  elicitationAnswersOf,
  subagentViewOf,
} from './antigravityToolViews';
import {
  decodeAntigravityModelsFrame,
  decodeAntigravityModesFrame,
  decodeAntigravityPermissionRequestFrame,
  decodeAntigravityToolFrame,
} from './antigravityWireDecoder';
import { AntigravityTranscriptWatcher, DEFAULT_TRANSCRIPT_POLL_MS } from './antigravityTranscriptWatch';
import {
  AntigravitySubagentController,
  DEFAULT_SUBAGENT_BIND_TIMEOUT_MS,
} from './antigravitySubagentController';
import {
  attachAntigravitySubagentSessionFile,
  readAntigravityAdapterSubagentTranscript,
} from './antigravitySubagentTranscript';
import {
  ANTIGRAVITY_ACP_VERIFIED_VERSION,
  antigravityCliMissingMessage,
  antigravityVersionAtLeast,
  probeAntigravityVersion,
  resolveAntigravityCli,
  type AntigravitySpawnSpec,
} from './resolveAntigravity';

/** agy 自起接续回合的静默收口窗口。
 *  agy 把长命令转后台后会先以 `end_turn` 结束本轮 prompt，待后台任务完成再被系统消息
 *  唤醒、**在没有任何 session/prompt 在途时**继续推送 session/update 与审批请求（2026-11-10
 *  实测：typecheck 转后台后桌面回合 12:37 就收口，agy 又自跑了十几分钟，期间的文本/工具
 *  全部被丢、写工具审批被取消 → 表现为「执行到 typecheck 就断开」）。这类回合没有
 *  PromptResponse 作结束信号，只能以「静默 + 无在途工具/审批」判定收口；为避免用户在任务
 *  实际完成后过度空等，默认取 30 秒，即使偶发思考过长误切成两段也只是多一对 turn.started/ended。 */
export const SELF_RESUMED_QUIET_MS = 30_000;
/** 后台任务/子代理全结清后，等待 agy 将接续 PLANNER_RESPONSE 写入转录的保鲜期限（SSOT 定义于 `antigravityContinuation`）。 */
export { ANTIGRAVITY_BG_PENDING_TIMEOUT_MS };

/** 值得接管成自起回合的 session/update 种类（排除配置/用量/标题等元信息帧）。 */
const SELF_RESUME_UPDATE_KINDS: ReadonlySet<string> = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
]);

interface PendingPermission {
  requestId: string;
  resolve: (response: RequestPermissionResponse) => void;
}

interface PendingElicitation {
  id: string;
  form: ElicitationForm;
  index: number;
  resolve: (response: CreateElicitationResponse) => void;
}

type AntigravitySessionState = NewSessionResponse | (LoadSessionResponse & Partial<NewSessionResponse>);

export interface AntigravityAdapterOptions {
  cwd: string;
  modelId?: string;
  effort?: string;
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
  credentialIsolated?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Read-only quota/error classifier port from provider layer. */
  quota?: AntigravityQuotaClassifier;
  unattended?: boolean;
  turnTimeoutMin?: number;
  /** 自起接续回合的静默收口窗口（毫秒，默认 {@link SELF_RESUMED_QUIET_MS}）；测试用。 */
  selfResumedQuietMs?: number;
  /** 后台全结清后等待接续转录落盘的保鲜期限（毫秒，默认 {@link ANTIGRAVITY_BG_PENDING_TIMEOUT_MS}）；测试用。 */
  backgroundPendingTimeoutMs?: number;
  /** 本地转录轮询与非 yolo 交互挂起阈值（毫秒）；测试用。 */
  transcriptPollMs?: number;
  /** 空 ACP 回执等待原生派发证据的有界窗口（毫秒）；测试用。 */
  subagentDispatchBindTimeoutMs?: number;
  interactionStallMs?: number;
  /** session/load 重放静默期配置（测试用）。 */
  replayQuietMs?: AntigravitySuppressionTiming;
  probeVersion?: (explicitPath?: string) => string | undefined;
  resolveSpawn?: (args: string[], explicitPath?: string) => AntigravitySpawnSpec;
  createProcess?: (options: AntigravityAcpProcessOptions) => AntigravityAcpProcess;
  protocolProfile?: ResolvedProtocolProfile;
}

/** 独立实例化 AntigravityAdapter 未从 plugin 注入时的保底协议画像（与 antigravity.plugin.ts 对齐）。 */
export const DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE: ProtocolProfile = defineProtocolProfile({
  kernels: {
    background: 'authoritative',
    turnSettlement: 'authoritative',
    usage: 'authoritative',
    compaction: 'authoritative',
    retry: 'authoritative',
    question: 'authoritative',
    subagentCard: 'authoritative',
  },
  background: {
    keyed: true,
    pendingChannel: true,
    pendingTtlMs: ANTIGRAVITY_BG_PENDING_TIMEOUT_MS,
    retiredMax: 64,
    underflowPolicy: 'ignore',
    survivableAcrossTurnKinds: ['subagent', 'command'],
    scenarioLifecycle: 'dispatch-pending',
  },
  turnSettlement: {
    quietWindowMs: 2_000,
    selfResumedQuietMs: 30_000,
    supportsSpontaneousTurns: true,
    spontaneousStopReason: 'background',
    continuationFlagMode: 'spontaneous',
    supportsNoOpReplayGuard: true,
    spontaneousShowStats: false,
    keepDurationKey: true,
    errorCodeFallbackToMessage: true,
  },
  usage: {
    accountingSource: 'result-only',
    rawInputIncludesCache: false,
    foldSubagentIntoParent: true,
    allowApproxFallback: false,
  },
  compaction: {
    mode: 'prompt-command',
    autoTriggersSpontaneousTurn: false,
    noopMeansCancel: false,
    requiresProjectionRefreshAfter: false,
    emitsCard: false,
  },
  retry: {
    ownership: 'client-chain',
    maxEngineAttempts: 0,
    supportsCancelRetry: false,
    retryableStopReasons: ['error'],
    emitsRetryFrames: false,
    noticeMode: 'none',
    settleOpenOnTurnEnd: false,
  },
  question: {
    flow: 'multi-step-form',
    settleOpenOnTurnEnd: true,
    supportsBackNavigation: true,
    defaultSkipOptionId: 'skip',
    emitResolvedOnSettleOpen: false,
    clearFlowsOnSettleOpen: true,
  },
  subagentCard: {
    cardMode: 'snapshot',
    closeDebounceMs: 0,
    splitCardsSupported: false,
    emitCancelOnInterrupt: true,
  },
});

export class AntigravityAdapter
  implements EngineAdapter, CommandCatalogAware, ContextWindowAware, PromptPreparable, DialectCensusAware
{
  readonly commandsReady: Promise<void>;
  readonly dialectCensus = new DialectCensusTracker('antigravity');
  private process: AntigravityAcpProcess | undefined;
  private sessionId: string;
  private started = false;
  private disposed = false;
  private initializeSystemPrompt = false;
  private nativeResumeSessions = false;
  private nativeCloseSessions = false;
  private models: string[] = [];
  private model: string;
  private permissionMode: PermissionMode;
  private planActive: boolean;
  private turnUsageUpdateSeen = false;
  private turnResponse: Promise<PromptResponse> | undefined;
  private continuationInFlight = false;
  private turnTextTail = '';
  /** 当前回合是否发出过任何用户可见输出（文本/思考/新工具卡/计划/交互题），供契约 575 showStats 判定。 */
  private turnHasVisibleOutput = false;
  /** 本适配器生命周期内已发出过 tool.upsert 的工具卡 ID；用于区分本回合新建工具卡与对历史回合卡片的状态回写。 */
  private readonly seenToolCallIds = new Set<string>();
  private turnFailureLogMark: AntigravityFailureLogMark | undefined;
  private preserveNextFailureLogMark = false;
  /** 后台挂起期间已上报过一次执行器终态后锁存，防同波 retry 日志刷出多条幽灵失败回合；新 prompt/任务完成/新转录回合解除。 */
  private backgroundFailureLatched = false;
  private turnError: { message: string; code?: string; transient?: boolean; quotaExhausted?: boolean } | undefined;
  /** 服务端 configOptions 静默把会话降到其他模型且原模型不再在可用枚举中时记住原预期模型，发消息前向 agy 核验。 */
  private droppedModelExpected: string | undefined;
  /** 异步子代理与后台命令的父进程活性账，与卡片的 detached 表达分离。 */
  private readonly background: BackgroundLedger;
  private readonly subagents: AntigravitySubagentController;
  private readonly bgCommands: AntigravityBackgroundCommandTracker;
  private readonly turnToolCallIds = new Set<string>();
  private readonly turnWatchdog: TurnWatchdog;
  /** ACP 会话共享核（Knife 2）：工具卡控制器、toolArgs/planText、usage 水位、configOptions 与 pendingPermissions。 */
  private readonly core: AcpSessionCore<PendingPermission, SessionConfigOption>;
  /** 统一会话管线（K1–K7 + 多槽 TurnLifecycleKernel）。 */
  private readonly pipeline: EngineSessionPipeline;
  /** 统一生命周期内核（(sessionId, adapterEpoch) 状态机 + 工具卡收敛 + EngineEvent 投影）。 */
  private readonly kernel: TurnLifecycleKernel;
  /** 组合式 ACP 回合驱动（回合序号、活跃状态、看门狗租约 + TranscriptSync / BackgroundCommand 插件）。 */
  private readonly turnDriver: AcpTurnDriver<PendingPermission, SessionConfigOption>;
  /** 提问卡生命周期控制器（内核件 `lifecycle/questionFlowController`）：Elicitation 多问流与作答真源。 */
  private readonly questions: QuestionFlowController<PendingElicitation>;
  /** 自起回合内尚未终态的工具；静默收口前必须清空，避免长命令执行中被误判结束。 */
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
  private elicitationCounter = 0;
  private readonly suppression: AntigravityTurnSuppression;
  private spawnedSkipPermissions = false;
  private pendingPermissionRespawn = false;
  private needsTranscriptCursorSync = false;
  private respawning = false;
  private readonly preparedPromptTokens = new Set<string>();
  private lastPreparedEffortToken: string | undefined;
  private preparedEffortApplied: string | undefined;
  private activeAcpArgs: string[] = [];
  private readonly transcriptWatcher: AntigravityTranscriptWatcher;
  private readonly quota: AntigravityQuotaClassifier;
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
    this.sessionId = opts.resumeSessionId ?? '';
    this.model = opts.modelId ?? '';
    this.permissionMode = opts.permissionMode ?? 'default';
    this.planActive = opts.planMode === true;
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
    this.questions = new QuestionFlowController<PendingElicitation>({
      profile: opts.protocolProfile?.question,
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
      usageProfile: opts.protocolProfile?.usage,
      onToolNonTerminal: (id) => {
        if (this.selfResumed) this.liveToolIds.add(id);
      },
      onToolTerminal: (id) => this.liveToolIds.delete(id),
    });
    this.quota = opts.quota ?? NOOP_QUOTA_CLASSIFIER;
    this.selfResumedQuiet = new SelfResumedQuiet(opts.selfResumedQuietMs ?? SELF_RESUMED_QUIET_MS);
    const bgProfile = opts.protocolProfile?.background;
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
        hasBackgroundPending: () => this.background.hasPending(),
        isSubagentMessageConsumed: (childId, msg) => this.subagents.isCompletionHandled(childId, msg),
        onTaskCompletion: (task) => this.bgCommands.settle(task, false),
        onSubagentMessage: (msg) => this.settleSubagentCompletion(msg, false),
        onOpenTurn: () => this.adoptTranscriptTurn(),
        onThinking: (text) => {
          this.turnWatchdog.feed();
          this.turnHasVisibleOutput = true;
          this.kernel.applyIntent({ kind: 'thinking.delta', turnId: this.turnId, text });
        },
        onText: (text) => {
          this.turnWatchdog.feed();
          this.turnHasVisibleOutput = true;
          this.turnTextTail = (this.turnTextTail + text).slice(-2048);
          this.kernel.applyIntent({ kind: 'text.delta', turnId: this.turnId, text });
        },
        onToolCall: (update, isUpdate) => {
          this.turnWatchdog.feed();
          this.upsertTool(update, isUpdate);
        },
        onCheckpoint: () => this.turnWatchdog.feed(),
        onTurnComplete: (summary) => this.finishTranscriptTurn(summary),
        onInteractionStall: () => {
          void this.runInteractionContinuationPrompt();
        },
        onBackgroundTaskStarted: (taskId) => this.bgCommands.linkUnlinked(taskId),
        pollExecutorFailure: () => this.pollExecutorFailure(),
        onExecutorFailure: (detail) => this.finishTranscriptFailure(detail),
      },
      {
        ...(opts.transcriptPollMs === undefined ? {} : { pollMs: opts.transcriptPollMs }),
        ...(opts.interactionStallMs === undefined ? {} : { stallMs: opts.interactionStallMs }),
      },
    );
    this.subagents = new AntigravitySubagentController(() => ({
      background: this.background,
      transcript: this.transcriptWatcher,
      upsertTool: (update, isUpdate, extraContent, forcedStatus, turnId) =>
        this.upsertTool(update, isUpdate, extraContent, forcedStatus, turnId),
      emitIntent: (frame) => this.kernel.applyIntent(frame),
      getTurnId: () => this.turnId,
      canWatch: () =>
        canResumeIdleTranscriptWatch({
          disposed: this.disposed,
          started: this.started,
          turnActive: this.turnActive,
          postCancel: this.suppression.postCancel,
          adoptionBlocked: this.suppression.adoptionBlocked(),
          respawning: this.respawning,
          subagentBindingPending: this.subagents.hasUnboundTranscriptBinding,
          backgroundPending: this.background.hasPending(),
        }),
      isDisposed: () => this.disposed,
      isTurnActive: () => this.turnActive,
      sessionId: () => this.sessionId,
      cwd: () => this.opts.cwd,
      acpArgs: () => this.acpArgsForSubagent(),
      env: () => this.opts.env,
      pollMs: this.opts.transcriptPollMs ?? DEFAULT_TRANSCRIPT_POLL_MS,
      bindTimeoutMs: this.opts.subagentDispatchBindTimeoutMs ?? DEFAULT_SUBAGENT_BIND_TIMEOUT_MS,
      subagentCardProfile: this.opts.protocolProfile?.subagentCard,
    }));
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin || DEFAULT_TURN_WATCHDOG_MIN,
      (minutes) => this.onWatchdogFire(minutes),
      () => this.onWatchdogKill(),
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
        // 新回合认领此前全部已完成的待接续通知（单次回合可能合并消费多个并发后台结果）；alive>0 的未完成任务继续保留活性账。
        while (this.background.pending > 0) this.background.settleOnContinuation();
      },
      onTurnStart: () => {
        const preserve = this.preserveNextFailureLogMark;
        this.preserveNextFailureLogMark = false;
        this.turnTextTail = '';
        this.turnHasVisibleOutput = false;
        if (!preserve) {
          this.backgroundFailureLatched = false;
          this.resetFailureLogMark();
        }
        this.turnError = undefined;
        this.turnResponse = undefined;
        this.turnUsageUpdateSeen = false;
        this.turnToolCallIds.clear();
      },
      onBeforeTurnEnd: () => {
        this.turnResponse = undefined;
        this.subagents.scheduleBinding();
        this.clearSelfResumed();
      },
      onCancel: () => {
        this.subagents.interrupt();
        if (this.background.hasPending()) this.background.rollback();
        else this.background.quietReset();
        this.bgCommands.clear();
      },
      onDispose: () => {
        if (this.background.hasPending()) this.background.rollback();
        this.bgCommands.clear();
      },
    };
    this.turnDriver = new AcpTurnDriver<PendingPermission, SessionConfigOption>({
      core: this.core,
      kernel: this.kernel,
      watchdog: this.turnWatchdog,
      turnSettlement: opts.protocolProfile?.turnSettlement,
      turnSettlementController: this.pipeline.settlement,
      plugins: [transcriptSyncPlugin, backgroundCommandPlugin],
      onAdoptSelfResumed: (reason, nextTurnId) => {
        log.info('engine.antigravity', 'self-resumed turn adopted', { reason, nextTurnId });
      },
      onCancelPermissions: (reason) => {
        if (reason === 'turn-end') this.cancelPendingRequests('turn-end');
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
          backgroundPending: this.background.hasPending() || this.subagents.hasBindingPending,
          resolvedModel: this.model || undefined,
        });
      },
    });
    this.commandsReady = new Promise<void>((resolve) => {
      this.markCommandsReady = resolve;
    });
  }

  private connection(): ClientSideConnection {
    if (!this.process || this.disposed) throw new Error(L('Antigravity ACP 进程尚未启动', 'Antigravity ACP is not running'));
    return this.process.connection;
  }

  async start(): Promise<{ engineSessionId: string }> {
    if (this.disposed) throw new Error(L('Antigravity 适配器已释放', 'Antigravity adapter has been disposed'));
    if (this.started) return { engineSessionId: this.sessionId };
    // 新进程/新会话起点清工具卡状态机（对齐 claude/kimi/codex/dsh 的 start() 清账点；
    // 跨代迟到终态走 openAndSettle 单帧兜底，不因清账丢卡）。
    this.core.clearGenerationState();
    this.questions.clear();
    this.kernel.setStatus('starting');
    if (this.opts.credentialIsolated === false) {
      const message = L('当前 agy 使用系统共享凭据，备用槽不是已验证的独立账号，已阻止启动以避免串号', 'This agy profile shares OS credentials. The backup slot is not a verified independent account; startup was blocked to prevent account confusion');
      this.kernel.applyIntent({ kind: 'error', source: 'provider', message, code: 'antigravity-account-unverified' });
      this.kernel.setStatus('error', 'account-unverified');
      throw new Error(message);
    }
    const version = (this.opts.probeVersion ?? probeAntigravityVersion)(this.opts.cliPath);
    if (!antigravityVersionAtLeast(version, ANTIGRAVITY_ACP_VERIFIED_VERSION)) {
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
    let spec: AntigravitySpawnSpec | undefined;
    try {
      // 解析与 spawn 同置 try 内：CLI 路径解析失败/未安装时必须是可读的启动错误，
      // 不能漏成 `start()` 的裸 rejection（同 catalog 探测的 EINVAL 事故面）。
      spec = (this.opts.resolveSpawn ?? resolveAntigravityCli)(args, this.opts.cliPath);
      if (spec.missing) throw new Error(antigravityCliMissingMessage(this.opts.cliPath));
      this.process = (this.opts.createProcess ?? createAntigravityAcpProcess)({
        command: spec.command,
        args: spec.args,
        cwd: this.opts.cwd,
        env: this.opts.env,
        ...(spec.shell ? { shell: true } : {}),
        handlers: {
          sessionUpdate: async (params) => this.onSessionUpdate(params),
          requestPermission: async (params) => this.onPermissionRequest(params),
          createElicitation: async (params) => this.onElicitation(params),
        },
        onExit: (info) => this.onProcessExit(info),
      });
    } catch (error) {
      const message = L(
        `无法启动 agy ACP：${error instanceof Error ? error.message : String(error)}`,
        `Failed to launch agy ACP: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.kernel.applyIntent({ kind: 'error', source: 'client', message, code: 'antigravity-spawn-failed' });
      this.kernel.setStatus('error', 'spawn-failed');
      throw new Error(message);
    }

    log.info('engine.antigravity', 'ACP process spawned', {
      command: spec?.label,
      cwd: this.opts.cwd,
      pid: this.process.pid,
      resumed: Boolean(this.opts.resumeSessionId),
    });

    try {
      // 测试注入的假进程只给 `connection`：握手/开会话只用到 request，client 处理器
      // 在进程工厂构造时已固定，从连接收一个只读通道即可。
      const channel = this.process?.channel ?? sdkChannelFromConnection(this.connection());
      const initialize = await acpInitialize(channel, {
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
          return new Error(L(`不支持的 Antigravity ACP 协议版本：${String(actual)}`, `Unsupported Antigravity ACP protocol version: ${String(actual)}`));
        },
      });
      this.applyInitializeCapabilities(initialize.raw);
      const session = await this.openSession(channel);
      this.applySessionState(session, this.opts.resumeSessionId);
      const requestedModel = antigravityCanonicalModelId(this.opts.modelId ?? '', this.models);
      if (requestedModel && requestedModel !== this.model) await this.setModel(requestedModel);
      // 旧会话把深度编码在 modelId 里（`…-high`）；未显式存 effort 时按后缀补齐。
      const requestedEffort = this.opts.effort ?? antigravityEffortFromModelId(this.opts.modelId ?? '', this.models);
      if (requestedEffort) await this.applyEffort(requestedEffort);
      await this.applyMode();
      this.started = true;
      this.resetFailureLogMark();
      this.emitUsageUpdate();
      this.kernel.setStatus('idle');
      const commandTimer = setTimeout(() => this.markCommandsReady?.(), 5_000);
      commandTimer.unref?.();
      return { engineSessionId: this.sessionId };
    } catch (error) {
      const auth = isAntigravityAuthRequired(error);
      const detail = error instanceof Error ? error.message : String(error);
      const restricted = this.quota.classifyAccountError(detail) === 'restricted';
      const modelUnavailable = !auth && !restricted && isAntigravityModelUnavailableDetail(detail);
      const stderr = this.process?.stderrTail.slice(-8).join('\n');
      const authHint = this.opts.accountSlot && this.opts.accountSlot > 1
        ? L(`请在设置 → Antigravity → 账号 ${this.opts.accountSlot} 完成隔离账号登录`, `Sign in to isolated account ${this.opts.accountSlot} under Settings → Antigravity`)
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
          : L(`Antigravity ACP 启动失败：${detail}${stderr ? `\n${stderr}` : ''}`, `Failed to start Antigravity ACP: ${detail}${stderr ? `\n${stderr}` : ''}`);
      compatAudit.record(
        'antigravity',
        auth || restricted || modelUnavailable ? 'rejected-method' : 'protocol-mismatch',
        auth ? 'authentication required' : restricted ? 'account restricted' : modelUnavailable ? 'model unavailable' : 'ACP start failed',
        detail,
      );
      // 模型不可用（如 Pro 掉级）在 SessionRuntimeLifecycle 中可自动切号重试：不提前往消息流塞一条永久 error 卡，
      // 未切换时由 reportRuntimeStartFailure 统一发出错事件。
      if (!modelUnavailable) {
        this.kernel.applyIntent({
          kind: 'error',
          source: auth || restricted ? 'provider' : 'engine',
          message,
          code: startCode,
        });
      }
      this.kernel.setStatus(
        'error',
        auth ? 'auth-required' : restricted ? 'account-restricted' : modelUnavailable ? 'model-unavailable' : 'start-failed',
      );
      await this.dispose();
      throw Object.assign(new Error(message), { code: startCode });
    }
  }

  private sessionParams(): AntigravitySessionParams {
    // 纯构造下沉（`antigravitySessionInput.buildSessionParams`）：`_meta` 只在
    // 「初始化 prompt + 配置了 systemPrompt」时出现，多写会让引擎把首轮当带附加指令。
    return buildSessionParams(
      {
        cwd: this.opts.cwd,
        ...(this.opts.mcpServers === undefined ? {} : { mcpServers: this.opts.mcpServers }),
        ...(this.opts.extraDirs === undefined ? {} : { extraDirs: this.opts.extraDirs }),
        ...(this.opts.systemPrompt === undefined ? {} : { systemPrompt: this.opts.systemPrompt }),
      },
      this.initializeSystemPrompt,
    );
  }

  private applyInitializeCapabilities(raw: unknown): void {
    const capabilities = parseAntigravityInitialize(raw).capabilities;
    this.initializeSystemPrompt = capabilities.systemPromptAppend;
    this.nativeResumeSessions = capabilities.sessions.resume;
    this.nativeCloseSessions = capabilities.sessions.close;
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
            message: L('Antigravity 会话恢复失败，已新建会话继续（本地历史将按既有种子路径交接）', 'Antigravity session resume failed; started a fresh session (local history follows the existing seed path)'),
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
    this.planActive = resolved.planActive;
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
    this.kernel.applyIntent(
      decodeAntigravityModesFrame(
        this.permissionMode,
        Boolean(this.core.findConfigOption('mode')),
        this.planActive,
      ),
    );
  }

  private acquirePreparedPromptToken(token: string): void {
    if (this.preparedPromptTokens.has(token)) return;
    this.preparedPromptTokens.add(token);
    this.suppression.beginPromptPrepare();
  }

  private releaseAllPreparedPromptTokens(): void {
    for (const _ of this.preparedPromptTokens) this.suppression.endPromptPrepare();
    this.preparedPromptTokens.clear();
    this.lastPreparedEffortToken = undefined;
    this.preparedEffortApplied = undefined;
    this.resumeIdleTranscriptWatch();
  }

  /** 预同步期被取消/中断（未真正发 prompt）时恢复空闲转录尾随，避免后台续行失联。 */
  private resumeIdleTranscriptWatch(): void {
    if (
      canResumeIdleTranscriptWatch({
        disposed: this.disposed,
        started: this.started,
        turnActive: this.turnActive,
        postCancel: this.suppression.postCancel,
        adoptionBlocked: this.suppression.adoptionBlocked(),
        respawning: this.respawning,
        subagentBindingPending: this.subagents.hasUnboundTranscriptBinding,
        backgroundPending: this.background.hasPending(),
      })
    ) {
      this.transcriptWatcher.startWatching();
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
    } else if (this.needsTranscriptCursorSync) {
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
    if (this.turnActive) throw new Error(L('Antigravity 引擎正忙（回合进行中）', 'Antigravity is busy (a turn is already running)'));
    if (this.transcriptWatcher.hasConsumedUnseenSteps()) this.needsTranscriptCursorSync = true;
  }

  async preparePrompt(effort?: string, token = '__default__'): Promise<void> {
    if (this.disposed) return;
    this.preemptSelfResumed();
    this.subagents.detachUnbound();
    this.transcriptWatcher.stop();
    this.acquirePreparedPromptToken(token);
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

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    // 用户新消息优先于自起接续回合：先停转录尾随并收口合成回合，再正常起新回合。
    this.preemptSelfResumed();
    const hadPreparedHold = this.preparedPromptTokens.size > 0;
    if (!hadPreparedHold) {
      this.subagents.detachUnbound();
      this.transcriptWatcher.stop();
      this.acquirePreparedPromptToken('__prompt__');
    }
    const needRespawn = this.needsPermissionRespawn();
    const needSync = !needRespawn && this.needsTranscriptCursorSync;
    const needEffort = Boolean(effort && (!hadPreparedHold || effort !== this.preparedEffortApplied));
    const cancelGen = this.suppression.cancelGeneration;
    try {
      if (needRespawn || needSync || needEffort || Boolean(this.droppedModelExpected)) {
        await this.prepareSessionBeforePrompt(effort, hadPreparedHold);
      }
      if (this.suppression.replay > 0) {
        await this.suppression.waitForReplaySettled();
      }
    } catch (error) {
      this.releaseAllPreparedPromptTokens();
      throw error;
    }
    if (this.disposed || this.suppression.cancelGeneration !== cancelGen) {
      this.releaseAllPreparedPromptTokens();
      return;
    }
    this.releaseAllPreparedPromptTokens();
    const blocks = this.promptBlocks(text, attachments);
    this.suppression.clearPostCancel();
    this.suppression.setIdleSuppressed(false);
    this.startTurn();
    this.turnDriver.markPromptDispatch();
    const response = this.connection().prompt({ sessionId: this.sessionId, prompt: blocks });
    this.turnResponse = response;
    await this.awaitTurn(response);
  }

  private promptBlocks(text: string, attachments?: string[]): ContentBlock[] {
    // 图片读取用默认实现（真实 `readInlineImageCapped`），单测另注入桩。
    return buildPromptBlocks({
      text,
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
        // agy 1.5.5 及以前不发 usage_update；PromptResponse.usage 仍逐回合入账，不做进程累计差分。
        // agy 1.5.8 起 usage_update.used/size 才是当前上下文水位：多模型调用的回合里
        // inputTokens 是累计输入（实测 edit 为 28457），不能覆盖最后的 used（14578）。
        const turnUsage = buildPromptTurnUsage(response, this.turnToolCallIds.size);
        this.applyTurnSummaryUsage(turnUsage);
        // 停止原因判定已下沉为纯函数（`antigravityStopPolicy`）：顺序语义（配额伪装 >
        // 终止通知 > 正常结束）与用户可见文案都在那里单测，这里只执行副作用。
        const decision = decidePromptStop({
          stopReason: response.stopReason,
          tail: this.turnTextTail,
          quotaNotice: this.quota.quotaNotice(this.turnTextTail) ?? undefined,
          terminalFailure: antigravityTerminalFailure(this.turnTextTail),
        });
        if (decision.kind !== 'unknown') {
          this.kernel.applyDecodeResult(
            classifyAntigravityStopReason(response.stopReason, response, this.dialectCensus),
          );
        }
        if (decision.kind === 'end') {
          if (decision.unrecognizedQuota) {
            compatAudit.record('antigravity', 'protocol-mismatch', 'unrecognized quota notice suffix', this.turnTextTail.length);
          }
          const runningTaskIds = this.transcriptWatcher.collectTurnEndRunningTaskIds();
          const turnEndTasks = this.transcriptWatcher.turnEndTaskState();
          this.subagents.bindFromTranscript();
          this.subagents.scheduleBinding();
          this.bgCommands.promoteAtTurnEnd(runningTaskIds, turnEndTasks);
          this.finishTurn(this.selfResumed ? 'background' : 'end_turn');
          return;
        }
        if (decision.kind === 'cancelled') {
          this.finishTurn('cancelled');
          return;
        }
        if (decision.kind === 'quota') {
          // 硬额度通知伪装成正常助手文本 + end_turn（实测 2026-11-10）：必须转成 quota
          // error，恢复器才有机会坐实 /usage 并串行切号。只分类官方通知子串 ——
          // 前置正文里的 403/ToS 不得熔断切号，也不进入错误日志。
          compatAudit.record('antigravity', 'protocol-mismatch', 'quota notice returned as assistant text', this.model);
          this.turnError = this.classifyTurnError(decision.notice);
          this.finishTurn('error');
          return;
        }
        if (decision.kind === 'terminal') {
          let detail = this.turnFailureLogMark ? readAntigravityFailureLog(this.turnFailureLogMark) : undefined;
          if (!detail && this.turnFailureLogMark) {
            // agy 的 errorreport 与 ACP 终态几乎同帧；给日志落盘一个短窗口后重读一次。
            await new Promise((resolve) => setTimeout(resolve, 30));
            detail = readAntigravityFailureLog(this.turnFailureLogMark);
          }
          // stderr 是 60 行环形缓冲，不能靠长度索引；只扫描最近行，且解析器只认白名单错误。
          detail ??= parseAntigravityFailureLog((this.process?.stderrTail ?? []).slice(-12).join('\n'));
          compatAudit.record('antigravity', 'protocol-mismatch', 'agent terminated notice', detail?.kind ?? 'unknown');
          this.turnError = antigravityFailureError(detail);
          this.finishTurn('error');
          return;
        }
        if (decision.kind === 'unknown') {
          emitAntigravityUnknownStopReason(decision.stopReason, this.kernel, this.dialectCensus);
          this.turnError = {
            message: L(
              `Antigravity 返回未知停止原因：${decision.stopReason}`,
              `Antigravity returned an unknown stop reason: ${decision.stopReason}`,
            ),
            code: 'antigravity-stop-unknown',
          };
          this.finishTurn('error');
          return;
        }
        this.turnError = { message: decision.message, code: decision.code };
        this.finishTurn('error');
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
        this.finishTurn('error');
        return;
      }
    }
  }

  private classifyTurnError(detail: string): AntigravityTurnError {
    return classifyAntigravityTurnError(detail, this.quota);
  }

  private cancelBackgroundWork(): void {
    this.subagents.interrupt();
    if (this.background.hasPending()) this.background.rollback();
    else this.background.quietReset();
    this.bgCommands.clear();
  }

  async cancel(): Promise<void> {
    await cancelAntigravityAdapter({
      turnActive: this.turnActive,
      selfResumed: this.selfResumed,
      backgroundPending: this.background.hasPending(),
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
    this.droppedModelExpected = undefined;
    this.model = requested;
    if (!this.models.includes(requested)) this.models.push(requested);
    if (legacyEffort) await this.applyEffort(legacyEffort);
    if (this.opts.systemPrompt?.trim() && this.initializeSystemPrompt) {
      const session = await this.resumeOrLoadExistingSession();
      this.core.setConfigOptions(session.configOptions ?? this.core.configOptions);
    }
    this.announceModels();
    this.announceThinking();
  }

  /** 思考档切换：**仅在当前会话真的暴露了该档位时**下发。
   *  模型不支持目标档位（或整个会话没有 thought_level 配置）时静默跳过 ——
   *  `prompt(..., effort)` / 旧 modelId 的档位后缀 / 启动参数都可能带来一个
   *  当前模型不支持的档位，把 setSessionConfigOption 的拒绝抛给用户会让整个
   *  回合（甚至 start）失败，而档位只是偏好。 */
  private async applyEffort(effort: string): Promise<void> {
    const option = this.core.findConfigOption('thought_level');
    const available = configValues(option);
    if (!option || !available.includes(effort)) {
      log.debug('engine.antigravity', 'thought_level unavailable; effort skipped', { effort, available, model: this.model });
      return;
    }
    try {
      const response = await this.connection().setSessionConfigOption({ sessionId: this.sessionId, configId: 'thought_level', value: effort });
      this.core.setConfigOptions(response.configOptions);
      this.announceThinking();
    } catch (error) {
      throw this.tagModelUnavailableError(error);
    }
  }

  async setMode(mode: PermissionMode): Promise<void> {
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
      if (required) throw new Error(L('当前 Antigravity 会话未提供权限模式配置', 'This Antigravity session does not provide a permission mode config'));
      this.announceModes();
      return;
    }
    const available = configValues(modeOption);
    const autoValue = available.includes('auto') ? 'auto' : 'accept-edits';
    const value = this.planActive ? 'plan' : this.permissionMode === 'default' ? 'default' : autoValue;
    const response = await this.connection().setSessionConfigOption({ sessionId: this.sessionId, configId: 'mode', value });
    this.core.setConfigOptions(response.configOptions);
    this.announceModes();
  }

  private emitRunningWhenAnswersSettled(): void {
    if (!this.turnActive || this.core.pendingPermissions.size > 0 || this.questions.pendingCount() > 0) return;
    // 只有真实结清全部待答审批/提问卡后才恢复看门狗：多问换题期、无效 requestId 或尚有并发卡时保持暂停。
    this.turnWatchdog.resume();
    this.kernel.setStatus('running');
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    const permission = this.core.pendingPermissions.get(requestId);
    if (permission) {
      this.core.pendingPermissions.delete(requestId);
      const selected = Array.isArray(optionId) ? optionId[0] : optionId;
      permission.resolve({
        outcome: selected !== undefined ? { outcome: 'selected', optionId: selected } : { outcome: 'cancelled' },
      });
      this.kernel.applyIntent({ kind: 'permission.resolved', requestId, ...(optionId !== undefined ? { optionId } : {}), ...(note !== undefined ? { note } : {}) });
      this.emitRunningWhenAnswersSettled();
      return;
    }
    const [elicitationId = ''] = requestId.split(':');
    const elicitation = this.questions.getFlow(elicitationId);
    if (!elicitation) return;
    // 迟到的旧题作答（回切后 UI 仍可能提交上一张卡）：不是当前题就幂等丢弃，
    // 绝不能让旧卡的答案落到当前题上（迁移前会把旧值算到当前字段）。
    if (requestId !== `${elicitation.id}:${elicitation.index}`) return;
    if (this.questions.isBack(optionId, note)) {
      if (elicitation.index > 0) {
        // 回上一题：当前题按「取消」结清但**不**上抛 resolved（事件形状与迁移前一致），
        // 上一题由 present 重开新代（旧答案不串到新代）。
        this.questions.handleBack(requestId, { emitResolved: false });
        elicitation.index -= 1;
        this.presentElicitationField(elicitation);
        return;
      }
      optionId = undefined;
      note = undefined;
    }
    const field = elicitation.form.fields[elicitation.index];
    if (!field) {
      this.questions.finishFlow(elicitationId, { settleOutcome: 'cancelled', emitResolved: true });
      elicitation.resolve({ action: 'cancel' });
      this.emitRunningWhenAnswersSettled();
      return;
    }
    if (optionId === undefined && note === undefined) {
      // 整单取消（用户关掉提问）：该题按取消结清后裸收卡（折叠层读作未答）。
      this.questions.finishFlow(elicitationId, { settleOutcome: 'cancelled', emitResolved: true });
      elicitation.resolve({ action: 'cancel' });
      this.emitRunningWhenAnswersSettled();
      return;
    }
    this.questions.recordAnswer(
      requestId,
      {
        selected: Array.isArray(optionId) ? optionId : optionId !== undefined ? [optionId] : [],
        ...(note !== undefined ? { custom: note } : {}),
      },
      'answered',
    );
    this.kernel.applyIntent({ kind: 'permission.resolved', requestId, ...(optionId !== undefined ? { optionId } : {}), ...(note !== undefined ? { note } : {}) });
    elicitation.index += 1;
    if (elicitation.index >= elicitation.form.fields.length) {
      elicitation.resolve({ action: 'accept', content: this.elicitationAnswers(elicitation) });
      this.questions.deleteFlow(elicitationId);
      this.emitRunningWhenAnswersSettled();
      return;
    }
    this.presentElicitationField(elicitation);
  }

  /** 整单回包：按表单字段顺序从控制器账推导（答案唯一真源，收卡不擦答案）。
   *  `skip` 显式跳过的字段沿用迁移前语义（选项值原样回喂）。 */
  private elicitationAnswers(pending: PendingElicitation): Record<string, ElicitationContentValue> {
    return elicitationAnswersOf(pending, (requestId, index) => this.questions.getQuestion(`${requestId}:${index}`)?.answer);
  }

  setContextWindow(size: number): void {
    if (this.core.setContextWindow(size)) {
      this.emitUsageUpdate();
    }
  }

  readSubagentTranscript(
    ref: { subagentId?: string; sessionFile?: string },
    fromByte?: number,
  ): Promise<WorkflowAgentTranscript> {
    return readAntigravityAdapterSubagentTranscript({
      ref,
      ...(fromByte !== undefined ? { fromByte } : {}),
      cwd: this.opts.cwd,
      acpArgs: this.acpArgsForSubagent(),
      env: this.opts.env,
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelPreparedPrompt();
    this.suppression.clearPromptPrepare();
    this.suppression.cancelReplaySettlements();
    this.suppression.suppressPostCancel(this.turnId);
    this.subagents.dispose();
    this.transcriptWatcher.stop();
    if (this.background.hasPending()) this.background.rollback();
    this.bgCommands.clear();
    const hadPending = this.core.pendingPermissions.size > 0 || this.questions.flowCount > 0;
    // 先按 dispose 取消全部在途提问/审批（按 cancelled 结清，而不是被 finishTurn 当成 turn-end/skipped）。
    this.cancelPendingRequests('dispose');
    // 再按取消结清在途回合（与 dsh/omp/kimi 的 dispose 同口径）：进程销毁后的
    // exit 回调会把残留回合判成 error，用户看到的却是「停止」——语义不一致。
    this.turnDriver.dispose({ emitIdle: false });
    // 释放即作废本代工具卡与提问流（本回合已在上一条收口；此后只可能是迟到帧兜底）。
    this.core.clearGenerationState();
    this.questions.clear();
    this.pipeline.dispose({ settleOpenTurn: false });
    this.turnWatchdog.disarm();
    // 若刚才结清了 ACP 挂起请求，让 SDK 的 cancel 回包异步写入微任务排干，避免立刻 stdin.end() 触发 WRITE_AFTER_END。
    if (hadPending) await new Promise<void>((resolve) => setImmediate(resolve));
    const process = this.process;
    this.process = undefined;
    if (process && this.nativeCloseSessions && this.sessionId && typeof process.connection.closeSession === 'function') {
      try {
        await withDeadline(
          process.connection.closeSession({ sessionId: this.sessionId }),
          1_000,
          () => new Error('Antigravity session/close timed out'),
        );
      } catch (error) {
        log.debug('engine.antigravity', 'session close skipped', {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    await process?.dispose();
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

  private peekSelfResumedTranscript(): SelfResumedTranscriptPeek {
    return this.transcriptWatcher.peekSpontaneousTurnTranscriptState((taskId) => this.bgCommands.byTask.has(taskId));
  }

  /** agy 在无 prompt 在途时自行推送内容（后台任务完成唤醒后的接续）：开一个合成回合承接，
   *  使文本/工具/审批像普通回合一样可见、可审批、可取消，而不是被丢弃或被「回合外审批」取消。 */
  private adoptSelfResumedTurn(reason: string): void {
    if (this.suppression.adoptionBlocked()) {
      this.suppression.noteSuppressedFrame(this.turnId, 'self-resume-guard', reason);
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

  private applyTurnSummaryUsage(summary: { contextUsed?: number; usage?: UsageInfo }): void {
    if (!this.turnUsageUpdateSeen && summary.contextUsed !== undefined) {
      this.core.contextUsed = summary.contextUsed;
    }
    if (summary.usage) {
      feedUsage(this.core.turnUsage, summary.usage, { model: this.model || undefined });
    }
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
      classifyTurnError: (notice) => this.classifyTurnError(notice),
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

  private finishTurn(stopReason: string, opts?: { emitIdle?: boolean; skipTranscriptSync?: boolean }): void {
    if (stopReason === 'cancelled') this.suppressPostCancel();
    if (!this.turnDriver.turnActive) {
      this.transcriptWatcher.finishProjectedTurn();
      return;
    }
    if (!opts?.skipTranscriptSync) {
      syncAntigravitySpontaneousTurnEnd({
        selfResumed: this.selfResumed,
        projectingTranscript: this.transcriptWatcher.isProjectingTurn,
        hasTurnResponse: Boolean(this.turnResponse),
        stopReason,
        syncTranscript: () =>
          this.transcriptWatcher.syncAfterAcpSpontaneousTurn((taskId) => this.bgCommands.byTask.has(taskId)),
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
    this.turnDriver.finishTurn(stopReason, opts);
    this.subagents.onTurnFinished(false);
    if (stopReason === 'error' || stopReason === 'cancelled') {
      this.resetFailureLogMark();
    }
  }

  getDialectCensus(): DialectCensusSnapshot {
    return this.dialectCensus.snapshot();
  }

  private onSessionUpdate(params: SessionNotification): void {
    if (this.disposed || (params.sessionId && params.sessionId !== this.sessionId)) return;
    const inbound = decodeAntigravityInboundUpdate(params, this.dialectCensus);
    this.kernel.applyDecodeResult(inbound.result);
    if (inbound.decoded.kind === 'invalid') return;
    this.turnWatchdog.feed();
    const kind = inbound.updateKind;
    const isMetaUpdate =
      kind === 'config_option_update' ||
      kind === 'available_commands_update' ||
      kind === 'current_mode_update' ||
      kind === 'usage_update' ||
      kind === 'session_info_update';
    const completion = readAntigravityCompletionForSuppression(inbound.textPreview);
    const existingToolUpdate = hasExistingAntigravityCardFrame({
      kind,
      toolCallId: inbound.toolCallId,
      seenToolCallIds: this.seenToolCallIds,
      completion,
      backgroundCommandsByTask: this.bgCommands.byTask,
      unlinkedBackgroundCommands: this.bgCommands.unlinked,
      hasChild: (childId) => this.subagents.hasChild(childId),
    });
    const suppressed = this.suppression.shouldSuppressUpdate({
      turnActive: this.turnActive,
      backgroundPending: this.background.hasPending(),
      idleUpdatesSuppressed: this.suppression.idleSuppressed,
      isMetaUpdate,
      existingToolUpdate,
    });
    if (suppressed) {
      this.suppression.noteSuppressedFrame(this.turnId, suppressed.reason, kind);
      return;
    }
    // 仅已知卡可原位结算；未知历史完成帧在抑制窗口不得再触发自起。
    if (completion) {
      this.onUserMessage(completion.text);
      return;
    }
    if (!this.turnActive && kind && SELF_RESUME_UPDATE_KINDS.has(kind)) {
      this.adoptSelfResumedTurn(kind);
    } else if (this.selfResumed && !this.turnResponse) {
      this.selfResumedMonitor.onAcpFrame(() => this.peekSelfResumedTranscript().watermark);
      this.armSelfResumedQuiet();
    }

    dispatchAntigravityDecodedUpdate(inbound.decoded, {
      onAgentText: (text) => {
        this.turnHasVisibleOutput = true;
        this.turnTextTail = (this.turnTextTail + text).slice(-2048);
        this.kernel.applyIntent({ kind: 'text.delta', turnId: this.turnId, text });
        const noticeDelay = computeSelfResumedStopNoticeDelay(
          this.selfResumed,
          Boolean(this.turnResponse),
          this.turnTextTail,
          this.quota,
          this.opts.selfResumedQuietMs ?? SELF_RESUMED_QUIET_MS,
        );
        if (noticeDelay !== undefined) this.armSelfResumedQuiet(noticeDelay);
      },
      onAgentThought: (text) => {
        this.turnHasVisibleOutput = true;
        this.kernel.applyIntent({ kind: 'thinking.delta', turnId: this.turnId, text });
      },
      onUserText: (text) => this.onUserMessage(text),
      onToolCall: (update, isUpdate) => this.upsertTool(update, isUpdate),
      onPlanEntries: (entries) => {
        if (entries.length > 0) this.turnHasVisibleOutput = true;
        this.kernel.applyIntent({ kind: 'plan.update', turnId: this.turnId, entries });
      },
      onCommands: (commands) => {
        this.kernel.applyIntent({ kind: 'commands.update', commands });
        this.markCommandsReady?.();
      },
      onCurrentMode: () => this.announceModes(),
      onConfigOptions: (raw) => {
        const previousModel = this.droppedModelExpected ?? this.model;
        this.core.setConfigOptions(Array.isArray(raw) ? (raw as SessionConfigOption[]) : []);
        const modelOption = this.core.findConfigOption('model');
        const thoughtOption = this.core.findConfigOption('thought_level');
        const available = configValues(modelOption);
        const rawCurrent = typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined;
        const resolved = resolveAntigravityModelId(
          rawCurrent,
          typeof thoughtOption?.currentValue === 'string' ? thoughtOption.currentValue : undefined,
          this.models,
          this.model,
        );
        if (previousModel && rawCurrent && available.length > 0 && resolved !== previousModel && !available.includes(previousModel)) {
          this.droppedModelExpected = previousModel;
          log.warn('engine.antigravity', 'config_option_update dropped active model', { from: previousModel, to: resolved });
        } else if (rawCurrent && resolved === previousModel) {
          this.droppedModelExpected = undefined;
        }
        this.model = resolved;
        if (!this.droppedModelExpected) {
          this.announceModels();
          this.announceThinking();
        }
        this.announceModes();
      },
      onUsage: (usage) => {
        if (this.turnActive && usage.used > 0) this.turnUsageUpdateSeen = true;
        this.core.applyUsageUpdate(usage);
        this.emitUsageUpdate();
      },
      onSessionInfo: (title) => this.kernel.applyIntent({ kind: 'session.meta', patch: { title } }),
    });
  }

  private onUserMessage(text: string): void {
    const waiting = parseAntigravityTaskWaitInput(text);
    if (waiting) {
      this.bgCommands.markWaiting(waiting);
      return;
    }
    const task = parseAntigravityTaskCompletion(text);
    if (task) {
      this.bgCommands.settle(task, true);
      return;
    }
    const message = parseAntigravitySubagentMessage(text);
    if (!message) return;
    this.settleSubagentCompletion(message, true);
  }

  private settleSubagentCompletion(message: AntigravitySubagentMessage, adoptOverAcp: boolean): void {
    if (!this.subagents.complete(message)) return;
    this.backgroundFailureLatched = false;
    log.info('engine.antigravity', 'subagent completion received', {
      childId: message.childId,
      turnActive: this.turnActive,
      via: adoptOverAcp ? 'acp' : 'transcript',
    });
    if (adoptOverAcp) this.continueBackgroundTurn('subagent');
  }

  private continueBackgroundTurn(reason: string): void {
    // 子代理/后台命令在父回合内回消息时，当前回合就是接续，不必另起一回合；
    // 父回合已结束时，才由 agy 的自起内容帧开启合成接续回合。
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
    const turnId = this.turnDriver.resolveTurnId(ownerTurnId);
    if (this.turnActive) this.turnToolCallIds.add(id);
    const rawInput = this.core.mergeToolArgs(id, update.rawInput);
    const incomingStatus = acpToolStatus(update.status);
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
    const planText = decoded.built.planText;
    if (!this.suppression.postCancel && planText !== undefined && this.core.capturePlanText(id, planText, isUpdate)) {
      this.turnHasVisibleOutput = true;
      this.kernel.applyIntent({ kind: 'plan.document', turnId, text: planText });
    }
    const status = decoded.toolFrame.status;
    const effectiveTitle = decoded.toolFrame.title ?? id;
    const effectiveKind = decoded.toolFrame.toolKind;
    this.turnWatchdog.feed();
    if (!isTerminal(status)) {
      this.turnWatchdog.holdTool(id);
      if (this.selfResumed) this.liveToolIds.add(id);
    } else {
      this.turnWatchdog.releaseTool(id);
      this.liveToolIds.delete(id);
      this.core.toolArgs.delete(id);
    }
    this.kernel.applyIntent(decoded.toolFrame);
    if (turnId === this.turnId && !this.seenToolCallIds.has(id)) this.turnHasVisibleOutput = true;
    this.seenToolCallIds.add(id);
    if (!this.suppression.postCancel) {
      this.subagents.dispatch(update, rawInput, status, effectiveTitle, mergedExtra?.receipt === false);
    }
    if (this.selfResumed) this.subagents.scheduleBinding();
    if (effectiveKind === 'execute' && mergedExtra?.background !== false) {
      this.bgCommands.track(update, status, effectiveTitle);
    }
    if (this.selfResumed && (status === 'in_progress' || status === 'pending') && this.subagents.isDetachedFromTurn(id)) {
      this.liveToolIds.delete(id);
    }
  }

  private buildAcpArgs(): string[] {
    const args = [...(this.opts.acpArgs ?? ['acp'])];
    for (const dir of this.opts.extraDirs ?? []) args.push('--add-dir', dir);
    if ((this.permissionMode === 'yolo' || this.opts.unattended === true) && !args.includes('--dangerously-skip-permissions')) {
      args.push('--dangerously-skip-permissions');
    }
    return args;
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

  private finishTranscriptTurn(summary: {
    contextUsed?: number;
    usage?: UsageInfo;
    tailText: string;
  }): void {
    this.needsTranscriptCursorSync = true;
    this.applyTurnSummaryUsage(summary);
    this.settleSpontaneousTurnStop(summary.tailText, {
      skipTranscriptSync: true,
      onNormalEnd: () => {
        this.bgCommands.promoteAtTurnEnd([]);
        this.subagents.onTurnFinished(true);
      },
    });
  }

  private resetFailureLogMark(): void {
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
    return this.backgroundFailureLatched ? undefined : polled.detail;
  }

  private finishTranscriptFailure(detail: AntigravityFailureDetail): void {
    if (this.disposed || !this.started) return;
    log.warn('engine.antigravity', 'executor failure detected via acp log during transcript turn', {
      turnId: this.turnId,
      turnActive: this.turnActive,
      kind: detail.kind,
      location: detail.location,
    });
    this.needsTranscriptCursorSync = true;
    if (!this.turnActive) {
      this.adoptTranscriptTurn();
      this.suppression.setIdleSuppressed(false);
    }
    this.backgroundFailureLatched = true;
    this.turnError = antigravityFailureError(detail);
    this.finishTurn('error', { skipTranscriptSync: true });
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
    this.pendingPermissionRespawn = false;
    this.needsTranscriptCursorSync = false;
    this.transcriptWatcher.clearConsumedUnseenSteps();
    this.respawning = true;
    const previousProcess = this.process;
    this.process = undefined;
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
      // 运行中卸载/挪走 CLI：权限重签不得 spawn 占位命令，给可读文案
      //（调用方 prepareSessionBeforePrompt / setMode 的 try 会把它落成回合错误）。
      if (spec.missing) throw new Error(antigravityCliMissingMessage(this.opts.cliPath));
      this.process = (this.opts.createProcess ?? createAntigravityAcpProcess)({
        command: spec.command,
        args: spec.args,
        cwd: this.opts.cwd,
        env: this.opts.env,
        ...(spec.shell ? { shell: true } : {}),
        handlers: {
          sessionUpdate: async (params) => this.onSessionUpdate(params),
          requestPermission: async (params) => this.onPermissionRequest(params),
          createElicitation: async (params) => this.onElicitation(params),
        },
        onExit: (info) => this.onProcessExit(info),
      });
      const channel = this.process.channel ?? sdkChannelFromConnection(this.connection());
      const initialize = await acpInitialize(channel, {
        clientInfo: { name: 'CyberSlots', version: '0.1.0' },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: true,
        },
        timeoutMs: 30_000,
        timeoutError: () => new Error('Antigravity ACP initialize timed out'),
        expectedProtocolVersion: 1,
        onProtocolMismatch: (actual) =>
          new Error(L(`不支持的 Antigravity ACP 协议版本：${String(actual)}`, `Unsupported Antigravity ACP protocol version: ${String(actual)}`)),
      });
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
    this.kernel.applyDecodeResult(
      classifyAntigravityAcpMethod('session/request_permission', params, this.dialectCensus),
    );
    const options = acpPermissionOptions(params.options);
    const requestId = str(params.toolCall.toolCallId) ?? `permission-${randomUUID()}`;
    const rawInput = agyRecord(params.toolCall.rawInput);
    const title = str(params.toolCall.title) ?? L('需要授权', 'Permission required');
    const body = str(rawInput?.CommandLine) ?? str(rawInput?.command) ?? str(rawInput?.description);
    const planText = this.core.planTextByTool.get(requestId);
    if (!this.turnActive) this.adoptSelfResumedTurn('permission');
    const decision = planAcpPermission({
      requestId,
      options,
      title,
      ...(body !== undefined ? { body } : {}),
      ...(planText !== undefined ? { planText } : {}),
      toolCallId: requestId,
      turnActive: this.turnActive,
      autoApprove: this.opts.unattended === true || this.permissionMode === 'yolo',
    });
    if (decision.action === 'cancel') {
      if (decision.reason === 'outside-turn') {
        compatAudit.record('antigravity', 'protocol-mismatch', 'permission request outside turn', title);
        return { outcome: { outcome: 'cancelled' } };
      }
      if (decision.reason === 'auto-no-allow') {
        compatAudit.record('antigravity', 'protocol-mismatch', 'permission request without allow option', title);
        return { outcome: { outcome: 'cancelled' } };
      }
      compatAudit.record('antigravity', 'protocol-mismatch', 'permission request without options', title);
      this.kernel.applyIntent({
        kind: 'system.notice',
        turnId: this.turnId,
        text: L(`Antigravity 审批请求没有可选项，已取消：${title}`, `Antigravity permission request had no options and was cancelled: ${title}`),
      });
      return { outcome: { outcome: 'cancelled' } };
    }
    if (decision.action === 'auto') {
      log.info('engine.antigravity', 'permission auto-approved', { title, option: decision.optionId, unattended: this.opts.unattended === true });
      return { outcome: { outcome: 'selected', optionId: decision.optionId } };
    }
    const response = new Promise<RequestPermissionResponse>((resolve) => {
      this.core.pendingPermissions.set(requestId, { requestId, resolve });
    });
    this.turnWatchdog.pause();
    this.turnHasVisibleOutput = true;
    this.kernel.applyIntent(
      decodeAntigravityPermissionRequestFrame({
        turnId: this.turnId,
        requestId: decision.requestId,
        title: decision.title,
        ...(decision.body === undefined ? {} : { body: decision.body }),
        ...(decision.planText === undefined ? {} : { planText: decision.planText }),
        toolCallId: decision.toolCallId ?? decision.requestId,
        options: decision.options,
      }),
    );
    this.kernel.setStatus('awaiting');
    return response;
  }

  private async onElicitation(params: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    this.kernel.applyDecodeResult(
      classifyAntigravityAcpMethod('elicitation/create', params, this.dialectCensus),
    );
    const form = parseElicitationForm(params);
    if (!form) {
      compatAudit.record('antigravity', 'protocol-mismatch', 'unsupported elicitation payload', params);
      return { action: 'cancel' };
    }
    // 无人值守必须先于自起回合拦截：否则会在取消前白开一个合成 turn 并留到静默超时。
    if (this.opts.unattended) return { action: 'cancel' };
    if (!this.turnActive) this.adoptSelfResumedTurn('elicitation');
    if (!this.turnActive) {
      compatAudit.record('antigravity', 'protocol-mismatch', 'unsupported elicitation payload', params);
      return { action: 'cancel' };
    }
    const id = `elicitation-${++this.elicitationCounter}`;
    let pending: PendingElicitation;
    const response = new Promise<CreateElicitationResponse>((resolve) => {
      pending = { id, form, index: 0, resolve };
    });
    this.questions.beginFlow(id, pending!);
    this.turnWatchdog.pause();
    this.presentElicitationField(pending!);
    return response;
  }

  private presentElicitationField(pending: PendingElicitation): void {
    // 载荷构造下沉为纯函数（`antigravityElicitation.buildElicitationStep`），
    // 这里只做三件有状态的事：越界取消整单、registry 入账、广播。
    const step = buildElicitationStep({
      flowId: pending.id,
      form: pending.form,
      index: pending.index,
      turnId: this.turnId,
    });
    if (step.kind === 'exhausted') {
      pending.resolve({ action: 'cancel' });
      this.questions.deleteFlow(pending.id);
      this.emitRunningWhenAnswersSettled();
      return;
    }
    // 开卡入控制器（唯一待答/作答真源）：回切到已结清的题会开新代并丢弃旧答案。
    this.questions.openStep(step.requestId, pending.id, pending, pending.index, {
      options: step.options,
      multi: step.multi,
      turnId: this.turnId,
      header: pending.form.title,
    });
    this.turnHasVisibleOutput = true;
    this.kernel.applyIntent(step.frame);
    this.kernel.setStatus('awaiting');
  }

  private cancelPendingRequests(reason: QuestionSettleReason = 'cancel'): void {
    this.core.cancelPermissions((requestId, pending) => {
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      this.kernel.applyIntent({ kind: 'permission.resolved', requestId });
    });
    for (const [id, pending] of [...this.questions.flowsIterable()]) {
      pending.resolve({ action: 'cancel' });
      this.kernel.applyIntent({ kind: 'permission.resolved', requestId: `${id}:${pending.index}` });
    }
    // 未答提问按出口语义显式结清（回合终态 → skipped，取消/dispose → cancelled），不留 pending。
    this.questions.settleOpen(reason, { clearFlows: true });
  }

  private onProcessExit(info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: readonly string[]; error?: Error }): void {
    if (this.disposed || this.respawning) return;
    this.transcriptWatcher.stop();
    this.subagents.interrupt();
    if (this.background.hasPending()) this.background.rollback();
    else this.background.quietReset();
    this.bgCommands.clear();
    const process = this.process;
    this.process = undefined;
    void process?.dispose();
    log.warn('engine.antigravity', 'ACP process exited', { code: info.code, signal: info.signal, stderrTail: info.stderrTail.slice(-8) });
    this.kernel.setStatus('closed', 'engine-exited');
    if (!this.turnActive) return;
    this.turnError = {
      message: info.error?.message
        ? L(`Antigravity ACP 进程异常退出：${info.error.message}`, `Antigravity ACP process exited: ${info.error.message}`)
        : L(`Antigravity ACP 进程意外退出（code=${String(info.code)}）`, `Antigravity ACP process exited unexpectedly (code=${String(info.code)})`),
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
      text: L(`Antigravity 回合超过 ${minutes} 分钟无进展，已请求中断`, `Antigravity turn made no progress for ${minutes} minutes — requesting cancellation`),
    });
    void this.connection().cancel({ sessionId: this.sessionId }).catch((error) => {
      compatAudit.record('antigravity', 'rejected-method', 'watchdog session/cancel failed', error instanceof Error ? error.message : String(error));
    });
  }

  private onWatchdogKill(): void {
    if (!this.turnActive) return;
    this.turnError = { message: L('Antigravity 回合看门狗超时，已终止进程', 'Antigravity turn watchdog timed out; process terminated'), code: 'antigravity-watchdog', transient: true };
    const process = this.process;
    this.process = undefined;
    void process?.dispose();
    this.finishTurn('error');
  }
}
