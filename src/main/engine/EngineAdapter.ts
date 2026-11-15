/**
 * EngineAdapter — the seam that keeps the app engine-agnostic.
 *
 * One adapter instance == one live engine session (child process or
 * thread). KimiAdapter speaks ACP; CodexAdapter (phase 6) will speak
 * app-server JSON-RPC. Both translate into `EngineEvent`s.
 */

import type { EngineEvent, GoalControlAction, PermissionMode, ResolvedSubagentDef, SteerCancelResult, UsageInfo, UsageModelSegment, WorkflowAgentTranscript } from '@shared/types';

/** `cancelSteer` 的结果（定义在 `@shared/types`，此处再导出以保持适配器层的公共面）。
 *  · `cancelled`   —— 引擎已撤销，该输入不会再进入当前回合；
 *  · `consumed`    —— 已被当前回合消费（或引擎已无法再定位），撤回失败；
 *  · `unsupported` —— 该引擎没有撤回通道；
 *  · `unknown`     —— 协议错误/超时等无法判定。 */
export type { SteerCancelResult } from '@shared/types';

/** 在途回合用量快照的返回形状(codex 语义:inputTokens 含 cachedInputTokens 子集)。 */
export interface InFlightUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  apiCalls: number;
  contextUsed?: number;
  /** 按模型分账（多模型回合才有；各段之和 ≡ 上面三个总量字段）——检查点台账
   *  也按真模型计费，否则中断回合的子代理 token 会按主模型费率计价。 */
  byModel?: UsageModelSegment[];
  /** 本回合派生模型流（异步子代理等）的实测生成时长累计（ms）：随快照落台账行
   *  `genMs`（omp 异步子代理在 lossy/中断回合的唯一时长通道）；缺省 = 无派生流。 */
  durationMs?: number;
  /** 本回合内**子会话**发生的工具调用次数（dsh 子代理/workflow 成员补读）：
   *  随检查点台账行落账，供会话累计面板的「工具调用」格与回合行同口径。 */
  toolCalls?: number;
}

export interface EngineAdapter {
  /** Spawn/connect and create the underlying engine session. */
  start(): Promise<{ engineSessionId: string }>;
  /** Send a user prompt; resolves when the turn ends. */
  prompt(text: string, attachments?: string[], effort?: string): Promise<void>;
  /** Interrupt the active turn. */
  cancel(): Promise<void>;
  /**
   * 取消引擎侧在途自动重试（omp `abort_retry`）。引擎在自己 agent loop 内
   * 跑重试时，SessionManager 的 `turnRetries` 无对应条目，取消按钮须走此通道。
   * 无引擎内重试面的引擎省略；无在途重试时为 no-op。
   */
  cancelEngineRetry?(): Promise<void>;
  setModel(modelId: string): Promise<void>;
  setMode(mode: PermissionMode): Promise<void>;
  /** 计划模式独立开关（与 setMode 的权限轴正交）：实现方把两轴映射到引擎
   *  原生能力；原生单枚举的引擎（claude / kimi ACP）由适配器记住权限档、
   *  退出 plan 时恢复断言，不得把权限档覆写为手动。 */
  setPlanMode(active: boolean): Promise<void>;
  /** 更新子代理角色下发（合并后的最终态）；缺省 = 引擎不支持逐角色配置。 */
  setSubagentModels?(defs: ResolvedSubagentDef[]): void;
  /** 更新「引擎内置代理的引擎侧开关」（进程级注入，如 claude 让内置 Explore 跟随
   *  主模型）；缺省 = 该引擎没有可改写的内置代理策略。只记账 + 标记待生效，
   *  真正的换进程发生在回合边界（与 setSubagentModels 同一套路径）。 */
  setBuiltinAgentSwitches?(switches: string[] | undefined): void;
  /** 更新「引擎内置代理的同名接管」（把本应用角色的定义与模型顶到原生 agent 名上
   *  注册，如 claude 的 Explore）；缺省 = 该引擎不支持按名覆盖内置定义。 */
  setBuiltinAgentTakeovers?(keys: string[] | undefined): void;

