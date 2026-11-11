/**
 * CodexAdapter — drives one `codex app-server` child process (JSON-RPC
 * v2 thread/turn/item surface, verified against codex CLI 0.145.0 docs)
 * and translates its event stream into engine-agnostic `EngineEvent`s.
 *
 * 模型与凭据完全委托 codex 自身：CLI 直连用户 ~/.codex 的登录/端点配置，
 * 本程序只做进程级参数覆盖（MCP 注入、catalog 补丁、developer_instructions）。
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

import { codexHomeDir } from './codexHome';
import {
  extractSubagentTaskPrompt,
  isForkedRolloutHead,
  isInsideCodexHome,
  parseThreadListMeta,
  type CodexThreadMeta,
} from './subagentMeta';

import type {
  EngineEvent,
  CodexMultiAgentVersion,
  GoalControlAction,
  GoalInfo,
  PermissionMode,
  PermissionOptionView,
  PlanEntry,
  ResolvedSubagentDef,
  ToolCallContent,
  ToolCallStatus,
  UsageInfo,
  UsageModelSegment,
} from '@shared/types';
import { ASK_BACK_OPTION_ID } from '@shared/types';
import type { EngineAdapter, EngineEventSink, InFlightUsageSnapshot } from '../EngineAdapter';
import { subagentDefsKey } from '@shared/subagentCapabilities';
import { captureTaskPrompt, type CapturedTaskPrompt } from '@shared/subagentTranscript';
import { shellCommandLabel } from '@shared/shellCommand';
import { ensureZstdReady, zstdBackend, zstdDecompressFrame } from '../codec/zstdFrames';
import {
  buildToolCard,
  buildToolContent,
  type ToolCardFrame,
  type ToolCardOpts,
  type ToolUpsertEvent,
} from '../toolCard';
import {
  ToolCardRegistry,
  isTerminal,
  type ToolCardState,
} from '../lifecycle/toolCardRegistry';
import {
  QuestionRegistry,
  type QuestionSettleReason,
  type QuestionState,
} from '../lifecycle/questionRegistry';
import { SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { BackgroundLedger } from '../backgroundLedger';
/**
 * 用量算术走共享件（**不用 `TurnUsageAccumulator` 类** —— 见下）。
 *
 * codex 是唯一「会话累计型」通道：`thread/tokenUsage` 的 `total` 跨回合单调递增，
 * 回合账 = 前后两次绝对快照之差。于是它有两个**互不污染**的账户（prompt 回合 /
 * 后台回合各一套基线，见 `turnUsageBaseline` / `bgUsageBaseline` 注释）、首回合
 * 还要用 `total − last` **反推**基线 —— 这些基线选取与反推是协议知识，
 * `TurnUsageAccumulator` 刻意不猜（模块头「刻意不做的事」第 1 条）。
 *
 * 故 codex 只用**纯函数层**：差值（`diffBreakdown`）、归一（`normalizeBreakdown`，
 * 由 `usageFromBreakdown` 内部无条件应用）、结算行与在途快照的**字段集定义**
 * （`usageFromBreakdown` / `snapshotFromBreakdown`）—— 后两者是同一份定义的两个
 * 入口，所以「snapshot 与 finish 同口径」在 codex 这里同样是结构性事实，
 * 而不是靠注释维持。
 */
import {
  addBreakdown,
  breakdownOf,
  diffBreakdown,
  modelSegments,
  normalizeBreakdown,
  snapshotFromBreakdown,
  usageFromBreakdown,
  type UsageBreakdown,
} from '../turnUsage';
import { L } from '../../i18n';
import { killEngineTree, awaitEngineTreeExit } from '../killTree';
import { EngineStartError } from '../engineError';
import { mcpServerNamesFromCodexArgs } from '../mcpServerNames';
import { codexSpawnError, spawnCodexProcess } from './codexSpawnError';
import { tomlScalar } from '../../extension/mcpProjection';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import { withTimeout } from '../../util/async';
import { errorMessage, forkThreadWithRecovery, NdjsonRpc, readNextCursor, RpcError, timeoutMsg } from './rpc';
import { codexSpawnEnv, resolveCodexCli } from './resolveCodex';
import { formatCompactionTitle } from '../compactionFormat';

const INIT_TIMEOUT_MS = 30_000;

/** 进度行只从正文缓冲的**尾部**这一段里取最后一行。
 *  SubagentCard.textBuf 已改为**全文累积**（结果是下游 AI 的行动依据，不截断），
 *  而 `lastLine` 是 `split` 全量 → 每个 delta 都扫全缓冲会退化成 O(n²)。进度行只
 *  关心最新一行，取尾部窗口即可 —— 这是「计算窗口」，不是截断：收卡摘要仍取
 *  textBuf 全文。 */
const SUBAGENT_PROGRESS_LINE_TAIL = 8 * 1024;

type Json = Record<string, unknown>;

/** 已知且刻意不渲染的通知 — 不进兼容审计；各类 *Delta 流另按后缀豁免
 *（内容面要么已由其它通知覆盖、要么刻意不渲染）。
 *
 * 判据：**协议里已知、但本端没有消费点**的通知才进本表；一旦接了就删条目
 *（`configWarning` / `warning` / `deprecationNotice` / `thread/settings/updated` /
 * `serverRequest/resolved` 已接，故不在此）。审计只留「引擎新增了本端不认识的东西」
 * —— 2026-10-27 实测 codex 会话 580 条 unknown-event 全是本表漏项，真漂移被淹没。 */
const KNOWN_IGNORED_NOTIFICATIONS = new Set([
  'thread/started',
  // MCP server 启动进度心跳（starting/ready）：已知协议面，不渲染也不入未知事件审计。
  'mcpServer/startupStatus/updated',
  // 线程状态机（idle/active+activeFlags）：本端回合活性自有一套管账（契约 247），
  // 该帧只喂 TUI 状态面，本端无消费点。
  'thread/status/changed',
  // 账号配额快照：配额 UI 尚未接（将来接时从这里删条目）。
  'account/rateLimits/updated',
  // 远程控制/中继状态：本程序的远程链路自管，与 app-server 的 remote control 无关。
  'remoteControl/status/changed',
  // 推理摘要分片边界标记（无正文，正文走 item/reasoning/*TextDelta）。
  'item/reasoning/summaryPartAdded',
  // 命令执行中向 stdin 注入输入（进程交互）：命令卡已由 item/started|completed 覆盖。
  'item/commandExecution/terminalInteraction',
  // 技能目录变更：本程序不渲染 codex 技能列表。
  'skills/changed',
  // 已读位置变更：本程序未读态由自身消息库维护。
  'thread/readState/changed',
  // 线程被引擎卸载（无订阅者且空闲）。当前连接是订阅者，正常不会命中；
  // 真命中时 turn/start 会报 thread not found，由上层错误面如实暴露（不静默吞）。
  'thread/closed',
  // 队列（codex queue）状态：本程序的发送队列在自身主进程，不消费引擎队列。
  'thread/queue/changed',
]);

/** 已知且刻意不渲染的 item 类型（由 delta 通知覆盖 / 无展示面）。 */
const KNOWN_IGNORED_ITEMS = new Set([
  'userMessage',
  'agentMessage',
  'reasoning',
  // 模型看图（view_image 工具）：图片已在工具入参里，item 只是引擎侧回执。
  'imageView',
  // hook 注入的上下文片段：系统侧上下文，不属对话正文。
  'hookPrompt',
  // 引擎主动 sleep / 等外部事件：无展示面。
  'sleep',
  // 函数输出（非命令/补丁/MCP）：对应 function_call 无卡面，输出同样不单独成卡。
  'functionCallOutput',
  // 动态工具调用（客户端注册的工具）：本程序未注册动态工具，收到即无展示面。
  'dynamicToolCall',
  // 进/出 review 模式：审查回合的正文已由消息流承载。
  'enteredReviewMode',
  'exitedReviewMode',
]);

/** 本程序自己用 `-c features.default_mode_request_user_input=true` 打开的开发中功能，
 *  codex 每个会话都会回一条「Under-development features enabled: …」。它不是用户可
 *  行动的告警（开关是本程序下的），上屏只会每会话吵一次。 */
const UNDER_DEV_FEATURES_RE = /under-development features enabled/i;

/** 引擎告警去重表上限：同一会话里文案完全相同的告警只上屏一次（防重连/多回合刷屏）。 */
const SURFACED_WARNING_MAX = 32;

/** `thread/settings/update` 的超时（用户切模型是交互动作，不能挂 30s 握手超时）。 */
const SETTINGS_TIMEOUT_MS = 5_000;

/** 0.165 起 model 不存在 = 终态（codex-rs #56445，`codexErrorInfo: modelNotFound`）。 */
const MODEL_NOT_FOUND_ERROR_INFO = 'modelNotFound';

/** 子代理工具命令 / 输出的截断上限（展开区可读即可，全量会撑爆落盘）。
 *  **入参/输出的上限各家不同**（claude 4000 / KAP 入参 2000、输出 4000），故共享件
 *  `../subagentStream` 不再截工具文本 —— 按本值截好再交给它。
 *  进度行窗口（300ms）、环形上限（400 条）与正文上限（8KB）由共享件定死同值。 */

/** v1 专有协作工具：出现任意一个即可判定当前 thread 跑在 v1 工具面。 */
const V1_ONLY_COLLAB_TOOLS = new Set(['send_input', 'resume_agent', 'close_agent']);
/** v2 专有协作工具：出现任意一个即可判定当前 thread 跑在 v2 工具面。 */
const V2_ONLY_COLLAB_TOOLS = new Set(['send_message', 'followup_task', 'list_agents', 'interrupt_agent']);

/** codex 的**默认角色哨兵**：调用方未指定 `agent_type` 时引擎填这个名字
 *  （`core/src/agent/role.rs` 的 `DEFAULT_ROLE_NAME`，注释原文「the role name used
 *  when a caller omits agent_type」）。**它不是类别**，卡面渲染成 `◇ Default` 是纯噪声：
 *  实测 404 条子线程里 90 条是这个哨兵（另有 263 条 `null` 天然不渲染），而真正携带
 *  判别信息的是 `explorer` / `worker` 这类。按契约 29（严禁堆叠冗余标签）与契约 236
 *  （移动端元数据行恒单行、徽标 `shrink-0` 会挤占模型名宽度）在适配层过滤，
 *  **不动** `subagentPresets` 的角色表（那是设置页角色清单的数据源）。 */
const DEFAULT_AGENT_ROLE = 'default';

/** 子代理 rollout 取证的单次读取字节上限。 *  **不是数据截断**（契约 225 管的是「内容刀口」，本值管的是「读多少字节就放弃」）：
 *  实测 fork 型（`fork_turns: all`）rollout 头部有父历史重放，首条 NEW_TASK 最深在
 *  **1.59 MB**；非 fork 型几乎都在第 9 行（几 KB）。取 4 MiB 覆盖实测最坏值，
 *  同时防「引擎回报一个超大文件 → 本程序整份读进内存」。 */
const SUBAGENT_ROLLOUT_READ_MAX_BYTES = 4 * 1024 * 1024;
/** 单次 read 的分片大小（流式按行扫描，命中即提前返回）。 */
const SUBAGENT_ROLLOUT_CHUNK_BYTES = 256 * 1024;
/** 压缩 rollout（`.jsonl.zst`）单次读取的**压缩字节**上限 —— 与 plain 路径的 4 MiB
 *  读取上限同量级：JSONL 文本压缩率约 5–8×，4 MiB 压缩对应 ~30 MiB 明文的头部取证
 *  需求（实测 fork 型首条 NEW_TASK 最深深 1.59 MB 明文），同时防「超大文件整份解压
 *  进内存」。超限静默降级（任务书回缺失，与 plain 路径超限同口径）。 */
const SUBAGENT_ROLLOUT_ZSTD_MAX_BYTES = 4 * 1024 * 1024;

/** codex ≥0.163 的**不完整响应**终态错误（codex-rs #53451）：`ResponseIncomplete`
 *  不可重试、压缩不再回落模型；错误码面落 `codexErrorInfo: other`（无新枚举，
 *  无判别力），唯一判别是引擎原文 `Incomplete response returned, reason: <reason>`
 *  （codex-rs/protocol/src/error.rs）。在产出点显式声明 `transient: false` 压过文本表
 *  —— 否则该文案含 "stream disconnected before completion"，命中 RETRYABLE_RE 的
 *  `disconnected` → 客户端会拿「继续」重试一个必然失败的回合。 */
const INCOMPLETE_RESPONSE_RE = /incomplete response returned/i;

/** `thread/list` 元数据拉取的超时（子代理卡是**非关键路径**：超时即静默降级为今天的形态）。 */
const SUBAGENT_META_TIMEOUT_MS = 8000;
/** `thread/list` 单页条数（协议默认值附近；分页由 `nextCursor` 驱动）。 */
const SUBAGENT_META_PAGE_SIZE = 50;
/** 分页页数上限（病态分页兜底：子代理数量级远低于此，到顶即停不拖死取证路径）。 */
const SUBAGENT_META_MAX_PAGES = 4;

/** codex multi-agent v2 子代理线程 → 任务卡视图状态。
 *  app-server 把子代理线程的通知复用到同一连接（v2 通知均带 threadId/turnId/
 *  itemId，rust-v0.146.0 协议核实）—— 一律分流到本卡片通道，绝不进父回合
 *  状态机（否则子代理 turn/completed 会把父 prompt 回合提前结算、turn/started
 *  覆写 activeCodexTurnId 使中止打偏、delta 与父正文交错把气泡切成碎片）。 */
interface SubagentCard {
  /** tool.upsert 锚点 id：`subagent:<agentThreadId>`。 */
  toolCallId: string;
  /** 开卡时的本地回合号 —— 迟到元数据帧必须沿用**卡自己的**回合号（`thread/list`
   *  响应可能跨回合回来，用回填时刻的 `this.turnId` 会把卡折进别的回合）。 */
  localTurnId: number;
  /** 代理路径（SubAgentActivity.agentPath，如 /root/audit_xxx）— 卡片标题来源。
   *  同时是任务书信封 `Task name` 的认领键（实测 173/173 全等）。 */
  path: string;
  /** 正文 delta 缓冲 — 进度行与收卡摘要的数据源（thinking 只过进度行不进缓冲）。
   *  **不计大小全文累积**（2026-09-23 用户要求：结果是下游 AI 的行动依据，截断即
   *  无据可依）—— 旧口径是尾窗（`slice(-32KB)`，保尾弃头），已废（该上限常量已删除）。
   *  进度行另取尾部窗口算，见 SUBAGENT_PROGRESS_LINE_TAIL。 */
  textBuf: string;
  /** thinking delta 滚动缓冲（仅投影进度行）。 */
  thinkBuf: string;
  /** 子代理当前 codex 回合 id（turn/started 捕获）— cancel 级联中断用。 */
  codexTurnId?: string;
  /** 子代理线程级 `total` 基线（首个 tokenUsage 快照反推）与增量累计 ——
   *  收卡时并入父回合统计（子代理有独立线程用量，不进父线程 latestTotalUsage）。 */
  usageBaseline?: UsageBreakdown;
  usageAccum?: UsageBreakdown;
  /** 子代理 API 调用计数（tokenUsage 推送逐条累计，同父回合口径）。 */
  apiCalls: number;
  /** 应用为该角色配置的模型（收敛后写回，供「配置 → 实际」对账与漂移审计）。 */
  configuredModel?: string;
  /** 漂移已记账（每张卡一次，防重复帧刷审计）。 */
  driftNoted?: boolean;
  /** 任务书已冻结（子代理已开工）：开工后到达的 user 消息不再覆盖派发书 ——
   *  fork 型派发会重放父会话历史，只有「开工前最后一条 user 消息」才是本次派发书。 */
  taskPromptFrozen?: boolean;
  /** 子代理模型 —— 子代理用量按它分账 + 卡面模型徽标。
   *  来源见 modelSource：engine = spawn item 自报（权威）；inherited = 引擎未报，
   *  按 codex「未指定模型 = 继承父模型」语义推断（卡面以 ≈ + 提示区分，不冒充实测）。 */
  model?: string;
  /** 模型来源（见 model 注释）；缺席按 engine 处理。
   *  v2 下 `spawn_agent` 不发公开 item → 卡面模型改由 `thread/list` 的**生效模型**
   *  取证并标 `engine`（引擎权威值）；拉取失败/旧版引擎才回落 `inherited` 推断。 */
  modelSource?: 'engine' | 'inherited' | 'configured';
  /** 引擎侧角色 —— 卡面类别徽标数据源。v1 来自子线程 `thread/started.agentRole`
   *  （v2 该通知不发父连接）；v2 由 `thread/list` 的 `agentRole` 补。 */
  role?: string;
  /** 派发任务书已下发（防重复 upsert）。 */
  taskPromptSent?: boolean;
  /** 任务书已由**引擎权威来源**（rollout 取证）写入 —— 此后不再接受其它来源覆盖
   *  （preview 兜底 / 子线程 user 消息都不如它准）。 */
  taskPromptAuthoritative?: boolean;
  /** 子代理自己的过程流（展开后按主对话同款管线渲染）：条目与 seq 身份、环形
   *  窗口（400）、正文上限（8KB）、尾沿节流（300ms）、进度行节流、结构事件先冲刷
   *  —— 全套收敛在共享件 `../subagentStream`（同一套组装此前在 claude / codex /
   *  KAP / opencode 各写了一遍）。工具结果按 `toolCallId` 就地回填，**不持下标**。 */
  stream: SubagentStream;
}

/** 一帧已解析的引擎入站消息（app-server JSON-RPC）。通知只有 method/params；
 *  带 `id` 的帧是 server request（审批/提问），`ingestEngineFrame` 会返回需要按
 *  JSON-RPC 回写给引擎的响应。 */
export interface CodexInboundFrame {
  method: string;
  params?: Record<string, unknown>;
  /** JSON-RPC id：缺省 = 通知。 */
  id?: number | string;
}

export interface CodexAdapterOptions {
  cwd: string;
  modelId?: string;
  permissionMode?: PermissionMode;
  /** 计划模式独立开关（与权限档正交）：plan 期间沙盒锁 read-only（不动审批轴），
   *  并随 turn/start 下发 collaborationMode 开启 codex 原生 Plan 通道（模型经
   *  <proposed_plan> 产出专属 Plan item，普通正文不再被误判为计划卡）。 */
  planMode?: boolean;
  /** Resume an existing thread instead of starting a new one. */
  resumeThreadId?: string;
  /** 惰性分叉源线程（分支首启时 `thread/fork` 从此线程分叉；见 forkSource 注释）。
   *  与 `resumeThreadId` 互斥 —— 分支首启只有这一条建链路径。 */
  forkFromThreadId?: string;
  /** 惰性分叉的回合锚点（`thread/fork` 的 `lastTurnId`，fork 到该回合含为止）。
   *  父会话回合进行中时必须有值：缺省全量 fork 会复制半截在途回合。 */
  forkFromLastTurnId?: string;
  /** 会话没有客户端历史时恢复失败静默降级（空会话的 rollout 常不存在，报错纯噪音）。 */
  quietResumeFallback?: boolean;
  /** 回合活性看门狗（分钟）：连续无协议事件判僵死并中止；0 = 关，缺省 = 默认 30。 */
  turnTimeoutMin?: number;
  /** 无人值守（赛马角色会话）：自动批准权限/计划请求，防无人应答死锁
   * （对齐 ClaudeAdapter unattended；只读约束由 READONLY_GUARD 提示词承载）。 */
  unattended?: boolean;
  /** Optional explicit path to codex bin/codex.js (settings override). */
  cliEntry?: string;
  /** `-c key=value` 命令行覆盖（零文件写入；MCP 注入 / catalog 补丁 /
   *  developer_instructions / 子代理角色等）。 */
  configOverrideArgs?: string[];
  /** 多根工作区的其余根目录 — 并入 workspace-write 沙盒的额外可写根
   *  （提示注入只让模型「知道」目录，沙盒放行必须走这里）。 */
  extraWritableRoots?: string[];
  /** Model aliases to surface in the model picker. */
  availableModels?: string[];
  /** model_catalog_json 里当前模型的 input_modalities（自动识别文档输入能力）。 */
  modelInputModalities?: string[];
  /** 应用为该引擎各角色配置的模型（slug → model；来自 settings.subagentRoles 投影）。
   *  用途：spawn item 没自报模型、而子线程报了角色（thread/started.agentRole）时，
   *  按角色配置收敛推断值 ——「继承主模型」只是兜底，「角色绑定模型」才是更准的推断。 */
  subagentRoleModels?: Record<string, string>;
  /** 构造期进程注入（测试/外部宿主接缝，与 createTransport/createChannel 同构）。
   *  缺省 = 真实 spawn。注入方必须返回与真实子进程同形的 ChildProcessWithoutNullStreams；
   *  适配器仍自行构造 NdjsonRpc 并跑 initialize/thread 握手（不跳过协议）。 */
  createProcess?: (options: {
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: boolean;
  }) => ChildProcessWithoutNullStreams;
}

/** request_user_input 提问流：一次 server request 可携 1-3 个子问题，
 *  逐问出卡收集，收齐后按 questionId → {answers:[原文]} 回包
 *（codex app-server 0.144+ 协议，与 claude 的 question→string 形态不同）。 */
interface PendingQuestion {
  /** answers map 的键（协议显式 id，非问题原文）。 */
  questionId: string;
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
}

interface PendingQuestionFlow {
  /** onServerRequest 挂起的 Promise resolve（回 {answers} 给引擎）。 */
  resolve: (result: unknown) => void;
  questions: PendingQuestion[];
  answers: Record<string, { answers: string[] }>;
  uiId: string;
  /** 该 flow 开启时的本地回合 id —— registry 的「跨回合不串」判据。 */
  turnId: number;
}

interface PendingApproval {
  resolve: (decision: string) => void;
}

/**
 * 子问题卡索引（requestId `${uiId}#${idx}` → 所属 flow + 序号）。
 *
 * **待答/作答/跳过/结清状态归 `QuestionRegistry`**：这里只回答「这张卡属于哪个
 * flow 的第几问」。`size` / `keys` 都从 registry 的 pending 账派生，`delete` /
 * `clearFlow` 统一落 registry 的 settle —— 不再有第二份可漂移的未答状态
 * （与 claude `ClaudeQuestionSteps` / kimi `KimiQuestionSteps` 同构）。
 */
class CodexQuestionSteps {
  private readonly index = new Map<string, { flow: PendingQuestionFlow; idx: number }>();

  constructor(private readonly registry: QuestionRegistry) {}

  /** 仍在待答的卡数（状态真源在 registry）。 */
  get size(): number {
    return this.registry.pendingCount();
  }

  get(requestId: string): { flow: PendingQuestionFlow; idx: number } | undefined {
    return this.index.get(requestId);
  }

  /** 待答卡 id（取消 / 终态清扫按它逐张结清）。 */
  keys(): IterableIterator<string> {
    return this.registry.pendingIds().values();
  }

  entries(): IterableIterator<[string, { flow: PendingQuestionFlow; idx: number }]> {
    return this.index.entries();
  }

  /** 出卡：绑定 flow 序号 + 在 registry 开卡（同一 pending 卡重复绑定幂等）。 */
  bind(
    requestId: string,
    flow: PendingQuestionFlow,
    idx: number,
    options: readonly PermissionOptionView[],
  ): void {
    const q = flow.questions[idx]!;
    this.registry.open(requestId, {
      options,
      ...(q.header === undefined ? {} : { header: q.header }),
      flowId: flow.uiId,
      turnId: flow.turnId,
    });
    this.index.set(requestId, { flow, idx });
  }

  /** 收卡：注销索引 + 结清（已答卡按答案结算 —— 答案不因收卡丢失）。 */
  delete(requestId: string): boolean {
    this.index.delete(requestId);
    return this.registry.settle(requestId, 'cancelled') !== undefined;
  }

  /** 只注销索引（作答已显式 settle 过；重复 settle 幂等，避免误传口径）。 */
  drop(requestId: string): void {
    this.index.delete(requestId);
  }

  /** 某 flow 的其余在册卡整批注销并结清（跳过/取消 = 整单放弃）。 */
  clearFlow(flow: PendingQuestionFlow): void {
    for (const [requestId, step] of [...this.index]) {
      if (step.flow !== flow) continue;
      this.index.delete(requestId);
      this.registry.settle(requestId, 'cancelled');
    }
  }

  /** 引擎换代 / 适配器重启：索引与状态整代作废（旧代答案不会串到新卡）。 */
  reset(): void {
    this.index.clear();
    this.registry.clear();
  }
}

