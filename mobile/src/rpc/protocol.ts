/**
 * 协议类型 — src/shared/remote.ts 的同构精简投影 / 再导出入口。
 * 修改桌面端协议时同步此文件（字段只增不改语义）。
 *
 * Wire 共享类型与 `RemoteMessage` 等已统一下沉至 `@shared/remote` / `@shared/types` 并在此
 * 纯再导出；本文件只保留因线协议 `engine: string` / `tier: string` / `kind: string`
 * 显式放宽并登记在 `PARITY_ALLOWLIST` 的少数投影视图。
 */

import type {
  RemoteRaceRoleConfig as SharedRemoteRaceRoleConfig,
  RemoteRaceDefaults,
  SessionSummary as SharedSessionSummary,
  SafeSessionMeta as SharedSafeSessionMeta,
  PublicScreencastSettings,
  RemoteSwarmSnapshot,
  RemoteTowerSnapshot,
  RemoteBackgroundTask,
  RemoteWorkspaceEntry,
  RemoteCronAttachment,
  RemoteEngineModelOption,
  RemoteVisibilityRow,
  HiddenModelsCarrier,
  PublicEngineDefaults,
  RemoteGoalView,
} from '@shared/remote';
import type { ErrorRetryRateLimitPolicy, PermissionMode, SessionCapabilities, SubagentRole, DeviceMonitorSettings, UsageBucket, ModelUsageRow, ShadowRefusal as RemoteShadowRefusal } from '@shared/types';
import type { PublicSTTSettings } from '@shared/stt';
import type { ComposerLayout } from '@shared/composerLayout';
import type { SessionReadOnlyPolicyView } from '@shared/engines/readOnlySpec';
import type {
  SessionLinkDraftItem,
  SessionLinkPromptMeta,
  SessionLinkSettings,
  SessionLinkSystemNotice,
} from '@shared/sessionLink';
import type { XAgentSettings, XAgentTaskPublicView } from '@shared/xagent';
export type {
  XAgentSettings,
  XAgentTaskPublicView,
  SessionLinkDraftItem,
  SessionLinkPromptMeta,
  SessionLinkSettings,
  SessionLinkSystemNotice,
};
import type {
  AntigravityWarmupAccountStatus,
  AntigravityWarmupChannelConfig,
  AntigravityWarmupChannelOutcome,
  AntigravityWarmupChannelPatch,
  AntigravityWarmupChannelResult,
  AntigravityWarmupChannelsConfig,
  AntigravityWarmupSettings,
  AntigravityWarmupSettingsPatch,
  AntigravityWarmupStatus,
} from '@shared/antigravityWarmup';
export type {
  AntigravityWarmupAccountStatus,
  AntigravityWarmupChannelConfig,
  AntigravityWarmupChannelOutcome,
  AntigravityWarmupChannelPatch,
  AntigravityWarmupChannelResult,
  AntigravityWarmupChannelsConfig,
  AntigravityWarmupSettings,
  AntigravityWarmupSettingsPatch,
  AntigravityWarmupStatus,
};

export const REMOTE_PROTOCOL_VERSION = 1;

export { mergeSessionListTitles, mergeSessionTitle, upsertSessionSummary } from '@shared/sessionTitle';

export type EngineId = string;

