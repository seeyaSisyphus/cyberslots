/**
 * IPC contract — single source of truth for channel names and payload
 * shapes between renderer and main. Keep this file dependency-free
 * (types only) so both sides can import it.
 */

import type { DerivedSessionKind } from './sessionPolicy';
import type { EffortSwitchEffect } from './effortSwitchEffect';
import type { ModelSwitchEffect } from './modelSwitchEffect';
import type { ChangeGitState, ChangesListOptions } from './changesVisibility';
import type { TurnChangesResult, TurnChangesSummaryResult, TurnFileDiffResult } from './turnChanges';
import type { AppUpdateState } from './appUpdate';
import type { StarPromptState } from './starPrompt';
import type { XAgentDispatchSpec } from './xagentDispatch';
import type {
  PromptChangedNotice,
  PromptImportMode,
  PromptImportResult,
  PromptItem,
  PromptSaveInput,
} from './prompts';
import type {
  SessionLinkCandidate,
  SessionLinkDispatchAck,
  SessionLinkDraftItem,
  SessionLinkOutlineResponse,
  SessionLinkPromptMeta,
  SessionLinkUiStateSnapshot,
} from './sessionLink';
import type { AntigravityAccountPoolSnapshot, AntigravityAccountSlotId, AntigravityCatalogModelView } from './antigravity';
import type {
  AdminCustomAcpProfileInput,
  AdminCustomAcpStoreSnapshot,
  CustomAcpDiscoveryResult,
  CustomAcpGroupAnchor,
  CustomAcpProbeResult,
  CustomAcpTrustSummary,
} from './customAcp';
import type { AntigravityWarmupStatus } from './antigravityWarmup';
import type {
  AppSettings,
  BrowserPanelState,
  BrowserRevealResult,
  ComputerPanelState,
  ContextMenuStatus,
  CompatAuditSnapshot,
  CronTask,
  CronRailDecision,
  CronRun,
  ChatSelection,
  DshCatalog,
  EngineConfigsSnapshot,
  EngineCliUpdateProgress,
  EngineCliUpdateResult,
  EngineCliVersionsSnapshot,
  EngineEventEnvelope,
  EngineId,
  EngineSwitchOptions,
  EngineSwitchPlan,
  GoalControlAction,
  HolidayCalendarStatus,
  KimiCatalogModel,
  OpencodeCatalog,
  OpencodeIntegrationsSnapshot,
  OmpCatalog,
  OmpQuota,
  PermissionMode,
  PiConfigModelView,
  PricingSourceEntry,
  PromptDeliveryResult,
  PromptOrigin,
  ProviderQuotaInfo,
  QueuedMessage,
  ResolvedMode,
  SessionMeta,
  SessionUsageCost,
  ShadowRefusal,
  SlashCommandInfo,
  SteerCancelResult,
  SubagentApplyStatus,
  TurnUsageCost,
  TurnUsageCostRequest,
  UnifiedMessage,
  SubagentTranscriptEntry,
  WebDebugCard,
  ManagedSkillEntry,
  McpServerEntry,
  McpTestResult,
  NotificationCenterItem,
  SkillProjectionMethod,
  SkillTargetId,
  UsageStatsQuery,
  UsageStatsResult,
  WindowAppearance,
  ScriptExplanation,
  WorkspaceInfo,
  WorkflowAgentTranscript,
  SwarmSnapshot,
  SwarmBoardView,
  TowerSnapshot,
TowerBranchList,
  TowerInboxView,
} from './types';
import type { DevicePerformanceMetrics } from './deviceMetrics';
import type { XAgentParentSignal, XAgentTaskPublicView } from './xagent';
import type { PricingRefreshStatus } from './pricingRefresh';
import type { RemoteFsListing } from './remote';
import type { WorktreeIsolateIneligibleReason, WorktreeIsolatePrecheck } from './worktreeIsolate';
export type { WorktreeIsolateIneligibleReason, WorktreeIsolatePrecheck };
import type {
  HistoryTurnOutlineItem,
  MessageBodyPayload,
  MessageBodyResult,
  MessageHistoryIndex,
  MessagePageDirection,
  MessagePageErrorCode,
  MessagePageRequest,
  MessagePageResult,
  PendingPlanAnchor,
  RaceAnchorItem,
} from './messagePage';
export type {
  HistoryTurnOutlineItem,
  MessageBodyPayload,
  MessageBodyResult,
  MessageHistoryIndex,
  MessagePageDirection,
  MessagePageErrorCode,
  MessagePageRequest,
  MessagePageResult,
  PendingPlanAnchor,
  RaceAnchorItem,
};
import type {
  GitCommitRequest,
  GitCommitResult,
  GitPushRequest,
  GitPushResult,
  GitShipErrorCode,
  SessionGitCommitPlan,
  SessionGitStatus,
} from './gitShip';
export type {
  GitCommitRequest,
  GitCommitResult,
  GitPushRequest,
  GitPushResult,
  GitShipErrorCode,
  SessionGitCommitPlan,
  SessionGitStatus,
};
import type { BackgroundTaskSnapshot } from './backgroundTask';
import type {
  RaceAdoptStrategy,
  RaceCreateRequest,
  RaceEventEnvelope,
  RaceFinalizeOptions,
  RaceReopenOptions,
  RaceRole,
  RaceRoleConfig,
  RaceSendSteeringOptions,
  RaceSetPreJudgeModeOptions,
  RaceSteerableRole,
  RaceSteeringDelivery,
  RaceUpdateRoleOptions,
  RaceUpdateRoleResult,
} from './race';
import type { RaceViewModel } from './raceViewModel';
import type { RemotePushDeviceView, RemoteQueueConsumedItem, RemoteQueuedItem, RemoteScreencastInputView, RemoteStatusView, SettingsWritePatch } from './remote';
export type { RemoteStatusView, RemotePushDeviceView, RemoteScreencastInputView };
import type { PopupLayoutInsets, WebAnnotation, WebAnnotationEvent, WebBookmark, WebBookmarkCreateInput, WebBookmarkFolderCreateInput, WebBookmarkFolderUpdateInput, WebBookmarkHtmlExportResult, WebBookmarkHtmlImportResult, WebBookmarkMoveInput, WebBookmarkMutationResult, WebBookmarkSnapshot, WebBookmarkUpdateInput, WebChromeHistoryEntry, WebChromeImportRequest, WebChromeImportResult, WebChromeProfile, WebDebugEvent, WebDebugSnapshot, WebDownloadCmd, WebDownloadEvent, WebDownloadItem, WebErrorReport, WebExternalCapture, WebExternalWindow, WebPasswordSaveAsk, WebPasswordSaveDecision, WebPasswordSaveResult, WebPasswordSnapshot, WebPermissionAsk, WebPermissionDecision, WebPopupActionRequest, WebPopupActionResponse, WebPopupBookmarkAction, WebPopupBookmarkMenuRequest, WebPopupZoomState, WebRecaptureRequest, WebRecaptureResult, WebRecordingEvent, WebRecordingAttachResult, WebRecordingSnapshot, WebRemoteSendGateRequest, WebShortcutEvent, WebSessionInfo, WebTabOpenResult, WebUrlPoolEntry, WebViewState, WebViewportPreset, WebNotifyEvent, WebWriteAck } from './webBrowser';
export const IPC = {
  // renderer → main (invoke/handle)
  sessionCreate: 'session:create',
  sessionList: 'session:list',
  sessionPrompt: 'session:prompt',
  sessionCancel: 'session:cancel',
  /** 单独取消运行中的后台子代理（不打断主回合；引擎侧按 subagentId 硬杀）。 */
  sessionCancelSubagents: 'session:cancel-subagents',
  sessionRetryCancel: 'session:retry-cancel',
  sessionRetryNow: 'session:retry-now',
  sessionWarmUp: 'session:warm-up',
  sessionSetModel: 'session:set-model',
  /** KAP 会话锁接管（仅确认另一 Kimi Code 进程已退出时）。 */
  sessionTakeover: 'session:takeover',
  /** KAP 会话配置/插件/技能重载（忙碌时引擎回 40901）。 */
  sessionReload: 'session:reload',
  /** 渲染层直发系统公告（自动切号等）：主进程落盘 + 回声 + 手机 invalidate。 */
  sessionAppendNote: 'session:append-note',
  /** 主进程就地改写落库的赛马结果卡（人工放行后的交付态翻案）。 */
  sessionRaceResultPatch: 'session:race-result-patch',
  sessionMarkPlanImplemented: 'session:mark-plan-implemented',
  sessionWorkflowTranscript: 'session:workflow-transcript',
  /** 会话后台任务台账快照（切会话/重连补拉；事件只在变化时下发）。 */
  sessionBackgroundTasks: 'session:background-tasks',
    sessionSetSubagentModel: 'session:set-subagent-model',

  sessionSetEffort: 'session:set-effort',
  sessionSetMode: 'session:set-mode',
  sessionSetPlanMode: 'session:set-plan-mode',
  /** 手动将单条 Antigravity 对话切换到指定账号槽位（不影响全局默认账号）。 */
  sessionSwitchAntigravityAccount: 'session:switch-antigravity-account',
  /** 会话级切换 Codex `[model_providers.*]`（原子提交目标 Provider + 模型 + 可选重建线程带上下文）。 */
  sessionSwitchProvider: 'session:switch-provider',
  sessionAnswerPermission: 'session:answer-permission',
  sessionClose: 'session:close',
  sessionRename: 'session:rename',
  sessionDelete: 'session:delete',
  sessionMessagesGet: 'session:messages-get',
  /** 热冷统一消息分页读取（严格 ≤512 KiB，不豁免 bulk-transfer）。 */
  sessionMessagesPage: 'session:messages-page',
  /** 会话全史轻量索引（回合目录 / 待办计划 / 切换前错误 / 赛马锚点，冷态零常驻污染）。 */
  sessionHistoryIndex: 'session:history-index',
  /** 实况卡片专用轻量尾段读取：只拉最近 N 轮消息（绝不拉全量或污染主进程常驻缓存）。 */
  sessionMessagesTail: 'session:messages-tail',
  /** 按需读取单张子代理卡的完整转录（侧车外置或桌面 IPC 延迟下发时回取全文）。 */
  sessionMessageTranscript: 'session:message-transcript',
  /** 按需读取单张工具卡的外置 diff / text / patch / input / taskPrompt 侧车正文（零截断）。 */
  sessionMessageToolBlobs: 'session:message-tool-blobs',
  /** 按需读取单条消息的完整外置正文（工具卡/用户选区/超大文本统一无损回读通道）。 */
  sessionMessageBodyGet: 'session:message-body-get',
  /** 同步桌面当前浏览焦点会话（仅用于主进程消息常驻预算保护，与已读状态解耦）。 */
  sessionSetActive: 'session:set-active',
  sessionSearch: 'session:search',
  sessionExport: 'session:export',
  sessionExportLogs: 'session:export-logs',
  sessionFork: 'session:fork',
  sessionPromoteSidechat: 'session:promote-sidechat',
  sessionForkEngine: 'session:fork-engine',
  sessionEngineSwitchPlan: 'session:engine-switch-plan',
  sessionCompact: 'session:compact',
  /** 原生「继续生成」（空 prompt 续跑失败回合；不支持/不可续时返回 false，调用方回落文本）。 */
  sessionContinue: 'session:continue',
  sessionShadowRefusal: 'session:shadow-refusal',
  sessionChangesList: 'session:changes-list',
  sessionChangesDiff: 'session:changes-diff',
  sessionChangesRevert: 'session:changes-revert',
  sessionChangesAccept: 'session:changes-accept',
  sessionChangesRevertSafety: 'session:changes-revert-safety',
  sessionChangesUndoRevert: 'session:changes-undo-revert',
  sessionUndoPreview: 'session:undo-preview',
  sessionTurnChanges: 'session:turn-changes',
  sessionTurnChangesSummary: 'session:turn-changes-summary',
  sessionTurnFileDiff: 'session:turn-file-diff',
  sessionMessageExists: 'session:message-exists',
  sessionUndo: 'session:undo',
  sessionSteer: 'session:steer',
  sessionCancelSteer: 'session:cancel-steer',
  sessionGoalSet: 'session:goal-set',
  sessionGoalControl: 'session:goal-control',
  sessionSetSwarm: 'session:set-swarm',
  sessionSwarmSnapshot: 'session:swarm-snapshot',
  sessionSwarmBoard: 'session:swarm-board',
  sessionSetTower: 'session:set-tower',
  sessionTowerSnapshot: 'session:tower-snapshot',
  sessionTowerBranches: 'session:tower-branches',
  sessionTowerInbox: 'session:tower-inbox',
  sessionMarkRead: 'session:mark-read',
  sessionMarkReadBatch: 'session:mark-read-batch',
  sessionSetArchived: 'session:set-archived',
  sessionSetPinned: 'session:set-pinned',
  sessionSetLocked: 'session:set-locked',
  workspaceCreate: 'workspace:create',
  workspaceRename: 'workspace:rename',
  workspaceRemove: 'workspace:remove',
  sessionWorkspaceUpdate: 'session:workspace-update',
  /** worktree 开关可用性预查：逐目录 git 判定（渲染层创建入口开菜单时调用）。 */
  worktreeInspect: 'worktree:inspect',
  /** worktree 会话删除预检：脏文件/分支新增提交（渲染层据此弹确认框）。 */
  worktreeDeletePrecheck: 'worktree:delete-precheck',
  /** worktree 会话当前实时分支（chip 显示；读失败回落 meta 记录值）。 */
  worktreeCurrentBranch: 'worktree:current-branch',
  /** 合流预检（只读）：脏/提交/基分支/冲突预演，渲染层合流面板数据源。 */
  worktreeMergePrecheck: 'worktree:merge-precheck',
  /** 合流第一步：worktree 内 merge 基分支（冲突态在此产生，源仓工作树零接触）。 */
  worktreeMergeApply: 'worktree:merge-apply',
  /** 冲突态中止：git merge --abort（回滚到合并前）。 */
  worktreeMergeAbort: 'worktree:merge-abort',
  /** 合流收尾：ff 基分支 → 可选清理检出/分支 → 可选会话回源目录。 */
  worktreeMergeFinalize: 'worktree:merge-finalize',
  /** 合流 AI 派发（主进程按模板组装 commit / conflict prompt 并投递）。 */
  worktreeMergeDispatch: 'worktree:merge-dispatch',
  /** 轻量待合流汇总（只读）：全量 worktree 会话 ahead/merging，筛选用。 */
  worktreePendingSummary: 'worktree:pending-summary',
  /** 程序化快速提交：面板「立即提交」按钮（不经引擎的固定 git 路径）。 */
  worktreeQuickCommit: 'worktree:quick-commit',
  gitSessionStatus: 'git:session-status',
  gitCommitPlan: 'git:commit-plan',
  gitCommit: 'git:commit',
  gitPush: 'git:push',
  /** 中途迁移（WT-43）：普通会话 → 隔离会话（可携带未提交改动）。 */
  worktreeMigrate: 'worktree:migrate',
  /** 普通空闲会话派生隔离 worktree（预检 / 派生 / Plan 一键实施）。 */
  worktreeIsolatePrecheck: 'worktree:isolate-precheck',
  worktreeBranchToWorktree: 'worktree:branch-to-worktree',
  worktreeImplementPlanInWorktree: 'worktree:implement-plan-in-worktree',
  /** 隔离工作区管理界面（设置 → 工具 → Worktree 隔离）：全量检出 + 遗留任务分支总览。 */
  worktreeManageList: 'worktree:manage-list',
  /** 管理界面删除检出：忙会话引用拒绝；脏/有未合流提交须 force 重试。 */
  worktreeManageRemoveCheckout: 'worktree:manage-remove-checkout',
  /** 管理界面删除遗留任务分支：挂在检出上拒绝；有未合入提交须 force 重试。 */
  worktreeManageDeleteBranch: 'worktree:manage-delete-branch',
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  browserAutomationConfirmAll: 'browser:automation-confirm-all',
  dataDirGet: 'data-dir:get',
  dataDirStatus: 'data-dir:status',
  dataDirSet: 'data-dir:set',
  dataDirInspect: 'data-dir:inspect',
  dataDirMigrate: 'data-dir:migrate',
  /** 迁移前置检查：有无运行中会话/赛马/定时任务（迁移要求全空闲）。 */
  dataDirMigrateCheck: 'data-dir:migrate-check',
  /** 迁移进度推送（主 → 渲染，复制期间节流 ~120ms）。 */
  dataDirMigrateProgress: 'data-dir:migrate-progress',
  /** 调度删除迁移后的原数据目录：写待删标记，重启后从新目录启动时
   *  才真正进回收站（彼时旧目录无 Chromium 句柄）。 */
  dataDirRemoveOld: 'data-dir:remove-old',
  /** 迁移完成后的整 app 重启（relaunch + exit）。 */
  appRelaunch: 'app:relaunch',
  /** 应用版本与运行时环境元信息（设置「关于」页展示）。 */
  appInfoGet: 'app:info-get',
  /** 应用自身新版本：状态拉取 / 手动检查 / 用户决策 / 外链打开；`appUpdateState` 为状态变更推送（主 → 渲染）。 */
  appUpdateGet: 'app-update:get',
  appUpdateCheck: 'app-update:check',
  appUpdateSnooze: 'app-update:snooze',
  appUpdateHideCard: 'app-update:hide-card',
  appUpdateSkip: 'app-update:skip',
  appUpdateSetAutoCheck: 'app-update:set-auto-check',
  appUpdateOpenDownload: 'app-update:open-download',
  appUpdateOpenRelease: 'app-update:open-release',
  appUpdateState: 'app-update:state',
  /** 克制 GitHub Star 引导（纯本地判定，零网络）：状态拉取 / 打开仓库 / 冷却 / 永久静默 / 收起；`starPromptState` 为状态推送。 */
  starPromptGet: 'star-prompt:get',
  starPromptClaimReveal: 'star-prompt:claim-reveal',
  starPromptConfirmReveal: 'star-prompt:confirm-reveal',
  starPromptOpen: 'star-prompt:open',
  starPromptSnooze: 'star-prompt:snooze',
  starPromptDismiss: 'star-prompt:dismiss',
  starPromptHideCard: 'star-prompt:hide-card',
  starPromptState: 'star-prompt:state',
  /** 托盘/外部入口「新建会话」主动推送（主 → 渲染）。 */
  appNewChat: 'app:new-chat',
  /** 开机自启状态（打包版 Windows/macOS/Linux 才支持）。 */
  appLoginItemGet: 'app:login-item-get',
  appLoginItemSet: 'app:login-item-set',
  /** Windows 资源管理器右键菜单状态（Windows 平台生效）。 */
  appContextMenuGet: 'app:context-menu-get',
  appContextMenuSet: 'app:context-menu-set',
  /** 外部（如系统右键菜单/命令行）打开文件夹路径通知（主 → 渲染）。 */
  appOpenExternalFolder: 'app:open-external-folder',
  appOpenExternalFolderAck: 'app:open-external-folder-ack',
  darwinLoginEnvReady: 'app:darwin-login-env-ready',
  appSelectAll: 'app:select-all',
  appSelectAllFallback: 'app:select-all-fallback',
  /** 全局界面缩放（Ctrl/Cmd +/-/0）。 */
  appZoomGet: 'app:zoom-get',
  appZoomSet: 'app:zoom-set',
  /** 自绘窗口控制（Linux 红绿灯三键；win32/darwin 由原生 WCO 承担，契约 144）。 */
  windowMinimize: 'window:minimize',
  windowToggleMaximize: 'window:toggle-maximize',
  windowClose: 'window:close',
  /** 自绘三键所需的窗口 chrome 状态（初值查询 + 变更推送）。 */
  windowChromeState: 'window:chrome-state',
  windowChromeStateChanged: 'window:chrome-state-changed',
  storageUsageGet: 'storage:usage-get',
  storageShadowClean: 'storage:shadow-clean',
  storageShadowGc: 'storage:shadow-gc',
  storageShadowPruneArchived: 'storage:shadow-prune-archived',
  storageShadowRepos: 'storage:shadow-repos',
  storageShadowDestroyRepo: 'storage:shadow-destroy-repo',
  titleGenerate: 'title:generate',
  scriptExplain: 'script:explain',
  usageStats: 'usage:stats',
  sessionUsageCost: 'usage:session-cost',
  turnUsageCosts: 'usage:turn-costs',
  providerQuota: 'usage:provider-quota',
  pricingTable: 'pricing:table',
  /** 在线费率表现状（更新时刻 / 在线条目数 / 在飞态 / 上次失败）与手动刷新。 */
  pricingStatus: 'pricing:status',
  pricingRefresh: 'pricing:refresh',
  /** 非工作日日历（法定节假日 + 调休补班）状态查询与手动刷新。 */
  holidayCalendarStatus: 'pricing:holiday-status',
  holidayCalendarRefresh: 'pricing:holiday-refresh',
  engineConfigsGet: 'engine-configs:get',
  engineBootstrapDisplayGet: 'engine-configs:bootstrap-display-get',
  /** Claude ProposeSkills 能力探针（设置页开关用；只读、带缓存）。 */
  claudeSkillProposalsProbe: 'engine-configs:claude-skill-proposals-probe',
  /** 引擎 CLI 版本检测（current + registry latest + 锚定路径 + 可升级判定）。 */
  engineCliVersionsGet: 'engine-cli:versions-get',
  /** 引擎 CLI 一键升级（忙闸 + 停引擎 + npm 锚定安装 + 版本校验）。 */
  engineCliUpdate: 'engine-cli:update',
  /** 引擎 CLI 一键回退（忙闸 + 停引擎 + npm 精确装回旧版或本地备份恢复 + 版本校验）。 */
  engineCliRollback: 'engine-cli:rollback',
  /** 取消排队中的升级，或中止正在进行的升级（校验/安装阶段不可取消）。 */
  engineCliUpdateCancel: 'engine-cli:update-cancel',
  /** 排队升级的终态推送（主 → 渲染）：排队期用户可能已离开设置页。 */
  engineCliUpdateDone: 'engine-cli:update-done',
  /** 升级实时进度（主 → 渲染）：阶段 / 字节 / 速度 / ETA（节流推送）。 */
  engineCliUpdateProgress: 'engine-cli:update-progress',
  opencodeCatalogGet: 'opencode:catalog-get',
  opencodeCatalogUpdated: 'opencode:catalog-updated',
  opencodeIntegrationsGet: 'opencode:integrations-get',
  opencodeIntegrationsUpdated: 'opencode:integrations-updated',
  ompCatalogGet: 'omp:catalog-get',
  dshCatalogGet: 'dsh:catalog-get',
  dshCatalogUpdated: 'dsh:catalog-updated',
  kimiCatalogGet: 'kimi:catalog-get',
  /** Pi 模型目录：无活会话时主进程起一次性 RPC 探针（懒调用，不在启动预热）。 */
  piCatalogGet: 'pi:catalog-get',
  /** 按指定 Codex Provider ID 发现可用模型目录（只读发现态，不改动会话状态）。 */
  codexProviderCatalog: 'codex:provider-catalog',
  /** 读取主进程当前配置版本下已缓存的 Codex Provider 目录（只读，不触发探测）。 */
  codexProviderCatalogsGet: 'codex:provider-catalogs-get',
  antigravityCatalogGet: 'antigravity:catalog-get',
  antigravityAccountsGet: 'antigravity:accounts-get',
  antigravityAccountRefresh: 'antigravity:account-refresh',
  antigravityAccountsUpdated: 'antigravity:accounts-updated',
  antigravityAccountAdd: 'antigravity:account-add',
  antigravityAccountRemove: 'antigravity:account-remove',
  antigravityAccountSelect: 'antigravity:account-select',
  antigravityAccountSkipAutoSwitch: 'antigravity:account-skip-auto-switch',
  antigravityAccountLogin: 'antigravity:account-login',
  antigravityAccountAuthSubmit: 'antigravity:account-auth-submit',
  antigravityAccountLoginCancel: 'antigravity:account-login-cancel',
  antigravityAccountLogout: 'antigravity:account-logout',
  antigravityWarmupStatus: 'antigravity:warmup-status',
  antigravityWarmupRun: 'antigravity:warmup-run',
  antigravityWarmupUpdated: 'antigravity:warmup-updated',
  ompQuota: 'omp:quota',
  themeSync: 'window:theme-sync',
  /** 查询主进程当前 nativeTheme 深浅色态（冷启/崩溃重载/切回 system 模式对账用）。 */
  systemThemeGet: 'window:system-theme-get',
  /** 操作系统深浅色外观切换推送（主进程 nativeTheme 'updated' → 渲染层 systemDark 同步）。 */
  systemThemeChanged: 'window:system-theme-changed',
  badgeSet: 'window:badge-set',
  cronList: 'cron:list',
  cronSave: 'cron:save',
  cronDelete: 'cron:delete',
  cronRunNow: 'cron:run-now',
  /** 多目标批量任务的运行台账查询（可带 taskId 过滤，firedAt 倒序）。 */
  cronRunsList: 'cron:runs-list',
  /** 温和取消一个进行中的 run（不杀在途回合，只停未派发项）。 */
  cronCancelRun: 'cron:cancel-run',
  /** 「定时任务去向」rail 表态（跟随迁移 / 复制 / 保持原样），主进程原子批处理。 */
  cronRailAct: 'cron:rail-act',
  /** 定时任务列表变更推送（任务触发消耗/自动停用删除、远程编辑等主进程侧变更）→ 携带全量列表。 */
  cronChanged: 'cron:changed',
  /** 多目标运行台账变更推送 → 携带全量 runs（封顶 50 条），渲染层整体替换。 */
  cronRunsChanged: 'cron:runs-changed',
  /** 设置变更推送（非渲染层来源：手机端 RPC 改公开设置、主进程直写）→ 携带全量 AppSettings。
   *  桌面渲染层据此跟手，避免拿旧快照把手机端刚改的 engineDefaults 整表写回。 */
  settingsChanged: 'settings:changed',
  /** 子代理配置生效进度推送（codex/omp 挂起引擎后才生效 → 渲染层显示一行状态）。 */
  subagentApplyStatus: 'subagent:apply-status',
  enginesStatus: 'engines:status',
  compatAuditGet: 'compat:audit-get',
  dialogPickFolder: 'dialog:pick-folder',
  fsBrowse: 'fs:browse',
  fsTree: 'fs:tree',
  fsRead: 'fs:read',
  fsSearch: 'fs:search',
  /** 工作区文本替换（只替换调用方点名文件；逐文件回执，不整库回滚）。 */
  fsReplace: 'fs:replace',
  fsWrite: 'fs:write',
  fsGitStatus: 'fs:git-status',
  gitBaseContent: 'fs:git-base-content',
  fsImport: 'fs:import',
  fsIsDir: 'fs:is-dir',
  fsResolve: 'fs:resolve',
  fsRename: 'fs:rename',
  fsMove: 'fs:move',
  fsCopy: 'fs:copy',
  fsDelete: 'fs:delete',
  fsCreate: 'fs:create',
  /** 文件是否仍存在于磁盘（预览/编辑态失效探针）。与 fsIsDir 语义不同：
   *  本通道对「是文件」「是目录」都回 true，只对「确定不存在」回 false。 */
  fsExists: 'fs:exists',
  /** 声明本窗口当前需要监视的文件集（覆盖式；空数组 = 全部摘除）。 */
  fsWatch: 'fs:watch',
  /** 被监视文件的外部变更推送（目录级 watcher + 去抖 + stat 指纹确认）。 */
  fsFileChanged: 'fs:file-changed',
  openIn: 'sys:open-in',
  openersDetect: 'sys:openers-detect',
  attachmentSaveTemp: 'attachment:save-temp',
  attachmentDataUrl: 'attachment:data-url',
  slashList: 'slash:list',
  // 统一扩展管理（skill / MCP 注册表；settings.mcpManager/skillManager 开关）
  extensionRegistryDropped: 'extension:registry-dropped',
  mcpImportEngine: 'extension:mcp-import-engine',
  mcpTest: 'extension:mcp-test',
  skillState: 'extension:skill-state',
  skillDiscovered: 'extension:skill-discovered',
  skillInstall: 'extension:skill-install',
  skillUpdateMeta: 'extension:skill-update-meta',
  skillSetTarget: 'extension:skill-set-target',
  skillResolveConflict: 'extension:skill-resolve-conflict',
  skillDelete: 'extension:skill-delete',
  skillAdopt: 'extension:skill-adopt',
  skillReproject: 'extension:skill-reproject',
  skillCleanupAll: 'extension:skill-cleanup-all',
  /** 技能提案（Claude `ProposeSkills`）审核卡保存：主进程回读权威消息后落盘。 */
  skillProposalSave: 'extension:skill-proposal-save',
  /** 技能提案当前保存状态（只读）：主进程回读消息并按目标文件 hash 判定。 */
  skillProposalStatus: 'extension:skill-proposal-status',
  // 面板内嵌终端
  terminalCreate: 'terminal:create',
  terminalInput: 'terminal:input',
  terminalResize: 'terminal:resize',
  terminalDispose: 'terminal:dispose',
  // 大模型赛马
  raceCreate: 'race:create',
  raceList: 'race:list',
  raceGet: 'race:get',
  raceArtifact: 'race:artifact',
  raceHandoffToHost: 'race:handoff-to-host',
  raceAdopt: 'race:adopt',
  raceRevokeAdopt: 'race:revoke-adopt',
  raceRerunJudge: 'race:rerun-judge',
  raceRevise: 'race:revise',
  raceFinalize: 'race:finalize',
  raceResume: 'race:resume',
  raceOverrideAudit: 'race:override-audit',
  raceReopen: 'race:reopen',
  raceSetPreJudgeMode: 'race:set-pre-judge-mode',
  raceUpdateRole: 'race:update-role',
  raceStopRole: 'race:stop-role',
  raceRetryRacer: 'race:retry-racer',
  raceSetAuditorRoster: 'race:set-auditor-roster',
  raceRetryAuditor: 'race:retry-auditor',
  raceEliminateAuditor: 'race:eliminate-auditor',
  raceEliminate: 'race:eliminate',
  raceRestartPlanning: 'race:restart-planning',
  raceCancel: 'race:cancel',
  raceAcceptPreJudge: 'race:accept-pre-judge',
  raceDismissPreJudge: 'race:dismiss-pre-judge',
  raceSendSteering: 'race:send-steering',
  raceCancelSteering: 'race:cancel-steering',
  raceDismissSteering: 'race:dismiss-steering',
  raceDistillStart: 'race:distill-start',
  raceDistillCancel: 'race:distill-cancel',
  raceDistillGet: 'race:distill-get',
  raceBattleReportSave: 'race:battle-report-save',
  // 受管浏览器（browser use 工具服务层；settings.browserUse 开关控制）
  browserGetState: 'browser:get-state',
  browserEnsure: 'browser:ensure',
  browserStop: 'browser:stop',
  browserRevealSessionPage: 'browser:reveal-session-page',
  // 内置浏览器（WebContentsView dock + 页面批注；与受管浏览器独立域）
  webOpen: 'web:open',
  webClose: 'web:close',
  webNavigate: 'web:navigate',
  webTabNew: 'web:tab-new',
  webTabClose: 'web:tab-close',
  webTabActivate: 'web:tab-activate',
  webTabFreeze: 'web:tab-freeze',
  webGoBack: 'web:go-back',
  webGoForward: 'web:go-forward',
  webReload: 'web:reload',
  webSetBounds: 'web:set-bounds',
  webFreezeFrame: 'web:freeze-frame',
  webGetState: 'web:get-state',
  webSetViewport: 'web:set-viewport',
  webOpenDevtools: 'web:open-devtools',
  webSetDevtoolsMode: 'web:set-devtools-mode',
  webDevtoolsModeMenu: 'web:devtools-mode-menu',
  webAnnotate: 'web:annotate',
  webAnnotationsSnapshot: 'web:annotations-snapshot',
  webAnnotationUpdate: 'web:annotation-update',
  webAnnotationRemove: 'web:annotation-remove',
  webAnnotationClear: 'web:annotation-clear',
  webAnnotateListToggle: 'web:annotate-list-toggle',
  webRecord: 'web:record',
  webRecordSnapshot: 'web:record-snapshot',
  webRecordClear: 'web:record-clear',
  webRecordRemoveStep: 'web:record-remove-step',
  webRecordMoveStep: 'web:record-move-step',
  webRecordAttach: 'web:record-attach',
  webRecordReview: 'web:record-review',
  webAnnotateProbe: 'web:annotate-probe',
  webRecapture: 'web:recapture',
  webErrorReport: 'web:error-report',
  webPopToggle: 'web:pop-toggle',
  webPopupPin: 'web:popup-pin',
  webPopupFocus: 'web:popup-focus',
  webTrustCert: 'web:trust-cert',
  webClearData: 'web:clear-data',
  webClearAllData: 'web:clear-all-data',
  webSyncSessions: 'web:sync-sessions',
  webUrlSeen: 'web:url-seen',
  webUrlPool: 'web:url-pool',
  webUrlRemove: 'web:url-remove',
  webUrlProbe: 'web:url-probe',
  webThemeSync: 'web:theme-sync',
  // Chrome 数据导入（历史 → 地址栏建议；书签 → 内置浏览器书签条）
  webChromeProfiles: 'web:chrome-profiles',
  webChromeImport: 'web:chrome-import',
  webChromeHistory: 'web:chrome-history',
  webChromeHistoryRemove: 'web:chrome-history-remove',
  webBookmarkList: 'web:bookmark-list',
  webBookmarkAdd: 'web:bookmark-add',
  webBookmarkRemove: 'web:bookmark-remove',
  webBookmarkSnapshot: 'web:bookmark-snapshot',
  webBookmarkCreate: 'web:bookmark-create',
  webBookmarkUpdate: 'web:bookmark-update',
  webBookmarkDelete: 'web:bookmark-delete',
  webBookmarkFolderCreate: 'web:bookmark-folder-create',
  webBookmarkFolderUpdate: 'web:bookmark-folder-update',
  webBookmarkFolderDelete: 'web:bookmark-folder-delete',
  webBookmarkMove: 'web:bookmark-move',
  webBookmarkSetBarVisible: 'web:bookmark-set-bar-visible',
  webBookmarkOpenAll: 'web:bookmark-open-all',
  webBookmarkExportHtml: 'web:bookmark-export-html',
  webBookmarkImportHtml: 'web:bookmark-import-html',
  webPopupOverlay: 'web:popup-overlay',
  webPopupLayoutInsets: 'web:popup-layout-insets',
  webPopupAction: 'web:popup-action',
  webPopupActionCancel: 'web:popup-action-cancel',
  webMainAction: 'web:main-action',
  webMainBridgeReady: 'web:main-bridge-ready',
  webMainActionAck: 'web:main-action-ack',
  webMainActionCancel: 'web:main-action-cancel',
  webMainActionResult: 'web:main-action-result',
  webSendGateRelay: 'web:send-gate-relay',
  webSendGatePopupAsk: 'web:send-gate-popup-ask',
  webSendGatePopupAnswer: 'web:send-gate-popup-answer',
  webPopupBookmarkMenu: 'web:popup-bookmark-menu',
  // 下载（明细 SSOT 在主进程：快照拉取 + 增量事件；单条动作统一走 webDownloadCmd）
  webDownloadSnapshot: 'web:download-snapshot',
  webDownloadCmd: 'web:download-cmd',
  webDownloadClear: 'web:download-clear',
  webDownloadMarkRead: 'web:download-mark-read',
  /** 弹出窗 chrome 工具条：请求主窗渲染层开下载抽屉（经 webShortcut 转发）。 */
  webDownloadDrawerToggle: 'web:download-drawer-toggle',
  /** 打开浏览器下载目录（Downloads/CyberSlots；路径不出主进程）。 */
  webDownloadOpenFolder: 'web:download-open-folder',
  // 调试抽屉（console/network 捕获、localStorage、DOM 拾取）
  webDebugSnapshot: 'web:debug-snapshot',
  webDebugWatch: 'web:debug-watch',
  webDebugClear: 'web:debug-clear',
  webFindInPage: 'web:find-in-page',
  webStopFind: 'web:stop-find',
  /** 弹出窗 chrome 工具条：请求主窗渲染层开/关调试抽屉（经 webShortcut 转发）。 */
  webDebugDrawerToggle: 'web:debug-drawer-toggle',
  /** 弹出窗 chrome 工具条：请求主窗渲染层执行「一键反馈报错」。 */
  webErrorReportSend: 'web:error-report-send',
  /** 弹出窗 chrome 工具条：点击会话微胶囊，将主窗唤回前台并定位到该会话。 */
  webFocusSession: 'web:focus-session',
  webLocalStorage: 'web:local-storage',
  // 外部窗口批注（来源 2 无 CDP 降级形态，V1.5）：枚举系统窗口 + 整窗原分辨率截图
  webExternalList: 'web:external-list',
  webExternalCapture: 'web:external-capture',
  // 密码管理器（V2）：capture/fill 是 web view preload 专用通道（不经渲染层 API 暴露 fill）；
  // save-ask 主 → 渲染推送确认，save-answer 渲染层答复；list/delete/clear/blacklist-remove 设置页管理。
  webPasswordCapture: 'web:password-capture',
  webPasswordFill: 'web:password-fill',
  webPasswordSaveAsk: 'web:password-save-ask',
  webPasswordSaveAnswer: 'web:password-save-answer',
  webPermissionAsk: 'web:permission-ask',
  webPermissionAnswer: 'web:permission-answer',
  webPasswordList: 'web:password-list',
  webPasswordDelete: 'web:password-delete',
  webPasswordClear: 'web:password-clear',
  webPasswordBlacklistRemove: 'web:password-blacklist-remove',
  webEvent: 'web:event',
  webTheme: 'web:theme',
  webZoom: 'web:zoom',
  webChromeLocale: 'web:chrome-locale',
  webAnnotation: 'web:annotation',
  webAnnotationsSync: 'web:annotations-sync',
  webRecordingEvent: 'web:recording-event',
  webDownloadEvent: 'web:download-event',
  webShortcut: 'web:shortcut',
  webBookmarksChanged: 'web:bookmarks-changed',
  webPopupBookmarkAction: 'web:popup-bookmark-action',
  webDebugEvent: 'web:debug-event',
  /** 网页通知（页面 Notification/setAppBadge 经主世界注入层回传；独立通道，
   *  **不进通知中心**）。 */
  webNotify: 'web:notify',
  // 受管桌面（computer use 工具服务层；settings.computerUse 开关控制）
  computerGetState: 'computer:get-state',
  computerEnsure: 'computer:ensure',
  computerStop: 'computer:stop',
  // main → renderer (send/on)
  engineEvent: 'engine:event',
  sessionActivate: 'session:activate',
  sessionMetasChanged: 'session:metas-changed',
  sessionMessagesTruncated: 'session:messages-truncated',
  sessionChangesInvalidated: 'session:changes-invalidated',
  sessionPlanImplemented: 'session:plan-implemented',
  /** 主进程已就地改写赛马结果卡（携带改写后的整条消息与被去重删除的 id 列表）。 */
  sessionRaceResultPatched: 'session:race-result-patched',
  terminalData: 'terminal:data',
  raceEvent: 'race:event',
  raceDistillEvent: 'race:distill-event',
  compatAudit: 'compat:audit',
  // 主进程 → 渲染层单向推送（渲染层不回调）
  notificationCenterPush: 'notification:center-push',
  browserEvent: 'browser:event',
  computerEvent: 'computer:event',
      /** 桌面萌宠窗点击（pet-preload.cjs send，无应答；主进程恢复主窗）。 */
      petClick: 'pet:click',
      /** 桌面萌宠窗拖动开始/结束（pet-preload.cjs send，无应答；主进程跟随光标并把位置落盘）。 */
      petDragStart: 'pet:drag-start',
      petDragEnd: 'pet:drag-end',
      /** 桌面萌宠鼠标悬停/离开（pet-preload.cjs send，主进程展示状态说明气泡）。 */
      petHover: 'pet:hover',
      /** 桌面萌宠气泡点击/关闭（bubble-preload.cjs send，主进程恢复主窗并定位会话）。 */
      petBubbleClick: 'pet:bubble-click',
      petBubbleDismiss: 'pet:bubble-dismiss',
      petBubbleToggleExpand: 'pet:bubble-toggle-expand',
      petBubblePickTask: 'pet:bubble-pick-task',
      /** 桌面萌宠状态与气泡下发。 */
      petMood: 'pet:mood',
      petBubbleShow: 'pet:bubble-show',
  // 日志：renderer → main 批量落盘（send，无应答）；打开日志目录。
  logWrite: 'log:write',
  logsDir: 'log:dir',
  logsOpenDir: 'log:open-dir',
  notificationList: 'notification:list',
  notificationMarkRead: 'notification:mark-read',
  notificationMarkAllRead: 'notification:mark-all-read',
  notificationClearRead: 'notification:clear-read',
  notificationMarkReadForSession: 'notification:mark-read-session',
  // --- 远程控制（手机 PWA 经 relay；docs/远程控制实施规格.md §4.9） ---
  remoteGetStatus: 'remote:get-status',
  /** → { relayUrl, enabled }；首次启用生成 hostId/secret */
  remoteConfigure: 'remote:configure',
  /** → string（仅本地设置页展示/复制给 VPS；日志与状态推送永不携带） */
  remoteGetHostSecret: 'remote:get-host-secret',
  /** → { pairingCode, expiresAt }；新码作废旧码 */
  remoteGeneratePairing: 'remote:generate-pairing',
  /** 导出内置局域网中继的手机端安装证书（保存对话框；取消返回 null）。 */
  remoteExportLanCert: 'remote:export-lan-cert',
  /** → (deviceId)；移除 + 在线则推 device.revoked 并 close */
  remoteRevokeDevice: 'remote:revoke-device',
  /**  RemotePushDeviceView[]；仅移除 Web Push 订阅，不影响设备配对 */
  remotePushList: 'remote:push-list',
  /**  (deviceId) RemotePushDeviceView[]；仅关闭该设备的系统通知 */
  remotePushRemove: 'remote:push-remove',
  /** 手机画面观测接管配置：读取/修改（口令设置/有效期/源档位/总开关）/吊销全部放行。
   *  → RemoteScreencastInputView；口令本体只进不出（设置后只回 pinSet 布尔）。 */
  remoteScreencastInputGet: 'remote:screencast-input-get',
  remoteScreencastInputConfigure: 'remote:screencast-input-configure',
  remoteScreencastInputRevoke: 'remote:screencast-input-revoke',
  /** main → renderer 状态推送（订阅先于 getStatus 拉取，防缝隙丢状态） */
  remoteStatusChanged: 'remote:status-changed',
  /** renderer → main 队列快照推送（fire-and-forget）：chatStore 防抖广播全量
   *  投影，主进程转发手机（session.queued 事件）并维护 session.getQueued 镜像。 */
  remoteQueueSync: 'remote:queue-sync',
  /** renderer → main 队列项派发消费通知（fire-and-forget）：dispatchNextQueued
   *  消费队列项时发出，主进程转发手机（session.queueConsumed）供桥接 pending
   *  气泡；手动删除/编辑出队不发，手机端据此精确区分。 */
  remoteQueueConsumed: 'remote:queue-consumed',
  outboxLoad: 'outbox:load',
  outboxSave: 'outbox:save',
  outboxSnapshot: 'outbox:snapshot',
  outboxDispatchNotice: 'outbox:dispatch-notice',
  outboxEnqueue: 'outbox:enqueue',
  outboxRemove: 'outbox:remove',
  outboxMove: 'outbox:move',
  outboxSteer: 'outbox:steer',
  outboxCancelSteer: 'outbox:cancel-steer',
  // HTML 代码块预览（cs-preview:// 自定义协议承载；响应头 CSP 由主进程决定）
  htmlPreviewPublish: 'html-preview:publish',
  htmlPreviewRelease: 'html-preview:release',
  htmlPreviewOpenExternal: 'html-preview:open-external',
  htmlPreviewSave: 'html-preview:save',
  trustCheck: 'trust:check',
  trustConfirm: 'trust:confirm',
  deviceGetMetrics: 'device:get-metrics',
  deviceMetrics: 'device:metrics',
  xagentTasks: 'xagent:tasks',
  xagentParentSignals: 'xagent:parent-signals',
  xagentCancel: 'xagent:cancel',
  xagentReturnDispatch: 'xagent:return-dispatch',
  xagentComposerPresence: 'xagent:composer-presence',
  xagentTasksChanged: 'xagent:tasks-changed',
  xagentAskReturnReady: 'xagent:ask-return-ready',
  sessionLinkListCandidates: 'session-link:list-candidates',
  sessionLinkOutline: 'session-link:outline',
  sessionLinkSourceOutline: 'session-link:source-outline',
  sessionLinkSubmit: 'session-link:submit',
  sessionLinkState: 'session-link:state',
  sessionLinkCancel: 'session-link:cancel',
  sessionLinkDismissAlerts: 'session-link:dismiss-alerts',
  sessionLinkChanged: 'session-link:changed',
  // --- 自定义提示词（全局快捷插入） ---
  promptsList: 'prompts:list',
  promptsSave: 'prompts:save',
  promptsDelete: 'prompts:delete',
  promptsTogglePin: 'prompts:toggle-pin',
  promptsReorderPinned: 'prompts:reorder-pinned',
  promptsDuplicate: 'prompts:duplicate',
  promptsRecordUse: 'prompts:record-use',
  promptsImport: 'prompts:import',
  promptsImportStarters: 'prompts:import-starters',
  promptsImportFile: 'prompts:import-file',
  promptsExportFile: 'prompts:export-file',
  promptsInfo: 'prompts:info',
  promptsRevealFile: 'prompts:reveal-file',
  promptsChanged: 'prompts:changed',
  // --- 语音输入（STT）桌面凭据签发 ---
  sttGetTencentSignedUrl: 'stt:get-tencent-signed-url',
  sttGetVertexToken: 'stt:get-vertex-token',
  // --- 自定义 ACP CLI 引擎配置管理（仅桌面本地可信 IPC） ---
  customAcpList: 'custom-acp:list',
  customAcpUpsert: 'custom-acp:upsert',
  customAcpDelete: 'custom-acp:delete',
  customAcpReorder: 'custom-acp:reorder',
  customAcpSetGroupAnchor: 'custom-acp:set-group-anchor',
  customAcpProbe: 'custom-acp:probe',
  customAcpDiscover: 'custom-acp:discover',
  customAcpPickExecutable: 'custom-acp:pick-executable',
  customAcpGetTrustSummary: 'custom-acp:get-trust-summary',
  customAcpUpdated: 'custom-acp:updated',
} as const;

