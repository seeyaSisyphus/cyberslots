/**
 * 协议类型 — src/shared/remote.ts 的同构精简拷贝（无 Electron/Node 依赖）。
 * 修改桌面端协议时同步此文件（字段只增不改语义）。
 *
 * 赛马（race.*）wire 类型不再手抄：词表/投影直接 `export type … from '@shared/race'`
 * 与 `'@shared/remote'` 再导出（唯一放宽是角色配置的 `engine`，见下方注释）。
 */

import type { ErrorDetail } from '@shared/errorDetail';
import type {
  RemoteRaceResult,
  RemoteRaceRoleConfig as SharedRemoteRaceRoleConfig,
  RemoteRaceDefaults,
  RemoteRaceRoleDefault,
  SessionSummary as SharedSessionSummary,
  SafeSessionMeta as SharedSafeSessionMeta,
  RpcRequest,
  RpcResponse,
  RpcEvent,
  PublicScreencastSettings,
  RemoteTranscriptEntry,
  RemoteTaskCardView,
  RemoteMonitorView,
  RemoteSkillProposalsView,
  RemoteSelectionRef,
  RemoteSwarmSnapshot,
  RemoteTowerSnapshot,
  RemoteBackgroundTask,
  RemoteWorkspaceEntry,
  RemoteCronAttachment,
  RemoteEngineModelOption,
  RemoteVisibilityRow,
  HiddenModelsDelta,
} from '@shared/remote';
import type {
  DeviceMonitorSettings,
  ModelUsageRow,
  PermissionMode,
  PlanEntry,
  RaceArtifactSelection,
  SessionCapabilities,
  ShadowRefusal as RemoteShadowRefusal,
  SubagentRole,
  SkillTargetId,
  ToolCallStatus,
  UsageBucket,
  WebDebugCard,
} from '@shared/types';
import type { STTProviderType, PublicSTTSettings } from '@shared/stt';
import type { CronRailSkipReason } from '@shared/ipc';
import type { ReviewFindings } from '@shared/types';
import type { XAgentSettings, XAgentTaskPublicView } from '@shared/xagent';
export type { XAgentSettings, XAgentTaskPublicView };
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

/** relay 控制帧（手机只关心 host 的生死）。 */
export interface RelayControlFrame {
  v: 1;
  relay: true;
  rpc: { jsonrpc: '2.0'; method: string; params: Record<string, unknown> };
}

export type Envelope = { v: 1; rpc: RpcResponse | RpcEvent | RpcRequest };

export type EngineId = string;

// ── 从 @shared/* 直接再导出（单一真源，避免手抄漂移）────────────────────
export type {
  RpcRequest,
  RpcResponse,
  RpcEvent,
  RemoteQueuedItem,
  RemoteSteerQueuedResult,
  RemoteQueueConsumedItem,
  RemoteTerminalOpenResult,
  RemoteTerminalEntry,
  RemoteScreencastKind,
  RemoteScreencastDesired,
  RemoteScreencastFrameMeta,
  RemoteScreencastFrame,
  RemoteScreencastPauseReason,
  RemoteScreencastState,
  RemoteToolActivity,
  RemoteScreencastSubscribeResult,
  RemoteScreencastSnapshotResult,
  RemoteScreencastUnlockResult,
  PublicScreencastSettings,
  WorktreeMergePrecheckRpcResult,
  WorktreeMergeDispatchRequest,
  SidechatOpenResult,
  RemoteSubagentEvent,
  RemoteTranscriptEntry,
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
  WorktreeMergeApplyResult,
  WorktreeMergeFinalizeEntry,
  WorktreeMergeFinalizeResult,
  WorktreeQuickCommitEntry,
  WorktreeQuickCommitResult,
  WorktreePendingSummary,
  SearchHit,
} from '@shared/ipc';

/** 会话摘要投影：canonical 的 engine 是 EngineId 联合，移端按 string 放宽；其余字段经 Omit 继承 canonical。 */
export type SessionSummary = Omit<SharedSessionSummary, 'engine'> & { engine: EngineId };
/** 安全会话元信息投影：canonical 用 Pick<SessionMeta, ...> 维护，移端仅放宽 engine，新增字段自动跟随。 */
export type SafeSessionMeta = Omit<SharedSafeSessionMeta, 'engine'> & { engine: EngineId };

// ─── 远程画面观测（screencast；桌面 src/shared/remote.ts 同构拷贝）───

/** screencast.input 载荷：x/y 为帧像素坐标（桌面侧按帧元数据反算注入坐标）。 */
export interface RemoteScreencastInputRequest {
  sessionId: string;
  kind: 'click' | 'rightClick' | 'wheel' | 'key' | 'text';
  x?: number;
  y?: number;
  deltaY?: number;
  key?: string;
  text?: string;
}

/** screencast 相关 RPC 错误码（与桌面 rpcHandler 约定）。 */
export const SCREENCAST_ERR = {
  unavailable: 4020,
  inputLocked: 4021,
  pinFailed: 4022,
  pinLockedOut: 4023,
  pinNotSet: 4024,
  inputDisabled: 4025,
} as const;

/** cron.railAct 响应：主进程权威的表态结果 + 表态后的本会话投影。 */
export interface CronRailActResult {
  /** 实际迁移 / 复制的任务 id。 */
  applied: string[];
  /** 未能处理的候选与原因。 */
  skipped: { id: string; reason: CronRailSkipReason }[];
  /** 处理完后仍绑定源会话的候选 id；>0 = rail 保留继续处理。 */
  remaining: string[];
  /** 表态是否已落定（true = rail 应消失）。 */
  resolved: boolean;
  /** 表态后的本会话投影（cronRail.decision 已写入）。 */
  session: SessionSummary;
}

// ─── worktree 合流（手机端抽屉；桌面 shared/ipc.ts 同构精简拷贝）───

/** session.create 响应：桌面直接回传新会话投影，手机端插入本地列表即可
 *  立即跳转渲染，不必再等 session.list 刷新往返。旧桌面可能缺 session 字段，
 *  消费端需回退到 refreshSessions。 */
export interface SessionCreateResult {
  sessionId: string;
  session?: SessionSummary;
}

/** session.fork 响应：普通永久分支会话（进入手机会话列表，不打开 Sidechat）。 */
export interface ForkChatResult {
  sessionId: string;
  session: SessionSummary;
}

