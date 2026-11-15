/**
 * 协议类型 — src/shared/remote.ts 的同构精简拷贝（无 Electron/Node 依赖）。
 * 修改桌面端协议时同步此文件（字段只增不改语义）。
 *
 * 赛马（race.*）wire 类型不再手抄：词表/投影直接 `export type … from '@shared/race'`
 * 与 `'@shared/remote'` 再导出（唯一放宽是角色配置的 `engine`，见下方注释）。
 */

import type { BackgroundTaskKind, BackgroundTaskStatus } from '@shared/backgroundTask';
import type { ErrorDetail } from '@shared/errorDetail';
import type { RemoteSubagentActivity } from '@shared/subagentLiveness';
import type {
  RemoteRaceResult,
  RemoteRaceRoleConfig as SharedRemoteRaceRoleConfig,
  RemoteRaceDefaults,
  RemoteRaceRoleDefault,
} from '@shared/remote';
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

export interface RpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}
export interface RpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}
export interface RpcEvent {
  jsonrpc: '2.0';
  method: string;
  params: unknown;
}

/** relay 控制帧（手机只关心 host 的生死）。 */
export interface RelayControlFrame {
  v: 1;
  relay: true;
  rpc: { jsonrpc: '2.0'; method: string; params: Record<string, unknown> };
}

export type Envelope = { v: 1; rpc: RpcResponse | RpcEvent | RpcRequest };

export type EngineId = string;
export type PermissionMode = 'default' | 'auto' | 'yolo';
export type SessionStatus = 'starting' | 'idle' | 'running' | 'awaiting' | 'error' | 'closed';

export interface SessionCapabilities {
  goal: boolean;
  steer: boolean;
  fork: boolean;
  compact: boolean;
  swarm?: boolean;
  /** 中途替换 goal（busy 时编辑立即生效、不打断在跑回合）：codex 支持；
   *  不支持的引擎 busy 时隐藏 goal 编辑入口、goal 提交退回队列。 */
  goalLiveEdit?: boolean;
  /** 引擎原生塔模式开关（kimi KAP tower_mode）；无原生面的引擎不渲染。
   *  手机端只读展示（塔的开关与看板在桌面操作）。 */
  tower?: boolean;
  /** 「引导中可撤回」：桌面端 claude/opencode/dsh 提供撤回通道；手机端只读投影，
   *  旧快照缺此字段 = 不支持。 */
  steerCancel?: boolean;
}

/** 桌面排队队列投影（session.queued 推送 / session.getQueued 拉取；桌面
 *  shared/remote.ts RemoteQueuedItem 同构拷贝）。 */
export interface RemoteQueuedItem {
  id: string;
  text: string;
  imageCount?: number;
  /** 手机上传的非图片附件张数（remote-attachments 文档；队列行徽标）。 */
  documentCount?: number;
  /** 文件引用路径（非图片附件）：手机端魔法贴气泡/编辑回填切分用。 */
  fileAttachments?: string[];
  /** 引导已注入运行中回合、等待引擎消费（user.echo）。 */
  steering?: boolean;
  /** steer 是否已被引擎受理：false = 仍在途/尚未受理（只显示 spinner，不显示撤回入口）；
   *  缺省（旧快照）= 已受理。 */
  steerAcked?: boolean;
  /** 该队列项按 Goal 提交（回合结束后桌面派发走 setGoal 而非普通回合）。 */
  goal?: boolean;
}

export interface RemoteSteerQueuedResult {
  ok: true;
  steered?: boolean;
  /** 桌面回执超窗，操作仍未决；以队列快照对账，不按失败处理。 */
  pending?: boolean;
}

/** 队列项被桌面派发消费的通知载荷（session.queueConsumed 推送；桌面
 *  shared/remote.ts RemoteQueueConsumedItem 同构拷贝）。仅派发消费时推送，
 *  手动删除/编辑不推——供消息流桥接 pending 气泡精确区分两者。 */
export interface RemoteQueueConsumedItem {
  id: string;
  text: string;
  imageCount?: number;
  /** 手机上传的非图片附件张数（桥接 pending 气泡显示文档徽标）。 */
  documentCount?: number;
  /** 文件引用路径（非图片附件）：桥接 pending 气泡的魔法贴切分用。 */
  fileAttachments?: string[];
  goal?: boolean;
}

/** terminal.open 返回：replay = 既有 PTY 的原始输出回放（新建 PTY 时为空串），
 *  手机端 xterm 据此重建滚动历史。事件流走 terminal.data（{ sessionId, data, terminalId? }：
 *  terminalId 存在 = 桌面 tab 只读附着源的输出，缺省 = 手机自己的 remote 终端）。 */
export interface RemoteTerminalOpenResult {
  replay: string;
}

/** terminal.list 返回的桌面终端条目（手机端只读查看候选；id = 桌面 PTY key，
 *  attach/detach 回传用）。 */
export interface RemoteTerminalEntry {
  id: string;
  cwd: string;
}

// ─── 远程画面观测（screencast；桌面 src/shared/remote.ts 同构拷贝）───

export type RemoteScreencastKind = 'browser' | 'computer';
export type RemoteScreencastDesired = 'auto' | RemoteScreencastKind;

export interface RemoteScreencastFrameMeta {
  title?: string;
  url?: string;
  deviceWidth?: number;
  deviceHeight?: number;
  screenWidth?: number;
  screenHeight?: number;
}

/** screencast.frame 推送：data = base64 JPEG；滞后 >1.5s 的帧直接丢弃。
 *  二进制通道（screencastBinary 线格式）解码后 data 填本地 blob: URL 并以
 *  blob=true 标记（随用随 revoke，不可持久化）。 */
export interface RemoteScreencastFrame {
  sessionId: string;
  frameId: number;
  timestamp: number;
  kind: RemoteScreencastKind;
  data: string;
  blob?: boolean;
  width: number;
  height: number;
  metadata?: RemoteScreencastFrameMeta;
}

export type RemoteScreencastPauseReason = 'occluded' | 'locked' | 'unavailable' | 'error';

export interface RemoteScreencastState {
  sessionId: string;
  activeKind?: RemoteScreencastKind | null;
  paused?: boolean;
  reason?: RemoteScreencastPauseReason;
  /** degraded=true 表示处于 poll 兜底档（低帧率）。 */
  degraded?: boolean;
  observers?: number;
  message?: string;
}

