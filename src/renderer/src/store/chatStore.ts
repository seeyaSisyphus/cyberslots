/**
 * Chat store — 消息视图 = 主进程权威消息库（messageStore）的渲染侧投影：
 * 每条 EngineEvent 信封携带主进程折叠产出的 ops（@shared/messageOps），本 store
 * 只做 applyOpsTolerant 应用与 UI 副作用（状态/队列/用量），不再折叠、不再落盘。
 */

import { create } from 'zustand';

import { useRaceStore } from './raceStore';
// 瞬态操作反馈统一出口（契约 306）：失败/回执这类**一次性 UI 反馈**绝不落消息流，
// 一律走全局轻量 Toast（严禁 announceSystem → sessionAppendNote 持久化落盘）。
import { showToast } from './toastStore';
// 非 hook 取词（store 内没有 React 上下文）：i18n.ts 反向 import 本 store 的
// useChatStore.getState()，但只在 translate() 调用时读取 —— 初始化期互不触碰，
// 循环 import 安全；本文件不新增任何顶层 useChatStore 依赖。
import { translate } from '../i18n';

import { AUTOMATED_PROMPT_BLOCKED, planModeSupported } from '@shared/types';
import { cleanGoalObjective } from '@shared/goal';
import type {
  AnnotationSelection,
  AppSettings,
  BrowserPanelState,
  ComputerPanelState,
  ChatSelection,
  CodexCatalogModel,
  CompatAuditSnapshot,
  ContextFallbackRule,
  CronRailDecision,
  CronRun,
  CronTask,
  DiffComment,
  DshCatalog,
  KimiConfigModel,
  EngineConfigsSnapshot,
  EngineEvent,
  EngineEventEnvelope,
  EngineId,
  EngineSwitchOptions,
  EngineSwitchPlan,
  GoalControlAction,
  GoalInfo,
  OpencodeCatalog,
  OmpCatalog,
  PermissionMode,
  PromptOrigin,
  QueuedMessage,
  SessionMeta,
  ShadowRefusal,
  SlashCommandInfo,
  SubagentApplyStatus,
  SubagentRole,
  SubagentTranscriptEntry,
  TowerSnapshot,
  ToolCallContent,
  ToolCallStatus,
  TurnRetryViewState,
  KimiCatalogModel,
  UnifiedMessage,
  WebDebugCard,
  WorkspaceInfo,
} from '@shared/types';
import type { CronRailActResult, SessionCreateRequest, SessionWorkspaceUpdateRequest, OpenerAvailability, WorktreeDeletePrecheck, WorktreePendingSummary } from '@shared/ipc';
import type { BackgroundTaskSnapshot } from '@shared/backgroundTask';
import type { SettingsWritePatch } from '@shared/remote';
import { subagentCapability } from '@shared/subagentCapabilities';
import { normalizeSubagentApplyStatus, shouldAnnounceSubagentApply } from '@shared/subagentApply';
import { mergedSubagentRoles } from '@shared/subagentPresets';
import { isRaceActive, type RaceRole } from '@shared/race';
import { usageSeedFromMessages } from '@shared/usageSeed';
import { pendingQuestionInsertIndex } from '@shared/messageOrder';
import { buildRecordingSelectionText } from '@shared/selectionChips';
import { parseDismissedSignatures, serializeDismissedSignatures } from '@shared/dismissedRails';
import { isContextOverflow } from '@shared/contextWindowNotice';
import type { WebAnnotation, WebAnnotationEvent, WebDownloadEvent, WebDownloadItem, WebErrorReport, WebExternalAnnotationPayload, WebRecordingStep, WebShortcutEvent, WebViewState } from '@shared/webBrowser';
import { pathBaseName, pathKey, sessionProjectKey } from '../workspaceContext';
import { ABS_PATH_RE, isPathInside } from '@shared/localLinks';
import { ATTACHMENT_IMAGE_RE, type ChipDraftSnapshot } from '../chipMarkers';
import {
  agyWindowThreshold,
  blockedEmailsOf,
  clearRateWindow,
  createRateWindow,
  pickAgyPreSwitchTarget,
  pickAgySwitchTarget,
  rateWindowLimited,
  recordRateWindowHit,
  type RateWindow,
} from '@shared/agyPolicy';
import { isAnnotationSelection, isCodeSelection, isRaceArtifactSelection, isTerminalSelection, serializeSelections, selectionRangeLabel } from '../selections';
import { resolveEffectiveEffort } from '../effort';
import { applyOpsTolerant, messagesDigest } from '@shared/messageOps';
import { buildRaceResultReport } from '@shared/raceResultReport';
import { rlog } from '../log/logger';
import { useTrustStore } from './trustStore';
import { gateWebSend, scanTextSensitive } from './webSendGateStore';
import { useWebAcceptStore } from './webAcceptStore';
import { useWebPasswordStore } from './webPasswordStore';
import { useWebPermissionStore } from './webPermissionStore';
import { useWebNotifyStore } from './webNotifyStore';

export interface SidebarFilter {
  sort: 'updated' | 'created';
  status: 'all' | 'running' | 'done' | 'awaiting' | 'error';
  unreadOnly: boolean;
  /** 仅看待合流：只留有待合流提交/未提交改动/冲突解决中的 worktree 隔离会话
   *  （数据源 worktreePending 汇总表，见 refreshWorktreePending 的事件驱动时机）。 */
  pendingMergeOnly: boolean;
}

export const DEFAULT_FILTER: SidebarFilter = { sort: 'updated', status: 'all', unreadOnly: false, pendingMergeOnly: false };

// 排队消息类型已上移到 @shared/types（preload/main IPC 共用），此处 re-export 保持旧 import 兼容。
export type { QueuedMessage };

/** 侧栏搜索面板开关的来源（只用于日志归因，绝不参与业务判断）。 */
export type SearchPanelCause = 'hotkey' | 'sidebar-button' | 'navigate' | 'reveal' | 'dialog';

export interface SessionUiState {
  messages: UnifiedMessage[];
  usage?: { used: number; size: number; costUsd?: number };
  models: { current: string; available: string[]; /** kimi KAP 目录元数据（展示名/档位/窗口）；非 kimi 引擎恒缺省。 */ catalog?: KimiCatalogModel[] };
  modes: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
  commands: SlashCommandInfo[];
  /** 引擎原生 swarm 模式状态（kimi KAP；swarm.update 推送，含自发退出）。 */
  swarm?: boolean;
  /** 引擎原生塔模式状态（kimi KAP；tower.update 推送，含引擎自发退出 /
   *  被别的会话接管让位）。 */
  tower?: boolean;
  /** 塔只读快照（tower.snapshot 推送 + 补拉）。会话级状态类数据，不落盘。 */
  towerSnapshot?: TowerSnapshot;
  /** 塔的实时在跑成员数（tower.members 推送）。**语言无关的计数真源** ——
   *  不用卡标题字面量判（标题经主进程 L() 本地化，按中文字面量匹配在英文界面
   *  下恒为 0，等于向用户撒谎）。 */
  towerRunning?: number;
  /** omp ACP 推送的 thinking 配置选项值域（off/auto + 精细档）；model = 该值域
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
  /** Timestamp of the latest engine event — drives the heartbeat indicator. */
  /** 子代理配置下发状态：pendingKey 存在 = 有改动待回合边界重启生效。 */
  subagents?: { pendingKey?: string; appliedKey?: string; degraded?: boolean; conflictEnv?: string; conflictActive?: boolean };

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
}

/** 运行中切换设置时，弹出生效说明浮窗的对象类型。 */
export type SettingEffectItem = 'model' | 'effort' | 'permission' | 'subagents';

export interface SettingEffectNotice {
  /** 每次切换自增，驱动 Toast 重置 5s 计时。 */
  id: number;
  engine: EngineId | undefined;
  item: SettingEffectItem;
}

interface ChatState {
  sessions: SessionMeta[];
  ui: Record<string, SessionUiState>;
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
  /** 切引擎预检判为「全量装不下」（tier==='over'）时的待决策项（非空即显示
   *  决策框）。此刻**尚未创建任何会话**：用户选「仅带最近 N 轮」才真正 fork，
   *  取消则原会话分毫未动（拒绝发生在副作用之前）。 */
  /** 预检超窗决策框的待定态。`opts` 必须一起存：用户可能在框里选「正文全留」
   *  /「最近 N 轮」，而 preset（dsh 模式）与 modelId/effort 一样要活到 fork
   *  —— 只存 sessionId/engine 会让这条路径静默丢掉用户选的模式。 */
  engineSwitchOver: { sessionId: string; engine: EngineId; plan: EngineSwitchPlan; opts?: EngineSwitchOptions } | null;
  settings: AppSettings | null;
  settingsOpen: boolean;
  /** 新用户首启欢迎层 / 「关于」页重放 / 全引擎未装横幅 共用开关。
   *  自动打开判定在 App.tsx 启动蒙层淡出处：!onboardingCompleted && 无会话。 */
  onboardingOpen: boolean;
  cronOpen: boolean;
  /** 「从对话菜单进入新建绑定任务」时记录的会话 id；关闭面板后清空。 */
  cronAttachSessionId: string | null;
  /** 「查看本会话定时任务」的列表过滤：非空则定时任务面板只显示该会话的任务；关闭面板后清空。 */
  cronListSessionId: string | null;
  /** 「从面板『编辑既有任务』」时暂存的草稿；打开面板后清空。 */
  cronEditTask: CronTask | null;
  /** 侧栏组头「批量任务」入口：打开定时任务面板并把新建表单预填为多目标
   *  绑定这批会话；打开面板后清空。 */
  cronPrefill: { sessionIds: string[] } | null;
  /** worktree 会话删除确认框（非空即显示）：precheck 命中脏工作区（丢弃确认 +
   *  force 重试）或分支有新增提交（保留提示）；删除完成后清空。 */
  worktreeDeleteConfirm: { sessionId: string; precheck: WorktreeDeletePrecheck } | null;
  /** worktree 合流面板（非空即显示）：按 sessionId 打开，打开即 mergePrecheck
   *  拉取实时状态 —— git 是唯一状态机，面板不持有自己的持久状态。 */
  worktreeMergeSessionId: string | null;
  /** 合流**动作执行**失败的常驻失败卡（sessionId → 消息+时间戳）：与 precheck 错误
   *  分级双轨——precheck 成功绝不清它（闪失根治）；仅「知道了」/「重试」/ 合流成功
   *  可清。内存级：面板重开保留，应用重启消失。 */
  worktreeMergeActionError: Record<string, { msg: string; ts: number }>;
  /** 「已归档会话」查看入口（模态）。 */
  archivedOpen: boolean;
  /** 用量统计视图（全屏覆盖层）。 */
  usageOpen: boolean;
  /** airspace 计数器：会伸进 dock「网页」原生 WebContentsView 区域的下拉菜单
   *  （rail 终端/外部打开、dock「+」/全部标签页）打开期间 +1，关闭/卸载 -1；
   *  WebBrowserPanel 隐藏链消费（>0 → webSetBounds(null) 隐藏网页），否则菜单
   *  被恒在 HTML 之上的原生 view 盖住（z-index 无救）。经 useAirspaceMenu 维护。 */
  dockMenuCount: number;
  /** 总控制台（Mission Control）看板 — 无活动会话时的首页视图。 */
  dashboardOpen: boolean;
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
  /** 回合级自动重试状态（turn.retry.* 事件驱动，瞬态不落盘）。 */
  turnRetry: Record<string, TurnRetryViewState | undefined>;
  /** 视觉转写进行中状态（主进程 vision.progress 事件驱动，瞬态不落盘）——
   *  消息流末尾据此显示「正在转写图片 done/total」而非干巴巴的 Working…。
   *  text/imageIndex：视觉模型流式输出的实时快照（第 imageIndex 张图已累计
   *  的完整文本，0 基），消息流末尾滚动预览（用户知情）。 */
  visionProgress: Record<
    string,
    | {
        done: number;
        total: number;
        startedAt: number;
        currentDone?: number;
        currentTotal?: number;
        historyDone?: number;
        historyTotal?: number;
        imageIndex?: number;
        text?: string;
      }
    | undefined
  >;
  /** 中止请求在途标记 — 点击停止后到引擎确认中断期间，按钮显示进行中态。 */
  cancelling: Record<string, boolean>;
  /** 提问回退事务进行中（按会话）：确认弹窗立即关闭，进度改为非阻塞角标；
   *  该会话在回退完成前禁止再次回退/直接投递，但允许切换到其他对话。 */
  undoing: Record<string, boolean>;
  /** 回退后待回填输入框的提问（nonce 驱动 Composer 侧 effect）。
   *  goal = 被回退的提问是 goal 发送的：回填时恢复目标模式，重发仍走 setGoal。 */
  composerDrafts: Record<string, { text: string; attachments?: string[]; selections?: ChatSelection[]; goal?: boolean; nonce: number } | undefined>;
  /**
   * 录制复核「放入输入框」的**追加载荷**（非破坏性）：文本插到当前光标、图片并进
   * 附件行；与 composerDrafts（整体回填，会覆盖现有草稿与胶囊）刻意分开 ——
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
  /** 网页调试模式：收窄对话区、扩大右侧 dock（收起侧栏 + 面板宽度拉满，纯内存）。
   *  面板宽度的记忆/恢复在 RightDock 侧（宽度状态局部于组件 + localStorage）。 */
  dockFocus: boolean;
  /** 进入网页调试模式前的侧栏折叠态（退出时按此恢复；null = 不在该模式）。 */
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
   *  按 **sessionId** 键控 —— 塔虽是工作区级单例，但行条是「持有塔的那个会话」
   *  的视图，与归属语义一致（不同于影子 git 判拒那种工作区级状态按会话键控的错配）。 */
  dismissedTower: Record<string, string | undefined>;
  /** 会话 → 「打开模型选择器」请求 nonce（超窗行条的「换大模型」快捷入口驱动
   *  ModelPicker 展开；消费即停在当前值，重复点击 +1 重开）。 */
  modelPickerRequests: Record<string, number | undefined>;
  /** 会话 → 变更清单手动刷新 nonce（接受/回退后 +1）；useChangedFiles 内部订阅，全实例同步重取。 */
  changesRefreshTick: Record<string, number>;
  /** 会话 → diff 行批注（评审意见 + 是否已发回 agent）。localStorage 持久。 */
  diffComments: Record<string, DiffComment[]>;
  /** 会话 → 待右侧打开的文件预览（AI 正文文件 chip 点击；nonce 驱动重复点击）。
   *  ChatView 只负责开 files tab（不清除），WorkspacePanel 消费后清除。 */
  pendingFilePreview: Record<string, { path: string; nonce: number; line?: number } | undefined>;
  /** 会话 → 待右侧变更面板打开的 diff（编辑工具卡点击；nonce 驱动重复点击）。
   *  ChatView 只负责开 changes tab（不清除），WorkspacePanel 消费后清除。 */
  pendingChangePreview: Record<string, { path: string; nonce: number } | undefined>;
  /** 会话 → 待 Composer 插入的文件引用（FileTree 右键「添加到对话」触发；Composer 消费后清除）。 */
  pendingComposerFiles: Record<string, Array<{ name: string; path: string; dir?: boolean }>>;
  /** 全局搜索命中后的高亮标记：sessionId + messageId + 搜索关键词。
   *  ChatView 据此滚动到目标消息并高亮匹配文本；消费后清空。 */
  searchHighlight: { sessionId: string; messageId?: string; query: string; nonce: number } | null;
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
  /** 导航期覆盖层清理（所有「切主视图」出口共用前置）：关闭设置/用量/归档/
   *  定时任务/侧栏搜索覆盖层与切号对话框、赛马配置与角色调校模态。
   *  只看板 dashboardOpen 不在此列 —— 它是主视图而非覆盖层，由调用方自管。 */
  closeNavigationOverlays: () => void;
  /** 导航到「新建会话」落地页的唯一出口（托盘新建会话 / Ctrl+N / 侧栏「新建会话」
   *  / 系统右键「通过 CyberSlots 打开」共用）：退出赛马全屏 + 关闭全部覆盖层，
   *  可选携带预选项目目标（project 传 null 表示显式清除）。 */
  openNewSession: (options?: { project?: { cwd: string; name: string } | null }) => void;
  /** 打开设置页（Ctrl+, 等入口共用）：先清掉其它覆盖层，防被 z-40 的定时任务/
   *  归档覆盖层盖住导致「快捷键没反应」。engine 传入时直达该引擎子页
   *  （对话内「去引擎设置修改」跳转用）。 */
  openSettings: (opts?: { engine?: EngineId }) => void;
  /** 一次性跳转目标：SettingsView 消费后即清（避免下次手动打开仍被拽走）。 */
  settingsFocusEngine: EngineId | null;
  clearSettingsFocusEngine: () => void;
  /** 响应系统右键/命令行打开文件夹：清空当前会话、聚焦新建页并预选目标项目。 */
  openExternalFolder: (folderPath: string) => void;
  /** codex model_catalog_json 目录（init 时读取，↻/选择器打开时刷新；模型/思考深度选择器用）。 */
  codexCatalog: CodexCatalogModel[];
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
  /** claude 自定义模型别名显示名（~/.claude settings env 推导；模型选择器用）。 */
  claudeModelLabels: Record<string, string> | null;
  /** 重读引擎配置快照并同步 codex 目录/默认档；返回快照供调用方复用（一次 IPC 两处受益）。
   *  force = 跳过主进程短 TTL 缓存（设置页显式刷新用）。 */
  refreshEngineConfigs(force?: boolean): Promise<EngineConfigsSnapshot>;
  /** 选择器展开等非显式场景的懒刷新：TTL 节流，避免每次展开都重读配置。 */
  maybeRefreshEngineConfigs(): Promise<void>;
  /** 各引擎本机可用性（CLI 安装/配置存在）：null = 尚未探测（不置灰）。
   *  引擎选择入口据此把未安装项置灰展示（可见不可选）。 */
  engineAvailability: Record<EngineId, boolean> | null;
  /** 「外部打开」程序的本机可用性（VS Code / Cursor / Antigravity / Git Bash）：
   *  null = 尚未探测（菜单先全显）；探测后菜单隐藏未安装项。 */
  openerAvailability: OpenerAvailability | null;
  /** opencode 模型目录（懒加载 — 首个 opencode 会话的选择器触发，
   *  来自 /config/providers；拉取会按需启动 opencode server）。 */
  opencodeCatalog: OpencodeCatalog | null;
  loadOpencodeCatalog(force?: boolean): Promise<void>;
  /** omp 模型目录（懒加载 — `omp models --json`，无凭据时为空目录）。 */
  ompCatalog: OmpCatalog | null;
  loadOmpCatalog(force?: boolean): Promise<void>;
  /** dsh 模型目录（懒加载 — 主进程读 DSH host 配置归一化，无凭据时为空目录）。 */
  dshCatalog: DshCatalog | null;
  /** dsh 目录拉取在途标记（源码树形态 dsh web 冷启动可达十几秒 — UI 据此显「读取中」）。 */
  dshCatalogLoading: boolean;
  loadDshCatalog(force?: boolean): Promise<void>;
  /** 引擎兼容性审计快照（未知事件/被拒方法/解析失败）— 齿轮小黄点
   *  与设置页诊断卡的数据源；null = 尚未拉取。 */
  compatAudit: CompatAuditSnapshot | null;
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
  removeWebRecordingStep(sessionId: string, stepId: string): void;
  /** 上移/下移一步（步骤顺序是语义的一部分：流程先后决定 AI 怎么理解）。 */
  moveWebRecordingStep(sessionId: string, stepId: string, delta: number): void;
  /** 交付：把步骤发给 agent 或放进输入框（attach 在途补齐全分辨率裁图）。 */
  /**
   * 交付录制：send 直接发送（忙碌转排队）；tochat 胶囊进输入框、备注/粘贴图走追加通道。
   * opts 来自停录复核弹层（均可空 —— 空备注等价旧的直接交付）。
   */
  deliverWebRecording(
    sessionId: string,
    mode: 'send' | 'tochat',
    opts?: { note?: string; attachments?: string[] },
  ): Promise<void>;
  /** 丢弃整个录制（清空主进程 + 渲染层）。 */
  discardWebRecording(sessionId: string): Promise<void>;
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
  /** 打开内置浏览器面板并（可选）导航；视图惰性创建。 */
  /** expand = Ctrl+Shift+点击终端链接：打开内置浏览器并同时进入放大模式。 */
  webOpenInPanel(sessionId: string, url?: string, expand?: boolean): Promise<void>;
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
  sendWebErrorReport(sessionId: string, opts?: { note?: string; attachments?: string[] }): Promise<boolean>;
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
  sessionWorkspaceUpdate(sessionId: string, members: string[] | undefined, opts?: { activeCwd?: string; workspaceId?: string }): Promise<{ ambiguous?: WorkspaceInfo[]; deferred?: boolean } | undefined>;
  /** 切换会话 active cwd（相对路径基准）。 */
  setSessionActiveRoot(sessionId: string, cwd: string): Promise<void>;
  createSession(req: SessionCreateRequest): Promise<void>;
  selectSession(id: string, opts?: { restoreRace?: boolean }): void;
  /** 系统通知点击 → 定位到该会话（主进程 session:activate 推送）。 */
  activateSessionFromNotification(sessionId: string): Promise<void>;
  /** 会话级思考深度：更新内存并持久化到 sessions.json（null = 清除，
   *  回落到引擎默认解析链）。新建默认/用户 picker/快捷键循环均走这里。 */
  setSessionEffort(sessionId: string, effort: string | null): void;
  hydrateSession(id: string, opts?: { force?: boolean }): void;
  /** 组件持有历史引用期间置 pin（MissionControl 卡片等只读面板），
   *  LRU 淘汰不得把这些会话卸下 —— 否则已挂载卡片看到 hydrated 回退 false
   *  会再次水合，形成 hydrate→evict 抖动循环。 */
  pinHistory(id: string): void;
  unpinHistory(id: string): void;
  forkSession(id: string): Promise<void>;
  /** 新建一个 sidechat 分支（总是 fork 新会话），返回分支会话 id。 */
  openSidechat(parentId: string): Promise<string>;
  /** 关 sidechat tab = 彻底清理：删除分支会话（引擎/消息/侧栏一并移除）。 */
  closeSidechat(branchId: string): Promise<void>;
  /** 新开一个内嵌终端 tab（cwd = 选定的工作区根目录），返回 tab id。 */
  addTerminal(sessionId: string, cwd: string): string;
  removeTerminal(sessionId: string, termId: string): void;
  toggleSidebar(): void;
  /** 网页调试模式开关：进入时收起侧栏（记住原折叠态），退出时按记忆恢复。 */
  toggleDockFocus(): void;
  /** 请求侧栏定位到指定会话（展开所在分组/分页/嵌套祖先并滚动到该行）。 */
  requestSidebarReveal(sessionId: string): void;
  /** 更新某会话右侧 dock 状态（只写补丁，保留未提及字段）。 */
  setRightPanel(sessionId: string, patch: Partial<RightPanelState>): void;
  /** 打开搜索 tab 的同时聚焦其输入框（Ctrl+Shift+F 信号，nonce 自增）。 */
  requestSearchFocus(): void;
  /** 更新某会话 WorkspacePanel 的视图状态（只写补丁，保留未提及字段）。 */
  setWorkspaceView(sessionId: string, patch: Partial<WorkspacePanelView>): void;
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
   *  状态解除后记忆即清，之后再次超窗会重新提示）。 */
  dismissContextOverflow(sessionId: string, signature: string): void;
  /** 手动关闭输入框上方的塔（Tower）行条（记录塔状态签名；塔真推进后自动恢复显示）。 */
  dismissTower(sessionId: string, signature: string): void;
  /** 手动关闭输入框上方的后台任务行条（记录任务结构签名；任务集合/状态真变化后自动恢复显示）。 */
  dismissBackgroundRail(sessionId: string, signature: string): void;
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
  requestChangePreview(sessionId: string, rawPath: string): void;
  /** 登记一次工作区文件变更（FileTree 删除/改名/移动成功后调用）。
   *  WorkspacePanel 消费：命中已打开文件时关预览 / 迁移路径 / 触发失效探针。 */
  pushFsEvent(sessionId: string, ev: Omit<FsPathEvent, 'nonce'>): void;
  /** 取走并清空该会话待消费的文件变更事件（消费即清，避免重复处理）。 */
  consumeFsEvents(sessionId: string): FsPathEvent[];
  /** 把某路径（dir=true 时含其整个子树）的预览快照键迁移到新路径——
   *  重命名/移动已打开文件时保住未保存草稿，而不是误判成「文件已删除」。 */
  moveFilePreviewView(sessionId: string, oldPath: string, newPath: string, dir: boolean): void;
  forkToEngine(id: string, engine: SessionMeta['engine'], opts?: EngineSwitchOptions): Promise<void>;
  /** 切引擎统一入口：先纯测量预检，再决定直接切 / 弹决策框。UI 只应调这个。 */
  beginEngineSwitch(id: string, engine: SessionMeta['engine'], opts?: EngineSwitchOptions): Promise<void>;
  /** 关闭「历史超出目标窗口」决策框（用户取消：不 fork、不建会话）。 */
  closeEngineSwitchOver(): void;
  /** 决策框选「正文全留」：正文/工具标题全带、工具输出按目标窗口从新往旧回填
   *（切点由主进程按预检同一个函数算）。用户显式选定，同样清决策态。 */
  confirmEngineSwitchKeepProse(): Promise<void>;
  compactSession(): Promise<void>;
  /** Antigravity 切号弹窗目标会话 id（null = 关闭）。低额/无额时自动置位。 */
  agySwitchFor: string | null;
  openAgySwitch(sessionId: string): void;
  closeAgySwitch(): void;
  /** 切换 Antigravity 账号（覆写 keyring）；continueSessionId 非空则切后自动发"继续"接回任务。 */
  switchAgyAccount(accountId: string, continueSessionId?: string): Promise<{ email: string }>;
  sendPrompt(text: string, attachments?: string[], selections?: ChatSelection[]): Promise<void>;
  sendPromptTo(
    sessionId: string,
    text: string,
    attachments?: string[],
    enginePrefix?: string,
    selections?: ChatSelection[],
    webDebugCard?: WebDebugCard,
    origin?: PromptOrigin,
  ): Promise<void>;
  /** 赛马结果汇报：向宿主对话发一条特殊 user 消息（UI 渲染为卡片），
   *  同时把完整赛马结果（最终方案 + 执行结果）发给引擎，使 AI 上下文
   *  包含赛马产物 —— 用户后续可直接就方案提问。 */
  sendRaceResult(
    sessionId: string,
    result: {
      raceId: string;
      prompt: string;
      finalPlan: string;
      version: number;
      delivered: boolean;
      overridden?: boolean;
      auditPassed: boolean;
      repairRound: number;
    },
  ): Promise<void>;
  addSelection(sessionId: string, sel: ChatSelection): void;
  removeSelection(sessionId: string, id: string): void;
  clearSelections(sessionId: string): void;
  cancel(): Promise<void>;
  cancelSession(sessionId: string): Promise<void>;
  /** 仅取消当前错误自动重试链（不触达普通停止按钮的 goal pause 等语义）。 */
  cancelTurnRetry(sessionId: string): Promise<void>;
  /** 仅跳过当前在途的历史图片转写（不中止本次附件转写，也不中止回合）。 */
  skipHistoryVision(sessionId: string): Promise<void>;
  /** 回退到某提问：主进程还原文件+截断持久化 → 本地截断消息 → 提问回填输入框。 */
  undoToMessage(sessionId: string, messageId: string): Promise<void>;
  /** 子代理配置生效进度（引擎 → 还在跑、挂起后会生效的会话数）。
   *  仅 codex/omp（spawn 级配置）与 opencode/kimi（共享 server）会推送；
   *  缺省/0 = 无待生效。设置页据此显示一行状态。
   *  **omp-rpc 刻意不推送**：它的适配器不实现 `setSubagentModels`（角色模型经 spawn 级
   *  `--config` overlay 下发，非 adapter 方法，见 `@shared/engineCapabilities` 负锚点），
   *  主进程没有下发回执可报 → 三张表对 omp-rpc 恒缺省（0 / 无 evidence / 无 degraded），
   *  设置页按「无待生效」正常呈现。禁止为它造一条无源的 apply 行。 */
  subagentApply: Partial<Record<EngineId, number>>;
  /** 引擎内置/角色配置**最近一次下发的证据档**：ack = 引擎真回执（claude 的
   *  initialize 成功回执）；assumed = 引擎未回执/被拒，只算「已投递」。
   *  面板据此区分「确认生效」与「按投递处理」，不再把投递当生效。 */
  subagentApplyEvidence: Partial<Record<EngineId, 'ack' | 'assumed'>>;
  /** 共享 server 引擎的降级标记：external = kimi 复用用户自跑的 web 实例（写不进去）；
   *  residual = 改回「跟随引擎默认」但引擎侧 [secondary_model] 删不掉（仍绑旧模型）。
   *  有值时设置页改提示未应用，且不弹「已生效」；两端按成因给不同文案。 */
  subagentApplyDegraded: Partial<Record<EngineId, 'external' | 'residual'>>;
  setSubagentApply(status: SubagentApplyStatus): void;

  /** targetSessionId 缺省 = activeSessionId；sidechat 等非激活会话的面板必须显式传入，
   *  否则会静默改到主会话（同 answerPermission 的 activeSessionId 陷阱）。 */
  setModel(modelId: string, targetSessionId?: string): Promise<void>;
  setSubagentModel(sessionId: string, slug: string, model: string): Promise<void>;

  setMode(mode: PermissionMode): Promise<void>;
  /** 计划模式独立开关 — 与权限档正交；生效值由主进程返回后回写 meta/ui。 */
  setPlanMode(active: boolean): Promise<void>;
  /** 弹出「运行中切换设置」生效说明浮窗（非空即渲染，5s 自消 + 可手动关闭）。 */
  raiseSettingEffectNotice(engine: EngineId | undefined, item: SettingEffectItem): void;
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
  /** 看板「标记已读」：不切入会话地清除未读点。 */
  markSessionRead(id: string): Promise<void>;
  /** 错误卡一键重试：重发该会话最后一条用户提问（未水合时直接读持久化历史）。 */
  retryLast(sessionId: string): Promise<boolean>;
  /** 卡面 steer：运行中注入指令（kimi KAP `prompts:steer` / codex 原生），
   *  不可注入降级排队（连同附件与选区一并入队，不丢内容），
   *  空闲/出错会话直接作为新提问发送。 */
  steerLive(
    sessionId: string,
    text: string,
    attachments?: string[],
    selections?: ChatSelection[],
  ): Promise<'steered' | 'queued' | 'sent'>;
  enqueue(text: string, attachments?: string[], selections?: ChatSelection[]): void;
  /** Enqueue into a specific session（PermissionSheet 补充说明 / 定时任务忙碌插入用）。
   *  extra.source='cron' 时队列项带 ⏰ 定时任务角标。 */
  enqueueTo(
    sessionId: string,
    text: string,
    attachments?: string[],
    selections?: ChatSelection[],
    extra?: Partial<Pick<QueuedMessage, 'id' | 'source' | 'cronTaskName' | 'goal'>>,
  ): void;
  removeQueued(sessionId: string, id: string): void;
  moveQueued(sessionId: string, from: number, to: number): void;
  steerQueued(sessionId: string, id: string): Promise<'steering' | 'moved' | 'head' | 'sent' | 'none'>;
  setGoal(objective: string, attachments?: string[]): Promise<void>;
  /** 面向指定会话的 goal 提交（队列派发用；setGoal 是 activeSession 便捷入口）。 */
  setGoalTo(sessionId: string, objective: string, attachments?: string[]): Promise<void>;
  controlGoal(action: GoalControlAction): Promise<void>;
  /** 原生 swarm 开关（仅 capabilities.swarm 会话，kimi KAP）。 */
  setSwarm(sessionId: string, active: boolean): Promise<void>;
  /** 原生塔开关（仅 capabilities.tower 会话，kimi KAP）。失败**不回滚静默**：
   *  塔是工作区级单例，四种失败原因要如实告知（见 TowerToggle 的错误分流）。 */
  setTower(sessionId: string, active: boolean, base?: string): Promise<void>;
  /** 塔快照补拉（会话水合 / 切会话 / 展开看板）。返回最新快照并落 store。 */
  refreshTower(sessionId: string): Promise<void>;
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
  /** 侧栏组头「批量任务」进入：打开定时任务面板并预填多目标绑定会话（新建态）。 */
  openCronBatch(sessionIds: string[]): void;
  /** 从对话菜单进入：打开定时任务面板并只展示绑定该会话的任务列表（无任务也弹窗，空态告知）。 */
  openCronListForSession(sessionId: string): void;
  /** 从面板编辑态进入：打开定时任务面板并载入该任务（编辑态）。 */
  openCronEdit(task: CronTask): void;
  /** 「定时任务去向」rail 表态：move=跟随迁移 / copy=复制一份 / keep=保持原样。
   *  主进程原子批处理（候选归属校验 + 迁移 + 落定），返回剩余与跳过原因。 */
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
 *  lineNonce = 行定位信号序号：同 path:line 重复点击也借此驱动 FilePreview 再跳。 */
export interface WorkspaceFileView {
  path: string;
  line?: number;
  lineNonce?: number;
}

/** 变更明细面板打开的 diff（external = 编辑工具卡点击打开，不受清单消失自动关闭）。 */
export interface WorkspaceDiffView {
  path: string;
  external: boolean;
  accepted?: boolean;
}

/** WorkspacePanel 的会话级视图状态：文件预览与变更 diff 分别保留，
 *  切到其他 tab / 会话再回来时原样恢复（纯内存，不落盘）。 */
export interface WorkspacePanelView {
  file?: WorkspaceFileView | null;
  diff?: WorkspaceDiffView | null;
}

/** 文件预览/编辑器的查看模式。 */
export type FilePreviewMode = 'preview' | 'source' | 'edit';

/** 文件预览的跨挂载视图快照：至少保存查看模式；编辑中有未保存草稿时
 *  同时保存草稿与磁盘基线，切会话/折叠 dock 后重挂载可继续编辑。 */
export interface FilePreviewViewState {
  mode: FilePreviewMode;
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

const emptyUi = (meta?: Pick<SessionMeta, 'permissionMode' | 'planMode'>): SessionUiState => ({
  messages: [],
  models: { current: '', available: [] },
  modes: { current: meta?.permissionMode ?? 'default', available: [], planMode: meta?.planMode === true },
  commands: [],
});

/** Seed the UI permission mode from persisted session metadata so the composer
 *  does not show "manual" before the first modes.update event arrives.
 *  planMode 同理补种（ui 未置真且 meta 为真时种入，不反向清除）。 */
function seedMetaMode(ui: SessionUiState | undefined, meta: SessionMeta | undefined): SessionUiState {
  const base = ui ?? emptyUi(meta);
  if (!meta) return base;
  let modes = base.modes;
  if (modes.current === 'default' && meta.permissionMode !== 'default') modes = { ...modes, current: meta.permissionMode };
  if (!modes.planMode && meta.planMode) modes = { ...modes, planMode: true };
  return modes === base.modes ? base : { ...base, modes };
}

/** 手动关闭待办条的 localStorage 键（按会话 id 键控，重启保留）。 */
const PLAN_DISMISS_KEY = 'cs.planDismissed';

/** 手动关闭行条的 localStorage 键（按会话 id 键控，重启保留）。 */
const CHANGES_DISMISS_KEY = 'cs.changesDismissed';
const SHADOW_DISMISS_KEY = 'cs.shadowRefusalDismissed';
/** 上下文超窗行条的关闭记忆键（同构于 cs.shadowRefusalDismissed）。 */
const CTX_OVERFLOW_DISMISS_KEY = 'cs.contextOverflowDismissed';
/** 塔（Tower）行条的关闭记忆键（同构；签名含 mission 状态，塔推进即复活）。 */
const TOWER_DISMISS_KEY = 'cs.towerDismissed';

/** 「已关闭行条签名」读取：解析/校验口径在 @shared/dismissedRails（双端唯一真源），
 *  这里只做 localStorage 读写（shared 不碰 DOM 全局，见 check-reuse 的 R2）。 */
function readDismissMap(key: string): Record<string, string | undefined> {
  try {
    return parseDismissedSignatures(localStorage.getItem(key));
  } catch {
    return {};
  }
}

function persistDismissMap(key: string, value: Record<string, string | undefined>): void {
  try {
    localStorage.setItem(key, serializeDismissedSignatures(value));
  } catch {
    // 存储不可用时静默降级 — 仅本次运行内生效。
  }
}

/** diff 行批注的 localStorage 键（按会话 id 键控；localStorage 大小有上限，
 *  仅保留 JSON 文本，长会话手动清理已发送批注即可）。 */
const DIFF_COMMENTS_KEY = 'cs.diffComments.v1';

function readDiffComments(): Record<string, DiffComment[]> {
  try {
    const raw = localStorage.getItem(DIFF_COMMENTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, DiffComment[]> = {};
    for (const [sessionId, list] of Object.entries(parsed)) {
      if (!Array.isArray(list)) continue;
      const comments: DiffComment[] = [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const c = item as Record<string, unknown>;
        if (typeof c.id !== 'string' || typeof c.path !== 'string' || typeof c.line !== 'number' || typeof c.body !== 'string') continue;
        comments.push({
          id: c.id,
          path: c.path,
          line: c.line,
          body: c.body,
          createdAt: typeof c.createdAt === 'number' ? c.createdAt : Date.now(),
          sentAt: typeof c.sentAt === 'number' ? c.sentAt : undefined,
        });
      }
      out[sessionId] = comments;
    }
    return out;
  } catch {
    return {};
  }
}

function persistDiffComments(value: Record<string, DiffComment[]>): void {
  try {
    localStorage.setItem(DIFF_COMMENTS_KEY, JSON.stringify(value));
  } catch {
    // 存储不可用时静默降级 — 仅本次运行内生效。
  }
}

const COLLAPSED_WORKSPACES_KEY = 'cs.collapsedWorkspaces';
const COLLAPSED_PROJECTS_KEY = 'cs.collapsedProjects';
const WS_COLLAPSED_KEY = 'cs.wsCollapsed';
const PROJ_COLLAPSED_KEY = 'cs.projCollapsed';

function readJsonMap<T>(key: string): Record<string, T> {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, T>) : {};
  } catch {
    return {};
  }
}

function persistJsonMap(key: string, val: Record<string, unknown>): void {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // 存储不可用时静默降级
  }
}
let unsubscribe: (() => void) | undefined;
/** fsEvents 的 nonce 发号器（模块级自增；消费方据此判「是否有新事件」）。 */
let fsEventNonce = 0;
/** 路径归一：去掉尾部斜杠、反斜杠折成正斜杠（Windows 分隔符混用；大小写另由
 *  调用方决定是否折叠）。store 与 WorkspacePanel 共用，避免判据两处各写一遍。 */
export function normPath(p: string): string {
  return p.replace(/[\\/]+$/, '').replace(/\\/g, '/');
}

/** 路径等价口径（Windows 不区分大小写、分隔符混用）。 */
export function pathKeyEq(a: string, b: string): boolean {
  return normPath(a).toLowerCase() === normPath(b).toLowerCase();
}