/** session.forkToEngine 响应：返回新会话投影与是否原地换引擎（空白会话切引擎
 *  时主进程不产生分支，newSessionId === 原 id，inPlace = true）。 */
export interface SessionForkResult {
  newSessionId: string;
  session?: SessionSummary;
  inPlace?: boolean;
}

/** 切引擎上下文交接模式（桌面 @shared/types 同构镜像）：full = 全量重放（缺省）；
 *  recent = 只带最近 N 轮（显式有损，用户在预检弹窗里选定）；keep-prose = 正文全留、
 *  工具输出按目标可用窗口从新往旧回填（切点由主进程按同一个 serializeHistoryFitted
 *  算 —— 手机端只管选档，不传切点，免得「框里说的」与「真正带的」劈成两个数）。
 *  **`recent`（只带最近 N 轮）已于 2026-09-27 按用户口径删除**（它会整轮丢弃正文，
 *  与「最大可能保留信息」冲突）；旧客户端发该形状时主进程回落 keep-prose。 */
export type RemoteEngineSwitchHandover = { mode: 'full' } | { mode: 'keep-prose' };

/** keep-prose 档的预检测算（桌面 EngineSwitchFit 同构镜像）：框里显示的数字即切完
 *  真正带过去的量（与主进程种子同源）。 */
export interface RemoteEngineSwitchFit {
  seedChars: number;
  /** 该档实际使用的字符预算（窗口未知时为 40k 声明地板）。 */
  budgetChars: number;
  keptToolOutputs: number;
  droppedToolOutputs: number;
  droppedTurns: number;
  truncated: boolean;
  /** keptToolOutputs 的子集：子代理/任务卡的输出（豁免切点、永远保留）张数。 */
  keptSubagentOutputs: number;
}

/** session.engineSwitchPlan 响应（桌面 EngineSwitchPlan 同构镜像）：纯测量结果。
 *  over 是否拦截由 `@shared/engineSwitch.fullHandoverBlocked` 决定：原生交接超过
 *  模型窗口本身且目标引擎具备超窗自救出路（支持超窗压缩或存在更大窗口模型）时照常 fork（行条兜底），
 *  其余须由用户显式选 keep-prose 再发起。 */
export interface RemoteEngineSwitchPlan {
  tier: 'ok' | 'tight' | 'over' | 'unknown';
  seedChars: number;
  estTokens: number;
  window?: number;
  turns: number;
  targetModelId: string;
  ratio?: number;
  /** 目标引擎有可用原生交接 codec。交互是否拦截见 `fullHandoverBlocked`：
   *  仅原生估算 > 模型窗口且存在超窗自救出路时放行（切后行条兜底），其余 over 仍交决策框。 */
  nativeCapable?: boolean;
  /** 目标引擎是否支持超窗分片压缩。 */
  overflowCompactable?: boolean;
  /** 目标引擎可用模型目录与已学窗口中的最大上下文窗口（token）。 */
  maxModelWindow?: number;
  /** 目标模型解析问题；not-in-catalog = 明确不可用，必须阻断并提示换模型。 */
  targetModelIssue?: 'not-in-catalog' | 'window-not-declared' | 'catalog-unavailable';
  /** over 档的出路测算：窗口未知时按 40k 声明预算，并在文案里披露。 */
  keepProseFit?: RemoteEngineSwitchFit;
}

export interface PermissionOptionViewLite {
  optionId: string;
  name: string;
  kind: string;
  description?: string;
}

/** 子代理配置「生效进度」（桌面 SubagentApplyStatus 同构）：引擎级，主进程算是唯一
 *  真源（subagent.applyStatus 事件 + subagent.getApplyStatus 快照），手机端只展示、
 *  不推测 —— 不从会话数 / appliesOnSuspend / 发送队列反推。 */
export interface SubagentApplyStatus {
  engine: EngineId;
  /** 仍在执行中、挂起后尚未让配置生效的会话数。0 = 已生效。 */
  pending: number;
  /** 共享 server 引擎「写不进对方进程」/「清不掉残留」（kimi）：pending
   *  已清零但并未应用 —— 据此改提示，且绝不提示「已生效」。 */
  degraded?: boolean;
  /** 降级成因（与桌面同构）：external = 复用用户自启的 web 实例；
   *  residual = 改回「跟随引擎默认」但引擎侧 [secondary_model] 删不掉（仍绑旧模型）。
   *  两端据此给不同文案（处置动作完全不同）。 */
  degradedReason?: 'external' | 'residual';
  /** 最近一次下发的证据档（主进程 SSOT）：ack = 引擎回执 / assumed = 未回执或被拒。
   *  与 pending/degraded 正交 —— pending=0 也可能带 evidence（只记「最近一次」）。 */
  evidence?: 'ack' | 'assumed';
}

/** session.taskProgress 推送：桌面 @shared/remote 同名类型再导出（防手抄分叉）。 */
export type { RemoteTaskProgressEvent } from '@shared/remote';

/** session.workflowTranscript 返回 —— Workflow 子代理逐字转录（按需拉取）。
 *  形状与 @shared/types 的 WorkflowAgentTranscript 同构；条目 IR 复用 RemoteTranscriptEntry。
 *  **手写拷贝**（本文件无 parity 守卫，改桌面类型须同步此文件）。 */
export interface RemoteWorkflowAgentTranscript {
  entries: RemoteTranscriptEntry[];
  taskPrompt?: string;
  missing?: boolean;
  unavailable?: boolean;
  tooLarge?: boolean;
  /** 下一次增量读取的绝对文件偏移。 */
  nextByte?: number;
  /** 累计解析条目数（下一次增量读取的 seqBase）。 */
  nextSeq?: number;
  /** 文件被重写，调用方需清空累计后重读。 */
  reset?: boolean;
  /** file = 直接读文件（可增量轮询）；rpc-fallback = 一次性引擎兜底。 */
  source?: 'file' | 'rpc-fallback';
}

/** 动态工作流卡的子代理成员（桌面 WorkflowAgentView 同构，源 @shared/types）。 */
export interface RemoteWorkflowAgentView {
  id: string;
  label: string;
  phaseIndex?: number;
  phaseTitle?: string;
  state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  model?: string;
  attempt?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  promptPreview?: string;
  resultPreview?: string;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
  agentType?: string;
  isolation?: 'worktree' | 'remote';
  startedAt?: number;
  lastProgressAt?: number;
  cached?: boolean;
  error?: string;
  blocked?: boolean;
}