export interface SessionCreateRequest {
  engine: EngineId;
  cwd: string; // '' → chat mode (scratch dir)
  modelId?: string;
  /** 新会话默认思考深度（`undefined` = 继承引擎设置默认；`null` = 调用方已解析为无思考档，不再二次回灌引擎默认）。 */
  effort?: string | null;
  permissionMode?: PermissionMode;
  /** 计划模式开关（与 permissionMode 正交，缺省 false）。 */
  planMode?: boolean;
  /** dsh agent preset（standard/minimal/…）。缺省 → settings.engineDefaults.dsh.agentPreset
   *  → 再缺省则由 dsh 侧默认兜底（请求不带该字段）。仅 dsh 消费。 */
  agentPreset?: string;
  title?: string;
  /** Bind the session to a named multi-folder workspace. */
  workspaceId?: string;
  /** 赛马角色会话：所属 RaceGroup id（侧栏隐藏标记）。 */
  raceId?: string;
  /** 派生后台会话类别（xagent 子代理会话，侧栏隐藏并透传审批至宿主）。 */
  derivedKind?: DerivedSessionKind;
  /** 赛马角色会话的宿主对话 id（总控台直发无宿主 = 省略）。
   *  角色会话是宿主对话的**家族成员**：宿主行靠家族时间戳冒泡被顶到
   *  「最近更新」前列（见 @shared/sessionFamily）—— 赛马在跑时宿主对话
   *  不会沉在列表底部。仅随 raceId 使用。 */
  parentSessionId?: string;
  /** 隔离 worktree 创建：new = 从源仓 HEAD 建任务分支。
   *  混合工作区部分隔离：git 目录建隔离检出，非 git 目录直通源路径。
   *  chat 模式（cwd=''）静默忽略。 */
  worktree?: { mode: 'new' };
  /** 独立自动化渠道（如无头定时任务）在新建 Antigravity 会话时按号池模型能力与负载均衡调度初始槽位（不受 antigravityAutoSwitch 约束）。 */
  scheduleAntigravitySlot?: boolean;
  /** 新建 Codex 会话时显式绑定的 `[model_providers.<id>]`（或内置 `'openai'`）；缺省跟随 `config.toml` 默认。 */
  codexProviderId?: string;
  /** 新建自定义 ACP 会话时显式绑定的本地 profile ID（`engine` 为 custom-acp 时必填）。 */
  customAcpEngineId?: string;
}



