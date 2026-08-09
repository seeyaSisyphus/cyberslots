/**
 * Shared domain model — the engine-agnostic language spoken between
 * main process (engine adapters), preload bridge, and renderer UI.
 *
 * Everything the UI renders is a `UnifiedEvent` stream materialized
 * into `UnifiedMessage`s per session. Engine adapters (kimi/ACP,
 * codex/app-server) translate their native protocols into this model
 * and nothing engine-specific leaks past this file.
 */

import type { RaceAdoptStrategy, RacePreJudgeMode } from './race';

// ---------------------------------------------------------------- engines

export type EngineId = 'kimi' | 'codex' | 'opencode' | 'omp' | 'antigravity' | 'claude';

/** 引擎展示名 — renderer 徽标与主进程系统公告共用（单一真源，勿在别处再定义）。 */
export const ENGINE_LABELS: Record<EngineId, string> = {
  codex: 'Codex',
  kimi: 'Kimi Code',
  opencode: 'opencode',
  omp: 'Oh My Pi',
  antigravity: 'Antigravity',
  claude: 'Claude Code',
};

/** browser/computer 工具（每会话 MCP 注入）的引擎支持矩阵 —— 与主进程
 *  SessionManager.buildAdapter 的 logDegraded 分支保持同步：kimi 仅 ACP 通道
 *  有注入面（KAP 无，通道在会话启动时定终身）；opencode/antigravity 无注入面。
 *  注意：此矩阵只管 cyberslots 自家工具的挂载——引擎自身配置文件
 * （mcp.json / ~/.codex / opencode.json）里的 MCP 由引擎自己加载，不受影响。 */
export type McpToolSupport = 'supported' | 'kimi-acp-only' | 'unsupported';
export const MCP_TOOL_SUPPORT: Record<EngineId, McpToolSupport> = {
  codex: 'supported',
  kimi: 'kimi-acp-only',
  opencode: 'unsupported',
  omp: 'supported',
  antigravity: 'unsupported',
  claude: 'supported',
};

/** Session permission mode — 纯审批轴；plan 已拆为独立开关 SessionMeta.planMode（两轴正交，修复进/出 plan 丢权限档）。 */
export type PermissionMode = 'default' | 'auto' | 'yolo';

export type SessionStatus =
  | 'starting' // engine process/session being created
  | 'idle' // ready, no active turn
  | 'running' // turn in flight
  | 'awaiting' // blocked on permission / ask-user answer
  | 'error'
  | 'closed';

export interface ModelInfo {
  /** Alias used to select the model (config.toml alias / catalog id). */
  id: string;
  name: string;
  provider: string;
  engine: EngineId;
  maxContextSize?: number;
  /** Thinking/reasoning levels this model supports (empty = none). */
  thinkingLevels?: string[];
}

/** 会话级能力快照 — 由主进程在 adapter 构建后按可选方法存在性计算
 *（单一真源 = EngineAdapter 接口），经 session.meta patch 推给 UI 做
 * 控件显隐。同一引擎不同通道能力可不同（kimi KAP 有 goal/steer，
 * ACP 没有），所以挂在会话而非引擎 id 上。 */
export interface SessionCapabilities {
  goal: boolean;
  steer: boolean;
  fork: boolean;
  compact: boolean;
  /** 引擎原生 swarm 模式开关（kimi KAP swarm_mode）；无则 UI 退回
   *  提示词引导（swarmBoost 前缀）。旧快照缺此字段 = 不支持。 */
  swarm?: boolean;
}

export interface SessionMeta {
  /** App-level id (stable across engine restarts). */
  id: string;
  engine: EngineId;
  /** Engine-native id: ACP sessionId / codex threadId. */
  engineSessionId?: string;
  title: string;
  /** Working directory ('' = pure-chat mode, no workspace bound). */
  cwd: string;
  chatMode: 'chat' | 'work';
  modelId: string;
  /** 会话级思考深度（用户显式选择/本程序新会话默认；undefined = 跟随
   *  引擎配置/目录默认解析链）。与 renderer `efforts` 内存态同源，持久化
   *  到 sessions.json，重启后据此回填 —— codex 引擎会话档不跨进程保留。 */
  effort?: string;
  permissionMode: PermissionMode;
  /** 计划模式独立开关 — 与 permissionMode 正交（进/出 plan 不再改权限档）。 */
  planMode: boolean;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  /** Set when this session was forked off another one. */
  parentId?: string;
  /** Sidechat 临时分支标记：不入侧栏，只活在主对话右侧 SideChatPanel；
   *  关 tab 即删（阅后即焚）。持久化到 sessions.json，重启后仍不入侧栏。 */
  sidechat?: boolean;
  /** 赛马角色会话标记：所属 RaceGroup id。侧栏隐藏，仅从宿主对话的
   *  赛马菜单进入赛马视图查看（赛马寄生于发起它的对话）。 */
  raceId?: string;
  /** Sidebar grouping: id of the WorkspaceInfo this session belongs to. */
  workspaceId?: string;
  /** Marks sessions that finished a turn while not being viewed. */
  unread?: boolean;
  /** 归档：不在侧栏展示，从「已归档」入口查看/还原；与删除（discard）不同，数据全保留。 */
  archived?: boolean;
  /**
   * Fallback-fork context: serialized parent history injected before the
   * first prompt when the engine has no native session/fork. Cleared after use.
   */
  contextSeed?: string;
  /**
   * Sidechat 分支起始时从父会话继承的历史条数。上下文仍完整保留
   * （native engineSessionId 或 contextSeed），此计数仅供 SideChatPanel
   * 隐藏这段继承历史——分支面板只显示分支内新产生的问答，不重复渲染主对话。
   */
  forkSeedCount?: number;
  /**
   * 引擎切换分支（forkToEngine 产物）：数据上仍是新会话（干净的分支模型，
   * 父会话原生上下文完整保留可无损回切），但视觉上接管父会话 —— 侧栏沿
   * parentId 链折叠，同一条对话永远只显示链上最新叶子。
   */
  chained?: boolean;
  /**
   * Claude 原生分叉待就：新会话首个 prompt 时以 --resume <此 id> --fork-session
   * 从父会话分叉出独立副本（引擎侧真分支，无需重放历史）。
   * 分叉实例化（首个 result 回新 session_id）后由主进程清空。
   */
  forkPendingFromId?: string;
  /** 能力快照（启动过一次后才有）；缺省时 UI 按引擎 id 兼容兑底。 */
  capabilities?: SessionCapabilities;
  /** kimi 会话实际走的通道：kap（kimi web REST+WS，全能力）/
   *  acp（stdio，窄面兜底）。会话粒度一选定终身 — 两侧引擎代际
   *  不同（v1/v2），跨通道 resume 不保证成功。 */
  kimiChannel?: 'kap' | 'acp';
}

