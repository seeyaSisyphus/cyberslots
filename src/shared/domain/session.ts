/** 会话元数据、消息模型、工具调用内容、事件信封、审计与 Cron 定时任务类型。 */

import type { WebRecordingEvidence, WebRecordingStep, WebUrlOwnership } from '../webBrowser';
import type { ErrorDetail } from '../errorDetail';
import type { SubagentActivity } from '../subagentLiveness';
import type { SkillProposalsView } from '../skillProposal';
import type { EngineStreamEvent, HostSessionEvent, ProductFeatureEvent } from '../engineEventOwnership';
import type { EngineId, PartialEngineMap, CodexMultiAgentVersion, SubagentTranscriptEntry, SubagentProgressEvent, EngineSwitchHandoverMode } from './engine';
import type { SessionWorktree } from './worktree';
import type { UsageInfo } from './usage';
import type { BrowserActionPreview, ComputerActionPreview } from './ui';
import type { XAgentDispatchSpec } from '../xagentDispatch';
import type { SessionLinkDraftItem, SessionLinkPromptMeta, SessionLinkSystemNotice } from '../sessionLink';

/** Session permission mode — 纯审批轴；plan 已拆为独立开关 SessionMeta.planMode（两轴正交，修复进/出 plan 丢权限档）。 */
export type PermissionMode = 'default' | 'auto' | 'yolo';

export type SessionStatus =
  | 'starting' // engine process/session being created
  | 'idle' // ready, no active turn
  | 'running' // turn in flight
  | 'awaiting' // blocked on permission / ask-user answer
  | 'error'
  | 'closed';

/** 消息来源：user = 用户在界面主动发送；auto = 赛马/XAgent 回传/手动立即运行/自动续跑等程序代发；
 *  cron = 无人值守定时触发（除与 auto 同等经过自动化安全门拦截外，同时禁止 Antigravity 额度/模型不可用时的跨账号自动轮换）。
 *  自动来源（auto / cron）在会话 running/awaiting 时会被主进程安全门拦截，避免并发打断或
 *  在审批弹窗上替用户回车。 */
export type PromptOrigin = 'user' | 'auto' | 'cron';

/** 判定该消息来源是否属于自动化程序代发（auto / cron）；仅 user 与 undefined 返回 false。 */
export function isAutomatedPromptOrigin(origin: PromptOrigin | undefined): boolean {
  return origin === 'auto' || origin === 'cron';
}

/** 将排队项的持久化来源字段归一为发送给主进程的 PromptOrigin（单一真源）：
 *  - 缺省 → 'user'
 *  - source:'auto' → 'auto'
 *  - source:'cron' && unattendedAuto === false（手动立即运行）→ 'auto'
 *  - source:'cron' && unattendedAuto !== false（定时触发 / 旧持久化缺省，fail-closed）→ 'cron' */
export function promptOriginForQueuedMessage(
  item: Pick<QueuedMessage, 'source' | 'unattendedAuto'>,
): PromptOrigin {
  if (item.source === 'cron') {
    return item.unattendedAuto === false ? 'auto' : 'cron';
  }
  if (item.source === 'auto') return 'auto';
  return 'user';
}

/** `SessionManager.prompt()` 的投递结果。
 *
 *  为什么需要它（2026-10-01 幽灵提问 + cron 假成功事故）：投递期被中止时
 *  `prompt()` 曾静默 resolve —— 调用方一律以为「发出去了」。程序化调用方
 *  （cron / 赛马 / 自动续跑）据此记 `lastResult='ok'` 并发成功通知，而引擎
 *  根本没跑；渲染层则留下一条永不收敛的乐观气泡。
 *
 *  语义：`delivered === false` 表示**引擎必然没收到**这条消息（`adapter.prompt`
 *  未被调用）。此时若 `persisted === true`，主进程已把该条用户消息回滚出库
 *  （与 setGoal 失败回滚同语义），调用方不应再把它当作已发生的提问。 */
export interface PromptDeliveryResult {
  /** 是否已交到引擎（`adapter.prompt/command/promptSkill` 被调用）。 */
  delivered: boolean;
  /** 未送达的原因（delivered=true 时缺省）。 */
  reason?: 'aborted' | 'superseded';
  /** 中止时该条用户消息是否曾落库（落库即回滚，供调用方如实记账）。 */
  persisted?: boolean;
  /** `persisted` 且投递期被中止时，主进程是否成功将其从 messageStore 回滚移除。 */
  rolledBack?: boolean;
  /** 中止发生的阶段（判别用）。 */
  phase?: 'runtime' | 'marking' | 'appended';
}

/** 自动发送被安全门拦截的错误哨兵（嵌在 Error.message 里，主/渲染层据此识别）。 */
export const AUTOMATED_PROMPT_BLOCKED = 'AUTOMATED_PROMPT_BLOCKED';

/** 会话级能力快照 — 由主进程在 adapter 构建后按可选方法存在性计算
 *（单一真源 = EngineAdapter 接口），经 session.meta patch 推给 UI 做
 * 控件显隐。同一引擎不同通道能力可不同（kimi KAP 有 goal/steer，
 * ACP 没有），所以挂在会话而非引擎 id 上。 */
export interface SessionCapabilities {
  goal: boolean;
  steer: boolean;
  fork: boolean;
  compact: boolean;
  /** 引擎原生 swarm 模式开关（kimi KAP swarm_mode）；无原生面的引擎不渲染
   *  该控件（委派交由模型自主决策）。旧快照缺此字段 = 不支持。 */
  swarm?: boolean;
  /** 中途替换 goal（busy 时编辑立即生效、不打断在跑回合）：单一真源 = adapter
   *  supportsLiveGoalEdit（codex）。不支持的引擎 busy 时隐藏 goal 编辑入口，
   *  goal 提交退回 FIFO 队列。旧快照缺此字段 = 不支持。 */
  goalLiveEdit?: boolean;
  /** 引擎原生塔模式开关（kimi KAP tower_mode）；无原生面的引擎不渲染该控件。
   *  **注意**：引擎侧另有 `KIMI_CODE_EXPERIMENTAL_TOWER` 实验开关（默认关），
   *  能力快照只表达「协议面存在」，不代表用户已打开实验开关 —— 后者由
   *  setTower 的失败文案如实透出（见 TowerErrorKind）。旧快照缺此字段 = 不支持。 */
  tower?: boolean;
  /** 「引导中可撤回」：引擎提供按 messageId 撤销**已受理、尚未消费** steer 的通道
   *  （claude / opencode / dsh）。仅该位为 true 的会话在引导中的队列行显示撤回图标；
   *  旧快照缺此字段 = 不支持（不显示撤回入口，行为与旧版一致）。 */
  steerCancel?: boolean;
}

/**
 * `EngineAdapter.cancelSteer` 的结果。
 *
 *  · `cancelled`   —— 引擎已撤销，该输入不会再进入当前回合；
 *  · `consumed`    —— 已被当前回合消费（或引擎已无法再定位），撤回失败；
 *  · `unsupported` —— 该引擎没有撤回通道（能力面 `steerCancel` = unsupported）；
 *  · `unknown`     —— 协议错误/超时等无法判定，调用方按失败如实提示。
 */
export type SteerCancelResult = 'cancelled' | 'consumed' | 'unsupported' | 'unknown';

export interface SessionMeta {
  /** App-level id (stable across engine restarts). */
  id: string;
  engine: EngineId;
  /** Engine-native id: ACP sessionId / codex threadId. */
  engineSessionId?: string;
  /** undo 前最后一个引擎会话 id，仅用于同一应用对话的塔保活；fork 不使用。 */
  towerRetainFromEngineSessionId?: string;
  /** engineSessionId 建立时的 cwd（仅 cwd 绑死会话存储的引擎维护：dsh/omp/opencode）。
   *  与 meta.cwd 失配 = 会话已被合流回源/迁移换目录，resume 必败应跳过重开。 */
  engineSessionCwd?: string;
  antigravityAccountSlot?: import('../antigravity').AntigravityAccountSlotId;
  title: string;
  titleUpdatedAt?: number;
  /** Working directory ('' = pure-chat mode, no workspace bound). */
  cwd: string;
  chatMode: 'chat' | 'work';
  modelId: string;
  /** 会话级思考深度（用户显式选择/本程序新会话默认；undefined = 跟随
   *  引擎配置/目录默认解析链）。与 renderer `efforts` 内存态同源，持久化
   *  到 sessions.json，重启后据此回填 —— codex 引擎会话档不跨进程保留。 */
  effort?: string;
  /** 权限档（审批轴）。`PermissionMode` 是统一枚举，但**每引擎可用值域不同**
   *  （Pi 核心无权限面，只有 default）—— 创建/恢复/投影一律经
   *  `@shared/permissionModes` 的纯函数收敛，禁止在消费点写 engine 特判。 */
  permissionMode: PermissionMode;
  /** 计划模式独立开关 — 与 permissionMode 正交（进/出 plan 不再改权限档）。 */
  planMode: boolean;
  /** dsh 会话的 agent preset（仅 dsh 消费）。创建时定，之后不可改 —— dsh 引擎侧
   *  在会话跑过首个回合后即锁死（agent-preset/locked）。缺省 = 跟随
   *  settings.engineDefaults.dsh.agentPreset，两者皆空则由 dsh 侧默认兜底。
   *  由 session/create 响应回写为服务端实际解析值，保证 UI 显示 = 实跑值。 */
  agentPreset?: string;
  status: SessionStatus;
  createdAt: number;
  /** 最近真实对话活动时间；fork/切引擎不改写祖先，家族冒泡仅在排序期发生。 */
  updatedAt: number;
  /** 最近回合完成时刻，供总控台排序与展示；缺省回落 updatedAt。 */
  completedAt?: number;
  pinned: boolean;
  /** 锁定对话：锁定时禁止归档，必须解锁后才能归档（防止重要对话被误归档/删除）。 */
  locked?: boolean;
  /** Set when this session was forked off another one. */
  parentId?: string;
  /** Sidechat 临时分支标记：不入侧栏，只活在主对话右侧 SideChatPanel；
   *  关 tab 即删（阅后即焚）。持久化到 sessions.json，重启后仍不入侧栏。 */
  sidechat?: boolean;
  /** 派生后台会话类别（仅主进程内部派生会话使用：raceRole / xagent）。 */
  derivedKind?: 'raceRole' | 'xagent';
  /** 赛马角色会话标记：所属 RaceGroup id。侧栏隐藏，仅从宿主对话的
   *  赛马菜单进入赛马视图查看（赛马寄生于发起它的对话）。 */
  raceId?: string;
  /** Sidebar grouping: id of the WorkspaceInfo this session belongs to. */
  /**
   * 本会话生效的工作区根目录（slot 顺序）—— 与 WorkspaceInfo.folders 解耦，
   * 会话可单独增删目录不改工作区实体。普通项目会话 = [cwd]；旧数据缺省时
   * 读取端回退 workspace.folders。详见 §4.1「会话级工作区」。 */
  workspaceRoots?: string[];
  workspaceId?: string;
  /** 隔离 worktree 身份（创建期定死，new/existing 两种模式）：cwd/workspaceRoots 已
   *  映射为 worktree 路径；fork = 从父分支实时 tip 新建独立检出（开新方向），
   *  换引擎/sidechat 原样继承（同任务接力/同现场内问答，共享目录不新建）。 */
  worktree?: SessionWorktree;
  /** 会话级子代理模型覆盖：engine → (roleSlug → model)。缺省 = 跟随全局角色表。 */
  subagentOverrides?: PartialEngineMap<Record<string, string>>;