/** 新建/重命名工作区实体（目录集合创建后不可编辑）。 */
export interface WorkspaceCreateRequest {
  name?: string;
  /** 至少 2 个绝对路径；主进程会 realpath 规范化并拒绝嵌套根。 */
  folders: string[];
}



export interface WorkspaceCreateResult {
  workspace: WorkspaceInfo;
  settings: AppSettings;
  reused: boolean;
}



/** 会话级工作区唯一变更入口：members = 期望完整目录集合（slot 顺序）。 */
export interface SessionWorkspaceUpdateRequest {
  sessionId: string;
  /** 省略 = 只切换 active / 保持当前目录集合。 */
  members?: string[];
  /** 切 active cwd；省略 = 当前 cwd 仍在集合内则保留，否则取成员首项。 */
  activeCwd?: string;
  /** 同集合存在多个工作区实体时，用户选择后重试传入。 */
  workspaceId?: string;
}



export interface SessionWorkspaceUpdateResult {
  meta: SessionMeta;
  settings: AppSettings;
  /** 同集合命中多个工作区实体，调用方让用户选择后携带 workspaceId 重试。 */
  ambiguous?: WorkspaceInfo[];
  /** 新增/切换目录未过 trust 门；UI 弹 trust 确认后原参数重试。 */
  untrusted?: { engine: EngineId; cwd: string; profileId?: string };
}



/** worktree 开关可用性预查请求：cwd（项目）与 workspaceId（工作区）二选一。 */
export interface WorktreeInspectRequest {
  cwd?: string;
  workspaceId?: string;
}

/** 逐目录 git 判定结果（v2 混合模式）：available = 至少一个目录是 git 仓库
 * （部分隔离：git 目录建隔离检出，nonGitFolders 直通源路径、改动直写源目录，
 *  Tip/系统消息点名提示）；空目录集/chat = 不适用。 */
export interface WorktreeInspectResult {
  available: boolean;
  nonGitFolders: string[];
}

/** worktree 删除预检单条目：脏文件（porcelain 截断清单）与分支新增提交数。 */
export interface WorktreeDeletePrecheckEntry {
  sourceRepo: string;
  branch: string;
  path: string;
  dirtyFiles: string[];
  /** 相对 baseCommit 的新增提交数（>0 时删除保留分支）。 */
  commitsAhead: number;
  /** 分支内容已全并入基线（合流过）——删除时分支随检出一起清，不保留。 */
  merged?: boolean;
}

/** null = 非 worktree 会话（走普通删除流）。 */
export interface WorktreeDeletePrecheck {
  entries: WorktreeDeletePrecheckEntry[];
  /** 任一条目有脏文件 —— 需确认框 + force 重试。 */
  dirty: boolean;
  /** 任一条目分支有新增提交 —— 删除时保留分支（提示性，不阻断）。 */
  hasCommits: boolean;
}



/** 合流预检单条目（逐仓库）。全部只读探测：脏/提交计数/基分支状态/冲突预演。 */
export interface WorktreeMergePrecheckEntry {
  sourceRepo: string;
  branch: string;
  path: string;
  /** 合流目标分支（记录值或回落解析值）。 */
  baseBranch: string;
  /** baseBranch 是回落解析的（旧数据无记录 + 仓内 config 缺失）——UI 明示确认。 */
  baseBranchFallback: boolean;
  /** 基分支引用已不存在（合并不可能；只能清理）。 */
  baseMissing: boolean;
  /** 检出内当前分支已被外部切走（≠ 记录分支）——合并前须切回。 */
  branchSwitched: boolean;
  /** worktree 检出路径已丢失（ensureAlive 可按分支重建）。 */
  checkoutMissing: boolean;
  /** 检出内有进行中的合并（MERGE_HEAD 存在）——UI 恢复冲突解决态。 */
  mergeInProgress: boolean;
  /** 进行中合并的未解冲突文件（mergeInProgress 时有效；空 = 已全部解决待提交）。 */
  unresolvedFiles: string[];
  dirtyFiles: string[];
  commitsAhead: number;
  /** 基分支自基准后已前进（merge-base ≠ baseTip）。 */
  baseMoved: boolean;
  /** 基分支领先提交数（baseMoved 时 >0）。 */
  behind: number;
  /** 分支已全并入基线（外部合并——用户在自己的 git 工具里合过了）：
   *  无需合并动作，面板按「已合入」呈现，只剩清理路径。 */
  alreadyMerged?: boolean;
  /** merge-tree 虚拟合并预演的冲突文件清单；null = 未预演
   * （无需合并 / git <2.38 无能力 / 探测失败——真实合并时自见分晓）。 */
  conflictFiles: string[] | null;
  /** 基分支当前检出处（finalize 走 ff-only merge）；null = 未检出
   * （finalize 走 update-ref CAS，不碰任何工作树）。 */
  baseCheckedOutAt: string | null;
  /** 源目录（基分支检出处）与本次合流触及文件**类型对撞**的未提交改动清单
   *（合流新增 ∩ 未跟踪、合流删除 ∩ 用户改动、rename/子模块等无法自动处置的
   *  形态）：非空 = 面板阻断并点名，须回源目录提交或 stash。 */
  baseDirtyFiles?: string[];
  /** 源目录与本次合流触及文件**纯修改型重叠**的未提交改动清单（合流 M ∩ 用户
   *  已跟踪修改）：不阻断 —— finalize 走「临时 stash → ff → apply 恢复」自动
   *  通道（行级冲突全回滚），面板如实披露将临时收起。 */
  baseAutoStashFiles?: string[];
  /** 可选扩展字段（供统一 GitBranchChip 与推送感知复用，全部可选兼容旧宿主与移动端夹具）。 */
  currentBranch?: string;
  dirtyCount?: number;
  pushAhead?: number;
  pushBehind?: number;
  hasUpstream?: boolean;
  upstreamRemote?: string;
  upstreamBranch?: string;
  hasLocalCommit?: boolean;
  pushMismatch?: boolean;
}

/** 合流预检汇总：mergeable = 至少一条目有新增提交且无硬阻断。 */
export interface WorktreeMergePrecheck {
  entries: WorktreeMergePrecheckEntry[];
  /** 任一条目有脏文件 —— 须先提交（可让 AI 提交）。 */
  dirty: boolean;
  /** 任一条目可合流（commitsAhead>0 且非 baseMissing/branchSwitched）。 */
  mergeable: boolean;
  /** 全部条目无新增提交（分支内容已被基线包含或为空）——无需合并，可直接清理。 */
  nothingToMerge: boolean;
  /** 回到主目录需重建引擎会话且历史超重播预算将精简早期工具输出（仅无可用 NativeCodec 且超预算时为 true）。 */
  returnTrimsContext?: boolean;
}

/** 合流第一步（worktree 内 merge 基分支）逐条目结果。 */
export interface WorktreeMergeApplyEntry {
  sourceRepo: string;
  branch: string;
  /** noop = 无新提交/基线已含全部；ready = 基线未动可直接 ff；
   *  merged = worktree 内合并已完成（等 finalize）；conflicted = 进入冲突态；
   *  error = 本条目失败（error 携带原因），其余条目照常推进。 */
  status: 'noop' | 'ready' | 'merged' | 'conflicted' | 'error';
  conflictFiles?: string[];
  error?: string;
}

export interface WorktreeMergeApplyResult {
  entries: WorktreeMergeApplyEntry[];
  /** 任一条目进入冲突态 —— UI 转冲突解决流（AI/手动/中止）。 */
  conflicted: boolean;
  /** 全部应合并条目均已就绪（finalize 可一口气走完）。 */
  readyToFinalize: boolean;
}

/** 合流收尾：ff 基分支 →（可选）清理检出与任务分支 →（可选）会话回到源目录。 */
export interface WorktreeMergeFinalizeRequest {
  sessionId: string;
  /** 末引用时才允许 true：删检出 + 删任务分支（内容已含入基线，安全）。 */
  cleanup: boolean;
  /** 会话 cwd/workspaceRoots 反映射回源目录并热重启引擎（清 worktree 身份）。 */
  returnToSource: boolean;
}

/** 合流 AI 派发（主进程组装脏提交 / 冲突解决 prompt 并走 sessionPrompt 同链投递）。 */
export interface WorktreeMergeDispatchRequest {
  sessionId: string;
  kind: 'commit' | 'conflict';
  /** 自定义提交标题（仅 kind='commit' 且单个脏仓时注入）。 */
  title?: string;
}

export interface WorktreeMergeDispatchResult {
  accepted: true;
  messageId: string;
}

export interface WorktreeMergeFinalizeEntry {
  sourceRepo: string;
  branch: string;
  status: 'done' | 'error';
  /** 基分支 ff 后的新 tip（done 时）。 */
  baseTip?: string;
  /** 本次 ff 临时收起并在合流后自动恢复的源目录未提交改动文件数（0/缺省 = 未动用
   *  自动 stash 通道）—— 公告据此如实披露。 */
  autoStashCount?: number;
  error?: string;
}

export interface WorktreeMergeFinalizeResult {
  entries: WorktreeMergeFinalizeEntry[];
  ok: boolean;
  /** 会话已回到源目录（returnToSource 且全部成功）。 */
  returned: boolean;
}

/** 轻量待合流汇总（worktree:pending-summary / worktree.pendingSummary）：
 *  sessionId → { ahead: 分叉点起未被基线包含的提交数, merging: 有进行中合并,
 *  dirty: 有未提交改动（含 untracked） }。侧栏/手机端「仅看待合流」筛选 +
 *  分支图标默认高亮数据源；表中没有的会话视为无待合流。 */
export type WorktreePendingSummary = Record<string, { ahead: number; merging: boolean; dirty?: boolean }>;

/** 程序化快速提交（worktree:quick-commit / worktree.quickCommit）逐条目结果。 */
export interface WorktreeQuickCommitEntry {
  sourceRepo: string;
  branch: string;
  /** done = 已提交（hash 为短哈希）；noop = 本条目无脏改动；
   *  error = 本条目失败（error 携带原因），其余条目照常推进。 */
  status: 'done' | 'noop' | 'error';
  hash?: string;
  postCommitTimeout?: boolean;
  error?: string;
  code?: GitShipErrorCode;
  stderrTail?: string;
  detail?: string;
  truncated?: boolean;
}

export interface WorktreeQuickCommitResult {
  entries: WorktreeQuickCommitEntry[];
  ok: boolean;
}

/** 中途迁移（WT-43）：普通会话转为隔离会话。carryChanges = 携带源仓未提交
 *  改动（tracked diff 补丁 + untracked 文件复制）；false = 仅干净会话可迁移。 */
export interface WorktreeMigrateRequest {
  sessionId: string;
  carryChanges: boolean;
}

export interface WorktreeMigrateResult {
  meta: SessionMeta;
  /** 迁移警告（子模块/嵌套仓库未随检出、携带失败文件清单等）。 */
  warnings: string[];
}

export interface WorktreeIsolatePrecheckRequest {
  sessionId: string;
  forPlan?: boolean;
  planRequestId?: string;
}

export interface WorktreeBranchToWorktreeRequest {
  sessionId: string;
  branchName?: string;
}

export interface WorktreeBranchToWorktreeResult {
  meta: SessionMeta;
  warnings: string[];
}

export interface WorktreeImplementPlanRequest {
  sessionId: string;
  messageId?: string;
  planRequestId?: string;
  /** 首投因未授信等返回 prompt-failed 后，复投既有子会话并补完源侧收尾（严禁重新派生）。 */
  resumeChildSessionId?: string;
}

export interface WorktreeImplementPlanResult {
  meta: SessionMeta;
  warnings: string[];
  stage: 'dispatched' | 'prompt-failed';
  promptError?: string;
}

// ------------------------------------------------------------ 隔离工作区管理界面（契约 370）

/** 归属锚点记录的 wire 镜像（契约 365；读写实现唯一在 main/worktree/ownership.ts，
 *  这里只是 IPC 载荷类型，结构必须与其 WorktreeOwnerRecord 保持一致）。 */
export interface WorktreeManageOwner {
  sessionId: string;
  engine: string;
  branch: string;
  sourceRepo: string;
  createdAt: number;
}

/** 管理界面检出条目。归属四态单一真源在主进程：session/owner 的在场性组合
 *  （活跃 = session 且未归档；已归档 = session.archived；孤儿 = 有 owner 无 session；
 *  无归属 = 皆无），视图层只做标签映射，不得自行改写归属结论。 */
export interface WorktreeManageCheckout {
  /** 检出绝对路径（操作主键）。 */
  path: string;
  /** git 主工作区根（分组键）；源仓库/指针失踪探测失败 = ''（条目降级展示，不得丢弃）。 */
  repoRoot: string;
  /** 检出实时分支（symbolic-ref 读出；不从目录名反推 —— `/`→`-` 不可逆）。读失败 = ''。 */
  branch: string;
  /** 归属锚点 createdAt；无锚点回落目录 birthtime；再失败 = null。 */
  createdAt: number | null;
  owner: WorktreeManageOwner | null;
  /** 会话台账反查（含归档；entries 路径命中优先，其次归属锚点 sessionId）。 */
  session: { id: string; title: string; archived: boolean; busy: boolean } | null;
  /** 任务分支仍在源仓库（false 时视图加「分支已删」灰胶囊）。 */
  branchExists: boolean;
  dirtyCount: number;
  /** 脏文件样本（porcelain 截断 50，同 precheckDelete 口径）。 */
  dirtySample: string[];
  /** 相对基分支（config 二级真相）的领先提交数；探测失败降级 0。 */
  commitsAhead: number;
  /** 分支内容已全并入基分支。 */
  merged: boolean;
}

/** 遗留任务分支条目（无检出挂靠的托管分支）：托管判据 = 仓内存在
 *  git config branch.<name>.base（创建时双写的二级真相），严禁 cs/* 命名模式匹配。 */
export interface WorktreeManageBranch {
  repoRoot: string;
  branch: string;
  /** 合流目标（config 值）；缺失 = null（删除按不可知保守走 force 闸）。 */
  base: string | null;
  commitsAhead: number;
  merged: boolean;
  /** 非空 = 挂在该检出上（删除必须拒绝，先删检出）。 */
  checkoutPath: string | null;
}

export interface WorktreeManageList {
  checkouts: WorktreeManageCheckout[];
  branches: WorktreeManageBranch[];
}

export interface WorktreeManageRemoveCheckoutResult {
  /** 检出对应的任务分支名（'' = 检出已残读不出）。 */
  branch: string;
  /** true = 分支保留在源仓库（仍有会话引用，或有未合入提交）；false = 已连同分支删除。 */
  branchKept: boolean;
}



export interface SessionPromptRequest {
  sessionId: string;
  /** **引擎下发文本**（含选区信封与只读护栏等机器前缀）——引擎读的是它。 */
  text: string;
  /** 用户气泡/历史存储用的**显示文本**（用户真正打的那段）。缺省 = text。
   *  机器前缀只该随请求下发，绝不进消息库：落库后气泡会把它渲染成用户自己
   *  说的话，且 undo/重发会再拼一遍信封（双份快照）。 */
  displayText?: string;
  /** Absolute paths attached via drag/@ mention. */
  attachments?: string[];
  /** Reasoning effort override (codex turn/start). */
  effort?: string;
  /** 对应的用户消息 id — 发送前拍逐提问快照（回退还原点）。 */
  userMessageId?: string;
  /** user = 用户界面主动发送；auto = 赛马/XAgent 回传/手动触发/自动续跑等程序代发；
   *  cron = 无人值守定时触发（除与 auto 同等经过主进程安全门拦截外，同时禁止跨账号自动轮换）。 */
  origin?: PromptOrigin;
  /** dispatch = 到达引擎投递点即返回；完整回合仍由主进程 continuation 收尾。 */
  ack?: 'dispatch';
  /** 因果关联命令 ID（enqueue / dispatch / turn settlement 统一关联）。 */
  commandId?: string;
  /** 本次提问挂载的单次跨引擎委派目标（displayText 不含调度信封）。 */
  xagentDispatch?: XAgentDispatchSpec;
  /** 随提问附带的跨对话只读引用胶囊（纯元信息；主进程出/发前物化上下文）。 */
  sessionLinks?: SessionLinkDraftItem[];
  /** 若本提问由跨对话委派触发，记录源会话信息。 */
  sessionLink?: SessionLinkPromptMeta;
  /** 仅主进程投递模型侧携带：派发瞬间拍下的源对话上下文快照（绝不入消息库）。 */
  dispatchContext?: string;
  /** 赛马写锁单次放行键（用户确认本阶段放行时携带；阶段/轮次推进即失配重拦）。 */
  bypassRaceHostLockKey?: string;
  /** 是否允许本轮顺风车消费宿主待消费的 `kind: 'race_result'` 卡（fail-closed 白名单，缺省 false）。 */
  raceHandoffEligible?: boolean;
  /** 渲染层组装的用户消息完整字段（选区魔法贴/网页调试卡/赛马结果卡）——
   *  主进程权威消息库据此把用户消息落库（渲染层只是视图，不再落盘）。 */
  selections?: ChatSelection[];
  webDebugCard?: WebDebugCard;
  raceResult?: import('./domain/session').RaceResultPayload;
}

export interface OutboxEnqueueRequest {
  sessionId: string;
  id?: string;
  clientId?: string;
  text: string;
  attachments?: string[];
  selections?: ChatSelection[];
  webDebugCard?: WebDebugCard;
  xagentDispatch?: XAgentDispatchSpec;
  sessionLinks?: SessionLinkDraftItem[];
  sessionLink?: SessionLinkPromptMeta;
  dispatchContext?: string;
  bypassRaceHostLockKey?: string;
  raceHandoffEligible?: boolean;
  source?: QueuedMessage['source'];
  unattendedAuto?: boolean;
  goal?: boolean;
  cronTaskName?: string;
  commandId?: string;
  /** 空闲且存在停止/错误扣留闩锁时，用户主动提交新条目允许解除闩锁并按 FIFO 派发既有队首。 */
  resumeHeldQueue?: boolean;
}

export type QueueSteerOutcome = 'steered' | 'dispatched' | 'rejected' | 'not-found';

export interface OutboxMutationResult {
  sessionId: string;
  items: QueuedMessage[];
  enqueued?: QueuedMessage;
  removed?: QueuedMessage;
  outcome?: QueueSteerOutcome;
  fallbackToQueue?: 'moved' | 'head';
  cancelResult?: SteerCancelResult;
  error?: string;
  commandId?: string;
}

/** 渲染进程经 IPC 转发给主进程落盘的单条日志（与主进程 JSONL 行同构）。 */
/** 开机自启状态（IPC 返回）。 */
export interface LoginItemStatus {
  supported: boolean;
  enabled: boolean;
  isPackaged: boolean;
  platform: string;
  /** 系统状态读取失败；enabled 只作偏好回退，不能解释为确定关闭。 */
  queryFailed?: boolean;
}

/** 主进程 process.platform 的投影 —— 渲染层平台分流的唯一真源。
 *  窗口 chrome 自绘仅 Linux（契约 144：Electron 的 WCO 三键在 Linux 是固定单色
 *  形态，无法呈现主题红绿灯）；win32/darwin 走原生 WCO。 */
export type DesktopPlatform = 'win32' | 'darwin' | 'linux' | 'other';

/** 自绘窗口控制（Linux 红绿灯三键）所需的最小窗口状态。 */
export interface WindowChromeState {
  /** 窗口是否聚焦 —— macOS 语义：失焦三键转灰、不出符号。 */
  focused: boolean;
  /** 是否最大化 —— 绿钮图标在「最大化 / 还原」间切换。 */
  maximized: boolean;
}

/** 数据目录设置结果（IPC 返回）。 */
export interface DataDirResult {
  /** 本次启动实际生效的数据目录（重启前不会变）。 */
  current: string;
  /** 已写入指针、待下次启动生效的目录（'' = 恢复默认）。 */
  pending: string;
  /** pending 与 current 相同（目标即当前目录）。 */
  applied: boolean;
}

/** 数据目录完整状态（设置页初始化用：区分当前生效目录、默认目录、指针与是否偏离默认）。 */
export interface DataDirStatus {
  /** 本次启动实际生效的数据目录。 */
  current: string;
  /** 默认数据目录（无指针时的目录）。 */
  defaultDir: string;
  /** 当前指针文件指向的目录（'' = 无自定义指针 / 恢复默认）。 */
  pointer: string;
  /** 当前目录或指针是否偏离默认目录（用于控制「恢复默认」按钮可用态）。 */
  isCustom: boolean;
  /** 指针指向的目标与当前生效目录不一致（需要重启才能生效）。 */
  needsRestart: boolean;
}

/** 数据目录迁移目标预览（IPC 返回）。 */
export interface DataDirInspect {
  /** 归一化后的目标绝对路径（'' 入参解析为默认目录）。 */
  target: string;
  /** 目标即当前生效目录（无需任何操作）。 */
  isCurrent: boolean;
  /** 目标目录已存在且非空（迁移会覆盖同名文件）。 */
  nonEmpty: boolean;
  /** 目标路径是否具备写权限。 */
  writable: boolean;
  /** 不可写时的具体错误说明。 */
  writeError?: string;
  /** 目标驱动器剩余可用字节数（statfs 失败则为 null）。 */
  freeBytes: number | null;
  /** 待迁移源目录预估字节数。 */
  requiredBytes: number;
  /** 目标可用空间是否不足（freeBytes !== null 且 freeBytes < requiredBytes）。 */
  insufficientSpace: boolean;
}

/** 数据目录迁移结果摘要（IPC 返回）。 */
export interface DataDirMigrateResult {
  target: string;
  /** 实际复制的顶级条目数。 */
  entries: number;
  /** 跳过的易失条目数（Chromium 缓存/锁文件等）。 */
  skipped: number;
  durationMs: number;
  /** 迁移前的原数据目录（删除旧目录确认用）。 */
  sourceDir: string;
  /** 路径 rebase 改写的持久化文件数（消息附件/任务附件/scratch cwd 等）。 */
  rebased: number;
  /** 原目录是否含兜底指引（= 默认目录且打包版）：手动整删会丢失免安装版
   *  换文件夹后的数据找回能力，渲染层据此显示防误删提示。 */
  beaconAtSource: boolean;
}

/** 数据目录迁移进度（data-dir:migrate-progress 推送负载）。 */
export interface DataDirMigrateProgress {
  /** 正在复制的顶级条目名。 */
  current: string;
  /** 已处理的文件/目录总数（cp filter 逐条计数，大目录期间持续增长证明活性）。 */
  items: number;
  /** 已完成的顶级条目数。 */
  entries: number;
  /** 顶级条目总数（含跳过项）。 */
  totalEntries: number;
  /** 复制阶段预扫字节数总占比估算（0–100；预扫失败 → null = 不可知，渲染层退化为不定进度）。 */
  percent: number | null;
}

/** 迁移前置检查结果（data-dir:migrate-check）。 */
export interface DataDirMigrateCheck {
  /** 存在 running/starting/awaiting 状态的会话数（渲染层提示先停止再迁移）。 */
  runningSessions: number;
  /** 进行中的赛马数（编排在跑 = 会迁移中途写数据）。 */
  activeRaces: number;
  /** 运行中的定时任务数（cron 触发瞬态）。 */
  runningCrons: number;
}

// ------------------------------------------------------------- storage usage

/** 存储占用分类 id（userData 顶级条目的归并桶；渲染层按 id 配文案）。 */
export type StorageCategoryId =
  | 'shadow' // shadow-git 影子快照（变更回退）
  | 'messages' // 会话消息
  | 'changes' // 变更台账
  | 'pasted' // 粘贴的图片
  | 'browser' // 内置浏览器 profile
  | 'logs' // 程序日志
  | 'skills' // 托管技能
  | 'scratch' // 纯聊天临时目录
  | 'chromium' // Electron/Chromium 系统缓存
  | 'other'; // 其余（settings/sessions/races/通知等小文件）

export interface StorageCategoryUsage {
  id: StorageCategoryId;
  bytes: number;
}

export interface StorageUsage {
  total: number;
  /** 按字节降序；只含 >0 的分类。 */
  categories: StorageCategoryUsage[];
  /** 主进程本次扫描完成时刻（结果有缓存，force 才重扫）。 */
  computedAt: number;
}

/** shadow-git 清扫结果（孤儿仓库 + 陈旧 tmp_pack 垃圾）。 */
export interface ShadowCleanResult {
  removedRepos: number;
  removedTmpPacks: number;
  freedBytes: number;
}