/** p 是否等于 dir 或位于 dir 之下（前端路径前缀判定，不解析 `..`）。 */
export function isSameOrUnder(p: string, dir: string): boolean {
  const k = normPath(p).toLowerCase();
  const d = normPath(dir).toLowerCase();
  return k === d || k.startsWith(`${d}/`);
}

/** 把 p 从 oldDir 之下重定位到 newDir 之下；不命中返回 null。
 *  - 比较一律走小写（Windows 路径不区分大小写），但**切片用原串**，返回的新路径
 *    保留磁盘上的真实大小写；
 *  - `dir=false` 只在 p 与 oldDir 等价时重定位（单文件改名）；
 *  - 结果的分隔符跟随 newDir —— 直接拼 `newDir + 剩余段` 会把
 *    `C:\Work\Lib` 与 `/a.ts` 拼成混用分隔符，后续字符串比较/落盘路径都不干净。 */
export function rebasePath(p: string, oldDir: string, newDir: string, dir: boolean): string | null {
  const k = normPath(p);
  const old = normPath(oldDir);
  const kl = k.toLowerCase();
  const ol = old.toLowerCase();
  if (kl === ol) return newDir;
  if (!dir || !kl.startsWith(`${ol}/`)) return null;
  const sep = newDir.includes('\\') ? '\\' : '/';
  return `${newDir}${sep}${k.slice(old.length + 1).split('/').join(sep)}`;
}
// worktreePending 汇总表拉取的在途/尾随标记（refreshWorktreePending 去重用，
// 模块级单例即可——store 本身单例，测试间由 finally 复位不留脏态）。
let worktreePendingInflight = false;
let worktreePendingQueued = false;
let unsubscribeCompat: (() => void) | undefined;
let browserUnsubscribe: (() => void) | undefined;
let computerUnsubscribe: (() => void) | undefined;
let webEventUnsubscribe: (() => void) | undefined;
let webAnnotationUnsubscribe: (() => void) | undefined;
let webRecordingUnsubscribe: (() => void) | undefined;
let webShortcutUnsubscribe: (() => void) | undefined;
let webDownloadUnsubscribe: (() => void) | undefined;
let webNotifyUnsubscribe: (() => void) | undefined;
let webPasswordAskUnsubscribe: (() => void) | undefined;
let webPermissionAskUnsubscribe: (() => void) | undefined;
let activateUnsubscribe: (() => void) | undefined;
let dshCatalogUnsubscribe: (() => void) | undefined;
let metasUnsubscribe: (() => void) | undefined;
let cronChangedUnsubscribe: (() => void) | undefined;
let cronRunsChangedUnsubscribe: (() => void) | undefined;
let settingsChangedUnsubscribe: (() => void) | undefined;
let subagentApplyUnsubscribe: (() => void) | undefined;
let truncatedUnsubscribe: (() => void) | undefined;
let planImplementedUnsubscribe: (() => void) | undefined;
let raceResultPatchedUnsubscribe: (() => void) | undefined;
let queuesSyncUnsubscribe: (() => void) | undefined;

/** loadOpencodeCatalog 的 in-flight 标记（模块级，不入 store）。 */
let opencodeCatalogLoading = false;

/** 会话类 IPC 的兜底超时：主进程卡口偶发无回应时，不再让 UI 永久停留在 creating。
 *  超时按各自 catch 路径复位 creating 并提示用户重试（不吞正常错误）。
 *  正常 IPC 返回后逻辑与原实现一致；错误照常上抛给 UI 提示。 */
const SESSION_IPC_TIMEOUT_MS = 60_000;
async function withIpcTimeout<T>(p: Promise<T>, label: string, ms: number = SESSION_IPC_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}执行超时，请重试`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** loadOmpCatalog 的 in-flight 标记（模块级，不入 store）。 */
let ompCatalogLoading = false;

/** refreshEngineConfigs 的 in-flight 去重（并发调用汇合到同一次 IPC）。 */
let engineConfigsRefresh: Promise<EngineConfigsSnapshot> | null = null;
/** 选择器展开触发的懒刷新节流 — 展开重读的意图是「改完 catalog 无需重启
 *  即可看到新模型」，60s 节流足够新，又不至于每次展开都卡主进程。 */
const ENGINE_CONFIGS_LAZY_TTL = 60_000;
let engineConfigsLazyAt = 0;

/** 用户主动点过停止的会话 — 下一个 turn.ended 不再自动派发排队消息/
 *  自动压缩（引擎的 stopReason 不统一：opencode 中止后仍报 end_turn，
 *  只看 stopReason 挡不住「点了停止任务还在跑」）。 */
const stopRequested = new Set<string>();

/**
 * 用户停止闩锁（sessionId）：**持久**记忆「这个会话刚被用户中止过」。
 *
 * 与 `stopRequested` 的区别是关键：后者在 turn.ended 里被 `delete` **消费掉**
 * （一次性），因此 turn.ended 之后的任何自动派发路径都已失忆 —— 实测缺陷：
 * 用户在「有排队消息」时点中止，排队的那条仍被自动发了出去。`queueDispatch`
 * 有 9 个调用点（turn.ended / session.dispatching 结束 / background timeout /
 * 重试链 / 回退补发 …），逐个补判据必漏，故改为在 `dispatchNextQueued` **单点**
 * 设闸。
 *
 * 置位：`cancelSession`（本进程用户停止）与 turn.ended 的 `userStopped` 盖章
 * （覆盖手机端 RPC 中止 —— 它不进本进程 stopRequested 账本）。
 * 解除：新回合起跑（turn.started）或用户再次主动发送 —— 与既有语义
 * 「排队消息保留在队列里，由用户自行删除或**下次回合后再续发**」一致。
 */
const userStopLatch = new Set<string>();
/** 停止后引擎长时间不确认收尾的看门狗（sessionId → timer）：超时恢复按钮并提示，
 *  防止 notify 型 cancel 返回后用户连点，也防止引擎彻底卡死时按钮永久锁死。 */
const cancelWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();
/** dispatchNextQueued 的空闲重试定时器（sessionId → timer）：队列已就绪但会话
 *  仍 sending/dispatching 时保留队首，等待这些瞬态结束再补发。 */
const queueDispatchTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** 自动压缩冷却：触发后 usage 未见明显下降（压缩后水位回推缺失/解析失败的
 *  通道）时跳过接下来 N 个回合，防连环触发；下降即解除。 */
const autoCompactGuard = new Map<string, { baselineUsed: number; skipTurns: number }>();
/** 手动切模型宽限台账（sessionId → 目标模型+时刻）：满窗降切（tryContextFallback）
 *  在宽限期内不得把用户刚显式选定的模型顶回去——否则手机端/桌面切到小窗口模型
 *  后下一个 usage.update 就被自动化切回，表象是「切换不生效」。桌面在选择器
 *  成功路径登记；手机端切换经 models.update 差分登记（引擎确认帧）。
 *  宽限只挡自动降切，不挡自动压缩之外的任何用户操作；过期自动化恢复。 */
const manualModelPicks = new Map<string, { modelId: string; at: number }>();
/** 手动切模型后压制满窗降切的宽限时长（15 分钟；用户可在此期间压缩或继续，
 *  超时后长任务续跑自动化恢复兜底）。 */
const MANUAL_PICK_FALLBACK_GRACE_MS = 15 * 60_000;

/** 每会话最近一次 turn.started 的回合号：用于识别迟到的旧回合 turn.ended
 *  （background 自发回合的 local turnId 可能小于当前回合），避免旧收尾
 *  把新回合的活动行锁进终态。
 *  前提：同一 adapter 内 turnId 单调递增（自发回合不早于 prompt 回合）；
 *  adapter 重启后 turnId 归 1，由新的 turn.started 覆盖。 */
const activityLatestTurn = new Map<string, number>();
/** noteActivity 的 set() 200ms 节流定时器（sessionId → timer）：侧栏
 *  lastActivity 更新频率上限 ~5 次/秒，消除每 delta 触发的副作用。 */
const activityThrottleTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** 节流窗口内最新待发标签（sessionId → label）：后到事件覆盖先到，
 *  避免工具标题/新正文段在窗口内被「首帧语义」丢弃。 */
const activityPendingLabels = new Map<string, string>();
/** 已进入终态、尚未起新回合的会话：丢弃迟到事件，防止旧活动行回填
 *  并遮住被打断列从消息尾扫出的新鲜 step。 */
const activityTerminalSessions = new Set<string>();
const ACTIVITY_THROTTLE_MS = 200;

/** 选中即预热的防抖 — 快速连点浏览会话时，只预热最终停留的那一个，
 *  否则每个途经会话都会拉起一个引擎进程（曾致侧栏一排 starting 转圈）。 */
let warmUpTimer: ReturnType<typeof setTimeout> | undefined;
const WARM_UP_DELAY = 400;

// ------------------------------------------------ renderer history residency

/** 渲染层常驻的完整历史条数上限。超出后把最久未触碰的闲置会话消息
 *  从内存卸下（保留 models/modes/bgPending 等轻量 UI 态），下次打开时
 *  再从 messages/<id>.json 水合 —— 功能不丢，内存不再随打开过的会话数
 *  线性增长。活跃/运行中/赛马/sidechat/有排队消息的会话不参与淘汰。 */
const MAX_RESIDENT_HISTORIES = 8;
/** 会话历史最近一次被使用/更新的时间（用于 LRU；不入 store，避免额外渲染）。 */
const historyTouchedAt = new Map<string, number>();
/**
 * 水合合并：主进程消息库是唯一权威，视图只是同一份折叠的展示侧。
 *
 * 规则（对应两类真实事故形态）：
 *  - 库中存在的 id：一律采用**库的副本** —— 视图可能持更旧的半截流式副本
 *    （引擎事件早于磁盘读取返回），不能反过来覆盖库；直接拼接还会把视图里
 *    位置更靠前的陈旧副本扰动全局次序。
 *  - 库中不存在的视图消息：`turnId === -1` 是渲染层本地构造的消息（发送在途的
 *    乐观气泡、goal 气泡、本地错误卡），尚未/永不落库，必须保留；其余（已盖了
 *    真实回合号、库里却没有）是主进程已截断/已删除的陈旧幽灵，必须丢弃。
 *    2026-09-23 实测：手机端回退后桌面视图仍留幽灵提问，用户点它回退即报
 *    「未找到该提问」（主进程 `undoToMessage` 按 id 找不到）。
 *  - 顺序 = 库顺序 + 保留的本地消息（乐观气泡只可能追加在尾部）。
 * dropped = 被丢弃的「库中已无」条数：>0 说明视图落后于库，但也可能是「刚
 * 落库、本次快照尚未包含」的在途消息（视图消息必来自库折叠的 ops，所以库中
 * 没有只可能是这两种），调用方据此补一次读取收口（见 hydrateSession）。
 */
export function mergeHydratedMessages(
  persisted: UnifiedMessage[],
  live: UnifiedMessage[],
): { messages: UnifiedMessage[]; dropped: number } {
  const persistedIds = new Set(persisted.map((m) => m.id));
  const keptLive = live.filter((m) => m.turnId === -1 && !persistedIds.has(m.id));
  const dropped = live.length - keptLive.length - live.filter((m) => persistedIds.has(m.id)).length;
  // 库空且视图全是本地消息时原样返回入参（新建会话首次水合，避免无谓重渲染）。
  if (persisted.length === 0 && keptLive.length === live.length) return { messages: live, dropped: 0 };
  return { messages: [...persisted, ...keptLive], dropped };
}

/** 跨端回退截断通知的视图应用（导出供测试直喂，与 applyEnvelope 同口径）。
 *
 *  视图无该会话：不凭空建条目（会话已删/从未打开）。
 *  **未水合的视图并非没有消息**：引擎事件经 mutateUi 照常进 ui.messages，只是
 *  还没拉过磁盘历史。旧实现在这里按 hydrated 直接 return，截断就永远落不到这
 *  份视图上 —— 另一端（手机）回退后，本端那条幽灵提问气泡一直留着，用户点它
 *  回退即得「未找到该提问」（2026-09-23 实测）。
 *  锚点不在视图（已截断 / 本端本地回退已自行截断）：幂等跳过。 */
export function applySessionMessagesTruncated(
  set: SetFn,
  get: GetFn,
  payload: { sessionId: string; messageId: string },
): void {
  const ui = get().ui[payload.sessionId];
  if (!ui) return;
  const idx = ui.messages.findIndex((m) => m.kind === 'user' && m.id === payload.messageId);
  // 回退 = 引擎会话被换新（主进程 close → 台账 reset）。即使本端视图里已找不到
  // 锚点（本端发起的回退已自行截断），也必须清掉后台任务台账与隐藏签名 ——
  // 否则旧引擎的幽灵任务会一直留在 rail 上，直到下一次新任务出现。
  mutateUi(set, payload.sessionId, (u) => ({
    ...u,
    backgroundTasks: undefined,
    backgroundRailDismissed: undefined,
    ...(idx >= 0 ? { messages: u.messages.slice(0, idx) } : {}),
  }));
}

/**
 * 投递期中止（`session.dispatchAborted`）的视图收敛：撤下那条**从未送达引擎**
 * 的乐观气泡，并把内容回填输入框（用户不丢字）。
 *
 * 为什么必须由主进程驱动：落库点在 `await runtime`（引擎冷启，实测可达 8s+）
 * **之后**，投递期被中止时 `appendUser()` 从未执行，而 `prompt()` 的取消分支
 * 此前静默 resolve —— 渲染层收不到任何失败信号，`sending` 又在 finally 里被清掉，
 * 气泡就此永驻成幽灵（用户点它的回退入口即报「未找到该提问」，库里根本没这条）。
 *
 * 与 `applySessionMessagesTruncated` 的区别：那条是「截断锚点及其之后全移除」，
 * 本条只移除**指定 id 这一条**（用户可能已经在它之后发了别的消息）。
 *
 * 回填走 `composerDrafts`（nonce 驱动、Composer 消费即清）——与回退成功后的
 * 回填同一条链路，图片附件/选区魔法贴的原位还原能力一并复用。
 * 找不到该 id（未水合视图 / 已被别的路径移除）时仍回填文本：用户输入不能丢。
 * 导出供测试直喂（与 applySessionMessagesTruncated 同口径）。
 */
export function applySessionDispatchAborted(
  set: SetFn,
  get: GetFn,
  payload: { sessionId: string; messageId?: string; origin: PromptOrigin },
): void {
  const { sessionId, messageId } = payload;
  // 用户来源才回填：cron/赛马等自动来源没有渲染层输入框草稿语义，回填会污染
  // 用户正在编辑的内容（它们的气泡由 announceUser 先落库，本就不产生幽灵）。
  if (payload.origin !== 'user') return;
  const ui = get().ui[sessionId];
  if (!ui) return;
  const target = messageId ? ui.messages.find((m) => m.kind === 'user' && m.id === messageId) : undefined;
  if (messageId) {
    mutateUi(set, sessionId, (u) => ({ ...u, messages: u.messages.filter((m) => m.id !== messageId) }));
  }
  if (!target || target.kind !== 'user') return;
  set((s) => ({
    composerDrafts: {
      ...s.composerDrafts,
      [sessionId]: {
        text: target.text,
        attachments: target.attachments,
        selections: target.selections,
        nonce: Date.now(),
      },
    },
  }));
}

/**
 * 主进程已就地改写赛马结果卡（人工放行的交付态翻案）→ 同步内存视图：
 * 按 id 原位替换该卡、按 `removedIds` 删除被去重的旧卡。
 *
 * **未水合的视图是 no-op**（同 `onSessionPlanImplemented` 范式）：视图里只有
 * 乐观残片，凭空插入会让卡片落在错误位置；后续水合自然带上权威版本。
 *
 * 为什么必须有这条回声：视图若停留在旧交付态，下一次 `turn.ended` 的 digest
 * 对账（`messagesDigest` 含 `text.length`）会判定分叉并强制重水合，把卡片翻回
 * 旧态 —— 那正是「人工放行后仍显示未交付」的活体复发路径。
 *
 * 导出供测试直喂（与 `applySessionMessagesTruncated` 同口径）。
 */
export function applyRaceResultPatched(
  set: SetFn,
  get: GetFn,
  payload: { sessionId: string; message: UnifiedMessage; removedIds?: string[] },
): void {
  const ui = get().ui[payload.sessionId];
  if (!ui?.hydrated) return;
  const drop = new Set(payload.removedIds ?? []);
  const hasTarget = ui.messages.some((m) => m.id === payload.message.id);
  if (!hasTarget && drop.size === 0) return;
  mutateUi(set, payload.sessionId, (u) => ({
    ...u,
    messages: u.messages
      .filter((m) => !drop.has(m.id))
      .map((m) => (m.id === payload.message.id ? payload.message : m)),
  }));
}

/** 有组件正在消费该会话消息的 pin 集合。MissionControl 卡片水合后必须
 *  pin 到卸载 —— 否则 evict 把 hydrated 清回 false 后，卡片 effect 会
 *  再次 hydrate，形成抖动循环（此前进入总控台 OOM 的根因）。 */
const pinnedHistories = new Set<string>();

function touchHistory(sessionId: string): void {
  historyTouchedAt.set(sessionId, Date.now());
}

function canEvictHistory(get: () => ChatState, sessionId: string): boolean {
  const s = get();
  if (s.activeSessionId === sessionId || pinnedHistories.has(sessionId)) return false;
  if (s.sending[sessionId] || s.dispatching[sessionId] || s.cancelling[sessionId] || s.undoing[sessionId]) return false;
  if (s.visionProgress[sessionId]) return false;
  const meta = s.sessions.find((m) => m.id === sessionId);
  if (!meta) return false;
  if (meta.status === 'running' || meta.status === 'starting' || meta.status === 'awaiting') return false;
  // 赛马角色会话与打开的 sidechat 分支属于活跃视图/编排参与者，不淘汰。
  if (meta.raceId || meta.sidechat) return false;
  if ((s.queues[sessionId]?.length ?? 0) > 0) return false;
  return true;
}

/** 淘汰闲置历史（纯内存卸下视图缓存）：消息权威在主进程 messageStore，
 *  下次打开经 sessionMessagesGet 重新水合即可，淘汰前无需任何落盘。 */
function evictSessionHistories(set: SetFn, get: GetFn): void {
  const state = get();
  const loaded = Object.keys(state.ui)
    .filter((id) => {
      const ui = state.ui[id];
      return !!ui?.hydrated && ui.messages.length > 0 && canEvictHistory(get, id);
    })
    .sort((a, b) => (historyTouchedAt.get(a) ?? 0) - (historyTouchedAt.get(b) ?? 0));
  if (loaded.length <= MAX_RESIDENT_HISTORIES) return;
  const evictIds = loaded.slice(0, loaded.length - MAX_RESIDENT_HISTORIES);
  for (const id of evictIds) {
    historyTouchedAt.delete(id);
  }
  set((s) => {
    let ui = s.ui;
    for (const id of evictIds) {
      const cur = ui[id];
      if (!cur?.hydrated) continue;
      ui = { ...ui, [id]: { ...cur, messages: [], hydrated: false } };
    }
    return ui === s.ui ? s : { ui };
  });
}

// ---------------------------------------------------------------- outbox

/** 排队队列落盘防抖（ms）— 变更频率低，短窗口足够，关闭时还有兜底 flush。 */
const OUTBOX_DEBOUNCE = 300;
let outboxTimer: ReturnType<typeof setTimeout> | undefined;

function flushOutboxPersist(get: () => ChatState): void {
  if (outboxTimer) {
    clearTimeout(outboxTimer);
    outboxTimer = undefined;
  }
  const outbox = get().queues;
  void window.cyberslots
    .outboxSave(outbox)
    .catch((err) => rlog.error('chat', 'outbox save failed', { sessions: Object.keys(outbox).length }, err));
}

/** 队列增删改后触发防抖落盘（重启恢复的唯一持久化通道）。 */
function scheduleOutboxPersist(get: () => ChatState): void {
  if (outboxTimer) return;
  outboxTimer = setTimeout(() => {
    outboxTimer = undefined;
    flushOutboxPersist(get);
  }, OUTBOX_DEBOUNCE);
}

// ---------------------------------------------------------------- 队列快照推送

/** 队列快照推送防抖（ms）— 手机端 synced 镜像实时同步通道（remote:queue-sync）。 */
const QUEUE_SYNC_DEBOUNCE = 150;
let queueSyncTimer: ReturnType<typeof setTimeout> | undefined;

/** 全量投影当前 queues → 主进程（转发手机 session.queued + 维护 getQueued 镜像）。
 *  桌面队列是唯一权威：本地增删改/拖拽/steer 确认/user.echo 移除/回合派发消费
 *  全部表现为 queues 变化，手机端据此替换 synced 镜像，实时感知桌面侧操作。 */
function flushQueueSync(get: () => ChatState): void {
  if (queueSyncTimer) {
    clearTimeout(queueSyncTimer);
    queueSyncTimer = undefined;
  }
  const entries = Object.entries(get().queues).map(([sessionId, items]) => ({
    sessionId,
    // 附件分类投影：图片只给张数（📷 徽标），文件引用路径保留给手机端魔法贴
    // 气泡/编辑回填切分——此前 imageCount 混计全附件，带文件胶囊的队列项会被误标为图片。
    items: items.map((q) => {
      const atts = q.attachments ?? [];
      const imgN = atts.filter((p) => ATTACHMENT_IMAGE_RE.test(p)).length;
      const fileAtts = atts.filter((p) => !ATTACHMENT_IMAGE_RE.test(p));
      return {
        id: q.id,
        text: q.text,
        imageCount: imgN > 0 ? imgN : undefined,
        fileAttachments: fileAtts.length > 0 ? fileAtts : undefined,
        steering: q.steering || undefined,
        goal: q.goal || undefined,
      };
    }),
  }));
  try {
    window.cyberslots.remoteQueueSync(entries);
  } catch {
    /* 推送失败静默（下次队列变更再推） */
  }
}

/** 队列变更后防抖推送快照（与 outbox 落盘同手法、更短窗口）。 */
function scheduleQueueSync(get: () => ChatState): void {
  if (queueSyncTimer) return;
  queueSyncTimer = setTimeout(() => {
    queueSyncTimer = undefined;
    flushQueueSync(get);
  }, QUEUE_SYNC_DEBOUNCE);
}

/** 会话级思考深度落盘串行链（快速连点/快捷键循环时保证最终选择最后落盘）。 */
const effortWriteChains = new Map<string, Promise<void>>();

function persistSessionEffort(sessionId: string, effort: string | undefined): void {
  const prev = effortWriteChains.get(sessionId) ?? Promise.resolve();
  const next = prev
    .then(() => window.cyberslots.sessionSetEffort(sessionId, effort ?? null))
    .catch((err) => {
      // 持久化失败不阻断 UI（本次运行内内存态仍生效）；记日志便于排查。
      rlog.error('chat', 'sessionSetEffort ipc failed', { sessionId }, err);
    });
  effortWriteChains.set(sessionId, next);
}

/** 右侧面板路径解析：相对路径按 cwd 的分隔符风格拼成绝对路径（绝对路径原样）。 */
function resolvePanelPath(cwd: string, rawPath: string): string {
  if (/^([a-zA-Z]:[\\/]|\/)/.test(rawPath)) return rawPath;
  const sep = cwd.includes('\\') ? '\\' : '/';
  const rel = rawPath.replace(/^\.[\\/]/, '').replace(/[\\/]/g, sep);
  return `${cwd.replace(/[\\/]+$/, '')}${sep}${rel}`;
}

/**
 * 批注消息模板（方案 §5.5）：header 恒英文（agent 面向），归属标注跟随界面语言。
 * external 站点整体改为「见批注」语义 — 禁止 agent 修改该站（它也改不了）。
 */
function buildWebAnnotationMessage(items: WebAnnotation[], zh: boolean): string {
  const ownershipTag = (a: WebAnnotation): string => {
    if (a.ownership === 'local') return zh ? '（工程本地）' : ' (project-local)';
    if (a.ownership === 'env') return zh ? '（工程环境 — 用户在该环境观察到问题）' : ' (project environment — issue observed there)';
    return '';
  };
  const allExternal = items.every((a) => a.ownership === 'external');
  const header = allExternal
    ? items.length > 1
      ? `Reference annotations (${items.length}) — do NOT modify these sites`
      : 'Reference annotation — do NOT modify this site'
    : items.length > 1
      ? `Browser annotations (${items.length}) — apply these changes`
      : 'Browser annotation — apply this change';
  const blocks = items.map((a, i) => {
    const L: string[] = [];
    if (items.length > 1) L.push(`## ${i + 1}`);
    L.push(`Request: ${a.instruction}`);
    if (a.selector) L.push(`Target: ${a.selector}`);
    if (a.componentPath) L.push(`Component: ${a.componentPath}`);
    if (a.framePath?.length) L.push(`Frame: ${a.framePath.join(' > ')}`);
    if (a.shadowPath?.length) L.push(`Shadow: ${a.shadowPath.join(' > ')}`);
    if (a.componentSource) L.push(`Source: ${a.componentSource}`);
    if (a.microApp?.name || a.microApp?.url) L.push(`MicroApp: ${a.microApp.name} (${a.microApp.url})`);
    L.push(`Page: ${a.title || a.url} — ${a.url}${ownershipTag(a)}`);
    L.push(`Viewport: ${a.viewport.width}×${a.viewport.height} @${a.viewport.dpr}x; Scroll: ${a.scroll.x},${a.scroll.y}`);
    if (a.selector || a.region) L.push(`Box: ${Math.round(a.box.x)},${Math.round(a.box.y)} ${Math.round(a.box.width)}×${Math.round(a.box.height)} (CSS px)`);
    if (a.elementText) L.push(`Text: ${a.elementText}`);
    if (a.styleSummary) L.push(`Style: ${a.styleSummary}`);
    if (a.frameStale) L.push(zh ? '⚠ 批注采集期间页面发生过热更新，元素信息可能与当前页面不符。' : '⚠ Page hot-reloaded while annotating; element info may not match the current page.');
    if (a.consoleErrors?.length) L.push(`Console errors:\n${a.consoleErrors.map((e) => `  - ${e}`).join('\n')}`);
    return L.join('\n');
  });
  return [header, '', ...blocks].join('\n\n');
}

/** 录制消息模板已下沉共享 selectionChips（输入框 tochat 交付与手机端同格式）：
 *  序列化格式唯一，严禁两端各写一份。 */
export { buildRecordingSelectionText as buildWebRecordingMessage } from '@shared/selectionChips';

/** 一键反馈报错消息模板：header 恒英文（agent 面向），归属标注跟随界面语言。 */
function buildWebErrorReportMessage(rep: WebErrorReport, zh: boolean): string {
  const tag = rep.ownership === 'local'
    ? (zh ? '（工程本地）' : ' (project-local)')
    : rep.ownership === 'env'
      ? (zh ? '（工程环境）' : ' (project environment)')
      : '';
  const L: string[] = ['Browser error report — investigate and fix', ''];
  L.push(`Page: ${rep.title || rep.url} — ${rep.url}${tag}`);
  L.push(`Viewport: ${rep.viewport.width}×${rep.viewport.height}`);
  if (rep.consoleErrors.length) {
    L.push('', `Console errors (latest ${rep.consoleErrors.length}):`, ...rep.consoleErrors.map((e) => `  - ${e}`));
  }
  if (rep.netErrors.length) {
    L.push('', `Network errors (latest ${rep.netErrors.length}):`, ...rep.netErrors.map((e) => `  - ${e}`));
  }
  return L.join('\n');
}

/**
 * 外部窗口批注消息模板（来源 2 无 CDP 降级形态，V1.5）：header 恒英文
 * （agent 面向），降级说明跟随界面语言。没有 DOM/selector —— 坐标为整窗
 * 截图像素，消息里明说；整窗截图作末位附件（全局上下文）。
 */
function buildExternalAnnotationMessage(payload: WebExternalAnnotationPayload, zh: boolean): string {
  const n = payload.items.length;
  const header = n > 1
    ? `External window annotations (${n}) — apply these changes`
    : 'External window annotation — apply this change';
  const L: string[] = [header, ''];
  L.push(`Window: ${payload.windowTitle}`);
  L.push(zh
    ? `说明: 外部浏览器截图批注（无 CDP 降级形态）—— 无 DOM/selector 信息，坐标为整窗截图像素（${payload.width}×${payload.height}）。`
    : `Note: external window screenshot annotations (degraded capture, no CDP) — no DOM/selector info; coordinates are pixels of the ${payload.width}×${payload.height} full-window screenshot.`);
  payload.items.forEach((it, i) => {
    L.push('', `## ${i + 1}`);
    L.push(`Request: ${it.instruction}`);
    // 相对位置描述：框中心在整窗截图上的百分比（与缩放/分辨率无关的粗定位）
    const cx = Math.round(((it.box.x + it.box.width / 2) / payload.width) * 100);
    const cy = Math.round(((it.box.y + it.box.height / 2) / payload.height) * 100);
    L.push(`Region: ${Math.round(it.box.x)},${Math.round(it.box.y)} ${Math.round(it.box.width)}×${Math.round(it.box.height)} px (≈${cx}% across, ${cy}% down)`);
  });
  return L.join('\n');
}