// ---------------------------------------------------------- message model

export type ToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'canceled' | 'proposed';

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
  /** omp 子代理（task）进度流：最新进度行 + 尾部输出（卡内滚动）。 */
  progress?: { line: string; tail?: string[] };
  /** 子代理免审批标记（仅 omp headless 子代理强制 yolo 时置位）——
   *  其他引擎的子代理走同一审批通道，不置此标，TaskCard 不显该标。 */
  autoApproved?: boolean;
  /** 工具输出图片（generate_image / inspect_image）：data URI 或文件路径。 */
  images?: string[];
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

/** 输入框/历史气泡里可挂载的选区引用：文件选区或终端选区。 */
export type ChatSelection = CodeSelection | TerminalSelection;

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
        auditPassed: boolean;
        repairRound: number;
      };
    }
  | { kind: 'text'; id: string; turnId: number; text: string; streaming: boolean; createdAt: number; planDoc?: boolean }
  | { kind: 'thinking'; id: string; turnId: number; text: string; streaming: boolean; createdAt: number; durationMs?: number }
  | {
      kind: 'tool_call';
      id: string;
      turnId: number;
      toolCallId: string;
      title: string;
      toolKind: string; // read | edit | search | execute | fetch | think | other (ACP tool kinds)
      /** 引擎原始工具名（read/grep/glob/bash…），用于 Explored 明细行动词。 */
      toolName?: string;
      status: ToolCallStatus;
      content?: ToolCallContent;
      locations?: string[];
      createdAt: number;
    }
  | { kind: 'plan'; id: string; turnId: number; entries: PlanEntry[]; createdAt: number }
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
      options: PermissionOptionView[];
      /** 请求来源（'browser' = 工具服务层出口钩子审批，缺省 = 引擎原生）。 */
      origin?: 'engine' | 'browser' | 'computer';
      /** origin='browser' 时的动作回放/外发知悉信息。 */
      browserAction?: BrowserActionPreview;
      /** origin='computer' 时的动作回放/外发知悉信息。 */
      computerAction?: ComputerActionPreview;
      /** Filled once answered — UI locks the card. */
      answeredOptionId?: string;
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
      options: PermissionOptionView[];
      answeredOptionId?: string;
      /** 多选题（模型经 multiSelect/multiple/multi_select 声明）：
       *  卡片出复选框，确认后按数组作答；answeredOptionIds 为选项 id 集，
       *  answeredOptionId 同时落首项（仅作未答哨兵）。 */
      multiSelect?: boolean;
      answeredOptionIds?: string[];
      /** 多问流程中可回上一题（卡片头部出「上一题」按钮，点击回 __back__）。 */
      canBack?: boolean;
      /** 用户在提问卡输入框里的自定义回答原文（Other: …），仅增不改。 */
      answeredNote?: string;
      createdAt: number;
    }
  | { kind: 'error'; id: string; turnId: number; message: string; createdAt: number }
  | { kind: 'system'; id: string; turnId: number; text: string; createdAt: number }
  | {
      kind: 'turn_end';
      id: string;
      turnId: number;
      stopReason: string;
      usage?: UsageInfo;
      durationMs?: number;
      /** 纯 API/模型耗时（墙钟 − 工具执行 − 审批等待），t/s 的分母；缺省退回 durationMs。 */
      apiDurationMs?: number;
      /** 回合结束时刻的引擎/模型快照 —— 回答信息 tooltip 用；旧消息文件
       *  无此字段，UI 回退显示会话当前值。 */
      engine?: EngineId;
      modelId?: string;
      /** 思考深度（回合发送时的生效档）快照 —— 回答信息 tooltip 用；旧消息
       *  无此字段，UI 回退重算会话当前生效档。 */
      effort?: string;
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
  kind: string; // allow_once | allow_always | reject_once | reject_always
}

/** 提问卡「回上一题」的保留 optionId（跨 IPC/适配器的魔数单点定义）：
 *  多问流程最终提交前可回切修改答案；适配器收到后重出前一题的卡。 */
export const ASK_BACK_OPTION_ID = '__back__';

// -------------------------------------------------- browser / computer use

/** 工具服务层动作分级（以服务层 schema 元数据声明，不做 toolName 字符串匹配）：
 *  read = 只读（screenshot / listTabs）——按当前 PermissionMode 放行；
 *  navigate = 导航单列（改变页面状态且有钓鱼风险）——域名白名单内按
 *  PermissionMode 放行，白名单外强制审批；
 *  write = 写动作（click / type / scroll / eval）——必须走审批。 */
export type BrowserToolTier = 'read' | 'navigate' | 'write';

/** 浏览器工具审批卡片上的动作回放/知悉信息（origin='browser' 时随
 *  permission.request 下发）。 */
export interface BrowserActionPreview {
  tool: string;
  tier: BrowserToolTier;
  /** 人类可读动作摘要（选择器/坐标/目标 URL 等；输入文本只给长度，绝不带内容）。 */
  summary: string;
  selector?: string;
  x?: number;
  y?: number;
  /** type 目标为 password/支付类字段时置 true —— 审批卡片高亮警示。 */
  sensitive?: boolean;
  /** 审批时刻抓取的当前页截图（压缩 jpeg data URL）—— 卡片动作回放用。 */
  previewImage?: string;
  /** 截图/结果外发知悉：将捕获什么、发往哪个模型端点。 */
  outbound?: { captures: string; endpoint: string };
}

/** 受管浏览器动作历史记录（摘要-only：动作类型、目标选择器/坐标、耗时、
 *  成功否；绝不携带输入文本/截图/DOM payload）。 */
export interface BrowserActionRecord {
  /** 触发动作的会话（全局单例服务跨会话共享，面板按此过滤）。 */
  sessionId?: string;
  id: string;
  tool: string;
  tier: BrowserToolTier;
  /** 人类可读动作摘要（输入文本只给长度，绝不带内容）。 */
  summary: string;
  at: number;
  durationMs?: number;
  ok: boolean;
  error?: string;
}