/** 动态工作流卡的阶段分组（桌面 WorkflowPhaseView 同构）。 */
export interface RemoteWorkflowPhaseView {
  title: string;
  agents: RemoteWorkflowAgentView[];
}

/** 动态工作流聚合视图（桌面 WorkflowRunView 同构投影，契约 76 范式）：
 *  仅 Claude Code 的 Workflow 工具调用携带；投影层不得剥离（否则手机端降级成普通工具行）。 */
export interface RemoteWorkflowRunView {
  taskId?: string;
  name: string;
  description?: string;
  status: ToolCallStatus;
  phases: RemoteWorkflowPhaseView[];
  agentsTotal: number;
  agentsDone: number;
  usage?: { totalTokens: number; toolUses: number; durationMs: number };
  summary?: string;
  error?: string;
}

/** skill.proposalSave 请求：只传定位信息，提案正文由主进程回读权威消息取得。
 *  `messageId` 是消息库主键（UnifiedMessage.id），不是 toolCallId。 */
export interface RemoteSkillProposalSaveRequest {
  sessionId: string;
  messageId: string;
  index: number;
  targets: SkillTargetId[];
  /** 状态查询返回的当前目标 hash；improvement 保存前复核（老客户端缺省 = 跳过）。 */
  expectedHash?: string;
}

export type RemoteSkillProposalTargetOutcome =
  | { target: SkillTargetId; status: 'projected'; method?: string }
  | { target: SkillTargetId; status: 'conflict'; path: string }
  | { target: SkillTargetId; status: 'error'; error: string };

/** skill.proposalSave 结果（桌面 SkillProposalSaveResult 的手机端投影）：
 *  手机端消费 `ok / code / error / targets` 与 `inPlace`（就地改进的落盘信息）；
 *  `entry` 不消费。 */
export type RemoteSkillProposalSaveResult =
  | {
      ok: true;
      targets: RemoteSkillProposalTargetOutcome[];
      alreadySaved: boolean;
      /** 就地改进项目/全局发现技能时的落盘信息（桌面 `inPlace` 的手机端镜像）。 */
      inPlace?: {
        name: string;
        path: string;
        scope: 'project' | 'global';
        engine?: string;
      };
    }
  | {
      ok: false;
      code: string;
      error: string;
      /** 投影阶段失败时携带逐目标结果（conflict / partial / error）。 */
      targets?: RemoteSkillProposalTargetOutcome[];
    };

/** 技能提案当前状态（桌面 `SkillProposalItemStatus` 的手机端镜像）。
 *  手机端只消费状态/文案/目标名；`currentHash` 用于 improvement 保存的 expectedHash。 */
export type RemoteSkillProposalState =
  | 'ready'
  | 'saved'
  | 'drifted'
  | 'conflict'
  | 'unsupported'
  | 'unknown';

export interface RemoteSkillProposalTargetInfo {
  kind: 'managed' | 'discovered';
  name: string;
  scope?: 'project' | 'global';
  engine?: string;
  path?: string;
}

export type RemoteSkillProposalConflictCode =
  | 'conflict-name'
  | 'managed-projection'
  | 'not-writable'
  | 'not-found'
  | 'target-missing'
  | 'invalid-proposal';

export type RemoteSkillProposalUnsupportedReason =
  | 'race-lane'
  | 'manager-off'
  | 'not-completed'
  | 'tool-failed'
  | 'invalid-proposal';

export type RemoteSkillProposalItemStatus =
  | { index: number; state: 'ready'; target: RemoteSkillProposalTargetInfo; currentHash: string }
  | {
      index: number;
      state: 'saved';
      target: RemoteSkillProposalTargetInfo;
      currentHash: string;
      savedAt?: number;
    }
  | {
      index: number;
      state: 'drifted';
      target: RemoteSkillProposalTargetInfo;
      currentHash: string;
      savedAt: number;
      reason: 'content-changed';
    }
  | {
      index: number;
      state: 'conflict';
      code: RemoteSkillProposalConflictCode;
      message: string;
      target?: RemoteSkillProposalTargetInfo;
    }
  | {
      index: number;
      state: 'unsupported';
      reason: RemoteSkillProposalUnsupportedReason;
      message: string;
    }
  | { index: number; state: 'unknown'; message: string };

export interface RemoteSkillProposalStatusRequest {
  sessionId: string;
  messageId: string;
  /** 缺省 = 全部；显式空数组 = 不查任何条目。 */
  indexes?: number[];
}

export type RemoteSkillProposalStatusResult =
  | { ok: true; items: RemoteSkillProposalItemStatus[] }
  | { ok: false; code: string; error: string; items?: RemoteSkillProposalItemStatus[] };

/** session.selectionSnapshot 返回的选区快照（桌面 shared/types.ts ChatSelection 同构拷贝）。 */
export interface RemoteCodeSelection {
  id: string;
  path: string;
  fileName: string;
  ext: string;
  startLine: number;
  endLine: number;
  text: string;
}
export interface RemoteTerminalSelection {
  id: string;
  termId: string;
  cwd: string;
  fileName: string;
  text: string;
}
export interface RemoteAnnotationSelection {
  id: string;
  kind: 'annotation';
  instruction: string;
  selector?: string;
  componentPath?: string;
  componentSource?: string;
  url: string;
  box?: { x: number; y: number; width: number; height: number };
  attachmentPath?: string;
}
export type RemoteChatSelection = RemoteCodeSelection | RemoteTerminalSelection | RemoteAnnotationSelection | RaceArtifactSelection;