export const useChatStore = create<ChatState>((set, get) => ({
  sessions: [],
  ui: {},
  activeSessionId: null,
  creating: false,
  creatingEngine: null,
  creatingWorktree: false,
  engineSwitch: null,
  engineSwitchPlanning: null,
  engineSwitchOver: null,
  settings: null,
  settingsOpen: false,
  settingsFocusEngine: null,
  onboardingOpen: false,
  cronOpen: false,
  cronAttachSessionId: null,
  cronListSessionId: null,
  cronEditTask: null,
  cronPrefill: null,
  worktreeDeleteConfirm: null,
  worktreeMergeSessionId: null,
  worktreeMergeActionError: {},
  archivedOpen: false,
  usageOpen: false,
  dockMenuCount: 0,
  dashboardOpen: true,
  lastActivity: {},
  cronTasks: [],
  cronRuns: [],
  filter: DEFAULT_FILTER,
  worktreePending: {},
  worktreeDirtyNonce: 0,
  goals: {},
  efforts: {},
  settingEffectNotice: null,
  subagentApply: {},
  subagentApplyEvidence: {},
  subagentApplyDegraded: {},
  queues: {},
  selections: {},
  sending: {},
  dispatching: {},
  turnRetry: {},
  visionProgress: {},
  cancelling: {},
  undoing: {},
  composerDrafts: {},
  composerAppends: {},
  drafts: {},
  draftAttachments: {},
  draftSegments: {},
  sidebarCollapsed: localStorage.getItem('cs.sidebarCollapsed') === '1',
  collapsedWorkspaces: readJsonMap<boolean>(COLLAPSED_WORKSPACES_KEY),
  collapsedProjects: readJsonMap<boolean>(COLLAPSED_PROJECTS_KEY),
  wsCollapsed: localStorage.getItem(WS_COLLAPSED_KEY) === '1',
  projCollapsed: localStorage.getItem(PROJ_COLLAPSED_KEY) === '1',
  dockFocus: false,
  dockFocusSidebar: null,
  sidebarReveal: null,
  rightPanels: {},
  searchFocusTick: 0,
  workspaceViews: {},
  filePreviewViews: {},
  fsEvents: {},
  sidechats: {},
  terminals: {},
  planPreview: {},
  snoozedDecisions: {},
  planDismissed: readDismissMap(PLAN_DISMISS_KEY),
  dismissedChanges: readDismissMap(CHANGES_DISMISS_KEY),
  dismissedShadowRefusal: readDismissMap(SHADOW_DISMISS_KEY),
  dismissedContextOverflow: readDismissMap(CTX_OVERFLOW_DISMISS_KEY),
  dismissedTower: readDismissMap(TOWER_DISMISS_KEY),
  modelPickerRequests: {},
  changesRefreshTick: {},
  diffComments: readDiffComments(),
  pendingFilePreview: {},
  pendingChangePreview: {},
  pendingComposerFiles: {},
  searchHighlight: null,
  /** 侧栏搜索面板开关（Ctrl+F 快捷键驱动）。 */
  sidebarSearchOpen: false,
  externalProjectTarget: null,
  codexCatalog: [],
  codexDefaultEffort: undefined,
  codexDefaultModel: undefined,
  codexMultiAgentV2: undefined,
  codexMultiAgentCollab: undefined,
  codexAgentsEnabled: undefined,
  kimiModels: [],
  claudeModelLabels: null,
  opencodeCatalog: null,
  ompCatalog: null,
  dshCatalog: null,
  dshCatalogLoading: false,
  engineAvailability: null,
  openerAvailability: null,
  agySwitchFor: null,
  compatAudit: null,
  browser: { status: 'off', actions: [], acting: false },
  computer: { status: 'off', locked: false, actions: [], acting: false },
  webViews: {},
  webAnnotations: {},
  webRecordings: {},
  webShortcut: null,
  webDebugDrawerRequests: {},
  webDownloadDrawerRequests: {},
  webErrorReportRequests: {},
  webDownloads: {},

  /** 懒加载 opencode 模型目录（in-flight 去重；失败结果也缓存，避免风暴重试）。
   *
   *  **就绪判据（契约 173）**：失败 / 空 / **未就绪**（`settled === false`）的目录
   *  一律**不得**作为可用缓存短路后续拉取。opencode 的 provider 注册分两阶段
   *  （内置 models.dev 在 `pre`、用户配置的 provider 在 `post`），`/api/model` 会先给
   *  只有内置 provider 的残缺集 —— 若把它当就绪缓存，用户自加模型的思考深度档位
   *  （`effort.ts` 按目录条目取 `efforts`）会**整块消失**且**永不恢复**
   *  （2026-10-07 用户报障）。主进程侧同判据见 `OpencodeServerHost.getCatalog`，
   *  两处配合：主进程负责不自锁，渲染层负责不把残缺副本钉死。 */
  async loadOpencodeCatalog(force) {
    const cur = get().opencodeCatalog;
    const ready = cur != null && !cur.error && cur.models.length > 0 && cur.settled !== false;
    if (!force && (ready || opencodeCatalogLoading)) return;
    opencodeCatalogLoading = true;
    try {
      const catalog = await window.cyberslots.opencodeCatalogGet(force);
      set({ opencodeCatalog: catalog });
    } catch (err) {
      set({ opencodeCatalog: { models: [], defaults: {}, error: err instanceof Error ? err.message : String(err) } });
    } finally {
      opencodeCatalogLoading = false;
    }
  },

  /** 懒加载 omp 模型目录（in-flight 去重；失败结果也缓存，避免风暴重试）。
   *  若 catalog 不含当前 active session 的引擎 provider（如 codebuddy 引擎但
   *  catalog 里没有 codebuddy 模型 — 典型场景：fast --no-extensions 回退
   *  路径），自动 force=true 重拉 full 路径，确保运行时扩展模型可见。 */
  async loadOmpCatalog(force) {
    if (!force && (get().ompCatalog || ompCatalogLoading)) return;
    ompCatalogLoading = true;
    try {
      const catalog = await window.cyberslots.ompCatalogGet(force);
      set({ ompCatalog: catalog });
      // 自愈：catalog 里缺运行时扩展 → 强制重试一次 full 路径（不阻塞 UI）
      const activeEngine = (get().sessions ?? []).find((s) => s.id === get().activeSessionId)?.engine;
      // omp-rpc 共用同一份 omp 模型目录 / `ompCatalogGet` 端点，运行时扩展 provider
      // 自愈（codebuddy 等）对它同样适用，故一并触发。
      if (activeEngine === 'omp' || activeEngine === 'omp-rpc') {
        const knownRuntime = new Set(['codebuddy']);
        const seenProviders = new Set(catalog.models.map((m) => (m.provider || '').toLowerCase()));
        const missing = [...knownRuntime].filter((p) => !seenProviders.has(p));
        if (missing.length > 0 && !force) {
          ompCatalogLoading = false;
          void get().loadOmpCatalog(true);
          return;
        }
      }
    } catch (err) {
      set({ ompCatalog: { models: [], error: err instanceof Error ? err.message : String(err) } });
    } finally {
      ompCatalogLoading = false;
    }
  },

  /** 懒加载 dsh 模型目录（in-flight 去重）。失败/空目录不短路下次调用 —— 撞上
   *  dsh web 启动窗口（源码树形态冷启动十几秒）会拿到 error/空结果，必须允许
   *  后续调用重试自愈，否则本窗口内目录永久为空（设置页下拉只剩「跟随默认」）。 */
  async loadDshCatalog(force) {
    const cur = get().dshCatalog;
    // 就绪判据必须**同时**覆盖 models 与 presets：presets 是本轮新增字段，
    // 只看 models.length 会让「改动前已缓存过目录」的进程永不重拉 → 模式下拉恒空。
    const ready = cur != null && !cur.error && cur.models.length > 0 && cur.presets.length > 0;
    if (!force && (ready || get().dshCatalogLoading)) return;
    set({ dshCatalogLoading: true });
    try {
      const catalog = await window.cyberslots.dshCatalogGet(force);
      set({ dshCatalog: catalog });
    } catch (err) {
      // dsh 宿主拉取失败（最常见成因：源码树形态未构建 —— dsh web 子进程启动即退出）。
      // **仍给静态兜底清单**：主进程侧 DshCatalog.ts 已有同一份兜底，但只覆盖
      // 「server 还没起」分支；此处若不补，UI 会连模式胶囊都不渲染，用户只看到
      // 「某个控件莫名其妙不见了」这种无从排查的症状。
      const message = err instanceof Error ? err.message : String(err);
      set({
        dshCatalog: {
          models: [],
          presets: [
            // 不带 label：展示名走 @shared/dshPresets 按 id 解析，与动态清单同口径
            //（硬写 'Standard' 会让中文界面在兜底路径显示英文，见 DshCatalog 同处注释）。
            { id: 'standard' },
            { id: 'minimal' },
          ],
          error: message,
        },
      });
    } finally {
      set({ dshCatalogLoading: false });
    }
  },

  /** 配置文件是磁盘上的活物（主进程带短 TTL 缓存现读）— 这里是渲染层唯一的重读入口。 */
  async refreshEngineConfigs(force) {
    const applySnapshot = (snap: EngineConfigsSnapshot): EngineConfigsSnapshot => {
      set({
        codexCatalog: snap.codex.catalogModels ?? [],
        codexDefaultEffort: snap.codex.reasoningEffort,
        codexDefaultModel: snap.codex.model,
        codexMultiAgentV2: snap.codex.multiAgentV2,
        codexMultiAgentCollab: snap.codex.multiAgent,
        codexAgentsEnabled: snap.codex.agentsEnabled,
        kimiModels: (snap.kimi.providers ?? []).flatMap((p) => p.models),
        claudeModelLabels: snap.claude.modelLabels ?? null,
        // 可用性：opencode/omp/antigravity/claude 有真实 CLI 探测；kimi/codex 用配置存在性
        // 近似（装过并登录/初始化过才会有 config.toml）。
        engineAvailability: {
          kimi: snap.kimi.exists,
          codex: snap.codex.exists,
          opencode: snap.opencode.installed,
          omp: snap.omp.installed,
          // omp-rpc 与旧 omp **同一二进制**（`omp --mode rpc-ui`）→ 安装态取自 snap.omp
          // （readEngineConfigs 未为它单开一段；装没装 omp 即装没装 omp-rpc）。
          'omp-rpc': snap.omp.installed,
          antigravity: snap.antigravity.installed,
          claude: snap.claude.installed,
          // dsh 预览引擎：总开关（settings.dshEnabled，默认关）折叠进可用性，
          // 新建会话/赛马等入口统一置灰，无需逐入口判开关。
          dsh: !!get().settings?.dshEnabled && snap.dsh.installed,
        },
      });
      return snap;
    };
    // 显式 force 不走 in-flight 合并 — 设置页「刷新」必须拿到本次读取的新结果。
    if (force) {
      const snap = await window.cyberslots.engineConfigsGet(true);
      return applySnapshot(snap);
    }
    engineConfigsRefresh ??= window.cyberslots
      .engineConfigsGet(false)
      .then(applySnapshot)
      .finally(() => {
        engineConfigsRefresh = null;
      });
    return engineConfigsRefresh;
  },

  /** 选择器展开等非显式场景的懒刷新：TTL 内直接复用现有缓存（不发 IPC）。 */
  async maybeRefreshEngineConfigs() {
    const now = Date.now();
    if (now - engineConfigsLazyAt < ENGINE_CONFIGS_LAZY_TTL) return;
    engineConfigsLazyAt = now;
    try {
      await get().refreshEngineConfigs();
    } catch {
      // 失败同样进节流窗口，防止主进程忙/异常时每次展开都触发同步重读。
    }
  },

  async init() {
    let sessions: Awaited<ReturnType<typeof window.cyberslots.sessionList>>;
    let settings: Awaited<ReturnType<typeof window.cyberslots.settingsGet>>;
    let outbox: Record<string, QueuedMessage[]> = {};
    try {
      [sessions, settings, outbox] = await Promise.all([
        window.cyberslots.sessionList(),
        window.cyberslots.settingsGet(),
        window.cyberslots.outboxLoad(),
      ]);
    } catch (err) {
      rlog.error('app', 'store init failed (sessionList/settingsGet)', undefined, err);
      throw err;
    }
    // 会话级思考深度随 sessions.json 恢复：meta.effort → efforts 内存态，
    // 否则重启后 picker 会回落到引擎默认档（codex 线程档不跨进程保留）。
    const restoredEfforts: Record<string, string> = {};
    for (const m of sessions) if (m.effort) restoredEfforts[m.id] = m.effort;
    // 恢复排队队列（outbox）：清 steering —— 引擎进程已随上次运行退出，
    // 不会再有 user.echo 回显，留着会让条目永久卡「引导中」无法自动派发。
    const restoredQueues: Record<string, QueuedMessage[]> = {};
    for (const [sid, items] of Object.entries(outbox)) {
      if (items?.length) restoredQueues[sid] = items.map((q) => ({ ...q, steering: false }));
    }
    set({ sessions, settings, efforts: restoredEfforts, queues: restoredQueues });
    // 启动首拉待合流汇总表：侧栏分支图标默认高亮的数据源（后续靠回合收尾/
    // 合流面板动作/筛选开关事件驱动增量刷新，无轮询）。
    void get().refreshWorktreePending();
    // 启动恢复后全量推一次队列快照：预热主进程镜像（session.getQueued 拉取可用），
    // 并让重连后的手机立即拿到与 outbox 一致的 synced 镜像。
    flushQueueSync(get);
    rlog.info('app', 'store initialized', { sessions: sessions.length, language: settings.language });
    // 模型目录预加载 — codex/kimi 随 refreshEngineConfigs 读取；omp 走
    // `omp models --json`（纯 CLI，无副作用）；opencode 目录要起 serve
    // 进程，仅检测到已安装时才预加载，避免为从不使用的引擎白起进程。
    // claude/antigravity 是静态模型列表，无需目录。预加载后进入任何
    // 引擎的对话，模型选择器都无需再等首拉。
    void get().loadOmpCatalog();
    void get()
      .refreshEngineConfigs()
      .then(() => {
        if (get().engineAvailability?.opencode) void get().loadOpencodeCatalog();
        // dsh 目录走主进程 server 代理（懒启动；预热后设置页/选择器免等首拉），
        // 同为预览引擎，跟随可用性门控。
        if (get().engineAvailability?.dsh) void get().loadDshCatalog();
      })
      .catch(() => undefined);
    // 「外部打开」程序可用性 — 启动后探测一次，菜单据此隐藏未安装项。
    void window.cyberslots.openersDetect().then((a) => set({ openerAvailability: a })).catch(() => undefined);
    unsubscribe?.();
    unsubscribe = window.cyberslots.onEngineEvent((payload) => {
      // 主进程 16ms 合批后一次可能送来多个 envelope（兼容旧单条路径）。
      const envelopes = Array.isArray(payload) ? payload : [payload];
      // 同会话、同回合、同类型的连续 text/thinking delta 合并后再进 reducer：
      // 主进程每帧可送来几十个 token，合并能把 React/Zustand 的 set 与
      // MessageList 折叠次数从「每 token 一次」降到「每帧每个流片段一次」。
      for (const envelope of coalesceEngineEventEnvelopes(envelopes)) {
        applyEnvelope(set, get, envelope);
      }
    });
    // 队列快照推送：queues 任一会话变化（引用不等）即防抖广播。桌面队列的
    // 一切变更（含 remote.* 回写、cron 插入、user.echo 移除、派发消费）都换
    // 新数组，引用对比即可靠；手机端 synced 镜像据此实时跟随桌面。
    queuesSyncUnsubscribe?.();
    let prevQueues = get().queues;
    queuesSyncUnsubscribe = useChatStore.subscribe((s) => {
      if (s.queues === prevQueues) return;
      prevQueues = s.queues;
      scheduleQueueSync(get);
    });
    // 系统通知点击 → 定位到对应会话（主进程 session:activate 推送）。
    activateUnsubscribe?.();
    activateUnsubscribe = window.cyberslots.onSessionActivate((sessionId) => {
      void get().activateSessionFromNotification(sessionId);
    });
    // 主进程会话台账变更（手机远程新建/归档、cron 无头会话等）→ 直接应用
    // 随事件带来的全量列表。此前渲染层只在 init 拉一次，远程新建的对话要
    // 重启才出现在侧栏；后续版本改成防抖回拉，但隐藏到托盘时渲染层定时器
    // 会被后台节流，手机新建的会话仍可能很久才出现在桌面侧栏。
    metasUnsubscribe?.();
    metasUnsubscribe = window.cyberslots.onSessionMetasChanged((list) => {
      if (!list) return;
      const prev = get().sessions;
      // 内容未变不触发订阅者重渲染（每回合状态落盘都会推一次）。判据必须逐字段：
      // 改名/归档/置顶等展示态变更不刷 updatedAt，只比时间戳会把标题广播整表丢掉
      //（手机端自动命名的标题在桌面永远不生效，直到下一次无关活动）。
      if (sessionMetasEqual(prev, list)) return;
      set((s) => ({ sessions: list, efforts: seedEffortsFromMetas(s.efforts, list) }));
    });
    // 定时任务列表变更推送（主进程侧触发消耗：一次性任务自动停用/删除、
    // lastRunAt/lastResult 回写；手机远程编辑等）→ 直接应用全量列表。
    // 此前渲染层只在总控台/定时任务面板挂载时拉一次，任务执行完后总控台
    // cron 条会一直显示陈旧的「下次 即将触发」。
    cronChangedUnsubscribe?.();
    cronChangedUnsubscribe = window.cyberslots.onCronChanged((list) => {
      if (!Array.isArray(list)) return;
      set({ cronTasks: list });
    });
    // 多目标任务运行记录推送（run 创建/条目状态流转/温和取消）→ 直接应用全量
    // 列表（主进程按任务封顶 50 条）。启动首拉在下方 loadCronRuns。
    cronRunsChangedUnsubscribe?.();
    cronRunsChangedUnsubscribe =
      typeof window.cyberslots.onCronRunsChanged === 'function'
        ? window.cyberslots.onCronRunsChanged((runs) => {
            if (!Array.isArray(runs)) return;
            set({ cronRuns: runs });
          })
        : undefined;
    void get().loadCronRuns().catch(() => undefined);
    // 主进程侧设置变更（手机端 settings.update、主进程直写等非渲染层来源）→ 直接
    // 应用随事件带来的全量设置。此前渲染层只在初始化 / 自身写入时刷新，桌面拿着
    // 旧快照下次写设置（如引擎默认卡片）会把手机端刚改的 engineDefaults 覆盖回去。
    settingsChangedUnsubscribe?.();
    settingsChangedUnsubscribe = window.cyberslots.onSettingsChanged((next) => {
      if (!next) return;
      set({ settings: next });
    });
    // 子代理配置生效进度（主进程：codex/omp 挂起引擎、opencode/kimi 重启 server）。
    subagentApplyUnsubscribe?.();
    subagentApplyUnsubscribe =
      typeof window.cyberslots.onSubagentApplyStatus === 'function'
        ? window.cyberslots.onSubagentApplyStatus((status) => {
            // 载荷消毒走 @shared（与手机端同一份）：字段漂移时不把脏数据写进 store。
            const clean = normalizeSubagentApplyStatus(status);
            if (clean) get().setSubagentApply(clean);
          })
        : undefined;
    // 主进程侧回退完成（手机远程回退等不经渲染层的入口）→ 截断内存消息视图。
    // 磁盘由主进程权威库承载（回退即主进程截断），渲染层只同步视图、不再落盘；
    // 桌面本地回退已自行截断，这里按 messageId 找不到即幂等跳过。
    truncatedUnsubscribe?.();
    truncatedUnsubscribe = window.cyberslots.onSessionMessagesTruncated((payload) =>
      applySessionMessagesTruncated(set, get, payload),
    );
    // 手机端标记计划「已实施」（主进程直写磁盘后推送）→ 同步内存视图。
    // 桌面本地路径（markPlanImplemented action 经 IPC 落库后同样收此回声）幂等兼容。
    planImplementedUnsubscribe?.();
    planImplementedUnsubscribe = window.cyberslots.onSessionPlanImplemented(({ sessionId, messageId }) => {
      const ui = get().ui[sessionId];
      if (!ui?.hydrated) return;
      if (!ui.messages.some((m) => m.kind === 'text' && m.id === messageId && !m.planImplemented)) return;
      mutateUi(set, sessionId, (u) => ({
        ...u,
        messages: u.messages.map((m) => (m.kind === 'text' && m.id === messageId ? { ...m, planImplemented: true } : m)),
      }));
    });
    // 主进程已就地改写赛马结果卡（人工放行的交付态翻案）→ 同步内存视图：
    // 按 id 原位替换该卡、按 removedIds 删除被去重的旧卡。**未水合的视图是
    // no-op**（照上面 planImplemented 的范式）：视图里只有乐观残片，凭空插入
    // 会让卡片落在错误位置；后续水合自然带上权威版本。
    // 为什么必须有这条：视图若停留在旧交付态，下一次 turn.ended 的 digest 对账
    //（messagesDigest 含 text.length）会判定分叉并强制重水合，把卡片翻回旧态。
    raceResultPatchedUnsubscribe?.();
    raceResultPatchedUnsubscribe = window.cyberslots.onSessionRaceResultPatched((payload) =>
      applyRaceResultPatched(set, get, payload),
    );
    // dsh 目录失效重拉后的全量推送（provider 注册落位 / 用户改 dsh 配置）——
    // 直接覆盖内存目录，设置页下拉与选择器无需重开即补全。
    dshCatalogUnsubscribe?.();
    dshCatalogUnsubscribe = window.cyberslots.onDshCatalogUpdated((catalog) => set({ dshCatalog: catalog }));
    // 兼容性审计：启动时拉一次存量（主进程内存态），后续增量走推送。
    void window.cyberslots.compatAuditGet().then((snap) => set({ compatAudit: snap })).catch(() => undefined);
    unsubscribeCompat?.();
    unsubscribeCompat = window.cyberslots.onCompatAudit((snap) => set({ compatAudit: snap }));
    // 受管浏览器：订阅主进程全量推送；开关开着时补拉一次初始快照。
    browserUnsubscribe?.();
    browserUnsubscribe = window.cyberslots.onBrowserEvent((state) => set({ browser: state }));
    if (settings.browserUse.enabled) {
      void window.cyberslots.browserGetState().then((state) => set({ browser: state })).catch(() => undefined);
    }
    // 受管桌面：同 browser 模式 — computerEvent 全量推送 + 开关开着时补拉快照。
    computerUnsubscribe?.();
    computerUnsubscribe = window.cyberslots.onComputerEvent((state) => set({ computer: state }));
    if (settings.computerUse) {
      void window.cyberslots.computerGetState().then((state) => set({ computer: state })).catch(() => undefined);
    }
    // 内置浏览器：视图状态分桶推送 + 批注提交 + view 内白名单快捷键。
    webEventUnsubscribe?.();
    webEventUnsubscribe = window.cyberslots.onWebEvent((state) => {
      set((s) => {
        const prev = s.webViews[state.sessionId];
        const panel = s.rightPanels[state.sessionId];
        let rightPanels = s.rightPanels;
        // 弹出/回嵌联动右侧面板：弹出时收起，回嵌后重新展开（仅 web tab）。
        if (panel?.activeTab === 'web' && prev?.popped !== state.popped) {
          if (state.popped && panel.open) {
            rightPanels = { ...rightPanels, [state.sessionId]: { ...panel, open: false } };
          } else if (!state.popped && !panel.open && state.status !== 'off') {
            rightPanels = { ...rightPanels, [state.sessionId]: { ...panel, open: true } };
          }
        }
        return { webViews: { ...s.webViews, [state.sessionId]: state }, rightPanels };
      });
    });
    webAnnotationUnsubscribe?.();
    webAnnotationUnsubscribe = window.cyberslots.onWebAnnotation((evt) => {
      get().onWebAnnotationEvent(evt);
    });
    webRecordingUnsubscribe?.();
    webRecordingUnsubscribe = window.cyberslots.onWebRecordingEvent((evt) => {
      // 录制步骤**归属各自 tab**（主进程按活动 tab 持有清单）：切走瞬间的收口步
      // 属于后台 tab，不能混进当前展示的清单；切回该 tab 时由快照整体换源恢复。
      const activeTabId = get().webViews[evt.sessionId]?.activeTabId;
      if (activeTabId && evt.tabId && evt.tabId !== activeTabId) return;
      get().appendWebRecordingStep(evt.sessionId, evt.step, evt.index);
    });
    webDownloadUnsubscribe?.();
    webDownloadUnsubscribe = window.cyberslots.onWebDownloadEvent((evt) => {
      get().upsertWebDownload(evt);
    });
    // 网页通知（页面 Notification 经主世界注入层回传）：独立通道，**不进通知中心**。
    webNotifyUnsubscribe?.();
    webNotifyUnsubscribe = window.cyberslots.onWebNotify((evt) => {
      useWebNotifyStore.getState().push(evt);
    });
    webShortcutUnsubscribe?.();
    webShortcutUnsubscribe = window.cyberslots.onWebShortcut((e) => {
      // 「发送报错给 Agent」：与调试/下载同款分工——复核层只住主窗「网页」面板，
      // 弹出态面板可能未挂载，故登记请求并展开面板，由面板消费后弹出复核层。
      if (e.key === 'weberrorreport') {
        if (get().activeSessionId !== e.sessionId) {
          get().closeNavigationOverlays();
          get().selectSession(e.sessionId, { restoreRace: false });
        }
        set((s) => ({
          webErrorReportRequests: {
            ...s.webErrorReportRequests,
            [e.sessionId]: (s.webErrorReportRequests[e.sessionId] ?? 0) + 1,
          },
          rightPanels: {
            ...s.rightPanels,
            [e.sessionId]: {
              ...(s.rightPanels[e.sessionId] ?? { open: false, activeTab: 'files' as const }),
              open: true,
              activeTab: 'web',
            },
          },
        }));
        return;
      }
      // 「调试数据」同理：弹出态面板已收起、WebBrowserPanel 未挂载，等组件消费会落空。
      // 网页不回嵌——登记抽屉请求并展开右侧「网页」面板，面板重挂后消费打开调试抽屉。
      if (e.key === 'debugdrawer' && get().webViews[e.sessionId]?.popped) {
        // 主窗停在别的会话时先切过去（不恢复停驻的赛马页），否则面板开了用户也看不见。
        if (get().activeSessionId !== e.sessionId) {
          // 跨窗入口同导航口径：设置页等覆盖层盖着时切过去也看不见。
          get().closeNavigationOverlays();
          get().selectSession(e.sessionId, { restoreRace: false });
        }
        set((s) => ({
          webDebugDrawerRequests: {
            ...s.webDebugDrawerRequests,
            [e.sessionId]: (s.webDebugDrawerRequests[e.sessionId] ?? 0) + 1,
          },
          // 无论当前 rightPanels 记录停在哪个 tab，都确保「网页」面板展开，
          // WebBrowserPanel 才有机会挂载并消费上面的抽屉请求。
          rightPanels: {
            ...s.rightPanels,
            [e.sessionId]: {
              ...(s.rightPanels[e.sessionId] ?? { open: false, activeTab: 'files' as const }),
              open: true,
              activeTab: 'web',
            },
          },
        }));
        return;
      }
      // 「下载」：与调试数据同款分工 —— 抽屉只住主窗「网页」面板。弹出态面板已收起，
      // 登记抽屉请求并展开面板，面板重挂后消费（非弹出态面板已挂载，转发给组件即可）。
      if (e.key === 'downloaddrawer' && get().webViews[e.sessionId]?.popped) {
        if (get().activeSessionId !== e.sessionId) {
          get().closeNavigationOverlays();
          get().selectSession(e.sessionId, { restoreRace: false });
        }
        set((s) => ({
          webDownloadDrawerRequests: {
            ...s.webDownloadDrawerRequests,
            [e.sessionId]: (s.webDownloadDrawerRequests[e.sessionId] ?? 0) + 1,
          },
          rightPanels: {
            ...s.rightPanels,
            [e.sessionId]: {
              ...(s.rightPanels[e.sessionId] ?? { open: false, activeTab: 'files' as const }),
              open: true,
              activeTab: 'web',
            },
          },
        }));
        return;
      }
      // 「复核录制」：停录未交付时按快捷键 = 打开复核弹层（主进程在起录前分流）。
      // 面板可能收起：展开右侧「网页」面板并把信号转发给组件；面板已挂载时由
      // 组件直接消费（挂载瞬间的存量 nonce 会被跳过，靠待交付清单自动弹出兜底）。
      if (e.key === 'record-review') {
        if (get().activeSessionId !== e.sessionId) {
          get().closeNavigationOverlays();
          get().selectSession(e.sessionId, { restoreRace: false });
        }
        set((s) => ({
          rightPanels: {
            ...s.rightPanels,
            [e.sessionId]: {
              ...(s.rightPanels[e.sessionId] ?? { open: false, activeTab: 'files' as const }),
              open: true,
              activeTab: 'web',
            },
          },
        }));
        set({ webShortcut: { ...e, nonce: Date.now() } });
        return;
      }
      set({ webShortcut: { ...e, nonce: Date.now() } });
    });
    // 密码管理器（V2）：主进程「保存密码？」确认推送 → webPasswordStore 确认闸。
    webPasswordAskUnsubscribe?.();
    webPasswordAskUnsubscribe = window.cyberslots.onWebPasswordSaveAsk((ask) => {
      useWebPasswordStore.getState().setPending(ask);
    });
    // 网页权限统一闸：主进程拦截权限请求推送 → webPermissionStore 自绘确认闸。
    webPermissionAskUnsubscribe?.();
    webPermissionAskUnsubscribe = window.cyberslots.onWebPermissionAsk((ask) => {
      useWebPermissionStore.getState().setPending(ask);
    });
    // 退出/刷新前把挂起的队列落盘写完（消息持久化已由主进程 messageStore 承载）。
    window.addEventListener('beforeunload', () => {
      flushOutboxPersist(get);
    });
  },

  async saveSettings(patch) {
    const prev = get().settings;
    const settings = await window.cyberslots.settingsSet(patch);
    set({ settings });
    // browserUse 刚由关转开 → 立刻补拉一次受管浏览器快照（面板不必等下一次推送）。
    if (!prev?.browserUse.enabled && settings.browserUse.enabled) {
      void window.cyberslots.browserGetState().then((state) => set({ browser: state })).catch(() => undefined);
    }
    // computerUse 同理：变化才推的模式下，刚开启时补拉一次受管桌面快照。
    if (!prev?.computerUse && settings.computerUse) {
      void window.cyberslots.computerGetState().then((state) => set({ computer: state })).catch(() => undefined);
    }
  },

  /** 主进程直写 settings 后的重拉（skill 管理操作等）：settingsGet 全量回流。 */
  async refreshSettings() {
    set({ settings: await window.cyberslots.settingsGet() });
  },

  async addWorkspace(name, folders) {
    const res = await window.cyberslots.workspaceCreate({ name, folders });
    set({ settings: res.settings });
    return res.workspace;
  },

  async updateWorkspace(id, name) {
    const res = await window.cyberslots.workspaceRename(id, name);
    set({ settings: res.settings });
  },

  async removeWorkspace(id) {
    const settings = await window.cyberslots.workspaceRemove(id);
    set({ settings });
  },

  async sessionWorkspaceUpdate(sessionId, members, opts) {
    const req: SessionWorkspaceUpdateRequest = {
      sessionId,
      members,
      activeCwd: opts?.activeCwd,
      workspaceId: opts?.workspaceId,
    };
    const res = await window.cyberslots.sessionWorkspaceUpdate(req);
    // 新根未过信任门：弹现有 workspaceTrust 确认，确认后重试同一动作。
    if (res.untrusted) {
      useTrustStore.getState().requestTrust({
        engine: res.untrusted.engine,
        cwd: res.untrusted.cwd,
        resume: () => void get().sessionWorkspaceUpdate(sessionId, members, opts),
      });
      return { deferred: true };
    }
    set((s) => ({
      settings: res.settings,
      sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, ...res.meta } : m)),
    }));
    return res.ambiguous ? { ambiguous: res.ambiguous } : undefined;
  },

  async setSessionActiveRoot(sessionId, cwd) {
    await get().sessionWorkspaceUpdate(sessionId, undefined, { activeCwd: cwd });
  },

  async createSession(req) {
    // workspaceTrust 预查（主进程 create/startRuntime 还有硬卡口兜底）：未信任
    // 不开引擎、不进 creating — 弹确认框，确认后 resume 重试本动作。
    const trustWs = req.workspaceId ? get().settings?.workspaces.find((w) => w.id === req.workspaceId) : undefined;
    const trustCwd = trustWs?.folders[0] ?? req.cwd ?? '';
    // 自动信任开启时跳过预查 — 主进程卡口会静默落信任，不弹窗。
    if (trustCwd && req.engine !== 'antigravity' && !get().settings?.workspaceAutoTrust) {
      const chk = await window.cyberslots.trustCheck({ engine: req.engine, cwd: trustCwd }).catch(() => undefined);
      if (chk && !chk.trusted) {
        useTrustStore.getState().requestTrust({ engine: req.engine, cwd: trustCwd, resume: () => get().createSession(req) });
        return;
      }
    }
    // 任何会话导航都退出赛马全屏视图（赛马继续后台跑，Composer 🏇 可回），
    // 否则 RaceView 压在 ChatView 上，侧栏点击看起来全部失灵。
    const raceStore = useRaceStore.getState();
    const prevSessionId = get().activeSessionId;
    if (raceStore.activeRaceId && prevSessionId) raceStore.setRaceView(prevSessionId, raceStore.activeRaceId);
    raceStore.closeRace();
    set({ creating: true, creatingEngine: req.engine, creatingWorktree: !!req.worktree });
    let meta: Awaited<ReturnType<typeof window.cyberslots.sessionCreate>> | undefined;
    try {
      const engineDef = get().settings?.engineDefaults?.[req.engine];
      meta = await withIpcTimeout(window.cyberslots.sessionCreate(engineDef?.effort ? { ...req, effort: engineDef.effort } : req), '创建会话').catch((err) => {
        // 主进程卡口兜底（预查后被撤信/竞态）：弹信任框重试，不当错误上抛。
        if (String(err?.message ?? err).includes('UNTRUSTED_WORKSPACE')) {
          useTrustStore.getState().requestTrust({ engine: req.engine, cwd: trustCwd, resume: () => get().createSession(req) });
          return undefined;
        }
        rlog.error('chat', 'sessionCreate ipc failed', { engine: req.engine, cwd: req.cwd }, err);
        throw err;
      });
      if (!meta) return;
      const created = meta;
      // 新会话默认思考深度已随 meta.effort 落盘；未设置则走引擎配置/目录
      // 默认链（不写 override）。只作用于新建会话。
      set((s) => ({
        sessions: [created, ...s.sessions.filter((x) => x.id !== created.id)],
        // 新会话没有历史可水合 — 直接标记 hydrated，避免首条消息被水合门禁拖延落盘。
        ui: { ...s.ui, [created.id]: { ...seedMetaMode(s.ui[created.id], created), hydrated: true } },
        activeSessionId: created.id,
        efforts: created.effort ? { ...s.efforts, [created.id]: created.effort } : s.efforts,
      }));
    } finally {
      set({ creating: false, creatingEngine: null, creatingWorktree: false });
    }
  },

  selectSession(id, opts) {
    // 会话导航优先于赛马全屏视图，但按会话记住「当前对话正停在哪个赛马页」：
    // 从赛马页切走时保存，切回该会话时恢复；显式从赛马页返回对话则不恢复。
    const raceStore = useRaceStore.getState();
    const prevSessionId = get().activeSessionId;
    const currentRaceId = raceStore.activeRaceId;
    if (currentRaceId) {
      if (prevSessionId && prevSessionId !== id) raceStore.setRaceView(prevSessionId, currentRaceId);
      else if (prevSessionId === id || opts?.restoreRace === false) raceStore.setRaceView(id, undefined);
      raceStore.closeRace();
    } else if (opts?.restoreRace === false) {
      raceStore.setRaceView(id, undefined);
    }
    if (prevSessionId && prevSessionId !== id) touchHistory(prevSessionId); // 刚切走的会话仍视为最近使用
    set({ activeSessionId: id });
    touchHistory(id); // 已水合历史切回也算最近使用，LRU 不误杀刚切走的会话
    void window.cyberslots.sessionMarkRead(id);
    set((s) => ({
      sessions: s.sessions.map((m) =>
        m.id === id ? { ...m, unread: false, interrupted: undefined } : m,
      ),
    }));
    get().hydrateSession(id);
    // 预热引擎：恢复态会话不再等首条消息才懒启动，选中即唤醒，
    // 模型/思考深度选择器、命令等立即就绪，首次发送也无启动延迟。
    // 防抖：停留满 WARM_UP_DELAY 且仍是当前会话才真正预热。
    clearTimeout(warmUpTimer);
    warmUpTimer = setTimeout(() => {
      if (get().activeSessionId === id) void window.cyberslots.sessionWarmUp(id);
    }, WARM_UP_DELAY);
    // 切回该会话时恢复它上次停留的赛马页；仅当赛马快照仍存在。
    if (opts?.restoreRace !== false) {
      const after = useRaceStore.getState();
      const savedRaceId = after.raceViews[id];
      if (savedRaceId && after.races[savedRaceId]) after.openRace(savedRaceId);
    }
  },

  async activateSessionFromNotification(sessionId) {
    let meta = get().sessions.find((m) => m.id === sessionId);
    if (!meta) {
      // 通知可能来自刚创建、渲染层列表尚未同步的会话 — 重拉一次再定位。
      try {
        const list = await window.cyberslots.sessionList();
        set((s) => ({ sessions: list, efforts: seedEffortsFromMetas(s.efforts, list) }));
        meta = list.find((m) => m.id === sessionId);
      } catch (err) {
        rlog.error('chat', 'notification activate: sessionList failed', { sessionId }, err);
        return;
      }
    }
    // sidechat 分支不存在「点击通知跳转」语义：它只活在右侧面板，不该被
    // 当主对话打开。主进程已不再为 sidechat 发通知，此处防御历史残留数据。
    if (!meta || meta.sidechat) {
      if (!meta) rlog.warn('chat', 'notification activate: session not found', { sessionId });
      return;
    }
    // 关掉可能挡在主视图上的覆盖层与模态（设置/用量/归档/定时任务/侧栏搜索/
    // 赛马配置/角色调校/切号）——否则对话切了但模态还盖着，等同没跳。
    get().closeNavigationOverlays();
    set({ dashboardOpen: false });
    // 赛马角色会话在侧栏隐藏，点击通知应定位到所属赛马页而不是隐藏对话。
    if (meta.raceId) {
      const race = useRaceStore.getState().races[meta.raceId];
      if (race) {
        if (race.parentSessionId) {
          get().selectSession(race.parentSessionId, { restoreRace: false });
          get().requestSidebarReveal(race.parentSessionId);
        }
        useRaceStore.getState().openRace(meta.raceId);
      } else {
        // 赛马快照缺失（如启动早期 raceList 尚未回包）：兜底进会话本体，
        // 不静默吞掉这次点击。（角色会话不入侧栏，无需 reveal。）
        rlog.warn('chat', 'notification activate: race snapshot missing, fallback to session', { sessionId, raceId: meta.raceId });
        get().selectSession(sessionId, { restoreRace: false });
      }
      return;
    }
    // 已归档会话先从归档还原，保证侧栏可见、返回可点。
    if (meta.archived) await get().archiveSession(sessionId, false);
    // 通知点击的意图是「看这条对话」：显式不恢复该会话停驻的赛马页，
    // 否则会被带到赛马全屏视图而不是对话。
    get().selectSession(sessionId, { restoreRace: false });
    // 侧栏同步定位：展开所在分组并滚动到该行（sidechat 分支不入侧栏，跳过）。
    if (!meta.sidechat) get().requestSidebarReveal(sessionId);
  },

  /** 会话级思考深度：内存态（EffortPicker/下发解析）与持久化（sessions.json）
   *  同步更新。null = 清除 override，回落到引擎默认解析链。 */
  setSessionEffort(sessionId, effort) {
    const next = effort?.trim() ? effort : undefined;
    const prev = get().efforts[sessionId];
    const prevMetaEffort = get().sessions.find((m) => m.id === sessionId)?.effort;
    set((s) => {
      const efforts = { ...s.efforts };
      if (next) efforts[sessionId] = next;
      else delete efforts[sessionId];
      return { efforts };
    });
    set((s) => ({
      sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, effort: next } : m)),
    }));
    // 内存值或会话 meta 任一与目标不一致都落盘 —— sidechat 场景 store 已
    // 预写 engineDef 但主进程 meta 仍是 fork 继承值，必须显式覆盖。
    if (prev !== next || prevMetaEffort !== next) persistSessionEffort(sessionId, next);
  },

  raiseSettingEffectNotice(engine, item) {
    set((s) => ({ settingEffectNotice: { id: (s.settingEffectNotice?.id ?? 0) + 1, engine, item } }));
  },
  setSubagentApply(status) {
    set((s) => {
      // 0 = 无待生效 → 删键（不残留假状态）；设置页据此渲染「已生效」或不渲染。
      const next = { ...s.subagentApply };
      if (status.pending > 0) next[status.engine] = status.pending;
      else delete next[status.engine];
      // 降级（外部实例接管 / 残留清不掉）只记成因：绝不弹「已生效」。
      // 成因缺席（旧主进程只发 degraded）→ 按 external 兜底，至少不会谎报已生效。
      const degraded = { ...s.subagentApplyDegraded };
      if (status.degraded) degraded[status.engine] = status.degradedReason ?? 'external';
      else delete degraded[status.engine];
      // 证据档（ack/assumed）：主进程 SSOT，随状态帧带来；缺席 = 保持上次（「最近一次下发」语义）。
      const evidence = { ...s.subagentApplyEvidence };
      if (status.evidence) evidence[status.engine] = status.evidence;
      // 排队 → 生效的落地时刻给一次轻反馈（用户此时多半已离开设置页）。
      // 判定规则与手机端共用 @shared/subagentApply（两处抄同一段最易漂移）。
      if (shouldAnnounceSubagentApply(s.subagentApply[status.engine] ?? 0, status)) {
        queueMicrotask(() => get().raiseSettingEffectNotice(status.engine, 'subagents'));
      }
      return { subagentApply: next, subagentApplyDegraded: degraded, subagentApplyEvidence: evidence };
    });
  },
  dismissSettingEffectNotice() {
    set({ settingEffectNotice: null });
  },

  /** Lazy-hydrate persisted history the first time a session is rendered.
   *  force = digest 对账不一致时的自愈重水合（视图与主进程库已分叉，强拉对齐）。 */
  hydrateSession(id, opts) {
    if (!opts?.force && get().ui[id]?.hydrated) return;
    const meta = get().sessions.find((m) => m.id === id);
    // 影子 git 判拒补拉：事件只在状态变化时下发，切会话/重启后必须主动取一次
    // 才能保证行条正确（判拒是工作区级能力状态，与消息历史无关，故独立于
    // sessionMessagesGet 的成功与否）。
    void window.cyberslots.sessionShadowRefusal(id).then((refusal) => {
      if (!get().sessions.some((m) => m.id === id)) return; // 会话已删：丢弃迟到结果
      mutateUi(set, id, (ui) => ({ ...ui, shadowRefusal: refusal ?? undefined }));
    });
    // 后台任务台账补拉（同影子 git 判拒的教训）：`background.tasks` 只在台账变化
    // 时下发，切会话/冷启动/重连后必须主动取一次，否则行条丢失。null = 会话已
    // 不存在（删除/关闭），按清空处理。事件帧可能先于补拉返回，revision 更旧的
    // 结果不得覆盖更新的快照。**调用可缺省**：旧 preload / 不完整测试替身没有
    // 该方法时静默跳过（同步抛错会让整个 hydrateSession 失败）。
    void window.cyberslots?.sessionBackgroundTasks?.(id)
      ?.then((snapshot) => {
        if (!get().sessions.some((m) => m.id === id)) return; // 会话已删：丢弃迟到结果
        mutateUi(set, id, (ui) => {
          if (!snapshot) return ui.backgroundTasks ? { ...ui, backgroundTasks: undefined } : ui;
          const prev = ui.backgroundTasks;
          // 跨注册表实例的 revision 不可比：close/undo 重建注册表后 revision 从 0
          // 重来，必须按 (generation, revision) 比较，否则旧实例的高 revision 会
          // 永久拒绝新实例的权威空快照（幽灵任务清不掉）。
          if (
            prev &&
            (prev.generation > snapshot.generation ||
              (prev.generation === snapshot.generation && prev.revision > snapshot.revision))
          ) {
            return ui;
          }
          return { ...ui, backgroundTasks: snapshot };
        });
      })
      ?.catch(() => undefined);
    // 塔快照补拉（同影子 git 判拒的教训）：tower.update / tower.snapshot 只在状态
    // 变化时下发，切会话/冷启动/重连后必须主动取一次，否则行条与看板丢失。
    // 只在能力面支持时拉（其余引擎不会开塔，白拉一次 IPC 无意义）。
    if (meta?.capabilities?.tower) void get().refreshTower(id);
    void window.cyberslots.sessionMessagesGet(id).then((persisted) => {
      // 水合是**纯读视图合并**：一律原样采用主进程消息库送来的状态，绝不在此改判
      // 终态。曾经这里把「非 running 会话」的进行态工具卡归一为 canceled —— 判据
      // 只有会话状态，而后台子代理/后台命令跨回合在跑时状态本就是 idle，于是
      // 「后台还在跑」被当成「进程已死」，点进会话就把仍在运行的卡涂成 Canceled
      // （omp 2026-09-22 实测：6 张 fan-out 子卡在磁盘上恒为 in_progress，一水合
      // 全变 canceled）；改判产物还会并入 live 列表、按 id 覆盖持久化真值，此后连
      // force 重水合也拿不回真态（不可逆）。
      // 终态收敛的唯一真源在主进程消息库（SessionManager.reconcilePersistedMessages
      // 的加载期收敛）：只有它知道引擎是否真的死了，且它与磁盘/手机端同口径；引擎
      // 真死时由适配器自己发终态事件（如 OmpAdapter.cancelOpenSubagentCards）。
      const messages = persisted;
      // 旧会话迁移：sessions.json 尚无 effort 字段时，用最后一条回合盖章回填
      // 已选档并落盘（此前 per-session effort 只存在内存，重启即丢）。仅限
      // 非分支主会话 —— 分支继承的历史 stamp 属于父会话/旧引擎，不算分支自己选的。
      // 赛马角色会话虽自 2026-09-25 起带 parentId（宿主家族挂接），但它不是
      // fork 分支：历史全由赛马提示词自产，stamp 就是它自己选的档，应当回填。
      const liveMeta = get().sessions.find((m) => m.id === id);
      if (liveMeta && !liveMeta.effort && !get().efforts[id] && (!liveMeta.parentId || !!liveMeta.raceId)) {
        for (let i = persisted.length - 1; i >= 0; i--) {
          const stampEffort = (persisted[i] as { effort?: string }).effort;
          if (stampEffort) {
            get().setSessionEffort(id, stampEffort);
            break;
          }
        }
      }
      // 水合前已到达的实时消息（引擎事件早于磁盘读取返回）需要合并；
      // 持久化由主进程 messageStore 承载，水合是纯读视图合并、不写盘。
      // 合并口径见 mergeHydratedMessages：库是权威，视图里的陈旧幽灵段丢弃，
      // 未确认的本地乐观消息（turnId -1）保留 —— 旧实现简单拼接，会把主进程
      // 早已截断/删除的消息拼回尾部（手机端回退后桌面仍显示幽灵提问的直接成因）。
      const commit = (list: UnifiedMessage[]): number => {
        const live = get().ui[id]?.messages ?? [];
        const { messages: merged, dropped } = mergeHydratedMessages(list, live);
        set((s) => ({
          ui: {
            ...s.ui,
            [id]: {
              ...seedMetaMode(s.ui[id], meta),
              messages: merged,
              hydrated: true,
            },
          },
          efforts: seedEffortsFromMetas(s.efforts, s.sessions),
        }));
        return dropped;
      };
      const dropped = commit(messages);
      // 上下文环种子：渲染层重载/冷启动时主进程可能已无启动种子可发（引擎已在跑、
      // 快照在册），这里从持久化消息尾部推导同一口径初值（共享实现
      //  usageSeedFromMessages）；已有实时值（引擎事件先到）不覆盖。
      if (!get().ui[id]?.usage) {
        const seed = usageSeedFromMessages(get().ui[id]?.messages ?? [], liveMeta?.contextWindow, liveMeta?.branchSeedTokens);
        if (seed && seed.size > 0) {
          mutateUi(set, id, (ui) => ({ ...ui, usage: { used: seed.used, size: seed.size } }));
          clearOverflowDismissIfResolved(set, get, id, seed);
        }
      }
      touchHistory(id);
      // 若本次水合把常驻历史推到上限以上，立即按 LRU 卸下闲置会话。
      evictSessionHistories(set, get);
      // 丢弃过「库中已无」的消息：两种可能 —— 本端视图确实陈旧（幽灵，重读无用），
      // 或该消息在本次读取期间刚折叠落库（视图已收到 ops、快照还没它，重读即可
      // 找回）。补一次读取收口；只补一次，不递归（避免陈旧视图反复重读）。
      if (dropped > 0) {
        void window.cyberslots
          .sessionMessagesGet(id)
          .then((again) => {
            if (!get().sessions.some((m) => m.id === id)) return; // 会话已删：丢弃迟到结果
            commit(again);
          })
          .catch(() => undefined);
      }
    });
  },

  /** 组件持有消息引用期间 pin 住历史，防止 LRU 淘汰后被组件重新水合。 */
  pinHistory(id) {
    pinnedHistories.add(id);
  },
  unpinHistory(id) {
    if (!pinnedHistories.delete(id)) return;
    // 面板卸载后立即收口：把多出来的历史交还给 LRU，避免一直占用内存。
    evictSessionHistories(set, get);
  },

  /** Sidechat: branch off the given session and jump into the branch. */
  async forkSession(id) {
    set({ creating: true, creatingEngine: get().sessions.find((s) => s.id === id)?.engine ?? null });
    try {
      const meta = await withIpcTimeout(window.cyberslots.sessionFork(id), '创建分支');
      set((s) => ({
        sessions: [meta, ...s.sessions.filter((x) => x.id !== meta.id)],
        ui: { ...s.ui, [meta.id]: seedMetaMode(s.ui[meta.id], meta) },
        efforts: meta.effort ? { ...s.efforts, [meta.id]: meta.effort } : s.efforts,
      }));
      get().selectSession(meta.id);
      // 主进程已在 fork 产物上挂好「定时任务去向」rail（源会话无绑定任务则不挂）；
      // 这里补拉一次任务列表，保证候选计数/清单首帧就是最新。
      void get().loadCron();
    } finally {
      set({ creating: false, creatingEngine: null });
    }
  },

  /** Sidechat（右侧分支对话）：fork 出只读分支，在主对话右侧面板打开，
   *  不切换主会话。只读约束：codex 用 plan 模式（read-only sandbox 硬隔离）；
   *  kimi 的 plan 模式会触发写计划文件的工作流（e2e 实测），改用
   *  default 模式 + 每条消息前置只读指令（见 SIDECHAT_GUARD）。 */
  async openSidechat(parentId) {
    set({ creating: true, creatingEngine: get().sessions.find((s) => s.id === parentId)?.engine ?? null });
    try {
      const parent = get().sessions.find((s) => s.id === parentId);
      const meta = await withIpcTimeout(window.cyberslots.sessionFork(parentId, { sidechat: true }), '打开侧边对话');
      const usePlan = parent?.engine === 'codex';
      if (usePlan) {
        await window.cyberslots.sessionSetPlanMode(meta.id, true);
      }
      const patched = { ...meta, planMode: usePlan };
      // 分支思考深度：本程序每引擎默认优先（与 createSession 同逻辑，已随
      // fork 继承父档时显式覆盖）；未配置默认则沿用 fork 继承的父会话已选档；
      // 都没有则走引擎默认解析链（不写 override）。
      const engineDef = get().settings?.engineDefaults?.[meta.engine];
      const branchEffort = engineDef?.effort ?? meta.effort;
      set((s) => ({
        sessions: [patched, ...s.sessions.filter((x) => x.id !== meta.id)],
        ui: { ...s.ui, [meta.id]: seedMetaMode(s.ui[meta.id], patched) },
        sidechats: { ...s.sidechats, [parentId]: [...(s.sidechats[parentId] ?? []), meta.id] },
        efforts: branchEffort ? { ...s.efforts, [meta.id]: branchEffort } : s.efforts,
      }));
      if (engineDef?.effort) get().setSessionEffort(meta.id, engineDef.effort);
      get().hydrateSession(meta.id);
      if (usePlan) {
        mutateUi(set, meta.id, (ui) => ({ ...ui, modes: { ...ui.modes, planMode: true } }));
      }
      void window.cyberslots.sessionWarmUp(meta.id); // 预热分支引擎
      return meta.id;
    } finally {
      set({ creating: false, creatingEngine: null });
    }
  },

  async closeSidechat(branchId) {
    // 关 tab 即清理：分支是阅后即焚的只读问答，直接删会话；
    // sidechats 映射由 deleteSession 内统一摘除。
    await get().deleteSession(branchId);
  },

  addTerminal(sessionId, cwd) {
    const id = crypto.randomUUID();
    set((s) => ({
      terminals: { ...s.terminals, [sessionId]: [...(s.terminals[sessionId] ?? []), { id, cwd }] },
    }));
    return id;
  },

  removeTerminal(sessionId, termId) {
    void window.cyberslots.terminalDispose(termId); // 同步杀掉后端 PTY
    set((s) => ({
      terminals: { ...s.terminals, [sessionId]: (s.terminals[sessionId] ?? []).filter((t) => t.id !== termId) },
    }));
  },

  toggleSidebar() {
    const next = !get().sidebarCollapsed;
    localStorage.setItem('cs.sidebarCollapsed', next ? '1' : '0');
    // 网页调试模式期间用户手动切侧栏：把最新选择记为退出时恢复目标，
    // 否则退出调试模式会把侧栏弹回进入前的旧状态，覆盖用户手动操作。
    set({ sidebarCollapsed: next, ...(get().dockFocus ? { dockFocusSidebar: next } : {}) });
  },

  setWsCollapsed(collapsed) {
    try {
      localStorage.setItem(WS_COLLAPSED_KEY, collapsed ? '1' : '0');
    } catch {}
    set({ wsCollapsed: collapsed });
  },

  setProjCollapsed(collapsed) {
    try {
      localStorage.setItem(PROJ_COLLAPSED_KEY, collapsed ? '1' : '0');
    } catch {}
    set({ projCollapsed: collapsed });
  },

  toggleWorkspaceCollapse(workspaceId) {
    const next = !get().collapsedWorkspaces[workspaceId];
    const map = { ...get().collapsedWorkspaces, [workspaceId]: next };
    persistJsonMap(COLLAPSED_WORKSPACES_KEY, map);
    set({ collapsedWorkspaces: map });
  },

  toggleProjectCollapse(projectKey) {
    const next = !get().collapsedProjects[projectKey];
    const map = { ...get().collapsedProjects, [projectKey]: next };
    persistJsonMap(COLLAPSED_PROJECTS_KEY, map);
    set({ collapsedProjects: map });
  },

  toggleAllWorkspacesCollapse() {
    const s = get();
    const workspaces = s.settings?.workspaces ?? [];
    if (workspaces.length === 0) return;
    // 判断是否全部二级工作区都已展开（全为 false/undefined）
    const allExpanded = workspaces.every((w) => !s.collapsedWorkspaces[w.id]);
    const nextCollapsed = allExpanded; // 全展开 -> 全部折叠；否则 -> 全部展开
    const map: Record<string, boolean> = { ...s.collapsedWorkspaces };
    for (const w of workspaces) {
      map[w.id] = nextCollapsed;
    }
    persistJsonMap(COLLAPSED_WORKSPACES_KEY, map);
    if (!nextCollapsed && s.wsCollapsed) {
      try {
        localStorage.setItem(WS_COLLAPSED_KEY, '0');
      } catch {}
    }
    set({
      collapsedWorkspaces: map,
      ...(nextCollapsed ? {} : { wsCollapsed: false }),
    });
  },

  toggleAllProjectsCollapse() {
    const s = get();
    const wsIds = new Set((s.settings?.workspaces ?? []).map((w) => w.id));
    const projectKeys = new Set<string>();
    for (const m of s.sessions) {
      if (m.archived) continue;
      if (m.workspaceId && wsIds.has(m.workspaceId)) continue;
      const raw = sessionProjectKey(m);
      if (raw) projectKeys.add(pathKey(raw));
    }
    if (projectKeys.size === 0) return;
    const allExpanded = Array.from(projectKeys).every((k) => !s.collapsedProjects[k]);
    const nextCollapsed = allExpanded;
    const map: Record<string, boolean> = { ...s.collapsedProjects };
    for (const k of projectKeys) {
      map[k] = nextCollapsed;
    }
    persistJsonMap(COLLAPSED_PROJECTS_KEY, map);
    if (!nextCollapsed && s.projCollapsed) {
      try {
        localStorage.setItem(PROJ_COLLAPSED_KEY, '0');
      } catch {}
    }
    set({
      collapsedProjects: map,
      ...(nextCollapsed ? {} : { projCollapsed: false }),
    });
  },

  toggleDockFocus() {
    // 只写内存态，不碰 localStorage 的侧栏持久偏好 —— 中途崩溃/强退不会把
    // 调试模式的临时收起固化成用户偏好；用户期间手动动过侧栏也以记忆为准。
    if (get().dockFocus) {
      const prev = get().dockFocusSidebar;
      set({ dockFocus: false, dockFocusSidebar: null, ...(prev === null ? {} : { sidebarCollapsed: prev }) });
    } else {
      set({ dockFocus: true, dockFocusSidebar: get().sidebarCollapsed, sidebarCollapsed: true });
    }
  },

  requestSidebarReveal(sessionId) {
    set((s) => ({ sidebarReveal: { sessionId, nonce: (s.sidebarReveal?.nonce ?? 0) + 1 } }));
  },
  setExternalProjectTarget(target) {
    set({ externalProjectTarget: target });
  },
  setSearchPanelOpen(open, cause) {
    const prev = get().sidebarSearchOpen;
    // 幂等：同值写入不触发渲染、不重复记日志（键盘 auto-repeat 会高频打这里）。
    if (prev === open) return;
    // 归因埋点（本函数是 sidebarSearchOpen 的唯一写入者）：「刚关掉的搜索框自己又
    // 弹出来」类反馈此前无任何日志可查，只能靠读代码猜。
    rlog.info('ui.search', 'search panel toggled', { open, cause });
    set({ sidebarSearchOpen: open });
  },
  closeNavigationOverlays() {
    // 搜索面板也走单一写入者（带 navigate 归因）；其余覆盖层仍是纯布尔位。
    get().setSearchPanelOpen(false, 'navigate');
    set({
      settingsOpen: false,
      usageOpen: false,
      archivedOpen: false,
      cronOpen: false,
      // 定时任务面板的会话作用域子状态与面板自身 close 同口径全清 ——
      // 只关面板不清过滤/草稿，下次打开会带着上一个会话的残留（见 ScheduledView.close）。
      cronAttachSessionId: null,
      cronListSessionId: null,
      cronEditTask: null,
      cronPrefill: null,
      // worktree 合流面板自带「切会话即收」语义，但只在 activeSessionId 变化时触发；
      // 停在落地页/看板（已经 null）时导航不会触发，必须由导航出口显式收起。
      worktreeMergeSessionId: null,
    });
    get().closeAgySwitch();
    const raceStore = useRaceStore.getState();
    raceStore.closeSetup();
    raceStore.closeTune();
  },
  openSettings(opts) {
    // 反向叠加防护：cron/归档等 z-40 覆盖层盖着时点 Ctrl+, 开设置页（z-30），
    // 表现为「快捷键没反应」。先清掉其它覆盖层再开设置。
    get().closeNavigationOverlays();
    set({ settingsOpen: true, settingsFocusEngine: opts?.engine ?? null });
  },
  clearSettingsFocusEngine() {
    set({ settingsFocusEngine: null });
  },
  openNewSession(options) {
    const raceStore = useRaceStore.getState();
    const prevSessionId = get().activeSessionId;
    if (raceStore.activeRaceId && prevSessionId) raceStore.setRaceView(prevSessionId, raceStore.activeRaceId);
    raceStore.closeRace();
    // 覆盖层必须先关：设置页等全屏覆盖层会盖住新建会话落地页，不关会表现为
    // 「右键打开目录/托盘新建会话后什么都没发生」，用户得手动退出设置页
    // （2026-09-15 用户实测反馈）。
    get().closeNavigationOverlays();
    set({
      activeSessionId: null,
      dashboardOpen: false,
      ...(options?.project !== undefined ? { externalProjectTarget: options.project } : null),
    });
  },
  openExternalFolder(folderPath) {
    get().openNewSession({ project: { cwd: folderPath, name: pathBaseName(folderPath) } });
    const matched = get().sessions.find(
      (s) => !s.archived && s.chatMode === 'work' && pathKey(sessionProjectKey(s)) === pathKey(folderPath),
    );
    if (matched) {
      get().requestSidebarReveal(matched.id);
    }
  },

  setRightPanel(sessionId, patch) {
    set((s) => ({
      rightPanels: {
        ...s.rightPanels,
        [sessionId]: { open: false, activeTab: 'files', ...s.rightPanels[sessionId], ...patch },
      },
    }));
  },

  requestSearchFocus() {
    set((s) => ({ searchFocusTick: s.searchFocusTick + 1 }));
  },

  setWorkspaceView(sessionId, patch) {
    set((s) => {
      const prev = s.workspaceViews[sessionId];
      const next: WorkspacePanelView = { file: null, diff: null, ...prev, ...patch };
      return { workspaceViews: { ...s.workspaceViews, [sessionId]: next } };
    });
  },

  setFilePreviewView(sessionId, path, view) {
    set((s) => {
      const byPath = { ...(s.filePreviewViews[sessionId] ?? {}) };
      if (view === undefined) delete byPath[path];
      else byPath[path] = view;
      const filePreviewViews = { ...s.filePreviewViews };
      if (Object.keys(byPath).length === 0) delete filePreviewViews[sessionId];
      else filePreviewViews[sessionId] = byPath;
      return { filePreviewViews };
    });
  },

  pushFsEvent(sessionId, ev) {
    set((s) => ({
      fsEvents: { ...s.fsEvents, [sessionId]: [...(s.fsEvents[sessionId] ?? []), { ...ev, nonce: ++fsEventNonce }] },
    }));
  },

  consumeFsEvents(sessionId) {
    const pending = get().fsEvents[sessionId];
    if (!pending?.length) return [];
    set((s) => ({ fsEvents: { ...s.fsEvents, [sessionId]: undefined } }));
    return pending;
  },

  moveFilePreviewView(sessionId, oldPath, newPath, dir) {
    set((s) => {
      const byPath = s.filePreviewViews[sessionId];
      if (!byPath) return {};
      const next: Record<string, FilePreviewViewState | undefined> = {};
      let changed = false;
      const hasDraft = (v: FilePreviewViewState | undefined): boolean =>
        v?.draft !== undefined && v.draft !== v.baseline;
      for (const [key, view] of Object.entries(byPath)) {
        const moved = rebasePath(key, oldPath, newPath, dir);
        if (moved === null) {
          next[key] = view;
          continue;
        }
        changed = true;
        // 目标键已有快照（罕见：该路径曾被打开过且遗留快照）时**不得静默丢草稿**：
        // 未保存改动优先保留；两边都是草稿则认被迁移者（用户刚操作的那一份）。
        const existing = next[moved];
        if (existing !== undefined && hasDraft(existing) && !hasDraft(view)) continue;
        next[moved] = view;
      }
      if (!changed) return {};
      return { filePreviewViews: { ...s.filePreviewViews, [sessionId]: next } };
    });
  },

  setPlanPreview(sessionId, messageId) {
    set((s) => ({ planPreview: { ...s.planPreview, [sessionId]: messageId } }));
  },

  // ---------------------------------------------------------- 内置浏览器

  webOpenInPanel(sessionId, url, expand) {
    get().setRightPanel(sessionId, { open: true, activeTab: 'web' });
    if (expand && !get().dockFocus) get().toggleDockFocus();
    return window.cyberslots.webOpen(sessionId, url);
  },

  consumeWebDebugDrawerRequest(sessionId) {
    set((s) => {
      if (s.webDebugDrawerRequests[sessionId] === undefined) return s;
      const webDebugDrawerRequests = { ...s.webDebugDrawerRequests };
      delete webDebugDrawerRequests[sessionId];
      return { webDebugDrawerRequests };
    });
  },

  consumeWebDownloadDrawerRequest(sessionId) {
    set((s) => {
      if (s.webDownloadDrawerRequests[sessionId] === undefined) return s;
      const webDownloadDrawerRequests = { ...s.webDownloadDrawerRequests };
      delete webDownloadDrawerRequests[sessionId];
      return { webDownloadDrawerRequests };
    });
  },

  consumeWebErrorReportRequest(sessionId) {
    set((s) => {
      if (s.webErrorReportRequests[sessionId] === undefined) return s;
      const webErrorReportRequests = { ...s.webErrorReportRequests };
      delete webErrorReportRequests[sessionId];
      return { webErrorReportRequests };
    });
  },

  setWebDownloads(sessionId, items) {
    set((s) => ({ webDownloads: { ...s.webDownloads, [sessionId]: items } }));
  },

  upsertWebDownload(evt) {
    set((s) => {
      const prev = s.webDownloads[evt.sessionId] ?? [];
      let next = prev;
      const item = evt.item;
      if (item) {
        const i = prev.findIndex((d) => d.id === item.id);
        // 新条目落在表头（主进程快照同为「新的在前」，增量与快照次序一致）。
        next = i >= 0 ? prev.map((d, k) => (k === i ? item : d)) : [item, ...prev];
      }
      if (evt.removed?.length) {
        const gone = new Set(evt.removed);
        next = next.filter((d) => !gone.has(d.id));
      }
      return { webDownloads: { ...s.webDownloads, [evt.sessionId]: next } };
    });
  },

  removeWebAnnotation(sessionId, annotationId) {
    set((s) => ({
      webAnnotations: {
        ...s.webAnnotations,
        [sessionId]: (s.webAnnotations[sessionId] ?? []).filter((a) => a.id !== annotationId),
      },
    }));
  },

  updateWebAnnotation(sessionId, annotationId, instruction) {
    set((s) => ({
      webAnnotations: {
        ...s.webAnnotations,
        [sessionId]: (s.webAnnotations[sessionId] ?? []).map((a) =>
          a.id === annotationId ? { ...a, instruction } : a),
      },
    }));
  },

  onWebAnnotationEvent(evt) {
    const { sessionId, action, annotation } = evt;
    if (action === 'collect') {
      set((s) => ({
        webAnnotations: {
          ...s.webAnnotations,
          [sessionId]: [...(s.webAnnotations[sessionId] ?? []), annotation],
        },
      }));
      return;
    }
    // send：单条立即走现有发送管线（元素裁剪图作为附件）。工程环境/外部站点
    // 先过脱敏确认闸（V1.5：envAnnotateConfirm 开启时；批注为截图+文字，
    // 无 key 可扫，确认框走「截图可能含敏感信息」文案）。
    void gateWebSend({
      kind: 'annotations',
      n: 1,
      n2: annotation.attachmentPath ? 1 : 0,
      url: annotation.url,
      ownership: annotation.ownership,
      confirmEnabled: get().settings?.browser.envAnnotateConfirm !== false,
    }).then((ok) => {
      if (!ok) return;
      // 验收闭环（§5.6）：批次快照登记（待锚定），回合结束台账有改动才转待验收。
      useWebAcceptStore.getState().recordAnnotations(sessionId, [annotation]);
      const text = buildWebAnnotationMessage([annotation], get().settings?.language !== 'en');
      // 元素裁剪图 + 用户粘贴图（批注卡片里 Ctrl+V 的图主进程已落盘）
      const attachments = [annotation.attachmentPath, ...(annotation.pastedPaths ?? [])]
        .filter((p): p is string => !!p);
      void get()
        .sendPromptTo(sessionId, text, attachments.length ? attachments : undefined)
        .catch(() => undefined);
    });
  },

  async sendWebAnnotations(sessionId) {
    const items = get().webAnnotations[sessionId] ?? [];
    if (!items.length) return;
    // 清单里混入工程环境/外部站点批注时先过脱敏确认闸（取消则清单原样保留）。
    const envItem = items.find((a) => a.ownership !== 'local');
    if (envItem) {
      const ok = await gateWebSend({
        kind: 'annotations',
        n: items.length,
        n2: items.filter((a) => a.attachmentPath || a.pastedPaths?.length).length,
        url: envItem.url,
        ownership: envItem.ownership,
        confirmEnabled: get().settings?.browser.envAnnotateConfirm !== false,
      });
      if (!ok) return;
    }
    // 逐条探活：selector 在 live DOM 不再命中 → 该条降级（文本标注失效，裁剪图仍附上）。
    const probed = await Promise.all(
      items.map(async (a) => {
        if (!a.selector) return { a, alive: false };
        try {
          return { a, alive: await window.cyberslots.webAnnotateProbe(sessionId, a.selector, a.framePath, a.shadowPath) };
        } catch {
          return { a, alive: false };
        }
      }),
    );
    // STALE 降级只对有 selector 的条目标记（未附带定位信息的条目无 selector，谈不上探活）
    const lines = probed.map(({ a, alive }) => (alive || !a.selector ? a : { ...a, selector: `${a.selector}  ⚠ STALE (element not found on current page)` }));
    const text = buildWebAnnotationMessage(lines, get().settings?.language !== 'en');
    const attachments = items
      .flatMap((a) => [a.attachmentPath, ...(a.pastedPaths ?? [])])
      .filter((p): p is string => !!p);
    // 立即清空清单：sendPromptTo 的 Promise 要等回合结束才 resolve，await 它再清
    // 会让清单在引擎输出期间一直挂着（实测：直到中止输出才消失）。
    set((s) => ({ webAnnotations: { ...s.webAnnotations, [sessionId]: [] } }));
    // 验收闭环（§5.6）：批次快照取原始条目（不带 STALE 降级标注，复验仍按原 selector 重定位）。
    useWebAcceptStore.getState().recordAnnotations(sessionId, items);
    void get()
      .sendPromptTo(sessionId, text, attachments.length ? attachments : undefined)
      .catch(() => undefined);
  },

  appendWebRecordingStep(sessionId, step, index) {
    set((s) => {
      const list = s.webRecordings[sessionId] ?? [];
      // 新录制的首步（index 0）= 主进程已清空清单：镜像必须同步归零，
      // 否则上一轮的步骤会与新步骤混在同一份清单里。
      if (index === 0) return { webRecordings: { ...s.webRecordings, [sessionId]: [step] } };
      // 按 id 去重：跨导航重挂与事件重放存在竞态窗口，同一 id 只应存在一条
      if (list.some((x) => x.id === step.id)) return {};
      const next = [...list];
      next.splice(Math.max(0, Math.min(index, next.length)), 0, step);
      return { webRecordings: { ...s.webRecordings, [sessionId]: next } };
    });
  },

  setWebRecording(sessionId, steps) {
    set((s) => ({ webRecordings: { ...s.webRecordings, [sessionId]: steps } }));
  },

  removeWebRecordingStep(sessionId, stepId) {
    set((s) => ({
      webRecordings: {
        ...s.webRecordings,
        [sessionId]: (s.webRecordings[sessionId] ?? []).filter((x) => x.id !== stepId),
      },
    }));
    // 主进程是权威清单（快照拉齐与交付取序都按它）：镜像删了必须同调，
    // 否则录制中一次 refetch 就把已删步骤捞回来。
    void window.cyberslots.webRecordRemoveStep(sessionId, stepId).catch(() => undefined);
  },

  moveWebRecordingStep(sessionId, stepId, delta) {
    set((s) => {
      const list = [...(s.webRecordings[sessionId] ?? [])];
      const i = list.findIndex((x) => x.id === stepId);
      const j = i + delta;
      const a = list[i];
      const b = list[j];
      if (!a || !b) return {};
      list[i] = b;
      list[j] = a;
      return { webRecordings: { ...s.webRecordings, [sessionId]: list } };
    });
    // 排序同样落到权威清单：recordAttach 按主进程顺序过滤返回，
    // 只改镜像会让用户在清单里的上/下移在交付消息里完全失效（越界由主进程自判）。
    void window.cyberslots.webRecordMoveStep(sessionId, stepId, delta).catch(() => undefined);
  },

  async deliverWebRecording(sessionId, mode, opts) {
    const steps = get().webRecordings[sessionId] ?? [];
    if (!steps.length) return;
    // 归档会话只读：交付入口 UI 已禁用，这里兜底 —— 必须先于裁图脱离登记，
    // 否则清完清单再发送失败会让一段录制凭空消失。
    const meta = get().sessions.find((m) => m.id === sessionId);
    if (meta?.archived) return;
    const zh = get().settings?.language !== 'en';
    // 复核弹层载荷：意图输入（可空）与粘贴图片（已落临时文件）。
    const note = opts?.note?.trim() ?? '';
    const pasted = (opts?.attachments ?? []).filter((p) => !!p);
    /**
     * 交付确认：裁图登记**同步**脱离（必须先于建消息，否则组销毁/丢弃会扫掉消息里
     * 还在引用的图）。上限 1.2s —— 页面主线程卡死时不能让「发送」被无超时的 CDP
     * 往返无限期拖住（超时后照常发送，仅保留毫秒级竞态窗口）。
     */
    const claimCrops = async (): Promise<void> => {
      await Promise.race([
        window.cyberslots.webRecordClear(sessionId, true).catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, 1200)),
      ]);
    };
    // 全分辨率裁图**仅在交付时刻**生成（列表演示用缩略图，避免 N 步 N 份全图落盘）
    let withShots = steps;
    try {
      const ids = steps.filter((s) => s.box).map((s) => s.id);
      if (ids.length) withShots = await window.cyberslots.webRecordAttach(sessionId, ids);
    } catch {
      withShots = steps; // 补图失败不阻塞交付（文本步骤本身可用）
    }
    const text = buildRecordingSelectionText(withShots, zh);
    // 交付前脱敏确认闸（工程环境/外部站点）：**send 与 tochat 两条交付路径同闸**——
    // 只给 send 挂闸会让「放入输入框」把站点结构信息绕过确认直接送进引擎。
    const envItem = withShots.find((s) => s.ownership !== 'local');
    if (envItem) {
      const ok = await gateWebSend({
        kind: 'annotations',
        n: withShots.length,
        n2: withShots.filter((s) => s.attachmentPath).length,
        url: envItem.url ?? envItem.title ?? '',
        ownership: envItem.ownership,
        confirmEnabled: get().settings?.browser.envAnnotateConfirm !== false,
      });
      if (!ok) return;
    }
    const crops = withShots.map((s) => s.attachmentPath).filter((p): p is string => !!p);
    // 附件序：逐步裁图在前（录制本体），用户粘贴的见图殿后。
    const attachments = [...crops, ...pasted];
    if (mode === 'send') {
      // 复核弹层补充的意图在前、录制块在后（块内自带不可信数据声明）。
      const body = note ? `${note}\n\n${text}` : text;
      set((s) => ({ webRecordings: { ...s.webRecordings, [sessionId]: [] } }));
      await claimCrops();
      // 忙碌语义对齐普通输入框：回合进行中/投递在途不裸发（并发 prompt 会被引擎
      // 拒收且静默丢失），转排队等空闲后自动派发；starting 不拦（主进程会等启动完）。
      const status = meta?.status;
      if (status === 'running' || status === 'awaiting' || get().sending[sessionId]) {
        get().enqueueTo(sessionId, body, attachments.length ? attachments : undefined);
        return;
      }
      void get().sendPromptTo(sessionId, body, attachments.length ? attachments : undefined).catch(() => undefined);
      return;
    }
    // tochat：作为选区引用进输入框（胶囊），用户可先补一句再发 —— 激活既有 tochat 语义。
    // **必须携带完整步骤**：AnnotationSelection 的既有字段只有 instruction/url，
    // 发送时由 serializeAnnotationSelection 序列化，缺 recording 就只剩一句标题。
    // 多图全带上：只留首图会让 N-1 张裁图既丢交付、又脱离登记变孤儿。
    // 粘贴图刻意不进 attachmentPaths：Composer 发送时会把它与自身附件合并，
    // 双写会重复上送 —— 粘贴图只经 composerDrafts 回填输入框附件通道。
    const ann: AnnotationSelection = {
      id: `rec-${Date.now().toString(36)}`,
      kind: 'annotation',
      instruction: zh ? `录制: ${withShots.length} 步` : `Recording: ${withShots.length} steps`,
      url: withShots[0]?.url ?? '',
      attachmentPath: crops[0],
      attachmentPaths: crops.length ? crops : undefined,
      // 缩略图（base64 data URL）剥掉再入胶囊：选区随消息落盘，N 步缩略图会把会话
      // JSON 撑到数百 KB～MB 级；展示层一律按附件路径重新读图，不依赖这份内联副本。
      recording: withShots.map((s) => (s.thumbDataUrl ? { ...s, thumbDataUrl: undefined } : s)),
    };
    get().addSelection(sessionId, ann);
    // 与 send 同源：主进程清空并停止录制（页内条随之收起），镜像同帧归零。
    // 只清镜像会让 next 快照把步骤捞回来，与已进输入框的胶囊重复。
    set((s) => ({ webRecordings: { ...s.webRecordings, [sessionId]: [] } }));
    // 胶囊已引用这批裁图（随后随消息发出）：同 send 一样在返回前完成交付确认。
    await claimCrops();
    // 复核弹层的意图文字与粘贴图片**追加**回输入框（非破坏性：不动用户已有
    // 草稿/胶囊/附件）：Composer 消费即清，用户可继续编辑、与其他上下文合并后再发。
    if (note || pasted.length) {
      get().appendComposerDraft(sessionId, { text: note, images: pasted });
    }
  },

  async discardWebRecording(sessionId) {
    set((s) => ({ webRecordings: { ...s.webRecordings, [sessionId]: [] } }));
    await window.cyberslots.webRecordClear(sessionId).catch(() => undefined);
  },

  appendComposerDraft(sessionId, payload) {
    const text = payload.text?.trim() ?? '';
    const images = (payload.images ?? []).filter((p) => !!p);
    if (!text && !images.length) return;
    set((s) => ({
      composerAppends: {
        ...s.composerAppends,
        [sessionId]: { text: text || undefined, images: images.length ? images : undefined, nonce: Date.now() },
      },
    }));
  },

  async sendExternalAnnotation(sessionId, payload) {
    if (!payload.items.length) return false;
    // 外部窗口截图一律按 external 过脱敏闸（V1.5 降级形态；截图无 key 可扫，走截图文案）。
    const ok = await gateWebSend({
      kind: 'extShots',
      n: payload.items.length,
      n2: payload.items.length + 1 + (payload.extraAttachmentPaths?.length ?? 0),
      url: payload.windowTitle,
      ownership: 'external',
      confirmEnabled: get().settings?.browser.envAnnotateConfirm !== false,
    });
    // 闸上取消：返回 false 让编辑浮层保留框与指令（对齐清单合并发送「取消则保留」语义）
    if (!ok) return false;
    const text = buildExternalAnnotationMessage(payload, get().settings?.language !== 'en');
    // 附件序：各框裁剪图在前，整窗截图殿后（agent 先看局部再看全局），用户粘贴图收尾。
    const attachments = [
      ...payload.items.map((i) => i.attachmentPath),
      payload.fullShotPath,
      ...(payload.extraAttachmentPaths ?? []),
    ];
    // 不进验收闭环：§5.6 复验依赖内置浏览器视图按 selector/box 重裁，
    // 任意外部窗口无法重截，登记了只会得到无法复验的待验收卡（刻意跳过 record）。
    void get()
      .sendPromptTo(sessionId, text, attachments)
      .catch(() => undefined);
    return true;
  },

  async sendWebErrorReport(sessionId, opts) {
    let rep: WebErrorReport | null = null;
    try {
      rep = await window.cyberslots.webErrorReport(sessionId);
    } catch {
      return false;
    }
    if (!rep || (!rep.consoleErrors.length && !rep.netErrors.length)) return false;
    // 工程环境先过脱敏确认闸：报错串里的 key=value 形态扫一遍敏感 key。
    const ok = await gateWebSend({
      kind: 'errorReport',
      n: rep.consoleErrors.length,
      n2: rep.netErrors.length,
      url: rep.url,
      ownership: rep.ownership,
      confirmEnabled: get().settings?.browser.envAnnotateConfirm !== false,
      hits: scanTextSensitive([...rep.consoleErrors, ...rep.netErrors]),
    });
    if (!ok) return false;
    // 验收闭环（§5.6）：报错反馈同属批注类批次（无图条目，只参与回合归因/待验收转换）。
    useWebAcceptStore.getState().recordErrorReport(sessionId, rep);
    const reportText = buildWebErrorReportMessage(rep, get().settings?.language !== 'en');
    const note = opts?.note?.trim() ?? '';
    const text = note ? `${note}\n\n${reportText}` : reportText;
    const attachments = (opts?.attachments ?? []).filter((p): p is string => !!p);
    // 忙碌语义对齐普通输入框/steer：回合进行中（running/awaiting）或在途投递
    // （sending）时不裸发 —— 并发 prompt 在 claude 下会被引擎拒收且静默丢失，
    // 转排队等 turn.ended 后自动派发。starting 不拦（主进程会等启动完再投递，
    // 排队反而滞留到下个 turn.ended）。归档会话只读：不排队不发送。
    const meta = get().sessions.find((m) => m.id === sessionId);
    if (!meta?.archived) {
      const status = meta?.status;
      if (status === 'running' || status === 'awaiting' || get().sending[sessionId]) {
        get().enqueueTo(sessionId, text, attachments.length ? attachments : undefined);
        return true;
      }
    }
    void get()
      .sendPromptTo(sessionId, text, attachments.length ? attachments : undefined)
      .catch(() => undefined);
    return true;
  },

  snoozeDecision(sessionId, requestId) {
    set((s) => {
      const cur = s.snoozedDecisions[sessionId] ?? [];
      if (cur.includes(requestId)) return {};
      return { snoozedDecisions: { ...s.snoozedDecisions, [sessionId]: [...cur, requestId] } };
    });
  },

  resumeDecisions(sessionId) {
    set((s) => {
      if (!s.snoozedDecisions[sessionId]?.length) return {};
      const next = { ...s.snoozedDecisions };
      delete next[sessionId];
      return { snoozedDecisions: next };
    });
  },

  dismissPlan(sessionId, signature) {
    const next = { ...get().planDismissed, [sessionId]: signature };
    persistDismissMap(PLAN_DISMISS_KEY, next);
    set({ planDismissed: next });
  },

  dismissChanges(sessionId, signature) {
    const next = { ...get().dismissedChanges, [sessionId]: signature };
    persistDismissMap(CHANGES_DISMISS_KEY, next);
    set({ dismissedChanges: next });
  },

  dismissShadowRefusal(sessionId, signature) {
    const next = { ...get().dismissedShadowRefusal, [sessionId]: signature };
    persistDismissMap(SHADOW_DISMISS_KEY, next);
    set({ dismissedShadowRefusal: next });
  },

  dismissContextOverflow(sessionId, signature) {
    const next = { ...get().dismissedContextOverflow, [sessionId]: signature };
    persistDismissMap(CTX_OVERFLOW_DISMISS_KEY, next);
    set({ dismissedContextOverflow: next });
  },

  dismissTower(sessionId, signature) {
    const next = { ...get().dismissedTower, [sessionId]: signature };
    persistDismissMap(TOWER_DISMISS_KEY, next);
    set({ dismissedTower: next });
  },

  dismissBackgroundRail(sessionId, signature) {
    // 会话级瞬态记忆（不落 localStorage）：任务结构签名变化即自动重现；
    // 跨重启保留没有意义（重启后引擎台账与消息流都会重新对账）。
    mutateUi(set, sessionId, (ui) => ({ ...ui, backgroundRailDismissed: signature }));
  },

  requestModelPicker(sessionId) {
    set((s) => ({ modelPickerRequests: { ...s.modelPickerRequests, [sessionId]: (s.modelPickerRequests[sessionId] ?? 0) + 1 } }));
  },

  refreshSessionChanges(sessionId) {
    set((s) => ({ changesRefreshTick: { ...s.changesRefreshTick, [sessionId]: (s.changesRefreshTick[sessionId] ?? 0) + 1 } }));
  },

  addDiffComment(sessionId, path, line, body) {
    const text = body.trim();
    if (!text) return;
    const comment: DiffComment = {
      id: crypto.randomUUID(),
      path,
      line: Math.max(0, Math.round(line)),
      body: text,
      createdAt: Date.now(),
    };
    const next: Record<string, DiffComment[]> = {
      ...get().diffComments,
      [sessionId]: [...(get().diffComments[sessionId] ?? []), comment],
    };
    persistDiffComments(next);
    set({ diffComments: next });
  },

  deleteDiffComment(sessionId, id) {
    const next: Record<string, DiffComment[]> = {
      ...get().diffComments,
      [sessionId]: (get().diffComments[sessionId] ?? []).filter((c) => c.id !== id),
    };
    persistDiffComments(next);
    set({ diffComments: next });
  },

  markDiffCommentsSent(sessionId, ids) {
    const idSet = new Set(ids);
    const next: Record<string, DiffComment[]> = {
      ...get().diffComments,
      [sessionId]: (get().diffComments[sessionId] ?? []).map((c) => (idSet.has(c.id) && !c.sentAt ? { ...c, sentAt: Date.now() } : c)),
    };
    persistDiffComments(next);
    set({ diffComments: next });
  },

  clearSentDiffComments(sessionId, path) {
    const next: Record<string, DiffComment[]> = {
      ...get().diffComments,
      [sessionId]: (get().diffComments[sessionId] ?? []).filter((c) => c.path !== path || !c.sentAt),
    };
    persistDiffComments(next);
    set({ diffComments: next });
  },

  async requestFilePreview(sessionId, rawPath, line) {
    const result = await resolveSessionFile(sessionId, rawPath);
    if (!result.ok) return result;
    set((s) => ({ pendingFilePreview: { ...s.pendingFilePreview, [sessionId]: { path: result.path, nonce: Date.now(), ...(line ? { line } : {}) } } }));
    return result;
  },
  requestChangePreview(sessionId, rawPath) {
    const meta = get().sessions.find((m) => m.id === sessionId);
    // 非 work 会话没有变更面板 — 点击回退为卡内展开（EditCard 自行判断）。
    if (!meta || meta.chatMode !== 'work') return;
    const path = resolvePanelPath(meta.cwd, rawPath);
    set((s) => ({ pendingChangePreview: { ...s.pendingChangePreview, [sessionId]: { path, nonce: Date.now() } } }));
  },

  /** 换引擎继续聊：history-replay branch onto the other engine。
   *  空白会话主进程原地换引擎（返回同 id，不产生分支）— 此时重置该会话
   *  的 per-session ui：旧引擎推过的模型/模式/命令残留会在新引擎首次推送前
   *  误显示；消息本为空（主进程以 messages.length===0 判定），无历史可丢。 */
  async forkToEngine(id, engine, opts) {
    // 单飞防重复：切换引擎要回放/转写历史，可能耗时数秒。在途期间后续点击
    // 直接忽略（EngineBadge 同步禁用并显示进行中），否则每次点击都会在主进程
    // fork 出一个新引擎分支——主进程虽有同键汇合兜底，渲染层必须先挡住。
    // 预检在途同样挡：预检还没结论就 fork 会绕过超窗闸门（正是 beginEngineSwitch
    // 要消除的行为）——beginEngineSwitch 交棒时已同步清掉该标记，不会自锁。
    if (get().engineSwitch || get().engineSwitchPlanning) return;
    set({ engineSwitch: { sessionId: id, engine } });
    // 切换引擎同样过 workspaceTrust：目标引擎在该目录未信任 → 先弹确认框，
    // 确认后 resume 重试本动作（主进程 startRuntime 仍有硬卡口兜底）。
    const forkMeta = get().sessions.find((m) => m.id === id);
    const forkWs = forkMeta?.workspaceId
      ? get().settings?.workspaces.find((w) => w.id === forkMeta.workspaceId)
      : undefined;
    const forkCwd = forkWs?.folders[0] ?? forkMeta?.cwd ?? '';
    if (forkCwd && engine !== 'antigravity' && !get().settings?.workspaceAutoTrust) {
      const chk = await window.cyberslots.trustCheck({ engine, cwd: forkCwd }).catch(() => undefined);
      if (chk && !chk.trusted) {
        // 释放在途锁：本动作尚未真正开始（只是先问信任）。不释放的话，resume
        // 回调重入 forkToEngine 会被上面那把锁吞掉 —— 用户确认信任后切换静默
        // 不发生、引擎徽章永久转圈且禁用（此前只能重载窗口）。
        set({ engineSwitch: null });
        useTrustStore.getState().requestTrust({ engine, cwd: forkCwd, resume: () => get().forkToEngine(id, engine, opts) });
        return;
      }
    }
    set({ creating: true, creatingEngine: engine });
    try {
      const meta = await withIpcTimeout(window.cyberslots.sessionForkEngine(id, engine, opts), '切换引擎');
      const inPlace = meta.id === id;
      set((s) => {
        // 输入框草稿（正文/附件/图片）随切换带到新会话：原地换引擎同 id
        // 无需迁移；fork 分支则复制一份，切回原分支草稿仍保留。
        const draft = s.drafts[id];
        const draftAttachments = s.draftAttachments[id];
        const draftSegments = s.draftSegments[id];
        return {
          sessions: [meta, ...s.sessions.filter((x) => x.id !== meta.id)],
          ui: inPlace
            ? { ...s.ui, [id]: emptyUi(meta) }
            : { ...s.ui, [meta.id]: seedMetaMode(s.ui[meta.id], meta) },
          drafts: inPlace || draft === undefined ? s.drafts : { ...s.drafts, [meta.id]: draft },
          draftSegments: inPlace || !draftSegments ? s.draftSegments : { ...s.draftSegments, [meta.id]: draftSegments },
          draftAttachments:
            inPlace || draftAttachments === undefined
              ? s.draftAttachments
              : { ...s.draftAttachments, [meta.id]: draftAttachments },
        };
      });
      // 引擎切换后旧引擎的思考深度档不再适用（各引擎档位值域/默认链不同）
      // → 新会话 override 清除，走新引擎默认解析链（原地换引擎时旧档会
      //  残留在这个 id 上，不清会跨引擎错误沿用）。opencode 目录无默认档
      //  字段，设置里配的默认思考深度（engineDefaults.effort，同
      //  createSession/openSidechat）显式注入为 override，否则切引擎后只会
      //  显示「跟随默认」而非配置的档位。
      const engineDef = get().settings?.engineDefaults?.[engine];
      if (engineDef?.effort) get().setSessionEffort(meta.id, engineDef.effort);
      else       if (get().efforts[meta.id] || meta.effort) get().setSessionEffort(meta.id, null);
      get().selectSession(meta.id);
      // 切引擎产生新分支（有历史）时主进程会挂「定时任务去向」rail；原地换引擎
      // （同 id）任务随会话天然跟随，不挂也不打扰。补拉任务列表保鲜候选清单。
      if (!inPlace) void get().loadCron();
    } catch (err) {
      rlog.error('chat', 'sessionForkEngine ipc failed', { sessionId: id, engine }, err);
      const raw = err instanceof Error ? err.message : String(err);
      const m = /Error invoking remote method '[^']+':\s*(?:Error:\s*)?([\s\S]*)$/.exec(raw);
      showToast({ message: `⚠ 切换引擎失败：${(m?.[1] || raw).trim()}`, kind: 'warn' });
    } finally {
      set({ creating: false, creatingEngine: null, engineSwitch: null });
    }
  },

  /** 切引擎统一入口：先预检（纯测量），再决定「直接切」还是「让用户决策」。
   *  桌面所有切引擎入口都应走这里，不要直接调 forkToEngine —— 直接调会绕过
   *  超窗闸门，让主进程静默压成有损种子（这正是本次要消除的行为）。
   *
   *  预检必须在**任何副作用之前**：tier==='over' 时用户取消，原会话分毫未动
   *  （不 fork、不建 worktree、不写盘）。tier 语义：
   *   - 'ok' / 'tight'：全量装得下 → 直接全量切（tight 曾由主进程发「建议压缩」
   *     公告，该公告已于 2026-10-01 按用户裁定删除：无损交接不提示）
   *     公告，桌面不复述，避免双份噪音）；
   *   - 'unknown'：目标窗口解析不到（契约要求不猜值）→ 按 ok 处理；
   *   - 'over'：全量装不下 → 置 engineSwitchOver 交对话框渲染。
   *  预检自身失败（IPC 报错/超时）不挡路：公告说明后按 ok 继续全量切 —— 主
   *  进程侧仍有硬闸门兜底，不能因为一次测量失败就把用户锁死在原引擎。
   *
   *  单飞：整段（含预检 await）占 `engineSwitchPlanning`。预检本身无副作用，但它
   *  是**决策的输入** —— 预检在途时放第二次点击进来，会出现「A 弹决策框 + B 直接
   *  fork」的并发，或决策框载荷被后一次覆盖（fork 出的分支与用户看到的数字不符）。 */
  async beginEngineSwitch(id, engine, opts) {
    // 单飞闸口：engineSwitch（fork 在途）与 engineSwitchPlanning（预检在途）任一
    // 非空即拒绝。在途期间重复点击直接忽略（EngineBadge 同步禁用）。
    if (get().engineSwitch || get().engineSwitchPlanning) return;
    set({ engineSwitchPlanning: { sessionId: id, engine } });
    let plan: EngineSwitchPlan | null = null;
    try {
      try {
        plan = await withIpcTimeout(window.cyberslots.sessionEngineSwitchPlan(id, engine, opts), '切换引擎预检');
      } catch (err) {
        rlog.error('chat', 'sessionEngineSwitchPlan ipc failed', { sessionId: id, engine }, err);
        const raw = err instanceof Error ? err.message : String(err);
        const m = /Error invoking remote method '[^']+':\s*(?:Error:\s*)?([\s\S]*)$/.exec(raw);
        // 走 i18n（契约 206）：与移动端同键同占位符（无占位符），细节换行附在第二行。
        showToast({ message: `${translate('engineSwitchPrecheckFailed')}\n${(m?.[1] || raw).trim()}`, kind: 'warn' });
      }
      // 目标模型明确不在目录：这不是「装不下」，换档位也救不了 —— 直接给出
      // 可行动提示，绝不把它混进 over 决策框（否则用户会以为选「正文全留」就能过）。
      if (plan?.targetModelIssue === 'not-in-catalog') {
        showToast({
          message: translate('engineSwitchTargetModelMissing', { model: plan.targetModelId }),
          kind: 'warn',
        });
        return;
      }
      // over 且没有原生交接可用 → 交决策框；有原生交接时全量档不经过文本种子，
      // 预检已按实际通道给 ok，直接继续 fork。
      if (plan?.tier === 'over' && !plan.nativeCapable) {
        // 不创建任何会话：把「有损裁剪」这个决定交还用户。**预检锁由 finally 释放** ——
        // 用户可能点取消，也可能转去点别的引擎；锁留到决策框期，取消后入口就永久
        // 禁用了（EngineBadge 一直转圈）。决策框期不持锁是有意为之：它不是「在途
        // 动作」而是一个等待人输入的静止态，占锁只会把用户锁死。真正的互斥在
        // fork 真正发起时由 forkToEngine 的 engineSwitch 接管。
        set({ engineSwitchOver: { sessionId: id, engine, plan, opts } });
        return;
      }
    } finally {
      // 三条出口（over / 继续 fork / 预检抛错）都经这里放锁，含「公告本身抛错」这类
      // 意外路径 —— 漏放一次入口就永久禁用，故不放逐分支手写释放。
      set({ engineSwitchPlanning: null });
    }
    // tier≠over（含预检抛错）：交棒给 forkToEngine 的单飞锁。finally 刚同步清掉预检
    // 标记，紧接着调用 forkToEngine —— 后者首行同步置 engineSwitch，两把锁首尾相接，
    // 不存在「谁都没锁」的窗口期。中途释放（先 await 再 fork）才会留下窗口：那正是
    // 这次要堵的洞。
    await get().forkToEngine(id, engine, { ...opts, handover: { mode: 'full' } });
  },

  /** 关闭「历史超出目标窗口」决策框（取消）：不 fork、不建会话，原会话不变。 */
  closeEngineSwitchOver() {
    if (get().engineSwitchOver) set({ engineSwitchOver: null });
  },

  /** 决策框选「正文全留」：显式有损交接（用户自己选的档位，不是我们替他选的）→
   *  真正 fork 并清决策态。清态放在 fork 之前：fork 失败时 Toast 已弹出，
   *  弹窗不该继续挂着（否则用户会以为还没执行）。
   *  2026-09-27：原先并列的「仅带最近 N 轮」已按用户口径删除（整轮丢弃正文）。 */
  /** 决策框选「正文全留」（唯一有损档）：取舍由主进程按预检同一个
   *  serializeHistoryFitted 算，渲染层不传切点（传了就是第二份口径，框里的数与
   *  真正带的量会劈叉）。 */
  async confirmEngineSwitchKeepProse() {
    const pending = get().engineSwitchOver;
    if (!pending) return;
    set({ engineSwitchOver: null });
    await get().forkToEngine(pending.sessionId, pending.engine, { ...pending.opts, handover: { mode: 'keep-prose' } });
  },

  async compactSession() {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    // 能力快照前置门（单一真源 = 主进程 capabilities.compact）：不支持的引擎
    // **不发必败 IPC**，直接给明确文案（`!== false` 与移动端同解；undefined =
    // 会话未启动过，按支持处理，启动后快照纠正）。
    if (get().sessions.find((m) => m.id === activeSessionId)?.capabilities?.compact === false) {
      showToast({ message: `⚠️ ${translate('compactUnsupported')}`, kind: 'warn' });
      return;
    }
    // 支持引擎的失败仍显性提示（剥掉 ipcRenderer.invoke 的包装前缀取主进程原消息）。
    try {
      await window.cyberslots.sessionCompact(activeSessionId);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const m = /Error invoking remote method '[^']+':\s*(?:Error:\s*)?([\s\S]*)$/.exec(raw);
      showToast({ message: `⚠️ ${(m?.[1] || raw).trim()}`, kind: 'warn' });
    }
  },

  async sendPrompt(text, attachments, selections) {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    await get().sendPromptTo(activeSessionId, text, attachments, undefined, selections);
  },

  async sendPromptTo(sessionId, text, attachments, enginePrefix, selections, webDebugCard, origin = 'user') {
    const { efforts } = get();
    // 用户主动发新消息 = 解除「停止」态 — 消账，免得回合已结束后
    // 才点的停止残留标记，误伤下个正常回合的队列派发。
    stopRequested.delete(sessionId);
    // 用户主动发新消息同样解除停止闩锁（与 turn.started 双保险：队列驱动的补发
    // 不经过本函数，靠 turn.started 解除）。
    userStopLatch.delete(sessionId);
    // 任何经渲染层的新发送都视为用户/队列接管：清掉重试终态（含 exhausted）。
    set((s) => ({ turnRetry: { ...s.turnRetry, [sessionId]: undefined } }));
    const typedText = text;
    // 选区引用序列化后注在正文最前（上下文在前、提问在后；
    // 引擎前缀/机器人指令仍保持最前）。
    text = serializeSelections(selections) + text;
    // enginePrefix（如 sidechat 只读指令）不入气泡，仅随请求下发。
    const sessionMeta = get().sessions.find((m) => m.id === sessionId);
    // 已归档会话只读：渲染层兜底拦截用户来源发送（不插乐观气泡，直接抛错），
    // cron/auto 等自动化来源仍走原链路。
    if (sessionMeta?.archived && origin === 'user') {
      throw new Error(
        (get().settings?.language ?? 'zh') === 'zh'
          ? '已归档不能继续输入，若需要输入请还原归档'
          : 'This chat is archived — restore it before sending messages',
      );
    }
    // 发送正文不再注入任何子代理委派提示词（swarmBoost 软引导已废除）：
    // 子代理派发交由模型按任务自主决策；kimi KAP 的原生 swarm_mode 由
    // ⚡ SwarmToggle 走 profile 下发，与正文无关。
    const finalText = enginePrefix ? `${enginePrefix}\n\n${text}` : text;
    // 自动化来源先过渲染层安全门：running/awaiting 时不直接投递，转排队等
    // 回合/审批结束后再发（避免先插乐观气泡又被主进程安全门撤回）。starting
    // 不拦截 —— 主进程 prompt 会等启动完成后投递，这里排队反而会滞留到
    // 下个 turn.ended。
    if (origin === 'auto') {
      const status = get().sessions.find((m) => m.id === sessionId)?.status;
      if (status === 'running' || status === 'awaiting') {
        get().enqueueTo(sessionId, typedText, attachments, selections, { source: 'auto' });
        return;
      }
    }
    const userMsg: UnifiedMessage = {
      kind: 'user',
      id: crypto.randomUUID(),
      turnId: -1,
      text: typedText,
      attachments,
      selections: selections?.length ? selections : undefined,
      webDebugCard,
      createdAt: Date.now(),
    };
    // 乐观气泡先上屏；落库由主进程承载（userMessageId 同 id，ops 回声原位替换）。
    mutateUi(set, sessionId, (ui) => ({ ...ui, messages: [...ui.messages, userMsg] }));
    // 本轮计时起点：必须在 sending 置位前盖章（守卫按忙碌态跳过）。
    stampTurnStart(set, get, sessionId);
    // 在途标记：引擎启动中也允许发送（主进程 prompt 会等启动完再投递），
    // 期间后续消息据此走排队，避免并发 prompt 打架。
    set((s) => ({ sending: { ...s.sending, [sessionId]: true } }));
    // First user message becomes the session title.
    const session = get().sessions.find((s) => s.id === sessionId);
    const firstMessage = !!(session && isDefaultTitle(session.title));
    if (firstMessage) {
      const sel0 = selections?.[0];
      const selTitle = sel0
        ? isTerminalSelection(sel0)
          ? sel0.fileName
          : isAnnotationSelection(sel0)
            ? sel0.instruction
            : isRaceArtifactSelection(sel0)
              ? sel0.title
              : `${sel0.fileName} ${selectionRangeLabel(sel0)}`
        : '';
      const title = typedText.slice(0, 24) || selTitle || session.title;
      autoTitleSession(get, set, sessionId, typedText, title);
    }
    // 思考深度下发值 = EffortPicker 的显示值（共享解析 src/renderer/src/effort.ts）：
    // 用户未显选档时，界面展示的默认档同样是用户意图 —— 引擎会话档是引擎侧
    // 持久状态（KAP 服务端/claude /effort/omp ACP），重启后 override 清空，
    // 不显式下发会静默沿用残留档，界面与实际运行脱节。explicit=false（opencode
    // 目录无默认档字段且未显选）或 undefined（无档位面）→ 不下发，跟随引擎当前档。
    const effortMeta = get().sessions.find((m) => m.id === sessionId);
    const effortModels = get().ui[sessionId]?.models;
    const effectiveEffort = resolveEffectiveEffort({
      engine: effortMeta?.engine,
      override: efforts[sessionId],
      activeModel: effortModels?.current || effortModels?.available[0] || effortMeta?.modelId || '',
      kimiModels: get().kimiModels,
      codexCatalog: get().codexCatalog,
      codexDefaultEffort: get().codexDefaultEffort,
      kimiCatalog: effortModels?.catalog,
      opencodeCatalog: get().opencodeCatalog,
      ompCatalog: get().ompCatalog,
      dshCatalog: get().dshCatalog,
      ompThinking: get().ui[sessionId]?.thinking,
    });
    // 步骤4：新会话首条消息前，agy 账号起跑预检（当前账号 blocked 或落后
    // 池内最优 ≥20pp 则先切后发；cache-only，miss/无锁直接起跑）。
    if (firstMessage && session?.engine === 'antigravity') {
      await maybePreCheckAgyAccount(get, sessionId);
    }
    try {
      await window.cyberslots.sessionPrompt({
        sessionId,
        text: finalText,
        // 气泡/落库用显示文本（用户真正打的那段）：引擎信封与只读护栏只随
        // 请求下发，落库后会被气泡渲染成用户自己说的话（且 undo/重发会再拼
        // 一遍信封 → 双份快照）。
        displayText: typedText,
        attachments,
        effort: effectiveEffort && effectiveEffort.explicit ? effectiveEffort.value : undefined,
        userMessageId: userMsg.id,
        origin,
        // 用户消息完整字段随调用下发：主进程权威消息库据此落库（渲染层只是视图）。
        selections: userMsg.selections,
        webDebugCard: userMsg.webDebugCard,
      }).catch((err) => {
        // workspaceTrust 卡口兜底（历史会话懒唤醒触发）：撤回乐观气泡，
        // 弹信任框，确认信任后整体重发本条（避免重复消息）。
        if (String(err?.message ?? err).includes('UNTRUSTED_WORKSPACE')) {
          const m = get().sessions.find((x) => x.id === sessionId);
          mutateUi(set, sessionId, (ui) => ({ ...ui, messages: ui.messages.filter((x) => x.id !== userMsg.id) }));
          if (m?.cwd) {
            useTrustStore.getState().requestTrust({
              engine: m.engine,
              cwd: m.cwd,
              resume: () => get().sendPromptTo(sessionId, typedText, attachments, enginePrefix, selections, undefined, origin),
            });
          }
          return;
        }
        // 主进程安全门复验拦截（转写/启动期间会话变忙）：撤回乐观气泡，
        // 转入同一 FIFO 队列，等空闲后自动补发 —— 自动消息不丢也不硬闯。
        if (String(err?.message ?? err).includes(AUTOMATED_PROMPT_BLOCKED) && origin === 'auto') {
          mutateUi(set, sessionId, (ui) => ({ ...ui, messages: ui.messages.filter((x) => x.id !== userMsg.id) }));
          get().enqueueTo(sessionId, typedText, attachments, selections, { source: 'auto' });
          return;
        }
        // superseded（agy 并发总闸拒绝）由调用方按场景静默吞（catchAutoResume），
        // 此处不重复记 error。
        if (!String(err?.message ?? err).includes('superseded')) {
          rlog.error('chat', 'sessionPrompt ipc failed', { sessionId, chars: finalText.length }, err);
        }
        throw err;
      });
    } finally {
      set((s) => ({ sending: { ...s.sending, [sessionId]: false } }));
    }
  },

  async sendRaceResult(sessionId, result) {
    const lang = (get().settings?.language ?? 'zh') as 'zh' | 'en';
    const delivery = {
      delivered: result.delivered,
      overridden: result.overridden,
      auditPassed: result.auditPassed,
      repairRound: result.repairRound,
      version: result.version,
      finalPlan: result.finalPlan,
    };
    // **交付态翻案走主进程权威**（不再在渲染层视图里"合并"）：一场赛马可能发
    // 两次结果（先「未交付」，用户事后人工放行再发一次「已交付（人工放行）」）。
    // 旧实现在**视图**里找同 raceId 的卡就地替换 —— 落库的仍是旧态，渲染层一
    // 重启就从磁盘水合回「未交付」，导出/搜索/换引擎种子也读到自相矛盾的正文
    //（2026-09-30 用户报障）。判据必须在权威侧：主进程确有该卡即就地改写并去重。
    //
    // **顺序红线**：patch 必须先于 announceSystem 完成 —— 手机端的三段式
    // refetch 由该公告的 noteAppended 驱动，反序会 refetch 到旧值且不再自动重取。
    let patched = false;
    try {
      patched = await window.cyberslots.sessionRaceResultPatch({ sessionId, raceId: result.raceId, delivery, lang });
    } catch (err) {
      // 翻案失败不该阻断交付：退化为「按首次交付落库」，卡状态由加载期收敛兜底。
      rlog.error('chat', 'sessionRaceResultPatch ipc failed', { sessionId, raceId: result.raceId }, err);
    }
    if (patched) {
      announceSystem(
        sessionId,
        lang === 'zh'
          ? `赛马成果已人工放行交付（最终方案 v${result.version}）。`
          : `Race results delivered via manual override (final plan v${result.version}).`,
      );
      return;
    }
    // 主进程无卡 = 首次交付：走正常落库路径（append + 通知引擎）。
    // 守卫只该守这条真会向引擎注入 prompt 的路径 —— 放在函数最上方会让
    // 「宿主正忙时放行」变成卡永远陈旧（宿主常驻不淘汰，加载期收敛也够不着，
    // 只能重启才修好），而上面的 patch 是元数据直写、不需要会话空闲。
    const hostStatus = get().sessions.find((m) => m.id === sessionId)?.status;
    if (hostStatus === 'running' || hostStatus === 'awaiting') {
      throw new Error(`${AUTOMATED_PROMPT_BLOCKED}:${hostStatus}`);
    }
    const engineText = buildRaceResultReport(
      { ...delivery, prompt: result.prompt },
      lang,
    );
    // user 消息携带 raceResult 标记 —— UI 渲染为赛马结果卡片，而非普通用户气泡。
    // text 存完整汇报文本（持久化 + compact 时保留语义）。
    const userMsg: UnifiedMessage = {
      kind: 'user',
      id: crypto.randomUUID(),
      turnId: -1,
      text: engineText,
      createdAt: Date.now(),
      raceResult: result,
    };
    // 乐观气泡先上屏；落库由主进程承载（userMessageId 同 id，ops 回声原位替换）。
    mutateUi(set, sessionId, (ui) => ({ ...ui, messages: [...ui.messages, userMsg] }));
    // 本轮计时起点：必须在 sending 置位前盖章（守卫按忙碌态跳过）。
    stampTurnStart(set, get, sessionId);
    set((s) => ({ sending: { ...s.sending, [sessionId]: true } }));
    try {
      await window.cyberslots.sessionPrompt({
        sessionId,
        text: engineText,
        userMessageId: userMsg.id,
        origin: 'auto',
        // 赛马结果卡随用户消息落库（主进程权威消息库）。
        raceResult: result,
      }).catch((err) => {
        // 主进程复验仍被安全门拦截：撤回未送达的结果卡，再交给调用方降级公告。
        if (String(err?.message ?? err).includes(AUTOMATED_PROMPT_BLOCKED)) {
          mutateUi(set, sessionId, (ui) => ({ ...ui, messages: ui.messages.filter((x) => x.id !== userMsg.id) }));
        }
        rlog.error('chat', 'sendRaceResult prompt failed', { sessionId, raceId: result.raceId }, err);
        throw err;
      });
    } finally {
      set((s) => ({ sending: { ...s.sending, [sessionId]: false } }));
    }
  },

  openAgySwitch(sessionId) {
    set({ agySwitchFor: sessionId });
  },
  closeAgySwitch() {
    set({ agySwitchFor: null });
  },
  async switchAgyAccount(accountId, continueSessionId) {
    const res = await window.cyberslots.agyAccountSwitch(accountId);
    set({ agySwitchFor: null });
    // 步骤6：手动切号成功同样复活曾因互斥/熔断停滞的赛马选手（精确补跑、幂等）。
    drainRaceRescue();
    // 切号后接回任务：赛马角色会话走 raceResume（重跑当前阶段，而非
    // 把「继续」发给编排器不监听的隐藏角色会话）；普通会话发「继续」
    // —— agy 从本地库重放整段历史给新账号，跨账号续接不丢上下文
    // （实测坐实，见 原内部文档 §3.8）。
    if (continueSessionId) {
      const meta = get().sessions.find((m) => m.id === continueSessionId);
      if (meta?.raceId) void window.cyberslots.raceResume(meta.raceId);
      else void get().sendPromptTo(continueSessionId, '继续', undefined, undefined, undefined, undefined, 'auto').catch(catchAutoResume(continueSessionId, 'manual-switch'));
    }
    return res;
  },

  addSelection(sessionId, sel) {
    set((s) => {
      const list = s.selections[sessionId] ?? [];
      // 同出处同内容不重复添加（文件按路径+行号，终端按 tab+快照，赛马产物按
      // raceId+类别+正文快照 —— finalPlan 重定稿出新版本后正文变化、允许再引用；
      // 避免卡片刷屏 —— 同一产物两处入口连点会插两颗相同胶囊）。
      const dup = list.some((x) => {
        if (isAnnotationSelection(sel) || isAnnotationSelection(x)) {
          return isAnnotationSelection(sel) && isAnnotationSelection(x)
            ? x.id === sel.id || (x.instruction === sel.instruction && x.url === sel.url)
            : false;
        }
        if (isTerminalSelection(sel) && isTerminalSelection(x)) {
          return x.termId === sel.termId && x.text === sel.text;
        }
        if (isCodeSelection(sel) && isCodeSelection(x)) {
          return x.path === sel.path && x.startLine === sel.startLine && x.endLine === sel.endLine;
        }
        if (isRaceArtifactSelection(sel) && isRaceArtifactSelection(x)) {
          return x.raceId === sel.raceId && x.artifactKind === sel.artifactKind && x.text === sel.text;
        }
        return false;
      });
      if (dup) return {};
      return { selections: { ...s.selections, [sessionId]: [...list, sel] } };
    });
  },

  removeSelection(sessionId, id) {
    set((s) => ({
      selections: { ...s.selections, [sessionId]: (s.selections[sessionId] ?? []).filter((x) => x.id !== id) },
    }));
  },

  clearSelections(sessionId) {
    set((s) => ({ selections: { ...s.selections, [sessionId]: [] } }));
  },

  async cancel() {
    const { activeSessionId } = get();
    if (activeSessionId) await get().cancelSession(activeSessionId);
  },

  async cancelTurnRetry(sessionId) {
    // 乐观清态：主进程随后会补 turn.retry.cancelled 事件并落错误卡状态。
    set((s) => ({ turnRetry: { ...s.turnRetry, [sessionId]: undefined } }));
    try {
      await window.cyberslots.sessionRetryCancel(sessionId);
    } catch (err) {
      rlog.warn('chat', 'sessionRetryCancel ipc failed', { sessionId, err: String(err) });
    }
  },

  async cancelSession(sessionId) {
    // 先记账再发请求：中断落地时（turn.ended）据此按「用户停止」收尾。
    if (get().cancelling[sessionId]) return;
    stopRequested.add(sessionId);
    userStopLatch.add(sessionId);
    set((s) => ({ cancelling: { ...s.cancelling, [sessionId]: true } }));
    let failed = false;
    try {
      const res = await window.cyberslots.sessionCancel(sessionId);
      if (res?.goalPauseFailed) {
        const lang = get().settings?.language ?? 'zh';
        showToast({
          message:
            lang === 'zh'
              ? '⚠ 已发停止，但 goal 暂停失败：引擎可能自动续跑；若再次运行请再点一次停止。'
              : '⚠ Stop sent, but goal pause failed — the engine may auto-continue; press stop again if it resumes.',
          kind: 'warn',
        });
      }
    } catch (err) {
      // 中止被引擎拒绝/请求失败必须显性化 — 静默吞掉的话「点停止没反应」无从排查。
      failed = true;
      const emsg = err instanceof Error ? err.message : String(err);
      showToast({
        message: (get().settings?.language ?? 'zh') === 'zh' ? `⚠ 中止失败：${emsg}` : `⚠ Cancel failed: ${emsg}`,
        kind: 'warn',
      });
    } finally {
      // 请求本身失败 → 立刻复位，允许用户重试；只有请求成功才进入「等待引擎收尾」。
      if (failed) {
        clearCancelling(set, sessionId);
        return;
      }
      const meta = get().sessions.find((m) => m.id === sessionId);
      // 引擎已不在运行 → 立刻复位；仍在 running/awaiting → 保持「正在停止」
      // 直到 turn.ended / 状态回落，避免 ACP notify 型 cancel 立刻复位导致连点。
      if (!meta || (meta.status !== 'running' && meta.status !== 'awaiting')) {
        clearCancelling(set, sessionId);
        return;
      }
      const existing = cancelWatchdogs.get(sessionId);
      if (existing) clearTimeout(existing);
      cancelWatchdogs.set(
        sessionId,
        setTimeout(() => {
          if (!get().cancelling[sessionId]) return;
          const lang = get().settings?.language ?? 'zh';
          showToast({
            message:
              lang === 'zh'
                ? '⚠ 引擎长时间未确认停止（回合可能仍在运行）；按钮已恢复，可再次停止或检查引擎。'
                : '⚠ Engine did not confirm the stop for a long time (the turn may still be running); the button is back — stop again or check the engine.',
            kind: 'warn',
          });
          clearCancelling(set, sessionId);
        }, 15_000),
      );
    }
  },

  async skipHistoryVision(sessionId) {
    try {
      await window.cyberslots.sessionVisionSkipHistory(sessionId);
    } catch (err) {
      // 跳过请求失败要显性化；历史批若还在跑，按钮仍可再次点击。
      const emsg = err instanceof Error ? err.message : String(err);
      showToast({
        message:
          (get().settings?.language ?? 'zh') === 'zh'
            ? `⚠ 跳过历史图片转写失败：${emsg}`
            : `⚠ Failed to skip history image transcription: ${emsg}`,
        kind: 'warn',
      });
    }
  },

  async undoToMessage(sessionId, messageId) {
    if (get().undoing[sessionId]) return;
    // 已归档会话只读：回退入口已在 UI 隐藏，这里兜底拦截竞态/直接调用。
    if (get().sessions.find((m) => m.id === sessionId)?.archived) return;
    set((s) => ({ undoing: { ...s.undoing, [sessionId]: true } }));
    let completed = false;
    try {
      const removed = await window.cyberslots.sessionUndo(sessionId, messageId);
      mutateUi(set, sessionId, (ui) => {
        const idx = ui.messages.findIndex((m) => m.kind === 'user' && m.id === messageId);
        return idx < 0 ? ui : { ...ui, messages: ui.messages.slice(0, idx) };
      });
      set((s) => ({
        composerDrafts: {
          ...s.composerDrafts,
          [sessionId]: { text: removed.text, attachments: removed.attachments, selections: removed.selections, goal: removed.sentAsGoal || undefined, nonce: Date.now() },
        },
      }));
      completed = true;
    } catch (err) {
      // 弹窗确认后可能已切走：这里显性化错误，不依赖确认弹窗仍挂载。
      const emsg = err instanceof Error ? err.message : String(err);
      // 主进程库里该提问已不存在 = 本端视图持陈旧历史（另一端回退过、本端截断
      // 通知漏收/被吞），**或**该气泡是渲染层本地构造、从未落库的幽灵
      //（投递期中止/引擎启动失败 → 主进程 appendUser 从未执行）。
      // 这是一次**视图与库分叉**的证据，不只是「回退失败」：不收敛的话幽灵会
      // 一直留着、用户反复点它反复失败。两步收口：
      //  ① 就地按 id 移除该气泡 —— 主进程已**权威否定**这条消息的存在，
      //     不是启发式判断（同 applySessionMessagesTruncated 的按 id 截断口径）；
      //  ② 强制重水合对齐 —— 收敛同 id 之外的其它陈旧段（turnId>=0 的跨端幽灵）。
      // 顺序有讲究：先移除再水合，水合合并时该 id 已不在 live 里，不会被
      // mergeHydratedMessages 的「保留 turnId===-1 本地消息」规则再放行一次。
      if (/未找到该提问|Question message not found/i.test(emsg)) {
        mutateUi(set, sessionId, (ui) => ({
          ...ui,
          messages: ui.messages.filter((m) => m.id !== messageId),
        }));
        get().hydrateSession(sessionId, { force: true });
      }
      showToast({
        message:
          (get().settings?.language ?? 'zh') === 'zh'
            ? `⚠ 回退失败：${emsg}`
            : `⚠ Undo failed: ${emsg}`,
        kind: 'warn',
      });
      throw err;
    } finally {
      set((s) => ({ undoing: { ...s.undoing, [sessionId]: false } }));
      // 回退期间用户在目标会话的输入会走排队；事务成功后才补发，避免失败后乱序。
      if (completed) {
        const queue = get().queues[sessionId];
        if (queue?.length) dispatchNextQueued(get, set, sessionId);
      }
    }
  },

  async setModel(modelId, targetSessionId) {
    const { activeSessionId } = get();
    // 显式目标优先 — sidechat 面板挂载时主会话仍是 activeSessionId，
    // 不传会把模型切到主会话、分支永远收不到（「切了没反应」根因）。
    const sessionId = targetSessionId ?? activeSessionId;
    if (!sessionId) return;
    const prevModel = get().ui[sessionId]?.models.current ?? '';
    const prevMetaModel = get().sessions.find((m) => m.id === sessionId)?.modelId;
    // 乐观更新 — 引擎侧 models.update 未必即时回推，不先更新的话选择器按钮
    // 文字要等一轮 IPC + 事件回推才变（主进程忙时体感就是「点一下卡一下」）。
    if (modelId !== prevModel) {
      mutateUi(set, sessionId, (ui) => ({ ...ui, models: { ...ui.models, current: modelId } }));
    }
    if (modelId !== prevMetaModel) {
      set((s) => ({
        sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, modelId } : m)),
      }));
    }
    try {
      await window.cyberslots.sessionSetModel(sessionId, modelId);
      // 引擎确认后立刻同步上下文窗口大小——乐观更新只改了选择器文字，
      // 圆圈占比不该等到下个回合 usage.update 才刷新。
      syncUsageContextWindow(get, set, sessionId, modelId);
      // 登记手动选择宽限：满窗降切在宽限期内不得把用户刚选的模型顶回去。
      manualModelPicks.set(sessionId, { modelId, at: Date.now() });
    } catch (err) {
      // 失败回滚 — 仅当当前仍等于本次目标时回滚，避免快速连点 A→B 时
      // A 的失败把 B 的成功回滚掉。
      const st = get();
      const uiCur = st.ui[sessionId]?.models.current;
      const metaCur = st.sessions.find((m) => m.id === sessionId)?.modelId;
      if (uiCur === modelId) {
        mutateUi(set, sessionId, (ui) => ({ ...ui, models: { ...ui.models, current: prevModel } }));
      }
      if (metaCur === modelId) {
        set((s) => ({
          sessions: s.sessions.map((m) =>
            m.id === sessionId ? { ...m, modelId: prevMetaModel ?? '' } : m,
          ),
        }));
      }
      // 引擎拒绝/请求失败必须显性化 — 静默吞掉的话「切模型没反应」无从排查。
      // 但它是**一次性操作反馈**（非会话事实），走瞬态 Toast 而非消息流落盘（契约 306）。
      showToast({ message: `⚠ 切换模型失败（${modelId}）：${err instanceof Error ? err.message : String(err)}`, kind: 'warn' });
    }
  },

    async setSubagentModel(sessionId, slug, model) {
      const meta = get().sessions.find((m) => m.id === sessionId);
      if (!meta) return;
      const engine = meta.engine;
      if (subagentCapability(engine)?.scope === 'global') {
        // 引擎级作用域（opencode/kimi）不走会话覆盖：UI 已把入口改成只读 + 引导去
        // 设置页，主进程同口径也会抛错。这里**不再**替用户写 settings.subagentRoles
        // ——那把「会话内选一个模型」放大成整引擎角色表写入（跨端并发还会回滚另一端），
        // 且内置角色未存过时 map 不到任何行、整表原样写回等于静默无操作。
        showToast({ message: '该引擎的子代理模型是引擎级设置，请在设置页「子代理角色」中修改', kind: 'warn' });
        return;
      }
      const prev = meta.subagentOverrides?.[engine]?.[slug];
      const prevEngineOverrides = meta.subagentOverrides?.[engine] ?? {};
      // 乐观更新会话覆盖：菜单行立即切到新值 + 待生效标记点亮。
      set((s) => ({
        sessions: s.sessions.map((m) =>
          m.id === sessionId
            ? {
                ...m,
                subagentOverrides: {
                  ...(m.subagentOverrides ?? {}),
                  [engine]: { ...prevEngineOverrides, [slug]: model },
                },
              }
            : m,
        ),
        ui: {
          ...s.ui,
          [sessionId]: {
            ...(s.ui[sessionId] ?? emptyUi()),
            subagents: { ...(s.ui[sessionId]?.subagents ?? {}), pendingKey: 'pending' },
          },
        },
      }));
      try {
        await window.cyberslots.sessionSetSubagentModel(sessionId, engine, slug, model);
      } catch (err) {
        const cur = get().sessions.find((m) => m.id === sessionId);
        if (cur?.subagentOverrides?.[engine]?.[slug] === model) {
          set((s) => ({
            sessions: s.sessions.map((m) =>
              m.id === sessionId
                ? {
                    ...m,
                    subagentOverrides: {
                      ...(m.subagentOverrides ?? {}),
                      [engine]: { ...(m.subagentOverrides?.[engine] ?? {}), [slug]: prev ?? 'inherit' },
                    },
                  }
                : m,
            ),
            ui: {
              ...s.ui,
              [sessionId]: {
                ...(s.ui[sessionId] ?? emptyUi()),
                subagents: { ...(s.ui[sessionId]?.subagents ?? {}), pendingKey: undefined },
              },
            },
          }));
        }
        showToast({ message: `⚠ 设置子代理模型失败（${slug}）：${err instanceof Error ? err.message : String(err)}`, kind: 'warn' });
      }
    },


  async setMode(mode) {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    try {
      // Main returns the effective permission mode; sync meta and UI directly.
      const effective = await window.cyberslots.sessionSetMode(activeSessionId, mode);
      set((s) => ({
        sessions: s.sessions.map((m) =>
          m.id === activeSessionId ? { ...m, permissionMode: effective } : m,
        ),
      }));
      mutateUi(set, activeSessionId, (ui) => ({ ...ui, modes: { ...ui.modes, current: effective } }));
    } catch (err) {
      // Same as setModel: surface failures without optimistic UI updates.
      showToast({ message: `⚠ 切换权限模式失败：${err instanceof Error ? err.message : String(err)}`, kind: 'warn' });
      return;
    }
  },

  async setPlanMode(active) {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    // dsh + minimal 会话无 Plan 轴（引擎未挂载 plan-mode）：渲染层在任何调用点
    // 都不把请求 true 发往主进程（UI 按钮已禁用，这里是未来调用点的兜底）。
    const meta = get().sessions.find((m) => m.id === activeSessionId);
    const requested = meta && !planModeSupported(meta.engine, meta.agentPreset) ? false : active;
    try {
      // Main returns the effective plan toggle; sync meta and UI directly.
      const effective = await window.cyberslots.sessionSetPlanMode(activeSessionId, requested);
      set((s) => ({
        sessions: s.sessions.map((m) =>
          m.id === activeSessionId ? { ...m, planMode: effective } : m,
        ),
      }));
      mutateUi(set, activeSessionId, (ui) => ({ ...ui, modes: { ...ui.modes, planMode: effective } }));
    } catch (err) {
      // Same as setMode: surface failures without optimistic UI updates.
      showToast({ message: `⚠ 切换计划模式失败：${err instanceof Error ? err.message : String(err)}`, kind: 'warn' });
      return;
    }
  },

  async answerPermission(requestId, optionId) {
    const { activeSessionId } = get();
    if (activeSessionId) {
      await window.cyberslots.sessionAnswerPermission({
        sessionId: activeSessionId,
        requestId,
        optionId,
      });
    }
  },

  async answerPermissionTo(sessionId, requestId, optionId, note) {
    await window.cyberslots.sessionAnswerPermission({ sessionId, requestId, optionId, note });
    // 乐观标记已应答 — permission.resolved 未必即时回推，卡面按钮需立即定格。
    const cleanNote = note?.trim();
    mutateUi(set, sessionId, (ui) => ({
      ...ui,
      messages: ui.messages.map((m) => {
        if ((m.kind !== 'permission' && m.kind !== 'ask_user') || m.requestId !== requestId || m.answeredOptionId !== undefined) return m;
        // 多选作答：留 id 集；首项落 answeredOptionId 作未答哨兵。
        if (m.kind === 'ask_user') {
          if (Array.isArray(optionId)) {
            return {
              ...m,
              answeredOptionIds: optionId,
              answeredOptionId: optionId[0] ?? (cleanNote ? '__note__' : '__cancelled__'),
              answeredNote: cleanNote ?? m.answeredNote,
            };
          }
          return {
            ...m,
            answeredOptionId: optionId ?? (cleanNote ? '__note__' : '__cancelled__'),
            answeredNote: cleanNote ?? m.answeredNote,
          };
        }
        return {
          ...m,
          answeredOptionId: Array.isArray(optionId) ? optionId[0] ?? '__cancelled__' : optionId ?? '__cancelled__',
        };
      }),
    }));
  },

  noteAskUserAnswer(sessionId, requestId, note) {
    // 视图就地更新；落库由随后的 answerPermission（note 透传）在主进程承载。
    mutateUi(set, sessionId, (ui) => ({
      ...ui,
      messages: ui.messages.map((m) => (m.kind === 'ask_user' && m.requestId === requestId ? { ...m, answeredNote: note } : m)),
    }));
  },

  markPlanImplemented(sessionId, messageId) {
    // 乐观更新视图；主进程落库 + plan-implemented 广播回声（幂等，双端对账）。
    mutateUi(set, sessionId, (ui) => ({
      ...ui,
      messages: ui.messages.map((m) => (m.kind === 'text' && m.id === messageId ? { ...m, planImplemented: true } : m)),
    }));
    void window.cyberslots.sessionMarkPlanImplemented(sessionId, messageId).catch(() => undefined);
  },

  openDashboard() {
    const raceStore = useRaceStore.getState();
    const prevSessionId = get().activeSessionId;
    if (raceStore.activeRaceId && prevSessionId) raceStore.setRaceView(prevSessionId, raceStore.activeRaceId);
    raceStore.closeRace();
    // 与新建会话页同款覆盖层清理：Ctrl+D 是全局快捷键，设置页等覆盖层若还盖着，
    // 看板切了也看不见。
    get().closeNavigationOverlays();
    set({ activeSessionId: null, dashboardOpen: true });
  },

  async markSessionRead(id) {
    await window.cyberslots.sessionMarkRead(id);
    set((s) => ({
      sessions: s.sessions.map((m) =>
        m.id === id ? { ...m, unread: false, interrupted: undefined } : m,
      ),
    }));
  },

  async retryLast(sessionId) {
    // 已归档会话只读：错误卡重试不发送。
    if (get().sessions.find((m) => m.id === sessionId)?.archived) return false;
    // 未水合时直接读持久化历史（只读，不触碰落盘路径）。
    const ui = get().ui[sessionId];
    const msgs = ui?.hydrated ? ui.messages : await window.cyberslots.sessionMessagesGet(sessionId);
    const lastUser = [...msgs].reverse().find((m) => m.kind === 'user');
    if (!lastUser || lastUser.kind !== 'user') return false;
    await get().sendPromptTo(sessionId, lastUser.text, lastUser.attachments, undefined, lastUser.selections);
    return true;
  },

  async steerLive(sessionId, text, attachments, selections) {
    const status = get().sessions.find((m) => m.id === sessionId)?.status;
    // 空闲/出错会话没有可注入的回合 — 直接作为新提问发送。
    if (status !== 'running' && status !== 'awaiting' && !get().sending[sessionId]) {
      void get()
        // 与 steerQueued 的空闲分支同口径：附件与选区一并直发，不能只发正文
        //（Composer 已清空本地草稿，丢了就找不回）。
        .sendPromptTo(sessionId, text, attachments, undefined, selections)
        .catch((err) => rlog.error('chat', 'steer idle direct send failed', { sessionId }, err));
      return 'sent';
    }
    let ok = false;
    try {
      // 选区随信封下发（与 steerQueued 同口径）：注入不丢「这段代码/这条批注」。
      ok = await window.cyberslots.sessionSteer(
        sessionId,
        (selections?.length ? serializeSelections(selections) : '') + text,
        attachments,
        crypto.randomUUID(),
        // 回显/落库用显示文本（用户真正打的那段）：信封只随请求下发。
        // 缺省时 SessionManager 用整段信封正文回显（echoText = displayText ?? text），
        // 选区信封会永久落进权威消息库、加载期重序列化判据命中不了（见 steerQueued 同参注释）。
        text,
      );
    } catch (err) {
      // 引擎/网络异常（如 KAP POST /prompts 失败）：不丢消息，降级排队。
      rlog.error('chat', 'sessionSteer ipc failed', { sessionId }, err);
    }
    if (ok) return 'steered';
    // 降级入队必须连同附件与选区 —— 只 enqueue 正文会把它们静默丢掉。
    get().enqueueTo(sessionId, text, attachments, selections);
    return 'queued';
  },

  enqueue(text, attachments, selections) {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    get().enqueueTo(activeSessionId, text, attachments, selections);
  },

  enqueueTo(sessionId, text, attachments, selections, extra) {
    const item: QueuedMessage = {
      // extra.id：手机端入队经 RPC 带来的镜像 id（两端同 id，steer/remove/move
      // 转发按 id 精确命中）；桌面本地入队自行生成。
      id: extra?.id ?? crypto.randomUUID(),
      text,
      attachments,
      selections: selections?.length ? selections : undefined,
      source: extra?.source,
      cronTaskName: extra?.cronTaskName,
      goal: extra?.goal,
    };
    set((s) => ({ queues: { ...s.queues, [sessionId]: [...(s.queues[sessionId] ?? []), item] } }));
    scheduleOutboxPersist(get);
  },

  removeQueued(sessionId, id) {
    set((s) => ({ queues: { ...s.queues, [sessionId]: (s.queues[sessionId] ?? []).filter((q) => q.id !== id) } }));
    scheduleOutboxPersist(get);
  },

  moveQueued(sessionId, from, to) {
    set((s) => {
      const list = [...(s.queues[sessionId] ?? [])];
      if (from < 0 || from >= list.length || to < 0 || to >= list.length) return {};
      const [item] = list.splice(from, 1);
      list.splice(to, 0, item!);
      return { queues: { ...s.queues, [sessionId]: list } };
    });
    scheduleOutboxPersist(get);
  },

  /** Steer: codex injects into the running turn; when not steerable the
   *  item jumps to the queue head instead (kimi 降级路径)。
   *  codex 注入成功只代表 RPC 被接受 —— 队列项标 steering 保持「引导中」，
   *  等引擎真正消费（user.echo 回显）才移出队列，与官方客户端观感对齐。 */
  async steerQueued(sessionId, id) {
    // 已归档会话只读：不发送/不引导排队消息（保留在队列中，还原后继续）。
    if (get().sessions.find((m) => m.id === sessionId)?.archived) return 'none';
    const list = get().queues[sessionId] ?? [];
    const idx = list.findIndex((q) => q.id === id);
    const item = idx >= 0 ? list[idx] : undefined;
    if (!item) return 'none';
    const status = get().sessions.find((m) => m.id === sessionId)?.status;
    // 空闲/出错会话没有可注入的回合 — 与 steerLive 对齐：直接作为新提问发送，
    // 不再误报「当前引擎不支持即时引导」。
    if (status !== 'running' && status !== 'awaiting' && !get().sending[sessionId]) {
      get().removeQueued(sessionId, id);
      void get().sendPromptTo(sessionId, item.text, item.attachments, undefined, item.selections);
      return 'sent';
    }
    let ok = false;
    // **乐观置位 `steering`（必须早于 IPC）**：出队逻辑 `dispatchNextQueued` 唯一的
    // 跳过判据就是 `!q.steering`（本文件 `queue.findIndex((q) => !q.steering)`）。
    // 而这次 steer 在途可能很久（主进程侧文档提取 + 视觉转写 + 影子快照，最长约 90s），
    // 期间 `turn.ended` 一旦到达就会把**同一段文本**当普通排队消息再发一次 ——
    // 模型收到两遍、两条 user 气泡，且确认回执因该项已摘队而匹配不到（静默）。
    // 故：进 steer 前先置位，失败/降级时再撤回（下方）。
    set((s) => ({
      queues: {
        ...s.queues,
        [sessionId]: (s.queues[sessionId] ?? []).map((q) => (q.id === id ? { ...q, steering: true } : q)),
      },
    }));
    scheduleOutboxPersist(get);
    try {
      // 直接用队列项 id 作为引擎侧 client_user_message_id：确认回显
      // （user.echo.messageId）到达时按同一 id 从队列移除该项；同时与
      // changeTracker 共用该 id 拍快照，回退到此提问时能找到还原点。
      const steerMessageId = id;
      ok = await window.cyberslots.sessionSteer(
        sessionId,
        serializeSelections(item.selections) + item.text,
        item.attachments,
        steerMessageId,
        // 回显/落库用显示文本（用户真正打的那段）：信封只随请求下发。
        item.text,
      );
    } catch (err) {
      // 引擎/网络异常：消息保留，继续按不可注入降级（插队到队首）。
      rlog.error('chat', 'sessionSteer ipc failed (queued)', { sessionId }, err);
    }
    if (ok) {
      // 已在调用前置位，这里只需推送镜像/落盘（手机端镜像行同刻进「引导中」）。
      scheduleQueueSync(get);
      return 'steering';
    }
    // 未注入成功 → **撤回乐观置位**，否则该项会被出队逻辑永久跳过（既没插进去、
    // 也不会被自动派发），比原来的「事后置位」更糟。
    set((s) => ({
      queues: {
        ...s.queues,
        [sessionId]: (s.queues[sessionId] ?? []).map((q) => (q.id === id ? { ...q, steering: false } : q)),
      },
    }));
    scheduleOutboxPersist(get);
    // 无原生 steer 或当前回合不可注入（review/compact）: fall back to queue
    // head; when already there, report 'head' so the UI can explain.
    const after = get().queues[sessionId] ?? [];
    const cur = after.findIndex((q) => q.id === id);
    if (cur > 0) {
      get().moveQueued(sessionId, cur, 0);
      return 'moved';
    }
    // 队列零变化（项已在队首）不会触发快照订阅推送——手机端 remote.steer 转发后
    // 乐观置位的 steering 标记需要一次显式推送收敛，否则镜像行滞留「引导中」。
    scheduleQueueSync(get);
    return 'head';
  },

  /** Engine-native goal (codex only — UI hides the control for kimi). */
  async setGoal(objective, attachments) {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    await get().setGoalTo(activeSessionId, objective, attachments);
  },

  /** 面向指定会话提交 goal（队列补发时 activeSessionId 不一定是目标会话）。 */
  async setGoalTo(sessionId, objective, attachments) {
    if (!get().sessions.some((s) => s.id === sessionId)) return;
    // 用户主动设 goal = 新意图：清除上一轮「停止」残账，避免没有产生
    // turn.ended 的空窗停止误伤本次 goal 回合的队列派发。
    stopRequested.delete(sessionId);
    // 提问入气泡并标注「Sent as goal」（engine 的 thread/goal 不产出用户消息）。
    const userMsg: UnifiedMessage = {
      kind: 'user',
      id: crypto.randomUUID(),
      turnId: -1,
      text: objective,
      attachments,
      createdAt: Date.now(),
      sentAsGoal: true,
    };
    // 乐观气泡先上屏；落库由主进程承载（userMessageId 同 id，ops 回声原位替换）。
    mutateUi(set, sessionId, (ui) => ({ ...ui, messages: [...ui.messages, userMsg] }));
    // 乐观置入状态条 — thread/goal/set 往返（含懒启动引擎）期间 GoalBar
    // 不能空窗；引擎真实快照到达后覆盖，失败则回滚。
    const prevGoal = get().goals[sessionId];
    set((s) => ({
      goals: {
        ...s.goals,
        [sessionId]: {
          objective,
          status: 'active' as const,
          // replace 语义（引擎侧 clear+set）— 计数从零开始，别继承旧 goal。
          tokensUsed: 0,
          timeUsedSeconds: 0,
          tokenBudget: undefined,
        },
      },
    }));
    // 首条消息即会话标题（与普通提问同规则）。
    const session = get().sessions.find((s) => s.id === sessionId);
    if (session && isDefaultTitle(session.title)) {
      autoTitleSession(get, set, sessionId, objective, objective.slice(0, 24) || session.title);
    }
    // 在途标记（同 sendPrompt）：goal 下发期间（引擎懒启动/视觉转写/首回合
    // 认领等待）输入框立即切换为中止钮 —— 此前只靠回合 running 状态，发出后
    // 到 working 出现前按钮一直是置灰「发送」，也无中止入口。claude 侧
    // sessionGoalSet 在首回合 init 认领后才兑现，此刻 status 已 running，
    // sending 清除与 busy 无缝衔接；期间点停止走 cancel 空窗记账补发 interrupt。
    stampTurnStart(set, get, sessionId);
    set((s) => ({ sending: { ...s.sending, [sessionId]: true } }));
    try {
      await window.cyberslots.sessionGoalSet(sessionId, objective, attachments, userMsg.id);
    } catch (err) {
      // 失败/投递期取消回滚乐观状态、撤回「Sent as goal」气泡（没发出去不能留标注）。
      const raw = err instanceof Error ? err.message : String(err);
      const aborted = (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') ||
        /AbortError|The operation was aborted/i.test(raw);
      set((s) => ({ goals: { ...s.goals, [sessionId]: prevGoal } }));
      mutateUi(set, sessionId, (ui) => {
        const messages = ui.messages.filter((m) => m.id !== userMsg.id);
        if (aborted) return { ...ui, messages }; // 用户主动停止：静默回滚，不落错误卡
        return {
          ...ui,
          messages: [
            ...messages,
            {
              kind: 'error',
              id: crypto.randomUUID(),
              turnId: -1,
              message:
                (get().settings?.language ?? 'zh') === 'zh'
                  ? `Goal 设置失败：${raw}`
                  : `Goal setup failed: ${raw}`,
              createdAt: Date.now(),
            },
          ],
        };
      });
    } finally {
      set((s) => ({ sending: { ...s.sending, [sessionId]: false } }));
    }
  },

  async controlGoal(action) {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    try {
      await window.cyberslots.sessionGoalControl(activeSessionId, action);
    } catch (err) {
      // 失败显性化 — 静默吞掉「点了没反应」无从排查；瞬态反馈走 Toast（契约 306）。
      const emsg = err instanceof Error ? err.message : String(err);
      showToast({
        message: (get().settings?.language ?? 'zh') === 'zh' ? `⚠ Goal 操作失败：${emsg}` : `⚠ Goal control failed: ${emsg}`,
        kind: 'warn',
      });
    }
  },

  async setSwarm(sessionId, active) {
    // 乐观翻转；失败回滚（引擎真实状态随后经 swarm.update 回声纠正）。
    mutateUi(set, sessionId, (ui) => ({ ...ui, swarm: active }));
    try {
      await window.cyberslots.sessionSetSwarm(sessionId, active);
    } catch {
      mutateUi(set, sessionId, (ui) => ({ ...ui, swarm: !active }));
    }
  },

  async setTower(sessionId, active, base) {
    // 乐观翻转；失败回滚（引擎真实状态随后经 tower.update 回声纠正）。
    mutateUi(set, sessionId, (ui) => ({ ...ui, tower: active }));
    try {
      await window.cyberslots.sessionSetTower(sessionId, active, base);
      // 开启成功后立即拉一次快照：塔可能**已存在**（同工作区之前开过），
      // mission 数据不该等下一个 Tower* 工具调用才出现。
      if (active) await get().refreshTower(sessionId);
    } catch (err) {
      mutateUi(set, sessionId, (ui) => ({ ...ui, tower: !active }));
      // 塔的失败原因必须如实到用户：工作区级单例的四种拒绝都不是「操作失败」这种
      // 含糊状态，而是「你需要先做另一件事」（重启引擎 / 去另一个会话关塔）。
      throw err;
    }
  },

  async refreshTower(sessionId) {
    try {
      const snap = await window.cyberslots.sessionTowerSnapshot(sessionId);
      if (!snap) return;
      mutateUi(set, sessionId, (ui) => ({ ...ui, towerSnapshot: snap }));
    } catch (err) {
      rlog.warn('chat', 'tower snapshot refresh failed', {
        sessionId,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  },

  async renameSession(id, title) {
    await window.cyberslots.sessionRename(id, title);
    set((s) => ({ sessions: s.sessions.map((m) => (m.id === id ? { ...m, title } : m)) }));
  },

  async pinSession(id, pinned) {
    // 已归档会话只读：不改变置顶状态（菜单已禁用，这里兜底）。
    if (get().sessions.find((m) => m.id === id)?.archived) return;
    await window.cyberslots.sessionSetPinned(id, pinned);
    set((s) => ({ sessions: s.sessions.map((m) => (m.id === id ? { ...m, pinned } : m)) }));
  },

  async lockSession(id, locked) {
    // 已归档会话只读：不改变锁定状态（菜单已禁用，这里兜底）。
    if (get().sessions.find((m) => m.id === id)?.archived) return;
    await window.cyberslots.sessionSetLocked(id, locked);
    set((s) => ({ sessions: s.sessions.map((m) => (m.id === id ? { ...m, locked } : m)) }));
  },

  async archiveSession(id, archived) {
    // 拦截兜底：锁定对话 / 进行中的会话 / 等待应答中 / 赛马角色会话 / 名下有
    // 进行中赛马的宿主不可归档（UI 入口已禁用/跳过，这里防未来新入口绕过；
    // 还原不拦）。awaiting 与 raceId 两条与主进程 setArchived 的兜底同口径 ——
    // 归档不停引擎，随后删除会让等在 turn.ended 上的调用方永久悬挂。
    if (archived) {
      const meta = get().sessions.find((m) => m.id === id);
      const busy =
        meta?.locked ||
        meta?.status === 'running' ||
        meta?.status === 'starting' ||
        meta?.status === 'awaiting' ||
        !!meta?.raceId ||
        get().sending[id] ||
        get().dispatching[id] ||
        Object.values(useRaceStore.getState().races).some((g) => g.parentSessionId === id && isRaceActive(g));
      if (busy) return;
    }
    await window.cyberslots.sessionSetArchived(id, archived);
    // 主进程已暂停/恢复绑定到本会话的定时任务；刷新本地任务态（开关、下次运行）。
    let cronTasks = get().cronTasks;
    try {
      cronTasks = await window.cyberslots.cronList();
    } catch (err) {
      rlog.warn('chat', 'archiveSession cronList refresh failed', { sessionId: id });
    }
    if (archived) {
      // 归档后不再派发该会话队列；已排的派发定时器一并摘掉（队列原样保留）。
      const timer = queueDispatchTimers.get(id);
      if (timer) clearTimeout(timer);
      queueDispatchTimers.delete(id);
    }
    set((s) => ({
      sessions: s.sessions.map((m) => (m.id === id ? { ...m, archived, archivedAt: archived ? Date.now() : undefined, unread: archived ? false : m.unread } : m)),
      // 归档当前正打开的会话 → 退回新会话页（它已从侧栏消失）。
      activeSessionId: archived && s.activeSessionId === id ? null : s.activeSessionId,
      cronTasks,
    }));
    // 还原归档后恢复队列派发；归档时也会调用 —— 仅放行 cron/auto 队首，
    // 普通用户排队消息保持原样，等还原后继续（dispatchNextQueued 内过滤）。
    dispatchNextQueued(get, set, id);
  },

  async deleteSession(id, opts) {
    rlog.info('chat', 'session delete requested', { sessionId: id, worktreeForce: !!opts?.worktreeForce });
    manualModelPicks.delete(id);
    await window.cyberslots.sessionDelete(id, opts).catch(async (err) => {
      // worktree 防御兜底：脏工作区未走预检直删被主进程拦下 → 当作 dirty 处理，
      // 重新预检并打开确认框（由确认动作带 force 重试）；原错误照常上抛。
      if (String(err instanceof Error ? err.message : err).includes('WORKTREE_CONFIRM_REQUIRED')) {
        const precheck = await window.cyberslots.worktreeDeletePrecheck(id).catch(() => null);
        if (precheck) set({ worktreeDeleteConfirm: { sessionId: id, precheck } });
      }
      rlog.error('chat', 'sessionDelete ipc failed', { sessionId: id }, err);
      throw err;
    });
    // 同步清理：该会话挂的终端 PTY，以及它在任意 sidechat 映射里的引用。
    for (const t of get().terminals[id] ?? []) void window.cyberslots.terminalDispose(t.id);
    for (const a of get().draftAttachments?.[id] ?? []) if (a.preview) URL.revokeObjectURL(a.preview);
    useRaceStore.getState().setRaceView(id, undefined);
    set((s) => ({
      sessions: s.sessions.filter((m) => m.id !== id),
      activeSessionId: s.activeSessionId === id ? null : s.activeSessionId,
      worktreeMergeSessionId: s.worktreeMergeSessionId === id ? null : s.worktreeMergeSessionId,
      terminals: { ...s.terminals, [id]: undefined },
      rightPanels: { ...s.rightPanels, [id]: undefined },
      workspaceViews: Object.fromEntries(Object.entries(s.workspaceViews).filter(([k]) => k !== id)),
      filePreviewViews: Object.fromEntries(Object.entries(s.filePreviewViews).filter(([k]) => k !== id)),
      fsEvents: Object.fromEntries(Object.entries(s.fsEvents).filter(([k]) => k !== id)),
      goals: { ...s.goals, [id]: undefined },
      efforts: Object.fromEntries(Object.entries(s.efforts).filter(([k]) => k !== id)),
      queues: Object.fromEntries(Object.entries(s.queues).filter(([k]) => k !== id)),
      lastActivity: Object.fromEntries(Object.entries(s.lastActivity).filter(([k]) => k !== id)),
      turnRetry: Object.fromEntries(Object.entries(s.turnRetry).filter(([k]) => k !== id)),
      undoing: Object.fromEntries(Object.entries(s.undoing).filter(([k]) => k !== id)),
      ui: Object.fromEntries(Object.entries(s.ui).filter(([k]) => k !== id)),
      planDismissed: { ...s.planDismissed, [id]: undefined },
      dismissedChanges: { ...s.dismissedChanges, [id]: undefined },
      dismissedShadowRefusal: { ...s.dismissedShadowRefusal, [id]: undefined },
      dismissedContextOverflow: { ...s.dismissedContextOverflow, [id]: undefined },
      dismissedTower: { ...s.dismissedTower, [id]: undefined },
      modelPickerRequests: Object.fromEntries(Object.entries(s.modelPickerRequests).filter(([k]) => k !== id)),
      changesRefreshTick: Object.fromEntries(Object.entries(s.changesRefreshTick).filter(([k]) => k !== id)),
      diffComments: Object.fromEntries(Object.entries(s.diffComments).filter(([k]) => k !== id)),
      sidechats: Object.fromEntries(
        Object.entries(s.sidechats).map(([k, v]) => [k, k === id ? undefined : v?.filter((x) => x !== id)]),
      ),
      draftAttachments: Object.fromEntries(Object.entries(s.draftAttachments).filter(([k]) => k !== id)),
      draftSegments: Object.fromEntries(Object.entries(s.draftSegments).filter(([k]) => k !== id)),
    }));
    persistDismissMap(PLAN_DISMISS_KEY, get().planDismissed);
    persistDismissMap(CHANGES_DISMISS_KEY, get().dismissedChanges);
    persistDismissMap(SHADOW_DISMISS_KEY, get().dismissedShadowRefusal);
    persistDismissMap(CTX_OVERFLOW_DISMISS_KEY, get().dismissedContextOverflow);
    persistDismissMap(TOWER_DISMISS_KEY, get().dismissedTower);
    persistDiffComments(get().diffComments);
    scheduleOutboxPersist(get);
    // 其余按会话 id 键控的散表一并摘（会话已不存在，残留即泄漏）。
    historyTouchedAt.delete(id);
    pinnedHistories.delete(id);
    stopRequested.delete(id);
    const cancelTimer = cancelWatchdogs.get(id);
    if (cancelTimer) clearTimeout(cancelTimer);
    cancelWatchdogs.delete(id);
    const queueTimer = queueDispatchTimers.get(id);
    if (queueTimer) clearTimeout(queueTimer);
    queueDispatchTimers.delete(id);
    autoCompactGuard.delete(id);
    agyAutoSwitchSessionWins.delete(id);
    clearActivityThrottle(id);
    activityTerminalSessions.delete(id);
    activityLatestTurn.delete(id);
  },

  async requestDeleteSession(id) {
    const meta = get().sessions.find((m) => m.id === id);
    // sidechat 阅后即焚：无确认框，worktree 直接 force 清理（分支有提交仍保留）。
    if (meta?.sidechat && meta.worktree) {
      await get().deleteSession(id, { worktreeForce: true });
      return;
    }
    if (!meta?.worktree) {
      await get().deleteSession(id);
      return;
    }
    const precheck = await window.cyberslots.worktreeDeletePrecheck(id).catch((err) => {
      rlog.error('chat', 'worktreeDeletePrecheck ipc failed', { sessionId: id }, err);
      return undefined;
    });
    // precheck 失败（undefined）/ 竞态返回 null / 全干净 → 走现有删除流不打扰
    // （脏工作区有主进程 WORKTREE_CONFIRM_REQUIRED 兜底，deleteSession 会再弹框）。
    if (!precheck || (!precheck.dirty && !precheck.hasCommits)) {
      await get().deleteSession(id);
      return;
    }
    set({ worktreeDeleteConfirm: { sessionId: id, precheck } });
  },

  async confirmWorktreeDelete() {
    const c = get().worktreeDeleteConfirm;
    if (!c) return;
    set({ worktreeDeleteConfirm: null });
    await get().deleteSession(c.sessionId, c.precheck.dirty ? { worktreeForce: true } : undefined);
  },

  closeWorktreeDeleteConfirm() {
    set({ worktreeDeleteConfirm: null });
  },

  openWorktreeMerge(id) {
    set({ worktreeMergeSessionId: id });
  },

  closeWorktreeMerge() {
    set({ worktreeMergeSessionId: null });
  },

  setWorktreeMergeActionError(sessionId, msg) {
    set((s) => ({
      worktreeMergeActionError: { ...s.worktreeMergeActionError, [sessionId]: { msg, ts: Date.now() } },
    }));
  },

  clearWorktreeMergeActionError(sessionId) {
    set((s) => {
      if (!(sessionId in s.worktreeMergeActionError)) return s;
      const next = { ...s.worktreeMergeActionError };
      delete next[sessionId];
      return { worktreeMergeActionError: next };
    });
  },

  async refreshWorktreePending() {
    // 在途去重 + 尾随补拉：pendingSummary 每次要跑全套 git 探测，多触发点
    // （回合收尾连发/面板动作叠启动首拉）合并为单次在途请求；在途期间的新
    // 调用记尾随标记，完成后补拉一次防陈旧（如 quickCommit 恰逢回合收尾在途）。
    if (worktreePendingInflight) {
      worktreePendingQueued = true;
      return;
    }
    worktreePendingInflight = true;
    try {
      set({ worktreePending: await window.cyberslots.worktreePendingSummary() });
    } catch (err) {
      // 探测失败保留旧表（筛选/高亮按旧数据呈现），只落日志。
      rlog.error('chat', 'worktreePendingSummary ipc failed', {}, err);
    } finally {
      worktreePendingInflight = false;
      if (worktreePendingQueued) {
        worktreePendingQueued = false;
        void get().refreshWorktreePending();
      }
    }
  },

  bumpWorktreeDirty() {
    set((s) => ({ worktreeDirtyNonce: s.worktreeDirtyNonce + 1 }));
  },

  async loadCron() {
    set({ cronTasks: await window.cyberslots.cronList() });
  },

  async saveCron(task) {
    set({ cronTasks: await window.cyberslots.cronSave(task) });
  },

  async deleteCron(id) {
    set({ cronTasks: await window.cyberslots.cronDelete(id) });
  },

  async runCronNow(id, onlySessionIds) {
    await window.cyberslots.cronRunNow(id, onlySessionIds);
    // Refresh sessions shortly after — the run creates a new visible session.
    setTimeout(() => {
      void window.cyberslots
        .sessionList()
        .then((sessions) => set((s) => ({ sessions, efforts: seedEffortsFromMetas(s.efforts, sessions) })));
    }, 1200);
  },

  async loadCronRuns() {
    if (typeof window.cyberslots.cronRunsList !== 'function') return;
    set({ cronRuns: await window.cyberslots.cronRunsList() });
  },

  async cancelCronRun(runId) {
    await window.cyberslots.cronCancelRun(runId);
    // 终态由 onCronRunsChanged 全量推送回填；这里补拉一次兜底（事件缺失时
    // 行内进度也能在下一拍收敛）。
    void get().loadCronRuns().catch(() => undefined);
  },

  /** 从对话菜单进入：打开定时任务面板并预绑定到该会话（新建态）。 */
  openCronForSession(sessionId) {
    // 已归档会话只读：不允许新建定时任务；查看已有任务仍走 openCronListForSession。
    if (get().sessions.find((m) => m.id === sessionId)?.archived) return;
    set({ cronAttachSessionId: sessionId, cronListSessionId: null, cronOpen: true });
  },

  /** 侧栏组头「批量任务」进入：预填多目标绑定会话（不做 busy/归档过滤 ——
   *  busy 会话主进程会排队；调用方已按作用域收集未归档会话）。 */
  openCronBatch(sessionIds) {
    if (!sessionIds.length) return;
    set({
      cronPrefill: { sessionIds },
      cronAttachSessionId: null,
      cronListSessionId: null,
      cronEditTask: null,
      cronOpen: true,
    });
  },

  /** 从对话菜单进入：打开定时任务面板并只展示绑定该会话的任务列表。 */
  openCronListForSession(sessionId) {
    set({ cronListSessionId: sessionId, cronAttachSessionId: null, cronEditTask: null, cronOpen: true });
  },

  /** 从面板进入：打开定时任务面板并载入该任务（编辑态）。 */
  openCronEdit(task) {
    set({ cronEditTask: task, cronListSessionId: null, cronOpen: true });
  },

  /** 「定时任务去向」rail 表态：主进程原子处理（候选归属实时校验 + 迁移 + 落定），
   *  两端共用同一语义；返回后补拉任务列表，rail 是否留在由 meta.cronRail 决定。 */
  async actCronRail(sessionId, decision) {
    const result = await window.cyberslots.cronRailAct(sessionId, decision);
    if (result.resolved) await get().loadCron();
    return result;
  },
}));

// ------------------------------------------------------------ event folding

type SetFn = (fn: (s: ChatState) => Partial<ChatState>) => void;
type GetFn = () => ChatState;

/** 向指定会话发一条系统公告：主进程 appendSystemText 落库 + noteAppended 回声
 *  进视图（渲染层不再本地插入、不再落盘）。
 *  **适用面**：只承载「会话事实/持久成果」类公告（赛马交付、额度自动切号、
 *  上下文降级披露等）。一次性的操作失败/回执属瞬态 UI 反馈，一律走
 *  `showToast`（契约 306），严禁经此落盘。 */
export function announceSystem(sessionId: string, text: string): void {
  // 主进程落库 + noteAppended 回声进视图；会话已删等拒绝静默（公告级，不打断调用方）。
  void window.cyberslots.sessionAppendNote(sessionId, text).catch(() => undefined);
}

/** 清除会话的「正在停止」态并撤掉看门狗（turn.ended / 状态回落 / 超时共用）。 */
function clearCancelling(set: SetFn, sessionId: string): void {
  const timer = cancelWatchdogs.get(sessionId);
  if (timer) {
    clearTimeout(timer);
    cancelWatchdogs.delete(sessionId);
  }
  set((s) => (s.cancelling[sessionId] ? { cancelling: { ...s.cancelling, [sessionId]: false } } : s));
}

// ---------------------------------------------- 本轮计时（Heartbeat「执行中 · Ns」）

function isBusyStatus(status: SessionMeta['status'] | undefined): boolean {
  // starting 是引擎启动，不是对话回合在途：不进入回合计时忙碌判定。
  return status === 'running' || status === 'awaiting';
}

/** 会话当前是否忙碌（含 sending/dispatching 在途）——本轮计时的跳变判定口径。 */
function sessionTurnBusy(get: GetFn, sessionId: string): boolean {
  if (isBusyStatus(get().sessions.find((m) => m.id === sessionId)?.status)) return true;
  return !!get().sending[sessionId] || !!get().dispatching[sessionId];
}

/** 空闲→对话忙碌跳变时盖章本轮起点；已忙碌（running/awaiting、steer 注入 /
 *  排队续发、sending/dispatching 在途）不重盖。starting 只是引擎启动、不算
 *  忙碌，待其推进到 running 时才盖章。调用方必须在置位 sending/dispatching /
 *  新状态**之前**调用，否则内部守卫看到的已是忙碌态、永远盖不上。 */
function stampTurnStart(set: SetFn, get: GetFn, sessionId: string): void {
  if (sessionTurnBusy(get, sessionId)) return;
  mutateUi(set, sessionId, (ui) => ({ ...ui, turnStartedAt: Date.now() }));
}

// ---------------------------------------------- antigravity 额度自动切号

/** 自动切号全局互斥：keyring 是全局唯一一条，多路触发（多个失败回合/
 *  主动+兜底并发）只允许一个切换在途，其余静默跳过。 */
let agyAutoSwitchInflight = false;

// ---- 步骤3：连续切号熔断（会话级 + 全局级双窗口） ----

/** 自动切号熔断滑动窗口（命中只记成功的自动切号；窗口算法见 shared/agyPolicy，
 *  惰性裁剪）：全局一份 + 每会话一份，任一窗口 10min 内 ≥3 次 → 停自动切号，
 *  回退手动弹窗。防止系统性故障时把整池挨个烧一遍（每次切号都伴随
 *  enterprise 现刷 + CredWrite，是最像滥用的行为模式）。 */
const agyAutoSwitchGlobalWin: RateWindow = createRateWindow();
const agyAutoSwitchSessionWins = new Map<string, RateWindow>();

function agySessionWin(sessionId: string): RateWindow {
  let w = agyAutoSwitchSessionWins.get(sessionId);
  if (!w) {
    w = createRateWindow();
    agyAutoSwitchSessionWins.set(sessionId, w);
  }
  return w;
}

/** 判断自动切号是否已被熔断（会话级或全局级任一超限即拒）。 */
function agyAutoSwitchRateLimited(sessionId: string): boolean {
  const now = Date.now();
  return rateWindowLimited(agyAutoSwitchGlobalWin, now) || rateWindowLimited(agySessionWin(sessionId), now);
}

/** 记录一次成功的自动切号（全局 + 该会话双窗口各记一笔）。 */
function recordAgyAutoSwitch(sessionId: string): void {
  const now = Date.now();
  recordRateWindowHit(agyAutoSwitchGlobalWin, now);
  recordRateWindowHit(agySessionWin(sessionId), now);
}

/** agy 引擎正常回合收尾清零（该会话 + 全局双窗口；证明当前账号恢复正常
 *  工作）。其它引擎的正常回合不清 agy 计数（见 turn.ended 调用侧判定）。 */
function clearAgyAutoSwitchHistory(sessionId: string): void {
  clearRateWindow(agyAutoSwitchGlobalWin);
  clearRateWindow(agySessionWin(sessionId));
}

// ---- 步骤5：普通会话错误自动重试已上移到主进程（turn.retry.* 事件链）----

/** 「继续」类自动补发的统一 catch：adapter 并发总闸的 superseded 拒绝静默
 *  （原回合收尾后由切号/补跑等正当路径接回），其余失败记 warn。防 void
 *  发射留 unhandled rejection。 */
function catchAutoResume(sessionId: string, where: string): (e: unknown) => void {
  return (e) => {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('superseded')) return;
    // 安全门拦截已在 sendPromptTo 内撤回气泡并转队列，不是失败。
    if (msg.includes(AUTOMATED_PROMPT_BLOCKED)) return;
    rlog.warn('chat', `agy auto-resume rejected (${where})`, { sessionId, err: msg });
  };
}