export type BrowserServiceStatus = 'off' | 'starting' | 'running' | 'error';

/** 渲染层「浏览器」面板状态快照（browserGetState 返回 / browserEvent 全量推送）。 */
export interface BrowserPanelState {
  /** 最近活动的页面所属会话（pageTitle/pageUrl/screenshot 均来自该会话的标签页；
   *  面板 actions 按会话过滤，页面信息可能来自其他会话 —— 渲染层据此打标签）。 */
  focusSessionId?: string;
  status: BrowserServiceStatus;
  pageTitle?: string;
  pageUrl?: string;
  /** 最近一张截图（压缩 jpeg data URL）；无 = 尚未截图。 */
  screenshot?: string;
  actions: BrowserActionRecord[];
  error?: string;
}

// -------------------------------------------------- computer use

/** Computer use 工具分级：read = 截图/桌面控件树（只读，按 PermissionMode 放行）；
 *  write = 键鼠注入/启动应用/快捷键等改变系统状态的动作 —— 必须走审批；
 *  锁屏状态下 write 一律拒绝（SendInput 在 Winlogon 安全桌面下静默丢失）。 */
export type ComputerToolTier = 'read' | 'write';

/** Computer use 审批卡片动作回放/知悉信息（origin='computer' 时随
 *  permission.request 下发）。 */
export interface ComputerActionPreview {
  tool: string;
  tier: ComputerToolTier;
  /** 人类可读动作摘要（坐标/元素名/目标应用；输入文本只给长度，绝不带内容）。 */
  summary: string;
  x?: number;
  y?: number;
  /** 目标元素所在窗口/应用名（审批知悉用）。 */
  targetApp?: string;
  /** 审批时刻抓取的屏幕截图（压缩 jpeg data URL）—— 卡片动作回放用。 */
  previewImage?: string;
  /** 截图外发知悉：将捕获什么、发往哪个模型端点。 */
  outbound?: { captures: string; endpoint: string };
}

/** 受管桌面动作历史记录（摘要-only，同 browser 侧规范）。 */
export interface ComputerActionRecord {
  /** 触发动作的会话（全局单例服务跨会话共享，面板按此过滤）。 */
  sessionId?: string;
  id: string;
  tool: string;
  tier: ComputerToolTier;
  summary: string;
  at: number;
  durationMs?: number;
  ok: boolean;
  error?: string;
}

export type ComputerServiceStatus = 'off' | 'starting' | 'running' | 'error';

/** 渲染层「电脑」面板状态快照（computerGetState 返回 / computerEvent 全量推送）。 */
export interface ComputerPanelState {
  /** 当前占用电脑控制的会话（write 独占：首个写动作获取，空闲超时/会话关闭释放）；无 = 空闲。 */
  ownerSessionId?: string;
  /** 占用空闲释放时间戳（ms）；无 = 不过期。 */
  ownerExpiresAt?: number;
  status: ComputerServiceStatus;
  /** 当前 Windows 会话是否锁屏（锁屏下 write 工具直接拒绝）。 */
  locked: boolean;
  /** 最近一张屏幕截图（压缩 jpeg data URL）；无 = 尚未截图。 */
  screenshot?: string;
  actions: ComputerActionRecord[];
  error?: string;
  /** 主窗防干扰守卫快照（index.ts 接线 FocusGuard 后恒在）：active = 穿透中；
   *  suspendedUntil = 手动 suspend 截止（期间 active=false）。 */
  focusGuard?: { active: boolean; suspendedUntil?: number };
}

/** 敏感目录权限控制表规则。pattern 支持绝对路径前缀与 `*`/`**` glob
 *  （正斜杠、Windows 盘符大小写不敏感）；匹配语义见 shared/fsGuard.ts。 */
export interface FsGuardRule {
  id: string;
  pattern: string;
  /** 管控动作：edit = 编辑/覆写；delete = 删除。 */
  ops: Array<'edit' | 'delete'>;
  /** deny = 直接拒绝；approve = 强制人工审批（无视自动审批模式）。 */
  effect: 'deny' | 'approve';
}

export interface UsageInfo {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /** Tokens served from provider prompt cache (subset of inputTokens). */
  cachedInputTokens?: number;
  /** 本回合内实际发生的 API 调用次数（工具循环逐次计数）。缺省 = 引擎
   *  无逐调用信号（omp / 老数据），统计侧按 1 回合兜底。 */
  apiCalls?: number;
  contextUsed?: number;
  contextMax?: number;
  /** 字符数估算值（kimi ACP 不推 usage 时的兜底），UI 带 ~ 标注。 */
  approx?: boolean;
}

// ---------------------------------------------------------- usage stats

/** 用量统计查询（渲染层 → 主进程；时间为毫秒时间戳）。 */
export interface UsageStatsQuery {
  startTs: number;
  endTs: number;
  /** 省略 = 全部引擎。 */
  engine?: EngineId;
}

/** 单个时间桶的用量聚合（跨度 ≤24h 按小时桶，否则按本地日历天）。 */
export interface UsageBucket {
  /** 桶起始时刻（ms）。 */
  ts: number;
  requests: number;
  /** 上行 token 总量（含缓存命中部分，语义同 UsageInfo.inputTokens）。 */
  inputTokens: number;
  outputTokens: number;
  /** 命中 provider 缓存的上行子集。 */
  cachedTokens: number;
}

export interface UsageStatsResult {
  bucketMs: number;
  buckets: UsageBucket[];
  totals: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
  };
}

// -------------------------------------------------------- provider quota

export type QuotaProviderId = 'kimi' | 'minimax' | 'deepseek';

/** Token Plan 单个时间窗（kimi / minimax coding plan）。 */
export interface QuotaTierInfo {
  name: 'five_hour' | 'weekly';
  /** 已用百分比 0–100。 */
  utilization: number;
  /** 窗口重置时刻（ms）；缺省 = 接口未给。 */
  resetsAt?: number;
}

/** 单个供应商的余量/余额查询结果。只返回本地引擎配置里探测到
 *  apiKey 的供应商；key 本身只在主进程使用，从不跨进 renderer。 */
export interface ProviderQuotaInfo {
  provider: QuotaProviderId;
  ok: boolean;
  error?: string;
  /** kimi/minimax token plan 时间窗。 */
  tiers?: QuotaTierInfo[];
  /** deepseek 账户余额（按币种）。 */
  balances?: Array<{ currency: string; amount: number }>;
  queriedAt: number;
}