// ── 从 @shared/* 直接再导出（单一真源，避免手抄漂移）────────────────────
export type {
  RelayControlFrame,
  Envelope,
  RpcRequest,
  RpcResponse,
  RpcEvent,
  RemoteQueuedItem,
  RemoteSteerQueuedOutcome,
  RemoteSteerQueuedResult,
  RemoteQueueConsumedItem,
  /** 审批/提问快照：直接再导出 `@shared/remote` 的 canonical 声明 ——
   *  手抄 interface 会让新协议字段（blocking/persistence）在手机端静默丢失。 */
  PendingApproval,
  RemoteTerminalOpenResult,
  RemoteTerminalEntry,
  RemoteScreencastKind,
  RemoteScreencastDesired,
  RemoteScreencastFrameMeta,
  RemoteScreencastFrame,
  RemoteScreencastPauseReason,
  RemoteScreencastState,
  RemoteScreencastInputRequest,
  RemoteToolActivity,
  RemoteToolActivitySnapshot,
  RemoteSyncEnvelopeMeta,
  RemoteScreencastSubscribeResult,
  RemoteScreencastSnapshotResult,
  RemoteScreencastUnlockResult,
  PublicScreencastSettings,
  CronRailActResult,
  SessionCreateResult,
  ForkChatResult,
  SidechatPromoteResult,
  SessionForkResult,
  RemoteEngineSwitchHandover,
  RemoteEngineSwitchFit,
  RemoteEngineSwitchPlan,
  RemoteSubagentApplyStatus as SubagentApplyStatus,
  RemoteWorkflowAgentTranscript,
  RemoteWorkflowAgentView,
  RemoteWorkflowPhaseView,
  RemoteWorkflowRunView,
  RemoteStreamSnapshot,
  RemoteRaceLaneSubscribeResult,
  RemoteSkillProposalSaveRequest,
  RemoteSkillProposalTargetOutcome,
  RemoteSkillProposalSaveResult,
  RemoteSkillProposalState,
  RemoteSkillProposalTargetInfo,
  RemoteSkillProposalConflictCode,
  RemoteSkillProposalUnsupportedReason,
  RemoteSkillProposalItemStatus,
  RemoteSkillProposalStatusRequest,
  RemoteSkillProposalStatusResult,
  RemoteCodeSelection,
  RemoteTerminalSelection,
  RemoteAnnotationSelection,
  RemoteChatSelection,
  RemoteMessage,
  RemoteGoalView,
  RemoteTowerInboxMessage,
  RemoteTowerInboxView,
  RemoteFsExistsResult,
  WebPushStatus,
  SessionLocateResult,
  PublicEngineDefaults,
  PublicSTTSettingsPatch,
  PublicRaceSettingsPatch,
  PublicSettingsPatch,
  DeviceTransferCode,
  SessionExportFormat,
  SessionExportDataRequest,
  SessionExportDataResult,
  SessionExportToHostRequest,
  SessionExportToHostResult,
  RemoteLogEntry,
  RemoteBootVerdict,
  WorktreeMergePrecheckRpcResult,
  WorktreeMergeDispatchRequest,
  WorktreeMergeDispatchResult,
  WorktreeMergeApplyResult,
  WorktreeMergeFinalizeResult,
  WorktreeIsolateIneligibleReason,
  WorktreeIsolatePrecheck,
  RemoteWorktreeBranchResult,
  RemoteWorktreeImplementPlanResult,
  SidechatOpenResult,
  RemoteSubagentEvent,
  RemoteTranscriptEntry,
  RemoteTaskProgressEvent,
  RemoteTaskCardView,
  RemoteMonitorView,
  RemoteSkillProposalItem,
  RemoteSkillProposalsView,
  RemoteMessageBody,
  RemoteSelectionRef,
  RemoteSelectionSnapshotResult,
  RemoteRemoveQueuedResult,
  RemoteUndoResult,
  RemoteSwarmBoardPost,
  RemoteSwarmBoardView,
  RemoteSwarmMemberView,
  RemoteSwarmPlanThreadView,
  RemoteSwarmPlanView,
  RemoteSwarmSnapshot,
  RemoteTowerSnapshot,
  RemoteBackgroundTask,
  SessionDigest,
  RemoteProjectEntry,
  RemoteWorkspaceEntry,
  RemoteWorkspaceCreateResult,
  RemoteFsEntry,
  RemoteFsListing,
  RemoteFsResolveResult,
  RemoteFsNode,
  RemoteFsTreeResult,
  RemoteFileContent,
  RemoteGitStatusResult,
  RemoteGitBaseContent,
  RemoteSessionChangeEntry,
  RemoteSessionChangeDiff,
  RemoteUndoSkipReason,
  RemoteUndoPreview,
  RemoteSlashItem,
  RemoteUserAttachment,
  RemoteCronAttachment,
  WebPushSubscription,
  WebPushConfig,
  RemotePushDeviceView,
  RemoteEngineModelOption,
  RemoteVisibilityRow,
  HiddenModelsDelta,
  RemoteTurnUsageCost,
  AuthResult,
  PairingOffer,
  RemoteTurnOutlineItem,
  RemoteTurnOutlineResult,
} from '@shared/remote';
export type {
  PermissionMode,
  SessionStatus,
  SessionCapabilities,
  CronRailDecision,
  CronRailState,
  ToolCallStatus,
  PlanEntry,
  SubagentRole,
  SkillTargetId,
  DeviceMonitorSettings,
  EngineSwitchHandoverMode,
  CronRunItemStatus,
  CronRunItem,
  CronRun,
  UsageBucket,
  SessionModelCost,
  SessionUsageCost,
  QuotaProviderId,
  QuotaTierInfo,
  ProviderQuotaInfo,
  OmpModelFamily,
  OmpQuotaChannel,
  OmpQuotaWindow,
  OmpAccountQuota,
  OmpQuota,
  ModelUsageRow,
  ShadowRefusal as RemoteShadowRefusal,
  WebDebugCard,
  CodeSelection,
  TerminalSelection,
  AnnotationSelection,
  ChatSelection,
  RaceArtifactSelection,
  WorkflowAgentTranscript,
} from '@shared/types';
export type {
  STTProviderType,
  PublicTencentASRCredentials,
  PublicVertexCredentials,
  PublicSTTSettings,
} from '@shared/stt';
export type {
  CronRailSkipReason,
  WorktreeInspectResult,
  WorktreeMergePrecheckEntry,
  WorktreeMergePrecheck,
  WorktreeMergeApplyEntry,
  WorktreeMergeFinalizeEntry,
  WorktreeQuickCommitEntry,
  WorktreeQuickCommitResult,
  WorktreePendingSummary,
  SearchHit,
} from '@shared/ipc';