export type RemoteMessage =
  | { kind: 'user'; id: string; turnId: number; text: string; createdAt: number; steer?: boolean; sentAsGoal?: boolean; imageCount?: number; documentCount?: number; documentNames?: string[]; fileAttachments?: string[]; selections?: RemoteSelectionRef[]; webDebugCard?: WebDebugCard; raceResult?: RemoteRaceResult }
  | { kind: 'text'; id: string; turnId: number; text: string; streaming: boolean; createdAt: number; planDoc?: boolean; planImplemented?: boolean; planExitRequestId?: string }
  | { kind: 'thinking'; id: string; turnId: number; text: string; streaming: boolean; createdAt: number; durationMs?: number }
  | {
      kind: 'tool_call';
      id: string;
      turnId: number;
      title: string;
      toolKind: string;
      toolName?: string;
      status: ToolCallStatus;
      durationMs?: number;
      createdAt: number;
      /** 后台卡片标记（跨引擎通用）：任务在引擎侧后台跑，真终态由引擎后续事件驱动。 */
      background?: boolean;
      /** 派发回执标记：卡上 detail 是派发受理回执而非执行结果，卡面以「dispatched」正名。 */
      receipt?: boolean;
      /** 展开明细（ToolLine/ShellCard 展开瀑布流，桌面同款）：输出正文尾截 4KB，截断加 … 前缀。 */
      detail?: string;
      /** 明细未随帧下发（终态且超阈值）：展开时经 `session.messageBody` 取回全文。
       *  task 卡例外 —— 其 detail 是卡面结果摘要（briefOnly 等值比较依赖），恒内联。 */
      detailDeferred?: true;
      /** 命令原文未随帧下发（同上）。 */
      commandDeferred?: true;
      /** grep/glob 等搜索类命中数（行尾 N results 位）。 */
      matches?: number;
      /** shell 退出码（非 0 显 Exit N）。 */
      exitCode?: number;
      /** 命令卡的原始命令行（与展开区输出同源下发；卡面 title 是清洗后的展示标签）。 */
      command?: string;
      /** read 对象位取首个路径显文件名（同桌面 toolLabel）。 */
      locations?: string[];
      /** 子代理任务卡视图（桌面 TaskCard 同构）：仅 task 类调用投影，普通工具缺省。 */
      task?: RemoteTaskCardView;
      /** 动态工作流聚合视图（桌面 WorkflowCard 同构）：仅 Claude Workflow 工具调用投影。 */
      workflow?: RemoteWorkflowRunView;
      /** Claude Code Monitor 工具的监控任务视图（桌面同构投影）。 */
      monitor?: RemoteMonitorView;
      /** 编辑类工具文件变更性质（A/M/D 徽章）。 */
      changeKind?: 'add' | 'modify' | 'delete';
      /** 行数变更统计（+N / -N 徽章）。 */
      additions?: number;
      deletions?: number;
      /** Unified patch 文本片段。 */
      patch?: string;
      /** 结构化 diff 片段。 */
      diff?: { path: string; oldText?: string; newText?: string };
      /** Unified patch 未随帧下发（终态且超阈值；展开时经 `messageBody` 取回全文）。 */
      patchDeferred?: true;
      /** 结构化 diff 正文未随帧下发（保留 `diff.path` 与预计算的 `additions`/`deletions`，展开时取回全文）。 */
      diffDeferred?: true;
      /** 进行中已耗时（引擎自报；终态不显示 —— 帧值可能早于真实结束）。 */
      elapsedMs?: number;
      /** 子代理模型调用重试微标（中性色：重试 ≠ 失败）。 */
      retry?: { attempt: number; maxRetries: number; delayMs?: number };
      /** 引擎对一批工具调用的一行摘要（折叠工具组头第二行；模型原文）。 */
      groupSummary?: string;
      /** 代码评审结论（claude ReportFindings）：结构化条目供移动端评审卡渲染。 */
      findings?: ReviewFindings;
      /** 技能提案（Claude Code ProposeSkills）：结构化条目供移动端审核卡渲染。
       *  数据在场即分派（不按引擎名硬编码）；`skillMd` 超阈值时经 messageBody 取回。 */
      skillProposals?: RemoteSkillProposalsView;
    }
  | { kind: 'plan'; id: string; turnId: number; entries: PlanEntry[]; createdAt: number; sessionLevel?: boolean }
  | {
      kind: 'permission';
      id: string;
      turnId: number;
      /** 对应 PendingApproval.requestId：流内记录行点击精确打开审批卡。 */
      requestId: string;
      title: string;
      body?: string;
      options: PermissionOptionViewLite[];
      origin?: 'engine' | 'browser' | 'computer';
      browserAction?: Record<string, unknown>;
      computerAction?: Record<string, unknown>;
      answeredOptionId?: string;
      createdAt: number;
    }
  | {
      kind: 'ask_user';
      id: string;
      turnId: number;
      question: string;
      /** 对应 PendingApproval.requestId：流内提问卡点击精确打开应答卡。 */
      requestId: string;
      body?: string;
      /** 引擎声明的计划评审意图（dsh）：纯呈现位（批注 UI / 大抽屉），不参与 planDoc 合成。 */
      planReviewIntent?: boolean;
      options: PermissionOptionViewLite[];
      multiSelect?: boolean;
      canBack?: boolean;
      answeredOptionId?: string;
      answeredOptionIds?: string[];
      answeredNote?: string;
      createdAt: number;
    }
  | {
      kind: 'error';
      id: string;
      turnId: number;
      message: string;
      createdAt: number;
      /** 分层诊断信息（来源/错误码/HTTP 状态/脱敏原文摘录）；旧消息与无诊断信息缺省。
       *  形状单一真源在 `@shared/errorDetail`（与桌面同口径，双端同构渲染）。 */
      detail?: ErrorDetail;
    }
  | {
      kind: 'system';
      id: string;
      turnId: number;
      text: string;
      createdAt: number;
      /** 机器可读的系统提示语义（有则优先于 text，由各端按**自己的 locale** 渲染；
       *  当前唯一形态 `bgDone` = 后台任务完成的名单播报）。服务端逐字段透传。 */
      notice?: { type: 'bgDone'; names: string[]; count: number };
      /** 切换引擎等系统分割线的明细说明（点击 ⓘ 弹出查看）。 */
      detail?: string;
    }
  | {
      kind: 'turn_end';
      id: string;
      turnId: number;
      stopReason: string;
      /** 回合收尾时是否仍有后台工作未消停（与桌面同义；旧消息缺省）。 */
      backgroundPending?: boolean;
      /** background 回合细分：'task' / 'goal-idle' 表示引擎不会再自起下一轮；
       *  'compact' 为压缩回合；缺省 = goal 活跃续跑。 */
      backgroundKind?: 'compact' | 'goal-idle' | 'task';
      /** 主进程权威用户停止盖章（与桌面同义；旧消息缺省）。 */
      userStopped?: boolean;
      durationMs?: number;
      apiDurationMs?: number;
      outputDurationMs?: number;
      /** 本回合派生模型流（异步子代理等）实测生成时长（ms）：面板 genMs 口径依赖。 */
      subagentDurationMs?: number;
      createdAt: number;
      usage?: {
        inputTokens?: number;
        outputTokens?: number;
        cachedInputTokens?: number;
        contextUsed?: number;
        apiCalls?: number;
        /** true = apiCalls 是工具循环估算值（omp 无逐 API 调用信号），UI 据此显示 ≈。 */
        apiCallsEstimated?: boolean;
        approx?: boolean;
      };
      engine?: string;
      modelId?: string;
      effort?: string;
    };