/** permissionMode（审批轴）× planMode（读写轴）→ codex approvalPolicy + sandbox。
 *  两轴正交：approvalPolicy 只随权限档（default=on-request，其余 never）；
 *  sandbox 由 plan 与档位合成 —— plan 一律 read-only（优先于 yolo），
 *  否则 yolo=danger-full-access、其余 workspace-write。 */
export function resolvePolicies(mode: PermissionMode, plan: boolean): { approvalPolicy: string; sandbox: string } {
  return {
    approvalPolicy: mode === 'default' ? 'on-request' : 'never',
    sandbox: plan ? 'read-only' : mode === 'yolo' ? 'danger-full-access' : 'workspace-write',
  };
}

/** planMode × 当前模型/effort → turn/start 的 collaborationMode（codex 原生协作模式，
 *  app-server 协议 ≤0.144 起、Plan item 与 item/plan/delta ≤0.93 起，支持窗口内无需版本门）。
 *  developerInstructions: null = codex 内置预设（plan.md 指导模型产出 <proposed_plan>；
 *  default.md 显式宣告 plan 指令失效）。协作模式是线程 sticky 设置：plan→default
 *  必须显式下发才能退出，故非 plan 也照常发送（default 预设仅 19 行模式说明，
 *  与 codex TUI 常态一致；config 级 developer_instructions 注入与其叠加不互斥）。
 *  协作模式的 reasoning_effort 优先于 turn/start 顶层 effort 参数 —— 必须随 settings 下发；
 *  注意 settings 是从 codex_protocol::config_types 直接复用的结构体（**snake_case**，
 *  serde 无 rename/alias：Rust 结构体、生成物 schema/typescript/Settings.ts 与
 *  python SDK 的 Settings 类三方同证）。历史上这里写 camelCase 被 serde 静默忽略
 *  → reasoning_effort=null，而协作模式整体优先于顶层 effort，等于 codex 思考档
 *  从未生效（2026-09-16 修复）。
 *  settings.model 为协议必填：modelId 为空（未选模型且 ~/.codex 无默认）返回 undefined，
 *  原生 Plan 通道不开，退回 read-only 沙盒合成形态。 */
export function collaborationModeParam(modelId: string, plan: boolean, effort?: string): Json | undefined {
  if (!modelId) return undefined;
  return {
    mode: plan ? 'plan' : 'default',
    settings: {
      model: modelId,
      reasoning_effort: effort ?? null,
      developer_instructions: null,
    },
  };
}

/** SandboxMode（kebab-case，thread/start 的 `sandbox` 字段）→ SandboxPolicy
 *  的 serde tag（camelCase，thread/settings/update 的 `sandboxPolicy.type`）。
 *  两套命名是 codex 协议的地面真值（app-server-protocol v2 permissions.rs），
 *  混用会反序列化失败被静默吞掉 — 模式热切等于没同步。 */
const SANDBOX_POLICY_TAG: Record<string, string> = {
  'workspace-write': 'workspaceWrite',
  'read-only': 'readOnly',
  'danger-full-access': 'dangerFullAccess',
};

export class CodexAdapter implements EngineAdapter {
  /** steer 被 RPC 接受后，引擎会在真正消费该输入（drain pending input 并产出
   *  userMessage item）时异步确认 —— SessionManager 据此延迟 user.echo。 */
  readonly steerConfirmable = true;
  /** codex model_catalog_json 的输入模态自动识别。当前 codex adapter 还没有
   *  原生文档 part（nativeDocumentExtensions 未声明），所以本方法只供未来
   *  扩展与策略模块统一使用；实际发送仍会走本地文本提取。 */
  modelDocumentExtensions(): ReadonlySet<string> | undefined {
    const modalities = this.opts.modelInputModalities;
    if (!modalities) return undefined;
    const lower = modalities.map((v) => v.toLowerCase());
    if (lower.some((v) => ['pdf', 'document', 'file', 'attachment'].includes(v))) {
      return new Set(['.pdf', '.docx', '.xlsx']);
    }
    return new Set();
  }

  private child: ChildProcessWithoutNullStreams | undefined;
  private rpc: NdjsonRpc | undefined;
  /** spawn 'error' 的原始错误：统一由 start() 抛 EngineStartError，避免适配器卡 + 兜底卡双卡。 */
  private spawnError: Error | undefined;
  private threadId = '';
  private activeCodexTurnId = '';
  /** 已注入、等待引擎确认消费的 client_user_message_id 集合。 */
  private readonly pendingSteerIds = new Set<string>();
  private turnId = 0;
  private disposed = false;
  private modelId: string;
  private mode: PermissionMode;
  private plan: boolean;
  private turnDone: (() => void) | undefined;
  /** 活性看门狗：回合内连续 N 分钟零协议事件判僵死（interrupt 唤回→杀树）。 */
  private readonly turnWatchdog: TurnWatchdog;
  /** 本进程死于看门狗强杀：exit 走静默收尾（火灾时已报错，不重复）。 */
  private watchdogKilling = false;
  /** 引擎自发回合（goal continuation / compact / review）进行中标记 —
   *  这类回合不经 prompt() 发起，此前完全隐身：状态不推进、结束事件被吞，
   *  UI 会卡在「执行中/等待授权」且中止看似无效。 */
  private backgroundTurnActive = false;
  private backgroundCodexTurnId = '';
  /** 中止点在 turn id 未就绪的空窗期（turn/start 响应未回）— 记账，
   *  id 一到立即补发 turn/interrupt，否则那一下停止等于白点。 */
  private cancelRequested = false;
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  /** 引擎 JSON-RPC request id（number|string 统一成字符串）→ 本端卡 id。
   *  引擎的 `serverRequest/resolved` 只回 RPC id（本端自己的 requestId 它不知道），
   *  审批被其它路径（Guardian/自动审阅/并发客户端）结算时靠这张表收卡。 */
  private readonly rpcRequestIds = new Map<string, string>();
  /** 已上屏的引擎告警文案（`method:summary`）—— 同一会话只报一次。 */
  private readonly surfacedWarnings = new Set<string>();
  /** Guardian 审查线程 id（`source.subAgent.other === "guardian"`）—— 引擎内部审批
   *  回放线程，绝不渲染为子代理卡。learn 到即整线程忽略后续通知（与 codex 自身口径
   *  一致：TUI 拒绝 resume 该类线程、state DB 的 recent 列表按同一 source 字面量排除，
   *  state/src/runtime/threads.rs）。 */
  private readonly guardianThreads = new Set<string>();
  /** request_user_input 提问流（uiId → flow）。 */
  private readonly questionFlows = new Map<string, PendingQuestionFlow>();
  /** 提问卡状态机（内核件 `lifecycle/questionRegistry`）：待答 / 作答 / 跳过 / 结清的
   *  **唯一真源**。清账点与 claude/kimi 对齐：作答 · 显式跳过 · 取消 · dispose ·
   *  回合终态 · 换代（spawn）· 进程代际终结。 */
  private readonly questions = new QuestionRegistry();
  /** 逐问出卡的步骤索引（`${uiId}#${idx}` → flow+idx）—— 只做 flow 归属，不存未答状态。 */
  private readonly questionSteps = new CodexQuestionSteps(this.questions);
  private readonly stderrTail: string[] = [];
  /** 最近一次补全的 token 明细（thread/tokenUsage `last`）— 仅用于
   *  contextUsed/contextMax；回合统计按 `total` 差值累计（见下）。 */
  private lastTurnUsage: UsageInfo | undefined;
  /** thread 级累计 token（`total` 最新快照，跨回合单调递增）。 */
  private latestTotalUsage: UsageBreakdown | undefined;
  /** 本回合开始时的 `total` 基线 — 与结束时的差值 = 整回合全部 API 调用之和。 */
  private turnUsageBaseline: UsageBreakdown | undefined;
  /** 本回合的 API 调用计数 — 每次补全完成都会推一条带 `last` 的
   *  tokenUsage 更新，逐条累计即真实请求数（仅 prompt 回合）。 */
  private turnApiCalls = 0;
  private turnStartedAt = 0;
  /** 回合内"非 API"区间（工具执行 / 等待审批）的并集累计 ms — 供
   *  apiDurationMs（LLM 耗时类指标）扣除；t/s 的分母改由 SessionManager
   *  跟踪的 outputDurationMs（纯输出流耗时）承担。 */
  private turnBusyMs = 0;
  private busySince = 0;
  private readonly busyKeys = new Set<string>();
  /** 最近一份 goal 快照 — GoalBar/完成公告的数据源；complete 时置 null
   *  （公告由渲染层发；引擎 DB 里的 complete 残留行由 setGoal 先 clear 兜掉）。 */
  private lastGoal: GoalInfo | null = null;
  /** setGoal replace 进行中 —— 窗口内 thread/goal/cleared 通知要吞掉（防 GoalBar 闪烁）。 */
  private replacingGoal = false;
  /** background 回合的本地回合号 — turn.started 时自增分配，结束按它发
   *  turn.ended（不能读 this.turnId：竞态下它已是排队 prompt 回合的号）。 */
  private backgroundLocalTurnId = 0;
  /** background 回合是 compact（compact() 自记，不发 showStats 统计行）。 */
  private backgroundIsCompact = false;
  /** compact() 已调用、对应 background 回合未开始的待消费标记（带时间戳：
   *  超窗未消费即作废 —— 引擎吞掉请求时不误标下一个 goal 续跑回合）。 */
  private compactPending = false;
  private compactPendingAt = 0;
  /** background 回合开始时的 `total` 基线 — 结束差值 = 该回合 token
   *  （独立变量，不与 prompt 回合的 turnUsageBaseline 互相污染）。 */
  private bgUsageBaseline: UsageBreakdown | undefined;
  /** background 回合的 API 调用计数（tokenUsage 推送逐条累计）。 */
  private bgApiCalls = 0;
  /** 上一次上报的上下文占用（token）— 压缩前后对比用。 */
  private lastContextUsed = 0;
  /** 压缩开始时的占用快照 + 待回填的压缩行 id（真实释放量要等压缩后的 tokenUsage）。 */
  private compactBeforeUsed: number | undefined;
  private compactReportId: string | undefined;
  /** 压缩卡原卡 id（进行/完成帧共用同一 item id）—— 完成帧缺失时兜底收尾仍更新原卡。 */
  private compactCardId: string | undefined;
  /** 压缩回合的本地回合号 —— 回填/兜底帧统一挂它（不随消费它的新回合漂移）。 */
  private compactLocalTurnId: number | undefined;
  /** 压缩卡是否已收尾（完成帧或兜底帧已发）—— 防兜底重复覆盖真实结果。 */
  private compactCardSettled = false;
  /** 看门狗火警台账（按回合记 `this.turnId`，回合收尾消费后清）。
   *  契约 349：看门狗中止必须判 `failed` —— `cancel()` 会把「用户停止」的旗标
   *  一并置真，单看旗标会把 error 回合误收成「未发生压缩」（同 OMP 的
   *  `watchdogFiredTurnId` 口径）。 */
  private watchdogFiredTurnId: number | undefined;
  /** 活子代理线程（agentThreadId → 卡片视图）— 多代理事件分流目标。 */
  private readonly subagentCards = new Map<string, SubagentCard>();
  /** 主工具卡状态机（内核件 `lifecycle/toolCardRegistry`）：开卡 upsert、终态只能 settle
   *  （content 逐键 merge，开卡结构在终态帧里结构性不会丢）。只接 commandExecution /
   *  fileChange / mcpToolCall / webSearch 四类主工具卡；子代理卡、collab 卡、压缩卡、
   *  plan 各有自己的整卡构造语义，本轮不动。
   *  清账点与 claude/kimi 对齐：spawn（start）· dispose · prompt 回合起点（runTurn）。 */
  private readonly toolCards = new ToolCardRegistry();
  /** 角色 → 应用配置模型（构造期注入；codex 的角色模型随 spawn 参数固化，运行期不改）。 */
  private readonly roleModels: Record<string, string> = {};
  /** 已收卡子代理的 token 与 API 调用累计 —— 下一个回合结算（prompt 或
   *  background）时并入该行统计后清零（对齐 kimi KAP 子代理 stats 并入口径）。
   *
   *  **按子代理模型分账**（`''` = 引擎未报模型）：子代理常跑在与主线程不同的
   *  模型上（app 支持逐角色配子代理模型，spawn item 自带 `model`），只并总量会把
   *  子代理的 token 记到主模型名下 —— 用户 2026-09-21 报的「子代理模型在总计里
   *  查无此行」正是这个形态。未报模型的条目只进总量、不成段（统计侧残差规则
   *  把它归到行模型，绝不丢账）。 */
  private pendingSubagentByModel = new Map<string, { b: UsageBreakdown; calls: number }>();

  /** 待结算池的合计视图（总量 = Σ 各模型条目，与 `TurnUsageAccumulator` 同构）。 */
  private pendingSubagentTotal(): { b: UsageBreakdown | undefined; calls: number } {
    let b: UsageBreakdown | undefined;
    let calls = 0;
    for (const v of this.pendingSubagentByModel.values()) {
      b = addBreakdown(b, v.b);
      calls += v.calls;
    }
    return { b, calls };
  }

  /** 待结算池的**分账段**（只取有模型名的条目；空模型名 = 未报，由统计侧兜）。 */
  private pendingSubagentSegments(): UsageModelSegment[] | undefined {
    const named = [...this.pendingSubagentByModel]
      .filter(([model]) => model !== '')
      .map(([model, v]) => ({ model, breakdown: v.b, calls: v.calls }));
    return named.length ? modelSegments(named) : undefined;
  }
  /** 后台子代理挂起账本（降级收账模式）：codex 的后台任务形态 = collab v2
   *  spawn_agent 异步子代理 —— 回合内 spawn 立即返回，父回合结束后子代理
   *  仍跑；子代理达 final status 时引擎向父线程投递完成通知消息，父线程
   *  空闲则自起接续回合消费（0.146.0 包源 wait_agent/followup_task 工具
   *  描述实证）。拿不准故不开 pending 通道：只记 alive —— started 嗅探计数
   *  （countBackgroundAgent）、观测到终态即减记（releaseBackgroundAgent：
   *  SubAgentActivity completed/interrupted 与子线程 turn/completed），
   *  新回合起跑清零是兜底（settleBackgroundLedgerOnTurnStart）。
   *  只增不减曾在「父回合内 wait_agent 消费完子代理结果」时假阳性 —— 接续
   *  回合不会到来，完成语义与赛马角色回合被永久挂起（2026-09-11 初审死锁）。
   *  unified exec 的 background terminals 不入账：协议面无退出推送，结果
   *  靠模型回合内 write_stdin 轮询，无「完成自起接续回合」形态。
   *  计数 + key 去重 + 广播快照收敛在共享件 `../backgroundLedger`（同一类坑在
   *  claude / KAP / opencode 各写了一遍，见其模块头）。 */
  private readonly bg = new BackgroundLedger(
    {
      emit: (s) => this.emit({ type: 'background.status', ...s }),
      log: (message, fields) => log.info('engine.codex', message, fields),
    },
    // retiredMax: 0 = 关闭 tombstone：codex 的终态是按线程 id 锚定的**真**终态，
    // 出位即意味着该线程确实结束了 —— 同 id 再来就是一次新的子代理，必须重新计数
    // （`releaseBackgroundAgent` 的既有契约）。tombstone 留给终态锚不实的引擎
    // （claude/opencode 的嗅探 / 注入文本路径），见共享件 opts 注释。
    { retiredMax: 0 },
  );
  /** 当前 thread 已判定的 multi-agent 版本（v1/v2 专有协作工具首次出现时
   *  回填；spawn_agent/wait_agent 两版共用，不参与判定）。 */
  private curMultiAgentVersion: CodexMultiAgentVersion | undefined;

  /** 子代理元数据取证（v2 专用）：`thread/list` 的**单次在途** Promise。
   *  一个回合 spawn N 个子代理只发一条 `thread/list`（不是每线程一条）；
   *  在途期间的后续触发复用同一 Promise（去重不丢：响应回来时按当时在册的卡统一回填）。 */
  private subagentMetaFetch: Promise<void> | undefined;
  /** 已取证过的子线程 id —— 每个子线程只拉一次、rollout 只读一次。 */
  private readonly subagentMetaDone = new Set<string>();
  /** 分页游标（每轮 `fetchSubagentMeta` 从首页起，逐页推进到空/到顶）。 */  private subagentMetaCursor = '';
  /** 在途期间又有新子线程需要取证（**按线程 id 记欠账**，收尾逐个补跑）——
   *  防「第二批被静默丢弃」。用集合而非布尔：补跑必须重放**欠账的那些 id**，
   *  而不是「发起本次 fetch 的那个」（它成功时必然已进 `done` → 补跑立即早退）。 */
  private readonly subagentMetaPending = new Set<string>();

