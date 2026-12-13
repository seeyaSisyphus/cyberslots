/**
 * `EngineEvent` 三层所有权隔离（契约 487 · 最终方案 Stage 4）。
 *
 * 将原有的扁平联合按产出责任拆为三个互不相交的子联合：
 * 1. `EngineStreamEvent` — 引擎适配器协议帧的规范化投影（30 种）
 * 2. `HostSessionEvent` — 宿主 / SessionManager 产出的会话与队列控制事件（15 种）
 * 3. `ProductFeatureEvent` — 本产品特有能力事件（7 种）
 *
 * `EngineEvent` 继续作为唯一 IPC 传输联合保持向后兼容，不改变总线或折叠顺序；
 * 运行时可通过 `ENGINE_EVENT_OWNERSHIP` 与类型守卫区分归属。
 */

import type { BackgroundTaskSnapshot, BackgroundTaskStatus, BackgroundTaskView } from './backgroundTask';
import type { XAgentDispatchSpec } from './xagentDispatch';
import type { SessionLinkDraftItem, SessionLinkPromptMeta } from './sessionLink';
import type { ErrorDetail, ErrorRawDetail } from './errorDetail';
import type {
  BrowserActionPreview,
  ComputerActionPreview,
  GoalInfo,
  KimiCatalogModel,
  PermissionMode,
  PermissionOptionView,
  PlanEntry,
  PromptOrigin,
  SessionMeta,
  SessionStatus,
  ShadowRefusal,
  SlashCommandInfo,
  SwarmSnapshot,
  ToolCallContent,
  ToolCallStatus,
  TowerSnapshot,
  UnifiedMessage,
  UsageInfo,
} from './types';

/** 回合启动来源（EngineEvent.turn.started 可选语义归因）。 */
export type TurnOrigin =
  | 'user'
  | 'continuation'
  | 'background'
  | 'compaction'
  | 'goal'
  | 'resume-replay'
  | 'subagent';

