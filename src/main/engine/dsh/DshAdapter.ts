/**
 * DshAdapter — 每会话一个实例，驱动共享的 `dsh web` 宿主（认证 HTTP RPC +
 * /api/remote.mux 单 WS 上的 session/follow 与 $events 逻辑流），把归一化事件
 * （protocol.ts）翻译为引擎无关的 EngineEvent。协议事实全部隔离在
 * protocol.ts；本文件不含 wire 字段名。
 *
 * 关键契约（0.1.5-rc.1 源码实读，详见 protocol.ts 文件头）：
 * - 回合结束权威信号 = 会话事件 `turn/end`（session/prompt 的 RPC 响应只作
 *   准入/错误通道，回合异步跑，事件流经 follow 流推送）。
 * - 会话创建与恢复是两条路径：`session/create` 只用于**全新会话**并预分配
 *   sessionId = cyberslots 会话 id；既有会话必须先经 `session/projections`
 *   确认存在，随后直接 `session/follow` + 后续 `session/prompt`（prompt 会
 *   resolveAgent 恢复）。DSH 的 create 对已启动会话会 mint 一个新 id，拿它当
 *   resume 用会静默丢失引擎侧上下文。异 cwd 的 create 报 session/conflict，
 *   全新会话路径才换新 id（worktree 合流回源/迁移场景，历史经 SessionManager
 *   contextSeed 重播兜底）；恢复目标缺失则新建**不同 id**的替代会话并触发补种。
 * - 权限档经 Typert Remote `commands/execute` 发 `/permission <preset>`
 *  （0.1.2 起 prompt 通道不再有斜杠拦截，'/' 开头文本直接发给模型）；映射：
 *   default/auto → workspace-write（auto 由适配器对 approval 自动应答
 *   allowed-once —— preset 表没有 workspace-write+never 组合），yolo →
 *   danger-full-access（approval=never，无审批瀑布帧）。
 * - cyberslots 创建 dsh 会话时按 `opts.agentPreset` 指定 preset（standard/minimal/…；
 *   缺省由 dsh 侧 roster 默认兜底），创建后以响应实值回写 meta。Plan 轴：
 *   standard/ptc/cordis 挂载 plan-mode（`/plan` 进出 + `exit_plan_mode` 的
 *   user-questions 审批，审批卡复用 CyberSlots 的 question 流），minimal 未挂载
 *   —— 故闸口按 preset 分档（planModeSupported），适配器转发 `/plan` 命令，
 *   态经 `plan/mode` 会话事件回流；/permission 仅由权限档映射。
 * - steer 确认：prompt 必带的 requestId 落库为 user/message 事件的
 *   source.rpcId，据此发 steer.confirmed（steerConfirmable = true）。
 * - steer 撤回：受理后引擎把消息插入 next-step 并落 `agent/inbox/spliced`
 *   （`inserted[].source.rpcId` = requestId，`inserted[].id` = 收件箱项 id）；
 *   撤回 = 按该 id 发 `session/updateQueue{action:'remove'}`（见 cancelSteer）。
 * - 审批/提问 = $events 瀑布（approval/request、user-questions/request），
 *   应答 = host.respondEvent（$events/result，clientId 绑定本代事件流）；
 *   瀑布撤回（cancel 帧）与他端已答同形；WS 断连广播 eventsReset 清挂起卡，
 *   重连后服务端以新 eventId 重投。
 * - 断线续传：follow 重开即快照（records + cursor + modelSelection/contextPressure
 *   投影 + 进程内 attempt 基线），adapter 按 seq 去重补齐断档；首次订阅不回放历史
 *   （本程序自有消息存储）。contextPressure 投影顺带补发 usage.update，让恢复既有
 *   会话后的上下文占用环不必等首个回合结束。
 * - 实时正文/思考 = 进程内 assistant-stream 帧（follow 开流带
 *   assistantStream:true，帧无 seq）；持久日志只落 step 级 assistant/message，
 *   adapter 拿它的全文与 usage 对断线丢档做前缀补发（见 liveAttempt 台账）。
 */

import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';

import type {
  GoalControlAction,
  GoalInfo,
  PermissionMode,
  PermissionOptionView,
  UsageInfo,
  WorkflowRunView,
} from '@shared/types';
import { syntheticCardId } from '../toolCard';
import {
  DialectCensusTracker,
  EngineSessionPipeline,
  RetryKernelController,
  TurnLifecycleKernel,
  TurnSettlementController,
  createLegacyKernelModes,
  defineProtocolProfile,
  type DialectCensusSnapshot,
  type EmittedEventSink,
  type ProtocolProfile,
  type ResolvedProtocolProfile,
} from '../ir';

export const DEFAULT_DSH_FALLBACK_PROFILE: ProtocolProfile = defineProtocolProfile({
  kernels: createLegacyKernelModes({
    background: 'authoritative',
    turnSettlement: 'authoritative',
    usage: 'authoritative',
    compaction: 'authoritative',
    retry: 'authoritative',
    question: 'authoritative',
    subagentCard: 'authoritative',
  }),
  background: {
    keyed: true,
    pendingChannel: false,
    pendingTtlMs: 0,
    retiredMax: 64,
    underflowPolicy: 'ignore',
    survivableAcrossTurnKinds: ['subagent', 'workflow'],
    scenarioLifecycle: 'intra-or-spontaneous',
  },
  turnSettlement: {
    supportsSpontaneousTurns: true,
    spontaneousStopReason: 'background',
    continuationFlagMode: 'spontaneous',
    supportsNoOpReplayGuard: true,
  },
  usage: {
    accountingSource: 'step-snapshot',
    rawInputIncludesCache: false,
    foldSubagentIntoParent: true,
    allowApproxFallback: false,
    contextResetOnCompaction: true,
  },
  compaction: {
    mode: 'slash-execute',
    autoTriggersSpontaneousTurn: false,
    noopMeansCancel: true,
    requiresProjectionRefreshAfter: true,
    autoCardDedupMax: 16,
    openCardMode: 'patch',
    settleCardMode: 'snapshot',
  },
  retry: {
    ownership: 'engine-frames',
    maxEngineAttempts: 3,
    supportsCancelRetry: false,
    retryableStopReasons: ['error'],
    emitsRetryFrames: false,
    noticeMode: 'first-per-chain',
    settleOpenOnTurnEnd: false,
  },
  question: {
    flow: 'multi-step-form',
    settleOpenOnTurnEnd: true,
    supportsBackNavigation: false,
    defaultSkipOptionId: 'skip',
    emitResolvedOnSettleOpen: false,
    clearFlowsOnSettleOpen: true,
  },
  subagentCard: {
    cardMode: 'snapshot',
    closeDebounceMs: 0,
    splitCardsSupported: false,
  },
  versionGates: { protocolCompatible: true, nativeHandoverAvailable: true },
  versionOverrides: [
    { range: '<0.1.3-alpha.1', patch: { versionGates: { protocolCompatible: false, nativeHandoverAvailable: false } } },
    { range: '>=0.1.3-alpha.1 <0.1.5-alpha.1', patch: { versionGates: { protocolCompatible: true, nativeHandoverAvailable: false } } },
  ],
});
import type { ToolCardController } from '../lifecycle/toolCardController';
import {
  QuestionFlowController,
  questionAnswerInputFrom,
  type QuestionFlowStep,
} from '../lifecycle/questionFlowController';
import { isWorkflowToolName } from '../workflowView';
import type {
  CommandCatalogAware,
  Compactable,
  ContextWindowAware,
  Continuable,
  DialectCensusAware,
  EngineAdapter,
  Forkable,
  Goalable,
  InFlightUsageSnapshot,
  SteerCancellable,
  SteerCancelResult,
  Steerable,
  TelemetryReadable,
} from '../EngineAdapter';
import { TurnUsageAccumulator } from '../turnUsage';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { readInlineImage } from '../attachments';
import { compatAudit } from '../compatAudit';
import { classifyInboundFrame } from '../ir';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { DSH_SESSION_EVENT_CATALOG } from './dialect';
import { BackgroundLedger } from '../backgroundLedger';
import { DshSubagentBackground } from './DshSubagentBackground';
import { DshRailTasks } from './dshRailTasks';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { dshHome } from './resolveDsh';
import { probeDshSession } from './dshSessionProbe';
import { parseJsonObject } from './dshFileEdit';
import {
  decodeDshDefaultPermissionOptions,
  decodeDshErrorFrame,
  decodeDshGoalUpdateFrame,
  decodeDshModelsFrame,
  decodeDshModesFrame,
  decodeDshPermissionRequestFrame,
  decodeDshPermissionResolvedFrame,
  decodeDshPlanUpdateFrame,
  decodeDshRetryNoticeText,
  decodeDshSessionMetaFrame,
  decodeDshSessionStatusFrame,
  decodeDshSteerCancelledFrame,
  decodeDshSteerConfirmedFrame,
  decodeDshStreamDeltaFrame,
  decodeDshSubagentHydrateFrame,
  decodeDshSubagentOpenFrame,
  decodeDshToolCallFrame,
  decodeDshToolCardFrame,
  decodeDshToolResultFrame,
  decodeDshUsageFrame,
} from './dshWireDecoder';
import { requestDshContinuation } from './dshContinuation';
import { DshWorkflowCoordinator } from './dshWorkflowRun';
import { DshSubagentRuntime } from './dshSubagentRuntime';
import { DshCommandsPlugins } from './dshCommandsPlugins';
import { DshCompaction, errMsg } from './dshCompaction';
import { applyFollowSnapshot } from './dshFollowSnapshot';
import { dshPromptErrorText, queueDshPromptWithWriterRecovery } from './dshWriterRecovery';
import { DSH_CARD_IMAGE_CACHE_MAX_BYTES, dshImageRefToDataUrl, type DshCardImageFailure } from '../codec/dshCodec';
import { DshCatalogService } from './DshCatalog';
import type { DshServerHost } from './DshServerHost';

export type DshServerHostLike = Pick<
  DshServerHost,
  | 'gen'
  | 'conn'
  | 'ensure'
  | 'onExit'
  | 'onCatalogSignal'
  | 'onCommandsChanged'
  | 'onPluginsChanged'
  | 'subscribeSession'
  | 'subscribeSubagent'
  | 'respondEvent'
  | 'stop'
  | 'reclaimOrphanedServers'
>;
import {
  COMMANDS_EXECUTE_ENDPOINT,
  SESSION_PROJECTIONS_ENDPOINT,
  approvalOutcome,
  assistantChunkKeyOf,
  commandsExecuteArgs,
  dshRpc,
  isObj,
  parseCommandExecution,
  parseSessionCreated,
  parseSessionForked,
  parseSubagentDetail,
  questionCancelOutcome,
  questionOutcome,
  sessionCancelArgs,
  sessionCreateArgs,
  sessionForkArgs,
  sessionProjectionsArgs,
  sessionPromptArgs,
  sessionSelectModelArgs,
  sessionUpdateQueueArgs,
  type DshDroppedImage,
  type DshImageAttachmentRef,
  type DshModelSelection,
  type DshNormalizedEvent,
  type DshQuestion,
  type DshRpcCall,
  type DshSubagentDetail,
  type DshTokenUsage,
} from './protocol';

export interface DshAdapterOptions {
  cwd: string;
  /** cyberslots 会话 id — 预分配为 DSH sessionId（新建与重连续接同一路径）。 */
  sessionId: string;
  /** 恢复既存 DSH 会话（fork 出的 sidechat 等携引擎侧 id）— 优先于 sessionId。 */
  resumeSessionId?: string;
  /** 恢复失败静默降级（不弹引擎报错卡）。 */
  quietResumeFallback?: boolean;
  /** 复合模型 id：`provider/model`（空 = 引擎侧当前/默认模型）。 */
  modelId?: string;
  /** 思考档（reasoningEffort 独立轴，随 selectModel 下发）。 */
  effort?: string;
  permissionMode?: PermissionMode;
  /** 会话初始 Plan 态（SessionMeta.planMode 的适配器侧落点）：为 true 时
   *  start() 发 `/plan` 进入（minimal 会话由主进程闸口已兜为 false，不会到手
   *  这一路）。热切换走 setPlanMode。 */
  planMode?: boolean;
  /** agent preset（standard/minimal/…）。缺省 = 不带该字段请求，由 dsh 侧 roster
   *  默认兜底。创建成功后会以**响应里的实际解析值**回写（见 createSessionOnce）——
   *  这是「UI 显示 = 实跑值」的保证点。 */
  agentPreset?: string;
  /** 无人值守（赛马角色会话）：approval 自动 allowed-once；minimal preset
   *  只用于 Builder，写盘本就合法。ask_user 提问整批 cancel（不造假答案、
   *  防死锁，opencode 先例）。 */
  unattended?: boolean;
  /** 回合活性看门狗（分钟）：连续无 follow 事件判僵死并中止；0 = 关。 */
  turnTimeoutMin?: number;
  /** DSH_HOME 覆盖（**仅供测试注入**，与 `codec/dshCodec` 的同名 ctx 字段同义）：
   *  工具结果里的图片实体要按**引擎真正解析的那个 home** 去读；缺省 = `dshHome()`
   *  （env `DSH_HOME` > `~/.dsh`，与宿主 spawn 引擎时继承的 env 同源）。 */
  dshHome?: string;
  protocolProfile?: ResolvedProtocolProfile;
}

interface DshQuestionFlow {
  /** $events 瀑布的 eventId（应答时回显）。 */
  eventId: string;
  questions: DshQuestion[];
  answers: Array<{ id: string; selected: string[]; custom?: string }>;
  uiId: string;
}

/** 一条已受理、尚未被引擎消费的 steer（撤回台账）。
 *
 *  `engineItemId` 是 `agent/inbox/spliced.inserted[].id`（引擎收件箱项 id），也是
 *  `session/updateQueue` 的 itemId —— **不是** prompt 的 requestId。spliced 帧可能
 *  晚于 prompt 回执到达，故 `cancelSteer` 允许短暂等待（见 waitForSteerItem）。 */
interface DshPendingSteer {
  messageId: string;
  turnId: number;
  /** 引擎收件箱项 id（spliced 回填）；缺省 = 还没看到插入帧。 */
  engineItemId?: string;
  /** 等待 spliced 的唤醒口（由共享的 cancelPromise 单次挂载）。 */
  wake?: () => void;
  /** 唤醒原因：spliced 回填了 id / 已被消费 / 已撤销 / 回合收尾等不可判定。 */
  wakeReason?: 'spliced' | 'consumed' | 'cancelled' | 'unknown';
  /** 在途撤回的共享 Promise：同一 messageId 并发撤回复用同一条裁决，
   *  不覆盖 wake、也不让先到的调用方假报 unknown。 */
  cancelPromise?: Promise<SteerCancelResult>;
}