  constructor(
    private readonly opts: CodexAdapterOptions,
    private readonly emit: EngineEventSink,
  ) {
    this.modelId = opts.modelId ?? '';
    Object.assign(this.roleModels, opts.subagentRoleModels ?? {});
    this.mode = opts.permissionMode ?? 'default';
    this.plan = opts.planMode === true;
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN,
      (min) => this.onTurnWatchdogFire(min),
      () => this.onTurnWatchdogKill(),
    );
  }

  // ------------------------------------------------------------ lifecycle

  async start(): Promise<{ engineSessionId: string }> {
    this.emit({ type: 'session.status', status: 'starting' });
    // （重）启动即归零并广播 — 降级账本观测不到 terminated，重启是唯一的
    // 自愈点，渲染层据此清掉可能残留的后台派生态。
    this.resetBackgroundLedger();
    // 新一代 app-server 的 item.id 空间与旧代无关：主工具卡状态机随 spawn 作废
    // （对齐 claude/kimi 的 start() 清账点；跨代迟到终态走 openAndSettle 单帧兜底）。
    this.toolCards.clear();
    // 换代：旧代提问卡已不可能再作答 —— 未答结清为 cancelled（旧进程已死/将被
    // 替换，回包无处可写），随后 registry 整代作废（旧答案绝不串到新进程的卡上）。
    this.settleOpenQuestions('cancel', { resolveFlows: false });
    this.questionSteps.reset();
    // 路由覆盖是 root 级 `-c` 参数，必须排在 app-server 子命令之前。
    const spec = resolveCodexCli(
      // features.default_mode_request_user_input：放开 Default 模式下的
      // request_user_input 工具（0.146 起仅 Plan 模式免 flag；旧版无此键，-c 无害）。
      [
        ...(this.opts.configOverrideArgs ?? []),
        '-c',
        'features.default_mode_request_user_input=true',
        ...this.writableRootsArgs(),
        'app-server',
      ],
      this.opts.cliEntry,
    );
    const child = (this.child = this.opts.createProcess
      ? this.opts.createProcess({
          command: spec.command,
          args: spec.args,
          cwd: this.opts.cwd,
          env: codexSpawnEnv(spec.managedRoot),
          shell: spec.shell ?? false,
        })
      : spawnCodexProcess(spec, this.opts.cwd));
    log.info('engine.codex', 'engine spawned', {
      command: spec.command,
      args: spec.args.join(' '),
      cwd: this.opts.cwd,
      pid: child.pid,
      resumed: !!this.opts.resumeThreadId,
      // args 串会被 sanitize 截断（500 字符），注入的 MCP server 名走结构化短字段。
      mcpServers: mcpServerNamesFromCodexArgs(spec.args),
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => {
      for (const line of d.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 60) this.stderrTail.shift();
      }
    });
    child.on('exit', (code, signal) => {
      this.rpc?.close('engine exited');
      if (this.disposed) return;
      // 进程代际终结：提问卡已不可能再作答 —— registry 显式结清（未答 → cancelled），
      // 绝不留 pending。不 resolve flow：连接已死、回包无处可写（`rpc.close` 已
      // 清空挂起请求，Promise 随连接丢弃不会悬挂宿主状态）。
      this.settleOpenQuestions('cancel', { resolveFlows: false });
      // 看门狗强杀的预期退出：火灾时已报错，静默收尾回合；adapter 由
      // SessionManager 按 engine-exited 重建（thread/resume 续接，上下文不丢）。
      if (this.watchdogKilling) {
        this.watchdogKilling = false;
        this.child = undefined;
        log.warn('engine.codex', 'engine killed by turn watchdog', { code, signal: signal ?? 'none', pid: child.pid });
        if (this.turnDone) {
          this.emit({ type: 'turn.ended', turnId: this.turnId, stopReason: 'error', backgroundPending: this.bg.hasPending() });
          this.turnDone();
        }
        this.emit({ type: 'session.status', status: 'error', detail: 'engine-exited' });
        return;
      }
      log.warn('engine.codex', 'engine exited unexpectedly', {
        code,
        signal: signal ?? 'none',
        pid: child.pid,
        stderrTail: this.stderrTail.slice(-8).join(' | '),
      });
      this.emit({
        type: 'error',
        source: 'engine',
        // 语言无关的分类输入：中文文案「进程意外退出」不含英文 `process exited`，
        // 也不含中文表里的 `进程退出` 子串 → 不带上 code 就会中英文判定相反。
        code: 'process exited unexpectedly',
        message: `${L('codex 进程意外退出', 'codex process exited unexpectedly')} (code=${code} signal=${signal ?? 'none'})\n${this.stderrTail.slice(-8).join('\n')}`,
      });
      // 进行中回合随进程死亡终结：补发收尾（此前 runTurn 的 await done 永久悬挂）。
      if (this.turnDone) {
        this.emit({ type: 'turn.ended', turnId: this.turnId, stopReason: 'error', backgroundPending: this.bg.hasPending() });
        this.turnDone();
      }
      this.emit({ type: 'session.status', status: 'error', detail: 'engine-exited' });
    });
    child.on('error', (err) => {
      if (this.disposed) return;
      log.error('engine.codex', 'engine spawn failed', { command: spec.command }, err);
      this.spawnError = err;
      this.rpc?.close('spawn failed');
      this.emit({ type: 'session.status', status: 'error', detail: 'spawn-failed' });
    });

    this.rpc = new NdjsonRpc(
      child.stdin,
      child.stdout,
      // 直接 bind 而非箭头闭包：`onServerRequest` 的第三参（JSON-RPC id）必须原样
      // 透传，闭包少写一个参数会让登记表永远为空（收卡静默失效，2026-10-27 实测）。
      this.onNotification.bind(this),
      this.onServerRequest.bind(this),
    );
    if (this.spawnError) {
      throw codexSpawnError(this.spawnError, spec.command, spec.args);
    }

    try {
      await withTimeout(
        this.rpc.request('initialize', {
          clientInfo: { name: 'cyberslots', title: 'CyberSlots', version: '0.1.0' },
          // thread/settings/update（setMode 热同步线程策略）属实验面 API，需显式 opt-in。
          capabilities: { experimentalApi: true },
        }),
        INIT_TIMEOUT_MS,
        timeoutMsg('codex initialize', INIT_TIMEOUT_MS),
      );
    } catch (err) {
      const spawnError = this.spawnError as Error | undefined;
      if (spawnError) {
        throw codexSpawnError(spawnError, spec.command, spec.args);
      }
      throw err;
    }
    this.rpc.notify('initialized');

    const policies = resolvePolicies(this.mode, this.plan);
    const threadParams: Json = {
      cwd: this.opts.cwd,
      approvalPolicy: policies.approvalPolicy,
      sandbox: policies.sandbox,
    };
    // 多根工作区的原生通道（codex ≥ 0.144 实验字段，需 experimentalApi，上面
    // initialize 已开）：替换语义，必须含 cwd。旧版 codex 不认识此字段会
    // 静默忽略 — 那时靠 spawn 级 `-c writable_roots` 覆盖兑底（两者等效）。
    const extraRoots = this.opts.extraWritableRoots ?? [];
    if (extraRoots.length) threadParams.runtimeWorkspaceRoots = [this.opts.cwd, ...extraRoots];
    if (this.modelId) threadParams.model = this.modelId;

    const thread = this.opts.resumeThreadId
      ? await this.openResume(this.opts.resumeThreadId, threadParams)
      : this.opts.forkFromThreadId
        ? await this.openFork(this.opts.forkFromThreadId, this.opts.forkFromLastTurnId, threadParams)
        : await this.openThread('thread/start', threadParams);
    this.threadId = thread;

    this.emitModels();
    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    this.emit({ type: 'session.status', status: 'idle' });
    return { engineSessionId: this.threadId };
  }

  /** 多根工作区 → `-c sandbox_workspace_write.writable_roots=[...]` 覆盖。
   *  值按 TOML 数组拼，元素走 tomlScalar（literal string 优先，反斜杠不转义）——
   *  codex 0.146.0 对数组内 basic string 的 `\\` 转义有解析回归，JSON.stringify
   *  产出的 `"C:\\foo"` 会触发 `expected a sequence`，与 mcp_servers.*.args 同因。
   *  danger-full-access / read-only 下无害（只影响 workspace-write 策略构造）。 */
  private writableRootsArgs(): string[] {
    const roots = this.opts.extraWritableRoots ?? [];
    if (!roots.length) return [];
    return ['-c', `sandbox_workspace_write.writable_roots=[${roots.map((r) => tomlScalar(r)).join(',')}]`];
  }

  /** 惰性分叉执行（**分支自己的进程**首启时调用，见 forkSource 的注释）。
   *
   *  与 `thread/start` 共用同一份 threadParams（探针 v8 实测：fork 接受同形参数，
   *  含 `runtimeWorkspaceRoots`，需 initialize 已开 experimentalApi —— 本适配器已开）。
   *  `excludeTurns: true` 只减响应载荷、不动 fork 出的历史（探针 v7 实测），
   *  省掉整段历史的 IPC 搬运。
   *
   *  ID 定位失败时先经官方 `thread/list` 取 rollout 路径重试（0.165 实测可恢复），
   *  仍失败才回落 `thread/start` 全新线程并置 `resumeDowngraded` —— 主进程据此补种历史
   *  （分支此刻引擎侧白纸，本地有完整历史；不补就是无声失忆）。与 claude 的
   *  resume 缺失降级同一口径：**降级 + 如实告知**，绝不静默。 */
  private async openFork(sourceThreadId: string, lastTurnId: string | undefined, threadParams: Json): Promise<string> {
    try {
      return await forkThreadWithRecovery(this.requireRpc(), sourceThreadId, lastTurnId, threadParams, INIT_TIMEOUT_MS);
    } catch (err) {
      // 被拒（-32601 由 rpc 层入账 rejected-method）与源缺失同路：分支必须可用，降级补种。
      const reason = errorMessage(err);
      log.warn('engine.codex', 'lazy fork failed — falling back to a fresh thread with seeded history', {
        sourceThreadId,
        lastTurnId,
        reason,
      });
      this.emit({
        type: 'error',
        source: 'engine',
        transient: false,
        code: 'fork source not found',
        message: L(
          `无法从主对话分叉（引擎侧源记录不可用），已新建独立会话并把本地历史重播为上下文。`,
          `Could not fork from the main conversation (the engine-side source is unavailable). Started an independent session with local history replayed as context.`,
        ),
      });
      const started = await this.openThread('thread/start', threadParams);
      this.emit({ type: 'session.meta', patch: { resumeDowngraded: true } });
      return started;
    }
  }

  /** `thread/resume`：默认走**廉价路径**（`excludeTurns: true`）。
   *
   *  背景（2026-10-27 对齐 codex 0.165）：app-server 已弃用「恢复即全量历史」
   *  —— 不带 `excludeTurns` 时每次恢复都把整段 rollout 的 turns/items 塞进一条
   *  JSON-RPC 响应行，本端只取 `thread.id` 就丢弃（长会话可达数 MB，而 stdout
   *  单行上限 8 MiB，超了整行被帧器丢弃 → 恢复超时后降级为全新线程）；引擎还会
   *  补一条 `deprecationNotice` 提示改法。
   *
   *  唯一副作用：`thread/tokenUsage` 的**恢复补发帧**在 app-server 里的条件是
   *  `include_turns || paginated_resume`（thread_processor.rs），即 legacy 线程
   *  （0.164 前创建、`historyMode:'legacy'`）只有带 turns 才补发。故响应显示
   *  legacy 时再补一趟全量 resume —— 分页线程（0.164+ 新建默认）仍是一趟廉价恢复，
   *  恢复后的上下文环（契约 264）在两种线程上都保住。 */
  private async openResume(threadId: string, threadParams: Json): Promise<string> {
    const capture: { thread?: Json } = {};
    const id = await this.openThread('thread/resume', { threadId, excludeTurns: true, ...threadParams }, capture);
    const historyMode = capture.thread?.historyMode == null ? '' : String(capture.thread.historyMode);
    // 降级（thread/start）与分页线程都不需要第二趟。
    if (historyMode !== 'legacy' || id !== threadId) return id;
    try {
      await withTimeout(
        this.requireRpc().request('thread/resume', { threadId: id, ...threadParams }),
        INIT_TIMEOUT_MS,
        timeoutMsg('thread/resume', INIT_TIMEOUT_MS),
      );
      log.info('engine.codex', 'legacy thread resumed with full history for usage replay', { threadId: id });
    } catch (err) {
      // 不降级会话：thread 已恢复；上下文环退回落库种子（SessionManager.seedUsageOnStart）。
      log.warn('engine.codex', 'legacy thread usage replay resume failed', { threadId: id, reason: errorMessage(err) });
    }
    return id;
  }

  private async openThread(method: string, params: Json, capture?: { thread?: Json }): Promise<string> {
    try {
      const res = await withTimeout(this.rpc!.request<Json>(method, params), INIT_TIMEOUT_MS, timeoutMsg(method, INIT_TIMEOUT_MS));
      const thread = res.thread as Json | undefined;
      if (capture) capture.thread = thread;
      const id = String(thread?.id ?? '');
      if (!id) throw new Error(L(`${method} 未返回 thread id`, `${method} returned no thread id`));
      return id;
    } catch (err) {
      if (method === 'thread/resume') {
        // 空会话不弹红色报错 — 无上下文可丢，降级对用户无感。
        // 「no rollout found」同理静默：该 thread 在 codex 侧从未跑过一轮
        //（thread/start 不落 rollout，首轮回合才写）——fork/切引擎后零轮次
        // 的会话每次打开都会命中，codex 侧本无上下文可丢，降级无损。
        const noRollout = /no rollout found/i.test(errorMessage(err));
        if (noRollout) {
          log.info('engine.codex', 'thread/resume: no rollout (zero-turn thread), starting fresh', {
            resumeThreadId: params.threadId as string | undefined,
          });
        }
        if (!this.opts.quietResumeFallback && !noRollout) {
          this.emit({
            type: 'error',
            source: 'engine',
            message: `${L('线程恢复失败，已新建线程继续', 'Thread resume failed — started a new thread to continue')}: ${errorMessage(err)}`,
          });
        }
        const { threadId: _drop, excludeTurns: _dropExclude, ...rest } = params;
        return this.openThread('thread/start', rest);
      }
      if (method === 'thread/start' && /No models are available/i.test(errorMessage(err))) {
        throw new EngineStartError(
          {
            source: 'engine',
            cause: 'engine-config',
            impact: 'blocking',
            phase: 'handshake',
            code: 'codex.no-models',
          },
          L('Codex 无法创建会话：没有可用模型', 'Codex could not create a session: no models available'),
        );
      }
      throw err;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    // 会话销毁：主工具卡状态机同组作废（dispose 不广播收卡，与 subagent 卡同口径；
    // 对齐 claude/kimi 的 dispose 清账点）。
    this.toolCards.clear();
    this.turnWatchdog.disarm();
    this.pendingSteerIds.clear();
    for (const card of this.subagentCards.values()) {
      // 会话销毁路径不 emit（对齐「不广播」口径），只停掉转录尾沿 / 进度行定时器。
      card.stream.cancel();
    }
    this.subagentCards.clear();
    this.guardianThreads.clear();
    for (const [id, pending] of this.pendingApprovals) {
      pending.resolve('cancel');
      this.pendingApprovals.delete(id);
    }
    this.rpcRequestIds.clear();
    this.surfacedWarnings.clear();
    // 提问流同样清账：空 answers = 未作答（引擎侧不卡死）。
    for (const flow of this.questionFlows.values()) flow.resolve({ answers: {} });
    this.questionFlows.clear();
    // dispose 出口：未答问题显式结清（cancelled），不留 pending；随后整代作废
    // （dispose 不广播收卡，与工具卡 / 子代理卡同口径）。
    this.questions.settleOpen('dispose');
    this.questionSteps.reset();
    // 子代理取证账本清空：`disposed` 标记已挡住后续回填（在途 Promise 回来即早退），
    // 这里只释放引用（跨代复用同一 adapter 实例的场景不存在，但保持状态自洽）。
    this.subagentMetaDone.clear();
    this.subagentMetaPending.clear();
    this.rpc?.close('disposed');
    // 树杀：孙进程继承了 SingletonLock 句柄，残留会堵死下次启动。
    // 必须等旧进程死透再返回：taskkill 是异步派单，热重启（合流回源/工作区
    // 变更/迁移）紧跟着就重 spawn，旧进程仍持有的 codex sqlite 状态库锁会让
    // 新进程启动即败（failed to initialize sqlite state runtime, code=1）。
    const child = this.child;
    if (child) {
      killEngineTree(child);
      await awaitEngineTreeExit(child);
    }
    this.child = undefined;
    this.rpc = undefined;
  }

  // ------------------------------------------------ external frame ingress

  /** 绑定一个已存在的引擎线程（会话恢复 / 外部接管连接 / 回放已解析帧）。
   *  `start()` 自行建立的线程无需调用；绑定后该 threadId 的通知按父回合处理，
   *  其它线程仍走子代理分流 —— 与连接内线程 id 的既有判定是同一条路径。 */
  bindThread(threadId: string): void {
    const id = threadId.trim();
    if (!id) throw new Error('CodexAdapter.bindThread: threadId must not be empty');
    this.threadId = id;
  }

  /** 喂入一帧**已解析**的引擎入站消息（JSON-RPC）。
   *
   *  通知走与 `NdjsonRpc` 回调完全相同的 `onNotification` 路由；带 `id` 的
   *  server request 走 `onServerRequest`，返回需由调用方按 JSON-RPC 回写给引擎的
   *  响应 Promise。本方法只覆盖「帧已经解析」这一种接入形态（不解析 NDJSON、不写
   *  socket），因此不会绕过审批 / 提问 / 回合生命周期状态机。
   *
   *  已销毁的适配器静默丢弃入站帧（与传输层关闭后的行为一致）：外部接缝不得在
   *  `dispose()` 之后重新唤起事件流。 */
  ingestEngineFrame(frame: CodexInboundFrame): Promise<unknown> | void {
    if (this.disposed) return;
    const params: Json = frame.params ?? {};
    if (frame.id !== undefined) return this.onServerRequest(frame.method, params, frame.id);
    this.onNotification(frame.method, params);
  }

  // ------------------------------------------------------------- actions

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    // 空文本 item 有毒：上游 API 对空 text content 一律 400
    //（探针实测 text content is empty）—— 正文空白且有附件时不发文本块。
    const input: Json[] = [];
    if (text.trim()) input.push({ type: 'text', text });
    for (const path of attachments ?? []) {
      // 图片白名单对齐 provider 可消化格式（bmp 不在列 —— API 会拒且坏图
      //  污染会话历史；bmp 退化路径文本，交给引擎 view_image 类工具）。
      // 契约 465：读不出内联数据的图片（缺失/无权限）也必须降级为路径注记，
      // 不能只按扩展名下 localImage —— 上游会因路径不存在拒绝整份输入。
      if (/\.(png|jpe?g|gif|webp)$/i.test(path) && isReadableFile(path)) {
        input.push({ type: 'localImage', path });
      } else {
        input.push({ type: 'text', text: `[附件] ${path}` });
      }
    }
    await this.runTurn(input, effort);
  }

  /** 原生技能注入回合：{type:'skill'} 输入项 — codex core 直读 SKILL.md
   *  全文注入（<skill> 片段），与 TUI $mention 等效；技能无参数语义，
   *  用户参数按 TUI 习惯以 `$name args` 文本随行。 */
  async promptSkill(name: string, path: string, args: string): Promise<void> {
    const input: Json[] = [
      { type: 'skill', name, path },
      { type: 'text', text: args ? `${name} ${args}` : `${name}` },
    ];
    await this.runTurn(input, undefined);
  }

  /** 共享回合生命周期：turn/start → turn/completed（prompt 与 promptSkill 共用）。 */
  private async runTurn(input: Json[], effort?: string): Promise<void> {
    const rpc = this.requireRpc();
    const turnId = ++this.turnId;
    // 新回合起点清主工具卡状态机（同 claude/kimi）：上一回合仍在途的卡若在本回合
    // 迟到终态，`settleToolCard` 走 openAndSettle 单帧兜底（不丢卡）；这里清空只防
    // 跨回合 item.id 空间与状态无界增长。
    this.toolCards.clear();
    this.lastTurnUsage = undefined;
    this.turnUsageBaseline = this.latestTotalUsage;
    this.turnApiCalls = 0;
    this.turnBusyMs = 0;
    this.busyKeys.clear();
    this.turnStartedAt = Date.now();
    this.emit({ type: 'turn.started', turnId });
    // 收账：新回合起跑即对 bgAlive 清零（引擎串行保证此前后台结果已被接续
    // 回合消费；仍活着的也只能放弃跟踪 —— 永久挂起会把完成通知抑制到死）。
    // 刻意在 turn.started 之后：drain 路径 B「无活跃回合」不命中，延迟语义
    // 留到本回合收尾走路径 A（对齐 kimi ACP settle 调用点次序）。
    this.settleBackgroundLedgerOnTurnStart();
    this.emit({ type: 'session.status', status: 'running' });

    const policies = resolvePolicies(this.mode, this.plan);
    const params: Json = {
      threadId: this.threadId,
      input,
      approvalPolicy: policies.approvalPolicy,
    };
    if (this.modelId) params.model = this.modelId;
    if (effort) params.effort = effort;
    // codex 原生协作 Plan 模式：plan 开关随回合下发（线程 sticky，plan→default
    // 必须显式下发退出）；effort 由 settings.reasoning_effort 承载（优先于顶层 effort）。
    const collaborationMode = collaborationModeParam(this.modelId, this.plan, effort);
    if (collaborationMode) params.collaborationMode = collaborationMode;

    try {
      const done = new Promise<void>((resolve) => {
        this.turnDone = resolve;
      });
      this.turnWatchdog.arm();
      const res = await rpc.request<Json>('turn/start', params);
      const turn = res.turn as Json | undefined;
      this.activeCodexTurnId = String(turn?.id ?? '');
      this.flushPendingCancel();
      await done; // resolved by turn/completed
    } catch (err) {
      this.emit({ type: 'error', turnId, source: classifyError(err), message: errorMessage(err) });
      this.emit({ type: 'turn.ended', turnId, stopReason: 'error', backgroundPending: this.bg.hasPending() });
    } finally {
      this.turnWatchdog.disarm();
      this.turnDone = undefined;
      this.activeCodexTurnId = '';
      this.cancelRequested = false;
      if (!this.disposed) this.emit({ type: 'session.status', status: 'idle' });
    }
  }

  /** 看门狗火灾 = 引擎连续 min 分钟零协议输出（子代理线程流量也算活性）。
   *  turn/interrupt 无超时（僵死时调用自身会挂）→ fire-and-forget；
   *  宽限未收尾由 onTurnWatchdogKill 杀树。 */
  private onTurnWatchdogFire(min: number): void {
    if (!this.turnDone) return;
    log.warn('engine.codex', 'turn watchdog fired — no protocol activity', { idleMin: min, turnId: this.turnId, pid: this.child?.pid });
    this.emit({
      type: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L(`codex 回合无响应（${min} 分钟无活动），已发送中断信号`, `codex turn unresponsive (no activity for ${min} min) — interrupt sent`),
      // 看门狗中止 ≠ 用户主动停止（文案含「中断」会命中 NEVER_RETRY）：显式声明瞬时。
      code: 'watchdog-idle-timeout',
      transient: true,
    });
    // 按回合记录火警（契约 349）：`cancel()` 会把「用户停止」的旗标一并置真，
    // 无此标记则压缩卡的兜底收尾无法把它与「用户主动停止」区分开。
    this.watchdogFiredTurnId = this.turnId;
    void this.cancel().catch(() => undefined);
  }

  private onTurnWatchdogKill(): void {
    if (!this.turnDone || !this.child) return;
    log.warn('engine.codex', 'interrupt failed to recover the turn — killing engine tree', { pid: this.child.pid });
    this.emit({
      type: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L('codex 中断无效，已强制结束引擎进程（下次发消息自动恢复会话）', 'codex interrupt ineffective — engine killed (session auto-resumes on next message)'),
      code: 'watchdog-kill-escalated',
      transient: true,
    });
    this.watchdogKilling = true;
    killEngineTree(this.child);
  }

  async cancel(): Promise<void> {
    // 先取消挂起的审批：中断时若还挂着 approval，引擎可能停在等待授权上，
    // turn/interrupt 也救不回（「停止没反应」的另一形态）。answerPermission(undefined)
    // 走既有 cancel 决策 + permission.resolved 收尾。
    for (const requestId of [...this.pendingApprovals.keys()]) this.answerPermission(requestId);
    // 提问卡同理（answerPermission(undefined) → 整单空 answers 收尾）。
    for (const requestId of [...this.questionSteps.keys()]) this.answerPermission(requestId);
    // 级联中断活子代理线程：它们的回合挂在各自线程上，父线程 interrupt 波及不到
    //（放在早退分支之前 —— 父 turn id 空窗期子代理照样要停）。
    this.interruptSubagents();
    if (!this.activeCodexTurnId) {
      // 回合在跑但 turn id 还没到（排队消息刚派发/自发回合刚起步）：
      // 记账等 id 到达后补发中断 — 此前直接 return，停止点了等于没点。
      if (this.turnDone || this.backgroundTurnActive) this.cancelRequested = true;
      return;
    }
    this.cancelRequested = false;
    await this.requireRpc().request('turn/interrupt', {
      threadId: this.threadId,
      turnId: this.activeCodexTurnId,
    });
  }

  /** turn id 迟到时补发空窗期记账的中止；失败显性化（无调用方可接异常）。 */
  private flushPendingCancel(): void {
    if (!this.cancelRequested || !this.activeCodexTurnId) return;
    void this.cancel().catch((err) => {
      this.emit({ type: 'error', source: 'engine', message: `${L('中止失败：', 'Cancel failed: ')}${errorMessage(err)}` });
    });
  }

  /** codex 子代理角色是 spawn 级配置：只能标记 pending，新进程/新会话才生效。 */
  setSubagentModels(defs: ResolvedSubagentDef[]): void {
    const key = subagentDefsKey(defs);
    this.emit({ type: 'subagents.update', applied: false, key });
  }

  async setModel(modelId: string): Promise<void> {
    this.modelId = modelId;
    this.emitModels();
    // 线程级**立即生效**（codex 0.145+ 的 thread/settings/update 支持 model/effort）：
    // 此前只写本地、等下一回合 turn/start 才下发 —— goal continuation / 引擎自发回合
    // 不走 turn/start，会继续用旧模型跑（切模型「看起来没生效」的真因之一）。
    // 失败不阻断：下一回合 turn/start 仍带 model（旧版 codex 不认识该字段会静默忽略）。
    if (!this.threadId) return;
    const collaborationMode = collaborationModeParam(modelId, this.plan);
    try {
      await withTimeout(
        this.requireRpc().request('thread/settings/update', {
          threadId: this.threadId,
          model: modelId,
          ...(collaborationMode ? { collaborationMode } : {}),
        }),
        SETTINGS_TIMEOUT_MS,
        timeoutMsg('thread/settings/update', SETTINGS_TIMEOUT_MS),
      );
    } catch (err) {
      log.debug('engine.codex', 'thread model hot-switch not applied (next turn will carry it)', {
        modelId,
        reason: errorMessage(err),
      });
    }
  }

  async setMode(mode: PermissionMode): Promise<void> {
    this.mode = mode;
    await this.syncThreadPolicies();
    this.emit({ type: 'modes.update', current: mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
  }

  /** 计划模式独立开关：动 sandbox 轴（plan=read-only）+ 协作模式轴（plan/default），审批档不变。 */
  async setPlanMode(active: boolean): Promise<void> {
    this.plan = active;
    await this.syncThreadPolicies();
    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: active });
  }

  /** 热同步线程级策略（setMode/setPlanMode 共用，两轴新值一起下发）：goal
   *  continuation 等引擎自发回合不走 turn/start 传参，只认线程存量设置 — 不同步的话，
   *  切到 YOLO 后续跑回合仍会按旧策略弹授权（沙箱受限命令）。协作模式同为线程
   *  sticky：plan 开关热切必须即时落线程（plan→default 显式退出）。失败静默：prompt
   *  回合有 turn/start 兜底；旧版 codex 无此实验方法同样吞掉。 */
  private async syncThreadPolicies(): Promise<void> {
    const policies = resolvePolicies(this.mode, this.plan);
    // sandboxPolicy 的 tag 是 camelCase（与 thread/start 的 kebab-case `sandbox`
    // 不同套命名）；对象整体替换线程策略 — workspace-write 必须带上多根
    // 的额外可写根，否则热切一次模式就把开线程时的可写根丢掉。
    const sandboxPolicy: Json = { type: SANDBOX_POLICY_TAG[policies.sandbox] ?? policies.sandbox };
    const roots = this.opts.extraWritableRoots ?? [];
    if (policies.sandbox === 'workspace-write' && roots.length) sandboxPolicy.writableRoots = roots;
    // 协作模式随线程策略同步；effort 不随开关改动（reasoning_effort: null = 模型默认档）。
    const collaborationMode = collaborationModeParam(this.modelId, this.plan);
    try {
      await this.requireRpc().request('thread/settings/update', {
        threadId: this.threadId,
        approvalPolicy: policies.approvalPolicy,
        sandboxPolicy,
        ...(collaborationMode ? { collaborationMode } : {}),
      });
    } catch (err) {
      // 旧版 codex 无此实验方法（-32601）已由 rpc.ts 集中入账；这里补记**其它**失败
      // —— 字段名错 / 反序列化失败会被静默读成「引擎不支持」，而本方法正是
      // `SandboxPolicy.type` 命名事故（kebab-case 发进 camelCase 面 → 模式热切
      // 从未真同步过）的宿主。
      if (!(err instanceof RpcError && err.code === -32601)) {
        compatAudit.record('codex', 'rejected-method', 'thread/settings/update', errorMessage(err));
      }
    }
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    // 用户应答 = 离开等待态：恢复看门狗计时（多问流程 back/next 分支会再次
    // surfaceQuestionStep → 再次 pause，净效果仍暂停；terminal 分支则恢复）。
    this.turnWatchdog.resume();
    // request_user_input 子问题卡 → 提问流记账（选项 label 或 note 原文）。
    // 待答/作答/结清状态在 QuestionRegistry（questionSteps 只是 flow 索引）；
    // 已结清 / 未知 id 的迟到作答幂等丢弃 —— 不重复回包、答案不回退（契约 521）。
    const questionState = this.questions.get(requestId);
    const step = this.questionSteps.get(requestId);
    if (questionState !== undefined && questionState.status === 'pending' && step !== undefined) {
      this.answerQuestionStep(step, optionId, note);
      return;
    }
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) return;
    this.pendingApprovals.delete(requestId);
    this.forgetRpcRequest(requestId);
    // 审批卡恒单值；数组只会来自提问卡（上面已路由走），这里防御性取首项。
    pending.resolve(Array.isArray(optionId) ? (optionId[0] ?? 'cancel') : (optionId ?? 'cancel'));
    this.emit({ type: 'permission.resolved', requestId, optionId, note: note?.trim() });
    // 无论哪类回合都要把状态从 awaiting 拉回来 — 此前只认 prompt 回合
    // （turnDone），goal continuation 里答完授权后右上角永远卡「等待授权」。
    if (this.turnDone || this.backgroundTurnActive) {
      this.emit({ type: 'session.status', status: 'running' });
    } else if (!this.disposed) {
      this.emit({ type: 'session.status', status: 'idle' });
    }
  }

  /** 惰性分叉源采集（**不执行 fork**）：父进程只读源线程 id 与回合锚点。
   *
   *  **为什么必须把 fork 推迟到分支进程**（2026-10-07 真机事故，探针 v1/v2 实测）：
   *  `thread/fork` 产出的线程其 rollout writer 归**执行 fork 的那个进程**，父进程代劳
   *  会让分支自己的进程 `thread/resume` 永远撞 `already has an active writer` →
   *  分支降级为整段文本种子重放（实测 469KB）；且 fork 期间的线程级通知打到父连接上，
   *  父会话里冒出一张「幽灵子代理卡」。故这里只采集源，fork 交给分支首启
   *  （见 start() 的 forkFromThreadId 分支）。
   *
   *  锚点 = 最后一个**非 inProgress** 回合（`thread/turns/list` desc 首个）。父会话
   *  回合进行中时必须有它：缺省的全量 fork 会把半截在途回合复制进分支。零回合/取不到
   *  时返回 undefined（fork 全量，与旧行为一致）。 */
  async forkSource(): Promise<{ threadId: string; lastTurnId?: string } | null> {
    const threadId = this.threadId;
    if (!threadId) return null; // 父线程未就绪（start 未完成）—— 无从采集
    let lastTurnId: string | undefined;
    try {
      const res = await withTimeout(
        this.requireRpc().request<Json>('thread/turns/list', { threadId, limit: 20, sortDirection: 'desc' }),
        INIT_TIMEOUT_MS,
        timeoutMsg('thread/turns/list', INIT_TIMEOUT_MS),
      );
      const turns = Array.isArray(res?.data) ? (res.data as Json[]) : [];
      const anchor = turns.find((t) => String(t.status ?? '') !== 'inProgress');
      if (anchor?.id) lastTurnId = String(anchor.id);
    } catch (err) {
      // 锚点取不到不是致命：全量 fork 仍是可用分支（只是父会话忙时可能带上在途回合）。
      // 旧版 codex 无该分页方法 → rejected-method 由 rpc 层集中入账。
      log.warn('engine.codex', 'fork source anchor unavailable — will fork whole thread', {
        threadId,
        reason: errorMessage(err),
      });
    }
    return { threadId, lastTurnId };
  }

  /** Native compaction; progress streams through normal turn/item events. */
  async compact(): Promise<void> {
    try {
      await this.requireRpc().request('thread/compact/start', { threadId: this.threadId });
      // 标记：下一个 background 回合是压缩 — endBackgroundTurn 不发 showStats。
      this.compactPending = true;
      this.compactPendingAt = Date.now();
    } catch (err) {
      // 显性化压缩失败（如回合进行中被引擎拒绝），不再静默。
      this.emit({ type: 'error', source: classifyError(err), message: `${L('压缩失败：', 'Compaction failed: ')}${errorMessage(err)}` });
      throw err;
    }
  }

  /** Native mid-turn steering (turn/steer). Review/compact turns reject it. */
  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    if (!this.activeCodexTurnId) return false;
    try {
      // 与 prompt 同一套输入装配：图片走 localImage 块，其余退化为路径附注，
      // 保证 steer 注入时附件不再被静默丢弃。
      const input: Json[] = [];
      if (text.trim()) input.push({ type: 'text', text });
      for (const path of attachments ?? []) {
        if (/\.(png|jpe?g|gif|webp)$/i.test(path) && isReadableFile(path)) {
          input.push({ type: 'localImage', path });
        } else {
          input.push({ type: 'text', text: `[附件] ${path}` });
        }
      }
      // 先登记再发请求：item/started 通知可能早于 turn/steer 响应到达，
      // 晚登记会让确认锚点错过该通知（退化为 60s 超时兜底回显）。
      if (messageId) this.pendingSteerIds.add(messageId);
      await this.requireRpc().request('turn/steer', {
        threadId: this.threadId,
        expectedTurnId: this.activeCodexTurnId,
        clientUserMessageId: messageId ?? null,
        input,
      });
      return true;
    } catch (err) {
      if (messageId) this.pendingSteerIds.delete(messageId);
      // ActiveTurnNotSteerable（review/compact）是**预期**降级 → 只记日志；
      // 其它失败（-32601 已在 rpc.ts 集中入账）必须上审计表：字段名错曾让
      // 原生引导**从未生效**却被当成「不可 steer」（2026-08-12 才发现）。
      // `not[ _-]?steerable`：容错 codex 侧可能是 `ActiveTurnNotSteerable` 这类
      // 无空格的变体名 —— 只写 `not steerable` 会让**预期降级**被记进审计表
      //（对抗评审指出：真实错误文案未证伪，故两边都收）。
      if (!(err instanceof RpcError && err.code === -32601) && !/not[ _-]?steerable/i.test(errorMessage(err))) {
        compatAudit.record('codex', 'rejected-method', 'turn/steer', errorMessage(err));
      }
      log.warn('engine.codex', 'turn/steer rejected', {
        threadId: this.threadId,
        turnId: this.activeCodexTurnId,
        error: errorMessage(err),
      });
      return false;
    }
  }

  // ----------------------------------------------------------------- goal
  // Fully native: codex persists one goal per thread (thread/goal/set|clear)
  // and pushes thread/goal/updated with real usage counters. No prompt
  // bridging — kimi's ACP surface has no goal API, so the UI only shows
  // goal controls for codex sessions.

  /** thread/goal/clear+set 是线程级元数据 RPC，与在跑回合正交 —— 支持中途替换。 */
  readonly supportsLiveGoalEdit = true;

  async setGoal(objective: string): Promise<void> {
    const rpc = this.requireRpc();
    // 官方 replace 语义（TUI /goal 设新目标 = clear + set）：先清存量 goal
    // —— 含 complete 残留行（codex 完成不删行）。否则带新 objective 的 set
    // 走 update 路径，新目标继承旧 tokens/time/createdAt/tokenBudget。
    // 无 goal 时 clear 返回 cleared:false、不报错不推通知（已实测），放心调。
    // replacingGoal 窗口内吞掉前置清理推的 cleared —— 否则乐观 GoalBar 被清、
    // 新快照到达才恢复，闪一帧。通知与响应同连接 FIFO：cleared 必在 clear
    // 响应之前或紧随其后到达（set 尚未发出），窗口外不存在误吞。
    this.replacingGoal = true;
    try {
      await rpc.request('thread/goal/clear', { threadId: this.threadId }).catch((err) => {
        // 老版本无此实验方法 —— 退化为 update 语义（新目标继承旧计数），审计留痕。
        compatAudit.record('codex', 'rejected-method', 'thread/goal/clear', errorMessage(err));
      });
      const res = await rpc.request<Json>('thread/goal/set', {
        threadId: this.threadId,
        objective,
        status: 'active',
      });
      this.emitGoal((res.goal as Json | undefined) ?? null);
    } finally {
      this.replacingGoal = false;
    }
  }

  async controlGoal(action: GoalControlAction): Promise<void> {
    const rpc = this.requireRpc();
    if (action === 'clear') {
      await rpc.request('thread/goal/clear', { threadId: this.threadId });
      this.lastGoal = null;
      this.emit({ type: 'goal.update', goal: null });
      return;
    }
    const res = await rpc.request<Json>('thread/goal/set', {
      threadId: this.threadId,
      status: action === 'pause' ? 'paused' : 'active',
    });
    this.emitGoal((res.goal as Json | undefined) ?? null);
  }

  private emitGoal(raw: Json | null): void {
    if (!raw) {
      this.lastGoal = null;
      this.emit({ type: 'goal.update', goal: null });
      return;
    }
    const goal: GoalInfo = {
      objective: String(raw.objective ?? ''),
      status: String(raw.status ?? 'active') as GoalInfo['status'],
      tokensUsed: Number(raw.tokensUsed ?? 0),
      timeUsedSeconds: Number(raw.timeUsedSeconds ?? 0),
      tokenBudget: raw.tokenBudget == null ? undefined : Number(raw.tokenBudget),
    };
    this.lastGoal = goal.status === 'complete' ? null : goal;
    // `complete` passes through untouched — the renderer announces the
    // completion (objective + elapsed) before clearing its local state.
    this.emit({ type: 'goal.update', goal });
  }

  // -------------------------------------------------------- notifications

  private onNotification(method: string, params: Json): void {
    this.turnWatchdog.feed();
    const turnId = this.turnId;
    // 连接级通知：必须在子代理分流**之前**处理 ——
    //  · `serverRequest/resolved` 的 threadId 可能正是子代理线程（它的审批也挂在
    //    本连接上），走分流会被当子代理事件吞掉，卡片照样悬挂；
    //  · 告警（configWarning/warning/deprecationNotice）是引擎级提示，与线程无关。
    if (method === 'serverRequest/resolved') {
      this.settleResolvedServerRequest(params);
      return;
    }
    if (method === 'configWarning' || method === 'warning' || method === 'deprecationNotice') {
      this.surfaceEngineWarning(method, params);
      return;
    }
    // 多代理分流：子代理线程的通知与父线程复用同一连接（v2 通知均带 threadId）。
    // 非父线程一律走子代理任务卡通道 —— 此前不加区分全部按父线程处理，子代理
    // 的事件会把父回合状态机搅乱（提前结算/中止打偏/气泡碎裂，见类头注释）。
    // this.threadId 尚未赋值（start 途中）时按父线程处理，与旧行为一致。
    const notifThread = String(params.threadId ?? '');
    if (notifThread && this.threadId && notifThread !== this.threadId) {
      // Guardian 审查线程（已 learn 到）整体忽略：其 delta/turn 帧与子代理形态同构，
      // 放行会开出幻影子代理卡（learn 点见 onSubagentNotification 的 thread/started）。
      if (this.guardianThreads.has(notifThread)) return;
      this.onSubagentNotification(notifThread, method, params);
      return;
    }
    switch (method) {
      case 'turn/started': {
        // 捕获真实回合 id：turn/start 的响应可能迟于流式事件到达，
        // 只靠响应会让 activeCodexTurnId 短暂为空 → cancel/steer 变哑弹。
        const startedTurn = params.turn as Json | undefined;
        if (startedTurn?.id) this.activeCodexTurnId = String(startedTurn.id);
        this.flushPendingCancel();
        // 引擎自发回合补全生命周期：推进 running（否则输入框/心跳全程装死），
        // 并发 turn.started 让主进程拍变更基线快照。
        if (!this.turnDone && !this.backgroundTurnActive) {
          this.backgroundTurnActive = true;
          this.backgroundCodexTurnId = String(startedTurn?.id ?? '');
          this.backgroundLocalTurnId = ++this.turnId;
          // 120s 有效窗：引擎吞掉 compact 请求时标记不残留，防误标后续
          // goal 续跑（showStats 被吞）；contextCompaction item 到来时还有兜底。
          this.backgroundIsCompact = this.compactPending && Date.now() - this.compactPendingAt < 120_000;
          this.compactPending = false;
          if (this.backgroundIsCompact) {
            // 压缩回合起跑即记录 before 水位 —— 此刻尚未收到本回合 token_count，
            // lastContextUsed 仍是压缩前真实水位；完成帧往往晚于本回合 token_count
            // 到达（该帧是压缩任务自身用量，会把它覆盖成小值），故不能等 item 才取。
            // 注意：本快照只保护压缩卡的 before；lastContextUsed 本身仍会被压缩任务
            // 的 token_count 覆盖并经 usage.update 广播（上下文环瞬时显示小值，
            // 下一条消息即自愈）。
            this.compactBeforeUsed = this.lastContextUsed || undefined;
            this.compactCardSettled = false;
            this.compactReportId = undefined;
            this.compactCardId = undefined;
            this.compactLocalTurnId = undefined;
          }
          this.bgUsageBaseline = this.latestTotalUsage;
          this.bgApiCalls = 0;
          this.emit({ type: 'turn.started', turnId: this.backgroundLocalTurnId });
          // 自发回合（goal 续跑 / compact / 后台子代理结果接续）起跑同样收账
          // —— 子代理完成通知的投递回合正是从这里起跑，次序同 runTurn。
          this.settleBackgroundLedgerOnTurnStart();
          this.emit({ type: 'session.status', status: 'running' });
        }
        return;
      }
      case 'item/agentMessage/delta':
        this.emit({ type: 'text.delta', turnId, text: String(params.delta ?? '') });
        return;
      case 'item/plan/delta':
        // 原生 Plan item 的流式增量：计划正文以 item/completed 的 Plan item 为权威
        //（协议明示 delta 拼接不一定等于完成态），这里不渲染；显式吞掉防落
        // unknown-event 兼容审计（小写 delta 后缀不在 *Delta 豁免口径内）。
        return;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        this.emit({ type: 'thinking.delta', turnId, text: String(params.delta ?? '') });
        return;
      case 'item/started':
      case 'item/completed': {
        const item = params.item as Json | undefined;
        const started = method === 'item/started';
        this.trackBusy(item, started);
        this.trackToolHold(item, started);
        this.onItem(item, turnId, started ? 'started' : 'completed');
        return;
      }
      case 'turn/plan/updated': {
        const raw = Array.isArray(params.plan) ? (params.plan as Json[]) : [];
        const entries: PlanEntry[] = raw.map((p) => ({
          content: String(p.step ?? ''),
          status: p.status === 'inProgress' ? 'in_progress' : (String(p.status ?? 'pending') as PlanEntry['status']),
        }));
        this.emit({ type: 'plan.update', turnId, entries });
        return;
      }
      case 'thread/tokenUsage/updated': {
        const usage = params.tokenUsage as Json | undefined;
        // resume/fork 重放帧（codex ≥0.122：thread/resume 响应后向本连接补发一帧，
        // include_turns 默认开即触发）到达时无在途回合 —— 审计结论（2026-09-29）：
        // 计数器由 turnDone/backgroundTurnActive 门禁天然不计；lastTurnUsage 只喂
        // contextUsed/contextMax 展示（prompt 回合 runTurn 起跑即清，回合统计按
        // total 差值），latestTotalUsage 恰是下方「首个回合没有基线」反推兜底
        // 的正常态基线，lastContextUsed 供压缩前后对比 —— 四项皆安全。
        // usage.update 必须无条件发：恢复会话的上下文环正是靠这帧立刻点亮；
        // params.turnId（codex 侧 restored_token_usage_turn_id 归属）本 handler
        // 不消费（路由只看 threadId），无错位风险。
        // 上下文占用以 `last`（最近一次补全的窗口内 token 数）为准 —
        // `total` 是跨回合累计值，会把占用比例越算越大（codex TUI 同此口径）。
        const last = usage?.last as Json | undefined;
        const total = usage?.total as Json | undefined;
        const used = Number(last?.totalTokens ?? total?.totalTokens ?? 0);
        const size = Number(usage?.modelContextWindow ?? 0);
        // 帧归属：只有 turnId 等于本回合的帧才算本回合的调用/基线来源。
        const frameTurnId = typeof params.turnId === 'string' ? params.turnId : undefined;
        const currentTurnFrame = frameTurnId === undefined || frameTurnId === this.activeCodexTurnId;
        if (last) {
          if (this.turnDone && currentTurnFrame) this.turnApiCalls += 1;
          else if (this.backgroundTurnActive) this.bgApiCalls += 1;
          this.lastTurnUsage = {
            inputTokens: Number(last.inputTokens ?? 0),
            cachedInputTokens: Number(last.cachedInputTokens ?? 0),
            outputTokens: Number(last.outputTokens ?? 0),
            totalTokens: Number(last.totalTokens ?? 0),
            contextUsed: used,
            contextMax: size || undefined,
          };
        }
        const totalNow = toBreakdown(total);
        if (totalNow) {
          // 只认本回合那一帧（resume 后 codex 会先补发上一回合的历史累计帧，
          // 认错帧会把历史累计整份重复记账 → inputTokens 2× / apiCalls 2）。
          if (this.turnDone && this.turnUsageBaseline === undefined && currentTurnFrame) {
            const lastBd = toBreakdown(last);
            this.turnUsageBaseline = lastBd ? diffBreakdown(totalNow, lastBd) : totalNow;
          }
          this.latestTotalUsage = totalNow;
        }
        this.lastContextUsed = used;
        this.emit({ type: 'usage.update', used, size });
        // 压缩完成后的首个 usage 更新 → 用 X→Y 回填压缩行标题（真实释放量）。
        // turnId 挂**压缩回合**的号（compactLocalTurnId）：回填帧若挂消费它的新回合号，
        // 会被 outputDuration 的按回合匹配当成本回合「首次工具出现」而切段记账
        //（messageFold 合并路径本就不写 turnId，展示排序不受影响）。
        // `!backgroundIsCompact` 护栏：压缩回合自身晚到的 usage 帧是压缩任务用量，
        // 不能当压缩后水位（防「901k → 601」式错数）；回合结束后的首帧才是真水位。
        if (
          this.compactReportId &&
          this.compactBeforeUsed != null &&
          used < this.compactBeforeUsed &&
          !this.backgroundIsCompact
        ) {
          const t = formatCompactionTitle(this.compactBeforeUsed, used, size, false);
          const backfill = buildToolCard(
            {
              turnId: this.compactLocalTurnId ?? this.turnId,
              toolCallId: this.compactReportId,
              title: L(t.zh, t.en),
              toolKind: 'compact',
              status: 'completed',
            },
            { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
          );
          if (backfill) this.emit(backfill);
          this.compactReportId = undefined;
          this.compactBeforeUsed = undefined;
          this.compactCardId = undefined;
          this.compactLocalTurnId = undefined;
        }
        return;
      }
      case 'thread/goal/updated':
        this.emitGoal((params.goal as Json | undefined) ?? null);
        return;
      case 'thread/goal/cleared': {
        // setGoal replace 前置清理推的 cleared 在窗口内吞掉（理由见 setGoal）。
        if (this.replacingGoal) return;
        // 实测 codex 完成必推 updated(complete)、从不在完成时清行 —— cleared
        // 只来自用户 clear / resume 无 goal 快照，一律按「无 goal」处理；
        // 不合成完成公告（前提不成立，会误报）。
        this.lastGoal = null;
        this.emit({ type: 'goal.update', goal: null });
        return;
      }
      case 'turn/completed': {
        const turn = params.turn as Json | undefined;
        const status = String(turn?.status ?? 'completed');
        if (status === 'interrupted') {
          for (const messageId of this.pendingSteerIds) {
            this.emit({ type: 'steer.cancelled', messageId, reason: 'engine' });
          }
        }
        this.pendingSteerIds.clear();
        // 引擎自发回合（goal continuation / compact / review，非 prompt 发起）
        // 不产出统计行（usage 基线是 prompt 回合口径，算了也是错的），但必须
        // 收尾状态机 — 此前直接吞事件导致 UI 永远停在「执行中/等待授权」。
        if (!this.turnDone) {
          if (this.backgroundTurnActive) this.endBackgroundTurn(turn);
          // 无受跟踪回合的终态帧：任何残留提问卡都已不可能再作答 —— 全量结清，
          // 绝不留 pending（正常路径由 runTurn / endBackgroundTurn 结清）。
          else this.settleOpenQuestions('turn-end');
          return;
        }
        // prompt 回合等待期间冒出的自发回合结束（理论竞态）：按 id 区分，
        // 不能让它误结算 prompt 回合。
        if (this.backgroundTurnActive && this.backgroundCodexTurnId && String(turn?.id ?? '') === this.backgroundCodexTurnId) {
          this.endBackgroundTurn(turn);
          return;
        }
        const err = turn?.error as Json | undefined;
        if (status === 'failed' && err) {
          const failMessage = String(err.message ?? 'turn failed');
          const code = codexErrorCode(err);
          // 与 error 通知同口径：不完整响应（#53451）与 model 不存在（#56445）显式声明
          // 终态不可重试；`code` 是语言无关原文（契约 282：有结构化字段就别让消费端嗅文本）。
          this.emit({
            type: 'error',
            turnId,
            source: 'provider',
            message: failMessage,
            ...(code ? { code } : {}),
            ...(INCOMPLETE_RESPONSE_RE.test(failMessage) || code === MODEL_NOT_FOUND_ERROR_INFO
              ? { transient: false }
              : {}),
          });
        }
        // 压缩卡兜底（2026-10-11 事故修复）：引擎可在普通 prompt 回合内**内联**
        // 自动压缩（上游 run_pre_sampling_compact）——该路径不进 endBackgroundTurn，
        // 完成帧缺失（中断/失败/丢帧）时这里必须收尾，否则卡转圈到加载期。
        // 契约 349：看门狗中止按**按回合记录的火警**判 failed（`cancel()` 会把
        // 用户停止旗标一并置真，单看 status/旗标会把 error 回合误收成「未发生压缩」）。
        const compactStatus =
          status === 'interrupted' && this.watchdogFiredTurnId === turnId ? 'failed' : status;
        this.settleCompactCardFallback(compactStatus, turnId);
        this.watchdogFiredTurnId = undefined;
        // 协议的 Turn 不携带 usage（0.145.0）——一轮问答通常有多次 API
        // 调用（工具循环），按 thread 级 `total` 在回合前后的差值累计；
        // `last` 只是最后一次调用，仅保留其 contextUsed/contextMax。
        // prompt 回合内联自动压缩（上游 run_pre_sampling_compact）与 background
        // 压缩回合同病：本回合内的 tokenUsage 是摘要任务自身用量，不能写进
        // 持久化 contextUsed；压缩后真值未到就保留压缩前水位（BP-ENG-008）。
        const usage = this.applyCompactContextGuard(
          this.settleUsage(this.turnUsageBaseline, this.turnApiCalls),
        );
        // 纯 API/模型耗时 = 本地墙钟 − 非 API 区间并集（须同钟相减，
        // 故不用引擎的 turn.durationMs）。
        this.busyFlush();
        const wallMs = this.turnStartedAt ? Date.now() - this.turnStartedAt : 0;
        const apiDurationMs = wallMs > 0 ? Math.max(0, wallMs - this.turnBusyMs) : undefined;
        // 回合终态结清：仍在待答的提问卡显式收口（未答 → skipped），flow 回空
        // answers 解除引擎挂起；已答卡的答案保留在账上（折叠层不会把已答卡
        // 落成「已跳过」）。只结清本回合的卡，不留 pending 跨回合。
        this.settleOpenQuestions('turn-end', { turnId });
        this.emit({
          type: 'turn.ended',
          turnId,
          stopReason: status === 'completed' ? 'end_turn' : status,
          usage: this.mergeSubagentUsage(usage),
          durationMs: this.turnDurationMs(turn),
          apiDurationMs,
          // 降级快照：只有启动嗅探，pendingCont 恒 0（见 bgAlive 注释）。
          backgroundPending: this.bg.hasPending(),
        });
        this.turnDone?.();
        return;
      }
      case 'error': {
        const err = params.error as Json | undefined;
        const message = String(err?.message ?? L('未知引擎错误', 'Unknown engine error'));
        // `willRetry`（app-server 语义，0.165 协议面）：true = 引擎自己会重试、**不打断回合**。
        // 此时发 error 事件会把在跑回合误报成终态（渲染层停发队列 / 弹错误卡），
        // 按契约 425 改成会话内公告（按文案去重），回合照常继续。
        if (params.willRetry === true) {
          this.surfaceEngineWarning('retrying', { summary: message });
          return;
        }
        const code = codexErrorCode(err);
        // 不完整响应 = 终态（#53451）：产出点显式声明不可重试，压过文本表（见常量注释）。
        this.emit({
          type: 'error',
          turnId,
          source: 'provider',
          message,
          ...(code ? { code } : {}),
          ...(INCOMPLETE_RESPONSE_RE.test(message) || code === MODEL_NOT_FOUND_ERROR_INFO
            ? { transient: false }
            : {}),
        });
        return;
      }
      // 引擎告警面（configWarning / warning / deprecationNotice）在入口处已处理
      //（连接级、需先于子代理分流），见 onNotification 开头。
      case 'thread/settings/updated': {
        // 线程设置的**权威帧**：引擎在 settings 变更后推完整快照（含 turn/start 的
        // model/effort 落线程、审批档热切、resume/fork 恢复出的持久化设置）。本端只认
        // 其中的 model —— 模型被引擎改判（provider 回退 / 旧线程恢复设置 / 并发客户端
        // 切换）时，模型名与计费/上下文窗口必须跟着走（契约 386：引擎权威值覆盖本地值）。
        const settings = params.threadSettings as Json | undefined;
        const model = settings?.model == null ? '' : String(settings.model);
        if (model && model !== this.modelId) {
          log.info('engine.codex', 'thread model reconciled from settings frame', { from: this.modelId, to: model });
          this.modelId = model;
          this.emitModels();
        }
        return;
      }
      default:
        // thread/started 等已知不渲染的通知静默；其余未知 method 进审计
        //（rejected-method/-32601 在 rpc 层集中入账，这里只管通知面）。
        if (!KNOWN_IGNORED_NOTIFICATIONS.has(method) && !method.endsWith('Delta')) {
          compatAudit.record('codex', 'unknown-event', `notification:${method}`, params);
        }
        return;
    }
  }

  /** 引擎告警 / 弃用提示 / 自动重试 → 会话内公告（`system.notice`，turnId -1）。
   *
   *  codex 用三类通知表达「本端配置或用法有问题」：`configWarning`（配置项被忽略、
   *  沙箱不可用）、`warning`（通用告警）、`deprecationNotice`（协议弃用）。此前三类
   *  全部落 unknown-event 审计 —— 实测用户 config.toml 里两个键被引擎忽略，界面上
   *  从无痕迹（2026-10-27 audit 实测 72+72+51 条）。按文案去重、每会话每条只上屏
   *  一次；本程序自己 `-c features…` 打开的开发中功能回执过滤掉（不是用户可行动的）。 */
  private surfaceEngineWarning(method: string, params: Json): void {
    const summary = String(params.summary ?? params.message ?? '').trim();
    if (!summary) {
      // 告警帧没有正文 = 畸形帧（格式漂移信号），留账。
      compatAudit.record('codex', 'parse-error', `${method}:empty`, params);
      return;
    }
    if (UNDER_DEV_FEATURES_RE.test(summary)) {
      log.debug('engine.codex', 'under-development feature notice suppressed', { method });
      return;
    }
    const key = `${method}:${summary}`;
    if (this.surfacedWarnings.has(key)) return;
    if (this.surfacedWarnings.size >= SURFACED_WARNING_MAX) return;
    this.surfacedWarnings.add(key);
    const details = params.details == null ? '' : String(params.details).trim();
    const path = params.path == null ? '' : String(params.path);
    const body = [summary, details, path].filter(Boolean).join('\n');
    const prefix =
      method === 'configWarning'
        ? L('Codex 配置告警：', 'Codex config warning: ')
        : method === 'deprecationNotice'
          ? L('Codex 弃用提示：', 'Codex deprecation notice: ')
          : method === 'retrying'
            ? L('Codex 自动重试中：', 'Codex is retrying: ')
            : L('Codex 提示：', 'Codex: ');
    log.info('engine.codex', 'engine warning surfaced', { method, chars: body.length });
    this.emit({ type: 'system.notice', turnId: -1, text: `${prefix}${body}` });
  }

  /** `serverRequest/resolved`：某个审批/提问已被**别的路径**结算（Guardian 自动审阅、
   *  并发客户端、引擎内部超时）。本端必须收掉对应卡片 —— 否则它会一直挂到看门狗
   *  超时，期间会话显示「等待授权」且停止按钮看似无效（2026-10-27 audit 实测 4 次）。
   *  通知只带引擎的 JSON-RPC request id，故先按登记表反查本端卡 id。 */
  private settleResolvedServerRequest(params: Json): void {
    const rpcId = params.requestId == null ? '' : String(params.requestId);
    if (!rpcId) return;
    const ownId = this.rpcRequestIds.get(rpcId);
    if (!ownId) return; // 不是本端出的卡（子代理线程 / 别的客户端）
    this.rpcRequestIds.delete(rpcId);
    log.info('engine.codex', 'server request resolved elsewhere', { rpcId, card: ownId });
    if (ownId.startsWith('flow:')) {
      const flow = this.questionFlows.get(ownId.slice('flow:'.length));
      if (!flow) return;
      const stepId = [...this.questionSteps.entries()].find(([, s]) => s.flow === flow)?.[0] ?? `${flow.uiId}#0`;
      this.cancelQuestionFlow(flow, stepId);
      return;
    }
    this.answerPermission(ownId);
  }

  /** 清掉「本端卡 id → RPC id」反向登记（卡被正常应答 / 取消时调用）。 */
  private forgetRpcRequest(ownId: string): void {
    for (const [rpcId, id] of this.rpcRequestIds) {
      if (id === ownId) this.rpcRequestIds.delete(rpcId);
    }
  }

  // -------------------------------------------------- subagent 任务卡通道
  // multi-agent v2 子代理线程的可视化（kimi KAP subagent 卡的 codex 等价物）：
  // 线程首次活动开卡，正文/thinking delta 与命令执行节流成卡内进度行，
  // 线程 turn/completed 收卡带尾部正文摘要。全程不触碰父回合状态机
  // （turn 结算 / activeCodexTurnId / busy / usage 基线不直写；token 经待结算池在收卡后并入）。

  private onSubagentNotification(thread: string, method: string, params: Json): void {
    switch (method) {
      case 'thread/started': {
        const info = params.thread as Json | undefined;
        // Guardian 审查线程（`source.subAgent.other === "guardian"`，内部审批回放）
        // 不成子代理卡：learn 到即整线程忽略（含后续全部通知）—— 其 preview/角色
        // 形态与真子代理同构，放行会开出幻影卡。与 codex 自身口径一致（TUI 拒绝
        // resume 该类线程、state DB 的 recent 列表按同一 source 字面量排除）。
        const sourceJson = info?.source as Json | undefined;
        const subAgentSource = sourceJson?.subAgent as Json | undefined;
        if (String(subAgentSource?.other ?? '') === 'guardian') {
          this.guardianThreads.add(thread);
          return;
        }
        // 子线程角色/昵称只在这条通知里（collabAgentToolCall 不带角色）：有角色
        // 才补类别徽标；无角色保持无徽标（codex 对 tool 级 spawn 本就没有类别）。
        // 昵称不渲染（随机的引擎侧称呼，与应用任务名无关）。
        const role = info?.agentRole;
        this.setSubagentRole(thread, role == null || role === '' ? undefined : String(role));
        // 任务书兜底①：子线程 preview（引擎按线程首条输入生成的摘要，**必然不完整**）。
        // 异步 spawn 的 collab item 实测不带 prompt（52/52 空），这条是当前唯一稳定来源；
        // 标 taskPromptTruncated，真任务书（用户消息兜底②）到达时会被覆盖。
        if (typeof info?.preview === 'string' && info.preview.trim()) {
          this.attachSubagentTaskPrompt(thread, info.preview.trim(), { truncated: true });
        }
        return;
      }
      case 'turn/started':
        // 防御性开卡：正常时 SubAgentActivity 已先开卡并补上路径标题。
        // 顺手捕获子代理回合 id —— cancel 级联中断要靠它（turn/interrupt 是线程级方法）。
        const subCard = this.subagentCard(thread);
        const subStartedTurn = params.turn as Json | undefined;
        if (subStartedTurn?.id) subCard.codexTurnId = String(subStartedTurn.id);
        return;
      case 'thread/tokenUsage/updated': {
        // 子代理 token 是独立线程累计：首个快照用 total − last 反推基线（同父回合
        // 口径），增量累计在收卡时并入父回合统计。不进 lastTurnUsage /
        // latestTotalUsage —— 那是父线程口径，混入会污染 diff 与上下文占用。
        const subUsage = params.tokenUsage as Json | undefined;
        const subTotalNow = toBreakdown(subUsage?.total as Json | undefined);
        if (subTotalNow) {
          const subCard = this.subagentCard(thread);
          if (subUsage?.last) subCard.apiCalls += 1;
          if (!subCard.usageBaseline) {
            const lastBd = toBreakdown(subUsage?.last as Json | undefined);
            subCard.usageBaseline = lastBd ? diffBreakdown(subTotalNow, lastBd) : subTotalNow;
          }
          subCard.usageAccum = diffBreakdown(subTotalNow, subCard.usageBaseline);
        }
        return;
      }
      case 'item/agentMessage/delta': {
        this.freezeSubagentTaskPrompt(thread);
        const card = this.subagentCard(thread);
        const delta = String(params.delta ?? '');
        // 正文缓冲同时是**收卡摘要的数据源**（closeSubagentCard 取 textBuf），故不计
        // 大小**全文累积**（用户 2026-09-23 明确要求：子代理结果是下游 AI 的行动依据，
        // 截断即无据可依）—— 「数据层不截断」，显示层折叠不在此列。
        // 进度行另取尾部窗口算（计算窗口，不是截断；见 SUBAGENT_PROGRESS_LINE_TAIL）。
        card.textBuf += delta;
        // 顺序不可倒：进度行先落（共享件 setLine 内部就是那 300ms 节流），转录帧才带
        // **本 delta** 的行 —— 倒过来转录帧会带上一帧的旧行（A 级判据）。
        const line = lastLine(card.textBuf.slice(-SUBAGENT_PROGRESS_LINE_TAIL));
        if (line) card.stream.setLine(line);
        // 行源由本处给出（codex 的正文/思考各取各的缓冲）→ 关掉共享件的自动推导。
        card.stream.pushText(delta, { line: false });
        return;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        this.freezeSubagentTaskPrompt(thread);
        const card = this.subagentCard(thread);
        const delta = String(params.delta ?? '');
        card.thinkBuf = (card.thinkBuf + delta).slice(-1000);
        const line = lastLine(card.thinkBuf);
        if (line) card.stream.setLine(line);
        card.stream.pushThink(delta, { line: false });
        return;
      }
      case 'item/started': {
        const item = params.item as Json | undefined;
        // 任务书兜底②：子线程的 user 消息 = 派发书原文（开工前最后一条为准）。
        if (item?.type === 'userMessage') {
          const text = codexUserMessageText(item);
          if (text) this.attachSubagentTaskPrompt(thread, text);
          return;
        }
        // 其它 item 即「子代理已开工」→ 冻结任务书捕获（此后不再被 user 消息改写）。
        this.freezeSubagentTaskPrompt(thread);
        if (item?.type === 'commandExecution') {
          // 进度行与过程流条目都是**单行**展示位：未包装的多行脚本在这里只取首行
          //（`shellCommandLabel` 对未包装命令按设计原样返回整段，故此处显式切行）；
          // 原始命令行全文仍完整保留在条目的 input 明细里。
          const cmd = shellCommandLabel(String(item.command ?? ''), { cwd: this.opts.cwd }).split(/\r?\n/, 1)[0]?.trim() ?? '';
          const card = this.subagentCard(thread);
          // 进度行先落（force 立发），随后的结构事件帧才带它。
          if (cmd) card.stream.setLine(`⚙ ${cmd}`, { force: true });
          // 过程流：命令原文进条目，输出由 item/completed 回填（旧实现只留
          // 一行命令、输出全程不可见）。行标签用剥离 shell 包装/引擎 cd 前缀的
          // 命令体（@shared/shellCommand），原始命令行仍完整保留在 input 明细里。
          // 入参**不计大小全文**传入（2026-09-23 用户要求数据层去截断；旧口径截到
          // 2000 已废。共享件本就不截工具文本）。
          card.stream.pushToolCall({
            text: cmd || String(item.command ?? 'command'),
            input: String(item.command ?? ''),
            toolCallId: String(item.id ?? '') || undefined,
            toolKind: 'execute',
          });
        }
        return;
      }
      case 'item/completed': {
        // 子代理工具终态：输出/退出码回填进对应过程流条目（旧实现整条忽略）。
        // 就地修补（kind 保持 tool_call —— 改成 tool_result 会让重建式消费方失去与
        // 工具名的配对）：按 `toolCallId` 命中，环形窗口移位也不可能改错条目。
        const item = params.item as Json | undefined;
        const itemId = String(item?.id ?? '');
        if (item?.type === 'commandExecution' && itemId) {
          const out = String(item.aggregatedOutput ?? '');
          this.subagentCard(thread).stream.patchTool(itemId, {
            output: out,
            ok: true,
          });
        }
        return;
      }
      case 'turn/completed': {
        const status = String((params.turn as Json | undefined)?.status ?? 'completed');
        this.closeSubagentCard(
          thread,
          status === 'completed' ? 'completed' : status === 'interrupted' || status === 'cancelled' ? 'canceled' : 'failed',
        );
        // 子线程回合收笔即账本减记：父回合内 wait_agent 消费完结果的场景
        // 不会再有接续回合，只靠起跑清零会把挂起账背到死（见 bgAlive 注释）。
        this.releaseBackgroundAgent(thread);
        return;
      }
      default:
        // 其余（plan / goal / error / item completed 等）一律忽略 ——
        // 子代理有自己的用量与计划面，混入会污染父回合统计、上下文占用与待办面板。
        return;
    }
  }

  /** 开卡（幂等）：子代理线程首次活动 → 一张任务卡。 */
  private subagentCard(
    thread: string,
    meta?: { model?: string; modelSource?: 'engine' | 'inherited' | 'configured' },
    taskPrompt?: CapturedTaskPrompt,
  ): SubagentCard {
    let card = this.subagentCards.get(thread);
    if (card) {
      // 先到的那条（SubAgentActivity started / 子线程 turn started）可能不带 model：
      // 后来者补上，并按 claude 的迟到元数据先例补一张**元数据增量帧**
      //（不带 status —— 元数据帧不二次收敛卡片状态）。帧内整组下发（模型 + 来源 +
      // 角色）：渲染层 subagent 是整对象覆盖（只对 agentType 保活），拆开会互相擦键。
      if (meta?.model && this.takeSubagentModel(card, meta.model, meta.modelSource)) {
        this.emitSubagentMeta(card);
      }
      // 卡已被防御性开过（SubAgentActivity started / turn started 先到）：任务书
      // 补挂一张增量帧（不带 status —— 元数据帧不二次收敛卡片状态，同 Claude 的
      // 迟到报告先例）。
      if (taskPrompt && !card.taskPromptSent) {
        card.taskPromptSent = true;
        const attach = buildToolCard(
          {
            turnId: card.localTurnId,
            toolCallId: card.toolCallId,
            content: buildToolContent({
              taskPrompt: taskPrompt.taskPrompt,
              taskPromptTruncated: taskPrompt.taskPromptTruncated,
            }),
          },
          { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
        );
        if (attach) this.emit(attach);
      }
      return card;
    }
    card = {
      toolCallId: `subagent:${thread}`, localTurnId: this.turnId,
      path: '', textBuf: '', thinkBuf: '', apiCalls: 0,
      taskPromptSent: taskPrompt != null,
      ...(meta?.model ? { model: meta.model, modelSource: meta.modelSource ?? 'engine' } : {}),
      // 过程流：正文 delta 合并 300ms 下发（防每 delta 重发全文的 O(n²) 放大）、
      // 结构事件与终态强制冲刷、进度行节流 —— 全在共享件里（见 `../subagentStream`）。
      stream: new SubagentStream({
        emit: (frame) => this.emitSubagentProgress(thread, frame),
      }),
    };
    this.subagentCards.set(thread, card);
    log.debug('engine.codex', 'subagent card opened', { threadId: thread });
    const opened = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: card.toolCallId,
        title: L('子代理', 'Subagent'),
        toolName: 'subagent',
        toolKind: 'task',
        status: 'in_progress',
        // 任务书随开卡帧挂上（spawn item 的 prompt 首帧就有）—— 有值才建键。
        content: buildToolContent({
          background: true,
          taskPrompt: taskPrompt?.taskPrompt,
          taskPromptTruncated: taskPrompt?.taskPromptTruncated,
          ...(meta?.model ? { subagent: { model: meta.model, modelSource: meta.modelSource ?? 'engine' } } : {}),
        }),
      },
      { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
    );
    if (opened) this.emit(opened);
    return card;
  }

  /** 记录子代理模型：引擎自报压过推断值；同源后到者为准（幂等）。
   *  返回是否变更，调用方据此决定要不要发元数据增量帧。 */
  private takeSubagentModel(card: SubagentCard, model: string, source?: 'engine' | 'inherited' | 'configured'): boolean {
    const next = source ?? 'engine';
    if (card.model === model && (card.modelSource ?? 'engine') === next) return false;
    if (next === 'inherited' && card.modelSource === 'engine') return false;
    card.model = model;
    card.modelSource = next;
    return true;
  }

  /** 记录引擎侧角色（子线程 thread/started 携带）并补元数据帧。角色只影响类别
   *  徽标：模型徽标照旧由 spawn item 自报或继承推断负责（两者可并存）。 */
  private setSubagentRole(thread: string, role: string | undefined): void {
    const card = this.subagentCards.get(thread);
    if (!card || !role || card.role === role) return;
    card.role = role;
    // 角色绑定模型收敛：引擎没自报模型时，用应用为该角色配置的模型取代「继承主模型」兜底
    //（更准的推断）；引擎自报值仍然压过一切推断（takeSubagentModel 内部保证）。
    const configured = this.roleModels[role];
    if (configured) {
      card.configuredModel = configured;
      if (card.modelSource !== 'engine') this.takeSubagentModel(card, configured, 'configured');
      this.auditCodexRoleModelDrift(card);
    }
    this.emitSubagentMeta(card);
  }

  /** 角色模型漂移审计：引擎自报了模型、且与本应用为该角色配置的模型不一致时记一条
   *  （只进兼容性审计，不打断会话；同一张卡只记一次，指纹由 compatAudit 聚合）。 */
  private auditCodexRoleModelDrift(card: SubagentCard): void {
    if (card.driftNoted || !card.role || !card.model || !card.configuredModel) return;
    if (card.modelSource !== 'engine' || card.model === card.configuredModel) return;
    card.driftNoted = true;
    compatAudit.record('codex', 'model-drift', card.role + ': 配置 ' + card.configuredModel + '，引擎回报 ' + card.model, {
      slug: card.role,
      configured: card.configuredModel,
      actual: card.model,
    });
  }

  /** 挂/更新子代理任务书（spawn item 的 prompt 与两类兜底共用）。
   *  **冻结前允许覆盖**：fork 型派发会重放父会话历史，只认「开工前最后一条」；
   *  `truncated` 用于 preview 这类**必然不完整**的来源（如实标「内容已截断」）。 */
  private attachSubagentTaskPrompt(
    thread: string,
    text: string,
    opts: { truncated?: boolean; authoritative?: boolean } = {},
  ): void {
    if (this.disposed) return; // 会话已销毁：绝不向已销毁链路 emit
    const card = this.subagentCards.get(thread);
    if (!card) return;
    // `taskPromptFrozen` 挡的是「开工后到达的**子线程 user 消息**」（fork 型派发会重放
    // 父会话历史，只有开工前最后一条才是本次派发书）。引擎权威来源（rollout 取证的
    // NEW_TASK 信封）是**真值补正**，不受该守卫限制 —— 但它一到就锁死，后续来源不再覆盖。
    if (opts.authoritative) {
      if (card.taskPromptAuthoritative) return;
    } else if (card.taskPromptFrozen || card.taskPromptAuthoritative) {
      return;
    }
    const captured = captureTaskPrompt(text);
    if (!captured) return;
    // 权威来源恒为全文（`captureTaskPrompt` 恒产 truncated=false）；`truncated` 只可能
    // 来自引擎侧 preview 兜底，权威来源不得被它污染。
    const payload = !opts.authoritative && opts.truncated && !captured.taskPromptTruncated
      ? { ...captured, taskPromptTruncated: true }
      : captured;
    card.taskPromptSent = true;
    if (opts.authoritative) card.taskPromptAuthoritative = true;
    const frame = buildToolCard(
      {
        turnId: card.localTurnId,
        toolCallId: card.toolCallId,
        content: buildToolContent({
          taskPrompt: payload.taskPrompt,
          taskPromptTruncated: payload.taskPromptTruncated,
          // 权威任务书到手即抹掉此前的「未下发」占位（缺席键不建键 → 这里显式翻回 false）。
          ...(opts.authoritative ? { taskPromptMissing: false } : {}),
        }),
      },
      { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
    );
    if (frame) this.emit(frame);
  }

  /** 子代理「已开工」：冻结任务书捕获 —— 此后到达的 user 消息不再改写派发书。 */
  private freezeSubagentTaskPrompt(thread: string): void {
    const card = this.subagentCards.get(thread);
    if (card) card.taskPromptFrozen = true;
  }

  /** 子代理元数据增量帧（模型 + 来源 + 角色整组下发）：缺席键不建键 —— 显式
   *  undefined 会擦掉渲染层已存键，而渲染层对 subagent 是整对象覆盖语义。 */
  private emitSubagentMeta(card: SubagentCard): void {
    // 会话已销毁即不 emit：本函数拿的是**已从 Map 取出的 card 引用**，不受
    // `dispose` 清空 `subagentCards` 的间接保护（`emitSubagentProgress` 靠重新查
    // Map 兜住，本路径不适用）。
    if (this.disposed) return;
    // `default` 哨兵不上面（见 DEFAULT_AGENT_ROLE 注释）：卡内部仍保留 role
    //（角色模型收敛与漂移审计要用它查 `roleModels`），只是不下发 `agentType` 键。
    const showRole = card.role && card.role !== DEFAULT_AGENT_ROLE ? card.role : undefined;
    const frame = buildToolCard(
      {
        // 卡的**自己的**回合号（迟到元数据帧不得折进别的回合）。
        turnId: card.localTurnId,
        toolCallId: card.toolCallId,
        content: buildToolContent({
          subagent: {
            ...(card.model ? { model: card.model, modelSource: card.modelSource ?? 'engine' } : {}),
            ...(showRole ? { agentType: showRole } : {}),
            // 对账字段：确实为该角色配过模型时带上「配置值 → 实际值」（漂移时卡面警示）。
            ...(card.configuredModel && card.model ? { configured: card.configuredModel } : {}),
            ...(card.driftNoted ? { drift: true } : {}),
          },
        }),
      },
      { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
    );
    if (frame) this.emit(frame);
  }

  /** 过程流帧出口（共享件的 `emit` 回调）：包成本卡的 `tool.upsert`。
   *  进度行恒带（frame.line 即共享件里最近一次下发的行 —— 行源缺失时不会被冲空），
   *  transcript 为该帧的增量条目。卡已收 / 已清理时静默：尾沿随卡一起丢弃，
   *  绝不把已收的卡复活（会话销毁路径同理 —— `dispose` 只停表不 emit）。 */
  private emitSubagentProgress(thread: string, frame: SubagentProgressFrame): void {
    const card = this.subagentCards.get(thread);
    if (!card) return;
    const upsert = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: card.toolCallId,
        content: buildToolContent({ progress: frame }),
      },
      { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
    );
    if (upsert) this.emit(upsert);
  }

  // ------------------------------------------- 子代理元数据取证（multi-agent v2）
  // v2 下三项卡面元数据在父连接的**通知面**上全不可得（2026-10-04 实证）：
  //   · v2 `spawn_agent` 不发公开 item（只写私有 analytics 通道）→ 无 `model`/`prompt`；
  //   · 子线程 `thread/started` 不发给父连接 → 无 `agentRole`；
  //   · 任务书走 `InterAgentCommunication`，history 投影显式排除 → 子线程无 userMessage。
  // 正规通道：`thread/list { parentThreadId }` 给**生效模型/角色/rollout 路径**（实验面，
  // initialize 已开 experimentalApi），rollout 头部给**派发任务书原文**（信封认领）。
  // 全程**非关键路径**：任何失败都静默降级为改造前的形态（inherited + taskPromptMissing），
  // 绝不 emit error 打断会话，也绝不复活已收的卡。

  /** 触发一次子代理元数据取证（幂等；在途时**按线程记欠账**并在收尾补跑，绝不静默丢批）。 */
  private ensureSubagentMeta(thread: string): void {
    if (!thread || this.disposed) return;
    if (this.subagentMetaDone.has(thread)) return;
    if (this.subagentMetaFetch) {
      // 在途：**按线程记欠账**（集合，不是布尔）。分页 + 串行读盘可能持续数秒，期间
      // 第二批 spawn 的子线程既不在 `done`（没被拉过）也不在响应里 —— 直接 return
      // 会让它们**永久**拿不到元数据（复审用真实适配器实测：`listCalls: 1,
      // bGotMeta: false`）。
      //
      // ⚠ 欠账必须**按 id 记**、补跑时**逐个重放**：若只记一个布尔并在 finally 里重放
      // 「发起本次 fetch 的那个 thread」，那个 thread 在成功路径上**必然已进 `done`**
      // → 补跑第一行就早退，欠账被静默吞掉（这正是本条注释声称要修的那个 bug 的
      // 另一种形态，复审实测确认）。
      this.subagentMetaPending.add(thread);
      return;
    }
    if (!this.threadId) return; // 父线程 id 未就绪 —— 没有关系过滤的锚点
    const parent = this.threadId;
    this.subagentMetaCursor = ''; // 每轮从首页起
    this.subagentMetaFetch = this.fetchSubagentMeta(parent)
      .catch(() => undefined) // 全链路静默：取证失败不是会话错误
      .finally(() => {
        this.subagentMetaFetch = undefined;
        if (!this.subagentMetaPending.size || this.disposed) return;
        // 补跑在途期间新到的线程：逐个重放（每个都会各自走一遍单飞/记账判定）。
        const waiting = [...this.subagentMetaPending];
        this.subagentMetaPending.clear();
        for (const id of waiting) this.ensureSubagentMeta(id);
      });
  }

  /** 拉 `thread/list` → 回填在册卡（含任务书）。失败/被拒一律静默。
   *
   *  **分页**：`thread/list` 是游标分页接口（响应带 `nextCursor`）。一个父线程下的
   *  子代理通常远少于单页上限，但 followup/长任务会累积 —— 逐页拉到 `nextCursor`
   *  为空或到 `SUBAGENT_META_MAX_PAGES` 为止（上限兜底防病态分页把本路径拖死）。 */
  private async fetchSubagentMeta(parentThreadId: string): Promise<void> {
    const rpc = this.requireRpc();
    for (let page = 0; page < SUBAGENT_META_MAX_PAGES; page += 1) {
      let result: unknown;
      try {
        result = await withTimeout(
          rpc.request<Json>('thread/list', {
            parentThreadId,
            limit: SUBAGENT_META_PAGE_SIZE,
            ...(page > 0 ? { cursor: this.subagentMetaCursor } : {}),
          }),
          SUBAGENT_META_TIMEOUT_MS,
          timeoutMsg('thread/list', SUBAGENT_META_TIMEOUT_MS),
        );
      } catch (err) {
        // 旧版 codex 无该实验字段 / 方法被拒 / 超时 —— 全部按「协议面拿不到」降级。
        //
        // 契约 282 要求「无此能力」的结论必须能区分**协议没有**与**本端没读**：
        // `-32601` 由 rpc 层集中入账 `rejected-method`；但**未开 experimentalApi /
        // 字段级门控**时引擎回的是 `-32600 invalid_request`（实测；`thread/list` 标了
        // `inspect_params`），rpc 层不认这个码 —— 若只记 debug，「引擎没这字段」与
        // 「本端没开实验面」在日志里同形。故这里把 code 一并落进兼容性审计。
        const code = (err as { code?: number }).code;
        if (code === -32600) {
          compatAudit.record('codex', 'rejected-method', `thread/list(${parentThreadId}): invalid_request`, {
            code,
            hint: 'experimentalApi / parentThreadId 字段门控',
          });
        }
        log.debug('engine.codex', 'subagent meta fetch unavailable (degraded)', {
          reason: errorMessage(err),
          code,
        });
        return;
      }
      if (this.disposed) return;
      const metas = parseThreadListMeta(result);
      for (const meta of metas) {
        if (this.disposed) return;
        if (this.subagentMetaDone.has(meta.threadId)) continue;
        // 卡不在册（已收 / 从未开卡）→ **不登记 `done`**：该线程可能是 followup 复用
        // 或稍后才开卡，登记了会让它永久失去取证机会（复审实测：登记后再查卡 →
        // 同线程第二轮 `SKIP`）。仅当真正回填过才记账。
        const card = this.subagentCards.get(meta.threadId);
        if (!card) continue;
        this.subagentMetaDone.add(meta.threadId);
        await this.applySubagentRollout(card, meta);
      }
      const next = readNextCursor(result);
      if (!next || next === this.subagentMetaCursor) return; // 无下一页 / 游标未推进（防死循环）
      if (page === SUBAGENT_META_MAX_PAGES - 1) {
        // 到顶仍有下一页 = 子代理数超过本路径的抓取上限（静默截断，需可发现）。
        log.debug('engine.codex', 'subagent meta page cap reached (some agents not fetched)', {
          pages: SUBAGENT_META_MAX_PAGES,
          pageSize: SUBAGENT_META_PAGE_SIZE,
        });
        return;
      }
      this.subagentMetaCursor = next;
    }
  }

  /** 生效模型 / 角色回填（元数据增量帧沿用**卡自己的**回合号）。
   *  `disposed` 在此再查一次：调用方在 `await` 之后查过，但分页循环里每次迭代
   *  之间也有 await（读盘），dispose 可能落在其间。
   *
   *  `forked` 为真时**不标 `engine` 权威档**：fork 型保留父 `TurnContext` 重放，
   *  子线程自己还没落 turn_context 时 `threads.model` 是父模型 —— 标权威即说谎。
   *  遵循「宁可少标权威，不可多标权威」，降为 `inherited` 推断档（卡面以 ≈ 区分）。 */
  private applySubagentMeta(card: SubagentCard, meta: CodexThreadMeta, forked = false): void {
    if (this.disposed) return;
    let changed = false;
    if (meta.model && this.takeSubagentModel(card, meta.model, forked ? 'inherited' : 'engine')) changed = true;
    if (meta.role && card.role !== meta.role) {
      card.role = meta.role;
      // 角色配置对账：引擎已给权威模型时只记漂移，不再用配置值覆盖（takeSubagentModel 内部保证）。
      const configured = this.roleModels[meta.role];
      if (configured) {
        card.configuredModel = configured;
        this.auditCodexRoleModelDrift(card);
      }
      changed = true;
    }
    if (changed) this.emitSubagentMeta(card);
  }

  /** 从子线程 rollout 取**派发任务书原文**并挂到卡上（引擎权威来源，可覆盖 preview 兜底）。
   *  **一次读盘同时服务两件事**：fork 判定（首行 `forked_from_id`）与任务书提取 ——
   *  两者都要看 rollout 头部，分两次读等于把大文件读两遍。故模型/角色的权威档位
   *  由本函数回填（`applySubagentMeta` 的 `forked` 参数），调用方不再先回填一次。 */
  private async applySubagentRollout(card: SubagentCard, meta: CodexThreadMeta): Promise<void> {
    const path = meta.rolloutPath;
    // 认领键**只认引擎给的** `source.subAgent.thread_spawn.agent_path`，绝不用 `card.path`
    // 兜底 —— 后者来自 `subAgentActivity.agentPath`，缺失/不同源时拿它去认领会把
    // 「Task name 不匹配」的父历史重放派发书误认成本次任务书（实测反例见单测）。
    const agentPath = meta.agentPath;
    let text: string | undefined;
    if (path && isInsideCodexHome(path, codexHomeDir())) {
      try {
        text = await readRolloutText(path);
      } catch {
        text = undefined; // 读盘失败（文件还没落 / 被占用 / 权限 / 坏帧）静默
      }
    }
    if (this.disposed) return;
    const forked = text ? isForkedRolloutHead(text) : false;
    // 模型/角色先按 fork 判定回填（fork 型降为 inherited，不冒充引擎权威值）。
    this.applySubagentMeta(card, meta, forked);
    if (!text || !agentPath) return;
    const body = extractSubagentTaskPrompt(text, agentPath);
    if (!body) return;
    // 卡可能已在读盘期间收掉 —— 再查一次，绝不复活。
    const live = this.subagentCards.get(meta.threadId);
    if (!live || live !== card) return;
    this.attachSubagentTaskPrompt(meta.threadId, body, { authoritative: true });
  }

  /** cancel 级联：父线程的 turn/interrupt 不会波及子代理线程 —— 逐个补发中断；
   *  失败静默（子代理可能已收尾，卡片由各自 turn/completed 兜底关闭）。 */
  private interruptSubagents(): void {
    if (!this.subagentCards.size) return;
    let rpc;
    try {
      rpc = this.requireRpc();
    } catch {
      return; // 连接未建立 —— 没有子代理可跑
    }
    for (const [subThread, card] of this.subagentCards) {
      if (!card.codexTurnId) continue;
      void rpc.request('turn/interrupt', { threadId: subThread, turnId: card.codexTurnId }).catch(() => {});
    }
  }

  /**
   * 由 `total` 差值与引擎单次快照（`last`）构造结算行 —— prompt 回合与后台回合
   * **共用一套**（此前两处逐字重复，各自演化）。`baseline` 为空（恢复线程后的
   * 首回合尚未推基线）时退回单次快照口径：粗略但可观测，绝不发半份数据。
   *
   * `totalTokens` 由共享件恒重算（不再沿用引擎的 `last.totalTokens`）；
   * `cached > input` 的第三方端点归一也由共享件无条件应用。
   */
  private settleUsage(baseline: UsageBreakdown | undefined, apiCalls: number): UsageInfo | undefined {
    const last = this.lastTurnUsage;
    const extras = {
      apiCalls: apiCalls || undefined,
      contextUsed: last?.contextUsed,
      contextMax: last?.contextMax,
    };
    if (this.latestTotalUsage && baseline) {
      return usageFromBreakdown(diffBreakdown(this.latestTotalUsage, baseline), extras);
    }
    if (!last) return undefined;
    return usageFromBreakdown(breakdownOf(last.inputTokens ?? 0, last.cachedInputTokens ?? 0, last.outputTokens ?? 0), extras);
  }

  /** 压缩中的回合账守卫：本回合内（background 压缩回合或 prompt 回合内联自动
   *  压缩）到达的 tokenUsage 是**摘要任务自身**的用量，`lastTurnUsage.contextUsed`
   *  会被它覆盖成小值。压缩后真实水位要等下一个 tokenUsage 帧回填（见 usage.update
   *  分支的 backfill，回填后 `compactBeforeUsed` 会被清空）。在那之前收尾的回合账
   *  只能保留压缩前水位，绝不能把摘要 token 持久化成会话占用（BP-ENG-008）。 */
  private applyCompactContextGuard(usage: UsageInfo | undefined): UsageInfo | undefined {
    if (this.compactBeforeUsed == null) return usage;
    return { ...(usage ?? {}), contextUsed: this.compactBeforeUsed };
  }

  /** 子代理 token 并入：回合结算（prompt / background 先到先结）时把已收卡子代理的
   *  用量加进统计行，并一次清一次不重复计（对齐 kimi KAP 子代理 stats 并入口径）。 */
  private mergeSubagentUsage(usage: UsageInfo | undefined): UsageInfo | undefined {
    const { b: sub, calls: subCalls } = this.pendingSubagentTotal();
    // 分账段必须在清池**之前**取（清池即清分账槽）。
    const segs = this.pendingSubagentSegments();
    this.pendingSubagentByModel.clear();
    if (!sub && !subCalls) return usage;
    const base = breakdownOf(usage?.inputTokens ?? 0, usage?.cachedInputTokens ?? 0, usage?.outputTokens ?? 0);
    const merged = usageFromBreakdown(addBreakdown(base, sub), {
      apiCalls: (usage?.apiCalls ?? 0) + subCalls || undefined,
      contextUsed: usage?.contextUsed,
      contextMax: usage?.contextMax,
      byModel: segs,
    });
    return merged;
  }

  /** 在途用量快照（error 收尾兜底 / 退出冲账 / 周期检查点）—— 与两条真实收尾
   *  路径（`settleUsage` → `usageFromBreakdown`）**字段集同源**：合计走
   *  `addBreakdown`，出口走 `snapshotFromBreakdown`，归一在两者内部无条件应用。
   *  子代理用量按 `mergeSubagentUsage` 的算术**只读**并入 —— 严禁调用它本身
   *  （会清空 pendingSubagentUsage 槽）。纯只读；零累计返回 null。 */
  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    const baseline = this.backgroundTurnActive ? this.bgUsageBaseline : this.turnUsageBaseline;
    if (!this.latestTotalUsage || !baseline) return null;
    // 差值层归一一次（`total` 与基线都是原始快照），再与**已归一**的子代理池相加。
    const pool = this.pendingSubagentTotal();
    const total = addBreakdown(normalizeBreakdown(diffBreakdown(this.latestTotalUsage, baseline)), pool.b);
    const apiCalls = (this.backgroundTurnActive ? this.bgApiCalls : this.turnApiCalls) + pool.calls;
    return snapshotFromBreakdown(total, apiCalls, this.lastTurnUsage?.contextUsed, this.pendingSubagentSegments());
  }

  /** 收卡（幂等）：终态 + 尾部正文作摘要（引擎不为子代理回合提供结果摘要字段）。 */
  private closeSubagentCard(thread: string, status: ToolCallStatus): void {
    const card = this.subagentCards.get(thread);
    if (!card) return;
    // 终态：先冲刷在途正文尾条（最后一段正文可能还在节流窗口里，绝不丢），再停表。
    card.stream.close();
    // 子代理用量并入待结算池：下一个回合统计行（prompt 或 background）统一加上。
    // **入池前必须先归一**（第三方端点 cached > input）——池的和式与父线程差值相加，
    // 而归一**对加法不成立**（normalize(a+b) ≠ normalize(a)+normalize(b)，
    // 见 turnUsage 的 `normalizeBreakdown` 注释）：池里存未归一的量会让出口那次
    // 归一把父线程已含的 cache 再加一遍。池的契约 = 只存已归一的量。
    if (card.usageAccum) {
      // 按子代理模型分账入池（空模型名 = 引擎未报，只进总量不成段）。
      const key = card.model ?? '';
      const cur = this.pendingSubagentByModel.get(key);
      const nb = normalizeBreakdown(card.usageAccum);
      this.pendingSubagentByModel.set(key, { b: addBreakdown(cur?.b, nb), calls: (cur?.calls ?? 0) + (card.apiCalls ?? 0) });
    } else if (card.apiCalls) {
      const key = card.model ?? '';
      const cur = this.pendingSubagentByModel.get(key);
      this.pendingSubagentByModel.set(key, { b: cur?.b ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, calls: (cur?.calls ?? 0) + card.apiCalls });
    }
    this.subagentCards.delete(thread);
    log.debug('engine.codex', 'subagent card closed', { threadId: thread, status });
    const summary = card.textBuf.trim();
    const closed = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: card.toolCallId,
        status,
        content: buildToolContent({
          // 收卡摘要即 textBuf **全文**：不计大小、不截断（用户 2026-09-23 明确要求：
          // 子代理结果是下游 AI 的行动依据，截断即无据可依）—— 旧口径是尾窗
          // 2000 / 32KB（保尾弃头），已废（上限常量已删除）。「数据层不截断」；
          // 显示层折叠不在此列。
          text: summary ? summary : undefined,
          // 收卡时仍没拿到任务书 → 如实挂中性占位（引擎的异步派发不回传 prompt 的实测形态）。
          ...(card.taskPromptSent ? {} : { taskPromptMissing: true }),
        }),
      },
      { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
    );
    if (closed) this.emit(closed);
  }

  /** 引擎自发回合收尾：发 stopReason='background' 的结束事件（关闭流式
   *  caret、清残留授权卡）并恢复 idle；不产统计行，消费方（通知/赛马/
   *  自动压缩）按 stopReason 过滤。 */
  private endBackgroundTurn(turn: Json | undefined): void {
    this.backgroundTurnActive = false;
    const bgCodexId = this.backgroundCodexTurnId;
    this.backgroundCodexTurnId = '';
    // 仅当活动 turn id 仍属于该 background 回合才清空 —— 竞态下它可能已是
    // 排队 prompt 回合的 id，清掉会让那回合的 cancel/steer 变哑弹。
    if (this.activeCodexTurnId && this.activeCodexTurnId === bgCodexId) this.activeCodexTurnId = '';
    this.cancelRequested = false;
    // 本地回合号用自己的（竞态时 this.turnId 已属排队 prompt 回合）。
    const localTurn = this.backgroundLocalTurnId || this.turnId;
    this.backgroundLocalTurnId = 0;
    // 自发回合（goal 续跑 / compact / review）终态同样结清提问卡：回合已结束，
    // 未答问题不可能再作答 —— 显式收口（只收本回合，绝不留 pending）。
    this.settleOpenQuestions('turn-end', { turnId: localTurn });
    const status = String(turn?.status ?? 'completed');
    const err = turn?.error as Json | undefined;
    if (status === 'failed' && err) {
      const bgFailMessage = String(err.message ?? 'turn failed');
      // 与 error 通知 / prompt 收尾同口径：不完整响应（#53451）显式声明终态不可重试。
      this.emit({
        type: 'error',
        turnId: localTurn,
        source: 'provider',
        message: bgFailMessage,
        ...(INCOMPLETE_RESPONSE_RE.test(bgFailMessage) ? { transient: false } : {}),
      });
    }
    // goal 续跑是用户要看/要复制的真实回答 → showStats 让渲染层照常出统计行
    // （复制 + token + 参与 Worked-for 回合折叠，与 kimi KAP 通道对齐）；
    // 压缩等内部回合不发。token 用回合前后 thread 级 `total` 差值（同 prompt 口径）。
    const isCompact = this.backgroundIsCompact;
    this.backgroundIsCompact = false;
    const usage = this.settleUsage(this.bgUsageBaseline, this.bgApiCalls);
    // 压缩回合收尾时压缩后的真实水位还没到（它由紧随其后的下一次
    // `thread/tokenUsage/updated` 回填卡面）。本回合内的 tokenUsage 帧是**摘要调用
    // 自身**的用量（小值），绝不能写成持久化的 `turn_end.contextUsed` —— 那会让
    // 重启/跨端种子把「摘要任务 601 token」当会话占用（BP-ENG-008）。此时保留压缩前
    // 水位；下一条消息的 tokenUsage 才是压缩后真值（`!backgroundIsCompact` 分支回填）。
    const settledUsage: UsageInfo | undefined = isCompact
      ? this.applyCompactContextGuard(usage)
      : usage;

    // 压缩卡兜底收尾（见 settleCompactCardFallback）。看门狗火警判断同 prompt 路径
    // （background 回合期间看门狗 disarmed，此判断为防御性一致性）。
    if (isCompact) {
      const compactStatus =
        status === 'interrupted' && this.watchdogFiredTurnId === localTurn ? 'failed' : status;
      this.settleCompactCardFallback(compactStatus, localTurn);
    }
    this.bgUsageBaseline = undefined;
    this.emit({
      type: 'turn.ended',
      turnId: localTurn,
      stopReason: 'background',
      // goal 不活跃（完成/清除/暂停）= 引擎不会再自起下一轮 → 标 goal-idle，
      // 渲染层据此补发排队消息（否则消息滞留到用户下次操作，顺序还会倒置）。
      backgroundKind: isCompact ? 'compact' : this.lastGoal?.status === 'active' ? undefined : 'goal-idle',
      showStats: isCompact ? undefined : true,
      usage: this.mergeSubagentUsage(settledUsage),
      durationMs: this.turnDurationMs(turn),
      // 降级快照：只有启动嗅探，pendingCont 恒 0（见 bgAlive 注释）。
      backgroundPending: this.bg.hasPending(),
    });
    // prompt 回合在飞（排队消息撞进续跑）时不发 idle —— 那回合自己收尾。
    if (!this.turnDone && !this.disposed) this.emit({ type: 'session.status', status: 'idle' });
  }

  /**
   * 压缩卡兜底收尾（2026-10-11 事故修复）。
   *
   * 为什么需要：完成帧缺失（引擎只发进行帧 / 帧丢失 / 回合中断）时，卡会一直
   * 停在进行态转圈，直到加载期被收敛成「未发生压缩」—— 对已发生的压缩是错误
   * 语义，对中断的压缩（`interrupted`）才是对的。故回合收尾必须主动定案。
   *
   * 两个调用点：`endBackgroundTurn`（压缩 background 回合）与 prompt 回合收尾
   * （引擎在普通回合内**内联**自动压缩时，卡挂在 prompt 回合上，见上游
   * `run_pre_sampling_compact`）。
   *
   * 让位规则：
   *   ① `compactCardSettled` 已置位（完成帧/兜底已收尾）→ 不覆盖真实结果
   *      （同 id upsert 会把「已压缩上下文 X→Y」顶成无数字版本）；
   *   ② 本回合从未见过压缩 item（cardId 空）→ 防「引擎吞掉压缩请求」时
   *      凭空造出假卡；
   *   ③ 卡不属于本回合（compactLocalTurnId 不匹配）→ 防跨回合残留误报。
   *
   * 状态三分（对齐 OMP 同类兜底与 2026-10-03「失败不得静默伪装成功」收口）：
   *   completed → 成功卡（数字随后由 usage.update 回填，见下方补 reportId）；
   *   failed    → 失败卡（引擎原文已由 error 事件承载）；
   *   其余（interrupted / cancelled / 未知）→ canceled +「未发生压缩」。
   */
  private settleCompactCardFallback(status: string, turnId: number): void {
    if (this.compactCardSettled) return;
    const cardId = this.compactReportId || this.compactCardId || undefined;
    if (!cardId) {
      // 本回合没有卡：起跑快照（引擎吞掉压缩请求）或上一轮残留均作废 ——
      // 不清会让下一轮 started 帧的「保留快照」分支误用旧水位（复审实证的
      // 数字失真通路）。
      this.compactBeforeUsed = undefined;
      return;
    }
    if (this.compactLocalTurnId != null && this.compactLocalTurnId !== turnId) return;
    const ok = status === 'completed';
    const failed = status === 'failed';
    if (ok) {
      // 成功路径必有完成帧；走到兜底 = 完成帧缺失（丢帧/上游吞错）——留一条
      // warn 供事后对账（post-turn 自动压缩失败被上游吞成 completed 时，
      // 这是唯一可观测信号；该路径需显式配置，默认关闭）。
      log.warn('engine.codex', 'compaction card settled without completion frame', { turnId, cardId });
    }
    const settled = buildToolCard(
      {
        turnId: this.compactLocalTurnId ?? turnId,
        toolCallId: cardId,
        title: ok
          ? L('已压缩上下文', 'Context compacted')
          : failed
            ? L('上下文压缩失败', 'Context compaction failed')
            : L('未发生压缩', 'No compaction happened'),
        toolKind: 'compact',
        status: ok ? 'completed' : failed ? 'failed' : 'canceled',
      },
      { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
    );
    if (settled) this.emit(settled);
    this.compactCardSettled = true;
    // 成功收尾补上待回填 id（进行帧分支清过 reportId；完成帧缺失场景只有
    // cardId）—— 数字仍可由下一条消息的 usage.update 升级为 X→Y·释放 Z。
    if (ok && this.compactReportId == null) this.compactReportId = cardId;
  }

  // -------------------------------------------------- 后台子代理挂起账本
  // spawn_agent 异步子代理 → bgAlive 计数（降级收账模式，缘由见字段注释）；
  // 「消停」判定与完成语义延迟的契约见 types.ts background.status /
  // turn.ended.backgroundPending。pending 恒 0（不开 pendingCont）。

  /** 启动嗅探（按子代理线程 id 去重）：spawn item 的每个接收线程与
   *  SubAgentActivity(started) 各是一条到达路径，计数每次变化广播快照。 */
  private countBackgroundAgent(agentThread: string, title?: string): void {
    if (!agentThread) return;
    if (!this.bg.register(agentThread, { title })) return;
    log.info('engine.codex', 'background subagent start sniffed (degraded)', { alive: this.bg.alive, agentThreadId: agentThread });
  }

  /** 终结减记：观测到子代理终态（SubAgentActivity completed/interrupted、
   *  子线程 turn/completed）即出位并减一广播。出位后该线程若再次
   *  started/被 spawn 会经 countBackgroundAgent 重新计数，语义自洽；
   *  减记只让「消停」提前成立，接续回合自起跑照常（其收尾 turn.ended 按
   *  当时账本快照带 backgroundPending，由消费方正常结算）。 */
  private releaseBackgroundAgent(agentThread: string): void {
    if (!agentThread) return;
    if (!this.bg.settle({ key: agentThread, onUnderflow: 'ignore' })) return;
    log.info('engine.codex', 'background subagent terminated (degraded)', { alive: this.bg.alive, agentThreadId: agentThread });
  }

  /** 收账兜底：引擎串行保证新回合起跑时此前的后台结果已被接续回合消费
   *  （仍活着的也只能放弃跟踪），故在新回合（prompt / 自发）起点清零并广播兜底快照。
   *  **刻意不清 key 集**（`drain` 的契约）：清了之后同线程 id 的迟到 started 会重新
   *  记上一笔永远等不到终态的假账 —— 正是这条路径的死锁形态（`AGENTS.md:17`
   *  「只向少计方向容错」）。 */
  private settleBackgroundLedgerOnTurnStart(): void {
    this.bg.drain();
  }

  /** 引擎（重）启动归零 + 广播 reset — 账本计数自愈点。 */
  private resetBackgroundLedger(): void {
    this.bg.rollback();
  }

  /** Map codex ThreadItem lifecycle into tool.upsert / message events. */
  /** 用 v1/v2 专有协作工具名反推 thread 实际 multi-agent 版本。 */
  private noteCollabTool(tool: string): void {
    const t = tool.trim().toLowerCase();
    let next: CodexMultiAgentVersion | undefined;
    if (V1_ONLY_COLLAB_TOOLS.has(t)) next = 'v1';
    else if (V2_ONLY_COLLAB_TOOLS.has(t)) next = 'v2';
    if (!next || next === this.curMultiAgentVersion) return;
    this.curMultiAgentVersion = next;
    this.emit({ type: 'session.meta', patch: { codexMultiAgentVersion: next } });
    log.info('engine.codex', 'multi-agent version inferred from collab tool', { tool: t, version: next });
  }

  // -------------------------------------- 主工具卡生命周期（内核件 registry）
  // codex 的主工具卡是**补丁语义**：`item/started` 开卡帧带 command / locations 等结构，
  // `item/completed` 只带本帧新增的字段（如 aggregatedOutput）。C1 回归锚点：
  // 「command 缺失的完成帧不得带该键」—— 渲染层 `{...prev,...next}` 合并靠缺席键保活，
  // 显式 undefined 会擦掉。故终态帧**保持补丁形状**，但 content 的取值来自 registry
  // 合并后的状态：开卡已有、终态未变的字段（command 等）由 registry 回填；merge 一旦
  // 退化成整卡重建，这些字段就会从终态帧消失（回放快照/单元回归立刻红）。

  /** 开卡/进度帧：registry 建卡/合并，事件帧按 registry 归一化状态重建（开卡帧自包含）。 */
  private openToolCard(frame: ToolCardFrame, opts: ToolCardOpts): ToolUpsertEvent | undefined {
    if (!frame.toolCallId) return undefined;
    const existing = this.toolCards.get(frame.toolCallId);
    // 二次开卡可能落在后续回合（背景回合迟到帧）：registry 归属开卡回合，
    // 事件 turnId 仍按本帧（对齐 claude/kimi 的既有行为）。
    const state = this.toolCards.upsert(frame.toolCallId, existing?.turnId ?? frame.turnId, {
      toolName: frame.toolName,
      toolKind: frame.toolKind,
      title: frame.title,
      status: frame.status,
      content: frame.content,
      locations: frame.locations,
    });
    return this.toolCardFrame(state, frame.turnId, opts);
  }

  /** 终态帧：只把**本帧变化**的 content 键交给 registry（补丁语义），再把 registry
   *  合并后的值回填进本帧仍**声明**的字段。
   *
   *  - 未开卡（跨回合/跨代迟到终态）：显式 `openAndSettle` 单帧兜底 —— 保持迁移前
   *    「终态帧可自成一卡」的行为，不因内核接入丢卡；
   *  - 已开卡：registry 归属开卡回合（后台任务可能在后续回合收尾，事件 turnId 仍发本帧回合）；
   *  - 引擎未声明（item 里没有）的字段不重发 —— 渲染层合并负责保活（C1 语义）。 */
  private settleToolCard(
    frame: ToolCardFrame & { status: ToolCallStatus },
    opts: ToolCardOpts,
  ): ToolUpsertEvent | undefined {
    if (!frame.toolCallId) return undefined;
    // 防御：调用方按 `isTerminal(status)` 分流，非终态帧绝不该走 settle（registry 会抛）。
    if (!isTerminal(frame.status)) return this.openToolCard(frame, opts);
    const fields = {
      ...(frame.toolName === undefined ? {} : { toolName: frame.toolName }),
      ...(frame.toolKind === undefined ? {} : { toolKind: frame.toolKind }),
      ...(frame.title === undefined ? {} : { title: frame.title }),
      ...(frame.locations === undefined ? {} : { locations: frame.locations }),
    };
    const existing = this.toolCards.get(frame.toolCallId);
    if (existing === undefined) {
      const state = this.toolCards.openAndSettle(frame.toolCallId, frame.turnId, {
        ...fields,
        status: frame.status,
        ...(frame.content === undefined ? {} : { content: frame.content }),
      });
      return this.toolCardFrame(state, frame.turnId, opts);
    }
    const changed = changedToolContent(existing.content, frame.content);
    const state = this.toolCards.settle(frame.toolCallId, existing.turnId, {
      ...fields,
      status: frame.status,
      ...(changed === undefined ? {} : { content: changed }),
    });
    // 本帧声明的键取 registry 合并值（开卡结构由 merge 保活）；未声明键留在 state 里，
    // 由渲染层合并保活 —— 这正是 C1 回归锚点要求的帧形状。
    const content = declaredToolContent(state.content, frame.content);
    return buildToolCard(
      {
        turnId: frame.turnId,
        toolCallId: frame.toolCallId,
        ...fields,
        status: state.status,
        ...(content === undefined ? {} : { content }),
      },
      opts,
    );
  }

  /** registry 状态 → 完整结构帧（开卡 / openAndSettle 兜底用）。 */
  private toolCardFrame(
    state: ToolCardState,
    turnId: number,
    opts: ToolCardOpts,
  ): ToolUpsertEvent | undefined {
    return buildToolCard(
      {
        turnId,
        toolCallId: state.toolCallId,
        ...(state.toolName === undefined ? {} : { toolName: state.toolName }),
        ...(state.toolKind === undefined ? {} : { toolKind: state.toolKind }),
        ...(state.title === undefined ? {} : { title: state.title }),
        status: state.status,
        ...(state.content === undefined ? {} : { content: state.content }),
        ...(state.locations === undefined ? {} : { locations: state.locations }),
      },
      opts,
    );
  }

  private onItem(item: Json | undefined, turnId: number, phase: 'started' | 'completed'): void {
    if (!item) return;
    const id = String(item.id ?? '');
    switch (item.type) {
      case 'userMessage': {
        // steer 确认锚点：pending input 被引擎 drain 时会产出带
        // client_user_message_id 的 userMessage item —— 此刻才真正发给 LLM，
        // 此前 turn/steer 只是被接受。其余 userMessage 继续忽略（由 delta 覆盖）。
        const clientId = String(item.clientId ?? '');
        if (clientId && this.pendingSteerIds.delete(clientId)) {
          this.emit({ type: 'steer.confirmed', turnId, messageId: clientId });
        }
        return;
      }
      case 'commandExecution': {
        const status = mapItemStatus(String(item.status ?? 'inProgress'));
        // 命令原文与输出分段持有：**缺值不带键**（`buildToolContent` 只在有值时建键）——
        // 否则显式 `undefined` 会在渲染层 `{...prev, ...next}` 合并里把已存的原文擦掉
        //（同 taskPrompt / subagent 的既有先例）。
        const command = item.command != null ? String(item.command) : '';
        const frame: ToolCardFrame & { status: ToolCallStatus } = {
          turnId,
          toolCallId: id,
          // 空命令行保留原占位标题（`shellCommandTitle` 对空白输入返回空串，故按 trim 判定）：
          // 清洗本身由 execute-only 策略承担，这里传的是**未清洗**的原始命令行。
          title: command.trim() || 'command',
          toolKind: 'execute',
          status,
          content: buildToolContent({
            command: item.command != null ? command : undefined,
            text: item.aggregatedOutput ? String(item.aggregatedOutput) : undefined,
          }),
        };
        // 判据是 `item.status`（camelCase 词表），不是通知方法名：completed 帧按终态
        // merge（开卡 command 由 registry 回填），其余按进度帧 upsert。
        const opts: ToolCardOpts = { cwd: this.opts.cwd, cleanTitle: 'execute-only' };
        const cmdCard = isTerminal(status)
          ? this.settleToolCard(frame, opts)
          : this.openToolCard(frame, opts);
        if (cmdCard) this.emit(cmdCard);
        return;
      }
      case 'fileChange': {
        const changes = Array.isArray(item.changes) ? (item.changes as Json[]) : [];
        const paths = changes.map((c) => String(c.path ?? '')).filter(Boolean);
        const status = mapItemStatus(String(item.status ?? 'inProgress'));
        const frame: ToolCardFrame & { status: ToolCallStatus } = {
          turnId,
          toolCallId: id,
          title: paths.length ? `${L('修改', 'Edit')} ${paths.map((p) => p.split(/[\\/]/).pop()).join(', ')}` : L('修改文件', 'Edit files'),
          toolKind: 'edit',
          status,
          // 虚拟协议路径由 builder 统一过滤；无可保留项则不建键。
          locations: paths,
        };
        const opts: ToolCardOpts = { cwd: this.opts.cwd, cleanTitle: 'execute-only' };
        const editCard = isTerminal(status)
          ? this.settleToolCard(frame, opts)
          : this.openToolCard(frame, opts);
        if (editCard) this.emit(editCard);
        return;
      }
      case 'mcpToolCall': {
        const status = mapItemStatus(String(item.status ?? 'inProgress'));
        const frame: ToolCardFrame & { status: ToolCallStatus } = {
          turnId,
          toolCallId: id,
          title: `${String(item.server ?? 'mcp')}.${String(item.tool ?? '')}`,
          toolKind: 'other',
          status,
        };
        const opts: ToolCardOpts = { cwd: this.opts.cwd, cleanTitle: 'execute-only' };
        const mcpCard = isTerminal(status)
          ? this.settleToolCard(frame, opts)
          : this.openToolCard(frame, opts);
        if (mcpCard) this.emit(mcpCard);
        return;
      }
      case 'webSearch': {
        // 单帧终态型 item（协议只给 completed 语义）：首帧即终态，走 openAndSettle 兜底入口。
        const frame: ToolCardFrame & { status: ToolCallStatus } = {
          turnId,
          toolCallId: id,
          title: `${L('搜索', 'Search')}: ${String(item.query ?? '')}`,
          toolKind: 'fetch',
          status: 'completed',
        };
        const searchCard = this.settleToolCard(frame, {
          cwd: this.opts.cwd,
          cleanTitle: 'execute-only',
        });
        if (searchCard) this.emit(searchCard);
        return;
      }
      case 'collabToolCall':
      case 'collabAgentToolCall': {
        const tool = String(item.tool ?? '');
        this.noteCollabTool(tool);
        // spawn：每个接收线程对应一张子代理任务卡（SubAgentActivity 随后补路径
        // 标题）—— 卡片即 spawn 的可视化，不再落通用的 "Agent spawn_agent" 行。
        if (tool === 'spawn_agent') {
          const receivers = Array.isArray(item.receiverThreadIds) ? (item.receiverThreadIds as unknown[]) : [];
          // 派发任务书：codex 的 spawn item 自带 prompt（CollabAgentToolCallItem.prompt
          // = render_input_preview(子代理输入文本) 逐条原样拼接，首帧 InProgress 就有，
          // 见 codex-rs/core/src/tools/handlers/multi_agents/spawn.rs:66,85）——卡片即
          // spawn 的可视化，任务书随首帧挂上；卡已开过则由 subagentCard 补增量帧。
          const taskPrompt = captureTaskPrompt(item.prompt);
          // 模型：spawn item 的 `model` 是引擎自报的权威值；**缺席时不再留空** ——
          // codex 未指定模型的 fork/新线程按语义继承父模型（子线程 rollout 实测
          // thread_settings_applied.model === 父模型），标 modelSource='inherited'
          // 让卡面以 ≈ + 提示区分推断，绝不与自报值同形。
          const engineModel = item.model == null ? undefined : String(item.model);
          const fallbackModel = engineModel ?? (this.modelId || undefined);
          const subagentMeta: { model: string; modelSource: 'engine' | 'inherited' } | undefined = fallbackModel
            ? { model: fallbackModel, modelSource: engineModel ? 'engine' : 'inherited' }
            : undefined;
          // 每个接收线程 = 一个异步后台子代理：开卡 + 挂起账本计数（去重
          // 在 countBackgroundAgent 内，item/started 与 completed 双到无害）。
          for (const r of receivers) {
            this.subagentCard(String(r), subagentMeta, taskPrompt);
            this.countBackgroundAgent(String(r));
            // v2 取证：spawn item 在 v2 下**不会到达**（不发公开 item），故这条主要服务
            // v1 与「SubAgentActivity 缺失」的兜底；v2 的常规触发点是 subAgentActivity。
            this.ensureSubagentMeta(String(r));
          }
          return;
        }
        const collabCard = buildToolCard(
          {
            turnId,
            toolCallId: id,
            title: `Agent ${tool}`,
            toolKind: 'other',
            status: mapItemStatus(String(item.status ?? 'inProgress')),
          },
          { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
        );
        if (collabCard) this.emit(collabCard);
        return;
      }
      case 'subAgentActivity': {
        // 子代理生命周期（父线程上下文发出，started/completed 通知成对到达 ——
        // 以下操作全幂等）：started 开卡/补路径标题；interrupted 收卡；
        // interacted 是 send_message 往返的噪音。
        const agentThread = String(item.agentThreadId ?? '');
        if (!agentThread) return;
        const kind = String(item.kind ?? '');
        if (kind === 'started') {
          const card = this.subagentCard(agentThread);
          const path = String(item.agentPath ?? '');
          // 第二条启动嗅探路径（spawn item 的 receiverThreadIds 为空时兜底），
          // 与 spawn 分支共用按 id 去重；路径作标题（先有路径后到也无所谓）。
          this.countBackgroundAgent(agentThread, path ? agentDisplayName(path) : undefined);
          if (path && card.path !== path) {
            card.path = path;
            const titlePatch = buildToolCard(
              { turnId, toolCallId: card.toolCallId, title: agentDisplayName(path) },
              { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
            );
            if (titlePatch) this.emit(titlePatch);
          }
          // v2 的常规取证触发点：`subAgentActivity(started)` 是 v2 下**唯一**必然到达的
          // 开卡信号（spawn item 不发）。此时 agent_path 已就绪，正好作任务书信封的认领键。
          //
          // **followup 复用同一线程时必须重新取证**：`followup_task` 复用
          // `receiver_thread_id`（不新建线程），第二轮开工信号带的是同一个 threadId ——
          // 若按 threadId 永久记账，第二轮就再也刷不到新的模型/任务书（实测反例：
          // 第二轮 `ensureSubagentMeta` 直接 SKIP）。故 started 时清掉该线程的记账。
          // 注意与「任务书取第一条」的联动：清账后重取仍会命中同一条 NEW_TASK 信封，
          // 卡面保持「一次派发 = 一张卡 = 一份任务书」的自洽语义（不追第二次派发书）。
          this.subagentMetaDone.delete(agentThread);
          this.ensureSubagentMeta(agentThread);
        } else if (kind === 'interrupted') {
          this.closeSubagentCard(agentThread, 'canceled');
          this.releaseBackgroundAgent(agentThread);
        } else if (kind === 'completed') {
          // 与 started 成对的终态通知：卡片收尾等子线程 turn/completed（带尾部
          // 摘要），这里只管挂起账本减记（幂等，双到无害）。
          this.releaseBackgroundAgent(agentThread);
        }
        return;
      }
      case 'contextCompaction': {
        // 压缩渲染为一条工具行；完成后的真实释放量由下一次 tokenUsage 回填。
        //
        // 【2026-10-11 事故修复】生命周期判据必须按**通知方法名**（item/started vs
        // item/completed），不能依赖 `item.status`：codex app-server 协议里
        // `ThreadItem::ContextCompaction` 只有 `id` 字段（对照 FileChange/McpToolCall
        // 均带 status；见 codex-rs/app-server-protocol v2/item.rs），`item.status`
        // 恒缺席 → 旧实现的 completed 分支永不可达 → 完成帧被误判为进行帧 →
        // 卡片永远转圈（用户实测）。status 判据保留作并集兼容。
        //
        // 完成帧发**简单完成卡**即时收尾（数字待回填，见 usage.update 分支）；
        // 不能只记录 reportId 不发卡 —— 完成帧与回填之间隔着用户下一条消息，
        // 那段窗口里卡片会停在上一帧（进行态）或凭空消失。
        const completed = phase === 'completed' || item.status === 'completed';
        // 引擎侧事实兜底：background 回合内出现压缩 item 即认定为压缩回合，
        // 不依赖 compactPending 的新鲜度（其有效窗过期/漏标的场景）。
        // 首帧顺带复位收尾标志：起跑判定漏标（自动压缩等）时 settled 可能残留
        // 上一压缩回合的 true，不复位会让兜底对进行态卡让位、转圈卡永不收尾。
        if (this.backgroundTurnActive && !this.backgroundIsCompact) {
          this.backgroundIsCompact = true;
          this.compactCardSettled = false;
        }
        // 回合号按**引擎回合归属**取：压缩回合在飞时用其本地回合号 —— 竞态下
        // （压缩帧晚于排队 prompt 回合到达）`this.turnId` 已属排队回合，item 帧
        // 挂错号会让 endBackgroundTurn 的回合匹配让位、真兜底被跳过，随后又被
        // prompt 回合的终态误定案（复审实证）。
        const compactTurnId = this.backgroundTurnActive && this.backgroundLocalTurnId
          ? this.backgroundLocalTurnId
          : turnId;
        if (!completed) {
          // before 判据补「属本轮」：background 起跑那一刻同时清了 cardId，故
          // 「before 在、cardId 也非空」只可能是上一轮残留（canceled/failed 收尾
          // 不补 reportId、不清理）——沿用旧水位会让下一轮（尤其内联自动压缩）
          // 的释放量失真（复审实证）。
          if (this.compactBeforeUsed == null || this.compactCardId != null) {
            this.compactBeforeUsed = this.lastContextUsed || undefined;
          }
          // 新压缩开始 → 作废上一压缩回合的待回填机会（水位已变，旧 before 不再适用），
          // 并复位收尾标志（同回合第二张卡的完成帧缺失时，兜底仍须为它收尾）。
          this.compactReportId = undefined;
          this.compactCardId = id;
          this.compactLocalTurnId = compactTurnId;
          this.compactCardSettled = false;
          const compacting = buildToolCard(
            {
              turnId: compactTurnId,
              toolCallId: id,
              title: L('正在压缩上下文…', 'Compacting context…'),
              toolKind: 'compact',
              status: 'in_progress',
            },
            { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
          );
          if (compacting) this.emit(compacting);
          return;
        }
        // 完成帧收尾。降级口径：若 started 帧丢帧（仅 completed 到达），before
        // 无从取得（完成帧时刻 lastContextUsed 可能已被压缩任务用量覆盖，取它
        // 反而会写出错数）→ 卡片收尾但无 X→Y 数字（不转圈、不冒认，可接受降级）。
        const compacted = buildToolCard(
          {
            turnId: compactTurnId,
            toolCallId: id,
            title: L('已压缩上下文', 'Context compacted'),
            toolKind: 'compact',
            status: 'completed',
          },
          { cwd: this.opts.cwd, cleanTitle: 'execute-only' },
        );
        if (compacted) this.emit(compacted);
        this.compactReportId = id;
        this.compactCardId = id;
        this.compactLocalTurnId = compactTurnId;
        this.compactCardSettled = true;
        return;
      }
      case 'plan': {
        // codex 原生 Plan item（collaborationMode: plan 下模型产出 <proposed_plan>）。
        // item/started 文本为空、item/completed 才是权威全文 —— 只在非空时投
        // plan.document，渲染层据此落 Plan 文档卡（无 plan_exit 提问，
        // questionRequestId 缺省走「退 plan + 发实施指令」通用路径）。
        const text = String(item.text ?? '');
        if (text.trim()) this.emit({ type: 'plan.document', turnId, text });
        return;
      }
      default:
        // userMessage / agentMessage / reasoning 由 delta 通知覆盖；其余未知
        // item 类型 = 引擎新增能力信号，入账。
        if (!KNOWN_IGNORED_ITEMS.has(String(item.type ?? ''))) {
          compatAudit.record('codex', 'unknown-event', `item:${String(item.type ?? '')}`, item);
        }
        return;
    }
  }

  // ------------------------------------------------------ server requests

  /** 子代理线程的审批：标题标注来源代理，不再冒名父会话弹卡
   *（答复仍按 JSON-RPC request id 回路，路由不受 threadId 影响）。 */
  private subagentTagFor(params: Json): string {
    const reqThread = String(params.threadId ?? '');
    return reqThread && this.threadId && reqThread !== this.threadId
      ? `[${agentDisplayName(this.subagentCards.get(reqThread)?.path ?? '')}] `
      : '';
  }

  /** 服务端请求（审批 / 额外权限 / 结构化提问）。
   *
   *  `rpcRequestId` = 引擎侧 JSON-RPC id —— 引擎的 `serverRequest/resolved` 只回这个
   *  id（本端卡 id 它不知道），必须登记才能在被别的路径结算时收卡（见
   *  `settleResolvedServerRequest`）。旧版 rpc 层不传该参时按无登记处理（不影响应答）。 */
  private onServerRequest(method: string, params: Json, rpcRequestId?: number | string): Promise<unknown> {
    this.turnWatchdog.feed();
    const rpcKey = rpcRequestId == null ? '' : String(rpcRequestId);
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      const isExec = method.startsWith('item/commandExecution');
      const requestId = randomUUID();
      const agentTag = this.subagentTagFor(params);
      const title = isExec
        ? `${agentTag}${L('执行命令', 'Run command')}: ${String(params.command ?? L('(见工具卡片)', '(see tool card)'))}`
        : `${agentTag}${L('写入文件', 'Write file')}${params.reason ? `（${String(params.reason)}）` : ''}`;
      const options: PermissionOptionView[] = [
        { optionId: 'accept', name: L('允许一次', 'Allow once'), kind: 'allow_once' },
        { optionId: 'acceptForSession', name: L('本会话总是允许', 'Always allow in this session'), kind: 'allow_always' },
        { optionId: 'decline', name: L('拒绝', 'Reject'), kind: 'reject_once' },
      ];
      // 无人值守（赛马角色会话）：自动接受，防无人应答死锁（对齐 claude unattended）。
      if (this.opts.unattended) {
        log.debug('engine.codex', 'unattended auto-approve', { method, title: title.slice(0, 80) });
        return Promise.resolve({ decision: 'accept' });
      }
      const busyKey = `approval:${requestId}`;
      this.busyAdd(busyKey);
      if (rpcKey) this.rpcRequestIds.set(rpcKey, requestId);
      return new Promise((resolve) => {
        this.pendingApprovals.set(requestId, {
          resolve: (decision) => {
            this.busyRemove(busyKey);
            resolve({ decision });
          },
        });
        this.emit({
          type: 'permission.request',
          turnId: this.turnId,
          requestId,
          isQuestion: false,
          title,
          toolCallId: params.itemId ? String(params.itemId) : undefined,
          options,
        });
        this.emit({ type: 'session.status', status: 'awaiting' });
        this.turnWatchdog.pause();
      });
    }
    // 额外权限申请（`request_permissions` 工具，feature `request_permissions_tool` 默认关；
    // 工具一旦开启，该 ServerRequest 即会被发出）。此前落未知分支回 -32603（引擎侧工具
    // 报协议错），现按正规审批卡处理：允许一次 → 回显请求档 + scope:'turn'；本会话总是
    // 允许 → scope:'session'；拒绝 → 空档 `{permissions:{},scope:'turn'}`（与 TUI 的
    // granted_permission_profile_from_request 回显口径一致；两字段均可省 → `{}`）。
    // 无人值守（赛马角色会话）**不自动放开权限** —— 扩大沙箱面宁缺勿放，直接按拒绝回包。
    if (method === 'item/permissions/requestApproval') {
      const requestId = randomUUID();
      const requested =
        params.permissions && typeof params.permissions === 'object' && !Array.isArray(params.permissions)
          ? (params.permissions as Json)
          : {};
      const reason = params.reason == null ? '' : String(params.reason);
      const title = `${this.subagentTagFor(params)}${L('请求额外权限', 'Request additional permissions')}${reason ? `（${reason}）` : ''}`;
      if (this.opts.unattended) {
        log.debug('engine.codex', 'unattended permissions request declined', { method });
        return Promise.resolve({ permissions: {}, scope: 'turn' });
      }
      const options: PermissionOptionView[] = [
        { optionId: 'accept', name: L('允许一次', 'Allow once'), kind: 'allow_once' },
        { optionId: 'acceptForSession', name: L('本会话总是允许', 'Always allow in this session'), kind: 'allow_always' },
        { optionId: 'decline', name: L('拒绝', 'Reject'), kind: 'reject_once' },
      ];
      const busyKey = `approval:${requestId}`;
      this.busyAdd(busyKey);
      if (rpcKey) this.rpcRequestIds.set(rpcKey, requestId);
      return new Promise((resolve) => {
        this.pendingApprovals.set(requestId, {
          resolve: (decision) => {
            this.busyRemove(busyKey);
            const scope = decision === 'accept' ? 'turn' : decision === 'acceptForSession' ? 'session' : undefined;
            resolve(scope ? { permissions: requested, scope } : { permissions: {}, scope: 'turn' });
          },
        });
        this.emit({
          type: 'permission.request',
          turnId: this.turnId,
          requestId,
          isQuestion: false,
          title,
          toolCallId: params.itemId ? String(params.itemId) : undefined,
          options,
        });
        this.emit({ type: 'session.status', status: 'awaiting' });
        this.turnWatchdog.pause();
      });
    }
    // request_user_input = 模型结构化提问（1-3 问，选项 2-3 个，自由文本
    // 由客户端补 Other 项）：逐问出提问卡，收齐按 questionId → {answers:[原文]}
    // 回包。Default 模式需 spawn flag（见 start() 的 features.default_mode_request_user_input）。
    if (method === 'item/tool/requestUserInput') {
      return this.surfaceQuestionFlow(params, rpcKey);
    }
    // 未知 server request：回 -32603 拒绝（引擎侧自行降级），同时入账 —
    // 新增审批类型不适配会卡掉对应功能，这是唯一可见信号。
    compatAudit.record('codex', 'unknown-event', `serverRequest:${method}`, params);
    return Promise.reject(new Error(`unsupported server request: ${method}`));
  }

  // ------------------------------------------------------ request_user_input

  /** request_user_input → 逐问出提问卡。无可解析子问题时回空 answers（不卡死）。 */
  private surfaceQuestionFlow(params: Json, rpcKey = ''): Promise<unknown> {
    const raw = Array.isArray(params.questions) ? params.questions : [];
    const questions: PendingQuestion[] = [];
    for (const item of raw.slice(0, 3)) {
      const q = item as Json;
      const question = String(q.question ?? '');
      if (!question) continue;
      const options = (Array.isArray(q.options) ? q.options : [])
        .slice(0, 3)
        .map((o) => {
          const opt = o as Json;
          return { label: String(opt.label ?? ''), description: opt.description == null ? undefined : String(opt.description) };
        })
        .filter((o) => !!o.label);
      // 协议允许 options=null（纯自由文本问）——不强制 ≥2 个选项。
      questions.push({
        questionId: String(q.id ?? question),
        question,
        header: q.header == null ? undefined : String(q.header),
        options,
      });
    }
    if (questions.length === 0) {
      compatAudit.record('codex', 'parse-error', 'requestUserInput:no-questions', params);
      return Promise.resolve({ answers: {} });
    }
    // 无人值守（赛马）：不造假答案，空 answers = 未作答（工具报 Unanswered 后续走）。
    if (this.opts.unattended) {
      log.debug('engine.codex', 'unattended question unanswered', { count: questions.length });
      return Promise.resolve({ answers: {} });
    }
    const uiId = randomUUID();
    const busyKey = `question:${uiId}`;
    this.busyAdd(busyKey);
    return new Promise((resolve) => {
      const flow: PendingQuestionFlow = {
        resolve: (result) => {
          this.busyRemove(busyKey);
          resolve(result);
        },
        questions,
        answers: {},
        uiId,
        turnId: this.turnId,
      };
      this.questionFlows.set(uiId, flow);
      // 整单登记一个 RPC id：引擎结算时收掉全部子问卡（见 settleResolvedServerRequest）。
      if (rpcKey) this.rpcRequestIds.set(rpcKey, `flow:${uiId}`);
      this.surfaceQuestionStep(flow, 0);
    });
  }

  /** 逐问出卡：子问题 idx → 一张 ask_user 卡（多问时标题带 (n/N) 进度）。 */
  private surfaceQuestionStep(flow: PendingQuestionFlow, idx: number): void {
    const q = flow.questions[idx]!;
    const requestId = `${flow.uiId}#${idx}`;
    const options: PermissionOptionView[] = q.options.map((o) => ({ optionId: o.label, name: o.label, kind: 'allow_once' }));
    options.push({ optionId: 'skip', name: L('跳过', 'Skip'), kind: 'reject_once' });
    // 开卡即落 registry（待答状态的唯一真源）；questionSteps 只绑定 flow/序号。
    this.questionSteps.bind(requestId, flow, idx, options);
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    // header + 选项说明进富正文区（对照 claude/kimi 提问卡展示）。
    const detail = [q.header ?? '', ...q.options.filter((o) => o.description).map((o) => `• ${o.label} — ${o.description}`)]
      .filter(Boolean)
      .join('\n');
    this.emit({
      type: 'permission.request',
      turnId: this.turnId,
      requestId,
      isQuestion: true,
      // 多问流程第 2 题起可回上一题（前端出回切按钮，应答 __back__）。
      canBack: idx > 0,
      title: `${prefix}${q.question}`,
      body: detail || undefined,
      options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
    this.turnWatchdog.pause();
  }

  /** 单问作答：选项 label 或 note 原文**先落 QuestionRegistry**（唯一作答写入口）；
   *  跳过/取消 = 整单空 answers（codex 协议无部分作答语义，空 = 未作答，对齐 TUI
   *  取消路径）；收齐后注入放行。收卡载荷一律由 registry 推导回带（显式跳过回
   *  `optionId:'skip'`，不是「没答」）。 */
  private answerQuestionStep(step: { flow: PendingQuestionFlow; idx: number }, optionId?: string | string[], note?: string): void {
    const { flow, idx } = step;
    const requestId = `${flow.uiId}#${idx}`;
    const noteText = note?.trim();
    // 回上一题：收掉当前卡（未答 → 取消口径，裸 resolved），同一 requestId 重出
    // 前一题的卡；引擎侧不感知，flow 挂起等改答。首题收到回切按取消兜底。
    if (!noteText && optionId === ASK_BACK_OPTION_ID) {
      if (idx > 0) {
        this.questionSteps.delete(requestId);
        this.emit({ type: 'permission.resolved', requestId });
        this.surfaceQuestionStep(flow, idx - 1);
        return;
      }
      optionId = undefined;
    }
    // 跳过 / 取消 = 整单（含未出卡步骤）作废，回空 answers。
    if (!noteText && (!optionId || optionId === 'skip')) {
      // 「跳过」= 空 selected 的**显式答案**（账上仍有答案 → 收卡回带
      // `optionId:'skip'`，折叠层不会把它误判成「未答=取消」）；取消 = 无答案。
      if (optionId === 'skip') {
        this.questions.answer(requestId, { selected: [] });
        this.questions.settle(requestId, 'skipped');
      } else {
        this.questions.settle(requestId, 'cancelled');
      }
      const echo = this.questionEcho(requestId);
      this.questionSteps.drop(requestId);
      this.cancelQuestionFlow(flow, requestId, echo);
      return;
    }
    // 作答先落 registry：收卡结论与回带载荷都从账上推导（答案不会因后续出口丢失）。
    const selected = typeof optionId === 'string' ? [optionId] : Array.isArray(optionId) ? [...optionId] : [];
    this.questions.answer(requestId, {
      selected,
      ...(noteText === undefined ? {} : { custom: noteText }),
    });
    this.questions.settle(requestId, 'answered');
    this.questionSteps.drop(requestId);
    // codex 协议选项互斥（无多选），数组仅作防御性透传。
    flow.answers[flow.questions[idx]!.questionId] = { answers: noteText ? [noteText] : Array.isArray(optionId) ? optionId : [String(optionId)] };
    this.emit({ type: 'permission.resolved', requestId, ...(this.questionEcho(requestId) ?? {}) });
    if (idx + 1 < flow.questions.length) {
      this.surfaceQuestionStep(flow, idx + 1);
      return;
    }
    this.questionFlows.delete(flow.uiId);
    this.forgetRpcRequest(`flow:${flow.uiId}`);
    flow.resolve({ answers: flow.answers });
    this.emitQuestionSettled();
  }

  /**
   * 从 registry 的作答账生成 `permission.resolved` 回带载荷（唯一回带点）。
   * - 有选项：单选回字符串 / 多选回数组（codex 无多选，数组仅防御性透传）；
   * - 只有自定义文本：回 `note`（与 codex「note 原文作答案」既有语义一致）；
   * - 显式跳过（空 selected、无 custom）：回 `optionId:'skip'` —— 这是「已跳过」的
   *   显式结论，不是「没答」；裸事件会被折叠层按未答=取消处理（契约 521）；
   * - 无答案（取消 / 终态收口）：不伪造载荷。
   */
  private questionEcho(requestId: string): { optionId?: string | string[]; note?: string } | undefined {
    const state = this.questions.get(requestId);
    const answer = state?.answer;
    if (state === undefined || answer === undefined) return undefined;
    if (answer.selected.length > 0) {
      const optionId =
        state.multi || answer.selected.length > 1 ? [...answer.selected] : answer.selected[0]!;
      return {
        optionId,
        ...(answer.custom === undefined ? {} : { note: answer.custom }),
      };
    }
    if (answer.custom !== undefined) return { note: answer.custom };
    return { optionId: 'skip' };
  }

  /** 整单收掉提问流（用户在任一问跳过/取消 / 引擎侧已把该 server request 结算）。
   *  空 answers = 未作答，引擎侧不卡死（与 cancel() 同口径）；在册卡全部由
   *  registry 结清（已答卡按答案结算，答案不因整单收卡而丢失）。 */
  private cancelQuestionFlow(
    flow: PendingQuestionFlow,
    requestId: string,
    echo?: { optionId?: string | string[]; note?: string },
  ): void {
    this.questionSteps.clearFlow(flow);
    this.questionFlows.delete(flow.uiId);
    this.forgetRpcRequest(`flow:${flow.uiId}`);
    this.emit({ type: 'permission.resolved', requestId, ...(echo ?? {}) });
    flow.resolve({ answers: {} });
    this.emitQuestionSettled();
  }

  /**
   * 回合终态 / 取消 / dispose / 换代 / 进程退出：把仍 pending 的问题显式结清，
   * 绝不留悬空（`settleOpen` 已答卡按答案结算，未答落 skipped/cancelled）。
   *
   * codex 的 server request 还挂着一个 Promise：不再有在册卡的 flow 一并作废，
   * 按空 answers 回包（未作答，引擎侧不卡死）。`resolveFlows: false` 用于
   * 进程已死的出口 —— 连接已关，回包无处可写。
   */
  private settleOpenQuestions(
    reason: QuestionSettleReason,
    opts: { resolveFlows?: boolean; turnId?: number } = {},
  ): readonly string[] {
    const requested = reason === 'turn-end' || reason === 'error' ? 'skipped' : 'cancelled';
    const pending = this.questions.pendingIds();
    // 可选回合过滤：回合终态只结清**本回合**的提问卡（并发竞态下另一回合
    // 仍在等待的卡不能被顺手收掉）；取消 / dispose / 换代 / 进程退出不传。
    const targets =
      opts.turnId === undefined
        ? pending
        : pending.filter((requestId) => this.questions.get(requestId)?.turnId === opts.turnId);
    const settled: QuestionState[] = [];
    for (const requestId of targets) {
      const state = this.questions.settle(requestId, requested);
      if (state !== undefined) settled.push(state);
    }
    for (const state of settled) this.questionSteps.drop(state.requestId);
    // flow 聚合只是协议数据（不承载未答状态）：没有在册卡的 flow 一律移除。
    for (const [uiId, flow] of [...this.questionFlows]) {
      const stillOpen = [...this.questionSteps.entries()].some(([, step]) => step.flow === flow);
      if (stillOpen) continue;
      this.questionFlows.delete(uiId);
      this.forgetRpcRequest(`flow:${uiId}`);
      if (opts.resolveFlows !== false) flow.resolve({ answers: {} });
    }
    if (settled.length > 0) {
      log.debug('engine.codex', 'settled open questions', {
        reason,
        count: settled.length,
        answered: settled.filter((state) => state.outcome === 'answered').length,
      });
    }
    return settled.map((state) => state.requestId);
  }

  /** 提问流收尾后的状态回收（与审批同口径：回合在跑 → running，否则 idle）。 */
  private emitQuestionSettled(): void {
    if (this.turnDone || this.backgroundTurnActive) {
      this.emit({ type: 'session.status', status: 'running' });
    } else if (!this.disposed) {
      this.emit({ type: 'session.status', status: 'idle' });
    }
  }

  // -------------------------------------------------------------- helpers

  /** 前台长工具在途账（契约 247）：`commandExecution` / `fileChange` 从
   *  `item/started` 到 `item/completed` 之间是**零协议帧窗口** —— 只看墙钟静默
   *  会把合法长命令/大补丁误判僵死。item 生命周期是协议真源：started 入账、
   *  completed 出账（两个方向都无条件，见 turnWatchdog 的泄漏纪律）。
   *  其余 item 类型不进账：mcp/collab 的完成帧语义未在 conformance 覆盖，先不扩大让位面。 */
  private trackToolHold(item: Json | undefined, started: boolean): void {
    if (!item) return;
    if (item.type !== 'commandExecution' && item.type !== 'fileChange') return;
    const id = String(item.id ?? '');
    if (!id) return;
    if (started) this.turnWatchdog.holdTool(id);
    else this.turnWatchdog.releaseTool(id);
  }

  /** 工具执行区间计入"非 API"时间。重叠（并行工具 / 审批先于执行）
   *  由 busyAdd/busyRemove 的计数并集天然去重。 */
  private trackBusy(item: Json | undefined, started: boolean): void {
    if (!item) return;
    switch (item.type) {
      case 'commandExecution':
      case 'fileChange':
      case 'mcpToolCall':
      case 'collabToolCall':
      case 'collabAgentToolCall': {
        const key = `tool:${String(item.id ?? '')}`;
        if (started) this.busyAdd(key);
        else this.busyRemove(key);
        return;
      }
      default:
        return; // webSearch 在 API 调用内发生；reasoning/agentMessage 是模型时间
    }
  }

  private busyAdd(key: string): void {
    if (!this.turnDone) return; // 只统计 prompt 回合
    if (this.busyKeys.size === 0) this.busySince = Date.now();
    this.busyKeys.add(key);
  }

  private busyRemove(key: string): void {
    if (!this.busyKeys.delete(key)) return;
    if (this.busyKeys.size === 0) this.turnBusyMs += Date.now() - this.busySince;
  }

  /** 回合结束（含取消）时收尾未闭合的区间。 */
  private busyFlush(): void {
    if (this.busyKeys.size === 0) return;
    this.turnBusyMs += Date.now() - this.busySince;
    this.busyKeys.clear();
  }

  /** 优先用引擎实测的 turn.durationMs（不含 IPC 间隙），缺失时退回本地计时。 */
  private turnDurationMs(turn: Json | undefined): number | undefined {
    const engineMs = Number(turn?.durationMs ?? 0);
    if (engineMs > 0) return engineMs;
    return this.turnStartedAt ? Date.now() - this.turnStartedAt : undefined;
  }

  private emitModels(): void {
    this.emit({
      type: 'models.update',
      current: this.modelId,
      available: this.opts.availableModels ?? [],
    });
  }

  private requireRpc(): NdjsonRpc {
    if (!this.rpc || this.disposed) throw new Error('Codex session is not running');
    return this.rpc;
  }
}

// ------------------------------------------------------------------ utils

/** 引擎错误对象 → 语言无关错误码（`codexErrorInfo` 原文）。
 *
 *  契约 282：协议给了结构化字段，消费端就不该嗅本地化文案。`TurnError.codexErrorInfo`
 *  是 unit enum（`rateLimitExceeded` / `modelNotFound` / `contextWindowExceeded` …），
 *  取不到（旧版/缺键）时返回 undefined，调用方回落到既有文本表。
 *  注意：**非判别性码（如 `other`）也照传** —— turnRetry 的分类器在 code 未命中时会
 *  再用 message 兜一次（`probe !== text` 分支），不会因此关掉文本判定。 */
function codexErrorCode(err: Json | undefined): string | undefined {
  const info = err?.codexErrorInfo;
  return typeof info === 'string' && info ? info : undefined;
}

/** thread 级 token 快照（`total` / `last`）→ 归一三元组。协议映射，留适配器。 */
function toBreakdown(raw: Json | undefined): UsageBreakdown | undefined {
  if (!raw) return undefined;
  return {
    inputTokens: Number(raw.inputTokens ?? 0),
    cachedInputTokens: Number(raw.cachedInputTokens ?? 0),
    outputTokens: Number(raw.outputTokens ?? 0),
  };
}

function fmtTokensK(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

function mapItemStatus(s: string): ToolCallStatus {
  switch (s) {
    case 'inProgress':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'failed':
    case 'declined':
      return 'failed';
    default:
      return 'pending';
  }
}

/** 工具卡 content 的**变化键**（registry 补丁语义）：值不变就不必重发。
 *  终态帧只带变化键，开卡结构由 registry 的逐键 merge 保活。 */
function changedToolContent(
  previous: ToolCallContent | undefined,
  next: ToolCallContent | undefined,
): ToolCallContent | undefined {
  if (next === undefined) return undefined;
  const before = previous as Record<string, unknown> | undefined;
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next)) {
    if (value === undefined) continue;
    if (before !== undefined && sameToolContentValue(before[key], value)) continue;
    patch[key] = value;
  }
  return Object.keys(patch).length > 0 ? (patch as ToolCallContent) : undefined;
}

/** 从 registry 合并值里取出「本帧仍声明」的键：引擎没声明的键不重发，
 *  由渲染层 `{...prev,...next}` 合并保活（C1 回归锚点）。 */
function declaredToolContent(
  merged: ToolCallContent | undefined,
  declared: ToolCallContent | undefined,
): ToolCallContent | undefined {
  if (merged === undefined || declared === undefined) return undefined;
  const source = merged as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(declared)) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return Object.keys(out).length > 0 ? (out as ToolCallContent) : undefined;
}

/** 值相等判定（保持补丁最小化；不可序列化时宁可变「已变」—— 多发一帧不会丢数据）。 */
function sameToolContentValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** 缓冲区末尾的最后一行非空文本（子代理卡进度行，对齐 kimi lastLine）。 */
function lastLine(buf: string): string {
  const lines = buf.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line) return line;
  }
  return '';
}