/** shadow-git 安全 gc 结果（refs 投影 + gc --prune=now）。 */
export interface ShadowGcResult {
  repos: number;
  beforeBytes: number;
  afterBytes: number;
  /** 本轮失败跳过的仓库数（仅 > 0 时附加）。 */
  failedRepos?: number;
  /** 因剩余磁盘空间不足而跳过的仓库数（仅 > 0 时附加）。 */
  skippedLowDiskRepos?: number;
}

/** 单个影子仓库占用明细（供设置页「存储占用」按仓查看与手动清理）。 */
export interface ShadowRepoInfo {
  /** 仓库目录名（sha1(root)）。 */
  name: string;
  /** 对应工作区路径（孤儿仓库为 null）。 */
  root: string | null;
  /** 当前磁盘占用（字节）。 */
  bytes: number;
  /** 关联的未归档活跃会话数。 */
  activeSessions: number;
  /** 关联的已归档会话数。 */
  archivedSessions: number;
  /** 归属分类：活跃 / 仅归档 / 目录已删的死托管 worktree / 孤儿。 */
  status: 'active' | 'archived' | 'dead-worktree' | 'orphan';
}

/** shadow-git 维护汇总（SessionManager.shadowMaintenance 返回）。 */
export interface ShadowMaintResult {
  clean: ShadowCleanResult;
  /** null = 本次未跑 gc（clean 模式 / startup 未到期）。 */
  gc: ShadowGcResult | null;
}

export interface RendererLogPayload {
  ts: number;
  level: 'debug' | 'info' | 'warn' | 'error';
  scope: string;
  msg: string;
  data?: Record<string, unknown>;
  err?: { name?: string; message: string; stack?: string };
}

export interface AnswerPermissionRequest {
  sessionId: string;
  requestId: string;
  /** undefined → cancelled/dismissed；数组 → 多选提问的选项集 */
  optionId?: string | string[];
  /** ask_user 的自定义文本回答（Other: …）。哪些引擎消费该参数 = 能力面
   *  `askUserFreeText`（单一真源 `@shared/engineCapabilities`，判据
   *  `engineSupportsAskUserFreeText`）；不消费的通道忽略。 */
  note?: string;
}

/** FileTree 新建条目的类型（VS Code Explorer 同款「新建文件 / 新建文件夹」）。 */
export type FsCreateKind = 'file' | 'folder';

export interface FsNode {
  name: string;
  path: string;
  dir: boolean;
  /** git status short code for files: M/A/D/?/'' */
  git?: string;
}

export interface FileContent {
  path: string;
  text: string;
  /** true when file exceeds the preview cap and was truncated. */
  truncated: boolean;
  /** lowercased extension without dot, for highlight/preview routing. */
  ext: string;
}

/** 单文件 git 基准（编辑器行级变更标记用）：
 *  base = HEAD 版本内容（未跟踪/新增/二进制/非 git 时为 null），
 *  status = 文件级短码（M/A/D/U/R，非 git 仓库为空串）。 */
export interface GitBaseContent {
  base: string | null;
  status: string;
}

/** 工作区文本搜索请求（fs:search）：默认大小写不敏感字面子串；封顶参数可选。 */
export interface FsSearchRequest {
  query: string;
  caseSensitive?: boolean;
  regex?: boolean;
  /** 命中文件数上限（默认 50），达限置结果 truncated。 */
  maxFiles?: number;
  /** 每文件命中行上限（默认 20），达限该文件 truncated。 */
  maxHitsPerFile?: number;
  /** 单文件大小上限（默认 1MB），超限跳过。 */
  maxFileSize?: number;
}

/** 单行命中：line 为 1-based 行号，text 为命中行截窗文本（超长前后 …）。 */
export interface FsSearchHit {
  line: number;
  text: string;
}

/** 单文件命中组：path 绝对路径；relPath 恒用 / 分隔；truncated = 每文件命中数达限。 */
export interface FsSearchFileHits {
  path: string;
  relPath: string;
  hits: FsSearchHit[];
  truncated?: boolean;
}

/** 工作区文本搜索结果：truncated = 文件数上限或扫描时限触发；scanned = 实际读盘文件数。 */
export interface FsSearchResult {
  files: FsSearchFileHits[];
  hitCount: number;
  truncated: boolean;
  scanned: number;
}

/** 工作区文本替换请求（fs:replace，VS Code 搜索替换同语义）。
 *
 *  只替换调用方点名的文件（通常直接来自当前搜索结果），**不接受「整库无差别替换」**
 *  —— 渲染层把用户看得见的结果文件清单传下来，避免扫描顺序漂移导致替换到未列出的文件。
 *  query / caseSensitive / regex 必须与产生这批结果的 fsSearch 参数完全一致。 */
export interface FsReplaceRequest {
  query: string;
  replaceText: string;
  caseSensitive?: boolean;
  regex?: boolean;
  /** 保留命中原文的大小写形态（VS Code 的 AB 开关）。 */
  preserveCase?: boolean;
  /** 待替换文件的绝对路径清单（非空）。 */
  files: string[];
  /** 单文件大小上限（默认 1MB，与 fsSearch 同口径）。 */
  maxFileSize?: number;
}

/** 单个文件的替换回执：replacements 为该文件实际替换次数（不是命中行数）。 */
export interface FsReplaceFileResult {
  path: string;
  relPath: string;
  replacements: number;
}

/** 工作区文本替换结果：failed 逐文件上报（权限/越界/二进制/超大/匹配超限），
 *  成功的文件照常写盘，不因个别失败回滚（与 VS Code 批量替换的逐文件语义一致）。 */
export interface FsReplaceResult {
  files: FsReplaceFileResult[];
  replacementCount: number;
  failed: Array<{ path: string; relPath: string; message: string }>;
}

/** fsGitStatus 每根结果：状态码 map + 被忽略路径清单（文件树置灰用）。
 *  ignored 目录在 porcelain 里整条折叠（`node_modules/`），叶子文件逐条
 *  —— 前缀匹配两端语义同构，渲染层单靠字符串前缀即可判定。 */
export interface GitStatusWithIgnored {
  status: Record<string, string>;
  /** `!!` 条目的绝对路径（非 git 仓库/git 缺失为空数组）。 */
  ignored: string[];
}

export type OpenTarget = 'vscode' | 'cursor' | 'antigravity' | 'explorer' | 'gitbash' | 'wt' | 'browser';

/** 需本机安装才可用的「外部打开」目标（explorer/wt/terminal 系统自带，不检测）。 */
export type OpenerId = 'vscode' | 'cursor' | 'antigravity' | 'gitbash';

/** 各外部打开程序的本机可用性（可执行文件存在或命令在 PATH）。 */
export type OpenerAvailability = Record<OpenerId, boolean>;

/** 斜线命令候选项（skill / command），来源：引擎全局目录或会话项目目录。 */
export interface SlashItem {
  /** 触发名（不含斜线），如 imagegen / codereview。 */
  name: string;
  /** 一句话描述（SKILL.md frontmatter description，或 md 首个有效行）。 */
  description: string;
  /** builtin = 引擎运行时推送、且未能回贴到本地源文件的命令（无源文件，
   *  展示为「引擎」）。已回贴到本地 skill/command 文件的推送项会标 skill/command。 */
  kind: 'skill' | 'command' | 'builtin';
  /** global = 引擎用户目录；project = 会话工作目录。 */
  scope: 'global' | 'project';
  /** 所属引擎生态；generic = 通用目录（.agents/skills，各引擎均可读）。 */
  engine: EngineId | 'generic';
  /** 来源文件绝对路径（tooltip / 排查用）。 */
  path: string;
  /** SKILL.md 无 frontmatter name、以目录/文件名兜底命名 —— opencode 引擎
   *  不注册此类技能（isSkillFrontmatter 要求 name），该会话隐藏此项。 */
  unnamed?: boolean;
  /** 统一扩展管理：该项是托管 skill 的投影（realpath 解析进 userData/skills）——
   *  斜杠菜单据此给「受管」徽标。仅在 slashList 传 managedRoot 时叠加。 */
  managed?: boolean;
}

// ---------------------------------------------------- extension registry

/** 注册表（mcpServers/skills）非法条目丢弃计数（启动 migrate + set 通道累计）。 */
export interface RegistryDroppedCount {
  mcp: number;
  skills: number;
}

/** 从引擎配置只读导入 MCP server 的结果（解析失败条目跳过计数；源文件永不写回）。 */
export interface McpImportResult {
  entries: McpServerEntry[];
  skipped: number;
  error?: string;
}

/** 托管 skill 运行态叠加（注册表条目 + 漂移/缺失检测）。 */
export interface SkillStateItem {
  entry: ManagedSkillEntry;
  /** copy 投影内容与托管目录不一致的目标（一键重投影修复）。 */
  driftedTargets: SkillTargetId[];
  /** 托管目录在磁盘上缺失（注册表条目悬空）。 */
  missing: boolean;
}

/** skill 操作结果：conflict = 目标目录已存在非我方投影的真实目录（UI 三选：
 *  重命名安装 / 接管现有 / 取消）。 */
export type SkillOpResult =
  | { ok: true }
  | { ok: false; error: string }
  | { ok: false; conflict: { target: SkillTargetId; path: string } };

export type SkillConflictAction = 'rename-install' | 'adopt-existing' | 'cancel';

/** 安装/接管结果（entry = 新注册表条目）。 */
export interface SkillInstallResult {
  ok: boolean;
  /** error='canceled' = 用户取消了目录选择框（UI 静默处理）。 */
  entry?: ManagedSkillEntry;
  error?: string;
}

/**
 * 技能提案保存请求（Claude `ProposeSkills` 审核卡）。
 *
 * **只传定位信息，不传提案正文**：主进程按 `sessionId + messageId` 从
 * SessionManager 回读权威消息，再按 `index` 取 `content.skillProposals.items`——
 * 渲染层传来的 name/skillMd 一律不可信（防视图层被篡改或陈旧帧覆盖磁盘）。
 *
 * `messageId` 是 `UnifiedMessage.id`（消息库主键），**不是** `toolCallId`。
 */
export interface SkillProposalSaveRequest {
  sessionId: string;
  messageId: string;
  /** 该提案在工具消息 `content.skillProposals.items` 中的下标。 */
  index: number;
  /** 要投影到的目标；空数组 = 默认 claude。 */
  targets: SkillTargetId[];
  /** 状态查询返回的当前目标 hash；improvement 保存前复核，防止确认后目标被改。
   *  缺省 = 跳过复核（老客户端向后兼容）。 */
  expectedHash?: string;
}

/** 单目标投影结果：partial 时逐目标如实回报，绝不把部分成功当成功。 */
export type SkillProposalTargetOutcome =
  | { target: SkillTargetId; status: 'projected'; method?: SkillProjectionMethod }
  | { target: SkillTargetId; status: 'conflict'; path: string }
  | { target: SkillTargetId; status: 'error'; error: string };

/** 保存失败的稳定判据（渲染层据此分流文案；主进程不向 IPC 抛异常）。 */
export type SkillProposalSaveFailureCode =
  | 'invalid-request'
  | 'manager-off'
  | 'skill-manager-off'
  | 'message-not-found'
  | 'not-proposal'
  | 'not-completed'
  | 'error-result'
  | 'index-out-of-range'
  | 'invalid-proposal'
  | 'conflict-name'
  | 'improvement-name-mismatch'
  | 'not-managed'
  | 'not-writable'
  | 'stale-target'
  | 'projection-conflict'
  | 'projection-partial'
  | 'projection-error'
  | 'io-error';

export type SkillProposalSaveResult =
  | {
      ok: true;
      /** 托管技能保存时返回注册表条目；就地改进发现技能时为 undefined。 */
      entry?: ManagedSkillEntry;
      /** 就地改进项目/全局发现技能时的落盘信息（无注册表条目、无投影）。 */
      inPlace?: {
        name: string;
        /** 实际被替换的 SKILL.md（或平铺 .md）绝对路径。 */
        path: string;
        scope: 'project' | 'global';
        engine: EngineId | 'generic';
      };
      /** 逐目标投影结果（全部 projected 才会 ok=true）。 */
      targets: SkillProposalTargetOutcome[];
      /** true = 磁盘上已是同一份 canonical SKILL.md，本次未重写正文。 */
      alreadySaved: boolean;
    }
  | {
      ok: false;
      code: SkillProposalSaveFailureCode;
      error: string;
      /** 投影阶段失败时携带逐目标结果（conflict / partial / error）。 */
      targets?: SkillProposalTargetOutcome[];
    };

/** 技能提案的当前状态（主进程权威判定；渲染层只展示，不自行判定已保存）。 */
export type SkillProposalState = 'ready' | 'saved' | 'drifted' | 'conflict' | 'unsupported' | 'unknown';

/** 提案目标（托管注册表条目或项目/全局发现技能）。 */
export interface SkillProposalTargetInfo {
  kind: 'managed' | 'discovered';
  name: string;
  scope?: 'project' | 'global';
  engine?: EngineId | 'generic';
  /** 托管技能目录 / 发现技能 SKILL.md（或平铺 .md）路径；仅用于展示。 */
  path?: string;
}

/** 状态冲突的稳定判据（渲染层据此分流文案与是否可去设置页处理）。 */
export type SkillProposalConflictCode =
  | 'conflict-name'
  | 'managed-projection'
  | 'not-writable'
  | 'not-found'
  | 'target-missing'
  | 'invalid-proposal';

/** 不可保存的稳定原因（只读/管理器关闭/提案未完成/工具失败）。 */
export type SkillProposalUnsupportedReason =
  | 'race-lane'
  | 'manager-off'
  | 'not-completed'
  | 'tool-failed'
  | 'invalid-proposal';

/**
 * 单条提案的状态。
 *
 * `unknown` = 本次查询无法判定（扫描/读盘瞬时失败），渲染层可重试；
 * 它不是「已保存」也不是「可覆盖」，按钮必须禁用。
 */
export type SkillProposalItemStatus =
  | { index: number; state: 'ready'; target: SkillProposalTargetInfo; currentHash: string }
  | {
      index: number;
      state: 'saved';
      target: SkillProposalTargetInfo;
      currentHash: string;
      savedAt?: number;
    }
  | {
      index: number;
      state: 'drifted';
      target: SkillProposalTargetInfo;
      currentHash: string;
      savedAt: number;
      reason: 'content-changed';
    }
  | {
      index: number;
      state: 'conflict';
      code: SkillProposalConflictCode;
      message: string;
      target?: SkillProposalTargetInfo;
    }
  | {
      index: number;
      state: 'unsupported';
      reason: SkillProposalUnsupportedReason;
      message: string;
    }
  | { index: number; state: 'unknown'; message: string };

/**
 * 技能提案状态查询（只读）。
 *
 * `indexes` 缺省 = 全部；显式空数组 = 不查任何条目（返回空 items）。
 * 渲染层只传定位信息，提案正文由主进程回读权威消息。
 */
export interface SkillProposalStatusRequest {
  sessionId: string;
  messageId: string;
  indexes?: number[];
}

export type SkillProposalStatusResult =
  | { ok: true; items: SkillProposalItemStatus[] }
  | {
      ok: false;
      code: SkillProposalSaveFailureCode;
      error: string;
      /** 部分可判定时的逐条状态（顶层失败时通常缺省）。 */
      items?: SkillProposalItemStatus[];
    };

export interface SlashListRequest {
  /** 会话工作目录（'' = 纯聊天模式，仅扫全局目录）。 */
  cwd: string;
  engine: EngineId;
  /** 引擎运行时推送的命令（commands.update）—主进程用全生态扫描索引
   *  给它们回贴来源（全局/项目 + skill/command 类别），未命中保留 builtin。 */
  pushedCommands?: SlashCommandInfo[];
  /** 会话 id — 主进程据此解析「额外工作区根」（多根会话除 cwd 外的其余根）。
   *  传会话 id 而非让渲染层自带 roots：根判据必须与引擎 spawn 侧同源
   *  （SessionManager.effectiveWorkspaceRoots），否则引擎加载了、菜单扫不到，
   *  技能会被误标成「引擎」。缺省时退化为仅扫 cwd（旧调用方兼容）。 */
  sessionId?: string;
}

/** 本会话被 AI 编辑的单个文件（含行级增删与变更类型），供「变更」面板接受/回退。 */
export interface SessionChangeEntry {
  path: string;
  name: string;
  adds: number;
  dels: number;
  /** accepted = 已接受（保留改动）/不再参与回退 */
  status: 'modified' | 'added' | 'deleted' | 'accepted';
  /** 当前有多少个会话在跟踪该文件（>1 = 多会话共编，回退会影响彼此）。 */
  sessions: number;
  /** 省略 = true；false = 引擎事件直报但影子 git 不可见（嵌套 git 仓库/会话目录
   *  之外）：无行数统计、不提供 diff 与回退。 */
  tracked?: boolean;
  /** 归属证据强度：confirmed = 有回合归因（E2 事件直报 / E3 shell 具名路径）；
   *  suspected = 只有工具窗口内的 mtime/ctime（E4 疑似轨，UI 应弱化展示）；
   *  legacy = 旧台账或只有 touched、无回合记录。 */
  confidence?: 'confirmed' | 'suspected' | 'legacy';
  /** 回合统计里的「纯格式」增删近似（缺省 = 语言不安全或无法分解）。 */
  formatting?: { adds: number; dels: number; only: boolean };
  /** 回合落账后磁盘又被回合外改动（afterHash 与现态不符）。 */
  externalModified?: boolean;
  /** 内容级诚实标记（仅 confirmed 条目）：本会话所有相关回合的 E2 内容回执
   *  链都经「预测-实际」精确校验通过。false = 无回执/有其它写者/校验不可知
   *  （不冒认成功）。缺省 = 旧台账或 legacy 条目。 */
  verified?: boolean;
  /** 相对真实 Git 仓库 HEAD 的提交态（与 status 正交；非 Git 仓 / 空仓 / 未知时省略）。 */
  gitState?: ChangeGitState;
}

/** 单个变更文件的编辑前/后内容（null = 不存在），供 before/after diff 视图。 */
export interface SessionChangeDiff {
  path: string;
  before: string | null;
  after: string | null;
}

/** 「回退到某提问」预览：files = 将撤销的本会话变更（diff ∩ 本会话台账，剔除
 *  不安全项后实际会还原文档）；不会回退的变更按原因经 `skipped` 透出（共享
 *  归因 / 回合外外部改写 / 影子 git 不可见 / 仅疑似归因 / 三方合并冲突），
 *  `unattributed` 只统计既不在 files、也不在 skipped 的剩余条目。 */
/** 回退结果：reverted = 已还原的文件；conflicts = 回合 changeset 与现状位置交叉
 *  （或纯兜底误挂且别会话持有/二进制不可合并/旧台账无回合归因且共编）而跳过
 *  的文件 —— 可用 force 整文件恢复到基线。 */
export interface SessionRevertResult {
  reverted: string[];
  conflicts: string[];
  /** 被闸门阻断（未动盘）的文件 → 原因（缺省 = 无阻断项）：
   *  - external-after-claim：台账记过的回合末内容已被回合外改写，整恢复会毁掉外部改动；
   *  - shared-no-attribution / merge-conflict / git-invisible / suspect-only：
   *    预留的其他阻断原因（共享文件无归因、三方合并冲突、影子 git 不可见、仅疑似归因）。 */
  blocked?: Record<string, 'external-after-claim' | 'external-since-turn' | 'shared-no-attribution' | 'merge-conflict' | 'git-invisible' | 'suspect-only'>;
}

/** 回退预览里「不会回退」的逐文件原因（仅提示，不阻断确认）。 */
export type UndoSkipReason =
  | 'shared-no-attribution'
  | 'external-after-claim'
  | 'git-invisible'
  | 'suspect-only'
  | 'merge-conflict';

export interface UndoPreview {
  /** 待回退清单。⚠ `adds`/`dels` 是 **mark→当前** 的 raw 口径（跨多个回合，
   *  且含回合外差异），与变更清单 `list()` 的「逐回合语义行数」（纯格式回合
   *  按 0 计）不同：回退预览不折算，外部改写提示由下方 `stale`/`unknown`
   *  承担，二者分工固定。 */
  files: SessionChangeEntry[];
  /** stat 中既不在 `files`、也不在 `skipped` 的剩余条目数（不含已解释的跳过项）。 */
  unattributed: number;
  /** 回合落账后又被外部改写（最后回合 afterHash ≠ 当前 newHash）的绝对路径。
   *  仅提示，不阻断回退（回退仍走逐回合三方合并）。 */
  stale?: string[];
  /** 无法判断是否被外部改写（afterHashKnown=false / diff 读取失败 / raw 不可知）
   *  的绝对路径。**不是** stale —— UI 不得把它呈现成「已被改过」。 */
  unknown?: string[];
  /** 本次回退会主动跳过的文件（绝对路径 → 原因）。仅提示，不阻断确认；
   *  回退执行路径仍会按同一口径重算并跳过。 */
  skipped?: Record<string, UndoSkipReason>;
  /** 该提问属于进行中的回合（steer 共享 turnSeq）：回退会同时撤销本回合更早
   *  的编辑。仅提示，不阻断。 */
  sharedTurn?: boolean;
}

/** 停止请求的返回：软失败不抛错，通过字段回传，避免 UI 只看到「请求成功」却无提示。 */
export interface CancelSessionResult {
  /** 有活跃 goal 且暂停失败/超时——中断后引擎可能自动续跑，UI 应明确提示。 */
  goalPauseFailed?: boolean;
}

/** 赛马结果卡的落库改写请求（交付态翻案：人工放行 / 续修重开）。`delivery` 与 `RaceResultPayload` 同源；
 *  `lang` 用于正文尾部交付段重写时语言识别失败的回落。 */
export interface SessionRaceResultPatchRequest {
  sessionId: string;
  raceId: string;
  delivery: Omit<import('./domain/session').RaceResultPayload, 'raceId' | 'prompt'>;
  lang?: 'zh' | 'en';
}

/** 桌面按需拉取赛马产物正文请求（与手机 RPC `race.artifact` 同源）。 */
export interface RaceArtifactRequest {
  raceId: string;
  kind: import('./remote').RemoteRaceArtifactKind;
  subRole?: import('./raceAuditRoles').AuditorRole;
  round?: number;
}

/** `plan_only` 定稿页 Exit ①：交回主对话实施请求。 */
export interface RaceHandoffToHostRequest {
  raceId: string;
  /** 宿主运行中或存在未决审批时，用户二次确认中止旧回合并按定稿方案接管实施。 */
  confirmTakeover?: boolean;
  /** 可选补充实施说明。 */
  note?: string;
}

/** Exit ① 交回主对话实施回执。 */
export type RaceHandoffToHostResult =
  | {
      ok: true;
      status: 'delivered' | 'queued';
      hostSessionId: string;
      userMessageId: string;
    }
  | {
      ok: false;
      reason:
        | 'host_busy_confirm_required'
        | 'host_not_found'
        | 'host_readonly'
        | 'host_archived'
        | 'race_not_ready'
        | 'lease_busy'
        | 'quiescence_timeout'
        | 'background_work_active'
        | 'worktree_busy'
        | 'dispatch_failed';
      hostSessionId?: string;
      hostStatus?: string;
      hasPendingApproval?: boolean;
      error?: string;
    };

export interface RaceResumeOptions {
  forceConcurrentWrite?: boolean;
  forceTakeover?: boolean;
}

/** 全局搜索请求（跨会话搜索标题 + 消息内容）。 */
export interface SessionSearchRequest {
  query: string;
  /** 最多返回几条结果（默认 50）。 */
  limit?: number;
  /** 可选：只在指定会话 id 内搜索（归档页限定已归档会话时使用）。 */
  sessionIds?: string[];
}

/** 单条搜索命中（标题匹配 or 消息内容匹配）。 */
export interface SessionExportResult {
  canceled: boolean;
  path?: string;
  bytes?: number;
  error?: string;
}

export interface SearchHit {
  sessionId: string;
  /** 命中的消息 id（标题匹配时为空）。 */
  messageId?: string;
  /** 命中类型：title = 标题匹配, content = 消息内容匹配。 */
  kind: 'title' | 'content';
  /** 匹配上下文摘要（标题匹配时 = 标题全文；内容匹配时 = 关键词前后 ~60 字）。 */
  snippet: string;
  /** 命中的消息类型（如 'user' | 'text' | 'tool_call' 等，标题命中时为空）。 */
  msgKind?: string;
}