/** 按 raceId + sessionId 反查选手角色（racerA/racerB/racerC）。
 *  赛马切号成功后据此精确补跑缺产物的那名选手，而非按阶段整跑。 */
function raceRoleOfSession(raceId: string, sessionId: string): RaceRole | undefined {
  const g = useRaceStore.getState().races[raceId];
  if (!g?.sessions) return undefined;
  const entry = (Object.entries(g.sessions) as Array<[RaceRole, string | undefined]>).find(([, sid]) => sid === sessionId);
  return entry?.[0];
}

// ---- 步骤6：赛马并发停滞兜底（回归修复） ----

/** 一次性 pending 标记（`${raceId}:${role}` 键，(raceId, role) 限定防跨场
 *  误触发）：autoSwitchAgy 因互斥/熔断早退时，停滞的赛马角色在此登记；
 *  后续任意切号成功或阶段推进时精确补跑。双 agy 席位同时耗尽时，抢不到
 *  inflight 锁/撞上熔断的一方正是靠这个机制复活。 */
const pendingRaceRescue = new Map<string, { raceId: string; role?: RaceRole }>();

/** 登记 pending（仅赛马角色会话）；role 反查不到记 undefined —— drain 时
 *  该条目降级 raceResume（阶段链已死、精确补跑无法推进时的唯一兜底出口）。 */