/** 会话摘要投影：canonical 的 engine 是 EngineId 联合，移端按 string 放宽；其余字段经 Omit 继承 canonical。 */
export type SessionSummary = Omit<SharedSessionSummary, 'engine'> & { engine: EngineId };
/** 安全会话元信息投影：canonical 用 Pick<SessionMeta, ...> 维护，移端仅放宽 engine，新增字段自动跟随。 */
export type SafeSessionMeta = Omit<SharedSafeSessionMeta, 'engine'> & { engine: EngineId };

/** screencast 相关 RPC 错误码（与桌面 rpcHandler 约定）。 */
export const SCREENCAST_ERR = {
  unavailable: 4020,
  inputLocked: 4021,
  pinFailed: 4022,
  pinLockedOut: 4023,
  pinNotSet: 4024,
  inputDisabled: 4025,
} as const;

export interface PermissionOptionViewLite {
  optionId: string;
  name: string;
  kind: string;
  description?: string;
}

export interface SessionRuntimeView {
  /** 只读策略视图（sidechat 锁定只读 + 引擎保障等级 + 运行时实际工具模式）。 */
  readOnlyPolicy?: SessionReadOnlyPolicyView;
  models: {
    current: string;
    available: string[];
    labels?: Record<string, string>;
    providers?: Record<string, string>;
    providerNames?: Record<string, string>;
    providerBaseUrls?: Record<string, string>;
    modelBaseUrls?: Record<string, string>;
    endpointBaseUrl?: string;
    /** 三态权威判据：true = 实际多 provider；false = 实际单 provider；undefined = 元数据未就绪或旧宿主。 */
    multiProvider?: boolean;
    pending?: boolean;
  };
  /** 会话级 Provider 作用域投影（Codex 多 `[model_providers.*]`）。 */
  providerScope?: import('@shared/codexProvider').SessionProviderScope;
  bg?: { alive: number; pending: number };
  backgroundTasks?: RemoteBackgroundTask[];
  hasEngineBackgroundLedger?: boolean;
  /** 本轮执行已流逝毫秒（主进程盖章起点；不裸减对方时钟，契约 44）。 */
  turnElapsedMs?: number;
  turnClockId?: string;
  shadowRefusal?: RemoteShadowRefusal;
  swarm?: boolean;
  tower?: boolean;
  towerSnapshot?: RemoteTowerSnapshot;
  towerRunning?: number;
  /** Antigravity 原生 Swarm 只读看板快照（swarm.snapshot 事件喂值 + 冷启动补拉）。 */
  swarmSnapshot?: RemoteSwarmSnapshot;
  /** Swarm 后台台账中的实时在跑业务成员数（缺省 = 0）。 */
  swarmRunning?: number;
  /** 思考档位值域；model = 值域所属模型（omp 随模型变化，服务端已按此作废旧模型值域）。 */
  thinking?: { current: string; available: string[]; model?: string };
  modes: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
  capabilities?: SessionCapabilities;
  usage?: { used: number; size: number };
  goal?: RemoteGoalView | null;
  /** 回合自动重试投影（remainingMs / nextAt 按收帧锚点外推倒计时，不裸减对方时钟，契约 44）。 */
  retry?: {
    turnId?: number;
    attempt: number;
    maxAttempts: number;
    phase: 'waiting' | 'running' | 'exhausted';
    message?: string;
    nextAt?: number;
    remainingMs?: number;
    reason?: 'rate-limit' | 'transient';
    canRetryNow?: boolean;
  } | null;
  subagents?: {
    rows: Array<{ slug: string; displayName: string; icon?: string; description?: string; model?: string }>;
    overrides?: Record<string, string>;
    unified?: { model: string; force: boolean };
    appliesOnSuspend?: boolean;
  };
  xagentAskReturnCount?: number;
  producerEpoch?: number;
  runtimeSeq?: number;
}