/** 无 phase 的 workflow 与 subagent 匹配常驻模块已在独立运行时模块内声明。 */
export class DshAdapter
  implements
    EngineAdapter,
    Forkable,
    Compactable,
    CommandCatalogAware,
    Steerable,
    SteerCancellable,
    Goalable,
    TelemetryReadable,
    ContextWindowAware,
    Continuable,
    DialectCensusAware
{
  readonly steerConfirmable = true;

  private sessionID = '';
  /** 当前回合的**引擎**轮次号（`turn/start.turn` 回填）。与本地 `turnId` 自增
   *  计数**不是同一口径**：恢复既有会话时引擎轮次可以远大于适配器计数，故只能用
   *  它来判「这条事件属于当前回合」。 */
  private engineTurn: number | undefined;
  /** 经 `RetryKernelController` 按 `retryId` 去重、回合边界清零的引擎重试公告状态机。 */
  private readonly retryKernel: RetryKernelController;
  private disposed = false;
  private modelId: string;
  /** 用户显式选过模型（构造入参或 setModel）—— follow 快照的 modelSelection
   *  投影不再覆盖。 */
  private explicitModel: boolean;
  private effort: string | undefined;
  private mode: PermissionMode;
  /** Plan 态（适配器权威；与引擎 `plan/mode` 事件互校准）。 */
  private planMode = false;
  /** Plan 切换串行链（防在途切换把后一次意图误判为无操作而丢弃）。 */
  private planChain: Promise<void> = Promise.resolve();
  /** server 代次绑定 — 进程更替后 prompt 前重建会话/重订阅。 */
  private boundGen = -1;
  private muxUnsub: (() => void) | undefined;
  private hostExitUnsub: (() => void) | undefined;
  private catalogUnsub: (() => void) | undefined;
  /** **首次**命令目录拉取的落地信号（U1T-1 收口，契约 203；委托 `DshCommandsPlugins` 维护）。 */
  readonly commandsReady: Promise<void>;
  /** 统一会话管线 + 生命周期内核 + 工具卡控制器（开卡与终态均传显式 mode）。 */
  private readonly pipeline: EngineSessionPipeline;
  private readonly kernel: TurnLifecycleKernel;
  readonly dialectCensus = new DialectCensusTracker('dsh');
  private readonly toolCards: ToolCardController;
  private readonly turnWatchdog: TurnWatchdog;
  private readonly turnSettlement: TurnSettlementController;
  private get turnId(): number {
    return this.turnSettlement.turnId;
  }
  private get turnHadError(): boolean {
    return this.turnSettlement.isErrorFlagged();
  }
  private get cancelRequested(): boolean {
    return this.turnSettlement.isCancelRequested();
  }
  private get turnStartedAt(): number {
    return this.turnSettlement.startedAtMs;
  }
  private get turnActive(): boolean {
    return this.turnSettlement.isTurnActive();
  }
  private lastSeq = -1;
  /** 已处理的 assistant-stream chunk 去重键（四元组见 protocol 的 assistantChunkKey）。
   *  实时帧没有 seq，同一 follow item 被传输层重放时只能靠该键识别。 */
  private readonly seenStreamChunks = new Set<string>();
  /** 本回合已收到终态的工具 callId：tool/result 先于 tool/call 的乱序不得把卡翻回
   *  in_progress（回合结束时监控会判悬挂）。 */
  private readonly terminalToolCalls = new Set<string>();
  /** 实时 attempt 台账（0.1.3 起正文/思考走进程内 assistant-stream 帧）：
   *  attemptId 换人即开新账；断线重开的基线或 step 级 settlement 按前缀比对
   *  只补缺口，重连不重复渲染。 */
  private liveAttempt: { attemptId: string; text: string; thinking: string } | undefined;
  /** 本 step 实时帧是否已报过 usage（settlement 的 usage 只在没报过时兜底）。 */
  private liveUsageSeen = false;
  /** agentPreset 投影值：**会话启动时从 follow 快照读取**，后续随 `agent-preset/selected` 变化更新。
   *  与 opts.agentPreset 同源：opts 是「期望值」，liveAgentPreset 是「引擎实跑值」。 */
  private liveAgentPreset: string | undefined;
  /** 工具结果图片的读盘结果台账（attachmentId → data URL / 失败原因）。
   *  内容寻址 ⇒ 同一 id 的字节永不改变，读一次就够；同一条结果被重投（断线补档 /
   *  用户重放历史）时不再重复读盘，也让失败在同一代内稳定（不抖成「有时有图」）。
   *  封顶 = `DSH_CARD_IMAGE_CACHE_MAX_BYTES`（**累计载荷字节**，不是条目数：单条最大
   *  约 16 MiB data URL，「64 条」名义上界 ≈1 GiB 常驻，与真实用量无关）。 */
  private readonly cardImages = new Map<string, { ok: true; dataUrl: string } | { ok: false; reason: DshCardImageFailure }>();
  /** 台账已占的载荷字节（计入 `cardImages` 里的 data URL 长度；失败条目记 0）。 */
  private cardImagePayloadBytes = 0;

  /** 回合用量账（三桶互斥 → 总上行 / 逐调用计数 / 上下文水位的唯一实现，
   *  见 `../turnUsage`）。usage chunk 每条 = 一次真实 API 调用；reasoning 不单列
   *  —— dsh TokenUsage 约定 reasoning 已折进 output，再累计会重复计数（见
   *  applyUsage）。 */
  private readonly turnUsage: TurnUsageAccumulator;
  /** 携带池：不属于任何在途回合的子代理自耗用量 ——
   *   · workflow 成员：引擎不上父流，`agent-end` / `run-end` 补读后喂这里；
   *   · 普通子代理：结算补明细时父回合已收尾，`bookChildUsage` 喂这里；
   *  由 `takeBackgroundUsage()` 交 SessionManager 冲进兜底台账（与 opencode
   *  后台子代理同一条通道）。 */
  private readonly backgroundUsage: TurnUsageAccumulator;
  /** 携带池同行的 **run 墙钟时长**（ms）：workflow 成员 token 补读落池时，其 run 的
   *  墙钟（run-end.time − run-start.time）同批累计，`takeBackgroundUsage()` 一并
   *  带出（台账行 `genMs`；契约 412 的 dsh 时长真源）。 */
  private backgroundDurationMs = 0;
  /** 最后一次 API 调用的总量（≈ 当前上下文占用；output 已含 reasoning）。 */
  private lastCallTotal = 0;
  /** request/context 事件的上下文上限（0 = 未知）。 */
  private contextMax = 0;
  /** request/context 事件的实际路由（turn.ended 的 resolvedModel）。 */
  private routed: { provider: string; model: string } | undefined;

  /** 未决审批的瀑布 eventId 集合（应答 = host.respondEvent(eventId, …)）。 */
  private readonly pendingApprovals = new Set<string>();
  /** ask_user 提问流控制器（内核件 `lifecycle/questionFlowController`）：flow / step /
   *  待答 / 已答 / 跳过 / 结清单一真源（契约 521：作答不丢）。 */
  private readonly questions: QuestionFlowController<DshQuestionFlow>;
  /** 待确认的 steer 注入台账（requestId → 预登记 messageId / 引擎收件箱项 id）。
   *  用 Map 而非单槽：连续两条 steer 可以同时在途，单槽会让先发那条的
   *  requestId 丢失（既确认不了也撤回不了）。 */
  private readonly pendingSteer = new Map<string, DshPendingSteer>();
  /** 最近一次 goal/change 快照（**适配器权威**）。续跑轮次的推进只有
   *  `user/message` 一路信号（不带 status/objective），故由适配器在此快照上
   *  推进轮次后整份发出 —— 消费端无论「合并」还是「整份替换」都能拿到正确
   *  状态（对比：只发部分字段会让整份替换式消费端把 status 抹掉）。
   *  goal 清除/完成时按事件置 null。 */
  private goalSnapshot: GoalInfo | null = null;
  /** 共享后台任务账本（契约 199）：workflow run 生命周期登记处 —— 活性守卫/双端徽标/
   *  延迟完成的唯一数据源。DSH 无「已完成待接续回合」通道（终态即完结），
   *  pendingChannel 关闭（pending 恒 0）。 */
  private readonly bg: BackgroundLedger;
  /** 台账明细镜像（rail 可展开列表）：与 `bg` 同批登记/结算，只多给双端「在跑什么」。 */
  private readonly railTasks: DshRailTasks;
  private readonly subagentBackground: DshSubagentBackground;
  private readonly subagentRuntime: DshSubagentRuntime;
  private readonly workflow: DshWorkflowCoordinator;
  private readonly compaction: DshCompaction;
  private readonly commandsPlugins: DshCommandsPlugins;
  private readonly catalog: DshCatalogService;
  private catalogModels: string[] = [];

  /** 兼容测试探针只读访问 workflow 成员 childId 集合（收口在 `DshWorkflowCoordinator`）。 */
  private get workflowChildIds(): Set<string> {
    return this.workflow.workflowChildIds;
  }

  /** 兼容测试探针只读访问 `workflowTerminalErrors`（收口在 `DshWorkflowCoordinator`）。 */
  private get workflowTerminalErrors(): Map<string, WorkflowRunView> {
    return this.workflow.workflowTerminalErrors;
  }

  private static nextKernelSeq = 0;

  constructor(
    private readonly opts: DshAdapterOptions,
    private readonly host: DshServerHostLike,
    emit: EmittedEventSink,
    catalog?: DshCatalogService,
  ) {
    this.turnUsage = new TurnUsageAccumulator({ profile: opts.protocolProfile?.usage });
    this.backgroundUsage = new TurnUsageAccumulator({ profile: opts.protocolProfile?.usage });
    this.pipeline = new EngineSessionPipeline({
      engine: 'dsh',
      sessionId: opts.sessionId ?? opts.resumeSessionId ?? `dsh:${opts.cwd}#${++DshAdapter.nextKernelSeq}`,
      emit,
      profile: opts.protocolProfile ?? DEFAULT_DSH_FALLBACK_PROFILE,
      toolCardOptions: { getCwd: () => this.opts.cwd },
    });
    this.kernel = this.pipeline.turnKernel;
    this.toolCards = this.kernel.toolCards;
    this.questions = new QuestionFlowController<DshQuestionFlow>({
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
    this.bg = new BackgroundLedger(
      { emit: (s) => this.kernel.applyIntent({ kind: 'background.status', ...s }) },
      opts.protocolProfile?.background ?? { pendingChannel: false },
    );
    this.turnSettlement = this.pipeline.settlement;
    this.railTasks = new DshRailTasks((frame) => this.kernel.applyIntent(frame));
    this.subagentBackground = new DshSubagentBackground(this.bg, this.railTasks);
    this.modelId = opts.modelId ?? '';
    this.explicitModel = this.modelId.includes('/');
    this.effort = opts.effort;
    this.mode = opts.permissionMode ?? 'default';
    this.planMode = opts.planMode === true;
    this.catalog = catalog ?? new DshCatalogService(host);
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN,
      (min) => this.onTurnWatchdogFire(min),
      () => this.onTurnWatchdogKill(),
    );
    this.subagentRuntime = new DshSubagentRuntime({
      subscribeSubagent: (parentId, childId, mode, cb) => this.host.subscribeSubagent(parentId, childId, mode, cb),
      isDisposed: () => this.disposed,
      getSessionId: () => this.sessionID,
      getTurnId: () => this.turnId,
      isTurnRunning: () => this.turnActive,
      emitToolOpen: (frame) => this.kernel.applyIntent(decodeDshToolCardFrame(frame, 'patch')),
      emitToolSettle: (frame) => this.kernel.applyIntent(decodeDshToolCardFrame(frame, 'snapshot')),
      registerBg: (id, bgOpts) => this.bg.register(id, bgOpts),
      railSubagentStart: (id, label) => this.railTasks.subagentStart(id, label),
      subagentBg: this.subagentBackground,
      addTurnUsage: (raw, accOpts) => this.turnUsage.addRaw(raw, accOpts),
      addBackgroundUsage: (raw, accOpts) => this.backgroundUsage.addRaw(raw, accOpts),
      hydrateSubagent: (childId, callId, hOpts) => this.hydrateSubagent(childId, callId, hOpts),
      subagentCardProfile: opts.protocolProfile?.subagentCard,
    });
    this.workflow = new DshWorkflowCoordinator({
      conn: () => this.host.conn(),
      isDisposed: () => this.disposed,
      getTurnId: () => this.turnId,
      emitToolUpsert: (frame, upsertOpts) => this.kernel.applyIntent(decodeDshToolCardFrame(frame), upsertOpts),
      holdTool: (key) => this.turnWatchdog.holdTool(key),
      releaseTool: (key) => this.turnWatchdog.releaseTool(key),
      registerBg: (id, bgOpts) => this.bg.register(id, bgOpts),
      settleBg: (settleOpts) => this.bg.settle(settleOpts),
      railWorkflowStart: (runId, name) => this.railTasks.workflowStart(runId, name),
      railWorkflowEnd: (runId, status) => this.railTasks.workflowEnd(runId, status),
      bookChildUsage: (childId, detail, lane) => this.subagentRuntime.bookChildUsage(childId, detail, lane),
      childTotalTokens: (childId) => this.subagentRuntime.childTotalTokens(childId),
      addBackgroundDurationMs: (ms) => {
        this.backgroundDurationMs += ms;
      },
      controlTimeoutMs: DSH_CONTROL_TIMEOUT_MS,
    });
    this.compaction = new DshCompaction({
      conn: () => this.host.conn(),
      isDisposed: () => this.disposed,
      getSessionId: () => this.sessionID,
      getTurnId: () => this.turnId,
      getLastCallTotal: () => this.lastCallTotal,
      getContextMax: () => this.contextMax,
      applyContextPressure: (used, size) => {
        this.contextMax = size;
        this.lastCallTotal = used;
        this.kernel.applyIntent(decodeDshUsageFrame(used, size));
      },
      kernelSink: this.kernel,
      ...(opts.protocolProfile?.compaction ? { compactionProfile: opts.protocolProfile.compaction } : {}),
      runSlashCommand: (line, label, cmdOpts) => this.runSlashCommand(line, label, cmdOpts),
      controlTimeoutMs: DSH_CONTROL_TIMEOUT_MS,
    });
    this.retryKernel = this.pipeline.retry;
    this.commandsPlugins = new DshCommandsPlugins({
      conn: () => this.host.conn(),
      isDisposed: () => this.disposed,
      getSessionId: () => this.sessionID,
      emitFrame: (frame) => this.kernel.applyIntent(frame),
      onCommandsChanged: (cb) => this.host.onCommandsChanged(cb),
      onPluginsChanged: (cb) => this.host.onPluginsChanged(cb),
      runCompact: () => this.compact(),
      controlTimeoutMs: DSH_CONTROL_TIMEOUT_MS,
    });
    this.commandsReady = this.commandsPlugins.commandsReady;
  }

  // ------------------------------------------------------------ lifecycle

  async start(): Promise<{ engineSessionId: string }> {
    this.kernel.applyIntent(decodeDshSessionStatusFrame('starting'));
    // 外层 deadline 兜底：host.ensure / 建会话 / 目录拉取任一挂起不永卡（超时
    // 杀宿主进程，下次操作懒重启 — opencode 先例）。
    return withDeadline(
      this.startInner(),
      DSH_START_DEADLINE_MS,
      () => {
        this.host.stop();
        return new Error(
          L(
            `dsh 启动超时（${DSH_START_DEADLINE_MS / 1000}s），已重启服务，请重试`,
            `dsh startup timed out (${DSH_START_DEADLINE_MS / 1000}s), server restarted - please retry`,
          ),
        );
      },
    );
  }

  private async startInner(): Promise<{ engineSessionId: string }> {
    // 新一代引擎的 toolCallId 空间与旧代无关：主工具卡状态机随 spawn 作废
    // （对齐 claude/kimi/codex 的 start() 清账点；跨代迟到终态走 openAndSettle 单帧兜底）。
    this.toolCards.clear();
    await this.host.ensure();
    this.hostExitUnsub = this.host.onExit(() => {
      if (this.disposed) return;
      // server 进程退出 = 全部在途 workflow run 陪葬（永无 run-end）：账本归零广播，
      // 对齐 claude handleProcessExit 的收敛纪律（alive 残留会把活性守卫永久卡住）。
      this.subagentBackground.rollback();
      if (this.turnActive) {
        this.kernel.applyIntent(
          decodeDshErrorFrame({
            source: 'engine',
            code: 'server-exited',
            transient: true,
            message: L('dsh server 进程退出，当前回合中断（下次发送自动重启续接）', 'dsh server exited — current turn interrupted (auto-restarts on next send)'),
          }),
        );
        this.kernel.applyIntent(decodeDshSessionStatusFrame('error', 'server-exited'));
        this.finishTurn(this.cancelRequested ? 'cancelled' : 'error');
      } else {
        this.kernel.applyIntent(decodeDshSessionStatusFrame('closed', 'server-stopped'));
      }
    });

    // 模型目录 best effort（只服务选择器列表，不阻断启动）。就绪即拉可能是
    // provider 未落位的残版 —— 订阅目录失效重拉广播，落位后自动补全。
    this.catalog.get().then((c) => {
      this.catalogModels = c.models.map((m) => m.slug);
      this.emitModels();
    }).catch(() => undefined);
    this.catalogUnsub?.();
    this.catalogUnsub = this.catalog.onUpdated((c) => {
      if (this.disposed) return;
      this.catalogModels = c.models.map((m) => m.slug);
      this.emitModels();
    });

    // 恢复与会话创建是两条**不同**的 DSH 路径：
    // - 已有会话：直接 follow + 后续 prompt（prompt 会 resolveAgent 并恢复）；
    // - 只有确认不存在时才 session/create（DSH 对已启动会话会新建一个 id）。
    // `session/projections` 是存在性探针；探针失败绝不降级为 create（那会把
    // “读不到状态”误判成“会话不存在”，继而静默丢上下文）。
    const resumeId = this.opts.resumeSessionId;
    let sid: string;
    if (resumeId) {
      if (await this.sessionExists(resumeId)) {
        log.info('dsh', 'resume target exists — reusing without session/create', { sessionId: resumeId });
        sid = resumeId;
      } else {
        // 恢复目标确实不存在（宿主数据目录已换等）：必须换一个**全新 id**。
        // 若仍拿旧 id create，SessionManager 会看到 prior === new 而误以为恢复成功，
        // 本地历史不会补种 —— 这正是长期「无声失忆」的来源。
        if (!this.opts.quietResumeFallback) {
          this.kernel.applyIntent(
            decodeDshErrorFrame({
              source: 'engine',
              message: L('会话恢复失败，已新建会话继续（历史上下文不在引擎侧）', 'Session resume failed — started a new session (history context is not engine-side)'),
            }),
          );
        }
        log.warn('dsh', 'resume target missing — creating a fresh session id', { staleSessionId: resumeId });
        sid = await this.createReplacementSession(true);
      }
    } else {
      // 全新会话（无 resume 目标）：此时才允许 create。注意这里**不能**先探针再复用：
      // SessionManager 在 cwd 绑定的会话目录变化时会主动不传 resumeSessionId，目的正是
      // 要求新开一个引擎会话；若探到旧 id 仍存在就复用，会把会话拉回旧 cwd。
      sid = await this.createFreshSession(this.opts.sessionId, true);
    }
    if (!sid) throw new Error(L('dsh 建会话失败', 'dsh session creation failed'));
    this.sessionID = sid;
    this.subscribe();
    // 首订建立即广播归零：清掉 SessionManager 镜像里上一代适配器的残留计数
    //（本实例账本计数为零，但镜像只认事件流、不认实例更替）。同代 follow 重连
    // 不归零 —— 断档补齐后 run-end 仍会到达，计数保持有效。
    this.subagentBackground.rollback();

    // 模型绑定：显式 slug → selectModel（effort 随绑）；否则采用目录默认路由
    // （follow 快照的 modelSelection 投影到达后再精化）。
    if (this.explicitModel) {
      await this.applySelectModel(this.modelId, this.effort).catch(() => undefined);
    } else {
      await this.adoptCurrentModel().catch(() => undefined);
    }
    this.emitModels();

    // 权限档断言：失败留痕不阻断（兜底 = 权限卡照弹）。
    await this.assertPermissionPreset();

    // 初始 Plan 态：SessionMeta.planMode 经 opts 带到这里 —— 引擎侧尚未进 Plan，
    // 缺一条 /plan 就会「UI 显示 plan、模型实际未在计划态」。失败只剥离态不阻断
    //（runSlashCommand 已记 compatAudit；minimal 不会到手这一路，见闸口）。
    if (this.planMode) {
      const ok = await this.applyPlanMode(true).catch(() => false);
      if (!ok) this.planMode = false;
    }

    this.kernel.applyIntent(decodeDshModesFrame(this.mode, this.planMode));

    // 命令与插件目录订阅 + 首轮健康检查（收口在 DshCommandsPlugins）。
    await this.commandsPlugins.startSignals();

    this.kernel.applyIntent(decodeDshSessionStatusFrame('idle'));
    return { engineSessionId: this.sessionID };
  }

  async dispose(): Promise<void> {
    // 在途回合必须在置 disposed 前按正常收尾路径结清：finishTurn 会 emit 唯一的
    // turn.ended(cancelled) 并结算 prompt（旧实现在末尾直接 turnDone() 只解挂
    // Promise、不产终态，monitor 会永久看到 open turn）。cancelRequested 同时置位，
    // 让 finishTurn 的 cancelPendingSteers 结清 steer 台账。
    if (this.turnActive) {
      this.turnSettlement.submit({ kind: 'turn.settlement', op: 'cancel-requested' });
      this.finishTurn('cancelled');
    }
    this.disposed = true;
    // 携带池残留（workflow 成员用量未被任何冲账口取走）—— 如实记审计，绝不静默消失：
    // SessionManager 的 close/rehome/退出路径都会在 dispose 前 `takeBackgroundUsage()`，
    // 走到这里还有残量说明那条路没接上，用户在「引擎兼容性诊断」里能看到它。
    const leftoverBg = this.backgroundUsage.peek();
    if (leftoverBg && (leftoverBg.inputTokens || leftoverBg.outputTokens || leftoverBg.cachedInputTokens)) {
      compatAudit.record(
        'dsh',
        'usage-dropped',
        `subagent/workflow usage dropped at dispose: in=${leftoverBg.inputTokens} out=${leftoverBg.outputTokens} cached=${leftoverBg.cachedInputTokens}`,
      );
      log.warn('dsh', 'subagent/workflow background usage dropped at dispose (not flushed to ledger)', {
        sessionId: this.sessionID,
        input: leftoverBg.inputTokens,
        output: leftoverBg.outputTokens,
        cached: leftoverBg.cachedInputTokens,
      });
    }
    this.subagentBackground.dispose();
    this.subagentRuntime.disposeAll();
    this.workflow.clearGenerationUsage();
    this.muxUnsub?.();
    this.muxUnsub = undefined;
    this.hostExitUnsub?.();
    this.hostExitUnsub = undefined;
    this.catalogUnsub?.();
    this.catalogUnsub = undefined;
    this.commandsPlugins.dispose();
    this.pendingApprovals.clear();
    this.questions.clear();
    this.workflow.clearViewsAndPending();
    // goal 快照不跨适配器实例存活：新实例的首订会回放快照里的 goal 事件重建
    //（见 followSnapshot 分支的首订例外 —— 不回放则重启后 goal 显示与「停止即暂停」
    // 双双失效）。
    this.goalSnapshot = null;
    this.turnWatchdog.disarm();
    // 会话销毁：主工具卡状态机与内核同组作废（dispose 不广播收卡，与子代理/工作流卡同口径；
    // 对齐 claude/kimi/codex 的 dispose 清账点）。
    this.pipeline.dispose({ settleOpenTurn: false, sweepReason: false });
    // 共享 server 不杀 —— host 生命周期由主进程退出流程管理。
  }

  // ------------------------------------------------------------- actions

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    await this.ensureLive();
    if (effort && effort !== this.effort) {
      // effort 是 DSH 的 selectModel 独立轴：先热切换再发（失败不阻断 ——
      // 适配器按旧档继续，引擎侧会用路由默认档）。
      await this.applyEffort(effort).catch(() => undefined);
    }
    const content = this.buildContent(text, attachments);
    await this.runTurn(content);
  }

  /**
   * 原生「继续生成」：向引擎发**空 content** 的 `session/prompt`，续跑上一回合
   * 失败且可续的请求（dsh 0.2.2-rc.1 的 `conversationContinuation` 投影）。
   *
   * 先读一次 `session/projections` 判定资格：不可续（null / 缺键 / 旧引擎）时
   * **不起回合**、直接返回 false，调用方回落文本「继续」。资格成立后 `runTurn([])`
   * 异步跑完整回合 —— 本方法**不 await 回合结束**（与 prompt 的 ack 语义一致，
   * UI 由 `turn.started` / `turn.ended` 驱动），避免 IPC 被整回合阻塞。
   *
   * 资格判据只认服务端投影：引擎还要求「会话空闲 + 无待消费输入 + 失败码属于
   * 可续集合」，这些由服务端在 prompt 准入时再校验；本端预检只做「值在场」，
   * 不复制那套业务规则。
   */
  async continueTurn(): Promise<boolean> {
    await this.ensureLive();
    return requestDshContinuation({
      conn: () => this.host.conn(),
      sessionId: this.sessionID,
      turnRunning: () => this.turnActive,
      runTurn: (content) => this.runTurn(content),
      timeoutMs: DSH_CONTROL_TIMEOUT_MS,
      onError: (err) => log.warn('dsh', 'continueTurn failed', { sessionId: this.sessionID, err: errMsg(err) }),
    });
  }

  /** steer 注入在途回合；无在途回合返回 false（SessionManager 改走排队）。 */
  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    if (!this.turnActive || !this.sessionID) return false;
    const conn = this.host.conn();
    if (!conn) return false;
    const content = this.buildContent(text, attachments);
    // steer 确认靠 user/message 事件回显的 requestId 对上预登记；撤回靠后续
    // agent/inbox/spliced 把 requestId 映射到引擎收件箱项 id。
    const requestId = randomUUID();
    if (messageId) this.pendingSteer.set(requestId, { messageId, turnId: this.turnId });
    const call = await dshRpc(conn, 'session/prompt', sessionPromptArgs(requestId, this.sessionID, 'steer', content), DSH_CONTROL_TIMEOUT_MS);
    if (!call.ok) {
      this.pendingSteer.delete(requestId);
      const message = 'transport' in call ? call.transport : call.error.message;
      log.warn('dsh', 'steer rejected', { sessionId: this.sessionID, message });
      return false;
    }
    return true;
  }

  /**
   * 撤回一条已被受理、尚未被消费的 steer（「引导中」撤回）。
   *
   * 坐标来自 `agent/inbox/spliced`：引擎受理 steer 时把消息插入 next-step 并回显
   * `inserted[].source.rpcId`（= prompt requestId）与 `inserted[].id`（引擎收件箱
   * 项 id）。撤回 = `session/updateQueue{itemId, action:{kind:'remove'}}`。
   *
   * 结果契约：
   *  · `'cancelled'` —— remove 成功；清本端登记并 emit `steer.cancelled`(reason:'user')；
   *  · `'consumed'`  —— 引擎报 `session/queue-item-not-found`（项已被回合取走），
   *                    或本端已无该条登记（已确认消费/从未投递）；**不清登记**
   *                    （若有），等 user/message 回显（或回合收尾）收口；
   *  · `'unknown'`   —— 等待 spliced 超时 / 协议或传输错误。
   *                    绝不谎报成功，也绝不本地删项。
   */
  async cancelSteer(messageId: string): Promise<SteerCancelResult> {
    let requestId: string | undefined;
    let pending: DshPendingSteer | undefined;
    for (const [rid, entry] of this.pendingSteer) {
      if (entry.messageId === messageId) {
        requestId = rid;
        pending = entry;
        break;
      }
    }
    // 登记不存在 = 本端已无法定位该 steer（多半是 user/message 已确认消费并
    // 清账，或从未登记）：两种情形都不可再撤回。与 claude/opencode 同口径返回
    // 'consumed' —— 渲染层提示「已进入当前回合，无法撤回」，而不是「撤回失败，
    // 请稍后重试」诱导用户做无用重试。
    if (!pending || requestId === undefined) {
      log.info('dsh', 'cancelSteer: no pending steer registered', { sessionId: this.sessionID, messageId });
      return 'consumed';
    }

    // 双击/双端并发撤回同一条：复用同一在途裁决。否则第二次调用会在
    // waitForSteerItem 覆盖 pending.wake，先发起的调用只能等满超时假报 unknown。
    if (pending.cancelPromise) return pending.cancelPromise;
    const run = this.runCancelSteer(requestId, pending);
    pending.cancelPromise = run;
    try {
      return await run;
    } finally {
      if (pending.cancelPromise === run) pending.cancelPromise = undefined;
    }
  }

  /** cancelSteer 的实际流程（并发调用共享同一条 Promise）。 */
  private async runCancelSteer(requestId: string, pending: DshPendingSteer): Promise<SteerCancelResult> {
    const messageId = pending.messageId;
    // spliced 帧可能晚于 prompt 回执：短暂等待它回填 engineItemId。等待期内的
    // user/message（消费确认）或 canceled spliced（引擎撤销）会提前唤醒并给出结论。
    if (!pending.engineItemId) {
      const outcome = await this.waitForSteerItem(pending, DSH_STEER_SPLICE_WAIT_MS);
      if (outcome === 'consumed') return 'consumed';
      if (outcome === 'cancelled') return 'cancelled';
      if (outcome !== 'spliced') return 'unknown';
    }
    const itemId = pending.engineItemId;
    if (!itemId) return 'unknown';

    const conn = this.host.conn();
    if (!conn) return 'unknown';
    let call: DshRpcCall;
    try {
      call = await dshRpc(
        conn,
        'session/updateQueue',
        sessionUpdateQueueArgs(this.sessionID, itemId, { kind: 'remove' }),
        DSH_CONTROL_TIMEOUT_MS,
      );
    } catch (err) {
      log.warn('dsh', 'cancelSteer failed', { sessionId: this.sessionID, messageId, err: errMsg(err) });
      return 'unknown';
    }
    if (call.ok) {
      this.pendingSteer.delete(requestId);
      this.kernel.applyIntent(decodeDshSteerCancelledFrame(messageId, 'user'));
      return 'cancelled';
    }
    // 项已不在待处理队列 = 已被当前回合取走（或已被引擎丢弃）：撤回失败，如实报
    // consumed。登记保留给 user/message / 回合收尾收口（不在这里假装成功）。
    if (!('transport' in call) && call.error.code === 'session/queue-item-not-found') return 'consumed';
    const detail = 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`;
    log.warn('dsh', 'cancelSteer failed', { sessionId: this.sessionID, messageId, detail });
    return 'unknown';
  }

  /** 等 spliced 回填 engineItemId（或提前得到消费/撤销结论）；超时返回 unknown。 */
  private waitForSteerItem(
    pending: DshPendingSteer,
    timeoutMs: number,
  ): Promise<'spliced' | 'consumed' | 'cancelled' | 'unknown'> {
    if (pending.engineItemId) return Promise.resolve('spliced');
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let wake: () => void;
      const finish = (reason: 'spliced' | 'consumed' | 'cancelled' | 'unknown'): void => {
        if (timer !== undefined) clearTimeout(timer);
        if (pending.wake === wake) pending.wake = undefined;
        resolve(reason);
      };
      wake = (): void => finish(pending.wakeReason ?? 'unknown');
      pending.wake = wake;
      timer = setTimeout(() => finish('unknown'), timeoutMs);
    });
  }

  /**
   * `agent/inbox/spliced` → steer 台账。
   *
   * · 插入帧（`target:'next-step'`）：`inserted[].source.rpcId` 对上在途 steer 的
   *   requestId → 记下 `inserted[].id`（updateQueue 的 itemId 真源），并唤醒
   *   cancelSteer 的 spliced 等待窗口。
   * · 丢弃帧（`outcome:'canceled'` + `target:'next-step'`，取消回合会清空该队列）：
   *   载荷**不携被移除项身份**（removedCount 无 id），只能 best-effort 把所有仍
   *   待确认的 steer 都当成被引擎撤销 —— 如实发 `steer.cancelled`(reason:'engine')，
   *   让渲染层清「引导中」标记并保留队列项（绝不静默吞掉）。
   *
   * next-turn 帧不参与：撤回只针对已受理进当前回合的 steer。
   */
  private applyInboxSpliced(evt: Extract<DshNormalizedEvent, { kind: 'inboxSpliced' }>): void {
    if (evt.target !== 'next-step') return;
    if (evt.outcome === 'canceled') {
      this.cancelPendingSteers();
      return;
    }
    for (const inserted of evt.inserted) {
      if (!inserted.rpcId) continue;
      const pending = this.pendingSteer.get(inserted.rpcId);
      if (!pending) continue;
      pending.engineItemId = inserted.id;
      pending.wakeReason = 'spliced';
      pending.wake?.();
    }
  }

  private cancelPendingSteers(): void {
    for (const [requestId, pending] of [...this.pendingSteer]) {
      this.pendingSteer.delete(requestId);
      pending.wakeReason = 'cancelled';
      pending.wake?.();
      this.kernel.applyIntent(decodeDshSteerCancelledFrame(pending.messageId, 'engine'));
    }
  }

  async cancel(): Promise<void> {
    if (!this.sessionID) return;
    this.turnSettlement.submit({ kind: 'turn.settlement', op: 'cancel-requested' });
    // 挂起审批/提问先拒掉：取消后引擎不再等待应答（opencode 先例）。
    for (const eventId of [...this.pendingApprovals]) this.answerPermission(eventId);
    for (const requestId of this.questions.pendingIds()) this.answerPermission(requestId);
    const conn = this.host.conn();
    if (!conn) return;
    await dshRpc(conn, 'session/cancel', sessionCancelArgs(this.sessionID), DSH_CONTROL_TIMEOUT_MS)
      .catch(() => undefined);
  }

  async setModel(modelId: string): Promise<void> {
    // DSH 有会话级热切换端点（opencode 无 —— 那里只记档等下条 prompt）。
    // **先下发再落本地态**：0.2.1-alpha.4 起 `session/selectModel` 会以
    // MODEL_SWITCH_COMPACTION_FAILED 等业务错误拒绝（目标容量不可解析 / 预算无效 /
    // 压缩降不到阈值）。旧写法先乐观写 modelId + emitModels、失败只吞日志 —— 界面
    // 显示新模型而引擎仍跑旧路由；且 SessionManager 的 desiredModel 改写会把失败期
    // 间的任何 models.update 再顶回新值。这里失败原样上抛：SessionManager 回滚 meta，
    // 渲染层回滚选择器并弹 Toast；本地态保持旧值。
    if (this.sessionID && modelId.includes('/')) {
      await this.applySelectModel(modelId, this.effort);
    }
    this.modelId = modelId;
    this.explicitModel = modelId.includes('/');
    this.emitModels();
  }

  async setMode(mode: PermissionMode): Promise<void> {
    this.mode = mode;
    this.kernel.applyIntent(decodeDshModesFrame(mode, this.planMode));
    await this.assertPermissionPreset();
    // auto/yolo 自动应答全部挂起审批（yolo 的 never 策略下本不会有新审批帧）。
    if (mode === 'auto' || mode === 'yolo') {
      for (const id of [...this.pendingApprovals]) this.answerPermission(id, 'once');
    }
  }

  /** Plan 开关热切换：发 `/plan` / `/plan off` 并落适配器权威态。
   *  失败时抛错（渲染层 toast）且**不**翻本地态 —— UI 保持旧的一致态。
   *  minimal 会话此路不会被调用（主进程闸口已把请求压为 false）。
   *
   *  **串行化**：命令 RPC 在途时若再来一次切换，按「旧态」比较会误判为无操作而
   *  把这次意图整个丢掉（开在途时点关 → `want=false` 等于旧 `planMode=false` →
   *  静默 return，用户看到的关没发生）。故每次切换链在 `planChain` 上排队，
   *  比较基准是**队首执行时**的本地态。 */
  async setPlanMode(active: boolean): Promise<void> {
    const run = async (): Promise<void> => {
      const want = active === true;
      if (want !== this.planMode) {
        await this.applyPlanMode(want);
        this.planMode = want;
      }
      this.kernel.applyIntent(decodeDshModesFrame(this.mode, this.planMode));
      await this.assertPermissionPreset();
    };
    const next = this.planChain.then(run, run);
    // 链尾吞掉拒绝（否则一次失败会把后续所有切换连带 reject）：调用方仍从
    // `next` 拿到真实拒绝去 toast。
    this.planChain = next.catch(() => undefined);
    await next;
  }

  /** `/plan`（进）或 `/plan off`（出）；未挂载时抛「未注册」文案（极简模式
   *  不含 plan 模式 —— 与 /compact 同口径）。 */
  private async applyPlanMode(want: boolean): Promise<true> {
    await this.runSlashCommand(want ? '/plan' : '/plan off', '/plan', {
      notFound: L('当前 dsh 模式未挂载 /plan（极简模式不含 plan 模式）', 'This dsh mode has no /plan (minimal does not include plan mode)'),
    });
    return true;
  }

  /** Native fork（服务端复制历史前缀）— sidechat 直接续接。 */
  async fork(): Promise<{ engineSessionId: string } | null> {
    const conn = this.host.conn();
    if (!conn) return null;
    try {
      const call = await dshRpc(conn, 'session/fork', sessionForkArgs(this.sessionID), DSH_CONTROL_TIMEOUT_MS);
      if (!call.ok) {
        compatAudit.record('dsh', 'rejected-method', 'session/fork', 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`);
        return null;
      }
      const id = parseSessionForked(call.value);
      return id ? { engineSessionId: id } : null;
    } catch {
      return null;
    }
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    // 用户应答 = 离开等待态：恢复看门狗计时（opencode 同规）。
    this.turnWatchdog.resume();

    // ask_user 提问流。
    const step = this.questions.pendingStep(requestId);
    if (step) {
      this.answerQuestionStep(step, optionId, note);
      return;
    }
    // 审批应答：optionId 'once' → allowed-once，其余（含缺省）→ rejected。
    if (!this.pendingApprovals.has(requestId)) return;
    this.pendingApprovals.delete(requestId);
    const outcome = optionId === 'once' ? 'allowed-once' as const : 'rejected' as const;
    void this.host.respondEvent(requestId, approvalOutcome(outcome))
      .then((r) => {
        if (!r.ok) compatAudit.record('dsh', 'rejected-method', 'respond(approval)', r.reason ?? 'unknown');
      })
      // 传输层抛错此前**完全不可见**（协议拒绝已留痕、链路失败没有）——
      // 厂商断连/进程更替时应答静默丢失，引擎永久停在等授权。
      .catch((err) => compatAudit.record('dsh', 'rejected-method', 'respond(approval)', err instanceof Error ? err.message : String(err)));
    this.kernel.applyIntent(decodeDshPermissionResolvedFrame(requestId, optionId, note?.trim()));
    if (this.turnActive) this.kernel.applyIntent(decodeDshSessionStatusFrame('running'));
  }

  // -------------------------------------------------------------- events

  private subscribe(): void {
    this.muxUnsub?.();
    this.muxUnsub = this.host.subscribeSession(this.sessionID, (evt) => this.onEvent(evt));
    this.boundGen = this.host.gen;
  }

  /** prompt 前置：server 代次变了（崩溃重启）→ 重建会话 + 重订阅 + 重断言。 */
  private async ensureLive(): Promise<void> {
    await this.host.ensure();
    if (this.host.gen === this.boundGen) return;
    if (this.boundGen !== -1) this.kernel.advanceEpoch();
    // 同一会话在新 server 进程中仍存在时，**只重订阅**，绝不 session/create。
    // 确实不存在才换全新 id，并显式告知 SessionManager“引擎侧历史已丢、需补种”。
    const previousSessionId = this.sessionID;
    if (!(await this.sessionExists(previousSessionId))) {
      const sid = await this.createReplacementSession(true);
      if (!sid) throw new Error(L('dsh 会话恢复失败且无法新建替代会话', 'dsh session resume failed and no replacement session could be created'));
      this.sessionID = sid;
      log.warn('dsh', 'session disappeared across server generations — created a fresh session with seeded history pending', {
        staleSessionId: previousSessionId,
        engineSessionId: sid,
      });
      this.kernel.applyIntent(decodeDshSessionMetaFrame({ engineSessionId: sid, resumeDowngraded: true }));
    }
    this.subscribe();
    if (this.explicitModel) await this.applySelectModel(this.modelId, this.effort).catch(() => undefined);
    await this.assertPermissionPreset();
    // 新代 = 新 agent / 新进程拓扑：best-effort 重拉命令目录与插件加载状态（不阻断投递）。
    this.commandsPlugins.refreshAfterReconnect();
  }

  /** 落定 Plan 态并广播（`plan/mode` 事件、follow 快照的 plan 投影、`/plan` 乐观写
   *  共用一条路径）：三条来源语义一致，只有真变化才广播（避免重复帧刷 UI）。 */
  private applyPlanState(active: boolean): void {
    if (active === this.planMode) return;
    this.planMode = active;
    this.kernel.applyIntent(decodeDshModesFrame(this.mode, this.planMode));
  }

  /** 落定 goal 快照并广播（`goal/change` 事件与 follow 快照的 goal 投影共用一条路径，
   *  两条来源的语义完全一致：全量快照、null = 无活跃 goal）。 */
  private applyGoalSnapshot(goal: GoalInfo | null): void {
    this.goalSnapshot = goal;
    this.kernel.applyIntent(decodeDshGoalUpdateFrame(goal));
  }

  getDialectCensus(): DialectCensusSnapshot {
    return this.dialectCensus.snapshot();
  }

  private onEvent(evt: DshNormalizedEvent): void {
    if (this.disposed) return;
    this.turnWatchdog.feed();
    if (evt.kind !== 'unknown') {
      this.dialectCensus.record(DSH_WIRE_TYPE_BY_KIND[evt.kind] ?? evt.kind, 'handled', evt);
    }
    const seq = 'seq' in evt ? evt.seq : undefined;
    if (seq !== undefined) {
      if (seq <= this.lastSeq) return;
      this.lastSeq = seq;
    }
    // 实时 assistant-stream 帧无 seq：同一 follow item 重放时按
    // attemptId/revision/index/time 四元组去重（重复正文、重复 usage 都不得入账）。
    const chunkKey = assistantChunkKeyOf(evt);
    if (chunkKey !== undefined) {
      if (this.seenStreamChunks.has(chunkKey)) return;
      this.seenStreamChunks.add(chunkKey);
      if (this.seenStreamChunks.size > DSH_STREAM_CHUNK_KEY_CAP) {
        const oldest = this.seenStreamChunks.values().next().value;
        if (oldest !== undefined) this.seenStreamChunks.delete(oldest);
      }
    }
    switch (evt.kind) {
      case 'followSnapshot': {
        this.lastSeq = applyFollowSnapshot(evt, this.lastSeq, this.explicitModel, {
          syncAgentPreset: (projection) => {
            if (projection !== this.liveAgentPreset) {
              this.liveAgentPreset = projection;
              this.opts.agentPreset = projection ?? undefined;
              this.kernel.applyIntent(decodeDshSessionMetaFrame({ agentPreset: projection ?? undefined }));
            }
          },
          replayEvent: (e) => this.onEvent(e),
          applyGoalSnapshot: (goal) => this.applyGoalSnapshot(goal),
          applyPlanState: (active) => this.applyPlanState(active),
          emitTodos: (entries) => this.kernel.applyIntent(decodeDshPlanUpdateFrame(this.turnId, entries)),
          adoptSelection: (sel) => this.adoptSelection(sel),
          emitModels: () => this.emitModels(),
          applyContextPressure: (used, size) => {
            this.contextMax = size;
            this.lastCallTotal = used;
            this.kernel.applyIntent(decodeDshUsageFrame(used, size));
          },
          refreshCommands: () => void this.refreshCommands(),
        });
        return;
      }
      case 'turnStart':
        // 无 prompt 在途的回合 = 引擎自发（队列里的 followup 起跑 / 他端驱动）
        // —— 合成回合包络，UI 不装死（opencode/kimi 同族处理）。
        if (!this.turnActive) this.openSpontaneousTurn();
        if (!this.engineTurn && evt.turn) this.engineTurn = evt.turn;
        return;
      case 'turnEnd': {
        if (evt.turn && this.engineTurn && evt.turn !== this.engineTurn) return;
        if (evt.errorMessage) {
          this.turnSettlement.submit({ kind: 'turn.settlement', op: 'error-flagged' });
          this.kernel.applyIntent(decodeDshErrorFrame({ turnId: this.turnId, source: 'provider', message: evt.errorMessage }));
        }
        if (this.turnSettlement.isSpontaneous()) {
          this.finishTurn(this.cancelRequested ? 'cancelled' : this.turnHadError ? 'error' : 'background', 'task');
          if (this.kernel.shouldEmitIdleOnFinally(this.disposed, this.turnSettlement.isTurnActive())) {
            this.kernel.applyIntent(decodeDshSessionStatusFrame('idle'));
          }
          return;
        }
        this.finishTurn(this.stopReasonOf(evt));
        return;
      }
      case 'retryScheduled':
        this.announceRetry(evt);
        return;
      case 'textDelta':
        if (!this.turnActive || this.cancelRequested) return;
        this.noteLiveDelta('text', evt.attemptId, evt.text);
        this.kernel.applyIntent(decodeDshStreamDeltaFrame(this.turnId, 'text', evt.text));
        return;
      case 'thinkingDelta':
        if (!this.turnActive || this.cancelRequested) return;
        this.noteLiveDelta('thinking', evt.attemptId, evt.text);
        this.kernel.applyIntent(decodeDshStreamDeltaFrame(this.turnId, 'thinking', evt.text));
        return;
      case 'assistantBaseline': {
        // 重连基线 = 进程内 attempt 的累积全文：无活跃 attempt 即清账（该
        // attempt 断线期已收敛，正文交给 settlement 兜底）；换 attempt 即从空
        // 台账整段补发；同 attempt 只补本端确未显示的缺口。
        if (!evt.attemptId) {
          this.liveAttempt = undefined;
          return;
        }
        if (this.liveAttempt?.attemptId !== evt.attemptId) {
          this.liveAttempt = { attemptId: evt.attemptId, text: '', thinking: '' };
        }
        this.repairLiveText(evt.text, evt.thinking);
        return;
      }
      case 'assistantSettled': {
        // step 级 settlement（assistant/message）：实时帧丢档时的正文/usage 兜底。
        if (evt.usage && !this.liveUsageSeen) this.applyUsage(evt.usage, evt.turn);
        this.liveUsageSeen = false;
        if (!this.turnActive || this.cancelRequested) return;
        if (!this.liveAttempt) {
          // 全程没收到实时帧（订阅晚于模型调用 / 丢档）：直接补发该 step 全文。
          if (evt.text) this.kernel.applyIntent(decodeDshStreamDeltaFrame(this.turnId, 'text', evt.text));
          if (evt.thinking) this.kernel.applyIntent(decodeDshStreamDeltaFrame(this.turnId, 'thinking', evt.thinking));
          return;
        }
        this.repairLiveText(evt.text, evt.thinking);
        return;
      }
      case 'userMessage': {
        // steer 确认：引擎真正消费（落库）了注入 —— requestId 对上预登记。
        if (evt.rpcId) {
          const pending = this.pendingSteer.get(evt.rpcId);
          if (pending) {
            this.pendingSteer.delete(evt.rpcId);
            pending.wakeReason = 'consumed';
            pending.wake?.();
            this.kernel.applyIntent(decodeDshSteerConfirmedFrame(pending.turnId, pending.messageId));
          }
        }
        // 宿主后台任务结算通知（`tool-jobs`）：子代理以 one-shot 后台**作业**形态派发时
        // （`started background subagent job <jobId>`），这是它**唯一**的终态信号 ——
        // 收不到就等于那张卡永远转圈。按 summary 里的 `[status: …]` 收卡。
        if (evt.sourceKind === 'tool-jobs' && evt.sourceSummary) {
          this.subagentRuntime.settleJobNotice(evt.sourceSummary, evt.text);
        }
        // 续跑轮次推进（source.kind='goal'）：goal/change **不**随轮次提交，
        // 这是唯一的实时轮次信号。整份快照 + 新轮次发出，不触碰 status
        // （相位仍以 goal/change 为准，避免两路信号互相覆盖）。
        if (evt.goalRound !== undefined && this.goalSnapshot) {
          this.goalSnapshot = { ...this.goalSnapshot, roundsStarted: evt.goalRound };
          this.kernel.applyIntent(decodeDshGoalUpdateFrame(this.goalSnapshot));
        }
        return;
      }
      case 'inboxSpliced': {
        this.applyInboxSpliced(evt);
        return;
      }
      case 'subagentCatalog': {
        // 子代理创建事实 → 认领先前开出的任务卡（补 childId / 模式 / v3 名字）。
        this.attachSubagentCatalog(evt.childId, evt.label, evt.mode, evt.name);
        return;
      }
      case 'subagentSettled': {
        // 子代理终态（父流上唯一可靠的终态信号）→ 收卡 + 落结果正文。
        this.subagentRuntime.settleSubagent(evt.childId, evt.summary, evt.text);
        return;
      }
      case 'toolCall': {
        // 终态已到（tool/result 先行）的 callId：迟到的 tool/call 不得重新开卡，
        // 也不得再次 hold 看门狗（hold 后可能再也等不到第二个 result）。
        if (evt.callId && this.terminalToolCalls.has(evt.callId)) return;
        // 正交在途判据（契约 247）：工具派发即入账 —— 前台工具长执行（tool_use 已发、
        // tool_result 未回）与真僵死在事件流上同形，单靠墙钟静默会把合法长任务杀掉。
        // dsh 实证：workflow 工具父回合阻塞等 run.result，扇出子代理 30 分钟零父流事件
        // → 看门狗误判僵死 → session/cancel → run.cancel() → 整场 run 作废。
        if (evt.callId) this.turnWatchdog.holdTool(evt.callId);
        if (!this.turnActive || this.cancelRequested) return;
        // 兜底 id 用 syntheticCardId（**跨适配器代唯一**）：`call-<turnId>-<name>` /
        // `result-<turnId>` 会在适配器代重建（局部 turnId 重计）后与历史卡逐字撞号，
        // 而消息折叠只按 toolCallId 认卡 → 新卡被并进旧卡（2026-10-02 压缩卡事故同族）。
        // 注意兜底路径**本就无配对语义**（call 与 result 的兜底形态不同名，永远配不上），
        // 故改成随机 id 不会丢任何配对能力。
        // 0.1.2 起无宿主 presenter view：卡片按原始事件派生（标题 = 工具名，
        // 正文 = 完整参数 JSON；与官方 UI 的客户端侧派生同策略）。
        const args = evt.argumentsText ?? '';
        // 子代理派发走**任务卡**（不是普通工具行）：见 openSubagentCard 的契约注释。
        if (isSubagentToolName(evt.name)) {
          this.openSubagentCard(evt.callId || syntheticCardId(`call-${evt.name}`), evt.name, args);
          return;
        }
        // 动态工作流（`workflow` 工具）走**聚合卡**：先开一张空 WorkflowCard 并登记
        // 待认领，真正的运行树由紧随其后的 `tool-workflow/*` 持久事件填充（见
        // onWorkflowRunStart 等）。标题取 `arguments.meta.name`（与 run-start.name 同源）。
        if (isWorkflowToolName(evt.name)) {
          this.workflow.openWorkflowCard(evt.callId || syntheticCardId(`call-${evt.name}`), args);
          return;
        }
        // 标题：引擎把工具名当标题，两种形态都要展示清洗 ——
        //  ① 工具名就是整条命令行（Windows 上带 shell 包装）→ 剥包装；
        //  ② 工具名只是解释器名（实测某会话 475/475 张 execute 卡标题都是 `pwsh`）→
        //     真正的命令在引擎自己的执行包装里（`try { Invoke-Expression "<cmd>" } …`），
        //     取出来当标签，否则整屏卡面都是同一个词、完全无法分辨。
        this.kernel.applyIntent(
          decodeDshToolCallFrame({
            turnId: this.turnId,
            toolCallId: evt.callId || syntheticCardId(`call-${evt.name}`),
            toolName: evt.name,
            argsText: args,
          }),
        );
        return;
      }
      case 'toolResult': {
        // 出账必须无条件且先于一切早退分支（契约 247）：漏一次 → id 永久泄漏 →
        // 守卫永久让位 → 回合收尾悬挂（只能等绝对上界兜底）。
        if (evt.callId) this.turnWatchdog.releaseTool(evt.callId);
        // 同一 callId 的终态只落一次：重复 result 不再发卡；后续迟到的 tool/call
        // 也被上面的终态闸门挡住。
        if (evt.callId) {
          if (this.terminalToolCalls.has(evt.callId)) return;
          this.terminalToolCalls.add(evt.callId);
        }
        // 图片台账同样**无条件前置**（同一纪律）：本帧下面有三处早退 —— 回合已终结/已取消
        // （`!turnDone || cancelRequested`）、workflow 工具已认领（终态归 run-end 权威）、
        // 子代理派发回执结算 —— 它们都不落卡。若把「protocol 层丢掉的畸形图片引用」的记账
        // 留在落卡路径上，这三种帧的 dropped 就永远无人记，与「绝不静默蒸发」直接矛盾。
        // （`evt.images` 不在此列：早退时整张卡都被抑制，图片与结果正文同命运，不是图片
        //  独有的蒸发现象。）
        this.accountDroppedImages(evt.droppedImages, evt.callId);
        if (!this.turnActive || this.cancelRequested) return;
        // 动态工作流的工具结算**不得**走通用收卡：
        //   · 已认领（run-start 到过）→ 运行树的终态由 `run-end` 权威写入，而 dsh 的
        //     `run-end` 在 finally 里先于工具结算落盘，且非 completed 一律 throw 成
        //     `isError`（cancelled 也 throw）—— 放行会把 `canceled` 覆写成 `failed`；
        //     后台模式的 "started in the background…"（isError=false）更会把刚开始的
        //     run 提前翻成 `completed`（并定格错误的 durationMs）。故**吞掉**。
        //   · 未认领（脚本校验失败 META_INVALID / 解析失败：引擎同步 throw、无 run-start）
        //     → 放行走通用收卡（如实失败），并顺手摘除滞留的 pending，否则同名重跑会
        //     被旧 pending 误认领（见 onWorkflowRunStart）。
        //  注：**不能**改成「view 仍非终态就放行」的兜底 —— 前台丢 run-end 的结果帧与
        //  后台模式的 "started…" 回执帧在适配器视角**完全同形**（view 在台账、status 非
        //  终态、runToCallId 已映射、isError 可为 false），而后台是一等路径
        //  （`enableRunInBackground` 默认 true）。既不可判，就只能一律吞；run-end 真丢帧
        if (this.workflow.handleToolResult(evt.callId, evt.isError, evt.text)) return;
        const meta = isObj(evt.meta) ? evt.meta : undefined;
        // 子代理派发的结果 = `started subagent <name>` 回执：它**不是执行结果**，
        // 必须原样留作「派发回执」（`receipt: true`），卡仍保持 in_progress 等结算通知。
        // 前台派发（`started foreground subagent…`）结果就是子代理正文，走普通卡。
        if (this.subagentRuntime.settleSubagentDispatch(evt.callId, evt.text, evt.isError)) return;
        const images = this.cardImageDataUrls(evt.images, evt.callId);
        this.kernel.applyIntent(
          decodeDshToolResultFrame({
            turnId: this.turnId,
            toolCallId: evt.callId || syntheticCardId('result'),
            isError: evt.isError,
            text: evt.text,
            meta,
            images,
          }),
        );
        return;
      }
      case 'workflowRunStart':
        this.workflow.onWorkflowRunStart(evt);
        return;
      case 'workflowAgentStart':
        this.workflow.onWorkflowAgentStart(evt);
        return;
      case 'workflowAgentEnd':
        this.workflow.onWorkflowAgentEnd(evt);
        return;
      case 'workflowRunEnd':
        this.workflow.onWorkflowRunEnd(evt);
        return;
      case 'usage':
        this.liveUsageSeen = true;
        this.applyUsage(evt.usage);
        return;
      case 'requestContext':
        this.routed = { provider: evt.provider, model: evt.model };
        if (evt.contextWindow) this.contextMax = evt.contextWindow;
        return;
      case 'approvalRequested': {
        if (!evt.eventId) return;
        this.pendingApprovals.add(evt.eventId);
        // auto/yolo/无人值守：自动 allowed-once（minimal 只用于 Builder，
        // 写盘本就合法）。
        if (this.mode === 'auto' || this.mode === 'yolo' || this.opts.unattended) {
          this.answerPermission(evt.eventId, 'once');
          return;
        }
        this.kernel.applyIntent(
          decodeDshPermissionRequestFrame({
            turnId: this.turnId,
            requestId: evt.eventId,
            isQuestion: false,
            title: evt.reason ? `${evt.toolName} — ${evt.reason}` : evt.toolName,
            toolCallId: evt.callId,
            options: decodeDshDefaultPermissionOptions(L),
          }),
        );
        this.kernel.applyIntent(decodeDshSessionStatusFrame('awaiting'));
        this.turnWatchdog.pause();
        return;
      }
      case 'goalChange': {
        // dsh goal 状态回流（全量快照）→ CyberSlots 的 goal.update。
        // goal=null（clear tombstone）同义于「无 goal」，直接透传 null。
        // 快照留存为适配器权威：续跑轮的 user/message 只带轮次，需在此快照上推进。
        this.applyGoalSnapshot(evt.goal);
        return;
      }
      case 'todoWrite': {
        // dsh `todo/write`（tool-todo 插件的全量待办快照）→ CyberSlots 的 plan.update。
        // 与其余 5 家引擎的 todo 工具**同构**（kimi mapTodoEntries / claude TodoWrite /
        // codex / omp / opencode 都投这一事件），故 dsh 会话的「待办」行条与它们同观感。
        //
        // **整表替换**语义（last-write-wins）：每次 write 就是完整清单，故直接整体投递，
        // **不做增量合并**；空数组 = 清空（`entries: []` 让行条自行收起，与 kimi 同解）。
        //
        // `status` 值域与 `PlanEntry` 逐字相同（pending|in_progress|completed），
        // 故无需映射（归一化层已收敛未知值到 pending、丢弃空 content 条目）。
        this.kernel.applyIntent(
          decodeDshPlanUpdateFrame(
            this.turnId,
            evt.todos.map((t) => ({ content: t.content, status: t.status })),
          ),
        );
        return;
      }
      case 'planMode':
        // `plan/mode` 事件 = 引擎权威 Plan 态（/plan、/plan off、exit_plan_mode
        // 审批通过都会落一条）。与 setPlanMode 的乐观写本地是同一份模式（先本地后校准）。
        this.applyPlanState(evt.active);
        return;
      // 自动压缩的卡面（手动 /compact 的卡由 compact() 收，事件按 sourceCommandId 跳过）。
      case 'compactionStart':
        this.compaction.openAutoCompactionCard(evt);
        return;
      case 'compactionEnd':
        this.compaction.settleAutoCompactionCard(evt);
        return;
      case 'waterfallCancelled': {
        // 瀑布撤回（他端已答 / 回合取消）— 本端挂起的同单清账收卡。
        if (this.pendingApprovals.delete(evt.eventId)) {
          this.kernel.applyIntent(decodeDshPermissionResolvedFrame(evt.eventId));
          if (this.pendingApprovals.size === 0 && this.questions.pendingCount() === 0) {
            this.turnWatchdog.resume();
          }
          if (this.turnActive) this.kernel.applyIntent(decodeDshSessionStatusFrame('running'));
          return;
        }
        let finishedAny = false;
        for (const flow of [...this.questions.flowValues()]) {
          if (flow.eventId !== evt.eventId) continue;
          finishedAny = true;
          this.questions.finishFlow(flow.uiId, {
            settleOutcome: 'cancelled',
            emitResolved: true,
            skipOptionId: null,
          });
        }
        if (finishedAny && this.pendingApprovals.size === 0 && this.questions.pendingCount() === 0) {
          this.turnWatchdog.resume();
        }
        return;
      }
      case 'questionRequested':
        this.surfaceQuestionFlow(evt.eventId, evt.questions);
        return;
      case 'eventsReset': {
        // WS 断连/换代：旧 eventId 全废 —— 挂起卡清账（重连后服务端重投重建）。
        for (const eventId of [...this.pendingApprovals]) {
          this.pendingApprovals.delete(eventId);
          this.kernel.applyIntent(decodeDshPermissionResolvedFrame(eventId));
        }
        for (const flow of [...this.questions.flowValues()]) {
          this.questions.finishFlow(flow.uiId, {
            settleOutcome: 'cancelled',
            emitResolved: true,
            skipOptionId: null,
          });
        }
        this.turnWatchdog.resume();
        // $events 流断线期间的 `commands/change` 广播已丢 —— 重连即重拉命令目录
        //（官方客户端 `connection/reset` → `directory.resetConnected()` 同义）。
        // 幂等：目录没变时只是多推一条同内容 commands.update。
        void this.refreshCommands();
        return;
      }
      case 'streamError':
        // 逻辑流自身的**终结帧**（protocol.ts：impl 中途崩溃 / session-not-found）——
        // 事件流已不可信，引擎随后即使报 `turn/end{completed}` 也不该当正常收尾：
        // `stopReasonOf` 的 completed 分支读 `turnHadError`，不置位则回合被判
        // `end_turn`、重试链不启动（假正常改判的第二处缺口，对齐 opencode 的
        // `session.error` 分支）。刻意**不**标 transient：本帧同时覆盖
        // session-not-found 这类需要用户改配置的终态。
        if (this.turnActive) this.turnSettlement.submit({ kind: 'turn.settlement', op: 'error-flagged' });
        this.kernel.applyIntent(
          decodeDshErrorFrame({
            turnId: this.turnActive ? this.turnId : undefined,
            source: 'engine',
            code: 'event-stream-error',
            message: `dsh event stream error: ${evt.message}`,
          }),
        );
        return;
      case 'agentError':
        // 无回合位置的活体失败（api-session/error）：公告但不终结当前回合。
        this.kernel.applyIntent(decodeDshErrorFrame({ source: 'engine', message: evt.message }));
        return;
      case 'unknown': {
        const rawType = evt.frameType.replace(/^(?:event|follow|record|events|waterfall):/u, '') || evt.frameType;
        const cls = classifyInboundFrame(DSH_SESSION_EVENT_CATALOG, rawType, evt.raw, {
          census: this.dialectCensus,
          issueDetail: evt.frameType,
        });
        if (cls.result.issues.length > 0) {
          this.kernel.applyDecodeResult(cls.result);
        } else {
          this.kernel.applyDecodeResult({
            intents: [],
            issues: [{ kind: 'unknown', engine: 'dsh', detail: evt.frameType, raw: evt.raw }],
          });
        }
        return;
      }
    }
  }

  /** turn/end 的 reason → cyberslots stopReason（cancelRequested 优先 —
   *  用户主动中止统一报 cancelled，赛马编排器据此不自动重试）。 */
  private stopReasonOf(evt: Extract<DshNormalizedEvent, { kind: 'turnEnd' }>): string {
    if (this.cancelRequested) return 'cancelled';
    switch (evt.reason) {
      case 'completed':
        return this.turnHadError ? 'error' : 'end_turn';
      case 'aborted':
        return 'cancelled';
      case 'error':
        return 'error';
      case 'max-tokens':
        return 'max_tokens';
      case 'blocked':
      case 'interrupted':
        return 'error';
      // `forked` 只由 fork 种子收口写入（源会话在 fork 边界未收尾的回合），
      // 实时回合永不发它 —— 是正常收尾，不是协议漂移。落 default 会让每次
      // fork 会话回放都记一条 `turn/end:unknown-reason` 审计噪声。
      case 'forked':
        return this.turnHadError ? 'error' : 'end_turn';
      default: {
        // 未知终止原因（协议漂移）：按正常收尾，证据经 IR 协议问题通道入账。
        this.dialectCensus.record(`turn/end:${evt.reason}`, 'unknown', evt);
        this.kernel.applyDecodeResult({
          intents: [],
          issues: [{ kind: 'unknown', engine: 'dsh', detail: 'turn/end:unknown-reason', raw: evt }],
        });
        return this.turnHadError ? 'error' : 'end_turn';
      }
    }
  }

  // ---------------------------------------------------------- subagent cards

  /**
   * 开一张**子代理任务卡**（`toolKind: 'task'`）。
   *
   * 为什么必须显式映射：渲染层的「子代理卡」判据是
   * `toolName==='task' || toolKind==='task' || content.progress`（桌面 `MessageItem.ShellCard`
   * 分派 / 手机 `TurnParts.ToolStandalone` / 远端投影 `toRemoteTaskView` 三处同口径）——
   * DSH 的工具名是 `subagent`（配置驱动），不映射就只落到普通工具行。
   *
   * 字段诚实性（**派发阶段**父流上确实拿得到的只有这些）：
   *   · `taskPrompt`  ← `tool/call` 的 `prompt` 入参（经 `captureTaskPrompt` 全量捕获）；
   *   · 标题          ← `description` 入参（宿主 `subagent/catalog` 的 label 同源同值）；
   *   · `background`  ← continuable / 后台作业**都有真终态事件**（结算通知 / 作业结算），
   *                     故按「有终态通道」打标，终态由引擎事件收卡（不提前收敛）；
   *   · `receipt`     ← 结果文本 `started subagent <id>` 是**派发回执**不是执行产物；
   *   · `subagent: {}`← 派发阶段的**如实表达**：「这是一张子代理卡」必须让卡面说出来
   *                     （契约 212 的 statsMissing 文案只在 `content.subagent` 在场时
   *                     触发，留空即等于静默）。模型/用量要等**结算后读子会话**补上
   *                     （`hydrateSubagent`；逐格三态见 `@shared/engineCapabilities` 的
   *                     `SUBAGENT_CARD_FIELDS.dsh`）。
   */

  /**
   * 畸形图片引用（protocol 层判形状时丢的）的**无条件**出账 —— 调用点在 toolResult 的
   * 早退分支之前（见那里的注释）：这些引用没有卡可挂，若不在此记账就真的蒸发了。
   */
  private accountDroppedImages(dropped: DshDroppedImage[] | undefined, callId: string): void {
    const malformed = dropped?.length ?? 0;
    if (!malformed) return;
    compatAudit.record('dsh', 'parse-error', `tool/result images not rendered (${malformed} malformed refs)`, {
      callId,
      malformed,
    });
    log.warn('dsh', 'tool result images dropped', { sessionId: this.sessionID, callId, malformed });
  }

  /**
   * 工具结果里的图片引用 → 卡面 `content.images`（data URL 数组，与其他引擎的
   * 截图/generate_image 卡**同一载荷形态**，渲染层 `ToolImages` 原样消费）。
   *
   * 落卡三条：
   *   · 读盘 / 摘要校验 / 类型嗅探 / 预算全在 `codec/dshCodec.dshImageRefToDataUrl`
   *     （**唯一实现**，与跨引擎交接写实体时同一份附件根与 ID 形态；契约 202 不许这里
   *     再拼一遍路径）；
   *   · **契约 225 口径**：data URL 是图像本身、没有「截断」这回事 —— 单张过
   *     `DSH_CARD_IMAGE_MAX_BYTES` 的图如实丢弃（不是截一半），卡照常出文字；
   *   · **绝不入日志**：字节 / base64 / data URL 一律不落日志（AGENTS.md 日志规范），
   *     留痕只记 attachmentId 前缀 + 声明元数据 + 失败原因（本方法的失败账与
   *     `accountDroppedImages` 的畸形引用账是**两条**记录，各记各的口径）。
   */
  private cardImageDataUrls(refs: DshImageAttachmentRef[] | undefined, callId: string): string[] {
    const home = this.opts.dshHome ?? dshHome();
    const urls: string[] = [];
    const failures: Array<{ id: string; mediaType: string; bytes: number; reason: DshCardImageFailure }> = [];
    for (const ref of refs ?? []) {
      // 内容寻址 ⇒ 同一 id 的字节不会变：同一代内读一次就够（重投帧不重复读盘，
      // 失败也不抖成「有时有图」）。
      let hit = this.cardImages.get(ref.attachmentId);
      if (!hit) {
        hit = dshImageRefToDataUrl(home, ref);
        // 台账按**累计载荷字节**封顶（见 `DSH_CARD_IMAGE_CACHE_MAX_BYTES`）：超限即本代
        // 不再缓存新条目（只是多读一次盘，不改变行为正确性）。
        // **只缓存成功与「确定」的失败**（`invalid-id`/`too-large`/`corrupt`/`not-image`
        // —— 重读一百次都是同一结论）；`missing`/`read-failed` 是**瞬态**面（实体可能
        // 稍后才写出、盘可能临时不可读），缓存它们会把一次竞态固化成整代会话的假 missing
        //（对抗审核 minor 收口）。代价：同代重投帧对这两类会再读一次盘。
        const definitive = hit.ok || (hit.reason !== 'missing' && hit.reason !== 'read-failed');
        const cost = hit.ok ? hit.dataUrl.length : 0;
        if (definitive && this.cardImagePayloadBytes + cost <= DSH_CARD_IMAGE_CACHE_MAX_BYTES) {
          this.cardImages.set(ref.attachmentId, hit);
          this.cardImagePayloadBytes += cost;
        }
      }
      if (hit.ok) urls.push(hit.dataUrl);
      else failures.push({ id: ref.attachmentId.slice(0, 24), mediaType: ref.mediaType, bytes: ref.bytes, reason: hit.reason });
    }
    if (failures.length) {
      compatAudit.record(
        'dsh',
        'parse-error',
        `tool/result images not rendered (${failures.length} unreadable/malformed)`,
        // 只记元数据：**没有字节、没有 base64、没有 data URL**。
        { callId, failures },
      );
      log.warn('dsh', 'tool result images dropped', { sessionId: this.sessionID, callId, failures });
    }
    return urls;
  }

  private openSubagentCard(callId: string, name: string, argsText: string): void {
    if (!callId) return;
    const parsed = parseJsonObject(argsText);
    const description = strOf(parsed?.description) ?? name;
    const captured = captureTaskPrompt(parsed?.prompt);
    this.kernel.applyIntent(
      decodeDshSubagentOpenFrame({
        turnId: this.turnId,
        toolCallId: callId,
        title: description,
        toolName: name,
        ...(captured ?? {}),
      }),
    );
    this.subagentRuntime.recordPending({ callId, label: description, turnId: this.turnId });
  }

  /** 认领后补发一帧：`mode: 'unknown'` 的子代理无已知终态通道 → `bgTracking: 'detached'`（见 `dshSubagentClaimCard`）。 */
  private attachSubagentCatalog(childId: string, label: string | undefined, mode: string, name?: string): void {
    this.subagentRuntime.attachSubagentCatalog(childId, label, mode, name);
  }

  /** 结算后读一次子会话投影（`session/projections(childId)`）补模型、过程与真实自耗用量。 */
  private async hydrateSubagent(childId: string, callId: string, opts?: { skipProgress?: boolean; usageOnly?: boolean }): Promise<void> {
    const conn = this.host.conn();
    if (!conn) return;
    const call = await dshRpc(conn, SESSION_PROJECTIONS_ENDPOINT, sessionProjectionsArgs(childId), DSH_CONTROL_TIMEOUT_MS).catch(() => undefined);
    if (!call?.ok || this.disposed) return;
    const detail = parseSubagentDetail(call.value);
    if (!detail) return;
    this.subagentRuntime.bookChildUsage(childId, detail, 'turn-or-background');
    if (opts?.usageOnly) return;
    const transcript = detail.turns?.map((t, i) => ({
      seq: t.turn,
      kind: 'text' as const,
      text: i === 0 ? t.response : `\n\n${t.response}`,
      ts: 0,
    }));
    const lastResponseLine = (detail.turns?.at(-1)?.response ?? '').split(/\r?\n/)[0] ?? '';
    this.kernel.applyIntent(
      decodeDshSubagentHydrateFrame({
        turnId: this.subagentRuntime.subagents.get(childId)?.turnId ?? this.turnId,
        toolCallId: callId,
        model: detail.model,
        totalTokens: detail.totalTokens,
        transcript: !opts?.skipProgress ? transcript : undefined,
        lastResponseLine,
      }),
    );
  }

  /** 按 childId 累计差入账（供测试与子会话结算共用；委托 `DshSubagentRuntime`）。 */
  private bookChildUsage(
    childId: string,
    detail: DshSubagentDetail,
    lane: "turn-or-background" | "background",
  ): void {
    this.subagentRuntime.bookChildUsage(childId, detail, lane);
  }

  // --------------------------------------------------------- question flow
  // minimal preset 无 ask_user 工具 —— 以下是纯防御性处理（协议层要求应答，
  // 否则引擎侧永久挂起）。交互模式逐问出卡、收齐整批应答；无人值守整批
  // cancel（不造假答案、防死锁）。

  private surfaceQuestionFlow(eventId: string, questions: DshQuestion[]): void {
    if (!eventId || questions.length === 0) {
      compatAudit.record('dsh', 'parse-error', 'question/requested:empty', questions);
      return;
    }
    if (this.opts.unattended) {
      void this.host.respondEvent(eventId, questionCancelOutcome()).catch(() => undefined);
      return;
    }
    // uiId 必须是**全局唯一**的：下游（approvalTracker → 手机端 SessionPage 的
    // seenApprovalIdsRef 去重集、messageFold 的同 id 复位分支）都按 requestId
    // 认卡。此前用 `dq-${turnId}-${questionFlows.size}`，而 size 在最后一步作答后
    // 归零（见 answerQuestionStep 的 delete）—— 同回合第二次 ask_user 会算出
    // **同一个** `dq-1-0`，requestId 撞号 `dq-1-0#0`：手机端判定「已弹过」直接
    // return，第二次提问静默不出窗（真机 18:30/18:38 两条通知同 id 为证）。
    // 客户端自造 id 的引擎（claude/codex/omp）一律用 randomUUID，此处对齐；
    // kimi/opencode 的提问 id 取自服务端（question_id / form.id），不在本对照面内。
    const flow: DshQuestionFlow = { eventId, questions: questions.slice(0, 4), answers: [], uiId: `dq-${randomUUID()}` };
    this.questions.beginFlow(flow.uiId, flow);
    this.surfaceQuestionStep(flow, 0);
  }

  /** 逐问出提问卡（多问时标题带 (n/N) 进度）。 */
  private surfaceQuestionStep(flow: DshQuestionFlow, idx: number): void {
    const q = flow.questions[idx]!;
    const requestId = `${flow.uiId}#${idx}`;
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    // 计划评审（`exit_plan_mode` 的 `intent: {kind:'plan-review', approve}`）：
    // 引擎问的是「批准这份计划吗」，但默认的通用提问卡把它渲染成一张普通选项列表
    // —— 用户看不出这是**计划评审**，而 `detail` 里的整份计划 markdown 会被拼进
    // body（夹在 header 与选项描述之间，既不像方案也不像问题）。
    //
    // 呈现改为：标题用本地化的「计划评审」（与**手机端** planReview 大抽屉的
    // `planReviewTitle` 同词；桌面 planReview 卡的标题是引擎给的问句，不同词），
    // body 只留**纯计划 markdown**（`q.detail`，不再把 header 与选项描述拼进来 ——
    // 那样既不像方案也不像问题），选项按引擎声明的 `approve` 语义着色：批准项
    // allow_once（两端渲染成主按钮）、其余 reject_once（渲染成拒绝项，手机端据此
    // 出「拒绝」按钮、桌面 `isRejectKind` 据此过滤与着色）。
    //
    // **只改呈现**：optionId 仍是引擎的 option label，答案原样回传 —— 引擎按
    // `APPROVE_LABEL` 匹配（见 deepseek-harness 的 plan-mode），协议零改动。
    //
    // 刻意**不**置 `planReview: true`：该标志会让桌面 messageFold 额外生成一条
    // `planDoc` 正文卡（右侧大抽屉），而抽屉的「实施」按钮走的是「手动退 plan +
    // 发实施指令」或 opencode 的 `planExitRequestId` 通道 —— 两条对 dsh 都不成立
    //（审批通过后引擎自行退 plan并续跑，无需另发实施指令；dsh 也无 planExitRequestId），
    // 会造出一个按下去不生效的按钮。
    // 代价是计划正文只在提问卡内以 `max-h-44` 的 `<pre>` 呈现，长计划需滚动查看；
    // 换掉一个假动作按钮，这个代价是划算的。
    const isPlanReview = q.intent?.kind === 'plan-review';
    const approveLabel = isPlanReview ? q.intent?.approve : undefined;
    const options: PermissionOptionView[] = q.options.map((o) => ({
      optionId: o.label,
      name: o.label,
      kind: isPlanReview && approveLabel && o.label !== approveLabel ? 'reject_once' : 'allow_once',
    }));
    // 计划评审卡不追加「跳过」：引擎只给了批准/继续规划两个答案，塞第三个会把
    // 「继续规划」的语义（把反馈带回模型）与「整批取消」混在一起。
    if (!isPlanReview) options.push({ optionId: 'skip', name: L('跳过', 'Skip'), kind: 'reject_once' });
    const detail = isPlanReview
      ? q.detail ?? ''
      : [q.header ?? '', q.detail ?? '', ...q.options.filter((o) => o.description).map((o) => `• ${o.label} — ${o.description}`)]
          .filter(Boolean)
          .join('\n');
    this.questions.openStep(requestId, flow.uiId, flow, idx, {
      ...(q.header === undefined ? {} : { header: q.header }),
      ...(q.multiSelect === true ? { multi: true } : {}),
      options,
      turnId: this.turnId,
    });
    this.kernel.applyIntent(
      decodeDshPermissionRequestFrame({
        turnId: this.turnId,
        requestId,
        isQuestion: true,
        multiSelect: q.multiSelect,
        title: isPlanReview ? L('计划评审', 'Plan review') : `${prefix}${q.question}`,
        body: detail || undefined,
        // 显式呈现位（勿与 planReview 合并：后者会触发 planDoc 正文卡合成，
        // 而 dsh 没有 planExitRequestId 通道，会造出假实施按钮 —— 见 types.ts 注释）。
        planReviewIntent: isPlanReview || undefined,
        options,
      }),
    );
    this.kernel.applyIntent(decodeDshSessionStatusFrame('awaiting'));
    this.turnWatchdog.pause();
  }

  /** 单问作答记账；跳过/取消 = 整批 cancel（不造假答案）；收齐整批应答。 */
  private answerQuestionStep(step: QuestionFlowStep<DshQuestionFlow>, optionId?: string | string[], note?: string): void {
    const { flow, idx } = step;
    const requestId = `${flow.uiId}#${idx}`;
    // 回上一题：收掉当前卡（不带 optionId → 前端按取消收卡），**同一 uiId** 重出
    // 前一题的卡；引擎侧不感知，flow 保持挂起等改答。首题收到回切按取消兜底。
    //
    // dsh 当前**不 emit canBack**（`surfaceQuestionStep` 不设该字段），故在售 UI
    // 渲染不出「上一题」按钮、本分支不可达；但 `rpcHandler` 对 `__back__` 是显式
    // 放行的（不走 optionId 白名单），手工构造 RPC 能把它送进来 —— 缺此分支会被
    // 当成字面答案记进 `selected: ['__back__']` 提交给引擎。四家引擎（claude/
    // codex/omp/kimi）同款兜底，此处对齐。
    const noteText = note?.trim();
    if (this.questions.isBack(optionId, noteText)) {
      const back = this.questions.handleBack(requestId, { emitResolved: true });
      if (back) {
        this.surfaceQuestionStep(back.flow, back.prevIdx);
        return;
      }
      optionId = undefined; // 首题回切 → 落下方取消支
    }
    const normalized = questionAnswerInputFrom(optionId, noteText, { skipOptionId: 'skip' });
    if (!noteText && (normalized.isExplicitSkip || normalized.selectedRaw.length === 0)) {
      // 取消整批（含未出卡步骤）：rejected 支应答。
      this.questions.finishFlow(flow.uiId, { settleOutcome: 'cancelled', emitResolved: false });
      void this.host.respondEvent(flow.eventId, questionCancelOutcome()).catch(() => undefined);
      this.kernel.applyIntent(decodeDshPermissionResolvedFrame(requestId, optionId));
      if (this.turnActive) this.kernel.applyIntent(decodeDshSessionStatusFrame('running'));
      return;
    }
    this.questions.recordAnswer(
      requestId,
      noteText ? { selected: [], custom: noteText } : normalized.input,
      'answered',
      null,
    );
    this.kernel.applyIntent(decodeDshPermissionResolvedFrame(requestId, optionId, noteText));
    if (idx + 1 < flow.questions.length) {
      this.surfaceQuestionStep(flow, idx + 1);
      return;
    }
    this.questions.deleteFlow(flow.uiId);
    // 整批回包从 registry 账推导（唯一答案源；跳过/取消已在上面的分支结清）。
    const answers = flow.questions
      .map((q, i) => {
        const state = this.questions.getQuestion(`${flow.uiId}#${i}`);
        const answer = state?.answer;
        if (answer === undefined) return undefined;
        return {
          id: q.id,
          selected: [...answer.selected],
          ...(answer.custom === undefined ? {} : { custom: answer.custom }),
        };
      })
      .filter((a): a is { id: string; selected: string[]; custom?: string } => a !== undefined);
    void this.host.respondEvent(flow.eventId, questionOutcome(answers))
      .then((r) => {
        if (!r.ok) compatAudit.record('dsh', 'rejected-method', 'respond(question)', r.reason ?? 'unknown');
      })
      // 传输层抛错此前**完全不可见**（协议拒绝已留痕、链路失败没有）——
      // 厂商断连/进程更替时应答静默丢失，引擎永久停在等授权。
      .catch((err) => compatAudit.record('dsh', 'rejected-method', 'respond(question)', err instanceof Error ? err.message : String(err)));
    if (this.turnActive) this.kernel.applyIntent(decodeDshSessionStatusFrame('running'));
  }

  // --------------------------------------------------------- turn plumbing

  /** 共享回合生命周期：RPC 响应只作准入/错误通道 — resolve 以 follow 流的
   *  turn/end 为准（防时序卡死队列，opencode 同构）。 */
  private async runTurn(content: Array<Record<string, unknown>>): Promise<void> {
    if (this.turnSettlement.isSpontaneous()) this.finishTurn('background', 'task');
    this.engineTurn = undefined;
    this.retryKernel.submit({ kind: 'retry.control', op: 'turn-started', clearActive: true });
    this.terminalToolCalls.clear();
    this.toolCards.clear();
    this.turnUsage.reset();
    this.lastCallTotal = 0;
    this.liveAttempt = undefined;
    this.liveUsageSeen = false;
    this.turnSettlement.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', emitFrames: false });
    const turnId = this.turnId;
    this.kernel.beginPrompt({ turnId });

    try {
      const done = this.turnSettlement.createPromptWaiter();
      this.turnWatchdog.arm();
      const conn = this.host.conn();
      if (!conn) {
        this.turnSettlement.submit({ kind: 'turn.settlement', op: 'error-flagged' });
        this.kernel.applyIntent(
          decodeDshErrorFrame({
            turnId,
            source: 'engine',
            message: L('发送失败: dsh server 未就绪', 'Send failed: dsh server not ready'),
          }),
        );
        this.finishTurn('error');
        await done;
        return;
      }
      void queueDshPromptWithWriterRecovery(conn, this.sessionID, content, () => this.host.reclaimOrphanedServers(), DSH_CONTROL_TIMEOUT_MS)
        .then((call) => {
          if (call.ok) return;
          this.turnSettlement.submit({ kind: 'turn.settlement', op: 'error-flagged' });
          this.kernel.applyIntent(
            decodeDshErrorFrame({
              turnId,
              source: 'engine',
              message: dshPromptErrorText(call),
            }),
          );
          this.finishTurn('error');
        })
        .catch((err) => {
          this.turnSettlement.submit({ kind: 'turn.settlement', op: 'error-flagged' });
          this.kernel.applyIntent(
            decodeDshErrorFrame({
              turnId,
              source: 'client',
              message: `${L('发送失败', 'Send failed')}: ${errMsg(err)}`,
            }),
          );
          this.finishTurn('error');
        });
      await done;
    } finally {
      this.turnWatchdog.disarm();
      this.turnSettlement.resolvePromptWaiter();
      for (const pending of this.pendingSteer.values()) {
        pending.wakeReason = 'unknown';
        pending.wake?.();
      }
      this.pendingSteer.clear();
      if (this.kernel.shouldEmitIdleOnFinally(this.disposed, this.turnSettlement.isTurnActive())) {
        this.kernel.applyIntent(decodeDshSessionStatusFrame('idle'));
      }
    }
  }

  /** 看门狗火灾 = 连续 min 分钟无本会话 follow 事件。尽力 session/cancel 唤回
   * （不设 cancelRequested —— 看门狗中止 ≠ 用户停止，赛马可自动重试）。 */
  private onTurnWatchdogFire(min: number): void {
    if (!this.turnActive) return;
    this.kernel.applyIntent(
      decodeDshErrorFrame({
        turnId: this.turnId,
        source: 'client',
        message: L(`dsh 回合无响应（${min} 分钟无活动），已发送中断信号`, `dsh turn unresponsive (no activity for ${min} min) — interrupt sent`),
        // 看门狗中止 ≠ 用户主动停止（文案含「中断」会命中 NEVER_RETRY）：显式声明瞬时。
        code: 'watchdog-idle-timeout',
        transient: true,
      }),
    );
    const conn = this.host.conn();
    if (!conn) return;
    void dshRpc(conn, 'session/cancel', sessionCancelArgs(this.sessionID), DSH_CONTROL_TIMEOUT_MS).catch(() => undefined);
  }

  /** 宽限期满仍不收尾 → 重启共享 server（onExit 广播自动收尾本回合）。 */
  private onTurnWatchdogKill(): void {
    if (!this.turnActive) return;
    this.kernel.applyIntent(
      decodeDshErrorFrame({
        turnId: this.turnId,
        source: 'client',
        message: L('dsh 中断无效，已强制结束引擎进程（下次发消息自动恢复会话）', 'dsh interrupt ineffective — engine killed (session auto-resumes on next message)'),
        code: 'watchdog-kill-escalated',
        transient: true,
      }),
    );
    this.host.stop();
  }

  /** 模型请求失败后的自动重试公告（每条重试链只报一次）。
   *
   *  为什么必须公告（2026-10-18 真机事故）：dsh 的 stream idle timeout 默认 5 分钟，
   *  失败前的静默与重试等待都**没有其它 surface 帧**；`llm/retry` 此前被协议层当
   *  「无 UI 面」静默，于是用户只看到 `Working…`，与真卡死同形（直连上游 h2 流卡死，
   *  会话在重试链里挂了 20 分钟无任何提示）。
   *
   *  只在每条链的首次调度（`retry === 1`）公告：后续尝试只是同一故障的继续，
   *  逐次刷 system 消息会把消息流淹掉且没有新增可行动信息。回合外/错回合的迟到帧
   *  不公告 —— 重连补档与历史回放不得制造「此刻正在重试」的假现场。 */
  private announceRetry(evt: Extract<DshNormalizedEvent, { kind: 'retryScheduled' }>): void {
    log.warn('dsh', 'model request retry scheduled', {
      turnId: this.turnId,
      step: evt.step,
      retryId: evt.retryId,
      retry: evt.retry,
      maxRetries: evt.maxRetries,
      delayMs: evt.delayMs,
      failureCode: evt.failureCode,
    });
    if (!this.turnActive) return;
    // 用**引擎**轮次号判归属（本地 turnId 与引擎轮次在恢复会话后不同步）；号未回填
    // 时只按「回合在跑」放行 —— 宁可多报一条，也不让重试再次静默。
    if (this.engineTurn !== undefined && evt.turn !== this.engineTurn) return;
    // 同一重试链只报一次（按 retryId，不按 retry===1：重连可能错过链首帧，
    // 迟到看到的第 2 次尝试同样是用户第一次可见的失败信号）。
    this.retryKernel.submit({
      kind: 'retry.signal',
      phase: 'scheduled',
      turnId: this.turnId,
      retryId: evt.retryId,
      attempt: evt.retry,
      ...(evt.maxRetries !== undefined ? { maxAttempts: evt.maxRetries } : {}),
      ...(evt.delayMs !== undefined ? { delayMs: evt.delayMs } : {}),
      message: evt.failureMessage ?? '',
      noticeKey: evt.retryId,
      noticeText: decodeDshRetryNoticeText({
        retry: evt.retry,
        maxRetries: evt.maxRetries,
        failureMessage: evt.failureMessage,
        localize: L,
      }),
      source: 'provider',
    });
  }

  /** 引擎自发回合（无 prompt 在途的 turn/start）：合成回合包络。 */
  private openSpontaneousTurn(): void {
    if (this.turnActive || this.disposed) return;
    this.terminalToolCalls.clear();
    this.toolCards.clear();
    this.turnUsage.reset();
    this.lastCallTotal = 0;
    this.liveAttempt = undefined;
    this.liveUsageSeen = false;
    this.engineTurn = undefined;
    this.retryKernel.submit({ kind: 'retry.control', op: 'turn-started', clearActive: true });
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'spontaneous-started',
      origin: 'background',
      backgroundKind: 'task',
    });
    this.turnWatchdog.arm();
  }
  /** 主进程解析到的窗口下发（见 `EngineAdapter.setContextWindow`）：兜底
   *  `request/context` 帧未到（或该帧的 contextWindow 被剥掉）的空窗期 ——
   *  引擎自报（`requestContext` 分支）优先级更高，到达即覆盖本值。 */
  setContextWindow(size: number): void {
    if (size > 0) this.contextMax = size;
  }

  /** 在途用量快照（error 收尾兜底 / 退出冲账 / 周期检查点）—— 与下方 finishTurn
   *  的 UsageInfo **同源构造**（同一份 `TurnUsageAccumulator`，不再是两处手写
   *  对齐）：inputTokens = 三桶之和（含缓存），cachedInputTokens 为其子集。
   *  纯只读；零累计返回 null。 */
  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    this.syncUsageContext();
    return this.turnUsage.snapshot();
  }

  /** 携带池取走并清空（workflow 成员用量 + 其 run 墙钟时长），交 SessionManager
   *  冲进兜底台账 —— 取出即清，各轮冲账是互不重叠的增量，不会双计。
   *
   *  **时长可以单独成批**：成员用量在 `agent-end` 就补读过了（运行中可见），run-end
   *  只剩「run 墙钟」这一项时池里没有 token —— 仍要把它交出去，否则这一轮的
   *  「LLM 耗时」整段丢失（`apiCalls: 0` + `durationMs` 的时长行，见
   *  `SessionManager.flushBackgroundUsage`）。 */
  takeBackgroundUsage(): UsageInfo | undefined {
    const u = this.backgroundUsage.finish();
    const durationMs = this.backgroundDurationMs;
    this.backgroundUsage.reset();
    this.backgroundDurationMs = 0;
    if (!u) return durationMs > 0 ? { apiCalls: 0, durationMs } : undefined;
    return durationMs > 0 ? { ...u, durationMs } : u;
  }

  /** 上下文水位同步进回合账。`lastCallTotal` / `contextMax` 在事件流里独立更新，
   *  故每个出口前同步一次（`contextUsed`/`contextMax` 只存不参与算术，漏同步只
   *  影响这两栏的时效，不影响 token 账）。 */
  private syncUsageContext(): void {
    this.turnUsage.setContext({ used: this.lastCallTotal || undefined, max: this.contextMax });
  }

  private finishTurn(stopReason: string, backgroundKind?: 'compact' | 'goal-idle' | 'task'): void {
    if (!this.turnSettlement.isTurnActive()) return;
    this.turnWatchdog.disarm();
    this.questions.settleOpen('turn-end');
    this.engineTurn = undefined;
    this.retryKernel.submit({
      kind: 'retry.control',
      op: 'turn-ended',
      turnId: this.turnId,
      turnStatus: stopReason === 'cancelled' ? 'cancelled' : stopReason === 'error' ? 'failed' : 'completed',
    });
    if (stopReason === 'cancelled') this.cancelPendingSteers();
    this.syncUsageContext();
    const usage = this.turnUsage.finish();
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'turn-finished',
      stopReason,
      ...(backgroundKind !== undefined ? { backgroundKind } : {}),
      ...(this.goalSnapshot ? { activeGoal: this.goalSnapshot.status === 'active' } : {}),
      usage,
      backgroundPending: this.bg.hasPending(),
      resolvedModel: this.routed ? `${this.routed.provider}/${this.routed.model}` : undefined,
      emitIdle: false,
    });
  }
  /**
   * DSH 会话存在性探针。**只有服务端明确返回 null 才算不存在**。
   *
   * `session/projections` 的 wire 回执：
   * - `null` → 持久化中无此会话；
   * - `{kind:'sequenced'|'migration-required', values}` → 会话存在。
   *
   * transport / 业务错误 / 畸形载荷全部上抛。绝不能把它们吞成 false：调用方会把
   * “读不到”当成“不存在”，转去 session/create；而 DSH 的 create 对已启动会话会
   * 生成一个新 id，导致引擎侧上下文静默丢失、上层却看不到 id 变化。
   */
  private async sessionExists(sessionId: string): Promise<boolean> {
    const conn = this.host.conn();
    if (!conn) {
      throw new Error(L('dsh 未连接，无法确认会话状态；本次未新建会话', 'dsh is not connected, so the session state cannot be verified; no session was created'));
    }
    // 探针 + 存量砖化自愈 + 重试 + 恢复备份是一条完整事务（见 dshSessionProbe）。
    const result = await probeDshSession({
      conn,
      sessionId,
      home: this.opts.dshHome ?? dshHome(),
      cwd: this.opts.cwd,
      timeoutMs: DSH_CONTROL_TIMEOUT_MS,
    });
    if (result.kind === 'exists') return true;
    if (result.kind === 'missing') return false;
    if (result.kind === 'malformed') {
      compatAudit.record('dsh', 'parse-error', 'session/projections(existence):value', result.value);
    } else {
      compatAudit.record('dsh', 'rejected-method', 'session/projections(existence)', result.detail);
    }
    throw new Error(result.message);
  }

  /**
   * 只用于**全新会话**路径的 create + conflict 兜底。
   *
   * 恢复既有会话绝不能走这里：DSH 的 session/create 对已启动会话会 mint 一个新 id，
   * 既有上下文不会续接。恢复路径必须是 `sessionExists → follow+prompt`。
   * create 返回不同 id 时如实留痕并采用服务端值：这是全新会话的竞态结果，不是恢复降级。
   */
  private async createFreshSession(sessionId: string, withPreset: boolean): Promise<string> {
    const first = await this.createSessionOnce(sessionId, withPreset);
    if (first.sid) {
      if (first.sid !== sessionId) {
        log.warn('dsh', 'session/create returned a different id for a fresh session — adopting server id', { sessionId, createdId: first.sid });
      }
      return first.sid;
    }
    if (!first.conflict) return '';
    // 竞态下 id 在 create 前被别处绑定到另一 cwd：与旧行为一致，换新 id 重建。
    log.warn('dsh', 'session/create id already bound to another cwd — recreating with a fresh id', { sessionId });
    return (await this.createSessionOnce(randomUUID(), withPreset)).sid;
  }

  /** 恢复目标确认不存在后，新建一个**不同 id** 的替代会话。
   *  新 id 是给 SessionManager 的降级信号（prior !== new → 触发本地历史补种）。 */
  private async createReplacementSession(withPreset: boolean): Promise<string> {
    return (await this.createSessionOnce(randomUUID(), withPreset)).sid;
  }

  private async createSessionOnce(sessionId: string, withPreset: boolean): Promise<{ sid: string; conflict: boolean }> {
    const conn = this.host.conn();
    if (!conn) return { sid: '', conflict: false };
    let call = await dshRpc(conn, 'session/create', sessionCreateArgs({ cwd: this.opts.cwd, sessionId, agentPreset: withPreset ? this.opts.agentPreset : undefined }), DSH_CONTROL_TIMEOUT_MS);
    // 两类 preset 拒绝都降级为「不带 preset 重建」：
    //   · conflict —— 既有会话记着别的 preset，不带即收养（dsh 侧 requested===undefined 恒放行）；
    //   · not-found —— preset 值失效（settings 手编错值 / 自定义 preset 被删 / dsh 降级）。
    //     不兜底则所有新 dsh 会话都建不出来（落入下方通用失败分支）。
    if (!call.ok && 'error' in call && (call.error.code === 'agent-preset/conflict' || call.error.code === 'agent-preset/not-found')) {
      log.warn('dsh', 'session/create preset rejected — retrying without preset', { sessionId, code: call.error.code });
      // 就地清当前实例的 preset：否则本实例每次 server 换代（ensureLive）都会
      // 重发失效值 → 再撞 → 再降级，每代重复双 RPC + 告警，直至会话重开。
      this.opts.agentPreset = undefined;
      call = await dshRpc(conn, 'session/create', sessionCreateArgs({ cwd: this.opts.cwd, sessionId }), DSH_CONTROL_TIMEOUT_MS);
    }
    if (!call.ok) {
      const message = 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`;
      log.warn('dsh', 'session/create failed', { sessionId, message });
      return { sid: '', conflict: 'error' in call && call.error.code === 'session/conflict' };
    }
    const created = parseSessionCreated(call.value);
    if (!created) {
      compatAudit.record('dsh', 'parse-error', 'session/create:value', call.value);
      return { sid: '', conflict: false };
    }
    // 用响应里**服务端已解析**的 preset 回写（agentPreset 投影 init 自会话 header，
    // 故该值即实跑值；web profile 恒装 roster，正常拓扑下必有值）。
    // 这一步同时自愈三条路径：未配置用户的 fork（header 曾被 codec 的 minimal
    // 兜底钉住）、上面的降级重建、以及升级前建的 legacy 会话（首次建连即回填）。
    if (created.agentPreset !== this.opts.agentPreset) {
      this.opts.agentPreset = created.agentPreset;
      this.kernel.applyIntent(decodeDshSessionMetaFrame({ agentPreset: created.agentPreset }));
    }
    return { sid: created.sessionId, conflict: false };
  }

  /** 权限档断言：/permission <preset> 经 Typert commands/execute 下发。 */
  private async assertPermissionPreset(): Promise<void> {
    const conn = this.host.conn();
    if (!conn) return;
    const preset = this.mode === 'yolo' ? 'danger-full-access' : 'workspace-write';
    const call = await dshRpc(
      conn,
      COMMANDS_EXECUTE_ENDPOINT,
      commandsExecuteArgs(this.sessionID, `/permission ${preset}`),
      DSH_CONTROL_TIMEOUT_MS,
    );
    if (!call.ok) {
      const message = 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`;
      log.warn('dsh', 'permission preset assert failed', { sessionId: this.sessionID, preset, message });
      compatAudit.record('dsh', 'rejected-method', 'commands/execute(/permission)', message);
      return;
    }
    const exec = parseCommandExecution(call.value);
    if (!exec.matched) {
      compatAudit.record('dsh', 'rejected-method', 'commands/execute(/permission)', 'command not registered');
    } else if (!exec.ok) {
      log.warn('dsh', 'permission preset refused', { sessionId: this.sessionID, preset, text: exec.text });
    }
  }

  /**
   * Goal（长任务模式）：经 `commands/execute` 发 `/goal <objective>`。
   *
   * dsh 的 goal 是**引擎侧自动续跑**：`activation: armed` 时引擎在回合收尾后
   * 自起下一轮，直到模型 `update_goal action:'complete'` 或达到 `maxGoalRounds`。
   * 与 CyberSlots 的 `setGoal(objective)` 语义一致（用户显式设定目标）。
   *
   * 状态回流走**会话事件 `goal/change`**（全量快照，见 onEvent 的 goal 分支），
   * 不靠命令回执文本 —— 后者是人类可读文案，解析它等于把 UI 绑到措辞上。
   */
  async setGoal(objective: string): Promise<void> {
    // 已有 goal 时 `/goal <obj>` 会 409 类拒绝（引擎侧单 goal 约束）：先 clear 再建。
    // 这与 kimi 的「先 cancel 再建」同口径（对齐 codex clear+set）。
    await this.runGoalCommand('clear').catch(() => undefined);
    await this.runGoalCommand(objective);
  }

  /** pause / resume / clear（`GoalControlAction` 三值与 dsh 的 `/goal` 子命令一一对应）。 */
  async controlGoal(action: GoalControlAction): Promise<void> {
    await this.runGoalCommand(action);
  }

  /** 发一条 `/goal <arg>` 并解析回执；失败按 compatAudit 记账（同 assertPermissionPreset 口径）。 */
  private async runGoalCommand(arg: string): Promise<void> {
    await this.runSlashCommand(`/goal ${arg}`, '/goal');
  }

  /** 上下文压缩（委托 `DshCompaction`）。 */
  async compact(): Promise<void> {
    return this.compaction.compact();
  }

  /** 拉取命令目录并发布 `commands.update`（委托 `DshCommandsPlugins`）。 */
  private refreshCommands(): Promise<void> {
    return this.commandsPlugins.refreshCommands();
  }

  /** 引擎注册表斜杠命令派发（委托 `DshCommandsPlugins`）。 */
  async command(name: string, args: string, attachments?: string[]): Promise<void> {
    return this.commandsPlugins.command(name, args, attachments);
  }

  /** 斜杠命令统一执行器（委托 `DshCommandsPlugins`）。 */
  private runSlashCommand(
    line: string,
    label: string,
    opts: { timeoutMs?: number; notFound?: string; attachments?: Array<Record<string, unknown>>; receipt?: boolean } = {},
  ): Promise<string> {
    return this.commandsPlugins.runSlashCommand(line, label, opts);
  }

  /** selectModel 热切换（slug = provider/model；effort 独立轴随绑）。 */
  private async applySelectModel(slug: string, effort?: string): Promise<void> {
    const conn = this.host.conn();
    if (!conn) return;
    const idx = slug.indexOf('/');
    if (idx <= 0) return;
    const provider = slug.slice(0, idx);
    const model = slug.slice(idx + 1);
    const call = await dshRpc(
      conn,
      'session/selectModel',
      sessionSelectModelArgs(this.sessionID, provider, model, effort),
      DSH_CONTROL_TIMEOUT_MS,
    );
    if (!call.ok) {
      const message = 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`;
      log.warn('dsh', 'session/selectModel failed', { sessionId: this.sessionID, slug, message });
      compatAudit.record('dsh', 'rejected-method', 'session/selectModel', message);
      // 上抛：用户显式切模型必须得到可见失败，绝不留下「界面新、引擎旧」的分叉。
      throw new Error(L(`切换模型失败：${message}`, `Model switch failed: ${message}`));
    }
    this.routed = { provider, model };
    this.effort = effort;
  }

  /** effort 轴热切换：沿当前路由重发 selectModel（只换 reasoningEffort）。 */
  private async applyEffort(effort: string): Promise<void> {
    const slug = this.explicitModel ? this.modelId : this.routed ? `${this.routed.provider}/${this.routed.model}` : '';
    if (!slug) return;
    await this.applySelectModel(slug, effort);
  }

  /** 启动时的当前路由兜底：目录 default（follow 快照 modelSelection 投影的
   *  前菜 —— 快照到达后以其为准精化）。 */
  private async adoptCurrentModel(): Promise<void> {
    const c = await this.catalog.get().catch(() => undefined);
    const d = c?.defaultSelection;
    if (!d || this.explicitModel) return;
    this.adoptSelection(d);
  }

  private adoptSelection(sel: DshModelSelection): void {
    this.routed = { provider: sel.provider, model: sel.model };
    this.modelId = `${sel.provider}/${sel.model}`;
    this.effort = sel.reasoningEffort ?? this.effort;
  }

  /** 附件装配：图片转 base64 image part（白名单与 DSH 四种 mediaType 一致），
   *  其余退化路径文本注记（DSH prompt 无 file part 形态）。 */
  private buildContent(text: string, attachments?: string[]): Array<Record<string, unknown>> {
    const parts: Array<Record<string, unknown>> = [];
    const pathNotes: string[] = [];
    for (const path of attachments ?? []) {
      const img = readInlineImage(path);
      if (img) parts.push({ type: 'image', mediaType: img.mediaType, data: img.data, name: basename(path) });
      else pathNotes.push(path);
    }
    let full = text;
    if (pathNotes.length) full += (full ? '\n' : '') + pathNotes.map((p) => '[附件] ' + p).join('\n');
    if (full.trim() || parts.length === 0) parts.unshift({ type: 'text', text: full });
    return parts;
  }

  private emitModels(): void {
    this.kernel.applyIntent(decodeDshModelsFrame(this.modelId, this.catalogModels));
  }

  /** 实时增量入账：attemptId 换人即开新账（漏收 start 帧时自愈）。 */
  private noteLiveDelta(kind: 'text' | 'thinking', attemptId: string | undefined, text: string): void {
    if (!attemptId) return;
    if (this.liveAttempt?.attemptId !== attemptId) {
      this.liveAttempt = { attemptId, text: '', thinking: '' };
    }
    const live = this.liveAttempt;
    if (kind === 'text') live.text += text;
    else live.thinking += text;
  }

  /**
   * 实时文本补发：台账记着本端已显示的正文/思考全文，补发目标全文相对台账的
   * 新增后缀（目标不是台账前缀 = 对不上，保持现状不动，避免乱序错字）。
   * 补发只落在在途回合上 —— 非在途回合仅回填台账（本轮不渲染）。
   */
  private repairLiveText(text: string, thinking: string): void {
    const live = this.liveAttempt;
    if (!live) return;
    const textTail = suffixOf(text, live.text);
    const thinkingTail = suffixOf(thinking, live.thinking);
    live.text = text;
    live.thinking = thinking;
    if (!this.turnActive || this.cancelRequested) return;
    if (textTail) this.kernel.applyIntent(decodeDshStreamDeltaFrame(this.turnId, 'text', textTail));
    if (thinkingTail) this.kernel.applyIntent(decodeDshStreamDeltaFrame(this.turnId, 'thinking', thinkingTail));
  }

  /** 一次真实 API 调用的计量入账（三 input 字段互斥计数；reasoning 是
   *  output 的子集明细，不参与累加 —— 累加会重复计数）。 */
  private applyUsage(u: DshTokenUsage, turn?: number): void {
    const raw = { input: u.input, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, output: u.output };
    if (turn && this.engineTurn && turn !== this.engineTurn) {
      this.backgroundUsage.addRaw(raw, { calls: 1 });
      return;
    }
    this.turnUsage.addRaw(raw, { calls: 1 });
    this.lastCallTotal = u.input + u.output + u.cacheRead + u.cacheWrite;
    if (this.lastCallTotal > 0) this.kernel.applyIntent(decodeDshUsageFrame(this.lastCallTotal, this.contextMax));
  }
}

// ------------------------------------------------------------------ utils

// 启动外层 deadline：必须 > host READY_TIMEOUT_MS（75s，覆盖源码树形态 tsx
// 冷编译首跑），否则外层先杀导致「刚编译完就被重启」。
const DSH_START_DEADLINE_MS = 90_000;
/** assistant-stream 去重键台账上限（只保留最近窗口；超限丢最旧键）。 */
const DSH_STREAM_CHUNK_KEY_CAP = 4096;
const DSH_CONTROL_TIMEOUT_MS = 15_000;
/** 撤回时等待 `agent/inbox/spliced` 回填 engineItemId 的上限：prompt 回执与插入帧
 *  在实测里相邻到达（同一 agent 循环），1.5s 足够覆盖事件流抖动；超时按 unknown
 *  返回（不猜「已消费」）。 */
const DSH_STEER_SPLICE_WAIT_MS = 1_500;

/** 目标全文相对已显示前缀的新增后缀；目标不是前缀（对不上）时返回 ''。 */
function suffixOf(full: string, shown: string): string {
  return full.length > shown.length && full.startsWith(shown) ? full.slice(shown.length) : '';
}

/**
 * 子代理派发工具判据。DSH 的工具名**配置驱动**（`tool-subagent` 的 `toolName` 默认
 * `subagent`），出厂还并列一个 `subagent_fork`（one-shot fork 派发）—— 两者都是
 * 「派发一张子代理卡」，故按前缀族判定，与渲染层 `isSubagentDelegationTool`
 * （`name === 'subagent' || name.startsWith('subagent_')`）同口径。
 *
 * **控制面工具不算**（`send_message` / `list_agents` / `interrupt_agent`）：它们操作
 * 已存在的子代理，本身是普通工具调用，映射成任务卡会凭空多出「一张正在派发的卡」。
 */
function isSubagentToolName(name: string): boolean {
  return name === 'subagent' || name.startsWith('subagent_');
}

/** 非空字符串取值（空串与缺省同义 —— 空标题/空任务书都不该建键）。 */
function strOf(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

const DSH_WIRE_TYPE_BY_KIND: Partial<Record<DshNormalizedEvent['kind'], string>> = {
  turnStart: 'turn/start',
  turnEnd: 'turn/end',
  assistantSettled: 'assistant/message',
  userMessage: 'user/message',
  inboxSpliced: 'agent/inbox/spliced',
  subagentCatalog: 'subagent/catalog',
  subagentSettled: 'user/message:subagent-settled',
  toolCall: 'tool/call',
  toolResult: 'tool/result',
  requestContext: 'request/context',
  goalChange: 'goal/change',
  retryScheduled: 'llm/retry',
  todoWrite: 'todo/write',
  planMode: 'plan/mode',
  compactionStart: 'compaction/start',
  compactionEnd: 'compaction/end',
  workflowRunStart: 'tool-workflow/run-start',
  workflowAgentStart: 'tool-workflow/agent-start',
  workflowAgentEnd: 'tool-workflow/agent-end',
  workflowRunEnd: 'tool-workflow/run-end',
};