/** workspaceTrust：会话创建前的目录信任预查（trust.check）。 */
export interface TrustCheckRequest {
  engine: EngineId;
  cwd: string;
  /** 自定义 ACP 引擎按 `(profileId, realPath, cwd)` 隔离信任时必填。 */
  profileId?: string;
}
export interface TrustCheckResult {
  trusted: boolean;
  /** store = 本程序记录；engine = 引擎原生状态；exempt = 免信任（chat）。 */
  source: 'store' | 'engine' | 'exempt';
}

/** 单个可扩展远程传输通道的配置补丁（null 表示移除该字段/选项）。 */
export interface RemoteProviderConfigurePatch {
  enabled?: boolean;
  options?: Record<string, string | number | boolean | null>;
}

/** remoteConfigure 请求：启用/停用远程 + 可选更新 relay 地址与设备信任时长。 */
export interface RemoteConfigureRequest {
  enabled: boolean;
  /** 省略 = 保持当前值；仅接受 ws:// 或 wss://。 */
  relayUrl?: string;
  /** 额外中继地址（多归）：整体替换；仅 ws:// wss://、与主地址去重、最多 4 条。省略 = 保持当前值。 */
  relayExtraUrls?: string[];
  /** 可扩展通道配置补丁（按通道 id 合并，值为 null 移除对应通道配置）；新通道统一走此入口。 */
  providers?: Record<string, RemoteProviderConfigurePatch | null>;
  /** 兼容旧版：内置局域网中继开关；省略 = 保持当前值。 */
  lanRelayEnabled?: boolean;
  /** 兼容旧版：Tailscale Serve 免费加密通道开关；省略 = 保持当前值。 */
  tailscaleRelayEnabled?: boolean;
  /** 显式重试指定通道（强制重新探测/拉起；不传则不打断正在等审批的通道）。 */
  retryProviderId?: string;
  /** true = 强制生成新 hostSecret 覆盖旧值（旧密钥立即失效，需同步 VPS env）。 */
  rotateSecret?: boolean;
  /** 设备信任窗口（小时，1–8760）；省略 = 保持当前值。 */
  deviceTrustHours?: number;
  /** 手机端首选主题（dark | light | system）；省略 = 保持当前值。 */
  mobileTheme?: 'dark' | 'light' | 'system';
  /** 手机端首选语言（zh | en | auto）；省略 = 保持当前值。 */
  mobileLanguage?: 'zh' | 'en' | 'auto';
}

/** remoteGeneratePairing 返回体：QR 载荷（PairingOffer JSON）+ 过期时刻。 */
export interface RemotePairingResult {
  pairingCode: string;
  expiresAt: number;
}

/** remoteScreencastInputConfigure 请求：全部字段可选（省略 = 保持当前值）。
 *  pin 设置/变更、clearPin、ttlMin 变更都会立即作废全部已放行的设备（紧急止血）。 */
export interface RemoteScreencastInputConfigureRequest {
  /** 触控接管总开关。 */
  enabled?: boolean;
  /** 新口令（6 位数字）；设置后旧口令与全部放行作废。 */
  pin?: string;
  /** 清除口令（清除后手机端无法解锁接管，需重新设置）。 */
  clearPin?: boolean;
  /** 放行有效期（分钟，5–480，固定窗口不滑动）。 */
  ttlMin?: number;
  /** 日常浏览器接管档位。 */
  everyday?: 'off' | 'pin';
  /** 桌面键鼠接管档位。 */
  computer?: 'off' | 'pin';
}

/** workspaceTrust：用户确认信任（trust.confirm）——写本程序记录并传播到引擎原生状态。 */
export interface TrustConfirmRequest {
  engine: EngineId;
  cwd: string;
  /** 自定义 ACP 引擎按 `(profileId, realPath, cwd)` 隔离信任时必填。 */
  profileId?: string;
}
export interface TrustConfirmResult {
  /** 引擎原生状态是否也写入成功（omp/opencode 无引擎面，恒 false）。 */
  propagated: boolean;
  /** 传播失败的可读原因（本程序记录已写）。 */
  warning?: string;
}

/** Renderer-facing API exposed by the preload bridge. */
/** rail 表态里某项未能处理的原因（rail 保留时的说明文案依据）。 */
export type CronRailSkipReason = 'missing' | 'notBound' | 'running' | 'onceCopy';

/** rail 表态结果（主进程权威）：迁移到哪些、剩哪些、是否已落定。 */
export interface CronRailActResult {
  /** 实际迁移/复制的任务 id。 */
  applied: string[];
  /** 未能处理的候选与原因。 */
  skipped: { id: string; reason: CronRailSkipReason }[];
  /** 处理完后仍绑定源会话的候选 id；>0 = rail 保留继续处理。 */
  remaining: string[];
  /** 表态是否已落定（true = rail 应消失）。 */
  resolved: boolean;
}

// --- HTML 预览（cs-preview:// 管道）---
// 主题形状与共享判定器 @shared/htmlPreview 的结构严格一致（那边是唯一真源），
// 这里按 IPC 契约独立声明：契约文件保持 dependency-free（不引平台模块）。
export interface HtmlPreviewTheme {
  mode: 'dark' | 'light';
  background?: string;
  foreground?: string;
}

/** 发布/更新一条预览条目（渲染层每次重建文档与 revision 递增时调用）。 */
export interface HtmlPreviewPublishRequest {
  /** 预览条目 id：^[A-Za-z0-9_-]{8,64}$（渲染层生成，卸载时用于 release）。 */
  id: string;
  /** 原始 HTML 文本（主进程负责分类、限长与 CSP 生成）。 */
  raw: string;
  /** 代码块语言标签（html/htm/html5/xhtml 才算预览候选）。 */
  lang: string;
  /** 流式生成中：脚本强制 block，超过 liveMaxBytes 拒绝发布。 */
  streaming: boolean;
  /** 每次内容变化递增；同一 revision 重复发布幂等覆盖。 */
  revision: number;
  /** 仅这两个开关可由渲染层决定；eval 恒由主进程置 false。 */
  policy: { scripts: 'run' | 'block'; external: 'allow' | 'block' };
  theme?: HtmlPreviewTheme;
}

export type HtmlPreviewPublishResult =
  | { ok: true; url: string; mode: 'streaming' | 'final'; kind: 'document' | 'fragment' }
  | { ok: false; error: string };

/** 预览条目出口（在浏览器打开 / 另存为）统一结果形状。 */
export interface HtmlPreviewActionResult {
  ok: boolean;
  canceled?: boolean;
  path?: string;
  error?: string;
}

/** Claude ProposeSkills 能力探针结果（设置页开关用；只读、带缓存）。 */
export interface ClaudeSkillProposalsProbeResult {
  /** true = init.tools 含 propose_skills；false = 明确不含；null = 无法确认。 */
  supported: boolean | null;
  /** 用户环境（进程 env ∪ ~/.claude/settings.json env）的显式状态。 */
  envState: 'on' | 'off' | 'unset' | 'incomplete' | 'remote-empty';
  /** 探测失败原因（supported=null 时）。 */
  error?: string;
}

/** `piCatalogGet` IPC 返回体：无活会话时由主进程一次性探针拉取的目录。
 *  `models` 为空时 `error` 说明原因（未安装/未配置凭据/版本过旧），调用方如实展示。 */
export interface PiCatalogSnapshot {
  models: PiConfigModelView[];
  error?: string;
  /** 本次结果所属 CLI（identity 解析失败时缺省 = 无身份，调用方不得回落到旧 authority）。 */
  cliIdentity?: string;
  /** 目录缓存 revision（与配置快照的 modelsRevision 对账）。 */
  revision?: number;
}

export interface AntigravityCatalogSnapshot {
  models: AntigravityCatalogModelView[];
  error?: string;
  cliIdentity?: string;
  revision?: number;
}

/** 主进程实时版本与运行环境信息（供设置「关于」页展示）。 */
export interface AppRuntimeInfo {
  version: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  arch: string;
}

export interface ExternalFolderDelivery {
  id: number;
  folder: string;
}

export interface SessionSubagentModelResult {
  applyStatus?: SubagentApplyStatus;
  sessionPending?: boolean;
}

/** 标记已读的可选参数：keepInterrupted=true 仅清未读角标，保留 `interrupted` 与 pending question/error 通知。 */
export interface MarkReadOptions {
  keepInterrupted?: boolean;
}

/** 实况视图轻量尾段读取返回体：仅含末尾 N 轮消息及更早轮次提示，不替代完整会话水合。 */
export interface SessionMessagesTailResult {
  messages: UnifiedMessage[];
  /** 精确省略的更早内容轮数；从大快照尾部局部读取时为 null（配合 hasEarlier 提示）。 */
  omittedTurns: number | null;
  /** 切片之前是否还有更早内容。 */
  hasEarlier: boolean;
  /** 本次返回是否已覆盖会话全部消息。 */
  complete: boolean;
}

/** 单次 `session:mark-read-batch` IPC 允许处理的最大会话数上限（主进程与渲染层分片共用）。 */
export const MAX_MARK_READ_BATCH = 500;

export interface CyberSlotsApi {
  sessionCreate(req: SessionCreateRequest): Promise<SessionMeta>;
  /** workspaceTrust：打开项目/工作区前预查目录信任状态。 */
  trustCheck(req: TrustCheckRequest): Promise<TrustCheckResult>;
  /** workspaceTrust：用户确认信任 — 写本程序记录 + 传播引擎原生状态。 */
  trustConfirm(req: TrustConfirmRequest): Promise<TrustConfirmResult>;
  sessionList(): Promise<SessionMeta[]>;
  sessionPrompt(req: SessionPromptRequest): Promise<PromptDeliveryResult>;
  sessionCancel(sessionId: string): Promise<CancelSessionResult>;
  /** 单独取消运行中的后台子代理（不打断主回合）。引擎对已结束/未知 id 返回 no-op
   *  成功（cancelled=0/noop>0）；部分失败不拖累其余 id。 */
  sessionCancelSubagents(
    sessionId: string,
    subagentIds: string[],
  ): Promise<{ cancelled: number; noop: number; failed: number }>;
  /** 仅取消当前错误自动重试链（waiting 清定时器；running 顺带中断当前重试回合）。 */
  sessionRetryCancel(sessionId: string): Promise<void>;
  /** 等待倒计时期间立即执行下一次重试（waiting 以外无动作，返回是否已触发）。 */
  sessionRetryNow(sessionId: string): Promise<boolean>;
  /** 预热：选中会话时立即唤醒引擎进程（恢复态不再懒启动）。 */
  sessionWarmUp(sessionId: string): Promise<void>;
  sessionSetSubagentModel(
    sessionId: string,
    engine: EngineId,
    slug: string,
    model: string,
  ): Promise<SessionSubagentModelResult>;

