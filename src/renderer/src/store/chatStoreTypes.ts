import type { AntigravityAccountSlotId, AntigravityCatalogModelView } from '@shared/antigravity';
import type { BackgroundTaskSnapshot } from '@shared/backgroundTask';
import type { GitPushRepoResult } from '@shared/gitShip';
import type { PlanVisibilitySnapshot } from '@shared/planVisibility';
import type {
  AntigravityCatalogSnapshot,
  CronRailActResult,
  MessageHistoryIndex,
  MessagePageRequest,
  MessagePageResult,
  OpenerAvailability,
  PiCatalogSnapshot,
  SessionCreateRequest,
  WorktreeDeletePrecheck,
  WorktreePendingSummary,
} from '@shared/ipc';
import type { StaticSettingEffect } from '@shared/settingSwitchEffect';
import type { SettingsWritePatch } from '@shared/remote';
import type { SessionLinkDraftItem } from '@shared/sessionLink';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';
import type { FoldProfile } from '@shared/transcriptFold';
import type { CanonicalPathOptions } from './rightPanelMemoryStore';
import type { HomeView, ShellView, ShellViewKind } from './shellRoute';
import type { WebActionOutcome, WebDebugSendPayload, WebWorkbenchToast } from '../web/host/WebWorkbenchHost';
import type {
  AppSettings,
  BrowserPanelState,
  ChatSelection,
  CodexCatalogModel,
  CompatAuditSnapshot,
  ComputerPanelState,
  CronRailDecision,
  CronRun,
  CronTask,
  DiffComment,
  DshCatalog,
  EngineCliVersionsSnapshot,
  EngineConfigsSnapshot,
  EngineId,
  EngineMap,
  PartialEngineMap,
  EngineSwitchOptions,
  EngineSwitchPlan,
  GoalControlAction,
  GoalInfo,
  KimiCatalogModel,
  KimiConfigModel,
  OmpCatalog,
  OpencodeCatalog,
  OpencodeIntegrationsSnapshot,
  PermissionMode,
  PiConfigModelView,
  PromptOrigin,
  QueuedMessage,
  SessionMeta,
  ShadowRefusal,
  SlashCommandInfo,
  SteerCancelResult,
  SubagentApplyStatus,
  SubagentRole,
  SwarmSnapshot,
  TowerSnapshot,
  TurnRetryViewState,
  UnifiedMessage,
  WebDebugCard,
  WorkspaceInfo,
} from '@shared/types';
import type {
  WebAnnotation,
  WebAnnotationEvent,
  WebDownloadEvent,
  WebDownloadItem,
  WebExternalAnnotationPayload,
  WebPopupActionOutcome,
  WebRecordingStep,
  WebShortcutEvent,
  WebViewState,
} from '@shared/webBrowser';
import type { ChipDraftSnapshot } from '../chipMarkers';
import type { EngineConfigsRefreshResult } from './engineConfigsRefresh';
import type { PendingCardRequest, SessionCardSummary, SessionPlanProgress } from './sessionCardSummary';

export interface SidebarFilter {
  sort: 'status' | 'updated' | 'created';
  status: 'all' | 'running' | 'done' | 'awaiting' | 'error';
  unreadOnly: boolean;
  /** 仅看待合流：只留有待合流提交/未提交改动/冲突解决中的 worktree 隔离会话
   *  （数据源 worktreePending 汇总表，见 refreshWorktreePending 的事件驱动时机）。 */
  pendingMergeOnly: boolean;
  /** 隐藏无对话的工作区/项目分组（默认开启；纯视图偏好，不改变分组数据本身）。 */
  hideEmptyGroups: boolean;
}

export const DEFAULT_FILTER: SidebarFilter = {
  // 默认「进行中优先」：在跑 / 待审批的对话与所在分组始终浮在最前，
  // 空闲家族按家族更新时间排列（用户可切「更新时间 / 创建时间」）。
  sort: 'status',
  status: 'all',
  unreadOnly: false,
  pendingMergeOnly: false,
  hideEmptyGroups: true,
};

// 排队消息类型已上移到 @shared/types（preload/main IPC 共用），此处 re-export 保持旧 import 兼容。
export type { QueuedMessage };

export interface ResidentHistoryStats {
  totalCount: number;
  evictableCount: number;
  pinnedCount: number;
  totalBytes: number;
  evictableBytes: number;
  pinnedBytes: number;
}

/** 侧栏搜索面板开关的来源（只用于日志归因，绝不参与业务判断）。 */
export type SearchPanelCause = 'hotkey' | 'sidebar-button' | 'navigate' | 'reveal' | 'dialog';

export interface SessionUiState {
  messages: UnifiedMessage[];
  usage?: { used: number; size: number; costUsd?: number };
  models: {
    current: string;
    available: string[];
    /** kimi KAP 目录元数据（展示名/档位/窗口）；非 kimi 引擎恒缺省。 */
    catalog?: KimiCatalogModel[];
    /** 模型 ID → 友好展示名映射（自定义 ACP 等动态模型源）。 */
    labels?: Record<string, string>;
  };
  modes: { current: PermissionMode; available: PermissionMode[]; planMode: boolean; planSupported?: boolean };
  commands: SlashCommandInfo[];
  /** 引擎原生 swarm 模式状态（kimi KAP；swarm.update 推送，含自发退出）。 */
  swarm?: boolean;
  /** 引擎原生塔模式状态（kimi KAP；tower.update 推送，含引擎自发退出或 fork 复位）。 */
  tower?: boolean;
  /** 塔只读快照（tower.snapshot 推送 + 补拉）。会话级状态类数据，不落盘。 */
  towerSnapshot?: TowerSnapshot;
  /** 塔的实时在跑成员数（tower.members 推送）。**语言无关的计数真源** ——
   *  不用卡标题字面量判（标题经主进程 L() 本地化，按中文字面量匹配在英文界面
   *  下恒为 0，等于向用户撒谎）。 */
  towerRunning?: number;
  /** Antigravity 原生 Swarm 只读看板快照（swarm.snapshot 推送 + 补拉）。易失运行态，不落盘。 */
  swarmSnapshot?: SwarmSnapshot;
  /** omp 运行时推送的 thinking 配置选项值域（off/auto + 精细档）；model = 该值域
   *  所属模型（omp 的 thinking[] 随模型变化，切模型后旧值域作废）。 */
  thinking?: { current: string; available: string[]; model?: string };
  /** 引擎后台任务计数快照（background.status 事件）：alive=存活后台任务数，
   *  pending=已完成但接续回合尚未开始的任务数。alive+pending>0 且无活跃回合
   *  即「后台运行中」派生态，组件按需读取。易失运行态，不落盘
   * （引擎重启发 change:'reset' 自愈，会话删除随 ui 条目清理）。 */
  bgPending?: { alive: number; pending: number };
  /** 跨引擎后台任务台账快照（`background.tasks` 事件 + 切会话/冷启动补拉）：
   *  任务级明细（kind/status/摘要），与 bgPending 的聚合计数**互不替代**。
   *  易失运行态，不落盘（引擎重启发 reset 快照自愈，会话删除随 ui 条目清理）。 */
  backgroundTasks?: BackgroundTaskSnapshot;
  /** BackgroundRail 手动隐藏时记住的任务结构签名（`backgroundTaskSignature`）：
   *  任务集合/状态真变化即签名不同，行条自动重现。 */
  backgroundRailDismissed?: string;
  /** 本会话所属工作区的影子 git 判拒（session.shadowRefusal 事件；切会话/
   *  重连后经 sessionShadowRefusal 补拉）。**工作区级能力状态**，不是对话
   *  事件：输入框上方行条据此表达「本工作区改动无法回退」，绝不落成消息。
   *  易失运行态，不落盘（进程重启后首次快照探测重新学习）。 */
  shadowRefusal?: ShadowRefusal;
  /** 子代理配置下发状态：pendingKey 存在 = 有改动待回合边界重启生效。 */
  subagents?: { pendingKey?: string; appliedKey?: string; degraded?: boolean; conflictEnv?: string; conflictActive?: boolean };
  /** Timestamp of the latest engine event — drives the heartbeat indicator. */
  lastActivityAt?: number;
  /** 本轮计时起点（「执行中 · Ns」用）：仅在 空闲→忙碌 跳变时由
   *  stampTurnStart 盖章，turn.ended / 状态回落时清除。纯内存瞬态，
   *  不参与消息持久化 —— 重启后自然为空，续聊从零起表（不能按消息流
   *  推算：被杀回合没有 turn_end 收尾，会把旧消息误当本轮起点）。 */
  turnStartedAt?: number;
  /** 持久化历史已加载。不能拿「ui 条目存在」当依据 — 任意 main 侧
   *  事件（如归档 meta patch）都会预先创建空 ui，曾导致打开归档会话
   *  时历史永远不加载（e2e 实测）。 */
  hydrated?: boolean;
  /** 最近一次加载持久化历史失败的错误摘要（仅 !hydrated 时展示重试态）。 */
  hydrateError?: string;
  /** 总控台轻量计划进度投影（plan.update / 水合同步维护，运行中卡免订阅全量 messages）。 */
  planProgress?: SessionPlanProgress | null;
  /** 总控台轻量待审批/提问投影（permission.request/resolved / 终态 / 水合同步维护）。 */
  pendingRequest?: PendingCardRequest | null;
  /** 总控台卡片轻量成果摘要（~200B，水合时提取、LRU 淘汰历史时保留，done/interrupted 卡免 pin）。 */
  cardSummary?: SessionCardSummary;
}

/** 运行中切换设置时，弹出生效说明浮窗的对象类型。 */
export type SettingEffectItem = 'model' | 'effort' | 'permission' | 'subagents';