/** 引擎原生 Goal 状态投影（桌面 GoalInfo 同构精简拷贝）：goal.update 事件喂值，
 *  complete / clear 后为 null。GoalStatusPill 数据源。 */
export interface RemoteGoalView {
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
  tokensUsed: number;
  timeUsedSeconds: number;
  tokenBudget?: number;
  /** 续跑轮次 / 上限：dsh 与 claude 提供（GoalInfo 同名字段的口径见 shared/types.ts）。 */
  roundsStarted?: number;
  maxGoalRounds?: number;
  /** 最近一次 goal 评估未通过的原因（claude `active_goal.last_reason` 原文；
   *  只在 active 时有意义，不是终态）。 */
  lastReason?: string;
  /** goal 绝对创建时刻（ms epoch）：仅 dsh 提供；重进会话后据此锚定耗时，
   *  避免计时从 0 重计（见 shared/types.ts GoalInfo.createdAtMs）。 */
  createdAtMs?: number;
  /** 最近一次 goal mutation 时刻（ms epoch）：仅 dsh 提供；与 createdAtMs 配合做
   *  暂停感知计时（暂停期不计入）。算法见 `@shared/goalDuration`。 */
  updatedAtMs?: number;
}

/**
 * 塔收件箱 —— 桌面 `TowerInboxView` / `TowerInboxMessage` 的同构拷贝
 *（字段与桌面逐项对齐，`check-reuse.mjs` 的 R3 parity 校验两侧声明一致）。
 *
 * 语义见桌面侧注释：塔的内部协议通信（`TowerSend` → `TowerInbox`），落盘在
 * `.tower/comms/inbox/*.md`，引擎永久保留作 audit trail。**只读，绝不标已读**。
 */
export interface RemoteTowerInboxMessage {
  file: string;
  from: string;
  to: string;
  subject: string;
  sentAt: string;
  body: string;
}

export interface RemoteTowerInboxView {
  ok: boolean;
  reason?: 'not-initialized' | 'unreadable';
  messages: RemoteTowerInboxMessage[];
  omitted: number;
}

export interface SessionRuntimeView {
  /** labels：`模型 id/slug → 展示名`。claude 为别名槽位映射（缺省时客户端使用
   *  友好别名，不猜版本）；目录型引擎（codex/omp/opencode/dsh）为引擎目录的
   *  displayName —— 展示名只在目录里，不投影则客户端只能显示原始 slug。
   *  选择/下发真值恒为 current/available，labels 只影响显示。
   *  pending：`available` 是启动期暂定兜底（引擎握手未完成，主进程只能拿
   *  meta.modelId 顶一条）→ 选择器应显示加载中而不是把兜底当真。缺省 = 权威列表。 */
  models: {
    current: string;
    available: string[];
    labels?: Record<string, string>;
    /** providers：`模型 id → 引擎权威 provider`（当前仅 kimi 投影 KAP 目录的
     *  `provider`）。kimi 的模型 id 是 config.toml 的用户别名键（`GLM 5.3` 这类
     *  可无 `/` 前缀），按 id 前缀分组会把同一 provider 拆成「无组头的中间块」；
     *  有本表时分组以它为准，缺条目才回落 slug 前缀。缺省 = 引擎未提供。 */
    providers?: Record<string, string>;
    /** providerNames：`provider id → 友好名`（按 provider 键，值域 = 可见 provider）。
     *  opencode 的 providerName 与 providerID 不同名，缺本表会让同一 provider 在
     *  设置页与对话抽屉显示两种组头。缺省 = 无友好名。 */
    providerNames?: Record<string, string>;
    pending?: boolean;
  };
  /** 引擎后台任务计数（bgAlive/bgPending）：手机端「后台运行中」徽标与输入占位
   *  的数据源，与桌面 chatStore.bgPending 同源投影。缺省 = 无后台任务。 */
  bg?: { alive: number; pending: number };
  /** 跨引擎后台任务台账（`background.tasks` 事件投影 + 冷启动回落）：手机端
   *  BackgroundRailPill 的数据源。与 `bg` 计数**互不替代** —— 这是任务级明细
   *  （kind/status/摘要），`bg` 是旧式聚合计数。**缺省 = 该会话无权威台账**
   *  （可回落消息派生）；空数组 = 权威「没有任务」，不得回落派生。 */
  backgroundTasks?: RemoteBackgroundTask[];
  /** 本轮执行已流逝毫秒（桌面主进程盖章的回合起点算起；无活跃回合/旧桌面缺省）。
   *  顶栏「执行中」胶囊据此显示时长 —— **不裸减对方时钟**（契约 44）：本端以
   *  收帧时刻为锚点本地外推（锚点缺失回落「执行中」文字）。与桌面
   *  shared/remote.ts 的 SessionRuntimeView 同构。 */
  turnElapsedMs?: number;
  /** 回合身份（与 `turnElapsedMs` 同一次采样配对下发；无活跃回合缺省）。
   *  链路乱序可达：断线窗口排队的旧帧重连后补投，本端据此判定「同一回合只前进
   *  不后退、id 变化 = 换回合可回表」—— 没有它，补投的旧锚点会让计时倒流。 */
  turnClockId?: string;
  /** 影子 git 判拒（工作区级能力状态：该工作区改动无法回退）。手机端
   *  ShadowGitPill 数据源；缺省 = 未拒用。 */
  shadowRefusal?: RemoteShadowRefusal;
  /** 塔（Tower）开关（kimi 原生；tower.update 事件喂值）。缺省 = 未开塔。 */
  tower?: boolean;
  /** 塔只读快照（手机端 TowerPill 数据源）。与 bg / shadowRefusal 同源：
   *  事件喂值 + 冷启动回落主进程快照缓存。
   *  **已剥除绝对路径**（快照本身只含 worktree 相对名）。 */
  towerSnapshot?: RemoteTowerSnapshot;
  /** 塔的实时在跑成员数（tower.members 事件喂值）。语言无关的计数真源。缺省 = 0。 */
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
  /** 引擎原生 Goal 状态投影（null/缺省 = 无活跃 goal）。 */
  goal?: RemoteGoalView | null;
  /** 回合级自动重试状态（客户端 turnRetry 与 omp 引擎内重试统一投影）。
   *  缺省 = 无在途重试。`nextAt` 为「重试将发生」的 epoch ms（消费端以收帧时刻
   *  为锚点本地外推倒计时，不裸减对方时钟——同 turnElapsedMs 口径，契约 44）。
   *  `phase:'exhausted'` 为终态展示（重试链已耗尽）。 */
  retry?: {
    attempt: number;
    maxAttempts: number;
    phase: 'waiting' | 'running' | 'exhausted';
    message?: string;
    nextAt?: number;
  } | null;
  /** 本会话子代理模型（会话级覆盖 ⊕ 全局角色表，inherit 已折叠为 model 缺省）。 */
  subagents?: {
    rows: Array<{ slug: string; displayName: string; icon?: string; description?: string; model?: string }>;
    overrides?: Record<string, string>;
    /** unified 引擎（kimi）的统一子代理模型（对话内只读，改动的家在引擎设置页）。 */
    unified?: { model: string; force: boolean };
    appliesOnSuspend?: boolean;
  };
  /** 跨引擎子代理 ask 模式下待手动回传的终态任务数（缺省/0 = 无待回传）。 */
  xagentAskReturnCount?: number;
  /** 服务端最新运行时序号游标（与 shared/remote.ts 同构，防 getRuntime 覆盖更新的实时推送）。 */
  producerEpoch?: number;
  runtimeSeq?: number;
}