  /** Answer a pending permission / ask-user request. note = ask_user 的自定义
   *  文本回答。哪些引擎消费 note = 能力面 `askUserFreeText`（单一真源
   *  `@shared/engineCapabilities`；桌面 PermissionSheet 据此决定出不出自定义
   *  回答输入行）。optionId 数组 = 多选提问的选项集（多选提问卡确认时传入）。 */
  answerPermission(requestId: string, optionId?: string | string[], note?: string): void;
  /**
   * Fork the live engine session into an independent copy (sidechat).
   * Optional — engines without native fork omit it; implementations
   * return null when the CLI rejects the method (client then falls back
   * to history replay).
   */
  fork?(): Promise<{ engineSessionId: string } | null>;
  /**
   * 接管一个**用户已确认持有者进程已退出**的会话锁（KAP `POST :takeover`）。
   * 会话级操作；引擎错误必须原样上抛（UI 据此展示占用/失败原因），不得吞成
   * 成功。服务端不做 liveness 检查 —— 对端仍活着时接管会让两边历史交错，
   * 调用方必须先经确认弹层。
   */
  takeoverSession?(): Promise<void>;
  /**
   * 重载会话（KAP `POST :reload`）：重新读取配置/插件/工作区并 close+resume。
   * 会话级操作；忙时引擎回 40901（有 agent loop/压缩在跑），调用方排队重试，
   * 适配器不得自动重试或吞错。
   */
  reloadSession?(): Promise<void>;
  /**
   * 恢复被引擎侧归档的会话（KAP `POST :restore`）：本地取消归档时调用，
   * 让引擎侧会话重新可见并重新挂 WS。删除不可恢复。
   */
  restoreSession?(): Promise<void>;
  /**
   * **惰性分叉源采集**（不执行 fork）：返回「从哪个线程分叉 + 分叉到哪个回合」。
   * 供引擎把 fork 的**执行**推迟到分支自己的进程（codex：fork 出的线程其 rollout
   * writer 归**执行 fork 的进程**，父进程代劳会让分支永远 resume 不上 —— 2026-10-07
   * 真机事故）。SessionManager.fork 在父进程调用它落 `forkPendingFromId` /
   * `forkPendingLastTurnId`，thread/fork 由分支首启执行。
   *
   * 与 `fork()` 互斥：实现 `fork()` 的引擎不需要本方法（立即建分支即可）；
   * 返回 null = 源不可采集（父线程未就绪），调用方回落历史种子重放。
   */
  forkSource?(): Promise<{ threadId: string; lastTurnId?: string } | null>;
  /** Compact/summarize the conversation context. Optional per engine. */
  compact?(): Promise<void>;
  /**
   * 原生斜杠命令回合（opencode POST /session/{id}/command；dsh `commands/execute`）。
   * 仅引擎侧不解析 prompt 文本里的斜杠、但提供专用命令端点/命令注册表时实现；
   * 由 SessionManager.prompt 的发送侧斜杠路由调度（能力面
   * `engineCapabilities.nativeSlashCommand` 单一真源）。attachments 为附件路径
   * （实现方按自家协议并入或文本注入）。
   */
  /** path/isSkill 仅 opencode 兜底用：服务端清单缺项时客户端读源文件展开
 * （命令模板代入 / 技能全文+base dir 提示），其余适配器忽略。
 * effort = 该会话当前思考档（同 prompt 下发值）：命令回合也是完整回合，
 * 支持思考档的引擎需在命令载荷里同样携带（opencode → body.variant）。 */
command?(name: string, args: string, attachments?: string[], path?: string, isSkill?: boolean, effort?: string): Promise<void>;
  /**
   * **首次命令目录落地**信号（可选；缺席 = 该引擎的目录不来自「发射后不管」的异步
   * 拉取，或由 `start()` 同步带出，调用方无需等待）。
   *
   * 为什么需要：`nativeSlashCommand` 引擎的命令目录可能是 best-effort 的异步拉取
   * （dsh 的 `commands/list` 就是发射后不管，见 DshAdapter.startInner —— 它不阻断
   * `session.status idle`）。于是「adapter 就绪」不再蕴含「目录已到」，
   * `SessionManager.promptInner` 的**首条手输 `/命令` 复核**（契约 203）只等 runtime
   * 就会在「目录迟到于 runtime」时复核到空清单 → 命令原文落回普通文本投递给模型
   * （用户以为命令执行了，实际只是发了一段文本）。
   *
   * **契约**（消费方 `SessionManager` 依赖，实现方必须满足）：
   *  · 一次性：首次拉取**settle**（成功/失败/畸形/抛错/会话销毁换代丢弃）即
   *    resolve 并**永不重置** —— 消费方只拿它闭合冷启动那一个窗口；
   *  · 永不 reject（失败也 resolve：目录是 best-effort 面，异常在适配器内已归一）；
   *  · 消费方**必须自带上限**（`COMMAND_CATALOG_READY_CAP_MS`）—— 本信号可能因
   *    引擎慢而久等，命令目录缺席不该把首条消息无限期挂住。
   */
  readonly commandsReady?: Promise<void>;
  /**
   * 原生技能注入回合（codex app-server v2 turn/start 的 {type:'skill'} 输入
   * 项 — core 直读 SKILL.md 全文注入，与 TUI $mention 等效）。仅引擎协议
   * 原生支持时实现；缺省时由路由层退回「读技能文件」文本展开。
   */
  promptSkill?(name: string, path: string, args: string): Promise<void>;
  /**
   * Inject user input into the in-flight turn (codex turn/steer).
   * Returns false when there is no steerable active turn.
   * messageId 会透传为引擎侧 client_user_message_id，用于把「RPC 已接受」和
   * 「引擎真正消费（已发给 LLM）」区分开。
   */
  steer?(text: string, attachments?: string[], messageId?: string): Promise<boolean>;
  /**
   * steer 返回 true 后引擎会异步 emit `steer.confirmed`（真正消费该输入时）。
   * 无逐条确认回声的引擎由 SessionManager 在工具终态与下段新输出之间（无新输出则
   * turn_end 前）回显；可确认引擎未消费项必须在 turn.ended 前以 steer.cancelled 结清。
   * 任何引擎都不得在该 turn.ended 后投送新正文/思考/新工具帧；既有工具终态除外。
   */
  steerConfirmable?: boolean;
  /**
   * 撤回一条**已被引擎受理、尚未被消费**的 steer（「引导中」撤回）。
   *
   * 返回 `SteerCancelResult`（见 `@shared/types`）：
   *  · `'cancelled'` —— 引擎确认撤销，该输入不会再进入当前回合；
   *  · `'consumed'`  —— 已被当前回合消费，撤回失败（调用方如实提示「已进入当前回合，
   *                     无法撤回」，不得静默删除队列项）；
   *  · `'unsupported'` —— 无撤回通道（能力面 `steerCancel` = unsupported）；
   *  · `'unknown'`   —— 协议错误/超时等无法判定。
   *
   * messageId 与 `steer()` 的 messageId 同源（渲染层队列项 id）。实现方可在成功时
   * 自行 emit `steer.cancelled`（reason:'engine'）；SessionManager 对返回
   * `'cancelled'` 的路径也会统一发 `steer.cancelled`（reason:'user'），两者幂等。
   *
   * 缺省 = 该引擎没有撤回通道（能力快照 `steerCancel` 恒 false，UI 不显示撤回图标）。
   */
  cancelSteer?(messageId: string): Promise<SteerCancelResult>;
  /**
   * 适配器协议层能作为「原生文档附件」发送的扩展名（小写、含点）。
   * 注意：这只表示客户端/引擎通道能把该文件打包发送，不代表后端 LLM
   * 一定理解该类型；模型层能力需要另行声明。在集合里的文档不做事先
   * 本地文本提取，其余文档扩展名由 SessionManager 预先提取文本注入。
   * 省略 = 全部提取。
   */
  nativeDocumentExtensions?: ReadonlySet<string>;
  /**
   * 当前模型的文档输入能力自动识别结果（小写扩展名集合）。返回 undefined =
   * 没有可靠元数据；返回空集合 = 元数据明确表示不支持文档输入。
   * 只描述 LLM 能力层，最终能否原生发送仍由 nativeDocumentExtensions 决定。
   */
  modelDocumentExtensions?(): ReadonlySet<string> | undefined;
  /**
   * Engine-native goal surface (codex thread/goal/*). Engines without a
   * client-side goal API omit these and the UI hides the goal controls.
   */
  setGoal?(objective: string): Promise<void>;
  controlGoal?(action: GoalControlAction): Promise<void>;
  /**
   * 中途替换 goal（live edit）：busy 时 setGoal 立即生效 —— 不打断在跑回合、
   * 回合结束后引擎按新目标续跑。codex 的 thread/goal/* 是线程级元数据 RPC、
   * 与回合正交故支持；kimi replace 需先 cancel 会连坐杀在跑回合、claude
   * setGoal 等引擎静默、重启式 —— 均缺省（= 不支持，UI 在 busy 时隐藏
   * 编辑入口，goal 提交退回 FIFO 队列）。
   */
  readonly supportsLiveGoalEdit?: boolean;
  /**
   * Engine-native swarm mode toggle (kimi KAP agent_config.swarm_mode)。
   * 无原生面的引擎缺省 — UI 不渲染该控件（委派交由模型自主决策）。
   */
  setSwarm?(active: boolean): Promise<void>;
  /**
   * Engine-native tower mode (kimi KAP `agent_config.tower_mode` / `tower_base`)。
   *
   * 塔按**引擎对话隔离**：每个会话使用独立的 missions、comms 与 worktree；
   * 普通 fork 和切引擎不迁移塔。故本方法**必须让引擎错误原样上抛**（不得吞错）——
   *「实验开关未开」（`experiment-off`）等失败需要如实到达 UI，由 store 回滚开关并展示原因。
   *
   * @param active 开关
   * @param base   基准分支（merges 落点）。**只在开启时有意义**；缺席 = 用引擎记录
   *               的 base（已开塔时）或当前分支（首次开塔）。
   *
   * 无原生面的引擎缺省 —— UI 不渲染该控件与塔行条。
   */
  setTower?(active: boolean, base?: string): Promise<void>;
  /** 塔的实时在跑成员数（补拉通道；见 SessionManager.towerRunningFor）。
   *  状态类数据必须有补拉：手机冷启动/重连后若只靠事件，塔成员整段运行期不变时
   *  「N 在跑」会持续显示 0（错误读数）。无塔面的引擎缺省。 */
  towerRunningCount?(): number;
  /**
   * 在途回合用量快照（error/background 收尾终账兜底、优雅退出冲账、周期检查点；
   * 见 SessionManager.trackUsageCheckpoint）。必须与该适配器 finishTurn 构造
   * UsageInfo 的口径逐字段一致（codex 语义：inputTokens 含 cachedInputTokens
   * 子集）；纯只读——不得清空/消费任何累计槽；无可靠中途累计时返回 null
   * 或不实现（kimi ACP 缺席）。
   *
   * omp 实现在此处**额外**承担一件事：异步子代理的用量只能从子代理转写文件采集
   * （引擎不折进父会话，见 `omp/subagentUsage`），故快照前必须先收一次增量 ——
   * 否则中断/后台回合的子代理 token 会整块漏账。
   */
  snapshotInFlightUsage?(): InFlightUsageSnapshot | null;
  /**
   * **取出并清空**「引擎已发生、但不属于任何在途回合」的用量（可选；缺席 = 该引擎
   * 不存在这种账）。
   *
   * 为什么需要：某些引擎的**后台子代理**在父回合收尾之后才产出用量帧，此时回合账已
   * 被 `finish()` 取空，直接入账会被下一回合 `reset()` 清掉 —— 旧实现只能丢弃
   * （opencode v2 实测单次后台子代理十万级 token 蒸发）。改为「携带 + 冲账」：
   * 适配器攒着，`SessionManager` 在后台账本归零 / 回合收尾时取走，以**无 turnId 的
   * 台账行**冲进 `usageCheckpointLedger`（= 读侧认可的记账源，`usageStats` 与
   * `sessionUsageCost` 同源）→ **不依赖用户再发下一轮**，也不会挪用下一回合的行。
   *
   * 与 `snapshotInFlightUsage` 的关键差异：本方法是**消费型**（取出即清空，幂等：
   * 取后再取为 `undefined`），快照是纯只读 —— 混用会让同一批量被计两遍。
   * 口径同 `UsageInfo`（`inputTokens` 含 `cachedInputTokens` 子集）。
   */
  takeBackgroundUsage?(): UsageInfo | undefined;
  /**
   * 主进程解析到的**上下文窗口**（tokens）下发。
   *
   * **契约**：实现方若自己已从协议学到窗口，自报值优先 —— 但下发的语义是
   * 「**当前模型**的窗口」，主进程只在两种情形下发，两种都不构成「拿目录值压真值」：
   *   ① 模型**真的换了**（`models.update` 的 `current !== prevModel`）→ 旧模型的窗口
   *      本就该被替换；
   *   ② 该会话**尚无任何已知窗口**（快照 size=0，含适配器重建后的自愈补发）。
   * 故实现方可以直接赋值（`if (size > 0) this.xxxSize = size`），无需自带守卫。
   *
   * 为什么需要这条接缝：部分引擎的窗口只从协议帧里拿（claude 的
   * `result.modelUsage.contextWindow`、dsh 的 `request/context`），而那条链路上
   * **反向代理会剥掉**这些字段 → 适配器恒不知窗口，后果有二（2026-09-20 实测）：
   *   ① 引擎自己的 `usage.update` 只能发 `size=0`（下游当无数据丢弃 → 占用指示不动）；
   *   ② 压缩卡片算不出百分比，只剩「798k → 11.9k · 释放 786k」的干数字。
   *
   * **不参与能力快照**（`SessionManager` 的能力快照是显式键表 `goal/steer/fork/compact/…`，
   * 不是 `Object.keys(adapter)`）—— 新成员不会凭空造出一个 UI 能力位。
   */
  setContextWindow?(size: number): void;
  /** 单独取消一个**运行中**的子代理（可选；缺席 = 该引擎没有逐子代理取消通道）。
   *  返回 true = 确实在运行并已中止；false = 已结束/未知（引擎按 no-op 成功返回，
   *  调用方提示「已结束」而不是报错）。入参是引擎侧子代理 id —— 卡上
   *  `content.subagent.ids` 的来源；**不参与能力快照**（显式键表，不会造 UI 能力位）。 */
  cancelSubagent?(subagentId: string): Promise<boolean>;
  /** 读取一个子代理的完整转录（可选；缺席 = 该引擎没有按需回看通道）。
   *  主进程只在「直接读转写文件失败」时调用它作为一次性兜底；实现方返回
   *  `source:'rpc-fallback'`，调用方不得把它放进轮询。 */
  readSubagentTranscript?(
    ref: { subagentId?: string; sessionFile?: string },
    fromByte?: number,
  ): Promise<WorkflowAgentTranscript>;
  /** 运行中子代理快照（可选；用于卡上没有 transcriptIds 时解析当前成员）。 */
  listSubagents?(): Promise<Array<{ id: string; parentToolCallId?: string; sessionFile?: string }>>;
  /** Kill the engine process and release resources.
   *
   *  **dispose 仍会做内部结算**（结清挂起 UI、给未完成回合补终态），逐引擎实际
   *  产出（2026-11 生命周期矩阵核对，改动实现时同步更新本清单）：
   *   · `dsh` / `omp` / `antigravity` / `pi` —— 未完成回合补发 `turn.ended`；
   *     `pi` 另先发 `error`（adapter disposed），qoder 只发 `session.status closed`
   *     （不补回合终态）；
   *   · `kimi` / `claude` / `codex` / `opencode` —— 只做内部清理，不广播业务终态。
   *  这些帧只服务适配器自身状态机，**不是业务终态**：消费方（SessionManager）在
   *  适配器换代时推进事件世代，旧代 sink 发出的帧在入口丢弃，不得折叠、广播、
   *  进不变量观测或触发自动重试。 */
  dispose(): Promise<void>;