export interface SettingEffectNotice {
  /** 每次切换自增，驱动 Toast 重置计时。 */
  id: number;
  sessionId?: string;
  engine: EngineId | undefined;
  item: SettingEffectItem;
  /** 点击时刻冻结的生效判定（防止权限降档丢失目标档 `to`）。 */
  effect?: StaticSettingEffect;
  subagentOutcome?: 'pending' | 'applied' | 'degraded' | 'unknown';
  pending?: number;
}

export interface ChatState {
  sessions: SessionMeta[];
  ui: Record<string, SessionUiState>;
  /** 尚未被主进程落库确认的本地尾部用户消息；不参与权威消息锚点。 */
  pendingMessages: Record<string, UnifiedMessage[]>;
  activeSessionId: string | null;
  creating: boolean;
  /** 正在创建的会话引擎 — 落地页据此显示「正在启动 X」。creating 是全局标记，
   *  创建也可能来自侧栏 EnginePick，不能读落地页本地的引擎选择（曾因此选 codex 显示 kimi）。 */
  creatingEngine: EngineId | null;
  /** worktree 隔离创建在途（仅展示用）：落地页据此显示「正在准备隔离工作区…」，
   *  创建结束（成败）即清。 */
  creatingWorktree: boolean;
  /** 「切换引擎继续聊」在途目标（forkToEngine 单飞锁）。切换需要回放/转写历史，
   *  可能耗时数秒；EngineBadge 据此显示进行中并挡住重复点击，避免每次点击都
   *  创建一个新引擎分支。与 creating 区分：侧栏建会话等操作也会置 creating。 */
  engineSwitch: { sessionId: string; engine: EngineId } | null;
  /** 切引擎**预检**在途目标（beginEngineSwitch 的单飞锁，与 engineSwitch 同域）。
   *  预检虽是无副作用的纯测量，但它在决策完成前必须挡重复触发：两次预检并发会
   *  出现「A 弹决策框 + B 直接 fork」的并发，或决策框载荷被后一次覆盖。
   *  非空期间 beginEngineSwitch / forkToEngine 一律直接返回。 */
  engineSwitchPlanning: { sessionId: string; engine: EngineId } | null;
  /** 预检超窗决策框的待定态。`opts` 必须一起存：用户可能在框里选「正文全留」
   *  /「最近 N 轮」，而 preset（dsh 模式）与 modelId/effort 一样要活到 fork
   *  —— 只存 sessionId/engine 会让这条路径静默丢掉用户选的模式。 */
  engineSwitchOver: { sessionId: string; engine: EngineId; plan: EngineSwitchPlan; opts?: EngineSwitchOptions } | null;
  /** 单会话手动切换 Antigravity 账号在途目标槽位（纯内存单飞锁：菜单收起后仍保留，
   *  用于 `+` 按钮、入口行与 Toast 持续呈现 loading 态，防重入与丢状态）。 */
  antigravityAccountSwitching: Record<string, AntigravityAccountSlotId | undefined>;
  settings: AppSettings | null;
  /** 互斥全窗壳层视图（settings / usage / archived / cron；关闭时无损显露底层 MainSurface）。 */
  shellView: ShellView | null;
  /** 无活动会话且不在赛马页时的 <main> 兜底视图（永不压过 activeSessionId）。 */
  homeView: HomeView;
  /** 新用户首启欢迎层 / 「关于」页重放 / 全引擎未装横幅 共用开关。
   *  自动打开判定在 App.tsx 启动蒙层淡出处：!onboardingCompleted && 无会话。 */
  onboardingOpen: boolean;
  /** worktree 会话删除确认框（非空即显示）：precheck 命中脏工作区（丢弃确认 +
   *  force 重试）或分支有新增提交（保留提示）；删除完成后清空。 */
  worktreeDeleteConfirm: { sessionId: string; precheck: WorktreeDeletePrecheck; requestId?: number } | null;
  /** worktree 合流面板（非空即显示）：按 sessionId 打开，打开即 mergePrecheck
   *  拉取实时状态 —— git 是唯一状态机，面板不持有自己的持久状态。 */
  worktreeMergeSessionId: string | null;
  /** 轻量 Git 收口弹窗（Commit / Push 双模式单挂载）。 */
  gitCommitDialog: { sessionId: string; mode: 'commit' | 'push'; returnToMerge?: boolean } | null;
  /** Git 提交执行中标志（供 closeNavigationOverlays 决定是否保留弹窗）。 */
  gitCommitBusy: boolean;
  /** 会话级推送失败常驻摘要。 */
  gitPushError: Record<string, { ts: number; results: GitPushRepoResult[] } | undefined>;
  /** 合流**动作执行**失败的常驻失败卡（sessionId → 消息+时间戳）：与 precheck 错误
   *  分级双轨——precheck 成功绝不清它（闪失根治）；仅「知道了」/「重试」/ 合流成功
   *  可清。内存级：面板重开保留，应用重启消失。 */
  worktreeMergeActionError: Record<string, { msg: string; ts: number }>;
  /** 导航代次（每次导航/切换壳层覆盖层单调递增）：防切引擎预检或在途延时回调落地复活已关覆盖层。 */
  navigationEpoch: number;
  /** 总控制台 Quick Zoom 弹窗正在查看的会话 id（null = 关闭）。 */
  missionZoomSessionId: string | null;
  setMissionZoomSessionId: (id: string | null) => void;
  /** 会话 → 「正在做什么」一行摘要（工具标题/正文首行/思考中），
   *  看板卡片实时显示用；纯内存态，不入持久化。 */
  lastActivity: Record<string, string>;
  cronTasks: CronTask[];
  /** 多目标定时任务的运行记录（每次运行一条 CronRun，主进程封顶 50 条/任务）；
   *  启动首拉 + onCronRunsChanged 全量替换，TaskRow 进度/RunDetailModal 的数据源。 */
  cronRuns: CronRun[];
  filter: SidebarFilter;
  /** 待合流汇总表（sessionId → ahead/merging/dirty）：事件驱动拉取（启动 init /
   *  回合收尾 / 合流面板动作 / 筛选开关），是侧栏分支图标默认高亮与「仅看待合流」
   *  筛选的共用数据源；null 值缺席视为无待合流。 */
  worktreePending: WorktreePendingSummary;
  /** worktree 脏状态变化 nonce：程序化快速提交（quickCommit）后递增，
   *  对话内合流条（MergeBar）据此重拉 precheck（无回合事件可挂）。 */
  worktreeDirtyNonce: number;
  /** Engine-native goal per session (codex thread/goal; pushed via goal.update). */
  goals: Record<string, GoalInfo | undefined>;
  /** Per-session reasoning-effort override (codex only). */
  efforts: Record<string, string>;
  /** 运行中切换 模型/思考深度/权限 的生效说明浮窗（ephemeral，null=不显示）。 */
  settingEffectNotice: SettingEffectNotice | null;
  /** Per-session outbox: messages waiting for the current turn to finish. */
  queues: Record<string, QueuedMessage[]>;
  /** 输入框里待发送的选区卡片（文件/终端；按会话隔离；发送后清空）。 */
  selections: Record<string, ChatSelection[]>;
  /** prompt 在途标记（含引擎启动期的等待投递）— 启动中允许直接发送，
   *  主进程汇合等就绪后投递；此标记让后续消息走排队、底部指示器不空窗。 */
  sending: Record<string, boolean>;
  /** 主进程侧 prompt 投递在途（session.dispatching 事件驱动，瞬态不落盘）——
   *  cron/赛马/回退重放等非渲染层来源的 prompt 没有 sending 标记，收到消息到
   *  下发引擎之间隔着引擎启动/视觉转写；此标记让这些来源同样显示「执行中」。 */
  dispatching: Record<string, boolean>;
  /** dispatch ack 回执后、引擎尚在起回合之间的交接闩（按会话，纯瞬态）：
   *  `sendPromptTo(..., 'dispatch')` / `setGoalTo` 受理成功且全部重叠直调均已结算、清掉 `sending` 时同拍置位；
   *  直到引擎产出回合推进/终态型 `session.status`（`running`/`awaiting`/`error`/`closed`，不含 `starting`/`idle`）、
   *  `turn.ended` 或 `session.dispatchAborted` 时解除。普通 prompt 提前收尾还可由 `session.dispatching(false)` 解除；
   *  goal 的创建回执先于引擎自起回合，`dispatching(false)` 单独到达时保留该闩，失败则由 goal-set 的 finally 复位。 */
  dispatchAcked?: Record<string, boolean>;
  /** 回合级自动重试状态（turn.retry.* 事件驱动，瞬态不落盘）。 */
  turnRetry: Record<string, TurnRetryViewState | undefined>;
  /** 中止请求在途标记 — 点击停止后到引擎确认中断期间，按钮显示进行中态。 */
  cancelling: Record<string, boolean>;
  /** 提问回退事务进行中（按会话）：确认弹窗立即关闭，进度改为非阻塞角标；
   *  该会话在回退完成前禁止再次回退/直接投递，但允许切换到其他对话。 */
  undoing: Record<string, boolean>;
  /** 正在转正为正式对话的 sidechat 会话 id 映射（跨 tab 卸载/重挂保持 UI 门禁）。 */
  promotingSidechats: Record<string, boolean>;
  /** 回退后待追加到输入框的提问（nonce 驱动 Composer 侧 effect，保留现有草稿与胶囊）。
   *  goal = 被回退的提问是 goal 发送的：回填时恢复目标模式，重发仍走 setGoal。 */
  composerDrafts: Record<string, { text: string; attachments?: string[]; selections?: ChatSelection[]; goal?: boolean; xagentDispatch?: XAgentDispatchSpec; sessionLinks?: SessionLinkDraftItem[]; nonce: number } | undefined>;
  /** 每个会话下一次发送挂载的单次 XAgent 委派草稿（纯内存）。 */
  draftXAgent: Record<string, XAgentDispatchSpec | undefined>;
  /**
   * 录制复核「放入输入框」的**追加载荷**（非破坏性）：文本插到当前光标、图片并进
   * 附件行；与 composerDrafts（恢复回退/队列/失败消息并追加到草稿末尾）分开 ——
   * 交付一段录制不能把用户已写了一半的输入框清掉。Composer 消费即清。
   */
  composerAppends: Record<string, { text?: string; images?: string[]; nonce: number } | undefined>;
  /** 输入框未发送草稿（按会话；切走时保存、切回恢复）。纯内存 — 重启不保留。 */
  drafts: Record<string, string>;
  /** 输入框未发送附件（按会话；切走时保存、切回恢复）。纯内存 — 重启不保留。 */
  draftAttachments: Record<string, DraftAttachment[]>;
  /** 有序草稿快照，独立于排除胶囊的纯正文。 */
  draftSegments: Record<string, ChipDraftSnapshot | undefined>;
  /** 侧边栏折叠态（localStorage 持久）。 */
  sidebarCollapsed: boolean;
  /** 侧栏二级工作区折叠状态（workspaceId -> 是否折叠，true=折叠，false/undefined=展开）。localStorage 持久。 */
  collapsedWorkspaces: Record<string, boolean>;
  /** 侧栏二级项目折叠状态（projectPathKey -> 是否折叠，true=折叠，false/undefined=展开）。localStorage 持久。 */
  collapsedProjects: Record<string, boolean>;
  /** 侧栏顶层工作区大分类折叠状态（一级），默认展开（false）。localStorage 持久。 */
  wsCollapsed: boolean;
  /** 侧栏顶层项目大分类折叠状态（一级），默认展开（false）。localStorage 持久。 */
  projCollapsed: boolean;
  /** 切换单个二级工作区折叠状态 */
  toggleWorkspaceCollapse: (workspaceId: string) => void;
  /** 切换单个二级项目折叠状态 */
  toggleProjectCollapse: (projectKey: string) => void;
  /** 快捷键 Alt+W：展开/折叠所有二级工作区下的对话（全展开则全折叠，否则全展开；展开时联动展开一级） */
  toggleAllWorkspacesCollapse: () => void;
  /** 快捷键 Alt+P：展开/折叠所有二级项目下的对话（全展开则全折叠，否则全展开；展开时联动展开一级） */
  toggleAllProjectsCollapse: () => void;
  setWsCollapsed: (collapsed: boolean) => void;
  setProjCollapsed: (collapsed: boolean) => void;
  /** 会话 → 右侧 dock 一键放大状态（纯内存，按 sessionId 隔离；切会话/新建会话绝不串态）。
   *  普通模式面板宽度按会话在 rightDockLayoutStore（localStorage）隔离持久化，
   *  退出放大模式自动回落当前会话的持久化宽度或全局 settings.panelDefaultWidth。 */
  dockFocusBySession: Record<string, boolean>;
  /** 进入当前会话放大模式前的侧栏折叠态（退出/切离放大态会话时按此恢复；null = 当前视图未因放大模式接管侧栏）。 */
  dockFocusSidebar: boolean | null;
  /** 侧栏定位请求（nonce 驱动 Sidebar 侧 effect）：通知跳转等导航场景要求
   *  侧栏展开目标所在分组/嵌套祖先并滚动到该行。 */
  sidebarReveal: { sessionId: string; nonce: number } | null;
  /** 会话 → 右侧 dock 的打开状态与当前 tab（纯内存；切会话保留，重启不保留）。 */
  rightPanels: Record<string, RightPanelState | undefined>;
  /** 搜索 tab 聚焦信号（Ctrl+Shift+F 打开 tab 后驱动 SearchPanel 聚焦输入框）。 */
  searchFocusTick: number;
  /** 会话 → WorkspacePanel 的文件预览 / 变更 diff 明细视图（纯内存；切会话保留）。 */
  workspaceViews: Record<string, WorkspacePanelView | undefined>;
  /** 会话 → 路径 → 文件预览视图快照（模式 / 未保存草稿；纯内存；切会话保留）。 */
  filePreviewViews: Record<string, Record<string, FilePreviewViewState | undefined> | undefined>;
  /** 会话 → 待消费的工作区文件变更事件（FileTree 删除/改名/移动后入队，
   *  WorkspacePanel 消费即清）。dock 未挂载时先攒着，挂载后一次性落地——
   *  与 pendingFilePreview 同款「信号等挂载」语义。 */
  fsEvents: Record<string, FsPathEvent[] | undefined>;
  /** 主会话 → 右侧 sidechat 分支会话 id 列表（支持多个分支 tab）。 */
  sidechats: Record<string, string[] | undefined>;
  /** 主会话 → 右侧内嵌终端 tab 列表（多实例，cwd 可选不同工作区根目录）。 */
  terminals: Record<string, TerminalTab[] | undefined>;
  /** 会话 → 待右侧预览的 plan 文档消息 id（plan 模式回合结束时自动设置）。 */
  planPreview: Record<string, string | undefined>;
  /** 会话 → 收起暂未批复的授权卡 requestId（ephemeral — 刷新后待批复弹层复现）。 */
  snoozedDecisions: Record<string, string[]>;
  /** 会话 → 被手动关闭的待办签名（仅条目内容快照）；内容真正更新后自动恢复显示。localStorage 持久。 */
  planDismissed: Record<string, string | undefined>;
  /** 会话 → 轻量待办投影（`{ latestPlan, currentTurnId }`），避免 TopRails / PlanWidget 每帧倒扫全史。 */
  planVisibilityBySession: Record<string, PlanVisibilitySnapshot<UnifiedMessage> | undefined>;
  /** 会话 → 被手动关闭的变更栏签名（清单内容快照）；清单真正更新后自动恢复显示。localStorage 持久。 */
  dismissedChanges: Record<string, string | undefined>;
  /** 会话 → 被手动关闭的影子 git 判拒行条签名（判拒快照）；判拒真变化后自动恢复显示。localStorage 持久。 */
  dismissedShadowRefusal: Record<string, string | undefined>;
  /** 会话 → 被手动关闭的「上下文超出模型窗口」行条签名（窗口 + 占用桶，见
   *  @shared/contextWindowNotice）；状态解除（换大窗口模型 / 压缩完成）即清记忆 ——
   *  下一次超窗是新事件、必须重新提示。localStorage 持久。 */
  dismissedContextOverflow: Record<string, string | undefined>;
  /** 会话 → 被手动关闭的塔（Tower）行条签名（塔状态快照，见 @shared/towerRail）；
   *  塔真推进（mission 状态跃迁 / 新评审轮次 / 在跑数变化）即自动恢复显示。
   *  按 **sessionId** 键控 —— 每个对话都有独立塔，行条和关闭记忆也按对话隔离。 */
  dismissedTower: Record<string, string | undefined>;
  /** 会话 → 被手动关闭的 Antigravity Swarm 行条签名（见 @shared/swarmRail）；
   *  成员状态或消息板推进后自动恢复显示。localStorage 持久。 */
  dismissedSwarm: Record<string, string | undefined>;
  /** 会话 → 被手动关闭的 Workflow 行条签名（工作流态势快照，见
   *  @shared/workflowRailState 的 `workflowRailSignature`）；任一工作流有真进展
   *  （成员完成 / 状态跃迁 / 新跑完一场）即自动恢复显示。localStorage 持久。 */
  workflowDismissed: Record<string, string | undefined>;
  /** 会话 → 「打开模型选择器」请求 nonce（超窗行条的「换大模型」快捷入口驱动
   *  ModelPicker 展开；消费即停在当前值，重复点击 +1 重开）。 */
  modelPickerRequests: Record<string, number | undefined>;
  /** 会话 → 变更清单手动刷新 nonce（接受/回退后 +1）；useChangedFiles 内部订阅，全实例同步重取。 */
  changesRefreshTick: Record<string, number>;
  /** 会话 → diff 行批注（评审意见 + 是否已发回 agent）。localStorage 持久。 */
  diffComments: Record<string, DiffComment[]>;
  /** 会话 → 待右侧打开的文件预览（AI 正文文件 chip 点击；nonce 驱动重复点击）。
   *  ChatView 只负责开 files tab（不清除），WorkspacePanel 消费后清除。
   *  sourceSessionId 为触发打开的源会话（如带独立 worktree 的 sidechat），供预览内二级链接沿用分支根解析。 */
  pendingFilePreview: Record<string, { path: string; nonce: number; line?: number; sourceSessionId?: string } | undefined>;
  /** 会话 → 待右侧变更面板打开的 diff（编辑工具卡 / 单轮变更浮层点击；nonce 驱动重复点击）。
   *  ChatView 只负责开 changes tab（不清除），WorkspacePanel 消费后清除。
   *  turn 仅单轮快照 diff 携带；缺省表示会话累计 diff。 */
  pendingChangePreview: Record<
    string,
    { path: string; nonce: number; line?: number; turn?: { messageId: string } } | undefined
  >;
  /** 会话 → 待 Composer 插入的文件引用（FileTree 右键「添加到对话」触发；Composer 消费后清除）。 */
  pendingComposerFiles: Record<string, Array<{ name: string; path: string; dir?: boolean }>>;
  /** 全局搜索命中后的高亮标记：sessionId + messageId + 搜索关键词。
   *  ChatView 据此滚动到目标消息并高亮匹配文本；消费后清空。 */
  searchHighlight: { sessionId: string; messageId?: string; query: string; nonce: number } | null;
  /** 会话 → 「详细过程（CLI 风格）」临时档位覆盖（Ctrl/Cmd+O 切换）。
   *  **纯内存**，不落盘（重启回到跟随设置）；键的存在即「本会话被临时改过」。
   *  值等于设置里的档位时该键会被删除（回到跟随设置），见 `toggleFoldProfile`。 */
  foldProfileOverride: Record<string, FoldProfile | undefined>;
  /** 侧栏搜索面板开关（Ctrl+F 快捷键驱动）。
   *
   *  【单一写入者契约】任何 UI 入口都不得直接 setState({ sidebarSearchOpen }) ——
   *  必须走 setSearchPanelOpen(open, cause)。历史踩坑（2026-09-25 实测）：Ctrl+F 的
   *  keydown 缺 e.repeat 守卫、DialogFrame 关闭时把焦点归还给侧栏搜索按钮（该按钮
   *  语义是取反，Enter/Space 即原生激活）、以及离场动画期间 ColumnOverlay 的 portal
   *  宿主从「会话列」切到 null 导致子树重建重播动画 —— 三者都会表现为「刚关掉的
   *  搜索框自己又弹出来」，且因无埋点而无法归因。 */
  sidebarSearchOpen: boolean;
  /** 侧栏搜索面板显式开关（唯一写入者）：cause 只用于日志归因，不参与业务判断。 */
  setSearchPanelOpen: (open: boolean, cause: SearchPanelCause) => void;
  /** 外部传入的目标项目（如系统右键「通过 CyberSlots 打开」），进入 NewSessionView 预选聚焦态。 */
  externalProjectTarget: { cwd: string; name: string } | null;
  setExternalProjectTarget: (target: { cwd: string; name: string } | null) => void;
  /** 导航期覆盖层清理（所有「切主视图」出口共用前置）：关闭 shellView（设置/用量/
   *  归档/定时任务及其全部作用域载荷）、侧栏搜索覆盖层与切号对话框、赛马配置与角色调校模态；
   *  可选传入 `nextShellView` 在单次原子更新内直接落入新壳层视图，避免瞬态 `shellView: null`。
   *  homeView 属主视图而非覆盖层，由调用方自管。 */
  closeNavigationOverlays: (nextShellView?: ShellView | null) => void;
  /** 导航到「新建会话」落地页的唯一出口（托盘新建会话 / Ctrl+N / 侧栏「新建会话」
   *  / 系统右键「通过 CyberSlots 打开」共用）：退出赛马全屏 + 关闭全部覆盖层，
   *  可选携带预选项目目标（project 传 null 表示显式清除）。 */
  openNewSession: (options?: { project?: { cwd: string; name: string } | null }) => void;
  /** 打开设置页（Ctrl+, 等入口共用）：先清掉其它覆盖层，防被 z-40 的定时任务/
   *  归档覆盖层盖住导致「快捷键没反应」。engine 传入时直达该引擎子页
   *  （对话内「去引擎设置修改」跳转用），category 传入时直达对应工具/主分类页。 */
  openSettings: (opts?: { engine?: EngineId; category?: string }) => void;
  /** 统一壳层覆盖视图打开入口（归档 / 用量 / 定时任务 / 设置）：互斥清理其它覆盖层并推进 navigationEpoch。 */
  openShellView: (view: ShellViewKind) => void;
  /** 关闭当前壳层视图；传入 expectedKind 时仅在当前打开的就是该类别时才关闭（防旧关闭误关兄弟视图）。 */
  closeShellView: (expectedKind?: ShellViewKind) => void;
  /** 清除定时任务壳层的一次性作用域（attach/edit/list → all），仅在当前处于 cron 视图时生效。 */
  clearCronScope: () => void;
  /** 消费设置页一次性跳转目标（仅在当前处于 settings 视图时原地清空）。 */
  clearSettingsFocusEngine: () => void;
  clearSettingsFocusCategory?: () => void;
  /** 响应系统右键/命令行打开文件夹：清空当前会话、聚焦新建页并预选目标项目。 */
  openExternalFolder: (folderPath: string) => void;
  /** codex model_catalog_json 目录（init 时读取，↻/选择器打开时刷新；模型/思考深度选择器用）。 */
  codexCatalog: CodexCatalogModel[];
  /** 按 Codex Provider ID 缓存的只读发现目录（点击其他 Provider Tab 浏览时懒加载）。 */
  codexProviderCatalogs: Record<string, import('@shared/codexProvider').CodexProviderCatalog>;
  codexProviderCatalogLoading: Record<string, boolean>;
  codexProviderSwitching: Record<string, boolean>;
  /** ~/.codex/config.toml 的 model_reasoning_effort（codex 全局默认档）。 */
  codexDefaultEffort?: string;
  /** ~/.codex/config.toml 的默认 model（swarm 版本预测 fallback 用）。 */
  codexDefaultModel?: string;
  /** codex [features] multi_agent_v2（config 级 v2 强开）。 */
  codexMultiAgentV2?: boolean;
  /** codex [features] multi_agent（Collab，v1 工具面）。 */
  codexMultiAgentCollab?: boolean;
  /** codex [agents] enabled（false = 多代理整体关闭）。 */
  codexAgentsEnabled?: boolean;
  /** kimi config.toml 模型条目（含思考档位元数据；思考深度选择器用）。 */
  kimiModels: KimiConfigModel[];
  /** Kimi KAP 运行时目录；由设置页懒加载，会话 models.update.catalog 优先。 */
  kimiCatalog?: readonly KimiCatalogModel[];
  kimiCatalogLoading?: boolean;
  kimiCatalogError?: string;
  loadKimiCatalog(force?: boolean): Promise<void>;
  /** claude 自定义模型别名显示名（~/.claude settings env 推导；模型选择器用）。 */
  claudeModelLabels: Record<string, string> | null;
  /** 重读引擎配置快照并同步 codex 目录/默认档；返回快照供调用方复用（一次 IPC 两处受益）。
   *  force = 跳过主进程短 TTL 缓存（设置页显式刷新用）。 */
  refreshEngineConfigs(force?: boolean): Promise<EngineConfigsSnapshot>;
  /** 同上，但带请求代际：`stale=true` 表示该响应已被更新的请求超越，调用方
   *  **不得**写回本地快照（EnginePane/SettingsPi/useEngineCatalogs 用）。 */
  refreshEngineConfigsTracked(force?: boolean): Promise<EngineConfigsRefreshResult>;
  /** 选择器展开等非显式场景的懒刷新：TTL 节流，避免每次展开都重读配置。 */
  maybeRefreshEngineConfigs(): Promise<void>;
  /** 各引擎本机可用性（CLI 安装/配置存在）：null = 尚未探测（不置灰）。
   *  引擎选择入口据此把未安装项置灰展示（可见不可选）。 */
  engineAvailability: EngineMap<boolean> | null;
  /** 「外部打开」程序的本机可用性（VS Code / Cursor / Antigravity / Git Bash）：
   *  null = 尚未探测（菜单先全显）；探测后菜单隐藏未安装项。 */
  openerAvailability: OpenerAvailability | null;
  /** opencode 模型目录（懒加载 — 首个 opencode 会话的选择器触发，
   *  来自 /config/providers；拉取会按需启动 opencode server）。 */
  opencodeCatalog: OpencodeCatalog | null;
  opencodeCatalogLoading?: boolean;
  loadOpencodeCatalog(force?: boolean): Promise<void>;
  /** opencode 已连接凭据与 OAuth 状态快照（只读，不含密钥）。 */
  opencodeIntegrations: OpencodeIntegrationsSnapshot | null;
  loadOpencodeIntegrations(refresh?: boolean): Promise<void>;
  /** omp 模型目录（懒加载 — 共享 oh-my-pi 的 `omp models --json`，无凭据时为空目录）。 */
  ompCatalog: OmpCatalog | null;
  ompCatalogLoading?: boolean;
  loadOmpCatalog(force?: boolean): Promise<void>;
  /** Pi 模型目录投影（主进程 `getPiCatalog`；无活会话时为空，绝不落别家目录）。 */
  piModels: PiConfigModelView[];
  piCatalogLoading?: boolean;
  piCatalogError?: string;
  loadPiCatalog(force?: boolean): Promise<PiCatalogSnapshot | undefined>;
  /** Antigravity ACP 池级模型总集（跨账号并集，供 XAgent / 赛马 / 自动任务 / 设置页选型使用）。 */
  antigravityModels: AntigravityCatalogModelView[];
  antigravityCatalogError?: string;
  /** Antigravity 按账号槽位隔离的单槽模型目录（供已绑定槽位的对话内模型选择器使用）。 */
  antigravitySlotModels: Partial<Record<number, AntigravityCatalogModelView[]>>;
  /** Antigravity 当前活跃单槽模型目录（供未绑槽对话内模型选择器使用，不回落总集）。 */
  antigravityActiveSlotModels: AntigravityCatalogModelView[];
  antigravityCatalogLoading?: Partial<Record<string, boolean>>;
  loadAntigravityCatalog(force?: boolean, slot?: number | 'active'): Promise<AntigravityCatalogSnapshot | undefined>;
  /** dsh 模型目录（懒加载 — 主进程读 DSH host 配置归一化，无凭据时为空目录）。 */
  dshCatalog: DshCatalog | null;
  /** dsh 目录拉取在途标记（源码树形态 dsh web 冷启动可达十几秒 — UI 据此显「读取中」）。 */
  dshCatalogLoading: boolean;
  loadDshCatalog(force?: boolean): Promise<void>;
  /** 引擎兼容性审计快照（未知事件/被拒方法/解析失败）— 齿轮小黄点
   *  与设置页诊断卡的数据源；null = 尚未拉取。 */
  compatAudit: CompatAuditSnapshot | null;
  /** 引擎 CLI 版本非阻塞快照（供顶部兼容性警告条检测未认证 CLI 版本）。 */
  cliVersions: EngineCliVersionsSnapshot | null;
  /** 受管浏览器（browser use）全局面板状态 — 主进程 browserEvent 全量推送。 */
  browser: BrowserPanelState;
  /** 受管桌面（computer use）全局面板状态 — 主进程 computerEvent 全量推送。 */
  computer: ComputerPanelState;
  /** 内置浏览器：会话 → 视图状态（主进程 webEvent 全量推送，按 sessionId 分桶）。 */
  webViews: Record<string, WebViewState | undefined>;
  /** 内置浏览器：会话 → 待发送批注清单（纯内存 — 重启/切会话不保留）。 */
  webAnnotations: Record<string, WebAnnotation[] | undefined>;
  /** 内置浏览器：会话 → 录制步骤清单（**主进程 SSOT 的渲染层镜像**；
   *  增量经 onWebRecordingEvent 追加，切会话/重挂经 webRecordSnapshot 拉齐）。 */
  webRecordings: Record<string, WebRecordingStep[] | undefined>;
  /** 追加一条录制步骤（按 id 去重：跨导航重挂可能重放同一事件的竞态窗口）。 */
  appendWebRecordingStep(sessionId: string, step: WebRecordingStep, index: number): void;
  /** 用权威快照整体替换（切会话/面板重挂）。 */
  setWebRecording(sessionId: string, steps: WebRecordingStep[]): void;
  /** 从清单移除一步（误录的 AI 步骤 / 用户取舍）。仅渲染层视图收敛，
   *  交付时按 id 提交，主进程裁图只针对这些 id。 */
  removeWebRecordingStep(sessionId: string, stepId: string, tabId?: string): void;
  /** 上移/下移一步（步骤顺序是语义的一部分：流程先后决定 AI 怎么理解）。 */
  moveWebRecordingStep(sessionId: string, stepId: string, delta: number, tabId?: string): void;
  /**
   * 交付录制：send 直接发送（忙碌转排队）；tochat 胶囊进输入框、备注/粘贴图走追加通道。
   * opts 来自停录复核弹层（均可空 —— 空备注等价旧的直接交付）。
   */
  deliverWebRecording(
    sessionId: string,
    mode: 'send' | 'tochat',
    opts?: {
      note?: string;
      attachments?: string[];
      includeNetwork?: boolean;
      tabId?: string;
      epoch?: number;
      actionRequestId?: string;
      shouldAbort?: () => boolean;
      onToast?: (opts: WebWorkbenchToast) => void;
      onOutcome?: (res: { outcome: WebPopupActionOutcome; cleared?: boolean; message?: string }) => void;
    },
  ): Promise<void>;
  /** 丢弃整个录制（清空主进程 + 渲染层；失败时不清理本地镜像并返回 false）。 */
  discardWebRecording(
    sessionId: string,
    tabId?: string,
    epoch?: number,
    opts?: { onToast?: (opts: WebWorkbenchToast) => void },
  ): Promise<boolean>;
  /** 录制复核「放入输入框」：追加文本/图片到输入框（不清空、不覆盖已有草稿）。 */
  appendComposerDraft(sessionId: string, payload: { text?: string; images?: string[] }): void;
  /** view 内白名单快捷键（nonce 驱动 WebBrowserPanel 消费：地址栏聚焦/查找条/Esc）。 */
  webShortcut: (WebShortcutEvent & { nonce: number }) | null;
  /** 弹出窗「调试数据」按钮的待处理请求（nonce 驱动 WebBrowserPanel 回嵌后打开抽屉）。 */
  webDebugDrawerRequests: Record<string, number | undefined>;
  /** 消费并清除某会话的弹出窗调试抽屉请求。 */
  consumeWebDebugDrawerRequest(sessionId: string): void;
  /** 弹出窗「下载」按钮的待处理请求（与调试数据同款：抽屉只住主窗面板）。 */
  webDownloadDrawerRequests: Record<string, number | undefined>;
  /** 消费并清除某会话的弹出窗下载抽屉请求。 */
  consumeWebDownloadDrawerRequest(sessionId: string): void;
  /** 弹出窗「反馈报错」的待处理请求（复核层只住主窗面板，需先补说明/贴图再发送）。 */
  webErrorReportRequests: Record<string, number | undefined>;
  /** 消费并清除某会话的弹出窗报错复核请求。 */
  consumeWebErrorReportRequest(sessionId: string): void;
  /** 内置浏览器：会话 → 下载清单（**主进程 SSOT 的渲染层镜像**；
   *  增量经 onWebDownloadEvent 合并，打开抽屉/面板重挂经 webDownloadSnapshot 拉齐）。 */
  webDownloads: Record<string, WebDownloadItem[] | undefined>;
  /** 用权威快照整体替换（打开抽屉 / 面板重挂）。 */
  setWebDownloads(sessionId: string, items: WebDownloadItem[]): void;
  /** 增量事件合并：item = upsert（新的在前），removed = 按 id 摘除。 */
  upsertWebDownload(evt: WebDownloadEvent): void;
  /** 打开内置浏览器面板并（可选）导航；视图惰性创建。
   *  expand = Ctrl+Shift+点击终端链接：打开内置浏览器并同时进入放大模式。 */
  webOpenInPanel(sessionId: string, url?: string, expand?: boolean): Promise<void>;
  /** 用主进程权威批注清单全量同步（collect/update/remove/clear 后推进）。 */
  syncWebAnnotations(sessionId: string, items: WebAnnotation[]): void;
  /** 从批注清单移除一条。 */
  removeWebAnnotation(sessionId: string, annotationId: string): void;
  /** 编辑清单中一条批注的指令文本。 */
  updateWebAnnotation(sessionId: string, annotationId: string, instruction: string): void;
  /** 合并发送批注清单：逐条探活（失效降级纯文本+图）→ 组模板 → 走现有发送管线 → 清空清单。 */
  sendWebAnnotations(sessionId: string): Promise<void>;
  /** 外部窗口截图批注（来源 2 无 CDP 降级形态）：过脱敏闸 → 组模板 → 走现有发送管线（不进验收闭环）。返回 false = 闸上取消。 */
  sendExternalAnnotation(sessionId: string, payload: WebExternalAnnotationPayload): Promise<boolean>;
  /** 一键反馈报错：取 console/网络错误快照 → 组模板 → 走现有发送管线（无错误时不动）。
   *  note/attachments 来自复核层；脱敏闸取消返回 false 以便保留用户草稿。 */
  sendWebErrorReport(
    sessionId: string,
    opts?: {
      note?: string;
      attachments?: string[];
      tabId?: string;
      epoch?: number;
      actionRequestId?: string;
      shouldAbort?: () => boolean;
      onToast?: (opts: WebWorkbenchToast) => void;
      onOutcome?: (res: { outcome: WebPopupActionOutcome; message?: string }) => void;
    },
  ): Promise<boolean>;
  /** 调试抽屉报告发送：在主窗权威会话通道完成脱敏闸、投递/排队，并返回终态（供弹出窗远程委托）。 */
  sendWebDebugReport(
    sessionId: string,
    payload: WebDebugSendPayload,
    opts?: { onToast?: (opts: WebWorkbenchToast) => void; actionRequestId?: string },
  ): Promise<WebActionOutcome>;
  /** 批注提交事件入口（send = 立即发送；collect = 入清单）。 */
  onWebAnnotationEvent(evt: WebAnnotationEvent): void;
  init(): Promise<void>;
  saveSettings(patch: SettingsWritePatch): Promise<void>;
  /** 主进程直写 settings 后的重拉（skill 管理操作等不经过 saveSettings 的写路径）。 */
  refreshSettings(): Promise<void>;
  addWorkspace(name: string, folders: string[]): Promise<WorkspaceInfo>;
  /** 重命名工作区实体；目录集合不可再编辑（会话 slot 是唯一变更入口）。 */
  updateWorkspace(id: string, name: string): Promise<void>;
  removeWorkspace(id: string): Promise<void>;
  /**
   * 会话级工作区变更：members 为期望完整目录集合（slot 顺序）。
   * 返回 ambiguous 时表示同集合存在多个工作区实体，调用方需让用户选择后重试。
   */
  sessionWorkspaceUpdate(
    sessionId: string,
    members: string[] | undefined,
    opts?: { activeCwd?: string; workspaceId?: string },
  ): Promise<{ ambiguous?: WorkspaceInfo[]; deferred?: boolean } | undefined>;
  /** 切换会话 active cwd（相对路径基准）。 */
  setSessionActiveRoot(sessionId: string, cwd: string): Promise<void>;
  createSession(req: SessionCreateRequest): Promise<void>;
  selectSession(id: string, opts?: { restoreRace?: boolean }): void;
  /** 系统通知点击 → 定位到该会话（主进程 session:activate 推送）。 */
  activateSessionFromNotification(sessionId: string): Promise<void>;
  /** 会话级思考深度：更新内存并持久化到 sessions.json（null = 清除，
   *  回落到引擎默认解析链）。新建默认/用户 picker/快捷键循环均走这里。 */
  setSessionEffort(sessionId: string, effort: string | null): void;
  /** Ctrl/Cmd+O：切换当前会话的「标准 / 详细过程（仅本会话，临时）」。
   *  先解析当前生效档位再写反档；若写回后与设置档位一致则删除覆盖键。
   *  返回切换后的档位（调用方用于 toast）。 */
  toggleFoldProfile(sessionId: string): FoldProfile;
  hydrateSession(id: string, opts?: { force?: boolean }): void;
  /** 热冷统一分页加载（单页严格 ≤512 KiB；配合 `useSessionPageStore` 维护分页窗口与 `storeRev` 对账）。 */
  hydrateSessionPage(id: string, req?: MessagePageRequest): Promise<MessagePageResult | null>;
  /** 加载全史轻索引（回合目录 / 待办计划 / 切引擎前错误 / 赛马锚点，冷会话零常驻污染）。 */
  loadHistoryIndex(id: string): Promise<MessageHistoryIndex | null>;
  /** 单例防抖预热指定会话（独立 missionWarmUpTimer + WARM_UP_DELAY，不与 selectSession 互相踩踏）。 */
  warmUpSessionDebounced(sessionId: string): void;
  /** 取消总控台挂起的防抖预热（收起输入栏 / 关闭 Quick Zoom / 导航离开时调用）。 */
  cancelWarmUpSessionDebounced(sessionId?: string): void;
  /** 组件持有历史引用期间置 pin（MissionControl 卡片等只读面板），
   *  LRU 淘汰不得把这些会话卸下 —— 否则已挂载卡片看到 hydrated 回退 false
   *  会再次水合，形成 hydrate→evict 抖动循环。 */
  pinHistory(id: string): void;
  unpinHistory(id: string): void;
  getResidentHistoryStats(): ResidentHistoryStats;
  forkSession(id: string): Promise<void>;
  /** 采纳主进程已创建的派生隔离会话（置顶台账、初始化模式/思考档；默认选中并滚动定位侧栏，switchTo=false 时只入库不抢焦点）。 */
  adoptBranchedSession(meta: SessionMeta, opts?: { switchTo?: boolean }): void;
  /** 新建一个 sidechat 分支（总是 fork 新会话），返回分支会话 id。 */
  openSidechat(parentId: string): Promise<string>;
  /** 将活跃只读 sidechat 转正为挂在原父会话下的正式 fork（保留原 sidechat 不关闭，新对话收起右侧面板并自动切换）。 */
  promoteSidechat(sidechatId: string): Promise<SessionMeta | null>;
  /** 切换到宿主会话并展开右侧 dock 定位到指定（或优先级最高/首个）sidechat 分支。 */
  openSidechatBranch(parentId: string, branchId?: string): void;
  /** 关 sidechat tab = 彻底清理：删除分支会话（引擎/消息/侧栏一并移除）。 */
  closeSidechat(branchId: string): Promise<void>;
  /** 新开一个内嵌终端 tab（cwd = 选定的工作区根目录），返回 tab id。 */
  addTerminal(sessionId: string, cwd: string): string;
  removeTerminal(sessionId: string, termId: string): void;
  toggleSidebar(): void;
  /** 右侧面板放大模式开关（按会话隔离；缺省作用于当前 activeSessionId）：
   *  激活会话进入时自动收起侧栏（记住原折叠态），退出/切离时按记忆恢复；
   *  后台会话切换只写本会话键，不打扰当前前景侧栏。 */
  toggleDockFocus(sessionId?: string): void;
  /** 请求侧栏定位到指定会话（展开所在分组/分页/嵌套祖先并滚动到该行）。 */
  requestSidebarReveal(sessionId: string): void;
  /** 更新某会话右侧 dock 状态（只写补丁，保留未提及字段）。 */
  setRightPanel(sessionId: string, patch: Partial<RightPanelState>): void;
  /** 打开搜索 tab 的同时聚焦其输入框（Ctrl+Shift+F 信号，nonce 自增）。 */
  requestSearchFocus(): void;
  /** 更新某会话 WorkspacePanel 的视图状态（只写补丁，保留未提及字段）。 */
  setWorkspaceView(sessionId: string, patch: Partial<WorkspacePanelView>): void;
  toggleWorkspaceListCollapsed(sessionId: string, tab: 'files' | 'changes'): void;
  /** 保存/清除某会话下某路径的文件预览视图快照。 */
  setFilePreviewView(sessionId: string, path: string, view: FilePreviewViewState | undefined): void;
  setPlanPreview(sessionId: string, messageId: string | undefined): void;
  /** 收起授权卡暂不答复（引擎继续等待），底部待批复条可恢复。 */
  snoozeDecision(sessionId: string, requestId: string): void;
  /** 恢复该会话所有被收起的授权卡（弹层重新出卡）。 */
  resumeDecisions(sessionId: string): void;
  /** 手动关闭输入框上方的待办条（记录关闭键 = shared/planVisibility 的 planDismissKey：
   *  清单签名@关闭时回合号；同回合内容不变保持隐藏，待办更新或新回合起跑自动恢复）。 */
  dismissPlan(sessionId: string, signature: string): void;
  /** 手动关闭输入框上方的变更栏（记录当前清单签名；清单内容变化后自动恢复显示）。 */
  dismissChanges(sessionId: string, signature: string): void;
  /** 手动关闭输入框上方的影子 git 判拒行条（记录判拒签名；判拒真变化后自动恢复显示）。 */
  dismissShadowRefusal(sessionId: string, signature: string): void;
  /** 手动关闭输入框上方的「上下文超出模型窗口」行条（记录 窗口+占用桶 签名；
   *  状态解除（换大窗口模型 / 压缩完成）即清记忆 —— 之后再次超窗会重新提示）。 */
  dismissContextOverflow(sessionId: string, signature: string): void;
  /** 手动关闭输入框上方的塔（Tower）行条（记录塔状态签名；塔真推进后自动恢复显示）。 */
  dismissTower(sessionId: string, signature: string): void;
  /** 手动关闭输入框上方的 Swarm 行条（记录 Swarm 态势签名；状态或消息推进后自动恢复显示）。 */
  dismissSwarm(sessionId: string, signature: string): void;
  /** 手动关闭输入框上方的后台任务行条（记录任务结构签名；任务集合/状态真变化后自动恢复显示）。 */
  dismissBackgroundRail(sessionId: string, signature: string): void;
  /** 手动关闭输入框上方的 Workflow 行条（记录工作流态势签名；任一工作流有真进展后
   *  自动恢复显示）。`signature` 传空串 = 撤销隐藏（删键，不记空串）。 */
  dismissWorkflowRail(sessionId: string, signature: string): void;
  /** 请求展开该会话的模型选择器（超窗行条「换大模型」快捷入口）。 */
  requestModelPicker(sessionId: string): void;
  /** 触发该会话变更清单重取（接受/回退后调用；所有 useChangedFiles 实例同步刷新）。 */
  refreshSessionChanges(sessionId: string): void;
  /** 在变更 diff 的某行添加批注（line=0 表示文件级）。 */
  addDiffComment(sessionId: string, path: string, line: number, body: string): void;
  /** 删除单条 diff 批注。 */
  deleteDiffComment(sessionId: string, id: string): void;
  /** 批注成功进入发送管线/队列后标记为已发送。 */
  markDiffCommentsSent(sessionId: string, ids: string[]): void;
  /** 清除某文件已发送的批注（保留未发送批注）。 */
  clearSentDiffComments(sessionId: string, path: string): void;
  /** AI 正文文件 chip 点击 → 右侧 files tab 打开该文件预览（仅 work 会话；相对路径按 cwd 拼绝对）。 */
  requestFilePreview(sessionId: string, rawPath: string, line?: number): Promise<SessionFileResolution>;
  /** 编辑工具卡点击 → 右侧 changes tab 打开该文件 diff（仅 work 会话；相对路径按 cwd 拼绝对）。 */
  requestChangePreview(sessionId: string, rawPath: string, line?: number): void;
  requestTurnChangePreview(sessionId: string, messageId: string, rawPath: string): void;
  /** 登记一次工作区文件变更（FileTree 删除/改名/移动成功后调用）。
   *  WorkspacePanel 消费：命中已打开文件时关预览 / 迁移路径 / 触发失效探针。 */
  pushFsEvent(sessionId: string, ev: Omit<FsPathEvent, 'nonce'>): void;
  /** 取走并清空该会话待消费的文件变更事件（消费即清，避免重复处理）。 */
  consumeFsEvents(sessionId: string): FsPathEvent[];
  /** 把某路径（dir=true 时含其整个子树）的预览快照键迁移到新路径——
   *  重命名/移动已打开文件时保住未保存草稿，而不是误判成「文件已删除」。 */
  moveFilePreviewView(
    sessionId: string,
    oldPath: string,
    newPath: string,
    dir: boolean,
    pathOpts?: CanonicalPathOptions,
  ): void;
  forkToEngine(id: string, engine: SessionMeta['engine'], opts?: EngineSwitchOptions): Promise<void>;
  /** 切引擎统一入口：先纯测量预检，再决定直接切 / 弹决策框。UI 只应调这个。 */
  beginEngineSwitch(id: string, engine: SessionMeta['engine'], opts?: EngineSwitchOptions): Promise<void>;
  /** 关闭「历史超出目标窗口」决策框（用户取消：不 fork、不建会话）。 */
  closeEngineSwitchOver(): void;
  /** 决策框选「正文全留」：正文/工具标题全带、工具输出按目标窗口从新往旧回填
   *（切点由主进程按预检同一个函数算）。用户显式选定，同样清决策态。 */
  confirmEngineSwitchKeepProse(): Promise<void>;
  compactSession(sessionId?: string): Promise<void>;
  sendPrompt(text: string, attachments?: string[], selections?: ChatSelection[], xagentDispatch?: XAgentDispatchSpec): Promise<void>;
  sendPromptTo(
    sessionId: string,
    text: string,
    attachments?: string[],
    enginePrefix?: string,
    selections?: ChatSelection[],
    webDebugCard?: WebDebugCard,
    origin?: PromptOrigin,
    ack?: 'dispatch',
    xagentDispatch?: XAgentDispatchSpec,
    sessionLinks?: SessionLinkDraftItem[],
    raceHandoffEligible?: boolean,
  ): Promise<void>;
  addSelection(sessionId: string, sel: ChatSelection): void;
  removeSelection(sessionId: string, id: string): void;
  clearSelections(sessionId: string): void;
  cancel(source?: 'shortcut-ctrl-k' | 'unspecified'): Promise<void>;
  cancelSession(
    sessionId: string,
    source?: 'composer-button' | 'shortcut-ctrl-k' | 'sidechat' | 'mission-card' | 'goal-delete' | 'unspecified',
  ): Promise<void>;
  /** 仅取消当前错误自动重试链（不触达普通停止按钮的 goal pause 等语义）。 */
  cancelTurnRetry(sessionId: string): Promise<void>;
  /** 跳过剩余等待倒计时，立即执行当前错误自动重试。 */
  retryTurnNow(sessionId: string): Promise<void>;
  /** 回退到某提问：主进程还原文件+截断持久化 → 本地截断消息 → 提问回填输入框。 */
  undoToMessage(sessionId: string, messageId: string): Promise<void>;
  /** 子代理配置生效进度（引擎 → 还在跑、挂起后会生效的会话数）。
   *  仅 codex（spawn 级配置）与 opencode/kimi（共享 server）会推送；
   *  缺省/0 = 无待生效。设置页据此显示一行状态。
   *  **omp 刻意不推送**：它的适配器不实现 `setSubagentModels`（角色模型经 spawn 级
   *  `--config` overlay 下发，非 adapter 方法，见 `@shared/engineCapabilities` 负锚点），
   *  主进程没有下发回执可报 → 三张表对 omp 恒缺省（0 / 无 evidence / 无 degraded），
   *  设置页按「无待生效」正常呈现。禁止为它造一条无源的 apply 行。 */
  subagentApply: PartialEngineMap<number>;
  /** 引擎内置/角色配置**最近一次下发的证据档**：ack = 引擎真回执（claude 的
   *  initialize 成功回执）；assumed = 引擎未回执/被拒，只算「已投递」。
   *  面板据此区分「确认生效」与「按投递处理」，不再把投递当生效。 */
  subagentApplyEvidence: PartialEngineMap<'ack' | 'assumed'>;
  /** 共享 server 引擎的降级标记：external = kimi 复用用户自跑的 web 实例（写不进去）；
   *  residual = 改回「跟随引擎默认」但引擎侧 [secondary_model] 仍在（仍绑旧模型，本端不清段）。
   *  有值时设置页改提示未应用，且不弹「已生效」；两端按成因给不同文案。 */
  subagentApplyDegraded: PartialEngineMap<'external' | 'residual'>;
  setSubagentApply(status: SubagentApplyStatus): void;