/** Engine-native goal snapshot (codex thread/goal; kimi ACP has no goal surface). */
export interface GoalInfo {
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
  tokensUsed: number;
  timeUsedSeconds: number;
  tokenBudget?: number;
}

export type GoalControlAction = 'pause' | 'resume' | 'clear';

// ------------------------------------------------------------ event model
// Adapters emit these; the renderer store folds them into UnifiedMessages.

export type EngineEvent =
  | { type: 'session.status'; status: SessionStatus; detail?: string }
  | { type: 'session.meta'; patch: Partial<SessionMeta> }
  | { type: 'turn.started'; turnId: number }
  /** Echo of a user prompt injected outside the renderer (cron runs / steer).
   *  messageId 与主进程 changeTracker 的 undo 快照共用（steer 才有）。 */
  | { type: 'user.echo'; turnId: number; text: string; attachments?: string[]; messageId?: string }
  /** 引擎确认已真正消费一次 steer 注入（codex：pending input 被 drain 并产出
   *  匹配 client_user_message_id 的 userMessage item）。此前 steer 只是被 RPC
   *  接受、尚未发给 LLM —— 消费方（SessionManager）应借此延迟 user.echo，
   *  与官方客户端「先 pending、等 LLM 空闲点再发出」的观感对齐。 */
  | { type: 'steer.confirmed'; turnId: number; messageId: string }
  /** 主进程发起的会话内系统公告（无引擎事件源，如 MCP 注入面降级提示）——
   *  渲染层折叠为 kind:'system' 消息（turnId -1 无回合哨兵），与 announceSystem 同形。 */
  | { type: 'system.notice'; turnId: number; text: string }
  | { type: 'text.delta'; turnId: number; text: string }
  | { type: 'thinking.delta'; turnId: number; text: string; durationMs?: number }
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
  | { type: 'plan.update'; turnId: number; entries: PlanEntry[] }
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
      /** plan_review（退出计划模式评审）标记 — 渲染层据此把 body 落成
       *  planDoc 正文卡（审批卡作答后会被过滤，计划需另有留痕）。 */
      planReview?: boolean;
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
  | { type: 'permission.resolved'; requestId: string; optionId?: string | string[] }
  | { type: 'commands.update'; commands: SlashCommandInfo[] }
  | { type: 'models.update'; current: string; available: string[] }
  | { type: 'modes.update'; current: PermissionMode; available: PermissionMode[]; planMode: boolean }
  /** omp ACP 推送的 thinking 配置选项值域（精细档动态扩展）。 */
  | { type: 'thinking.update'; current: string; available: string[] }
  | { type: 'usage.update'; used: number; size: number; costUsd?: number }
  /** 引擎原生 swarm 模式状态（kimi KAP；开关回声与引擎自发退出同源）。 */
  | { type: 'swarm.update'; active: boolean }
  /** Engine-side goal state changed (null = cleared/none). */
  | { type: 'goal.update'; goal: GoalInfo | null }
  | {
      type: 'turn.ended';
      turnId: number;
      stopReason: string;
      usage?: UsageInfo;
      durationMs?: number;
      apiDurationMs?: number;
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
      /** 本回合的失败已坐实为额度耗尽（引擎在发 turn.ended 前完成核实，
       *  不再靠事后异步补报）——赛马编排器据此不盲目自动重试（重试必
       *  再撞同一账号），把复活交给切号后的补跑；普通会话的
       *  quotaExhausted error 分支不受影响。 */
      quotaExhausted?: boolean;
    }
  | { type: 'error'; turnId?: number; message: string; source: 'client' | 'engine' | 'provider'; quotaExhausted?: boolean;
      /** 坐实耗尽的账号邮箱与最长重置秒数（probe 坐实耗尽时随事件下发）——
       *  渲染层无需再为拿 resetTime/邮箱补一次真实 Google 查询。仅
       *  quotaExhausted=true 时可能出现；缺省即退回现状（无字段不解读）。 */
      quotaEmail?: string; quotaResetsInSeconds?: number };

export interface SlashCommandInfo {
  name: string;
  description?: string;
  hint?: string;
}

/** Envelope pushed main → renderer. */
export interface EngineEventEnvelope {
  sessionId: string;
  event: EngineEvent;
  ts: number;
}

// ------------------------------------------------------------ compat audit

/** 引擎兼容性审计事件分类：降级对用户静默，对维护者全记账。
 *  unknown-event = 引擎发来不认识的事件/通知（可能是新增能力）；
 *  rejected-method = 我方调用被引擎拒绝（Method not found 等，可能被砍）；
 *  parse-error = 协议流里解析失败的报文（格式漂移信号）。 */
export type CompatAuditKind = 'unknown-event' | 'rejected-method' | 'parse-error';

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
  engines: Partial<Record<EngineId, CompatAuditEntry[]>>;
  /** JSONL 审计日志绝对路径（UI「打开日志位置」用）。 */
  logFile: string;
}

// ----------------------------------------------------- extension registry

/** 统一扩展管理（skill / MCP）：应用内注册表为唯一事实源（SSOT），按会话
 *  创建时向各引擎投影注入；永不改写任何引擎 live 配置文件（codex.toml /
 *  opencode.json / ~/.claude.json 等保持只读政策）。 */