function registerRaceRescuePending(get: GetFn, sessionId: string): void {
  const meta = get().sessions.find((m) => m.id === sessionId);
  if (!meta?.raceId) return;
  const role = raceRoleOfSession(meta.raceId, sessionId);
  pendingRaceRescue.set(`${meta.raceId}:${role ?? '?'}`, { raceId: meta.raceId, role });
}

/** pending 补跑出口：精确补跑优先（retryRacerIfMissing 只补缺产物选手，
 *  幂等）；role 缺失才降级 raceResume。一次性：先摘标记再触发，防重入。
 *  raceId 省略 = 全量 drain（任意切号成功场景：keyring 全局单槽，一次成功
 *  的切号对所有停滞赛马都意味着「有可用账号了」）。手动切号弹窗与设置页
 *  的切号成功路径同样调用本出口。 */
export function drainRaceRescue(raceId?: string): void {
  for (const [key, p] of [...pendingRaceRescue]) {
    if (raceId !== undefined && p.raceId !== raceId) continue;
    pendingRaceRescue.delete(key);
    if (p.role) void window.cyberslots.raceRetryRacerIfMissing(p.raceId, p.role);
    else void window.cyberslots.raceResume(p.raceId);
  }
}

/** 阶段推进同样触发 pending 补跑：泳道级重试接管推进后，链上其它曾因
 *  互斥/熔断停滞的选手随新账号一起复活。订阅 raceStore 阶段变化
 *  （chatStore → raceStore 单向依赖，无环）。 */
