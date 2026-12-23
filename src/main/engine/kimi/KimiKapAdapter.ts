/**
 * KimiKapAdapter — drives one kimi session over the KAP surface
 * (kap-server: REST /api/v1 + WebSocket event stream) and translates
 * the ~48-kind KAP event vocabulary into engine-agnostic `EngineEvent`s.
 *
 * 与 KimiAdapter（ACP/stdio 窄面）互为备选：本通道原生具备 goal /
 * steer / fork / compact / 真实 usage（turn.step.completed）/ 独立
 * thinking.delta —— ACP 下靠模拟或缺失的能力这里全部走原生。
 * server 进程由 KapServerHost 单例共享（一 server 多会话）。
 *
 * 协议事实（kimi-code 源码逐项核实）：
 *  - REST 信封 { code, msg, data, request_id }，code 0 = 成功。
 *  - goal / plan / permission 的写路径是 POST /sessions/{id}/profile
 *    的 agent_config（prompts 路由只消费 model/thinking/permission）。
 *  - WS 鉴权走子协议 `kimi-code.bearer.<token>`；KAP 1.0 帧无顶层 seq/epoch。
 */

import WebSocket from 'ws';

import type { KimiWireSocket, KimiWireSocketFactory } from './wireSocket';

import type {
  CompatAuditKind,
  GoalControlAction,
  GoalInfo,
  PermissionMode,
  PermissionOptionView,
  ToolCallContent,
  KimiCatalogModel,
  UsageInfo,
} from '@shared/types';
import type {
  Compactable,
  DialectCensusAware,
  DocumentCapable,
  EngineAdapter,
  Forkable,
  Goalable,
  InFlightUsageSnapshot,
  SessionLifecycleFacet,
  Steerable,
  BlockedRetryAbortable,
  SteerBoundaryNotifying,
  SubagentInspectable,
  Swarmable,
  TelemetryReadable,
  Towerable,
} from '../EngineAdapter';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { isBlockingInteraction } from '@shared/interactionPolicy';
import { AskFreeTextUnsupportedError } from '../askFreeTextError';
import type { BackgroundLedger } from '../backgroundLedger';
import type { ToolCardController } from '../lifecycle/toolCardController';
import {
  EngineSessionPipeline,
  TurnLifecycleKernel,
  TurnSettlementController,
  type DialectCensusSnapshot,
  type EmittedEventSink,
  type ResolvedProtocolProfile,
} from '../ir';
import { DEFAULT_KIMI_FALLBACK_PROFILE } from '../plugins/kimi.plugin';
import { kapRecord } from './dialect/wireParse';

export { DEFAULT_KIMI_FALLBACK_PROFILE } from '../plugins/kimi.plugin';

import { QuestionFlowController, questionAnswerInputFrom, questionResolvedEventFromState, type QuestionState } from '../lifecycle/questionFlowController';
import { L } from '../../i18n';
import { readOnlyToolCategory } from '../readOnlyPolicy';
import { applyKimiStartupModes, assertKimiReadOnlyModeMutable, attestKimiReadOnly, enforceKimiReadOnlyProfile, failKimiReadOnlySettlement, handleKimiReadOnlyModeEcho, kimiInitialMode, kimiInitialPlan, kimiOpenAgentConfig, kimiReadOnlyApprovalDecision, mergeKimiLockedRevision, relockKimiReadOnlyProfile, reportedModesFromKapFeed, scheduleKimiRelock, settleKimiReadOnlyApproval } from './kimiReadOnly';
import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import type { KapServerHost, KapServerInfo } from './KapServerHost';
import { displayBody, planReviewChoices, recommendedPlanLabel, recommendedPlanOptionId } from './kapApprovalDisplay';
import { KapAttachmentAssembler, type FileMeta } from './kapAttachments';
import {
  KapSteerCancelState,
  abortKapPendingSteersOnCancel,
  abortKapSteerPromptBestEffort,
} from './kapSteerCancel';
import { KapSteerAttemptTracker, submitKapSteer } from './kapSteerSubmit';
import {
  describeSessionLockError,
  errorMessage,

  isKapApiError,
  KapApiError,
  kapErrorFromEnvelope,
  KapSubscriptionCoordinator,
  KapTranscriptCatchup,
  classifyError,
  mapModeToKap,
  mapStopReason,
  type KapAuditSummary,
  type KapContextUpdateInput,
  type KapInteractionTerminalSource,
  type KapLeafLogger,
  type KapPendingTaskFrame,
} from './kapCommon';
import { KapInteractionIngress } from './kapInteractionIngress';
import {
  buildQuestionAnswer,
  buildQuestionBody,
  type KapQuestionAnswer,
} from './kapInteractionWire';
import { decideModeSync } from './kapCommon';
import { mapTaskTerminal } from './kapSubagentPolicy';
import { displaySummary, displayViewCore, type KapToolView } from './kapToolView';
import { TERMINAL_TASK_STATES } from './kapTranscriptHelpers';
import { engineTurnOrdinal, KapTranscriptIngress } from './kapTranscriptIngress';
import { abortKapBlockedRetryTurn } from './kapTranscriptIngressTasks';
import { KapTranscriptStore } from './kapTranscriptStore';
import type { KapServerMeta, KapWireProfile } from './kapWireProtocol';
import {
  KapInteractionLifecycle,
  KapInteractionResponder,
  type KapAnswerEcho,
  type KapQuestionStepsLike,
  type KapStringMapLike,
} from './kapInteractionResponder';
import { decideTranscriptTurnBinding } from './kapTurnBinding';
import { assertKimiResumeAllowed, retainTowerInstanceForEngineSession } from './towerBackground';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { KAP_MAIN_AGENT_ID, KapSubagentEvents } from './kapSubagentEvents';
import { KapEventStream, type ActivePrompt, type KapBackgroundTurn } from './kapEventStream';
import { KapWsClient } from './kapWsClient';

type Json = Record<string, unknown>;

const OCCUPIED_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

export {
  KapApiError,
  kapErrorFromEnvelope,
  isKapApiError,
  KAP_SESSION_OCCUPIED,
  KAP_SESSION_STALE,
  type KapLockHolder,
} from './kapCommon';

/** 一次 question 下发的全量子问题 + 已收集答案（按子问题 id 记账）。 */
interface QuestionFlow {
  qid: string;
  items: Json[];
  answers: Record<string, KapQuestionAnswer>;
  /** interaction 帧的 agent_id（协议必填；缺省按 main）。 */
  agentId: string;
  toolCallId?: string;
  turnId?: number;
}

/** `QuestionFlowController` ↔ `KapInteractionLifecycle` 的薄适配壳。 */
function kapQuestionHost(questions: QuestionFlowController<QuestionFlow>): {
  questionFlows: KapStringMapLike;
  questionSteps: KapQuestionStepsLike;
} {
  return {
    questionFlows: {
      delete: (id) => questions.deleteFlow(id),
      clear: () => {
        for (const qid of [...questions.flowKeys()]) questions.deleteFlow(qid);
      },
      get size(): number {
        return questions.flowCount;
      },
      keys: () => questions.flowKeys(),
    },
    questionSteps: {
      delete: (id) => questions.settle(id, 'cancelled') !== undefined,
      clear: () => {
        questions.settleOpen('cancel', { clearFlows: false });
      },
      get size(): number {
        return questions.pendingCount();
      },
      keys: () => questions.pendingIds().values(),
    },
  };
}

export type KapServerHostLike = Pick<
  KapServerHost,
  'ensure' | 'fetchServerMeta' | 'fetchModelCatalog' | 'stop'
> & Partial<Pick<KapServerHost, 'catalogEntries'>>;

export interface KimiKapAdapterOptions {
  host: KapServerHostLike;
  cwd: string;
  modelId?: string;
  permissionMode?: PermissionMode;
  /** 计划模式独立开关（与 permissionMode 正交；SessionManager 由 SessionMeta.planMode 注入）。 */
  planMode?: boolean;
  resumeSessionId?: string;
  towerRetainFromSessionId?: string;
  quietResumeFallback?: boolean;
  /** 无人值守（赛马角色会话）：自动批准权限/计划请求，防无人应答死锁
   * （对齐 ClaudeAdapter unattended；只读约束由 READONLY_GUARD 提示词承载）。 */
  unattended?: boolean;
  /** 只读 sidechat：锁定独立会话 profile（manual + plan_mode:false）与审批秒拒。 */
  readOnly?: boolean;
  /** 回合活性看门狗（分钟）：连续无 WS 事件判僵死并中止；0 = 关，缺省 = 默认 30。 */
  turnTimeoutMin?: number;
  /** REST 传输接缝（默认全局 fetch）：运行期 wire 采集/测试注入用，语义与 fetch 同。 */
  fetchImpl?: typeof fetch;
  createWebSocket?: KimiWireSocketFactory;
  protocolProfile?: ResolvedProtocolProfile;
}