/** session.toolActivity 推送：browser/computer 工具 acting 投影（LivePill 数据源）。 */
export interface RemoteToolActivity {
  sessionId: string;
  kind: RemoteScreencastKind;
  acting: boolean;
  running: number;
  summary?: string;
  at: number;
}

export interface RemoteScreencastSubscribeResult {
  ok: true;
  activeKind: RemoteScreencastKind | null;
}

export interface RemoteScreencastSnapshotResult {
  frame: { kind: RemoteScreencastKind; data: string; width: number; height: number } | null;
}

export interface RemoteScreencastUnlockResult {
  ok: true;
  expiresAt: number;
}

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

/** 观测能力投影（settings.getPublic 的 screencast 字段）。 */
export interface PublicScreencastSettings {
  browserEnabled: boolean;
  computerEnabled: boolean;
  inputEnabled: boolean;
  pinSet: boolean;
  ttlMin: number;
  everydayInput: 'off' | 'pin';
  computerInput: 'off' | 'pin';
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

/** 「定时任务去向」rail 表态动作：move=跟随迁移 / copy=复制一份 / keep=保持原样。 */
export type CronRailDecision = 'move' | 'copy' | 'keep';

/**
 * 「定时任务去向」rail（桌面 SessionMeta.cronRail 的远程投影）：fork / 切引擎
 * 产生新会话时挂在子会话上的一次性把关。taskIds 是创建那一刻源会话绑定任务的
 * id 快照（成员资格冻结，之后新增的任务不进候选），行内容对这批 id 实时读取；
 * 用户表态（decision 落定）后 rail 永久消失，不再因源会话变化重新点亮。
 */
export interface CronRailState {
  /** 源会话（fork / 切引擎时的父会话）。 */
  from: string;
  /** 创建 rail 时源会话绑定任务的 id 快照。 */
  taskIds: string[];
  /** 已表态；缺省 = 未表态（rail 展示中）。 */
  decision?: CronRailDecision;
  /** 表态落定时间（ms）。 */
  at?: number;
}

/** rail 表态里某项未能处理的原因（rail 保留时的说明文案依据）。 */
export type CronRailSkipReason = 'missing' | 'notBound' | 'running' | 'onceCopy';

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

export interface SessionSummary {
  id: string;
  engine: EngineId;
  title: string;
  titleUpdatedAt?: number;
  cwd: string;
  /** 命名多目录工作区实体 id（普通项目/聊天会话缺省）——首页按工作区聚合分组，
   *  不随 active 目录切换而分裂；实体已删（孤儿）时消费侧按 cwd 回落项目分组。 */
  workspaceId?: string;
  /** 会话级多根工作区（普通项目会话缺省）；列表卡显示「cwd 基名 +N」。 */
  workspaceRoots?: string[];
  status: SessionStatus;
  chatMode: 'chat' | 'work';
  modelId: string;
  effort?: string;
  permissionMode: PermissionMode;
  planMode: boolean;
  /** dsh 会话的 agent preset（仅 dsh 有值）—— 与桌面 shared/remote.ts 的
   *  SessionSummary 同构。手机端 Plan 开关门控消费它（planModeSupported 按 preset
   *  分档：minimal 不支持）。 */
  agentPreset?: string;
  unread?: boolean;
  pinned: boolean;
  /** 锁定对话：锁定时禁止归档，手机端归档入口需禁用/提示。 */
  locked?: boolean;
  updatedAt: number;
  /** 创建时刻（可选投影：旧桌面不下发，消费处 `?? updatedAt` 回退，规则 75）。 */
  createdAt?: number;
  archivedAt?: number;
  completedAt?: number;
  interrupted?: { at: number };
  /** 父会话 ID（fork 或切引擎产生）。 */
  parentId?: string;
  /** 切换引擎接管标记（forkToEngine 产物）。 */
  chained?: boolean;
  /** 「定时任务去向」rail 状态（fork / 切引擎产物的子会话；表态后 decision 落定）。 */
  cronRail?: CronRailState;
  /** 隔离 worktree 任务分支名（非 worktree 会话缺省）——列表/头部徽标展示用。 */
  worktreeBranch?: string;
  /** worktree 会话的用户侧源目录（cwd 反映射；普通会话缺省）——项目名/分组键用。 */
  worktreeSource?: string;
  /** 隔离检出 → 源仓库的逐条目映射（非 worktree 会话缺省）——工作区管理把检出路径
   *  换回用户可读的源项目名/路径展示（桌面 shared/remote.ts 同构）。 */
  worktreeEntries?: { path: string; sourceRepo: string }[];
}

/** worktree.inspect 响应 — 创建流「隔离 worktree」开关可用性预查：
 *  available = 至少一个 git 目录；nonGitFolders = 无 git 将直通源路径的目录。 */
export interface WorktreeInspectResult {
  available: boolean;
  nonGitFolders: string[];
}

// ─── worktree 合流（手机端抽屉；桌面 shared/ipc.ts 同构精简拷贝）───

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
  /** 分支已全并入基线（外部合并）：无需合并动作，只剩清理路径。 */
  alreadyMerged?: boolean;
  /** merge-tree 虚拟合并预演的冲突文件清单；null = 未预演。 */
  conflictFiles: string[] | null;
  /** 基分支当前检出处（finalize 走 ff-only merge）；null = 未检出（update-ref CAS）。 */
  baseCheckedOutAt: string | null;
  /** 源目录与合流触及文件**类型对撞**的未提交改动清单：非空 = 阻断，须回源目录提交或 stash。 */
  baseDirtyFiles?: string[];
  /** 源目录与合流触及文件**纯修改型重叠**的未提交改动清单：不阻断 —— finalize 走
   *  临时 stash 自动通道（行级冲突全回滚），面板如实披露将临时收起。 */
  baseAutoStashFiles?: string[];
}

/** 合流预检汇总：mergeable = 至少一条目有新增提交且无硬阻断。 */
export interface WorktreeMergePrecheck {
  entries: WorktreeMergePrecheckEntry[];
  /** 任一条目有脏文件 —— 须先提交（可让 AI 提交）。 */
  dirty: boolean;
  /** 任一条目可合流（commitsAhead>0 且非 baseMissing/branchSwitched）。 */
  mergeable: boolean;
  /** 全部条目无新增提交 —— 无需合并，可直接清理。 */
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
  /** 任一条目进入冲突态 —— UI 转冲突解决流（AI/中止）。 */
  conflicted: boolean;
  /** 全部应合并条目均已就绪（finalize 可一口气走完）。 */
  readyToFinalize: boolean;
}