/** 代理路径 → 显示名（/root/audit_xxx → audit_xxx；空路径给通用名）。 */
/** 子线程 user 消息 → 纯文本（app-server v2 的 `userMessage` item 形态多态：
 *  `content` 数组 / `fragments` / 直接 `text`）。**未知形态返回空串**（宁缺勿造），
 *  调用方据空串跳过 —— 拿不到任务书时卡片保持无「任务」栏，绝不塞入猜测文本。 */
function codexUserMessageText(item: Json): string {
  const parts: string[] = [];
  const push = (v: unknown): void => {
    if (typeof v === 'string' && v.trim()) parts.push(v);
  };
  push(item.text);
  if (typeof item.content === 'string') push(item.content);
  const content = item.content;
  if (Array.isArray(content)) {
    for (const block of content as Json[]) {
      if (!block) continue;
      push(block.text);
    }
  }
  const fragments = item.fragments;
  if (Array.isArray(fragments)) {
    for (const f of fragments as Json[]) {
      if (!f) continue;
      push(f.text);
    }
  }
  return parts.join('\n').trim();
}

function agentDisplayName(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? (path || L('子代理', 'subagent'));
}

/**
 * 读 rollout 的**行前缀**（流式分片，命中任务书即停）。
 *
 * 为什么不是「读固定头部窗口」：fork 型（`fork_turns: all`）子线程 rollout 头部有
 * 父历史重放，实测首条 NEW_TASK 最深在 **1.59 MB**，固定小窗口会漏；而非 fork 型
 * 几乎都在第 9 行。故按 256 KiB 分片读、**行边界对齐**（跨片的残行拼进下一片），
 * 到 `SUBAGENT_ROLLOUT_READ_MAX_BYTES` 仍无命中就放弃。
 *
 * **这不是数据截断**（契约 225 管内容刀口）：调用方拿到的是完整行文本，本函数只决定
 * 「读多少字节就不再读」—— 读到的命中行本身逐字完整。
 */