const raceRescueStageSeen = new Map<string, string>();
useRaceStore.subscribe((s) => {
  for (const [raceId, g] of Object.entries(s.races)) {
    const prev = raceRescueStageSeen.get(raceId);
    if (prev !== g.stage) {
      raceRescueStageSeen.set(raceId, g.stage);
      if (prev !== undefined) drainRaceRescue(raceId);
    }
  }
  // 已删除的赛马顺手摘出，防 map 泄漏。
  for (const raceId of [...raceRescueStageSeen.keys()]) if (!s.races[raceId]) raceRescueStageSeen.delete(raceId);
});

/** 自动切号编排：挑号 → 覆写 keyring → 按会话类型接回。
 *  - reason='exhausted'（兜底，回合已因额度失败）：切后接回任务 —— 赛马
 *    走 raceResume 重跑当前阶段，普通会话发「继续」；无合格目标则回退
 *    手动切号弹窗让用户定夺（等重置 or 挑个凑合的）。
 *  - reason='threshold'（主动，回合正常收尾）：只静默换 keyring（任务没失败，
 *    下一回合自然用新号），无合格目标则静默放弃、不打扰。 */
async function autoSwitchAgy(get: GetFn, sessionId: string, reason: 'exhausted' | 'threshold'): Promise<void> {
  // 步骤4.5：所有自动切号入口统一过总开关门控 —— 关闭即一键回到全手动
  // （总回滚兜底语义；手动切号弹窗/按钮不经过这里，永远可用）。
  if (!get().settings?.antigravityAutoSwitch) return;
  // 步骤6：互斥/熔断早退且为赛马角色 → 登记一次性 pending（停滞兜底，
  // 后续任意切号成功/阶段推进时精确补跑复活）。
  if (agyAutoSwitchInflight) {
    registerRaceRescuePending(get, sessionId);
    return;
  }
  // 步骤3：熔断——会话级或全局级窗口内自动切号次数超限 → 不再自动切；
  // exhausted / threshold 两路均公告 + 回退手动弹窗（手动切号不受限，是逃生口）。
  if (agyAutoSwitchRateLimited(sessionId)) {
    registerRaceRescuePending(get, sessionId);
    const lang = (useChatStore.getState().settings?.language ?? 'zh') as 'zh' | 'en';
    announceSystem(
      sessionId,
      lang === 'zh'
        ? '⚠ 自动切号频率过高，已暂停自动切号，请手动切换账号后重试。'
        : '⚠ Auto-switching rate too high — paused. Please switch accounts manually and retry.',
    );
    useChatStore.setState({ agySwitchFor: sessionId });
    return;
  }
  const meta = get().sessions.find((m) => m.id === sessionId);
  if (!meta || meta.engine !== 'antigravity') return;
  const t5h = get().settings?.antigravityQuotaThreshold5h ?? 15;
  const t7d = get().settings?.antigravityQuotaThreshold7d ?? 5;
  agyAutoSwitchInflight = true;
  try {
    const [snap, quotas] = await Promise.all([window.cyberslots.agyAccountsList(), window.cyberslots.agyQuota(true)]);
    // 冷却状态取自快照 blocked 表（main 侧池扫描强刷时已只刷非冷却账号，
    // 坐实耗尽/恢复清除同样在 main 落表）——渲染层零额外探测。
    const blockedEmails = blockedEmailsOf(snap.blocked, Date.now());
    const target = pickAgySwitchTarget(quotas, snap.active, t5h, t7d, blockedEmails);
    if (!target) {
      // 无合格目标分两路：候选全在冷却期（全池冷却）→ 公告 + 回退手动弹窗
      // （手动切号不受 blocked 约束，是逃生口），exhausted/threshold 两路一致；
      // 否则 exhausted 弹手动窗、主动 threshold 静默放弃（旧行为）。
      const candidates = quotas.filter((q) => q.email !== snap.active && (q.ok || blockedEmails.has(q.email)));
      const allCooling = blockedEmails.size > 0 && candidates.length > 0 && candidates.every((q) => blockedEmails.has(q.email));
      if (allCooling) {
        announceSystem(
          sessionId,
          (useChatStore.getState().settings?.language ?? 'zh') === 'zh'
            ? '⚠ 导入池账号全部处于额度冷却期，已停止自动切号 —— 请等重置或手动选择账号。'
            : '⚠ All imported accounts are in quota cooldown — auto-switch paused. Wait for resets or pick an account manually.',
        );
        useChatStore.setState({ agySwitchFor: sessionId });
      } else if (reason === 'exhausted') {
        useChatStore.setState({ agySwitchFor: sessionId });
      }
      return;
    }
    const from = snap.active ?? '?';
    await window.cyberslots.agyAccountSwitch(target.accountId);
    // 步骤3：记录成功的自动切号（全局 + 会话双窗口熔断计数）。
    recordAgyAutoSwitch(sessionId);
    if (reason === 'exhausted') {
      if (meta.raceId) {
        useChatStore.setState({ agySwitchFor: null });
        // 精确补跑该选手：切号耗时期间比赛阶段链可能已死，raceResume 按
        // 阶段重跑会空转/打扰在跑选手；retryRacerIfMissing 只重建并重跑
        // 缺产物的那名（切号完成后该选手必缺产物，除非对手已补齐）。
        const role = raceRoleOfSession(meta.raceId, sessionId);
        // 本选手由此处直接补跑 → 摘掉其 pending（若有）；其余曾因互斥/熔断
        // 停滞的赛马选手由尾部 drainRaceRescue 一并复活。
        pendingRaceRescue.delete(`${meta.raceId}:${role ?? '?'}`);
        if (role) void window.cyberslots.raceRetryRacerIfMissing(meta.raceId, role);
        else void window.cyberslots.raceResume(meta.raceId); // 反查不到角色兜底
      } else {
        announceSystem(
          sessionId,
          (useChatStore.getState().settings?.language ?? 'zh') === 'zh'
            ? `🔀 额度耗尽，已自动切换账号：${from} → ${target.email}，正在继续任务…`
            : `🔀 Quota exhausted — switched account automatically: ${from} → ${target.email}, resuming the task…`,
        );
        void get().sendPromptTo(sessionId, '继续', undefined, undefined, undefined, undefined, 'auto').catch(catchAutoResume(sessionId, 'auto-switch'));
      }
    } else if (!meta.raceId) {
      // 主动预切：赛马靠编排器下一回合自然用新号，不插播公告；普通会话公告一条。
      announceSystem(
        sessionId,
        (useChatStore.getState().settings?.language ?? 'zh') === 'zh'
          ? `🔀 额度将尽（剩余低于阈值 5小时${t5h}%/7天${t7d}%），已自动切换账号：${from} → ${target.email}`
          : `🔀 Quota running low (below thresholds 5h ${t5h}% / 7d ${t7d}%) — switched account automatically: ${from} → ${target.email}`,
      );
    }
    // 步骤6：任意自动切号成功 → 曾因互斥/熔断停滞的赛马选手精确补跑
    // （一次性、幂等；本次直接处理的选手 pending 已在上方摘掉）。
    drainRaceRescue();
  } catch {
    if (reason === 'exhausted') useChatStore.setState({ agySwitchFor: sessionId });
  } finally {
    agyAutoSwitchInflight = false;
  }
}