  /** Marks sessions that finished a turn while not being viewed. */
  unread?: boolean;
  /** 归档：不在侧栏展示，从「已归档」入口查看/还原；与删除（discard）不同，数据全保留。 */
  archived?: boolean;
  /** 归档发生的时间戳（ms）；用于归档列表中按归档时间排序。 */
  archivedAt?: number;
  /**
   * Fallback-fork context: serialized parent history injected before the
   * first prompt when the engine has no native session/fork. Cleared after use.
   */
  contextSeed?: string;
  /**
   * 本会话**已知的**模型上下文窗口（token），随 usage.update / 切模型同步写入。
   *
   * 为什么必须落盘（2026-09-26 事故）：`SessionManager.lastUsageSnapshot` 是运行时内存
   * Map，重启即空；而「丢上下文→重播」的种子预算 = 窗口的一半（`replaySeedBudget`），
   * 窗口缺失就恒落 40k 地板 —— 实测 22 次降级里 16 次的种子字符精确贴着 40000。
   * 落盘后重启首回合即有窗口，种子能按真实窗口给（1M 窗口 → 500k，而非 40k）。
   */
  contextWindow?: number;
  /**
   * 本会话的 `contextSeed` 是**切引擎交接种子**（用户在预检框里显式选定档位、并由分割线/
   * 回执/cron 台账如实披露过口径）。
   *
   * 为什么需要这个持久化标记（2026-09-26 审核）：预投递闸门会按「当前预算」收窄超预算的
   * 种子（防超窗发不出去），而闸门原本靠**内存里的交接回执**豁免交接种子 —— 回执不落盘，
   * 于是「fork 后、首发 prompt 前重启」或「首发回合失败但种子被保留」两种情况下豁免失效，
   * 闸门会把 100k 的交接种子砍到 40k 地板，而分割线/回执/台账照旧宣称「全量交接」。
   * 该标记随种子一起写、在种子真正投递成功时清除（与回执同生命周期）。
   */
  /** true = 本会话的 `contextSeed` 是「按目标窗口算过预算」的交接/分支种子（切引擎
   *  keep-prose 档、或 fork 的 fitted 种子）——预投递闸门据此**整支豁免**，不再按
   *  「当前窗口的一半」重新收窄：那会把已经算好并（切引擎路上）披露过的量静默砍小。
   *  回执只活在内存，故该标记必须落盘，否则「fork/切换后首发前重启」时豁免失效。 */
  contextSeedIsHandover?: boolean;
  /**
   * Sidechat/赛马角色继承的历史条数。过程页只显示此边界后的新消息。
   */
  forkSeedCount?: number;
  /**
   * **切引擎交接**产生新会话时，本次交接实际搬过去的历史量（token 估算，与切换
   * 分割线披露的 `≈N tokens` 同源，见 SessionManager 的 `actualTokens`）。
   *
   * 为什么需要它（2026-10-02 用户报障「切引擎后没有上下文窗口」的配套修复）：
   * 分支新会话的消息库 = 父历史（`saveMessages(id, history)`），故「免跑回合即显
   * 上下文用量」的种子尾扫（`usageSeedFromMessages`）会把**父会话最后一次
   * `turn_end.contextUsed`** 当成新会话占用 —— 而那是旧引擎旧窗口的读数。同引擎
   * fork 时它恰好正确（同一份转录），但**切引擎**尤其 keep-prose 档（历史被裁到
   * `handoverSeedBudget(window)`）时，父读数可能远大于新窗口 → 补上窗口后立即
   * 假报超窗（`ContextOverflowRail` / `ContextOverflowPill` 只看 `used>size`，
   * 不认 origin）。故切引擎分支在首回合前用**交接量**而非父读数当 used。
   *
   * 生命周期：fork 时写入 → **引擎首个带窗口（size>0）的实报 `usage.update` 清除**
   *（此后尾扫拿到分支自己的真实读数）。注意合成种子帧（`origin:'resume-seed'`，其 used
   *  正是本字段、会流经 usage.update 处理器）**不得**触发清除 —— 否则种子帧会退役掉
   *  生成它自己的标记，「首开分支 → 重启」后假超窗复活。重启持久（内存帧会随重启
   *  复活父读数，故必须落盘）。同引擎**文件级** fork 不写；走种子档的 fork 会写
   *  （= 种子字符数，供首回合前的占用环）。
   */
  branchSeedTokens?: number;
  /**
   * Fork 锚点：分叉时种子历史中最后一条 user 消息的 id 与摘要文本。
   * 供 SideChatPanel seam 行展示分叉位置、Tab tooltip 区分多分支、
   * 以及「在主对话中定位」跳转。fork() 时一次性计算，不随后续变化。
   */
  forkAnchorId?: string;
  forkAnchorText?: string;
  /**
   * 引擎切换分支（forkToEngine 产物）：数据上仍是新会话（干净的分支模型，
   * 父会话原生上下文完整保留可无损回切），但视觉上接管父会话 —— 侧栏沿
   * parentId 链折叠，同一条对话永远只显示链上最新叶子。
   */
  chained?: boolean;
  /** fork / 切引擎产生新会话时的「定时任务去向」rail（一次性；见 CronRailState）。 */
  cronRail?: CronRailState;
  /**
   * 原生分叉待就：新会话首个 prompt 时从父会话分叉出独立副本（引擎侧真分支，
   * 无需重放历史）。分叉实例化后由主进程清空。两个通道共用本字段：
   *
   *   · **claude**：`--resume <此 id> --fork-session`（转录复制失败时的惰性档）。
   *   · **codex**：分支**自己的进程**首次启动时执行 `thread/fork`（见
   *     `forkPendingLastTurnId` 与 CodexAdapter.forkFromThreadId）。
   *     父进程执行会让分支永远 resume 不上（fork 的 rollout writer 归执行进程，
   *     2026-10-07 真机事故），故必须延迟到分支进程。
   */
  forkPendingFromId?: string;
  /**
   * codex 惰性分叉的**回合锚点**：`thread/fork` 的 `lastTurnId`（fork 到该回合
   * 含为止）。父会话回合进行中时必须有值 —— 缺省的全量 fork 会把**半截在途回合**
   * 也复制进分支（用户会看到分支里凭空多出一段没答完的话）。
   * 分叉实例化后与 `forkPendingFromId` 一起清空。
   * **不进广播/远程投影**（纯主进程与 codec 之间的状态，见 projectMetasForBroadcast）。
   */
  forkPendingLastTurnId?: string;
  /**
   * **协议级原生交接待注入**（跨引擎切换，只有 `inject` 没有 `encode` 的 codec）：
   * 协议级 codec 把历史注入一个**已存在**的引擎侧会话，所以切引擎时拿不到
   * `engineSessionId`（会话尚未建），只能先落这个标记：等 `startRuntimeInner`
   * 让引擎建好会话（id 由适配器回填）之后、首条 prompt 派发之前，才把本会话历史
   * 经 codec 注入进去。成功/失败都**立即清标记**（一次性待办），失败回落文本种子。
   *
   * 值 = 目标引擎 id（= `meta.engine`，冗余存一份是为了「引擎被换掉后标记自动作废」：
   * 注入前会核对 `nativeHandoverPending === engine`，不一致即视为陈旧标记丢弃）。
   *
   * **持久化**：与 contextSeed 同理 —— 用户可能在注入发生前关掉应用，重启后标记
   * 仍要生效（否则历史静默丢失）。**不进广播/远程投影**（见
   * `SessionManager.projectMetasForBroadcast` 与 `remote/settingsProjection` 的注释）：
   * 纯主进程内部状态，两端渲染层都不消费。
   */
  nativeHandoverPending?: EngineId;
  /** 目录迁移注入的持久化锚点（主进程内部）。 */
  nativeRehomePending?: { noteId?: string };
  /** 能力快照（启动过一次后才有）；缺省时 UI 按引擎 id 兼容兑底。 */
  capabilities?: SessionCapabilities;
  /** Codex 会话实际/预测生效的 multi-agent 版本（v2/v1/off）。
   *  首条 prompt 前由渲染层按 config+model 预测；CodexAdapter 观察到
   *  v1/v2 专有协作工具后回填实际值，供后续回合与重启后粘性使用。 */
  codexMultiAgentVersion?: CodexMultiAgentVersion;
  /** 上次运行被打断（重启前仍 running/awaiting/starting 的会话）。
   *  由 loadPersistedMetas 打标，prompt() 续跑时清除；
   *  `at` = 打断时刻，UI 用它展示「进行到哪一步」的相对时间。 */
  interrupted?: { at: number };
  /** 赛马历史交接回执（泳道提示 / roleViews）。 */
  raceHandoverReceipt?: import('../raceContext').RaceHandoverReceipt;
}

export type ToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'canceled' | 'proposed';

/** 代码评审单条结论（claude `ReportFindings`；字段名归一为 camelCase，引擎原文的
 *  `short_summary` / `failure_scenario` 由适配器映射）。 */