export interface WorktreeMergeFinalizeEntry {
  sourceRepo: string;
  branch: string;
  status: 'done' | 'error';
  /** 基分支 ff 后的新 tip（done 时）。 */
  baseTip?: string;
  /** 本次 ff 临时收起并在合流后自动恢复的源目录未提交改动文件数（缺省 = 未动用）。 */
  autoStashCount?: number;
  error?: string;
}

export interface WorktreeMergeFinalizeResult {
  entries: WorktreeMergeFinalizeEntry[];
  ok: boolean;
  /** 会话已回到源目录（cleanup 自动绑定 returnToSource 且全部成功）。 */
  returned: boolean;
}

/** worktree.mergePrecheck 响应：precheck 为 null = 非 worktree 会话。
 *  lastRef = 当前会话是隔离区最后一个引用（false 时禁用「合并后删除隔离区」）。 */
export interface WorktreeMergePrecheckRpcResult {
  precheck: WorktreeMergePrecheck | null;
  lastRef: boolean;
}

/** worktree.mergeDispatch 请求：主进程按设置模板 + 语言构建 AI 派发提示词
 *  （提交脏仓 / 解决冲突），经 session.send 同链路投递。 */
export interface WorktreeMergeDispatchRequest {
  sessionId: string;
  kind: 'commit' | 'conflict';
  /** 自定义提交标题（仅 kind='commit' 且单个脏仓时注入，同桌面面板口径）。 */
  title?: string;
}

/** worktree.quickCommit 逐条目结果（抽屉「立即提交」程序化路径，主进程纯 git 不经引擎，
 *  桌面 src/shared/ipc.ts 同构拷贝）。 */
export interface WorktreeQuickCommitEntry {
  sourceRepo: string;
  branch: string;
  /** done = 已提交（hash 为短哈希）；noop = 本条目无脏改动；
   *  error = 本条目失败（error 携带原因），其余条目照常推进。 */
  status: 'done' | 'noop' | 'error';
  hash?: string;
  error?: string;
}

export interface WorktreeQuickCommitResult {
  entries: WorktreeQuickCommitEntry[];
  ok: boolean;
}

/** worktree.pendingSummary 响应 — 首页「仅看待合流」筛选 + 分支图标默认高亮数据源
 *  （桌面 remote.ts 同构精简拷贝）：key = sessionId（仅手机可见、未归档的 worktree 会话）；
 *  某会话缺席 = 无数据（视为无待合流）。ahead = 隔离区分叉点起尚未被基线包含的提交计数
 *  合计；merging = 有进行中的合并；dirty = 有未提交改动（含 untracked）。旧桌面不返回
 *  dirty 字段（undefined 按 false 处理，消费端勿用严格相等）。 */
export type WorktreePendingSummary = Record<string, { ahead: number; merging: boolean; dirty?: boolean }>;

/** session.create 响应：桌面直接回传新会话投影，手机端插入本地列表即可
 *  立即跳转渲染，不必再等 session.list 刷新往返。旧桌面可能缺 session 字段，
 *  消费端需回退到 refreshSessions。 */
export interface SessionCreateResult {
  sessionId: string;
  session?: SessionSummary;
}


export interface SearchHit {
  sessionId: string;
  messageId?: string;
  kind: 'title' | 'content';
  snippet: string;
  msgKind?: string;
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
 *  模型窗口本身时照常 fork（行条兜底），其余须由用户显式选 keep-prose 再发起。 */
export interface RemoteEngineSwitchPlan {
  tier: 'ok' | 'tight' | 'over' | 'unknown';
  seedChars: number;
  estTokens: number;
  window?: number;
  turns: number;
  targetModelId: string;
  ratio?: number;
  /** 目标引擎有可用原生交接 codec。交互是否拦截见 `fullHandoverBlocked`：
   *  仅原生估算 > 模型窗口时放行（切后行条兜底），其余 over 仍交决策框。 */
  nativeCapable?: boolean;
  /** 目标模型解析问题；not-in-catalog = 明确不可用，必须阻断并提示换模型。 */
  targetModelIssue?: 'not-in-catalog' | 'window-not-declared' | 'catalog-unavailable';
  /** over 档的出路测算：窗口未知时按 40k 声明预算，并在文案里披露。 */
  keepProseFit?: RemoteEngineSwitchFit;
}


export type SafeSessionMeta = SessionSummary & {
  createdAt: number;
  parentId?: string;
  chained?: boolean;
  /** 会话级工作区（slot 顺序）；旧桌面/普通项目会话可能缺省。 */
  workspaceId?: string;
  workspaceRoots?: string[];
};

/** sidechat.open 响应：分支 meta 投影 + fork 锚点信息（手机端据此切片种子
 *  历史、展示分叉缝）。forkSeedCount 为 fork 时从父会话继承的历史条数。 */
export type SidechatOpenResult = SafeSessionMeta & {
  forkSeedCount?: number;
  forkAnchorText?: string;
};

export type ToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'canceled' | 'proposed';

export interface PlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: string;
}

export interface PermissionOptionViewLite {
  optionId: string;
  name: string;
  kind: string;
  description?: string;
}

/** 子代理任务卡过程事件（桌面 RemoteSubagentEvent 同构，kind 宽化为 string）。 */
export interface RemoteSubagentEvent {
  kind: string;
  title: string;
  detail?: string;
}