/** 主动阈值切号：回合正常收尾后查当前活动账号余量，任一窗低于其
 *  对应阈值（5小时/7天独立配置）就预切。
 *  赛马场景下若同场还有角色在跑则跳过（避免并行回合中途换全局 keyring；
 *  主动切是「未耗尽的预切」，晚一回合无害，交给下次收尾或兜底）。 */
async function maybeProactiveSwitchAgy(get: GetFn, sessionId: string): Promise<void> {
  const meta = get().sessions.find((m) => m.id === sessionId);
  if (!meta || meta.engine !== 'antigravity') return;
  if (meta.raceId) {
    const siblingRunning = get().sessions.some(
      (m) => m.raceId === meta.raceId && m.id !== sessionId && (m.status === 'running' || m.status === 'starting'),
    );
    if (siblingRunning) return;
  }
  const t5h = get().settings?.antigravityQuotaThreshold5h ?? 15;
  const t7d = get().settings?.antigravityQuotaThreshold7d ?? 5;
  try {
    const q = await window.cyberslots.agyActiveQuota();
    if (!q.ok || q.groups.length === 0) return;
    if (q.groups.some((g) => 100 - g.utilization < agyWindowThreshold(g.group, t5h, t7d))) {
      await autoSwitchAgy(get, sessionId, 'threshold');
    }
  } catch {
    /* 主动检测失败不打扰 */
  }
}

/** 步骤4：首条消息前预检查——当前账号已 blocked，或短板窗余量落后池内最优
 *  ≥20pp（滞后阈值防敏感误切）时先切后发。只读快照 + 60s TTL 缓存
 *  （cachedOnly），零强制刷新；缓存 miss/不新鲜 → 跳过预切，交回合后主动
 *  切换兜底，不阻塞首条消息。拿不到 inflight 锁 / 熔断 / 无合格目标 →
 *  autoSwitchAgy 内部早退，用当前账号直接起跑（宁可非最优不阻塞）。
 *  总开关门控在 autoSwitchAgy 入口（4.5）；赛马开局预检在 main 统一做。 */
async function maybePreCheckAgyAccount(get: GetFn, sessionId: string): Promise<void> {
  try {
    if (!get().settings?.antigravityAutoSwitch) return;
    const [snap, quotas] = await Promise.all([window.cyberslots.agyAccountsList(), window.cyberslots.agyQuota(false, true)]);
    if (!snap.active) return;
    if (!pickAgyPreSwitchTarget(quotas, snap.active, blockedEmailsOf(snap.blocked, Date.now()))) return;
    // 命中预切条件 → 复用 threshold 路径（目标由 autoSwitchAgy 按统一选号
    // 门槛重选；锁被占/熔断/无合格目标则静默放弃，直接起跑）。
    await autoSwitchAgy(get, sessionId, 'threshold');
  } catch {
    // 预检查失败不打扰 — 用当前账号起跑
  }
}



export interface SubagentRow extends SubagentRole {
  /** 会话覆盖 ⊕ 全局角色后的当前生效模型（'inherit' = 跟随主线程）。 */
  effective: string;
}

/** 会话子代理角色行：capability 门控 + 全局角色表 ⊕ 会话覆盖合并。 */
export function selectSubagentRows(s: ChatState, sessionId: string): SubagentRow[] {
  const meta = s.sessions.find((m) => m.id === sessionId);
  if (!meta || subagentCapability(meta.engine)?.level === 'none') return [];
  const roles = mergedSubagentRoles(meta.engine, s.settings?.subagentRoles?.[meta.engine]);
  const cap = subagentCapability(meta.engine);
  const overrides = cap?.scope === 'global' ? {} : (meta.subagentOverrides?.[meta.engine] ?? {});
  return roles.map((role) => ({ ...role, effective: overrides[role.slug] ?? role.model }));
}

function mutateUi(set: SetFn, sessionId: string, fn: (ui: SessionUiState) => SessionUiState): void {
  set((s) => ({ ui: { ...s.ui, [sessionId]: fn(s.ui[sessionId] ?? emptyUi()) } }));
}

/** 引擎+模型 → 目录里声明的上下文窗口大小（token）。目录无此模型或未声明
 *  窗口时返回 undefined（保持原值，等引擎 usage 回推）。 */
export function contextWindowForModel(
  snap: Pick<ChatState, 'codexCatalog' | 'kimiModels' | 'opencodeCatalog' | 'ompCatalog' | 'dshCatalog'>,
  engine: EngineId | undefined,
  modelId: string,
  /** kimi KAP 目录（会话 ui 里的那一份，见 SessionUiState.models.catalog）。 */
  kimiCatalog?: KimiCatalogModel[],
): number | undefined {
  if (!modelId || !engine) return undefined;
  switch (engine) {
    case 'kimi':
      // KAP 目录是引擎权威面（含未在 config.toml 声明过的模型）；config 别名表
      // 兜住用户自建别名（目录里没有该 alias）。两者按各自 id 命中，缺省即 undefined
      // （保持原值等引擎 usage 回推，绝不猜）。
      return (
        kimiCatalog?.find((m) => m.model === modelId)?.maxContextSize ??
        snap.kimiModels.find((m) => m.alias === modelId)?.maxContextSize
      );
    case 'omp':
    // omp-rpc 与 omp 同二进制、同模型目录（`ompCatalog`），窗口口径一致 —— 绝不落到
    // 下方 codex 目录 default（那会让 ContextRing 占比全错且无报错）。
    case 'omp-rpc':
      return snap.ompCatalog?.models.find((m) => m.slug === modelId)?.contextWindow;
    case 'opencode':
      return snap.opencodeCatalog?.models.find((m) => m.slug === modelId)?.contextWindow;
    case 'dsh':
      return snap.dshCatalog?.models.find((m) => m.slug === modelId)?.contextWindow;
    default:
      // codex/antigravity/claude 统一以 codex 目录匹配（claude 模型不在目录里自然 miss）。
      return snap.codexCatalog.find((c) => c.slug === modelId)?.contextWindow;
  }
}

/** 模型切换后立即把 ContextRing/ContextBar 的窗口大小同步到新模型。引擎侧
 *  usage.update 要等下个回合才带新模型的 size（codex/opencode/omp/claude 的
 *  setModel 都不发 usage），期间圆圈占比会停留在旧模型窗口——短→长切换的
 *  体感就是「没更新」。目录已知新窗口且 usage 已存在时更新 size（used 是真实
 *  已用 token，不受切换影响）；目录未知则保持原值，等引擎下个回合回推。
 *  超窗提示是**派生状态**：双端输入框上方行条按 `@shared/contextWindowNotice`
 *  的 `isContextOverflow` 实时显隐（切回大窗口即消失），主进程与渲染层都
 *  不再往消息流写「已超过新模型窗口」公告。 */
export function syncUsageContextWindow(
  get: GetFn,
  set: SetFn,
  sessionId: string,
  modelId: string,
): void {
  const s = get();
  const usage = s.ui[sessionId]?.usage;
  if (!usage || usage.size <= 0) return;
  const meta = s.sessions.find((m) => m.id === sessionId);
  if (!meta) return;
  const size = contextWindowForModel(s, meta.engine, modelId, s.ui[sessionId]?.models.catalog);
  if (!size || size <= 0 || size === usage.size) return;
  mutateUi(set, sessionId, (ui) => (ui.usage ? { ...ui, usage: { ...ui.usage, size } } : ui));
  clearOverflowDismissIfResolved(set, get, sessionId, { used: usage.used, size });
}

/** 超窗状态解除即清关闭记忆：换回大窗口模型 / 压缩完成之后，用户此前对这条
 *  提示的「已读」不再有意义 —— 之后再次超窗是新事件、必须重新提示。
 *  每一处 usage 写入后调用（状态由 used/size 实时派生，见 @shared/contextWindowNotice）。
 *
 *  **只在窗口已知（size>0）且已不再超窗时才清**：size=0 是「窗口未知」而非
 *  「状态解除」，清掉会让同一状态（窗口恢复上报后签名依旧相同）重新弹一遍
 *  —— 与 ShadowGitRail 的「同原因同规模 = 同一状态」关闭语义相悖。 */
function clearOverflowDismissIfResolved(
  set: SetFn,
  get: GetFn,
  sessionId: string,
  usage: { used: number; size: number } | undefined,
): void {
  if (!usage || !(usage.size > 0)) return;
  if (isContextOverflow(usage.used, usage.size)) return;
  if (get().dismissedContextOverflow[sessionId] === undefined) return;
  const next = { ...get().dismissedContextOverflow, [sessionId]: undefined };
  persistDismissMap(CTX_OVERFLOW_DISMISS_KEY, next);
  set(() => ({ dismissedContextOverflow: next }));
}

/** 默认标题哨兵：主进程按当前语言建会话（新会话 / New chat），两种都视为未命名。 */
function isDefaultTitle(title: string | undefined): boolean {
  return title === '新会话' || title === 'New chat';
}

/** 首条消息自动命名：设置为 AI 生成时等 AI 标题回来一次性落名（不先落
 *  截取式，避免「哨兵→截取→AI」两跳闪烁），失败/未配置回退截取式；
 *  未开 AI 则立即落截取式标题（侧栏不空窗）。期间用户手动改名（标题离开
 *  哨兵）则放弃，绝不阻塞发送链路。 */
function autoTitleSession(get: () => ChatState, set: SetFn, sessionId: string, sourceText: string, fallback: string): void {
  const rename = (title: string): void => {
    void window.cyberslots.sessionRename(sessionId, title);
    set((s) => ({ sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, title } : m)) }));
  };
  const startTitle = get().sessions.find((s) => s.id === sessionId)?.title;
  const applyFallback = (): void => {
    const cur = get().sessions.find((s) => s.id === sessionId);
    if (cur && cur.title === startTitle && fallback !== startTitle) rename(fallback);
  };
  if (get().settings?.titleGen?.mode !== 'ai' || !sourceText.trim() || !startTitle) {
    rename(fallback);
    return;
  }
  void window.cyberslots.titleGenerate(sourceText)
    .then((ai) => {
      const cur = get().sessions.find((s) => s.id === sessionId);
      if (!cur || cur.title !== startTitle) return; // 期间已被改名 / 会话已删
      if (ai) rename(ai);
      else applyFallback();
    })
    .catch(applyFallback);
}

/** 会话仍是默认标题时按首条消息规则自动命名 —— 赛马直发等「无提问
 *  入口」复用同一套命名（截取式 + 可选 AI 覆盖）。 */
export function autoTitleIfDefault(sessionId: string, sourceText: string): void {
  const session = useChatStore.getState().sessions.find((s) => s.id === sessionId);
  if (!session || !isDefaultTitle(session.title)) return;
  autoTitleSession(
    useChatStore.getState,
    (fn) => useChatStore.setState(fn),
    sessionId,
    sourceText,
    sourceText.slice(0, 24) || session.title,
  );
}

/** 活动时刷新该会话自身的 updatedAt — 与主进程 SessionManager 同规则：
 *  只刷本体，不沿祖先链物理改写父级（父卡片显示自身真实活动时间）。
 *  排序期的家族冒泡（computeFamilyTimestamps，侧栏/总控台）负责让有新进展
 *  的分支所在整棵树浮到顶层。导出供单测。 */
export function bumpSessionUpdatedAt(sessions: SessionMeta[], sessionId: string): SessionMeta[] {
  const now = Date.now();
  let found = false;
  const next = sessions.map((m) => {
    if (m.id !== sessionId) return m;
    found = true;
    return { ...m, updatedAt: now };
  });
  return found ? next : sessions;
}

/** 台账广播与本地快照是否等价（订阅侧去重判据；导出供单测）。
 *
 *  **不能只比 id + updatedAt**：主进程对展示态变更（改名/归档/置顶/锁定/未读/
 *  上下文窗口…）按规则不刷新 updatedAt（`touch` 只给真实回合活动，见
 *  SessionManager.touch 注释），只比时间戳会把这类广播误判成「内容未变」整表
 *  丢弃 —— 手机端 AI 自动命名的标题在桌面端永远不生效，直到下一次无关活动把
 *  updatedAt 顶起来（2026-10-17 报障：手机端标题已更新、PC 仍显示「新会话」）。
 *  逐字段比较（广播已剥 contextSeed 等大字段，成本可忽略）；嵌套对象按值比较。 */
export function sessionMetasEqual(prev: readonly SessionMeta[], next: readonly SessionMeta[]): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (a === b) continue;
    if (!a || !b || !metaFieldsEqual(a, b)) return false;
  }
  return true;
}

/** SessionMeta 逐字段等价：基本类型严格比较，嵌套对象/数组按值（JSON）比较。
 *  JSON 口径的边界：嵌套对象里 `undefined` 值 vs 缺键、`NaN`/`Infinity`→null、
 *  `Date`→ISO 串、`Map`/`Set`→`{}` 会被判相等。当前 SessionMeta 的嵌套字段只有
 *  字符串/数字/布尔（worktree / subagentOverrides / capabilities / cronRail /
 *  interrupted / workspaceRoots），构造侧恒带同一组键，不会产生这些形态；
 *  将来若引入 Date/Map/NaN，必须改成按类型递归比较，否则会静默丢广播。 */
function metaFieldsEqual(a: SessionMeta, b: SessionMeta): boolean {
  const ka = Object.keys(a) as (keyof SessionMeta)[];
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    const va = a[k];
    const vb = b[k];
    if (Object.is(va, vb)) continue;
    if (typeof va !== 'object' || va === null || typeof vb !== 'object' || vb === null) return false;
    if (JSON.stringify(va) !== JSON.stringify(vb)) return false;
  }
  return true;
}

/** 会话级思考档 override 的内存水合兜底（导出供单测）。
 *
 *  渲染层只在「启动恢复 / 本机新建 / 本机 fork / 切引擎 / setEffort /
 *  session.meta patch」这几条路径写 `efforts`；手机远控新建或 fork 出来的会话
 *  不经过它们，内存里没有 override → 思考档控件回落到引擎回推档（与落盘 SSOT
 *  `meta.effort` 打架；omp 分支 explicit=true，发送时还会把兜底档当"用户选择"
 *  显式下发给引擎）。这里按 meta.effort 补齐缺失条目，已存在条目一律不覆盖
 *  （本机用户刚选的档优先）。
 *
 *  语义边界：用户显式清档（setSessionEffort(null)）会同时清掉主进程的
 *  meta.effort，因此「meta.effort 有值而内存无条目」只可能是未水合。
 *  返回值在无需变更时保持原引用，避免无谓的订阅者重渲染。 */
export function seedEffortsFromMetas(
  efforts: Record<string, string>,
  sessions: readonly SessionMeta[],
): Record<string, string> {
  let next = efforts;
  for (const m of sessions) {
    if (!m.effort || next[m.id]) continue;
    if (next === efforts) next = { ...efforts };
    next[m.id] = m.effort;
  }
  return next;
}

type StreamDeltaEvent = Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }>;

function isStreamDelta(event: EngineEvent): event is StreamDeltaEvent {
  return event.type === 'text.delta' || event.type === 'thinking.delta';
}

/**
 * 把同一批 IPC envelope 里相邻的同会话/同回合/同类型 text|thinking delta
 * 合并为一个事件。主进程折叠本就会把相邻 delta 拼成同一消息对象（对应 ops
 * 是连续 appendText），这里提前合并只是减少中间态渲染，不改变最终消息内容；
 * 合并时必须拼接两信封的 ops、digest 取后到者（反映最新库态），否则视图丢增量。
 * thinking 的 durationMs 取合并段最后一个非空值（与逐条折叠的最终值一致）。
 */
export function coalesceEngineEventEnvelopes(envelopes: EngineEventEnvelope[]): EngineEventEnvelope[] {
  const out: EngineEventEnvelope[] = [];
  for (const envelope of envelopes) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.sessionId === envelope.sessionId &&
      isStreamDelta(prev.event) &&
      isStreamDelta(envelope.event) &&
      prev.event.type === envelope.event.type &&
      prev.event.turnId === envelope.event.turnId
    ) {
      // ops/digest 随合并透传：ops 顺序拼接，digest 取后到信封。
      const ops = [...(prev.ops ?? []), ...(envelope.ops ?? [])];
      const digest = envelope.digest ?? prev.digest;
      const carry = { ...(ops.length ? { ops } : {}), ...(digest ? { digest } : {}) };
      if (prev.event.type === 'thinking.delta' && envelope.event.type === 'thinking.delta') {
        out[out.length - 1] = {
          sessionId: envelope.sessionId,
          ts: envelope.ts,
          event: {
            type: 'thinking.delta',
            turnId: envelope.event.turnId,
            text: prev.event.text + envelope.event.text,
            durationMs: envelope.event.durationMs ?? prev.event.durationMs,
          },
          ...carry,
        };
      } else {
        out[out.length - 1] = {
          sessionId: envelope.sessionId,
          ts: envelope.ts,
          event: {
            type: prev.event.type,
            turnId: envelope.event.turnId,
            text: prev.event.text + envelope.event.text,
          },
          ...carry,
        };
      }
      continue;
    }
    out.push(envelope);
  }
  return out;
}

/** 错误回合的未读抑制判定（turn.ended 分支用）：仅当确实存在进行中的
 *  重试链（waiting/running）才抑制未读角标；无条目（不可重试的终态错误、
 *  重试被禁用）与 exhausted 都照常点亮，与主进程 turnRetries.has 口径一致。 */
export function turnErrorRetryInFlight(stopReason: string, retry: TurnRetryViewState | undefined): boolean {
  return stopReason === 'error' && !!retry && retry.phase !== 'exhausted';
}