export type {
  CodexProviderCatalog,
  SessionProviderChoice,
  SessionProviderScope,
  SwitchProviderRequest,
  SwitchProviderResult,
} from '@shared/codexProvider';

export type {
  RaceStage as RemoteRaceStage,
  RaceRole as RemoteRaceRole,
  RacePreJudgeMode as RemoteRacePreJudgeMode,
  RaceAdoptStrategy as RemoteRaceAdoptStrategy,
  RaceStageStats as RemoteRaceStageStats,
  RaceStats as RemoteRaceStats,
} from '@shared/race';

export type {
  RemoteRaceArtifact,
  RemoteRaceArtifactKind,
  RemoteRaceCreateResult,
  RemoteRaceDefaults,
  RemoteRaceGroup,
  RemoteRaceResult,
  RemoteRaceRoleDefault,
  RemoteRaceRoleView,
  RemoteRaceUpdatedEvent,
} from '@shared/remote';

export type {
  RaceBannerViewModel,
  RaceBannerSurfaceActions,
  RaceLaneHeaderSurfaceActions,
  RacePillSurfaceActions,
  RacePillViewModel,
  RaceRoleViewModel,
  RaceStageBodySurfaceActions,
  RaceSurfaceActions,
  RaceSurfacePlatform,
  RaceTopbarSurfaceActions,
  RaceViewEnvelopeHead,
  RaceViewModel,
  RaceViewRoleConfig,
  RaceViewStageClock,
  ResolveRaceSurfaceOptions,
} from '@shared/raceViewModel';
export { resolveRaceSurfaceActions } from '@shared/raceViewModel';

/** 赛马角色配置投影：canonical 的 engine 是 EngineId 联合，移端按 string 放宽。 */
export type RemoteRaceRoleConfig = Omit<SharedRemoteRaceRoleConfig, 'engine'> & { engine: EngineId };

export interface EngineInfo {
  id: EngineId;
  label: string;
  available: boolean;
}

/** session.workspaceUpdate 返回 — 与桌面投影同构。 */
export interface RemoteSessionWorkspaceUpdateResult {
  meta: SafeSessionMeta;
  ambiguous?: RemoteWorkspaceEntry[];
  untrusted?: { engine: EngineId; cwd: string };
}

export interface BrowserActionPreview {
  tool: string;
  tier: string;
  summary: string;
  selector?: string;
  x?: number;
  y?: number;
  sensitive?: boolean;
  previewImage?: string;
  outbound?: { captures: string; endpoint: string };
  dataAccess?: {
    category: 'console' | 'network' | 'localStorage' | 'sessionStorage' | 'cookies' | 'indexeddb';
    title: string;
    url: string;
    count?: number;
    keys?: string[];
    crossOriginHosts?: string[];
    values?: boolean;
    includeBody?: boolean;
  };
}

export interface ComputerActionPreview {
  tool: string;
  tier: string;
  summary: string;
  x?: number;
  y?: number;
  targetApp?: string;
  previewImage?: string;
  outbound?: { captures: string; endpoint: string };
}

export interface RemoteNotificationItem {
  id: string;
  sessionId?: string;
  kind: string;
  title: string;
  body: string;
  createdAt: number;
  read: boolean;
  requestId?: string;
}

