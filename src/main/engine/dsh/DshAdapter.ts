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
  ToolCallStatus,
  UsageInfo,
  WorkflowRunView,
} from '@shared/types';
import { ASK_BACK_OPTION_ID } from '@shared/types';
import { buildToolCard, buildToolContent, syntheticCardId } from '../toolCard';
import { ToolCardRegistry, type ToolCardPatch, type ToolCardState } from '../lifecycle/toolCardRegistry';
import { QuestionRegistry } from '../lifecycle/questionRegistry';
import { compactionCardTitleText } from '../compactionFormat';
import {
  isWorkflowToolName,
  mapWorkflowAgentState,
  workflowPhaseOf,
  workflowRunStatusFromTerminal,
  workflowViewAddUsage,
  workflowViewClone,
  workflowViewRecount,
  workflowViewSetAgentState,
  workflowViewStart,
  workflowViewUpsertAgent,
} from '../workflowView';
import { settleWorkflowView } from '@shared/workflowSettle';
import { SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import type { Continuable, EngineAdapter, EngineEventSink, InFlightUsageSnapshot, SteerCancelResult } from '../EngineAdapter';
import { TurnUsageAccumulator } from '../turnUsage';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { readInlineImage } from '../attachments';
import { compatAudit } from '../compatAudit';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { BackgroundLedger } from '../backgroundLedger';
import { DshSubagentBackground } from './DshSubagentBackground';
import { DshRailTasks } from './dshRailTasks';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { dshHome } from './resolveDsh';
import { probeDshSession } from './dshSessionProbe';
import { dshToolCardParts, parseJsonObject } from './dshFileEdit';
import { dshPatchCardParts } from './dshPatchCard';
import { dshSubagentClaimCard } from './dshSubagentCard';
import { requestDshContinuation } from './dshContinuation';
import { DSH_CARD_IMAGE_CACHE_MAX_BYTES, dshImageRefToDataUrl, type DshCardImageFailure } from '../codec/dshCodec';
import { DshCatalogService } from './DshCatalog';
import type { DshServerHost } from './DshServerHost';
import {
  COMMANDS_EXECUTE_ENDPOINT,
  COMMANDS_LIST_ENDPOINT,
  PLUGIN_BUNDLES_LIST_ENDPOINT,
  SESSION_PROJECTIONS_ENDPOINT,
  approvalOutcome,
  assistantChunkKeyOf,
  commandsExecuteArgs,
  commandsListArgs,
  dshRpc,
  isObj,
  jobSettlementStatus,
  normalizeSubagentMode,
  numOr,
  strOr,
  parseCommandExecution,
  parseCommandList,
  parseBundleList,
  parseSessionCreated,
  parseSessionForked,
  parseSessionProjections,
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
  subagentSettlementStatus,
  type DshDroppedImage,
  type DshCommandEntry,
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
}

/** 权限选项现用现算 — DSH 应答面只有 allowed-once/rejected（无 always）。 */
function permissionOptions(): PermissionOptionView[] {
  return [
    { optionId: 'once', name: L('允许一次', 'Allow once'), kind: 'allow_once' },
    { optionId: 'reject', name: L('拒绝', 'Reject'), kind: 'reject_once' },
  ];
}

interface DshQuestionFlow {
  /** $events 瀑布的 eventId（应答时回显）。 */
  eventId: string;
  questions: DshQuestion[];
  answers: Array<{ id: string; selected: string[]; custom?: string }>;
  uiId: string;
}

/** 一次子代理派发的台账（父流上 tool/call ↔ subagent/catalog ↔ 结算通知的缝合点）。 */
interface DshSubagentView {
  /** 父会话里的派发工具卡 id（`tool/call` 的 callId）—— 一切 upsert 都打到这张卡。 */
  callId: string;
  /** 派发描述（tool/call 的 `description` 入参）—— 卡标题、与 catalog 的关联键，
   *  后台**作业**结算通知再按它回找卡片（`summary.includes(label)`）。 */
  label: string;
  /** 引擎侧同级唯一子代理名（catalog v3 的 `name`；0.2.2-alpha.3 起）。
   *  **不是寻址键**：子会话流/结算仍用 childId；它只用于卡面身份与「名字 ↔
   *  childId」对账（旧载荷缺省）。 */
  name?: string;
  /** 派发时的回合（开卡时定格：子代理卡跨回合存活，收卡要回到原回合）。 */
  turnId: number;
  /** 已收终态（幂等闸：迟到帧不得把终态翻回去）。 */
  settled: boolean;
}

/**
 * 一个子代理的**子会话实时流**状态（官方 openChild 同款通道，`host.subscribeSubagent`）。
 *
 * 生命周期：`subagent/catalog` 认领即开（`startChildStream`），收卡时关
 * （`settleSubagentByCallId` 的漏斗）/dispose 全关。过程条目组装全部交给共享件
 * `SubagentStream`（节流 / 环形窗口 / 结构事件时序的唯一实现）—— 本状态只持
 * 适配器侧的三样：断线补档去重台账、双通道防双显标记、是否流过条目的结算判据。
 */
interface DshChildStreamState {
  /** 父卡 id（一切 upsert 的目标；开流时定格）。 */
  callId: string;
  /** 共享件过程流组装器（emit → 本卡的 `content.progress` upsert）。 */
  stream: SubagentStream;
  /** 退订句柄（宿主重连会自动重开本流；收卡时退订即关）。 */
  unsub: () => void;
  /** 断线重连补档去重（子流失效重开后快照会重放尾部记录）。 */
  lastSeq: number;
  /** 双通道防双显：本段（attempt）是否已收到增量 —— 决定 `assistantSettled` 要不要补。 */
  deltaSeen: boolean;
  thinkDeltaSeen: boolean;
  /** 活跃 attempt 的**增量台账**（与父流 `liveAttempt` 同策）：重连基线只补本端
   *  确未入流的缺口，绝不重发已显内容；attempt 换代/清账即归零。 */
  attemptId: string | undefined;
  attemptText: string;
  attemptThinking: string;
  /** 是否向卡面落过过程条目 —— 结算补明细据此跳过 transcript/line（seq 体系不同，
   *  混发会互踩；流式全文比 turnOutline 预览保真更高，绝不反向覆盖）。 */
  sawEntries: boolean;
  /** 已关（尾条冲刷后置位；此后任何迟到帧不得再 upsert）。 */
  closed: boolean;
}

/** 已开卡、等待 `subagent/catalog` 认领的派发。 */
interface DshPendingSubagent {
  callId: string;
  label: string;
  turnId: number;
}

/** 已开 workflow 卡、等待 `tool-workflow/run-start` 认领的工具调用。 */
interface DshPendingWorkflow {
  callId: string;
  name: string;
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

/** 无 phase 的 workflow 成员分组标题（脚本未调 `phase()` 钩子时）。 */
const WORKFLOW_PHASELESS_TITLE = 'Members';

/** `subagent` 工具的**结果文本**形态（宿主 `tool-subagent` 的 render 逐字产出）：
 *  continuable 模式 = `started subagent <name>`（0.2.2-alpha.3 起；旧版为 `<childId>`）；
 *  one-shot 后台 = `started background subagent job <jobId>`。
 *  **continuable 的 token 只作回执展示**：它在新版是子代理名，不是会话 id，不能拿来
 *  当后台账本 key（登记改由 `subagent/catalog` 的 childId 完成）。jobId 是**后台任务
 *  账本 id、不是会话 id**（one-shot 子代理没有子会话）—— 两者必须分开。 */
const SUBAGENT_CREATED_RE = /^started subagent (\S+)$/;
/** 后台 one-shot 作业回执：jobId 是后台任务账本 id（不是子会话 id）。 */
const SUBAGENT_BACKGROUND_RE = /^started background subagent job (\S+)$/;
/** 前台（`run_in_background: false`）派发：结果就是子代理的正文，没有独立卡片语义。 */
const SUBAGENT_FOREGROUND_RE = /^started foreground subagent /;
/** 旧版 `started subagent <childId>` 的 childId 形态（dsh 用 `randomUUID` 铸造）。
 *  与新版子代理名（`^[a-z][a-z0-9-]{0,31}$`，≤32 字符）在格式上不相交，故可作为
 *  「catalog 缺失时仍能按旧回执登记账本」的**协议形态判据**，不是内容猜测。 */
const SUBAGENT_LEGACY_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class DshAdapter implements EngineAdapter, Continuable {
  /** steer 可确认：user/message 事件的 source.rpcId 回显 prompt 的 requestId。 */
  readonly steerConfirmable = true;

  private sessionID = '';
  private turnId = 0;
  /** 当前回合的**引擎**轮次号（`turn/start.turn` 回填）。与本地 `turnId` 自增
   *  计数**不是同一口径**：恢复既有会话时引擎轮次可以远大于适配器计数，故只能用
   *  它来判「这条事件属于当前回合」。 */
  private engineTurn: number | undefined;
  /** 已公告过的重试链 id（`llm/retry.retryId`）：同一链只播报一次；回合边界清空。 */
  private readonly retryAnnounced = new Set<string>();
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
  /** 命令注册表变更（`commands/change`）订阅 — 会话在线期内常驻。 */
  private commandsSignalUnsub: (() => void) | undefined;
  /** 命令目录拉取代次：每次重拉 +1；响应落地时不等即丢弃（迟到帧不得覆盖新代，
   *  会话关闭/换代后到达的响应也据此作废 —— 见 refreshCommands）。 */
  private commandsEpoch = 0;
  /** **首次**命令目录拉取的落地信号（U1T-1 收口，契约 203）。
   *
   *  为什么必须有：`startInner` 里那次 `refreshCommands()` 是发射后不管的
   *  （不阻断 `session.status idle`），于是「runtime 就绪」不再蕴含「目录已到」。
   *  SessionManager 的首条 `/命令` 复核若只等 runtime，就会在目录迟到于 runtime 时
   *  复核到空清单 → 命令原文落回普通文本投递（用户以为命令跑了，实际只是发给模型）。
   *  这里给出可等待的落地信号：**首次拉取 settle**（成功/失败/畸形/抛错/换代丢弃，
   *  即 `refreshCommands` 的 finally）即 resolve，此后永不重置 —— 一次性信号，
   *  只用来闭合「冷启动首条命令」这一个窗口；稳态的目录刷新靠 commands/change 与
   *  三条补拉，不需要（也不应该）让发送路径去等。
   *
   *  消费方是 `SessionManager.promptInner` 的复核分支（经 EngineAdapter 的可选成员
   *  `commandsReady` 读取，本类不 import 通用层任何东西）。 */
  readonly commandsReady: Promise<void>;
  /** `commandsReady` 的 settle 口（一次性：resolve 后再调用无副作用；构造期赋值前
   *  不可能有调用点 —— `refreshCommands` / `dispose` 的全部触发者都在 `start()` 之后）。 */
  private markCommandsReady: (() => void) | undefined;
  /** 最近一次**成功**归一化的注册表条目（含 `input.attachments` 声明）。
   *  用途单一：派发前判断「这条命令声明接受附件吗」（见 command()）——
   *  不保留这面声明就只能先把图读成 wire 块再被引擎以
   *  `/<name> does not accept attachments` 拒掉（白付一次读盘 + 一次 RPC）。 */
  private commandRegistry: DshCommandEntry[] = [];
  /** 插件配置/组合变更（`plugin-manager/changed`）订阅 — 会话在线期内常驻。 */
  private pluginsSignalUnsub: (() => void) | undefined;
  /** 插件加载状态复读的代次（迟到响应作废，同 commandsEpoch）。 */
  private pluginEpoch = 0;
  /** 「插件配置已变更，请新建会话」是否已提示过 —— **每适配器实例一次**
   *  （一次性提示：重复事件不得刷屏）。注意粒度：适配器实例可跨 server 代次
   *  （`ensureLive` 换代只重订阅、不换实例），本字段**不随代次清零** —— 与
   *  `reportedBundleFailures` 同一条纪律（换代不是刷屏的理由）。 */
  private pluginsChangeNoticed = false;
  /** 上一次已如实回声的**加载失败集合签名**（`名字:码` 排序拼接）。只有集合真的
   *  变了才再报一条 —— 同一次故障反复投递不刷屏，改成另一组失败照常报（如实）。 */
  private reportedBundleFailures: string | undefined;
  private turnDone: (() => void) | undefined;
  /** 主工具卡状态机（内核件 `lifecycle/toolCardRegistry`）：开卡 upsert、终态只能 settle。
   *
   *  dsh 的终态形态是**整卡重建 content**（迁移前的 `PendingToolCards` 台账把开卡
   *  diff/locations/command 补回终态帧）—— 现在由 registry 逐键 merge 保证「开卡有、
   *  终态不再声明」的结构键一个不少，结构上不可能被终态帧冲掉。
   *  后台任务 / 子代理 / workflow / 压缩等**合成卡**不走本状态机（各有自己的卡片
   *  生命周期，与主工具卡的开卡/终态配对无关）。 */
  private readonly toolCards = new ToolCardRegistry();
  private readonly turnWatchdog: TurnWatchdog;
  private turnHadError = false;
  /** 用户主动点停止 → cancel() 置 true，turnEnd aborted 据此报 cancelled。 */
  private cancelRequested = false;
  private turnStartedAt = 0;
  /** 引擎自发回合包络标记（无 prompt 在途时出现的 turn/start）。 */
  private spontaneous = false;
  /** follow 流已见的最大日志 seq（-1 = 首次快照前；断线重连按 seq 去重补档）。 */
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
  private readonly turnUsage = new TurnUsageAccumulator();
  /** 携带池：不属于任何在途回合的子代理自耗用量 ——
   *   · workflow 成员：引擎不上父流，`agent-end` / `run-end` 补读后喂这里；
   *   · 普通子代理：结算补明细时父回合已收尾，`bookChildUsage` 喂这里；
   *  由 `takeBackgroundUsage()` 交 SessionManager 冲进兜底台账（与 opencode
   *  后台子代理同一条通道）。 */
  private readonly backgroundUsage = new TurnUsageAccumulator();
  /** 携带池同行的 **run 墙钟时长**（ms）：workflow 成员 token 补读落池时，其 run 的
   *  墙钟（run-end.time − run-start.time）同批累计，`takeBackgroundUsage()` 一并
   *  带出（台账行 `genMs`；契约 412 的 dsh 时长真源）。 */
  private backgroundDurationMs = 0;
  /** 最后一次 API 调用的总量（≈ 当前上下文占用；output 已含 reasoning）。 */
  private lastCallTotal = 0;
  /** request/context 事件的上下文上限（0 = 未知）。 */
  private contextMax = 0;
  /** **自动压缩**卡台账（compactionId → 卡）。手动 `/compact` 的卡由 `compact()`
   *  自管（局部变量），不进这里 —— 两条路径互不干扰。
   *  卡 id 必须经 `syntheticCardId` 全局取号：适配器代会在空闲收口/崩溃热重启后
   *  重建，局部计数器合成的 id 会与历史卡逐字撞号，新压缩帧被并进几天前的旧卡
   *  （契约 328 的实测事故形态：点压缩后正文没有新卡）。 */
  private readonly autoCompactionCards = new Map<string, { id: string; turnId: number; before?: number }>();
  /** 已收口的自动压缩 id（有界）。断线重连补档重放同一条 `compaction/end` 时，
   *  不得再补一张重复卡（`tool.upsert` 只按 id 合并，新 id 就是新卡）。 */
  private readonly settledAutoCompactions = new Set<string>();
  /** request/context 事件的实际路由（turn.ended 的 resolvedModel）。 */
  private routed: { provider: string; model: string } | undefined;

  /** 未决审批的瀑布 eventId 集合（应答 = host.respondEvent(eventId, …)）。 */
  private readonly pendingApprovals = new Set<string>();
  /** ask_user 提问流（uiId → flow；minimal preset 无 ask_user，防御性处理）。 */
  private readonly questionFlows = new Map<string, DshQuestionFlow>();
  /** 提问状态机（内核件 `lifecycle/questionRegistry`）：待答/已答/跳过/结清单一真源。
   *  `questionFlows` 降级为协议聚合（eventId/questions/uiId），答案不再另存 ——
   *  收卡结论与整批回包都从 registry 账推导（契约 521：作答不丢）。 */
  private readonly questions = new QuestionRegistry();
  private readonly questionSteps = new Map<string, { flow: DshQuestionFlow; idx: number }>();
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
  /** 子代理台账（父流上的子代理状态机）。DSH 的父流**不带 callId ↔ childId 关联**：
   *  `subagent/catalog` 只有 `{childId, mode, label}`，而发起它的 `tool/call` 只有
   *  `{callId, name:'subagent', arguments:{description,prompt}}` —— 两者靠
   *  「label === description」或结果文本 `started subagent <id>` 挂钩。
   *
   *  为什么要挂：渲染层把「子代理卡」判为 `toolKind==='task'` 的**工具卡**，
   *  而卡片的一切过程/终态都要落回那张同 id 的卡上。台账把两侧连起来。
   *
   *  `pending` 是「已见到 tool/call 但还没见到 catalog」的窗口态：catalog 在
   *  实测里紧跟 tool/call 到达（seq 217→219→220），但**可能同回合多路并发**，
   *  故按 label 精确匹配、匹配不上时按「首个无主 pending」兜底（顺序即派发顺序）。 */
  private readonly subagents = new Map<string, DshSubagentView>();
  /** 已开卡但尚未挂上 childId 的派发（按到达顺序，供 label 匹配与兜底）。 */
  private readonly pendingSubagents: DshPendingSubagent[] = [];
  /** 子代理**子会话实时流**台账（childId → 流状态；认领即开、收卡即关，见 DshChildStreamState）。 */
  private readonly childStreams = new Map<string, DshChildStreamState>();
  /** 子会话**已入账的累计用量**（childId → 四桶 + 调用次数 + 工具次数）。
   *
   *  DSH 的子代理/工作流成员都是**独立子会话**：父会话 `assistant/message.usage`
   *  不含它们，`session/projections(childId)` 的 `tokenUsage`（四桶）与
   *  `sessionStats`（steps = 真实 API 调用数 / toolCalls）才是唯一真源。此前该值
   *  只写卡面，从未进入 `turnUsage` / `backgroundUsage` —— 真机实测 12 个普通子代理
   *  自耗 9006 万 token 全被用量统计漏掉；调用数则一律按「1 次/成员」估算（23 个
   *  成员 1538 次真实调用被记成 19 次）。
   *
   *  存**累计值而不是布尔闸**：continuable 子代理可能在首次结算后继续跑；再次
   *  结算时必须按累计差补新增量，否则第二轮整笔漏计。重复结算同一份快照则差为 0。
   *  **普通子代理与 workflow 成员共用本表**（两条入口各自的「增量」互不重叠：
   *  同一 childId 只会走其中一条，`workflowChildIds` 仍挡双计）。 */
  private readonly childUsageTotals = new Map<
    string,
    { input: number; cacheRead: number; cacheWrite: number; output: number; calls: number; toolCalls: number }
  >();
  /** 已见的 workflow 成员 childId（跨 run-end 保留）—— 防协议漂移/误认领时同一
   *  子会话既走 workflow 补读、又走普通子代理补读形成双计。 */
  private readonly workflowChildIds = new Set<string>();
  /** 已在 `agent-end` 补读成功的成员（childId）：run-end 的整轮补读跳过它们 ——
   *  成员结束即终值，多读一次只会让 RPC 计数翻倍（测试与审计都按「每成员一次」钉）。
   *  读失败不入表，run-end 仍会兜底重试。 */
  private readonly workflowUsageSettled = new Set<string>();
  /** 动态工作流台账（runId → 聚合视图，key 为**发起它的 tool/call 的 callId**）。
   *
   *  DSH 的四条 `tool-workflow/*` 持久事件**都不带 callId**，而卡片必须落回那张
   *  同 callId 的 workflow 工具卡。关联靠实测事实：`run-start` **紧邻**发起它的
   *  `tool/call` 之后落盘（seq 740→741，其间无其它事件），且 `run-start.name` 与
   *  `tool/call.arguments.meta.name` 逐字相等。故开卡时把 `{name,callId}` 入
   *  `pendingWorkflows`，`run-start` 到达时按 name 认领（首个未认领兜底）。
   *
   *  子代理内发起的 workflow 不落盘（引擎 `recordsRun = exec.parent === undefined`），
   *  故这里只会出现顶层 run。 */
  private readonly workflowViews = new Map<string, WorkflowRunView>();
  /** 已开卡、等待 `run-start` 认领的 workflow 工具调用（按到达顺序）。 */
  private readonly pendingWorkflows: DshPendingWorkflow[] = [];
  /** runId → callId（认领结果；agent-* / run-end 据此回填视图）。 */
  private readonly workflowRunToCallId = new Map<string, string>();
  /** runId → 成员序号(memberSeq) → 成员 id（childId）。DSH 的 `agent-end` 只带
   *  成员序号，须经此映射回落到具体成员改状态。 */
  private readonly workflowMemberIds = new Map<string, Map<number, string>>();
  /** 已认领 workflow 的 callId 集合：保证 run-end/tool-result 时序不覆盖权威终态。 */
  private readonly workflowCallIds = new Set<string>();
  /** runId → run 起点墙钟（`run-start.time`）。终态卡「总耗时」= run-end.time − 本值，
   *  与 Claude 侧 `task_progress.usage.duration_ms` 同义（**run 墙钟**，非成员耗时之和）。
   *  运行中由渲染层按卡片 `createdAt` 本地走针，本值只服务终态定格。 */
  private readonly workflowRunStartedAt = new Map<string, number>();
  /** run-end 错误终态视图暂存到结果帧到达，以补充原始错误正文。 */
  private readonly workflowTerminalErrors = new Map<string, WorkflowRunView>();
  /** 共享后台任务账本（契约 199）：workflow run 生命周期登记处 —— 活性守卫/双端徽标/
   *  延迟完成的唯一数据源。DSH 无「已完成待接续回合」通道（终态即完结），
   *  pendingChannel 关闭（pending 恒 0）。 */
  private readonly bg = new BackgroundLedger(
    { emit: (s) => this.emit({ type: 'background.status', ...s }) },
    { pendingChannel: false },
  );
  /** 台账明细镜像（rail 可展开列表）：与 `bg` 同批登记/结算，只多给双端「在跑什么」。 */
  private readonly railTasks = new DshRailTasks((e) => this.emit(e));
  private readonly subagentBackground = new DshSubagentBackground(this.bg, this.railTasks);
  private readonly catalog: DshCatalogService;
  private catalogModels: string[] = [];

  constructor(
    private readonly opts: DshAdapterOptions,
    private readonly host: DshServerHost,
    private readonly emit: EngineEventSink,
    catalog?: DshCatalogService,
  ) {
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
    // 首次命令目录落地信号（见字段注释）：resolve 一次即终态；后续再调用是 no-op。
    this.commandsReady = new Promise<void>((resolve) => {
      this.markCommandsReady = resolve;
    });
  }

  // ------------------------------------------------------------ lifecycle

  async start(): Promise<{ engineSessionId: string }> {
    this.emit({ type: 'session.status', status: 'starting' });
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
      if (this.turnDone) {
        // `transient: true` + `code`：**回合中途 server 死亡是瞬时故障**（下次发送
        // 自动重启续接，如本条文案所承诺）。不声明就会被文案里的「中断/interrupted」
        // 命中原生终态黑名单 → 永不自动重试；更关键的是**它必须带标记**，否则会
        // 覆盖掉看门狗强杀那条已标 transient 的 error（`turnError` 是单槽：
        // 看门狗 kill → host.stop() → 本处理器再发一条 = 后发者胜）。
        this.emit({
          type: 'error',
          source: 'engine',
          code: 'server-exited',
          transient: true,
          message: L('dsh server 进程退出，当前回合中断（下次发送自动重启续接）', 'dsh server exited — current turn interrupted (auto-restarts on next send)'),
        });
        this.emit({ type: 'session.status', status: 'error', detail: 'server-exited' });
        this.finishTurn(this.cancelRequested ? 'cancelled' : 'error');
      } else {
        this.emit({ type: 'session.status', status: 'closed', detail: 'server-stopped' });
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
          this.emit({ type: 'error', source: 'engine', message: L('会话恢复失败，已新建会话继续（历史上下文不在引擎侧）', 'Session resume failed — started a new session (history context is not engine-side)') });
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

    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.planMode });

    // 命令目录（斜杠菜单的引擎命令区）：会话就绪即拉一次并常驻订阅注册表变更信号。
    // 订阅先于拉取 —— 建会话与插件装卸竞态时不会漏掉那条 commands/change。
    // **不阻断启动**（U1 收口）：这条 RPC 最坏要等一整个控制面超时（15s），把它
    // await 在 `session.status idle` 之前会把「会话可用」整整推迟一个超时窗。
    // 目录是 best-effort 面：`followSnapshot` / `commands/change` / `eventsReset`
    // 三条补拉都能自愈这次拉取（见 refreshCommands 的触发点），故此处发射后不管；
    // 内部 try/catch 已把一切异常收敛成审计，不会形成 unhandled rejection。
    this.commandsSignalUnsub?.();
    this.commandsSignalUnsub = this.host.onCommandsChanged(() => void this.refreshCommands());
    void this.refreshCommands();

    // 插件状态回声（U3）：订阅插件配置变更信号（同样是"先订阅后复读"，竞态不丢那条
    // 变更），再复读一次已选组合包的加载状态 —— 会话建起来时就已经有坏插件的场景，
    // 只在建会话这一刻能看到（此后管理者编辑 patch 不发通知，只有 listBundles 能读出来）。
    this.pluginsSignalUnsub?.();
    this.pluginsSignalUnsub = this.host.onPluginsChanged(() => {
      // **一次信号最多一条公告**（口径见 checkPluginHealth 的返回值）：健康面这次报出
      // 了「配了没生效」的失败时，就不再补「配置已变更」—— 一条信号 = 一次用户动作，
      // 两条公告同时落地只会让人不知道先信哪条；而且插件根本没加载起来时，「新建会话
      // 才生效」还是误导（新会话救不了坏补丁/无 patch 的选择）。反过来，健康面没新料
      // 可报（同一组失败复读 / 确实没失败 / 端点不可用）时，变更提示按**其自身**的
      // 一次性去重独立成立 —— 它只是让位给更该看的那条，**在健康面无新料的信号上**
      // 不会被吞掉。
      //
      // **边界（不普遍成立）**：若每条信号都携带**新的**失败集合，`checkPluginHealth`
      // 每次都返回 true，本条就一直让位 —— 变更提示可被无限期压制，这是刻意的取舍
      //（一次信号最多一条公告：插件起不来的解释比「要新建会话」更该先看，去重签名
      // 本身也保证同一组失败不会刷屏）；代价是变更提示在这种持续变化下可能永远等不到。
      void this.checkPluginHealth().then((reportedFailure) => {
        if (!reportedFailure) this.noticePluginsChanged();
      });
    });
    await this.checkPluginHealth();

    this.emit({ type: 'session.status', status: 'idle' });
    return { engineSessionId: this.sessionID };
  }

  async dispose(): Promise<void> {
    // 在途回合必须在置 disposed 前按正常收尾路径结清：finishTurn 会 emit 唯一的
    // turn.ended(cancelled) 并结算 prompt（旧实现在末尾直接 turnDone() 只解挂
    // Promise、不产终态，monitor 会永久看到 open turn）。cancelRequested 同时置位，
    // 让 finishTurn 的 cancelPendingSteers 结清 steer 台账。
    if (this.turnDone) {
      this.cancelRequested = true;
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
    // 子代理实时流全关（退订 + 停表；disposed 已置位，尾条冲刷会被 emit 闸拦下 ——
    // 这正是想要的：进程要走了，卡面不再需要补帧）。
    for (const childId of [...this.childStreams.keys()]) this.stopChildStream(childId);
    this.childUsageTotals.clear();
    this.workflowChildIds.clear();
    this.workflowUsageSettled.clear();
    this.muxUnsub?.();
    this.muxUnsub = undefined;
    this.hostExitUnsub?.();
    this.hostExitUnsub = undefined;
    this.catalogUnsub?.();
    this.catalogUnsub = undefined;
    this.commandsSignalUnsub?.();
    this.commandsSignalUnsub = undefined;
    // 在途的命令目录拉取就此作废（迟到响应不得再 emit 到已销毁的会话）。
    this.commandsEpoch++;
    // 会话销毁即放行「首次目录落地」的等待者（U1T-1）：本代不会再有目录可等，
    // 悬挂只会让首条命令白白吃满 SessionManager 的复核上限。
    this.markCommandsReady?.();
    this.pluginsSignalUnsub?.();
    this.pluginsSignalUnsub = undefined;
    // 在途的插件加载状态复读同样作废（会话关闭后不得再 emit 公告）。
    this.pluginEpoch++;
    this.pendingApprovals.clear();
    this.questionFlows.clear();
    this.questions.clear();
    this.questionSteps.clear();
    this.workflowViews.clear();
    this.pendingWorkflows.length = 0;
    this.workflowRunToCallId.clear();
    this.workflowCallIds.clear();
    this.workflowRunStartedAt.clear();
    this.workflowTerminalErrors.clear();
    // goal 快照不跨适配器实例存活：新实例的首订会回放快照里的 goal 事件重建
    //（见 followSnapshot 分支的首订例外 —— 不回放则重启后 goal 显示与「停止即暂停」
    // 双双失效）。
    this.goalSnapshot = null;
    this.turnWatchdog.disarm();
    // 会话销毁：主工具卡状态机同组作废（dispose 不广播收卡，与子代理/工作流卡同口径；
    // 对齐 claude/kimi/codex 的 dispose 清账点）。
    this.toolCards.clear();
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
      turnRunning: () => this.turnDone !== undefined,
      runTurn: (content) => this.runTurn(content),
      timeoutMs: DSH_CONTROL_TIMEOUT_MS,
      onError: (err) => log.warn('dsh', 'continueTurn failed', { sessionId: this.sessionID, err: errMsg(err) }),
    });
  }

  /** steer 注入在途回合；无在途回合返回 false（SessionManager 改走排队）。 */
  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    if (!this.turnDone || !this.sessionID) return false;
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
      this.emit({ type: 'steer.cancelled', messageId, reason: 'user' });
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
      this.emit({ type: 'steer.cancelled', messageId: pending.messageId, reason: 'engine' });
    }
  }

  async cancel(): Promise<void> {
    if (!this.sessionID) return;
    this.cancelRequested = true;
    // 挂起审批/提问先拒掉：取消后引擎不再等待应答（opencode 先例）。
    for (const eventId of [...this.pendingApprovals]) this.answerPermission(eventId);
    for (const requestId of [...this.questionSteps.keys()]) this.answerPermission(requestId);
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
    this.emit({ type: 'modes.update', current: mode, available: ['default', 'auto', 'yolo'], planMode: this.planMode });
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
      this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.planMode });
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
    const step = this.questionSteps.get(requestId);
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
    this.emit({ type: 'permission.resolved', requestId, optionId, note: note?.trim() });
    if (this.turnDone) this.emit({ type: 'session.status', status: 'running' });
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
      this.emit({ type: 'session.meta', patch: { engineSessionId: sid, resumeDowngraded: true } });
    }
    this.subscribe();
    if (this.explicitModel) await this.applySelectModel(this.modelId, this.effort).catch(() => undefined);
    await this.assertPermissionPreset();
    // 新代 = 新 agent：命令注册表按会话解析，必须重拉（旧代目录可能来自另一进程的
    // 插件拓扑）。epoch 自增使旧代在途响应作废（见 refreshCommands）。
    //
    // 两条都是 best-effort 面，**不阻断**投递路径（对抗审核 minor 收口：串行 `await`
    // 会在 server 换代后的首条 prompt 上最坏叠两条控制面超时 = +30s）。它们各自自带
    // try/catch（不会逃逸成 unhandled rejection），目录与失败集也各自有 `commands/change`
    // / 下次 ensureLive / SessionManager 的 1500ms 上限兜底。
    void this.refreshCommands();
    // 新代 = 新进程的插件拓扑：加载失败集合必须重读（旧代的结论不作数）。但**不**
    // 重置去重签名 —— 集合没变就不重复弹（换代不该变成刷屏的理由）。
    void this.checkPluginHealth();
  }

  /** 落定 Plan 态并广播（`plan/mode` 事件、follow 快照的 plan 投影、`/plan` 乐观写
   *  共用一条路径）：三条来源语义一致，只有真变化才广播（避免重复帧刷 UI）。 */
  private applyPlanState(active: boolean): void {
    if (active === this.planMode) return;
    this.planMode = active;
    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.planMode });
  }

  /** 落定 goal 快照并广播（`goal/change` 事件与 follow 快照的 goal 投影共用一条路径，
   *  两条来源的语义完全一致：全量快照、null = 无活跃 goal）。 */
  private applyGoalSnapshot(goal: GoalInfo | null): void {
    this.goalSnapshot = goal;
    this.emit({ type: 'goal.update', goal });
  }

  private onEvent(evt: DshNormalizedEvent): void {
    if (this.disposed) return;
    this.turnWatchdog.feed();
    // 日志 seq 记账：断线重连的快照补档与实时帧共用此闸口去重。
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
        // agentPreset 投影恢复：**会话启动权威**。首订（lastSeq < 0）即挂载；重连时
        // 按「引擎实跑值」覆盖 opts.agentPreset，避免 preset 被静默篡改。
        // `undefined` = 服务端未给该键（旧版），空字符串 / null 视为无。
        if (evt.agentPresetProjection !== undefined) {
          const projection = evt.agentPresetProjection;
          if (projection !== this.liveAgentPreset) {
            this.liveAgentPreset = projection;
            this.opts.agentPreset = projection ?? undefined;
            this.emit({ type: 'session.meta', patch: { agentPreset: projection ?? undefined } });
          }
        }
        // 断档补齐：仅重连（已有 seq 台账）时回放快照里 seq 更大的事件；
        // 首次订阅不回放历史（本程序自有消息存储，回放会重复渲染）。
        const firstOpen = this.lastSeq < 0;
        if (this.lastSeq >= 0) {
          for (const e of evt.events) this.onEvent(e);
        } else {
          // **首订例外：goal 状态必须恢复**。goal/change 只在 mutation 时提交，且
          // 它的下游不只是显示 —— SessionManager 用 goalStatus 判「cancel 时要不要
          // 连带暂停 goal」。应用重启/闲置重唤醒后新建的适配器 lastSeq=-1，若不恢复则：
          // GoalBar 不出现、轮次永远停更、按「停止」不再暂停 armed 的 goal（引擎会
          // 继续自动续跑烧 API）、complete 也不公告。
          //
          // **优先用 goal 投影（权威、不受窗口裁剪）**：records 是尾部窗口，而 goal 的
          // create 是会话早期事件 —— 长跑 goal（实测数小时）重启后 create 早已滚出窗口，
          // 只回放 records 会恢复不出 goal。投影由服务端按自身状态维护（含落盘
          // storages/session_projcache），实测 follow 快照里恒携。投影为 null = 引擎侧
          // 确无活跃 goal（与「缺键」不同：缺键才回退到 records 回放）。
          // 回放还需补**实时轮次**：投影的 roundsStarted 是最后 mutation 时刻的值，
          // 续跑轮推进只在 user/message 里（不补则重启后轮次停在 mutation 值）。
          const proj = evt.goalProjection;
          if (proj !== undefined) {
            this.applyGoalSnapshot(proj);
            for (const e of evt.events) {
              if (e.kind === 'userMessage' && e.goalRound !== undefined) this.onEvent(e);
            }
          } else {
            // 无投影（服务端未给该键）：退回 records 回放（含幂等全量快照 + 轮次信号，
            // 无消息重复渲染之虞）。按原顺序回放即得正确终态；窗口内没有 goal 事件则
            // 退化为现状（不更坏）。
            for (const e of evt.events) {
              if (e.kind === 'goalChange' || (e.kind === 'userMessage' && e.goalRound !== undefined)) this.onEvent(e);
            }
          }
          // **Plan 态恢复同 goal/todos**：`plan/mode` 是尾部窗口事件，长会话重启后
          // 早已滚出 records 窗口 —— 只回放 records 会让「仍在计划态」的会话开关熄灭，
          // 而模型实际仍受 plan 策略约束。投影是权威来源（`SessionProjectionMap.plan`
          // 的 `{active, pending}` 视图，只取 `active`）。
          //   · `undefined` = 服务端没给该键（preset 未挂载 plan-mode）→ 退回 records
          //     回放（窗口内有则恢复，无则退化为现状）；
          //   · 对象 = 权威值，按态应用；
          //   · `null` = 载荷非法（解析兜底）→ 与 goal 同口径按「无态」处理，**不**退回
          //     records（键在就说明服务端支持该投影，回放旧 records 反而可能复活旧态）。
          const planProj = evt.planProjection;
          if (planProj === undefined) {
            for (const e of evt.events) {
              if (e.kind === 'planMode') this.onEvent(e);
            }
          } else if (planProj !== null) {
            this.applyPlanState(planProj.active);
          }
          // **待办同款恢复**（2026-10-02）：`todo/write` 也是尾部窗口事件，长会话重启后
          // 早滚出 records 窗口 → 只回放 records 恢复不出待办（行条消失）。投影是权威
          // 来源，与 goal 同一论证。`undefined` = 服务端未给该键 → 退回 records 回放
          //（窗口内有则恢复，无则退化为现状）；`null` = 引擎侧确无待办（不投）。
          const todosProj = evt.todosProjection;
          if (todosProj === undefined) {
            for (const e of evt.events) {
              if (e.kind === 'todoWrite') this.onEvent(e);
            }
          } else if (todosProj !== null) {
            this.emit({ type: 'plan.update', turnId: this.turnId, entries: todosProj.map((t) => ({ content: t.content, status: t.status })) });
          }
          // **工作流不在此回放**：`SessionProjectionMap` 无 workflow 键（源码+实测双证），
          // 且首订回放 `tool/call` 会违反本分支的既有不变式（「首订不回放历史，本程序
          // 自有消息存储，回放会重复渲染」）—— 回放会以一张**空** workflow 卡覆盖
          // 存储里已恢复的完整运行树。故重启恢复依赖 CyberSlots 自有消息存储里的
          // `content.workflow`（已 emit 的卡内容持久化），运行中的 run 由后续**实时**
          // 事件继续推进（见 onWorkflowRunStart 的台账在首订时为空这一边界）。
        }
        if (evt.cursor > this.lastSeq) this.lastSeq = evt.cursor;
        // 模型路由投影：未显式选模型时采纳（adoptCurrentModel 的精化来源）。
        if (evt.modelSelection && !this.explicitModel) {
          this.adoptSelection(evt.modelSelection);
          this.emitModels();
        }
        // 上下文占用投影（dsh 原生 ContextMeter 口径）：恢复既有会话（应用重启/
        // 闲置重唤醒/断线重连）时引擎不回推回合级 usage，这是 ContextRing 恢复
        // 即时读数的唯一通道。全新会话无历史计量（used 缺省或 0）天然不触发；
        // 字段缺失/解析失败已在上游归一为 null/缺省，静默跳过不阻断订阅。
        if (evt.contextPressure) {
          const { used, size } = evt.contextPressure;
          if (used !== undefined && used > 0 && size !== undefined && size > 0) {
            this.contextMax = size;
            this.lastCallTotal = used;
            this.emit({ type: 'usage.update', used, size });
          }
        }
        // 首订快照 = 服务端确认该会话已开通 —— 建会话后紧跟的那次 `commands/list` 可能
        // 抢在 agent 就绪前失败（届时只留审计、目录为空），此处补拉一次封住该竞态。
        // **重连快照不在此补**（lastSeq ≥ 0）：那条路已由 eventsReset 统一补拉，避免双拉。
        if (firstOpen) void this.refreshCommands();
        return;
      }
      case 'turnStart':
        // 无 prompt 在途的回合 = 引擎自发（队列里的 followup 起跑 / 他端驱动）
        // —— 合成回合包络，UI 不装死（opencode/kimi 同族处理）。
        if (!this.turnDone) this.openSpontaneousTurn();
        // 引擎轮次号是「事件属于哪个回合」的唯一权威口径（见字段注释）。
        // 必须在 openSpontaneousTurn 之后落定（该函数会清上一回合的公告台账）。
        this.engineTurn = evt.turn;
        return;
      case 'turnEnd': {
        if (evt.errorMessage) {
          this.turnHadError = true;
          this.emit({ type: 'error', turnId: this.turnId, source: 'provider', message: evt.errorMessage });
        }
        if (this.spontaneous) {
          this.finishTurn(this.cancelRequested ? 'cancelled' : this.turnHadError ? 'error' : 'background', 'task');
          if (!this.disposed) this.emit({ type: 'session.status', status: 'idle' });
          return;
        }
        this.finishTurn(this.stopReasonOf(evt));
        return;
      }
      case 'retryScheduled':
        this.announceRetry(evt);
        return;
      case 'textDelta':
        if (!this.turnDone || this.cancelRequested) return;
        this.noteLiveDelta('text', evt.attemptId, evt.text);
        this.emit({ type: 'text.delta', turnId: this.turnId, text: evt.text });
        return;
      case 'thinkingDelta':
        if (!this.turnDone || this.cancelRequested) return;
        this.noteLiveDelta('thinking', evt.attemptId, evt.text);
        this.emit({ type: 'thinking.delta', turnId: this.turnId, text: evt.text });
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
        if (evt.usage && !this.liveUsageSeen) this.applyUsage(evt.usage);
        this.liveUsageSeen = false;
        if (!this.turnDone || this.cancelRequested) return;
        if (!this.liveAttempt) {
          // 全程没收到实时帧（订阅晚于模型调用 / 丢档）：直接补发该 step 全文。
          if (evt.text) this.emit({ type: 'text.delta', turnId: this.turnId, text: evt.text });
          if (evt.thinking) this.emit({ type: 'thinking.delta', turnId: this.turnId, text: evt.thinking });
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
            this.emit({ type: 'steer.confirmed', turnId: pending.turnId, messageId: pending.messageId });
          }
        }
        // 宿主后台任务结算通知（`tool-jobs`）：子代理以 one-shot 后台**作业**形态派发时
        // （`started background subagent job <jobId>`），这是它**唯一**的终态信号 ——
        // 收不到就等于那张卡永远转圈。按 summary 里的 `[status: …]` 收卡。
        if (evt.sourceKind === 'tool-jobs' && evt.sourceSummary) {
          this.settleJobNotice(evt.sourceSummary, evt.text);
        }
        // 续跑轮次推进（source.kind='goal'）：goal/change **不**随轮次提交，
        // 这是唯一的实时轮次信号。整份快照 + 新轮次发出，不触碰 status
        // （相位仍以 goal/change 为准，避免两路信号互相覆盖）。
        if (evt.goalRound !== undefined && this.goalSnapshot) {
          this.goalSnapshot = { ...this.goalSnapshot, roundsStarted: evt.goalRound };
          this.emit({ type: 'goal.update', goal: this.goalSnapshot });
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
        this.settleSubagent(evt.childId, evt.summary, evt.text);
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
        if (!this.turnDone || this.cancelRequested) return;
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
          this.openWorkflowCard(evt.callId || syntheticCardId(`call-${evt.name}`), args);
          return;
        }
        // 标题：引擎把工具名当标题，两种形态都要展示清洗 ——
        //  ① 工具名就是整条命令行（Windows 上带 shell 包装）→ 剥包装；
        //  ② 工具名只是解释器名（实测某会话 475/475 张 execute 卡标题都是 `pwsh`）→
        //     真正的命令在引擎自己的执行包装里（`try { Invoke-Expression "<cmd>" } …`），
        //     取出来当标签，否则整屏卡面都是同一个词、完全无法分辨。
        const parts = dshToolCardParts(evt.name, args, mapToolKind(evt.name));
        // 命令类卡：参数 JSON 的 command 字段还原为 shell 原文进 content.command —— 卡面 title
        // 只做展示清洗，展开区随时能查「到底怎么执行的」（Command 段）；不再写 text
        //（结果帧才写 text=输出，避免参数在结果到达前被当输出显示、或与 Command 段重复）。
        // 非命令类卡仍走 text 承载参数（ToolLine 只读 text）。编辑路径与内容回执按原生参数提取。
        const opened = buildToolCard(
          {
            turnId: this.turnId,
            toolCallId: evt.callId || syntheticCardId(`call-${evt.name}`),
            title: parts.title,
            toolKind: parts.toolKind,
            toolName: evt.name,
            status: 'in_progress',
            locations: parts.locations,
            content: parts.content,
          },
          { cwd: this.opts.cwd },
        );
        if (opened) {
          // 开卡帧**保持本帧形状**（dsh 的 tool/call 帧是自包含整卡：标题/种类/窗口
          // 结构/正文一次给全，渲染层据此立卡）。registry 只做状态记账：把**已发射
          // 的那一帧**原样入账（含 buildToolCard 已清洗的标题与已过滤的 locations），
          // 终态帧据此合并，开卡结构不会因「终态只带结果正文」而丢失。
          // 归属开卡回合：二次开卡可能落在后续回合（迟到 tool/call），registry 不允许
          // 跨回合写，事件 turnId 仍按本帧（对齐 kimi/omp/codex 的既有行为）。
          const existing = this.toolCards.get(opened.toolCallId);
          this.toolCards.upsert(opened.toolCallId, existing?.turnId ?? opened.turnId, {
            ...(opened.toolName === undefined ? {} : { toolName: opened.toolName }),
            ...(opened.toolKind === undefined ? {} : { toolKind: opened.toolKind }),
            ...(opened.title === undefined ? {} : { title: opened.title }),
            ...(opened.status === undefined ? {} : { status: opened.status }),
            ...(opened.content === undefined ? {} : { content: opened.content }),
            ...(opened.locations === undefined ? {} : { locations: opened.locations }),
          });
          this.emit(opened);
        }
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
        if (!this.turnDone || this.cancelRequested) return;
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
        const pendingIdx = this.pendingWorkflows.findIndex((p) => p.callId === evt.callId);
        if (this.workflowCallIds.has(evt.callId)) {
          this.workflowCallIds.delete(evt.callId);
          const terminalView = this.workflowTerminalErrors.get(evt.callId);
          if (terminalView && evt.isError && evt.text.trim()) {
            // **原地改写**终态视图并共用同一发射器：tokens 补读是异步的，迟到帧
            // （见 enrichWorkflowUsage）可能在本帧之前到达；若各持一份对象，两帧
            // 会互相顶掉对方的字段（补读抹掉错误正文 / 本帧抹掉 tokens）。
            terminalView.error = evt.text.trim();
            this.emitWorkflowView(evt.callId, terminalView);
          }
          this.workflowTerminalErrors.delete(evt.callId);
          return;
        }
        if (pendingIdx >= 0) {
          this.pendingWorkflows.splice(pendingIdx, 1);
          this.workflowViews.delete(evt.callId);
        }
        const meta = isObj(evt.meta) ? evt.meta : undefined;
        // 子代理派发的结果 = `started subagent <name>` 回执：它**不是执行结果**，
        // 必须原样留作「派发回执」（`receipt: true`），卡仍保持 in_progress 等结算通知。
        // 前台派发（`started foreground subagent…`）结果就是子代理正文，走普通卡。
        if (this.settleSubagentDispatch(evt.callId, evt.text, evt.isError)) return;
        const images = this.cardImageDataUrls(evt.images, evt.callId);
        // `apply_patch` 的官方 `presentationMeta` → 卡面 diff + locations（变更归因）。
        // 形状解析收在叶子件 `dshPatchCard`，适配器只做无分支挂载。
        const patch = dshPatchCardParts(meta);
        const toolCallId = evt.callId || syntheticCardId('result');
        const exitCode = meta ? numOr(meta.exitCode) : undefined;
        const matches = meta ? numOr(meta.total) : undefined;
        // 终态 content 补丁先过 `buildToolContent`（有值才建键 + 编辑行数补算）——
        // 与迁移前 `PendingToolCards.settle` 内部的同一构造口径一致。开卡结构
        // （diff/command/参数正文/locations）**不在本帧声明**，由 registry 逐键 merge
        // 保活：终态因此不会从零重建，编辑卡 diff 与变更归因不依赖「台账恰好有值」。
        const resultContent = buildToolContent({
          text: evt.text ? evt.text.slice(0, 20_000) : undefined,
          ...(patch.diff ? { diff: patch.diff } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(matches !== undefined ? { matches } : {}),
          ...(images.length ? { images } : {}),
        });
        const resultPatch: ToolCardPatch = {
          status: evt.isError ? 'failed' : 'completed',
          ...(resultContent === undefined ? {} : { content: resultContent }),
          // 空数组不算「本帧声明」：迁移前 `locations?.length ? locations : pending.locations`
          // 同样把空值视为「保持开卡值」（虚拟路径过滤后可能为空）。
          ...(patch.locations?.length ? { locations: patch.locations } : {}),
        };
        const existing = this.toolCards.get(toolCallId);
        // 未开卡（跨代/迟到/兜底 result 帧）显式单帧兜底：保持迁移前「终态帧可自成一卡」
        // 的行为，不因内核接入丢卡；跨回合迟到终态同理（registry 归属开卡回合，事件帧
        // 仍发本帧回合）。
        const state: ToolCardState = existing === undefined
          ? this.toolCards.openAndSettle(toolCallId, this.turnId, resultPatch)
          : this.toolCards.settle(toolCallId, existing.turnId, resultPatch);
        const card = buildToolCard({
          turnId: this.turnId,
          toolCallId,
          status: state.status,
          ...(state.locations === undefined ? {} : { locations: state.locations }),
          ...(state.content === undefined ? {} : { content: state.content }),
        });
        if (card) this.emit(card);
        return;
      }
      case 'workflowRunStart':
        this.onWorkflowRunStart(evt);
        return;
      case 'workflowAgentStart':
        this.onWorkflowAgentStart(evt);
        return;
      case 'workflowAgentEnd':
        this.onWorkflowAgentEnd(evt);
        return;
      case 'workflowRunEnd':
        this.onWorkflowRunEnd(evt);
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
        this.emit({
          type: 'permission.request',
          turnId: this.turnId,
          requestId: evt.eventId,
          isQuestion: false,
          title: evt.reason ? `${evt.toolName} — ${evt.reason}` : evt.toolName,
          toolCallId: evt.callId,
          options: permissionOptions(),
        });
        this.emit({ type: 'session.status', status: 'awaiting' });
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
        this.emit({
          type: 'plan.update',
          turnId: this.turnId,
          entries: evt.todos.map((t) => ({ content: t.content, status: t.status })),
        });
        return;
      }
      case 'planMode':
        // `plan/mode` 事件 = 引擎权威 Plan 态（/plan、/plan off、exit_plan_mode
        // 审批通过都会落一条）。与 setPlanMode 的乐观写本地是同一份模式（先本地后校准）。
        this.applyPlanState(evt.active);
        return;
      // 自动压缩的卡面（手动 /compact 的卡由 compact() 收，事件按 sourceCommandId 跳过）。
      case 'compactionStart':
        this.openAutoCompactionCard(evt);
        return;
      case 'compactionEnd':
        this.settleAutoCompactionCard(evt);
        return;
      case 'waterfallCancelled': {
        // 瀑布撤回（他端已答 / 回合取消）— 本端挂起的同单清账收卡。
        if (this.pendingApprovals.delete(evt.eventId)) {
          this.emit({ type: 'permission.resolved', requestId: evt.eventId });
          if (this.turnDone) this.emit({ type: 'session.status', status: 'running' });
          return;
        }
        for (const flow of [...this.questionFlows.values()]) {
          if (flow.eventId !== evt.eventId) continue;
          for (const [id, s] of [...this.questionSteps]) {
            if (s.flow === flow) {
              this.questionSteps.delete(id);
              this.questions.settle(id, 'cancelled');
              this.emit({ type: 'permission.resolved', requestId: id });
            }
          }
          this.questionFlows.delete(flow.uiId);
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
          this.emit({ type: 'permission.resolved', requestId: eventId });
        }
        for (const flow of [...this.questionFlows.values()]) {
          for (const [id, s] of [...this.questionSteps]) {
            if (s.flow === flow) {
              this.questionSteps.delete(id);
              this.questions.settle(id, 'cancelled');
              this.emit({ type: 'permission.resolved', requestId: id });
            }
          }
          this.questionFlows.delete(flow.uiId);
        }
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
        if (this.turnDone) this.turnHadError = true;
        this.emit({
          type: 'error',
          turnId: this.turnDone ? this.turnId : undefined,
          source: 'engine',
          code: 'event-stream-error',
          message: `dsh event stream error: ${evt.message}`,
        });
        return;
      case 'agentError':
        // 无回合位置的活体失败（api-session/error）：公告但不终结当前回合。
        this.emit({ type: 'error', source: 'engine', message: evt.message });
        return;
      case 'unknown':
        // 快照 records 里的未知事件（实时路径的未知帧已由 host 侧记账）。
        compatAudit.record('dsh', 'unknown-event', evt.frameType, evt.raw);
        return;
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
      default:
        // 未知终止原因（协议漂移）：按正常收尾，证据入账。
        compatAudit.record('dsh', 'unknown-event', 'turn/end:unknown-reason', evt);
        return this.turnHadError ? 'error' : 'end_turn';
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
    const opened = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: callId,
        title: description,
        toolKind: 'task',
        toolName: name,
        status: 'in_progress',
        content: buildToolContent({
          background: true,
          subagent: {},
          ...(captured ?? {}),
        }),
      },
      { cwd: this.opts.cwd },
    );
    if (opened) this.emit(opened);
    this.pendingSubagents.push({ callId, label: description, turnId: this.turnId });
  }

  // --------------------------------------------------------- workflow cards

  /**
   * 开一张**动态工作流聚合卡**（`toolKind: 'workflow'`）。
   *
   * 渲染层 `WorkflowCard` 的判据是 `toolKind==='workflow' || toolName==='workflow'`
   * （DSH 工具名恰为 `workflow`，故本就走聚合卡），卡面数据全取 `content.workflow`
   * —— 这里先给一张空视图占位（与 Claude 引擎同形），真正运行树由紧随的
   * `tool-workflow/*` 持久事件填充。标题取 `arguments.meta.name`（与 `run-start.name` 同源）。
   */
  private openWorkflowCard(callId: string, argsText: string): void {
    if (!callId) return;
    const parsed = parseJsonObject(argsText);
    const meta = isObj(parsed?.meta) ? parsed.meta : undefined;
    const name = strOr(meta?.name) ?? 'workflow';
    const description = strOr(meta?.description);
    const view = workflowViewStart(name, description);
    this.workflowViews.set(callId, view);
    this.pendingWorkflows.push({ callId, name });
    this.emitWorkflow(callId);
  }

  /**
   * `tool-workflow/run-start` → 认领待派发的 workflow 卡并把 runId 记账。
   *
   * 关联判据**两级**（载荷无 callId）：① `name === pendingWorkflows[].name`（实测
   * `run-start.name` 与 `tool/call.arguments.meta.name` 逐字相等）；② 兜底取最早未认领。
   */
  private onWorkflowRunStart(evt: Extract<DshNormalizedEvent, { kind: 'workflowRunStart' }>): void {
    // 正交在途判据（契约 247）第二条：**workflow run 本体**在飞 —— 后台模式的
    // tool_result（"started in the background as job …"）在 run 开跑时即返回，
    // 工具账随即清空，此后 run 在后台静默跑多久都零父流事件；只靠工具账仍会
    // 把长编排误判僵死（2026-10-03 实证）。run-start → run-end 全程入账。
    //
    // **入账必须无条件且先于一切早退**（与 run-end 出账对称，审核逮出的不对称）：
    // 未认领 run-start（首订窗口外 / 跨代重建）同样是「run 在飞」，漏记即回到
    // 墙钟误杀形态；而 run-end 对未映射 runId 也无条件出账，两边口径必须一致。
    this.turnWatchdog.holdTool(`workflow-run:${evt.runId}`);
    // 同一判据登记共享后台账本（契约 199）：活性守卫/双端徽标/延迟完成只认账本 ——
    // 2026-10-08 claude 侧 workflow 未入账被空闲回收误杀的同型盲区。与 holdTool 同纪律：
    // 无条件且先于一切早退；run-end 对未映射 runId 的 keyed 结算天然空转，两边对称。
    this.bg.register(evt.runId, { title: evt.name });
    // 同一登记点镜像进 rail 台账（kind: 'workflow' —— 通用 rail 会按结构化身份剔除，
    // 但台账从此「权威存在」，双端不再为已由 workflow 专属 rail 承载的在途 run 伪造
    // counts-only 行条）。与 bg 同纪律：无条件且先于一切早退。
    this.railTasks.workflowStart(evt.runId, evt.name);
    const at = this.pendingWorkflows.findIndex((p) => p.name === evt.name);
    const idx = at >= 0 ? at : 0;
    const pending = this.pendingWorkflows[idx];
    if (!pending) {
      // 无对应卡：首订窗口外 / 跨代重建（本程序不在首订回放 workflow，见 followSnapshot）。
      // **不静默丢** —— 否则「卡停在 in_progress」类报障在日志里毫无痕迹。
      compatAudit.record('dsh', 'unknown-event', 'workflow-run-start:unclaimed', evt.runId);
      return;
    }
    this.pendingWorkflows.splice(idx, 1);
    this.workflowRunToCallId.set(evt.runId, pending.callId);
    this.workflowCallIds.add(pending.callId);
    this.workflowMemberIds.set(evt.runId, new Map());
    // run 起点墙钟（终态「总耗时」的减数）。`time` 是 wire 帧自带的引擎时刻；
    // 缺 time（老服务端 / 快照回放）则不记账 —— 宁可不出耗时，不拿本地 now 冒充
    // （那会把「首订窗口外」的等待时长算进 run 耗时）。
    if (evt.time !== undefined) this.workflowRunStartedAt.set(evt.runId, evt.time);
    const view = this.workflowViews.get(pending.callId);
    if (view && evt.name) view.name = evt.name;
    this.emitWorkflow(pending.callId);
  }

  /** `tool-workflow/agent-start` → 按 phase 分组 push 成员并记账 memberSeq→childId。 */
  private onWorkflowAgentStart(evt: Extract<DshNormalizedEvent, { kind: 'workflowAgentStart' }>): void {
    const callId = this.workflowRunToCallId.get(evt.runId);
    if (!callId) return;
    const view = this.workflowViews.get(callId);
    if (!view) return;
    // 无 phase 的成员（脚本未用 `phase()` 钩子）归入一个稳定分组 —— 直接用空串会让
    // 渲染层出现一行只有 chevron + 计数、没有标题的空白分组头（`MessageItem.tsx`
    // 的 `{phase.title}` 是原样渲染、无占位兜底）。Claude 侧同款问题用 `Phase N` 兜底。
    const phase = workflowPhaseOf(view, evt.phase || WORKFLOW_PHASELESS_TITLE);
    workflowViewUpsertAgent(phase, {
      id: evt.childId,
      label: evt.label,
      ...(evt.phase === undefined ? {} : { phaseTitle: evt.phase }),
      state: 'running',
    });
    this.workflowMemberIds.get(evt.runId)?.set(evt.memberSeq, evt.childId);
    this.workflowChildIds.add(evt.childId);
    workflowViewRecount(view);
    this.emitWorkflow(callId);
  }

  /** `tool-workflow/agent-end` → 按 memberSeq 回找成员改状态。 */
  private onWorkflowAgentEnd(evt: Extract<DshNormalizedEvent, { kind: 'workflowAgentEnd' }>): void {
    const callId = this.workflowRunToCallId.get(evt.runId);
    if (!callId) return;
    const view = this.workflowViews.get(callId);
    if (!view) return;
    const memberId = this.workflowMemberIds.get(evt.runId)?.get(evt.memberSeq);
    if (!memberId) return;
    workflowViewSetAgentState(view, memberId, mapWorkflowAgentState(evt.outcome));
    workflowViewRecount(view);
    this.emitWorkflow(callId);
    // 成员结束即补读它的自耗用量（`agent-end` 时该子会话的投影已是终值）：长跑 run
    // 不必等整轮 run-end 才进账；`run-end` 的整轮补读按 childId 累计差兜底，互不重叠。
    void this.refreshWorkflowMemberUsage(evt.runId, callId, memberId);
  }

  /** 单个 workflow 成员的用量补读（`agent-end` 触发一次；失败静默，不阻断收卡）。
   *
   *  与 `enrichWorkflowUsage` 共用 `bookChildUsage` 的累计差纪律：谁先读到、谁后读到
   *  都只补新增量。卡面读数同样取**全部成员累计快照**（不是本轮增量），运行中即可见。
   */
  private async refreshWorkflowMemberUsage(runId: string, callId: string, childId: string): Promise<void> {
    const conn = this.host.conn();
    if (!conn || this.disposed) return;
    const call = await dshRpc(
      conn,
      SESSION_PROJECTIONS_ENDPOINT,
      sessionProjectionsArgs(childId),
      DSH_CONTROL_TIMEOUT_MS,
    ).catch(() => undefined);
    if (!call?.ok || this.disposed) return;
    const detail = parseSubagentDetail(call.value);
    if (!detail) return;
    this.bookChildUsage(childId, detail, 'background');
    this.workflowUsageSettled.add(childId);
    const view = this.workflowViews.get(callId);
    if (!view) return;
    let total = 0;
    const perMember = new Map<string, number>();
    for (const id of this.workflowMemberIds.get(runId)?.values() ?? []) {
      const tokens = this.childTotalTokens(id);
      if (tokens <= 0) continue;
      total += tokens;
      perMember.set(id, tokens);
    }
    if (total <= 0) return;
    workflowViewAddUsage(view, { totalTokens: total, memberTokens: perMember });
    this.emitWorkflow(callId);
  }

  /** `tool-workflow/run-end` → 终态收尾并清台账（卡保留，不回收）。 */
  private onWorkflowRunEnd(evt: Extract<DshNormalizedEvent, { kind: 'workflowRunEnd' }>): void {
    // 出账先于一切早退（契约 247：漏一次即永久让位，只能等绝对上界兜底）。
    this.turnWatchdog.releaseTool(`workflow-run:${evt.runId}`);
    // 账本 keyed 结算与出账同点：未登记（跨代重建）整体空转，不误熄别人的徽章。
    this.bg.settle({ key: evt.runId, onUnderflow: 'ignore' });
    // 明细同点结算（未镜像的 runId 在台账侧天然空转）。stopReason 词表映射与
    // workflow 卡的终态三分一致：completed / cancelled / 其余按 error。
    this.railTasks.workflowEnd(
      evt.runId,
      evt.stopReason === 'completed' ? 'completed' : evt.stopReason === 'cancelled' ? 'canceled' : 'failed',
    );
    const callId = this.workflowRunToCallId.get(evt.runId);
    if (!callId) {
      // 跨代重建（run-start 是过去事件、不会重投）时唯一能留下痕迹的观测点 ——
      // run-start 的 unclaimed 审计覆盖不到此场景。记一条便于排查「卡停在 in_progress」。
      compatAudit.record('dsh', 'unknown-event', 'workflow-run-end:unmapped', evt.runId);
      return;
    }
    const view = this.workflowViews.get(callId);
    if (view) {
      const terminal = evt.stopReason === 'completed' || evt.stopReason === 'cancelled' ? evt.stopReason : 'error';
      // 收尾修复：run-end 是权威终态，此后不应再有 agent-end 到达（引擎在 run-end
      // 前先 settle 全部成员 —— 前台 finally 与后台 job done 都是 `await run.dispose()`
      // 落盘成员结局之后才 recorder.finish）。仍停在 running/queued 的成员 = 其
      // agent-end 帧丢失 → 按 **run 终态三态**收口：completed→done、cancelled→cancelled、
      // error→failed。不一律猜 failed —— 帧丢失时成员几乎必然已完成，标红叉会误导。
      // （queued 只可能来自 agent-end 带未知 outcome 词表的词表漂移场景，同形收口。）
      // 结局映射与计数只在 `@shared/workflowSettle` 写一份（claude 通知 / 中止折叠 /
      // 加载期收敛同一份真源）。
      Object.assign(view, settleWorkflowView(view, workflowRunStatusFromTerminal(terminal)));
      if (terminal === 'error') view.error = view.error ?? 'workflow failed';
      // 终态「总耗时」：run 墙钟（run-end.time − run-start.time），与 Claude 的
      // `usage.duration_ms` 同义。起点缺失 / 钟差非正则**不产**该格（渲染层终态
      // 仍会沿用运行期最后一次本地走针读数，不会退化成 0）。
      const startedAt = this.workflowRunStartedAt.get(evt.runId);
      const runWallMs =
        startedAt !== undefined && evt.time !== undefined && evt.time > startedAt ? evt.time - startedAt : undefined;
      if (runWallMs !== undefined) {
        workflowViewAddUsage(view, { durationMs: runWallMs });
      }
      // 终态视图**移交**给补读/迟到结果帧共用（台账里那份稍后释放）。三处都写同一
      // 对象：错误正文（tool/result）、耗时（本帧）、tokens（异步补读）——各持副本
      // 会互相顶掉字段（见 toolResult 分支注释）。
      const terminalView = workflowViewClone(view);
      // 仅**等结果帧**的 run 才入台账：其唯一读者（toolResult 分支）在
      // `workflowCallIds.has(callId)` 闸后 —— 后台模式的结果帧早已到达并出账（callId
      // 已摘），前台结果帧永不到达（早退）的 run 同样没人来读，两种情况留下即永久
      // 滞留。补读独立于本台账：它拿的是同一个对象，与结果帧是否迟到无关。
      const awaitingResult = this.workflowCallIds.has(callId);
      if (awaitingResult) this.workflowTerminalErrors.set(callId, terminalView);
      this.emitWorkflowView(callId, terminalView);
      // 成员自耗 tokens 引擎不上父流（只在各自子会话的 `session/projections` 里），
      // 故在**成员全部结算之后**补读一轮（run-end 是「成员已 settle」的权威时点）。
      // run 墙钟随补读一起进携带池（成员 token 的时长段，台账行 `genMs` 来源）。
      this.enrichWorkflowUsage(callId, terminalView, [...(this.workflowMemberIds.get(evt.runId)?.values() ?? [])], runWallMs);
    }
    this.workflowRunToCallId.delete(evt.runId);
    this.workflowMemberIds.delete(evt.runId);
    this.workflowRunStartedAt.delete(evt.runId);
    // 卡内容已在 emitWorkflow 里深拷贝落库，台账无需留存 —— 长会话不积累整棵运行树。
    // **注意不摘 `workflowCallIds`**：守卫须活到紧随的 `tool/result` 被吞掉为止
    //（结果帧在 run-end 之后才到），摘除在 toolResult 分支完成。
    this.workflowViews.delete(callId);
  }

  /** 把聚合视图作为一帧 tool.upsert 发出去（标题/状态/内容与 Claude 引擎同形）。 */
  private emitWorkflow(callId: string): void {
    const view = this.workflowViews.get(callId);
    if (!view) return;
    this.emitWorkflowView(callId, view);
  }

  /** 同上，但视图由调用方给定（终态补读时原视图已随台账释放，手里只有快照）。 */
  private emitWorkflowView(callId: string, view: WorkflowRunView): void {
    const card = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: callId,
        title: view.name,
        toolKind: 'workflow',
        toolName: 'workflow',
        status: view.status,
        content: buildToolContent({ workflow: workflowViewClone(view) }),
      },
      { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
    );
    if (card) this.emit(card);
  }

  /**
   * 终态补读**成员自耗 tokens**：逐个成员读一次 `session/projections(childId)`。
   *
   * **为什么必须补读**：dsh 的 workflow 四条 `tool-workflow/*` 帧只带运行树骨架
   * （runId / seq / label / phase / childId / outcome / stopReason），**没有**任何
   * 用量字段；成员的 token 消耗只存在于各自子会话的 `tokenUsage` 投影里（引擎按
   * 子会话折叠，本程序已在子代理卡上走同一条读取，见 `hydrateSubagent`）。父流
   * 不开成员子流（workflow 成员的 catalog 无 label，不认领派发卡），故这是唯一来源。
   *
   * **口径**：只填引擎自己的折叠值，**不估算**；四桶全零的成员不产读数（同
   * `parseSubagentDetail` 的纪律：宁可空着，不填 0 冒充「测到了」）。
   * 调用次数与工具次数同样取引擎折叠值（`sessionStats.steps` / `toolCalls`）——
   * 此前按「1 次/成员」估算，是「API 调用 105 次」那类失真的根因。
   *
   * **成本**：每成员一次本地 HTTP RPC（实测毫秒级），批 8 并发、fire-and-forget，
   * 失败整体静默（卡维持「引擎未回报」的如实形态，绝不为补用量让收卡出错）。
   * **每 run 至多一轮，靠调用点的可达性保证**（不是靠自带闸门）：本方法只有
   * `onWorkflowRunEnd` 一个调用点，而同一 runId 的重复帧要重入该分支，必须**同时**
   * 越过三道按 run 收尾的清理（`workflowRunToCallId` 摘除 → `!callId` 早退；
   * `workflowMemberIds` 摘除 → `memberIds` 空数组早退；`workflowViews` 释放 →
   * `view` 缺失跳过整块）。实测三道全摘后重复帧确实会再补读一轮（用例转红），
   * 故曾加过的 `workflowUsageEnriched` 状态位是**冗余死重**，已删除。
   *
   * **运行中可见**：`onWorkflowAgentEnd` 对每个结束的成员先补读一次（`agent-end`
   * 时该子会话的用量已是终值），不必等整轮 run-end；两次补读按 childId 累计差
   * 互不重叠（见 `bookChildUsage`）。
   */
  private enrichWorkflowUsage(callId: string, snapshot: WorkflowRunView, memberIds: string[], runWallMs?: number): void {
    const conn = this.host.conn();
    // `agent-end` 已补读成功的成员不再读第二次（成员结束即终值；读失败的不入表，
    // 这里照常兜底重试）。墙钟与卡片读数仍按全量 memberIds 汇总。
    const pending = memberIds.filter((id) => !this.workflowUsageSettled.has(id));
    /** run 收尾的**非 RPC 部分**：墙钟入池 + 卡片定格。成员全部在 agent-end 结算过时
     *  也必须执行 —— 否则这一轮的「LLM 耗时」与卡面读数会整段丢失。 */
    const settleRun = (): void => {
      // run 墙钟随成员 token 同批进携带池（时长只向有量的批次归属；拿不到真值
      // —— 起点缺失/钟差非正 —— 则不加，只向少计容错）。
      if (runWallMs !== undefined && runWallMs > 0) this.backgroundDurationMs += runWallMs;
      // 卡片读数取**累计快照**（`agent-end` 已补读过的成员也在内），不是本轮增量 ——
      // 否则终态卡会只剩最后一拍的新增，看起来像「用量被抹掉」。
      let total = 0;
      const perMember = new Map<string, number>();
      for (const childId of memberIds) {
        const tokens = this.childTotalTokens(childId);
        if (tokens <= 0) continue;
        total += tokens;
        perMember.set(childId, tokens);
      }
      if (total <= 0) return;
      // 写的是**移交来的终态视图**（与 `workflowTerminalErrors` 里的同一对象）：
      // 补读期间台账已释放，错误正文与耗时也写在这份对象上 —— 原地并入才不互相顶掉。
      workflowViewAddUsage(snapshot, { totalTokens: total, memberTokens: perMember });
      this.emitWorkflowView(callId, snapshot);
    };
    if (!conn || pending.length === 0) {
      settleRun();
      return;
    }
    void (async () => {
      const BATCH = 8;
      for (let i = 0; i < pending.length; i += BATCH) {
        const results = await Promise.all(
          pending.slice(i, i + BATCH).map(async (childId) => {
            const call = await dshRpc(
              conn,
              SESSION_PROJECTIONS_ENDPOINT,
              sessionProjectionsArgs(childId),
              DSH_CONTROL_TIMEOUT_MS,
            ).catch(() => undefined);
            if (!call?.ok) return { childId, detail: null };
            return { childId, detail: parseSubagentDetail(call.value) };
          }),
        );
        for (const r of results) {
          // 入账（契约 213/426）：成员自耗引擎不上父流，本次补读是**唯一账源** ——
          // 按 childId 累计差补入（token + 真实调用数 + 工具次数），`agent-end` 已
          // 补读过的成员这里差为 0，绝不双计。
          if (r.detail) this.bookChildUsage(r.childId, r.detail, 'background');
        }
      }
      if (this.disposed) return;
      settleRun();
    })().catch(() => undefined);
  }

  /**
   * `subagent/catalog` 认领先前开出的卡：把 childId 记进台账（结算通知按它回找卡）。
   *
   * 关联判据**只有一条**：`label === description`（宿主把同一个值写进两处，实测逐字节
   * 相等）—— 载荷没有 callId，label 是父流上仅有的线索。
   * **不设「取最早未认领」兜底**：实测 workflow 成员的 catalog 恒无 label（90/90），
   * 且恒早于 `tool-workflow/agent-start`（92/92）；若此时另有普通派发在途，兜底会把
   * 该成员的 childId 绑到那张无关卡上 —— 错流（子会话实时流接上别人的卡）且错结算。
   * 未命中即记账返回、**不摘队列**：带 label 的 catalog 之后仍可精确认领该卡；前台与
   * one-shot 作业的结果帧本就经 `settleSubagentByCallId` 就地收卡，不依赖认领。
   * 代价是：若那张卡**自己的** catalog 也无 label，continuable 派发卡会停在
   * in_progress（实测 continuable 恒带 label，此路不可达）。
   * 认领后补发一帧：`mode: 'unknown'` 的子代理无已知终态通道 → `bgTracking: 'detached'`
   * 如实告知「已派发 · 不再跟踪」（契约 212），其余保持缺省 live。
   */
  private attachSubagentCatalog(childId: string, label: string | undefined, mode: string, name?: string): void {
    const at = label === undefined ? -1 : this.pendingSubagents.findIndex((p) => p.label === label);
    const pending = at >= 0 ? this.pendingSubagents[at] : undefined;
    if (!pending) {
      // 未认领有两种成因，分开记账：队列为空 = 没有在途派发（历史回放 / 别端创建），
      // 队列非空 = 有在途但线索缺失（label 为 undefined 或对不上任何在途派发）。
      const auditKey = this.pendingSubagents.length === 0
        ? 'subagent/catalog:no-pending-call'
        : 'subagent/catalog:unclaimed';
      compatAudit.record('dsh', 'unknown-event', auditKey, { childId, label, mode });
      return;
    }
    this.pendingSubagents.splice(at, 1);
    this.subagents.set(childId, {
      callId: pending.callId,
      label: pending.label,
      name,
      turnId: pending.turnId,
      settled: false,
    });
    // **后台账本的登记点必须是这里（catalog 认领），不能再用派发回执文本里的
    // token**：0.2.2-alpha.3 起 `subagent` / `subagent_fork` / `subagent_oar` 的
    // 回执是 `started subagent <name>`（`agent-1` / `reviewer/checker`），而结算
    // 通知的 `senderSessionId` 与子会话流仍用 childId。按名字登记、按 childId
    // 结算会永久漏结 → `backgroundPending` 恒真（回合完成报喜延迟、赛马 15 分钟
    // 兜底才交卷）。catalog 的 childId 是父流上唯一权威的子代理身份，登记必须
    // 钉在这里；one-shot 的前台结果不是回执，不登记（后台作业走 jobId 另一路）。
    if (mode !== 'one-shot') this.subagentBackground.register(childId, pending.label);
    // 认领帧同时把 v3 名字与 detached 标（若有）落到卡上；条件/内容构造收在叶子件
    // `dshSubagentClaimCard`（arch-budget），`subagent` 走折叠层的字段保活。
    const frame = dshSubagentClaimCard(pending.turnId, pending.callId, name, mode);
    if (frame) this.emit(frame);
    // 认领即开**子会话实时流**：子代理运行中的模型/过程/工具活动全部来自这条流
    // （官方 openChild 同款通道）。开流失败（地址被拒等）以 `streamError` 回落 —
    // 卡面维持现状，结算补明细仍会兜底，绝不因此让派发路径出错。
    // `mode:'external'`（0.2.1-rc 的 catalog v2）是**没有本地子会话**的外部执行：
    // 按子代理地址 follow 必被服务端拒绝（subagent/catalog-diagnostic: unsupported），
    // 白开一条流 + 造 rejected-method 审计噪音。它的终态走完成通知（subagentSettled）。
    if (mode !== 'external') this.startChildStream(childId, pending.callId, mode);
  }

  /**
   * 子代理派发的工具结果。
   *
   * @returns 是否已由子代理路径消费（true = 调用方不再走普通工具卡）。
   *
   * 两种形态：
   *   · `started subagent <name>`（continuable 派发回执，0.2.2-alpha.3 起 token 是
   *     **名字**不是 childId）→ 只落回执文案，卡**保持 in_progress**（真实终态由结算
   *     通知驱动，契约 199「一次派发一张卡」）；后台账本在 `subagent/catalog` 认领点
   *     按权威 childId 登记（见 `attachSubagentCatalog`）；
   *   · 其余（前台 `run_in_background:false`：结果即子代理产物）→ 就地收卡。
   */
  private settleSubagentDispatch(callId: string, text: string, isError: boolean): boolean {
    if (!callId) return false;
    const view = this.entryByCallId(callId)?.view;
    if (!view && !this.pendingSubagents.some((p) => p.callId === callId)) return false;
    const body = text.trim();
    const backgroundJob = SUBAGENT_BACKGROUND_RE.exec(body);
    if (backgroundJob) {
      // one-shot 后台作业：登记共享后台账本，回合收尾时 backgroundPending
      // 才能看见它；终态由 tool-jobs 通知按 jobId 结算。
      this.bg.register(backgroundJob[1]!, { title: view?.label ?? 'background subagent' });
      this.railTasks.subagentStart(backgroundJob[1]!, view?.label ?? 'background subagent');
      const frame = buildToolCard({
        turnId: view?.turnId ?? this.turnId,
        toolCallId: callId,
        content: buildToolContent({ receipt: true, text }),
      });
      if (frame) this.emit(frame);
      return true;
    }
    const continuable = SUBAGENT_CREATED_RE.exec(body);
    if (continuable || SUBAGENT_FOREGROUND_RE.test(body)) {
      // 回执 token 在 0.2.2-alpha.3 起是**子代理名**（`agent-1` / `reviewer/checker`），
      // 不再是 childId —— 正常路径的后台账本登记已移到 `attachSubagentCatalog` 的
      // catalog 认领点（用权威 childId）。这里只保留**旧版回执的兼容兜底**：catalog
      // 缺失（异常/历史帧）且 token 是 UUID 形态时，仍按旧语义登记，否则不登记
      //（名字形态绝不能被当成 childId，否则结算永远对不上）。
      if (continuable && view === undefined && SUBAGENT_LEGACY_ID_RE.test(continuable[1] ?? '')) {
        this.subagentBackground.register(continuable[1], 'background subagent');
      }
      const frame = buildToolCard({
        turnId: view?.turnId ?? this.turnId,
        toolCallId: callId,
        content: buildToolContent({ receipt: true, text }),
      });
      if (frame) this.emit(frame);
      return true;
    }
    // 前台派发：工具调用已返回，产物就是这张卡的结果。
    this.settleSubagentByCallId(callId, isError ? 'failed' : 'completed', text);
    return true;
  }

  /** 子代理终态（结算通知）：收卡 + 落结果正文（`text` 已剥宿主信封）。 */
  private settleSubagent(childId: string, summary: string, text: string): void {
    this.subagentBackground.settle(childId);
    const view = this.subagents.get(childId);
    if (!view) {
      // 未认领的结算（本端接入前的历史子代理 / 他端创建）：如实记账，不造卡。
      compatAudit.record('dsh', 'unknown-event', 'subagent-settled:unknown-child', { childId, summary });
      return;
    }
    const status = subagentSettlementStatus(summary);
    // 无收尾正文时用**引擎自己的结算陈述**兜底（summary 本就完整：含子代理 id 与结局）。
    // 关键作用是**覆盖掉屏幕上那份派发回执** —— 留着它会让「结果摘要」栏显示
    // `started subagent <id>`（真机回放实测到的假结果：把派发 ack 当成了结论）。
    const body = text || summary;
    // 未知结算文案按 failed 收敛（不谎报成功）：卡面定红但正文如实，优于假装完成。
    this.settleSubagentByCallId(view.callId, status === 'completed' ? 'completed' : status === 'canceled' ? 'canceled' : 'failed', body);
  }

  /**
   * 从**子会话**补子代理明细：实际模型 + 逐回合过程 + 自耗用量。
   *
   * **为什么读子会话而不是等父流**：dsh 的哲学是「子代理 = 一个独立新对话，要看就
   * 打开它」—— 父侧 `subagentCatalog` 投影**刻意只给** `{id, createdAt, mode, label}`，
   * 模型（真值在子会话 `subagent/descriptor`、且被 `descriptorIdentity` 显式丢弃）与
   * 过程都不上父流；官方 UI 亦只渲染 label+status + openChild。**上游不会为我们的
   * 卡片改这个哲学**（用户 2026-09-30 裁定：那就主动读）。
   *
   * 代价刻意压到最低：**一次 RPC**（`session/projections(childId)`，实测可行 ——
   * 返回 `modelSelection.lastUsed`、`turnOutline` 与 `tokenUsage`），**不开流**
   * （按会话订阅的 follow 流若每子代理一条，事件数会随子代理数线性膨胀）。故放在
   * **结算后**调一次而非派发时轮询（结算后子会话日志已完整，三样都是终值）。
   * ⚠ 过程格的粒度如实：`turnOutline` 是**逐回合预览**（引擎 `preview()` 口径：空白
   * 折叠、response 至多 ~120 字符、截断带「…」），非增量流 —— 原样呈现，绝不回填。
   *
   * 失败整体静默：卡片维持「引擎未回报」的如实形态，绝不为一次补明细让收卡出错。
   */
  /** 把子会话的自耗用量按**累计差**入账（来源：`tokenUsage` 四桶 + `sessionStats`
   *  的 steps/toolCalls；普通子代理与 workflow 成员共用）。
   *
   *  归属：`lane='turn-or-background'`（普通子代理）—— 父回合仍在跑且就是该子代理
   *  派发的那一回合 → 并入该回合账（与主线程同一条 `turn.ended`）；否则进携带池。
   *  `lane='background'`（workflow 成员）—— 恒进携带池，由 SessionManager 冲进兜底
   *  台账（契约 383 的既有通道；成员的 token 从不上父流）。
   *
   *  幂等由**累计差**保证：同一快照重放增量为 0；continuable 二次结算只补新增量；
   *  同一 childId 的「agent-end 补读」与「run-end 补读」也因此互不重叠。
   *
   *  `calls` / `toolCalls` 是**真实逐调用信号**（`sessionStats.steps` / `toolCalls`）：
   *  此前 workflow 成员按 1 次/成员估算、普通子代理干脆记 0 次，会话累计面板的
   *  「API 调用」与「工具调用」两格整块失真。投影缺该字段（旧引擎）时才退回
   *  「1 次/成员」估算并标 `callsEstimated`（只向少计方向容错）。
   */
  private bookChildUsage(
    childId: string,
    detail: DshSubagentDetail,
    lane: 'turn-or-background' | 'background',
  ): void {
    const usage = detail.usage;
    const cur = {
      input: usage?.input ?? 0,
      cacheRead: usage?.cacheRead ?? 0,
      cacheWrite: usage?.cacheWrite ?? 0,
      output: usage?.output ?? 0,
      calls: detail.calls ?? 0,
      toolCalls: detail.toolCalls ?? 0,
    };
    const prev = this.childUsageTotals.get(childId);
    // 会话级投影是累计值：每次只入账相对上次的增量。重复结算同一快照差为 0；
    // continuable 子代理第二轮继续跑时，新增量照常补入。
    // 理论上累计量单调；若上游重置导致回退，按“整份重新计”处理（与
    // diffCumulative 同向容错），避免把回退后的合法新账夹成 0。
    const curTotal = cur.input + cur.cacheRead + cur.cacheWrite + cur.output;
    const prevTotal = prev ? prev.input + prev.cacheRead + prev.cacheWrite + prev.output : 0;
    const reset = prev ? curTotal < prevTotal && cur.input < prev.input && cur.output < prev.output : false;
    const delta = reset || !prev
      ? cur
      : {
          input: Math.max(0, cur.input - prev.input),
          cacheRead: Math.max(0, cur.cacheRead - prev.cacheRead),
          cacheWrite: Math.max(0, cur.cacheWrite - prev.cacheWrite),
          output: Math.max(0, cur.output - prev.output),
          calls: Math.max(0, cur.calls - prev.calls),
          toolCalls: Math.max(0, cur.toolCalls - prev.toolCalls),
        };
    this.childUsageTotals.set(childId, cur);
    // 估算兜底：投影缺 `steps`（旧引擎）时，每个成员只补 1 次（首次入账那拍），
    // 有真值后按真值差补；`toolCalls` 无兜底（无真值就是无真值，不编造）。
    const estimatedCalls = detail.calls === undefined && !prev ? 1 : 0;
    const calls = delta.calls + estimatedCalls;
    if (delta.input + delta.cacheRead + delta.cacheWrite + delta.output <= 0 && calls <= 0 && delta.toolCalls <= 0) return;
    const opts = {
      ...(calls > 0 ? { calls } : {}),
      ...(estimatedCalls > 0 ? { callsEstimated: true } : {}),
      ...(delta.toolCalls > 0 ? { toolCalls: delta.toolCalls } : {}),
      ...(detail.model !== undefined ? { model: detail.model } : {}),
    };
    if (lane === 'background') {
      this.backgroundUsage.addRaw(delta, opts);
      return;
    }
    const view = this.subagents.get(childId);
    if (this.turnDone && view && view.turnId === this.turnId) {
      this.turnUsage.addRaw(delta, opts);
      return;
    }
    this.backgroundUsage.addRaw(delta, opts);
  }

  /** 子会话**已入账**的累计 token（四桶求和）—— 卡面读数与 run 收尾共用。 */
  private childTotalTokens(childId: string): number {
    const t = this.childUsageTotals.get(childId);
    if (!t) return 0;
    return t.input + t.cacheRead + t.cacheWrite + t.output;
  }

  private async hydrateSubagent(childId: string, callId: string, opts?: { skipProgress?: boolean; usageOnly?: boolean }): Promise<void> {
    const conn = this.host.conn();
    if (!conn) return;
    const call = await dshRpc(
      conn,
      SESSION_PROJECTIONS_ENDPOINT,
      sessionProjectionsArgs(childId),
      DSH_CONTROL_TIMEOUT_MS,
    ).catch(() => undefined);
    if (!call?.ok || this.disposed) return;
    const detail = parseSubagentDetail(call.value);
    if (!detail) return;
    this.bookChildUsage(childId, detail, 'turn-or-background');
    // 续跑后的重复结算只需补用量，不再重发卡面进度/预览（旧快照可能比实时流旧）。
    if (opts?.usageOnly) return;
    const transcript = detail.turns?.map((t, i) => ({
      seq: t.turn,
      kind: 'text' as const,
      // 逐回合的**产出**即该回合的 response；prompt 是它的输入（任务书已在卡面）。
      // 第 2 回合起前置空行：渲染层对**相邻同类条目按 delta 语义直接拼接**
      // （`buildTranscriptMessages`：「引擎按 delta 下发，逐条建卡会碎成一地」），
      // 逐回合的整段产出不隔开就会粘成一段、回合边界消失。空行（markdown 下即
      // 分段）只影响呈现，不改写引擎文本。
      text: i === 0 ? t.response : `\n\n${t.response}`,
      ts: 0,
    }));
    const frame = buildToolCard({
      turnId: this.subagents.get(childId)?.turnId ?? this.turnId,
      toolCallId: callId,
      content: buildToolContent({
        // 模型 = 引擎**实际路由**（`modelSource:'engine'` 权威，卡面不带「≈ 推断」前缀）；
        // 用量 = 子会话自耗（引擎自己的 `tokenUsage` 折叠，非本端估算）—— 与模型同源一次读取。
        ...(detail.model !== undefined || detail.totalTokens !== undefined
          ? {
              subagent: {
                ...(detail.model ? { model: detail.model, modelSource: 'engine' as const } : {}),
                ...(detail.totalTokens !== undefined ? { stats: { totalTokens: detail.totalTokens } } : {}),
              },
            }
          : {}),
        // 过程/进度：**实时流已落过条目的卡不再下发**（`skipProgress`）—— 流式条目与
        // turnOutline 的 seq 体系不同，混发会互踩；且流式全文比预览保真更高，结算时
        // 反向用预览覆盖是降级。只有从未流过（订阅失败/认领太晚）的卡才回退这份预览。
        ...(!opts?.skipProgress && transcript?.length
          ? {
              progress: {
                // 进度行 = 最后一回合产出的首行（收卡后的「最新进度」语义，如实取自子会话）。
                // 取**原始** response（不经上面的空行分段装饰），否则末回合的行首会变成空串。
                line: (detail.turns?.at(-1)?.response ?? '').split(/\r?\n/)[0] ?? '',
                transcript,
              },
            }
          : {}),
      }),
    });
    if (frame) this.emit(frame);
  }

  // ---------------------------------------------------- subagent live stream

  /**
   * 开一个子代理的**子会话实时流**（内部方法组的总入口，认领时调用一次）。
   *
   * 通道 = `session/follow` 的 subagent 地址（`host.subscribeSubagent` → 官方
   * openChild 同款）：打开快照携子会话投影，随后实时续传 durable 事件与 assistant
   * 增量帧。过程条目组装**全部走共享件 `SubagentStream`**（节流/环形窗口/结构事件
   * 时序的唯一实现 —— 本仓红线「能用共享件的不许手写第二遍」）。
   *
   * 与结算补明细（`hydrateSubagent`）的关系：本流负责**运行中**（模型早出、过程实时），
   * 结算补明细兜底**终态**（权威 lastUsed 模型 / 用量 / 流未覆盖时的预览转录）。
   */
  private startChildStream(childId: string, callId: string, mode: string): void {
    if (this.disposed || this.childStreams.has(childId)) return;
    // 先建空壳再回填（stream 的 emit 闭包要读 state；构造期不会回调 emit）。
    const state: DshChildStreamState = {
      callId,
      stream: undefined as unknown as SubagentStream,
      unsub: () => {},
      lastSeq: -1,
      deltaSeen: false,
      thinkDeltaSeen: false,
      attemptId: undefined,
      attemptText: '',
      attemptThinking: '',
      sawEntries: false,
      closed: false,
    };
    state.stream = new SubagentStream({
      emit: (frame) => this.emitChildFrame(childId, state, frame),
    });
    state.unsub = this.host.subscribeSubagent(
      this.sessionID,
      childId,
      normalizeSubagentMode(mode),
      (evt) => this.onChildEvent(childId, evt),
    );
    this.childStreams.set(childId, state);
  }

  /** 收一个子代理流：退订 → **先冲刷尾条**再停表（绝不丢最后一截）→ 置关闸。 */
  private stopChildStream(childId: string): void {
    const state = this.childStreams.get(childId);
    if (!state) return;
    this.childStreams.delete(childId);
    state.unsub();
    // 顺序敏感：`close()` 会 emit 尾条 —— 必须在 `closed` 置位**之前**跑，否则被自己的闸吞掉。
    state.stream.close();
    state.closed = true;
  }

  /** 子流一帧进度 → 父卡 `content.progress` upsert（唯一出口，含 sawEntries 记账）。 */
  private emitChildFrame(childId: string, state: DshChildStreamState, frame: SubagentProgressFrame): void {
    if (state.closed || this.disposed) return;
    if (frame.transcript?.length) state.sawEntries = true;
    const card = buildToolCard({
      turnId: this.subagents.get(childId)?.turnId ?? this.turnId,
      toolCallId: state.callId,
      content: buildToolContent({ progress: frame }),
    });
    if (card) this.emit(card);
  }

  /**
   * 子会话流事件 → 卡面。**刻意不复用 `onEvent`**：那条路径服务父会话
   * （turnId/回合态/父卡面），子流是另一套归属。
   *
   * 卡面只消费快照、正文/思考与工具活动；turn 边界额外维护后台计数。
   * 其余（usage、user/message…）对子代理卡无消费面，静默。
   */
  private onChildEvent(childId: string, evt: DshNormalizedEvent): void {
    const state = this.childStreams.get(childId);
    if (!state || state.closed || this.disposed) return;
    const seq = 'seq' in evt ? evt.seq : undefined;
    if (seq !== undefined) {
      if (seq <= state.lastSeq) return;
      state.lastSeq = seq;
    }
    this.subagentBackground.onTurnBoundary(childId, evt.kind);
    switch (evt.kind) {
      case 'followSnapshot': {
        // 路由模型早出：投影面是 {next ?? lastUsed} 的**生效路由**（与父卡模型徽标
        // 同一口径）；结算补明细会以权威 lastUsed 覆盖精化（两者不同的场景 = 子代理
        // 运行中被改路由，罕见但都能自洽）。缺省/解析失败静默 —— 不阻断订阅。
        if (evt.modelSelection) this.emitChildModel(childId, state, evt.modelSelection);
        // 断线重连补档：durable 记录仅已有 seq 台账（重开）时回放；**首订不回放**
        // （卡起于空白，尾部窗口逐条重放会与实时流错位，历史由结算兜底）。
        // **基线例外**：`assistantBaseline`（活跃 attempt 的累积全文）首订也采纳 ——
        // 认领晚于子代理开跑（适配器重启等）时，在途正文从缺口处续上，而非等结算。
        if (state.lastSeq >= 0) {
          for (const e of evt.events) this.onChildEvent(childId, e);
        } else {
          for (const e of evt.events) {
            if (e.kind === 'assistantBaseline') this.onChildEvent(childId, e);
          }
        }
        if (evt.cursor > state.lastSeq) state.lastSeq = evt.cursor;
        return;
      }
      case 'textDelta': {
        if (evt.attemptId && evt.attemptId !== state.attemptId) {
          state.attemptId = evt.attemptId;
          state.attemptText = '';
          state.attemptThinking = '';
        }
        state.deltaSeen = true;
        state.attemptText += evt.text;
        state.stream.pushText(evt.text);
        return;
      }
      case 'thinkingDelta': {
        if (evt.attemptId && evt.attemptId !== state.attemptId) {
          state.attemptId = evt.attemptId;
          state.attemptText = '';
          state.attemptThinking = '';
        }
        state.thinkDeltaSeen = true;
        state.attemptThinking += evt.text;
        state.stream.pushThink(evt.text);
        return;
      }
      case 'assistantBaseline': {
        // 重连基线（打开快照携活跃 attempt 的累积全文）：与父流 `liveAttempt` 同策 ——
        // **只补本端确未入流的缺口**（前后缀一致才补尾段），绝不重发已显内容；无活跃
        // attempt（attemptId 缺省）= 该段已收敛，清账交结算兜底。
        if (!evt.attemptId) {
          state.attemptId = undefined;
          state.attemptText = '';
          state.attemptThinking = '';
          return;
        }
        if (state.attemptId !== evt.attemptId) {
          state.attemptId = evt.attemptId;
          state.attemptText = '';
          state.attemptThinking = '';
        }
        const text = evt.text ?? '';
        if (text.startsWith(state.attemptText) && text.length > state.attemptText.length) {
          state.stream.pushText(text.slice(state.attemptText.length));
          state.attemptText = text;
        }
        const think = evt.thinking ?? '';
        if (think.startsWith(state.attemptThinking) && think.length > state.attemptThinking.length) {
          state.stream.pushThink(think.slice(state.attemptThinking.length));
          state.attemptThinking = think;
        }
        return;
      }
      case 'assistantSettled': {
        // 双通道防双显：本段已有增量流 → 结算文本同源不再补一遍（重复会双显）；
        // 无增量（非流式 provider / 增量帧缺失）→ 用结算文本兜底补上，绝不漏内容。
        if (!state.deltaSeen && evt.text) state.stream.pushText(evt.text);
        if (!state.thinkDeltaSeen && evt.thinking) state.stream.pushThink(evt.thinking);
        state.deltaSeen = false;
        state.thinkDeltaSeen = false;
        // 结算 = 该 attempt 收笔：清增量台账（重连基线不再对它补缺口）。
        state.attemptId = undefined;
        state.attemptText = '';
        state.attemptThinking = '';
        return;
      }
      case 'toolCall':
        // 工具活动打断正文段：先清行源（否则下段正文会从上一段尾部推出陈旧进度行）。
        // 同时收笔本段台账（m2）：工具调用是**结构边界** —— 其后是新的 step/attempt，
        // 若旧段的结算帧丢失而 deltaSeen 残留 true，新段「无增量走结算兜底」会被吞。
        state.deltaSeen = false;
        state.thinkDeltaSeen = false;
        state.attemptId = undefined;
        state.attemptText = '';
        state.attemptThinking = '';
        state.stream.clearLineSource();
        state.stream.pushToolCall({ toolCallId: evt.callId, toolName: evt.name, input: evt.argumentsText });
        return;
      case 'toolResult':
        // 幂等：同 toolCallId 的结果就地回填（重复结果帧不重复落条目）。
        if (!state.stream.patchTool(evt.callId, { ok: !evt.isError, output: evt.text })) {
          state.stream.pushToolResult({ toolCallId: evt.callId, output: evt.text, ok: !evt.isError });
        }
        return;
      case 'streamError': {
        // 仅收**本子流**的错误（广播型 $events 错误无 sessionId，不属于本流，忽略）。
        if (evt.sessionId !== childId) return;
        // 服务端拒了这条地址（非本 parent 的子会话/会话不在）：收掉流，**如实不产** ——
        // 先落关闭闸再收，让 `close()` 的尾条冲刷被 emit 闸拦下（被拒的流不配再补帧）。
        compatAudit.record('dsh', 'rejected-method', 'session/follow(subagent)', evt.message);
        state.closed = true;
        this.stopChildStream(childId);
        return;
      }
      case 'eventsReset':
        // 断线重连中：宿主重开后以快照续传（lastSeq 台账接上），此处无需动作。
        return;
      default:
        return;
    }
  }

  /** 路由模型早出（子流快照投影 → 卡面模型徽标；engine 权威口径与结算一致）。 */
  private emitChildModel(childId: string, state: DshChildStreamState, sel: DshModelSelection): void {
    if (!sel.provider || !sel.model) return;
    const card = buildToolCard({
      turnId: this.subagents.get(childId)?.turnId ?? this.turnId,
      toolCallId: state.callId,
      content: buildToolContent({ subagent: { model: `${sel.provider}/${sel.model}`, modelSource: 'engine' } }),
    });
    if (card) this.emit(card);
  }

  /**
   * 后台**作业**结算通知（`tool-jobs`）：one-shot 子代理以作业形态派发时，
   * 这是它唯一的终态信号。按 summary 的 `subagent <label>` 段回找卡片。
   */
  private settleJobNotice(summary: string, text?: string): void {
    const status = jobSettlementStatus(summary);
    if (!status || status === 'running') return;
    this.subagentBackground.settleJobNotice(text);
    const view = [...this.subagents.values()].find((v) => !v.settled && summary.includes(v.label));
    if (!view) return;
    this.settleSubagentByCallId(
      view.callId,
      status === 'completed' ? 'completed' : status === 'canceled' ? 'canceled' : 'failed',
      '',
    );
  }

  /**
   * 收一张子代理卡：终态 + 结果正文，并**显式翻回** `background`/`receipt`
   * （浅合并语义：只发 text 会让卡永远挂着「派发回执」徽标，见契约 199）。
   * 幂等：已收的卡不再重复收（迟到帧不得把终态翻回去）。
   */
  private settleSubagentByCallId(callId: string, status: 'completed' | 'failed' | 'canceled', text: string): void {
    const childId = this.entryByCallId(callId)?.childId;
    const view = this.entryByCallId(callId)?.view;
    if (view?.settled) {
      // continuable 子代理可能二次结算：卡已收，但子会话 tokenUsage 是累计值，
      // 必须再读一次按累计差补账。重复的同一结算帧差为 0，不会双计。
      if (childId) {
        void this.hydrateSubagent(childId, callId, { skipProgress: true, usageOnly: true }).catch(() => undefined);
      }
      return;
    }
    if (view) view.settled = true;
    else {
      // 尚未被 catalog 认领的派发（前台派发常见）：从待认领队列摘掉。
      // `at >= 0` 是**下标语义守卫**而非可达分支：三个调用点都先证明过该 callId 在队
      // （`settleSubagentDispatch` 的成员守卫 / 另两处都持 view）。但 `findIndex` 的类型
      // 是 `number`，`splice(-1, 1)` 会静默删掉队列里**最后一条无关**派发 —— 那条派发
      // 随后收到 catalog 时便无处认领（卡永远转圈）。这里挡的是这个 JS 语义陷阱。
      const at = this.pendingSubagents.findIndex((p) => p.callId === callId);
      if (at < 0) return;
      this.pendingSubagents.splice(at, 1);
    }
    const frame = buildToolCard({
      turnId: view?.turnId ?? this.turnId,
      toolCallId: callId,
      status,
      content: buildToolContent({
        background: false,
        receipt: false,
        ...(text ? { text } : {}),
      }),
    });
    if (frame) this.emit(frame);
    // 收卡即收尾 + 补明细（模型/过程/用量）：**唯一漏斗在此** —— 三个收卡调用点
    // （结算通知 / 前台就地 / 作业通知）都经本方法。三个结构性保证：
    //   · 幂等闸之上：`view?.settled` 早退在其前 → 重复结算**不会**重复收尾/发 RPC；
    //   · **实时流先收**（退订 + 冲刷尾条）：过了这次收卡不会再有任何子流帧；
    //   · 补明细仅在 catalog 已认领（映射键=childId）时读；流已落过程条目的卡跳过
    //     transcript/line（seq 体系不同会互踩，且流式全文比预览保真更高）。
    // `.catch` 是**必须的**（fire-and-forget 的纪律）：补明细全程 best-effort，
    // 任何同步抛（如宿主桩无 conn）或异步失败都不得变成 unhandled rejection ——
    // 那会污染主进程日志，并让测试「用例全绿但退出码非 0」冲垮构建门禁。
    if (childId) {
      // 先取 state 引用（stop 会从台账摘除）；`sawEntries` 在 **stop 之后**读 ——
      // close() 的尾条冲刷若把「还挂在节流窗口里的正文」落卡，那也算流过条目，
      // 决定 skipProgress 时必须算进去（否则 hydrate 的 turnOutline 预览会与流式
      // 条目按 seq 互踩）。当前共享件语义下该分支不可达（首推即刻落帧），此处为
      // 去依赖的顺序加固。
      const state = this.childStreams.get(childId);
      this.stopChildStream(childId);
      const streamed = state?.sawEntries === true;
      void this.hydrateSubagent(childId, callId, { skipProgress: streamed }).catch(() => undefined);
    }
  }

  /** 按派发卡 id 找已认领台账项（`childId` = 映射键；未认领的派发返回 undefined）。 */
  private entryByCallId(callId: string): { childId: string; view: DshSubagentView } | undefined {
    for (const [childId, view] of this.subagents) if (view.callId === callId) return { childId, view };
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
    this.questionFlows.set(flow.uiId, flow);
    this.surfaceQuestionStep(flow, 0);
  }

  /** 逐问出提问卡（多问时标题带 (n/N) 进度）。 */
  private surfaceQuestionStep(flow: DshQuestionFlow, idx: number): void {
    const q = flow.questions[idx]!;
    const requestId = `${flow.uiId}#${idx}`;
    this.questionSteps.set(requestId, { flow, idx });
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
    this.questions.open(requestId, {
      ...(q.header === undefined ? {} : { header: q.header }),
      ...(q.multiSelect === true ? { multi: true } : {}),
      options,
      flowId: flow.uiId,
      turnId: this.turnId,
    });
    this.emit({
      type: 'permission.request',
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
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
    this.turnWatchdog.pause();
  }

  /** 单问作答记账；跳过/取消 = 整批 cancel（不造假答案）；收齐整批应答。 */
  private answerQuestionStep(step: { flow: DshQuestionFlow; idx: number }, optionId?: string | string[], note?: string): void {
    const { flow, idx } = step;
    const requestId = `${flow.uiId}#${idx}`;
    const noteText = note?.trim();
    // 回上一题：收掉当前卡（不带 optionId → 前端按取消收卡），**同一 uiId** 重出
    // 前一题的卡；引擎侧不感知，flow 保持挂起等改答。首题收到回切按取消兜底。
    //
    // dsh 当前**不 emit canBack**（`surfaceQuestionStep` 不设该字段），故在售 UI
    // 渲染不出「上一题」按钮、本分支不可达；但 `rpcHandler` 对 `__back__` 是显式
    // 放行的（不走 optionId 白名单），手工构造 RPC 能把它送进来 —— 缺此分支会被
    // 当成字面答案记进 `selected: ['__back__']` 提交给引擎。四家引擎（claude/
    // codex/omp/kimi）同款兜底，此处对齐。
    if (!noteText && optionId === ASK_BACK_OPTION_ID) {
      if (idx > 0) {
        this.questionSteps.delete(requestId);
        this.questions.settle(requestId, 'cancelled');
        this.emit({ type: 'permission.resolved', requestId });
        this.surfaceQuestionStep(flow, idx - 1);
        return;
      }
      optionId = undefined; // 首题回切 → 落下方取消支
    }
    this.questionSteps.delete(requestId);
    if (!noteText && (!optionId || optionId === 'skip')) {
      // 取消整批（含未出卡步骤）：rejected 支应答。
      for (const [id, s] of [...this.questionSteps]) {
        if (s.flow !== flow) continue;
        this.questionSteps.delete(id);
        this.questions.settle(id, 'cancelled');
      }
      this.questionFlows.delete(flow.uiId);
      void this.host.respondEvent(flow.eventId, questionCancelOutcome()).catch(() => undefined);
      this.emit({ type: 'permission.resolved', requestId, optionId });
      if (this.turnDone) this.emit({ type: 'session.status', status: 'running' });
      return;
    }
    const selected = noteText ? [] : Array.isArray(optionId) ? optionId : [String(optionId)];
    this.questions.answer(requestId, {
      selected,
      ...(noteText ? { custom: noteText } : {}),
    });
    this.questions.settle(requestId, 'answered');
    this.emit({ type: 'permission.resolved', requestId, optionId, note: noteText });
    if (idx + 1 < flow.questions.length) {
      this.surfaceQuestionStep(flow, idx + 1);
      return;
    }
    this.questionFlows.delete(flow.uiId);
    // 整批回包从 registry 账推导（唯一答案源；跳过/取消已在上面的分支结清）。
    const answers = flow.questions
      .map((q, i) => {
        const state = this.questions.get(`${flow.uiId}#${i}`);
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
    if (this.turnDone) this.emit({ type: 'session.status', status: 'running' });
  }

  // --------------------------------------------------------- turn plumbing

  /** 共享回合生命周期：RPC 响应只作准入/错误通道 — resolve 以 follow 流的
   *  turn/end 为准（防时序卡死队列，opencode 同构）。 */
  private async runTurn(content: Array<Record<string, unknown>>): Promise<void> {
    if (this.spontaneous) this.finishTurn('background', 'task');
    const turnId = ++this.turnId;
    // 新回合的引擎轮次号要等 turn/start 回填；旧值必须清掉，否则迟到重试帧可能
    // 撞上上一回合的号而被误认成「本回合」。
    this.engineTurn = undefined;
    this.retryAnnounced.clear();
    this.turnHadError = false;
    this.cancelRequested = false;
    this.terminalToolCalls.clear();
    // 新回合起点清主工具卡状态机（同 claude/kimi/codex）：上一回合的后台卡若在本回合
    // 迟到终态，`settle` 前的未开卡判据会走 `openAndSettle` 单帧兜底（不丢卡）；
    // 这里清空只防跨回合 toolCallId 空间与状态无界增长。
    this.toolCards.clear();
    this.turnUsage.reset();
    this.lastCallTotal = 0;
    this.turnStartedAt = Date.now();
    // 回合起点清实时台账：attemptId 由服务端按会话计数（重启后重号），
    // 跨回合沿用旧账只会在前缀比对上误判。
    this.liveAttempt = undefined;
    this.liveUsageSeen = false;
    this.emit({ type: 'turn.started', turnId });
    this.emit({ type: 'session.status', status: 'running' });

    try {
      const done = new Promise<void>((resolve) => {
        this.turnDone = resolve;
      });
      this.turnWatchdog.arm();
      const conn = this.host.conn();
      if (!conn) {
        this.turnHadError = true;
        this.emit({ type: 'error', turnId, source: 'engine', message: L('发送失败: dsh server 未就绪', 'Send failed: dsh server not ready') });
        this.finishTurn('error');
        await done;
        return;
      }
      void dshRpc(conn, 'session/prompt', sessionPromptArgs(randomUUID(), this.sessionID, 'queue', content), DSH_CONTROL_TIMEOUT_MS)
        .then((call) => {
          if (call.ok) return;
          // 准入失败（agent-busy/session-not-found/attachment-error 等）：
          // 没有回合会起跑 —— 立即报错收尾（不等看门狗）。
          const message = 'transport' in call ? call.transport : call.error.message;
          this.turnHadError = true;
          this.emit({ type: 'error', turnId, source: 'engine', message: L(`发送失败: ${message}`, `Send failed: ${message}`) });
          this.finishTurn('error');
        })
        .catch((err) => {
          this.turnHadError = true;
          this.emit({ type: 'error', turnId, source: 'client', message: `${L('发送失败', 'Send failed')}: ${errMsg(err)}` });
          this.finishTurn('error');
        });
      await done;
    } finally {
      this.turnWatchdog.disarm();
      this.turnDone = undefined;
      // 回合收尾 = 在途 steer 的确认/撤回窗口结束：唤醒等待者并清账。
      // 取消收尾已在 finishTurn 发 steer.cancelled；其余收尾不猜消费结果。
      for (const pending of this.pendingSteer.values()) {
        pending.wakeReason = 'unknown';
        pending.wake?.();
      }
      this.pendingSteer.clear();
      if (!this.disposed) this.emit({ type: 'session.status', status: 'idle' });
    }
  }

  /** 看门狗火灾 = 连续 min 分钟无本会话 follow 事件。尽力 session/cancel 唤回
   * （不设 cancelRequested —— 看门狗中止 ≠ 用户停止，赛马可自动重试）。 */
  private onTurnWatchdogFire(min: number): void {
    if (!this.turnDone) return;
    log.warn('dsh', 'turn watchdog fired — no follow activity', { idleMin: min, turnId: this.turnId, sessionId: this.sessionID });
    this.emit({
      type: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L(`dsh 回合无响应（${min} 分钟无活动），已发送中断信号`, `dsh turn unresponsive (no activity for ${min} min) — interrupt sent`),
      // 看门狗中止 ≠ 用户主动停止（文案含「中断」会命中 NEVER_RETRY）：显式声明瞬时。
      code: 'watchdog-idle-timeout',
      transient: true,
    });
    const conn = this.host.conn();
    if (!conn) return;
    void dshRpc(conn, 'session/cancel', sessionCancelArgs(this.sessionID), DSH_CONTROL_TIMEOUT_MS).catch(() => undefined);
  }

  /** 宽限期满仍不收尾 → 重启共享 server（onExit 广播自动收尾本回合）。 */
  private onTurnWatchdogKill(): void {
    if (!this.turnDone) return;
    log.warn('dsh', 'cancel failed to recover the turn — restarting shared dsh server', { sessionId: this.sessionID });
    this.emit({
      type: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L('dsh 中断无效，已强制结束引擎进程（下次发消息自动恢复会话）', 'dsh interrupt ineffective — engine killed (session auto-resumes on next message)'),
      code: 'watchdog-kill-escalated',
      transient: true,
    });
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
    if (!this.turnDone) return;
    // 用**引擎**轮次号判归属（本地 turnId 与引擎轮次在恢复会话后不同步）；号未回填
    // 时只按「回合在跑」放行 —— 宁可多报一条，也不让重试再次静默。
    if (this.engineTurn !== undefined && evt.turn !== this.engineTurn) return;
    // 同一重试链只报一次（按 retryId，不按 retry===1：重连可能错过链首帧，
    // 迟到看到的第 2 次尝试同样是用户第一次可见的失败信号）。
    if (this.retryAnnounced.has(evt.retryId)) return;
    this.retryAnnounced.add(evt.retryId);
    const reason = (evt.failureMessage ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const budget = evt.maxRetries === undefined ? `${evt.retry}` : `${evt.retry}/${evt.maxRetries}`;
    this.emit({
      type: 'system.notice',
      turnId: this.turnId,
      text: reason
        ? L(
            `上游请求失败（${reason}），正在自动重试（第 ${budget} 次）…`,
            `Upstream request failed (${reason}); retrying automatically (${budget})…`,
          )
        : L(
            `上游请求失败，正在自动重试（第 ${budget} 次）…`,
            `Upstream request failed; retrying automatically (${budget})…`,
          ),
    });
  }

  /** 引擎自发回合（无 prompt 在途的 turn/start）：合成回合包络。 */
  private openSpontaneousTurn(): void {
    if (this.turnDone || this.disposed) return;
    this.turnHadError = false;
    this.cancelRequested = false;
    this.terminalToolCalls.clear();
    this.turnUsage.reset();
    this.lastCallTotal = 0;
    this.turnStartedAt = Date.now();
    this.liveAttempt = undefined;
    this.liveUsageSeen = false;
    this.spontaneous = true;
    const turnId = ++this.turnId;
    this.engineTurn = undefined;
    this.retryAnnounced.clear();
    this.emit({ type: 'turn.started', turnId });
    this.emit({ type: 'session.status', status: 'running' });
    this.turnWatchdog.arm();
    // finishTurn 的收尾回调 = runTurn finally 的等价物（回收看门狗）。
    this.turnDone = () => this.turnWatchdog.disarm();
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
    const done = this.turnDone;
    if (!done) return;
    // 回合收尾：未答提问显式结清（未答 → skipped，已答按答案结算），清索引 ——
    // 不允许 pending 悬空（契约 521）。卡面由 turn.ended 折叠统一收口，不额外发事件。
    this.questions.settleOpen('turn-end');
    this.questionSteps.clear();
    this.questionFlows.clear();
    this.turnDone = undefined;
    this.spontaneous = false;
    this.engineTurn = undefined;
    this.retryAnnounced.clear();
    if (stopReason === 'cancelled') this.cancelPendingSteers();
    // goal 活跃时的引擎自发回合不是链终点：即使调用方统一传了 task，也必须
    // 标成 undefined（与 claude/kimi/codex 同口径），否则外层折叠会在每个
    // goal 轮次之间提前收口。goal 完成/无 goal 才落 task/goal-idle。
    const effectiveBackgroundKind =
      backgroundKind === 'task'
        ? this.goalSnapshot
          ? this.goalSnapshot.status === 'active'
            ? undefined
            : 'goal-idle'
          : 'task'
        : backgroundKind;
    // DSH TokenUsage：input 三桶互斥（billed input = 三者之和），reasoning 已
    // 折进 output（deepseek completion_tokens ⊇ reasoning_tokens；pi-ai 同样
    // folded —— dsh 自身 token-meter 投影也只加四桶）——归一成 codex 语义：
    // inputTokens = 总输入（含缓存），cachedInputTokens 为其子集，outputTokens
    // 原样透传（含 reasoning，与费用层按 output 价计费的口径一致）。
    // 本回合一次 usage 都没进账（零调用 = 零累计，见 applyUsage）时 `finish()`
    // 返回 undefined —— 与原先的 `hadUsage = turnApiCalls > 0` 逐字节等价。
    this.syncUsageContext();
    const usage = this.turnUsage.finish();
    this.emit({
      type: 'turn.ended',
      turnId: this.turnId,
      stopReason,
      backgroundKind: effectiveBackgroundKind,
      // 自发 task/goal-idle 回合是用户可见的阶段回答；必须产 turn_end，
      // 否则消息层没有阶段边界，多阶段任务链无法收进外层 Worked for。
      // error 回合仍走「不产统计行」的全局口径（错误卡本身已可见）。
      ...(stopReason === 'background' && (backgroundKind === 'task' || backgroundKind === 'goal-idle')
        ? { showStats: true as const }
        : {}),
      usage,
      durationMs: this.turnStartedAt ? Date.now() - this.turnStartedAt : undefined,
      // 与其它引擎同口径：后台账本仍有存活/待接续时不得判链终点。
      backgroundPending: this.bg.hasPending(),
      resolvedModel: this.routed ? `${this.routed.provider}/${this.routed.model}` : undefined,
    });
    done();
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
      this.emit({ type: 'session.meta', patch: { agentPreset: created.agentPreset } });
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

  /**
   * 上下文压缩（`/compact`）—— **一等斜杠命令**，不是自造机制。
   *
   * 可用性随 **preset** 变：`standard` / `ptc` / `cordis` 挂载 `command-compact`，
   * **`minimal` 不挂载**（见 `packages/bundle/web-app/presets/*.patch.yml`）。本程序
   * 的能力矩阵是**按引擎**的、表达不了 preset 差异，故按「命令未注册」降级兜底
   * （与 `/goal` 同口径），而不是假装支持。
   *
   * **命令是阻塞式的**：RPC 返回即压缩结束（`compaction/*` 事件已落日志），
   * 故用远长于控制面超时的时限 —— 大历史的一次 summarize 调用可能数分钟。
   * 失败文案（`busy` / `cancelled` / `changed` / `summary` / `commit` / `persistence`）
   * 由引擎给出且**人类可读**，原样上抛给 UI，不做二次措辞。
   *
   * **卡面**（2026-11-05 报障：点压缩后对话流不出压缩卡）：命令通道本身没有任何
   * 用户面帧（`compaction/start|end` 是 log-only 的生命周期事件，没有文本/工具面），
   * 不在这里出卡的话，用户点完整场只看到输入框浮层里的压缩转圈、对话流一片空白。
   * 故与 claude / omp / opencode 同构逐档收卡：起卡 `in_progress` → 成功收 `completed`
   * （压缩后水位取投影补读，读不到**只报前值**）／ noop 与引擎侧取消收 `canceled` ／
   * 失败收 `failed`（引擎原文进 title，卡面「原因行」是唯一诊断通道，契约 349）。
   *
   * 引擎**自动压缩**没有命令回执面，走事件对（`compaction/start|end`，见
   * `openAutoCompactionCard` / `settleAutoCompactionCard`）；从斜杠菜单/手输的
   * `/compact` 也在 `command()` 里收口到这里，三条入口共用同一卡面。
   */
  async compact(): Promise<void> {
    const turnId = this.turnId;
    const before = this.lastCallTotal > 0 ? this.lastCallTotal : undefined;
    const card = { id: syntheticCardId('compact'), turnId };
    // 起卡必须早于 RPC：阻塞式长命令（数分钟）期间既没有回合、也没有任何 surface 帧，
    // 起卡晚一步就等于「点了没反应」。
    this.emitCompactCard(card, 'in_progress', L('正在压缩上下文…', 'Compacting context…'));
    try {
      const receipt = await this.runSlashCommand('/compact', '/compact', {
        timeoutMs: DSH_COMPACT_TIMEOUT_MS,
        notFound: L(
          '当前 dsh 模式未挂载 /compact（极简模式不含上下文压缩）',
          'This dsh mode has no /compact mounted (minimal does not include compaction)',
        ),
      });
      if (receipt === DSH_COMPACT_NOOP_RECEIPT) {
        // 引擎确实执行了、但没有可压缩的历史：中性灰卡，绝不冒认「已压缩」。
        this.emitCompactCard(card, 'canceled', L('未发生压缩', 'No compaction happened'));
        return;
      }
      // 压缩后水位：权威来源是**投影**（回执里的 `~N tokens` 是被遮蔽历史的量，不是
      // 压缩后的占用）；读不到就只报前值 —— 编出来的释放量是假收益。
      const after = await this.refreshContextPressure();
      this.emitCompactCard(
        card,
        'completed',
        compactionCardTitleText(before, after, this.contextMax > 0 ? this.contextMax : undefined, false),
      );
    } catch (err) {
      const message = errMsg(err);
      if (message.trim() === DSH_COMPACT_CANCELLED_RECEIPT) {
        // 引擎侧主动中止（非故障）：灰卡即全部真相，不上抛（同 omp cancelled 口径）。
        this.emitCompactCard(card, 'canceled', L('已中止压缩上下文', 'Context compaction aborted'));
        return;
      }
      // 失败原文进 title（契约 349：绝不冒认成功，也不把原因吞掉）。
      this.emitCompactCard(card, 'failed', message);
      throw err;
    }
  }

  /**
   * 引擎**自动压缩**（上下文到阈值时自己压，不经用户点击）的起卡。
   *
   * 手动 `/compact` 的事件带 `sourceCommandId` —— 那条路径的卡由 `compact()` 按命令
   * 回执逐档收口（见上），事件侧再建一张就是同一次压缩两张卡，故明确跳过。
   * 自动压缩**没有 RPC 回执面**，这对事件是唯一可见性来源（此前整族登记静默，
   * 用户只看到占用凭空下降、对话流毫无记录）。
   */
  private openAutoCompactionCard(evt: Extract<DshNormalizedEvent, { kind: 'compactionStart' }>): void {
    if (evt.sourceCommandId !== undefined) return;
    if (this.autoCompactionCards.has(evt.compactionId) || this.settledAutoCompactions.has(evt.compactionId)) return;
    const card = { id: syntheticCardId('compact'), turnId: this.turnId, before: this.lastCallTotal > 0 ? this.lastCallTotal : undefined };
    this.autoCompactionCards.set(evt.compactionId, card);
    this.emitCompactCard(card, 'in_progress', L('正在自动压缩上下文…', 'Auto-compacting context…'));
  }

  /**
   * 自动压缩的终态收卡（`compaction/end`）。引擎保证每个 compactionId 恰有一条 end
   * （成功与失败都落，见 `compaction-basic/region.ts`），故不需要回合级兜底：
   * 进程被杀留下的 in_progress 卡由加载期 `reconcilePersistedMessages` 收敛成 canceled。
   *
   * 失败帧按**引擎原文**收 failed（契约 349）；成功帧先补读压缩后水位再收 completed
   *（与手动路径同一卡面口径，`isAuto=true` 出「已自动压缩上下文」）。
   */
  private settleAutoCompactionCard(evt: Extract<DshNormalizedEvent, { kind: 'compactionEnd' }>): void {
    if (evt.sourceCommandId !== undefined) return;
    if (this.settledAutoCompactions.has(evt.compactionId)) return;
    // 缺 start（流从压缩中途开始）也要出卡：终态卡本身就有信息量，静默反而不可解释。
    const card = this.autoCompactionCards.get(evt.compactionId) ?? {
      id: syntheticCardId('compact'),
      turnId: this.turnId,
      before: this.lastCallTotal > 0 ? this.lastCallTotal : undefined,
    };
    this.autoCompactionCards.delete(evt.compactionId);
    this.markAutoCompactionSettled(evt.compactionId);
    if (evt.error !== undefined) {
      this.emitCompactCard(card, 'failed', evt.error);
      void this.refreshContextPressure();
      return;
    }
    void (async () => {
      const after = await this.refreshContextPressure();
      this.emitCompactCard(
        card,
        'completed',
        compactionCardTitleText(card.before, after, this.contextMax > 0 ? this.contextMax : undefined, true),
      );
    })();
  }

  /** 已收口的自动压缩 id 记账（有界 16）：重连补档/迟到帧重放同一 end 时不得再补一张卡。 */
  private markAutoCompactionSettled(compactionId: string): void {
    this.settledAutoCompactions.add(compactionId);
    if (this.settledAutoCompactions.size <= 16) return;
    const oldest = this.settledAutoCompactions.values().next().value;
    if (oldest !== undefined) this.settledAutoCompactions.delete(oldest);
  }

  /** 压缩卡的一帧（手动 / 自动共用；`tool.upsert` 按 id 原位更新）。 */
  private emitCompactCard(card: { id: string; turnId: number }, status: ToolCallStatus, title: string): void {
    const frame = buildToolCard(
      { turnId: card.turnId, toolCallId: card.id, title, toolKind: 'compact', status },
      { cwd: this.opts.cwd },
    );
    if (frame) this.emit(frame);
  }

  /**
   * 压缩后的**水位回流** —— 主动取一次会话投影，把上下文占用环刷到压缩后的真实值。
   *
   * 为什么必须显式做：follow 流的 `projections` 只在**快照**里给（服务端不实时推送
   * 投影变化，见 session-controller/history.ts 的 `projectionMode`），压缩成功后若
   * 不主动取，环会一直停在压缩前的读数（**用户会以为压缩没生效**）—— 其它引擎的
   * 压缩面都有这一步（claude 用 `compact_boundary.post_tokens`、omp 用回执文本），
   * conformance 的压缩面正是以「进度卡与水位回流」为契约。
   *
   * 取 `session/projections` 是**结构化**来源：不解析 `/compact` 的回执文案
   * （那是把 UI 绑到引擎措辞上，措辞一变就静默失效）。失败一律静默 —— 环会在
   * 下一回合的 usage chunk 自愈，不值得为一次读数让压缩报错。
   *
   * @returns 本次真读到的占用（压缩卡的「压缩后」读数）；读不到返回 undefined ——
   *          调用方**不得**用压缩前值兜底冒充后值（契约 349）。
   */
  private async refreshContextPressure(): Promise<number | undefined> {
    const conn = this.host.conn();
    if (!conn) return undefined;
    const call = await dshRpc(conn, SESSION_PROJECTIONS_ENDPOINT, sessionProjectionsArgs(this.sessionID), DSH_CONTROL_TIMEOUT_MS).catch(() => undefined);
    if (!call?.ok) return undefined;
    const pressure = parseSessionProjections(call.value);
    if (!pressure) return undefined;
    const { used, size } = pressure;
    // 与 follow 快照的 contextPressure 分支**同一条守卫**（全新/空计量天然不触发）。
    if (used === undefined || used <= 0 || size === undefined || size <= 0) return undefined;
    this.contextMax = size;
    this.lastCallTotal = used;
    this.emit({ type: 'usage.update', used, size });
    return used;
  }

  /**
   * 命令目录拉取（Typert Remote `commands/list(agentId)` → `commands.update`）。
   *
   * 口径（对齐 dsh 官方 `ui-commands` 的会话级目录）：
   * - **失败保留旧目录**：链路/RPC 失败只审计、不广播空 —— 「拉不到」≠「没有命令」，
   *   推空会把菜单里的引擎命令整片抹掉，且用户分不清是引擎没了还是插件没了；
   * - **畸形载荷**（整包非数组）同样只审计不广播；条目级畸形丢弃并计数，其余照常下发；
   * - **空清单是合法结果**，照常下发（引擎确实没注册命令）；
   * - **epoch 守卫**：响应落地时若已换代（更晚的重拉 / 会话已销毁 / 换了 agent id）
   *   即丢弃 —— 迟到帧不得覆盖新目录（官方 directory 的 epoch guard 同义）。
   */
  private async refreshCommands(): Promise<void> {
    /** 本次拉取的代次（0 = 根本没发起）。只有当代才有资格放行 `commandsReady`。 */
    let epoch = 0;
    /** 本次拉取针对的会话 id —— 与 epoch **同判**：`ensureLive` 的换代窗口里 `sessionID`
     *  已经改、`commandsEpoch` 还没 bump，此时旧代响应会走 `sessionID !== sid` 早退，
     *  但 `epoch === commandsEpoch` 仍成立 → 必须同样不放行（对抗审核 nit 收口）。 */
    let sid = '';
    try {
      if (this.disposed || !this.sessionID) return;
      sid = this.sessionID;
      try {
        const conn = this.host.conn();
        if (!conn) return; // 宿主未就绪：startInner / ensureLive 在就绪后必再拉一次
        epoch = ++this.commandsEpoch;
        const call = await dshRpc(conn, COMMANDS_LIST_ENDPOINT, commandsListArgs(sid), DSH_CONTROL_TIMEOUT_MS).catch(
          (err): { ok: false; transport: string } => ({ ok: false, transport: err instanceof Error ? err.message : String(err) }),
        );
        if (epoch !== this.commandsEpoch || this.disposed || this.sessionID !== sid) return;
        if (!call.ok) {
          const message = 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`;
          log.warn('dsh', 'commands/list failed — previous directory kept', { sessionId: sid, message });
          compatAudit.record('dsh', 'rejected-method', 'commands/list', message);
          return;
        }
        const parsed = parseCommandList(call.value);
        if (!parsed.ok) {
          log.warn('dsh', 'commands/list malformed — previous directory kept', { sessionId: sid, reason: parsed.reason });
          compatAudit.record('dsh', 'parse-error', 'commands/list:value', parsed.reason);
          return;
        }
        if (parsed.dropped) {
          // 条目级畸形：如实记账（可能正是上游描述符字段改名 —— 静默丢弃会让命令凭空消失）。
          compatAudit.record('dsh', 'parse-error', 'commands/list:item', `dropped ${parsed.dropped} malformed descriptor(s)`);
          log.warn('dsh', 'commands/list dropped malformed descriptors', { sessionId: sid, dropped: parsed.dropped });
        }
        // 目录**落地**才换本端台账（失败/畸形路径都已 return，旧台账与旧目录同代保留
        // —— 附件支持声明与菜单目录必须同源，不得一新一旧）。
        this.commandRegistry = parsed.commands;
        this.emit({ type: 'commands.update', commands: parsed.commands });
        log.info('dsh', 'command registry fetched', { sessionId: sid, commands: parsed.commands.length });
      } catch (err) {
        // 本方法有多个 `void this.refreshCommands()` 触发点（信号/快照），异常逃逸即成
        // unhandled rejection —— 一律归一为审计后再吞（命令目录是 best-effort 面，
        // 不得反过来影响会话链路）。**可达出口**：`host.conn()` 自身抛错（宿主进程
        // 切换期的竞态）不经过 `dshRpc`（它只把链路失败折成 `ok:false`），只会落到
        // 这里；回归见 DshAdapter.command.test.ts 的「conn 抛错」用例。
        const message = err instanceof Error ? err.message : String(err);
        log.warn('dsh', 'commands/list threw', { sessionId: sid, message });
        compatAudit.record('dsh', 'rejected-method', 'commands/list', message);
      }
    } finally {
      // 放行条件（对抗审核 minor + nit 收口）：只认**未被作废**的那一代 —— 被
      // `commands/change` 或换代超越的那次若也放行，闸门会在新目录落地前开闸，首条
      // `/命令` 又回落文本投递。`sessionID === sid` 是与 epoch 同判的第二项：换代窗口里
      // `sessionID` 已改而 epoch 未 bump，旧代响应会以 `sessionID !== sid` 早退，若只看
      // epoch 就会误放行。`epoch === 0`（未就绪 / 已销毁：根本没发起）同样不放行 ——
      // startInner / ensureLive / dispose 各有自己的出口，SessionManager 侧还有 1500ms 上限。
      if (epoch !== 0 && epoch === this.commandsEpoch && this.sessionID === sid) this.markCommandsReady?.();
    }
  }

  /**
   * 插件配置变更的**一次性**提示（U3-a）。
   *
   * 触发：宿主级 `plugin-manager/changed`（管理器每次操作收尾都发）。
   * 为什么文案是「新建会话」而不是「已生效」：dsh 的 preset 组合与插件拓扑对
   * **已存在的 Agent 稳定**，新 Agent 才用新定义
   * （`packages/preset/agent-preset/README.md`："A live Agent's composition stays
   * stable; new Agents can use an updated definition"）—— 已开着的会话按旧拓扑运行，
   * 新工具/新命令只有新会话才拿得到。
   *
   * 一次性：本会话一代只发一条（`pluginsChangeNoticed`），重复事件不再刷屏；
   * 事件会落一条 system 公告（翻旧对话时它解释了「这个会话为什么没有新工具」，
   * 属会话事实，不是瞬态点击回执 —— 契约 306 的保留面）。
   *
   * **投放时机**：由插件信号处理者裁定 —— 同一次信号里若 `checkPluginHealth` 刚投递了
   * 「配了没生效」的失败公告，本条让位（一次信号最多一条公告）；让位只影响这一次，
   * `pluginsChangeNoticed` 不动，**健康面无新料**的下一条信号仍会把它投出去
   *（每条信号都带新失败集合时不成立，见插件信号处理者的边界注释）。
   */
  private noticePluginsChanged(): void {
    if (this.disposed || this.pluginsChangeNoticed) return;
    this.pluginsChangeNoticed = true;
    this.emit({
      type: 'system.notice',
      turnId: -1,
      text: L(
        '插件配置已变更：已打开的会话沿用原插件组合，新工具/新命令要新建会话才生效。',
        'Plugin configuration changed: this open session keeps its previous plugin composition — start a new session to pick up new tools or commands.',
      ),
    });
  }

  /**
   * 插件加载失败**如实回声**（U3-b）—— 只读 `pluginManager/listBundles`，不猜。
   *
   * 判据（不靠字符串启发式）：`BundleInfo.enabled && error` = 用户**配了这个组合包、
   * 它却没加载成功**（README.zh.md：「已选择但无法加载的组合包仍会出现在 listBundles
   * 中，并携带 error；enabled 表示保存的选择，不代表加载成功」）。
   *
   * `not-bundle` 的归属（以 dsh 侧源码裁定，不按字面猜）：它是**被选中的名字没有组合包
   * patch** 时的回声（packages/boot/plugin-manager/src/index.ts:277 「A dependency without
   * a bundle patch is listed, as a `not-bundle` problem, only while it is selected」、
   * :310 只有 `enabled` 才附 `{code:'not-bundle'}`）—— 即「用户配了、它起不来」，属本判据
   * 的**应报**面，故 `enabled && not-bundle` 照报。同一码也会挂在**未选中**的官方按需目录
   * 项上（:327 对 `offered !== undefined` 的条目无条件附诊断，此时 enabled=false）——那是
   * 管理面诊断（「这条为什么启不了」），报成加载失败才是谎报，故按 `enabled` 剔除。
   * **判据是 `enabled` 这一个字段，不是按错误码分类**。
   *
   * 能力缺失不是故障：宿主未挂 plugin-manager 服务时端点会以错误回执拒绝
   *（minimal 等未启用 `tool-plugin-manager` 的 preset）—— 按 rejected-method
   * 记审计（引擎兼容性诊断里可见），**不**给用户弹「插件坏了」的谎报。
   *
   * 去重按**失败集合签名**：同一组失败反复投递只报一次；换成另一组照常报（如实）。
   * 迟到响应按代次作废（会话关闭/换代后不得再 emit）。
   *
   * @returns 本次是否**刚**投递了失败公告（true 仅当签名变化且非空）—— 唯一用途是让
   * 插件信号处理者裁定「一次信号最多一条公告」：true = 别再加「配置已变更」。其余一切
   * 出口（未就绪/端点不可用/载荷畸形/同一组失败/已恢复/异常）一律 false。
   */
  private async checkPluginHealth(): Promise<boolean> {
    if (this.disposed || !this.sessionID) return false;
    const sid = this.sessionID;
    try {
      const conn = this.host.conn();
      if (!conn) return false; // 宿主未就绪：startInner 在就绪后必再跑一次
      const epoch = ++this.pluginEpoch;
      // listBundles 无参（Typert Remote `pluginManager/listBundles()`）。
      const call = await dshRpc(conn, PLUGIN_BUNDLES_LIST_ENDPOINT, {}, DSH_CONTROL_TIMEOUT_MS).catch(
        (err): { ok: false; transport: string } => ({ ok: false, transport: err instanceof Error ? err.message : String(err) }),
      );
      if (epoch !== this.pluginEpoch || this.disposed || this.sessionID !== sid) return false;
      if (!call.ok) {
        const message = 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`;
        log.warn('dsh', 'pluginManager/listBundles unavailable — plugin load state not echoed', { sessionId: sid, message });
        compatAudit.record('dsh', 'rejected-method', PLUGIN_BUNDLES_LIST_ENDPOINT, message);
        return false;
      }
      const parsed = parseBundleList(call.value);
      if (!parsed.ok) {
        log.warn('dsh', 'pluginManager/listBundles malformed — load state not echoed', { sessionId: sid, reason: parsed.reason });
        compatAudit.record('dsh', 'parse-error', `${PLUGIN_BUNDLES_LIST_ENDPOINT}:value`, parsed.reason);
        return false;
      }
      const signature = parsed.failed
        .map((b) => `${b.name}:${b.code}`)
        .sort()
        .join(',');
      if (signature === this.reportedBundleFailures) return false; // 同一组失败：不重复投递
      this.reportedBundleFailures = signature;
      if (!signature) return false; // 已恢复（或确无失败）：不报「都好了」的噪声
      const names = parsed.failed.map((b) => b.name).join('、');
      this.emit({
        type: 'system.notice',
        turnId: -1,
        text: L(
          `插件加载失败：${names}。已在 dsh 配置里启用的插件未能生效，请检查该插件的说明或 dsh 的输出。`,
          `Plugin failed to load: ${names}. The plugin enabled in your dsh configuration did not take effect — check the plugin's notes or the dsh output.`,
        ),
      });
      log.warn('dsh', 'configured plugin bundles failed to load', { sessionId: sid, failed: signature });
      // 诊断面板留痕：这是一次「已配置能力未生效」，与 rejected-method 同族（用户侧
      // 已由上面的公告如实告知，这里只为维护者区分「插件没加载」与「协议漂移」）。
      compatAudit.record('dsh', 'rejected-method', `plugin-load-failed:${signature}`, signature);
      return true;
    } catch (err) {
      // 本方法有多个触发点（startInner / 插件信号），异常逃逸即 unhandled rejection
      // —— 归一为审计（加载状态回声是 best-effort 面，不得影响会话链路）。
      const message = err instanceof Error ? err.message : String(err);
      log.warn('dsh', 'pluginManager/listBundles threw', { sessionId: sid, message });
      compatAudit.record('dsh', 'rejected-method', PLUGIN_BUNDLES_LIST_ENDPOINT, message);
      return false;
    }
  }

  /**
   * 引擎命令回合 —— 斜杠菜单里引擎注册表来的命令（`kind='builtin'`）经此派发
   * `commands/execute`（SessionManager 发送侧路由按 `EngineAdapter.command` 能力面
   * 选中本方法，见 slashService.routeSlashPrompt）。
   *
   * 与 `/goal`、`/compact`、`/plan` **共用 `runSlashCommand` 的同一条 RPC 与错误口径**：
   * 链路失败 / 未注册 / 引擎拒绝三类都如实上抛，绝不假装成功。
   *
   * @param name 命令名（不含前导 `/`；调用方已按注册表描述符的权威拼写归一）。
   * @param args 命令后的自由文本。
   * @param attachments 本地附件路径：图片按 wire 的 `submittedAttachments` 内联
   *   （`{type:'image'} & EncodedImageAttachment`，与 prompt 的 image part 同形）；
   *   非图片按 `[附件] <路径>` 追加到命令行尾部（与 buildContent 同口径 —— dsh 的
   *   `{type:'file'}` 需要服务端 staged receipt，本端无该通道，不伪造 receiptId）。
   *   **闸门只对「可内联的图片」生效**：该命令未声明 `input.attachments` 时，
   *   带图在派发前就地拒绝；纯非图片附件（PDF 等走 `[附件] <路径>` 文本追加、
   *   根本不进 `submittedAttachments`）照常派发 —— 引擎侧的 `input.attachments`
   *   判据看的正是 wire 提交的附件，文本追加不在其内，本端不得比引擎更严（见下）。
   */
  async command(name: string, args: string, attachments?: string[]): Promise<void> {
    const bare = name.replace(/^\//, '');
    // `/compact` 是引擎的一等压缩命令：从斜杠菜单/手输走的是这里（不是「点压缩」的
    // `compact()`），不特判就只有一条回执公告、没有卡 —— 与按钮路径的卡面分叉。
    // 只收口**无参无附件**的形态：带参数由引擎按 usage 拒绝（本端不替它吞掉），
    // 附件本就会被下面的准入闸门拒（compact 未声明 input.attachments）。
    if (bare.trim().toLowerCase() === 'compact' && args.trim() === '' && (attachments?.length ?? 0) === 0) {
      await this.compact();
      return;
    }
    // 附件分流与闸门共用**同一次**读盘结果：`submitted` 进 wire、`pathNotes` 进命令行
    // 文本——分流口径只算一遍，避免闸门判据与实际上送内容各读各的（读两次还可能
    // 出现「闸门放行、上送为空」的错位）。
    const submitted: Array<Record<string, unknown>> = [];
    const pathNotes: string[] = [];
    for (const path of attachments ?? []) {
      const img = readInlineImage(path);
      if (img) submitted.push({ type: 'image', mediaType: img.mediaType, data: img.data, name: basename(path) });
      else pathNotes.push(path);
    }
    if (submitted.length) {
      // 附件准入闸门（U1 收口）：引擎协议把附件准入放在 executor（`commands.execute`
      // 里 `input.attachments !== true` 即结算成 `/<name> does not accept attachments`），
      // 本端若把声明丢掉，就会白读一遍图、白发一次 RPC 才知道被拒。注册表里有该条目
      // 且未声明 → 就地如实报错（**同一条判据、同一句口径**，不另造文案）。
      // 注册表里**没有**该条目 = 本端无从判断（未拉取/条目刚被插件撤销），此时不猜、
      // 放行给引擎仲裁 —— 引擎的拒绝文案同样会如实上抛。
      //
      // **闸门只看 `submitted`（可内联图片），不看 `attachments?.length`**（U1T-3 收口）：
      // 引擎的准入判据是 **wire 提交的附件**（`submittedAttachments`），非图片走
      // `[附件] <路径>` 文本追加、压根不提交，引擎不会因此拒。按 `attachments?.length`
      // 一刀切会把「给 /feedback 附一份 PDF 路径」也拒掉，比引擎口径更严 —— 用户看到
      // 的拒绝在引擎里本不会发生（本端自造的假拒绝）。
      const entry = this.commandRegistry.find((c) => c.name.replace(/^\//, '').trim().toLowerCase() === bare.toLowerCase());
      if (entry && entry.attachments !== true) {
        throw new Error(
          L(`dsh 命令 /${bare} 不接受附件（该命令未声明 input.attachments）`, `dsh command /${bare} does not accept attachments`),
        );
      }
    }
    const line = `/${bare}${args ? ` ${args}` : ''}`;
    const full = pathNotes.length ? [line, ...pathNotes.map((p) => `[附件] ${p}`)].join('\n') : line;
    // receipt：本方法派发的命令**只靠回执表达结果**（无 GoalBar/压缩卡那样的结构化
    // 回传面），成功回执文本经 system.notice 如实投影 —— 否则 /feedback 这类命令
    // 表现为「点了没反应」（见 protocol.ts 静默表注释：command/run|command/done
    // 继续静默的依据正是这里把回执接了出来）。
    await this.runSlashCommand(full, `/${bare}`, { attachments: submitted, receipt: true });
  }

  /**
   * 发一条斜杠命令并解析回执（`/goal`、`/compact`、`/plan` 共用；失败按 compatAudit
   * 记账，与 `assertPermissionPreset` 同口径）。
   * @param line 完整命令行（含前导 `/`）。
   * @param label 记账与报错用的命令名（如 `/goal`）。
   * @param opts.timeoutMs 该命令的合理时限（缺省 = 控制面超时）。
   * @param opts.notFound 未注册时的文案（缺省 = 通用「未注册」；压缩要说明 preset 差异）。
   * @param opts.attachments 随命令提交的附件（图片内联块；缺省 `[]`）。
   * @param opts.receipt 成功回执文本是否经 `system.notice` 投影（缺省 false）。
   *   `/goal`、`/compact`、`/plan` 有各自的一等状态面（GoalBar / 压缩卡 / 模式芯片）
   *   且其回执是「用户刚点的那一下」的瞬态确认（契约 306），故不投影；只有注册表
   *   命令（`command()`）没有别的结果表达面，才需要这条公告。
   * @returns 引擎的成功回执原文（已 trim；空串 = 引擎没给文本）。`/compact` 用它
   *   区分「真的压了」与「无可压缩历史」的 noop 回执（压缩卡不得把 noop 冒认成功）。
   */
  private async runSlashCommand(
    line: string,
    label: string,
    opts: { timeoutMs?: number; notFound?: string; attachments?: Array<Record<string, unknown>>; receipt?: boolean } = {},
  ): Promise<string> {
    const conn = this.host.conn();
    if (!conn) throw new Error(L('dsh 宿主未就绪', 'dsh host is not ready'));
    const call = await dshRpc(
      conn,
      COMMANDS_EXECUTE_ENDPOINT,
      commandsExecuteArgs(this.sessionID, line, opts.attachments ?? []),
      opts.timeoutMs ?? DSH_CONTROL_TIMEOUT_MS,
    );
    if (!call.ok) {
      const message = 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`;
      compatAudit.record('dsh', 'rejected-method', `commands/execute(${label})`, message);
      throw new Error(message);
    }
    const exec = parseCommandExecution(call.value);
    if (!exec.matched) {
      // 未注册（未知名/非命令行 → ok:true 且**无** result）：本程序固定提供的命令面
      // 与引擎实际注册面不一致时走这里，必须显性化而非静默。
      compatAudit.record('dsh', 'rejected-method', `commands/execute(${label})`, 'command not registered');
      throw new Error(opts.notFound ?? L(`dsh 未注册 ${label} 命令`, `dsh has no ${label} command registered`));
    }
    if (!exec.ok) {
      // 引擎拒绝（如 /goal blocked 时不允许 resume、/compact 时 agent 非空闲）：
      // 文案是引擎给的且人类可读，原样上抛给 UI。
      throw new Error(exec.text || L(`${label} 被引擎拒绝`, `${label} was refused by the engine`));
    }
    // 成功回执（引擎给的是人类可读文案，原样投影，不做二次措辞；引擎没给文本
    // 就不发空公告 —— 「没有回执」与「回执为空」都不是失败）。
    const receipt = (exec.text ?? '').trim();
    if (opts.receipt && receipt) {
      this.emit({ type: 'system.notice', turnId: -1, text: receipt });
    }
    return receipt;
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
    this.emit({ type: 'models.update', current: this.modelId, available: this.catalogModels });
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
    if (!this.turnDone || this.cancelRequested) return;
    if (textTail) this.emit({ type: 'text.delta', turnId: this.turnId, text: textTail });
    if (thinkingTail) this.emit({ type: 'thinking.delta', turnId: this.turnId, text: thinkingTail });
  }

  /** 一次真实 API 调用的计量入账（三 input 字段互斥计数；reasoning 是
   *  output 的子集明细，不参与累加 —— 累加会重复计数）。 */
  private applyUsage(u: DshTokenUsage): void {
    this.turnUsage.addRaw(
      { input: u.input, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, output: u.output },
      { calls: 1 },
    );
    this.lastCallTotal = u.input + u.output + u.cacheRead + u.cacheWrite;
    if (this.lastCallTotal > 0) this.emit({ type: 'usage.update', used: this.lastCallTotal, size: this.contextMax });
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
/** `/compact` 是**阻塞式**长命令（RPC 返回即压缩结束）：大历史的一次 summarize
 *  调用可能数分钟，故与控制面超时分开（15s 会必然误判为失败）。 */
const DSH_COMPACT_TIMEOUT_MS = 600_000;
/** `command-compact` 的 **noop 成功回执**（引擎源码逐字：`result === null` 时回它）。
 *  语义是「引擎执行了、但没有可压缩历史」—— 不是成功压缩，卡面必须收 canceled
 *  （「未发生压缩」），不得拿它当作「已压缩上下文」（契约 349 不冒认成功）。 */
const DSH_COMPACT_NOOP_RECEIPT = 'No compactable history yet.';
/** `command-compact` 的**取消回执**（`Compaction cancelled.`，`kind:'error'`）。
 *  引擎侧主动中止不是故障：收灰卡、不上抛（与 omp cancelled 同口径）。 */
const DSH_COMPACT_CANCELLED_RECEIPT = 'Compaction cancelled.';

/** 目标全文相对已显示前缀的新增后缀；目标不是前缀（对不上）时返回 ''。 */
function suffixOf(full: string, shown: string): string {
  return full.length > shown.length && full.startsWith(shown) ? full.slice(shown.length) : '';
}

/** 工具种类按名兜底（0.1.2 起无 view.kind 词表可透传）。 */
function mapToolKind(name: string): string {
  const t = name.toLowerCase();
  // 注：`workflow` 不在此判定 —— 唯一调用点（toolCall case）在 `isWorkflowToolName`
  // 早退之后，workflow 卡由 openWorkflowCard 直接以 toolKind:'workflow' 建，走不到这里。
  if (t.includes('bash') || t.includes('shell') || t.includes('pwsh')) return 'execute';
  if (t.includes('edit') || t.includes('write') || t.includes('patch')) return 'edit';
  if (t.includes('grep') || t.includes('glob')) return 'search';
  if (t.includes('read') || t.includes('list')) return 'read';
  if (t.includes('fetch') || t.includes('web')) return 'fetch';
  if (t.includes('todo')) return 'think';
  return 'other';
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

/** tool/result 卡内容：正文 + 工具自报 meta（presentationMeta，可选面）里的
 *  exitCode/total。 */
function errMsg(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  // undici 网络层错误只报 "fetch failed"，真实原因藏在 err.cause — 逐层展开。
  const parts: string[] = [];
  let cur: unknown = err;
  const seen = new Set<unknown>();
  while (cur instanceof Error && !seen.has(cur)) {
    seen.add(cur);
    if (cur.message) parts.push(cur.message);
    cur = cur.cause;
  }
  return parts.join(' ← ') || err.message;
}