/** MCP server 传输方式判别联合 —— 杜绝「type=stdio 缺 command」到运行时才炸。 */
export type McpTransport =
  | { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { type: 'sse'; url: string; headers: Record<string, string> }
  | { type: 'streamableHttp'; url: string; headers: Record<string, string> };

/** MCP 条目可投影的引擎（opencode/antigravity 无注入面，不入集；kimi 仅 ACP
 *  通道有注入面）。启用一律为 per-engine 显式布尔 —— 新引擎接入时存量条目
 *  默认不挂载，不静默扩权。 */
export type McpEngineId = 'codex' | 'kimi' | 'omp' | 'claude';
export type McpEngineFlags = Partial<Record<McpEngineId, boolean>>;

/** MCP 服务器注册表条目（settings.mcpServers）。连接规范与启用态分离：
 *  transport 是连接参数，engines 是「对哪些引擎启用」，启停不丢配置。 */
export interface McpServerEntry {
  id: string;
  name: string;
  transport: McpTransport;
  engines: McpEngineFlags;
  /** 内置条目标记（browser/computer 工具服务层收编）：仅数据与 UI 层 ——
   *  只读展示、不参与注册表投影计算（投影仍由 BrowserService/ComputerService
   *  原链路产生），browserUse/computerUse flag 是其启停的唯一事实源。
   *  持久化里的 builtin 条目不信任（migrate 剔除；读取时按 flag 现合成）。 */
  builtin?: 'browser' | 'computer';
  /** 工具级黑名单（字段先行；Phase 3 与工具清单缓存一起生效）。 */
  disabledTools?: string[];
}

/** skill 投影目标：引擎目录 + generic 跨引擎便捷项（~/.agents/skills，
 *  codex/kimi/opencode 加载、claude 不加载）。omp 聚合引擎无本引擎目录、
 *  generic 通道经 omp 聚合推送待实测 —— 暂不开放（UI 置灰）。 */
export type SkillTargetId = 'codex' | 'kimi' | 'claude' | 'opencode' | 'generic';
export type SkillEngineFlags = Partial<Record<SkillTargetId, boolean>>;

export type SkillProjectionMethod = 'symlink' | 'copy';

/** 单次投影的持久化记录 —— 清理以清单为准逐一校验后删除，不做全盘扫描猜测。 */
export interface SkillProjectionRecord {
  target: SkillTargetId;
  path: string;
  method: SkillProjectionMethod;
  /** 投影时刻的 contentHash（copy 模式漂移检测基准）。 */
  hash: string;
}

/** 托管 skill 注册表条目（settings.skills）：实体在 userData/skills/<name>/，
 *  启用 = 投影（symlink 优先、copy 回退）到目标目录；禁用 = 移除自己的投影。 */
export interface ManagedSkillEntry {
  id: string;
  name: string;
  description: string;
  engines: SkillEngineFlags;
  /** 托管目录内容 SHA-256（更新与漂移检测基准）。 */
  contentHash: string;
  installedAt: number;
  projections: SkillProjectionRecord[];
}

// ------------------------------------------------------------- settings

/** 每引擎的协议路由开关：true = 调用 CLI 时前置本程序的协议转换
 *  server；false = CLI 直连其自己配置文件里的端点（本程序零干预）。 */
export interface EngineRoutingSettings {
  kimi: boolean;
  codex: boolean;
}

// 本程序只读取 CLI 自己的配置文件（~/.kimi-code、~/.codex），永不写入；
// key 绝不以明文跨进 renderer，只给 hasKey 标记。

export interface KimiConfigModel {
  alias: string;
  model: string;
  maxContextSize?: number;
  /** 思考深度面板值域（config.toml support_efforts 合成，对齐 kimi CLI
   *  buildThinkingOption：always_thinking 模型无 off 行；无档位声明或仅
   *  单值 = 无可选 → 缺省，控件隐藏）。 */
  efforts?: string[];
  /** 默认档（default_effort，overrides 优先）。 */
  defaultEffort?: string;
}

export interface KimiConfigProvider {
  id: string;
  /** kosong provider type：kimi / openai / openai_responses / anthropic … */
  type: string;
  baseUrl: string;
  hasKey: boolean;
  models: KimiConfigModel[];
}

export interface KimiConfigSnapshot {
  home: string;
  configPath: string;
  exists: boolean;
  /** CLI 版本（npm 包 package.json 快路径，兜底 `kimi --version` 探测）。 */
  version?: string;
  defaultModel?: string;
  providers: KimiConfigProvider[];
  error?: string;
  /** KAP 通道（kimi web server）可用性探测：启动/设置页展示用。 */
  kap?: KapDetection;
}

/** KAP 通道静态探测结果（不 spawn，纯文件/注册表扫描）。 */
export interface KapDetection {
  /** kimi CLI 入口可定位（npm 全局安装）。 */
  installed: boolean;
  /** CLI 版本（package.json）。 */
  version?: string;
  /** 实例注册表里有活的 kimi web server（pid 存活）。 */
  running: boolean;
}

export interface CodexConfigProvider {
  id: string;
  name?: string;
  baseUrl: string;
  /** codex wire_api：responses（chat 已从 codex 移除，旧配置可能仍有） */
  wireApi: string;
  envKey?: string;
  /** env_key 在当前环境能解析到值。 */
  hasKey: boolean;
}

export interface CodexConfigSnapshot {
  home: string;
  configPath: string;
  exists: boolean;
  /** CLI 版本（npm 包 package.json 快路径，兜底 `codex --version` 探测）。 */
  version?: string;
  model?: string;
  reasoningEffort?: string;
  /** 配置里的 model_provider（未设 = 内置 openai）。 */
  activeProvider?: string;
  authMode: 'chatgpt' | 'apikey' | 'none';
  providers: CodexConfigProvider[];
  /** model_catalog_json 里声明的模型目录（存在且可解析时）。 */
  catalogModels?: CodexCatalogModel[];
  error?: string;
}

/** codex model_catalog_json 的单个模型条目（只留 UI 需要的字段；
 *  slug 即 codex `model` 参数值）。 */
export interface CodexCatalogModel {
  slug: string;
  displayName?: string;
  contextWindow?: number;
  /** 输入模态：text / image … */
  inputModalities?: string[];
  /** 支持的思考深度档位（按 catalog 声明顺序）。 */
  efforts?: string[];
  defaultEffort?: string;
}

/** opencode `GET /config/providers` 归一化后的单个模型条目。
 *  slug = `providerID/modelID`（选择器/会话 modelId 的统一格式）；
 *  efforts 来自 reasoning variants 键名（如 none/high）。 */
export interface OpencodeModelEntry {
  slug: string;
  providerID: string;
  /** provider 展示名（选择器分组标题）。 */
  providerName: string;
  modelID: string;
  displayName?: string;
  contextWindow?: number;
  inputModalities?: string[];
  outputModalities?: string[];
  efforts?: string[];
  defaultEffort?: string;
  /** 能力标记（选择器详情面板）。 */
  toolCall?: boolean;
  reasoning?: boolean;
  attachment?: boolean;
  /** 单价 $/1M tokens（0/0 = 免费模型）。 */
  costInput?: number;
  costOutput?: number;
}

/** opencode catalog 拉取结果（opencodeCatalogGet IPC 返回体）。 */
export interface OpencodeCatalog {
  models: OpencodeModelEntry[];
  /** providerID → 默认 modelID（server 侧声明）。 */
  defaults: Record<string, string>;
  error?: string;
}

/** opencode CLI 只读快照（静态探测，不启动 server）。 */
export interface OpencodeConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  /** 全局 opencode.json（~/.config/opencode）存在性 — 仅展示，永不写入。 */
  configPath?: string;
  configExists?: boolean;
  error?: string;
}