  /**
   * **协议级**原生交接的通道句柄（可选；缺席 = 该适配器不提供协议级注入面）。
   *
   * 谁用：`NativeCodec.inject`（只有 inject 没有 encode 的那类 codec，把历史注入
   * 一个**已存在**的引擎会话）。什么时候调：`SessionManager.startRuntimeInner` 在
   * `start()` 建好会话之后、首条 prompt 之前，且 meta 上有
   * `nativeHandoverPending` 标记时（见该字段注释）。
   *
   * 形状是**不透明的**（`unknown`）：各 codec 自知它要什么，调用方只做搬运、不解释
   * 内容 —— 这样 `SessionManager` 不必认识任何引擎协议（与「引擎差异全在 codec /
   * 适配器里」的既有分层一致）。通用层**刻意不 import 任何引擎的形状类型**
   * （那会把某个引擎的协议泄进引擎无关的接口）。
   *
   * ⚠ **当前无实现方**（2026-09-30）：唯一的实现曾是 opencode —— v1 走
   * `POST /sync/replay`（写引擎自己的 event log），v2 **删除了该端点**（实测 405），
   * 协议级路线整条失效，故 `opencodeCodec` 与 `OpencodeAdapter.nativeInjectTransport()`
   * 一并移除（codec 注册表已摘掉 opencode → 交接回落文本种子档）。
   * v2 有替代机制 `POST /api/experimental/session/import`（客户端自带 session id +
   * messages 的**结构化导入**），但它与旧 codec 的事件流模型不同构，需另行设计后才谈得上接回。
   *
   * **不参与能力快照**（`SessionManager` 的能力快照是显式键表，不是
   * `Object.keys(adapter)`）—— 加了这个成员不会凭空造出 UI 能力位。
   */
  nativeInjectTransport?(): unknown;
}

/**
 * 原生「继续生成」facet（契约 486：新增能力走独立 facet，不再平铺主接口）。
 *
 * 语义 = 向引擎发**空 content** 的 prompt，续跑上一回合失败且可续的请求
 * （dsh 0.2.2-rc.1 的 `conversationContinuation` 投影）。调用方在返回 false 时
 * 回落「发送文本『继续』」的通用路径 —— 故不支持该协议的引擎不实现本 facet，
 * 无需在 UI 侧按引擎名分支。
 */
export interface Continuable {
  /** @returns true = 已受理并起跑；false = 当前不可续跑（不产生任何回合）。 */
  continueTurn(): Promise<boolean>;
}

export type EngineEventSink = (event: EngineEvent) => void;