/** 引擎设置页模型/思考深度目录（settings 引擎分类用）。 */
export type RemoteEngineSettingsCatalog = Partial<
  Record<
    string,
    {
      models: RemoteEngineModelOption[];
      defaultModelId?: string;
      defaultEffort?: string;
      defaultEfforts?: string[];
      modelLabels?: Record<string, string>;
      presets?: Array<{ id: string; label?: string; description?: string; isDefault?: true }>;
      presetsDegraded?: string;
      visibility?: { rows: RemoteVisibilityRow[] };
    }
  >
>;

export interface PublicSettings extends HiddenModelsCarrier {
  perfLogEnabled?: boolean;
  themeMode: string;
  language: string;
  closeBehavior: 'quit' | 'tray';
  defaultPermissionMode: PermissionMode;
  defaultPlanMode: boolean;
  engineOrder: EngineId[];
  race?: RemoteRaceDefaults;
  workspaces: RemoteWorkspaceEntry[];
  deviceMonitor?: DeviceMonitorSettings;
  notifications: { taskComplete: boolean; question: boolean; error: boolean };
  /** 历史只读兼容字段：保留防旧 JS 读 `settings.vision.enabled` 白屏（契约 99 / 04-125）。 */
  vision: { enabled: boolean };
  browserUse: { enabled: boolean; mode: string };
  computerUse: boolean;
  computerUseMode: string;
  antigravityAutoSwitch?: boolean;
  antigravityWarmup?: AntigravityWarmupSettings;
  engineTurnTimeoutMin: number;
  engineDefaults: Partial<Record<string, PublicEngineDefaults>>;
  subagentRoles?: Partial<Record<string, SubagentRole[]>>;
  kimiSubagentModel?: { model: string; force: boolean };
  builtinAgentSwitches?: string[];
  builtinAgentTakeovers?: string[];
  displayCurrency?: 'usd' | 'cny';
  cnyRate?: number;
  usageGrouping?: { enabled: boolean };
  mobileTheme?: 'dark' | 'light' | 'system';
  mobileLanguage?: 'zh' | 'en' | 'auto';
  codeCollapseThreshold?: number;
  /** 详细过程（CLI 风格）· 手机端独立开关（按引擎布尔表）。
   *  **恒下发**：`undefined` = 桌面版本旧、不支持（手机端整卡不渲染）；
   *  `{}` = 支持且当前全关。桌面的 `verboseTranscript` 永不投影到手机端。 */
  mobileVerboseTranscript?: Partial<Record<string, boolean>>;
  htmlPreviewEnabled?: boolean;
  htmlPreviewExternalResources?: boolean;
  fullLoadRttMs?: number;
  stt?: PublicSTTSettings;
  screencast?: PublicScreencastSettings;
  errorRetry?: { enabled: boolean; maxAttempts: number; rateLimitPolicy?: ErrorRetryRateLimitPolicy };
  workspaceAutoTrust?: boolean;
  cronParallelConcurrency?: number;
  composerLayout?: ComposerLayout;
  xagent?: XAgentSettings;
  xagentDispatchVersion?: number;
  sessionLink?: SessionLinkSettings;
  sessionLinkProtocolVersion?: number;
}

export interface RemoteCronTask {
  id: string;
  name: string;
  cron: string;
  crons?: string[];
  prompt?: string;
  engine: EngineId;
  cwd?: string;
  modelId?: string;
  effort?: string;
  workspaceId?: string;
  attachments?: RemoteCronAttachment[];
  enabled: boolean;
  sessionId?: string;
  sessionIds?: string[];
  serial?: boolean;
  stopOnError?: boolean;
  switchEngine?: EngineId;
  agentPreset?: string;
  handover?: 'auto' | 'full-or-fail';
  onceAt?: number;
  onceAfter?: 'disable' | 'delete';
  createdAt: number;
  lastRunAt?: number;
  lastResult?: 'ok' | 'error';
  lastSessionId?: string;
  pausedByArchive?: boolean;
}

export interface UsageStatsQuery {
  startTs: number;
  endTs: number;
  engine?: string;
}

export interface EngineUsageRow {
  engine: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
}

export interface UsageStatsResult {
  bucketMs: number;
  buckets: UsageBucket[];
  totals: {
    questions: number;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
    costUsd: number;
    costPartial: boolean;
  };
  byModel: ModelUsageRow[];
  byEngine: EngineUsageRow[];
}