/** 引擎流事件（30 种）：由引擎适配器根据上游协议帧产出的规范化事件。 */
export type EngineStreamEvent =
  | { type: 'session.status'; status: SessionStatus; detail?: string }
  /** **瞬态**降级旗标（不进 SessionMeta 持久化、不落 sessions.json）：adapter 在
   *  resume 目标缺失时换新会话 id，主进程据此知道「引擎侧上下文丢了、本地有历史就要
   *  补种」（见 SessionManager 摘出该字段后调 seedHistoryFor）。刻意不复用
   *  `engineSessionId` 变更来推断：fork 回填、opencode 重建 id 等也会改该字段，那些
   *  情形**不该**补种（分支已带种子），混用会双份灌历史。 */
  | { type: 'session.meta'; patch: Partial<SessionMeta> & { resumeDowngraded?: boolean } }
  | { type: 'turn.started'; turnId: number; origin?: TurnOrigin }
  /** Echo of a user prompt injected outside the renderer (remote direct send /
   *  cron runs / steer). messageId 与主进程 changeTracker 的 undo 快照共用
   *  （steer / 远程直发才有）。 */
  | { type: 'user.echo'; turnId: number; text: string; attachments?: string[]; selections?: import('./types').ChatSelection[]; webDebugCard?: import('./types').WebDebugCard; xagentDispatch?: XAgentDispatchSpec; sessionLinks?: SessionLinkDraftItem[]; sessionLink?: SessionLinkPromptMeta; messageId?: string; sentAsGoal?: boolean; raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult'] }
  /** 引擎确认已真正消费一次 steer 注入（codex：pending input 被 drain 并产出
   *  匹配 client_user_message_id 的 userMessage item）。此前 steer 只是被 RPC
   *  接受、尚未发给 LLM —— 消费方（SessionManager）应借此延迟 user.echo，
   *  与官方客户端「先 pending、等 LLM 空闲点再发出」的观感对齐。 */
  | { type: 'steer.confirmed'; turnId: number; messageId: string }
  /** 一条已被引擎受理、尚未被消费的 steer 被撤销（用户撤回成功 / 引擎自行丢弃）。
   *  消费方把队列项的 `steering` 标记清掉并**保留该项在原位置**（之后按普通排队项
   *  在当前回合结束后派发）；不弹输入框、不删除队列项。reason='user' = 用户撤回
   *  成功（SessionManager.cancelSteer），'engine' = 引擎自行撤销（如 claude 的
   *  command_lifecycle cancelled/discarded/refused、opencode 的 session.inbox.cancelled）。 */
  | { type: 'steer.cancelled'; messageId: string; reason: 'user' | 'engine' }
  /** 主进程发起的会话内系统公告（无引擎事件源，如 MCP 注入面降级提示）——
   *  渲染层折叠为 kind:'system' 消息（turnId -1 无回合哨兵），与 announceSystem 同形。 */
  | { type: 'system.notice'; turnId: number; text: string }
  | { type: 'text.delta'; turnId: number; text: string; messageId?: string }
  | { type: 'thinking.delta'; turnId: number; text: string; durationMs?: number; messageId?: string }
  | {
      type: 'tool.upsert';
      turnId: number;
      toolCallId: string;
      title?: string;
      toolKind?: string;
      toolName?: string;
      status?: ToolCallStatus;
      content?: ToolCallContent;
      locations?: string[];
    }
  /** sessionLevel：会话级待办回填（引擎持久待办的启动同步，如 opencode resume
   *  GET /session/:id/todo）——不属于任何对话回合，渲染层不落内联卡片。 */
  | { type: 'plan.update'; turnId: number; entries: PlanEntry[]; sessionLevel?: boolean }
  /** 原生计划通道投递的计划文档 —— 渲染层据此落 PlanDoc 正文卡。
   *  opencode（plan_exit 拦截）：questionRequestId 携带挂起的 plan_exit 提问，
   *  「按此计划实施」按钮据此答 Yes（opencode 内部切 build agent + 注入实施 prompt）。
   *  codex（collaborationMode plan 原生 Plan item）：无 plan_exit 提问，
   *  questionRequestId 缺省 —— 按钮走「退 plan + 发实施指令」通用路径。
   *  claude（ExitPlanMode 的 input.plan）：同样无挂起提问、缺省 questionRequestId
   *  （交互会话另有 permission.request.planReview.body 落同文卡，按文本去重）。 */
  | { type: 'plan.document'; turnId: number; text: string; questionRequestId?: string }
  | {
      type: 'permission.request';
      turnId: number;
      requestId: string;
      isQuestion: boolean;
      /** 多选提问（模型经引擎协议声明）— 提问卡出复选框，应答回 optionId 数组。 */
      multiSelect?: boolean;
      /** 多问流程中可回上一题（卡片出回切按钮，应答为保留选项 __back__）。 */
      canBack?: boolean;
      title: string;
      /** 富确认正文（计划全文/objective/长命令），可选。 */
      body?: string;
      /** 引擎扩展 UI `input` 的输入占位提示（Pi `extension_ui_request.placeholder`）。
       *  仅 `askUserFreeText` 原生引擎会带；缺省 = 客户端默认文案。 */
      placeholder?: string;
      /** 引擎扩展 UI `editor` 的预填正文（Pi `extension_ui_request.prefill`）——
       *  提问卡自定义回答行的初始值；缺省 = 空。 */
      prefill?: string;
      /** 预选选项 id 集（OpenCode Form `default`：多选初始勾选、单选默认推荐高亮）。 */
      defaultSelected?: string[];
      /** plan_review（退出计划模式评审）标记 — 渲染层据此把 body 落成
       *  planDoc 正文卡（审批卡作答后会被过滤，计划需另有留痕）。 */
      planReview?: boolean;
      /** 引擎声明的「计划评审意图」（dsh 的 `intent.kind === 'plan-review'`）。
       *
       *  **与 planReview 的区别（勿合并）**：planReview 会让 messageFold 额外合成一条
       *  planDoc 正文卡（配合右侧预览面板的实施按钮）；dsh 没有 planExitRequestId 通道，
       *  合成正文卡会造出「按下去不生效」的假实施按钮，故 dsh **刻意不置 planReview**。
       *  但 dsh 的计划评审提问卡需要被两端识别为「计划评审面」（挂批注 UI / 升格大抽屉），
       *  于是单列本信号 —— 纯呈现位，不参与任何正文卡合成。 */
      planReviewIntent?: boolean;
      /** 请求级自由文本能力位；false 明确禁自由文本，缺省兼容回落引擎级能力。 */
      allowFreeText?: boolean;
      /** 后台非阻塞提问（Kimi AskUserQuestion background=true）：不把会话切为 awaiting，
       *  不阻塞本回合后续正文顺序，且允许跨 turn.ended 存活至显式作答或取消。 */
      background?: boolean;
      /** 是否阻塞前台回合（缺省 true）。与 `background` 同轴：任一后台语义即为 false。 */
      blocking?: boolean;
      /** 存活维度（二维模型）：turn = 回合末诚实取消；session = 跨回合等待作答。
       *  缺省映射：background=true / blocking=false → session，否则 turn。 */
      persistence?: 'turn' | 'session';
      /** 显式「返回上一题」重开（同一 requestId 的新一代卡片）：折叠层据此复位
       *  已答痕迹；普通服务端 pending 重放**不得**携带，否则已答卡会被错误复活。 */
      reopen?: boolean;
      toolCallId?: string;
      options: PermissionOptionView[];
      /** 请求来源：缺省 = 引擎原生审批；'browser' = 工具服务层（browser use）
       *  出口钩子发起的审批 —— 应答由主进程按 requestId 前缀路由，不进引擎。 */
      origin?: 'engine' | 'browser' | 'computer';
      /** origin='browser' 时的动作回放/外发知悉信息（审批卡片增强展示）。 */
      browserAction?: BrowserActionPreview;
      /** origin='computer' 时的动作回放/外发知悉信息。 */
      computerAction?: ComputerActionPreview;
    }
  | { type: 'permission.resolved'; requestId: string; optionId?: string | string[]; note?: string }
  | { type: 'commands.update'; commands: SlashCommandInfo[] }
  | {
      type: 'models.update';
      current: string;
      available: string[];
      /** kimi KAP 目录的权威元数据（`GET /models` 的 display_name / 思考档位 /
       *  窗口 / 退役迁移）。**加法字段**：旧 CLI 不发、消费端缺省即回落既有
       *  来源（config.toml 别名表），故可用性以「条目是否存在」为准，不设版本闸。 */
      catalog?: KimiCatalogModel[];
    }
  /** 子代理模型配置下发状态：key 为当前 defs 指纹；degraded = 旧 CLI 拒绝 initialize；reverted = 回合前撤销挂起改动。 */
  | { type: 'subagents.update'; applied: boolean; key?: string; degraded?: boolean; reverted?: boolean }
  | { type: 'modes.update'; current: PermissionMode; available: PermissionMode[]; planMode: boolean }
  /** omp ACP 推送的 thinking 配置选项值域（精细档动态扩展）。model = 该值域
   *  所属模型 —— omp 的 thinking[] 随模型变化，且切模型后引擎不保证回推
   *  config_option_update：消费方按 model 比对丢弃旧模型的陈旧值域，避免
   *  界面档位与下发值停留在上一个模型。 */
  | { type: 'thinking.update'; current: string; available: string[]; model?: string }
  /** origin 语义：'model-switch' = 切模型后的窗口桥接帧；'resume-seed' = 恢复会话
   *  时从本地消息库推导的种子帧（最后一条 turn_end 的 contextUsed）。两者都是
   *  非实时读数，只用于刷新占比，不代表引擎在本回合的真实上报。 */
  | { type: 'usage.update'; used: number; size: number; costUsd?: number; origin?: 'model-switch' | 'resume-seed' }
  /** Engine-side goal state changed (null = cleared/none). */
  | { type: 'goal.update'; goal: GoalInfo | null }
  /** 引擎后台任务计数快照（kimi KAP 精确事件 / kimi ACP 嗅探降级）：计数每次
   *  变化时推送，渲染层据此显示「后台运行中」派生态、主进程据此实现被延迟的
   *  完成语义。change = 本次变化来源（started/terminated=任务生命周期，
   *  timeout=待接续超时兜底清零，reset=引擎启动归零自愈）；alive = 存活后台
   *  任务数，pending = 已完成但结果接续回合尚未开始的任务数。 */
  | { type: 'background.status'; change: 'started' | 'terminated' | 'timeout' | 'reset'; alive: number; pending: number; title?: string; expectContinuation?: false }
  /** 跨引擎后台任务台账（主进程 `BackgroundTaskRegistry` 的增量帧 / 快照）。
   *  `background.task.*` 是**单任务**增量：upsert 合并、settled 结算、lost 为
   *  引擎连接丢失时全量标失联、reset 为会话重置清空；`background.tasks` 是
   *  权威全量快照（切会话/重连补拉同形）。消费端以 `revision` 单调递增与
   *  `structuralRevision`（仅在任务集合/状态变化时递增）区分「进度刷新」与
   *  「结构变化」，后者才允许触发整树重建。 */
  | { type: 'background.task.upsert'; task: BackgroundTaskView }
  | {
      type: 'background.task.settled';
      taskId: string;
      status: BackgroundTaskStatus;
      exitCode?: number;
      error?: string;
      timedOut?: boolean;
      endedAt?: number;
    }
  | { type: 'background.task.lost'; reason?: string }
  | { type: 'background.task.reset' }
  | { type: 'background.tasks'; snapshot: BackgroundTaskSnapshot }
  | {
      type: 'turn.ended';
      turnId: number;
      stopReason: string;
      usage?: UsageInfo;
      durationMs?: number;
      apiDurationMs?: number;
      outputDurationMs?: number;
      /** 本回合派生模型流（异步子代理等）的实测生成时长合计（ms）——由主进程
       *  outputDuration tracker 在收尾时从 `usage.subagent-duration` 累计额透出；
       *  lossy 回合（无 turn_end 行）该字段随事件落地即弃，时长由台账行
       *  `genMs` 承载（契约 412）。 */
      subagentDurationMs?: number;
      /** 引擎解析出的后端实际模型全名（claude 用 init.model）；用于 turn_end
       *  快照，让按模型聚合落到真实模型名而非 'sonnet' 别名。 */
      resolvedModel?: string;
      /** 引擎自发回合（stopReason='background'）中、仍属用户可见回答的那些
       *  （如 goal 续跑）标为 true：渲染层依旧不派发队列/不触压缩（保护不变），
       *  但依然生成 turn_end 统计行（复制回答 + token）。compaction 等不置。 */
      showStats?: boolean;
      /** background 回合细分。渲染层据此在回合结束时补发排队消息：
       *  'compact' = 压缩回合；'goal-idle' = goal 已不活跃（完成/清除/暂停）
       *  的续跑回合 —— 这两种引擎都不会再自起下一轮，不补发队列会滞留；
       *  'task' = 引擎一次性自发工作（异步任务结果注入），同样没有下一轮；
       *  未置 = 引擎会自起下一轮（goal 活跃续跑），保持不派发。 */
      backgroundKind?: 'compact' | 'goal-idle' | 'task';
      /** 回合收尾时引擎侧仍有未完结的后台工作（后台任务存活、或已完成但
       *  结果接续回合尚未开始）——true = 本会话未「消停」：主进程据此延迟
       *  完成语义（任务完成通知 / completedAt 盖章，drain 时统一实现），
       *  渲染层据此扣留排队消息，赛马编排器据此不推进阶段。
       *  缺省 = 无后台挂起（未实现的引擎保持现状行为）。 */
      backgroundPending?: boolean;
      /** 本回合的失败已坐实为额度耗尽（引擎在发 turn.ended 前完成核实，
       *  不再靠事后异步补报）——赛马编排器据此不盲目自动重试（重试必
       *  再撞同一账号），把复活交给切号后的补跑；普通会话的
       *  quotaExhausted error 分支不受影响。 */
      quotaExhausted?: boolean;
      /** 用户主动中止盖章（主进程 SessionManager.cancel 统一打点，与引擎
       *  stopReason 分类解耦）：手机端 RPC 中止不进渲染层 stopRequested 账本，
       *  且引擎未必把中止收尾映射为 cancelled/interrupted（claude 在异步子代理
       *  挂起窗/注入回合被 interrupt 会按 end_turn/background 收尾）——渲染层
       *  据此扣留等待队列、把回合工具卡标取消，与桌面停止按钮同语义。 */
      userStopped?: boolean;
      /** 主进程在 `applyTurnEndedEvent` 中根据 `shouldDeferTurnCompletion`（含原生
       *  backgroundPending、在途非 monitor 任务、宿主 XAgent 与 Auto-Return 待回传）
       *  打上的权威延迟完成标记，使桌面渲染层无需脱离主进程调度上下文重算。 */
      completionDeferred?: boolean;
    }
  | {
      type: 'error';
      turnId?: number;
      message: string;
      /** 完整脱敏错误正文（保留多行且不按卡面 1000 字截断），供 XAgent 等非卡面消费者保留完整根因。 */
      fullMessage?: string;
      source: 'client' | 'engine' | 'provider';
      quotaExhausted?: boolean;
      /** 标准错误事实（cause/impact/phase/evidence/messageKey）。新适配器优先填它；
       *  旧适配器仍可只填 source/code/status/raw，fold 会兜底归一。 */
      detail?: ErrorDetail;
      /** **语言无关**的英文原文或引擎错误码。自动重试分类只看它，`message` 降级为兜底。
       *  缘由：`message` 经 `L(zh,en)` 本地化后才喂重试正则，同一故障在中英文界面下
       *  判定相反 —— 例如 codex 进程退出，中文 `进程意外退出` 不含英文特征词
       *  `process exited`，也不含中文表里的 `进程退出` 子串 → 中文界面不重试、
       *  英文界面重试。产出点若握有原文/错误码，一律放这里。 */
      code?: string;
      /** 产出点**显式声明**的瞬时性（看门狗中止、共享 server 崩溃等应可自动重试）。
       *  分类器优先信它：这类文案里必然带「中断/interrupt」，会命中 NEVER_RETRY 表
       *  （而多份代码注释明写「看门狗中止 ≠ 用户主动停止，应可自动重试」）。
       *  显式声明即真值 —— 文本嗅探只是没有声明时的兜底。 */
      transient?: boolean;
      /** HTTP 状态码（provider 错误体常带）。归一在 `@shared/errorDetail.normalizeErrorStatus`。 */
      status?: number;
      /** provider 原始响应体（**适配层出口必须已归一：脱敏 + 截断**，见 `@shared/errorDetail`）。
       *  卡面「查看原文」展开区的数据源；绝大多数引擎错误没有它。
       *  接受两种形态：结构化 `ErrorRawDetail`（保住 `chars`/`truncated`，推荐）或裸字符串
       *  （由 fold 兜底归一）。若只收裸字符串，fold 的二次归一会把截断标记洗掉、
       *  卡面谎报「原文完整」；若只收结构化，则绕过适配层的调用方无法透传。 */
      raw?: ErrorRawDetail | string;
      /** 坐实耗尽的账号邮箱与最长重置秒数（probe 坐实耗尽时随事件下发）——
       *  渲染层无需再为拿 resetTime/邮箱补一次真实 Google 查询。仅
       *  quotaExhausted=true 时可能出现；缺省即退回现状（无字段不解读）。 */
      quotaEmail?: string;
      quotaResetsInSeconds?: number;
      /** 自动重试时发给引擎的**纠正提示**（缺省 = 固定「继续」）。仅 `transient` 可重试
       *  错误消费：某些形态（如 omp 把工具调用写成文本）重发一句「继续」只会重复犯错，
       *  需要点名「不要输出伪转录、改用真实工具」。 */
      retryText?: string;
      /** 纠正重试在用户气泡中的短标签（缺省 = `retryText` 原文）——长指令不应污染
       *  用户可见气泡；引擎收到的仍是 `retryText`。 */
      retryDisplayText?: string;
      /** 本错误自动重试的次数上限（与全局 `errorRetry.maxAttempts` 取较小者）。
       *  缺省 = 沿用全局；用于「已污染上下文、只值得再试一次」的形态。 */
      retryMaxAttempts?: number;
      /** 该错误**首次**自动重试的基准延迟（毫秒）。缺省 = 沿用全局
       *  `errorRetry.initialDelayMs`；后续尝试仍受全局 `maxDelayMs` 与 jitter 约束
       *  （指数退避 + 对称抖动照常生效，本字段只替换「首次」的起点）。
       *  典型用途：上游排队窗口已知（如 BYOK 网关 60s 排队预算 → 65s 后再试）。 */
      retryDelayMs?: number;
    }
  /** 引擎侧对话上下文已不可信（典型信号：上游把「会话已在用」冲突以正常文本
   *  流回、或 adapter 静默降级新建了引擎会话）——主进程据此把当前消息历史
   *  序列化进 contextSeed，下一条 prompt 自动附带历史重播种子。仅主进程消费，
   *  渲染层不渲染本事件（用户可见提示由伴随的 error 事件承载）。 */
  | { type: 'session.contextLost'; turnId?: number; reason: 'provider-session-conflict' | string; transcript: string };

/** 主机会话事件（15 种）：宿主 / SessionManager 产出的会话控制、投递队列与自动重试事件。 */
export type HostSessionEvent =
  /** 主进程直写磁盘的会话公告同步（合流提交/合流回源/迁移隔离区的落账 note）——
   *  磁盘已含此消息，渲染层只同步内存展示（按 id 去重）且不再落盘；
   *  与 markPlanImplemented 的 sessionPlanImplemented 同模式：主进程直写磁盘必须
   *  同步渲染层内存，否则打开中的会话看不到，且下次防抖落盘会用旧内存把它盖掉。 */
  | { type: 'session.noteAppended'; message: UnifiedMessage }
  /** 投递期中止（用户点停止 / 会话关闭 / 回退重置引擎）：该 prompt 尚未交到
   *  adapter（`markDispatched()` 未执行），引擎**必然没收到**这条消息。
   *
   *  为什么必须有这条事件（2026-10-01 幽灵提问事故）：主进程落库点在
   *  `await runtime`（引擎冷启，实测可达 8s+）**之后**，投递期被中止时
   *  `appendUser()` 从未执行，而 `prompt()` 的取消分支又静默 resolve ——
   *  渲染层无从得知「这条没发出去」，乐观气泡永驻成幽灵，用户点它的回退入口
   *  即报「未找到该提问」（库里根本没有该 id）。
   *
   *  `persisted` 区分两种子形态（两者此前在日志里完全同形）：
   *   - `false`：消息从未落库（中止发生在 `await runtime`/路由解析期）→
   *     主进程已确认库中无此条，渲染层须撤下气泡并把内容回填输入框；
   *   - `true`：消息已落库但未送达引擎（中止发生在落库之后、`markDispatched()`
   *     之前的 marking/视觉转写/历史补注期）→ 主进程已回滚该条（与 setGoal
   *     失败回滚同语义），渲染层同样撤气泡并回填。 */
  | {
      type: 'session.dispatchAborted';
      messageId?: string;
      origin: PromptOrigin;
      /** 该条用户消息是否曾在权威消息库中落库（回滚前的状态）。 */
      persisted: boolean;
      /** 中止发生的阶段（判别用；'appended' = 已落库）。 */
      phase: 'runtime' | 'marking' | 'appended';
    }
  /** 主进程侧 prompt 投递在途（cron/赛马/回退重放等非渲染层来源）——收到消息到
   *  真正下发引擎之间可能隔着引擎启动与视觉转写（数十秒），期间渲染层据此把
   *  会话显示为「执行中」（与发送在途 sending 同语义但来源在主进程；两个来源
   *  独立置位/清除，互不干扰）。 */
  | { type: 'session.dispatching'; active: boolean }
  /** 影子 git 容量闸门判拒（工作区级能力状态：该 root 的改动回退底座失效）。
   *  **不是对话事件** —— 渲染层折成输入框上方行条（与「N 个文件变更」同区），
   *  绝不写进消息流；null 语义不在此表达（判拒只在探测命中时下发一次，
   *  进程重启后由首次快照探测重新学习）。 */
  /** `null` = **已恢复**（仅瞬时判据 scan-timeout 会在冷却重扫成功后发）：
   *  渲染层据此撤下陈旧的行条/pill —— 少了这一路，提示会永久停在
   *  「稍后自动恢复」这句不再为真的话上（2026-09-29 审核 A1/B3）。 */
  | { type: 'session.shadowRefusal'; refusal: ShadowRefusal | null }
  /** 塔（Tower）只读快照（kimi 塔模式的 `.tower/comms/state.json` 投影）。
   *  **会话级状态类推送**：只在快照实质变化时下发（readAt 不参与比较），
   *  渲染层行条/看板据此渲染；切会话/冷启动/重连走 `tower:snapshot` 补拉
   *  （与 session.shadowRefusal 同教训：缺补拉通道即丢行条）。 */
  | { type: 'tower.snapshot'; snapshot: TowerSnapshot }
  /** Antigravity 原生 Swarm 只读快照（`brain/<id>/.system_generated/swarm/` 投影）。 */
  | { type: 'swarm.snapshot'; snapshot: SwarmSnapshot }
  /** 定时任务在绑定会话忙碌时插入排队队列（主进程 → 渲染层指令）——
   *  渲染层折进 outbox（source:'cron' 角标），与用户手打排队同一 FIFO，
   *  当前回合结束后自动出队作为新一轮发送；队列经 outbox.json 落盘不丢。 */
  | { type: 'cron.enqueue'; text: string; attachments?: string[]; taskName?: string }
  | { type: 'remote.enqueue'; text: string; attachments?: string[]; clientId?: string; goal?: boolean; opId?: string }
  /** 手机端引导已委托桌面的排队消息（session.steerQueued RPC 转发，主进程 →
   *  渲染层指令）——渲染层按 id 命中队列项后走 steerQueued 全语义（steering
   *  标记 / user.echo 确认移除 / 不可注入降级队首）。手机入队时已把镜像 id 经
   *  clientId 传给桌面（两端同 id）；text 仅为兼容旧镜像的回退匹配键。
   *  opId 为旧回环关联字段（主进程 Outbox 接管后保留类型兼容）。 */
  | { type: 'remote.steer'; id: string; text: string; opId?: string }
  /** 手机端删除排队项（session.removeQueued RPC 转发）——按 id 出队桌面队列；
   *  未命中（本机项桌面本无对应）静默忽略（幂等：不存在即视为已删）。 */
  | { type: 'remote.remove'; id: string; opId?: string }
  /** 手机端拖拽排序（session.moveQueued RPC 转发）——按 id 移到同序位。 */
  | { type: 'remote.move'; id: string; to: number; opId?: string }
  | {
      type: 'turn.retry.scheduled';
      turnId: number;
      retryId: string;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      nextAt: number;
      message: string;
      reason?: 'rate-limit' | 'transient';
      canRetryNow?: boolean;
    }
  | {
      type: 'turn.retry.started';
      turnId: number;
      retryId: string;
      attempt: number;
      maxAttempts?: number;
      phase?: 'waiting' | 'running';
      message?: string;
      source?: 'client' | 'engine' | 'provider';
      reason?: 'rate-limit' | 'transient';
      canRetryNow?: boolean;
    }
  | { type: 'turn.retry.recovered'; turnId: number; retryId: string; attempts?: number; source?: 'client' | 'engine' | 'provider' }
  | { type: 'turn.retry.exhausted'; turnId: number; retryId: string; attempts: number; message?: string; source?: 'client' | 'engine' | 'provider' }
  | { type: 'turn.retry.cancelled'; turnId: number; retryId: string };

/** 产品特性事件（7 种）：本产品增强功能事件，无直接统一的原始引擎协议帧。 */
export type ProductFeatureEvent =
  /** 把已落地的思考段改判为**正文**（omp `ThinkingContent.narration`：模型在工具调用
   *  之间写给用户的答复，上游以 signed thinking 块返回，语义是「当正文显示」）。
   *
   *  为什么必须单开一条事件：流式期宿主拿不到该标志（RPC delta 过滤剥掉
   *  `assistantMessageEvent.partial`），只有 `message_end` 的完整 message 带；而此时
   *  正文早已按 `thinking.delta` 落进消息列表。`text` = 该块全文，折叠层按「思考段
   *  文本的**后缀**」命中并切分；命中不了就原样返回 —— 宁可不动，绝不把推理内容
   *  错当正文塞给用户。 */
  | { type: 'thinking.promote'; turnId: number; text: string; messageId?: string }
  /** 标记已按原生 stop 完成的正文随后因引擎提醒在同一回合内被续跑（目前仅 omp `todo_reminder`）。
   *  单开事件避免污染跨引擎通用的 `plan.update`，并与 `thinking.promote` 同级承接事后回标。 */
  | { type: 'text.continued'; turnId: number; messageId: string; reason: 'todo_reminder' }
  /** 检测到全局 env 覆盖逐角色配置（如 CLAUDE_CODE_SUBAGENT_MODEL）；仅 CLI <2.1.251 旧语义下可能 active（2.1.251 起该变量仅作子代理默认模型，角色 model: 优先，不再构成覆盖冲突 —— 适配层按版本门控不再上报）。 */
  | { type: 'subagents.conflict'; env?: string; active: boolean }
  /** Opencode v2 subagent output duration for fairer t/s denominator (2026-10-15).
   *  Emitted at each step boundary to track cumulative subagent generation time. */
  | { type: 'usage.subagent-duration'; turnId?: number; durationMs: number }
  /** 引擎原生 swarm 模式状态（kimi KAP；开关回声与引擎自发退出同源）。 */
  | { type: 'swarm.update'; active: boolean }
  /** 引擎原生塔模式状态（kimi KAP；开关回声与引擎自发退出同源）。
   *  塔按引擎对话隔离，fork 与切引擎不迁移塔；实例状态错主时按异常归属分流。 */
  | { type: 'tower.update'; active: boolean }
  /** 塔的实时成员台账（kimi 适配器按 `subagent.spawned/…` 生命周期维护）。
   *  **这是「N 在跑」的唯一真源** —— 不用卡标题字面量判（标题经主进程 `L()`
   *  本地化，渲染层按中文/英文字面量匹配会在另一种语言下恒为 0，等于撒谎）。
   *  语言无关、且比消息流更准（不受回合折叠影响）。 */
  | { type: 'tower.members'; running: number; total: number };

/** 适配器可产出的事件集合（引擎流 + 产品特性），不包含宿主独占指令。 */
export type AdapterEngineEvent = EngineStreamEvent | ProductFeatureEvent;

/** 三层全量联合：用于内部类型穷举与传输分发（与 `EngineEvent` 同集）。 */
export type AnyOwnedEngineEvent = EngineStreamEvent | HostSessionEvent | ProductFeatureEvent;

export type EngineEventOwnership = 'engine' | 'host' | 'product';

/** 编译期穷举的三层事件归属真源表（53 个变体）。 */
export const ENGINE_EVENT_OWNERSHIP: Readonly<Record<AnyOwnedEngineEvent['type'], EngineEventOwnership>> = {
  // ---- 引擎流：30 种 ----
  'session.status': 'engine',
  'session.meta': 'engine',
  'turn.started': 'engine',
  'user.echo': 'engine',
  'steer.confirmed': 'engine',
  'steer.cancelled': 'engine',
  'system.notice': 'engine',
  'text.delta': 'engine',
  'thinking.delta': 'engine',
  'tool.upsert': 'engine',
  'plan.update': 'engine',
  'plan.document': 'engine',
  'permission.request': 'engine',
  'permission.resolved': 'engine',
  'commands.update': 'engine',
  'models.update': 'engine',
  'subagents.update': 'engine',
  'modes.update': 'engine',
  'thinking.update': 'engine',
  'usage.update': 'engine',
  'goal.update': 'engine',
  'background.status': 'engine',
  'background.task.upsert': 'engine',
  'background.task.settled': 'engine',
  'background.task.lost': 'engine',
  'background.task.reset': 'engine',
  'background.tasks': 'engine',
  'turn.ended': 'engine',
  error: 'engine',
  'session.contextLost': 'engine',
  // ---- 主机会话：15 种 ----
  'session.noteAppended': 'host',
  'session.dispatchAborted': 'host',
  'session.dispatching': 'host',
  'session.shadowRefusal': 'host',
  'tower.snapshot': 'host',
  'swarm.snapshot': 'host',
  'cron.enqueue': 'host',
  'remote.enqueue': 'host',
  'remote.steer': 'host',
  'remote.remove': 'host',
  'remote.move': 'host',
  'turn.retry.scheduled': 'host',
  'turn.retry.started': 'host',
  'turn.retry.recovered': 'host',
  'turn.retry.exhausted': 'host',
  'turn.retry.cancelled': 'host',
  // ---- 产品特性：7 种 ----
  'thinking.promote': 'product',
  'text.continued': 'product',
  'subagents.conflict': 'product',
  'usage.subagent-duration': 'product',
  'swarm.update': 'product',
  'tower.update': 'product',
  'tower.members': 'product',
};

export function engineEventOwnershipOf(event: AnyOwnedEngineEvent): EngineEventOwnership {
  return ENGINE_EVENT_OWNERSHIP[event.type];
}

export function isEngineStreamEvent(event: AnyOwnedEngineEvent): event is EngineStreamEvent {
  return ENGINE_EVENT_OWNERSHIP[event.type] === 'engine';
}

export function isHostSessionEvent(event: AnyOwnedEngineEvent): event is HostSessionEvent {
  return ENGINE_EVENT_OWNERSHIP[event.type] === 'host';
}

export function isProductFeatureEvent(event: AnyOwnedEngineEvent): event is ProductFeatureEvent {
  return ENGINE_EVENT_OWNERSHIP[event.type] === 'product';
}

export function isAdapterEngineEvent(event: AnyOwnedEngineEvent): event is AdapterEngineEvent {
  const own = ENGINE_EVENT_OWNERSHIP[event.type];
  return own === 'engine' || own === 'product';
}