  /** targetSessionId 缺省 = activeSessionId；sidechat 等非激活会话的面板必须显式传入，
   *  否则会静默改到主会话（同 answerPermission 的 activeSessionId 陷阱）。 */
  setModel(modelId: string, targetSessionId?: string): Promise<void>;
  setSubagentModel(sessionId: string, slug: string, model: string): Promise<void>;
  /** 手动切换单条 Antigravity 会话绑定的账号槽位（跨组件挂载保活在途状态与 Toast 提示）。 */
  switchAntigravityAccount(sessionId: string, slot: AntigravityAccountSlotId): Promise<boolean>;
  /** 按 Codex Provider ID 懒加载该 Provider 的模型发现目录（纯浏览态，不改会话）。 */
  loadCodexProviderCatalog(
    providerId: string,
    force?: boolean,
  ): Promise<import('@shared/codexProvider').CodexProviderCatalog | null>;
  /** 会话级切换 Codex Provider 与目标模型（零回合直切；有历史经确认后重建线程带上下文）。 */
  switchSessionProvider(req: import('@shared/codexProvider').SwitchProviderRequest): Promise<boolean>;

  setMode(mode: PermissionMode, sessionId?: string): Promise<void>;
  /** 计划模式独立开关 — 与权限档正交；生效值由主进程返回后回写 meta/ui。 */
  setPlanMode(active: boolean, sessionId?: string): Promise<void>;
  /** 弹出「运行中切换设置」生效说明浮窗（非空即渲染，10s 自消 + 可手动关闭）。 */
  raiseSettingEffectNotice(
    engine: EngineId | undefined,
    item: SettingEffectItem,
    opts?: Pick<SettingEffectNotice, 'sessionId' | 'effect' | 'subagentOutcome' | 'pending'>,
  ): void;
  dismissSettingEffectNotice(): void;
  answerPermission(requestId: string, optionId?: string): Promise<void>;
  /** 看板卡面直批：对任意会话应答 permission/ask_user，不必先切入会话
   *  （sessionAnswerPermission IPC 本就按 sessionId 寻址）。note = 自定义
   *  文本回答（claude 权限卡 deny message 消费，见 ClaudeAdapter.answerPermission）。 */
  answerPermissionTo(sessionId: string, requestId: string, optionId?: string | string[], note?: string): Promise<void>;
  /** 提问卡自定义回答留档（Other: …）— 只在对应 ask_user 消息上补字段，不增删消息。 */
  noteAskUserAnswer(sessionId: string, requestId: string, note: string): void;
  /** planDoc 卡「按此计划实施」一次性落标：点过后按钮永久隐藏（随消息持久化）。 */
  markPlanImplemented(sessionId: string, messageId: string): void;
  /** 回到总控制台看板（关闭赛马全屏/会话视图）。 */
  openDashboard(): void;
  /** 看板「标记已读」：不切入会话地清除未读点（keepInterrupted=true 时保留「被打断」列身份）。 */
  markSessionRead(id: string, opts?: { keepInterrupted?: boolean }): Promise<void>;
  /** 看板「全部标记已读」：批量清除多个会话的未读点（保留 interrupted 与 updatedAt）。 */
  markSessionsRead(ids: string[]): Promise<void>;
  /** 错误卡一键重试：重发该会话最后一条用户提问（未水合时直接读持久化历史）。 */
  retryLast(sessionId: string): Promise<boolean>;
  /** 原生「继续生成」：以空 prompt 续跑失败回合（dsh `conversationContinuation`）。
   *  true = 引擎已受理；false = 不支持/不可续 —— 调用方回落 `sendPromptTo('继续')`。 */
  continueTurn(sessionId: string): Promise<boolean>;
  /** 卡面 steer：运行中注入指令（kimi KAP `prompts:steer` / codex 原生），
   *  不可注入降级排队（连同附件与选区一并入队，不丢内容），
   *  空闲/出错会话直接作为新提问发送。 */
  steerLive(
    sessionId: string,
    text: string,
    attachments?: string[],
    selections?: ChatSelection[],
    xagentDispatch?: XAgentDispatchSpec,
    sessionLinks?: SessionLinkDraftItem[],
  ): Promise<'steered' | 'queued' | 'sent' | 'blocked' | 'failed'>;
  /** 统一异步投递/排队入口：已归档阻止并提示；回合在途或队列非空 → 等待权威入队并弹提示；空闲且队空 → 等待引擎受理。
   *  所有非 Composer 面板/按钮/调试数据/批注/录制/diff 批注发往会话的入口均应走本方法。 */
  deliverOrQueuePrompt(
    sessionId: string,
    opts: import('./promptDelivery').DeliverPromptOptions,
  ): Promise<import('./promptDelivery').DeliverPromptOutcome>;
  enqueue(text: string, attachments?: string[], selections?: ChatSelection[], xagentDispatch?: XAgentDispatchSpec): void;
  /** Enqueue into a specific session（PermissionSheet 补充说明 / 定时任务忙碌插入 / 调试数据排队用）。
   *  extra.source='cron' 时队列项带 ⏰ 定时任务角标；返回 Promise<boolean> 供权威确认。 */
  enqueueTo(
    sessionId: string,
    text: string,
    attachments?: string[],
    selections?: ChatSelection[],
    extra?: import('./promptDelivery').EnqueueExtra,
  ): Promise<boolean>;
  removeQueued(sessionId: string, id: string): void;
  moveQueued(sessionId: string, from: number, to: number): void;
  steerQueued(sessionId: string, id: string): Promise<'steering' | 'moved' | 'head' | 'sent' | 'none'>;
  /** 撤回一条已被引擎受理、尚未消费的 steer（「引导中」行的撤回图标）。
   *  · `'cancelled'` —— 已撤回：只清 `steering` 标记，**保留队列项在原位置**
   *    （之后按普通排队项在本回合结束后派发）；不删除、不回填输入框；
   *  · `'consumed'` —— 已进入当前回合，撤回失败：保持 `steering`，等
   *    user.echo / steer.confirmed 移除（不静默删除、不假装成功）；
   *  · `'unsupported' | 'unknown'` —— 撤回通道不可用/无法判定：同样保持 `steering`；
   *  · `'none'` —— 队列里已无该项（已被消费/删除），不做任何变更。 */
  cancelSteer(sessionId: string, id: string): Promise<SteerCancelResult | 'none'>;
  setGoal(objective: string, attachments?: string[]): Promise<void>;
  /** 面向指定会话的 goal 提交（队列派发用；setGoal 是 activeSession 便捷入口）；返回权威结果避免调用方猜状态。 */
  setGoalTo(sessionId: string, objective: string, attachments?: string[]): Promise<'sent' | 'failed'>;
  controlGoal(action: GoalControlAction, sessionId?: string): Promise<void>;
  /** 原生 swarm 开关（仅 capabilities.swarm 会话，kimi KAP）。 */
  setSwarm(sessionId: string, active: boolean): Promise<void>;
  /** 原生塔开关（仅 capabilities.tower 会话，kimi KAP）。失败**不回滚静默**：
   *  塔按对话隔离，实验开关、装配、状态归属等失败原因要如实告知。 */
  setTower(sessionId: string, active: boolean, base?: string): Promise<void>;
  /** 塔快照补拉（会话水合 / 切会话 / 展开看板）。返回最新快照并落 store。 */
  refreshTower(sessionId: string): Promise<void>;
  /** Antigravity Swarm 快照补拉（会话水合 / 切会话 / 展开看板）。返回最新快照并落 store。 */
  refreshSwarm(sessionId: string, opts?: { surfaceError?: boolean }): Promise<void>;
  renameSession(id: string, title: string): Promise<void>;
  /** 置顶/取消置顶：置顶到侧栏「置顶对话」分组（纯展示态）。 */
  pinSession(id: string, pinned: boolean): Promise<void>;
  /** 锁定/解锁对话：锁定时禁止归档，必须解锁后才能归档（纯展示态）。 */
  lockSession(id: string, locked: boolean): Promise<void>;
  /** 归档/还原：仅影响侧栏展示，数据与引擎会话全保留（区别于删除）。 */
  archiveSession(id: string, archived: boolean): Promise<void>;
  /** worktreeForce：worktree 会话删除确认框已确认丢弃未提交改动后的重试。 */
  deleteSession(id: string, opts?: { worktreeForce?: boolean }): Promise<void>;
  /** 删除会话入口（worktree 感知）：worktree 会话先 precheck —— 脏/分支有提交
   *  弹确认框，全干净或 precheck 不可用（竞态/失败）走普通删除流。 */
  requestDeleteSession(id: string): Promise<void>;
  /** worktree 删除确认框动作：dirty → 带 worktreeForce 重试；仅保留分支提示 → 普通删除。 */
  confirmWorktreeDelete(): Promise<void>;
  closeWorktreeDeleteConfirm(): void;
  /** worktree 合流面板开关（chip / 侧栏行 / 删除确认框链接共用入口）。 */
  openWorktreeMerge(sessionId: string): void;
  closeWorktreeMerge(): void;
  /** 合流动作失败上/下常驻卡（见 worktreeMergeActionError）。 */
  setWorktreeMergeActionError(sessionId: string, msg: string): void;
  clearWorktreeMergeActionError(sessionId: string): void;
  /** 轻量 Git 收口弹窗控制（含与合流面板的原子交接）。 */
  openGitCommitDialog(req: { sessionId: string; mode?: 'commit' | 'push'; returnToMerge?: boolean }): void;
  closeGitCommitDialog(): void;
  openCommitFromMerge(sessionId: string): void;
  returnFromCommitToMerge(sessionId: string): void;
  setGitCommitBusy(busy: boolean): void;
  setGitPushError(sessionId: string, results: GitPushRepoResult[]): void;
  clearGitPushError(sessionId: string): void;
  /** 拉取待合流汇总表：无条件执行（侧栏分支图标默认高亮需要数据）——内部
   *  在途去重 + 尾随补拉，各触发点（启动/回合收尾/合流面板动作/筛选开关）
   *  可放心连发。 */
  refreshWorktreePending(): Promise<void>;
  /** 程序化快速提交后递增 nonce（MergeBar 重拉 precheck 用）。 */
  bumpWorktreeDirty(): void;
  loadCron(): Promise<void>;
  saveCron(task: CronTask): Promise<void>;
  deleteCron(id: string): Promise<void>;
  runCronNow(id: string, onlySessionIds?: string[]): Promise<void>;
  /** 多目标任务运行记录：启动首拉（之后靠 onCronRunsChanged 全量替换保鲜）。 */
  loadCronRuns(): Promise<void>;
  /** 温和取消一个进行中的 run：不杀在途回合，只停后续目标的派发。 */
  cancelCronRun(runId: string): Promise<void>;
  /** 从对话菜单进入：打开定时任务面板并预绑定到该会话（新建态）。 */
  openCronForSession(sessionId: string): void;
  /** 从对话菜单进入：打开定时任务面板并只展示绑定该会话的任务列表（无任务也弹窗，空态告知）。 */
  openCronListForSession(sessionId: string): void;
  /** 从面板编辑态进入：打开定时任务面板并载入该任务（编辑态）。 */
  openCronEdit(task: CronTask): void;
  /** 「定时任务去向」rail 表态：主进程原子批处理（候选归属校验 + 迁移 + 落定），返回剩余与跳过原因。 */
  actCronRail(sessionId: string, decision: CronRailDecision): Promise<CronRailActResult>;
}