/** 子代理角色（桌面 SubagentRole 同构）：手机端只编辑 model，其余字段原样回传不丢。 */
export interface SubagentRole {
  slug: string;
  displayName: string;
  icon?: string;
  description: string;
  prompt: string;
  tools?: string[];
  /** 'inherit' = 不覆盖（引擎自身解析）。 */
  model: string;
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

/** 子代理过程流条目（桌面 SubagentTranscriptEntry 同构投影，字段已按远端上限截断）。 */
export interface RemoteTranscriptEntry {
  seq: number;
  kind: 'text' | 'think' | 'tool_call' | 'tool_result' | 'notice';
  text?: string;
  input?: string;
  output?: string;
  toolCallId?: string;
  toolKind?: string;
  /** 引擎原始工具名（与展示目标 `text` 分离；旧数据缺省时按 `text` 兜底）。 */
  toolName?: string;
  /** 工具执行中增量输出标记：true 时即使已有 output 仍为 in_progress。 */
  streaming?: boolean;
  /** notice 条目的严重级别。 */
  noticeLevel?: 'info' | 'warning' | 'error';
  ok?: boolean;
  ts: number;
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

/** 子代理任务卡视图（桌面 TaskCard 同构投影）：仅 task 类工具调用携带。
 *  结果摘要复用既有 detail 字段（桌面 TaskCard 的 summary 同源 c.text）。 */
export interface RemoteTaskCardView {
  /** 原始派发任务，与回执/结果分开保留。 */
  taskPrompt?: string;
  taskPromptTruncated?: boolean;
  /** 引擎未下发任务书（中性占位；与 taskPrompt 互斥）。 */
  taskPromptMissing?: boolean;
  /** oh-my-pi headless 子代理强制免审批标（原样透传）。 */
  autoApproved?: boolean;
  /** 派发回执标记（原样透传）：detail 为派发 ack 而非执行结果，标签正名。 */
  receipt?: boolean;
  /** 后台子代理标记（与 ToolCallContent.background 同源）：
   *  跨回合在引擎侧后台运行，真终态由引擎后续事件驱动。 */
  background?: boolean;
  /** 跟踪能力（源 ToolCallContent.bgTracking）：detached = 引擎无逐任务终态事件，
   *  手机端据此渲染中性「已派发 · 不再跟踪」微标（与桌面同判据，见 @shared/taskExecBadge）。 */
  bgTracking?: 'live' | 'detached';
  /** 兜底收尾标记（源 ToolCallContent.bgFallbackSettled）：回合结束兜底收敛，
   *  手机端据此渲染「可能仍在引擎侧继续」的中性说明（后续引擎帧到达即由折叠层擦除）。 */
  bgFallbackSettled?: boolean;
  /** 后台任务等待卡标记（原样透传，源 UnifiedMessage.content.bgWait）：卡头图标
   *  用沙漏而非子代理星环 —— 这张卡是引擎「等后台任务」工具调用，不是子代理。 */
  wait?: boolean;
  /** 进度流：最新进度行 + 尾部输出（尾截）+ 过程事件（只留尾部）+ 过程流。 */
  /** `activity` = 子代理存活信号（`@shared/subagentLiveness`；已折算成 `idleMs`）。 */
  progress?: {
    line?: string;
    tail?: string[];
    events?: RemoteSubagentEvent[];
    transcript?: RemoteTranscriptEntry[];
    activity?: RemoteSubagentActivity;
  };
  /** 大正文「未随帧下发」标记（truthy-only，只发 true；缺省即已内联）：
   *  终态且超阈值的字段不随投影下发，手机端展开时经 `session.messageBody` 取回全文。
   *  标记 ≠ 截断：数据层仍是全文，只是把传输时机从「进会话」挪到「展开」。 */
  eventsDeferred?: true;
  tailDeferred?: true;
  transcriptDeferred?: true;
  /** 子代理实际模型与执行统计。 */
  subagent?: {
    model?: string;
    /** 引擎侧同级唯一子代理名（dsh catalog v3；与 ToolCallContent.subagent.name 同源）。 */
    name?: string;
    /** 模型来源：engine = 引擎自报（权威，claude 的 resolvedModel / codex spawn item 的 model）；
     *  inherited = 引擎未报，按引擎语义（子代理继承主模型）推断 —— 卡面必须以 ≈ 与权威值区分
     *  渲染，不得伪装成实测值（与桌面 ToolCallContent.subagent.modelSource 同形同口径）。 */
    modelSource?: 'engine' | 'inherited' | 'configured';
    modelsUsed?: string[];
    /** 本应用为该角色配置的模型 + 是否发生漂移（与桌面 ToolCallContent.subagent 同源）。 */
    configured?: string;
    drift?: boolean;
    /** 子代理类别（各引擎派发入参的类别名，卡头徽标数据源）。 */
    agentType?: string;
    /** 引擎侧子代理 id（单独取消的寻址键；不是展示字段）。批量派发一张卡多个 id。 */
    ids?: string[];
    /** 该卡全部成员 id（含已终态；完整历史按 [0] 寻址）。 */
    transcriptIds?: string[];
    stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
    /** 拆卡重试代次（仅拆卡路径；折叠层据此 reset 旧 run 的转录/正文）。 */
    runEpoch?: number;
    /** 结果正文来源（preview 时卡面显示「预览」中性标注）。 */
    resultSource?: 'output' | 'preview' | 'merge';
  };
}

/** Claude Code Monitor 工具的监控任务视图（桌面 MonitorTaskView 同构投影）。
 *  手机端只读展示：目标、有界事件尾部、状态、超时。`target` 是命令原文/URL；
 *  `events` 原样下发（主进程已按 50 条有界，数据层不截断）。
 *  **不带 startedAt**：耗时一律用主进程算好的 `elapsedMs`（契约 347，禁止跨机时钟）。 */
export interface RemoteMonitorView {
  kind: 'command' | 'ws';
  target: string;
  timeoutMs: number;
  elapsedMs?: number;
  eventCount?: number;
  lastEvent?: string;
  events?: string[];
  exitCode?: number;
  timedOut?: boolean;
}

/** 技能提案条目（与 src/shared/remote.ts 的 RemoteSkillProposalItem 同步维护）。
 *  `skillMd` 是完整 SKILL.md 原文：内联或按需下发只影响传输时机，内容永不截断。 */
export interface RemoteSkillProposalItem {
  name: string;
  kind: 'new' | 'improvement';
  target?: string;
  description: string;
  evidence?: string[];
  /** 完整 SKILL.md；`skillMdDeferred` 置位时缺省，展开时经 `session.messageBody` 取回。 */
  skillMd?: string;
  /** skillMd 未随帧下发（truthy-only）：终端态且超阈值。标记 ≠ 截断。 */
  skillMdDeferred?: true;
}

/** 一次工具调用的技能提案视图（与桌面同构）。 */
export interface RemoteSkillProposalsView {
  items: RemoteSkillProposalItem[];
}

/** session.messageBody 返回 —— 单条工具调用的**全文正文**（按需拉取，替代随帧下发）。
 *  投影只带「未下发」标记时，展开卡片前用本方法取回；**恒回全文、永不截断**。
 *  与 src/shared/remote.ts 同步维护（R3 协议 parity 门禁配对）。 */
export interface RemoteMessageBody {
  detail?: string;
  command?: string;
  patch?: string;
  diff?: { path: string; oldText?: string; newText?: string };
  progress?: { events?: RemoteSubagentEvent[]; tail?: string[]; transcript?: RemoteTranscriptEntry[] };
  /** 技能提案全文（含被投影层 defer 的 `skillMd`）。 */
  skillProposals?: RemoteSkillProposalsView;
  /** 拆卡 runEpoch / 结果来源：延迟正文取回时用于判断 body 是否属于旧 run。 */
  subagent?: { runEpoch?: number; resultSource?: 'output' | 'preview' | 'merge' };
}

/** 技能投影目标（桌面 @shared/types 的 SkillTargetId 同形镜像）。 */
export type SkillTargetId = 'codex' | 'kimi' | 'claude' | 'opencode' | 'generic';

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

/** 选区引用魔法贴投影（桌面 shared/remote.ts RemoteSelectionRef 同构拷贝）：
 *  marker 由桌面主进程预计算，手机端直接用作气泡切分锚点；快照正文经
 *  session.selectionSnapshot 按需拉取。 */
export interface RemoteSelectionRef {
  id: string;
  kind: 'code' | 'terminal' | 'annotation' | 'race_artifact';
  marker: string;
  name: string;
  rangeLabel?: string;
  path: string;
}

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
export type RemoteChatSelection = RemoteCodeSelection | RemoteTerminalSelection | RemoteAnnotationSelection;

export type RemoteMessage =
  | { kind: 'user'; id: string; turnId: number; text: string; createdAt: number; steer?: boolean; sentAsGoal?: boolean; imageCount?: number; documentCount?: number; documentNames?: string[]; fileAttachments?: string[]; selections?: RemoteSelectionRef[]; raceResult?: RemoteRaceResult }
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

/** 影子 git 判拒（桌面 ShadowRefusal 同构精简拷贝）：工作区级能力状态 ——
 *  该工作区的改动回退底座失效（盘根 / 工作树超限 / 影子仓库超限 / 规模扫描超时）。
 *
 *  ⚠️ **reason 联合类型必须与 `@shared/types.ShadowRefusal.reason` 逐字对齐**：
 *  本类型是手写拷贝、无 parity 守卫覆盖（`scripts/check-reuse.mjs` 的 R3 只比对
 *  它登记过的协议面），漏一个成员不会编译失败，只会让手机端把新 reason 落进
 *  `shadowRefusalRender` 的兜底分支、显示成「影子仓库超限」——**静默分裂**。
 *  改桌面侧那个联合类型时，务必同步这里。 */
export interface RemoteShadowRefusal {
  reason: 'drive-root' | 'too-large' | 'repo-too-large' | 'scan-timeout' | 'snapshot-failed';
  /** 判拒时观测到的规模（drive-root / snapshot-failed 无）。 */
  files?: number;
  bytes?: number;
}

/** 塔（Tower）只读快照 —— 桌面 `TowerSnapshot` 的同构拷贝（契约：RPC 投影
 *  **不含任何绝对路径**；`worktree` 只给相对名）。字段与桌面逐项对齐，
 *  `check-reuse.mjs` 的 R3 parity 会校验两侧声明一致。 */
export interface RemoteTowerSnapshot {
  status: 'ok' | 'not-initialized' | 'unowned-legacy' | 'owned-by-other-session' | 'version-mismatch' | 'malformed' | 'unreadable';
  base?: string;
  mode?: string;
  createdAt?: string;
  missions: Array<{
    id: string;
    title: string;
    kind: string;
    status: string;
    branch: string;
    worktree: string;
    owner?: string;
    deps: string[];
    tasksDone: number;
    tasksTotal: number;
    tasksDropped: number;
    blocker?: string;
    blockerCount: number;
  }>;
  roster: Array<{
    name: string;
    kind: string;
    missionId?: string;
    reviewTarget?: string;
    died: boolean;
    stoppedByUser: boolean;
    deathStatus?: string;
  }>;
  reviewGate: Array<{ target: string; round: number; status: string; merge: string }>;
  inboxCount: number;
  findingsCount: number;
  readAt: number;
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

/** 跨引擎后台任务台账的远程投影（`SessionRuntimeView.backgroundTasks` 元素）。
 *  与 `src/shared/remote.ts` 的同名声明逐字段同构（R3 parity），仅依赖
 *  `@shared/backgroundTask` 的 kind/status 值域；`link` 已摊平为
 *  toolCallId/messageId，桌面专用重字段（outputTail/detail/lastEvent 等）不下发。 */
export interface RemoteBackgroundTask {
  id: string;
  kind: BackgroundTaskKind;
  status: BackgroundTaskStatus;
  title: string;
  subtitle?: string;
  startedAt?: number;
  updatedAt: number;
  /** 主进程在**投影时刻**现算的已流逝毫秒 / 最终耗时。消费端以收帧时刻为锚点
   *  本地外推，**绝不本地时钟减远端时间戳**（契约 347/44）。 */
  elapsedMs?: number;
  /** 终态任务在**投影时刻**已结算多久（ms）：保留窗按收帧锚点本地外推。 */
  settledAgoMs?: number;
  progressText?: string;
  eventCount?: number;
  exitCode?: number;
  error?: string;
  timedOut?: boolean;
  cancellable: boolean;
  tracking: 'live' | 'detached' | 'unknown';
  owner?: 'engine' | 'host';
  toolCallId?: string;
  messageId?: string;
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
  };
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
} from '@shared/remote';

/** 赛马角色配置投影：canonical 的 engine 是 EngineId 联合，移端按 string 放宽。 */
export type RemoteRaceRoleConfig = Omit<SharedRemoteRaceRoleConfig, 'engine'> & { engine: EngineId };

/** 会话摘要（session.digests；桌面 src/shared/remote.ts SessionDigest 同构拷贝）：
 *  首页卡片 = 总控台同款驾驶舱的数据源 —— 上下文占用环 / todo 计划进度 /
 *  当前执行内容一行文字。全部字段可缺省，按缺省隐藏。 */
export interface SessionDigest {
  id: string;
  usage?: { used: number; size: number };
  /** 引擎后台任务计数：首页会话行的「后台运行中」徽标数据源。digest 的陈旧判据是
   *  消息文件签名，而 bg 变化不写消息 —— 服务端必须在 if/else 之后统一 overlay，
   *  否则「后台任务启动之后才连上手机的会话」永远看不到徽标。 */
  bg?: { alive: number; pending: number };
  /** 后台任务台账存在非终态工作（含 XAgent 宿主任务与引擎台账任务，不污染 bg 计数以守契约 502）。 */
  bgActive?: boolean;
  /** 宿主派生 XAgent 子任务最近活动时间（含未回传/已结算留存时间，纯排序期冒泡用）。 */
  xagentAt?: number;
  plan?: { done: number; total: number };
  activity?: string;
}

export interface EngineInfo {
  id: EngineId;
  label: string;
  available: boolean;
}

/** project.list 条目 — 桌面 NewSessionView 同口径（work 会话 cwd 去重）。 */
export interface RemoteProjectEntry {
  cwd: string;
  name: string;
}

/** workspace.list 条目 — 多目录工作区。`folders` 是工作区成员的**显示名**（路径末段，
 *  如 `alpha`）：首页「N 目录」胶囊点开要能看到成员清单，而完整绝对路径属桌面磁盘
 *  结构，永不下发（与既有「路径不外发」同一隐私边界）。 */
export interface RemoteWorkspaceEntry {
  id: string;
  name: string;
  folderCount: number;
  folders?: string[];
}

/** workspace.create 返回 — reused=true 表示该目录集合命中已有工作区实体，
 *  桌面侧直接复用（不产生重复实体）。 */
export interface RemoteWorkspaceCreateResult {
  workspace: RemoteWorkspaceEntry;
  reused: boolean;
}

/** fs.browse 条目 — 目录浏览器条目（只列子目录，不含文件）。 */
export interface RemoteFsEntry {
  name: string;
  path: string;
  /** 修改时间戳（毫秒） */
  mtime?: number;
}

/** fs.browse 返回 — path='' 表示根层（Windows 盘符列表）；parent 缺省 = 无上级。 */
export interface RemoteFsListing {
  path: string;
  parent?: string;
  dirs: RemoteFsEntry[];
  truncated?: boolean;
}

/** fs.resolve 返回 — 相对文件引用解析出的工作区内绝对路径。 */
export interface RemoteFsResolveResult {
  path: string;
}

/** fs.tree 条目 — 手机端只读文件树节点（目录 + 文件）。 */
export interface RemoteFsNode {
  name: string;
  path: string;
  dir: boolean;
}

/** fs.tree 返回 — 单层条目超过 5000 时截断（防巨型目录撑破手机 RPC/渲染）。 */
export interface RemoteFsTreeResult {
  nodes: RemoteFsNode[];
  truncated?: boolean;
}

/** fs.read 返回 — 手机端文件预览/编辑读取（默认截断 512KB；full=true 全量读，
 *  超 2MB 拒回 file_too_large 由手机端拒绝进入编辑）。imageUrl 命中时优先渲染图片。 */
export interface RemoteFileContent {
  path: string;
  text: string;
  truncated: boolean;
  ext: string;
  size: number;
  binary?: boolean;
  imageUrl?: string;
}

/** fs.exists 返回 — 已打开文件的失效探针（删除/重命名后预览与编辑态据此失效）。
 *  ENOENT → false；权限/网络盘等其它错误走 RPC error 抛出，调用方须把
 *  「reject」当「无法确认」而非「已删除」。 */
export interface RemoteFsExistsResult {
  exists: boolean;
}

/** fs.gitStatus 返回 — 各根合并后的叶文件状态（path → A/M/D/U/R）+ 被忽略
 *  路径清单（文件树置灰）。ignored 目录整条折叠、叶子文件逐条（桌面同源）。 */
export interface RemoteGitStatusResult {
  status: Record<string, string>;
  ignored: string[];
  truncated?: boolean;
}

/** fs.gitBase 返回 — 文件相对 HEAD 的基准内容与状态（预览 git gutter 用）。 */
export interface RemoteGitBaseContent {
  base: string | null;
  status: string;
}

/** session.changesList 条目 — 桌面 ChangeTracker 台账只读投影。 */
export interface RemoteSessionChangeEntry {
  path: string;
  name: string;
  adds: number;
  dels: number;
  status: 'modified' | 'added' | 'deleted' | 'accepted';
  sessions: number;
  tracked?: boolean;
  /** 归属证据强度：confirmed = 有回合归因；suspected = 仅工具窗口 mtime（E4
   *  疑似轨）；legacy = 旧台账或只有 touched、无回合记录。 */
  confidence?: 'confirmed' | 'suspected' | 'legacy';
  /** 回合落账后磁盘又被回合外改动（UI 可提示「外部修改」）。 */
  externalModified?: boolean;
  /** 回合统计里的「纯格式」增删近似（缺省 = 语言不安全或无法分解）。 */
  formatting?: { adds: number; dels: number; only: boolean };
}

/** session.changesDiff 返回 — 单个变更文件的 before/after（null = 不存在）。 */
export interface RemoteSessionChangeDiff {
  path: string;
  before: string | null;
  after: string | null;
  /** before/after 单侧超 512KB 时截断（防超大 diff 撑破手机 WebSocket）。 */
  truncated?: boolean;
}

/** 「回退到某提问」预览投影（session.undoPreview）。 */
/** 回退预览里「不会回退」的逐文件原因（与桌面 `UndoSkipReason` 同形）。 */
export type RemoteUndoSkipReason =
  | 'shared-no-attribution'
  | 'external-after-claim'
  | 'git-invisible'
  | 'suspect-only'
  | 'merge-conflict';

export interface RemoteUndoPreview {
  files: RemoteSessionChangeEntry[];
  unattributed: number;
  /** 回合落账后又被外部改写的绝对路径（仅提示，不阻断）。 */
  stale?: string[];
  /** 无法判断是否被外部改写的绝对路径（不是 stale）。 */
  unknown?: string[];
  /** 本次回退会主动跳过的文件 → 原因（仅提示，不阻断）。 */
  skipped?: Record<string, RemoteUndoSkipReason>;
  /** 该提问属于进行中的回合（steer）：回退会一并撤销本回合更早的编辑。 */
  sharedTurn?: boolean;
}

/** session.undo 返回（被移除的提问文本与附件，供输入框回填）。 */
export interface RemoteUndoResult {
  text: string;
  attachments?: string[];
  /** 附件中图片的 data URL（attachments 是桌面磁盘路径手机不可读，用此字段回填）。 */
  images?: string[];
  /** 附件中手机上传的非图片文档（remote-upload 路径，单条合计 base64 ≤ 10MiB），
   *  供输入框回填文件草稿；工作区文件引用不在此列。 */
  documents?: RemoteUserAttachment[];
  /** 被移除提问携带的选区引用快照（桌面端回填重建魔法贴用；手机端纯文本通道无选区胶囊概念，忽略）。
   *  桌面侧类型为 ChatSelection[]，移动端不消费故以 unknown[] 占位保持字段对齐。 */
  selections?: unknown[];
  /** 被移除的提问是作为 Goal 发送的：回填后重发必须恢复目标模式（goal 编辑语义）。 */
  sentAsGoal?: boolean;
}

/** slash.list 返回 — 斜线命令候选投影（桌面 shared/remote.ts 同构拷贝）。 */
export interface RemoteSlashItem {
  name: string;
  description: string;
  kind: 'skill' | 'command' | 'builtin';
  scope: 'global' | 'project';
}


/** session.workspaceUpdate 返回 — 与桌面投影同构；ambiguous 命中多个同名
 *  工作区实体时让用户选择后带 workspaceId 重试；untrusted 需先 trust.confirm。 */
export interface RemoteSessionWorkspaceUpdateResult {
  meta: SafeSessionMeta;
  ambiguous?: RemoteWorkspaceEntry[];
  untrusted?: { engine: EngineId; cwd: string };
}

/** session.send 附件载荷（图片或文档，base64；主进程落盘后走既有附件管线）。
 *  图片走 png/jpeg/webp/gif；文档按 `@shared/mobileAttachmentPolicy` 的白名单
 *  （pdf / office / 文本 / 代码）归一后落盘。 */
export interface RemoteUserAttachment {
  name?: string;
  mime: string;
  dataBase64: string;
}

/** 定时任务附件：桌面已有路径（string）或手机新上传的图片/文档载荷（base64）。 */
export type RemoteCronAttachment = string | RemoteUserAttachment;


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
    category: 'console' | 'network' | 'localStorage';
    title: string;
    url: string;
    count?: number;
    keys?: string[];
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

/** 浏览器 PushSubscription.toJSON() 形态；push.register RPC 提交给桌面。 */
export interface WebPushSubscription {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
}

/** push.config RPC 响应。 */
export interface WebPushConfig {
  supported: boolean;
  publicKey: string;
}

/** push.status RPC 响应：桌面侧当前设备是否有订阅。 */
export interface WebPushStatus {
  registered: boolean;
}

/** 推送订阅设备管理视图（与桌面端同构）。 */
export interface RemotePushDeviceView {
  deviceId: string;
  deviceName: string;
  endpointHost: string;
  createdAt: number;
  updatedAt: number;
  lastSeenAt?: number;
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

export interface RemoteEngineModelOption {
  value: string;
  /** 预拼长名（`provider / 展示名`）—— 语义不变；短名由
   *  `@shared/modelCatalog.modelOptionsFromWire` 在消费侧派生。 */
  label: string;
  efforts: string[];
  /** 引擎权威 provider id（分组键）。缺省 = 该引擎无 provider 概念。 */
  provider?: string;
  /** provider 友好名（组头文案）。缺省回落 provider。 */
  providerLabel?: string;
}

/** 引擎设置页模型/思考深度目录（settings 引擎分类用）。 */
export type RemoteEngineSettingsCatalog = Partial<
  Record<
    EngineId,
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

/** 模型展示管理行（`visibility.rows`）：与桌面设置页的 `VisibilityRow` 同形同源。
 *  `label` 是**裸展示名**，provider 分组靠 `providerID`/`providerName`，严禁切分 label。 */
export interface RemoteVisibilityRow {
  slug: string;
  providerID: string;
  providerName: string;
  label: string;
  contextWindow?: number;
}

export type STTProviderType = 'tencent-asr' | 'gemini-vertex';

export interface PublicTencentASRCredentials {
  secretId: string;
  hasSecretKey: boolean;
  appId?: string;
  engineModelType?: string;
  hotwordId?: string;
}

/** Vertex 脱敏公开凭据：只给配置状态，私钥永不下发（hasPrivateKey 供手机端判断是否已配好）。 */
export interface PublicVertexCredentials {
  projectId: string;
  location: string;
  clientEmail: string;
  hasPrivateKey: boolean;
}

export interface PublicSTTSettings {
  enabled: boolean;
  provider: STTProviderType;
  /** Vertex 专用：识别语言偏置（BCP-47，空数组 = 自动检测并允许代码混合）。 */
  languageCodes: string[];
  /** Vertex 专用：自定义词汇偏置。 */
  customVocabulary: string[];
  vertex?: PublicVertexCredentials;
  tencentAsr?: PublicTencentASRCredentials;
}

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

export interface DeviceMonitorSettings {
  thresholdPercent: number;
  minDurationSec: number;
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
  engineDefaults: Partial<Record<EngineId, PublicEngineDefaults>>;
  /** 子代理角色表（每引擎；与桌面 settings.subagentRoles 同源同形）。 */
  subagentRoles?: Partial<Record<EngineId, SubagentRole[]>>;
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
  engineDefaults?: Partial<Record<EngineId, Partial<PublicEngineDefaults>>>;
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

/** 模型展示黑名单增量（与 `@shared/remote` 的 `HiddenModelsDelta` 同构）。 */
export interface HiddenModelsDelta {
  add?: string[];
  remove?: string[];
}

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

/** 交接口径的值域（桌面 `@shared/types` 的 `EngineSwitchHandoverMode` **同形镜像**；
 *  check-reuse 的 R3 按**文本**比对声明，故这里必须同名同形，不能写成字面量联合）。
 *  keep-prose = 正文全留、工具输出按目标可用窗口回填；cron 自动交接装不下时走它。
 *  **`recent` 已删除**（2026-09-27）；但**旧持久化台账里可能仍有**，展示侧须有「旧档」
 *  兜底文案，不得让它落进 else 被报成 keep-prose。 */
export type EngineSwitchHandoverMode = 'full' | 'keep-prose';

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
   *    数个数量级，改以 `toolCalls`/`images`/`imagesSkipped` 如实披露（与桌面同口径）。 */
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
    /** keep-prose 的真实取舍（桌面同构）：保留完整输出 / 只剩标题行 / 其中子代理结论条数。 */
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
  /** 应用退出中断自愈标记（启动时 zombie 收敛打出；旧桌面可能不下发，消费方按缺省 false 处理）。 */
  interrupted?: boolean;
  items: CronRunItem[];
  endedAt?: number;
}

export interface UsageStatsQuery {
  startTs: number;
  endTs: number;
  engine?: string;
}

export interface UsageBucket {
  ts: number;
  questions: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
}

export interface ModelUsageRow {
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  /** 「自动合并」开启时才有：整组无命中费率 → 渲染「—」。 */
  unpriced?: boolean;
  /** 「自动合并」开启时才有：有价+无价混存 → 渲染「≥」。 */
  costPartial?: boolean;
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

export interface SessionModelCost {
  model: string;
  costUsd: number;
  input: number;
  output: number;
  cached: number;
  /** true = 该模型未匹配到费率（有实际用量但算不出价）→ 渲染层显示「—」而非 `¥0`。 */
  unpriced?: boolean;
  /** true = 该行有价+无价混存（自动合并把多来源并一行时）→ 金额为下限，加「≥」。 */
  costPartial?: boolean;
}

export interface SessionUsageCost {
  costUsd: number;
  costPartial: boolean;
  byModel: SessionModelCost[];
  /** genMs = 台账行携带的派生流生成时长；rateMs / rateOutput = 可信输出速率样本。 */
  ledger: { calls: number; input: number; output: number; cached: number; genMs: number; toolCalls: number; rateMs?: number; rateOutput?: number };
  /** 赛马归并（与桌面 SessionUsageCost 同构）：本对话作为宿主的全部赛马角色
   *  会话消耗合计；costUsd 已并入总额与 byModel。genMs = LLM 耗时，
   *  rateMs / rateOutput = 纯输出速率样本（旧快照缺省）。 */
  race: { sessions: number; calls: number; input: number; output: number; cached: number; costUsd: number; costPartial: boolean; genMs: number; rateMs?: number; rateOutput?: number };
  /** 存量回算的派生流生成时长（历史字段：ACP 时代 omp 会话只读回算；当前主进程
   *  不再产出，仅旧快照可能携带；只进速率分母不进分子）。 */
  backfillGenMs?: number;
}

/** 单回合预估费用（远程 RPC `session.turnUsageCosts`）。与桌面
 *  `TurnUsageCost` 同口径：费率表与算价代码恒留在主进程，手机端只取结果。 */
export interface RemoteTurnUsageCost {
  /** turn_end 消息 id（结果按它回填）。 */
  messageId: string;
  /** 原币金额（单位与 currency 一致）。 */
  cost: number;
  /** 费率条目原币。 */
  currency: 'usd' | 'cny';
}

export type QuotaProviderId = 'kimi' | 'minimax' | 'deepseek';

export interface QuotaTierInfo {
  name: 'five_hour' | 'weekly';
  utilization: number;
  resetsAt?: number;
}

export interface ProviderQuotaInfo {
  provider: QuotaProviderId;
  ok: boolean;
  error?: string;
  tiers?: QuotaTierInfo[];
  balances?: Array<{ currency: string; amount: number }>;
  queriedAt: number;
}
export type OmpModelFamily = 'claude' | 'gemini' | 'openai';

/**
 * 配额通道（与桌面 `@shared/types` 同源）：
 * `gemini-argon` = Gemini 4 Argon 的独立周桶，必须与 `gemini` 主池**分开**分组
 * 展示（独立第 3 徽标组）；两者 window.id 同为 'weekly'，只有 channel 能区分。
 */
export type OmpQuotaChannel = 'claude' | 'gemini' | 'gemini-argon';

export interface OmpQuotaWindow {
  family?: OmpModelFamily;
  /** 分组/去重键；旧版桌面投影可能缺省 → 回落 `family`。 */
  channel?: OmpQuotaChannel;
  windowId: string;
  windowLabel: string;
  remainingFraction: number | undefined;
  resetsAt: number | undefined;
  /** 可选通道展示名（如 Antigravity 的 thirdParty 归入 claude 通道后展示
   *  「Claude / GPT」）；缺省回落通道徽标名，旧数据行为不变。 */
  channelLabel?: string;
  status: string;
}

export interface OmpAccountQuota {
  /** 账号展示名（如 Antigravity 账号槽位「账号 1」）；缺省回落 email。 */
  label?: string;
  email?: string;
  windows: OmpQuotaWindow[];
  /** true = 账号已存在、额度仍在后台查询（首屏先出账号卡）。 */
  pending?: boolean;
}

export interface OmpQuota {
  ok: boolean;
  error?: string;
  accounts: OmpAccountQuota[];
  queriedAt: number;
}

export interface AuthResult {
  ok: true;
  protocolVersion: number;
  deviceId: string;
  deviceName: string;
  hostName: string;
  appVersion: string;
  deviceToken?: string;
  /** 桌面当前生效的全部中继候选（多归）；每次 auth 成功刷新本机候选列表。 */
  relays?: string[];
}

export interface PairingOffer {
  v: 1;
  protocolVersion: 1;
  relay: string;
  /** 全部候选中继（含主地址，多归）；缺省回退 [relay]。 */
  relays?: string[];
  hostId: string;
  invite: string;
  expiresAt: number;
  hostName: string;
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

/** session.getTurnOutline 单条回合目录投影（全量历史轻量摘要，不含工具调用大报文）。 */
export interface RemoteTurnOutlineItem {
  id: string;
  turnIndex: number;
  msgIndex: number;
  question: string;
  imageOnly?: boolean;
  heading?: string;
  snippet?: string;
}

/** session.getTurnOutline 返回体。 */
export interface RemoteTurnOutlineResult {
  totalMessages: number;
  items: RemoteTurnOutlineItem[];
}