export interface ReviewFinding {
  /** 仓库相对路径（引擎原文，不重写）。 */
  file: string;
  /** 1-based 行号；引擎未给则缺省。 */
  line?: number;
  /** 一句话缺陷陈述。 */
  summary: string;
  /** ≤60 字符的紧凑标签（引擎自报；缺失时消费端回落 summary）。 */
  shortSummary?: string;
  /** 具体输入/状态 → 错误输出（数据层不截断，契约 225）。 */
  failureScenario: string;
  /** 缺陷类别原文（correctness / simplification / efficiency / test-coverage …）。 */
  category?: string;
  /** 验证状态（**不是**严重度；数组顺序才是严重度降序）。 */
  verdict?: 'CONFIRMED' | 'PLAUSIBLE';
  /** 修复后重报时的处置结果（首次报告缺省）。 */
  outcome?: 'fixed' | 'skipped' | 'no_change_needed';
}

/** 一次评审调用的结构化结论。`level` 是引擎自报档位原文，不翻译。 */
export interface ReviewFindings {
  level?: string;
  /** 按引擎上报顺序（= 严重度降序）；**不合并**多次调用的结果。 */
  items: ReviewFinding[];
}

/** Claude Code `Monitor` 工具（2.1.296）的监控任务视图。
 *  引擎侧一个工具调用盯一条命令（每行 stdout 一个事件）或一个 WebSocket
 *  （每个文本帧一个事件），到期/退出/断连结束。适配器只做投影与有界聚合，
 *  不伪造事件。 */
export interface MonitorTaskView {
  /** 监控对象类型。 */
  kind: 'command' | 'ws';
  /** 命令行原文或 WebSocket URL。 */
  target: string;
  /** 引擎下发的超时（ms）。 */
  timeoutMs: number;
  /** 开卡时刻（epoch ms，本地计时兜底）。 */
  startedAt?: number;
  /** 已运行时长（引擎自报优先，缺失时由 startedAt 推算）。 */
  elapsedMs?: number;
  /** 已收到的事件数（stdout 行 / WS 文本帧）。 */
  eventCount?: number;
  /** 最后一条事件原文（折叠态一行摘要）。 */
  lastEvent?: string;
  /** 有界事件尾部（最近 N 条，仅供展开区）。 */
  events?: string[];
  /** 命令退出码（命令型）。 */
  exitCode?: number;
  /** 是否因 `timeout_ms` 到期结束。 */
  timedOut?: boolean;
}

export interface ToolCallContent {
  /** Best-effort textual output/diff preview extracted from the engine. */
  text?: string;
  /** Structured diff, when the tool edited a file. */
  diff?: { path: string; oldText?: string; newText?: string };
  /** Unified diff patch text (opencode edit/write metadata; omp hashline/ast_edit). */
  patch?: string;
  /** 编辑完成后的行数变更统计（+N / -N 徽章）。 */
  additions?: number;
  deletions?: number;
  /** 文件变更性质 — A（新增）/ M（修改）/ D（删除）徽章。 */
  changeKind?: 'add' | 'modify' | 'delete';
  /** grep/glob 等搜索类工具的命中数（"N results"）。 */
  matches?: number;
  /** shell 退出码（非 0 显示 Exit N）。 */
  exitCode?: number;
  /** 命令卡的**原始命令行**（引擎上报原文，未清洗）：卡面 title 走的是展示标签
   *  （剥 shell 包装 / 引擎自加的 cd 前缀，见 @shared/shellCommand），展开区显示这
   *  份原文 —— 包装层被剥掉不等于信息丢失，需要看「到底怎么执行的」时以它为准。
   *  仅命令类卡（toolKind execute）产出。 */
  command?: string;
  /** 命令回显已由加载期整理剥离过一次（幂等自证，防止输出首行与命令同名时重复裁剪）。 */
  commandEchoHealed?: true;
  /** 该工具**当前已执行**的时长（引擎自报，claude `tool_progress.elapsed_time_seconds`
   *  的毫秒形态）。只在进行中有意义：终态不保留 —— 最后一帧的秒值可能早于真实结束，
   *  当作精确耗时会造假精度（终态耗时另有 `UnifiedMessage.durationMs`）。 */
  elapsedMs?: number;
  /** 子代理模型调用的重试微标（claude `tool_progress.subagent_retry`）：
   *  `attempt`/`maxRetries` 为引擎自报，`delayMs` 是本轮退避。中性色呈现 ——
   *  重试是瞬时状态，不是失败（不得借用错误色，契约 81）。 */
  retry?: { attempt: number; maxRetries: number; delayMs?: number };
  /** 引擎对**一批**工具调用生成的一行摘要（claude `tool_use_summary.summary`）：
   *  挂在 `preceding_tool_use_ids` 命中的**最后一条**工具消息上，供折叠工具组头展示。
   *  模型原文，不翻译、不覆盖 `text`（结果正文）。 */
  groupSummary?: string;
  /** 子代理（task）进度流：最新进度行 + 尾部输出 + 过程事件（卡内滚动/时间序）。 */
  progress?: {
    /** 最新进度行。**可选**：适配层允许只带过程流（`transcript`）而不带行 —— 空串会经
     *  渲染层 `{...prev.progress, ...next.progress}` 浅合并把上一帧已有的行冲空，故
     *  「本帧没有行」只能以**不建键**表达（消费端一律 `progress?.line` 可选链）。 */
    line?: string;
    tail?: string[];
    /** `tail` 写入语义提示：`snapshot` 表示滑窗后缀快照，折叠时走最长重叠去重并在落盘前剥除；省略或 `append` 走追加。 */
    tailMode?: 'append' | 'snapshot';
    /** 轮询文件截断回卷后首帧携带，折叠时先清空旧 `tail` 再落盘前剥除。 */
    tailReset?: boolean;
    events?: SubagentProgressEvent[];
    /** 子代理自己的过程流（展开后按主对话同款渲染管线还原）。适配层只传**发生
     *  变化的条目**（其内容是这一刻的完整正文，非增量 delta），渲染层 foldMessage
     *  按 seq 定位并整体替换 —— 只发变化项 + 幂等替换，天然抗丢帧。 */
    transcript?: SubagentTranscriptEntry[];
    /** 终态大转录外置到独立 sidecar 文件时的内容寻址引用（或桌面 IPC 延迟下发哨兵）。
     *  数据层零截断：展开卡片 / 打开大窗 / 手机 messageBody 按需读回完整转录数组。 */
    transcriptRef?: string;
    /** 外置或延迟转录的条目总数（不读正文即可判定存在过程流）。 */
    transcriptCount?: number;
    /** 子代理**存活信号**（omp：主进程采集器 tail 子代理转写文件的真实写入得出）。
     *  整对象随帧覆盖（每帧给最新快照）；判据与文案见 `@shared/subagentLiveness`。 */
    activity?: SubagentActivity;
  };
  /** 子代理实际模型与执行统计（claude Task/Agent、kimi KAP、codex）。 */
  subagent?: {
    model?: string;
    /** 引擎侧同级唯一子代理名（dsh `subagent/catalog` v3 的 `name`，如 `agent-1` /
     *  `reviewer/checker`；旧引擎缺省）。**展示用身份，不是寻址键** —— 子会话流、
     *  取消与结算仍用引擎侧 id。 */
    name?: string;
    /** 模型来源：engine = 引擎自报（权威，claude 的 resolvedModel / codex spawn item 的 model）；
     *  inherited = 引擎未报，按引擎语义（子代理继承主模型）推断；
     *  configured = 引擎未报，但该子代理**绑定了角色**且本应用为该角色配过模型 → 按角色配置推断
     *  （codex 的 agents.<role> 角色模型；比「继承主模型」更准，但仍非实测）。
     *  三者都必须与权威值区分渲染，不得伪装成实测值。 */
    modelSource?: 'engine' | 'inherited' | 'configured';
    modelsUsed?: string[];
    /** 本应用为该角色配置的模型（仅在本应用确实钉过模型时带）：与 model 同屏即为
     *  「我配的 → 实际跑的」对账，配了却被改写时由 drift 标记。 */
    configured?: string;
    /** 配置值被引擎/网关改写（实际模型 ≠ 配置模型）：卡面以警示样式呈现并提示双方取值。 */
    drift?: boolean;
    agentType?: string;
    /** 引擎侧子代理 id（用于**单独取消**；不是展示字段，卡面严禁渲染）。
     *  一次派发可能包含多个子代理（批量 task），故为数组；只列**仍在运行**的。
     *  只有提供取消通道的适配器才写（omp 写 job/subagent id），其余引擎缺省
     *  → 大窗不显示停止按钮（能力由数据在场判定，不按引擎名硬编码）。 */
    ids?: string[];
    /** 该卡聚合的全部子代理引擎 id（含已终态成员；按成员创建顺序）。完整历史按
     *  `transcriptIds[0]` 寻址；与 `ids`（仅运行中、供取消）分离。 */
    transcriptIds?: string[];
    /** 主成员（`transcriptIds[0]`）的转写文件绝对路径。**内部字段**：只供主进程
     *  直接读文件兜底，投影层（`toRemoteMessageBody`）必须剥除，绝不进 RPC。 */
    sessionFile?: string;
    stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
    /** 拆卡重试代次（仅「一次派发 N>1 个子代理 → 每成员一张卡」的拆卡路径写）。
     *  同一张成员卡被引擎内部重试/同名再派发复用时自增；`@shared/messageFold`
     *  据此重置上一轮 run 的 transcript / text / 进度与用量字段，避免新旧过程串台。
     *  普通路径（一张卡聚合多个成员）**不写**：同卡多成员共享 transcript，
     *  逐成员 epoch 会把兄弟成员的过程反复清空。 */
    runEpoch?: number;
    /** 原卡多波次续跑代次（Wave >= 2 下发；清旧波次结论、保留前序转录）。 */
    wave?: number;
    /** 结果正文来源：output = `<output>` 全文；preview = `<preview full-output>` 预览
     *  （全文在成员转录里）；merge = `<merge-summary>`；job = 作业快照 resultText。
     *  卡面对 preview 显示中性「预览」标注，避免把截断预览当全文。 */
    resultSource?: 'output' | 'preview' | 'merge';
  };
  /** 子代理免审批标记（仅 omp headless 子代理强制 yolo 时置位）——
   *  其他引擎的子代理走同一审批通道，不置此标，TaskCard 不显该标。 */
  autoApproved?: boolean;
  /** 后台子代理标记（跨引擎通用）：子代理跨回合在引擎侧后台运行，
   *  主回合 turn.ended 兜底不得提前收敛为完成 —— 真实终态由引擎后续事件
   *  驱动（omp 逐 agent 回执、claude task_notification、kimi KAP
   *  subagent.completed、codex 子线程 turn/completed）。 */
  background?: boolean;
  /** 跟踪能力（跨引擎通用）：本应用**会不会**收到该子代理的终态事件。
   *  缺省 = 'live'（凡打 background 的生产者都保证有后续终态事件，见上）；
   *  'detached' = 引擎协议面没有逐任务终态事件（如 headless 引擎的
   *  invoke_subagent），本应用只能确认「已派发」—— 卡面据此渲染中性微标，
   *  绝不让它看起来「会等到结果」。与 receipt 正交：receipt 说这段文字是什么，
   *  本字段说这个任务能不能被跟踪。 */
  bgTracking?: 'live' | 'detached';
  /** 兜底收尾标记（跨引擎通用，**不是引擎事实**）：回合正常收尾或重启恢复时，本应用
   *  仍未收到工具终态；卡面据此停止实时运行表达并说明「可能仍在引擎侧继续」，不伪造结局。
   *  由 @shared/messageFold 与加载期 historyRecovery 写入；任何后续引擎帧到达即擦除。 */
  bgFallbackSettled?: boolean;
  /** 派发回执标记（跨引擎通用）：卡上 text 是后台派发的回执而非执行结果
   *  （后台 Agent/task 调用立即返回的 ack），UI 以「派发回执」标签正名。
   *  仅打此标不打 background 的情形 = 引擎无后续终态事件，「派发即完成」
   *  即该卡终态（opencode / omp 单发 task）。 */
  receipt?: boolean;
  /** 后台任务**等待卡**标记（当前 KAP）：该卡是引擎「等后台任务」工具调用
   *  （description 形如 `Waiting up to 300s for task <id>`），承载的是等待进度行，
   *  不是子代理执行 —— 它因带 progress 行而套用子代理 TaskCard 外观（两端
   *  isTaskTool 的 `|| progress` 支路），UI 据此把卡头图标从子代理星环换成沙漏，
   *  避免与真正的子代理卡混淆。等待的后台任务本身可能是 shell 命令也可能是
   *  子代理，此标只描述「这张卡在等」，不描述被等者是谁。 */
  bgWait?: boolean;
  /** 子代理**任务书**（引擎线网上的真实派发入参，非卡上回执/结果文案）：
   *  Claude Task/Agent 的 input.prompt、omp 单发 task 与 fanout 各槽位的 task、
   *  opencode / Kimi ACP 的 input.prompt、KAP 的 agent_call display.prompt。
   *  任务卡展开时「任务 / Task」标签下展示的就是这段派发任务书本身。
   *  经 `@shared/subagentTranscript` 的 `captureTaskPrompt` 统一捕获 ——
   *  非字面字符串（结构化对象）或空串一律不产出该字段。 */
  taskPrompt?: string;
  /** 引擎**未下发**任务书时的显式中性占位（只在收卡时仍为空才置位，与 taskPrompt 互斥）：
   *  卡面渲染「引擎未下发任务书」，避免空白被误读成界面丢了内容。 */
  taskPromptMissing?: boolean;
  /** 任务书**在来源处**就已被截断的如实标记（例如 codex 只下发 preview 的兜底路径）。
   *  **本产品的数据层不再截断**（`captureTaskPrompt` 恒全文 —— 2026-09-23 用户要求
   *  整体去截断），故该标记置位的唯一来源是「引擎给的本来就是残片」，不是我们切的。
   *  消费端据此提示「已截断」，绝不靠正文里的省略号反推。 */
  taskPromptTruncated?: boolean;
  /** 代码评审结论（claude `ReportFindings`）：结构化条目供专属评审卡渲染；
   *  引擎原文仍保留在 `text`（tool_result 全文）作为兜底。 */
  findings?: ReviewFindings;
  /** 技能提案（claude `ProposeSkills`）：结构化条目供专属审核卡渲染；
   *  `skillMd` 全文保留、**不截断**（契约 225），保存链路据此产出 canonical SKILL.md。
   *  引擎原文仍保留在 `text`（CLI 自产 tool_result 的固定文本）。 */
  skillProposals?: SkillProposalsView;
  /** 动态工作流聚合视图（Claude Code / DSH / Antigravity）。 */
  workflow?: WorkflowRunView;
  /** Claude Code Monitor 工具的监控任务视图（命令/WS 长驻观察）。 */
  monitor?: MonitorTaskView;
  /** 工具输出图片（generate_image / inspect_image）：data URI 或文件路径。 */
  images?: string[];
}