/** 右侧内嵌终端 tab（渲染进程侧台账；PTY 由主进程按 id 管理）。 */
export interface TerminalTab {
  id: string;
  cwd: string;
}

/** 右侧 dock 的会话级状态：开关 + 当前激活 tab（切会话恢复用，不落盘）。 */
export interface RightPanelState {
  open: boolean;
  activeTab: string;
}

/** 文件预览面板打开的文件（切会话恢复用；line 为 AI 链接带入的行号）。
 *  lineNonce = 行定位信号序号：同 path:line 重复点击也借此驱动 FilePreview 再跳。
 *  sourceSessionId = 解析上下文会话 id（如带独立 worktree 的 sidechat），用于预览内相对链接继续按分支根解析。 */
export interface WorkspaceFileView {
  path: string;
  line?: number;
  lineNonce?: number;
  sourceSessionId?: string;
}

/** 变更明细面板打开的 diff（external = 编辑工具卡点击打开，不受清单消失自动关闭）。 */
export interface WorkspaceDiffView {
  path: string;
  external: boolean;
  accepted?: boolean;
  line?: number;
  /** 仅单轮快照 diff 携带；缺省表示会话累计 diff。 */
  turn?: { messageId: string };
}

/** WorkspacePanel 的会话级视图状态：多开文件标签、收起状态与变更 diff 分别保留，
 *  切到其他 tab / 会话再回来时原样恢复（纯内存，不落盘）。 */