export class KimiKapAdapter
  implements
    EngineAdapter,
    BlockedRetryAbortable,
    Forkable,
    SessionLifecycleFacet,
    Compactable,
    Steerable,
    SteerBoundaryNotifying,
    DocumentCapable,
    Goalable,
    SubagentInspectable,
    Swarmable,
    Towerable,
    TelemetryReadable,
    DialectCensusAware
{
  readonly steerConfirmable = true;
  readonly steerTurnTopology = 'hybrid' as const;
  readonly steerHandoffTimeoutMs = 4_000;
  readonly supportsLiveGoalEdit = true;

  /** KAP 协议层：非图片附件统一走 POST /files 上传 + {type:'file'} 原生
   *  附件块，PDF/Word/Excel 由服务端/模型决定如何消费，客户端不再重复抽文本。 */
  readonly nativeDocumentExtensions: ReadonlySet<string> = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx']);
  private readonly fetchImpl: typeof fetch;
  private readonly transcriptIngress: KapTranscriptIngress;
  private readonly interactionIngress: KapInteractionIngress;
  private readonly subscriptions: KapSubscriptionCoordinator;
  private readonly transcriptCatchup: KapTranscriptCatchup;
  private readonly attachments: KapAttachmentAssembler;
  private readonly subagentEvents: KapSubagentEvents;
  private readonly eventStream: KapEventStream;
  private readonly wsClient: KapWsClient;
  private steerBoundaryListener: (() => void) | undefined;
  private readonly userSteerPromptIds = new Set<string>();
  private readonly steerCancelState = new KapSteerCancelState();
  private readonly steerAttempts = new KapSteerAttemptTracker();
  private putSteerUnsupported = false;
  private sessionId = '';
  private readonly turnSettlement: TurnSettlementController;
  private disposed = false;

  private get turnId(): number {
    return this.turnSettlement.turnId;
  }

  private set turnId(n: number) {
    this.turnSettlement.syncNextTurnId(n);
  }
  private readonly readOnly: boolean;
  /** 首次 attestation 成功后启用漂移判死（未成功前滞后回声不得误判漂移）。 */
  private readOnlyProfileApplied = false;
  private readOnlyProfileVerified = false;
  private readOnlyVerifiedGeneration = -1;
  private readOnlyLockedRevision: number | undefined;
  private readOnlyDriftSeen = false;
  private readOnlyRelockPromise: Promise<boolean> | undefined;
  private readonly readOnlyAutoSettling = new Set<string>();
  private readOnlySettlementFailed = false;
  private mode: PermissionMode;
  private plan: boolean;
  /** desired* 是客户端目标，mode/plan 是引擎回声。权限强制档与尚未生效的
   *  plan 需重断言；planActiveAck 后的 false 是评审通过/他端退出等权威事实。 */
  private desiredMode: PermissionMode;
  private desiredPlan: boolean;
  private planActiveAck = false;
  private lastReassertAt = 0;
  /** reassertMode 失败的 system.notice 节流（60s）—— 防每个 status 回声都刷一条。 */
  private lastModeNoticeAt = 0;

  private active: ActivePrompt | undefined;
  /** 活性看门狗：回合内连续 N 分钟零会话 WS 事件判僵死（abort 唤回→重启共享 server）。 */
  private readonly turnWatchdog: TurnWatchdog;
  /** 停止点落在 prompt id 未返回的空窗：记账，id 一到立即补发 prompt 级 abort。 */
  private get cancelRequested(): boolean {
    return this.turnSettlement.isCancelRequested();
  }

  private set cancelRequested(v: boolean) {
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: v ? 'cancel-requested' : 'cancel-cleared',
    });
  }
  /** 最近一次观测到的主 agent 引擎回合 id（回合内活动帧携带）。skill 回合
   *  没有 prompt id 可对齐，turn.started 又可能整帧丢失 —— 这个「确实活动过」
   *  的锚点是 turn.ended 失配兜底的唯一证据（见该处注释）。 */
  private lastMainEngineTurnId: number | undefined;
  /** 最近一次 goal.updated 的状态 — bgTurn 收尾判「引擎是否还会自起下一轮」用。 */
  private lastGoalStatus: string | undefined;
  /** 最近一次已知 Goal 快照 — 只由 WS `goal` 帧更新（KAP 1.0 无 REST 快照）。 */
  private lastGoal: GoalInfo | null = null;
  /** 引擎自发回合（goal continuation / 压缩 / cron）— 不经 prompt() 发起。 */
  private readonly bgTurns = new Map<number, KapBackgroundTurn>();
  private get bgTurn(): KapBackgroundTurn | undefined {
    return [...this.bgTurns.values()].at(-1);
  }
  private set bgTurn(turn: KapBackgroundTurn | undefined) {
    this.bgTurns.clear();
    if (turn) this.bgTurns.set(turn.localTurn, { ...turn });
  }
  /** 手动 compact 的合成回合（compaction.* 事件无 turn 边界）。 */
  private compactTurn: number | undefined;
  private curModel = '';
  private modelCatalog: string[] = [];
  /** `/models` 的权威元数据（展示名/档位/窗口），与 `modelCatalog` 同帧下发。 */
  private catalogEntries: KimiCatalogModel[] = [];
  /** 会话可用 skill 名（斜杠命令拦截用；/name 命中则走 :activate）。 */
  private skillNames = new Set<string>();
  private curSwarm = false;
  private curTower = false;
  private readonly pendingApprovals = new Set<string>();
  /** plan_review 的本地 optionId → 引擎原始 label（selected_label 回传用）。 */
  private readonly planOptionLabels = new Map<string, Map<string, string>>();
  /** 工具 failed/interrupted 触发的权威对账去重键（`gen:interactionId`，有界）。 */
  private readonly reconcileTriggered = new Set<string>();
  /** 失败工具先于 pending 到达：本地无卡时暂存，待卡到达后再补触发（有界）。 */
  private readonly reconcileNeeded = new Set<string>();
  /** 已派发但尚未成功完成的对账去重键（失败/超时后释放，允许下次重试，有界）。 */
  private readonly reconcilePending = new Set<string>();
  /** 交互卡所属 agent（出卡时记录；对账查询域闭合用，有界）。 */
  readonly interactionAgentIds = new Map<string, string>();
  private static nextKernelSeq = 0;

  private readonly opts: KimiKapAdapterOptions;
  /** 统一会话管线 + 生命周期内核（CanonicalFrame 校验 + 状态收敛 + 工具卡控制器 + EngineEvent 投影）。 */
  private readonly pipeline: EngineSessionPipeline;
  private readonly kernel: TurnLifecycleKernel;
  /** 工具卡状态控制器（由 `TurnLifecycleKernel` 持有）。 */
  private readonly toolCards: ToolCardController;
  /** 待答问题流与子问题卡控制器（`QuestionFlowController` → pipeline 注入的 K6 单账）。 */
  private readonly questions: QuestionFlowController<QuestionFlow>;
  /** 已成功 POST 确认作答的 interaction id（answered 来源保护）。 */
  private readonly answeredInteractions = new Set<string>();
  /** 交互卡本地生命周期（收卡/终态清卡/30min 对账）。 */
  private readonly interactionLifecycle: KapInteractionLifecycle;
  /** interaction 应答编排（post/notice/audit/resolve 回调注入；同名 private shim 在下方）。 */
  private readonly interactionResponder: KapInteractionResponder;

  // Private test-bridge accessors (preserved for colocated adapter unit tests)
  private get bg(): BackgroundLedger { return this.subagentEvents.bg; }
  private get towerMembers(): Map<string, boolean> { return this.subagentEvents.towerMembers; }
  private get towerBackground() { return this.subagentEvents.towerBackground; }
  private get towerToolNames(): Map<string, string> { return this.subagentEvents.towerToolNames; }
  private get agentToolCalls(): Set<string> { return this.subagentEvents.agentToolCalls; }
  private get pendingTaskFrames(): Map<string, KapPendingTaskFrame> { return this.subagentEvents.pendingTaskFrames; }
  private get bgReceiptToolCalls(): Set<string> { return this.subagentEvents.bgReceiptToolCalls; }
  private get mainAgentId(): string | undefined { return this.eventStream.mainAgentId; }
  private set mainAgentId(v: string | undefined) { this.eventStream.mainAgentId = v; }
  private get server(): KapServerInfo | undefined { return this.wsClient.server; }
  private set server(v: KapServerInfo | undefined) { this.wsClient.server = v; }
  private get ws(): KimiWireSocket | undefined { return this.wsClient.ws; }
  private set ws(v: KimiWireSocket | undefined) { this.wsClient.ws = v; }
  private get wire(): KapWireProfile | undefined { return this.wsClient.wire; }
  private set wire(v: KapWireProfile | undefined) { this.wsClient.wire = v; }
  private get wireGen(): number { return this.wsClient.wireGen; }
  private set wireGen(v: number) { this.wsClient.wireGen = v; }
  private get lastMeta(): KapServerMeta | undefined { return this.wsClient.lastMeta; }
  private set lastMeta(v: KapServerMeta | undefined) { this.wsClient.lastMeta = v; }
  private get attachedAt(): number { return this.wsClient.attachedAt; }
  private set attachedAt(v: number) { this.wsClient.attachedAt = v; }
  private get subscribeRetries(): number { return this.wsClient.subscribeRetries; }
  private set subscribeRetries(v: number) { this.wsClient.subscribeRetries = v; }
  private get terminatedByEngine(): boolean { return this.wsClient.terminatedByEngine; }
  private set terminatedByEngine(v: boolean) { this.wsClient.terminatedByEngine = v; }

  constructor(opts: KimiKapAdapterOptions, emit: EmittedEventSink) {
    this.opts = opts;
    this.pipeline = new EngineSessionPipeline({
      engine: 'kimi',
      sessionId: opts.resumeSessionId ?? `kimi:${opts.cwd}#${++KimiKapAdapter.nextKernelSeq}`,
      emit,
      profile: opts.protocolProfile ?? DEFAULT_KIMI_FALLBACK_PROFILE,
      toolCardOptions: {
        getCwd: () => this.opts.cwd,
        cleanTitle: 'always',
      },
    });
    this.kernel = this.pipeline.turnKernel;
    this.toolCards = this.kernel.toolCards;
    this.turnSettlement = this.pipeline.settlement;
    this.questions = new QuestionFlowController<QuestionFlow>({
      // K6 单一权威账：直接复用 pipeline 的提问内核，绝不再 private new 第二个。
      questionKernel: this.pipeline.question,
      emit: (event) => {
        if (event.type !== 'permission.resolved') return;
        this.kernel.applyIntent({
          kind: 'permission.resolved',
          requestId: event.requestId,
          ...(event.optionId !== undefined ? { optionId: event.optionId } : {}),
          ...(event.note !== undefined ? { note: event.note } : {}),
        });
      },
    });
    this.interactionLifecycle = new KapInteractionLifecycle({
      pendingApprovals: this.pendingApprovals,
      planOptionLabels: this.planOptionLabels,
      ...kapQuestionHost(this.questions),
      hasBlockingQuestion: () => this.hasBlockingQuestion(),
      emitFrame: (frame) => this.kernel.applyIntent(frame),
      markResolved: (id, source) => this.interactionIngress.markResolved(id, source),
      audit: (kind, summary) => this.audit(kind, summary),
      resumeWatchdog: () => this.turnWatchdog.resume(),
      busy: () => !!(this.active || this.bgTurn),
      agentIds: () => ['main', ...this.subagentEvents.subagents.keys()],
      sessionId: () => this.sessionId,
      generation: () => this.wireGen,
      isDisposed: () => this.disposed,
      interactionAgentId: (id) => this.interactionAgentIds.get(id),
      api: (method, path) => this.api<Json>(method, path),
    });
    this.interactionResponder = new KapInteractionResponder({
      session: () => ({ sessionId: this.sessionId }),
      post: (path, body) => this.api('POST', path, body),
      notice: (text) => this.kernel.applyIntent({ kind: 'system.notice', turnId: -1, text }),
      audit: (kind, summary) => this.audit(kind, summary),
      resolve: (id, answer, source) => this.resolveInteraction(id, answer, source),
    });
    this.readOnly = opts.readOnly === true;
    this.mode = kimiInitialMode(this.readOnly, opts.permissionMode);
    this.desiredMode = this.mode;
    this.plan = kimiInitialPlan(this.readOnly, opts.planMode);
    this.desiredPlan = this.plan;
    // 传输接缝默认取全局实现（生产零改动）；采集/测试需要时才注入。
    // 延迟解析全局 fetch：测试/宿主可能在构造之后才替换 globalThis.fetch（stub 顺序无关）。
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input as Parameters<typeof fetch>[0], init));
    const openWebSocket: KimiWireSocketFactory =
      opts.createWebSocket ?? ((url: string, protocols: string[]) => new WebSocket(url, protocols));
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN,
      (min) => this.onTurnWatchdogFire(min),
      () => this.onTurnWatchdogKill(),
    );
    const leafLog: KapLeafLogger = {
      debug: (msg, data) => log.debug('engine.kimi', msg, data as Record<string, unknown> | undefined),
      info: (msg, data) => log.info('engine.kimi', msg, data as Record<string, unknown> | undefined),
      warn: (msg, data) => log.warn('engine.kimi', msg, data as Record<string, unknown> | undefined),
    };
    const audit = (kind: string, summary: KapAuditSummary): void => this.audit(kind, summary);
    const notice = (text: string): void => this.kernel.applyIntent({ kind: 'system.notice', turnId: -1, text });
    this.attachments = new KapAttachmentAssembler({
      server: () => this.requireServer(),
      log: leafLog,
      audit,
      l: L,
    });
    this.interactionIngress = new KapInteractionIngress({
      sessionId: () => this.sessionId,
      generation: () => this.wireGen,
      log: leafLog,
      audit,
      notice,
      requestReplay: () => this.wsClient.requestPendingInteractions(),
      surfaceApproval: (item) => this.surfaceApproval({ ...item }),
      adoptQuestion: (item) => this.adoptQuestion({ ...item }),
      resolveInteraction: (id, source) => this.resolveInteraction(id, undefined, source),
      reconcile: () => this.reconcileInteractions(),
      onExpired: (ids) => {
        this.audit('interaction-expired', { count: ids.length });
        notice(L('引擎声明的审批时限已过，仍在等待结算', 'The engine-declared approval deadline has passed; still awaiting resolution'));
        if (this.interactionIngress.hangingRequestIds().length === 0) this.turnWatchdog.resume();
      },
      onReset: () => this.cancelAllInteractions(),
      isKnownInteraction: (id) => this.interactionLifecycle.knows(id),
    });
    this.transcriptIngress = new KapTranscriptIngress({
      emit: (type, payload) => this.onEvent(type, payload),
      notice,
      audit,
      sessionId: () => this.sessionId,
      noteDetachedQuestion: (toolCallId, interactionId) => this.noteDetachedQuestion(toolCallId, interactionId),
      requestInteractionReconcile: (interactionId) => this.requestInteractionReconcile(interactionId),
      log: leafLog,
      bindTranscriptTurn: (agentId, wireTurnId, promptId, turnOrdinal) =>
        this.bindTranscriptTurn(agentId, wireTurnId, promptId, turnOrdinal),
      consumeSteerPrompt: (agentId, localTurn, promptIds, placement) =>
        this.consumeSteerPrompt(agentId, localTurn, promptIds, placement),
      attachedAt: () => this.attachedAt,
      requestResync: (agentId, reason) => {
        void this.transcriptCatchup.run(agentId, reason);
      },
      store: new KapTranscriptStore(),
      policy: { mapTaskTerminal },
      onChildAgentDiscovered: (agentId) => this.subscriptions.subscribeAgent(agentId),
      isForegroundTurn: (localTurn) => this.active?.localTurn === localTurn,
      l: L,
      ...(this.pipeline.profile.retry ? { retryProfile: this.pipeline.profile.retry } : {}),
    });
    this.transcriptCatchup = new KapTranscriptCatchup({
      sessionId: () => this.sessionId,
      api: (method, path) => this.api<Json>(method, path),
      applyTurnsPage: (agentId, turns, hasMore) =>
        this.transcriptIngress.applyTurnsPage(agentId, turns, hasMore),
      audit,
      notice,
    });
    this.subscriptions = new KapSubscriptionCoordinator({
      wire: () => this.wire,
      sessionId: () => this.sessionId,
      accepted: () => {
        this.subscribeRetries = 0;
        this.transcriptIngress.onSubscribed();
        this.interactionIngress.onSubscribed();
      },
      recoverCold: () => void this.recoverColdSubscription(),
      engineError: (message) => this.kernel.applyIntent({ kind: 'error', source: 'engine', message }),
      audit: (kind, summary) => this.audit(kind, summary),
      hasObservedTurns: () => this.transcriptIngress.knownAgents().length > 0,
    });
    this.subagentEvents = new KapSubagentEvents({
      emitFrame: (frame) => this.kernel.applyIntent(frame),
      displayView: (display) => displayView(display),
      getCwd: () => this.opts.cwd,
      getSessionId: () => this.sessionId,
      getTurnId: () => this.turnId,
      getCurrentTurn: () => this.eventStream.currentTurn(),
      getWireGen: () => this.wireGen,
      isDisposed: () => this.disposed,
      isTerminated: () => this.terminatedByEngine,
      feedWatchdog: () => this.turnWatchdog.feed(),
      audit,
      api: (method, path, body) => this.api<Json>(method, path, body),
      markSubagentHistoryReady: (agentId) => this.transcriptIngress.markSubagentHistory(agentId, 'ready'),
      applyTaskFrame: (task, meta) => this.transcriptIngress.applyTaskFrame(task, meta),
      applyTaskList: (ownerAgentId, entries, rejected) =>
        this.transcriptIngress.applyTaskList(ownerAgentId, entries, rejected),
      addSubagentStepUsage: (u, opts, turnId) => this.eventStream.addSubagentStepUsage(u, opts, turnId),
      backgroundProfile: this.pipeline.profile.background,
      subagentCardProfile: this.pipeline.profile.subagentCard,
    });
    this.eventStream = new KapEventStream(
      {
        applyDecodeResult: (result) => this.applyDecodeResult(result),
        settleQuestionsOnTurnEnd: (opts) => {
          const res = this.pipeline.settleQuestionsOnTurnEnd(opts);
          this.reconcileSettledQuestions(res.settled);
        },
        emitModels: (current) => this.emitModels(current),
        syncModeFromEngine: (reported) => this.syncModeFromEngine(reported),
        requestPendingInteractions: () => this.wsClient.requestPendingInteractions(),
        displayView: (display) => displayView(display),
        getCatalogEntries: () => this.catalogEntries,
        getConfiguredModelId: () => this.opts.modelId,
        getCurModel: () => this.curModel,
        setCurModel: (model) => {
          this.curModel = model;
        },
        getCurSwarm: () => this.curSwarm,
        setCurSwarm: (active) => {
          this.curSwarm = active;
        },
        getCurTower: () => this.curTower,
        setCurTower: (active) => {
          this.curTower = active;
        },
        getTurnId: () => this.turnId,
        incrementTurnId: () => {
          const next = this.turnSettlement.turnId + 1;
          this.turnSettlement.syncNextTurnId(next);
          return next;
        },
        setTurnIdIfGreater: (n) => {
          if (Number.isFinite(n)) this.turnSettlement.syncNextTurnId(n);
        },
        getActive: () => this.active,
        clearActive: (active) => {
          if (this.active === active) this.active = undefined;
        },
        cancelPendingSteersOnTurnEnd: (localTurn, stopReason) =>
          this.cancelPendingSteersOnTurnEnd(localTurn, stopReason),
        getBgTurns: () => [...this.bgTurns.values()],
        setBgTurn: (turn) => {
          this.bgTurns.set(turn.localTurn, { ...turn });
        },
        clearBgTurn: (localTurn) => {
          this.bgTurns.delete(localTurn);
        },
        getCompactTurn: () => this.compactTurn,
        setCompactTurn: (turn) => {
          this.compactTurn = turn;
        },
        getLastMainEngineTurnId: () => this.lastMainEngineTurnId,
        setLastMainEngineTurnId: (id) => {
          this.lastMainEngineTurnId = id;
        },
        getLastGoalStatus: () => this.lastGoalStatus,
        setLastGoalStatus: (status) => {
          this.lastGoalStatus = status;
        },
        setLastGoal: (goal) => {
          this.lastGoal = goal;
        },
        isTerminated: () => this.terminatedByEngine,
        emitIdleIfSessionQuiescent: () => this.emitIdleIfSessionQuiescent(),
        holdTool: (id) => this.turnWatchdog.holdTool(id),
        releaseTool: (id) => this.turnWatchdog.releaseTool(id),
        refreshStatus: () => void this.refreshStatus().catch(() => undefined),
        notifySteerBoundary: () => this.steerBoundaryListener?.(),
      },
      this.subagentEvents,
      this.kernel,
      undefined,
      this.turnSettlement,
      this.pipeline.profile.usage,
      this.pipeline.profile.compaction,
    );
    this.wsClient = new KapWsClient(
      {
        emitFrame: (frame) => this.kernel.applyIntent(frame),
        audit,
        getServerHost: () => this.opts.host,
        getSessionId: () => this.sessionId,
        isDisposed: () => this.disposed,
        api: (method, path, body) => this.api<Json>(method, path, body),
        feedWatchdog: () => this.turnWatchdog.feed(),
        onControlResponse: (msg) => this.subscriptions.onResponse(msg),
        resetSubscriptions: () => this.subscriptions.reset(),
        sendSubscriptions: (ws) => this.subscriptions.send(ws),
        onInteractionFrame: (msg) => this.interactionIngress.onFrame(msg),
        onConversationFrame: (msg) => this.transcriptIngress.onConversationFrame(msg),
        onAgentFeedFrame: (msg) => this.transcriptIngress.onAgentFeedFrame(msg),
        onTaskFrame: (msg) => this.subagentEvents.onTaskFrame(msg),
        onTaskListFrame: (msg) => this.subagentEvents.onTaskListFrame(msg),
        onWorkChanged: (p) => this.onEvent('event.session.work_changed', p),
        onContextFrame: (frame) => this.syncUsageContext({ source: 'context-frame', frame }),
        onSessionTerminated: (archived) => this.onSessionTerminatedByEngine(archived),
        onGenerationChanged: () => {
          this.cancelAllPendingSteers();
          this.transcriptIngress.resetAll();
          if (this.readOnly) {
            this.readOnlyProfileVerified = false;
            this.readOnlyVerifiedGeneration = -1;
            this.readOnlyLockedRevision = undefined;
            this.readOnlyProfileApplied = false;
            this.readOnlyDriftSeen = false;
            this.scheduleReadOnlyRelock();
          }
          this.interactionIngress.resetAll();
          this.questions.clear();
          this.reconcileTriggered.clear();
          this.reconcileNeeded.clear();
          this.reconcilePending.clear();
          this.interactionAgentIds.clear();
          this.answeredInteractions.clear();
          this.subagentEvents.drainLedgerForGeneration();
          this.subagentEvents.cancelOpenSubagentCards();
          this.subagentEvents.pendingTaskFrames.clear();
          this.subagentEvents.agentCallNames.clear();
          this.pipeline.advanceEpoch();
        },
        onWsClosed: () => {
          this.subagentEvents.bg.suspendPendingTtl();
        },
        refreshCatalog: (force) => this.refreshCatalog(force),
        refreshSkills: () => this.refreshSkills(),
        refreshStatus: () => this.refreshStatus(),
        reconcileActivePrompt: () => this.reconcileActivePrompt(),
        getCurModel: () => this.curModel,
        getCatalogEntries: () => this.catalogEntries,
        emitModels: (current) => this.emitModels(current),
      },
      openWebSocket,
      this.transcriptIngress,
      this.eventStream.dialectCensus,
    );
    // 周期 tick：750ms 延迟配对 / 2s lost task / reset 2s 差分收尾都靠它（B-1/B7）。
    this.startTranscriptTick();
  }

  // ------------------------------------------------------------ lifecycle

  async start(): Promise<{ engineSessionId: string }> {
    // 新建/恢复一代：清掉上一代引擎侧归档留下的终态闩锁（restoreSession 也会清）。
    this.terminatedByEngine = false;
    this.readOnlyProfileApplied = false;
    this.readOnlyProfileVerified = false;
    this.readOnlyVerifiedGeneration = -1;
    this.readOnlyLockedRevision = undefined;
    this.readOnlyDriftSeen = false;
    this.readOnlySettlementFailed = false;
    this.readOnlyAutoSettling.clear();
    this.readOnlyRelockPromise = undefined;
    // 新一代引擎的 toolCallId 空间与旧代无关：工具卡状态机随 spawn 作废（同 claude）。
    this.toolCards.clear();
    // 提问卡 / flow 同样按代作废：旧代 requestId 不会再有事件能收卡，残留的
    // pending 会让新一轮的 id 复用串到旧答案（K6 的跨代不串）。
    this.questions.clear();
    this.reconcileTriggered.clear();
    this.reconcileNeeded.clear();
    this.reconcilePending.clear();
    this.interactionAgentIds.clear();
    this.answeredInteractions.clear();
    this.startTranscriptTick();
    this.kernel.setStatus('starting');
    this.server = await this.opts.host.ensure();
    await this.refreshWireProfile(this.server, 'start');

    this.sessionId = await retainTowerInstanceForEngineSession(
      this.opts.cwd,
      this.opts.resumeSessionId ?? this.opts.towerRetainFromSessionId,
      await this.openSession(),
    );
    // 分支/恢复先于 WS 订阅和 startup setModel 锁定只读档位，避免 subscribe 首帧或 setModel 广播带出父会话旧权限。
    await this.enforceAndRecordReadOnlyProfile();
    await this.connectWs();

    // 模型目录 + 会话状态 + skill 目录（best effort，不阻断启动）。
    await this.refreshCatalog().catch(() => undefined);
    await this.refreshStatus().catch(() => undefined);
    await this.refreshSkills().catch(() => undefined);
    // 显式绑定模型到 agent profile：交互式 prompt 缺 model 会回落引擎默认，
    // 但 goal 续跑等引擎自发回合不走 prompts 路由、不回落，profile 未绑模型
    // 会「Model not set」（实测：不选模型发 goal 不跑、暂停续跑报错，手点模型后才好）。
    // opts.modelId 优先（用户显式选择），否则绑 status 回报的当前/默认模型。
    const boundModel = this.opts.modelId || this.curModel;
    // 失败必须留痕（同下方 setMode/setPlanMode 模式）：resume 后期望模型靠这行
    // 断言兑现，静默落空会让引擎旧模型经 status 实报推回 UI，退化为零痕迹漂移。
    if (boundModel) {
      await this.setModel(boundModel).catch((err) => {
        const detail = isKapApiError(err) ? `${err.msg} (code ${err.code})` : errorMessage(err);
        log.warn('engine.kimi', 'startup setModel failed — session keeps engine-side model', { sessionId: this.sessionId, model: boundModel, detail });
        compatAudit.record('kimi', 'rejected-method', 'kap startup setModel', detail);
        this.kernel.applyIntent({
          kind: 'system.notice',
          turnId: -1,
          text: L(`启动时应用模型失败：${detail}`, `Failed to apply model at startup: ${detail}`),
        });
        // 40931/40932 是会话锁占用，不是模型配置错误：走既有接管/重载事件，
        // 绝不把用户引向改 config.toml。
        if (isKapApiError(err) && (err.occupied || err.stale)) {
          this.emitApiError(err);
          return;
        }
        // 只有 KAP 40001 / 明确的 model.not_configured 才升级为模型配置错误卡。
        const modelConfigIssue =
          !isKapApiError(err) || err.code === 40001 || /model.*not[ _-]?configured|not[ _-]?configured.*model/i.test(detail);
        if (!modelConfigIssue) return;
        this.kernel.applyIntent({
          kind: 'error',
          source: 'engine',
          message: L(`Kimi Code 模型不可用：${detail}`, `Kimi Code model unavailable: ${detail}`),
          detail: {
            source: 'engine',
            cause: 'engine-config',
            impact: 'blocking',
            phase: 'turn',
            code: 'kimi.model.not-configured',
            evidence: {
              sourceId: 'kimi.config',
              locator: 'file',
              displayPath: '~/.kimi-code/config.toml',
              keyPath: 'default_model',
            },
          },
        });
      });
    }
    await applyKimiStartupModes({
      readOnly: this.readOnly,
      desiredMode: this.opts.permissionMode,
      plan: this.plan,
      enforceReadOnly: () => this.enforceAndRecordReadOnlyProfile(),
      setMode: (mode) => this.setMode(mode),
      setPlanMode: (active) => this.setPlanMode(active),
      notice: (text) => this.kernel.applyIntent({ kind: 'system.notice', turnId: -1, text }),
      audit: (summary, detail) => compatAudit.record('kimi', 'rejected-method', summary, detail),
      sessionId: this.sessionId,
    });
    if (this.readOnly) {
      this.mode = 'default';
      this.plan = false;
      this.desiredMode = 'default';
      this.desiredPlan = false;
      this.planActiveAck = false;
      this.readOnlyProfileVerified = true;
      this.readOnlyVerifiedGeneration = this.wireGen;
      this.readOnlyProfileApplied = false;
      this.readOnlyDriftSeen = false;
      this.kernel.applyIntent({ kind: 'modes.update', current: 'default', available: ['default', 'auto', 'yolo'], planMode: false });
    }

    if (!this.terminatedByEngine) this.kernel.setStatus('idle');
    return { engineSessionId: this.sessionId };
  }

  /** Resume the persisted engine session when possible, else start fresh. */
  private async openSession(): Promise<string> {
    const body: Json = { metadata: { cwd: this.opts.cwd } };
    const agentConfig: Json = kimiOpenAgentConfig({
      readOnly: this.readOnly,
      ...(this.opts.modelId ? { modelId: this.opts.modelId } : {}),
      mode: this.mode,
      plan: this.plan,
    });
    if (Object.keys(agentConfig).length) body.agent_config = agentConfig;
    if (this.opts.resumeSessionId) {
      try {
        const sess = await this.api<Json>('GET', `/sessions/${this.opts.resumeSessionId}`);
        // GET /sessions/{id} only reads the session index (no hydration),
        // while WS subscribe accepts LIVE sessions only -- a cold session is
        // acked not_found and would silently receive no turn events (the
        // prompt promise then hangs forever). Hydrate via the prompts route
        // (resumeSessionById server-side) before connectWs. The ack handler
        // (recoverColdSubscription) is the second line of defense.
        await this.api('GET', `/sessions/${this.opts.resumeSessionId}/prompts`).catch(() => undefined);
        return String(sess.id ?? this.opts.resumeSessionId);
      } catch (err) {
        // start() 在途被上层 close/undo dispose（starting 窗口点回退）：失败
        // 属已废弃一代 — 不 emit 红错，直接抛错快速失败（omp/kimi ACP 同族）。
        assertKimiResumeAllowed(this.disposed, err);
        // 空会话不弹红色报错 — 无上下文可丢，降级对用户无感。
        // （跨通道切换 ACP→KAP 的旧 id 也走这里：两侧引擎代际不同。）
        if (!this.opts.quietResumeFallback) {
          this.kernel.applyIntent({
            kind: 'error',
            source: 'engine',
            message: `${L('会话恢复失败，已新建会话继续（历史上下文不在引擎侧）', 'Session resume failed — started a new session (history context is not engine-side)')}: ${errorMessage(err)}`,
          });
        }
      }
    }
    try {
      const sess = await this.api<Json>('POST', '/sessions', body);
      return String(sess.id ?? '');
    } catch (err) {
      // 只读分支 profile 下发失败必须 fail-closed，绝不裸建降级为默认可写会话。
      if (this.readOnly) throw err;
      // agent_config 可能因模型别名不合法被整体拒 — 裸建兜底。
      if (!body.agent_config) throw err;
      const sess = await this.api<Json>('POST', '/sessions', { metadata: { cwd: this.opts.cwd } });
      return String(sess.id ?? '');
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.userSteerPromptIds.clear();
    this.steerCancelState.clearAll();
    this.steerAttempts.clearAll();
    this.attachments.clearSpillCache();
    this.answeredInteractions.clear();
    this.reconcileTriggered.clear();
    this.reconcileNeeded.clear();
    this.reconcilePending.clear();
    this.interactionAgentIds.clear();
    this.wsClient.stopTranscriptTick();
    this.subscriptions.dispose();
    this.interactionIngress.dispose();
    this.transcriptIngress.dispose();
    // 全局事件去抖定时器不随 adapter 存活 —— 销毁即清，防回调打到已销毁会话。
    this.wsClient.clearGlobalRefresh();
    this.subagentEvents.disposeCleanup();
    // 契约 202「禁止半迁移」：先结算活跃 prompt 回合再 dispose kernel（否则 dispose
    // 会先置 disposed=true，导致 prompt continuation 的 turn.ended 被吞）。
    if (this.active) {
      const active = this.active;
      const { localTurn, promptId: rawPromptId, enginePromptId, startedAt, resolve } = active;
      active.endedEmitted = true;
      this.active = undefined;
      this.emitActivePromptEnded(localTurn, 'cancelled', startedAt);
      resolve('cancelled');
      // 尽力中止在途回合；共享 server 不归本 adapter 停。
      // ⚠ skill 槽的记账键是 'skill:<name>' 合成键，拼进 URL 只会吃 40402
      //（prompt not found）—— 有引擎真值（turn.started 带回）时用它，没有则退
      // 会话级 `:cancel`（幂等；错误静默）。
      const promptId = rawPromptId.startsWith('skill:') ? enginePromptId : rawPromptId;
      if (promptId) {
        void this.api('POST', `/sessions/${this.sessionId}/prompts/${promptId}:abort`, {}).catch(() => undefined);
      } else {
        void this.cancelSessionFallback();
      }
    }
    this.pipeline.dispose({ settleOpenTurn: false, sweepReason: false });
    // pipeline.dispose 已统一结清；随后清本地 flow/step 视图，避免下一轮/测试看到残影。
    this.questions.clear();
    this.turnWatchdog.disarm();
    this.wsClient.closeSocket();
  }

  private emitActivePromptEnded(
    localTurn: number,
    reason: string,
    startedAt?: number,
    quotaExhausted?: boolean,
  ): void {
    if (this.kernel.isDisposed()) return;
    const usage = this.eventStream.finishTurnUsage(localTurn);
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'turn-finished',
      turnId: localTurn,
      stopReason: mapStopReason(reason),
      showStats: false,
      ...(usage !== undefined ? { usage } : {}),
      ...(startedAt === undefined ? {} : { durationMs: Math.max(0, Date.now() - startedAt) }),
      ...(quotaExhausted ? { quotaExhausted: true } : {}),
      backgroundPending: this.hasBackgroundPending(),
      emitIdle: false,
    });
  }

  // ------------------------------------------------------------- actions

  /** 在途用量快照（error 收尾兜底 / 退出冲账 / 周期检查点）—— 与 `turn.ended` 的
   *  UsageInfo **同源构造**（同一份 `TurnUsageAccumulator`）。 */
  snapshotInFlightUsage(turnId?: number): InFlightUsageSnapshot | null {
    return this.eventStream.snapshotInFlightUsage(turnId);
  }

  takeBackgroundUsage(): UsageInfo | undefined {
    return this.eventStream.takeBackgroundUsage();
  }

  getDialectCensus(): DialectCensusSnapshot {
    return this.eventStream.dialectCensus.snapshot();
  }

  private syncUsageContext(input?: KapContextUpdateInput): void {
    this.eventStream.syncUsageContext(input);
  }

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    // 斜杠命令拦截 — KAP 的 prompts 路由不解析斜杠（与 ACP 不同，CLI
    // 内置命令在 KAP 下是 REST 一等 API / skill 激活端点）：
    //   /compact → POST :compact（compaction 事件自己合成回合）；
    //   /<skill> → POST skills/{name}:activate（skill_activation 回合）；
    //   未命中 → 原文作普通 prompt 交给模型。
    const slash = /^\/([A-Za-z0-9_:.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (slash && !attachments?.length) {
      const [, rawName = '', args] = slash;
      // kimi 引擎技能名小写不敏感（normalizeSkillName）— 拦截表同样小写化，
      // 否则手输大小写不同会错失拦截、原文发给模型。
      const name = rawName.toLowerCase();
      if (name === 'compact') {
        await this.compact();
        return;
      }
      // 兼容 ACP 习惯的 /skill:name 形式 — KAP 端点只收裸名，剥前缀激活。
      const bare = name.startsWith('skill:') ? name.slice('skill:'.length) : name;
      if (this.skillNames.has(bare)) {
        await this.runSkill(bare, args?.trim() || undefined);
        return;
      }
    }
    const localTurn = this.turnSettlement.turnId + 1;
    this.steerCancelState.clearTurn(localTurn);
    // 新回合起点清工具卡状态机（同 claude）：上一回合的后台子代理卡若在后续回合
    // 迟到收尾，`settleToolCard` 走 openAndSettle 单帧兜底（不丢卡）；这里清空只防
    // 跨回合 toolCallId 空间与状态无界增长。
    this.toolCards.clear();
    // ⚠ 刻意不清 lastMainEngineTurnId：失配兜底的地板在占槽时快照
    //（ActivePrompt.turnFloor），清锚会让地板恒为 undefined、把兜底退化成
    // 「锚点存在即成立」；地板比较才是时序无关的判据（见 turn.ended 注释）。
    this.eventStream.resetTurnUsage(localTurn);
    this.compactTurn = undefined;
    this.kernel.beginPrompt({ turnId: localTurn, emitFrames: false });
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'prompt-dispatched',
      turnId: localTurn,
      exactTurnId: true,
      origin: 'user',
    });
    const started = Date.now();
    let promptActive: ActivePrompt | undefined;
    // 先占 active 槽再提交 — WS 的 turn.started 可能跑赢 HTTP 响应，
    // 不先占位会被误认为引擎自发回合（bgTurn）导致双回合错乱。
    const done = new Promise<string>((resolve) => {
      const active: ActivePrompt = {
        promptId: '', localTurn, turnFloor: this.lastMainEngineTurnId, startedAt: started,
        resolve: (reason) => {
          if (active.settled) return;
          active.settled = true;
          resolve(reason);
        },
      };
      promptActive = active;
      this.active = active;
      this.turnWatchdog.arm();
    });
    // Watchdog: if WS events are lost entirely (a cold-subscription window
    // the ack recovery could not fix, durable-buffer overflow, ...), the
    // engine-side turn still finishes -- reconcile periodically so this
    // prompt can never hang the UI forever. 间隔对齐移动端「停止确认」15s 窗口：
    // 丢帧时用户不必等到下一次 60s 心跳才自愈（每次只是一条轻量 GET）。
    const watchdog = setInterval(() => void this.reconcileActivePrompt().catch(() => undefined), 15_000);
    watchdog.unref?.();
    let promptStopReason: string | undefined;
    try {
      const body: Json = { content: await this.buildContent(text, attachments) };
      if (effort) body.thinking = effort;
      const submitted = await this.apiRetry<Json>('POST', `/sessions/${this.sessionId}/prompts`, body);
      if (this.active?.localTurn === localTurn) {
        this.active.promptId = String(submitted.prompt_id ?? '');
        this.active.submitDone = true;
      }
      this.flushPendingCancel();

      const reason = await done;
      promptStopReason = mapStopReason(reason);
      if (promptActive && promptActive.endedEmitted !== true) {
        promptActive.endedEmitted = true;
        this.emitActivePromptEnded(localTurn, reason, started, promptActive.quotaExhausted);
      }
    } catch (err) {
      promptStopReason = 'error';
      this.emitApiError(err, localTurn);
      if (!this.kernel.isDisposed()) {
        this.turnSettlement.submit({
          kind: 'turn.settlement',
          op: 'turn-finished',
          turnId: localTurn,
          stopReason: 'error',
          showStats: false,
          backgroundPending: this.hasBackgroundPending(),
          emitIdle: false,
        });
      }
    } finally {
      clearInterval(watchdog);
      this.turnWatchdog.disarm();
      if (this.active === promptActive) this.active = undefined;
      // 回合终态出口统一走 pipeline：正常 end_turn/background 只收口回合级前台卡，
      // 后台会话级提问跨回合存活；取消/错误全清。宿主只补 tombstone。
      this.finalizeQuestionsOnTurnEnd(promptStopReason, localTurn);
      // 回合收尾：清在途转录节流定时器（尾条不丢，见 cancelSubagentCoalescers）。
      this.cancelSubagentCoalescers();
      this.emitIdleIfSessionQuiescent();
    }
  }

  /**
   * 仅当会话已完全静默（无活跃回合/后台回合/压缩回合/阻塞交互）且本代内核尚未发射
   * `idle` 或 `error`/`closed` 终态时，由内核发射闩统一补发唯一 `session.status('idle')`。
   */
  private emitIdleIfSessionQuiescent(): void {
    const extraTurnActive =
      this.turnSettlement.isTurnActive() ||
      this.active !== undefined ||
      this.bgTurns.size > 0 ||
      this.compactTurn !== undefined ||
      this.pendingApprovals.size > 0 ||
      this.hasBlockingQuestion();
    if (this.kernel.shouldEmitIdleOnFinally(this.disposed || this.terminatedByEngine, extraTurnActive)) {
      this.kernel.setStatus('idle');
    }
  }

  /** 看门狗火灾 = server 连续 min 分钟无本会话 WS 事件。:abort 是 fetch
   *（server 僵死时自身会挂）→ fire-and-forget；宽限未收尾重启共享 kap-server。 */
  private onTurnWatchdogFire(min: number): void {
    if (!this.active) return;
    log.warn('engine.kimi', 'turn watchdog fired — no WS activity', { idleMin: min, turnId: this.active.localTurn, sessionId: this.sessionId });
    this.kernel.applyIntent({
      kind: 'error',
      turnId: this.active.localTurn,
      source: 'client',
      message: L(`kimi 回合无响应（${min} 分钟无活动），已发送中断信号`, `kimi turn unresponsive (no activity for ${min} min) — interrupt sent`),
      // 看门狗中止 ≠ 用户主动停止（文案含「中断」会命中 NEVER_RETRY）：显式声明瞬时。
      code: 'watchdog-idle-timeout',
      transient: true,
    });
    void this.cancel().catch(() => undefined);
  }

  /** 重启共享 kap-server：host 懒重启 + 会话服务端持久化（丢不了）；本回合
   *  按取消收尾，WS 重连 + reconcile 后台自愈。外来实例（用户自起 kimi web）
   *  host.stop 只断引用不杀 —— 本回合同样按取消收尾。 */
  private onTurnWatchdogKill(): void {
    if (!this.active) return;
    log.warn('engine.kimi', 'abort failed to recover the turn — restarting shared kap-server', { sessionId: this.sessionId });
    this.kernel.applyIntent({
      kind: 'error',
      turnId: this.active.localTurn,
      source: 'client',
      message: L('kimi 中断无效，已强制结束引擎进程（下次发消息自动恢复会话）', 'kimi interrupt ineffective — engine killed (session auto-resumes on next message)'),
      code: 'watchdog-kill-escalated',
      transient: true,
    });
    this.opts.host.stop();
    // ⚠ 本引擎的看门狗强杀按**取消**收尾（`resolve('cancelled')` → `stopReason='cancelled'`），
    // 而重试链只在 `stopReason==='error'` 启动 → 上面那条 `transient` 标记在 KAP 上
    // **不产生自动重试**（既有设计，非缺陷）。故「12 个看门狗产出点已显式声明瞬时」
    // 对 KAP 实际是 10 点生效 + 2 点名义生效；改这个语义等于改「中止=取消」的既有
    // 约定（chatStore 据此抑制队列派发），需单独评估，不在本次范围。
    this.active.resolve('cancelled');
  }

  async cancel(): Promise<void> {
    // 显式停止**不得**伪造用户作答或擅自 dismiss：不向 interaction 发任何 POST，
    // 只做本地裸收卡（local-cancel）+ 既有 turn abort/cancel。
    this.cancelAllInteractions();
    this.steerCancelState.noteCancel(this.active?.localTurn ?? this.bgTurn?.localTurn);
    this.steerAttempts.clearRetries();
    this.attachments.clearSpillCache();
    const activePromptId =
      this.active?.promptId && !this.active.promptId.startsWith('skill:') ? this.active.promptId : undefined;
    await abortKapPendingSteersOnCancel({
      sessionId: this.sessionId,
      pendingViews: this.pipeline.steer.pendingViews(),
      userSteerPromptIds: this.userSteerPromptIds,
      excludePromptId: activePromptId,
      api: (method, path, body) => this.api(method, path, body),
      onError: (promptId, detail) => {
        log.warn('engine.kimi', 'kap steer prompt abort failed', { sessionId: this.sessionId, promptId, detail });
        compatAudit.record('kimi', 'rejected-method', 'kap steer prompt:abort', detail);
      },
    });
    if (this.active) {
      // skill 激活回合无 prompt id — 用会话级 cancel；40903 = 已结束（幂等）静默。
      if (activePromptId) {
        await this.api('POST', `/sessions/${this.sessionId}/prompts/${activePromptId}:abort`, {}).catch(
          () => undefined,
        );
      } else {
        // prompt id 尚未返回（提交请求在途）：记账补发 + 先用会话级 cancel 兜底。
        this.cancelRequested = true;
        await this.cancelSessionFallback();
      }
      return;
    }
    if (this.bgTurn || this.compactTurn !== undefined) {
      await this.cancelSessionFallback();
    }
  }

  private abortSteerPromptBestEffort(promptId: string): Promise<void> {
    return abortKapSteerPromptBestEffort({
      sessionId: this.sessionId,
      promptId,
      api: (method, path, body) => this.api(method, path, body),
      onError: (pid, detail) => {
        log.warn('engine.kimi', 'kap steer prompt abort failed', { sessionId: this.sessionId, promptId: pid, detail });
        compatAudit.record('kimi', 'rejected-method', 'kap steer prompt:abort', detail);
      },
    });
  }

  /** KAP 1.0 唯一的会话级中止面是 `POST /sessions/:id:cancel`（2.6 的 `:abort` 已上游删除）。 */
  private async cancelSessionFallback(): Promise<void> {
    await this.api('POST', `/sessions/${this.sessionId}:cancel`, {}).catch(() => undefined);
  }

  /**
   * 集中总闸阻断引擎重试的严格强停 facet：逻辑下沉至 `abortKapBlockedRetryTurn`，
   * 绝不吞错 resolve，经回合代际复核后停共享 kap-server 并结清目标回合。
   */
  abortBlockedRetry(turnId: number, opts?: { escalate?: boolean }): Promise<void> {
    return abortKapBlockedRetryTurn(
      {
        sessionId: this.sessionId,
        isDisposed: () => this.disposed,
        getActivePrompt: () => this.active,
        hasBgTurn: (id) => this.bgTurns.has(id),
        takeBgTurn: (id) => {
          const bg = this.bgTurns.get(id);
          this.bgTurns.delete(id);
          return bg;
        },
        onBeforeCancel: (id) => {
          this.cancelAllInteractions();
          this.steerCancelState.noteCancel(id);
        },
        api: (method, path, body) => this.api(method, path, body),
        stopHost: () => this.opts.host.stop(),
        emitBgTurnEnded: (id) => this.kernel.emitTurnEnded({ turnId: id, stopReason: 'error', backgroundPending: false }),
        onWarn: (msg, id, err) =>
          log.warn('engine.kimi', msg, { sessionId: this.sessionId, turnId: id, error: errorMessage(err) }),
      },
      turnId,
      opts,
    );
  }

  /** prompt id 迟到时补发空窗期记账的中止；失败显性化（无调用方可接异常）。 */
  private flushPendingCancel(): void {
    if (!this.cancelRequested || !this.active?.promptId) return;
    this.cancelRequested = false;
    void this.cancel().catch((err) => {
      this.kernel.applyIntent({ kind: 'error', source: 'engine', message: `${L('中止失败：', 'Cancel failed: ')}${errorMessage(err)}` });
    });
  }

  async setModel(modelId: string): Promise<void> {
    await this.api('POST', `/sessions/${this.sessionId}/profile`, { agent_config: { model: modelId } });
    this.curModel = modelId;
    this.emitModels(modelId);
  }

  async setMode(mode: PermissionMode): Promise<void> {
    assertKimiReadOnlyModeMutable(this.readOnly, '权限模式');
    // 权限轴：只写 permission_mode，不碰 plan_mode（两轴正交，进/出 plan
    // 走 setPlanMode）。写路径是 profile 的 agent_config（按 key merge）。
    // 先记客户端权威档：POST 飞行期间的引擎回声不再把档位弹回手动。
    this.desiredMode = mode;
    await this.api('POST', `/sessions/${this.sessionId}/profile`, {
      agent_config: { permission_mode: mapModeToKap(mode) },
    });
    this.mode = mode;
    this.kernel.applyIntent({ kind: 'modes.update', current: mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    // 切到自动档：把在途挂起审批一次性放行（引擎侧 permission_mode 生效前的
    // 兜底，与 dsh / opencode 同款）—— 否则已出卡的审批会一直等用户，
    // yolo 形同虚设。answerPermission 统一出口：回 KAP interaction + 本地
    // resolved（收卡）；plan_review 走推荐项 label 回填 selected_label。
    if (mode === 'auto' || mode === 'yolo') {
      for (const id of [...this.pendingApprovals]) {
        this.answerPermission(id, recommendedPlanOptionId(this.planOptionLabels.get(id)) ?? 'approve');
      }
    }
  }

  async setPlanMode(active: boolean): Promise<void> {
    assertKimiReadOnlyModeMutable(this.readOnly, 'Plan 模式');
    // plan 轴：KAP 独立开关 plan_mode，与 permission_mode 正交 —— 只写
    // plan_mode，不动权限档（进/出 plan 不得改变权限档）。
    this.desiredPlan = active;
    this.planActiveAck = false;
    await this.api('POST', `/sessions/${this.sessionId}/profile`, {
      agent_config: { plan_mode: active },
    });
    this.plan = active;
    this.kernel.applyIntent({ kind: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: active });
  }

  /** 引擎回声同步权限/plan；plan 仅在开启未确认时重断言，
   *  planActiveAck 只认引擎 true 回声，其后的退出是权威事实。 */
  private syncModeFromEngine(reported: { perm?: PermissionMode; plan?: boolean; profileRevision?: number }): boolean {
    if (this.readOnly) {
      this.mode = 'default';
      this.plan = false;
      this.desiredMode = 'default';
      this.desiredPlan = false;
      return handleKimiReadOnlyModeEcho(
        {
          sessionId: this.sessionId || 'kimi',
          readOnlyProfileApplied: this.readOnlyProfileApplied,
          lockedProfileRevision: this.readOnlyLockedRevision,
          setDriftSeen: (v) => {
            this.readOnlyDriftSeen = v;
          },
          emitDriftModes: (current, planMode) =>
            this.kernel.applyIntent({ kind: 'modes.update', current, available: ['default', 'auto', 'yolo'], planMode }),
          reassert: () => {
            this.scheduleReadOnlyRelock();
          },
        },
        reported,
      );
    }
    const decision = decideModeSync({
      reported,
      desiredPlan: this.desiredPlan,
      planActiveAck: this.planActiveAck,
      plan: this.plan,
      desiredMode: this.desiredMode,
      mode: this.mode,
    });
    this.plan = decision.plan;
    this.planActiveAck = decision.planActiveAck;
    this.desiredPlan = decision.desiredPlan;
    this.mode = decision.mode;
    if (decision.reassert) this.reassertMode();
    if (decision.changed) {
      this.kernel.applyIntent({ kind: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    }
    return decision.changed;
  }

  /** 把客户端强制档重写回引擎（节流 5s：回声不合时每个 status 事件都路过）。
   *  权限 + plan 两轴一次 POST —— agent_config 按 key merge，互不覆盖。 */
  private reassertMode(): void {
    if (!this.sessionId) return;
    const now = Date.now();
    if (now - this.lastReassertAt < 5_000) return;
    this.lastReassertAt = now;
    const mode = this.desiredMode;
    const plan = this.desiredPlan;
    void this.api('POST', `/sessions/${this.sessionId}/profile`, {
      agent_config: { permission_mode: mapModeToKap(mode), plan_mode: plan },
    }).catch((err) => {
      const detail = isKapApiError(err) ? `${err.msg} (code ${err.code})` : errorMessage(err);
      log.warn('engine.kimi', 're-assert permission/plan mode failed', { sessionId: this.sessionId, mode, plan, detail });
      compatAudit.record('kimi', 'rejected-method', 'kap profile re-assert mode', detail);
      const now = Date.now();
      if (now - this.lastModeNoticeAt >= 60_000) {
        this.lastModeNoticeAt = now;
        this.kernel.applyIntent({
          kind: 'system.notice',
          turnId: -1,
          text: L(`重新应用权限/计划模式失败：${detail}`, `Failed to re-apply permission/plan mode: ${detail}`),
        });
      }
    });
  }

  private scheduleReadOnlyRelock(): void {
    this.readOnlyRelockPromise = scheduleKimiRelock({
      active: this.readOnly && !this.disposed,
      pending: this.readOnlyRelockPromise,
      relock: () => this.relockReadOnlyProfile(),
      clearIfSame: (p) => {
        if (this.readOnlyRelockPromise === p) this.readOnlyRelockPromise = undefined;
      },
    });
  }

  private async enforceAndRecordReadOnlyProfile(): Promise<void> {
    if (!this.readOnly || this.disposed) return;
    const receipt = await enforceKimiReadOnlyProfile((m, path, body) => this.api(m, path, body), this.sessionId);
    this.recordReadOnlyProfileLock(receipt.profileRevision);
  }

  private recordReadOnlyProfileLock(profileRevision?: number): void {
    this.readOnlyLockedRevision = mergeKimiLockedRevision(this.readOnlyLockedRevision, profileRevision);
    this.transcriptIngress.noteReadOnlyProfileLocked('main', this.readOnlyLockedRevision);
  }

  private relockReadOnlyProfile(): Promise<boolean> {
    return relockKimiReadOnlyProfile({
      sessionId: this.sessionId,
      generation: this.wireGen,
      disposed: this.disposed,
      armed: this.readOnlyProfileApplied,
      api: (m, path, body) => this.api(m, path, body),
      onVerified: (generation, profileRevision) => {
        this.readOnlyProfileVerified = true;
        this.readOnlyVerifiedGeneration = generation;
        this.recordReadOnlyProfileLock(profileRevision);
      },
      onFailed: () => {
        this.readOnlyProfileVerified = false;
        this.readOnlyVerifiedGeneration = -1;
      },
      onArmedFailure: () => {
        this.readOnlyDriftSeen = true;
        this.kernel.applyIntent({
          kind: 'modes.update',
          current: 'auto',
          available: ['default', 'auto', 'yolo'],
          planMode: true,
        });
      },
    });
  }

  private failReadOnlyInteractionSettlement(): void {
    failKimiReadOnlySettlement({
      alreadyFailed: this.readOnlySettlementFailed,
      sessionId: this.sessionId,
      onFail: () => {
        this.readOnlySettlementFailed = true;
      },
      cancel: () => {
        void this.cancel().catch(() => undefined);
      },
    });
  }

  async assertReadOnlyEnforced(): Promise<{ enforcement: 'approval-veto'; active: boolean; toolMode?: 'read-only-tools'; detail?: string }> {
    return attestKimiReadOnly({
      readOnly: this.readOnly,
      disposed: this.disposed,
      sessionId: this.sessionId,
      settlementFailed: this.readOnlySettlementFailed,
      driftSeen: this.readOnlyDriftSeen,
      isVerified: () => this.readOnlyProfileVerified && this.readOnlyVerifiedGeneration === this.wireGen,
      relockPending: this.readOnlyRelockPromise,
      relock: () => this.relockReadOnlyProfile(),
      onActive: () => {
        this.readOnlyProfileApplied = true;
      },
    });
  }

  /** Native swarm：profile agent_config.swarm_mode（v2 IAgentSwarmService
   *  enter('manual')/exit）。引擎自发退出（auto-exit）经 agent.status.updated
   *  的 swarmMode 回声同步，UI 不会卡在假开启态。 */
  async setSwarm(active: boolean): Promise<void> {
    await this.api('POST', `/sessions/${this.sessionId}/profile`, {
      agent_config: { swarm_mode: active },
    });
    this.curSwarm = active;
    this.kernel.applyIntent({ kind: 'swarm.update', active });
  }

  /** Native tower：塔按对话隔离，fork / 切引擎不迁移。
   *  错误必须原样上抛（吞错会让 UI 假开启）；base 仅在开启时下发。 */
  async setTower(active: boolean, base?: string): Promise<void> {
    const agentConfig: Json = { tower_mode: active };
    if (active && base && base.trim()) agentConfig.tower_base = base.trim();
    await this.api('POST', `/sessions/${this.sessionId}/profile`, { agent_config: agentConfig });
    this.curTower = active;
    this.kernel.applyIntent({ kind: 'tower.update', active });
    // 关塔只清成员展示计数；后台 alive/pending 仍由任务终态或代际 reset 结算。
    if (!active) this.towerBackground.clearMembers();
  }

  /** 补拉通道（SessionManager.towerRunningFor → 手机 runtime 投影）：
   *  手机冷启动/重连后事件已过去，必须能主动问一次当前在跑数。 */
  towerRunningCount(): number {
    return this.towerBackground.counts().running;
  }

  /** Native mid-turn steer：优先走 KAP 2.7+ PUT /prompts/{id}（delivery:'steer' + accepted_as），
   *  仅在明确路由/字段不受支持时降级旧 POST /prompts + prompts:steer。 */
  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    const acceptedTurnId = this.active?.localTurn ?? this.bgTurn?.localTurn ?? 0;
    return submitKapSteer(
      {
        sessionId: this.sessionId,
        acceptedTurnId,
        canSteer: (turnId) =>
          Boolean(this.active || this.bgTurn) && !this.disposed && !this.steerCancelState.isTurnCancelled(turnId),
        currentCancelSeq: () => this.steerCancelState.currentSeq(),
        wasCancelled: (seqBefore, turnId) =>
          this.disposed || this.steerCancelState.wasCancelledSince(seqBefore, turnId),
        wasPromptAborted: (promptId) => this.steerAttempts.wasAborted(promptId),
        wasPromptTurnErrorCancelled: (promptId) => this.steerAttempts.wasTurnErrorCancelled(promptId),
        restoreContinuationPrompt: (clientPromptId, serverPromptId) => {
          this.addUserSteerPromptId(clientPromptId);
          this.steerAttempts.trackPrompt(clientPromptId);
          if (serverPromptId !== clientPromptId) {
            this.steerAttempts.linkAlias(clientPromptId, serverPromptId);
            this.addUserSteerPromptId(serverPromptId);
          }
        },
        isPutSteerUnsupported: () => this.putSteerUnsupported,
        markPutSteerUnsupported: () => {
          this.putSteerUnsupported = true;
        },
        beginAttempt: (msgId, contentKey) => this.steerAttempts.beginAttempt(msgId, contentKey),
        releaseRetryKey: (retryKey) => this.steerAttempts.releaseRetryKey(retryKey),
        releasePrompt: (promptId) => {
          this.steerAttempts.releasePrompt(promptId);
        },
        buildContent: (t, a, spillCacheKey) => this.buildContent(t, a, spillCacheKey),
        api: (method, path, body) => this.api(method, path, body),
        registerPending: (promptId, msgId, turnId, retryKey) =>
          this.registerPendingSteer(promptId, msgId, turnId, retryKey),
        aliasPending: (clientPromptId, msgId, serverPromptId) =>
          this.aliasPendingSteer(clientPromptId, msgId, serverPromptId),
        dropUserSteerId: (promptId) => {
          this.userSteerPromptIds.delete(promptId);
        },
        cancelPending: (promptId) => this.cancelPendingSteer(promptId),
        cancelPendingNoLateConfirm: (promptId, options) =>
          this.cancelPendingSteerNoLateConfirm(promptId, options),
        abortPromptBestEffort: (promptId) => this.abortSteerPromptBestEffort(promptId),
        logInfo: (msg, data) => log.info('engine.kimi', msg, data),
        logWarn: (msg, data) => log.warn('engine.kimi', msg, data),
        audit: (kind, subject, detail) => compatAudit.record('kimi', kind, subject, detail),
      },
      text,
      attachments,
      messageId,
    );
  }

  private addUserSteerPromptId(promptId: string): void {
    if (this.userSteerPromptIds.has(promptId)) return;
    if (this.userSteerPromptIds.size >= 64) {
      const oldest = this.userSteerPromptIds.values().next().value as string | undefined;
      if (oldest) this.userSteerPromptIds.delete(oldest);
    }
    this.userSteerPromptIds.add(promptId);
  }

  private registerPendingSteer(
    promptId: string,
    messageId: string | undefined,
    acceptedTurnId: number,
    retryKey?: string,
  ): void {
    this.addUserSteerPromptId(promptId);
    this.steerAttempts.trackPrompt(promptId, retryKey);
    if (messageId) this.pipeline.steer.registerPending({ messageId, turnId: acceptedTurnId, externalKey: promptId });
  }

  private aliasPendingSteer(clientPromptId: string, messageId: string | undefined, serverPromptId: string): void {
    // 保留 clientPromptId 与 serverPromptId 双别名：opener/abort 若带旧键仍能识别 userDriven 与续跑归属。
    const stillTracked = this.userSteerPromptIds.has(clientPromptId);
    this.steerAttempts.linkAlias(clientPromptId, serverPromptId);
    if (stillTracked) this.addUserSteerPromptId(serverPromptId);
    if (messageId) this.pipeline.steer.bindExternalKey(messageId, serverPromptId);
  }

  private cancelPendingSteer(promptId: string): void {
    for (const id of this.steerAttempts.releasePrompt(promptId)) {
      this.userSteerPromptIds.delete(id);
    }
    this.pipeline.steer.cancelByEngine(promptId, { allowLateConfirm: true });
  }

  private cancelPendingSteerNoLateConfirm(
    promptId: string,
    options: { readonly preserveRetry?: boolean } = {},
  ): void {
    for (const id of this.steerAttempts.releasePrompt(promptId, options)) {
      this.userSteerPromptIds.delete(id);
    }
    this.pipeline.steer.cancelByEngine(promptId, { allowLateConfirm: false });
  }

  private cancelAllPendingSteers(): void {
    this.userSteerPromptIds.clear();
    this.steerAttempts.clearActive();
    this.attachments.clearSpillCache();
    this.pipeline.steer.cancelAllByEngine({ allowLateConfirm: true });
  }

  private cancelPendingSteersOnTurnEnd(localTurn: number, stopReason: string): void {
    // 任何回合结束都终结「同回合结果未知重试」窗口，避免下一回合重发撞陈旧 promptAttempts。
    this.steerAttempts.clearRetries();
    this.attachments.clearSpillCache();
    const mode = this.steerCancelState.resolveTurnEndCancelMode(localTurn, stopReason, this.cancelRequested);
    if (mode === 'none') return;
    if (mode === 'all') {
      // 引擎侧取消（未经过本地 cancel()）也须记录该回合已取消，供在途 PUT 返回时感知并返回 false。
      this.steerCancelState.recordCancelledTurn(localTurn);
      this.cancelAllPendingSteers();
      return;
    }
    for (const pending of this.pipeline.steer.pendingViews()) {
      if (pending.turnId === localTurn || pending.turnId === undefined) {
        const ref = pending.externalKey ?? pending.messageId;
        for (const id of this.steerAttempts.markTurnErrorCancelled(ref)) {
          this.userSteerPromptIds.delete(id);
        }
        this.pipeline.steer.cancelByEngine(ref, { allowLateConfirm: true });
      }
    }
  }

  private consumeSteerPrompt(
    agentId: string,
    localTurn: number,
    promptIds: readonly string[],
    placement: 'opener' | 'steer',
  ): void {
    if (agentId !== KAP_MAIN_AGENT_ID) return;
    for (const promptId of promptIds) {
      const siblings = this.steerAttempts.siblingsOf(promptId);
      let userDriven = this.userSteerPromptIds.delete(promptId);
      for (const sibling of siblings) {
        if (this.userSteerPromptIds.delete(sibling)) userDriven = true;
      }
      if (placement === 'opener' && userDriven) {
        const continuation = this.bgTurns.get(localTurn) ??
          [...this.bgTurns.values()].find((turn) => turn.localTurn === localTurn);
        if (continuation) continuation.steerContinuation = true;
      }
      let outcome = this.pipeline.steer.confirm(promptId, localTurn);
      if (outcome.status === 'ignored') {
        // turn.ended(error) 后 PUT 返回不同 serverPromptId 时，内核 cancelled 墓碑仅记 clientPromptId。
        for (const sibling of siblings) {
          if (sibling === promptId) continue;
          const fallback = this.pipeline.steer.confirm(sibling, localTurn);
          if (fallback.status !== 'ignored') {
            outcome = fallback;
            break;
          }
        }
      }
      // 即使 outcome 为 withdrawn（如超时 allowLateConfirm=false 后迟到到达），仍必须释放 preservedRetryKeys / retries。
      this.steerAttempts.releasePrompt(promptId);
      if (outcome.status === 'confirmed' || outcome.status === 'late-confirmed') {
        log.info('engine.kimi', 'steer consumption confirmed', {
          sessionId: this.sessionId,
          messageId: outcome.messageId,
          turnId: outcome.turnId,
          placement,
        });
      }
    }
  }

  setSteerBoundaryListener(listener?: () => void): void {
    this.steerBoundaryListener = listener;
  }

  /** Native fork：POST /sessions/{id}:fork → 新会话 id（引擎侧真分支）。 */
  async fork(): Promise<{ engineSessionId: string } | null> {
    try {
      const sess = await this.apiRetry<Json>('POST', `/sessions/${this.sessionId}:fork`, {});
      const id = String(sess.id ?? '');
      return id ? { engineSessionId: id } : null;
    } catch (err) {
      // 占用/过期是**用户可见**失败：返回 null 会静默降级成历史重放 fork
      //（SessionManager.fork 的既有回落），用户以为分叉成功但引擎侧没有分支。
      if (isKapApiError(err) && (err.occupied || err.stale)) {
        this.emitApiError(err);
        throw err;
      }
      compatAudit.record('kimi', 'rejected-method', 'kap sessions:fork', errorMessage(err));
      return null;
    }
  }

  /** Native compact：一等 API + compaction.* 事件（合成回合驱动 UI）。 */
  async compact(): Promise<void> {
    try {
      await this.apiRetry('POST', `/sessions/${this.sessionId}:compact`, {});
    } catch (err) {
      if (isKapApiError(err) && (err.occupied || err.stale)) this.emitApiError(err);
      throw err;
    }
  }

  /** 接管会话锁（POST :takeover）。**仅在用户确认持有者进程已退出后调用**：
   *  服务端不做 liveness 检查，直接 unlink 锁；对端还活着会让两边历史交错。
   *  本适配器有在途回合时拒绝（本地状态无法安全让位）。 */
  async takeoverSession(): Promise<void> {
    if (this.active || this.bgTurn || this.compactTurn !== undefined) {
      throw new Error(L('当前会话正在执行回合，不能接管', 'Cannot take over while a turn is running'));
    }
    await this.api('POST', `/sessions/${this.sessionId}:takeover`, {});
    this.terminatedByEngine = false;
    void this.refreshStatus().catch(() => undefined);
  }

  /** 重载会话（POST :reload）：重新读取配置/插件/工作区并 close+resume。
   *  40901（有 agent loop 或压缩在跑）原样上抛给调用方排队；不自动重试。 */
  async reloadSession(): Promise<void> {
    await this.api('POST', `/sessions/${this.sessionId}:reload`, {});
    this.terminatedByEngine = false;
    // 先强制刷目录再刷 status：refreshStatus 的 models.update 会带 catalogEntries，
    // 反过来会让选择器短暂回退到旧档位（同全局 config.changed 的顺序）。
    await this.refreshCatalog(true).catch(() => undefined);
    await Promise.all(
      [this.refreshStatus(), this.refreshSkills()].map((p) => p.catch(() => undefined)),
    );
  }

  /** 恢复被引擎侧归档的会话（POST :restore）：本地取消归档时调用。
   *  与 reload 同形，但先让引擎侧会话重新可见；删除不可恢复。 */
  async restoreSession(): Promise<void> {
    await this.api('POST', `/sessions/${this.sessionId}:restore`, {});
    this.terminatedByEngine = false;
    await this.refreshCatalog(true).catch(() => undefined);
    await Promise.all(
      [this.refreshStatus(), this.refreshSkills()].map((p) => p.catch(() => undefined)),
    );
  }

  /** /skill 斜杠命令 → 原生 skill 激活（POST :activate）。回合以
   *  skill_activation origin 自发开启、无 prompt id — 占 active 槽以
   *  engineTurnId 对齐等待，保持与普通 prompt 一致的忙碌/排队语义。 */
  private async runSkill(name: string, args?: string): Promise<void> {
    const localTurn = this.turnSettlement.turnId + 1;
    this.steerCancelState.clearTurn(localTurn);
    // 同 prompt()：新回合起点清工具卡状态机（迟到终态走 openAndSettle 兜底）。
    this.toolCards.clear();
    // 同 prompt()：刻意不清 lastMainEngineTurnId（占槽时快照为地板）。
    this.eventStream.resetTurnUsage(localTurn);
    this.compactTurn = undefined;
    this.kernel.beginPrompt({ turnId: localTurn, emitFrames: false });
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'prompt-dispatched',
      turnId: localTurn,
      exactTurnId: true,
      origin: 'user',
    });
    const started = Date.now();
    let skillActive: ActivePrompt | undefined;
    // 先占槽后提交（同 prompt）：turn.started 可能跑赢 :activate 响应。
    const done = new Promise<string>((resolve) => {
      const active: ActivePrompt = {
        promptId: `skill:${name}`, localTurn, turnFloor: this.lastMainEngineTurnId, startedAt: started,
        resolve: (reason) => {
          if (active.settled) return;
          active.settled = true;
          resolve(reason);
        },
      };
      skillActive = active;
      this.active = active;
    });
    // 同 prompt()：WS 事件整段丢失（冷订阅窗口等）时回合仍会结束，周期性对账
    // 保证 skill 回合不会把 UI 永久钉在「执行中」（引擎侧无对应 prompt 即解挂）。
    // 间隔同 prompt() 的 15s（对齐移动端停止确认窗口）。
    const watchdog = setInterval(() => void this.reconcileActivePrompt().catch(() => undefined), 15_000);
    watchdog.unref?.();
    let skillStopReason: string | undefined;
    try {
      await this.api(
        'POST',
        `/sessions/${this.sessionId}/skills/${encodeURIComponent(name)}:activate`,
        args ? { args } : {},
      );
      // 回执已回 = 引擎侧回合已开跑（服务端 await turn.ready 后才 reply）；此后
      // 会话状态查询才有判据意义（见 ActivePrompt.submitDone）。
      if (this.active?.localTurn === localTurn) this.active.submitDone = true;
      const reason = await done;
      skillStopReason = mapStopReason(reason);
      if (skillActive && skillActive.endedEmitted !== true) {
        skillActive.endedEmitted = true;
        this.emitActivePromptEnded(localTurn, reason, started, skillActive.quotaExhausted);
      }
    } catch (err) {
      // 刻意不重试 :activate：recordActivation 在 loop.submit 前已派发/持久化
      // SkillActivated，重试会留下重复激活标记与遥测。占用错误只做显性化。
      skillStopReason = 'error';
      this.emitApiError(err, localTurn);
      if (!this.kernel.isDisposed() && skillActive?.endedEmitted !== true) {
        if (skillActive) skillActive.endedEmitted = true;
        this.turnSettlement.submit({
          kind: 'turn.settlement',
          op: 'turn-finished',
          turnId: localTurn,
          stopReason: 'error',
          showStats: false,
          ...(skillActive?.quotaExhausted ? { quotaExhausted: true } : {}),
          backgroundPending: this.hasBackgroundPending(),
          emitIdle: false,
        });
      }
    } finally {
      clearInterval(watchdog);
      this.active = undefined;
      // 同 prompt()：skill 回合的终态出口统一走 pipeline。
      this.finalizeQuestionsOnTurnEnd(skillStopReason, localTurn);
      // 回合收尾：清在途转录节流定时器（尾条不丢，见 cancelSubagentCoalescers）。
      this.cancelSubagentCoalescers();
      this.emitIdleIfSessionQuiescent();
    }
  }

  // ----------------------------------------------------------------- goal
  // Fully native: agent-core-v2 goal service（CreateGoal/UpdateGoal 工具 +
  // goal driver 自动续跑），写路径 = profile agent_config 的 goal_objective /
  // goal_control，状态只走 WS `goal` 帧（KAP 1.0 已下线 REST `GET /sessions/{id}/goal`）。

  /** WS `task.stop` 单独取消一个运行中子代理，不打断主回合（契约 343）。 */
  async cancelSubagent(subagentId: string): Promise<boolean> {
    const id = subagentId.trim();
    if (!id || this.disposed || this.terminatedByEngine || !this.sessionId) return false;
    const target = this.transcriptIngress.findTaskBySubagentId(id);
    if (!target || TERMINAL_TASK_STATES.has(target.state)) return false;
    const res = await this.wsClient.sendControlRequest({
      type: 'task.stop',
      session_id: this.sessionId,
      agent_id: target.ownerAgentId,
      task_id: target.taskId,
    });
    if (res.code === 40401 || res.code === 40406) return false;
    if (res.code !== 0) {
      throw new KapApiError(
        res.code,
        typeof res.msg === 'string' && res.msg ? res.msg : 'task.stop failed',
        'WS',
        'task.stop',
        400,
        res.request_id,
      );
    }
    const task = kapRecord(res.task);
    const outcome = typeof task?.outcome === 'string' ? task.outcome : '';
    if (
      task?.status === 'ended' &&
      (outcome === 'completed' || outcome === 'failed' || outcome === 'timed_out' || outcome === 'lost')
    ) {
      return false;
    }
    return true;
  }

  async setGoal(objective: string): Promise<void> {
    // 同一次 profile 更新里带上 model — applyAgentConfig 先 setModel 再
    // createGoal/editGoalObjective，保证 goal driver 启动续跑回合时已绑模型。
    const busy = !!(this.active || this.bgTurn || this.compactTurn);
    const hasExistingGoal = this.lastGoal !== null;
    const existingStatus = this.lastGoalStatus;
    const existingObjective = this.lastGoal ? this.lastGoal.objective : '';
    const modelCfg: Json = this.curModel ? { model: this.curModel } : {};

    if (hasExistingGoal && existingStatus !== 'complete') {
      try {
        await this.api('POST', `/sessions/${this.sessionId}/profile`, {
          agent_config: { goal_control: 'edit', goal_objective: objective, ...modelCfg },
        });
        if (!busy) {
          if (existingStatus === 'paused' || existingStatus === 'blocked') {
            await this.controlGoal('resume');
          } else {
            await this.prompt(objective);
          }
        }
        return;
      } catch (err) {
        if (isKapApiError(err) && err.code === 40914) {
          this.lastGoal = null;
          this.lastGoalStatus = undefined;
        } else if (isKapApiError(err) && err.code === 40915) {
          if (busy) {
            throw new Error(
              L(
                '当前 Goal 已完成，请先等待当前回合结束后再设新目标',
                'The current goal is complete — wait for the current turn to finish before setting a new goal',
              ),
            );
          }
          await this.replaceCompletedGoal(objective, existingObjective, modelCfg);
          await this.prompt(objective);
          return;
        } else {
          throw err;
        }
      }
    } else if (hasExistingGoal) {
      if (busy) {
        throw new Error(
          L(
            '当前 Goal 已完成，请先等待当前回合结束后再设新目标',
            'The current goal is complete — wait for the current turn to finish before setting a new goal',
          ),
        );
      }
      await this.replaceCompletedGoal(objective, existingObjective, modelCfg);
      await this.prompt(objective);
      return;
    }

    await this.api('POST', `/sessions/${this.sessionId}/profile`, {
      agent_config: { goal_objective: objective, ...modelCfg },
    });
    // GoalBar 靠 WS `goal` 帧点亮（KAP 1.0 不再有 REST 快照可拉），不在此伪造事件。
    // kimi 的 createGoal 自身不起回合——建 goal 后把 objective 当普通 prompt 发出做 starter turn。
    if (!busy) await this.prompt(objective);
  }

  private async replaceCompletedGoal(
    objective: string,
    existingObjective: string,
    modelCfg: Json,
  ): Promise<void> {
    await this.api('POST', `/sessions/${this.sessionId}/profile`, { agent_config: { goal_control: 'cancel' } });
    try {
      await this.api('POST', `/sessions/${this.sessionId}/profile`, {
        agent_config: { goal_objective: objective, ...modelCfg },
      });
    } catch (err) {
      // create 失败但旧 goal 已被 cancel —— 尽力恢复原目标，防 UI 与引擎脱钩。
      if (existingObjective) {
        await this.api('POST', `/sessions/${this.sessionId}/profile`, {
          agent_config: { goal_objective: existingObjective },
        }).catch(() => undefined);
      }
      throw err;
    }
  }

  async controlGoal(action: GoalControlAction): Promise<void> {
    const control = action === 'clear' ? 'cancel' : action;
    const cfg: Json = { goal_control: control };
    // resume 会重启续跑回合 — 一并确保 model 绑定（同 setGoal 的理由）。
    if (action === 'resume' && this.curModel) cfg.model = this.curModel;
    try {
      // 一律只发一次：pause/clear 是纯 profile 写入；resume 虽然会起续跑回合，
      // 但服务端的 40931 是在 goal.resumeGoal() 应用完 active/paused 生命周期并
      // 发出 GoalUpdate/GoalUpdated 之后才抛的（runGate.begin），重试会重放这些
      // 生命周期事件，甚至留下 active goal 而没有续跑回合。40931/40932 原样上抛
      // 给调用方，由 emitApiError 透出，由用户决定接管/重载。
      await this.api('POST', `/sessions/${this.sessionId}/profile`, { agent_config: cfg });
    } catch (err) {
      if (isKapApiError(err) && (err.occupied || err.stale)) this.emitApiError(err);
      throw err;
    }
    if (action === 'clear') {
      this.lastGoal = null;
      this.lastGoalStatus = undefined;
      this.kernel.applyIntent({ kind: 'goal.update', goal: null });
      return;
    }
    // pause / resume 的状态由 WS `goal` 帧回推，这里不补发（避免与推送打架）。
  }

  private emitGoal(raw: Json | null | undefined): void {
    this.eventStream.emitGoal(raw);
  }

  // ------------------------------------------------------------ interaction

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    if (this.pendingApprovals.has(requestId)) {
      const selectedLabel = typeof optionId === 'string' ? this.planOptionLabels.get(requestId)?.get(optionId) : undefined;
      if (this.planOptionLabels.has(requestId) && optionId !== undefined && optionId !== 'reject') {
        this.desiredPlan = false;
        this.planActiveAck = false;
      }
      // 先 POST 成功再收卡（40001/网络失败保留卡片可重试）。
      this.respondApproval(requestId, { optionId, note, selectedLabel });
      return;
    }
    // 提问卡：待答状态、步序与作答统一由 QuestionFlowController（底层注入的 K6）维护。
    const step = this.questions.pendingStep(requestId);
    // 已结清/未知的迟到作答幂等丢弃：POST 不重复发、答案不回退（契约 521）。
    if (step === undefined) return;
    const { flow, idx } = step;
    // 回上一题：收掉当前卡（不带 optionId → 前端按取消收卡），同一 requestId
    // 重出前一题的卡；引擎侧不感知，flow 挂起等改答。首题收到回切兜底按跳过。
    if (this.questions.isBack(optionId, note)) {
      const back = this.questions.handleBack(requestId);
      if (back) {
        this.surfaceQuestionStep(back.flow, back.prevIdx);
        return;
      }
      optionId = 'skip';
    }
    const item = flow.items[idx] ?? {};
    const subId = String(item.id ?? `q${idx}`);
    const noteText = note?.trim();
    if (item.allow_other === false && noteText) {
      compatAudit.record('kimi', 'protocol-mismatch', 'question-note-rejected', { requestId, subId });
      throw new AskFreeTextUnsupportedError();
    }
    const normalized = questionAnswerInputFrom(optionId, noteText, { skipOptionId: 'skip' });
    // 关闭整卡（无选项、无自定义答案）走 dismissed，绝不能冒充 skipped。
    if (optionId === undefined && !noteText) {
      this.respondQuestion(flow, buildQuestionBody({ dismissed: true }));
      return;
    }
    // 作答先落 registry：收卡/切换题目/回合终态都从这里回带。「跳过」= 空
    // selected 的显式语义，账上仍是一条答案（不会退化成「没答」）。
    const answerInput = {
      selected: normalized.isExplicitSkip
        ? []
        : normalized.selectedRaw.filter((id) => id !== 'skip'),
      ...(noteText === undefined || noteText.length === 0 ? {} : { custom: noteText }),
    };
    flow.answers[subId] = buildQuestionAnswer(item, { optionId, note });
    if (idx + 1 < flow.items.length) {
      // 切换题目：先记账/结清并取回带载荷再收卡，然后出下一题。
      const { echo } = this.questions.recordAnswer(requestId, answerInput);
      this.kernel.applyIntent({ kind: 'permission.resolved', requestId, ...(echo ?? {}) });
      this.surfaceQuestionStep(flow, idx + 1);
      return;
    }
    // 最后一题：POST 成功前不得 resolved（失败保留最后一张卡）；成功后由
    // `resolveInteraction` 从 registry 回带作答，否则单题/末题卡会被折叠层按
    // 裸事件判成「已跳过」（kimi `f3183b76`）。
    this.questions.answerPending(requestId, answerInput);
    this.respondQuestion(flow, buildQuestionBody({ answers: flow.answers, method: 'click' }));
  }

  /**
   * 会话终态 / 换代 / 取消时收掉所有交互卡（实现见 kapInteractionResponder.cancelAll）。
   * 先把仍 pending 的提问卡结清并回带答案，保留 flows 供下方 cancelAll() 补记 markResolved 并清空。
   */
  private cancelAllInteractions(): void {
    // 逐 settled 发**裸** permission.resolved：不带 registry 里的本地 optionId/note
    // （取消不是作答，绝不能把未确认答案当成 answered 定格）。
    this.questions.settleOpen('cancel', {
      emitResolved: (state) => {
        this.kernel.applyIntent(questionResolvedEventFromState(state));
      },
      clearFlows: false,
    });
    this.interactionLifecycle.cancelAll();
    this.interactionAgentIds.clear();
    this.answeredInteractions.clear();
  }

  private surfaceApproval(item: Json): void {
    if (this.terminatedByEngine) return;
    const requestId = String(item.approval_id ?? '');
    if (!requestId || this.pendingApprovals.has(requestId)) return;
    const toolName = String(item.tool_name ?? L('工具', 'tool'));
    const action = item.action == null ? '' : String(item.action);
    const display = displaySummary(item.tool_input_display);
    const displayKind =
      item.tool_input_display != null && typeof item.tool_input_display === 'object'
        ? String((item.tool_input_display as Json).kind ?? '')
        : '';
    if (this.readOnly) {
      const decision = kimiReadOnlyApprovalDecision({ readOnly: true, toolName, displayKind });
      if (decision === 'reject') {
        log.warn('session', 'read-only tool request rejected', {
          sessionId: this.sessionId || 'kimi',
          engine: 'kimi',
          toolCategory: readOnlyToolCategory(toolName),
          reason: 'tool-deny',
        });
      }
      this.settleReadOnlyApproval(requestId, decision === 'allow');
      return;
    }
    this.pendingApprovals.add(requestId);
    this.rememberInteractionAgent(requestId, this.agentIdOf(item.agentId));
    this.flushReconcileNeeded(requestId);
    const planChoices = displayKind === 'plan_review' ? planReviewChoices(item.tool_input_display) : undefined;
    if (displayKind === 'plan_review') this.planOptionLabels.set(requestId, planChoices?.labels ?? new Map());
    // 无人值守（赛马角色会话）：自动批准，防角色会话死锁（对齐 claude
    // unattended）；引擎侧 permission_mode 尚未生效期间的最后一道保险。
    //
    // **注意（2026-10-30 收口）**：本分支只认「无人值守」，**auto/yolo 两档
    // 不得在此自动批准** —— kimi 引擎的 `dangerous-command-ask` 策略排在
    // `yolo-mode-approve` **之前**（yolo 对危险命令仍逐条 ask；auto 整条跳过
    // 守卫但禁 AskUserQuestion），故引擎在 yolo 档仍会就 `rm -rf` 等挂起审批，
    // 而那正是用户的「最后一道保险」（见 04-26 升级清单第 1 条的底线）。
    // 宿主在此静默放行 = 绕过引擎的危险命令守卫，绝不允许。
    // auto/yolo 的放行只发生在**档位热切那一刻**（见 setMode 的在途审批放行）。
    if (this.opts.unattended) {
      // plan_review 的计划全文必须先投 plan.document 再自动批准：批准后审批卡
      // 即撤，计划全文（displayBody 的 d.plan）**只存在于这张卡上** —— 交互
      // 会话靠卡片持久在流内可读，无人值守没有卡，不投就等于把方案整份丢掉。
      // 而 plan.document 正是 SessionManager.transcript 取赛马产物的通道
      //（2026-09-25 codex/opencode 同型事故：方案交卷了、赛马报「未产出内容」）。
      // 无 questionRequestId：kimi 计划无 plan_exit 挂起提问，带 id 会让手机端
      // 合成一张永不可答的评审卡（见 remoteService plan.document 分支守卫）。
      if (displayKind === 'plan_review') {
        this.desiredPlan = false;
        this.planActiveAck = false;
        const plan = displayBody(item.tool_input_display);
        if (plan) this.kernel.applyIntent({ kind: 'plan.document', turnId: this.currentTurn(), text: plan });
      }
      const title = [toolName, action, display && display.slice(0, 120)].filter(Boolean).join(' · ');
      log.debug('engine.kimi', 'unattended auto-approve (kap)', { requestId, title: title.slice(0, 80) });
      const selectedLabel = recommendedPlanLabel(planChoices?.labels);
      this.planOptionLabels.delete(requestId);
      this.respondApproval(requestId, { optionId: 'approve', selectedLabel });
      return;
    }
    const options: PermissionOptionView[] = planChoices
      ? [...planChoices.options, { optionId: 'reject', name: L('拒绝', 'Reject'), kind: 'reject_once' }]
      : [
          { optionId: 'approve', name: L('允许', 'Allow'), kind: 'allow_once' },
          { optionId: 'approve_session', name: L('本会话总是允许', 'Always allow in this session'), kind: 'allow_always' },
          { optionId: 'reject', name: L('拒绝', 'Reject'), kind: 'reject_once' },
        ];
    this.kernel.setStatus('awaiting');
    this.turnWatchdog.pause();
    this.kernel.applyIntent({
      kind: 'permission.request',
      turnId: this.currentTurn(),
      requestId,
      isQuestion: false,
      title: [toolName, action, display && display.slice(0, 120)].filter(Boolean).join(' · '),
      // 富确认正文：plan_review 计划全文 / goal_start objective / 长命令。
      body: displayBody(item.tool_input_display),
      planReview: displayKind === 'plan_review',
      toolCallId: item.tool_call_id == null ? undefined : String(item.tool_call_id),
      options,
    });
  }

  private settleReadOnlyApproval(requestId: string, allow: boolean): void {
    settleKimiReadOnlyApproval({
      requestId,
      allow,
      pendingApprovals: this.pendingApprovals,
      autoSettling: this.readOnlyAutoSettling,
      planOptionLabels: this.planOptionLabels,
      respondStrict: (id, payload) => this.interactionResponder.respondApprovalStrict(id, payload),
      releasePending: (id) => this.interactionIngress.releasePending(id),
      onFailure: () => this.failReadOnlyInteractionSettlement(),
    });
  }

  private hasBlockingQuestion(): boolean {
    const kernel = this.pipeline.question;
    for (const requestId of kernel.pendingIds()) {
      if (isBlockingInteraction(kernel.getQuestion(requestId))) return true;
    }
    return false;
  }

  /** 提问/审批共用状态口径：阻塞 → awaiting + 暂停看门狗；从阻塞升级为非阻塞 →
   *  恢复看门狗并拉回 running/idle。首次后台卡不额外发状态帧。 */
  private syncQuestionInteractionState(
    intent?: { background?: boolean; blocking?: boolean; persistence?: 'turn' | 'session' },
    transitionedToNonBlocking = false,
  ): void {
    const intentBlocking = intent === undefined ? false : isBlockingInteraction(intent);
    if (intentBlocking || this.pendingApprovals.size > 0 || this.hasBlockingQuestion()) {
      this.kernel.setStatus('awaiting');
      this.turnWatchdog.pause();
      return;
    }
    if (!transitionedToNonBlocking) return;
    this.turnWatchdog.resume();
    this.kernel.setStatus(this.active || this.bgTurn ? 'running' : 'idle');
  }

  /** 每次实际结算后立即清理本地镜像与 tombstone；重复结算保持幂等。 */
  private reconcileSettledQuestions(settled: readonly { requestId: string }[]): void {
    if (settled.length === 0) return;
    const touched = settled.map((record) => record.requestId);
    this.questions.dropSettledSteps(touched);
    const flowIds = new Set<string>();
    for (const requestId of touched) {
      const record = this.pipeline.question.getQuestion(requestId);
      if (record?.flowId !== undefined && record.status === 'settled') flowIds.add(record.flowId);
    }
    for (const qid of flowIds) {
      if (this.questions.getStepIdsForFlow(qid).length > 0) continue;
      const confirmedAnswered = this.answeredInteractions.delete(qid);
      if (!confirmedAnswered) this.interactionIngress.markResolved(qid, 'local-cancel');
      this.interactionAgentIds.delete(qid);
      this.questions.deleteFlow(qid);
    }
  }

  /** 统一解码入口：pipeline 自动结清的提问也必须即时清理，不能等待活跃 prompt 的 finally。 */
  private applyDecodeResult(result: Parameters<EngineSessionPipeline['applyDecodeResult']>[0]): void {
    const before = new Set(this.pipeline.question.pendingIds());
    this.pipeline.applyDecodeResult(result);
    const settled = [...before].filter(
      (requestId) => this.pipeline.question.getQuestion(requestId)?.status === 'settled',
    );
    this.reconcileSettledQuestions(settled.map((requestId) => ({ requestId })));
  }

  /** 活跃 prompt 的终态出口与自发回合共用同一结算和即时清理。 */
  private finalizeQuestionsOnTurnEnd(
    stopReason: string | undefined,
    turnId: number,
  ): void {
    const res = this.pipeline.settleQuestionsOnTurnEnd({
      stopReason: stopReason ?? 'cancelled',
      turnId,
      ...(stopReason === 'cancelled' || stopReason === undefined ? { userStopped: true } : {}),
    });
    this.reconcileSettledQuestions(res.settled);
  }

  /**
   * 工具调用声明的 detached（后台非阻塞）：元信息与升级全部交给 K6。
   * tool_call 或 interaction 任意先到都成立；已 settled 的卡绝不被升级复活。
   */
  private noteDetachedQuestion(toolCallId: string, interactionId?: string): void {
    const blockingFlowIds = new Set<string>();
    for (const requestId of this.pipeline.question.pendingIds()) {
      const record = this.pipeline.question.getQuestion(requestId);
      if (record?.flowId !== undefined && isBlockingInteraction(record)) {
        blockingFlowIds.add(record.flowId);
      }
    }
    const res = this.pipeline.question.submit({
      kind: 'question.control',
      op: 'upgrade-detached',
      ...(toolCallId.length > 0 ? { toolCallId } : {}),
      ...(interactionId !== undefined && interactionId.length > 0 ? { flowId: interactionId } : {}),
    });
    if (res.upgraded.length === 0) return;
    const flowIds = new Set<string>();
    for (const record of res.upgraded) {
      if (record.flowId !== undefined) flowIds.add(record.flowId);
    }
    for (const qid of flowIds) {
      const flow = this.questions.getFlow(qid);
      if (flow === undefined) continue;
      if (flow.toolCallId === undefined && toolCallId.length > 0) flow.toolCallId = toolCallId;
      for (const requestId of this.questions.getStepIdsForFlow(qid)) {
        const step = this.questions.pendingStep(requestId);
        if (step !== undefined) {
          this.surfaceQuestionStep(flow, step.idx, blockingFlowIds.has(qid));
        }
      }
    }
  }

  /** 单个提问项 → 逐问出卡。REST 列表项与 `event.question.requested` 的载荷同形
   *  （都出自 `toWireQuestion`），故两条通道共用本函数；已在册的 qid 直接跳过，
   *  推送与轮询并发到达时幂等。 */
  private adoptQuestion(item: Json): void {
    if (this.terminatedByEngine) return;
    const qid = String(item.question_id ?? '');
    if (!qid.trim() || this.questions.hasFlow(qid)) return;
    // 已收口的 flow 被服务端重放：K6 拒绝重开（无显式 reopen），宿主也不得再造卡。
    if (this.pipeline.question.getQuestion(`${qid}#0`)?.status === 'settled') return;
    const items = Array.isArray(item.questions) ? (item.questions as Json[]) : [];
    if (items.length === 0) return;
    const toolCallId =
      typeof item.tool_call_id === 'string' && item.tool_call_id.length > 0 ? item.tool_call_id : undefined;
    const agentId = this.agentIdOf(item.agent_id);
    const flow: QuestionFlow = {
      qid,
      items,
      answers: {},
      agentId,
      turnId: this.currentTurn(),
      ...(toolCallId ? { toolCallId } : {}),
    };
    this.questions.beginFlow(qid, flow);
    this.rememberInteractionAgent(qid, agentId);
    this.surfaceQuestionStep(flow, 0);
    // 步骤卡入 registry 后本地才算「有卡」，此时补触发失败工具暂存的对账。
    this.flushReconcileNeeded(qid);
  }

  private questionStepView(flow: QuestionFlow, idx: number) {
    const item = flow.items[idx] ?? {};
    const requestId = `${flow.qid}#${idx}`;
    const rawOpts = Array.isArray(item.options) ? item.options : [];
    const options: PermissionOptionView[] = rawOpts
      .map(kapRecord)
      .filter((o): o is Json => o !== undefined)
      .map((o) => ({
        optionId: String(o.id ?? ''),
        name: String(o.label ?? ''),
        kind: 'allow_once',
      }));
    options.push({ optionId: 'skip', name: L('跳过', 'Skip'), kind: 'reject_once' });
    const prefix = flow.items.length > 1 ? `(${idx + 1}/${flow.items.length}) ` : '';
    // header/body 是问题的补充说明 — 进富正文区滚动展示。
    const detail = [item.header, item.body]
      .filter((x): x is string => typeof x === 'string' && !!x.trim())
      .join('\n\n');
    return {
      requestId,
      item,
      options,
      detail,
      prefix,
      turnId: flow.turnId ?? this.currentTurn(),
    };
  }

  private buildQuestionIntent(
    flow: QuestionFlow,
    idx: number,
    view: ReturnType<KimiKapAdapter['questionStepView']>,
    opened: QuestionState,
    reopen: boolean,
  ) {
    const background = opened.background === true;
    const toolCallId = opened.toolCallId ?? flow.toolCallId;
    return {
      kind: 'permission.request' as const,
      turnId: view.turnId,
      requestId: view.requestId,
      isQuestion: true,
      // 多选题（multi_select）标记给渲染层：出复选卡，确认回 optionId 数组。
      multiSelect: view.item.multi_select === true,
      // 多问流程第 2 题起可回上一题（前端出回切按钮，应答 __back__）。
      canBack: idx > 0,
      allowFreeText: view.item.allow_other !== false,
      ...(background ? { background: true } : {}),
      blocking: opened.blocking,
      persistence: opened.persistence,
      // 普通 requested / 服务端重放一律省略；只有合法「返回上一题」才带 true。
      ...(reopen ? { reopen: true } : {}),
      // interaction.tool_call_id 的结构化关联：提问卡与派发它的 AskUserQuestion 工具卡
      // 共用同一 toolCallId（观察器按它对齐 after-tool-end 检查点；UI 不依赖该字段）。
      ...(toolCallId ? { toolCallId } : {}),
      title: `${view.prefix}${String(view.item.question ?? L('模型提问', 'Model question'))}`,
      body: view.detail || undefined,
      options: view.options,
    };
  }

  /** 逐问出卡：子问题 idx → 一张 ask_user 卡（多问时标题带 (n/N) 进度）。 */
  private surfaceQuestionStep(flow: QuestionFlow, idx: number, upgradedFromBlocking = false): void {
    if (this.terminatedByEngine) return;
    const view = this.questionStepView(flow, idx);
    const before = this.questions.getQuestion(view.requestId);
    // 开卡即入 K6（唯一权威账）。已答卡的服务端重放返回 settled → 不再发卡。
    const opened = this.questions.openStep(view.requestId, flow.qid, flow, idx, {
      multi: view.item.multi_select === true,
      options: view.options,
      ...(view.detail ? { header: view.detail } : {}),
      turnId: view.turnId,
      ...(flow.toolCallId ? { toolCallId: flow.toolCallId } : {}),
    });
    if (opened.status !== 'pending') return;
    const intent = this.buildQuestionIntent(flow, idx, view, opened, opened.reopened === true);
    this.kernel.applyIntent(intent);
    const upgradedToNonBlocking =
      upgradedFromBlocking ||
      (before !== undefined &&
        isBlockingInteraction(before) &&
        !isBlockingInteraction(intent));
    this.syncQuestionInteractionState(intent, upgradedToNonBlocking);
  }

  // -------------------------------------------------- wire / v2 ingress

  private audit(kind: string, summary: KapAuditSummary): void {
    compatAudit.record('kimi', kind as CompatAuditKind, 'kap-summary', summary);
  }

  /** meta 探测 + 两轴选路；返回是否发生逻辑换代（gen/serverId 变化）。 */
  private refreshWireProfile(server: KapServerInfo, reason: 'start' | 'reconnect'): Promise<boolean> {
    return this.wsClient.refreshWireProfile(server, reason);
  }

  private respondApproval(
    requestId: string,
    input: { optionId?: string | string[]; note?: string; selectedLabel?: string },
  ): void {
    this.interactionResponder.respondApproval(requestId, input);
  }

  private respondQuestion(flow: QuestionFlow, body: Json, answer?: KapAnswerEcho): void {
    this.interactionResponder.respondQuestion(flow.qid, body, answer);
  }

  /**
   * 按 interaction_id 收掉审批/提问全部 step（实现见 kapInteractionResponder.resolve）。
   *
   * **作答回带在这里统一兜底**：成功作答路径调用方会传 `answer`；跨宿主 ended /
   * 对账 / cancelAll 等裸收卡路径没有载荷，但 registry 里记着答案 —— 用
   * `carryBackAnswer` 补回去，生命周期叶子就不会发裸 `permission.resolved`，
   * 折叠层也就不会把已答卡落成「已跳过」（kimi `f3183b76`）。
   */
  private resolveInteraction(
    interactionId: string,
    answer?: KapAnswerEcho,
    source: KapInteractionTerminalSource = 'answered',
  ): void {
    // 只有成功 POST（answered）才允许从 registry 回带本地答案；权威 ended/对账缺席/
    // 本地取消都没有「用户已成功作答」证据，裸收卡，绝不把未确认答案冒充作答。
    const resolvedAnswer =
      source === 'answered'
        ? (answer ?? this.questions.carryBackAnswer(interactionId, `${interactionId}#`))
        : undefined;
    if (source === 'answered') this.answeredInteractions.add(interactionId);
    this.interactionLifecycle.resolve(interactionId, resolvedAnswer, source);
    this.interactionAgentIds.delete(interactionId);
  }

  /** 30min / 失败工具对账（实现见 kapInteractionResponder.reconcile）。 */
  private reconcileInteractions(onSettled?: (ok: boolean) => void): boolean {
    return this.interactionLifecycle.reconcile(onSettled);
  }

  /**
   * 工具 failed/interrupted 触发的权威对账：服务端裁决 interaction 是否仍 pending。
   * 同一代次同一 interaction 只触发一次；`gen:` 前缀让重连换代后重新获得对账机会。
   */
  private requestInteractionReconcile(interactionId: string): void {
    if (this.disposed || interactionId.length === 0) return;
    const key = `${this.wireGen}:${interactionId}`;
    if (this.reconcileTriggered.has(key) || this.reconcilePending.has(key)) return;
    // 本地还没有卡时不发请求，也**不消费**去重键：Order B（failed tool 先于
    // interaction pending）要等卡片到达后再补触发，否则这次对账永远丢失。
    const dispatched = this.reconcileInteractions((ok) => {
      this.reconcilePending.delete(key);
      // 只有成功完成有效对账才消费一次性去重键；HTTP/shape/timeout/未知 agent 失败
      // 都释放，让下次失败帧/周期对账还能重试，而不是同代永久等 30min。
      if (ok) this.rememberReconcileKey(this.reconcileTriggered, key);
    });
    if (dispatched) {
      this.rememberReconcileKey(this.reconcilePending, key);
      this.reconcileNeeded.delete(key);
    } else {
      this.rememberReconcileKey(this.reconcileNeeded, key);
    }
  }

  private agentIdOf(raw: unknown): string {
    return typeof raw === 'string' && raw.length > 0 ? raw : 'main';
  }

  private rememberInteractionAgent(interactionId: string, agentId: string): void {
    this.interactionAgentIds.delete(interactionId);
    this.interactionAgentIds.set(interactionId, agentId);
    while (this.interactionAgentIds.size > 512) {
      const oldest = this.interactionAgentIds.keys().next().value;
      if (oldest === undefined) break;
      this.interactionAgentIds.delete(oldest);
    }
  }

  private rememberReconcileKey(set: Set<string>, key: string): void {
    set.delete(key);
    set.add(key);
    while (set.size > 256) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  /** 卡片到达后补触发此前因「本地无卡」暂存的失败工具对账。 */
  private flushReconcileNeeded(interactionId: string): void {
    const key = `${this.wireGen}:${interactionId}`;
    if (!this.reconcileNeeded.has(key)) return;
    this.reconcileNeeded.delete(key);
    this.requestInteractionReconcile(interactionId);
  }

  private startTranscriptTick(): void {
    this.wsClient.startTranscriptTick();
  }

  private stopTranscriptTick(): void {
    this.wsClient.stopTranscriptTick();
  }

  private drainLedgerForGeneration(): void {
    this.subagentEvents.drainLedgerForGeneration();
  }

  private bindTranscriptTurn(
    agentId: string,
    wireTurnId: string,
    triggerPromptId?: string,
    turnOrdinal?: number,
  ): number {
    const decision = decideTranscriptTurnBinding({
      active: this.active,
      isMainAgent: agentId === KAP_MAIN_AGENT_ID,
      bindings: this.subagentEvents.turnBindings,
      nextTurnId: this.turnId,
      agentId,
      wireTurnId,
      triggerPromptId,
      engineTurnOrdinal: (id) =>
        turnOrdinal !== undefined && Number.isFinite(turnOrdinal) ? turnOrdinal : engineTurnOrdinal(id),
    });
    if (decision.activePatch && this.active) Object.assign(this.active, decision.activePatch);
    if (decision.binding) {
      this.turnId = decision.binding.nextTurnId;
      this.subagentEvents.turnBindings.set(decision.binding.key, decision.binding.localTurn);
    }
    return decision.localTurn;
  }

  /** 子代理首次开卡的历史补种（REST 单页；live 由 ingress 有界缓冲按序回放）。 */

  // ------------------------------------------------------------ WS stream

  private connectWs(): Promise<void> {
    return this.wsClient.connectWs();
  }

  private recoverColdSubscription(): Promise<void> {
    return this.wsClient.recoverColdSubscription();
  }

  private async reconcileActivePrompt(): Promise<void> {
    if (!this.active) return;
    const isSkill = this.active.promptId.startsWith('skill:');
    const key = isSkill ? this.active.enginePromptId : this.active.promptId;
    if (isSkill && !key) {
      // skill 回合既没有可用 prompt id（REST 回包不携带），turn.started 又可能整帧丢失
      //（连 enginePromptId 都拿不到）—— 上面那条 prompt 列表对账在这条路上是**死路**。
      // 改用与事件帧完全解耦的**会话状态查询**：引擎的 skill 激活接口在回合真正开跑
      // 之后才返回（服务端 `await turn.ready` 后才 reply），故回执已到（submitDone）
      // 之后 `main_turn_active === false` 即证明本回合已收尾。这是「丢帧导致卡死」的
      // 终极兜底：不依赖任何一帧，只问引擎当前状态。
      // ⚠ 必须等 submitDone：回执未回时回合还没开跑，此刻的 false 是「尚未开始」。
      if (this.active.submitDone !== true) return;
      const sess = await this.api<Json>('GET', `/sessions/${this.sessionId}`);
      if (this.isKapSessionMainTurnIdle(sess)) {
        this.active.resolve('completed');
      }
      return;
    }
    if (!key) return;
    const data = await this.api<Json>('GET', `/sessions/${this.sessionId}/prompts`);
    const activeRemote = data.active as Json | null | undefined;
    if (!activeRemote || String(activeRemote.prompt_id ?? '') !== key) {
      // ⚠ 普通回合同样可能整帧丢失（turn.started + prompt.completed 都没到，见 turn.ended
      // 注释的真机实证）：此时 prompt 列表也可能读不到活跃项。解挂前补一次会话状态
      // 复核 —— 引擎若仍在跑本回合就不能判收尾，否则会把活着的回合误杀（漏收可
      // 自愈，误收会丢结果）。读不到明确空闲信号则保持 active。
      const sess = await this.api<Json>('GET', `/sessions/${this.sessionId}`).catch(() => undefined);
      if (sess !== undefined && this.isKapSessionMainTurnIdle(sess)) {
        this.active.resolve('completed');
      }
    }
  }

  private isKapSessionMainTurnIdle(sess: Json): boolean {
    if (sess.main_turn_active === false) return true;
    return sess.activity === 'idle' || sess.activity === 'background';
  }

  private onWsMessage(msg: Json): void {
    this.wsClient.onWsMessage(msg);
  }

  /** 引擎侧归档/删除本会话：终态守卫 + 解挂在途等待（防 prompt 悬挂）。 */
  private onSessionTerminatedByEngine(archived: boolean): void {
    if (this.terminatedByEngine) return;
    this.terminatedByEngine = true;
    this.stopTranscriptTick();
    this.subscriptions.reset();
    // 终态后不再执行任何目录/配置/插件刷新（定时器可能仍在途）。
    this.wsClient.clearGlobalRefresh();
    this.turnWatchdog.disarm();
    this.interactionIngress.resetAll();
    this.transcriptIngress.resetAll();
    // 契约 202「禁止半迁移」：清空本实例的工具卡状态机（KAP 协议 diff/command 结构数据）。
    this.toolCards.clear();
    this.cancelAllInteractions();
    this.subagentEvents.terminateCleanup();
    this.eventStream.clearOnTerminate();
    if (this.curSwarm) {
      this.curSwarm = false;
      this.kernel.applyIntent({ kind: 'swarm.update', active: false });
    }
    if (this.curTower) {
      this.curTower = false;
      this.kernel.applyIntent({ kind: 'tower.update', active: false });
    }
    this.emitGoal(null);
    this.kernel.applyIntent({
      kind: 'system.notice',
      turnId: -1,
      text: archived
        ? L(
            '会话已在其他客户端归档，当前会话已停止。',
            'This session was archived in another client — the current session has stopped.',
          )
        : L(
            '会话已在其他客户端删除，当前会话已停止。',
            'This session was deleted in another client — the current session has stopped.',
          ),
    });
    if (archived) {
      this.kernel.applyIntent({
        kind: 'session.meta',
        patch: { archived: true, archivedAt: Date.now(), unread: false },
      });
    }
    // 有在途回合：resolve 等待，prompt()/runSkill() 的 finally 会发
    // turn.ended(cancelled) 并清槽；idle 由 terminatedByEngine 守卫。
    if (this.active) this.active.resolve('cancelled');
    if (this.bgTurns.size > 0) {
      const turns = [...this.bgTurns.values()];
      this.bgTurns.clear();
      for (const turn of turns) {
        this.kernel.emitTurnEnded({ turnId: turn.localTurn, stopReason: 'cancelled', backgroundPending: false });
      }
    }
    if (this.compactTurn !== undefined) {
      const local = this.compactTurn;
      this.compactTurn = undefined;
      this.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'turn-finished',
        turnId: local,
        stopReason: 'cancelled',
        backgroundKind: 'compact',
        showStats: false,
        backgroundPending: false,
        emitIdle: false,
      });
    }
    // 即使有在途回合也立即广播终态 idle：prompt()/runSkill() 的 finally 被
    // terminatedByEngine 守卫，不会再补发；不在这里发会让 UI 停在 running。
    this.kernel.setStatus('idle', archived ? 'session-archived' : 'session-deleted');
  }

  private onEvent(type: string, p: Json): void {
    if (type === 'prompt.aborted') {
      const promptId = String(p.promptId ?? '');
      if (promptId) {
        const recordIfUntracked = this.userSteerPromptIds.has(promptId);
        for (const id of this.steerAttempts.markAborted(promptId, { recordIfUntracked })) {
          this.userSteerPromptIds.delete(id);
        }
        this.pipeline.steer.cancelByEngine(promptId, { allowLateConfirm: true });
      }
    }
    this.eventStream.onEvent(type, p);
  }

  private cancelSubagentCoalescers(): void {
    this.subagentEvents.cancelSubagentCoalescers();
  }

  /** 回合收尾快照：引擎侧仍有未完结的后台工作（存活 / 已完成待接续）。 */
  private hasBackgroundPending(): boolean {
    return this.subagentEvents.hasPendingBackground();
  }

  private currentTurn(): number {
    return this.eventStream.currentTurn();
  }

  // -------------------------------------------------- 工具卡状态机接线
  // 终态只能 merge（内核件 `lifecycle/toolCardRegistry`）。kimi 的 tool.result 帧只带
  // 纯文本 output，迁移前终态帧是**从零重建**（只能靠 PendingToolCards 台账把 content
  // 补回来）——`7b50f10b` 的 diff 被冲掉就是该形态。现在开卡结构全部落在 registry，
  // 终态帧发 registry 合并后的**结构化整卡**：标题/工具名/种类/content/locations 一个
  // 不少，结构上不可能再丢。
  // 非终态补丁分两类：流式进度（tool.progress / 卡内过程流）不进 registry —— 它由渲染
  // 层折叠增量保活，终态帧不回吐过程流；语义元数据（子代理模型徽标 / 派发回执）要记，
  // 否则终态整卡会把「开卡后更新过的值」覆盖回旧值（模型徽标是最典型的）。

  private async refreshCatalog(force = false): Promise<void> {
    // 目录走宿主共享缓存（server 级、与会话无关；解析与档位合成也在宿主侧收口）：
    // 远端目录水合读的是同一份，免每会话各拉一次。force = 全局目录变更/重连时
    // 绕过 60s TTL（宿主侧 single-flight，N 个适配器只发一次 GET）。
    this.catalogEntries = await this.opts.host.fetchModelCatalog(force);
    this.modelCatalog = this.catalogEntries.map((e) => e.model);
  }

  /** `models.update` 的唯一出口 —— `catalog` 必须与 `available` 同帧下发：
   *  三处调用点各自拼装的话，漏带目录的那条路径会让选择器退回裸技术 id。 */
  private emitModels(current: string): void {
    const hostCatalog = this.opts.host.catalogEntries;
    const catalog = [...(hostCatalog ?? this.catalogEntries)];
    const available = hostCatalog?.map((entry) => entry.model) ?? this.modelCatalog;
    this.kernel.applyIntent({ kind: 'models.update', current, available, catalog });
  }

  /** skill 目录 → 斜杠菜单（commands.update，与 ACP available_commands 同位）
   *  + 本地拦截表（/name 命中则走 :activate 而非当普通正文）。 */
  private async refreshSkills(): Promise<void> {
    const rawData = await this.api<unknown>('GET', `/sessions/${this.sessionId}/skills`);
    if (this.disposed) return;
    const data = kapRecord(rawData);
    const rawSkills = Array.isArray(data?.skills) ? data.skills : [];
    const skills = rawSkills.map(kapRecord).filter((s): s is Json => s !== undefined);
    // 拦截表统一小写（引擎 normalizeSkillName 小写不敏感；prompt 拦截处同小写比对）。
    this.skillNames = new Set(skills.map((s) => String(s.name ?? '').toLowerCase()).filter(Boolean));
    this.kernel.applyIntent({
      kind: 'commands.update',
      commands: [
        { name: 'compact', description: L('压缩上下文（原生 API）', 'Compact context (native API)') },
        ...skills.map((s) => ({
          name: String(s.name ?? ''),
          description: s.description == null ? undefined : String(s.description),
        })),
      ],
    });
  }

  /** 本回合压缩卡 id（起跑/完成/取消同 id 配对；换回合重新取号）。 */
  private compactCardIdFor(): string {
    return this.eventStream.compactCardIdFor();
  }

  private async refreshStatus(): Promise<void> {
    const rawSession = await this.api<unknown>('GET', `/sessions/${this.sessionId}`);
    // 销毁后迟到响应：不得再 emit models/modes/swarm/tower/usage。
    if (this.disposed) return;
    const s = kapRecord(rawSession);
    if (!s) return;
    // KAP 1.0 的 `GET /sessions/:id` 只回会话元信息（不再带 agent_config / usage），
    // 档位与模型的权威来源是 WS `agent` feed 帧。
    const feed = this.transcriptIngress.agentFeedOf('main');
    const model = feed?.model;
    if (model != null && String(model) !== '') {
      this.curModel = String(model);
    }
    this.emitModels(this.curModel);
    const reported = reportedModesFromKapFeed(feed);
    // 初次水合无条件广播一次锚定 UI（值 = 防降级后的权威档）。
    if (!this.syncModeFromEngine(reported)) {
      this.kernel.applyIntent({ kind: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    }
    const rawSwarm = feed?.swarm_mode;
    if (typeof rawSwarm === 'boolean') {
      this.curSwarm = rawSwarm;
    }
    this.kernel.applyIntent({ kind: 'swarm.update', active: this.curSwarm });
    // 塔水合：重连/懒唤醒/冷启动后行条复位（状态类推送必须有一条补拉通道，
    // 否则切会话/重连即丢行条 —— 与影子 git 判拒同教训）。
    const rawTower = feed?.tower_mode;
    if (typeof rawTower === 'boolean') {
      this.curTower = rawTower;
    }
    this.kernel.applyIntent({ kind: 'tower.update', active: this.curTower });
    // 塔成员计数同属「状态类推送」——**必须有补拉**（F4）：`tower.members` 只在计数
    // **变化**时发，而塔成员的存活期可能横跨整个重连窗口；不在这里补一发，桌面端
    // 重连/重载后「N 在跑」归 0 而手机端（有 runtime 回落）显示正确 ⇒ 双端口径分裂。
    // 强制广播（跳过去重）：水合语义是「把权威值重新告诉 UI」，
    // 渲染层可能刚重启、内存里并没有这个值。
    this.towerBackground.refreshMembers();
    // 上下文水位与活跃 goal 都由 subscribe 后的 WS `context` / `goal` 帧复位
    // （KAP 1.0 的会话详情不再带 usage，REST goal 也已下线）。
  }

  /** 附件装配委托（私有 shim：测试仍可覆写 this.uploadFile，旧 6 例注入点继续生效）。 */
  private buildContent(text: string, attachments?: string[], spillCacheKey?: string): Promise<Json[]> {
    return this.attachments.build(text, attachments, (path) => this.uploadFile(path), spillCacheKey);
  }

  /** multipart 上传（委托 KapAttachmentAssembler；保留私有面供旧测试覆写）。 */
  private uploadFile(path: string): Promise<FileMeta> {
    return this.attachments.uploadFile(path);
  }

  /** REST 请求 + 信封解包（{code,msg,data,request_id,details}，code 0 = 成功）。 */
  private async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const info = this.requireServer();
    const res = await this.fetchImpl(`${info.origin}/api/v1${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${info.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let rawEnv: unknown;
    try {
      rawEnv = await res.json();
    } catch {
      throw new KapApiError(
        res.status,
        L(`HTTP ${res.status}（非 JSON 响应）`, `HTTP ${res.status} (non-JSON response)`),
        method,
        path,
        res.status,
      );
    }
    const env = kapRecord(rawEnv);
    if (!env) {
      throw new KapApiError(
        res.status,
        L(`HTTP ${res.status}（响应体非 JSON 对象）`, `HTTP ${res.status} (response body is not a JSON object)`),
        method,
        path,
        res.status,
      );
    }
    if (env.code !== 0) {
      throw kapErrorFromEnvelope(
        {
          code: typeof env.code === 'number' ? env.code : undefined,
          msg: typeof env.msg === 'string' ? env.msg : undefined,
          request_id: typeof env.request_id === 'string' ? env.request_id : undefined,
          details: env.details,
        },
        method,
        path,
        res.status,
      );
    }
    return env.data as T;
  }

  /** 40931 会话占用重试（1s/2s/4s，带抖动由调用方按需注入）。
   *  **只用于可安全重放的请求**：prompt / compact / fork。
   *  skill `:activate` 不在此列 —— recordActivation 先落 SkillActivated 再
   *  loop.submit，重试会留下重复激活标记；goal resume 也不在此列 —— 服务端
   *  已应用生命周期并发出 GoalUpdate/GoalUpdated 后才抛 40931，重试会重放
   *  生命周期事件；40932 也绝不重试。 */
  private async apiRetry<T>(
    method: string,
    path: string,
    body?: unknown,
    delaysMs: readonly number[] = OCCUPIED_RETRY_DELAYS_MS,
  ): Promise<T> {
    let attempt = 0;
    for (;;) {
      try {
        return await this.api<T>(method, path, body);
      } catch (err) {
        const delay = delaysMs[attempt];
        if (this.disposed || !isKapApiError(err) || !err.occupied || delay === undefined) throw err;
        log.warn('engine.kimi', 'kap session occupied — backing off', {
          sessionId: this.sessionId,
          method,
          path,
          attempt: attempt + 1,
          delayMs: delay,
          holder: err.holderLabel(),
        });
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
        if (this.disposed) throw err;
        attempt += 1;
      }
    }
  }

  /** 40931/40932 → 用户可见错误事件（prompt / runSkill / compact / fork /
   *  controlGoal 的出口）。其它错误回退既有 classifyError/errorMessage。 */
  private emitApiError(err: unknown, turnId?: number): void {
    const lock = describeSessionLockError(err);
    if (lock) {
      this.kernel.applyIntent({ kind: 'error', turnId, source: 'engine', code: lock.code, transient: false, message: lock.message });
      return;
    }
    this.kernel.applyIntent({ kind: 'error', turnId, source: classifyError(err), message: errorMessage(err) });
  }

  private requireServer(): KapServerInfo {
    if (!this.server || this.disposed) throw new Error('Kimi KAP session is not running');
    return this.server;
  }
}

// ------------------------------------------------------------------ utils

/** 权限档映射已下沉 kapCommon —— 保留同名导出兼容测试/旧 import。 */
export { mapKapPerm, mapModeToKap } from './kapCommon';

/** 结构化 ToolInputDisplay → 工具卡投影（标题/diff/位置）。
 *  非 agent_call 分支下沉 kapToolView.displayViewCore；agent_call 必须留在本文件：
 *  `captureTaskPrompt` 是子代理任务书的唯一真实捕获点（契约 189 / capability parity）。 */
function displayView(display: Json | undefined): KapToolView {
  if (display && String(display.kind ?? '') === 'agent_call') {
    // 任务书 = agent_call 的 display.prompt —— KAP 面上唯一能看到真实派发
    // 任务文本的地方（args 里没有 prompt，display 是引擎自己投射的展示块）。
    // **只在本卡自己的 display 上捕获**：swarm 的 N 个成员共享同一
    // parentToolCallId（onSubagentLifecycle 的 adopt 对 swarmIndex 非空者恒
    // false，各开 subagent:<id> 独立卡），若在 spawned 分支按父卡复制，每个
    // 成员卡都会顶着一份父级「并行调查」任务书 —— 明确禁止，故 spawned 分支
    // 不碰 taskPrompt。
    // text 与捕获的任务书**同源同规范化**：渲染层靠 `text === taskPrompt` 判定「这份
    // 文本就是任务书」（去重，不再当结果摘要重复渲染）—— 若这里写未 trim 的原文，
    // 首尾空白或超 8KB 截断后二者不等，任务书会被重复显示一遍。
    const captured = captureTaskPrompt(display.prompt);
    const content: ToolCallContent = { text: captured ? captured.taskPrompt : String(display.prompt ?? '') };
    if (captured) Object.assign(content, captured);
    // 类别徽标数据源：display.agent_name = KAP 面上的 agent 类别名（explore…）。
    const agentType = String(display.agent_name ?? '').trim();
    if (agentType) content.subagent = { ...content.subagent, agentType };
    return {
      title: `${L('子代理', 'Subagent')} ${String(display.agent_name ?? '')}`,
      toolKind: 'task',
      content,
    };
  }
  return displayViewCore(display);
}