/** 动态工作流的一个子代理成员状态。 */
export type WorkflowAgentState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/** 动态工作流的一个子代理成员（Claude `workflow_agent` / DSH run / AGY task log 的统一视图）。 */
export interface WorkflowAgentView {
  id: string;
  label: string;
  phaseIndex?: number;
  phaseTitle?: string;
  state: WorkflowAgentState;
  model?: string;
  attempt?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  promptPreview?: string;
  resultPreview?: string;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
  /** 子代理类型（CLI `workflow_agent` 快照下发）。 */
  agentType?: string;
  /** 隔离方式：'worktree'（独立检出）/ 'remote'（远端）。其它值归一为 undefined。 */
  isolation?: 'worktree' | 'remote';
  /** 该成员启动时刻（epoch ms，CLI `workflow_agent` 快照下发）。 */
  startedAt?: number;
  /** 最近一次进度更新时刻（epoch ms，CLI `workflow_agent` 快照下发）。 */
  lastProgressAt?: number;
  /** 是否命中缓存（未真正执行，CLI `workflow_agent` 快照下发）。 */
  cached?: boolean;
  /** 失败原因（CLI `workflow_agent` 快照下发）。 */
  error?: string;
  /** 是否被阻塞等待（CLI `workflow_agent` 快照下发）。 */
  blocked?: boolean;
}

/** WorkflowCard 的一个阶段分组。 */
export interface WorkflowPhaseView {
  title: string;
  agents: WorkflowAgentView[];
}

/** 动态工作流的后台运行聚合视图（toolKind='workflow' 卡）。 */
export interface WorkflowRunView {
  /** 后台任务 id（task_started 后才有）。 */
  taskId?: string;
  name: string;
  description?: string;
  status: ToolCallStatus;
  phases: WorkflowPhaseView[];
  agentsTotal: number;
  agentsDone: number;
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
  summary?: string;
  error?: string;
  /** 子代理逐字转录目录（引擎在 Workflow 工具 `async_launched` 回执里下发，绝对路径）。
   *  **仅供主进程读取用**（`agent-<agentId>.jsonl` 寻址）；投影层（`toRemoteWorkflowView`）
   *  必须**剥除**该字段（同 `engineSessionId` / `contextSeed` 的「内部路径永不进 RPC」口径）。 */
  transcriptDir?: string;
}

/** 子代理转录读取结果（主进程 `workflowTranscript` 产出，经 IPC/RPC 下发）。
 *  数据层不截断（契约 225）；`entries` 已按尾部窗口收缩（显示层口径，非内容刀口）。
 *  task 卡复用同一形状：直接读文件为主、引擎 `get_subagent_messages` 为一次性兜底。 */
export interface WorkflowAgentTranscript {
  entries: SubagentTranscriptEntry[];
  /** 派发任务书原文（首条 user 文本）。 */
  taskPrompt?: string;
  /** 转录文件不存在（引擎已清理 / 老 run 无此目录）。 */
  missing?: boolean;
  /** 无可读转录目录（回执未带 transcriptDir / agentId 非法）。 */
  unavailable?: boolean;
  /** 超字节/条目上限，只回了尾部窗口。 */
  tooLarge?: boolean;
  /** 下一次增量读取的**绝对文件偏移**（直接读文件通道；缺省 = 不可增量/已到末尾）。 */
  nextByte?: number;
  /** 累计解析条目数（下一次增量读取的 seqBase；不是当前返回数组长度）。 */
  nextSeq?: number;
  /** 文件被重写（压缩等）导致 `fromByte > size`：调用方必须清空本地累计后重读。 */
  reset?: boolean;
  /** 本次结果的来源：file = 主进程直接读转写文件（可增量轮询）；
   *  rpc-fallback = 文件不可读时的一次性引擎兜底（不应被反复轮询）；
   *  live-only = 该引擎无独立完整历史通道，卡内实时流即权威源（不报降级、首探即停表）。 */
  source?: 'file' | 'rpc-fallback' | 'live-only';
}

/**
 * 文件选区引用 —— 「添加到对话」卡片背后真正的 payload。
 * 卡片上只显示 `{EXT} 文件名#L起-止`；发送时把快照文本+出处
 * 序列化成结构化块注入 prompt。
 */
export interface CodeSelection {
  id: string;
  /** 绝对路径 —— 模型可用工具继续读该文件拿上下文。 */
  path: string;
  fileName: string;
  /** 扩展名（小写无点）→ 卡片徽标 + 代码块语言标识。 */
  ext: string;
  /** 1-based，含首尾。 */
  startLine: number;
  endLine: number;
  /** 点击「添加到对话」那一刻的文本快照：AI/用户随后改动文件
   *  都不影响这条引用（否则卡片行号会与发送内容错位）。 */
  text: string;
}

/** 终端选区引用 —— 与 CodeSelection 同级的「添加到对话」载荷。
 *  终端内容没有文件/行号，只携带 tab 来源（cwd）与文本快照。 */
export interface TerminalSelection {
  id: string;
  /** 终端 tab id（追溯来源）。 */
  termId: string;
  /** 终端 cwd —— 卡片/提示里展示来源。 */
  cwd: string;
  /** 终端标签（cwd 基名），复用选区卡片的文件名位。 */
  fileName: string;
  /** 选中文本快照（终端输出）。 */
  text: string;
}