// ── 赛马 wire 类型 ────────────────────────────────────────────────────────
// 真源在 @shared/race（领域词表）与 @shared/remote（race.* 投影）。移端只做
// **别名再导出**：桌面加字段/加阶段时手机端类型自动跟随，不再手抄一份。
// 唯一的移端差异是 `engine` —— 手机 wire 上引擎 id 不参与判别（与上方
// `EngineId` 的投影口径一致），故仅对该字段放宽为 string，其余字段仍经
// Omit 继承 canonical（新增字段无需改这里）。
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

/** fs.exists 返回 — 已打开文件的失效探针（删除/重命名后预览与编辑态据此失效）。
 *  ENOENT → false；权限/网络盘等其它错误走 RPC error 抛出，调用方须把
 *  「reject」当「无法确认」而非「已删除」。 */
export interface RemoteFsExistsResult {
  exists: boolean;
}

/** 「回退到某提问」预览投影（session.undoPreview）。 */

/** session.workspaceUpdate 返回 — 与桌面投影同构；ambiguous 命中多个同名
 *  工作区实体时让用户选择后带 workspaceId 重试；untrusted 需先 trust.confirm。 */
export interface RemoteSessionWorkspaceUpdateResult {
  meta: SafeSessionMeta;
  ambiguous?: RemoteWorkspaceEntry[];
  untrusted?: { engine: EngineId; cwd: string };
}