/** omp (oh-my-pi) `omp models --json` 归一化后的单个模型条目。
 *  slug = `provider/modelID`（spawn --model 参数值）；ACP 面思考档只有
 *  off/auto（probe-omp-findings §3），精细档经 spawn --thinking 承载。 */
export interface OmpModelEntry {
  slug: string;
  provider: string;
  /** provider 展示名（选择器分组标题）。 */
  providerName?: string;
  modelID: string;
  displayName?: string;
  contextWindow?: number;
  /** 思考能力标记（reasoning 模型 → effort 选项给 off/auto）。 */
  reasoning?: boolean;
  /** 思考档位（目录 thinking[] 实报，如 minimal/low/medium/high 或 high/max）；
   *  带模型 spawn 后 ACP configOptions 会动态扩展出这些档。 */
  efforts?: string[];
  /** 订阅/套餐类 provider（coding plan）标记，选择器角标。 */
  subscription?: boolean;
  /** 单价 $/1M tokens（0/0 = 免费模型）。 */
  costInput?: number;
  costOutput?: number;
}

/** omp 模型目录拉取结果（ompCatalogGet IPC 返回体）。
 *  无凭据时 models 为空（引擎默认兑底）— probe-omp-findings §4。 */
export interface OmpCatalog {
  models: OmpModelEntry[];
  error?: string;
}

/** omp CLI 只读快照（静态探测，不进会话）。永不写入 ~/.omp。 */
export interface OmpConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  /** ~/.omp/agent 存在性（已初始化/登录过的痕迹）— 仅展示。 */
  configPath?: string;
  configExists?: boolean;
  error?: string;
}

export interface RouteSupport {
  ok: boolean;
  /** 不可路由时的人话原因（已 i18n 化的中文，renderer 直接展示）。 */
  reason?: string;
}

/** Antigravity CLI (`agy`) 只读快照（静态探测，不进会话）。永不写入。 */
export interface AntigravityConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  /** cockpit 账号池目录（~/.antigravity_cockpit/accounts）存在性 — 仅展示。 */
  configPath?: string;
  configExists?: boolean;
  error?: string;
}

/** `agy models` 两列文本解析后的单个模型条目（slug 即 --model 参数值）。 */
export interface AntigravityModelEntry {
  slug: string;
  displayName?: string;
  /** 思考档位（claude 系支持 low/medium/high；gemini flash slug 已含档位）。 */
  efforts?: string[];
}

export interface AntigravityCatalog {
  models: AntigravityModelEntry[];
  error?: string;
}

/** Claude Code CLI (`claude`) 只读快照（静态探测，不进会话）。永不写入 ~/.claude。
 *  认证真源是 CLI 自身（OAuth token / ANTHROPIC_API_KEY），本程序不管理凭据。 */
export interface ClaudeConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  /** 已登录（OAuth）或检测到 ANTHROPIC_API_KEY — 仅展示布尔态，绝不外泄凭据。 */
  loggedIn?: boolean;
  /** 认证方式：oauth（claude login）/ apikey（ANTHROPIC_API_KEY 环境变量）/ none。 */
  authMethod?: 'oauth' | 'apikey' | 'none';
  /** 第三方网关自定义模型映射（settings.json env 的 ANTHROPIC_MODEL /
   *  ANTHROPIC_DEFAULT_*_MODEL(_NAME)、ANTHROPIC_CUSTOM_MODEL_OPTION
   *  （下发模型 id，NAME 仅作展示名优先）
   *  推导）：别名（default/sonnet/opus/haiku/fable/custom）→ 自定义模型显示名。 */
  modelLabels?: Record<string, string>;
  error?: string;
}

/** 单个 Antigravity 账号（本程序导入池；凭据副本存 userData/agy-accounts.json）。 */
export interface AgyAccount {
  id: string;
  email: string;
  name?: string;
  lastUsed?: number;
  /** 导入时间戳。 */
  importedAt?: number;
}

/** 导入池快照 + 当前活动账号。accounts 仅含用户显式导入的账号 —
 *  未导入的 cockpit 账号本程序不列出、不切号、不查额度。 */
export interface AgyAccountsSnapshot {
  accounts: AgyAccount[];
  /** 当前 keyring/google_accounts 侧的活动邮箱。 */
  active?: string;
  /** cockpit 侧记录的当前账号 id（活动邮箱匹配不上时的回退）。 */
  cockpitCurrentId?: string;
  /** 额度耗尽冷却表：email → blockedUntil（ms 时间戳，纯内存不落盘）。
   *  仅探测/查询坐实 ≥99.95 耗尽才落入；到期惰性失效（渲染层按时间戳
   *  自行过滤），真实查询显示恢复即由主进程清除。选号第四道门槛与
   *  看板「冷却中」占位共用本通道。 */
  blocked?: Record<string, number>;
  error?: string;
}

/** 导入弹层里的 cockpit 候选账号（只读扫描，仅导入时用）。 */
export interface AgyImportCandidate {
  id: string;
  email: string;
  name?: string;
  /** 已在导入池中。 */
  imported: boolean;
  /** cockpit 账号文件里是否有 refresh_token（无则不可导入）。 */
  hasToken: boolean;
}

/** 单个「分组周额度」（Gemini 组 / Claude+GPT 组）。 */
export interface AgyQuotaGroup {
  group: string;
  /** 已用百分比 0–100。 */
  utilization: number;
  /** 距周额度重置的剩余秒数。 */
  resetsInSeconds?: number;
  /** 组内模型名（展示用）。 */
  models?: string[];
}

/** 单个账号的额度查询结果（走 cockpit 链路，与推理解耦）。 */
export interface AgyQuotaInfo {
  email: string;
  accountId: string;
  ok: boolean;
  error?: string;
  groups: AgyQuotaGroup[];
  queriedAt: number;
}

/** 「当前活动账号」的额度（用量小窗/大窗常显）。只查 keyring 侧活动账号，
 *  1 次网络往返，区别于 AgyQuotaInfo[]（扫全账号、切号弹窗用）。 */