export interface WorkspacePanelView {
  /** 兼容字段：与当前激活的文件标签保持同步（无打开文件时为 null）。 */
  file?: WorkspaceFileView | null;
  /** 已打开的文件标签列表（点击文件常驻多开）。 */
  openFiles?: WorkspaceFileView[];
  /** 当前激活的文件路径（无打开文件时为 null）。 */
  activeFilePath?: string | null;
  /** 用户主动收起文件树（有打开文件时生效）。 */
  fileTreeCollapsed?: boolean;
  /** 用户主动收起变更列表（有打开 diff 时生效）。 */
  changesListCollapsed?: boolean;
  diff?: WorkspaceDiffView | null;
}

/** 文件预览/编辑器的查看模式。 */
export type FilePreviewMode = 'preview' | 'source' | 'edit';

/** 文件预览的跨挂载视图快照：至少保存查看模式；编辑中有未保存草稿时
 *  同时保存草稿与磁盘基线，切会话/折叠 dock 后重挂载可继续编辑。 */
export interface FilePreviewViewState {
  mode: FilePreviewMode;
  /** 用户显式切换确定的查看模式（区分于默认规则写入的 mode，避免旧 preview 快照抵消新默认）。 */
  modeExplicit?: boolean;
  /** 未保存草稿；与 baseline 不同才算 dirty。 */
  draft?: string;
  /** 草稿对应的磁盘基线（最近一次读盘/保存内容）。 */
  baseline?: string;
  /** 当前内容是否已按全量读取（大文件进入编辑前会读全量）。 */
  full?: boolean;
}