export interface PendingApproval {
  sessionId: string;
  requestId: string;
  isQuestion: boolean;
  multiSelect?: boolean;
  canBack?: boolean;
  planReview?: boolean;
  /** 引擎声明的计划评审意图（dsh）：纯呈现位，不参与 planDoc 合成。 */
  planReviewIntent?: boolean;
  planDocument?: boolean;
  title: string;
  body?: string;
  /** 引擎扩展 UI `input` 的输入占位提示（Pi）；缺省 = 客户端默认文案（旧卡不带）。 */
  placeholder?: string;
  /** 引擎扩展 UI `editor` 的预填正文（Pi）—— 自由输入行的初始值；缺省 = 空。 */
  prefill?: string;
  toolCallId?: string;
  options: { optionId: string; name: string; kind: string; description?: string }[];
  origin?: 'engine' | 'browser' | 'computer';
  browserAction?: BrowserActionPreview;
  computerAction?: ComputerActionPreview;
  dangerous: boolean;
  createdAt: number;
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

/** push.status RPC 响应：桌面侧当前设备是否有订阅。 */
export interface WebPushStatus {
  registered: boolean;
}

export interface RemoteNotificationItem {
  id: string;
  sessionId?: string;
  kind: string;
  title: string;
  body: string;
  createdAt: number;
  read: boolean;
  /** question 通知对应的 permission.request 请求 id（用于审批完成时精确已读）。 */
  requestId?: string;
}

/** session.locate 响应 — 通知点击定位：found=false 会话不存在；
 *  found=true 无 reason = 手机可见（本地列表滞后）；reason = 不可见原因。 */
export interface SessionLocateResult {
  found: boolean;
  reason?: 'archived' | 'race' | 'sidechat';
}

export interface PublicEngineDefaults {
  modelId?: string;
  effort?: string;
  systemPrompt?: string;
  /** dsh agent preset（仅 dsh 消费）。空 = 跟随 dsh 侧 roster 默认。
   *  与桌面 shared/remote.ts 的 engineDefaults 内联类型同构（两处独立声明，
   *  加字段时必须同时改 —— 漏一处则手机端设置写入在类型层被拒）。 */
  agentPreset?: string;
}

/** 引擎设置页模型/思考深度目录（settings 引擎分类用）。 */
export type RemoteEngineSettingsCatalog = Partial<
  Record<
    string,
    {
      models: RemoteEngineModelOption[];
      /** 未选具体模型时的引擎级兜底思考档位（codex/omp/claude 有；
       *  空数组 = 必须先选模型，kimi/opencode/dsh 同桌面口径）。 */
      defaultEfforts?: string[];
      /** 别名槽位 → 展示名（claude：ANTHROPIC_DEFAULT_<SLOT>_MODEL_NAME 或实际模型 id）。
       *  用途：内置代理文案「固定 opus 槽位 → {actual}」两端同口径显示真实模型名，
       *  与桌面 claudeModelLabels 同源同值（同一个 readClaudeAliasModelMap）。 */
      modelLabels?: Record<string, string>;
      /** agent preset 清单（仅 dsh 有；与模型目录各自降级）。与桌面
       *  shared/remote.ts 的 RemoteEngineSettingsCatalog 同构。 */
      presets?: Array<{ id: string; label?: string; description?: string; isDefault?: true }>;
      /** preset 拉取失败原因（非空 = 清单可能不全，UI 可提示）。 */
      presetsDegraded?: string;
      /** 模型展示管理行（**未过滤**黑名单的全量目录，仅 opencode/omp 有）。
       *
       *  `models` 是给选择器用的、已滤掉黑名单 —— 管理列表**不能**用它渲染：
       *  刚隐藏的模型会当场从列表消失，用户再也点不回来（无法取消隐藏）。
       *  缺省（不下发该键）= 该引擎无展示管理面，或桌面版本较旧。 */
      visibility?: { rows: RemoteVisibilityRow[] };
    }
  >
>;

export interface PublicSTTSettingsPatch {
  enabled?: boolean;
  provider?: STTProviderType;
  languageCodes?: string[];
  customVocabulary?: string[];
  vertex?: {
    projectId?: string;
    location?: string;
    clientEmail?: string;
    /** 仅在更新私钥时传入；传空串或省略表示保留原有私钥。 */
    privateKey?: string;
    /** 便捷导入：整段 Service Account JSON（桌面会拆解出三个字段）。 */
    serviceAccountJson?: string;
  };
  tencentAsr?: {
    secretId?: string;
    secretKey?: string;
    appId?: string;
    engineModelType?: string;
    hotwordId?: string;
  };
}

export interface PublicSettings {
  themeMode: string;
  language: string;
  /** 桌面窗口关闭行为：桌面独占，手机端无入口；
   *  保留该字段只为兼容仍在缓存里的旧版手机包（旧 JS 会读 settings.closeBehavior）。 */
  closeBehavior: 'quit' | 'tray';
  defaultPermissionMode: PermissionMode;
  defaultPlanMode: boolean;
  engineOrder: EngineId[];
  /** 赛马默认配置；旧桌面未下发时为 undefined，设置页只读。 */
  race?: RemoteRaceDefaults;
  /** 命名多目录工作区实体（id/名称/目录数；目录路径不外发）——首页工作区分组与
   *  创建抽屉共用，桌面改名/移除经 settings.updated 实时同步。 */
  workspaces: RemoteWorkspaceEntry[];
  /** 硬件高负载提醒阈值（CPU/内存百分比 + 持续秒数）。 */
  deviceMonitor?: DeviceMonitorSettings;
  notifications: { taskComplete: boolean; question: boolean; error: boolean };
  /** 历史只读兼容字段（视觉转写子系统已移除）：主进程恒投影 `{enabled:false}`。
   *  保留该字段只为兼容仍在缓存里的旧版手机包 —— 旧 JS 会读
   *  `settings.vision.enabled`，删字段会让其设置页白屏（契约 99 / 04-125）。
   *  新代码不得读取或写入。 */
  vision: { enabled: boolean };
  browserUse: { enabled: boolean; mode: string };
  computerUse: boolean;
  computerUseMode: string;
  antigravityAutoSwitch?: boolean;
  antigravityWarmup?: AntigravityWarmupSettings;
  engineTurnTimeoutMin: number;
  engineDefaults: Partial<Record<string, PublicEngineDefaults>>;
  /** 子代理角色表（每引擎；与桌面 settings.subagentRoles 同源同形）。 */
  subagentRoles?: Partial<Record<string, SubagentRole[]>>;
  kimiSubagentModel?: { model: string; force: boolean };
  /** 引擎内置代理的引擎侧开关集（键形如 `claude:Explore`）：手机端设置页据此渲染
   *  勾选态并原样回传；空/缺省 = 不注入任何变量（与桌面 settings 同源同形）。 */
  builtinAgentSwitches?: string[];
  /** 引擎内置代理的同名接管启用集（键形如 `claude:Explore`）：把来源角色的定义与模型顶到
   *  引擎原生 agent 名上注册；空/缺省 = 不接管（与桌面 settings 同源同形）。 */
  builtinAgentTakeovers?: string[];
  displayCurrency?: 'usd' | 'cny';
  cnyRate?: number;
  /** 用量「按渠道自动合并模型」只读状态（手机端只显示 chip，不可写）。
   *  缺省 = 旧桌面没有该功能（按关闭处理）。 */
  usageGrouping?: { enabled: boolean };
  /** 手机端首选主题（dark | light | system）。 */
  mobileTheme?: 'dark' | 'light' | 'system';
  /** 手机端首选语言（zh | en | auto）。 */
  mobileLanguage?: 'zh' | 'en' | 'auto';
  /** AI 回答中代码块自动折叠行数阈值（0 = 不折叠；默认 20）。 */
  codeCollapseThreshold?: number;
  /** HTML 实时预览总开关（桌面 SSOT 投影；缺省 true）。 */
  htmlPreviewEnabled?: boolean;
  /** 预览默认允许外部资源（https）与联网（缺省 false）。 */
  htmlPreviewExternalResources?: boolean;
  /** 手机端整段加载延迟阈值（ms）；缺省 120，50-2000。 */
  fullLoadRttMs?: number;
  /** 语音转文字（STT / Voice Input）公开设置。 */
  stt?: PublicSTTSettings;
  /** 画面观测/接管能力投影。 */
  screencast?: PublicScreencastSettings;
  /** 回合级错误自动重试（无人值守档）：只投影开关与次数。 */
  errorRetry?: { enabled: boolean; maxAttempts: number };
  /** 打开未信任项目/工作区时自动信任。 */
  workspaceAutoTrust?: boolean;
  /** 并行定时任务派发并发窗口（1–20，缺省 5）。 */
  cronParallelConcurrency?: number;
  /** 模型展示管理黑名单（opencode / omp）：设置页据此渲染每行的隐藏态。
   *
   *  **恒下发数组**（未设置 = `[]`）：手机端靠 `undefined` 与 `[]` 区分
   *  「桌面版本较旧、没这个功能」（只读态）与「有功能、当前一个都没隐藏」（可写）。
   *  写入 = **增量** `{add,remove}`（见下方 `*HiddenModelsDelta`）。 */
  opencodeHiddenModels?: string[];
  /** omp 的隐藏模型黑名单。 */
  ompHiddenModels?: string[];
  /** 跨引擎子代理（cyberslots-agents MCP）配置。 */
  xagent?: XAgentSettings;
}

export interface PublicRaceSettingsPatch {
  enableRacerC?: boolean;
  defaultPreJudgeMode?: RemoteRaceDefaults['defaultPreJudgeMode'];
  defaultDesignateStrategy?: RemoteRaceDefaults['defaultDesignateStrategy'] | null;
  roles?: Partial<Record<keyof RemoteRaceDefaults['roles'], Partial<RemoteRaceRoleDefault>>>;
}

/** settings.update 可修改字段：与 PublicSettings 同构，但嵌套对象允许部分更新。
 *  `workspaces` 与 `screencast` 恒排除：工作区实体只能经 workspace.* RPC 增删改，
 *  观测档位是桌面独占 —— 放进 patch 就等于让手机端整表覆盖桌面真源。
 *  `opencodeHiddenModels` / `ompHiddenModels`（读投影，整表）
 *  同样排除：写入走 `*Delta` 增量，见下。 */
export type PublicSettingsPatch = Partial<
  Omit<PublicSettings, 'notifications' | 'vision' | 'browserUse' | 'engineDefaults' | 'antigravityWarmup' | 'stt' | 'errorRetry' | 'workspaces' | 'screencast' | 'deviceMonitor' | 'opencodeHiddenModels' | 'ompHiddenModels' | 'usageGrouping' | 'race' | 'xagent'>
> & {
  race?: PublicRaceSettingsPatch;
  /** 重试设置按字段部分更新（未提供的字段沿用桌面已调好的值）。 */
  errorRetry?: Partial<{ enabled: boolean; maxAttempts: number }>;
  notifications?: Partial<PublicSettings['notifications']>;
  browserUse?: Partial<PublicSettings['browserUse']>;
  engineDefaults?: Partial<Record<string, Partial<PublicEngineDefaults>>>;
  stt?: PublicSTTSettingsPatch;
  deviceMonitor?: Partial<DeviceMonitorSettings>;
  /** 预热配置按字段部分更新（未提供的字段沿用桌面已调好的值）。 */
  antigravityWarmup?: AntigravityWarmupSettingsPatch;
  xagent?: Partial<XAgentSettings>;
  /** 模型展示黑名单：**增量**写（`{add,remove}`），主进程对权威当前值合并。
   *  不是整表 —— 整表会替用户没看过的 slug 做断言并静默抹掉另一端的改动。 */
  opencodeHiddenModelsDelta?: HiddenModelsDelta;
  ompHiddenModelsDelta?: HiddenModelsDelta;
};

export interface RemoteCronTask {
  id: string;
  name: string;
  cron: string;
  crons?: string[];
  /** 触发时发送的 prompt（手机端新建/编辑定时任务需要回传；列表也展示摘要）。 */
  prompt?: string;
  engine: EngineId;
  cwd?: string;
  modelId?: string;
  effort?: string;
  workspaceId?: string;
  attachments?: RemoteCronAttachment[];
  enabled: boolean;
  sessionId?: string;
  /** 多绑对话（批量任务）；与 sessionId 单绑字段并存，读取时合并去重。 */
  sessionIds?: string[];
  /** 多目标依次执行；缺省 = 并行。 */
  serial?: boolean;
  /** 串行时出错即停；缺省 = 跳过继续。 */
  stopOnError?: boolean;
  /** 派发前把每个目标切到该引擎（lazy fork + 绑定自动迁移）；缺省 = 跟随各对话。 */
  switchEngine?: EngineId;
  /** dsh agent preset（仅 dsh 消费）。 */
  agentPreset?: string;
  /** 自动换引擎时的上下文交接策略（桌面 CronTask.handover 同构）：auto（缺省）=
   *  全量装得下则全量、装不下走「正文全留」（keep-prose）并留账；full-or-fail = 装不下即
   *  item 失败。**历史值 `{recent:N}` 已于 2026-09-27 删除**（归一化为 auto）。 */
  handover?: 'auto' | 'full-or-fail';
  onceAt?: number;
  onceAfter?: 'disable' | 'delete';
  createdAt: number;
  lastRunAt?: number;
  lastResult?: 'ok' | 'error';
  lastSessionId?: string;
  /** 绑定会话全部已归档导致的调度暂停标记（还原归档时恢复）；手机端据此呈现暂停态。 */
  pausedByArchive?: boolean;
}

// ------------------------------------------------------------ cron runs（多目标批量任务运行台账）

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

/** 已配对上下文  独立 PWA/浏览器上下文的一次性迁移码（10 分钟有效）。 */
export interface DeviceTransferCode {
  v: 1;
  relay: string;
  /** 全部候选中继（含主地址，多归）；缺省回退 [relay]。 */
  relays?: string[];
  hostId: string;
  ticket: string;
  expiresAt: number;
}

export type SessionExportFormat = 'markdown' | 'json' | 'text';

export interface SessionExportDataRequest {
  sessionId: string;
  format?: SessionExportFormat;
  includeThinking?: boolean;
  includeTools?: boolean;
}

export interface SessionExportDataResult {
  content: string;
  fileName: string;
  size: number;
  format: SessionExportFormat;
  defaultHostDir: string;
  messageCount: number;
  totalTurns: number;
}

export interface SessionExportToHostRequest {
  sessionId: string;
  targetDir: string;
  fileName: string;
  content: string;
}

export interface SessionExportToHostResult {
  ok: boolean;
  path?: string;
  bytes?: number;
}

// ---------------------------------------------------------------- 手机端日志回传

/** 手机端运行期日志单条（device.logs 的 entries 元素）。
 *  与桌面 `RendererLogEntry` 同形 —— 桌面复用同一条落盘通道（脱敏 + 截断）。 */
export interface RemoteLogEntry {
  ts: number;
  level: 'debug' | 'info' | 'warn' | 'error';
  scope: string;
  msg: string;
  data?: Record<string, unknown>;
  err?: { name?: string; message: string; stack?: string };
}

/** 上次异常启动的面包屑结论（device.logs 的 boots 元素）。
 *  字段为摘要，正文/路径不进（与日志系统 data 口径一致）。 */
export interface RemoteBootVerdict {
  bootId: string;
  outcome: 'crash' | 'crash-suspect' | 'reload-crash';
  confidence: 'high' | 'mid' | 'low';
  lastMark?: string;
  lastMarkAt?: number;
  navType?: string;
  mode?: string;
  buildAt?: string;
  hash?: string;
  startedAt?: number;
  endedAt?: number;
  reachedAuthOk?: boolean;
  errors?: { scope: string; name?: string; message: string }[];
}

