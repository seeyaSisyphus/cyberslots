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

import { optStr as strOf } from '@shared/jsonNarrow';
import type {
  DshCatalog,
  ErrorRetryRateLimitPolicy,
  GoalControlAction,
  GoalInfo,
  PermissionMode,
  UsageInfo,
  WorkflowRunView,
} from '@shared/types';
import {
  DialectCensusTracker,
  EngineSessionPipeline,
  RetryKernelController,
  TurnLifecycleKernel,
  TurnSettlementController,
  type DialectCensusSnapshot,
  type EmittedEventSink,
  type ResolvedProtocolProfile,
} from '../ir';
// 单源：profile 定义在插件层，适配器只引用（保留 `DEFAULT_DSH_FALLBACK_PROFILE`
// 这个既有导出名，测试与 wire 解码仍从本文件取）。插件对适配器只是 createAdapter
// 里的**动态** import，故此处静态引用不构成模块初始化环。
import { DEFAULT_DSH_FALLBACK_PROFILE } from '../plugins/dsh.plugin';

import type { ToolCardController } from '../lifecycle/toolCardController';
import { QuestionFlowController } from '../lifecycle/questionFlowController';
import { isWorkflowToolName } from '../workflowView';
import type { EffortSwitchEffect } from '@shared/effortSwitchEffect';
import { effortEffectFromSent, normalizeEffortInput, settingSwitchError, type SettingSwitchAxis } from '../settingSwitchHelpers';
import type {
  CommandCatalogAware,
  Compactable,
  ContextWindowAware,
  Continuable,
  DialectCensusAware,
  EffortSyncable,
  EngineAdapter,
  Forkable,
  Goalable,
  InFlightUsageSnapshot,
  McpAccessSyncable,
  RateLimitPolicyAware,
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
import { BlockedRetryTurnGuard, evaluateBlockedEngineRetry } from '../turnRetry';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { BackgroundLedger } from '../backgroundLedger';
import { DshSubagentBackground } from './DshSubagentBackground';
import { DshRailTasks } from './dshRailTasks';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { dshHome } from './resolveDsh';
import {
  createDshFreshSession,
  createDshReplacementSession,
  formatDshCreateSessionError,
  type DshSessionCreateHost,
  type DshSessionCreateResult,
} from './dshSessionCreate';
import { probeDshSession } from './dshSessionProbe';
import { parseJsonObject } from './dshFileEdit';
import {
  decodeDshErrorFrame,
  decodeDshGoalUpdateFrame,
  decodeDshModelsFrame,
  decodeDshModesFrame,
  decodeDshRetryNoticeText,
  decodeDshSessionMetaFrame,
  decodeDshSessionStatusFrame,
  decodeDshStreamDeltaFrame,
  decodeDshSubagentHydrateFrame,
  decodeDshSubagentOpenFrame,
  decodeDshThinkingFrame,
  decodeDshToolCardFrame,
  decodeDshUsageFrame,
} from './dshWireDecoder';
import {
  DshLiveAttemptTracker,
  dispatchDshEvent,
  stopReasonOfDshTurnEnd,
  type DshEventHost,
} from './dshAdapterEvents';
import { answerDshPermission, type DshQuestionFlow, type DshQuestionHost } from './dshAdapterQuestions';
import { requestDshContinuation } from './dshContinuation';
import { DshJobRuntime } from './DshJobRuntime';
import { DshWorkflowCoordinator } from './dshWorkflowRun';
import { DshSubagentRuntime } from './dshSubagentRuntime';
import { DshCommandsPlugins } from './dshCommandsPlugins';
import { DshCompaction, errMsg } from './dshCompaction';
import { dshPromptErrorText, queueDshPromptWithWriterRecovery } from './dshWriterRecovery';
import { DSH_CARD_IMAGE_CACHE_MAX_BYTES, dshImageRefToDataUrl, type DshCardImageFailure } from '../codec/dshCodec';
import { DshCatalogService } from './DshCatalog';
import { DshMcpSessionController, type DshMcpSessionBridge } from './dshMcpSession';
import {
  dshDriftModesFrameArgs,
  dshPresetForMode,
  dshReadOnlyAbortedResult,
  dshReadOnlyAttestationFailure,
  dshReadOnlyEchoDriftReason,
  dshReadOnlyProjectionDriftReason,
  type DshReadOnlyAbortedResult,
} from './dshReadOnlyPolicy';
import type { DshServerHost } from './DshServerHost';

/** 既有导出名保持稳定（ir/protocolProfile.test、dshWireDecoder.test 从这里取）。 */
export { DEFAULT_DSH_FALLBACK_PROFILE };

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
> &
  Partial<Pick<DshServerHost, 'acquireDesktopHold'>>;
import {
  COMMANDS_EXECUTE_ENDPOINT,
  SESSION_PROJECTIONS_ENDPOINT,
  USER_QUESTIONS_HOLD_TIMEOUT_ENDPOINT,
  commandsExecuteArgs,
  dshRpc,
  dshRpcFailureDetail,
  dshRpcWithTimeoutRetry,
  parseCommandExecution,
  parseSessionForked,
  parseSessionPermissionPreset,
  parseSessionPlanActive,
  parseSubagentDetail,
  sessionCancelArgs,
  sessionForkArgs,
  sessionProjectionsArgs,
  sessionPromptArgs,
  sessionSelectModelArgs,
  userQuestionHoldTimeoutArgs,
  sessionUpdateQueueArgs,
  type DshDroppedImage,
  type DshImageAttachmentRef,
  type DshModelSelection,
  type DshNormalizedEvent,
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
  /** 只读 sidechat：锁定 `/permission read-only`（fail-closed）与只读审批秒拒。 */
  readOnly?: boolean;
  /** 回合活性看门狗（分钟）：连续无 follow 事件判僵死并中止；0 = 关。 */
  turnTimeoutMin?: number;
  /** DSH_HOME 覆盖（**仅供测试注入**，与 `codec/dshCodec` 的同名 ctx 字段同义）：
   *  工具结果里的图片实体要按**引擎真正解析的那个 home** 去读；缺省 = `dshHome()`
   *  （env `DSH_HOME` > `~/.dsh`，与宿主 spawn 引擎时继承的 env 同源）。 */
  dshHome?: string;
  /** 共享宿主会话级 MCP 桥接上下文（内置 4 路 + 外部用户 MCP，经 `csMcp/syncSession` 热对账）。 */
  mcpSession?: DshMcpSessionBridge;
  protocolProfile?: ResolvedProtocolProfile;
}

/** 一条已受理、尚未被引擎消费的 steer 的**协议私有索引**。
 *
 *  K8（`pipeline.steer`）持有 messageId / 回合号 / 确认幂等；这里只保留
 *  `agent/inbox/spliced.inserted[].id`（`session/updateQueue` 的 itemId）与等待
 *  唤醒口 —— 两者都是 dsh 协议内部坐标，宿主不接触。 */
interface DshPendingSteer {
  messageId: string;
  /** 引擎收件箱项 id（spliced 回填）；缺省 = 还没看到插入帧。 */
  engineItemId?: string;
  /** 等待 spliced 的唤醒口（并发撤回共享 K8 ticket，不覆盖 wake）。 */
  wake?: () => void;
  /** 唤醒原因：spliced 回填了 id / 已被消费 / 已撤销 / 回合收尾等不可判定。 */
  wakeReason?: 'spliced' | 'consumed' | 'cancelled' | 'unknown';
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
    DialectCensusAware,
    EffortSyncable,
    RateLimitPolicyAware,
    McpAccessSyncable
{
  readonly steerConfirmable = true;

  private sessionID = '';
  /** 当前回合的**引擎**轮次号（`turn/start.turn` 回填）。与本地 `turnId` 自增
   *  计数**不是同一口径**：恢复既有会话时引擎轮次可以远大于适配器计数，故只能用
   *  它来判「这条事件属于当前回合」。 */
  private engineTurn: number | undefined;
  /** 经 `RetryKernelController` 按 `retryId` 去重、回合边界清零的引擎重试公告状态机。 */
  private readonly retryKernel: RetryKernelController;
  private rateLimitPolicyGetter: (() => ErrorRetryRateLimitPolicy) | undefined;
  private readonly blockedRetries = new BlockedRetryTurnGuard();
  private lastCancelRpcFailed = false;
  private disposed = false;

  setRateLimitPolicyGetter(getter: () => ErrorRetryRateLimitPolicy): void {
    this.rateLimitPolicyGetter = getter;
  }
  private modelId: string;
  /** 用户显式选过模型（构造入参或 setModel）—— follow 快照的 modelSelection
   *  投影不再覆盖。 */
  private explicitModel: boolean;
  private effort: string | undefined;
  private mode: PermissionMode;
  private readonly readOnly: boolean;
  private readOnlyPresetApplied = false;
  private readOnlyPresetEchoVerified = false;
  private readOnlyPlanDriftSeen = false;
  private readOnlyDriftSeen = false;
  private readOnlyDriftReason: string | undefined;
  private readOnlyAttestedOnce = false;
  private readOnlySettlementFailed = false;
  /** `/permission <preset>` 与当前 `this.mode` 是否尚未对齐：失败置真（`default`/`auto`
   *  下不阻断启停，下次 `prompt`/`continueTurn` 前置补发；`yolo` 直接 fail-closed）。 */
  private permissionSyncPending = false;
  /** Plan 态（适配器权威；与引擎 `plan/mode` 事件互校准）。 */
  private planMode = false;
  /** Plan 切换串行链（防在途切换把后一次意图误判为无操作而丢弃）。 */
  private planChain: Promise<void> = Promise.resolve();
  /** server 代次绑定 — 进程更替后 prompt 前重建会话/重订阅。 */
  private boundGen = -1;
  private ensureLivePromise: Promise<void> | undefined;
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
  private readonly hydratedSubagentStats = new Map<string, { totalTokens?: number; totalToolUseCount?: number }>();
  private readonly hydrateSeqByCallId = new Map<string, number>();
  private readonly appliedHydrateSeqByCallId = new Map<string, number>();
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
  /** 实时 attempt + 最近收口标记状态机（含 late thinking 暂存、分叉冻结与迟到基线拦截）。 */
  private readonly liveAttempt = new DshLiveAttemptTracker();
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
  /** 通用后台作业（bash run_in_background 等 `job/*` 事件）入账/结算，与 workflow/子代理共用账本。 */
  private readonly jobRuntime: DshJobRuntime;
  private readonly subagentRuntime: DshSubagentRuntime;
  private readonly workflow: DshWorkflowCoordinator;
  private readonly compaction: DshCompaction;
  private readonly commandsPlugins: DshCommandsPlugins;
  private readonly mcpSession: DshMcpSessionController | undefined;
  private readonly catalog: DshCatalogService;
  private catalogModels: string[] = [];
  private catalogEfforts = new Map<string, { efforts?: string[]; defaultEffort?: string }>();
  private lastThinkingSignature = '';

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
    this.pipeline = new EngineSessionPipeline({
      engine: 'dsh',
      sessionId: opts.sessionId ?? opts.resumeSessionId ?? `dsh:${opts.cwd}#${++DshAdapter.nextKernelSeq}`,
      emit,
      profile: opts.protocolProfile ?? DEFAULT_DSH_FALLBACK_PROFILE,
      toolCardOptions: { getCwd: () => this.opts.cwd },
    });
    this.turnUsage = new TurnUsageAccumulator({ profile: this.pipeline.profile.usage });
    this.backgroundUsage = new TurnUsageAccumulator({ profile: this.pipeline.profile.usage });
    this.kernel = this.pipeline.turnKernel;
    this.toolCards = this.kernel.toolCards;
    this.questions = new QuestionFlowController<DshQuestionFlow>({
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
    this.bg = new BackgroundLedger(
      { emit: (s) => this.kernel.applyIntent({ kind: 'background.status', ...s }) },
      this.pipeline.profile.background ?? { pendingChannel: false },
    );
    this.turnSettlement = this.pipeline.settlement;
    this.railTasks = new DshRailTasks((frame) => this.kernel.applyIntent(frame));
    this.subagentBackground = new DshSubagentBackground(this.bg, this.railTasks);
    this.jobRuntime = new DshJobRuntime(this.bg, this.railTasks);
    this.modelId = opts.modelId ?? '';
    this.explicitModel = this.modelId.includes('/');
    this.effort = opts.effort;
    this.readOnly = opts.readOnly === true;
    this.mode = this.readOnly ? 'default' : (opts.permissionMode ?? 'default');
    this.planMode = this.readOnly ? false : opts.planMode === true;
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
      addTurnUsage: (raw, accOpts) =>
        this.turnUsage.addSubagentRaw(raw, { ...accOpts, timing: { untimed: 'engine-no-signal' } }),
      addBackgroundUsage: (raw, accOpts) =>
        this.backgroundUsage.addRaw(raw, { ...accOpts, timing: { untimed: 'engine-no-signal' } }),
      hydrateSubagent: (childId, callId, hOpts) => this.hydrateSubagent(childId, callId, hOpts),
      subagentCardProfile: this.pipeline.profile.subagentCard,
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
      ...(this.pipeline.profile.compaction ? { compactionProfile: this.pipeline.profile.compaction } : {}),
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
    this.mcpSession = opts.mcpSession ? new DshMcpSessionController(opts.mcpSession) : undefined;
  }

  private async lockReadOnlyBeforeSubscribe(): Promise<boolean> {
    this.readOnlyPresetApplied = false;
    this.readOnlyPresetEchoVerified = false;
    this.readOnlyPlanDriftSeen = false;
    this.readOnlyDriftSeen = false;
    this.readOnlyDriftReason = undefined;
    this.readOnlyAttestedOnce = false;
    await this.assertPermissionPreset({
      timeoutMs: DSH_SESSION_LIFECYCLE_TIMEOUT_MS,
      retryOnTimeout: true,
      throwOnFailure: true,
    });
    if (this.disposed) return false;
    await this.ensureReadOnlyPlanInactive(DSH_SESSION_LIFECYCLE_TIMEOUT_MS);
    return !this.disposed;
  }

  private mcpSyncInput() {
    return {
      hostGen: this.boundGen,
      getHostGen: () => this.host.gen,
      engineSessionId: this.sessionID,
      getConn: () => this.host.conn(),
      cwd: this.opts.cwd,
      permissionMode: this.mode,
      isDisposed: () => this.disposed,
    };
  }

  private assertReadOnlyAttestation(attested?: { hostGen: number; sessionId: string }, preDispatch = false): void {
    const detail = dshReadOnlyAttestationFailure({
      readOnly: this.readOnly,
      disposed: this.disposed,
      sessionId: this.sessionID,
      readOnlySettlementFailed: this.readOnlySettlementFailed,
      readOnlyDriftSeen: this.readOnlyDriftSeen,
      readOnlyDriftReason: this.readOnlyDriftReason,
      preDispatch,
      permissionSyncPending: this.permissionSyncPending,
      hostGen: this.host.gen,
      boundGen: this.boundGen,
      attested,
    });
    if (detail) {
      throw new Error(
        L(
          `只读分支投递前断言失败（${detail}）`,
          `Read-only attestation failed before dispatch (${detail})`,
        ),
      );
    }
  }

  private async syncMcpBeforeSubscribe(mcpSession: DshMcpSessionController, markDirty: boolean): Promise<boolean> {
    this.boundGen = this.host.gen;
    mcpSession.registerBinding(this.boundGen, this.sessionID);
    if (markDirty) mcpSession.markSyncPending();
    await this.syncMcpAccess().catch(() => undefined);
    return !this.disposed;
  }

  /** 热对账当前会话的共享 MCP 路由授权与 DSH 桥接服务清单（内置/外部/禁用工具/语言变更即时生效）。 */
  async syncMcpAccess(): Promise<void> {
    if (!this.mcpSession || this.disposed || !this.sessionID || this.boundGen < 0) return;
    await this.mcpSession.syncLiveAccess(this.mcpSyncInput());
  }

  // ------------------------------------------------------------ lifecycle

  async start(): Promise<{ engineSessionId: string }> {

    if (this.readOnly) {
      this.readOnlyPresetApplied = false;
      this.readOnlyPresetEchoVerified = false;
      this.readOnlyPlanDriftSeen = false;
      this.readOnlyDriftSeen = false;
      this.readOnlyDriftReason = undefined;
      this.readOnlyAttestedOnce = false;
      this.readOnlySettlementFailed = false;
    }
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
    const releaseDesktopHold = this.host.acquireDesktopHold?.();
    let startHostGen = -1;
    let pendingCandidateSid: string | undefined;
    try {
      await this.host.ensure();
      if (this.disposed) return { engineSessionId: this.sessionID || this.opts.sessionId };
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
      startHostGen = this.host.gen;
      let catalogPushed = false;
      this.catalog.get().then((c) => {
        if (this.disposed || catalogPushed || this.host.gen !== startHostGen) return;
        if (c.error || c.models.length === 0) return;
        this.acceptCatalog(c);
      }).catch(() => undefined);
      this.catalogUnsub?.();
      this.catalogUnsub = this.catalog.onUpdated((c) => {
        if (this.disposed) return;
        catalogPushed = true;
        this.acceptCatalog(c);
      });

      // 恢复与会话创建是两条**不同**的 DSH 路径：
      // - 已有会话：直接 follow + 后续 prompt（prompt 会 resolveAgent 并恢复）；
      // - 只有确认不存在时才 session/create（DSH 对已启动会话会新建一个 id）。
      // `session/projections` 是存在性探针；探针失败绝不降级为 create（那会把
      // “读不到状态”误判成“会话不存在”，继而静默丢上下文）。
      const resumeId = this.opts.resumeSessionId;
      let created: DshSessionCreateResult;
      if (resumeId) {
        const exists = await this.sessionExists(resumeId);
        if (this.disposed) return { engineSessionId: this.sessionID || resumeId };
        if (exists) {
          log.info('dsh', 'resume target exists — reusing without session/create', { sessionId: resumeId });
          created = { sid: resumeId };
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
          created = await this.createReplacementSessionOutcome(true, startHostGen);
        }
      } else {
        // 全新会话（无 resume 目标）：此时才允许 create。注意这里**不能**先探针再复用：
        // SessionManager 在 cwd 绑定的会话目录变化时会主动不传 resumeSessionId，目的正是
        // 要求新开一个引擎会话；若探到旧 id 仍存在就复用，会把会话拉回旧 cwd。
        created = await this.createFreshSessionOutcome(this.opts.sessionId, true, startHostGen);
      }
      const assertStartHostAlive = (cleanupMcpGen?: number): void => {
        if (!this.host.conn() || this.host.gen !== startHostGen) {
          if (cleanupMcpGen !== undefined) {
            this.mcpSession?.retire(cleanupMcpGen);
            this.boundGen = -1;
          }
          throw new Error(L('dsh 服务在会话初始化期间退出，请重试', 'dsh server exited during session initialization; please retry'));
        }
      };
      if (created.sid) pendingCandidateSid = created.sid;
      if (this.disposed) {
        return { engineSessionId: created.sid || this.sessionID };
      }
      assertStartHostAlive();
      if (!created.sid) throw formatDshCreateSessionError(resumeId ? 'resume' : 'fresh', created);
      this.sessionID = created.sid;
      // 契约 835：只读分支必须先锁死只读档与关闭 Plan 并完成投影回执，再建立订阅与模型配置；
      // 候选绑定延迟到确认仍处 startHostGen 且即将进入 syncMcpBeforeSubscribe 才转正，避免中途换代或早退泄漏。
      if (this.readOnly && !(await this.lockReadOnlyBeforeSubscribe())) return { engineSessionId: this.sessionID };
      assertStartHostAlive();
      if (pendingCandidateSid) {
        this.mcpSession?.acceptTrackedCandidate(pendingCandidateSid);
        pendingCandidateSid = undefined;
      }
      if (this.mcpSession && !(await this.syncMcpBeforeSubscribe(this.mcpSession, false))) return { engineSessionId: this.sessionID };
      assertStartHostAlive(this.mcpSession ? startHostGen : undefined);
      this.subscribe();
    } finally {
      if (pendingCandidateSid) {
        this.mcpSession?.cleanupTrackedCandidate(pendingCandidateSid, this.host.gen, this.host.conn());
      }
      releaseDesktopHold?.();
    }
    const assertBoundHostAlive = (): void => {
      if (!this.host.conn() || this.host.gen !== this.boundGen) {
        throw new Error(L('dsh 服务在会话初始化期间退出，请重试', 'dsh server exited during session initialization; please retry'));
      }
    };
    // 首订建立即广播归零：清掉 SessionManager 镜像里上一代适配器的残留计数
    //（本实例账本计数为零，但镜像只认事件流、不认实例更替）。同代 follow 重连
    // 不归零 —— 断档补齐后 run-end 仍会到达，计数保持有效。
    this.subagentBackground.rollback();

    // 模型绑定前先确认宿主仍存活且同代，防止 adoptCurrentModel() 调 catalog.get() → host.ensure() 静默复活已停宿主。
    assertBoundHostAlive();
    // 模型绑定：显式 slug → selectModel（effort 随绑）；否则采用目录默认路由
    // （follow 快照的 modelSelection 投影到达后再精化）。
    // 与 session/create 同级走 30s + 超时重试：冷恢复首次触发 resolveAgent()+v3→v4
    // 迁移可超过 15s，15s 超时会导致后续 /permission 也一并撞超时。
    if (this.explicitModel) {
      await this.applySelectModel(this.modelId, this.effort, {
        timeoutMs: DSH_SESSION_LIFECYCLE_TIMEOUT_MS,
        retryOnTimeout: true,
      }).catch(() => undefined);
    } else {
      await this.adoptCurrentModel().catch(() => undefined);
    }
    if (this.disposed) return { engineSessionId: this.sessionID };
    assertBoundHostAlive();
    this.emitModels();

    // 非只读会话保持既有权限档断言位置（`yolo` 失败仍 fail-closed 上抛）；只读已在订阅前锁死。
    if (!this.readOnly) {
      await this.assertPermissionPreset({
        timeoutMs: DSH_SESSION_LIFECYCLE_TIMEOUT_MS,
        retryOnTimeout: true,
        throwOnFailure: this.mode === 'yolo',
      });
      if (this.disposed) return { engineSessionId: this.sessionID };
    }

    // 初始 Plan 态：SessionMeta.planMode 经 opts 带到这里 —— 引擎侧尚未进 Plan，
    // 缺一条 /plan 就会「UI 显示 plan、模型实际未在计划态」。失败只剥离态不阻断
    //（runSlashCommand 已记 compatAudit；minimal 不会到手这一路，见闸口）。
    if (this.planMode && !this.readOnly) {
      assertBoundHostAlive();
      const ok = await this.applyPlanMode(true).catch(() => false);
      if (this.disposed) return { engineSessionId: this.sessionID };
      if (!ok) this.planMode = false;
    }

    assertBoundHostAlive();
    this.kernel.applyIntent(decodeDshModesFrame(this.mode, this.planMode));

    // 命令与插件目录订阅 + 首轮健康检查（收口在 DshCommandsPlugins）。
    await this.commandsPlugins.startSignals();
    if (this.disposed) return { engineSessionId: this.sessionID };
    assertBoundHostAlive();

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
    this.mcpSession?.retireWithCandidates({
      boundGen: this.boundGen,
      currentHostGen: this.host.gen,
      sessionId: this.sessionID,
      conn: this.host.conn(),
    });
    this.blockedRetries.clear();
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
    this.workflow.clearViewsAndPending();
    // goal 快照不跨适配器实例存活：新实例的首订会回放快照里的 goal 事件重建
    //（见 followSnapshot 分支的首订例外 —— 不回放则重启后 goal 显示与「停止即暂停」
    // 双双失效）。
    this.goalSnapshot = null;
    this.turnWatchdog.disarm();
    // 会话销毁：主工具卡状态机与内核同组作废（dispose 不广播收卡，与子代理/工作流卡同口径；
    // 对齐 claude/kimi/codex 的 dispose 清账点）。
    this.pipeline.dispose({ settleOpenTurn: false, sweepReason: false });
    // K6 已在 pipeline.dispose 里按 dispose 全清（含裸 resolved）；这里只清本地
    // flow/step 视图，顺序必须在 pipeline 之后（先 clear 会把 K6 账本 reset 掉，
    // 让 dispose 结算变成空操作）。
    this.questions.clear();
    // 共享 server 不杀 —— host 生命周期由主进程退出流程管理。
  }

  // ------------------------------------------------------------- actions

  private async prepareDispatch(): Promise<{ hostGen: number; sessionId: string } | undefined> {
    this.assertReadOnlyAttestation(undefined, true);
    if (this.disposed) return undefined;
    await this.ensureLive();
    if (this.disposed) return undefined;
    await this.ensurePermissionSynced();
    if (this.disposed) return undefined;
    if (this.readOnly) {
      const att = await this.assertReadOnlyEnforced();
      if (!att.active) {
        throw new Error(
          L(
            `只读分支投递前断言失败（${att.detail ?? 'unknown'}）`,
            `Read-only attestation failed before dispatch (${att.detail ?? 'unknown'})`,
          ),
        );
      }
      this.assertReadOnlyAttestation({ hostGen: this.boundGen, sessionId: this.sessionID });
    } else if (this.mcpSession) {
      await this.mcpSession.syncIfDirty(this.mcpSyncInput());
    }
    if (this.disposed) return undefined;
    return { hostGen: this.host.gen, sessionId: this.sessionID };
  }

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    const attested = await this.prepareDispatch();
    if (!attested) return;
    if (effort && effort !== this.effort) {
      // effort 是 DSH 的 selectModel 独立轴：先热切换再发（失败不阻断 ——
      // 适配器按旧档继续，引擎侧会用路由默认档）。
      await this.applyEffort(effort).catch(() => undefined);
      if (this.disposed) return;
    }
    this.assertReadOnlyAttestation(attested);
    const content = this.buildContent(text, attachments);
    await this.runTurn(content, attested);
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
    const attested = await this.prepareDispatch();
    if (!attested) return false;
    let blockedStale = false;
    const started = await requestDshContinuation({
      conn: () => this.host.conn(),
      sessionId: attested.sessionId,
      turnRunning: () => this.turnActive,
      runTurn: (content) => {
        try {
          if (this.disposed) throw new Error('disposed');
          this.assertReadOnlyAttestation(attested);
        } catch (err) {
          blockedStale = true;
          return Promise.reject(err);
        }
        return this.runTurn(content, attested);
      },
      timeoutMs: DSH_CONTROL_TIMEOUT_MS,
      onError: (err) => log.warn('dsh', 'continueTurn failed', { sessionId: this.sessionID, err: errMsg(err) }),
    });
    return started && !blockedStale;
  }

  /** steer 注入在途回合；无在途回合返回 false（SessionManager 改走排队）。 */
  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    if (!this.turnActive || !this.sessionID || this.cancelRequested) return false;
    const conn = this.host.conn();
    if (!conn) return false;
    const content = this.buildContent(text, attachments);
    // steer 确认靠 user/message 事件回显的 requestId 对上预登记；撤回靠后续
    // agent/inbox/spliced 把 requestId 映射到引擎收件箱项 id。
    const requestId = randomUUID();
    if (messageId) this.pendingSteer.set(requestId, { messageId });
    if (messageId) {
      this.pipeline.steer.registerPending({ messageId, turnId: this.turnId, externalKey: requestId });
    }
    const call = await dshRpc(conn, 'session/prompt', sessionPromptArgs(requestId, this.sessionID, 'steer', content), DSH_CONTROL_TIMEOUT_MS);
    if (!call.ok) {
      this.pendingSteer.delete(requestId);
      if (messageId) this.pipeline.steer.forget(messageId);
      const message = 'transport' in call ? call.transport : call.error.message;
      log.warn('dsh', 'steer rejected', { sessionId: this.sessionID, message });
      return false;
    }
    if (this.cancelRequested) {
      const pending = this.pendingSteer.get(requestId);
      if (pending?.engineItemId) {
        void dshRpc(conn, 'session/updateQueue', sessionUpdateQueueArgs(this.sessionID, pending.engineItemId, { kind: 'remove' }), 1_500)
          .catch(() => undefined);
      }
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
    const begun = this.pipeline.steer.beginCancel(messageId);
    if (begun.status !== 'pending') {
      if (begun.status === 'unsupported') return 'unsupported';
      if (begun.status === 'unknown') return 'unknown';
      log.info('dsh', 'cancelSteer: no pending steer registered', { sessionId: this.sessionID, messageId });
      return 'consumed';
    }
    // 双击/双端并发撤回同一条：K8 共享同一 ticket，只有首个调用方下发协议撤回。
    if (begun.ticket.joined) return begun.ticket.promise;
    const requestId = begun.ticket.externalKey;
    const pending = requestId ? this.pendingSteer.get(requestId) : undefined;
    if (!requestId || !pending) {
      this.pipeline.steer.settleCancel(messageId, 'unknown');
      return begun.ticket.promise;
    }
    return this.runCancelSteer(requestId, messageId, pending);
  }

  /** cancelSteer 的实际流程（并发调用共享 K8 ticket）。 */
  private async runCancelSteer(
    requestId: string,
    messageId: string,
    pending: DshPendingSteer,
  ): Promise<SteerCancelResult> {
    // spliced 帧可能晚于 prompt 回执：短暂等待它回填 engineItemId。等待期内的
    // user/message（消费确认）或 canceled spliced（引擎撤销）会提前唤醒并给出结论。
    if (!pending.engineItemId) {
      const outcome = await this.waitForSteerItem(pending, DSH_STEER_SPLICE_WAIT_MS);
      if (outcome === 'consumed') return this.pipeline.steer.settleCancel(messageId, 'consumed');
      if (outcome === 'cancelled') return this.pipeline.steer.settleCancel(messageId, 'cancelled');
      if (outcome !== 'spliced') return this.pipeline.steer.settleCancel(messageId, 'unknown');
    }
    const itemId = pending.engineItemId;
    if (!itemId) return this.pipeline.steer.settleCancel(messageId, 'unknown');

    const conn = this.host.conn();
    if (!conn) return this.pipeline.steer.settleCancel(messageId, 'unknown');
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
      return this.pipeline.steer.settleCancel(messageId, 'unknown');
    }
    if (call.ok) {
      this.pendingSteer.delete(requestId);
      return this.pipeline.steer.settleCancel(messageId, 'cancelled');
    }
    // 项已不在待处理队列 = 已被当前回合取走（或已被引擎丢弃）：撤回失败，如实报
    // consumed。登记保留给 user/message / 回合收尾收口（不在这里假装成功）。
    if (!('transport' in call) && call.error.code === 'session/queue-item-not-found') {
      return this.pipeline.steer.settleCancel(messageId, 'consumed');
    }
    const detail = 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`;
    log.warn('dsh', 'cancelSteer failed', { sessionId: this.sessionID, messageId, detail });
    return this.pipeline.steer.settleCancel(messageId, 'unknown');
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

  private cancelPendingSteers(allowLateConfirm = false): void {
    for (const [requestId, pending] of [...this.pendingSteer]) {
      this.pendingSteer.delete(requestId);
      pending.wakeReason = 'cancelled';
      pending.wake?.();
      // K8 归一到唯一的 steer.cancelled(engine) 帧（本端不再手写 emit）。
      // 回合中止竞态下允许同代真实迟到确认透传一次；引擎 spliced 明确丢弃则终态。
      this.pipeline.steer.cancelByEngine(requestId, { allowLateConfirm });
    }
  }

  async cancel(): Promise<void> {
    if (!this.sessionID) return;
    this.mcpSession?.abortInFlight(this.boundGen, this.sessionID);
    this.turnSettlement.submit({ kind: 'turn.settlement', op: 'cancel-requested' });
    // 挂起审批/提问先拒掉：取消后引擎不再等待应答（opencode 先例）。
    for (const eventId of [...this.pendingApprovals]) this.answerPermission(eventId);
    for (const requestId of this.questions.pendingIds()) this.answerPermission(requestId);
    this.lastCancelRpcFailed = false;
    const conn = this.host.conn();
    if (!conn) {
      this.lastCancelRpcFailed = true;
      return;
    }
    // 仅对已从 spliced 回填真实 engineItemId 的待消费 steer 做 best-effort remove，绝不拿 requestId 猜。
    const knownItemIds = [...new Set(
      [...this.pendingSteer.values()]
        .map((p) => p.engineItemId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    )];
    if (knownItemIds.length > 0) {
      await Promise.all(
        knownItemIds.map((itemId) =>
          dshRpc(conn, 'session/updateQueue', sessionUpdateQueueArgs(this.sessionID, itemId, { kind: 'remove' }), 1_500)
            .catch(() => undefined),
        ),
      );
    }
    const res = await dshRpc(conn, 'session/cancel', sessionCancelArgs(this.sessionID), DSH_CONTROL_TIMEOUT_MS)
      .catch(() => undefined);
    if (!res || !res.ok) {
      this.lastCancelRpcFailed = true;
    }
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
    this.emitThinking();
  }

  private activeModelSlug(): string {
    return this.explicitModel ? this.modelId : this.routed ? `${this.routed.provider}/${this.routed.model}` : '';
  }

  async setEffort(effort: string | undefined): Promise<EffortSwitchEffect> {
    const clean = normalizeEffortInput(effort);
    const slug = this.activeModelSlug();
    if (!this.sessionID || this.disposed || !slug.includes('/')) {
      this.effort = clean;
      return 'next-turn';
    }
    const sent = await this.applySelectModel(slug, clean, { errorAxis: 'effort' });
    if (!sent) {
      this.effort = clean;
      this.emitThinking(slug);
    }
    return effortEffectFromSent(sent);
  }

  async setMode(mode: PermissionMode): Promise<void> {
    if (this.readOnly) throw new Error(L('只读分支不可切换权限模式', 'Read-only branch cannot change permission mode'));
    // 先下发 `/permission <preset>` 再翻本地态（对齐 setModel / setPlanMode）：
    // 失败/被拒时原样上抛，让 SessionManager 回滚 meta，绝不留下「界面新、引擎旧」。
    if (this.sessionID) {
      await this.assertPermissionPreset({ mode, retryOnTimeout: true, throwOnFailure: true });
    } else {
      this.permissionSyncPending = true;
    }
    this.mode = mode;
    this.kernel.applyIntent(decodeDshModesFrame(mode, this.planMode));
    await this.syncMcpAccess().catch(() => undefined);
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
    if (this.readOnly) throw new Error(L('只读分支不可切换 Plan 模式', 'Read-only branch cannot toggle Plan mode'));
    const run = async (): Promise<void> => {
      const want = active === true;
      if (want !== this.planMode) {
        await this.applyPlanMode(want);
        this.planMode = want;
      }
      this.kernel.applyIntent(decodeDshModesFrame(this.mode, this.planMode));
      await this.assertPermissionPreset({ retryOnTimeout: true });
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
      notFound: L(
        '当前 dsh 模式未挂载 /plan（极简/聊天模式不含 plan 模式）',
        'This dsh mode has no /plan (minimal/chat do not include plan mode)',
      ),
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
    answerDshPermission(this.questionHost(), requestId, optionId, note);
  }

  private readOnlyAbortedResult(): DshReadOnlyAbortedResult | undefined {
    return dshReadOnlyAbortedResult({
      disposed: this.disposed,
      readOnlySettlementFailed: this.readOnlySettlementFailed,
    });
  }

  async assertReadOnlyEnforced(): Promise<{ enforcement: 'os-sandbox'; active: boolean; toolMode?: 'read-only-tools'; detail?: string }> {
    if (!this.readOnly) return { enforcement: 'os-sandbox', active: false, detail: 'not-read-only' };
    if (this.disposed || !this.sessionID || !this.host.conn()) {
      return { enforcement: 'os-sandbox', active: false, detail: 'not-live' };
    }
    const initAborted = this.readOnlyAbortedResult();
    if (initAborted) return initAborted;
    if (this.readOnlyDriftSeen) {
      return {
        enforcement: 'os-sandbox',
        active: false,
        toolMode: 'read-only-tools',
        detail: this.readOnlyDriftReason ?? 'permission-preset-drift',
      };
    }
    // 每次投递前重新读取权威 session/projections，绝不信任启动期缓存布尔。
    const projections = await this.readSessionReadOnlyProjection(DSH_CONTROL_TIMEOUT_MS);
    const projAborted = this.readOnlyAbortedResult();
    if (projAborted) return projAborted;
    if (!projections || projections.permissionPreset === undefined) {
      this.readOnlyPresetApplied = false;
      this.readOnlyPresetEchoVerified = false;
      return {
        enforcement: 'os-sandbox',
        active: false,
        toolMode: 'read-only-tools',
        detail: 'permission-preset-echo-missing',
      };
    }
    const reason = dshReadOnlyProjectionDriftReason(projections);
    if (reason) {
      if (this.readOnlyAttestedOnce) {
        this.markReadOnlyDrift(reason);
      } else {
        this.readOnlyPresetApplied = false;
        this.readOnlyPresetEchoVerified = false;
      }
      return { enforcement: 'os-sandbox', active: false, toolMode: 'read-only-tools', detail: reason };
    }
    if (this.mcpSession) {
      const mcpCheck = await this.mcpSession.verifyReadOnlyZeroManaged({
        hostGen: this.boundGen,
        getHostGen: () => this.host.gen,
        engineSessionId: this.sessionID,
        getConn: () => this.host.conn(),
        isDisposed: () => this.disposed,
      });
      if (!mcpCheck.ok) {
        return {
          enforcement: 'os-sandbox',
          active: false,
          toolMode: 'read-only-tools',
          detail: mcpCheck.detail,
        };
      }
    }
    const finalAborted = this.readOnlyAbortedResult();
    if (finalAborted) return finalAborted;
    const active = !this.permissionSyncPending && !this.readOnlyDriftSeen;
    if (active) {
      this.readOnlyPresetEchoVerified = true;
      this.readOnlyPresetApplied = true;
      this.readOnlyPlanDriftSeen = false;
      this.readOnlyAttestedOnce = true;
    }
    return {
      enforcement: 'os-sandbox',
      active,
      toolMode: 'read-only-tools',
      ...(active ? {} : { detail: this.permissionSyncPending ? 'permission-sync-pending' : this.readOnlyDriftReason }),
    };
  }

  private questionHost(): DshQuestionHost {
    return {
      pendingApprovals: this.pendingApprovals,
      questions: this.questions,
      getTurnId: () => this.turnId,
      isTurnActive: () => this.turnActive,
      getMode: () => this.mode,
      isUnattended: () => this.opts.unattended === true,
      isReadOnly: () => this.readOnly,
      getSessionId: () => this.sessionID || 'dsh',
      onReadOnlySettlementFailed: () => this.failReadOnlyInteractionSettlement(),
      respondEvent: (eventId, payload) => this.host.respondEvent(eventId, payload),
      holdQuestionTimeout: async (sessionId, timeoutId) => {
        const conn = this.host.conn();
        if (!conn) return { ok: false, reason: 'dsh server not ready' };
        const res = await dshRpc(
          conn,
          USER_QUESTIONS_HOLD_TIMEOUT_ENDPOINT,
          userQuestionHoldTimeoutArgs(sessionId, timeoutId),
          DSH_CONTROL_TIMEOUT_MS,
        );
        if (!res.ok) return { ok: false, reason: dshRpcFailureDetail(res) };
        return res.value === true
          ? { ok: true }
          : { ok: false, reason: 'question timeout is no longer active' };
      },
      applyIntent: (frame) => this.kernel.applyIntent(frame),
      pauseWatchdog: () => this.turnWatchdog.pause(),
      resumeWatchdog: () => this.turnWatchdog.resume(),
    };
  }

  private eventHost(): DshEventHost {
    return {
      isDisposed: () => this.disposed,
      feedWatchdog: () => this.turnWatchdog.feed(),
      dialectCensus: this.dialectCensus,
      getLastSeq: () => this.lastSeq,
      setLastSeq: (seq) => {
        this.lastSeq = seq;
      },
      seenStreamChunks: this.seenStreamChunks,
      getExplicitModel: () => this.explicitModel,
      getLiveAgentPreset: () => this.liveAgentPreset,
      setLiveAgentPreset: (preset) => {
        this.liveAgentPreset = preset;
      },
      setOptsAgentPreset: (preset) => {
        this.opts.agentPreset = preset;
      },
      replayEvent: (e) => this.onEvent(e),
      applyGoalSnapshot: (goal) => this.applyGoalSnapshot(goal),
      applyPlanState: (active) => this.applyPlanState(active),
      observeReadOnlyEcho: (kind, value) => this.observeReadOnlyEcho(kind, value),
      adoptSelection: (sel) => this.adoptSelection(sel),
      emitModels: () => this.emitModels(),
      applyContextPressure: (used, size) => {
        this.contextMax = size;
        this.lastCallTotal = used;
        this.kernel.applyIntent(decodeDshUsageFrame(used, size));
      },
      refreshCommands: () => void this.refreshCommands(),
      getTurnId: () => this.turnId,
      isTurnActive: () => this.turnActive,
      isCancelRequested: () => this.cancelRequested,
      isTurnHadError: () => this.turnHadError,
      isBlockedRetryAborted: () => this.blockedRetries.has(this.turnId),
      isSpontaneous: () => this.turnSettlement.isSpontaneous(),
      flagTurnError: () => {
        this.turnSettlement.submit({ kind: 'turn.settlement', op: 'error-flagged' });
      },
      openSpontaneousTurn: () => this.openSpontaneousTurn(),
      getEngineTurn: () => this.engineTurn,
      setEngineTurn: (turn) => {
        this.engineTurn = turn;
      },
      shouldEmitIdle: () => this.kernel.shouldEmitIdleOnFinally(this.disposed, this.turnSettlement.isTurnActive()),
      finishTurn: (stopReason, backgroundKind) => this.finishTurn(stopReason, backgroundKind),
      stopReasonOf: (evt) => this.stopReasonOf(evt),
      announceRetry: (evt) => this.announceRetry(evt),
      noteLiveDelta: (kind, attemptId, text, revision) =>
        this.liveAttempt.noteDelta(kind, attemptId, text, (t) => this.emitDeferredThinking(t), revision),
      hasLiveAttempt: () => this.liveAttempt.hasActive(),
      shouldIgnoreSettledBaseline: (attemptId, text, meta) =>
        this.liveAttempt.shouldIgnoreBaseline(attemptId, text, meta),
      clearLiveAttempt: () => this.liveAttempt.clear((t) => this.emitDeferredThinking(t)),
      recordColdSettled: (text, thinking, meta) => this.liveAttempt.recordColdSettled(text, thinking, meta),
      markLiveAttemptSettled: (text, thinking, meta) =>
        this.liveAttempt.markSettled(text, thinking, (t) => this.emitDeferredThinking(t), meta),
      ensureLiveAttempt: (attemptId, revision) => {
        this.liveAttempt.ensure(attemptId, (t) => this.emitDeferredThinking(t), revision);
      },
      repairLiveText: (text, thinking, flushDeferred) => this.repairLiveText(text, thinking, flushDeferred),
      consumeLiveUsageSeen: () => {
        const seen = this.liveUsageSeen;
        this.liveUsageSeen = false;
        return seen;
      },
      markLiveUsageSeen: () => {
        this.liveUsageSeen = true;
      },
      applyUsage: (usage, turn) => this.applyUsage(usage, turn),
      setRouted: (provider, model) => {
        this.routed = { provider, model };
      },
      setContextMax: (size) => {
        this.contextMax = size;
      },
      consumePendingSteer: (rpcId) => {
        const pending = this.pendingSteer.get(rpcId);
        if (!pending) return;
        this.pendingSteer.delete(rpcId);
        pending.wakeReason = 'consumed';
        pending.wake?.();
        this.pipeline.steer.confirm(rpcId);
      },
      advanceGoalRound: (round) => {
        if (!this.goalSnapshot) return;
        this.goalSnapshot = { ...this.goalSnapshot, roundsStarted: round };
        this.kernel.applyIntent(decodeDshGoalUpdateFrame(this.goalSnapshot));
      },
      applyInboxSpliced: (evt) => this.applyInboxSpliced(evt),
      terminalToolCalls: this.terminalToolCalls,
      holdWatchdogTool: (callId) => this.turnWatchdog.holdTool(callId),
      releaseWatchdogTool: (callId) => this.turnWatchdog.releaseTool(callId),
      openSubagentCard: (callId, name, args) => this.openSubagentCard(callId, name, args),
      attachSubagentCatalog: (childId, label, mode, name) => this.attachSubagentCatalog(childId, label, mode, name),
      subagentRuntime: this.subagentRuntime,
      jobRuntime: this.jobRuntime,
      workflow: this.workflow,
      isWorkflowTool: (name) => isWorkflowToolName(name),
      compaction: this.compaction,
      accountDroppedImages: (dropped, callId) => this.accountDroppedImages(dropped, callId),
      cardImageDataUrls: (refs, callId) => this.cardImageDataUrls(refs, callId),
      questionHost: this.questionHost(),
      applyIntent: (frame) => this.kernel.applyIntent(frame),
      applyDecodeResult: (result) => this.pipeline.applyDecodeResult(result),
    };
  }

  // -------------------------------------------------------------- events

  private subscribe(): void {
    this.muxUnsub?.();
    this.muxUnsub = this.host.subscribeSession(this.sessionID, (evt) => this.onEvent(evt));
    this.boundGen = this.host.gen;
  }

  /** prompt 前置：server 代次变了（崩溃重启）→ 重建会话 + 重订阅 + 重断言（单飞合并并发调用）。 */
  private ensureLive(): Promise<void> {
    if (this.ensureLivePromise) return this.ensureLivePromise;
    const p = this.ensureLiveInner().finally(() => {
      if (this.ensureLivePromise === p) this.ensureLivePromise = undefined;
    });
    this.ensureLivePromise = p;
    return p;
  }

  private async ensureLiveInner(): Promise<void> {
    const releaseDesktopHold = this.host.acquireDesktopHold?.();
    let pendingCandidateSid: string | undefined;
    try {
      await this.host.ensure();
      if (this.disposed) return;
      if (this.host.gen === this.boundGen) return;
      const initGen = this.host.gen;
      const prevBoundGen = this.boundGen;
      if (this.boundGen !== -1) {
        this.mcpSession?.retire(this.boundGen);
        this.kernel.advanceEpoch();
      }
      // 同一会话在新 server 进程中仍存在时，**只重订阅**，绝不 session/create。
      // 确实不存在才换全新 id，并显式告知 SessionManager“引擎侧历史已丢、需补种”。
      const previousSessionId = this.sessionID;
      const exists = await this.sessionExists(previousSessionId);
      if (this.disposed) return;
      const assertRecoveryHostAlive = (cleanupMcpGen?: number): void => {
        if (!this.host.conn() || this.host.gen !== initGen) {
          if (cleanupMcpGen !== undefined) this.mcpSession?.retire(cleanupMcpGen);
          this.boundGen = prevBoundGen;
          throw new Error(L('dsh 服务在会话恢复期间退出，请重试', 'dsh server exited during session recovery; please retry'));
        }
      };
      if (!exists) {
        const created = await this.createReplacementSessionOutcome(true, initGen);
        if (created.sid) pendingCandidateSid = created.sid;
        if (this.disposed) return;
        assertRecoveryHostAlive();
        if (!created.sid) throw formatDshCreateSessionError('resume', created);
        const sid = created.sid;
        this.sessionID = sid;
        log.warn('dsh', 'session disappeared across server generations — created a fresh session with seeded history pending', {
          staleSessionId: previousSessionId,
          engineSessionId: sid,
        });
        this.kernel.applyIntent(decodeDshSessionMetaFrame({ engineSessionId: sid, resumeDowngraded: true }));
      }
      // 契约 835：跨代恢复同样先重置并锁死只读档与零 MCP，再订阅与配置模型；
      // 候选绑定延迟到确认仍处 initGen 且即将进入 syncMcpBeforeSubscribe 才转正，避免中途换代泄漏到新代或残留在旧候选表外。
      assertRecoveryHostAlive();
      if (this.readOnly && !(await this.lockReadOnlyBeforeSubscribe())) return;
      assertRecoveryHostAlive();
      if (pendingCandidateSid) {
        this.mcpSession?.acceptTrackedCandidate(pendingCandidateSid);
        pendingCandidateSid = undefined;
      }
      if (this.mcpSession && !(await this.syncMcpBeforeSubscribe(this.mcpSession, exists))) return;
      assertRecoveryHostAlive(this.mcpSession ? initGen : undefined);
      this.subscribe();
    } finally {
      if (pendingCandidateSid) {
        this.mcpSession?.cleanupTrackedCandidate(pendingCandidateSid, this.host.gen, this.host.conn());
      }
      releaseDesktopHold?.();
    }
    if (this.explicitModel) {
      await this.applySelectModel(this.modelId, this.effort, {
        timeoutMs: DSH_SESSION_LIFECYCLE_TIMEOUT_MS,
        retryOnTimeout: true,
      }).catch(() => undefined);
      if (this.disposed) return;
    }
    if (!this.readOnly) {
      await this.assertPermissionPreset({
        timeoutMs: DSH_SESSION_LIFECYCLE_TIMEOUT_MS,
        retryOnTimeout: true,
        throwOnFailure: this.mode === 'yolo',
      });
      if (this.disposed) return;
    }
    // 新代 = 新 agent / 新进程拓扑：best-effort 重拉命令目录与插件加载状态（不阻断投递）。
    this.commandsPlugins.refreshAfterReconnect();
  }

  /** 落定 Plan 态并广播（`plan/mode` 事件、follow 快照的 plan 投影、`/plan` 乐观写
   *  共用一条路径）：三条来源语义一致，只有真变化才广播（避免重复帧刷 UI）。 */
  private applyPlanState(active: boolean): void {
    if (this.readOnly) {
      if (active && this.readOnlyAttestedOnce) this.markReadOnlyDrift('plan-drift');
      return;
    }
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
    dispatchDshEvent(this.eventHost(), evt);
  }

  /** turn/end 的 reason → cyberslots stopReason（cancelRequested 优先 —
   *  用户主动中止统一报 cancelled，赛马编排器据此不自动重试）。 */
  private stopReasonOf(evt: Extract<DshNormalizedEvent, { kind: 'turnEnd' }>): string {
    return stopReasonOfDshTurnEnd(
      evt,
      this.cancelRequested,
      this.turnHadError,
      this.dialectCensus,
      (result) => this.pipeline.applyDecodeResult(result),
      this.blockedRetries.has(this.turnId),
    );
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
    const seq = (this.hydrateSeqByCallId.get(callId) ?? 0) + 1;
    this.hydrateSeqByCallId.set(callId, seq);
    const call = await dshRpc(conn, SESSION_PROJECTIONS_ENDPOINT, sessionProjectionsArgs(childId), DSH_CONTROL_TIMEOUT_MS).catch(() => undefined);
    if (!call?.ok || this.disposed) return;
    const detail = parseSubagentDetail(call.value);
    if (!detail) return;
    const isFresher = seq > (this.appliedHydrateSeqByCallId.get(callId) ?? 0);
    const emitProgress = !opts?.usageOnly && !opts?.skipProgress;
    if (!isFresher && !emitProgress) return;
    if (isFresher) {
      this.appliedHydrateSeqByCallId.set(callId, seq);
      this.subagentRuntime.bookChildUsage(childId, detail, 'turn-or-background');
      const nextStats = {
        ...(detail.totalTokens !== undefined ? { totalTokens: detail.totalTokens } : {}),
        ...(detail.toolCalls !== undefined ? { totalToolUseCount: detail.toolCalls } : {}),
      };
      const hasStats = nextStats.totalTokens !== undefined || nextStats.totalToolUseCount !== undefined;
      const prevStats = this.hydratedSubagentStats.get(callId);
      const statsChanged =
        hasStats &&
        (prevStats?.totalTokens !== nextStats.totalTokens ||
          prevStats?.totalToolUseCount !== nextStats.totalToolUseCount);
      if (opts?.usageOnly && !statsChanged) return;
      if (hasStats) this.hydratedSubagentStats.set(callId, nextStats);
    }
    const transcript = emitProgress
      ? detail.turns?.map((t, i) => ({
          seq: t.turn,
          kind: 'text' as const,
          text: i === 0 ? t.response : `\n\n${t.response}`,
          ts: 0,
        }))
      : undefined;
    const lastResponseLine = emitProgress
      ? (detail.turns?.at(-1)?.response ?? '').split(/\r?\n/)[0] ?? ''
      : undefined;
    this.kernel.applyIntent(
      decodeDshSubagentHydrateFrame({
        turnId: this.subagentRuntime.subagents.get(childId)?.turnId ?? this.turnId,
        toolCallId: callId,
        ...(isFresher
          ? {
              model: detail.model,
              totalTokens: detail.totalTokens,
              totalToolUseCount: detail.toolCalls,
            }
          : {}),
        transcript,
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

  // --------------------------------------------------------- turn plumbing

  /** 共享回合生命周期：RPC 响应只作准入/错误通道 — resolve 以 follow 流的
   *  turn/end 为准（防时序卡死队列，opencode 同构）。 */
  private async runTurn(
    content: Array<Record<string, unknown>>,
    expectedAttestation?: { hostGen: number; sessionId: string },
  ): Promise<void> {
    this.assertReadOnlyAttestation(expectedAttestation);
    if (this.turnSettlement.isSpontaneous()) this.finishTurn('background', 'task');
    this.engineTurn = undefined;
    this.retryKernel.submit({ kind: 'retry.control', op: 'turn-started', clearActive: true });
    this.terminalToolCalls.clear();
    this.toolCards.clear();
    this.turnUsage.reset();
    this.lastCallTotal = 0;
    this.liveAttempt.reset();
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
      if (this.pendingSteer.size > 0) {
        // 收尾后补偿取消：防止异常退出或延迟受理把排队项卡死在「引导中」，不再静默 forget。
        this.cancelPendingSteers(false);
      }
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
    const policy = this.rateLimitPolicyGetter?.() ?? 'delay';
    const decision = evaluateBlockedEngineRetry({
      message: evt.failureMessage,
      code: evt.failureCode,
      rateLimitPolicy: policy,
    });
    if (decision.blocked) {
      const targetTurnId = this.turnId;
      this.blockedRetries.intercept(targetTurnId, {
        attempt: evt.retry,
        retryId: evt.retryId,
        emitError: () => {
          this.kernel.applyIntent({
            kind: 'error',
            turnId: targetTurnId,
            source: 'provider',
            message:
              evt.failureMessage ||
              evt.failureCode ||
              L('触发限流或额度限制，已停止自动重试', 'Rate limit or quota reached — auto-retry stopped'),
            ...(evt.failureCode ? { code: evt.failureCode } : {}),
            ...(decision.status !== undefined ? { status: decision.status } : {}),
            transient: false,
          });
        },
        runCancel: (attempt, meta) => this.runBlockedRetryAbort(targetTurnId, attempt, meta),
        onCancelError: (err, attempt) => {
          log.warn('dsh', 'cancel blocked engine retry failed', { sessionId: this.sessionID, turnId: targetTurnId, attempt }, err);
        },
      });
      return;
    }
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
    this.liveAttempt.reset();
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
    this.backgroundUsage.reset();
    return u;
  }

  /** 上下文水位同步进回合账。`lastCallTotal` / `contextMax` 在事件流里独立更新，
   *  故每个出口前同步一次（`contextUsed`/`contextMax` 只存不参与算术，漏同步只
   *  影响这两栏的时效，不影响 token 账）。 */
  private syncUsageContext(): void {
    this.turnUsage.setContext({ used: this.lastCallTotal || undefined, max: this.contextMax });
  }

  /**
   * 回合终态：开放提问统一交给 pipeline/K6 结清（正常 end_turn/background 只收口
   * 回合级前台卡，取消/错误全清；dispose 另走 pipeline.dispose）。适配器只按 K6
   * 结果同步本地 flow/step 视图 —— 不再用 `questions.settleOpen('turn-end')` 这类
   * 与 stopReason 无关的手工口径（它会把取消/错误也按「正常回合末」处理）。
   */
  private settleQuestionsForTurn(stopReason: string): void {
    const res = this.pipeline.settleQuestionsOnTurnEnd({
      stopReason,
      turnId: this.turnId,
      ...(stopReason === 'cancelled' ? { userStopped: true } : {}),
    });
    const flowIds = new Set<string>();
    for (const record of res.settled) {
      this.questions.dropStep(record.requestId);
      if (record.flowId !== undefined) flowIds.add(record.flowId);
    }
    for (const flowId of flowIds) {
      if (this.questions.getStepIdsForFlow(flowId).length === 0) this.questions.deleteFlow(flowId);
    }
  }

  private async runBlockedRetryAbort(
    targetTurnId: number,
    attempt: number,
    opts?: { escalate?: boolean },
  ): Promise<void> {
    const isTargetActive = (): boolean => !this.disposed && this.turnActive && this.turnId === targetTurnId;
    if (!isTargetActive()) return;
    if (opts?.escalate) {
      this.finishTurn('error');
      this.host.stop();
      return;
    }
    try {
      await this.cancel();
    } catch (err) {
      if (attempt >= 2 && isTargetActive()) {
        this.finishTurn('error');
        this.host.stop();
      }
      throw err;
    }
    // P1-1 代际复核：await 期间若旧回合已收尾或新回合已开始，绝不读跨回合标志或补发二次 session/cancel 误杀新回合。
    if (!isTargetActive()) return;
    if (!this.lastCancelRpcFailed) return;
    const conn = this.host.conn();
    if (conn && this.sessionID) {
      const retryRes = await dshRpc(conn, 'session/cancel', sessionCancelArgs(this.sessionID), DSH_CONTROL_TIMEOUT_MS)
        .catch(() => undefined);
      if (retryRes?.ok) return;
    }
    if (!isTargetActive()) return;
    this.finishTurn('error');
    this.host.stop();
    throw new Error('dsh session/cancel failed for blocked retry');
  }

  private finishTurn(stopReason: string, backgroundKind?: 'compact' | 'goal-idle' | 'task'): void {
    if (!this.turnSettlement.isTurnActive()) return;
    this.mcpSession?.abortInFlight(this.boundGen, this.sessionID);
    this.turnWatchdog.disarm();
    this.settleQuestionsForTurn(stopReason);
    this.blockedRetries.delete(this.turnId);
    this.engineTurn = undefined;
    this.liveAttempt.clear((t) => this.emitDeferredThinking(t));
    this.liveAttempt.reset();
    this.retryKernel.submit({
      kind: 'retry.control',
      op: 'turn-ended',
      turnId: this.turnId,
      turnStatus: stopReason === 'cancelled' ? 'cancelled' : stopReason === 'error' ? 'failed' : 'completed',
    });
    if (stopReason === 'cancelled' || stopReason === 'error' || this.cancelRequested) {
      this.cancelPendingSteers(true);
    }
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
    if (!this.readOnly && this.mcpSession?.hasPendingSync() && !this.disposed) {
      void this.syncMcpAccess().catch(() => undefined);
    }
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
    if (!this.host.conn()) {
      throw new Error(L('dsh 未连接，无法确认会话状态；本次未新建会话', 'dsh is not connected, so the session state cannot be verified; no session was created'));
    }
    // 探针 + 存量砖化自愈 + 重试 + 恢复备份是一条完整事务（见 dshSessionProbe）。
    const result = await probeDshSession({
      conn: () => this.host.conn(),
      sessionId,
      home: this.opts.dshHome ?? dshHome(),
      cwd: this.opts.cwd,
      timeoutMs: DSH_SESSION_LIFECYCLE_TIMEOUT_MS,
      isDisposed: () => this.disposed,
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

  private sessionCreateHost(expectedGen?: number): DshSessionCreateHost {
    return {
      conn: () => (expectedGen !== undefined && this.host.gen !== expectedGen ? undefined : this.host.conn()),
      isDisposed: () => this.disposed,
      cwd: this.opts.cwd,
      timeoutMs: DSH_SESSION_LIFECYCLE_TIMEOUT_MS,
      getAgentPreset: () => this.opts.agentPreset,
      clearAgentPreset: () => {
        // 就地清当前实例的 preset：否则本实例每次 server 换代（ensureLive）都会
        // 重发失效值 → 再撞 → 再降级，每代重复双 RPC + 告警，直至会话重开。
        this.opts.agentPreset = undefined;
      },
      applyResolvedPreset: (agentPreset) => {
        // 用响应里服务端已解析的 preset 回写（agentPreset 投影 init 自会话 header，
        // 故该值即实跑值；web profile 恒装 roster，正常拓扑下必有值）。
        if (agentPreset !== this.opts.agentPreset) {
          this.opts.agentPreset = agentPreset;
          this.kernel.applyIntent(decodeDshSessionMetaFrame({ agentPreset }));
        }
      },
      ...(this.mcpSession
        ? {
            onAttempt: (candidateSessionId: string) => {
              if (expectedGen !== undefined && (!this.host.conn() || this.host.gen !== expectedGen)) {
                throw new Error(L('dsh 服务在会话创建期间退出，请重试', 'dsh server exited during session creation; please retry'));
              }
              return this.mcpSession!.prebindTrackedCandidate({
                hostGen: expectedGen ?? this.host.gen,
                getHostGen: () => this.host.gen,
                candidateSessionId,
                conn: this.host.conn(),
                cwd: this.opts.cwd,
                permissionMode: this.mode,
              });
            },
            onAttemptFailed: (candidateSessionId: string) =>
              this.mcpSession!.cleanupTrackedCandidate(candidateSessionId, this.host.gen, this.host.conn()),
          }
        : {}),
    };
  }

  private createFreshSessionOutcome(sessionId: string, withPreset: boolean, expectedGen?: number): Promise<DshSessionCreateResult> {
    return createDshFreshSession(this.sessionCreateHost(expectedGen), sessionId, withPreset);
  }

  private createReplacementSessionOutcome(withPreset: boolean, expectedGen?: number): Promise<DshSessionCreateResult> {
    return createDshReplacementSession(this.sessionCreateHost(expectedGen), withPreset);
  }

  /** 测试 seam 入口：保持返回 string 口径不变，事务细节收口在 dshSessionCreate。 */
  private async createFreshSession(sessionId: string, withPreset: boolean): Promise<string> {
    return (await this.createFreshSessionOutcome(sessionId, withPreset)).sid;
  }

  /** 测试 seam 入口：恢复目标确认不存在后新建替代会话。 */
  private async createReplacementSession(withPreset: boolean): Promise<string> {
    return (await this.createReplacementSessionOutcome(withPreset)).sid;
  }

  private observeReadOnlyEcho(kind: 'permission' | 'sandbox' | 'approval', value: string | undefined): void {
    const drift = dshReadOnlyEchoDriftReason(kind, value, this.readOnly, this.readOnlyAttestedOnce);
    if (drift) this.markReadOnlyDrift(drift);
  }

  private markReadOnlyDrift(reason: string): void {
    if (this.readOnlyDriftSeen) return;
    this.readOnlyDriftSeen = true;
    this.readOnlyDriftReason = reason;
    this.readOnlyPresetApplied = false;
    this.readOnlyPresetEchoVerified = false;
    if (reason === 'plan-drift') this.readOnlyPlanDriftSeen = true;
    log.warn('session', 'dsh read-only runtime drift detected', {
      sessionId: this.sessionID || 'dsh',
      engine: 'dsh',
      phase: 'runtime',
      reason,
    });
    const [mode, planMode] = dshDriftModesFrameArgs(reason, this.mode, this.planMode);
    this.kernel.applyIntent(decodeDshModesFrame(mode, planMode));
    void this.cancel().catch(() => undefined);
  }

  private presetForMode(mode: PermissionMode = this.mode): 'danger-full-access' | 'workspace-write' | 'read-only' {
    return dshPresetForMode(this.readOnly, mode);
  }

  /** 若此前 `/permission` 同步未落地，发送前补对齐；`yolo` 失败 fail-closed 阻断回合。 */
  private async ensurePermissionSynced(): Promise<void> {
    if (!this.permissionSyncPending) return;
    if (this.readOnly) this.readOnlyPresetApplied = false;
    await this.assertPermissionPreset({
      timeoutMs: DSH_SESSION_LIFECYCLE_TIMEOUT_MS,
      retryOnTimeout: true,
      throwOnFailure: this.readOnly || this.mode === 'yolo',
    });
  }

  private failReadOnlyInteractionSettlement(): void {
    if (this.readOnlySettlementFailed) return;
    this.readOnlySettlementFailed = true;
    log.warn('session', 'dsh read-only interaction settlement failed', {
      sessionId: this.sessionID || 'dsh',
      engine: 'dsh',
      phase: 'approval',
      reason: 'respond-failed',
    });
    void this.cancel().catch(() => undefined);
  }

  private async readSessionReadOnlyProjection(
    timeoutMs: number,
  ): Promise<{ permissionPreset?: string; planActive?: boolean } | undefined> {
    const conn = this.host.conn();
    if (!conn) return undefined;
    const call = await dshRpc(conn, SESSION_PROJECTIONS_ENDPOINT, sessionProjectionsArgs(this.sessionID), timeoutMs);
    if (!call.ok) return undefined;
    return {
      permissionPreset: parseSessionPermissionPreset(call.value),
      planActive: parseSessionPlanActive(call.value),
    };
  }

  private async ensureReadOnlyPlanInactive(timeoutMs: number): Promise<void> {
    const sentinel = '__cs_plan_not_mounted__';
    let unavailable = false;
    try {
      await this.runSlashCommand('/plan off', '/plan', { timeoutMs, notFound: sentinel });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === sentinel) unavailable = true;
      else {
        this.readOnlyPlanDriftSeen = true;
        log.warn('session', 'dsh read-only plan exit failed', {
          sessionId: this.sessionID || 'dsh',
          engine: 'dsh',
          phase: 'init',
          reason: 'plan-exit-failed',
        });
        throw new Error(L('只读分支无法退出继承的 Plan 模式', 'Read-only branch failed to exit inherited plan mode'));
      }
    }
    const projections = await this.readSessionReadOnlyProjection(timeoutMs);
    if (!projections || projections.planActive !== false) {
      this.readOnlyPlanDriftSeen = true;
      log.warn('session', 'dsh read-only plan echo verification failed', {
        sessionId: this.sessionID || 'dsh',
        engine: 'dsh',
        phase: 'init',
        reason: projections?.planActive === true ? 'plan-still-active' : 'plan-echo-missing',
      });
      throw new Error(L('只读分支未能确认已退出 Plan 模式', 'Read-only branch could not confirm plan mode is off'));
    }
    this.planMode = false;
    this.readOnlyPlanDriftSeen = false;
    if (!unavailable) this.applyPlanState(false);
  }

  /** 权限档断言：/permission <preset> 经 Typert commands/execute 下发。 */
  private async assertPermissionPreset(opts?: {
    mode?: PermissionMode;
    timeoutMs?: number;
    retryOnTimeout?: boolean;
    throwOnFailure?: boolean;
  }): Promise<boolean> {
    const targetMode = opts?.mode ?? this.mode;
    const preset = this.presetForMode(targetMode);
    if (this.readOnly) this.readOnlyPresetEchoVerified = false;
    const fail = (message: string): false => {
      this.permissionSyncPending = true;
      if (this.readOnly) {
        this.readOnlyPresetApplied = false;
        this.readOnlyPresetEchoVerified = false;
      }
      if (opts?.throwOnFailure) throw new Error(message);
      return false;
    };
    const conn = this.host.conn();
    if (!conn) {
      return fail(
        L(
          `dsh 服务未连接，无法切换权限模式 ${targetMode}`,
          `dsh server not connected; cannot apply permission mode ${targetMode}`,
        ),
      );
    }
    const timeoutMs = opts?.timeoutMs ?? DSH_CONTROL_TIMEOUT_MS;
    const args = commandsExecuteArgs(this.sessionID, `/permission ${preset}`);
    const call = opts?.retryOnTimeout
      ? await dshRpcWithTimeoutRetry({
          conn: () => this.host.conn(),
          endpoint: COMMANDS_EXECUTE_ENDPOINT,
          args,
          timeoutMs,
          isAborted: () => this.disposed,
          retryOnTransportError: true,
          onTimeoutRetry: (detail) => {
            log.warn('dsh', 'permission preset transient failure, retrying once', {
              sessionId: this.sessionID,
              preset,
              timeoutMs,
              ...(this.readOnly ? { reason: 'transient-failure' } : { detail }),
            });
          },
        })
      : await dshRpc(conn, COMMANDS_EXECUTE_ENDPOINT, args, timeoutMs);
    if (!call) {
      return fail(
        L(
          `dsh 服务未连接，无法切换权限模式 ${targetMode}`,
          `dsh server not connected; cannot apply permission mode ${targetMode}`,
        ),
      );
    }
    if (!call.ok) {
      const detail = dshRpcFailureDetail(call);
      const summary = this.readOnly ? 'rpc-failed' : detail;
      log.warn('dsh', 'permission preset assert failed', { sessionId: this.sessionID, preset, message: summary });
      compatAudit.record('dsh', 'rejected-method', 'commands/execute(/permission)', summary);
      return fail(
        this.readOnly
          ? L(
              `只读权限预设（/permission ${preset}）下发失败`,
              `Read-only permission preset (/permission ${preset}) failed`,
            )
          : L(
              `权限模式 ${targetMode}（/permission ${preset}）下发失败：${detail}`,
              `Permission mode ${targetMode} (/permission ${preset}) failed: ${detail}`,
            ),
      );
    }
    const exec = parseCommandExecution(call.value);
    if (!exec.matched) {
      log.warn('dsh', 'permission preset command not registered', { sessionId: this.sessionID, preset });
      compatAudit.record('dsh', 'rejected-method', 'commands/execute(/permission)', 'command not registered');
      return fail(
        L(
          `当前 dsh 未挂载 /permission 命令，无法启用 ${targetMode}（${preset}）`,
          `dsh does not expose /permission command; cannot enable ${targetMode} (${preset})`,
        ),
      );
    }
    if (!exec.ok) {
      const reason = exec.text?.trim() || 'refused';
      log.warn('dsh', 'permission preset refused', {
        sessionId: this.sessionID,
        preset,
        ...(this.readOnly ? { reason: 'preset-refused' } : { text: exec.text }),
      });
      return fail(
        this.readOnly
          ? L(
              `只读权限预设（/permission ${preset}）被拒绝`,
              `Read-only permission preset (/permission ${preset}) refused`,
            )
          : L(
              `权限模式 ${targetMode}（/permission ${preset}）被拒绝：${reason}`,
              `Permission mode ${targetMode} (/permission ${preset}) refused: ${reason}`,
            ),
      );
    }
    if (this.readOnly) {
      const echo = await this.readSessionReadOnlyProjection(timeoutMs);
      if (!echo || echo.permissionPreset !== preset) {
        const reason =
          !echo || echo.permissionPreset === undefined
            ? 'preset-echo-missing'
            : 'preset-echo-mismatch';
        log.warn('session', 'dsh read-only permission preset echo failed', {
          sessionId: this.sessionID || 'dsh',
          engine: 'dsh',
          phase: 'permission',
          reason,
        });
        compatAudit.record('dsh', 'rejected-method', 'commands/execute(/permission)', reason);
        return fail(
          L(
            `只读权限预设（/permission ${preset}）未在引擎投影中生效`,
            `Read-only permission preset (/permission ${preset}) not reflected by engine projection`,
          ),
        );
      }
      this.readOnlyPresetEchoVerified = true;
      this.readOnlyPresetApplied = true;
    }
    this.permissionSyncPending = false;
    return true;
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

  /** selectModel 热切换（slug = provider/model；effort 独立轴随绑）。返回 true 表示 RPC 实际下发并获接受。 */
  private async applySelectModel(
    slug: string,
    effort?: string,
    opts?: { timeoutMs?: number; retryOnTimeout?: boolean; errorAxis?: SettingSwitchAxis },
  ): Promise<boolean> {
    const conn = this.host.conn();
    if (!conn) return false;
    const idx = slug.indexOf('/');
    if (idx <= 0) return false;
    const provider = slug.slice(0, idx);
    const model = slug.slice(idx + 1);
    const timeoutMs = opts?.timeoutMs ?? DSH_CONTROL_TIMEOUT_MS;
    const args = sessionSelectModelArgs(this.sessionID, provider, model, effort);
    const call = opts?.retryOnTimeout
      ? await dshRpcWithTimeoutRetry({
          conn: () => this.host.conn(),
          endpoint: 'session/selectModel',
          args,
          timeoutMs,
          isAborted: () => this.disposed,
          onTimeoutRetry: (detail) => {
            log.warn('dsh', 'session/selectModel timed out, retrying once', {
              sessionId: this.sessionID,
              slug,
              timeoutMs,
              detail,
            });
          },
        })
      : await dshRpc(conn, 'session/selectModel', args, timeoutMs);
    if (!call) return false;
    if (!call.ok) {
      const message = dshRpcFailureDetail(call);
      log.warn('dsh', 'session/selectModel failed', { sessionId: this.sessionID, slug, message });
      compatAudit.record('dsh', 'rejected-method', 'session/selectModel', message);
      // 上抛：用户显式切模型/思考深度必须得到可见失败，绝不留下「界面新、引擎旧」的分叉。
      throw settingSwitchError(opts?.errorAxis ?? 'model', message);
    }
    this.routed = { provider, model };
    this.effort = effort;
    this.emitThinking(slug);
    return true;
  }

  /** effort 轴热切换：沿当前路由重发 selectModel（只换 reasoningEffort）。 */
  private async applyEffort(effort: string): Promise<void> {
    const slug = this.activeModelSlug();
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
    this.emitThinking();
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
    if (pathNotes.length) {
      const tag = L('[附件]', '[Attachment]');
      full += (full ? '\n' : '') + pathNotes.map((p) => `${tag} ${p}`).join('\n');
    }
    if (full.trim() || parts.length === 0) parts.unshift({ type: 'text', text: full });
    return parts;
  }

  private emitModels(): void {
    this.kernel.applyIntent(decodeDshModelsFrame(this.modelId, this.catalogModels));
  }

  private acceptCatalog(catalog: DshCatalog): void {
    this.catalogModels = catalog.models.map((m) => m.slug);
    this.catalogEfforts = new Map(catalog.models.map((m) => [m.slug, { efforts: m.efforts, defaultEffort: m.defaultEffort }]));
    this.emitModels();
    this.emitThinking();
  }

  /** 引擎权威当前档（modelSelection/model/selection）+ 目录实报值域 → 双端统一思考档事件。 */
  private emitThinking(modelSlug?: string): void {
    const slug = modelSlug ?? (this.modelId.includes('/')
      ? this.modelId
      : this.routed
        ? `${this.routed.provider}/${this.routed.model}`
        : '');
    const entry = slug ? this.catalogEfforts.get(slug) : undefined;
    const available = entry?.efforts ?? [];
    const current = this.effort ?? entry?.defaultEffort ?? '';
    // 目录只有值域、引擎尚未回推当前档时不发空 current；等 model/selection 或
    // follow 投影给出真值再发，避免选择器把「未知」显示成一个真实档位。
    if (!slug || available.length === 0 || !current) return;
    const signature = JSON.stringify([slug, current, available]);
    if (signature === this.lastThinkingSignature) return;
    this.lastThinkingSignature = signature;
    this.kernel.applyIntent(decodeDshThinkingFrame(current, [...available], slug));
  }

  private emitDeferredThinking(pending: string): void {
    if (!this.turnActive || this.cancelRequested) return;
    this.kernel.applyIntent(decodeDshStreamDeltaFrame(this.turnId, 'thinking', pending));
  }

  /** 实时文本补发（纯对账逻辑见 dshAdapterEvents.DshLiveAttemptTracker）。 */
  private repairLiveText(text: string, thinking: string, flushDeferred = false): void {
    const { emitThinking, emitText } = this.liveAttempt.reconcile(
      text,
      thinking,
      this.turnActive && !this.cancelRequested,
    );
    if (emitThinking) this.kernel.applyIntent(decodeDshStreamDeltaFrame(this.turnId, 'thinking', emitThinking));
    if (emitText) this.kernel.applyIntent(decodeDshStreamDeltaFrame(this.turnId, 'text', emitText));
    if (flushDeferred) this.liveAttempt.flushDeferred((t) => this.emitDeferredThinking(t));
  }

  /** 一次真实 API 调用的计量入账（三 input 字段互斥计数；reasoning 是
   *  output 的子集明细，不参与累加 —— 累加会重复计数）。 */
  private applyUsage(u: DshTokenUsage, turn?: number): void {
    const raw = { input: u.input, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, output: u.output };
    if (turn && this.engineTurn && turn !== this.engineTurn) {
      this.backgroundUsage.addRaw(raw, { calls: 1, timing: { untimed: 'engine-no-signal' } });
      return;
    }
    this.turnUsage.addRaw(raw, { calls: 1, timing: { untimed: 'engine-no-signal' } });
    this.lastCallTotal = u.input + u.output + u.cacheRead + u.cacheWrite;
    if (this.lastCallTotal > 0) this.kernel.applyIntent(decodeDshUsageFrame(this.lastCallTotal, this.contextMax));
  }
}

// ------------------------------------------------------------------ utils

// 启动外层 deadline：必须 > host READY_TIMEOUT_MS（75s，覆盖源码树形态 tsx
// 冷编译首跑），否则外层先杀导致「刚编译完就被重启」。
const DSH_START_DEADLINE_MS = 90_000;
const DSH_CONTROL_TIMEOUT_MS = 15_000;
// 会话创建与存在性探针会触发 dsh 遍历全工作区会话目录（findLog），在冷唤醒或
// 重 I/O 期间单次实测可超 15s；放宽至 30s 且允许 1 次幂等超时重试（最多 60s < 90s）。
const DSH_SESSION_LIFECYCLE_TIMEOUT_MS = 30_000;
/** 撤回时等待 `agent/inbox/spliced` 回填 engineItemId 的上限：prompt 回执与插入帧
 *  在实测里相邻到达（同一 agent 循环），1.5s 足够覆盖事件流抖动；超时按 unknown
 *  返回（不猜「已消费」）。 */
const DSH_STEER_SPLICE_WAIT_MS = 1_500;