/** 引擎事件归约入口（onEngineEvent 合批后逐条调用；导出供测试直喂）。 */
export function applyEnvelope(set: SetFn, get: GetFn, { sessionId, event, ops, digest }: EngineEventEnvelope): void {
  // Any engine event counts as liveness — feeds the stall detector.
  mutateUi(set, sessionId, (ui) => ({ ...ui, lastActivityAt: Date.now() }));
  // 消息视图只应用主进程折叠产出的 ops（渲染层不再折叠/落盘）。tolerant 口径：
  // 视图可能混有主进程不知道的乐观气泡，锚点缺失属常态，残余分叉由 turn.ended
  // 的 digest 对账或下次水合收敛。
  if (ops?.length) mutateUi(set, sessionId, (ui) => ({ ...ui, messages: applyOpsTolerant(ui.messages, ops) }));
  // 新回合起跑 = 用户停止闩锁的解除点（「排队消息下次回合后再续发」）。
  if (event.type === 'turn.started') userStopLatch.delete(sessionId);
  // 已水合历史参与 LRU 排序；未水合会话保持轻量（不因此触发加载）。
  if (get().ui[sessionId]?.hydrated) touchHistory(sessionId);
  switch (event.type) {
    case 'session.status': {
      // 仅真正开跑才刷新 updatedAt — 预热/唤醒的 starting→idle 过渡
      // 不该把会话顶到侧栏顶部（曾致快速连点会话时列表顺序乱跳）。
      // 开跑即活动：只刷会话本体；分支所在的树整体上浮由排序期的
      // 家族冒泡（computeFamilyTimestamps）处理。主进程侧同规则。
      const wasTurnBusy = sessionTurnBusy(get, sessionId);
      const prevStatus = get().sessions.find((m) => m.id === sessionId)?.status;
      set((s) => {
        const base = s.sessions.map((m) => (m.id === sessionId ? { ...m, status: event.status } : m));
        return { sessions: event.status === 'running' ? bumpSessionUpdatedAt(base, sessionId) : base };
      });
      // 本轮计时：空闲→忙碌跳变在此兜底盖章 —— 覆盖引擎自发回合（goal 续跑/
      // background）等没有 sending/dispatching 标记的起跑；用户发送路径已在
      // sendPromptTo 盖过（sending 在途 → wasTurnBusy=true 自然跳过不重盖）。
      if (!wasTurnBusy && isBusyStatus(event.status)) {
        mutateUi(set, sessionId, (ui) => ({ ...ui, turnStartedAt: Date.now() }));
      }
      // 引擎回到非运行态 → 主进程折叠把仍标「进行中」的待办收敛为 pending
      // （ops 已在函数入口应用；没人在跑 = 不存在进行中）。挂在这里而非
      // turn.ended，是为了连 background 自发回合收尾也一并覆盖。
      if (event.status === 'idle' || event.status === 'error' || event.status === 'closed') {
        // 终态：活动行（含未触发的节流定时器）立即失效；迟到帧由 noteActivity 丢弃。
        // status 帧不带 turnId：这里依赖主进程 16ms 合批 FIFO 与适配器在起跑点
        // 本地同步发 turn.started + running（所有适配器一致），不存在「新回合
        // 起跑后迟到的旧 idle」乱序；若未来引入非 FIFO 通道需补 turnId。
        activityTerminalSessions.add(sessionId);
        clearActivity(set, get, sessionId);
        // 本轮计时收表（无 turn.ended 的收尾如 closed / background 回合也覆盖）。
        mutateUi(set, sessionId, (ui) => (ui.turnStartedAt === undefined ? ui : { ...ui, turnStartedAt: undefined }));
        // 引擎确认回到非运行态 → 停止态一并收掉（即使没有 turn.ended，
        // 如 session closed / background 回合，也不能让按钮永久停在「正在停止」）。
        clearCancelling(set, sessionId);
        // 回合收尾可能产出了新提交/新改动 —— 重拉待合流汇总表（侧栏分支
        // 图标高亮与「仅看待合流」筛选共用数据源；action 内部在途去重）。
        void get().refreshWorktreePending();
      } else {
        // running / awaiting / starting：新回合/新等待开始，解除终态守卫。
        activityTerminalSessions.delete(sessionId);
      }
      // 新建会话 starting→idle：排队消息此前只能等 turn.ended，而新会话
      // 没有回合可结束 —— 引擎就绪后立即补派发，防首条消息滞留。
      if (event.status === 'idle' && (prevStatus === 'starting' || prevStatus === undefined)) {
        dispatchNextQueued(get, set, sessionId);
      }
      return;
    }
    case 'session.meta':
      set((s) => {
        const sessions = s.sessions.map((m) => (m.id === sessionId ? { ...m, ...event.patch } : m));
        // effort 随 meta patch 回推时同步内存 override（主进程持久化链路的
        // 镜像；正常路径渲染层先写，此处兜底一致性）。
        let efforts = s.efforts;
        if ('effort' in event.patch) {
          efforts = { ...s.efforts };
          if (event.patch.effort) efforts[sessionId] = event.patch.effort;
          else delete efforts[sessionId];
        }
        return { sessions, efforts };
      });
      return;
    case 'system.notice':
      // 主进程会话内系统公告（MCP 注入面降级提示等）—— 消息折叠由主进程承载
      // （ops 已在函数入口应用），渲染层无其它副作用。
      return;
    case 'session.shadowRefusal':
      // 影子 git 判拒 = 工作区级能力状态：只喂 ui 状态（输入框上方行条），
      // 不落消息、不入对话流。判拒是「本工作区改动无法回退」这一能力事实，
      // 不是某个回合发生了什么 —— 旧实现写成系统消息才会「每条回答下面都跟
      // 一段」（且每次启动重刷）。切会话/重连后由 hydrate 补拉同一状态。
      // 事件带 `null` = 瞬时判拒（scan-timeout）已恢复 → 归一成 undefined
      // （行条按 truthy 渲染，undefined 即撤下）。
      mutateUi(set, sessionId, (ui) => ({ ...ui, shadowRefusal: event.refusal ?? undefined }));
      return;
    case 'session.noteAppended':
      // 主进程直写磁盘的系统公告同步（合流提交/回源/迁移落账 note）——磁盘已是
      // 新值，只同步内存展示（按 id 去重，未水合会话日后水合按同 id 合并天然
      // 单份），绝不触发落盘（否则会与主进程写入互相覆盖）。
      mutateUi(set, sessionId, (ui) =>
        ui.messages.some((m) => m.id === event.message.id) ? ui : { ...ui, messages: [...ui.messages, event.message] },
      );
      return;
    case 'session.dispatchAborted':
      // 投递期中止：主进程确认这条从未送达引擎（persisted=false 时库中也无），
      // 撤气泡 + 回填输入框 —— 乐观气泡的唯一收敛信号（详见 applySessionDispatchAborted）。
      applySessionDispatchAborted(set, get, {
        sessionId,
        ...(event.messageId ? { messageId: event.messageId } : {}),
        origin: event.origin,
      });
      return;
    case 'background.status': {
      // 引擎后台任务计数快照 → bgPending，供 UI 派生「后台运行中」态（计数
      // 每次变化都推，引擎重启的 reset 快照顺带自愈渲染层残留）。
      mutateUi(set, sessionId, (ui) => ({ ...ui, bgPending: { alive: event.alive, pending: event.pending } }));
      // 超时兜底收账（接续回合永不自起，claude pendingTimer / omp 绝对上界）=
      // 队列最后的放行机会：turn.ended 因 backgroundPending 扣留的排队消息，
      // 此刻之后不再有任何回合收尾来补发（2026-09-17 实证：turn 结束带
      // backgroundPending，172ms 后 timeout 收账，队列滞留整夜）。
      // reset 不踢 —— 接续回合认领账本也走 reset（claude 刻意为之），其收尾会
      // 正常补发；会话正忙时 canDispatchQueuedNow 拦截，在途回合的收尾兜底。
      if (event.change === 'timeout' && event.alive === 0 && event.pending === 0) {
        dispatchNextQueued(get, set, sessionId, { noRetry: true });
      }
      // 后台任务完成公告由主进程合并窗口统一投递（落库 + noteAppended 回声
      // 进视图），渲染层不再本地合成，避免与回声双份。
      return;
    }
    case 'background.tasks':
      // 跨引擎后台任务台账快照（主进程 BackgroundTaskRegistry 的权威全量视图）。
      // 增量帧（background.task.*）已在主进程折进快照，渲染层只认全量帧；
      // 只喂 ui 状态，不落消息流、不触发持久化。乱序/迟到的旧帧必须按
      // (generation, revision) 丢弃 —— 补拉与事件是两条独立通道，旧事件
      // 覆盖新补拉会让已结算任务重新变 running。
      mutateUi(set, sessionId, (ui) => {
        const prev = ui.backgroundTasks;
        const next = event.snapshot;
        if (
          prev &&
          (prev.generation > next.generation ||
            (prev.generation === next.generation && prev.revision > next.revision))
        ) {
          return ui;
        }
        return { ...ui, backgroundTasks: next };
      });
      return;
    case 'vision.progress':
      // 视觉转写进度（瞬态）：active 期间流末尾显示转写指示；startedAt 在
      // 首个 active 事件锚定，后续 tick 复用（否则已用时秒数每帧归零）。
      // text/imageIndex 只随流式增量事件到来（track 计数帧不携带），未到
      // 的帧沿用上一份快照。
      set((s) => {
        if (!event.active) {
          if (!s.visionProgress[sessionId]) return {};
          const next = { ...s.visionProgress };
          delete next[sessionId];
          return { visionProgress: next };
        }
        const prev = s.visionProgress[sessionId];
        const startedAt = prev?.startedAt ?? Date.now();
        return {
          visionProgress: {
            ...s.visionProgress,
            [sessionId]: {
              done: event.done,
              total: event.total,
              currentDone: event.currentDone ?? prev?.currentDone,
              currentTotal: event.currentTotal ?? prev?.currentTotal,
              historyDone: event.historyDone ?? prev?.historyDone,
              historyTotal: event.historyTotal ?? prev?.historyTotal,
              startedAt,
              imageIndex: event.imageIndex ?? prev?.imageIndex,
              text: event.text ?? prev?.text,
            },
          },
        };
      });
      return;
    case 'cron.enqueue':
      // 定时任务在绑定会话忙碌时插入排队队列（主进程转发）—— 与用户手打
      // 排队同一 FIFO，回合结束自动出队；source:'cron' 供队列项显示 ⏰ 角标。
      get().enqueueTo(sessionId, event.text, event.attachments, undefined, { source: 'cron', cronTaskName: event.taskName });
      return;
    case 'remote.enqueue': {
      // 手机端在会话忙碌时排队（session.enqueue RPC 转发）—— 折进同一 FIFO，
      // 桌面队列是唯一权威：此处可见/落盘/派发，手机端只镜像展示。
      // clientId = 手机镜像 id，桌面沿用同一 id，后续转发按 id 精确命中。
      // 幂等：同 id 已在队列（ack 超时后手机重发）不重复入队，直接回执成功。
      // opId 回执：主进程等它落定 RPC 应答（ack = 渲染层已应用，非「已转发」）。
      const dup = event.clientId !== undefined && (get().queues[sessionId] ?? []).some((q) => q.id === event.clientId);
      if (!dup) {
        get().enqueueTo(sessionId, event.text, event.attachments, undefined, { ...(event.clientId ? { id: event.clientId } : {}), ...(event.goal ? { goal: true } : {}) });
      }
      if (event.opId) void window.cyberslots.remoteQueueOpAck(event.opId, true);
      return;
    }
    case 'remote.steer': {
      // 手机端引导已委托桌面的排队消息（session.steerQueued RPC 转发）——按 id
      // 命中队列项（旧镜像无同源 id 时回退文本匹配）后走 steerQueued 全语义
      // （steering 标记 / user.echo 确认移除 / 不可注入降级队首）；未命中回执
      // ok=false，RPC 层转错误让手机端清 steering 并拉快照对账。
      const list = get().queues[sessionId] ?? [];
      const item = list.find((q) => q.id === event.id) ?? list.find((q) => q.text === event.text);
      if (item) void get().steerQueued(sessionId, item.id);
      if (event.opId) void window.cyberslots.remoteQueueOpAck(event.opId, !!item);
      return;
    }
    case 'remote.remove':
      // 手机端删除排队项（session.removeQueued RPC 转发）——按 id 出队；未命中
      // 幂等视为已删（回执 ok）。
      get().removeQueued(sessionId, event.id);
      if (event.opId) void window.cyberslots.remoteQueueOpAck(event.opId, true);
      return;
    case 'remote.move': {
      // 手机端拖拽排序（session.moveQueued RPC 转发）——按 id 移到同序位。
      const list = get().queues[sessionId] ?? [];
      const from = list.findIndex((q) => q.id === event.id);
      if (from >= 0 && from !== event.to) get().moveQueued(sessionId, from, event.to);
      if (event.opId) void window.cyberslots.remoteQueueOpAck(event.opId, true);
      return;
    }
    case 'session.dispatching':
      // 主进程侧 prompt 投递在途（cron/赛马等非渲染层来源）——与 sending 同语义、
      // 不同来源；据此把会话显示为「执行中」（侧栏/总控台/输入框/流尾指示）。
      // 本轮计时：置位前盖章（守卫按忙碌态跳过，见 stampTurnStart 注释）。
      if (event.active) stampTurnStart(set, get, sessionId);
      set((s) => {
        if (event.active === !!s.dispatching[sessionId]) return {};
        const next = { ...s.dispatching };
        if (event.active) next[sessionId] = true;
        else delete next[sessionId];
        return { dispatching: next };
      });
      // 占用结束（含 worktree 合流/迁移占用——它不产 turn.ended）踢一次出队，
      // 防期间排队的消息滞留。noRetry 一次性探测：回合在跑时不武装重试循环，
      // userStopped 扣留语义由 turn.ended 分支独占决定。
      if (!event.active) dispatchNextQueued(get, set, sessionId, { noRetry: true });
      return;
      case 'subagents.update': {
        mutateUi(set, sessionId, (ui) => ({
          ...ui,
          subagents: {
            ...(ui.subagents ?? {}),
            pendingKey: event.applied ? undefined : (event.key ?? 'pending'),
            appliedKey: event.applied ? event.key : ui.subagents?.appliedKey,
            degraded: event.degraded || ui.subagents?.degraded,
          },
        }));
        // 证据档（ack/assumed）**不在这里推导**：它是主进程算出的 SSOT，随
        // subagent:apply-status 一起下发（见 setSubagentApply）—— 两端各推一份必然分叉。
        return;
      }
      case 'subagents.conflict':
        mutateUi(set, sessionId, (ui) => ({
          ...ui,
          subagents: { ...(ui.subagents ?? {}), conflictEnv: event.env, conflictActive: event.active },
        }));
        return;

    case 'models.update': {
      // 手机端/引擎侧切模型登记宽限：桌面选择器与满窗降切都会先把 ui.current
      // 乐观改成目标值，它们的引擎回声 current === 旧 ui 值、不会误登记；
      // 只有「外部把模型改成了另一个值」才记（手机 RPC 切换即此路径）。
      const prevCurrent = get().ui[sessionId]?.models.current;
      if (prevCurrent && prevCurrent !== event.current) {
        manualModelPicks.set(sessionId, { modelId: event.current, at: Date.now() });
      }
      mutateUi(set, sessionId, (ui) => ({
        ...ui,
        models: {
          current: event.current,
          available: event.available.length ? event.available : ui.models.available,
          // 目录同理「空视为无更新」：引擎未发该字段（旧 CLI）或发了空表时保留
          // 已知目录，否则档位/展示名会在一次回声后整批消失。
          catalog: event.catalog?.length ? event.catalog : ui.models.catalog,
        },
      }));
      set((s) => ({
        sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, modelId: event.current } : m)),
      }));
      // 引擎回推当前模型（显式切换 / 满窗自动降切 / 恢复会话）→ 同步窗口大小。
      syncUsageContextWindow(get, set, sessionId, event.current);
      return;
    }
    case 'modes.update':
      // dsh + minimal 会话收敛 false：即使适配器误报 true，渲染层也按 false
      // 收敛，避免 Plan 状态/开关复活。
      const sessionMeta = get().sessions.find((m) => m.id === sessionId);
      const planMode = sessionMeta && !planModeSupported(sessionMeta.engine, sessionMeta.agentPreset) ? false : event.planMode;
      // plan→build 切换的 planDoc 卡「已实施」标记由主进程折叠承载（ops 已在
      // 函数入口应用）；本分支只更新 modes/permissionMode 状态。
      mutateUi(set, sessionId, (ui) => ({
        ...ui,
        modes: {
          current: event.current,
          available: event.available.length ? event.available : ui.modes.available,
          planMode,
        },
      }));
      set((s) => ({
        sessions: s.sessions.map((m) =>
          m.id === sessionId
            ? { ...m, permissionMode: event.current, planMode }
            : m,
        ),
      }));
      return;
    case 'thinking.update':
      mutateUi(set, sessionId, (ui) => ({
        ...ui,
        thinking: { current: event.current, available: event.available, model: event.model },
      }));
      return;
    case 'commands.update':
      mutateUi(set, sessionId, (ui) => ({ ...ui, commands: event.commands }));
      return;
    case 'swarm.update':
      mutateUi(set, sessionId, (ui) => ({ ...ui, swarm: event.active }));
      return;
    case 'tower.update':
      // 塔关闭时清快照：留着旧看板会让下次开塔瞬间闪一帧陈旧数据。
      // 同时**清关闭记忆**：签名刻意不含 `active`（见 @shared/towerRail），若不清，
      // 「关塔 → 再开塔」且快照状态相同时签名与关闭那刻一致 → 行条**永久不再出现**，
      // 而用户刚做的正是「打开塔」这个明确动作。开塔 = 新上下文，理应重新展示。
      mutateUi(set, sessionId, (ui) => ({
        ...ui,
        tower: event.active,
        ...(event.active ? {} : { towerSnapshot: undefined, towerRunning: 0 }),
      }));
      if (!event.active) {
        const next = { ...get().dismissedTower, [sessionId]: undefined };
        persistDismissMap(TOWER_DISMISS_KEY, next);
        // 归约器内的 SetFn 只接受函数式更新（见 SetFn 类型定义）。
        set(() => ({ dismissedTower: next }));
      }
      return;
    case 'tower.snapshot':
      mutateUi(set, sessionId, (ui) => ({ ...ui, towerSnapshot: event.snapshot }));
      return;
    case 'tower.members':
      mutateUi(set, sessionId, (ui) => ({ ...ui, towerRunning: event.running }));
      return;
    case 'usage.update':
      // turn_end 统计行回填由主进程折叠承载（kimi 的 usage_update 可能晚于
      // turn.ended 到达；ops 已在函数入口应用）。
      mutateUi(set, sessionId, (ui) => ({
        ...ui,
        usage: { used: event.used, size: event.size, costUsd: event.costUsd },
      }));
      // 超窗状态解除（压缩完成 / 换回大窗口）→ 清关闭记忆，下次超窗重新提示。
      clearOverflowDismissIfResolved(set, get, sessionId, { used: event.used, size: event.size });
      // 满窗降切的事件驱动判定：引擎内部压缩在回合中途触发（kimi KAP 实测
      // ≈68% 窗口、omp ≈85%），等回合结束再判多半被引擎抢先 —— 一达阈值立即
      // 热切；换模型不产生文本、不打断进行中回合（KAP setModel 对后续 prompt
      // 生效）。回合边界的兜底判定见 turn.ended 分支。
      // origin 非空（'model-switch' 窗口桥接帧 / 'resume-seed' 恢复会话种子帧）
      // = 非实时读数：只刷占比，不参与降切判定——否则刚切到小窗口模型会被桥接帧
      // 立刻顶回去（目录值未同步前 used/新窗口 极易瞬时越阈），陈旧种子也会误触发。
      const ratio = get().settings?.autoCompactRatio ?? 0;
      if (!event.origin && ratio > 0 && event.size > 0 && event.used / event.size >= ratio / 100) {
        tryContextFallback(get, set, sessionId, { used: event.used, size: event.size });
      }
      return;
    case 'goal.update': {
      const prev = get().goals[sessionId];
      // 合并语义的**唯一**理由是 dsh 的轮次推进：续跑轮只从 `user/message` 推进
      //（goal/change 不随轮次提交），适配器发的是「整份快照 + 新轮次」。这里兜住
      // 「只带轮次」的形态，免得把 objective/status 抹掉。
      // **换目标必须作废**：objective 变了就是另一个 goal（replace 语义），继承旧
      // goal 的 roundsStarted/tokenBudget 会让新目标从「第 7 轮」起跳、预算串值。
      const sameGoal = prev !== undefined && prev.objective === event.goal?.objective;
      const merged = event.goal
        ? {
            ...(sameGoal ? prev : {}),
            ...event.goal,
            objective: cleanGoalObjective(event.goal.objective),
          }
        : null;
      const g = merged as GoalInfo | null;
      if (g && g.status === 'complete') {
        // 完成公告由主进程统一投递（announceGoalDone：回合在跑暂存、turn.ended
        // 补插，落库 + noteAppended 回声进视图），这里只收敛状态条与队列放行。
        // resume 快照重放的 complete 残留行主进程同样不公告（wasActive 口径），
        // 此处仅清状态条即可。
        const hadGoal = !!get().goals[sessionId];
        set((s) => ({ goals: { ...s.goals, [sessionId]: undefined } }));
        if (!hadGoal) return;
        // 推断完成（claude 无完成事件、静默窗口超时到达）没有回合收尾事件触发
        // 队列补发 —— goal 已完结、引擎不再自起，空闲时在此放行排队消息防滞留；
        // 回合在跑则由它的 turn.ended 统一处理（抢先补发会顺序倒置）。
        const status = get().sessions.find((m) => m.id === sessionId)?.status;
        if (status !== 'running' && status !== 'awaiting') {
          dispatchNextQueued(get, set, sessionId);
        }
      } else {
        set((s) => ({ goals: { ...s.goals, [sessionId]: g ?? undefined } }));
        // blocked 终态（claude Stop hook 失效推断 / agy 回合崩退）：引擎不再自起，
        // 同 complete 推断路径放行排队消息防滞留（仅空闲时；回合在跑由 turn.ended
        // 统一处理，此处抢先补发会顺序倒置）。
        if (g?.status === 'blocked') {
          // 终态：引擎不再自起。dispatchNextQueued 自己会在 sending/dispatching
          // 等瞬态结束后重试，不会在 goal 投递窗口内抢发。
          dispatchNextQueued(get, set, sessionId);
        }
      }
      return;
    }
    case 'turn.retry.scheduled': {
      set((s) => ({
        // 自动重试进行中不显示未读图标；最终耗尽仍会点亮。
        sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, unread: false } : m)),
        turnRetry: {
          ...s.turnRetry,
          [sessionId]: {
            retryId: event.retryId,
            turnId: event.turnId,
            attempt: event.attempt,
            maxAttempts: event.maxAttempts,
            phase: 'waiting',
            nextAt: event.nextAt,
            message: event.message,
          },
        },
      }));
      // 错误卡脚注（retry 状态）由主进程折叠承载（ops 已在函数入口应用）。
      return;
    }
    case 'turn.retry.started': {
      set((s) => ({
        turnRetry: {
          ...s.turnRetry,
          [sessionId]: s.turnRetry[sessionId]
            ? { ...s.turnRetry[sessionId]!, attempt: event.attempt, phase: 'running', nextAt: undefined }
            : undefined,
        },
      }));
      return;
    }
    case 'turn.retry.recovered': {
      set((s) => ({ turnRetry: { ...s.turnRetry, [sessionId]: undefined } }));
      return;
    }
    case 'turn.retry.exhausted': {
      const maxAttempts = get().turnRetry[sessionId]?.maxAttempts ?? event.attempts;
      set((s) => ({
        turnRetry: {
          ...s.turnRetry,
          [sessionId]: {
            retryId: event.retryId,
            turnId: event.turnId,
            attempt: event.attempts,
            maxAttempts,
            phase: 'exhausted',
            message: event.message,
          },
        },
      }));
      return;
    }
    case 'turn.retry.cancelled': {
      set((s) => ({ turnRetry: { ...s.turnRetry, [sessionId]: undefined } }));
      return;
    }
    case 'turn.ended': {
      // 回合边界清掉活动摘要（含待发节流）。迟到的旧回合收尾（background
      // 自发回合的 local turnId 小于当前回合）不得把新回合锁进终态。
      const latestTurn = activityLatestTurn.get(sessionId);
      if (latestTurn === undefined || event.turnId >= latestTurn) {
        activityTerminalSessions.add(sessionId);
        clearActivity(set, get, sessionId);
      }
      // 验收闭环（§5.6）：归因回合结束 → 结算锚定到本回合的批次（台账有改动转待验收）。
      useWebAcceptStore.getState().settleTurn(sessionId, event.turnId);
      // 步骤5：任何 turn.ended 到达即取消该会话未触发的停止定时器。
      clearCancelling(set, sessionId);
      // Unread bookkeeping: main marks every finished session unread; the
      // renderer immediately clears it for the session being viewed.
      const active = get().activeSessionId === sessionId;
      if (active) void window.cyberslots.sessionMarkRead(sessionId);
      // 错误回合仍在自动重试中（waiting/running）不点亮未读图标；
      // 重试耗尽或不可重试的终态错误（无重试条目）照常点亮，提醒用户处理。
      const retryInFlight = turnErrorRetryInFlight(event.stopReason, get().turnRetry[sessionId]);
      const unread = retryInFlight ? false : !active;
      // completedAt 镜像主进程盖章（同机同时钟）—— 只盖会话本体，不走任何
      // 家族冒泡：父会话的「完成时刻」不该被 sidechat/分支的回合刷新。
      const completedAt = Date.now();
      set((s) => ({
        sessions: bumpSessionUpdatedAt(
          s.sessions.map((m) =>
            m.id === sessionId
              ? { ...m, unread, interrupted: active ? undefined : m.interrupted, completedAt }
              : m,
          ),
          sessionId,
        ),
      }));
      // 本轮计时收表。工具卡中断盖章 / turn_end 统计行 / Goal 完成公告补插
      // 均由主进程折叠承载（ops 已在函数入口应用进视图）。
      mutateUi(set, sessionId, (ui) => (ui.turnStartedAt === undefined ? ui : { ...ui, turnStartedAt: undefined }));
      // digest 对账：主进程消息库摘要与视图不一致（丢帧/重连分叉）→ 强制重新水合自愈。
      if (digest && get().ui[sessionId]?.hydrated && messagesDigest(get().ui[sessionId]!.messages) !== digest) {
        rlog.warn('chat', 'message view digest mismatch; rehydrate', { sessionId });
        get().hydrateSession(sessionId, { force: true });
      }
      // Plan 模式产出的长文本 = 计划文档 → 自动弹右侧 md 预览。
      if (get().ui[sessionId]?.modes.planMode === true && event.stopReason !== 'error') {
        const msgs = get().ui[sessionId]?.messages ?? [];
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i]!;
          if (m.kind === 'text' && m.turnId === event.turnId && m.planDoc) {
            get().setPlanPreview(sessionId, m.id);
            break;
          }
        }
      }
      if (event.stopReason !== 'error') {
        // 正常收尾 → 清零 agy 自动切号熔断计数（仅 agy 引擎收尾才清；
        // 其它引擎的正常回合不清 agy 计数）。错误重试由主进程
        // turn.retry.* 事件链负责，渲染层不再自己计时。
        if (get().sessions.find((m) => m.id === sessionId)?.engine === 'antigravity') clearAgyAutoSwitchHistory(sessionId);
      } else if (event.quotaExhausted) {
        // 额度耗尽：主进程不重试；等待 error 分支的切号/弹窗路径。
      } else {
        // 普通错误重试由主进程 turn.retry.* 事件链负责；额度耗尽等待 error 分支。
      }
      // Antigravity 主动阈值切号：回合【正常收尾】且开启自动切时，检测当前账号
      // 余量，任一时间窗低于阈值则预切到有 buffer 的账号（赛马有同场角色在跑
      // 则跳过）。耗尽【报错】的兜底切号不在这里 —— 由 reportQuotaExhaustion 的
      // quotaExhausted 事件驱动（见 error 分支）；非额度类错误一律不弹切号窗。
      if (
        event.stopReason !== 'error' &&
        get().settings?.antigravityAutoSwitch &&
        get().sessions.find((m) => m.id === sessionId)?.engine === 'antigravity'
      ) {
        void maybeProactiveSwitchAgy(get, sessionId);
      }
      // 用户点过停止 → 本次收尾不自动派发排队/不触自动压缩（否则刚中断就
      // 又自起新回合，看起来就是「停不下来」）。无论哪种 stopReason 都
      // 要消账，避免标记残留误伤后续正常回合。
      // event.userStopped：主进程对 cancel 的统一盖章 —— 手机端 RPC 中止不进
      // 本进程 stopRequested 账本，且引擎中止收尾未必是 cancelled/interrupted
      // （claude 挂起窗/注入回合被 interrupt 会按 end_turn/background 收尾）。
      const userStopped =
        stopRequested.delete(sessionId) ||
        event.userStopped === true ||
        event.stopReason === 'cancelled' ||
        event.stopReason === 'interrupted';
      // 置闩锁（跨 turn.ended 存活）：本回合之后到达的自动派发路径一律扣留，
      // 直到新回合起跑或用户再次发送。turn.ended 内的早退只覆盖本事件。
      if (userStopped) userStopLatch.add(sessionId);
      // 引擎自发回合结束：仍活跃的 goal 续跑不派发队列、不触自动压缩（引擎
      // 紧接着自起下一轮）；backgroundKind 有值（compact / goal-idle）= 引擎
      // 不会再自起 —— 期间排队的消息照常补发，否则滞留到下个回合（且用户再发
      // 新消息会直接插队，顺序倒置）；但仍不触自动压缩：compact 后 usage 多是
      // 压缩前旧值，重触=死循环。backgroundPending 为真（后台任务仍存活或
      // 结果待接续）则引擎还会自起「接续回合」，补发留给它的收尾。
      if (event.stopReason === 'background') {
        if (!event.backgroundKind || userStopped) return;
        if (event.backgroundPending !== true) dispatchNextQueued(get, set, sessionId);
        return;
      }
      // 自动派发等待队列的下一条（稍作延迟，让引擎回到 idle）。
      const queue = [...(get().queues[sessionId] ?? [])];
      if (userStopped) return; // 排队消息保留在队列里，由用户自行删除或下次回合后再续发
      // 引擎后台任务挂起（普通 stopReason 也可能带 backgroundPending）——
      // 视同上方自发回合分支扣留：不派发队列（接续回合收尾后再正常补发）、
      // 不触自动压缩/热切降切（完成语义延迟到 drain 统一实现）。
      if (event.backgroundPending === true) return;
      const nextIdx = queue.findIndex((q) => !q.steering);
      if (nextIdx >= 0 && event.stopReason !== 'error') {
        // 满窗 + 有排队：直接派发会把超窗上下文打给引擎（codex 等会直接
        // 报 context 超长）。先热切降切（同步）；仍满或未降切 → 发起压缩，
        // 压缩回合（background）结束后由上面的 background 分支自动补发排队
        // 消息（codex/kimi/omp/claude 的 compact 回合都带 backgroundKind）。
        const ratio = get().settings?.autoCompactRatio ?? 0;
        const u = get().ui[sessionId]?.usage;
        if (ratio > 0 && u && u.size > 0 && u.used / u.size >= ratio / 100) {
          const isRaceRole = !!get().sessions.find((m) => m.id === sessionId)?.raceId;
          // 冷却：上次触发后 usage 未见下降（压缩后水位回推缺失/解析失败的
          // 通道）时跳过接下来 3 个回合，防连环压缩；下降即解除（与无队列路径同规则）。
          const guard = autoCompactGuard.get(sessionId);
          let guarded = false;
          if (guard) {
            if (u.used < guard.baselineUsed * 0.9) autoCompactGuard.delete(sessionId);
            else if (guard.skipTurns-- > 0) guarded = true;
            else autoCompactGuard.delete(sessionId);
          }
          if (!isRaceRole && !guarded) {
            const switched = tryContextFallback(get, set, sessionId, u);
            // 降切后新窗口是否已装下当前占用；装不下才需要压缩。
            const after = get().ui[sessionId]?.usage;
            const windowOk = !!after && after.size > 0 && after.used / after.size < 1;
            // 引擎不支持压缩（能力快照）→ 跳过自动压缩，不再发必败 IPC。
            const autoCompactCapable =
              get().sessions.find((m) => m.id === sessionId)?.capabilities?.compact !== false;
            if (!(switched && windowOk) && autoCompactCapable) {
              autoCompactGuard.set(sessionId, { baselineUsed: u.used, skipTurns: 3 });
              const lang = get().settings?.language ?? 'zh';
              void window.cyberslots.sessionCompact(sessionId).catch(() => {
                // 压缩失败显性化：队列保留，用户可手动压缩后重试，避免静默卡死。
                announceSystem(
                  sessionId,
                  lang === 'zh'
                    ? '⚠ 上下文已满且自动压缩失败，排队消息未发送，请手动压缩后重试。'
                    : '⚠ Context is full and auto-compaction failed — queued message was not sent. Compact manually and retry.',
                );
              });
              return; // 队列保留；压缩 background 回合结束后自动补发
            }
          }
        }
        dispatchNextQueued(get, set, sessionId);
      } else if (event.stopReason !== 'error') {
        // 自动压缩：无排队且占用达阈值 → 在回合边界（现在）触发一次；
        // 仅回合结束处判定，绝不打断进行中的回合（0=关闭）。
        const ratio = get().settings?.autoCompactRatio ?? 0;
        const u = get().ui[sessionId]?.usage;
        if (ratio > 0 && u && u.size > 0 && u.used / u.size >= ratio / 100) {
          // 赛马角色会话不触应用层压缩：compact 回合的提示文本会污染角色
          // transcript（编排器拿它交棒），交给引擎内部压缩兜底。模型降切
          // 不产生任何文本、对 transcript 无害，赛马角色照常放行。
          const isRaceRole = !!get().sessions.find((m) => m.id === sessionId)?.raceId;
          // 冷却：上次触发后 usage 未见下降（压缩后水位回推缺失/解析失败的
          // 通道）时跳过接下来 3 个回合，防连环触发；下降即解除。
          const guard = autoCompactGuard.get(sessionId);
          let guarded = false;
          if (guard) {
            if (u.used < guard.baselineUsed * 0.9) autoCompactGuard.delete(sessionId);
            else if (guard.skipTurns-- > 0) guarded = true;
            else autoCompactGuard.delete(sessionId);
          }
          // 满窗降切：当前模型命中规则表（如 k3 256k → k3，同能力仅窗口
          // 不同）且列表里有目标模型 → 不压缩，直接热切继续跑，长任务
          // 不被压缩打断；无命中才走自动压缩。赛马角色同样生效（热切不
          // 污染 transcript），仅压缩对赛马排除。主判定已前移到 usage.update
          // （事件驱动，见该分支），此处为回合边界兜底。
          const switched = !guarded && tryContextFallback(get, set, sessionId, u);
          // 引擎不支持压缩（能力快照）→ 跳过自动压缩（不再发必败 IPC）。
          const fallbackCompactCapable =
            get().sessions.find((m) => m.id === sessionId)?.capabilities?.compact !== false;
          if (!switched && !isRaceRole && !guarded && fallbackCompactCapable) {
            autoCompactGuard.set(sessionId, { baselineUsed: u.used, skipTurns: 3 });
            void window.cyberslots.sessionCompact(sessionId).catch(() => undefined);
          }
        }
      }
      return;
    }
    case 'error': {
      const retrying = get().turnRetry[sessionId];
      if (retrying) {
        // 重试链中间错误不新增错误卡：原错误卡已由 turn.retry.* 事件维护
        // attempt/exhausted footer；这里只刷新活动摘要与通知链。
        noteActivity(set, get, sessionId, event);
      } else {
        // 错误卡由主进程折叠承载（ops 已在函数入口应用）。
        noteActivity(set, get, sessionId, event);
      }
      // 确认额度耗尽（adapter probe 坐实，事件自带 quotaEmail/resetSec；
      // 冷却标记已在 main 落表，渲染层零重查）→ 开启自动切则自动切号接回，
      // 否则兜底弹手动切号窗。仅此一条路径会弹切号窗 —— 非额度类错误不触发。
      const isAntigravityErr = get().sessions.find((m) => m.id === sessionId)?.engine === 'antigravity';
      if (event.quotaExhausted && isAntigravityErr) {
        if (get().settings?.antigravityAutoSwitch) void autoSwitchAgy(get, sessionId, 'exhausted');
        else set(() => ({ agySwitchFor: sessionId }));
      }
      return;
    }
    default:
      // 验收闭环（§5.6）：携带新用户消息的回合开始（乐观气泡待主进程折叠
      // 回填回合号，同判定）→ 锚定最早一个待锚定批次（FIFO）。
      if (event.type === 'turn.started') {
        const msgs = get().ui[sessionId]?.messages ?? [];
        const last = msgs[msgs.length - 1];
        useWebAcceptStore.getState().anchorTurn(sessionId, event.turnId, !!last && last.kind === 'user' && last.turnId === -1);
      }
      // 消息折叠全部由主进程承载（ops 已在函数入口应用进视图；planDoc 提升/
      // 降级与单卡收敛同）。这里只做 planPreview 重锚 —— 预览指向的卡被降级
      // （ops 应用后已不再 planDoc）时，自动切到本回合最新计划文档卡。
      if (event.type === 'text.delta' && get().planPreview[sessionId]) {
        const msgs = get().ui[sessionId]?.messages ?? [];
        const cur = msgs.find((m) => m.id === get().planPreview[sessionId]);
        if (cur && cur.kind === 'text' && !cur.planDoc) {
          for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i]!;
            if (m.kind === 'text' && m.planDoc && m.turnId === event.turnId) {
              get().setPlanPreview(sessionId, m.id);
              break;
            }
          }
        }
      }
      // 计划评审到达即开右侧 md 预览 — 读计划无需先答复审批卡（配合「稍后决定」）。
      if (event.type === 'permission.request' && event.planReview && event.body) {
        const msgs = get().ui[sessionId]?.messages ?? [];
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i]!;
          if (m.kind === 'text' && m.planDoc && m.text === event.body) {
            get().setPlanPreview(sessionId, m.id);
            break;
          }
        }
      }
      // plan.document（opencode plan_exit 拦截）到达即开右侧 md 预览。
      if (event.type === 'plan.document') {
        const msgs = get().ui[sessionId]?.messages ?? [];
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i]!;
          if (m.kind === 'text' && m.planDoc && m.text === event.text) {
            get().setPlanPreview(sessionId, m.id);
            break;
          }
        }
      }
      // steer 确认回显（user.echo 携带 messageId）到达 = 引擎真正消费了该
      // 输入 → 移除仍标 steering 的队列项，避免残留「引导中」或二次发送。
      if (event.type === 'user.echo' && event.messageId) {
        const queue = get().queues[sessionId];
        if (queue?.some((item) => item.id === event.messageId)) {
          set((s) => ({
            queues: {
              ...s.queues,
              [sessionId]: queue.filter((item) => item.id !== event.messageId),
            },
          }));
          scheduleOutboxPersist(get);
        }
      }
      // 「正在做什么」一行摘要 — 看板卡片实时显示（需在折叠之后取值）。
      noteActivity(set, get, sessionId, event);
  }
}

/** 从事件流提炼「正在做什么」摘要：工具标题 > 正文首行 > 思考中 > 错误首行。
 *  尾扫最近正文段取首行 + 200ms 节流（窗口内后到值覆盖先到），
 *  避免每个 token 都触发侧栏/看板重渲染。 */
function clearActivityThrottle(sessionId: string): void {
  activityPendingLabels.delete(sessionId);
  const timer = activityThrottleTimers.get(sessionId);
  if (timer) {
    clearTimeout(timer);
    activityThrottleTimers.delete(sessionId);
  }
}

/** 回合边界/新输入/终态：清掉活动行本身（不只是缓存），避免旧标签
 *  跨回合残留或用户停止后继续显示旧回答。 */
function clearActivity(set: SetFn, get: GetFn, sessionId: string): void {
  clearActivityThrottle(sessionId);
  if (get().lastActivity[sessionId] === undefined) return;
  set((s) => {
    const next = { ...s.lastActivity };
    delete next[sessionId];
    return { lastActivity: next };
  });
}

function noteActivity(set: SetFn, get: GetFn, sessionId: string, event: EngineEvent): void {
  // 回合起跑/用户新输入：旧活动行立即失效（含尚未触发的节流定时器）。
  if (event.type === 'turn.started') {
    activityLatestTurn.set(sessionId, event.turnId);
    activityTerminalSessions.delete(sessionId);
    clearActivity(set, get, sessionId);
    return;
  }
  if (event.type === 'user.echo') {
    activityTerminalSessions.delete(sessionId);
    clearActivity(set, get, sessionId);
    return;
  }
  // 终态后的迟到帧（引擎收尾残留/重连重放）不得把旧活动行写回来。
  // error 帧例外仅作乱序兜底（终态帧先到、error 后到）；正常顺序下
  // error 先写入、随后 turn.ended / status 终态会清掉活动行。
  if (activityTerminalSessions.has(sessionId) && event.type !== 'error') return;

  let label: string | undefined;
  if (event.type === 'tool.upsert') {
    label = event.title;
  } else if (event.type === 'thinking.delta') {
    label = get().settings?.language === 'en' ? 'Thinking…' : '思考中…';
  } else if (event.type === 'text.delta' && event.text) {
    // 取「最近一条非空正文」并遇到 user 边界即停：同一 turn 内 steer 后
    // 还没产出新正文时，不要再显示 steer 前的旧回答。
    const msgs = get().ui[sessionId]?.messages ?? [];
    let current: Extract<UnifiedMessage, { kind: 'text' }> | undefined;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.kind === 'text' && m.text.trim()) {
        current = m;
        break;
      }
      if (m.kind === 'user') break;
    }
    if (current) {
      // 每拍都从当前段取首行：同一消息内首行也会随 appendText 增长
      // （首 delta 可能只有一两个字），不能按 messageId 缓存冻结残词。
      // 先截 400 字符再切行，避免超长单行每拍全量 split。
      label = current.text.trimStart().slice(0, 400).split('\n', 1)[0]!.slice(0, 80);
    }
  } else if (event.type === 'error') {
    label = event.message.split('\n', 1)[0]!.slice(0, 80);
  }
  if (!label) return;
  // 200ms 节流：窗口内后到事件覆盖先到值（工具标题/新正文段不被丢弃）。
  if (activityThrottleTimers.has(sessionId)) {
    if (activityPendingLabels.get(sessionId) !== label) {
      activityPendingLabels.set(sessionId, label);
    }
    return;
  }
  if (get().lastActivity[sessionId] === label) return;
  activityPendingLabels.set(sessionId, label);
  activityThrottleTimers.set(
    sessionId,
    setTimeout(() => {
      activityThrottleTimers.delete(sessionId);
      const latest = activityPendingLabels.get(sessionId);
      activityPendingLabels.delete(sessionId);
      if (latest === undefined || get().lastActivity[sessionId] === latest) return;
      set((s) => ({ lastActivity: { ...s.lastActivity, [sessionId]: latest } }));
    }, ACTIVITY_THROTTLE_MS),
  );
}

/** 模型 id 归一化：小写并剔除所有分隔符 — 兼容 "Kimi k3 256k" /
 *  "kimi-k3-256K" / "kimi_k3_256k" 等任意写法。 */
function normalizeModelId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** 规则词元化："Kimi k3 256k" → ['k3','256k']（按非字母数字分词）。 */
function ruleTokens(spec: string): string[] {
  return spec.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** 模型是否命中词元集：归一化后包含全部词元即命中。 */
function matchesTokens(id: string, tokens: string[]): boolean {
  if (tokens.length === 0) return false;
  const n = normalizeModelId(id);
  return tokens.every((tok) => n.includes(tok));
}

/** 满窗降切目标：按规则表顺序找第一条「命中当前模型且可用列表里有
 *  目标候选」的规则（候选 = 命中 to 且不命中 match，避免自切自）。
 *  同规则多候选时优先取「当前 id 去掉 match 独有词元后」归一化相等的
 *  那个，否则取第一个；全部未命中返回 null（走原有自动压缩）。 */
function findContextFallback(
  current: string | undefined,
  available: string[] | undefined,
  rules: ContextFallbackRule[] | undefined,
): string | null {
  if (!current || !rules?.length) return null;
  for (const rule of rules) {
    const matchToks = ruleTokens(rule.match);
    const toToks = ruleTokens(rule.to);
    if (toToks.length === 0 || !matchesTokens(current, matchToks)) continue;
    const candidates = (available ?? []).filter((m) => matchesTokens(m, toToks) && !matchesTokens(m, matchToks));
    if (candidates.length === 0) continue;
    let stripped = normalizeModelId(current);
    for (const tok of matchToks) if (!toToks.includes(tok)) stripped = stripped.split(tok).join('');
    return candidates.find((m) => normalizeModelId(m) === stripped) ?? candidates[0]!;
  }
  return null;
}

/** 满窗降切执行：当前模型命中规则表（findContextFallback）→ 热切目标模型
 *  + 乐观更新 + 对话区系统公告，返回 true；未命中返回 false（调用方回退自动
 *  压缩）。热切不产生文本、对 transcript 无害，回合中途/赛马角色均可安全
 *  调用；候选「须不命中 match」的约束使切完规则对目标模型不再命中，天然
 *  防重复触发。
 *  乐观更新当前模型 — 引擎侧 models.update 未必回推，不更新会在下个
 *  usage.update/回合末重复触发切换/公告。 */
function tryContextFallback(get: GetFn, set: SetFn, sessionId: string, u: { used: number; size: number }): boolean {
  const models = get().ui[sessionId]?.models;
  const fallback = findContextFallback(models?.current, models?.available, get().settings?.contextFallbackRules);
  if (!fallback) return false;
  // 手动切模型宽限：用户刚显式选定的模型，自动化不得立刻顶回去（手机端切换
  // 经 models.update 差分同样登记）。宽限期过后长任务续跑自动化恢复。
  const pick = manualModelPicks.get(sessionId);
  if (pick && pick.modelId === models!.current && Date.now() - pick.at < MANUAL_PICK_FALLBACK_GRACE_MS) return false;
  const from = models!.current;
  void window.cyberslots.sessionSetModel(sessionId, fallback);
  mutateUi(set, sessionId, (ui) => ({ ...ui, models: { ...ui.models, current: fallback } }));
  set((s) => ({
    sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, modelId: fallback } : m)),
  }));
  // 热切降切同样是换模型 —— 同步窗口大小，让 ContextRing 立即按新窗口显示
  // 占比（不必等引擎 models.update / 下个回合 usage.update）。
  // 主进程同帧也会按目录/习得值桥接一帧 origin:'model-switch' 的 usage.update，
  // 双端口径一致。
  syncUsageContextWindow(get, set, sessionId, fallback);
  const lang = get().settings?.language ?? 'zh';
  const pct = Math.round((u.used / u.size) * 100);
  const text =
    lang === 'zh'
      ? `🔀 上下文已用 ${pct}%，已自动切换模型：${from} → ${fallback}（能力一致，任务继续）`
      : `🔀 Context ${pct}% used — switched model automatically: ${from} → ${fallback} (same capability, task continues)`;
  // 公告走主进程落库（announceSystem → sessionAppendNote，noteAppended 回声
  // 同步桌面视图、手机端 invalidate 重拉），不再渲染层本地插条——此前手机端
  // 看不到降切原因，只看到模型「自己变回去」。
  announceSystem(sessionId, text);
  return true;
}

/** 队列能否此刻出队：会话存在、不在 running/awaiting/starting，且没有其它
 *  在途投递/回退/停止/后台挂起。不满足时保留队首，由重试定时器稍后再看。 */
function canDispatchQueuedNow(get: GetFn, sessionId: string): boolean {
  const st = get();
  const meta = st.sessions.find((m) => m.id === sessionId);
  if (!meta) return false;
  if (meta.status === 'running' || meta.status === 'awaiting' || meta.status === 'starting') return false;
  if (st.sending[sessionId] || st.dispatching[sessionId] || st.cancelling[sessionId] || st.undoing[sessionId]) return false;
  // 自动重试未结束（含耗尽后等待用户处理）时不派发队列：当前任务尚未完成。
  if (st.turnRetry[sessionId]) return false;
  const bg = st.ui[sessionId]?.bgPending;
  if (bg && bg.alive + bg.pending > 0) return false;
  return true;
}

/** 派发队列下一条（跳过 steering 项）。会话仍忙时不摘队，500ms 后重试。
 *  noRetry：一次性探测（不武装重试定时器）——session.dispatching 结束踢出队用，
 *  避免重试循环悬在整个回合上、覆盖 turn.ended 的 userStopped 扣留语义。 */
function dispatchNextQueued(get: GetFn, set: SetFn, sessionId: string, opts?: { noRetry?: boolean }): void {
  const existing = queueDispatchTimers.get(sessionId);
  if (existing) clearTimeout(existing);
  queueDispatchTimers.delete(sessionId);
  const queue = [...(get().queues[sessionId] ?? [])];
  const idx = queue.findIndex((q) => !q.steering);
  if (idx < 0) return;
  // 用户停止闩锁：本会话刚被用户中止过 → 不自动派发排队消息（保留在队列里，
  // 由用户自行删除、或在下一个回合起跑后再续发）。设在**单点**是刻意的 ——
  // 队列派发有 9 个调用点（turn.ended / session.dispatching 结束 / background
  // timeout / 重试链 / 回退补发 / 归档还原 …），逐个补判据必漏；实测缺陷正是
  // 「点中止后排队消息仍被自动发出」，而其中一个调用点根本不看 userStopped。
  if (userStopLatch.has(sessionId)) return;
  const nextMeta = get().sessions.find((m) => m.id === sessionId);
  // 已归档会话只读：普通用户排队消息保持原样不派发（不重试），还原归档时
  // archiveSession 会重新触发 dispatchNextQueued；cron/auto 自动化来源仍可运行。
  if (nextMeta?.archived && queue[idx]!.source !== 'cron' && queue[idx]!.source !== 'auto') return;
  if (!canDispatchQueuedNow(get, sessionId)) {
    if (opts?.noRetry) return;
    queueDispatchTimers.set(
      sessionId,
      setTimeout(() => {
        queueDispatchTimers.delete(sessionId);
        dispatchNextQueued(get, set, sessionId);
      }, 500),
    );
    return;
  }
  const [next] = queue.splice(idx, 1);
  set((s) => ({ queues: { ...s.queues, [sessionId]: queue } }));
  scheduleOutboxPersist(get);
  // 手机端桥接信号：队列行随快照消失到气泡经历史落账之间有空窗（手机只剩
  // Working…）。显式推送「派发消费」让手机端先补 pending 气泡——手动删除/编辑
  // 出队不发此信号，手机端据此精确区分，不会为删除补出幽灵气泡。
  try {
    // 与 flushQueueSync 同口径：图片只给张数，文件引用路径供手机桥接气泡魔法贴切分。
    const consumedAtts = next!.attachments ?? [];
    const consumedImgN = consumedAtts.filter((p) => ATTACHMENT_IMAGE_RE.test(p)).length;
    const consumedFileAtts = consumedAtts.filter((p) => !ATTACHMENT_IMAGE_RE.test(p));
    window.cyberslots.remoteQueueConsumed({
      sessionId,
      item: {
        id: next!.id,
        text: next!.text,
        imageCount: consumedImgN > 0 ? consumedImgN : undefined,
        fileAttachments: consumedFileAtts.length > 0 ? consumedFileAtts : undefined,
        goal: next!.goal || undefined,
      },
    });
  } catch {
    /* 推送失败静默：空窗不补气泡，回显经 refetch 落账（旧行为） */
  }
  setTimeout(() => {
    if (next!.goal) {
      void get().setGoalTo(sessionId, next!.text, next!.attachments);
      return;
    }
    void get().sendPromptTo(
      sessionId,
      next!.text,
      next!.attachments,
      undefined,
      next!.selections,
      undefined,
      next!.source === 'cron' || next!.source === 'auto' ? 'auto' : 'user',
    );
  }, 500);
}


/** requestFilePreview / 文件链接动作的结构化结果（失败不 reject，交给 UI 说明原因）。 */
export type FileLinkFailureReason = 'no-session' | 'not-work' | 'outside-workspace' | 'not-found' | 'resolve-failed';
export type SessionFileResolution =
  | { ok: true; path: string; meta: SessionMeta }
  | { ok: false; reason: FileLinkFailureReason; sessionId?: string; rawPath: string; detail?: string };

/** 文件链接动作共用的工作区文件解析：校验会话 / work 模式 / 工作区边界，
 *  再交给主进程 fsResolve 模糊定位。失败返回结构化原因而不是静默 return。 */
export async function resolveSessionFile(sessionId: string, rawPath: string): Promise<SessionFileResolution> {
  const meta = useChatStore.getState().sessions.find((m) => m.id === sessionId);
  if (!meta) return { ok: false, reason: 'no-session', sessionId, rawPath };
  if (meta.chatMode !== 'work') return { ok: false, reason: 'not-work', sessionId, rawPath };
  const clean = rawPath.trim();
  if (ABS_PATH_RE.test(clean) && !isPathInside(clean, meta.cwd)) {
    return { ok: false, reason: 'outside-workspace', sessionId, rawPath: clean };
  }
  try {
    const bridge = window.cyberslots;
    if (!bridge || typeof bridge.fsResolve !== 'function') {
      if (ABS_PATH_RE.test(clean)) return { ok: true, path: clean, meta };
      return { ok: false, reason: 'resolve-failed', sessionId, rawPath: clean, detail: 'fsResolve unavailable' };
    }
    const path = await bridge.fsResolve(meta.cwd, clean);
    if (!path) return { ok: false, reason: 'not-found', sessionId, rawPath: clean };
    return { ok: true, path, meta };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: 'resolve-failed', sessionId, rawPath: clean, detail };
  }
}