/** 内置浏览器批注引用：从批注卡「发送到对话」进入输入框，发送后渲染为魔法贴。 */
export interface AnnotationSelection {
  id: string;
  kind: 'annotation';
  instruction: string;
  selector?: string;
  componentPath?: string;
  componentSource?: string;
  url: string;
  box?: { x: number; y: number; width: number; height: number };
  /** 页面标题（用于详情卡与发给 AI 的上下文）。 */
  title?: string;
  /** 站点归属（local / env / external）。 */
  ownership?: WebUrlOwnership;
  /** 所属 iframe 选择器链（外→内）。 */
  framePath?: string[];
  /** 开放 Shadow DOM 宿主选择器链（外→内）。 */
  shadowPath?: string[];
  /** 所属微前端子应用信息。 */
  microApp?: { name: string; url: string };
  /** 元素可见文本摘要。 */
  elementText?: string;
  /** 关键计算样式摘要。 */
  styleSummary?: string;
  /** 采集时视口与 DPR。 */
  viewport?: { width: number; height: number; dpr: number };
  /** 采集时页面滚动偏移。 */
  scroll?: { x: number; y: number };
  /** 用户勾选附带的 console 错误。 */
  consoleErrors?: string[];
  /** 用户勾选附带的目标元素 outerHTML 片段。 */
  html?: string;
  /** 元素 HTML 片段是否已截断。 */
  htmlTruncated?: boolean;
  /** 是否为自由矩形框选。 */
  region?: boolean;
  /** 采集期间页面发生过热更新。 */
  frameStale?: boolean;
  /** 发送前 live DOM 探活未命中（已降级，附原坐标与截图）。 */
  stale?: boolean;
  /** 外部窗口批注所属窗口标题（无 CDP 降级形态）。 */
  windowTitle?: string;
  /** 外部窗口整窗截图像素尺寸（用于相对坐标换算）。 */
  screenshotSize?: { width: number; height: number };
  /** 元素裁剪图附件路径（有截图时随消息附件发送）。 */
  attachmentPath?: string;
  /** 多图附件：单条含粘贴图或操作录制交付的逐步裁图（随消息一起发送）。 */
  attachmentPaths?: string[];
  /**
   * 操作录制引用：携带步骤全量结构化载荷。
   *
   * **必须有**：录制消息体（`<browser-recording>` 块）只能由步骤序列重新生成——
   * 若只留 instruction/url（AnnotationSelection 的既有字段），发送时步骤全丢，
   * 录制的语义就没了（`serializeAnnotationSelection` 只够表达单条批注）。
   * 类型来自 webBrowser（该模块零依赖，不会形成循环）。
   */
  recording?: WebRecordingStep[];
  /** 录制交付证据（计数/数据来源/后续副作用/信号/骨架）。**必须随选区存**：证据只在主进程
   *  手上有，而 tochat 要等用户真正发送才序列化 —— 不存就永远缺，与 send 路径信息量不一致。 */
  evidence?: WebRecordingEvidence;
}

/** 赛马环节产物引用：方案/反驳/审计/初审等快照进入输入框，发送后渲染为魔法贴。
 *  artifactKind 词汇表仅桌面本地使用；RPC 侧另有 RemoteRaceArtifactKind
 * （'preJudgeDetail' 对应此处 'preJudge'）—— 两侧独立演化，跨侧使用必须显式映射。 */
export interface RaceArtifactSelection {
  id: string;
  kind: 'race_artifact';
  raceId: string;
  artifactKind: 'finalPlan' | 'planA' | 'planB' | 'planC' | 'rebuttalA' | 'rebuttalB' | 'rebuttalC' | 'preJudge' | 'audit' | 'contextSeed';
  title: string;
  roleLabel?: string;
  text: string;
}

/** 输入框/历史气泡里可挂载的选区引用：文件选区、终端选区、浏览器批注或赛马产物。 */
export type ChatSelection = CodeSelection | TerminalSelection | AnnotationSelection | RaceArtifactSelection;

/** 排队待发送的消息（渲染层 outbox）：回合结束后自动补发；
 *  经 userData/outbox.json 持久化，应用重启不丢失。 */
export interface QueuedMessage {
  id: string;
  text: string;
  /** 可选展示文案（与送往引擎的 `text` 解耦，供排队跨对话委派保留行内 `⟦SL:id⟧` 可点胶囊）。 */
  displayText?: string;
  attachments?: string[];
  /** 随消息排队的选区引用（发送时与正文一起序列化）。 */
  selections?: ChatSelection[];
  /** 随消息排队的内置浏览器调试数据魔法贴（出队/引导后保留气泡折叠卡形态）。 */
  webDebugCard?: WebDebugCard;
  /** 本队列项挂载的单次跨引擎委派目标。 */
  xagentDispatch?: XAgentDispatchSpec;
  /** 随消息排队的跨对话引用/派发胶囊（出队时物化或回填）。 */
  sessionLinks?: SessionLinkDraftItem[];
  /** 若本消息为跨对话委派给本会话的执行轮次，挂载来源元信息。 */
  sessionLink?: SessionLinkPromptMeta;
  /** 仅主进程 Outbox 队列暂存：派发时拍下的源对话上下文快照，出队投递模型后不进消息库。 */
  dispatchContext?: string;
  /** 已成功注入引擎、等待真正消费确认（codex steer.confirmed → user.echo）。
   *  期间不参与自动派发、按钮禁用，避免同一消息被二次发送。 */
  steering?: boolean;
  /** steer IPC 是否已被引擎受理（`sessionSteer` 回执成功）。
   *  `false` = 仍在途/尚未受理：此时引擎侧还没有可撤回的实体，UI 只显示
   *  spinner、不显示撤回入口；受理成功置 `true`。缺省（旧 outbox/旧事件）按
   *  「已受理」处理，与既有 `steering` 语义兼容。 */
  steerAcked?: boolean;
  /** 来源标记：'cron' = 定时任务在会话忙碌时插入（队列项显示 ⏰ 角标）；
   *  'auto' = 程序代发的自动续跑等被安全门转入排队；缺省 = 用户手打。 */
  source?: 'cron' | 'auto';
  /** source='cron' 时的无人值守合规语义：true/缺省 = 定时触发（出队走 'cron'，禁跨号自动轮换）；
   *  false = 手动「立即运行」（出队走 'auto'，允许自动切号）。 */
  unattendedAuto?: boolean;
    /** 该队列项按 Goal 提交（而不是普通对话回合）。 */
    goal?: boolean;
  /** source='cron' 时的任务名（角标 chip / tooltip 展示）。 */
  cronTaskName?: string;
  /** 队列项自带的模型覆盖（同引擎定时任务在会话忙碌时延迟到出队再切模，避免污染运行中回合或前方排队消息）。 */
  modelId?: string;
  /** 队列项自带的思考深度覆盖（定时任务在会话忙碌时保留快照物化后的 effort）。 */
  effort?: string;
  /** Causal command identifier correlating enqueue -> turn dispatch -> settlement. */
  commandId?: string;
  /** Enqueue timestamp (ms) maintained by main-process OutboxStore. */
  createdAt?: number;
}

/** AI diff 行批注（变更面板 / DiffView 内添加，可一键发回 agent）。
 *  按 sessionId 分组存于渲染层 chatStore 并 localStorage 持久化。 */
export interface DiffComment {
  id: string;
  /** 所属变更文件的路径（与 SessionChangeEntry.path 同口径）。 */
  path: string;
  /** 批注锚定的新文件行号（1-based；0 = 文件级批注）。 */
  line: number;
  /** 批注正文。 */
  body: string;
  createdAt: number;
  /** 已作为 prompt 发给 agent 的时刻；缺省 = 未发送。 */
  sentAt?: number;
}

/** 内置浏览器调试数据外发在对话区的「魔法贴」元数据。
 *  完整 raw 报告仍在 msg.text（发给 agent 的上下文），UI 用本卡摘要展示，
 *  原文折叠在卡内；不影响引擎/持久化语义。 */
export interface WebDebugCard {
  kind: 'console' | 'network' | 'storage' | 'mixed';
  /** 用户附加提示词（为空 = 直接发调试报告）。 */
  prompt?: string;
  /** 来源页面 URL。 */
  url: string;
  /** 发送条数。 */
  n: number;
  /** 卡内摘要行（最多 3 条，由发送方生成）。 */
  summary?: string[];
}

/** 通用终态大结构外置引用。新增字段使用本结构时，主快照只携带不可变引用，正文按需回取。
 *  既有 `content.progress.transcriptRef` 继续保持字符串形态，不做存储迁移。 */
export interface SidecarBlobRef {
  readonly kind: 'sidecar-blob';
  readonly ref: string;
  readonly bytes: number;
  readonly count?: number;
}

export function isSidecarBlobRef(value: unknown): value is SidecarBlobRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Partial<SidecarBlobRef>;
  return ref.kind === 'sidecar-blob' && typeof ref.ref === 'string' && ref.ref.length > 0 &&
    typeof ref.bytes === 'number' && Number.isSafeInteger(ref.bytes) && ref.bytes >= 0;
}

/** 已纳入既有消息 schema 的顶层字段；新增字段不在此表时才会进入有界未知载荷巡检。 */
export const UNIFIED_MESSAGE_KNOWN_FIELDS: ReadonlySet<string> = new Set([
  'id', 'kind', 'turnId', 'createdAt', 'text', 'attachments', 'selections', 'steer', 'sentAsGoal',
  'xagentDispatch', 'sessionLinks', 'sessionLink', 'webDebugCard', 'raceResult', 'streaming', 'messageId', 'planDoc', 'planImplemented',
  'planExitRequestId', 'continuedAfterStop', 'durationMs', 'toolCallId', 'title', 'toolKind', 'toolName',
  'status', 'content', 'locations', 'reopenedAt', 'entries', 'sessionLevel', 'requestId', 'body',
  'planReview', 'background', 'blocking', 'persistence', 'options', 'origin', 'browserAction',
  'computerAction', 'answeredOptionId', 'answeredNote', 'resolvedAt', 'question', 'placeholder',
  'prefill', 'defaultSelected', 'multiSelect', 'answeredOptionIds', 'canBack', 'planReviewIntent',
  'allowFreeText', 'detail', 'retry', 'notice', 'message', 'stopReason', 'backgroundPending', 'backgroundKind',
  'userStopped', 'usage', 'apiDurationMs', 'outputDurationMs', 'subagentDurationMs', 'engine',
  'modelId', 'resolvedModel', 'effort', 'usageRepaired', 'usageCumulative', 'usageInputRepaired',
]);