async function readRolloutHead(path: string): Promise<string | undefined> {
  const handle = await open(path, 'r');
  try {
    const decoder = new StringDecoder('utf8');
    const lines: string[] = [];
    let carry = '';
    let total = 0;
    let claimed = false;
    const buf = Buffer.allocUnsafe(SUBAGENT_ROLLOUT_CHUNK_BYTES);
    while (total < SUBAGENT_ROLLOUT_READ_MAX_BYTES) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
      // `StringDecoder` 跨片持有不完整的多字节尾字节（按字节切分直接 toString 会把
      // 跨界汉字劈成 U+FFFD —— 复审实测 19 份文件受损）。
      const chunk = carry + decoder.write(buf.subarray(0, bytesRead));
      const lastNl = chunk.lastIndexOf('\n');
      if (lastNl < 0) {
        carry = chunk; // 整片无换行：整段留待下一片（上限兜底，不会无界增长）
        continue;
      }
      const head = chunk.slice(0, lastNl + 1);
      carry = chunk.slice(lastNl + 1);
      lines.push(head);
      // 早退判据必须与 `extractSubagentTaskPrompt` **同源**：只认「本片里已经出现一条
      // 可被认领的 NEW_TASK 行」，而不是裸子串 —— 子线程 developer 指令模板里就写着
      // `Message Type: NEW_TASK | MESSAGE | FINAL_ANSWER`（复审实测：裸子串早退会让
      // 3/403 份 rollout 的真任务书读不到，因为它落在 decoy 之后的分片里）。
      if (hasClaimableNewTask(head)) {
        claimed = true;
        break;
      }
    }
    if (carry) lines.push(carry);
    if (!lines.length) return undefined;
    return lines.join('');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * 读 rollout 文本（plain 流式 / `.jsonl.zst` 解压两条路）。
 *
 * codex ≥0.163 会把**冷 rollout**（mtime > 7 天）在 app-server 启动期自动压缩成单帧
 * zstd（feature `local_thread_store_compression`，默认关；也可经 `rollout/compress`
 * RPC 触发，见 codex-rs/rollout/src/compression.rs），而 `thread/list` 返回的是
 * **实际存在**的路径（rollout/src/state_db.rs `existing_rollout_path`）—— 压缩后即
 * `.jsonl.zst`。另设一条竞态兜底：thread/list 回报 plain 路径后、本端读取前文件被
 * 压缩任务改名 → ENOENT 时补读 `.jsonl.zst` 兄弟。
 */
async function readRolloutText(path: string): Promise<string | undefined> {
  if (path.toLowerCase().endsWith('.zst')) return readRolloutZstd(path);
  try {
    return await readRolloutHead(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw err;
    return readRolloutZstd(`${path}.zst`).catch(() => undefined);
  }
}

/**
 * 读压缩 rollout（`.jsonl.zst`）并解压为文本。
 *
 * 解压走共享接缝 `../codec/zstdFrames`（原生 node:zlib 优先 / wasm 兜底 / 无后端如实
 * 抛错，不静默换档）。大小两道闸：压缩输入 ≤ {@link SUBAGENT_ROLLOUT_ZSTD_MAX_BYTES}
 * （超限不读，防超大文件整份进内存）；解压文本按 `SUBAGENT_ROLLOUT_READ_MAX_BYTES`
 * **截尾**（与 plain 路径读取上限同口径 —— 取证只需头部：fork 判定看首行、任务书在
 * 头部重放之后；按字节截尾最多在尾部留一个替换字符，解析对残行本就跳过）。
 */
async function readRolloutZstd(path: string): Promise<string | undefined> {
  if (zstdBackend() === 'none') {
    log.debug('engine.codex', 'compressed rollout read skipped (no zstd backend)', { path });
    return undefined;
  }
  // wasm 档（旧 Electron / Node < 22.15）的实例由 dshCodec 的启动期暖机装载 —— 本路径
  // 不能假定暖机已完成/成功：显式等一次（原生档零成本即回），暖机失败如实留痕后降级，
  // 避免「取证恒失败但无任何痕迹」（功能失效被静默吞）。
  const ready = await ensureZstdReady().then(
    () => true,
    (err) => {
      log.debug('engine.codex', 'zstd backend not ready for compressed rollout read', {
        path,
        reason: errorMessage(err),
      });
      return false;
    },
  );
  if (!ready) return undefined;
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    if (size > SUBAGENT_ROLLOUT_ZSTD_MAX_BYTES) {
      log.debug('engine.codex', 'compressed rollout over read cap (degraded)', { path, size });
      return undefined;
    }
    const buf = await handle.readFile();
    const plain = zstdDecompressFrame(buf); // 坏帧/半截帧 → 抛错，由调用方静默降级
    return plain.toString('utf8', 0, Math.min(plain.length, SUBAGENT_ROLLOUT_READ_MAX_BYTES));
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** 该段文本里是否已出现**可被认领**的 NEW_TASK 行（与提取判据同源，供早退用）。
 *  只做结构判定（`response_item` + `agent_message` + 行首 NEW_TASK），不比对 Task name ——
 *  早退只是「不必再读更多字节」的优化，真正的认领仍由 `extractSubagentTaskPrompt` 决定。 */
function hasClaimableNewTask(text: string): boolean {
  if (!text.includes('"response_item"') || !text.includes('"agent_message"')) return false;
  for (const line of text.split('\n')) {
    if (!line || line.charCodeAt(0) !== 0x7b) continue;
    if (!line.includes('Message Type: NEW_TASK')) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isAgentMessageRecord(rec)) continue;
    return true;
  }
  return false;
}

/** `response_item` + `payload.type === 'agent_message'` 的结构判定（与提取同源）。 */
function isAgentMessageRecord(rec: unknown): boolean {
  if (!rec || typeof rec !== 'object') return false;
  const r = rec as { type?: unknown; payload?: unknown };
  if (r.type !== 'response_item') return false;
  const p = r.payload as { type?: unknown; content?: unknown } | undefined;
  if (!p || p.type !== 'agent_message') return false;
  const blocks = Array.isArray(p.content) ? p.content : undefined;
  if (!blocks) return typeof p.content === 'string';
  return blocks.some((b) => {
    const t = (b as { text?: unknown } | undefined)?.text;
    return typeof t === 'string' && /^\s*Message Type:\s*NEW_TASK\b/.test(t);
  });
}

/** 图片附件只有在路径可读时才走 localImage（契约 465：读不出内联数据的
 *  图片降级为 `[附件] <path>` 注记，避免上游因坏路径拒绝整份输入）。 */
function isReadableFile(path: string): boolean {
  try {
    accessSync(path, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function classifyError(err: unknown): 'client' | 'engine' | 'provider' {
  const msg = errorMessage(err).toLowerCase();
  if (msg.includes('auth') || msg.includes('401')) return 'provider';
  if (msg.includes('timeout') || msg.includes('spawn')) return 'client';
  return 'engine';
}