export interface AgyActiveQuota {
  /** 当前活动邮箱（google_accounts.json active）；无则 undefined。 */
  email?: string;
  ok: boolean;
  error?: string;
  groups: AgyQuotaGroup[];
  queriedAt: number;
}

/** omp (_omp/usage) 返回的单个时间窗 Claude 额度条目。 */
export interface OmpQuotaWindow {
  /** "5h" | "daily" | "weekly" | … (来自 limit.window.id) */
  windowId: string;
  /** 人类可读标签，如 "Daily" / "Weekly" */
  windowLabel: string;
  /** 剩余比例 0–1；undefined = 接口未返回 */
  remainingFraction: number | undefined;
  /** 重置时刻 (ms epoch)；undefined = 接口未给 */
  resetsAt: number | undefined;
  /** ok / warning / exhausted */
  status: string;
}

/** omp 单个账号的 Claude 余量。 */
export interface OmpAccountQuota {
  /** 账号 email；undefined = 接口未返回 */
  email?: string;
  /** Claude backend counter 各时间窗余量（5h + 7d 各一条）。 */
  windows: OmpQuotaWindow[];
}

/** omp via `omp usage --json` 查到的全部 Google 账号 Claude 余量。 */
export interface OmpQuota {
  ok: boolean;
  error?: string;
  /** 每个 google-antigravity 账号一条，顺序与 CLI 输出一致。 */
  accounts: OmpAccountQuota[];
  queriedAt: number;
}

export interface EngineConfigsSnapshot {
  kimi: KimiConfigSnapshot;
  codex: CodexConfigSnapshot;
  opencode: OpencodeConfigSnapshot;
  omp: OmpConfigSnapshot;
  antigravity: AntigravityConfigSnapshot;
  claude: ClaudeConfigSnapshot;
  routeSupport: { kimi: RouteSupport; codex: RouteSupport };
}

/** A named multi-folder workspace (sidebar top-level group). */
export interface WorkspaceInfo {
  id: string;
  name: string;
  /** Absolute folder paths; the first one is the engine cwd. */
  folders: string[];
  createdAt: number;
}

export interface NotificationSettings {
  /** Notify when a turn finishes while the window is unfocused. */
  taskComplete: boolean;
  /** Notify on permission / ask-user requests. */
  question: boolean;
  /** Notify on engine/provider errors. */
  error: boolean;
}

/** 赛马单角色默认（设置页配置，发起面板预填）：modelId/effort 空串 =
 *  跟随引擎默认模型 / 最大思考档。 */
export interface RaceRoleDefaultSetting {
  engine: EngineId;
  modelId: string;
  effort?: string;
}

/** 赛马默认配置：roles 键为角色 id（racerA/racerB/racerC/judge/builder/auditor）。 */
export interface RaceSettings {
  /** 默认启用第三选手（发起面板可临时开关；A/B 必选）。 */
  enableRacerC: boolean;
  /** 发令面板 AI 初审模式的默认选项（off = 纯人工）。 */
  defaultPreJudgeMode: RacePreJudgeMode;
  /** designate 模式下的默认采纳策略（发令面板预填）。 */
  defaultDesignateStrategy?: RaceAdoptStrategy;
  roles: Record<string, RaceRoleDefaultSetting>;
}

export type AppLanguage = 'zh' | 'en';

export type ThemeMode = 'light' | 'dark' | 'system';
/** system 解析后的实际明暗值。 */
export type ResolvedMode = 'light' | 'dark';

/** 渲染进程推给主进程的已解析外观（原生标题栏/窗口底色联动）。皮肤已收敛为单一 notion 主题，只剩明暗一维。 */
export interface WindowAppearance {
  mode: ResolvedMode;
}

/** 满窗降切规则：「同能力不同上下文窗口」模型对（如 k3 256k → k3）。
 *  两侧均为词元串：按非字母数字分词、忽略大小写与分隔符后做包含匹配，
 *  兼容 "Kimi k3 256k" / "kimi-k3-256K" 等任意写法。 */
export interface ContextFallbackRule {
  /** 命中当前模型的词元串，如 "k3 256k"。 */
  match: string;
  /** 降切目标的词元串，如 "k3"（在可用模型列表里找命中者）。 */
  to: string;
}

/** 会话标题生成方式：program = 截取首条消息前 24 字；ai = 调用
 *  OpenAI 兼容接口生成短标题（失败自动回退截取式）。 */
export interface TitleGenSettings {
  mode: 'program' | 'ai';
  /** OpenAI 兼容 API base，如 https://api.openai.com/v1。 */
  baseUrl: string;
  /** 密钥随 settings 同步仅供设置页编辑；实际请求只在主进程发起。 */
  apiKey: string;
  /** 模型名，如 gpt-4o-mini。 */
  model: string;
}