/** One rendered item in the conversation stream. */
export type UnifiedMessage =
  | {
      kind: 'user';
      id: string;
      turnId: number;
      text: string;
      attachments?: string[];
      /** 随这条提问发送的选区引用（气泡里显示为卡片；
       *  发送时已序列化进 prompt，此处仅供 UI 回显）。 */
      selections?: ChatSelection[];
      createdAt: number;
      steer?: boolean;
      /** 该条提问是作为 Goal 发送的（气泡下方标注 Sent as goal）。 */
      sentAsGoal?: boolean;
      /** 该条提问请求的单次跨引擎委派（仅元数据，调度信封不进消息正文）。 */
      xagentDispatch?: XAgentDispatchSpec;
      /** 随这条提问附带的跨对话引用胶囊（发送时已物化进上下文，此处仅供 UI 回显）。 */
      sessionLinks?: SessionLinkDraftItem[];
      /** 若本消息来自跨对话直接委派，记录源会话信息与回传标志。 */
      sessionLink?: SessionLinkPromptMeta;
      /** 内置浏览器调试数据魔法贴（raw 报告在 text；UI 摘要展示）。 */
      webDebugCard?: WebDebugCard;
      /** 赛马结果汇报：UI 渲染为可折叠卡片（最终方案 + 执行结果），
       *  text 字段含完整汇报文本（发给引擎作 AI 上下文，使后续提问能基于赛马结果回答）。 */
      raceResult?: {
        raceId: string;
        prompt: string;
        finalPlan: string;
        version: number;
        delivered: boolean;
        /** 审计未通过但用户人工放行交付（UI 显示「人工放行」而非普通已交付）。 */
        overridden?: boolean;
        /** 未交付后显式追加修复轮数继续执行中。 */
        reopened?: boolean;
        auditPassed: boolean;
        repairRound: number;
      };
    }
  | {
      kind: 'text';
      id: string;
      turnId: number;
      text: string;
      streaming: boolean;
      createdAt: number;
      /** 引擎侧 assistant 消息 id（omp message_start/update 的帧顶层 id）。
       *  自动重试会换新 id：折叠层据此切段，避免失败尝试的半截正文与重试正文
       *  粘在同一段气泡里。缺省 = 引擎不提供（按同段续写处理）。 */
      messageId?: string;
      planDoc?: boolean;
      /** planDoc 卡的「按此计划实施」已点过 — 一次性按钮，点击后永久隐藏（随消息持久化）。 */
      planImplemented?: boolean;
      /** plan_exit question 的 requestId（opencode 实验计划模式）——「按此计划实施」
       *  按钮据此答 Yes 触发 opencode 原生 plan→build 切换。 */
      planExitRequestId?: string;
      /** 该正文对应的 assistant 消息已按原生 stop 正常结束，随后引擎在同回合因待办提醒续跑。 */
      continuedAfterStop?: 'todo_reminder';
    }
  | {
      kind: 'thinking';
      id: string;
      turnId: number;
      text: string;
      streaming: boolean;
      createdAt: number;
      durationMs?: number;
      /** 同 text.messageId：引擎侧消息 id，变化即切段。 */
      messageId?: string;
    }
  | {
      kind: 'tool_call';
      id: string;
      turnId: number;
      toolCallId: string;
      title: string;
      toolKind: string; // read | edit | search | execute | fetch | think | skill_proposal | other (ACP tool kinds)
      /** 引擎原始工具名（read/grep/glob/bash…），用于 Explored 明细行动词。 */
      toolName?: string;
      status: ToolCallStatus;
      content?: ToolCallContent;
      locations?: string[];
      /** 工具执行耗时（首个 upsert → 终态 status；由渲染层定格）。
       *  并发工具按各卡分别计时，会话聚合相加（与 Claude Code 展示口径一致）。 */
      durationMs?: number;
      /** 跨波次原卡重开 / 拆卡重试回进行中时的本波次起算时刻（供纯折叠与持久化重放后准确计算单波次 durationMs，终态清除）。 */
      reopenedAt?: number;
      createdAt: number;
    }
  | {
      kind: 'plan';
      id: string;
      turnId: number;
      entries: PlanEntry[];
      createdAt: number;
      /** 会话级待办卡（sessionLevel plan.update 落地，turnId=0）：不属于任何
       *  对话回合，不进消息流渲染，只作输入框上方 PlanWidget 的数据源。 */
      sessionLevel?: boolean;
    }
  | {
      kind: 'permission';
      id: string;
      turnId: number;
      requestId: string;
      title: string;
      /** 富确认正文（plan_review 计划全文 / goal_start objective / 长命令），
       *  卡内滚动展示；缺省 = 纯标题卡。 */
      body?: string;
      toolCallId?: string;
      planReview?: boolean;
      /** 后台非阻塞请求：不把会话切为 awaiting，回合结束后仍保持未答。
       *  仅作为策略输入落库；权限审批当前恒为前台。 */
      background?: boolean;
      /** 是否阻塞前台回合（缺省 true，由共享 interactionPolicy 判定）。 */
      blocking?: boolean;
      /** 存活维度：turn = 回合末诚实取消；session = 跨回合等待作答。 */
      persistence?: 'turn' | 'session';
      options: PermissionOptionView[];
      /** 请求来源（'browser' = 工具服务层出口钩子审批，缺省 = 引擎原生）。 */
      origin?: 'engine' | 'browser' | 'computer';
      /** origin='browser' 时的动作回放/外发知悉信息。 */
      browserAction?: BrowserActionPreview;
      /** origin='computer' 时的动作回放/外发知悉信息。 */
      computerAction?: ComputerActionPreview;
      /** Filled once answered — UI locks the card. */
      answeredOptionId?: string;
      /** 用户在审批/提问卡输入框里的自定义回答/批注原文。 */
      answeredNote?: string;
      /** 审批作答时刻（会话用量里的独立审批等待计时用）。 */
      resolvedAt?: number;
      createdAt: number;
    }
  | {
      kind: 'ask_user';
      id: string;
      turnId: number;
      requestId: string;
      question: string;
      /** 问题补充正文（KAP question 的 header/body）。 */
      body?: string;
      /** 扩展 UI `input` 的占位提示（Pi）；缺省 = 客户端默认文案。 */
      placeholder?: string;
      /** 扩展 UI `editor` 的预填正文（Pi）；缺省 = 空。 */
      prefill?: string;
      /** 预选选项 id 集（OpenCode Form `default`）。 */
      defaultSelected?: string[];
      options: PermissionOptionView[];
      answeredOptionId?: string;
      /** 多选题（模型经 multiSelect/multiple/multi_select 声明）：
       *  卡片出复选框，确认后按数组作答；answeredOptionIds 为选项 id 集，
       *  answeredOptionId 同时落首项（仅作未答哨兵）。 */
      multiSelect?: boolean;
      answeredOptionIds?: string[];
      /** 多问流程中可回上一题（卡片头部出「上一题」按钮，点击回 __back__）。 */
      canBack?: boolean;
      /** 引擎声明的计划评审意图（dsh `intent.kind === 'plan-review'`）——纯呈现位：
       *  两端据此挂批注 UI / 升格大抽屉；**不**参与 planDoc 正文卡合成（见 permission.request
       *  同名字段的说明）。旧消息缺省 = 非计划评审。 */
      planReviewIntent?: boolean;
      /** 请求级自由文本能力位；false 明确禁自由文本，缺省兼容回落引擎级能力。 */
      allowFreeText?: boolean;
      /** 后台非阻塞提问：不抢占本回合正文顺序，允许跨 turn.ended 存活至作答或中止。 */
      background?: boolean;
      /** 是否阻塞前台回合（缺省 true）；与 background 同轴，任一后台语义即 false。 */
      blocking?: boolean;
      /** 存活维度（二维模型）：turn = 回合末诚实取消；session = 跨回合等待作答。
       *  缺省映射：background=true / blocking=false → session，否则 turn。 */
      persistence?: 'turn' | 'session';
      /** 用户在提问卡输入框里的自定义回答原文（Other: …），仅增不改。 */
      answeredNote?: string;
      /** 提问作答时刻（会话用量里的独立提问等待计时用）。 */
      resolvedAt?: number;
      createdAt: number;
    }
  | {
      kind: 'error';
      id: string;
      turnId: number;
      message: string;
      createdAt: number;
      /** 分层诊断信息（来源/错误码/HTTP 状态/脱敏原文摘录）。旧消息与无诊断信息的
       *  错误缺省 —— 卡面据此决定是否渲染徽标、meta 行与「查看原文」入口。
       *  形状单一真源在 `@shared/errorDetail`。 */
      detail?: ErrorDetail;
      /** 回合级自动重试状态（由 turn.retry.* 事件回填；旧消息缺省）。 */
      retry?: {
        attempt?: number;
        maxAttempts?: number;
        /** 下次尝试的墙钟时刻（waiting 阶段倒计时用）。 */
        nextAt?: number;
        exhausted?: boolean;
        recovered?: boolean;
        cancelled?: boolean;
        reason?: 'rate-limit' | 'transient';
        canRetryNow?: boolean;
      };
    }
  | {
      kind: 'system';
      id: string;
      turnId: number;
      text: string;
      createdAt: number;
      /** 结构化系统提示（可选）：`text` 是**合成时那一刻**的定型文案，用于旧端/旧
       *  记录的兼容回退；`notice` 承载机器可读的语义，让每个客户端按**自己的 locale**
       *  渲染同一件事（桌面/手机语言相互独立，落盘定型文案会让手机看到桌面语言）。
       *  渲染方：有 notice 用 notice，没有才用 text。当前唯一形态：
       *  bgDone = 后台任务完成公告（names 为引擎给的任务名，最多 3 个）；
       *  sessionLink = 跨对话互调/派发/回传审计卡。 */
      notice?: { type: 'bgDone'; names: string[]; count: number } | SessionLinkSystemNotice;
      /** 切换引擎等系统分割线的明细说明（点击或悬停 ⓘ 弹出查看）。 */
      detail?: string;
    }
  | {
      kind: 'turn_end';
      id: string;
      turnId: number;
      stopReason: string;
      /** 回合收尾时引擎侧是否仍有未完结的后台工作（后台任务存活/待接续）。
       *  与 `backgroundKind` 一起持久化，供双端折叠层精确识别「整条自动接续
       *  任务链是否真正完成」——缺省（旧消息）= 引擎未上报，按无挂起处理。 */
      backgroundPending?: boolean;
      /** background 回合细分：'task' / 'goal-idle' = 引擎不会再自起下一轮；
       *  'compact' = 压缩回合；缺省 = goal 活跃续跑。 */
      backgroundKind?: 'compact' | 'goal-idle' | 'task';
      /** 主进程权威用户停止盖章（与 EngineEvent.userStopped 同义）。stopReason
       *  在注入回合可能退化为 end_turn/background，折叠层必须认这个字段。 */
      userStopped?: boolean;
      usage?: UsageInfo;
      durationMs?: number;
      /** 纯 API/模型耗时（墙钟 − 工具执行 − 审批等待）；旧口径，保留给会话耗时类指标。 */
      apiDurationMs?: number;
      /** LLM 实际输出流的耗时（首 token → 末 token，多段求和；不含首 token
       *  等待 / 工具执行 / 审批等待）。t/s 优先用此值；0 = 本回合存在不可测
       *  输出区间，双端不得回退墙钟冒算；旧消息缺省才退回 apiDurationMs / durationMs。 */
      outputDurationMs?: number;
      /** 本回合**派生模型流**（异步子代理等）的实测生成/墙钟时长合计（ms；
       *  只服务 LLM 耗时展示，可能含 TTFT 与工具区间，严禁充当纯输出速率分母）。
       *  面板 LLM 行（genMs）= llmMs + 本字段；存在派生 token 但没有同集合的
       *  纯输出区间时 outputDurationMs=0，分子分母一起退出速率样本。
       *  缺省 = 本回合无派生流时长（无子代理 / 引擎无真值来源，只向少计容错）。 */
      subagentDurationMs?: number;
      /** 回合结束时刻的引擎/模型快照 —— 回答信息 tooltip 用；旧消息文件
       *  无此字段，UI 回退显示会话当前值。 */
      engine?: EngineId;
      modelId?: string;
      /** 引擎解析出的后端实际模型全名（claude 用 init.model：代理场景下是
       *  minimax/kimi 等上游名，官方则是具体型号）。聚合按模型名时优先用它
       *  —— 否则 claude 的 'sonnet' 别名会一直落成别名而非真实模型。 */
      resolvedModel?: string;
      /** 思考深度（回合发送时的生效档）快照 —— 回答信息 tooltip 用；旧消息
       *  无此字段，UI 回退重算会话当前生效档。 */
      effort?: string;
      /** 本行 `usage` 已被**累计口径修复**改写（见
       *  `main/engine/claude/cumulativeUsageRepair`）—— 只对「曾以进程累计快照
       *  落盘」的 claude 行打标。修复后行值是**逐回合增量**，与其它增量行无法
       *  从数值上区分，故必须显式标记：否则修复会被反复重放（把增量当累计再差
       *  一次），且加载期重跑无法自证幂等。 */
      usageRepaired?: true;
      /** 修复前的**原始累计快照**（仅 `usageRepaired` 行有）：台账行（检查点/回退）
       *  记的是同一条累计流的中途快照，差分基线要的就是这个值。见
       *  `claude/cumulativeUsageRepair` 的 `diffLedgerRows`。 */
      usageCumulative?: UsageInfo;
      /** 本行 `usage.inputTokens` 已被**上行口径归一修复**改写（见
       *  `main/engine/usageInputNormalization`）—— 只对「当年按引擎原始值透传
       *  （input 不含缓存）」的 omp 旧行、以及「读侧累计修复写出 total 陈旧」的
       *  claude 行打标。修复后行值与其它已归一的行无法从数值上区分，标记是幂等的
       *  唯一自证；与 `usageRepaired` 相互独立（改的是不同维度，可同行并存）。 */
      usageInputRepaired?: true;
      createdAt: number;
    };