  sessionSetModel(sessionId: string, modelId: string): Promise<ModelSwitchEffect | undefined>;
  /** KAP 会话锁接管：仅在确认另一个 Kimi Code 进程已退出时调用。 */
  sessionTakeover(sessionId: string): Promise<void>;
  /** KAP 会话重载：重读 config/插件/技能/子代理目录；忙碌时引擎回 40901。 */
  sessionReload(sessionId: string): Promise<void>;
  /** 渲染层向会话追加系统公告（主进程落盘 + 双端同步）；text 上限 600 字符。 */
  sessionAppendNote(sessionId: string, text: string): Promise<void>;
  /** 持久化会话级思考深度；null = 清除（回落到引擎默认解析链）。 */
  sessionSetEffort(sessionId: string, effort: string | null): Promise<EffortSwitchEffect>;
  sessionSetMode(sessionId: string, mode: PermissionMode): Promise<PermissionMode>;
  /** 计划模式独立开关；返回生效值（与权限档解耦，退 plan 不动权限）。 */
  sessionSetPlanMode(sessionId: string, active: boolean): Promise<boolean>;
  /** 手动将单条 Antigravity 会话切换到指定账号槽位（不改全局默认槽、不中断其余并发会话）。 */
  sessionSwitchAntigravityAccount(sessionId: string, slot: AntigravityAccountSlotId): Promise<SessionMeta>;
  /** 会话级切换 Codex Provider 与目标模型（零回合直切；有历史须显式确认重建线程并带上下文继续）。 */
  sessionSwitchProvider(req: import('./codexProvider').SwitchProviderRequest): Promise<import('./codexProvider').SwitchProviderResult>;
  sessionAnswerPermission(req: AnswerPermissionRequest): Promise<void>;
  sessionClose(sessionId: string): Promise<void>;
  sessionRename(sessionId: string, title: string): Promise<void>;
  /** worktreeForce：worktree 会话删除预检弹窗确认后重试时携带（丢弃未提交改动）。 */
  sessionDelete(sessionId: string, opts?: { worktreeForce?: boolean }): Promise<void>;
  /** worktree 开关可用性预查（创建入口开菜单/选目录时）。 */
  worktreeInspect(req: WorktreeInspectRequest): Promise<WorktreeInspectResult>;
  /** worktree 会话删除预检；null = 非 worktree 会话。 */
  worktreeDeletePrecheck(sessionId: string): Promise<WorktreeDeletePrecheck | null>;
  /** worktree 会话实时分支名；非 worktree 会话 / 读失败 = null。 */
  worktreeCurrentBranch(sessionId: string): Promise<string | null>;
  /** 合流预检（只读）；非 worktree 会话 = null。 */
  worktreeMergePrecheck(sessionId: string): Promise<WorktreeMergePrecheck | null>;
  /** 合流第一步（worktree 内 merge 基分支）。 */
  worktreeMergeApply(sessionId: string): Promise<WorktreeMergeApplyResult>;
  /** 冲突态中止（merge --abort）。 */
  worktreeMergeAbort(sessionId: string): Promise<void>;
  /** 合流收尾：ff 基分支 + 可选清理 + 可选回源目录。 */
  worktreeMergeFinalize(req: WorktreeMergeFinalizeRequest): Promise<WorktreeMergeFinalizeResult>;
  /** 合流 AI 派发：由主进程组装 commit / conflict 提示词并投递。 */
  worktreeMergeDispatch(req: WorktreeMergeDispatchRequest): Promise<WorktreeMergeDispatchResult>;
  /** 轻量待合流汇总（只读）：全量未归档 worktree 会话的 ahead/merging。 */
  worktreePendingSummary(): Promise<WorktreePendingSummary>;
  /** 程序化快速提交（「立即提交」）：固定纯 git 路径，不经引擎。 */
  worktreeQuickCommit(req: { sessionId: string; title: string }): Promise<WorktreeQuickCommitResult>;
  /** 轻量 Git 收口：只读状态 / 提交计划 / 提交 / 推送。 */
  gitSessionStatus(sessionId: string, opts?: { fresh?: boolean }): Promise<SessionGitStatus>;
  gitCommitPlan(sessionId: string): Promise<SessionGitCommitPlan>;
  gitCommit(req: GitCommitRequest): Promise<GitCommitResult>;
  gitPush(req: GitPushRequest): Promise<GitPushResult>;
  /** 中途迁移：普通会话 → 隔离会话。 */
  worktreeMigrate(req: WorktreeMigrateRequest): Promise<WorktreeMigrateResult>;
  /** 普通空闲会话派生隔离 worktree 预检 / 派生 / Plan 一键实施。 */
  worktreeIsolatePrecheck(req: WorktreeIsolatePrecheckRequest): Promise<WorktreeIsolatePrecheck>;
  worktreeBranchToWorktree(req: WorktreeBranchToWorktreeRequest): Promise<WorktreeBranchToWorktreeResult>;
  worktreeImplementPlanInWorktree(req: WorktreeImplementPlanRequest): Promise<WorktreeImplementPlanResult>;
  /** 隔离工作区管理列表（只读）：全量检出 + 遗留任务分支（设置页管理视图数据源）。 */
  worktreeManageList(): Promise<WorktreeManageList>;
  /** 管理界面删除检出（CONFIRM_REQUIRED = 脏/有未合流提交，前端确认后带 force 重试）。 */
  worktreeManageRemoveCheckout(req: { path: string; force?: boolean }): Promise<WorktreeManageRemoveCheckoutResult>;
  /** 管理界面删除遗留任务分支（CONFIRM_REQUIRED = 有未合入提交，force 重试）。 */
  worktreeManageDeleteBranch(req: { repoRoot: string; branch: string; force?: boolean }): Promise<void>;
  sessionMessagesGet(sessionId: string): Promise<UnifiedMessage[]>;
  /** 热冷统一消息分页读取（单页严格 ≤512 KiB，按回合边界对齐）。 */
  sessionMessagesPage(sessionId: string, req?: MessagePageRequest): Promise<MessagePageResult>;
  /** 会话全史轻量索引（回合目录、待办计划、跨引擎切换前错误、赛马锚点）。 */
  sessionHistoryIndex(sessionId: string): Promise<MessageHistoryIndex>;
  /** 实况卡片专用轻量尾段读取：只拉最近 `maxTurns`（默认 2）轮，避免全量读盘与 IPC 阻塞。 */
  sessionMessagesTail(sessionId: string, maxTurns?: number): Promise<SessionMessagesTailResult>;
  /** 按需读取单张子代理工具卡的完整转录（零截断；无转录/未命中返回 null）。 */
  sessionMessageTranscript(
    sessionId: string,
    messageId: string,
  ): Promise<SubagentTranscriptEntry[] | null>;
  /** 按需读取单张工具卡的外置 `content.diff` / `content.text` / `patch` / `input` / `taskPrompt` 完整正文（零截断；未命中返回 null）。 */
  sessionMessageToolBlobs(
    sessionId: string,
    messageId: string,
  ): Promise<{
    diff?: { path: string; oldText?: string; newText?: string };
    text?: string;
    patch?: string;
    input?: string;
    taskPrompt?: string;
  } | null>;
  /** 按需读取单条消息的完整外置正文（工具卡/用户选区/超大文本统一无损回读；未命中返回 null）。 */
  sessionMessageBodyGet(sessionId: string, messageId: string): Promise<MessageBodyResult | null>;
  /** 同步桌面当前浏览焦点会话（null 表示切回总览/新建页或无选中，仅作常驻淘汰保护）。 */
  sessionSetActive(sessionId: string | null): Promise<void>;
  /** 「按此计划实施」落标：主进程直写磁盘 + plan-implemented 广播（幂等）。 */
  sessionMarkPlanImplemented(sessionId: string, messageId: string): Promise<boolean>;
  /** Workflow 子代理执行过程：按需读取该 agent 的逐字转录（读盘、尾部窗口）。 */
  sessionWorkflowTranscript(
    sessionId: string,
    messageId: string,
    agentId: string,
  ): Promise<WorkflowAgentTranscript>;
  /** 会话后台任务台账快照（切会话/重连补拉；null = 会话无注册表或未知）。
   *  事件 `background.tasks` 只在变化时下发，故消费端必须另有此补拉通道。 */
  sessionBackgroundTasks(sessionId: string): Promise<BackgroundTaskSnapshot | null>;
  /** 就地改写落库的赛马结果卡（交付态翻案：人工放行后把卡从「未交付」改为
   *  「已交付（人工放行）」）。返回 true = 主进程确有该 raceId 的卡且已改写；
   *  false = 无卡（属首次交付，调用方走正常落库路径）。 */
  sessionRaceResultPatch(req: SessionRaceResultPatchRequest): Promise<boolean>;
  /** 全局搜索：跨会话搜索标题和消息内容。 */
  sessionSearch(req: SessionSearchRequest): Promise<SearchHit[]>;
  /** 导出单个会话为 Markdown（主进程弹保存对话框）。 */
  sessionExport(sessionId: string): Promise<SessionExportResult>;
  /** 导出单会话诊断日志包（消息 + 相关程序日志 + 环境/脱敏设置，问题反馈用）。 */
  sessionExportLogs(sessionId: string): Promise<SessionExportResult>;
  sessionFork(sessionId: string, opts?: { sidechat?: boolean }): Promise<SessionMeta>;
  /** 将活跃只读 Sidechat 分支转正为挂在原父会话下的正式 fork（保留原 Sidechat）。 */
  sessionPromoteSidechat(sidechatId: string, opId?: string): Promise<SessionMeta>;
  /** 切引擎预检（纯测量，无副作用）：先问一次，再决定是否弹决策框 / 换模型。 */
  sessionEngineSwitchPlan(sessionId: string, engine: EngineId, opts?: EngineSwitchOptions): Promise<EngineSwitchPlan>;
  /** 切引擎。opts.handover 缺省 = 全量交接；全量超出目标窗口时拒绝
   *（调用方须显式传 recent 档 —— 有损只能由用户选定）。 */
  sessionForkEngine(sessionId: string, engine: EngineId, opts?: EngineSwitchOptions): Promise<SessionMeta>;
  sessionCompact(sessionId: string): Promise<void>;
  /** 原生「继续生成」（空 prompt 续跑失败回合）。true = 引擎已受理并起跑；
   *  false = 该引擎不支持 / 当前不可续跑 —— 调用方回落发送文本「继续」。 */
  sessionContinue(sessionId: string): Promise<boolean>;
  /** 本会话所属工作区的影子 git 判拒状态（null = 未拒用）：行条可见性真源，
   *  切会话/重连后补拉（事件只在状态变化时下发）。 */
  sessionShadowRefusal(sessionId: string): Promise<ShadowRefusal | null>;
  /** 本会话 AI 编辑过的文件清单（含 +/- 行数与变更类型）。 */
  sessionChangesList(sessionId: string, opts?: ChangesListOptions): Promise<SessionChangeEntry[]>;
  /** 单文件编辑前/后内容（diff 视图）。 */
  sessionChangesDiff(sessionId: string, path: string): Promise<SessionChangeDiff>;
  /** 回退（默认只撤销本会话的改动，保留其他会话/手改）；path 省略 = 全部回退；
   *  force = 无视归因整文件恢复到基线；返回的 conflicts 可用 force 重试。 */
  sessionChangesRevert(sessionId: string, path?: string, force?: boolean): Promise<SessionRevertResult>;
  /** 接受：保留改动并停止跟踪（不动磁盘）；path 省略 = 全部接受。 */
  sessionChangesAccept(sessionId: string, path?: string): Promise<void>;
  /** 「撤销回退」入口可用性：上次回退实际还原的文件清单 + 快照时刻；null = 不可撤销。 */
  sessionChangesRevertSafety(sessionId: string): Promise<{ files: string[]; ts: number } | null>;
  /** 撤销上次回退：把上次还原的文件恢复到回退前内容并重新挂账（整文件覆盖式恢复，
   *  回退之后对该文件的新编辑会被顶替）；返回实际恢复的文件。 */
  sessionChangesUndoRevert(sessionId: string): Promise<string[]>;
  /** 回退到某提问将撤销的本会话文件清单 + 未归属变更计数；null = 该提问无快照（仅能移除消息）。 */
  sessionUndoPreview(sessionId: string, messageId: string): Promise<UndoPreview | null>;
  /** 只读查询某次提问对应首个已落账物理回合的文件变更清单（零 git subprocess）。 */
  sessionTurnChanges(sessionId: string, messageId: string): Promise<TurnChangesResult>;
  /** 只读批量返回本会话内「已落账且存在非 netNoop 文件变更」的提问 messageId 列表（零 git subprocess）。 */
  sessionTurnChangesSummary(sessionId: string): Promise<TurnChangesSummaryResult>;
  /** 只读读取某次提问对应物理回合中单文件的 before → after 快照正文。 */
  sessionTurnFileDiff(sessionId: string, messageId: string, path: string): Promise<TurnFileDiffResult>;
  /** 查询主进程权威消息库中是否存在指定消息 ID。用于区分「真正未落库」与
   * 「已落库但未回填回合号」——后者属于异常状态，应由根本性修复处理。 */
  sessionMessageExists(sessionId: string, messageId: string): Promise<boolean>;
  /** 执行回退：还原文件 + 截断消息 + 重置引擎上下文；返回被移除的提问供回填
   *（sentAsGoal 标记供回填时恢复目标模式 —— goal 提问重发仍走 setGoal 编辑语义）。 */
  sessionUndo(sessionId: string, messageId: string): Promise<{ text: string; attachments?: string[]; selections?: ChatSelection[]; sentAsGoal?: boolean; xagentDispatch?: XAgentDispatchSpec; sessionLinks?: SessionLinkDraftItem[] }>;
  /** Steer the in-flight turn; resolves false when not steerable.
   *  displayText = 回显/落库用的显示文本（选区信封等机器前缀不进气泡）；缺省 = text。 */
  sessionSteer(
    sessionId: string,
    text: string,
    attachments?: string[],
    messageId?: string,
    displayText?: string,
    selections?: ChatSelection[],
    xagentDispatch?: XAgentDispatchSpec,
    sessionLinks?: SessionLinkDraftItem[],
    bypassRaceHostLockKey?: string,
  ): Promise<boolean>;
  /** 撤回一条已被引擎受理、尚未消费的 steer（「引导中」撤回）。
   *  · `'cancelled'`  —— 已撤回（队列项保留在原位置，清 steering 标记后按普通排队项派发）；
   *  · `'consumed'`   —— 已进入当前回合，无法撤回（渲染层如实提示，不删除队列项）；
   *  · `'unsupported'`—— 该引擎无撤回通道（能力快照 steerCancel 为 false）；
   *  · `'unknown'`    —— 协议错误/超时等无法判定（按失败提示，不假装成功）。 */
  sessionCancelSteer(sessionId: string, messageId: string): Promise<SteerCancelResult>;
  /** Engine-native goal (codex thread/goal). 附件随 objective 上送（goal API 无附件载体，主进程转写/路径附注）。 */
  sessionGoalSet(
    sessionId: string,
    objective: string,
    attachments?: string[],
    userMessageId?: string,
    bypassRaceHostLockKey?: string,
  ): Promise<void>;
  sessionGoalControl(sessionId: string, action: GoalControlAction): Promise<void>;
  /** 原生 swarm 模式开关（kimi KAP agent_config.swarm_mode）。 */
  sessionSetSwarm(sessionId: string, active: boolean): Promise<void>;
  /** Antigravity 原生 Swarm 快照补拉与手动刷新（只读，不启动引擎进程）。 */
  sessionSwarmSnapshot(sessionId: string): Promise<SwarmSnapshot | null>;
  /** Antigravity 原生 Swarm 消息板全文（只读，不推进引擎已读游标）。 */
  sessionSwarmBoard(sessionId: string): Promise<SwarmBoardView>;
  /** 原生塔模式开关（kimi KAP agent_config.tower_mode / tower_base）。
   *  **错误原样透出**：塔按对话隔离，失败（实验开关未开 / 特性未装配 /
   *  非主 agent / 实例状态错主）由渲染层按类型化特征归因展示。 */
  sessionSetTower(sessionId: string, active: boolean, base?: string): Promise<void>;
  /** 塔快照补拉（会话水合 / 切会话 / 展开看板时）：状态类数据的补拉通道，
   *  缺它即「切会话/冷启动/重连后行条与看板丢失」。 */
  sessionTowerSnapshot(sessionId: string): Promise<TowerSnapshot | null>;
  /** 塔基准分支候选（开塔弹层的下拉数据源）。只读列举该会话工作目录所在仓库的
   *  **本地分支** + 当前分支；失败态经 `TowerBranchList.reason` 如实区分，
   *  **绝不谎报空列表**（那会让用户以为仓库干净，转而去别处找原因）。 */
  sessionTowerBranches(sessionId: string): Promise<TowerBranchList>;
  /** 塔收件箱（`.tower/comms/inbox/*.md` 的只读投影，最新在前）。
   *  **只读、绝不标已读** —— 引擎的已读水位线只由 `TowerInbox` 工具推进；
   *  本程序代读若顺手标已读会绕过 worker 的「未读未清不得 completed」闸门。 */
  sessionTowerInbox(sessionId: string): Promise<TowerInboxView>;
  sessionMarkRead(sessionId: string, opts?: MarkReadOptions): Promise<void>;
  /** 批量标记会话已读（单次落盘与完成态通知清读；保留 pending question/error 通知），返回本次实际处理的 sessionId 列表。 */
  sessionMarkReadBatch(sessionIds: string[], opts?: MarkReadOptions): Promise<string[] | void>;
  /** 归档/还原：归档仅从侧栏隐藏，数据与引擎会话全保留（区别于删除）。 */
  sessionSetArchived(sessionId: string, archived: boolean): Promise<void>;
  /** 置顶/取消置顶：置顶到侧栏「置顶对话」分组（纯展示态，不碰引擎进程）。 */
  sessionSetPinned(sessionId: string, pinned: boolean): Promise<void>;
  /** 锁定/解锁对话：锁定时禁止归档，必须解锁后才能归档（纯展示态，不碰引擎进程）。 */
  sessionSetLocked(sessionId: string, locked: boolean): Promise<void>;
  /** 新建命名工作区（同目录集合自动复用既有实体）。 */
  workspaceCreate(req: WorkspaceCreateRequest): Promise<WorkspaceCreateResult>;
  /** 重命名工作区实体；目录集合不可编辑。 */
  workspaceRename(id: string, name: string): Promise<WorkspaceCreateResult>;
  /** 从侧栏移除工作区实体；已绑定会话保留 workspaceRoots 快照继续工作。 */
  workspaceRemove(id: string): Promise<AppSettings>;
  /** 会话级工作区唯一变更入口（增删目录 / 切换 active / 绑定实体）。 */
  sessionWorkspaceUpdate(req: SessionWorkspaceUpdateRequest): Promise<SessionWorkspaceUpdateResult>;
  settingsGet(): Promise<AppSettings>;
  /** 写入设置。形态见 `SettingsWritePatch`：设置字段 + 增量命令字段
   *  （`*Delta` 由主进程对权威当前值合并后剥离，绝不落盘）。 */
  settingsSet(patch: SettingsWritePatch): Promise<AppSettings>;
  /** 桌面专属：弹出主进程原生警告确认框后，将 browserUse.automationLevel 提升为 'all'。 */
  browserAutomationConfirmAll(): Promise<AppSettings>;
  /** 当前生效的数据目录（app.getPath('userData')）。 */
  dataDirGet(): Promise<string>;
  /** 当前数据目录完整状态（含默认目录、指针与是否自定义，供设置页初始化「恢复默认」）。 */
  dataDirStatus(): Promise<DataDirStatus>;
  /** 设置数据目录指针（'' = 恢复默认）；目录不存在时下次启动自动创建。 */
  dataDirSet(path: string): Promise<DataDirResult>;
  /** 预览迁移目标（'' = 默认目录）：解析后路径 / 是否当前目录 / 是否非空。 */
  dataDirInspect(path: string): Promise<DataDirInspect>;
  /** 迁移前置检查：running 会话 / 进行中赛马 / 运行中定时任务计数。 */
  dataDirMigrateCheck(): Promise<DataDirMigrateCheck>;
  /** 把当前数据目录全量复制到新目录并写指针（'' = 迁回默认目录）；
   *  Chromium 缓存/锁文件跳过；主进程先拒绝有运行中任务的迁移。 */
  dataDirMigrate(path: string): Promise<DataDirMigrateResult>;
  /** 调度删除迁移后的原数据目录（写待删标记；实际删除在下次重启后执行，
   *  旧目录无 Chromium 句柄时进回收站才可靠）。 */
  dataDirRemoveOld(path: string): Promise<void>;
  /** 迁移完成后整 app 重启（relaunch + exit）。 */
  appRelaunch(): Promise<void>;
  /** 查询主进程版本与 Electron/Chromium/Node 运行环境信息。 */
  appInfoGet(): Promise<AppRuntimeInfo>;
  /** 应用更新状态快照（首帧拉取；之后由 `onAppUpdateState` 推送）。 */
  appUpdateGet(): Promise<AppUpdateState>;
  /** 手动检查更新（不受自动节流限制；失败原因经 `state.error` 结构化回传）。 */
  appUpdateCheck(): Promise<AppUpdateState>;
  /** 稍后提醒：24 小时内不再弹公告卡（标题栏徽标保留）。 */
  appUpdateSnooze(): Promise<AppUpdateState>;
  /** 收起公告卡（30 秒自动收起 / 手动关闭）：本版本不再弹，徽标保留。 */
  appUpdateHideCard(): Promise<AppUpdateState>;
  /** 跳过指定版本（传 null 恢复提醒）。 */
  appUpdateSkip(version: string | null): Promise<AppUpdateState>;
  /** 自动检查更新开关（仅打包版生效）。 */
  appUpdateSetAutoCheck(enabled: boolean): Promise<AppUpdateState>;
  /** 用系统浏览器打开下载链接（主进程校验 https + GitHub 域；不可信回 false）。 */
  appUpdateOpenDownload(url: string): Promise<boolean>;
  /** 用系统浏览器打开发布页。 */
  appUpdateOpenRelease(): Promise<boolean>;
  /** 订阅应用更新状态变更（主进程 → 渲染层单向推送）。 */
  onAppUpdateState(listener: (state: AppUpdateState) => void): () => void;
  /** 克制 Star 引导状态快照（首帧拉取，纯本地零网络）。 */
  starPromptGet(): Promise<StarPromptState>;
  /** 渲染层取得顶部槽位且可见无模态后向主进程申请临时展示令牌（仍不扣次）。 */
  starPromptClaimReveal(): Promise<StarPromptState>;
  /** 渲染层真实绘制卡片后回传展示令牌，主进程复核后正式递增展示次数并落盘。 */
  starPromptConfirmReveal(token: string): Promise<StarPromptState>;
  /** 用系统浏览器打开纯裸 GitHub 仓库页并标记 starred 终态（浮卡与关于页共用）。 */
  starPromptOpen(): Promise<{ ok: boolean; state: StarPromptState }>;
  /** 稍后再说：进入 30 天 + 20 轮冷却（达到 2 次硬上限时转永久静默）。 */
  starPromptSnooze(): Promise<StarPromptState>;
  /** 不再提示：进入永久静默终态。 */
  starPromptDismiss(): Promise<StarPromptState>;
  /** 收起卡片（20 秒自动收起 / 点击关闭）：按冷却或硬上限收敛。 */
  starPromptHideCard(): Promise<StarPromptState>;
  /** 订阅 Star 引导状态变更（主进程 → 渲染层单向推送）。 */
  onStarPromptState(listener: (state: StarPromptState) => void): () => void;
  /** 订阅托盘「新建会话」动作。 */
  onAppNewChat(listener: () => void): () => void;
  /** 开机自启状态查询（打包版 Windows/macOS/Linux 才支持）。 */
  appLoginItemGet(): Promise<LoginItemStatus>;
  /** 设置开机自启；返回设置后的状态。 */
  appLoginItemSet(enabled: boolean): Promise<LoginItemStatus>;
  /** Windows 资源管理器右键菜单状态查询。 */
  appContextMenuGet(): Promise<ContextMenuStatus>;
  /** 设置/切换 Windows 资源管理器右键菜单；返回最新状态。 */
  appContextMenuSet(enabled: boolean): Promise<ContextMenuStatus>;
  /** 订阅外部通过右键菜单或命令行打开项目文件夹事件；返回退订函数。 */
  onAppOpenExternalFolder(listener: (delivery: ExternalFolderDelivery) => void): () => void;
  /** macOS 登录 shell 环境水合完成（用于刷新首轮 CLI 探测快照）。 */
  onDarwinLoginEnvReady(listener: (result: { applied: boolean }) => void): () => void;
  onWebChromeLocale(listener: (lang: 'zh' | 'en') => void): () => void;
  /** 当前全局缩放（0.75–1.5，1 = 100%）。 */
  appZoomGet(): Promise<number>;
  /** 设置全局缩放并广播到所有窗口。 */
  appZoomSet(factor: number): Promise<number>;
  /** 主进程 process.platform 直传 —— 渲染层平台分流（自绘三键仅 Linux）的唯一真源。 */
  platform: DesktopPlatform;
  /** 自绘窗口控制（Linux 红绿灯三键；win32/darwin 走原生 WCO，不调用）。 */
  windowMinimize(): Promise<void>;
  windowToggleMaximize(): Promise<void>;
  windowClose(): Promise<void>;
  /** 当前窗口 chrome 状态（自绘三键挂载时取初值）。 */
  windowChromeState(): Promise<WindowChromeState>;
  /** 订阅窗口 chrome 状态变化（聚焦 / 最大化）；返回退订函数。 */
  onWindowChromeStateChanged(listener: (state: WindowChromeState) => void): () => void;
  /** 订阅数据目录迁移进度推送；返回退订函数。 */
  onDataDirMigrateProgress(listener: (p: DataDirMigrateProgress) => void): () => void;
  /** 数据目录分类占用统计（主进程带缓存；force = 重新扫描）。 */
  storageUsageGet(force?: boolean): Promise<StorageUsage>;
  /** 清理孤儿影子仓库 + 陈旧 tmp_pack 垃圾（不影响任何会话回退）。 */
  storageShadowClean(): Promise<ShadowCleanResult>;
  /** 压缩影子快照库（安全 gc：台账 hash 落成 refs 后 gc --prune=now）。 */
  storageShadowGc(): Promise<ShadowGcResult | null>;
  /** 立即清理全部已归档会话的影子快照（不删会话与消息，释放归档历史回退基线）。 */
  storageShadowPruneArchived(): Promise<ShadowGcResult | null>;
  /** 列出各影子仓库体积与归属明细（按体积降序）。 */
  storageShadowRepos(): Promise<ShadowRepoInfo[]>;
  /** 按目录名手动删除指定影子仓库（释放该工作区全部历史快照，不影响真实工作区文件）。 */
  storageShadowDestroyRepo(name: string): Promise<{ freedBytes: number }>;
  /** AI 生成会话标题（主进程调用设置里的 OpenAI 兼容接口）；
   *  未配置/失败返回 null，渲染层回退截取式标题。 */
  titleGenerate(text: string): Promise<string | null>;
  /** AI 解读审批弹窗中的危险脚本/命令用途与风险；未配置/失败返回 null。 */
  scriptExplain(params: { script: string; title?: string }): Promise<ScriptExplanation | null>;
  /** 用量统计：主进程扫描各会话 turn_end 统计行（含删除/回退台账）按时间桶聚合，
   *  提问次数按提问发起时刻入桶。 */
  usageStats(query: UsageStatsQuery): Promise<UsageStatsResult>;
  /** 单个会话累计估算费用：与 usageStats 同费率口径；fork / 切引擎复制的
   *  历史 turn_end 行一并计入，因此历史费用不会丢。 */
  sessionUsageCost(sessionId: string): Promise<SessionUsageCost>;
  /** 按渲染层给出的 turn_end 快照批量计算单条回答费用（费率原币）；
   *  与 usageStats 同费率表/归一/错峰口径，但不依赖消息文件落盘时序。 */
  turnUsageCosts(sessionId: string, turns: TurnUsageCostRequest[]): Promise<TurnUsageCost[]>;
  /** 供应商余量/余额（kimi/minimax token plan、deepseek 余额）；只返回
   *  本地配置里探到 key 的供应商，主进程代查带缓存（force = 跳过缓存）。 */
  providerQuota(force?: boolean): Promise<ProviderQuotaInfo[]>;
  /** 当前生效费率表（含来源标记 user/online/builtin）— 设置页费率管理用。 */
  pricingTable(): Promise<PricingSourceEntry[]>;
  /** 在线费率表刷新状态（更新于何时 / 在线条目数 / 是否在刷新 / 上次失败摘要）。
   *  自动刷新只有「启动后台 + 7 天节流」一条路，用户看到费用 `—` 时无从判断是
   *  「模型上游无价」还是「本机缓存旧」—— 故把现状与刷新入口一并给出。 */
  pricingStatus(): Promise<PricingRefreshStatus>;
  /** 手动刷新在线费率表（跳过 7 天节流，单飞）；返回刷新后的状态。 */
  pricingRefresh(): Promise<PricingRefreshStatus>;
  /** 非工作日日历状态（法定节假日/调休补班的收录年份与降级态）— 设置页费率面板。
   *  取不到数据时 currentYearReady=false，此时「非工作日全天谷价」按只认周末降级。 */
  holidayCalendarStatus(): Promise<HolidayCalendarStatus>;
  /** 手动刷新非工作日日历（跳过节流）；返回刷新后的状态。 */
  holidayCalendarRefresh(): Promise<HolidayCalendarStatus>;
  /** CLI 配置只读快照（~/.kimi-code、~/.codex 及各引擎 CLI 探测）。
   *  force = 跳过主进程短 TTL 缓存；选择器展开等非显式场景不传。 */
  engineConfigsGet(force?: boolean, opts?: { tier?: 'fast' | 'full' }): Promise<EngineConfigsSnapshot>;
  /** Display-Only 模型名展示兜底快照（绝不进入模型选项枚举或可用性判定）。 */
  engineBootstrapDisplayGet(): Promise<Readonly<Record<string, import('./bootstrapDisplay').BootstrapDisplayEntry>>>;
  /** Claude ProposeSkills 能力探针（force = 跳过缓存重新检测；设置页开关用）。 */
  claudeSkillProposalsProbe(force?: boolean): Promise<ClaudeSkillProposalsProbeResult>;
  /** 引擎 CLI 版本检测：逐引擎 current/latest/状态/锚定路径/可升级判定。
   *  force = 跳过 registry 短 TTL 缓存（显式「检查更新」）。 */
  engineCliVersionsGet(force?: boolean): Promise<EngineCliVersionsSnapshot>;
  /** 一键升级某个引擎的 CLI。主进程重新解析升级目标（不信任渲染层回传）；
   *  引擎忙时**入队等空闲**（返回 queued: true），不打断在跑的回合。 */
  engineCliUpdate(
    engine: EngineId,
    options?: { allowUncertified?: boolean },
  ): Promise<EngineCliUpdateResult>;
  /** 一键回退某个引擎的 CLI 到主进程允许的历史版本（上次升级前版本或最近实测基线）。
   *  引擎忙时同样入队等空闲。 */
  engineCliRollback(engine: EngineId, targetVersion: string): Promise<EngineCliUpdateResult>;
  /** 取消排队中的升级，或中止正在进行的升级。返回是否确有动作被取消。 */
  engineCliUpdateCancel(engine: EngineId): Promise<boolean>;
  /** 订阅排队升级的终态（主进程在回合收尾后自动执行完推送）。 */
  onEngineCliUpdateDone(listener: (result: EngineCliUpdateResult) => void): () => void;
  /** 订阅升级实时进度（节流后推送；无进度可观测时不推）。 */
  onEngineCliUpdateProgress(listener: (progress: EngineCliUpdateProgress) => void): () => void;
  /** opencode 模型目录（主进程代理 /config/providers，按需启动 server）。 */
  opencodeCatalogGet(force?: boolean): Promise<OpencodeCatalog>;
  /** 订阅 opencode 目录更新（异步 provider 发现或外部凭据同步重启后主进程推全量）。 */
  onOpencodeCatalogUpdated(listener: (catalog: OpencodeCatalog) => void): () => void;
  /** 读取 opencode `/api/integration` 连接只读快照（不含密钥；不单独起服）。 */
  opencodeIntegrationsGet(refresh?: boolean): Promise<OpencodeIntegrationsSnapshot>;
  /** 订阅 opencode 连接快照更新（OAuth 凭据变更 / needs_auth / 待重启提示）。 */
  onOpencodeIntegrationsUpdated(listener: (snapshot: OpencodeIntegrationsSnapshot) => void): () => void;
  /** omp 模型目录（主进程代理 `omp models --json`，带缓存）。 */
  ompCatalogGet(force?: boolean): Promise<OmpCatalog>;
  /** dsh 模型目录（主进程代理 `session/modelCatalog`，按 server 代次缓存 + 失效信号重拉）。 */
  dshCatalogGet(force?: boolean): Promise<DshCatalog>;
  /** Kimi KAP 运行时模型目录；config 未声明的模型也由主进程补充。 */
  kimiCatalogGet(force?: boolean): Promise<KimiCatalogModel[]>;
  /** Pi 模型目录：主进程缓存命中直接返回；无活会话时起一次性只读 RPC 探针
   *  （临时 cwd、no-session/no-extensions/no-mcp/no-tools）。force = 显式刷新。 */
  piCatalogGet(force?: boolean): Promise<PiCatalogSnapshot>;
  /** 按 Codex Provider ID 异步发现可用模型目录（纯发现态，不改动全局配置或会话）。 */
  codexProviderCatalog(providerId: string, opts?: { force?: boolean }): Promise<import('./codexProvider').CodexProviderCatalog>;
  /** 读取主进程当前配置版本下已缓存的 Codex Provider 目录（不触发新探测）。 */
  codexProviderCatalogsGet(): Promise<import('./codexProvider').CodexProviderCatalog[]>;
  /** Antigravity ACP 模型目录：不传 slot 返回跨账号池级总集（供跨引擎选型），传数字或 `'active'` 返回对应单槽目录（供对话内模型选择器）。 */
  antigravityCatalogGet(force?: boolean, slot?: number | 'active'): Promise<AntigravityCatalogSnapshot>;
  antigravityAccountsGet(refresh?: boolean, prioritySlot?: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot>;
  antigravityAccountRefresh(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot>;
  onAntigravityAccountsUpdated(listener: (snapshot: AntigravityAccountPoolSnapshot) => void): () => void;
  antigravityAccountAdd(): Promise<AntigravityAccountPoolSnapshot>;
  antigravityAccountRemove(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot>;
  antigravityAccountSelect(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot>;
  antigravityAccountSkipAutoSwitch(slot: AntigravityAccountSlotId, skip: boolean): Promise<AntigravityAccountPoolSnapshot>;
  antigravityAccountLogin(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot>;
  antigravityAccountAuthSubmit(slot: AntigravityAccountSlotId, input: string): Promise<AntigravityAccountPoolSnapshot>;
  antigravityAccountLoginCancel(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot>;
  antigravityAccountLogout(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot>;
  antigravityWarmupStatus(): Promise<AntigravityWarmupStatus>;
  antigravityWarmupRun(slots?: AntigravityAccountSlotId[]): Promise<AntigravityWarmupStatus>;
  onAntigravityWarmupUpdated(listener: (status: AntigravityWarmupStatus) => void): () => void;
  /** 订阅 dsh 目录更新（provider 注册落位 / 用户改 dsh 配置 → 主进程重拉后推全量）。 */
  onDshCatalogUpdated(listener: (catalog: DshCatalog) => void): () => void;
  /** omp 当前 session 账号的 Claude 系列余量（_omp/usage ext method；force 跳缓存）。 */
  ompQuota(force?: boolean): Promise<OmpQuota>;
  /** Push the resolved appearance to main so the native title bar matches. */
  themeSync(appearance: WindowAppearance): Promise<void>;
  /** Query authoritative OS dark/light state from main `nativeTheme`. */
  systemThemeGet(): Promise<boolean>;
  /** Subscribe to OS dark/light appearance changes pushed from main `nativeTheme`. */
  onSystemThemeChanged(listener: (dark: boolean) => void): () => void;
  /** 任务栏角标（Windows overlay icon）：dataUrl = renderer 画好的角标图；
   *  null = 清除。「等你处理」数量变化时由 App 侧推送。 */
  badgeSet(dataUrl: string | null, description: string): Promise<void>;
  cronList(): Promise<CronTask[]>;
  cronSave(task: CronTask): Promise<CronTask[]>;
  cronDelete(id: string): Promise<CronTask[]>;
  /** onlySessionIds：仅重跑指定目标（多目标任务「重试失败项」用）。 */
  cronRunNow(id: string, onlySessionIds?: string[]): Promise<void>;
  /** 多目标批量任务的运行台账（firedAt 倒序，可带 taskId 过滤）。 */
  cronRunsList(taskId?: string): Promise<CronRun[]>;
  /** 温和取消进行中的 run：不杀在途回合，未派发项记 canceled。 */
  cronCancelRun(runId: string): Promise<void>;
  /** 「定时任务去向」rail 表态：move=跟随迁移 / copy=复制 / keep=保持原样。 */
  cronRailAct(sessionId: string, decision: CronRailDecision): Promise<CronRailActResult>;
  /** 定时任务列表变更推送（主进程侧触发消耗/自动停用删除、远程编辑等）→ 携带全量列表，返回取消订阅函数。 */
  onCronChanged(listener: (tasks: CronTask[]) => void): () => void;
  /** 多目标运行台账变更推送 → 携带全量 runs，返回取消订阅函数。 */
  onCronRunsChanged(listener: (runs: CronRun[]) => void): () => void;
  /** 设置变更推送（手机端改公开设置、主进程直写等非渲染层来源）→ 携带全量设置，返回取消订阅函数。 */
  onSettingsChanged(listener: (settings: AppSettings) => void): () => void;
  /** 子代理配置生效进度推送：codex/omp 需挂起引擎才生效，pending = 还在跑、
   *  挂起后会生效的会话数（0 = 已生效）。渲染层据此显示一行状态，返回取消订阅函数。 */
  onSubagentApplyStatus(listener: (status: SubagentApplyStatus) => void): () => void;
  dialogPickFolder(): Promise<string | null>;
  /** 目录只读浏览（盘符/子目录，内置目录选择器用）。
   *  缺省 path = 「起始位置」设置的默认起点（主目录 / 根层）；'' = 显式回根层（「此电脑」按钮）。 */
  fsBrowse(path?: string): Promise<RemoteFsListing>;
  fsTree(root: string, sub?: string): Promise<FsNode[]>;
  /** 工作区文本搜索：主进程递归扫描（跳过 IGNORED / symlink / 二进制 / 超大文件）。 */
  fsSearch(root: string, req?: FsSearchRequest): Promise<FsSearchResult>;
  /** 工作区文本替换：只替换点名文件，逐文件回执（失败的不会拖垮其余文件）。 */
  fsReplace(root: string, req: FsReplaceRequest): Promise<FsReplaceResult>;
  /** full = true 时忽略 2MB 预览上限读全量（进入编辑态用，防截断草稿覆盖大文件）。
   *  默认（预览）读由主进程统一定口径：≤2MB 整篇读，>2MB 只回前 2MB 并置 truncated。 */
  fsRead(path: string, full?: boolean): Promise<FileContent>;
  fsWrite(path: string, text: string, root: string): Promise<void>;
  fsGitStatus(root: string): Promise<GitStatusWithIgnored>;
  /** 取文件相对 HEAD 的基准内容 + 变更状态（编辑器行级标记用）。 */
  gitBaseContent(root: string, path: string): Promise<GitBaseContent>;
  /** 将拖入的外部文件/文件夹拷贝进工作区根目录；返回成功个数。 */
  fsImport(root: string, srcPaths: string[]): Promise<number>;
  /** 路径是否目录（拖放到输入框时区分文件夹/文件引用）。 */
  fsIsDir(path: string): Promise<boolean>;
  /** 文件是否仍存在于磁盘 —— 已打开文件的失效探针（删除/重命名后预览与编辑态
   *  据此失效）。与 fsIsDir 不同：目录/文件都回 true；权限/网络盘错误照常 reject，
   *  调用方须把「reject」当「无法确认」而非「已删除」。 */
  fsExists(path: string): Promise<boolean>;
  /** 声明本窗口当前需要监视的文件集（覆盖式，传空数组即全部摘除）。
   *
   *  已打开文件被**外部**改盘（后台引擎、终端、外部编辑器）时经 `onFsFileChanged`
   *  推送，预览据此重读正文并重取 git 基准 —— 不再需要关掉文件重开。
   *  主进程按父目录共享 watcher、按 stat 指纹二次确认、尾沿去抖后推送。 */
  fsWatch(paths: string[]): Promise<void>;
  /** 被监视文件的外部变更推送（去抖后批量），返回取消订阅函数。 */
  onFsFileChanged(listener: (paths: string[]) => void): () => void;
  /** AI 提及的路径 → 会话全部工作区根内真实存在的文件绝对路径（相对路径先按各根
   *  直拼/根基名亲和，再全树模糊定位；同名歧义返回 null）；找不到返回 null。 */
  fsResolve(sessionId: string, rawPath: string): Promise<string | null>;
  /** Rename/move a file or directory within the workspace boundary. */
  fsRename(root: string, oldPath: string, newName: string): Promise<string>;
  /** Move a file or directory to another directory within the workspace boundary. Returns the new absolute path. */
  fsMove(root: string, oldPath: string, destDir: string): Promise<string>;
  /** Copy a file or directory into another directory within the workspace boundary. Returns the new absolute path. */
  fsCopy(root: string, oldPath: string, destDir: string): Promise<string>;
  /** Delete a file or directory within the workspace boundary. Returns true if deleted. */
  fsDelete(root: string, path: string): Promise<boolean>;
  /** Create a new file or folder under parentDir within the workspace boundary. Returns the new absolute path. */
  fsCreate(root: string, parentDir: string, name: string, kind: FsCreateKind): Promise<string>;
  openIn(target: OpenTarget, path: string): Promise<void>;
  /** 探测「外部打开」目标程序的本机可用性（VS Code / Cursor / Antigravity / Git Bash）；进程级缓存。 */
  openersDetect(force?: boolean): Promise<OpenerAvailability>;
  /** 粘贴/拖拽的二进制写临时文件，返回绝对路径（图片附件）。 */
  attachmentSaveTemp(bytes: Uint8Array, ext: string): Promise<string>;
  /** 读图片附件为 data URL（缩略图展示）；非图片/读取失败返回 null。 */
  attachmentDataUrl(path: string): Promise<string | null>;
  /** 斜线命令候选：扫描引擎全局 + 项目级 skills/commands（输入 / 唤起补全菜单）。 */
  slashList(req: SlashListRequest): Promise<SlashItem[]>;
  // --- 统一扩展管理（skill / MCP 注册表；新会话生效，不做热重载） ---
  /** 注册表非法条目丢弃计数（设置页计数提示）。 */
  extensionRegistryDropped(): Promise<RegistryDroppedCount>;
  /** 从引擎配置只读导入 MCP server（codex ~/.codex/config.toml / claude
   *  ~/.claude.json）；解析失败条目跳过计数，源文件永不写回。 */
  mcpImportEngine(engine: 'codex' | 'claude'): Promise<McpImportResult>;
  /** 测试 MCP 服务器连通性（initialize + tools/list），并把结果写回注册表条目。 */
  mcpTest(entry: McpServerEntry): Promise<McpTestResult>;
  /** 托管 skill 列表 + 运行态（copy 投影漂移 / 托管目录缺失）。 */
  skillState(): Promise<SkillStateItem[]>;
  /** 发现 skill：引擎目录扫描结果中未托管的项（只读展示，可接管）。 */
  skillDiscovered(): Promise<SlashItem[]>;
  /** 从本地目录安装托管 skill；path 省略时主进程弹目录选择框。 */
  skillInstall(path?: string): Promise<SkillInstallResult>;
  /** 更新名称/描述（改名会先移除全部投影、改目录名后重建）。 */
  skillUpdateMeta(id: string, patch: { name?: string; description?: string }): Promise<SkillOpResult>;
  /** 启停投影目标：启用 = 投影（symlink 优先 copy 回退）；禁用 = 移除我方投影。 */
  skillSetTarget(id: string, target: SkillTargetId, enabled: boolean): Promise<SkillOpResult>;
  /** 冲突三选：重命名安装 / 接管现有 / 取消。 */
  skillResolveConflict(id: string, target: SkillTargetId, action: SkillConflictAction, newName?: string): Promise<SkillOpResult>;
  /** 删除托管 skill：移除全部投影 + 删托管目录 + 删注册表条目。 */
  skillDelete(id: string): Promise<SkillOpResult>;
  /** 接管发现 skill：复制进托管目录转为受管（引擎目录里的原目录不动）。 */
  skillAdopt(path: string): Promise<SkillInstallResult>;
  /** 一键重投影（copy 漂移修复）；target 省略 = 该 skill 全部已启用目标。 */
  skillReproject(id: string, target?: SkillTargetId): Promise<SkillOpResult>;
  /** 清理全部投影：按 projections 清单逐一 origin 校验后删除；幂等可重建。 */
  skillCleanupAll(): Promise<{ ok: boolean; removed: number; error?: string }>;
  /** 保存 Claude `ProposeSkills` 提案：主进程按 messageId 回读权威消息并落盘，
   *  渲染层传入的提案正文不被信任。 */
  skillProposalSave(req: SkillProposalSaveRequest): Promise<SkillProposalSaveResult>;
  /** 查询技能提案当前保存状态（只读）：主进程按目标文件 hash 判定
   *  ready/saved/drifted/conflict/unsupported/unknown，渲染层只展示。 */
  skillProposalStatus(req: SkillProposalStatusRequest): Promise<SkillProposalStatusResult>;
  /** 面板内嵌终端：确保会话 shell 存在（cwd = 会话目录）；
   *  返回回放缓存（原始输出截尾），供重建 xterm 滚动历史。
   *  owner = 所属会话 id（登记归属，手机端只读查看桌面终端按它分组）。 */
  terminalCreate(id: string, cwd: string, owner?: string): Promise<string>;
  /** renderer 键入 → shell stdin。 */
  terminalInput(id: string, data: string): Promise<void>;
  /** 终端尺寸变化（xterm fit → PTY resize）。 */
  terminalResize(id: string, cols: number, rows: number): Promise<void>;
  /** 关闭会话 shell（会话删除时）。 */
  terminalDispose(id: string): Promise<void>;
  /** 订阅 shell 输出流（main → renderer）。 */
  onTerminalData(listener: (payload: { id: string; data: string }) => void): () => void;
  // --- 受管浏览器（browser use；settings.browserUse 开启后可用） ---
  /** 查询受管浏览器面板状态（status/页面/截图/动作历史）。 */
  browserGetState(): Promise<BrowserPanelState>;
  /** 懒启动受管 Chrome（独立 user-data-dir；幂等），返回最新状态。 */
  browserEnsure(): Promise<BrowserPanelState>;
  /** 停止受管 Chrome 并释放调试端口。 */
  browserStop(): Promise<void>;
  /** 只读查看某会话当前/指定浏览器页面（仅 builtin 模式；不改 Agent 动作目标绑定）。 */
  browserRevealSessionPage(sessionId: string, pageId?: string): Promise<BrowserRevealResult>;
  /** 订阅受管浏览器状态全量推送（main → renderer）。 */
  onBrowserEvent(listener: (state: BrowserPanelState) => void): () => void;
  // --- 受管桌面（computer use；settings.computerUse 开启后可用） ---
  /** 查询受管桌面面板状态（status/锁屏/截图/动作历史）。 */
  computerGetState(): Promise<ComputerPanelState>;
  /** 懒启动 computer use 侧车（UIA + SendInput；幂等），返回最新状态。 */
  computerEnsure(): Promise<ComputerPanelState>;
  /** 停止 computer use 侧车进程。 */
  computerStop(): Promise<void>;
  /** 订阅受管桌面状态全量推送（main → renderer）。 */
  onComputerEvent(listener: (state: ComputerPanelState) => void): () => void;
  // --- 内置浏览器（WebContentsView dock + 页面批注；按 sessionId 分桶） ---
  /** 确保会话视图存在并（可选）导航；已有组时开新页签（不覆盖已有页签），超限返回 tab-limit。 */
  webOpen(sessionId: string, url?: string): Promise<WebTabOpenResult | void>;
  /** 销毁会话视图（render 进程立即释放）。 */
  webClose(sessionId: string): Promise<void>;
  webNavigate(sessionId: string, url: string): Promise<WebWriteAck | void>;
  /** 新建 tab 并激活（url 缺省 = 空白 tab 等地址栏输入；受 tabLimit 上限约束）。 */
  webTabNew(sessionId: string, url?: string): Promise<WebTabOpenResult | void>;
  /** 关闭指定 tab（关活动 tab 先切相邻；最后一个 = 视图回 off）。 */
  webTabClose(sessionId: string, tabId: string): Promise<WebWriteAck | void>;
  /** 激活 tab（冻结 tab 惰性重建 view 并加载记录 URL）。 */
  webTabActivate(sessionId: string, tabId: string): Promise<WebWriteAck | void>;
  /** 冻结/解冻 tab（冻结 = 销毁 view 保留条目记 url/title；解冻 = 激活重建）。 */
  webTabFreeze(sessionId: string, tabId: string, frozen: boolean): Promise<WebWriteAck | void>;
  webGoBack(sessionId: string): Promise<WebWriteAck | void>;
  webGoForward(sessionId: string): Promise<WebWriteAck | void>;
  /** hard = reloadIgnoringCache（Service Worker 陈旧缓存的解药）。 */
  webReload(sessionId: string, hard?: boolean): Promise<WebWriteAck | void>;
  /** 布局同步通道：占位 div 的 rect（DIP，主窗客户区坐标系）；null = 隐藏（overlay 打开/切会话）。 */
  webSetBounds(sessionId: string, rect: { x: number; y: number; width: number; height: number } | null): Promise<void>;
  /** 隐藏前瞬时冻帧截图兜底（120ms 内捕获并顺带归零视图；超时/失败回 null 由渲染层退回文字提示）。 */
  webFreezeFrame(sessionId: string): Promise<string | null>;
  webGetState(sessionId: string): Promise<WebViewState>;
  webSetViewport(sessionId: string, preset: WebViewportPreset): Promise<void>;
  webOpenDevtools(sessionId: string): Promise<void>;
  /** DevTools 停靠位置（bottom / right / detach；left Electron 不支持）。 */
  webSetDevtoolsMode(sessionId: string, mode: 'bottom' | 'right' | 'detach'): Promise<void>;
  /** 弹出 DevTools 位置选择菜单（原生 Menu，避免被 WCV airspace 遮挡）。 */
  webDevtoolsModeMenu(sessionId: string): Promise<void>;
  /** 批注模式开关（CDP 注入层激活/退出）。 */
  webAnnotate(sessionId: string, active: boolean): Promise<void>;
  /** 批注清单权威快照（SSOT 在主进程；挂载/切会话时拉齐）。 */
  webAnnotationsSnapshot(sessionId: string): Promise<WebAnnotation[]>;
  /** 编辑清单中一条批注指令（同步主进程 + Shadow DOM + 主窗）。 */
  webAnnotationUpdate(sessionId: string, annotationId: string, instruction: string): Promise<void>;
  /** 删除清单中一条批注。 */
  webAnnotationRemove(sessionId: string, annotationId: string): Promise<void>;
  /** 清空当前会话待发送批注清单（传 ids 时仅精确移除指定条目，保留期间新收集的批注）。 */
  webAnnotationClear(sessionId: string, ids?: string[]): Promise<void>;
  /** 展开/收起当前页 Shadow DOM 批注清单浮层（非 HTTP/注入不可用页回退聚焦主窗网页面板）。 */
  webAnnotateListToggle(sessionId: string): Promise<void>;
  /** 操作录制开关（`pause` 三态：undefined = 起/停，true/false = 暂停/继续）。 */
  webRecord(sessionId: string, active: boolean, pause?: boolean): Promise<void>;
  /** 录制权威快照（切会话/面板重挂时恢复清单）。 */
  webRecordSnapshot(sessionId: string, tabId?: string, epoch?: number): Promise<WebRecordingSnapshot>;
  /** 清空录制清单（丢弃 / 交付后）。keepCrops = 交付确认（裁图脱离登记永久保留）。 */
  webRecordClear(sessionId: string, keepCrops?: boolean, tabId?: string, epoch?: number): Promise<void>;
  /** 摘除单步（主进程权威清单；镜像同调，防快照拉齐时复活）。 */
  webRecordRemoveStep(sessionId: string, stepId: string, tabId?: string, epoch?: number): Promise<void>;
  /** 上/下移单步（delta = ±1；交付顺序以主进程清单为准）。 */
  webRecordMoveStep(sessionId: string, stepId: string, delta: number, tabId?: string, epoch?: number): Promise<void>;
  /** 交付前给选中步骤补齐全分辨率裁图（仅在真要发送时调用）；返回**全量**权威清单
   *  （stepIds 只决定补图范围，未请求的步骤原样带回，避免无 box 步骤在交付时消失）
   *  以及本轮**交付证据**（console/网络计数 + 每步 `effect`，随消息输出）。 */
  webRecordAttach(sessionId: string, stepIds: string[], includeNetwork?: boolean, tabId?: string, epoch?: number): Promise<WebRecordingAttachResult>;
  /** 弹出窗工具条「复核录制」：复核层住在主窗面板（页面不回嵌），经 webShortcut 转发。 */
  webRecordReview(sessionId: string): Promise<void>;
  /** 合并发送前逐条探活：selector 在 live DOM 是否仍命中。 */
  webAnnotateProbe(sessionId: string, selector: string, framePath?: string[], shadowPath?: string[]): Promise<boolean>;
  /** 验收闭环「复验」（§5.6）：活动 tab 重裁当前元素/区域图（external 禁 JS 退化为原 box 纯截图）。 */
  webRecapture(req: WebRecaptureRequest): Promise<WebRecaptureResult>;
  /** 一键反馈报错：当前页面（或指定 epoch+tabId）上下文 + console/网络错误缓冲快照（无视图或已跨代返回 null）。 */
  webErrorReport(sessionId: string, tabId?: string, epoch?: number): Promise<WebErrorReport | null>;
  /** 弹出/回嵌切换（V1b）；title = 弹出窗口标题（对话名 + cwd，渲染层拼好传入）。 */
  webPopToggle(sessionId: string, title?: string): Promise<void>;
  /** 弹出窗置顶 pin 切换（V1.5；内存态存 BrowserWindow 实例，默认关、关窗即丢）。返回切换后的置顶态。 */
  webPopupPin(sessionId: string): Promise<boolean>;
  /** 把弹出的独立窗口唤回前台（最小化的先恢复；未弹出/窗口已销毁静默 no-op）。 */
  webPopupFocus(sessionId: string): Promise<void>;
  /** 证书错误页「信任此站点」：host+fingerprint 写入白名单并重载。 */
  webTrustCert(sessionId: string): Promise<void>;
  /** 清理本工程 partition 数据（keepCookies=true 保留登录态）。 */
  webClearData(sessionId: string, keepCookies: boolean): Promise<void>;
  /** 清理全部内置浏览器 partition 数据（设置页入口；roots/sessionIds 由渲染层按会话列表
   *  上送，主进程按命名规则复原 partition——含没有存活视图的存量分区）。 */
  webClearAllData(req: { roots: string[]; sessionIds: string[]; keepCookies: boolean }): Promise<void>;
  /** 会话列表对账：销毁已删除/归档会话的视图（渲染层 sessions 变化时调用）。 */
  webSyncSessions(list: WebSessionInfo[]): Promise<void>;
  /** URL 池写入（终端链接/手动打开；主进程剥离 query/hash 后落盘）。 */
  webUrlSeen(root: string, url: string, sessionId?: string): Promise<void>;
  webUrlPool(root: string): Promise<WebUrlPoolEntry[]>;
  /** 删除地址栏历史 URL（悬浮删除按钮）；返回删除后的列表。 */
  webUrlRemove(root: string, url: string): Promise<WebUrlPoolEntry[]>;
  /** 探活：dev server 是否仍在（~1.5s 超时；失败 = 标灰提示）。 */
  webUrlProbe(url: string): Promise<boolean>;
  // --- Chrome 数据导入 / 内置浏览器书签 ---
  /** 枚举本机可导入的 Chrome/Edge profiles（Default / Profile N）。 */
  webChromeProfiles(): Promise<WebChromeProfile[]>;
  /** 一次性显式导入；历史与书签独立，单项失败不阻断另一项。 */
  webChromeImport(req: WebChromeImportRequest): Promise<WebChromeImportResult>;
  /** 已导入的 Chrome 历史建议（全局，按最近访问排序）。 */
  webChromeHistory(): Promise<WebChromeHistoryEntry[]>;
  webChromeHistoryRemove(url: string): Promise<WebChromeHistoryEntry[]>;
  /** 书签列表（全局；用户星标 + Chrome 导入）。 */
  webBookmarkList(): Promise<WebBookmark[]>;
  webBookmarkAdd(url: string, title: string): Promise<WebBookmark[]>;
  webBookmarkRemove(id: string): Promise<WebBookmark[]>;
  /** 书签全量权威快照（含文件夹树与显示状态）。 */
  webBookmarkSnapshot(): Promise<WebBookmarkSnapshot>;
  webBookmarkCreate(input: WebBookmarkCreateInput): Promise<WebBookmarkMutationResult>;
  webBookmarkUpdate(input: WebBookmarkUpdateInput): Promise<WebBookmarkMutationResult>;
  webBookmarkDelete(id: string): Promise<WebBookmarkMutationResult>;
  webBookmarkFolderCreate(input: WebBookmarkFolderCreateInput): Promise<WebBookmarkMutationResult>;
  webBookmarkFolderUpdate(input: WebBookmarkFolderUpdateInput): Promise<WebBookmarkMutationResult>;
  webBookmarkFolderDelete(id: string): Promise<WebBookmarkMutationResult>;
  webBookmarkMove(input: WebBookmarkMoveInput): Promise<WebBookmarkMutationResult>;
  webBookmarkSetBarVisible(visible: boolean): Promise<WebBookmarkSnapshot>;
  webBookmarkOpenAll(sessionId: string, folderId: string): Promise<{ opened: number; total: number }>;
  webBookmarkExportHtml(): Promise<WebBookmarkHtmlExportResult>;
  webBookmarkImportHtml(): Promise<WebBookmarkHtmlImportResult>;
  webPopupOverlay(sessionId: string, open: boolean): Promise<void>;
  /** 弹出窗工作台（右槽 / 底槽）上报几何让位尺寸（CSS px），驱动 WCV 不重叠重排（绝不 0×0 白屏）。 */
  webPopupLayoutInsets(sessionId: string, insets: PopupLayoutInsets): Promise<void>;
  /** 弹出窗发起交付/放弃/报错/调试/聚焦主窗等工作台动作（由主进程鉴权后转发主窗 chatStore 权威执行）。 */
  webPopupAction(req: WebPopupActionRequest): Promise<WebPopupActionResponse>;
  /** 弹出窗取消一条在途转发动作及对应远程确认闸。 */
  webPopupActionCancel(sessionId: string, requestId: string): Promise<void>;
  /** 主窗渲染层订阅：接收来自弹出窗的转发动作并回执。 */
  onWebMainAction(listener: (req: WebPopupActionRequest) => void): () => void;
  /** 主窗渲染层声明动作桥接已就绪（冷启动或重载恢复后通知主进程）。 */
  webMainBridgeReady(): Promise<void>;
  /** 主窗渲染层送达确认（避免重放/挂起期间动作丢失却无限等待）。 */
  webMainActionAck(requestId: string, sessionId: string): Promise<void>;
  /** 主窗渲染层订阅：弹出窗取消在途转发动作。 */
  onWebMainActionCancel(listener: (info: { sessionId: string; requestId: string }) => void): () => void;
  /** 主窗渲染层回执转发动作执行结果。 */
  webMainActionResult(res: WebPopupActionResponse): Promise<void>;
  /** 主窗渲染层向弹出窗请求远程渲染脱敏确认卡（返回用户决策）。 */
  webSendGateRelay(
    sessionId: string,
    req: Omit<WebRemoteSendGateRequest, 'gateId' | 'sessionId'>,
  ): Promise<boolean>;
  /** 弹出窗订阅：展示/清除远程脱敏确认卡。 */
  onWebSendGatePopupAsk(listener: (req: WebRemoteSendGateRequest | null) => void): () => void;
  /** 弹出窗回传脱敏确认卡决策。 */
  webSendGatePopupAnswer(gateId: string, ok: boolean): Promise<void>;
  webPopupBookmarkMenu(req: WebPopupBookmarkMenuRequest): Promise<void>;
  onWebBookmarksChanged(listener: (snapshot: WebBookmarkSnapshot) => void): () => void;
  onWebPopupBookmarkAction(listener: (action: WebPopupBookmarkAction) => void): () => void;
  // --- 下载（落盘 Downloads/CyberSlots；明细 SSOT 在主进程） ---
  /** 下载明细快照（打开抽屉 / 面板重挂时拉齐；新的在前）。 */
  webDownloadSnapshot(sessionId: string): Promise<WebDownloadItem[]>;
  /** 单条下载动作：只传 id，落盘绝对路径不出主进程（open/reveal 由主进程查表）。 */
  webDownloadCmd(sessionId: string, id: string, cmd: WebDownloadCmd): Promise<boolean>;
  /** 清空该会话的终态下载记录（在途不动）；返回清空后的列表。 */
  webDownloadClear(sessionId: string): Promise<WebDownloadItem[]>;
  /** 打开下载抽屉 = 已读（清零工具条徽标未读计数）。 */
  webDownloadMarkRead(sessionId: string): Promise<void>;
  /** 弹出窗工具条：请求主窗渲染层开下载抽屉（抽屉只住主窗）。 */
  webDownloadDrawerToggle(sessionId: string): Promise<void>;
  /** 打开浏览器下载目录（Downloads/CyberSlots）。 */
  webDownloadOpenFolder(): Promise<boolean>;
  /** 订阅下载增量推送（新增 / 进度节流 / 终态 / 移除）。 */
  onWebDownloadEvent(listener: (e: WebDownloadEvent) => void): () => void;
  /** 主题背景色同步（view 加载前/导航中空白区跟随主题）。 */
  webThemeSync(mode: ResolvedMode): Promise<void>;
  /** 订阅弹出窗缩放与 DIP 尺寸同步事件（主 → popup）。 */
  onWebZoom(listener: (state: WebPopupZoomState) => void): () => void;
  /** 调试抽屉：console/network 全量缓冲快照。 */
  webDebugSnapshot(sessionId: string): Promise<WebDebugSnapshot>;
  /** 调试增量推送开关（开 = 新增条目 300ms 节流推 webDebugEvent；preserve 见 F12 preserve log）。 */
  webDebugWatch(sessionId: string, on: boolean, preserve?: boolean): Promise<void>;
  /** 清空当前活动 tab 的 console/network 缓冲（F12 清空按钮；不影响其他 tab）。 */
  webDebugClear(sessionId: string): Promise<WebWriteAck | void>;
  /** 弹出窗工具条：请求主窗开/关调试抽屉。 */
  webDebugDrawerToggle(sessionId: string): Promise<void>;
  /** 弹出窗工具条：请求主窗发送一键反馈报错。 */
  webErrorReportSend(sessionId: string): Promise<void>;
  /** 页内查找（Ctrl+F 白名单）。 */
  /** 弹出窗工具条：激活主窗并定位到指定会话。 */
  webFocusSession(sessionId: string): Promise<void>;
  webFindInPage(sessionId: string, text: string, findNext?: boolean): Promise<void>;
  webStopFind(sessionId: string): Promise<void>;
  /** 当前页 localStorage 快照（value 已截 8KB；非 http 页/异常返回 null）。 */
  webLocalStorage(sessionId: string): Promise<{ entries: [string, string][] } | null>;
  // --- 外部窗口批注（来源 2 无 CDP 降级形态，V1.5；desktopCapturer 枚举 + 整窗截图） ---
  /** 枚举可批注外部窗口（已排除 CyberSlots 自身与无标题窗口；带小缩略图）。 */
  webExternalList(): Promise<WebExternalWindow[]>;
  /** 选定窗口整窗原分辨率截图（PNG 落盘附件目录 + dataUrl；窗口最小化/已关闭返回 null）。 */
  webExternalCapture(id: string): Promise<WebExternalCapture | null>;
  // --- 密码管理器（V2；渲染层只见 origin/username，密码本体不出主进程） ---
  /** 密码库快照：已存凭据（不含密码）+ 黑名单 + safeStorage 可用标志。 */
  webPasswordList(): Promise<WebPasswordSnapshot>;
  webPasswordDelete(id: string): Promise<WebPasswordSnapshot>;
  webPasswordClear(): Promise<WebPasswordSnapshot>;
  /** 从「永不保存」黑名单移除 origin（恢复保存提示）。 */
  webPasswordBlacklistRemove(origin: string): Promise<WebPasswordSnapshot>;
  /** 「保存密码？」确认框答复（结构化返回保存成败）。 */
  webPasswordSaveAnswer(requestId: string, decision: WebPasswordSaveDecision): Promise<WebPasswordSaveResult>;
  /** 订阅保存确认请求（捕获到新密码且需用户决策时主进程推送；null = 已过期或了结）。 */
  onWebPasswordSaveAsk(listener: (ask: WebPasswordSaveAsk | null) => void): () => void;
  /** 网页权限确认框答复（allow/deny=仅本次；always-*=记忆 本对话×权限类型，openExternal 为 本对话×协议）。 */
  webPermissionAnswer(requestId: string, decision: WebPermissionDecision): Promise<void>;
  /** 订阅网页权限确认请求（统一自绘闸；null = 主进程已了结，渲染层收弹窗）。 */
  onWebPermissionAsk(listener: (ask: WebPermissionAsk | null) => void): () => void;
  /** 订阅调试数据增量推送（debugWatch 开启期间；network 按 id 合并）。 */
  onWebDebugEvent(listener: (e: WebDebugEvent) => void): () => void;
  /** 订阅视图状态推送（main → renderer，按 sessionId 分桶全量）。 */
  onWebEvent(listener: (state: WebViewState) => void): () => void;
  /** 订阅内置浏览器弹出窗主题同步（main → popup chrome 页）。 */
  onWebTheme(listener: (mode: ResolvedMode) => void): () => void;
  /** 订阅批注提交（注入层点选 + 指令输入完成，含裁剪图附件路径）。 */
  onWebAnnotation(listener: (e: WebAnnotationEvent) => void): () => void;
  /** 订阅批注清单权威全量同步（主进程 SSOT → 渲染层）。 */
  onWebAnnotationsSync(listener: (e: { sessionId: string; items: WebAnnotation[] }) => void): () => void;
  /** 订阅操作录制单步增量（注入层页面侧聚合后上报，主进程补全）。 */
  onWebRecordingEvent(listener: (e: WebRecordingEvent) => void): () => void;
  /** 订阅 view 内白名单快捷键（地址栏聚焦/查找条/Esc 让位）。 */
  onWebShortcut(listener: (e: WebShortcutEvent) => void): () => void;
  /** 订阅网页通知（页面 Notification 经主世界注入层回传；独立通道，不进通知中心）。 */
  onWebNotify(listener: (e: WebNotifyEvent) => void): () => void;
  /** 引擎事件订阅：主进程 16ms 合批后一次可能送来单条或数组。 */
  onEngineEvent(listener: (e: EngineEventEnvelope | EngineEventEnvelope[]) => void): () => void;
  /** 系统通知点击 → 主进程要求定位到某会话（sessionId）。 */
  onSessionActivate(listener: (sessionId: string) => void): () => void;
  /** 会话台账变更推送（手机远程新建/归档、cron 无头会话等）→ 直接携带全量列表，渲染层即时应用。 */
  onSessionMetasChanged(listener: (metas: SessionMeta[] | undefined) => void): () => void;
  /** 主进程侧回退完成推送（手机远程回退等不经渲染层的入口）：渲染层据此截断
   *  内存消息列表并立即落盘，防止陈旧内存列表防抖回写把已截断文件覆盖回去。 */
  onSessionMessagesTruncated(listener: (payload: { sessionId: string; messageId: string }) => void): () => void;
  /** 变更台账产生可见变化（含挂接派生会话归并/统一家族上卷）推送：渲染层据此
   *  走 chatStore.refreshSessionChanges 统一重拉变更清单。 */
  onSessionChangesInvalidated(listener: (payload: { sessionId: string }) => void): () => void;
  /** 主进程侧标记计划「已实施」（手机端入口）推送：渲染层据此同步内存中的
   *  消息标记并落盘，防止陈旧内存防抖回写把磁盘上的标记覆盖掉。 */
  onSessionPlanImplemented(listener: (payload: { sessionId: string; messageId: string }) => void): () => void;
  /** 主进程已就地改写赛马结果卡：渲染层按 id 替换该卡（并删除被去重的旧卡），
   *  防止陈旧视图在后续 digest 对账时把卡片翻回旧交付态。 */
  onSessionRaceResultPatched(
    listener: (payload: {
      sessionId: string;
      message: Extract<UnifiedMessage, { kind: 'user' | 'race_result' }>;
      removedIds?: string[];
    }) => void,
  ): () => void;
  /** 引擎兼容性审计快照（未知事件/被拒方法/解析失败的聚合计数）。 */
  compatAuditGet(): Promise<CompatAuditSnapshot>;
  /** 订阅审计快照变更（新指纹出现/计数增长时节流推送）。 */
  onCompatAudit(listener: (snap: CompatAuditSnapshot) => void): () => void;
  // --- 大模型赛马 ---
  /** 发起一场赛马（config → 立即开跑 planning）。 */
  raceCreate(req: RaceCreateRequest): Promise<RaceViewModel>;
  raceList(): Promise<RaceViewModel[]>;
  raceGet(raceId: string): Promise<RaceViewModel | null>;
  /** 桌面按需拉取赛马产物正文（与手机 `race.artifact` 共用键与实现）。 */
  raceArtifact(req: RaceArtifactRequest): Promise<import('./remote').RemoteRaceArtifact>;
  /** `plan_only` 定稿页 Exit ①：将冻结权威方案交回宿主对话实施。 */
  raceHandoffToHost(req: RaceHandoffToHostRequest): Promise<RaceHandoffToHostResult>;
  /** 裁判阶段第一步：用户选定采纳策略（4选1 + 可选评语）→ 裁判出最终方案。 */
  raceAdopt(raceId: string, strategy: RaceAdoptStrategy, comment?: string): Promise<void>;
  /** ④a 反悔：撤回采纳决策（仅裁判尚未出方案时），回到选策略关口。 */
  raceRevokeAdopt(raceId: string): Promise<void>;
  /** 让裁判按既定策略重新出方案（换裁判引擎后手动重跑，v+1 覆盖）。 */
  raceRerunJudge(raceId: string): Promise<void>;
  /** 裁判融合方案的批注修订循环。 */
  raceRevise(raceId: string, annotation: string): Promise<void>;
  /** 定稿裁判方案 → 交给 Builder 执行。 */
  raceFinalize(raceId: string, opts?: RaceFinalizeOptions): Promise<void>;
  /** 重启后继续被打断的赛马（重跑当前阶段；支持并发写盘覆盖与回滚接管选项）。 */
  raceResume(raceId: string, opts?: RaceResumeOptions): Promise<void>;
  /** 审计未通过时由用户人工放行：接受当前实现并交付，停止审计-修复循环。 */
  raceOverrideAudit(raceId: string): Promise<void>;
  /** 修复预算耗尽未交付时显式追加修复轮数继续（可同步换执行者并可选回退前任改动）。 */
  raceReopen(raceId: string, opts?: RaceReopenOptions): Promise<void>;
  /** 赛中切换 AI 初审模式（planning / rebuttal / 未采纳 judging 允许）。 */
  raceSetPreJudgeMode(raceId: string, opts: RaceSetPreJudgeModeOptions): Promise<void>;
  /** 重试前调整角色配置（引擎/模型变更后重跑时重建会话；在飞仅改思考深度时尝试热切并返回生效时机）。 */
  raceUpdateRole(raceId: string, role: RaceRole, cfg: RaceRoleConfig, opts?: RaceUpdateRoleOptions): Promise<RaceUpdateRoleResult>;
  /** 单角色停止：仅中止指定角色当前在飞回合，不影响其余并行泳道。 */
  raceStopRole(raceId: string, role: RaceRole): Promise<boolean>;
  /** 单选手重试：只补跑该选手当前阶段回合（另一侧不受影响）。 */
  raceRetryRacer(raceId: string, role: RaceRole): Promise<void>;
  /** 审计前调整审计角色编组（仅 planning/rebuttal/judging/building 开放）。 */
  raceSetAuditorRoster(
    raceId: string,
    auditors: Array<{ role: import('./raceAuditRoles').AuditorRole; config: RaceRoleConfig; binding: import('./raceAuditRoles').RaceAuditRoleBinding }>,
  ): Promise<void>;
  /** 单槽位审计重试：只重跑指定审计槽位，不影响并发兄弟槽位。 */
  raceRetryAuditor(raceId: string, role: import('./raceAuditRoles').AuditorRole): Promise<void>;
  /** 永久移除当轮无有效裁决的故障审计槽位（至少保留 1 路）。 */
  raceEliminateAuditor(raceId: string, role: import('./raceAuditRoles').AuditorRole): Promise<void>;
  /** 额度耗尽切号后的精确补跑：仅当该选手当前阶段产物缺失时才重跑。 */
  /** ✂ 剔除选手（三人以上在场且裁判选策略前；剩余 ≥2；不可逆）。 */
  raceEliminate(raceId: string, role: RaceRole): Promise<void>;
  /** 裁判选策略前回退：清空产物重跑双规划。 */
  raceRestartPlanning(raceId: string): Promise<void>;
  raceCancel(raceId: string): Promise<void>;
  /** 采纳 AI 初审的推荐策略（等同于用推荐策略调 raceAdopt）。 */
  raceAcceptPreJudge(raceId: string): Promise<void>;
  /** 忽略 AI 初审推荐，回到纯人工 4 选 1。 */
  raceDismissPreJudge(raceId: string): Promise<void>;
  /** Inject or queue a human intervention for the active builder/auditor turn. */
  raceSendSteering(
    raceId: string,
    sessionId: string,
    text: string,
    attachments?: string[],
    opts?: RaceSendSteeringOptions,
  ): Promise<{ delivery: RaceSteeringDelivery }>;
  /** Withdraw an accepted but unconsumed race steering instruction. */
  raceCancelSteering(raceId: string, role: RaceSteerableRole, steerId: string): Promise<SteerCancelResult>;
  /** Dismiss a returned race steering instruction from the lane rail. */
  raceDismissSteering(raceId: string, role: RaceSteerableRole, steerId: string): Promise<boolean>;
  /** 订阅赛马阶段/角色/融合方案/审计等编排事件（main → renderer）。 */
  onRaceEvent(listener: (e: RaceEventEnvelope) => void): () => void;
  /** 通道 A：发起异步需求提炼（同宿主单飞）。 */
  raceDistillStart(req: import('./raceDistill').RaceDistillStartRequest): Promise<{ taskId: string }>;
  /** 通道 A：取消在途需求提炼。 */
  raceDistillCancel(hostSessionId: string, taskId?: string): Promise<{ cancelled: boolean }>;
  /** 通道 A：查询宿主会话当前/最近一次需求提炼快照。 */
  raceDistillGet(hostSessionId: string): Promise<import('./raceDistill').RaceDistillJobSnapshot | null>;
  /** 弹出系统另存对话框并落盘赛马战报文件（取消返回 canceled:true，写盘完成后才返回）。 */
  raceBattleReportSave(req: { filename: string; ext: 'png' | 'md'; data: Uint8Array }): Promise<{ canceled: boolean; path?: string; error?: string }>;
  /** 订阅通道 A 需求提炼状态事件（main → renderer）。 */
  onRaceDistillEvent(listener: (e: import('./raceDistill').RaceDistillEvent) => void): () => void;
  /** 渲染进程日志批量上报（fire-and-forget；主进程落 renderer-*.jsonl）。 */
  logWrite(entries: RendererLogPayload[]): void;
  /** 日志目录绝对路径（设置页展示）。 */
  logsDir(): Promise<string>;
  /** 在系统文件管理器中打开日志目录。 */
  logsOpenDir(): Promise<void>;
  // --- 通知中心（主进程落库；双端共用已读状态） ---
  /** 列出通知中心条目（按时间倒序）。 */
  notificationList(): Promise<NotificationCenterItem[]>;
  /** 按 id 置已读，返回最新列表。 */
  notificationMarkRead(id: string): Promise<NotificationCenterItem[]>;
  /** 全部置已读，返回最新列表。 */
  notificationMarkAllRead(): Promise<NotificationCenterItem[]>;

  /** 某会话相关通知全部置已读（打开会话/审片完成等源头上已读场景）。 */
  notificationMarkReadForSession(sessionId: string): Promise<NotificationCenterItem[]>;
  notificationClearRead(): Promise<NotificationCenterItem[]>;
  /** 订阅通知中心变更（主进程 → 渲染层单向推送）。 */
  onNotificationCenter(listener: (items: NotificationCenterItem[]) => void): () => void;
  // --- 远程控制（设置页「远程连接」区块） ---
  /** 当前远程状态快照（enabled/connected/devices 脱敏/lastError…）。 */
  remoteGetStatus(): Promise<RemoteStatusView>;
  /** 启用/停用 + 可选更新 relay 地址；首次启用生成 hostId 与 hostSecret。 */
  remoteConfigure(req: RemoteConfigureRequest): Promise<RemoteStatusView>;
  /** 解密后的 host secret（仅本地渲染层展示/复制给 VPS）。 */
  remoteGetHostSecret(): Promise<string>;
  /** 生成一次性配对 QR（PairingOffer JSON → cyberslots-pair:v1:<base64url>）；新码作废旧码。 */
  remoteGeneratePairing(): Promise<RemotePairingResult>;
  /** 撤销已配对设备（在线则立即 device.revoked + 关闭连接）。 */
  remoteRevokeDevice(deviceId: string): Promise<RemoteStatusView>;
  /** 导出内置局域网中继的手机端安装证书（保存对话框）；取消返回 null。 */
  remoteExportLanCert(): Promise<string | null>;
  /** 列出已开启 Web Push 系统通知的设备（含 endpoint 主机，不含完整订阅）。 */
  remotePushList(): Promise<RemotePushDeviceView[]>;
  /** 仅移除指定设备的 Web Push 订阅，不影响设备配对；返回最新列表。 */
  remotePushRemove(deviceId: string): Promise<RemotePushDeviceView[]>;
  /** 订阅远程状态推送（main → renderer）。 */
  onRemoteStatus(listener: (status: RemoteStatusView) => void): () => void;
  /** 读取手机画面观测接管配置（口令只回 pinSet，本体不出主进程）。 */
  remoteScreencastInputGet(): Promise<RemoteStatusView>;
  /** 修改接管配置（口令/有效期/源档位/总开关）；口令类变更立即作废全部放行。 */
  remoteScreencastInputConfigure(req: RemoteScreencastInputConfigureRequest): Promise<RemoteStatusView>;
  /** 吊销全部设备的接管放行（紧急止血）。 */
  remoteScreencastInputRevoke(): Promise<RemoteStatusView>;
  /** 读取持久化排队队列（userData/outbox.json；应用重启后恢复用）。 */
  outboxLoad(): Promise<Record<string, QueuedMessage[]>>;
  /** 保存排队队列快照（防抖落盘；空对象也保存以清空旧文件）。 */
  outboxSave(outbox: Record<string, QueuedMessage[]>): Promise<void>;
  // --- HTML 代码块预览（cs-preview:// 自定义协议；脚本/外链能力由主进程 CSP 钉死）---
  /** 发布预览文档（栅栏内容变化时节流调用）。失败返回 { ok:false, error }，绝不抛。 */
  htmlPreviewPublish(req: HtmlPreviewPublishRequest): Promise<HtmlPreviewPublishResult>;
  /** 释放条目（预览卡卸载/切回源码时调用，防内存滞留）。 */
  htmlPreviewRelease(id: string): Promise<void>;
  /** 导出到 userData/html-preview 后交系统默认浏览器打开。 */
  htmlPreviewOpenExternal(id: string): Promise<HtmlPreviewActionResult>;
  /** 另存为 .html（系统对话框；取消返回 canceled:true）。 */
  htmlPreviewSave(id: string): Promise<HtmlPreviewActionResult>;
  /** 排队队列快照推送（fire-and-forget）：主进程转发手机 session.queued 并
   *  维护 session.getQueued 镜像；失败静默（下一轮队列变更会再推）。 */
  remoteQueueSync(entries: Array<{ sessionId: string; items: RemoteQueuedItem[] }>): void;
  /** 队列项派发消费通知（fire-and-forget）：主进程转发手机 session.queueConsumed，
   *  供手机端把消失的队列行桥接成消息流 pending 气泡；失败静默。 */
  remoteQueueConsumed(entry: { sessionId: string; item: RemoteQueueConsumedItem }): void;
  /** 主进程 OutboxStore 是否为唯一排队真源（显式标记，避免 test Proxy mock 误判）。 */
  readonly mainOwnedOutbox?: boolean;
  outboxEnqueue(req: OutboxEnqueueRequest): Promise<OutboxMutationResult>;
  outboxRemove(sessionId: string, itemId: string): Promise<OutboxMutationResult>;
  outboxMove(sessionId: string, itemId: string, direction: 'up' | 'down' | number): Promise<OutboxMutationResult>;
  outboxSteer(sessionId: string, itemId: string): Promise<OutboxMutationResult>;
  outboxCancelSteer(sessionId: string, itemId: string): Promise<OutboxMutationResult>;
  onOutboxSnapshot(listener: (sessionId: string, items: QueuedMessage[]) => void): () => void;
  onOutboxDispatchNotice(listener: (sessionId: string) => void): () => void;
  // --- 硬件健康度监控（CPU / 内存） ---
  deviceGetMetrics(): Promise<DevicePerformanceMetrics | null>;
  onDeviceMetrics(listener: (metrics: DevicePerformanceMetrics) => void): () => void;
  // --- 跨引擎子代理（XAgent） ---
  xagentTasks(sessionId: string): Promise<XAgentTaskPublicView[]>;
  xagentParentSignals(): Promise<Record<string, XAgentParentSignal>>;
  xagentCancel(taskId: string, parentSessionId?: string): Promise<boolean>;
  xagentReturnDispatch(parentSessionId: string): Promise<{ dispatched: boolean; count: number; reason?: string }>;
  xagentComposerPresence(sessionId: string, active: boolean): void;
  onXAgentTasksChanged(listener: (payload: { parentSessionId: string; tasks: XAgentTaskPublicView[] }) => void): () => void;
  onXAgentAskReturnReady(listener: (payload: { parentSessionId: string; tasks: XAgentTaskPublicView[] }) => void): () => void;
  // --- 对话间互读与委派（SessionLink） ---
  sessionLinkListCandidates(req: { hostSessionId: string; query?: string; includeArchived?: boolean }): Promise<SessionLinkCandidate[]>;
  sessionLinkOutline(req: { hostSessionId: string; targetSessionId: string; offset?: number; limit?: number }): Promise<SessionLinkOutlineResponse>;
  sessionLinkSourceOutline(req: { hostSessionId: string; offset?: number; limit?: number }): Promise<SessionLinkOutlineResponse>;
  sessionLinkSubmit(req: { hostSessionId: string; text: string; attachments?: string[]; selections?: ChatSelection[]; links: SessionLinkDraftItem[]; displayText?: string; effort?: string; userMessageId?: string; clientNonce?: string }): Promise<SessionLinkDispatchAck>;
  sessionLinkState(): Promise<SessionLinkUiStateSnapshot>;
  sessionLinkCancel(linkId: string): Promise<boolean>;
  sessionLinkDismissAlerts(sessionId?: string): Promise<void>;
  onSessionLinkChanged(listener: (snapshot: SessionLinkUiStateSnapshot) => void): () => void;
  // --- 自定义提示词（全局快捷插入） ---
  promptsList(): Promise<PromptItem[]>;
  promptsSave(input: PromptSaveInput): Promise<PromptItem>;
  promptsDelete(id: string): Promise<boolean>;
  promptsTogglePin(id: string): Promise<PromptItem | null>;
  promptsReorderPinned(ids: string[]): Promise<PromptItem[]>;
  promptsDuplicate(id: string): Promise<PromptItem | null>;
  promptsRecordUse(id: string): Promise<void>;
  promptsImport(raw: unknown, mode: PromptImportMode): Promise<PromptImportResult>;
  promptsImportStarters(locale: 'zh' | 'en'): Promise<PromptImportResult>;
  promptsImportFile(mode: PromptImportMode): Promise<{ canceled: boolean; result?: PromptImportResult; error?: string }>;
  promptsExportFile(): Promise<{ canceled: boolean; count?: number; path?: string; error?: string }>;
  promptsInfo(): Promise<{ filePath: string }>;
  promptsRevealFile(): Promise<boolean>;
  onPromptsChanged(listener: (notice: PromptChangedNotice) => void): () => void;
  // --- 语音输入（STT）桌面凭据签发（私钥/密钥永不出主进程） ---
  sttGetTencentSignedUrl(): Promise<{ wsUrl: string; voiceId: string }>;
  sttGetVertexToken(): Promise<{ accessToken: string; expiresInSec: number; projectId: string; location: string; model: string }>;
  // --- 自定义 ACP CLI 引擎配置管理（仅桌面本地 IPC，永不回传加密 env 明文） ---
  customAcpList(): Promise<AdminCustomAcpStoreSnapshot>;
  customAcpUpsert(input: AdminCustomAcpProfileInput): Promise<AdminCustomAcpStoreSnapshot>;
  customAcpDelete(id: string): Promise<AdminCustomAcpStoreSnapshot>;
  customAcpReorder(ids: string[]): Promise<AdminCustomAcpStoreSnapshot>;
  customAcpSetGroupAnchor(anchor: CustomAcpGroupAnchor): Promise<AdminCustomAcpStoreSnapshot>;
  customAcpProbe(id: string, mode: 'handshake' | 'session'): Promise<CustomAcpProbeResult>;
  customAcpDiscover(): Promise<CustomAcpDiscoveryResult>;
  customAcpPickExecutable(): Promise<string | null>;
  customAcpGetTrustSummary(profileId: string, cwd: string): Promise<CustomAcpTrustSummary | null>;
  onCustomAcpUpdated(listener: (snapshot: AdminCustomAcpStoreSnapshot) => void): () => void;
  /** Absolute path of a dropped File (drag-and-drop attachments). */
  getPathForFile(file: File): string;
}