/** 工作区文件系统变更事件（FileTree 应用内操作 → WorkspacePanel 消费）。
 *  「已打开的文件被删/被改名」必须由操作方显式告知视图层——预览面板唯一的
 *  刷新驱动（reloadKey = 工具调用数|会话状态|变更 nonce）与右键删改无关，
 *  不告知就会一直显示已消失文件的幽灵内容。 */
export interface FsPathEvent {
  /** 单调递增，供消费方去重与触发探针。 */
  nonce: number;
  /** deleted = 目标已消失；moved = 目标被改名/移动（newPath 为新绝对路径）。 */
  kind: 'deleted' | 'moved';
  /** 被操作对象（改名/移动时是旧路径）。 */
  path: string;
  /** kind='moved' 时的新绝对路径。 */
  newPath?: string;
  /** 被操作对象是否为目录（决定是否需要按路径前缀做子树 rebase）。 */
  dir: boolean;
}

/** 输入框草稿中的附件（图片缩略图预览为 object URL，同页面切会话时仍有效）。 */
export interface DraftAttachment {
  path: string;
  name: string;
  isImage: boolean;
  /** 文件夹引用（影响胶囊图标：文件夹 vs `</>`）。 */
  dir?: boolean;
  preview?: string;
  /** 预览读盘失败（文件已删除/不可读）：灯箱据此显「图片不可用」，不再无限占位。 */
  previewFailed?: boolean;
}

export interface SubagentRow extends SubagentRole {
  /** 会话覆盖 ⊕ 全局角色后的当前生效模型（'inherit' = 跟随主线程）。 */
  effective: string;
}

/** requestFilePreview / 文件链接动作的结构化结果（失败不 reject，交给 UI 说明原因）。 */
export type FileLinkFailureReason = 'no-session' | 'not-work' | 'outside-workspace' | 'not-found' | 'resolve-failed';
export type SessionFileResolution =
  | { ok: true; path: string; meta: SessionMeta }
  | { ok: false; reason: FileLinkFailureReason; sessionId?: string; rawPath: string; detail?: string };

export type ChatSetFn = (
  partial: Partial<ChatState> | ((s: ChatState) => Partial<ChatState>),
) => void;
export type ChatGetFn = () => ChatState;
export type ChatSubscribeFn = (listener: (state: ChatState, prevState: ChatState) => void) => () => void;