export interface PlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: string;
}

export interface PermissionOptionView {
  optionId: string;
  name: string;
  kind: string; // allow_* | reject_*
  description?: string;
}

/** 提问卡「回上一题」的保留 optionId（跨 IPC/适配器的魔数单点定义）：
 *  多问流程最终提交前可回切修改答案；适配器收到后重出前一题的卡。 */
export const ASK_BACK_OPTION_ID = '__back__';

/** Engine-native goal snapshot (codex thread/goal; kimi ACP has no goal surface). */
export interface GoalInfo {
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
  tokensUsed: number;
  timeUsedSeconds: number;
  tokenBudget?: number;
  /** 已消耗的续跑轮次 / 轮次上限。**dsh 与 claude 提供**（dsh 的 goal 是引擎侧
   *  自动续跑，轮次即「自起了几轮」；claude 来自 2.1.296 `active_goal.iterations`）。
   *  codex/kimi/agy 无此概念 → 缺省。
   *  与 tokensUsed 的取舍：dsh 不给 token 计量却给轮次，故 dsh 的进度条语义
   *  走轮次而非 token（见 GoalBar 的计数 tip）。 */
  roundsStarted?: number;
  maxGoalRounds?: number;
  /** 最近一次 goal 评估**未通过**的原因（引擎原文）。**仅 claude 提供**
   *  （2.1.296 `active_goal.last_reason`：Stop hook 每次评估后推送，未达成时带原因）。
   *  只在 status='active' 时有意义；达成/清除后缺省。UI 按需揭示（GoalBar/Pill
   *  的第二行），不得据此推断 blocked —— 它表达「还在推进，上次没过」，不是终态。 */
  lastReason?: string;
  /** goal 的**绝对创建时刻**（ms epoch）。**仅 dsh 提供**。
   *  用途：dsh 不给 `timeUsedSeconds`（恒 0），渲染层只能自走表；而走表基线放在
   *  组件内会在重挂载（手机重进会话 / 桌面切回 / 重载）时归零 → 耗时"重新从 0 计"。
   *  有绝对锚点即可算 `now - createdAtMs`，跨重载稳定。 */
  createdAtMs?: number;
  /** 最近一次 goal **mutation** 时刻（ms epoch：create/edit/pause/resume/complete/block）。
   *  **仅 dsh 提供**。与 createdAtMs 配合做**暂停感知**计时：暂停期不产生 mutation，
   *  故 `updatedAtMs − createdAtMs` 天然排除暂停时长（活跃时再加 `now − updatedAtMs`）。
   *  只用 createdAt 会把暂停期间也算进去（暂停 1 小时 → 计时虚增 1 小时）。
   *  口径与算法见 `@shared/goalDuration`。 */
  updatedAtMs?: number;
}

export type GoalControlAction = 'pause' | 'resume' | 'clear';

/** 唯一 IPC 传输联合：按产出归属已拆分为 EngineStreamEvent / HostSessionEvent / ProductFeatureEvent。 */
export type EngineEvent = EngineStreamEvent | HostSessionEvent | ProductFeatureEvent;

export interface SlashCommandInfo {
  name: string;
  description?: string;
  hint?: string;
  /** 该命令是否声明接受附件（dsh 描述符 `input.attachments === true`）。
   *  **缺省/false = 不接受**（引擎侧会把带附件的调用结算成错误结果）——
   *  派发前据此拒绝带附件的调用并如实报错，而不是白读一遍图再被引擎拒。
   *  并非所有引擎都会填：缺省只代表「本端没读到该声明」，不代表引擎没有该能力。 */
  attachments?: boolean;
}

/** Envelope pushed main → renderer. */
export interface EngineEventEnvelope {
  sessionId: string;
  event: EngineEvent;
  ts: number;
  /** 逻辑投递车道：会话主事件、系统广播、或工具审批旁路，避免跨生产者序列号互相踩踏。 */
  lane?: import('../envelopeSequence').EngineEventLane;
  /** 主进程事件生产者世代号（重连 / clearAll 时递增），与 `seq` 配对用于乱序与回放去重。 */
  producerEpoch?: number;
  /** 同一 `(producerEpoch, sessionId, lane)` 下严格递增序列号（1 起步）。
   *  渲染层合批连续流式 delta 时表示该合并片段覆盖的末尾序号，起始序号见 `seqStart`。 */
  seq?: number;
  /** 仅渲染层合批连续流式 delta 时写入：覆盖的起始序号（与 `seq` 构成闭区间 `[seqStart, seq]`）。
   *  未合批或无序号的信封一律省略该键。 */
  seqStart?: number;
  /** 宿主经统一纯归约器 `foldSessionRuntime` 算出的运行态增量补丁（wire 上以 `null` 表达显式清零）。 */
  runtimePatch?: import('../sessionRuntimeFold').RuntimeFoldWirePatch;
  /** 主进程权威折叠（messageStore）对本事件产出的消息变更 ops —— 渲染层
   *  据此增量更新消息视图（不再自行折叠/落盘）。缺省 = 消息列表无变化。 */
  ops?: import('../messageOps').MessageOp[];
  /** turn.ended 专属：主进程消息库的对账摘要（count:lastId:totalChars）。
   *  渲染层应用 ops 后比对，不一致即重新水合自愈。 */
  digest?: string;
  /** 主进程消息折叠异常降级标记：省略 half-baked ops 并通知端侧触发重新水合 / 失效刷新，
   *  避免单次异常演变为桌面与手机端持久分叉。 */
  resync?: true;
}

/** 引擎兼容性审计事件分类：降级对用户静默，对维护者全记账。
 *  unknown-event = 引擎发来不认识的事件/通知（可能是新增能力）；
 *  rejected-method = 我方调用被引擎拒绝（Method not found 等，可能被砍）；
 *  parse-error = 协议流里解析失败的报文（格式漂移信号）；
 *  protocol-mismatch = 响应形状与预期协议不符（典型：v2 对未注册路径回
 *    **SPA HTML + 200**，若当「空数据」吞掉就会把「协议错配」伪装成
 *    「引擎没数据」——红线 #1 禁静默吞错）；
 *  deprecated-event = 收到**已废弃**事件（典型：opencode v2 的 `session.idle`
 *    仅存 schema 定义、全仓无发布点）。收到即说明引擎协议回退或版本不符。 */