export interface AppSettings {
  /** 明暗模式：浅色 / 深色 / 跟随系统。 */
  themeMode: ThemeMode;
  language: AppLanguage;
  defaultPermissionMode: PermissionMode;
  sendKey: 'enter' | 'ctrl-enter';
  /** 上下文占用达该百分比时，在回合边界自动压缩；0 = 关闭。默认 90。 */
  autoCompactRatio: number;
  /** 满窗降切规则表：达自动压缩阈值且当前模型命中 match 时，
   *  不压缩而是热切到命中 to 的可用模型继续任务。默认内置 k3 256k → k3。 */
  contextFallbackRules: ContextFallbackRule[];
  notifications: NotificationSettings;
  /** 会话标题生成设置。 */
  titleGen: TitleGenSettings;
  workspaces: WorkspaceInfo[];
  /** 赛马默认配置（各角色引擎/模型/思考档 + 第三选手开关）。 */
  race: RaceSettings;
  /** 协议路由开关（仅影响本程序内 spawn 的 CLI，不碰用户配置文件）。 */
  routing: EngineRoutingSettings;
  /** opencode 隐藏模型黑名单（slug = providerID/modelID）。默认全显示，
   *  只影响本程序内的选择器/赛马配置展示 — 不写 opencode 配置文件。 */
  opencodeHiddenModels: string[];
  /** omp 隐藏模型黑名单（slug = provider/modelID）。默认全显示，
   *  只影响本程序内的选择器/赛马配置展示 — 不写 ~/.omp。 */
  ompHiddenModels: string[];
  /** antigravity 新会话的默认模型 slug（空 = 用适配器内置默认 claude-sonnet-4-6）。
   *  仅作用于「未显式选模型」的新会话；已有会话与显式选择不受影响。 */
  antigravityDefaultModel?: string;
  /** antigravity 隐藏模型黑名单（slug）。默认全显示，只影响本程序内的
   *  模型选择器/赛马配置展示 — 不限制 agy 实际可用模型。 */
  antigravityHiddenModels: string[];
  /** 额度不足时自动切换 antigravity 账号（默认关）。开启后：回合结束
   *  后主动检测当前账号余量，低于阈值就换到有 buffer 的账号（普通会话
   *  静默换、赛马换后 raceResume）；真耗尽报错时作兜底。 */
  antigravityAutoSwitch: boolean;
  /** 自动切号 5 小时窗额度阈值（剩余百分比 0–100）。该窗剩余低于此值
   *  即视为不足；5 小时窗桶小消耗快、最多 5 小时自愈，阈值宜设较高提前预切。 */
  antigravityQuotaThreshold5h: number;
  /** 自动切号 7 天窗额度阈值（剩余百分比 0–100）。7 天窗桶大恢复慢，
   *  同样的剩余百分比可用时长远长于 5 小时窗，阈值宜设较低 —— 否则全池
   *  账号 7 天窗同时低于阈值时合格集合恒空，自动切彻底失效。
   *  挑目标账号时要求每个窗剩余都 ≥ 各自阈值（buffer 门槛防拖抽）。 */
  antigravityQuotaThreshold7d: number;
  /** 引擎选择列表的展示顺序（新建会话、侧栏快捷创建、切换引擎、
   *  赛马角色下拉统一生效）。缺失/非法项由读取端剔除并补全到末尾。 */
  engineOrder: EngineId[];
  /** Claude 额外 MCP 服务器配置文件路径（→ claude --mcp-config）。空 = 不传；
   *  无论如何 claude 自身的 ~/.claude MCP 仍自动加载，此项仅叠加额外服务器。 */
  claudeMcpConfig?: string;
  /** kimi 新会话优先走 KAP 通道（kimi web REST+WS，goal/steer/fork/真实
   *  usage 全原生）；失败自动降级 ACP。关闭 = 强制走稳定的 ACP 窄面。 */
  kimiPreferKap: boolean;
  /** 打开未信任项目/工作区时自动信任（默认关 = 弹确认框询问）：开启后
   *  卡口静默写入信任记录并同步各引擎原生状态（kimi/codex/claude），不再打断。 */
  workspaceAutoTrust: boolean;
  /** Claude 自定义启动命令/路径（空 = 自动探测 npm/native/PATH）。
   *  可填完整路径（cli.js/.cmd/.exe）或 PATH 上的命令名（如 cc）；
   *  不支持 shell 别名（Set-Alias/alias 非可执行文件，spawn 无法解析）。 */
  claudeCliPath?: string;
  /** 回合活性看门狗（分钟，全引擎）：回合内连续 N 分钟零协议事件判僵死，
   *  先 interrupt/abort 唤回、唤不回杀进程（下次提问自动重开/续接，上下文不丢）。
   *  活跃长回合不触发（任何协议事件都重置计时）；0 = 关闭。默认 30。 */
  engineTurnTimeoutMin: number;
  /** Browser use 全局开关（默认关）：受管 Chrome（独立 user-data-dir）+
   *  浏览器工具以 MCP server 形式喂给各引擎；UI 入口按此开关显隐。 */
  browserUse: boolean;
  /** Computer use 全局开关（默认关）：UIA 侧车 + SendInput 桌面操作 +
   *  桌面工具以 MCP server 形式喂给各引擎；写动作逐次审批、锁屏拒绝由该模块自带。 */
  computerUse: boolean;
  /** 控制期间主窗防干扰（默认开）：桌面控制占用期间主窗鼠标穿透，防 agent 的
   *  click/type 误触本窗；审批等待或 Ctrl+Alt+C 可临时恢复交互。 */
  computerUseFocusGuard: boolean;
  /** navigate 域名白名单（小写主机名，支持 `*.example.com` 后缀匹配）：
   *  名单内导航按当前 PermissionMode 放行，名单外强制审批。 */
  browserNavWhitelist: string[];
  /** 敏感目录权限控制表：命中规则的编辑/删除按 effect 处理（deny 直接拒绝 /
   *  approve 强制人工审批）。作用于面板写文件、computer use 文件/Shell 工具
   *  与引擎审批请求中可解析出目标路径的编辑/删除。 */
  fsGuard: FsGuardRule[];
  /** 每引擎新会话默认（模型/思考深度）。空字段 = 跟随引擎自身配置默认；
   *  只影响新建会话 —— 历史对话继续使用会话里已选过的配置。 */
  engineDefaults?: Partial<Record<EngineId, EngineDefaults>>;
  /** MCP 服务器注册表（统一扩展管理 SSOT）：buildAdapter 每会话投影注入，
   *  注册表变更对进行中会话不生效（UI 明示「新会话生效」，不做热重载）；
   *  永不改写引擎配置文件。 */
  mcpServers: McpServerEntry[];
  /** 托管 skill 注册表（userData/skills/<name> + projections 投影清单）。 */
  skills: ManagedSkillEntry[];
  /** MCP 管理器 feature flag（默认开）：关闭 = 注册表条目不参与投影
   *  （browser/computer 内置链路与 claudeMcpConfig 遗留合并不受影响）。 */
  mcpManager: boolean;
  /** skill 管理器 feature flag（默认开）：关闭 = 不执行投影/清理写操作，
   *  已存在的投影保持原状（回滚路径：开 flag 后一键清理）。 */
  skillManager: boolean;
}

/** 引擎级新会话默认：模型 + 思考深度（本程序设置，不写各 CLI 配置文件）。 */
export interface EngineDefaults {
  modelId?: string;
  effort?: string;
}

// ------------------------------------------------------------ cron tasks

export interface CronTask {
  id: string;
  name: string;
  /** Standard 5-field cron: `min hour day-of-month month day-of-week`. */
  cron: string;
  prompt: string;
  engine: EngineId;
  /** Working directory ('' = headless chat session in a scratch dir). */
  cwd: string;
  enabled: boolean;
  createdAt: number;
  lastRunAt?: number;
  lastResult?: 'ok' | 'error';
  /** Session created by the most recent run — lets the user inspect output. */
  lastSessionId?: string;
}
