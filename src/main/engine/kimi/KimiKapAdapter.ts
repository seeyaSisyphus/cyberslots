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
 *  - WS 鉴权走子协议 `kimi-code.bearer.<token>`；2.5 的 transcript 帧无顶层
 *    seq/epoch，逐 agent seq 在 payload 内。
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
  SteerBoundaryNotifying,
  Swarmable,
  TelemetryReadable,
  Towerable,
} from '../EngineAdapter';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { AskFreeTextUnsupportedError } from '../askFreeTextError';
import type { BackgroundLedger } from '../backgroundLedger';
import type { ToolCardController } from '../lifecycle/toolCardController';
import {
  EngineSessionPipeline,
  TurnLifecycleKernel,
  TurnSettlementController,
  createAuthoritativeKernelModes,
  defineProtocolProfile,
  type DialectCensusSnapshot,
  type EmittedEventSink,
  type ProtocolProfile,
  type ResolvedProtocolProfile,
} from '../ir';
import { kapRecord } from './dialect/wireParse';

export const DEFAULT_KIMI_FALLBACK_PROFILE: ProtocolProfile = defineProtocolProfile({
  kernels: createAuthoritativeKernelModes(),
  background: {
    keyed: true,
    pendingChannel: true,
    pendingTtlMs: 30_000,
    retiredMax: 64,
    underflowPolicy: 'compensate',
    survivableAcrossTurnKinds: ['subagent', 'shell', 'other'],
    scenarioLifecycle: 'spontaneous-two-turn',
  },
  turnSettlement: {
    supportsSpontaneousTurns: true,
    spontaneousStopReason: 'background',
    continuationFlagMode: 'spontaneous',
    supportsNoOpReplayGuard: true,
    watchdogKillStopReason: 'cancelled',
    settleOpenQuestionsOnTurnEnd: true,
  },
  usage: {
    accountingSource: 'step-snapshot',
    rawInputIncludesCache: false,
    foldSubagentIntoParent: true,
    allowApproxFallback: false,
    contextResetOnCompaction: true,
  },
  compaction: {
    mode: 'rest-async',
    autoTriggersSpontaneousTurn: true,
    noopMeansCancel: true,
    requiresProjectionRefreshAfter: false,
    openCardMode: 'patch',
    settleCardMode: 'snapshot',
    allowStandaloneCompleted: false,
    ignoreStartedDuringActiveTurn: true,
  },
  retry: {
    ownership: 'engine-frames',
    maxEngineAttempts: 5,
    supportsCancelRetry: false,
    retryableStopReasons: ['error'],
    emitsRetryFrames: true,
    noticeMode: 'first-per-chain',
    settleOpenOnTurnEnd: false,
    defaultMaxAttempts: 5,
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
    cardMode: 'patch',
    closeDebounceMs: 0,
    splitCardsSupported: false,
    emitCancelOnInterrupt: true,
  },
  versionGates: { supportsConversationV1: true },
  versionOverrides: [{ range: '<2.6.0', patch: { versionGates: { supportsConversationV1: false } } }],
});
import { QuestionFlowController, questionAnswerInputFrom } from '../lifecycle/questionFlowController';
import { L } from '../../i18n';
import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import type { KapServerHost, KapServerInfo } from './KapServerHost';
import { displayBody, planReviewChoices, recommendedPlanLabel, recommendedPlanOptionId } from './kapApprovalDisplay';
import { KapAttachmentAssembler, type FileMeta } from './kapAttachments';
import {
  describeSessionLockError,
  errorMessage,
  KapGoalPoller,
  isKapApiError,
  KapApiError,
  kapErrorFromEnvelope,
  KapSubscriptionCoordinator,
  KapTranscriptCatchup,
  classifyError,
  mapKapPerm,
  mapModeToKap,
  mapStopReason,
  type KapAuditSummary,
  type KapContextUpdateInput,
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
import {
  engineTurnOrdinal,
  KapTranscriptIngress,
} from './kapTranscriptIngress';
import { KapTranscriptStore } from './kapTranscriptStore';
import { isKap10Version, type KapServerMeta, type KapWireProfile } from './kapWireProtocol';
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

const GOAL_POLL_INTERVAL_MS = 30_000;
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
>;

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
    Forkable,
    SessionLifecycleFacet,
    Compactable,
    Steerable,
    SteerBoundaryNotifying,
    DocumentCapable,
    Goalable,
    Swarmable,
    Towerable,
    TelemetryReadable,
    DialectCensusAware
{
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
  private sessionId = '';
  private readonly turnSettlement: TurnSettlementController;
  private disposed = false;

  private get turnId(): number {
    return this.turnSettlement.turnId;
  }

  private set turnId(n: number) {
    this.turnSettlement.syncNextTurnId(n);
  }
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
  /** 最近一次已知 Goal 快照 — KAP 1.0 下 GET /goal 404 时替代探测既有 Goal。 */
  private lastGoal: GoalInfo | null = null;
  /** 本进程观测到 GET /sessions/:id/goal 返回 404 时置位，后续跳过轮询与探测。 */
  private goalRestUnsupported = false;
  /** active goal 快照轮询定时器（见 GOAL_POLL_INTERVAL_MS 注释）。 */
  private readonly goalPoller = new KapGoalPoller({
    intervalMs: GOAL_POLL_INTERVAL_MS,
    isDisposed: () => this.disposed,
    onStart: () => log.debug('engine.kimi', 'goal snapshot polling on', { sessionId: this.sessionId, intervalMs: GOAL_POLL_INTERVAL_MS }),
    fetch: async () => {
      const snap = await this.fetchGoalSnapshot();
      if (snap) this.emitGoal(snap);
    },
  });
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
  private static nextKernelSeq = 0;

  private readonly opts: KimiKapAdapterOptions;
  /** 统一会话管线 + 生命周期内核（CanonicalFrame 校验 + 状态收敛 + 工具卡控制器 + EngineEvent 投影）。 */
  private readonly pipeline: EngineSessionPipeline;
  private readonly kernel: TurnLifecycleKernel;
  /** 工具卡状态控制器（由 `TurnLifecycleKernel` 持有）。 */
  private readonly toolCards: ToolCardController;
  /** 待答问题流与子问题卡状态控制器（`QuestionFlowController` + `QuestionRegistry`）。 */
  private readonly questions: QuestionFlowController<QuestionFlow>;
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
      profile: this.pipeline.profile.question,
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
      emitFrame: (frame) => this.kernel.applyIntent(frame),
      markResolved: (id) => this.interactionIngress.markResolved(id),
      audit: (kind, summary) => this.audit(kind, summary),
      resumeWatchdog: () => this.turnWatchdog.resume(),
      busy: () => !!(this.active || this.bgTurn),
      agentIds: () => ['main', ...this.subagentEvents.subagents.keys()],
      sessionId: () => this.sessionId,
      api: (method, path) => this.api<Json>(method, path),
    });
    this.interactionResponder = new KapInteractionResponder({
      session: () => ({ sessionId: this.sessionId }),
      post: (path, body) => this.api('POST', path, body),
      notice: (text) => this.kernel.applyIntent({ kind: 'system.notice', turnId: -1, text }),
      audit: (kind, summary) => this.audit(kind, summary),
      resolve: (id, answer) => this.resolveInteraction(id, answer),
    });
    this.mode = opts.permissionMode ?? 'default';
    this.desiredMode = this.mode;
    this.plan = opts.planMode === true;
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
      log: leafLog,
      audit,
      notice,
      requestReplay: () => this.wsClient.requestPendingInteractions(),
      surfaceApproval: (item) => this.surfaceApproval({ ...item }),
      adoptQuestion: (item) => this.adoptQuestion({ ...item }),
      resolveInteraction: (id) => this.resolveInteraction(id),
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
      resolveInteraction: (id) => this.resolveInteraction(id),
      log: leafLog,
      bindTranscriptTurn: (agentId, wireTurnId, promptId, turnOrdinal) =>
        this.bindTranscriptTurn(agentId, wireTurnId, promptId, turnOrdinal),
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
      addStepUsage: (u, opts, turnId) => this.eventStream.addStepUsage(u, opts, turnId),
      backgroundProfile: this.pipeline.profile.background,
      subagentCardProfile: this.pipeline.profile.subagentCard,
    });
    this.eventStream = new KapEventStream(
      {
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
        syncGoalPoll: (status) => this.syncGoalPoll(status),
        stopGoalPoll: () => this.stopGoalPoll(),
        isTerminated: () => this.terminatedByEngine,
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
        onUsageFrame: (frame) => this.syncUsageContext({ source: 'usage-frame', frame }),
        onSessionTerminated: (archived) => this.onSessionTerminatedByEngine(archived),
        onGenerationChanged: () => {
          this.transcriptIngress.resetAll();
          this.interactionIngress.resetAll();
          this.questions.clear();
          this.subagentEvents.drainLedgerForGeneration();
          this.subagentEvents.cancelOpenSubagentCards();
          this.subagentEvents.pendingTaskFrames.clear();
          this.subagentEvents.agentCallNames.clear();
          this.kernel.advanceEpoch();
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
    // 新一代引擎的 toolCallId 空间与旧代无关：工具卡状态机随 spawn 作废（同 claude）。
    this.toolCards.clear();
    // 提问卡 / flow 同样按代作废：旧代 requestId 不会再有事件能收卡，残留的
    // pending 会让新一轮的 id 复用串到旧答案（QuestionRegistry 的跨代不串）。
    this.questions.clear();
    this.startTranscriptTick();
    this.kernel.setStatus('starting');
    this.server = await this.opts.host.ensure();
    await this.refreshWireProfile(this.server, 'start');

    this.sessionId = await retainTowerInstanceForEngineSession(
      this.opts.cwd,
      this.opts.resumeSessionId ?? this.opts.towerRetainFromSessionId,
      await this.openSession(),
    );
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
    // Apply the client-desired mode (opts.permissionMode), not just the engine
    // status read by refreshStatus: old/resumed sessions may be manual, and this
    // is the only startup path that applies the default YOLO to a KAP session.
    const desiredMode = this.opts.permissionMode;
    if (desiredMode && desiredMode !== 'default') {
      // 失败必须留痕（此前静默 catch）：丢档零痕迹，只能直连 KAP 实测排查。
      await this.setMode(desiredMode).catch((err) => {
        const detail = isKapApiError(err) ? `${err.msg} (code ${err.code})` : errorMessage(err);
        log.warn('engine.kimi', 'startup setMode failed — session stays engine-side manual', { sessionId: this.sessionId, mode: desiredMode, detail });
        compatAudit.record('kimi', 'rejected-method', 'kap startup setMode', detail);
        this.kernel.applyIntent({
          kind: 'system.notice',
          turnId: -1,
          text: L(`启动时应用权限模式失败：${detail}`, `Failed to apply permission mode at startup: ${detail}`),
        });
      });
    }
    // plan 轴同权限档：恢复客户端期望的 plan 开关（失败必须留痕）。
    if (this.plan) {
      await this.setPlanMode(true).catch((err) => {
        const detail = isKapApiError(err) ? `${err.msg} (code ${err.code})` : errorMessage(err);
        log.warn('engine.kimi', 'startup setPlanMode failed — session stays engine-side non-plan', { sessionId: this.sessionId, detail });
        compatAudit.record('kimi', 'rejected-method', 'kap startup setPlanMode', detail);
        this.kernel.applyIntent({
          kind: 'system.notice',
          turnId: -1,
          text: L(`启动时应用计划模式失败：${detail}`, `Failed to apply plan mode at startup: ${detail}`),
        });
      });
    }

    if (!this.terminatedByEngine) this.kernel.setStatus('idle');
    return { engineSessionId: this.sessionId };
  }

  /** Resume the persisted engine session when possible, else start fresh. */
  private async openSession(): Promise<string> {
    const body: Json = { metadata: { cwd: this.opts.cwd } };
    const agentConfig: Json = {};
    if (this.opts.modelId) agentConfig.model = this.opts.modelId;
    if (this.mode !== 'default') agentConfig.permission_mode = mapModeToKap(this.mode);
    if (this.plan) agentConfig.plan_mode = true;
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
      // agent_config 可能因模型别名不合法被整体拒 — 裸建兜底。
      if (!body.agent_config) throw err;
      const sess = await this.api<Json>('POST', '/sessions', { metadata: { cwd: this.opts.cwd } });
      return String(sess.id ?? '');
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    // 销毁后不再有任何出口能收卡：未答问题必须在最外层显式结清（不悬空），
    // 已答卡按答案结算（答案不因 dispose 丢失）。
    this.questions.settleOpen('dispose');
    this.wsClient.stopTranscriptTick();
    this.subscriptions.dispose();
    this.interactionIngress.dispose();
    this.transcriptIngress.dispose();
    // 全局事件去抖定时器不随 adapter 存活 —— 销毁即清，防回调打到已销毁会话。
    this.wsClient.clearGlobalRefresh();
    this.stopGoalPoll();
    this.subagentEvents.disposeCleanup();
    // 契约 202「禁止半迁移」：先结算活跃 prompt 回合再 dispose kernel（否则 dispose
    // 会先置 disposed=true，导致 prompt continuation 的 turn.ended 被吞）。
    if (this.active) {
      const { localTurn, promptId: rawPromptId, enginePromptId, startedAt, resolve } = this.active;
      this.active = undefined;
      this.emitActivePromptEnded(localTurn, 'cancelled', startedAt);
      resolve('cancelled');
      // 尽力中止在途回合；共享 server 不归本 adapter 停。
      // ⚠ skill 槽的记账键是 'skill:<name>' 合成键，拼进 URL 只会吃 40402
      //（prompt not found）—— 有引擎真值（turn.started 带回）时用它，没有则退
      // 会话级 abort（幂等，40903 已结束静默）。
      const promptId = rawPromptId.startsWith('skill:') ? enginePromptId : rawPromptId;
      if (promptId) {
        void this.api('POST', `/sessions/${this.sessionId}/prompts/${promptId}:abort`, {}).catch(() => undefined);
      } else {
        void this.cancelSessionFallback();
      }
    }
    this.pipeline.dispose({ settleOpenTurn: false, sweepReason: false });
    this.turnWatchdog.disarm();
    this.wsClient.closeSocket();
  }

  private emitActivePromptEnded(localTurn: number, reason: string, startedAt?: number): void {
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
      this.emitActivePromptEnded(localTurn, reason, started);
    } catch (err) {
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
      this.active = undefined;
      // 回合终态出口：仍 pending 的提问卡已不可能再作答 —— 显式结清为 skipped
      // （已答的按答案结算），绝不把 pending 留给下一回合。
      this.questions.settleOpen('turn-end');
      // 回合收尾：清在途转录节流定时器（尾条不丢，见 cancelSubagentCoalescers）。
      this.cancelSubagentCoalescers();
      if (!this.disposed && !this.bgTurn && this.compactTurn === undefined && !this.terminatedByEngine) {
        this.kernel.setStatus('idle');
      }
    }
  }

  /** 看门狗火灾 = server 连续 min 分钟无本会话 WS 事件。:abort 是 fetch
   *（server 僵死时自身会挂）→ fire-and-forget；宽限未收尾重启共享 kap-server。 */
  private onTurnWatchdogFire(min: number): void {
    if (!this.active) return;
    log.warn('engine.kimi', 'turn watchdog fired — no WS activity', { idleMin: min, turnId: this.turnId, sessionId: this.sessionId });
    this.kernel.applyIntent({
      kind: 'error',
      turnId: this.turnId,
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
      turnId: this.turnId,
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
    // 先取消挂起的审批/提问 — abort 只停回合，不撤销 pending 交互的话，
    // 引擎可能继续等审批、回合迟迟不收尾（实测「停止无效」的主要形态之一）。
    for (const requestId of [...this.pendingApprovals]) {
      this.respondApproval(requestId, {});
    }
    for (const flow of [...this.questions.flowValues()]) {
      this.respondQuestion(flow, buildQuestionBody({ dismissed: true }));
    }
    this.cancelAllInteractions();
    if (this.active) {
      // skill 激活回合无 prompt id — 用会话级 abort；40903 = 已结束（幂等）静默。
      if (this.active.promptId && !this.active.promptId.startsWith('skill:')) {
        await this.api('POST', `/sessions/${this.sessionId}/prompts/${this.active.promptId}:abort`, {}).catch(
          () => undefined,
        );
      } else {
        // prompt id 尚未返回（提交请求在途）：记账补发 + 先用会话级 abort/cancel 兜底。
        this.cancelRequested = true;
        await this.cancelSessionFallback();
      }
      return;
    }
    if (this.bgTurn || this.compactTurn !== undefined) {
      await this.cancelSessionFallback();
    }
  }

  private isKap10Server(): boolean {
    return isKap10Version(this.wsClient.getServerVersion());
  }

  private supportsGoalRest(): boolean {
    return !this.goalRestUnsupported && !this.isKap10Server();
  }

  private async cancelSessionFallback(): Promise<void> {
    if (this.isKap10Server()) {
      await this.api('POST', `/sessions/${this.sessionId}:cancel`, {}).catch(() => undefined);
      return;
    }
    try {
      await this.api('POST', `/sessions/${this.sessionId}:abort`, {});
    } catch (err) {
      if (
        isKapApiError(err) &&
        (err.httpStatus === 404 || err.httpStatus === 400 || err.code === 404 || err.code === 400)
      ) {
        await this.api('POST', `/sessions/${this.sessionId}:cancel`, {}).catch(() => undefined);
      }
    }
  }

  private async fetchGoalSnapshot(): Promise<Json | null | undefined> {
    if (!this.supportsGoalRest()) return undefined;
    try {
      return await this.api<Json | null>('GET', `/sessions/${this.sessionId}/goal`);
    } catch (err) {
      if (isKapApiError(err) && (err.httpStatus === 404 || err.code === 404)) {
        this.goalRestUnsupported = true;
      }
      return undefined;
    }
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
  private syncModeFromEngine(reported: { perm?: PermissionMode; plan?: boolean }): boolean {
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

  /** Native mid-turn steer：排队 prompt + prompts:steer 并入活跃回合。 */
  async steer(text: string, attachments?: string[]): Promise<boolean> {
    if (!this.active && !this.bgTurn) return false;
    const submitted = await this.api<Json>('POST', `/sessions/${this.sessionId}/prompts`, {
      // 与 prompt 共用附件装配：图片 base64 内联、文件上传拿 file_id，
      // 失败退化路径附注——steer 注入不丢附件。
      content: await this.buildContent(text, attachments),
    });
    const promptId = String(submitted.prompt_id ?? '');
    // promptId 缺失属于异常响应：prompt 已入队、会自成一回合，消息不丢，
    // 不能再拼 [''] 调 steer（服务端必 400）。
    if (String(submitted.status ?? '') === 'queued') {
      // 回合刚结束的竞态：steer 失败时排队项会自成一回合 — 消息未丢，仍算送达。
      if (promptId) {
        await this.api('POST', `/sessions/${this.sessionId}/prompts:steer`, { prompt_ids: [promptId] }).catch((err) => {
          const detail = errorMessage(err);
          log.warn('engine.kimi', 'kap prompts:steer failed', { sessionId: this.sessionId, promptId, detail });
          compatAudit.record('kimi', 'rejected-method', 'kap prompts:steer', detail);
        });
      }
    }
    return true;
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
      this.active = active;
    });
    // 同 prompt()：WS 事件整段丢失（冷订阅窗口等）时回合仍会结束，周期性对账
    // 保证 skill 回合不会把 UI 永久钉在「执行中」（引擎侧无对应 prompt 即解挂）。
    // 间隔同 prompt() 的 15s（对齐移动端停止确认窗口）。
    const watchdog = setInterval(() => void this.reconcileActivePrompt().catch(() => undefined), 15_000);
    watchdog.unref?.();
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
      this.emitActivePromptEnded(localTurn, reason, started);
    } catch (err) {
      // 刻意不重试 :activate：recordActivation 在 loop.submit 前已派发/持久化
      // SkillActivated，重试会留下重复激活标记与遥测。占用错误只做显性化。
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
      this.active = undefined;
      // 同 prompt()：skill 回合的终态出口也必须显式结清提问卡。
      this.questions.settleOpen('turn-end');
      // 回合收尾：清在途转录节流定时器（尾条不丢，见 cancelSubagentCoalescers）。
      this.cancelSubagentCoalescers();
      if (!this.disposed && !this.bgTurn && this.compactTurn === undefined && !this.terminatedByEngine) {
        this.kernel.setStatus('idle');
      }
    }
  }

  // ----------------------------------------------------------------- goal
  // Fully native: agent-core-v2 goal service（CreateGoal/UpdateGoal 工具 +
  // goal driver 自动续跑），写路径 = profile agent_config 的 goal_objective /
  // goal_control，状态经 goal.updated 事件 + GET /sessions/{id}/goal 推拉。

  async setGoal(objective: string): Promise<void> {
    // 同一次 profile 更新里带上 model — applyAgentConfig 先 setModel 再
    // createGoal，保证 goal driver 启动初始续跑回合时 profile 已绑模型
    // （否则引擎自发回合「Model not set」，goal 建了却不跑）。
    const busy = !!(this.active || this.bgTurn || this.compactTurn);
    // 已有 goal 时 profile 面无 replace（40913 GOAL_ALREADY_EXISTS，实测）
    // —— 先 cancel 再建（对齐 codex clear+set）。但 busy 时 cancel 会连坐
    // 取消在跑回合（kimi cancelGoal 停 live turn），编辑先拦下。
    const existingSnap = await this.fetchGoalSnapshot();
    const hasExistingGoal =
      existingSnap !== undefined
        ? Boolean(existingSnap)
        : !this.supportsGoalRest() && this.lastGoal !== null;
    const existingObjective =
      existingSnap !== undefined
        ? (existingSnap ? String(existingSnap.objective ?? '') : '')
        : !this.supportsGoalRest() && this.lastGoal
          ? this.lastGoal.objective
          : '';
    if (hasExistingGoal) {
      if (busy) {
        throw new Error(L('已有进行中的 Goal，请先停止当前回合再改目标', 'A goal is already running — stop the current turn before changing it'));
      }
      await this.api('POST', `/sessions/${this.sessionId}/profile`, { agent_config: { goal_control: 'cancel' } });
    }
    const cfg: Json = { goal_objective: objective };
    if (this.curModel) cfg.model = this.curModel;
    try {
      await this.api('POST', `/sessions/${this.sessionId}/profile`, { agent_config: cfg });
    } catch (err) {
      // create 失败但旧 goal 已被 cancel —— 尽力恢复原目标（计数归零也好过
      // 「UI 回滚显示旧 goal、引擎实际已没有」的脱钩），恢复不成只能认。
      if (existingObjective) {
        await this.api('POST', `/sessions/${this.sessionId}/profile`, {
          agent_config: { goal_objective: existingObjective },
        }).catch(() => undefined);
      }
      throw err;
    }
    // WS 也会推 goal.updated — 这里主动拉一次保证 GoalBar 无空窗。拉取失败
    // 或 KAP 1.0 不支持 REST /goal 时不发事件：WS 推送会补上正确快照。
    const snap = await this.fetchGoalSnapshot();
    if (snap !== undefined) this.emitGoal(snap);
    // kimi 的 createGoal 自身不起回合（实测：设完会话一直 idle）——官方
    // kimi-web 建 goal 后把 objective 当普通 prompt 发出做 starter turn
    // （handleTurnLaunched 认领为 goal 驱动回合，之后 driver 自动续跑）。
    // busy 时不发：在跑回合已被认领，结束自会续跑。
    if (!busy) await this.prompt(objective);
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
      this.stopGoalPoll();
      this.lastGoal = null;
      this.lastGoalStatus = undefined;
      this.kernel.applyIntent({ kind: 'goal.update', goal: null });
      return;
    }
    // 同 setGoal：快照拉取失败（undefined）不发事件，避免误清 GoalBar。
    const snap = await this.fetchGoalSnapshot();
    if (snap !== undefined) this.emitGoal(snap);
  }

  private emitGoal(raw: Json | null | undefined): void {
    this.eventStream.emitGoal(raw);
  }

  private stopGoalPoll(): void {
    this.goalPoller.stop();
  }

  /** goal active 时保证轮询在跑、非 active 停止（幂等；KAP 1.0 不支持 REST /goal 时停用）。 */
  private syncGoalPoll(status: string): void {
    if (!this.supportsGoalRest()) {
      this.stopGoalPoll();
      return;
    }
    this.goalPoller.sync(status);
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
    // 提问卡：待答状态、步序与作答统一由 QuestionFlowController（底层 QuestionRegistry）维护。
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
    this.questions.settleOpen('cancel', { emitResolved: true, clearFlows: false });
    this.interactionLifecycle.cancelAll();
  }

  private surfaceApproval(item: Json): void {
    if (this.terminatedByEngine) return;
    const requestId = String(item.approval_id ?? '');
    if (!requestId || this.pendingApprovals.has(requestId)) return;
    this.pendingApprovals.add(requestId);
    const toolName = String(item.tool_name ?? L('工具', 'tool'));
    const action = item.action == null ? '' : String(item.action);
    // tool_input_display 是结构化 display 块（非纯文本）— 按 kind 摘要，
    // 直接 String() 会变 [object Object]。
    const display = displaySummary(item.tool_input_display);
    // display 块原始 kind — plan_review 需标记给渲染层（计划全文落 planDoc 卡）。
    const displayKind =
      item.tool_input_display != null && typeof item.tool_input_display === 'object'
        ? String((item.tool_input_display as Json).kind ?? '')
        : '';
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
    this.kernel.setStatus('awaiting');
    this.turnWatchdog.pause();
  }

  /** 单个提问项 → 逐问出卡。REST 列表项与 `event.question.requested` 的载荷同形
   *  （都出自 `toWireQuestion`），故两条通道共用本函数；已在册的 qid 直接跳过，
   *  推送与轮询并发到达时幂等。 */
  private adoptQuestion(item: Json): void {
    if (this.terminatedByEngine) return;
    const qid = String(item.question_id ?? '');
    if (!qid.trim() || this.questions.hasFlow(qid)) return;
    const items = Array.isArray(item.questions) ? (item.questions as Json[]) : [];
    if (items.length === 0) return;
    const flow: QuestionFlow = { qid, items, answers: {} };
    this.questions.beginFlow(qid, flow);
    this.surfaceQuestionStep(flow, 0);
  }

  /** 逐问出卡：子问题 idx → 一张 ask_user 卡（多问时标题带 (n/N) 进度）。 */
  private surfaceQuestionStep(flow: QuestionFlow, idx: number): void {
    if (this.terminatedByEngine) return;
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
    // 开卡即入 registry：待答状态单一真源，作答/收卡/终态结清都落在它上面。
    // 「回上一题」重开同一 requestId 时 open 走新代（清旧答案），不会串答。
    this.questions.openStep(requestId, flow.qid, flow, idx, {
      multi: item.multi_select === true,
      options,
      ...(detail ? { header: detail } : {}),
      turnId: this.currentTurn(),
    });
    this.kernel.applyIntent({
      kind: 'permission.request',
      turnId: this.currentTurn(),
      requestId,
      isQuestion: true,
      // 多选题（multi_select）标记给渲染层：出复选卡，确认回 optionId 数组。
      multiSelect: item.multi_select === true,
      // 多问流程第 2 题起可回上一题（前端出回切按钮，应答 __back__）。
      canBack: idx > 0,
      allowFreeText: item.allow_other !== false,
      title: `${prefix}${String(item.question ?? L('模型提问', 'Model question'))}`,
      body: detail || undefined,
      options,
    });
    this.kernel.setStatus('awaiting');
    this.turnWatchdog.pause();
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
  private resolveInteraction(interactionId: string, answer?: KapAnswerEcho): void {
    this.interactionLifecycle.resolve(
      interactionId,
      answer ?? this.questions.carryBackAnswer(interactionId, `${interactionId}#`),
    );
  }

  /** 30min 对账（实现见 kapInteractionResponder.reconcile）。 */
  private reconcileInteractions(): void {
    this.interactionLifecycle.reconcile();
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
    this.stopGoalPoll();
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
    this.kernel.applyIntent({ kind: 'models.update', current, available: this.modelCatalog, catalog: this.catalogEntries });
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
    const feed = this.transcriptIngress.agentFeedOf('main');
    const cfg = kapRecord(s.agent_config);
    const usage = kapRecord(s.usage);
    const model = cfg?.model ?? s.model ?? feed?.model;
    if (model != null && String(model) !== '') {
      this.curModel = String(model);
    }
    this.emitModels(this.curModel);
    const rawPerm = cfg?.permission_mode ?? s.permission ?? feed?.permission_mode;
    const rawPlan = cfg?.plan_mode ?? s.plan_mode ?? feed?.plan_mode;
    const reported = {
      perm: rawPerm != null ? mapKapPerm(String(rawPerm)) : undefined,
      plan: typeof rawPlan === 'boolean' ? rawPlan : undefined,
    };
    // 初次水合无条件广播一次锚定 UI（值 = 防降级后的权威档）。
    if (!this.syncModeFromEngine(reported)) {
      this.kernel.applyIntent({ kind: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    }
    const rawSwarm = cfg?.swarm_mode ?? s.swarm_mode ?? feed?.swarm_mode;
    if (typeof rawSwarm === 'boolean') {
      this.curSwarm = rawSwarm;
    }
    this.kernel.applyIntent({ kind: 'swarm.update', active: this.curSwarm });
    // 塔水合：重连/懒唤醒/冷启动后行条复位（状态类推送必须有一条补拉通道，
    // 否则切会话/重连即丢行条 —— 与影子 git 判拒同教训）。
    const rawTower = cfg?.tower_mode ?? s.tower_mode ?? feed?.tower_mode;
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
    const rawUsed = usage?.context_tokens ?? s.context_tokens;
    const rawSize = usage?.context_limit ?? s.max_context_tokens;
    this.syncUsageContext({ source: 'status', rawUsed, rawSize });
    // 活跃 goal（重连/懒唤醒后 GoalBar 复位；KAP 1.0 无 REST /goal 时跳过）。
    const goal = await this.fetchGoalSnapshot();
    // 销毁后迟到 goal 响应：不得再 emit goal.updated。
    if (this.disposed) return;
    if (goal) this.emitGoal(goal);
  }

  /** 附件装配委托（私有 shim：测试仍可覆写 this.uploadFile，旧 6 例注入点继续生效）。 */
  private buildContent(text: string, attachments?: string[]): Promise<Json[]> {
    return this.attachments.build(text, attachments, (path) => this.uploadFile(path));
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