export type CompatAuditKind =
  | 'unknown-event'
  | 'rejected-method'
  | 'parse-error'
  | 'protocol-mismatch'
  | 'deprecated-event'
  /** 子代理实际模型 ≠ 本应用配置的模型（配置值被引擎/网关改写）。
   *  只对**本应用钉过模型的角色**判（引擎内置代理的固定槽位属引擎语义，不算漂移）。 */
  | 'model-drift'
  /** **已发生但不属于任何回合的用量被丢弃**（典型：opencode v2 后台子代理在父回合
   *  收尾后才产出用量帧）。正常路径由适配器携带 + `SessionManager` 冲进兜底台账
   *  （见 `EngineAdapter.takeBackgroundUsage`）；本项只在**没接上那条路**时记录
   *  （适配器带着未冲账的残量被 dispose），让「少了一截」在诊断面板上可见。 */
  | 'usage-dropped'
  /** **引导（steer）未被引擎确认**：引擎接受了注入，但确认超时窗口内没有回执，
   *  本应用按「已送达」回显（否则队列项会永久卡在「引导中」）—— 模型可能并未看到
   *  这条输入。只记在兼容性诊断里，用户侧观感不变；用它区分「真确认」与「超时兜底」。 */
  | 'steer-unconfirmed'
  /** **模型把工具调用写成了文本**（omp ` ```cmd ` 伪转录）：不是协议解析失败，
   *  而是模型行为异常 / 未真实执行。独立成类，避免诊断面板把它误读成 parse-error。 */
  | 'transcript-anomaly';

/** 同一指纹（kind + detail）的聚合条目 — 原始报文样本落磘 JSONL，
 *  内存只留计数，防高频未知事件刷爆。 */
export interface CompatAuditEntry {
  kind: CompatAuditKind;
  /** 指纹明细：事件名 / 方法名 / 解析场景。 */
  detail: string;
  count: number;
  firstTs: number;
  lastTs: number;
}

/** compat:audit-get 返回体，也是 compat:audit 推送体。 */
export interface CompatAuditSnapshot {
  engines: PartialEngineMap<CompatAuditEntry[]>;
  /** JSONL 审计日志绝对路径（UI「打开日志位置」用）。 */
  logFile: string;
}

export interface CronTask {
  id: string;
  name: string;
  /** Standard 5-field cron: `min hour day-of-month month day-of-week`.
   *  Legacy single-schedule field — new tasks use `crons` (crons[0] mirror). */
  cron: string;
  /**
   * 该任务的全部触发点（每个都是 5 段 cron，任一时间点命中即触发一次；
   * 创建/编辑时经可视化面板产出）。空时回落单个 `cron`（旧任务兼容）。
   */
  crons?: string[];
  prompt: string;
  engine: EngineId;
  /** Working directory ('' = headless chat session in a scratch dir). */
  cwd: string;
  /** 会话默认模型（'' = 跟随引擎默认模型）；可覆盖每引擎默认。 */
  modelId?: string;
  /** 会话思考深度（跟随该任务选定的引擎+模型思考档位；undefined = 跟随引擎当前档）。 */
  effort?: string;
  /** 绑定命名工作区（多根目录）；与 cwd 互斥，创建时按工作区首根解析。 */
  workspaceId?: string;
  /** 触发时随 prompt 附带的附件（绝对路径，含图片等；保存时已复制到
   *   userData/cron-attachments/<taskId>/ 下的持久副本）。 */
  attachments?: string[];
  /**
   * 绑定到的对话会话（会话内定时任务）。设置后触发时在「该对话」里继续
   * prompt，沿用该会话的引擎/模型/思考/工作目录（而非任务自身字段），
   * 上下文延续；无该字段 = 独立任务，每次新建无头会话。
   */
  sessionId?: string;
  /** 多绑对话（批量任务）；与旧 sessionId 单绑字段并存，读取时合并去重。 */
  sessionIds?: string[];
  /** 多目标依次执行；缺省 = 并行。 */
  serial?: boolean;
  /** 派发前把每个目标切到该引擎（lazy fork + 绑定自动迁移）；缺省 = 跟随各对话。 */
  switchEngine?: EngineId;
  /** dsh agent preset（standard/minimal/ptc/cordis…）。
   *  仅在选定 dsh 引擎时生效（独立任务 engine==='dsh' 或换引擎 switchEngine==='dsh'）；
   *  缺省 = 跟随 settings.engineDefaults.dsh.agentPreset 或 dsh 侧默认兜底。 */
  agentPreset?: string;
  /** 自动换引擎时的上下文交接策略（用户配置时选定，运行时不决策）：
   *  auto（缺省）= 全量装得下则全量，装不下走「正文全留」（keep-prose，保住正文与
   *  子代理结论，只裁早期工具输出的原文）并留账披露；
   *  full-or-fail = 全量装不下即判本次 item 失败（完整性优先）。
   *  **历史值 `{recent:N}`**（2026-09-27 删除）：旧任务文件里可能仍有，归一化时视为
   *  auto（不报错、不留痕在类型上），由 `CronService.load()` 记日志。 */
  handover?: 'auto' | 'full-or-fail';
  /** 串行时出错即停；缺省 = 跳过继续。 */
  stopOnError?: boolean;
  /**
   * 一次性任务：到该时刻（毫秒时间戳）触发一次后按 onceAfter 处理，与
   * crons 互斥 —— 设置后 cron/crons 存空串/空数组。已到期且 enabled 的
   * 任务在 tick 时立即补触发（应用关闭错过时刻的兜底）；绑定会话忙碌时
   * 插入其排队队列（入队即消耗，回合结束自动出队发送）；手动「立即运行」不消耗计划。
   */
  onceAt?: number;
  /**
   * 触发后的去向：disable=自动停用保留记录（默认）；delete=自动删除。
   * 一次性与「纯手动」（无 crons 无 onceAt）两种任务共用该字段 —— 手动任务
   * 由「立即运行」跑完一轮后按此处理（表单「执行后」对 kind !== 'repeat' 可见）。
   */
  onceAfter?: 'disable' | 'delete';
  enabled: boolean;
  /**
   * 绑定会话归档时自动暂停调度（不删除任务）。还原会话时仅恢复带此标记的
   * 任务；用户原本就关闭的任务保持关闭。
   */
  pausedByArchive?: boolean;
  createdAt: number;
  lastRunAt?: number;
  lastResult?: 'ok' | 'error';
  /** Session created by the most recent run — lets the user inspect output. */
  lastSessionId?: string;
}

export type CronRunItemStatus = 'pending' | 'dispatching' | 'running' | 'done' | 'error' | 'skipped' | 'canceled';

export interface CronRunItem {
  /** 当前目标会话（lazy fork 后更新为新 id）。 */
  sessionId: string;
  /** fork 前的原 id。 */
  originSessionId?: string;
  status: CronRunItemStatus;
  /** 失败/跳过原因（摘要，不堆栈）。 */
  error?: string;
  /** 本次自动交接的实际口径（仅发生过换引擎的 item 写；运行台账披露用）。
   *  - `truncated` = 轮内尾部硬截断（保底轮次仍超预算），droppedTurns 不反映它；
   *  - 文本档写 `estTokens`（真实种子字符数按 1 token/字符 估算）；
   *  - **原生档**（`native: true`，codec 写引擎原生会话文件）**不写 `estTokens`**：
   *    其种子字符数含 base64 图片（一张 4MB 截图 ≈ 5.6M 字符），换算成 token 会夸大
   *    数个数量级，改以 `toolCalls`/`images`/`imagesSkipped` 如实披露。
   *  cron 无人值守，台账是唯一披露面，故与分割线同口径落账。 */
  handover?: {
    mode: EngineSwitchHandoverMode;
    turns: number;
    droppedTurns: number;
    estTokens?: number;
    window?: number;
    truncated?: boolean;
    native?: boolean;
    toolCalls?: number;
    images?: number;
    imagesSkipped?: number;
    /** keep-prose 档的真实取舍（2026-09-27 补）：保留完整输出的工具调用条数 /
     *  只剩标题行的条数 / 其中子代理与任务卡结论条数（豁免切点、永远保留）。
     *  **为什么必须有**：该档 `droppedTurns` 正常为 0，没有这三个数，无人值守场景
     *  裁掉上千条工具输出在台账上完全不可见 —— 那正是本仓库定义的「静默的有损交接」。
     *  非 keep-prose 档或缺省（兜底账路径）时缺席。 */
    keptToolOutputs?: number;
    droppedToolOutputs?: number;
    keptSubagentOutputs?: number;
  };
  startedAt?: number;
  endedAt?: number;
}

export interface CronRun {
  id: string;
  taskId: string;
  firedAt: number;
  trigger: 'schedule' | 'manual';
  /** partial = 有成功有失败；error = 全部失败。 */
  status: 'running' | 'done' | 'partial' | 'error' | 'canceled';
  /** 应用退出中断自愈标记（启动时 zombie 收敛打出）——总控台「中断恢复卡」入口凭它识别。 */
  interrupted?: boolean;
  items: CronRunItem[];
  endedAt?: number;
}

/** rail 表态动作：move=跟随迁移 / copy=复制一份 / keep=保持原样。 */
export type CronRailDecision = 'move' | 'copy' | 'keep';

/**
 * 「定时任务去向」rail：fork / 切引擎产生新会话时挂在子会话上的一次性状态。
 * taskIds 是创建那一刻的成员快照（之后新增的任务永不进入候选）；行内容对
 * 这批 id 实时读取（改名/停用/删除跟随）。用户表态（decision 落定）后
 * rail 永久消失，不再因源会话变化重新点亮。
 */
export interface CronRailState {
  /** 源会话（fork / 切引擎时的父会话）。 */
  from: string;
  /** 创建 rail 时源会话绑定任务的 id 快照（成员资格冻结）。 */
  taskIds: string[];
  /** 已表态；undefined = 未表态（rail 展示中）。 */
  decision?: CronRailDecision;
  /** 表态落定时间（ms）。 */
  at?: number;
}

