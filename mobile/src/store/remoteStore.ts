/**
 * remoteStore — 手机端全局状态（zustand + persist）。
 *
 * 持久化语义在 `remotePersist.ts`（partialize 恰好 10 键：连接凭据 6 项 +
 * queues / drafts / draftFiles / locallyRead）。draftImages 纯内存；queues 的
 * imageDatas 持久化时剥离只留 imageCount；超长草稿整条跳过、绝不裁剪。
 * approvals 由 approval.list + approval.new/resolved 双源维护；消息不增量
 * append —— 一律 invalidateMessages 后整页 refetch（turnEnded 三段式）。
 * 只读分页 helper（自适应页大小 / 历史前插 / 尾部拉取）在 `../services/remoteRpc`，
 * 本文件只做薄包装 re-export，公开签名与导出名不变（契约 202）。
 */

import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { DevicePerformanceMetrics } from '@shared/deviceMetrics';

import { t } from '../i18n';
import { subscribeForeground } from '../hooks/useForeground';
import { dualStorage } from './storage';
import {
  type CronRun,
  EngineInfo,
  PendingApproval,
  PublicSettings,
  PublicSettingsPatch,
  RemoteCronTask,
  RemoteMessage,
  RemoteMessageBody,
  RemoteNotificationItem,
  RemoteQueuedItem,
  RemoteQueueConsumedItem,
  RemoteWorkspaceEntry,
  RemoteRaceAdoptStrategy,
  RemoteRaceArtifact,
  RemoteRaceArtifactKind,
  RemoteRaceCreateResult,
  RemoteRaceDefaults,
  RemoteRaceGroup,
  RemoteRacePreJudgeMode,
  RemoteRaceRole,
  RemoteRaceRoleConfig,
  RemoteToolActivity,
  RemoteUserAttachment,
  SafeSessionMeta,
  SessionDigest,
  SessionRuntimeView,
  SessionSummary,
  SubagentApplyStatus,
  CronRailActResult,
  CronRailDecision,
  WorktreePendingSummary,
} from '../rpc/protocol';
import {
  archivedPatchFor,
  mergeVisibleSessions,
  nextArchivedListEpoch,
  refreshArchivedSessionsAction,
  renameSessionAction,
  upsertSession,
} from './sessionListReconcile';
import {
  RpcClient,
  RpcError,
  normalizeRelayUrl,
  orderRelayCandidates,
  probeRelayReachability,
  RELAY_ATTEMPT_DEADLINE_MS,
  RELAY_HEAD_START_MS,
  RELAY_MANUAL_HEAD_START_MS,
  RELAY_MAX_PROBES,
  RELAY_PROBE_ALIVE_MS,
  RELAY_RECOVERY_DEADLINE_MS,
  RELAY_RECONNECT_GRACE_MS,
  RELAY_ROUND_BACKOFF_MS,
  type ClientState,
  type ReconnectCause,
  type RelayProbeResult,
  type RelayProbeStatus,
} from '../rpc/client';
import { rpcErrorMessage } from '../rpc/errors';
import { BOOT_MARKS } from '@shared/bootTrace';
import { isContextOverflow } from '@shared/contextWindowNotice';
import { ackBootVerdicts, clearNavTrail, mark, readNavTrail, takeBootVerdicts } from '../log/bootTrace';
import { mlog, setSink } from '../log/logger';
import { translate } from '../i18n';
import { approvalPushTag, dismissPushNotifications, pushTagsForNotification, reconcilePushNotifications } from '../pushDismiss';
import { sendTimeoutMs } from '../services/images';
import {
  COLD_START_PAGE_LIMIT,
  OLDER_PAGE_MAX_WITH_ANCHOR,
  PAGE_BYTES_TARGET,
  PAGE_LIMIT_ABS_MIN,
  PAGE_LIMIT_MAX,
  adaptivePageLimit,
  estimateItemsBytes,
  fetchOlderPage as rpcFetchOlderPage,
  fetchOlderRange as rpcFetchOlderRange,
  learnPageBytes,
  loadRuntime as rpcLoadRuntime,
  loadTail as rpcLoadTail,
  loadTailWindow as rpcLoadTailWindow,
  nextPageLimit,
} from '../services/remoteRpc';
import { PERSIST_KEY, partializePersistedState, type PersistedState } from './remotePersist';
import type { DraftFileChip } from '@shared/fileChips';
import { isRemoteUploadPath } from '@shared/mobileAttachmentPolicy';
import { parseDismissedSignatures, serializeDismissedSignatures } from '@shared/dismissedRails';
import { normalizeDispatchAborted, type DispatchAbortedNotice } from './dispatchAborted';
import type { AntigravityWarmupStatus } from '@shared/antigravityWarmup';
import type { MessageWindow } from '../pages/messageWindow';
import { bumpRaceWindowEpoch, loadOlderRaceMessagesAction, loadRaceMessagesAction, type LoadOlderRaceOptions, type RaceOlderLoadResult } from './raceMessageWindow';
import {
  SUBAGENT_APPLY_EVENT,
  SUBAGENT_APPLY_RPC,
  mergeSubagentApplyStatus,
  normalizeSubagentApplyStatus,
  replaceSubagentApplyStatus,
  shouldAnnounceSubagentApply,
} from '@shared/subagentApply';
import {
  applyTaskProgressEvent,
  applyToolActivityEvent,
  pruneTaskProgressForSession,
  type TaskProgressMap,
} from './taskProgressOverlay';

/** 输入框文件引用魔法贴草稿（按会话记忆；类型同共享 fileChips 单实现）。 */
export type DraftFileRef = DraftFileChip;

export type HomeTab = 'sessions' | 'approvals' | 'crons' | 'usage';

export interface ToastItem {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

export type ToastInput = string | ToastItem;

// ---------------------------------------------------------------- 中继故障切换监督器
//
// 手机端 PWA 中继故障自动切换与首屏连接恢复（方案 §5.2/§5.3，PTC + D）：
// 连接生命周期只规划了「单 socket + 同址退避」，候选列表只喂 UI、不进连接层，
// 首屏只有成功门没有失败态 —— 三者叠加成「永久 BrandHero」。本文件的 RelayFailover
// 是 store 层唯一决策者：先让当前腿真连接，未 ready 才无凭据并行探测非活跃候选，
// 胜者才让唯一 RpcClient 去认证；8s 只负责出恢复卡，不杀在途网络尝试。
//
// 状态纪律（本方案最关键，勿「顺手优化」）：
//  · 持久化的 relayUrl 只表示「用户偏好/上次成功」；自动尝试绝不写 store，
//    只有 ready 后的 commitRelaySuccess 才提交（I1/I3）。
//  · 手动 switchRelay 是唯一「立即落库」入口，且同址 no-op 必须同时看 store 与 client。
//  · 新字段全部纯内存，不进 partialize（I4：持久化仍是 10 键）。

export type ConnRecoveryPhase = 'idle' | 'waiting' | 'failed';
/** sync 变体（已 ready 但会话列表未到）由 UI 按 `connReadyAt` 派生，不占 store 相位。 */
export type ConnRecoveryReason = 'unreachable' | 'host-offline' | 'capacity' | 'timeout' | null;

export interface RelayFailoverSnapshot {
  /** store 的持久化偏好（last-good / manual）。 */
  relayUrl: string;
  /** client 当前实际目标（可能是一次自动尝试，未落库）。 */
  clientRelayUrl: string;
  relayCandidates: string[];
  hostId: string;
  deviceToken: string;
  deviceId: string;
  connState: ClientState;
}

export interface RelayFailoverPatch {
  connRecovery?: ConnRecoveryPhase;
  connRecoveryReason?: ConnRecoveryReason;
  connDownSince?: number | null;
  connReadyAt?: number | null;
  connFailureAttempts?: number;
}

export interface RelayFailoverDeps {
  snapshot(): RelayFailoverSnapshot;
  /** 只改 client 目标，**绝不**写 store.relayUrl；返回 false = 该地址不可尝试。
   *  `force=true` 表示「这次必须真的重建 socket」：同址且 client 正忙（connecting /
   *  authenticating）时不得早退 —— 用户重试、3.5s grace 到点、12s attempt 到点都走它，
   *  否则 auth 悬挂（方案 §1.3 死路③）与黑洞（死路②）会被「已有一条在途 socket」永久吞掉。 */
  applyAttempt(url: string, cause: ReconnectCause, force?: boolean): boolean;
  probe(url: string, hostId: string, signal: AbortSignal): Promise<RelayProbeResult>;
  onState(cb: (s: ClientState) => void): () => void;
  subscribeVisibility(cb: (visible: boolean) => void): () => void;
  publish(patch: RelayFailoverPatch): void;
  /** ready 后才调用：把胜者提交为持久化偏好。 */
  commitRelay(url: string): void;
  /** 自动换腿真正兑现时给用户的提示（5s；手动切换由 switchRelay 自己 toast）。 */
  announceAutoSwitch(): void;
  now(): number;
  log(event: string, data: Record<string, unknown>): void;
}

/** 手机端发起赛马的请求载荷（roles 缺省时服务端回退桌面默认）。 */
export interface RaceFireInput {
  parentSessionId: string;
  prompt: string;
  roles: Partial<Record<RemoteRaceRole, RemoteRaceRoleConfig>>;
  racerC?: boolean;
  preJudgeMode?: RemoteRacePreJudgeMode;
  designateStrategy?: string;
  designateComment?: string;
  images?: { mime: string; dataBase64: string; name?: string }[];
  /** 非图片附件（PDF / Office / 文本 / 代码）：服务端与 images 合并后统一校验落盘。 */
  documents?: { mime: string; dataBase64: string; name?: string }[];
  /** 用户摘录（在发令面板逐条勾选/编辑后序列化）。**存在即为权威**：传空串
   *  表示用户关掉了携带，服务端不回落自动生成；缺席（老客户端）才兜底生成。 */
  contextSeed?: string;
  contextRecipe?: import('@shared/raceContext').RaceContextRecipe;
}
/** 排队消息（手机端 outbox 镜像）。桌面队列是唯一权威：busy 时发送经
 *  session.enqueue RPC 委托给桌面（synced:true = 已委托，仅展示不本地派发）。
 *  imageDatas / documentDatas 只存内存（base64 体积大，持久化会撑爆 localStorage）——
 *  持久化时剥离并保留 imageCount / documentCount 供徽标提示。 */
export interface QueuedMessage {
  id: string;
  text: string;
  createdAt: number;
  imageCount?: number;
  imageDatas?: RemoteUserAttachment[];
  /** 非图片附件张数（持久化保留；本体在 documentDatas，纯内存）。 */
  documentCount?: number;
  /** 非图片附件载荷（纯内存；编辑回填/补发时与 imageDatas 合并上送）。 */
  documentDatas?: RemoteUserAttachment[];
  /** 文件引用魔法贴路径（非图片附件）：session.send/enqueue/steer 透传桌面登记，
   *  编辑回填时按标记从正文摘除并重建输入框胶囊。体积小可随队列持久化。 */
  fileAttachments?: string[];
  /** 已委托桌面队列：回合结束由桌面派发；手机端 steer/编辑/删除/排序均实时转发桌面，并以快照对账为准。 */
  synced?: boolean;
  /** 引导已注入运行中回合、等待引擎消费（桌面快照推送的瞬态标记）。 */
  steering?: boolean;
  /** steer 是否已被引擎受理：false = 仍在途/尚未受理（只显示 spinner，不显示撤回入口）；
   *  缺省（旧快照）= 已受理。 */
  steerAcked?: boolean;
  /** 不确定是否送达的超时兜底项：本地补发时必须复用此 nonce（session.send 超时
   *  时即原 nonce；session.enqueue 超时时为兜底项新生成），且在补发前先与历史
   *  对账，若消息已落盘则直接撤单，避免「桌面已接单 + 本机队列又补发」的重复。 */
  retryNonce?: string;
  /** session.enqueue 超时兜底项关联的原 clientId：桌面快照若包含该 id，说明委托
   *  实际成功，对账时撤掉本机兜底项，防止同一条消息出现 synced/本机两个重复行。 */
  fallbackForClientId?: string;
  /** 目标模式提交的队列项：派发时走 session.goalSet（引擎原生 Goal）而非
   *  session.send；synced 项由桌面队列自带 goal 标记经快照投影回来。 */
  goal?: boolean;
}

/** 本地待发图片附件（按会话内存草稿，切会话不丢；base64 不持久化到 localStorage）。 */
export interface LocalImage {
  mime: string;
  dataBase64: string;
  previewUrl: string;
}

/** 本地待发非图片附件草稿（纯内存，与 LocalImage 同生命周期）。
 *  `dataBase64` 为空串 = 仍在读取中（UI 显示处理中、发送判据返回 processing）。 */
export interface DraftDocument {
  /** 稳定键（原位替换 / 删除用；跨重渲染不变）。 */
  key: string;
  name: string;
  mime: string;
  size: number;
  dataBase64: string;
}

interface RemoteStore extends PersistedState {
  /** persist 水合是否完成：zustand v5 水合是微任务异步 —— F5 首帧读到的是
   *  空默认值，路由守卫/连接引导必须等本标记，否则误判「未配对」。 */
  hydrated: boolean;
  // 连接
  connState: 'disconnected' | 'connecting' | 'authenticating' | 'ready' | 'reconnecting';
  /** 中继故障恢复相位（纯内存，不进 partialize）：恢复卡的数据源。 */
  connRecovery: ConnRecoveryPhase;
  connRecoveryReason: ConnRecoveryReason;
  /** 墙钟锚点：首次离开 ready 的时刻；ready 清空；回前台不重置（I10）。 */
  connDownSince: number | null;
  /** 最近一次 ready 时刻：sync 变体（ready 但列表未到）的 8s 锚点。 */
  connReadyAt: number | null;
  /** 仅日志/诊断，不渲染「已尝试 N」（C-18/D-13）。 */
  connFailureAttempts: number;
  replacedNotice: boolean;
  hostInfo: { hostName: string; appVersion: string } | null;
  /** 最近一次 device.ping 往返延迟（ms；断线 null）——首页「已连接 · Nms」。 */
  latencyMs: number | null;
  // 数据（全量替换）
  deviceMetrics: DevicePerformanceMetrics | null;
  /** session.list 至少成功拉取过一次：会话页据此区分「未加载」与「真不存在」，
   *  防 F5 直达详情页时拿空列表误判成「会话已删除」。 */
  sessionsLoaded: boolean;
  /** 「仅看待合流」筛选开关（首页）：内存级——路由切换（进会话页再回来）不丢，
   *  应用退出即消失（用户决策：不持久化）。配合 pendingMerge 快照使用。 */
  pendingMergeOnly: boolean;
  /** 桌面 worktree.pendingSummary 快照；null = 尚未拉取/旧桌面不可用。 */
  pendingMerge: WorktreePendingSummary | null;
  /** 合流抽屉**动作执行**失败（提交/合流/派发/中止）的常驻失败卡数据源（sessionId → 消息+时间戳）。
   *  与 precheck 拉取错误分级双轨：precheck 成功绝不清它（闪失根治）；仅「知道了」/
   *  「重试」/ 合流成功可清。内存级——面板重开保留，应用重启消失。 */
  worktreeMergeActionError: Record<string, { msg: string; ts: number }>;
  sessions: SessionSummary[];
  /** 已归档会话投影（session.listArchived；归档页专用，普通首页列表不含）。 */
  archivedLoaded: boolean;
  archivedSessions: SessionSummary[];
  /** 首页卡片摘要（session.digests）：上下文占用/todo 进度/当前执行行。 */
  digests: Record<string, SessionDigest>;
  /** 桌面赛马默认配置（race.defaults；旧桌面无此方法时 null）。 */
  raceDefaults: RemoteRaceDefaults | null;
  antigravityWarmupStatus: AntigravityWarmupStatus | null;
  approvals: PendingApproval[];
  notifications: RemoteNotificationItem[];
  crons: RemoteCronTask[];
  /** 多目标批量任务运行台账（cron.runs 拉取 + cron.runsUpdated 全量替换推送）。 */
  cronRuns: CronRun[];
  settings: PublicSettings | null;
  engines: EngineInfo[];
  runtimeBySession: Record<string, SessionRuntimeView>;
  /** 赛马组投影（race.list）：手机端 RaceStatusPill 数据源；普通会话列表不含角色会话。 */
  races: RemoteRaceGroup[];
  /** race.list 至少成功拉取过一次：RacePage 据此区分「同步中」与「真不存在」。 */
  racesLoaded: boolean;
  /** 赛马角色消息缓存（key = raceId:role；按需拉取）。 */
  raceMessages: Record<string, RemoteMessage[]>;
  raceMessageWindows: Record<string, MessageWindow>;
  /** 赛马产物正文缓存（key = raceId:kind；race.artifact 按需拉取，冻结产物不变、finalPlan 随版本重拉）。 */
  raceArtifacts: Record<string, string>;
  /** 工具卡**大正文**缓存（key = sessionId:messageId；session.messageBody 按需拉取）。
   *  投影对终态超阈值的 detail/command/子代理过程流只带 `*Deferred` 标记，展开时取回。
   *  只缓存**终态**消息的正文（终态不可变）⇒ 永不失效、无需 LRU；内存上界 = 用户实际
   *  展开过的正文总量（旧行为是全部随帧进内存，严格更优）。键含 sessionId：消息 id 的
   *  全局唯一性未证实，不赌。 */
  messageBodies: Record<string, RemoteMessageBody>;
  dispatching: Record<string, boolean>;
  dispatchAborted: Record<string, DispatchAbortedNotice | undefined>;
  /** browser/computer 工具 acting 投影（session.toolActivity 推送）：LivePill 数据源。
   *  sessionId → 按源分类的最近活动；acting=false 事件落地即复位该源。 */
  toolActivity: Record<string, { browser?: RemoteToolActivity; computer?: RemoteToolActivity }>;
  /** 子代理 / 工作流卡增量进度叠加层（`${sessionId}\0${messageId}` → TaskProgressOverlay）。 */
  taskProgressByKey: TaskProgressMap;
  /** 流式回显（sessionId → 当前回合累计正文）：session.stream 增量追加。
   *  回合收尾（turnEnded / session.updated 回 idle）不再立即删除条目，只标
   *  ended=true——mergeStreamEcho 的前缀对齐会让 live 气泡随落盘 refetch 逐段
   *  让位、被完全覆盖时自然消失，消除「正文先消失回工具页、完整结尾再出现」
   *  的空窗；条目由 stripStaleActivity（refreshAll）/ 新回合换代清理。 */
  streamBySession: Record<string, { turnId: number; text: string; ended?: boolean }>;
  metaBySession: Record<string, SafeSessionMeta>;
  messagesInvalidated: Record<string, number>; // sessionId → 递增序号，SessionPage 订阅后 refetch
  /** 发送排队（busy 时入队，回合结束自动出队；同桌面 outbox 语义）。 */
  queues: Record<string, QueuedMessage[]>;
  /** 桌面派发消费通知暂存（session.queueConsumed）：SessionPage 桥接成 pending
   *  气泡后随即 dismiss；纯内存瞬态，不持久化。 */
  consumedQueued: Record<string, RemoteQueueConsumedItem[]>;
  drafts: Record<string, string>;
  /** 输入框未发送图片草稿（按会话记忆，切会话不丢；纯内存，重启不保留）。 */
  draftImages: Record<string, LocalImage[]>;
  /** 输入框未发送非图片附件草稿（按会话记忆；纯内存，重启不保留）。 */
  draftDocs: Record<string, DraftDocument[]>;
  /** 输入框文件引用魔法贴草稿（按会话记忆；纯路径与文件名，随 drafts 持久化）。 */
  draftFiles: Record<string, DraftFileRef[]>;
  /** 子代理配置「生效进度」（engine → 状态；无待生效的引擎不建条目）。
   *  真源是主进程：subagent.applyStatus 事件增量 + subagent.getApplyStatus 快照
   *  整表替换。手机端绝不用会话数 / appliesOnSuspend / 发送队列来推测。 */
  subagentApply: Record<string, SubagentApplyStatus>;
  /** 最近一次下发的证据档（引擎 → ack/assumed）：主进程 SSOT，随状态帧带来。 */
  subagentApplyEvidence: Record<string, 'ack' | 'assumed'>;
  toast: ToastItem | null;
  /** 当前展开露出动作区的卡片 ID（全局单卡互斥）。 */
  activeSwipeId: string | null;
  searchHighlight: { sessionId: string; messageId?: string; nonce: number } | null;
  setSearchHighlight: (h: { sessionId: string; messageId?: string; nonce: number } | null) => void;
  /** 合流动作失败上卡（常驻）：见 worktreeMergeActionError。 */
  setWorktreeMergeActionError: (sessionId: string, msg: string) => void;
  clearWorktreeMergeActionError: (sessionId: string) => void;
  // actions
  setActiveSwipeId: (id: string | null) => void;
  init: () => void;
  /** 恢复卡「重试」：重置 8s 墙钟锚点、清失败计数并立即重连+探测（C-4/D-7）。 */
  retryConnection: () => void;
  /** 恢复卡「重新同步」：重置 sync 锚点并立即打一轮 refreshAll（第二类无限 Logo 的出口）。 */
  retrySync: () => void;
  setPairingTarget: (relayUrl: string, hostId: string, relays?: string[]) => void;
  /** 手动切换连接地址（多归）：持久化选择并重连。 */
  switchRelay: (url: string) => void;
  onPaired: (token: string, deviceId: string, deviceName: string, info: { hostName: string; appVersion: string }) => void;
  unpair: () => void;
  refreshAll: (reason?: string) => Promise<boolean>;
  /** 待审批快照对账（approval.list）：横幅/会话卡是「快照 + 推送」双源，断线期丢
   *  一条 resolved 推送就会留下幽灵卡（真机事故：首页横幅挂着两张早已超时的浏览器
   *  审批，两端都没有卡、点了也没反应）。成功即整表替换并返回新快照；失败/断连
   *  返回 null（保持现值，绝不把页面刷成「无待审批」）。 */
  reconcileApprovals: () => Promise<PendingApproval[] | null>;
  /** 落一条引擎生效进度（事件推送入口）：排队→归零且非降级时弹一次「已生效」。 */
  setSubagentApplyStatus: (status: SubagentApplyStatus) => void;
  /** 拉生效进度全量快照（连接 / 回前台刷新）：补齐断线期丢失的事件并清掉旧状态。
   *  旧桌面无此方法（-32601）→ 清空本地，免得挂着永不收敛的假排队。 */
  refreshSubagentApplyStatus: () => Promise<void>;
  /** 拉取赛马组投影（可选按会话过滤）；失败保留上次列表（避免锁屏/断连时把页面刷成「不存在」）。 */
  refreshRaces: (sessionId?: string) => Promise<void>;
  refreshRaceDefaults: () => Promise<void>;
  fireRace: (input: RaceFireInput) => Promise<RemoteRaceCreateResult | null>;
  loadRace: (raceId: string) => Promise<void>;
  loadRaceMessages: (raceId: string, role: RemoteRaceRole) => Promise<boolean>;
  loadOlderRaceMessages: (raceId: string, role: RemoteRaceRole, opts?: LoadOlderRaceOptions) => Promise<RaceOlderLoadResult>;
  stopRace: (raceId: string) => Promise<void>;
  /** 单角色停止：只中止该角色当前回合（race.stopRole；不终止整场赛马）。 */
  stopRaceRole: (raceId: string, role: RemoteRaceRole) => Promise<boolean>;
  resumeRace: (raceId: string) => Promise<void>;
  /** 裁判决策：选定采纳策略（+可选评语）→ 裁判出最终方案。失败返回 false（状态门槛不满足/网络错误）。 */
  adoptRace: (raceId: string, strategy: RemoteRaceAdoptStrategy, comment?: string) => Promise<boolean>;
  /** 提交批注 → 裁判修订出 v+1（须已有最终方案）。 */
  reviseRace: (raceId: string, annotation: string) => Promise<boolean>;
  /** 定稿当前最终方案 → 进入 Builder 执行。 */
  finalizeRace: (raceId: string) => Promise<boolean>;
  /** 按需拉取产物正文（race.artifact），结果缓存进 raceArtifacts；失败返回 false。 */
  loadRaceArtifact: (raceId: string, kind: RemoteRaceArtifactKind) => Promise<boolean>;
  /** 按需拉取工具卡大正文（session.messageBody），结果缓存进 messageBodies；失败返回 false
   *  （旧桌面无此方法时容忍，卡保持折叠可重试）。同一 messageId 的在途请求复用，不重复发。 */
  loadMessageBody: (sessionId: string, messageId: string) => Promise<boolean>;
  /** 赛马泳道同款取回（race.messageBody）：角色会话带 raceId，被 session.messageBody 的守卫
   *  拒；缓存键仍用该角色的真实 sessionId（与泳道消息同一份缓存）。 */
  loadRaceMessageBody: (raceId: string, role: RemoteRaceRole, sessionId: string, messageId: string) => Promise<boolean>;
  /** 审计未通过时人工放行交付（race.overrideAudit）。 */
  overrideRaceAudit: (raceId: string) => Promise<boolean>;
  /** 剔除选手（race.eliminateRacer；窗口与剩余 ≥2 约束由服务端硬校验）。 */
  eliminateRacer: (raceId: string, role: RemoteRaceRole) => Promise<boolean>;
  /** 单选手重试当前阶段回合（race.retryRacer）。 */
  retryRacer: (raceId: string, role: RemoteRaceRole) => Promise<boolean>;
  /** 采纳 AI 初审推荐（race.acceptPreJudge）。 */
  acceptPreJudge: (raceId: string) => Promise<boolean>;
  /** 忽略 AI 初审推荐（race.dismissPreJudge）。 */
  dismissPreJudge: (raceId: string) => Promise<boolean>;
  /** 改选手/裁判的引擎/模型/思考档（race.updateRole；引擎/模型变更由编排器弃用旧会话并按需自动重跑）。 */
  updateRaceRole: (raceId: string, role: RemoteRaceRole, cfg: RemoteRaceRoleConfig) => Promise<boolean>;
  /** 对方案不满意，清空方案与反驳重跑规划（race.restartPlanning）。 */
  restartRacePlanning: (raceId: string) => Promise<boolean>;
  /** 按既定策略让裁判重新出方案（race.rerunJudge；新版本 v+1 覆盖）。 */
  rerunRaceJudge: (raceId: string) => Promise<boolean>;
  /** 撤回采纳决策，回到选策略关口（race.revokeAdopt；仅裁判未出方案时）。 */
  revokeRaceAdopt: (raceId: string) => Promise<boolean>;
  refreshSessions: () => Promise<void>;
  /** 拉取已归档会话（归档页；旧桌面无此方法时静默空数组并标记已加载）。 */
  refreshArchivedSessions: () => Promise<void>;
  /** 还原归档到普通会话列表；成功返回 true 并刷新首页列表。 */
  restoreArchivedSession: (sessionId: string) => Promise<boolean>;
  /** 彻底删除已归档会话；成功返回 true。 */
  deleteArchivedSession: (sessionId: string) => Promise<boolean>;
  /** 就地插入/更新单条会话投影（session.create 响应 / session.updated 推送）。
   *  新建对话后无需等待 session.list 往返即可渲染 SessionPage 并发消息。 */
  upsertSession: (summary: SessionSummary) => void;
  /** 会话投影局部乐观补丁（cwd/workspaceRoots/status 等）：RPC 权威返回时已按快照
   *  写回，紧跟着的 listChanged/session.list 对账同值收敛；失败路径由调用方回滚。 */
  patchSession: (sessionId: string, patch: Partial<SessionSummary>) => void;
  /** 拉首页卡片摘要（session.digests）；在途去重，失败静默。 */
  refreshDigests: () => Promise<void>;
  /** 归档会话（左滑手势）：乐观移除 + RPC，失败回滚重拉并 toast；锁定会话不可归档。
   *  乐观移除起立 5s 墓碑拦截归档前生成的推送/旧快照回声（见模块头 ARCHIVE_TOMBSTONE_MS），
   *  撤销/还原成功解除。 */
  archiveSession: (sessionId: string) => Promise<void>;
  /** 主动压缩会话上下文（ContextRing 卡片按钮）：成功刷新 runtime 与消息，失败 toast。 */
  compactSession: (sessionId: string) => Promise<void>;
  /** 重命名会话（标题菜单）：乐观更新 + RPC；成功返回 true，失败回滚（仅当仍是本次
   *  乐观值时）并重拉后返回 false —— 调用方只许在 true 时提示成功/关闭弹层。 */
  renameSession: (sessionId: string, title: string) => Promise<boolean>;
  /** 置顶/取消置顶（标题菜单）：乐观更新 + RPC，失败回滚重拉并 toast。 */
  pinSession: (sessionId: string, pinned: boolean) => Promise<void>;
  /** 锁定/解锁对话（标题菜单）：乐观更新 + RPC，失败回滚重拉并 toast。 */
  lockSession: (sessionId: string, locked: boolean) => Promise<void>;
  /** 重命名命名工作区实体（首页组头菜单）：成功用响应实体刷新本地设置快照，
   *  失败 toast 并返回 false（实体已删 → 4004，调用方补拉列表自愈）。 */
  renameWorkspace: (id: string, name: string) => Promise<boolean>;
  /** 新建/编辑定时任务：调用桌面 cron.save，成功后用返回的全量列表覆盖本地。 */
  saveCron: (task: RemoteCronTask) => Promise<void>;
  /** 删除定时任务：调用桌面 cron.delete，成功后用返回的全量列表覆盖本地。 */
  deleteCron: (id: string) => Promise<void>;
  /** 拉取多目标批量任务运行台账（cron.runs，可带 taskId 过滤）；失败保留旧快照。 */
  refreshCronRuns: (taskId?: string) => Promise<void>;
  /** 「定时任务去向」rail 表态（fork / 切引擎产物）：调用桌面 cron.railAct 原子
   *  批处理（候选归属实时校验 + 迁移 + 落定），成功后用响应里的会话投影刷新
   *  本地（rail 是否收起由 meta.cronRail.decision 决定）并补拉任务列表；
   *  失败抛错，由调用方就地提示。 */
  actCronRail: (sessionId: string, decision: CronRailDecision) => Promise<CronRailActResult>;
  /** 修改桌面公开设置（settings.update）：成功用返回的最新 PublicSettings 覆盖本地。 */
  updateSettings: (patch: PublicSettingsPatch) => Promise<void>;
  showToast: (input: ToastInput, opts?: { actionLabel?: string; onAction?: () => void; duration?: number }) => void;
  setRuntime: (sessionId: string, view: SessionRuntimeView) => void;
  handleEvent: (method: string, params: unknown) => void;
  clearStream: (sessionId: string) => void;
  invalidateMessages: (sessionId: string) => void;
  enqueueTo: (sessionId: string, item: QueuedMessage) => boolean;
  removeQueued: (sessionId: string, id: string) => void;
  moveQueued: (sessionId: string, from: number, to: number) => void;
  /** 乐观置位/清除某条排队消息的 steering 瞬态（引导请求在途时立即反馈）。 */
  setQueuedSteering: (sessionId: string, id: string, steering: boolean, steerAcked?: boolean) => void;
  /** 桌面队列快照对账（session.queued 推送 / session.getQueued 拉取共用）：
   *  以桌面投影替换本会话 synced 镜像，保留本机未委托条目。 */
  applyQueuedSnapshot: (sessionId: string, items: RemoteQueuedItem[]) => void;
  /** 登记桌面派发消费的队列项（session.queueConsumed 推送；去重 + 上限 10 防堆积）。 */
  noteQueueConsumed: (sessionId: string, item: RemoteQueueConsumedItem) => void;
  /** 移除已桥接/已失效的消费通知（SessionPage 桥接成 pending 气泡后调用）。 */
  dismissConsumedQueued: (sessionId: string, ids: string[]) => void;
  setDraft: (sessionId: string, text: string) => void;
  setDraftImages: (
    sessionId: string,
    images: LocalImage[] | ((prev: LocalImage[]) => LocalImage[]),
  ) => void;
  setDraftDocs: (
    sessionId: string,
    docs: DraftDocument[] | ((prev: DraftDocument[]) => DraftDocument[]),
  ) => void;
  setDraftFiles: (
    sessionId: string,
    files: DraftFileRef[] | ((prev: DraftFileRef[]) => DraftFileRef[]),
  ) => void;
  /** 记本机已读：打开/离开会话页及查看中 updatedAt 跳变时调用。 */
  markLocallyRead: (sessionId: string, updatedAt: number) => void;
  /** 会话 → 被手动关闭的待办签名（内容+状态快照）；待办出现任何变化后自动恢复显示。localStorage 持久。 */
  planDismissed: Record<string, string | undefined>;
  dismissPlan: (sessionId: string, signature: string) => void;
  /** 会话 → 被手动关闭的变更行条签名（清单快照）；清单真更新后自动恢复显示。localStorage 持久。 */
  changesDismissed: Record<string, string | undefined>;
  dismissChanges: (sessionId: string, signature: string) => void;
  /** 会话 → 被手动关闭的影子 git 判拒行条签名（判拒快照）；判拒真变化后自动恢复显示。localStorage 持久。 */
  shadowRefusalDismissed: Record<string, string | undefined>;
  /** 会话 → 被手动关闭的「上下文超出模型窗口」行条签名（窗口 + 占用桶，见
   *  @shared/contextWindowNotice）；状态解除（换大窗口模型 / 压缩完成）即清记忆 ——
   *  下一次超窗是新事件、必须重新提示。 */
  ctxOverflowDismissed: Record<string, string | undefined>;
  /** 会话 → 被手动关闭的塔（Tower）行条签名（塔状态快照，见 @shared/towerRail）；
   *  塔真推进（mission 状态跃迁 / 新评审轮次）即自动恢复显示。localStorage 持久。 */
  towerDismissed: Record<string, string | undefined>;
  /** 会话 → 「打开模型选择抽屉」请求 nonce（超窗行条「换大模型」快捷入口驱动
   *  ModelEffortPicker 展开；消费即停在当前值，重复点击 +1 重开）。 */
  modelPickerRequests: Record<string, number | undefined>;
  dismissShadowRefusal: (sessionId: string, signature: string) => void;
  /** 手动关闭「上下文超出模型窗口」行条（记录 窗口+占用桶 签名；状态解除后记忆即清）。 */
  dismissContextOverflow: (sessionId: string, signature: string) => void;
  /** 手动关闭塔（Tower）行条（记录塔状态签名；塔真推进后自动恢复显示）。 */
  dismissTower: (sessionId: string, signature: string) => void;
  /** 会话 → 被手动左滑隐藏的 Workflow 行条签名（工作流态势快照，见
   *  @shared/workflowRailState 的 `workflowRailSignature`）；任一工作流有真进展
   *  （成员完成 / 状态跃迁 / 新跑完一场）即自动恢复显示。localStorage 持久。 */
  workflowDismissed: Record<string, string | undefined>;
  /** 隐藏 Workflow 行条（signature 传空串 = 撤销隐藏，清掉该会话的签名）。 */
  dismissWorkflowRail: (sessionId: string, signature: string) => void;
  /** 请求展开该会话的模型选择抽屉（超窗行条「换大模型」快捷入口）。 */
  requestModelPicker: (sessionId: string) => void;
  /** 首页赛马提示条 → 被手动左滑隐藏的提示签名（关闭那一刻的赛马快照）；
   *  赛马换代 / 流转 / 有新进展后自动恢复显示。localStorage 持久。 */
  raceNoticeDismissed: Record<string, string | undefined>;
  dismissRaceNotice: (raceId: string, signature: string) => void;
  /** 会话 → 被手动左滑隐藏的后台任务 rail 签名（任务集合快照 id:kind:status）。
   *  任务有变化（新增 / 状态跃迁）后自动恢复显示。**纯内存**：后台任务本身是
   *  瞬态台账，重启后的旧签名没有意义（也不该把「隐藏」跨进程记住）。 */
  backgroundRailDismissed: Record<string, string | undefined>;
  /** 隐藏后台任务 rail（signature 传空串 = 撤销隐藏，清掉该会话的签名）。 */
  dismissBackgroundRail: (sessionId: string, signature: string) => void;
}

let seq = 1;

/** 工具卡大正文的在途请求（key = sessionId:messageId）：同一张卡被连点/多处触发时
 *  复用同一次 `session.messageBody`，避免重复往返。完成即删（不缓存 promise，
 *  失败后允许重试）。 */
const messageBodyInflight = new Map<string, Promise<boolean>>();
/** 权威对账：以桌面列表为准清掉本地残留的进行态标记（dispatching/stream）。
 *  推送自愈只覆盖在线窗口（session.updated / turnEnded）；断线/手机后台期间
 *  丢掉的收尾推送（dispatching false / turnEnded）之后没有任何事件可依赖 ——
 *  每次全量刷新（重连/回前台/进页）都必须做同样清扫，否则会话永远停在
 *  「启动中/Working…」、busy 卡死连带本机队列派发也被卡死
 *  （2026-08-26 实测：桌面 07:26 已取消收尾，手机 07:46 仍 busy）。 */
function stripStaleActivity(
  summaries: SessionSummary[],
  dispatching: Record<string, boolean>,
  streamBySession: Record<string, { turnId: number; text: string; ended?: boolean }>,
): Partial<Pick<RemoteStore, 'dispatching' | 'streamBySession'>> {
  let touched = false;
  const d = { ...dispatching };
  const s = { ...streamBySession };
  for (const sum of summaries) {
    if (sum.status === 'idle' || sum.status === 'error' || sum.status === 'closed') {
      if (d[sum.id] !== undefined) {
        delete d[sum.id];
        touched = true;
      }
      if (s[sum.id] !== undefined) {
        delete s[sum.id];
        touched = true;
      }
    }
  }
  return touched ? { dispatching: d, streamBySession: s } : {};
}

/** 手动关闭待办条的 localStorage 键（按会话 id 键控，重启保留，与桌面端 cs.planDismissed 同构）。 */
const PLAN_DISMISS_KEY = 'cs.planDismissed';
/** 手动关闭变更行条的 localStorage 键（按会话 id 键控，重启保留，与桌面端 cs.changesDismissed 同构）。 */
const CHANGES_DISMISS_KEY = 'cs.changesDismissed';
/** 手动关闭影子 git 判拒行条的 localStorage 键（同构于桌面端 cs.shadowRefusalDismissed）。 */
const SHADOW_DISMISS_KEY = 'cs.shadowRefusalDismissed';
/** 手动关闭「上下文超出模型窗口」行条的 localStorage 键（同构于桌面端 cs.contextOverflowDismissed）。 */
const CTX_OVERFLOW_DISMISS_KEY = 'cs.contextOverflowDismissed';
/** 手动关闭塔（Tower）行条的 localStorage 键（同构于桌面端 cs.towerDismissed）。 */
const TOWER_DISMISS_KEY = 'cs.towerDismissed';
/** 手动关闭 Workflow 行条的 localStorage 键（同构于桌面端 cs.workflowDismissed）。 */
const WORKFLOW_DISMISS_KEY = 'cs.workflowDismissed';
/** 手动关闭首页赛马提示条的 localStorage 键（按赛马 id 键控，重启保留）。 */
const RACE_NOTICE_DISMISS_KEY = 'cs.raceNoticeDismissed';

/** 「已关闭行条签名」读取：解析/校验口径在 @shared/dismissedRails（双端唯一真源），
 *  这里只做 localStorage 读写（shared 不碰 DOM 全局，见 check-reuse 的 R2）。
 *  签名随 shared/planVisibility 的 planSignature 直接读写：历史遗留的旧格式
 *  （"planId|status:content…" / 纯内容快照）不会再匹配新签名，最多触发
 *  一次性行条重现，无需读时清洗。 */
function readDismissedMap(key: string): Record<string, string | undefined> {
  try {
    return parseDismissedSignatures(localStorage.getItem(key));
  } catch {
    return {};
  }
}

function persistDismissedMap(key: string, val: Record<string, string | undefined>): void {
  try {
    localStorage.setItem(key, serializeDismissedSignatures(val));
  } catch {
    // ignore
  }
}

export const client = new RpcClient();

/** 生效进度快照的乱序防护（模块级，与 store 生命周期同源）。
 *  快照是「整表替换」，一旦它在途期间有实时事件到达，两者就会打架：
 *  RPC 是往返（握手/中继/网络），事件是单程推送 —— 完全可能「事件先到、
 *  旧快照后到」，无条件替换会把刚收到的排队状态抹掉（反方向则凭空恢复出
 *  一条已经消失的假排队）。处置：请求发出后到达的事件按引擎记账（pinned），
 *  回包时这些引擎保留事件值（事件必然更新）；再用请求序号丢弃更早那次的
 *  回包，避免两次刷新并发时旧回包覆盖新回包。 */
let subagentApplySnapshotSeq = 0;
let subagentApplySnapshotPinned: Set<string> | null = null;

/** 归档墓碑（模块级，与 store 同生命周期、不持久化）：左滑归档是乐观移除，但
 *  归档前生成的 session.updated 推送、归档前发出的 session.list 旧快照回包仍会
 *  在途落地（归档自身的 listChanged 对账刷新要双端防抖 ~1.1s 后才发出），把刚
 *  划走的卡片写回首页（复活还不摘 archivedSessions，首页/归档页双列表同现）。
 *  墓碑在乐观移除时立起、各消费点统一拦截；撤销/还原成功即解除；过期自动放行。 */
const ARCHIVE_TOMBSTONE_MS = 5_000;
const archiveTombstones = new Map<string, number>();

function burySession(sessionId: string): void {
  const now = Date.now();
  for (const [id, until] of archiveTombstones) {
    if (until <= now) archiveTombstones.delete(id); // 惰性清扫，防长会话累积
  }
  archiveTombstones.set(sessionId, now + ARCHIVE_TOMBSTONE_MS);
}

/** 撤销/还原成功后解除抑制：随后 listChanged → refreshAll 的对账回包要能把会话带回首页。 */
function reviveSession(sessionId: string): void {
  archiveTombstones.delete(sessionId);
}

function isSessionBuried(sessionId: string): boolean {
  const until = archiveTombstones.get(sessionId);
  if (until === undefined) return false;
  if (Date.now() >= until) {
    archiveTombstones.delete(sessionId);
    return false;
  }
  return true;
}

/** session.list 请求代次（乱序防护，与 subagentApplySnapshotSeq 同构）：refreshSessions
 *  与 refreshAll 共用一条递增序列——回包落地时若已有更新的 session.list 请求发出，
 *  这份旧回包的 sessions 整表覆盖即让位（refreshAll 的其余投影照常落地，无人再补）。
 *  它管不到「归档成功但新请求尚未发出」的窗口，那段由墓碑拦截，两道闸互补。 */
let sessionListEpoch = 0;

/**
 * 待审批对账在途句柄（单飞）：首页横幅点按、会话页与「有待审批时的低频轮询」
 * 都会触发，重叠请求只会互相覆盖回包 —— 共用同一个在途 Promise。
 */
let approvalsReconcileInFlight: Promise<PendingApproval[] | null> | undefined;

/**
 * 超窗状态解除即清关闭记忆（与桌面 chatStore.clearOverflowDismissIfResolved 同口径）：
 * 换回大窗口模型 / 压缩完成之后，用户此前对这条提示的「已读」不再有意义 ——
 * 之后再次超窗是新事件、必须重新提示。每次 runtime 快照写入后调用。
 *
 * **只在窗口已知（size>0）且已不再超窗时才清**：size=0 是「窗口未知」而非
 * 「状态解除」（见桌面同函数的同款守卫）。
 */
function clearCtxOverflowDismissIfResolved(
  set: (partial: Partial<RemoteStore>) => void,
  get: () => RemoteStore,
  sessionId: string,
  usage: { used: number; size: number } | undefined,
): void {
  if (!usage || !(usage.size > 0)) return;
  if (isContextOverflow(usage.used, usage.size)) return;
  if (get().ctxOverflowDismissed[sessionId] === undefined) return;
  const next = { ...get().ctxOverflowDismissed, [sessionId]: undefined };
  persistDismissedMap(CTX_OVERFLOW_DISMISS_KEY, next);
  set({ ctxOverflowDismissed: next });
}

/**
 * 队列项 `fileAttachments` 清洗：手机上传的非图片文档落在 `remote-attachments`
 * 目录，它们不是工作区文件引用。旧桌面/旧 outbox 可能把它们混进该字段；若原样
 * 透传，编辑队列项会把「文档已完整回填」误报成「部分附件保留在桌面队列中」。
 * 只保留真正的文件魔法贴路径（目录段判据与主进程 settingsProjection 同源）。
 */
export function workspaceFileRefs(paths: string[] | undefined): string[] | undefined {
  if (!paths?.length) return undefined;
  const kept = paths.filter((p) => !isRemoteUploadPath(p));
  return kept.length > 0 ? kept : undefined;
}

export const useRemoteStore = create<RemoteStore>()(
  persist(
    (set, get) => ({
      relayUrl: '',
      relayCandidates: [],
      hostId: '',
      deviceToken: '',
      deviceId: '',
      deviceName: '',
      hydrated: false,
      connState: 'disconnected',
      connRecovery: 'idle',
      connRecoveryReason: null,
      connDownSince: null,
      connReadyAt: null,
      connFailureAttempts: 0,
      replacedNotice: false,
      hostInfo: null,
      latencyMs: null,
      deviceMetrics: null,
      sessionsLoaded: false,
      pendingMergeOnly: false,
      pendingMerge: null,
      worktreeMergeActionError: {},
      sessions: [],
      archivedLoaded: false,
      archivedSessions: [],
      digests: {},
      approvals: [],
      planDismissed: readDismissedMap(PLAN_DISMISS_KEY),
      dismissPlan: (sessionId, signature) => {
        const next = { ...get().planDismissed, [sessionId]: signature };
        persistDismissedMap(PLAN_DISMISS_KEY, next);
        set({ planDismissed: next });
      },
      changesDismissed: readDismissedMap(CHANGES_DISMISS_KEY),
      dismissChanges: (sessionId, signature) => {
        const next = { ...get().changesDismissed, [sessionId]: signature };
        persistDismissedMap(CHANGES_DISMISS_KEY, next);
        set({ changesDismissed: next });
      },
      ctxOverflowDismissed: readDismissedMap(CTX_OVERFLOW_DISMISS_KEY),
      modelPickerRequests: {},
      shadowRefusalDismissed: readDismissedMap(SHADOW_DISMISS_KEY),
      dismissShadowRefusal: (sessionId, signature) => {
        const next = { ...get().shadowRefusalDismissed, [sessionId]: signature };
        persistDismissedMap(SHADOW_DISMISS_KEY, next);
        set({ shadowRefusalDismissed: next });
      },
      dismissContextOverflow: (sessionId, signature) => {
        const next = { ...get().ctxOverflowDismissed, [sessionId]: signature };
        persistDismissedMap(CTX_OVERFLOW_DISMISS_KEY, next);
        set({ ctxOverflowDismissed: next });
      },
      towerDismissed: readDismissedMap(TOWER_DISMISS_KEY),
      dismissTower: (sessionId, signature) => {
        const next = { ...get().towerDismissed, [sessionId]: signature };
        persistDismissedMap(TOWER_DISMISS_KEY, next);
        set({ towerDismissed: next });
      },
      workflowDismissed: readDismissedMap(WORKFLOW_DISMISS_KEY),
      dismissWorkflowRail: (sessionId, signature) => {
        const next = { ...get().workflowDismissed };
        // 空签名 = 撤销隐藏：删键而不是记空串（与 backgroundRailDismissed 同语义）。
        if (signature) next[sessionId] = signature;
        else delete next[sessionId];
        persistDismissedMap(WORKFLOW_DISMISS_KEY, next);
        set({ workflowDismissed: next });
      },

      requestModelPicker: (sessionId) => {
        set({ modelPickerRequests: { ...get().modelPickerRequests, [sessionId]: (get().modelPickerRequests[sessionId] ?? 0) + 1 } });
      },
      raceNoticeDismissed: readDismissedMap(RACE_NOTICE_DISMISS_KEY),
      dismissRaceNotice: (raceId, signature) => {
        // 重写既有键挪到末尾：下面按插入顺序裁剪时，最近关闭的赛马必须留在账上。
        const next = { ...get().raceNoticeDismissed };
        delete next[raceId];
        next[raceId] = signature;
        // localStorage 配额保护：赛马通知是低频事件，只留最近 200 场关闭账。
        const keys = Object.keys(next);
        if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete next[k];
        persistDismissedMap(RACE_NOTICE_DISMISS_KEY, next);
        set({ raceNoticeDismissed: next });
      },
      backgroundRailDismissed: {},
      dismissBackgroundRail: (sessionId, signature) => {
        const next = { ...get().backgroundRailDismissed };
        // 空签名 = 撤销隐藏：删键而不是记空串（读取侧 `dismissed === signature`
        // 对空任务集合也成立，留空串会让「无任务」误判成已隐藏）。
        if (signature) next[sessionId] = signature;
        else delete next[sessionId];
        set({ backgroundRailDismissed: next });
      },
      notifications: [],
      crons: [],
      cronRuns: [],
      raceMessages: {},
      raceMessageWindows: {},
      raceArtifacts: {},
      messageBodies: {},
      settings: null,
      engines: [],
      runtimeBySession: {},
      races: [],
      racesLoaded: false,
      raceDefaults: null,
      antigravityWarmupStatus: null,
      dispatching: {},
      dispatchAborted: {},
      toolActivity: {},
      taskProgressByKey: {},
      streamBySession: {},
      metaBySession: {},
      messagesInvalidated: {},
      queues: {},
      consumedQueued: {},
      drafts: {},
      draftImages: {},
      draftDocs: {},
      draftFiles: {},
      locallyRead: {},
      subagentApply: {},
      subagentApplyEvidence: {},
      toast: null,
      activeSwipeId: null,
      searchHighlight: null,
      setSearchHighlight: (h) => set({ searchHighlight: h }),
      setWorktreeMergeActionError: (sessionId, msg) =>
        set((s) => ({
          worktreeMergeActionError: { ...s.worktreeMergeActionError, [sessionId]: { msg, ts: Date.now() } },
        })),
      clearWorktreeMergeActionError: (sessionId) =>
        set((s) => {
          if (!(sessionId in s.worktreeMergeActionError)) return s;
          const next = { ...s.worktreeMergeActionError };
          delete next[sessionId];
          return { worktreeMergeActionError: next };
        }),
      setActiveSwipeId: (id) => set({ activeSwipeId: id }),

      init: () => {
        // 监听器绑定已提到模块级 ensureClientWiring()（App effect 与 persist
        // 水合回调的执行顺序不定，谁先到都等价）；此处只做幂等接线。
        ensureClientWiring();
      },

      retryConnection: () => {
        failover?.retryNow();
      },

      retrySync: () => {
        // 重置 sync 卡的 8s 锚点（否则卡不会消失），再立即打一轮全量刷新。
        set({ connReadyAt: Date.now() });
        void get().refreshAll('manual');
      },

      setPairingTarget: (relayUrl, hostId, relays) => {
        // 配对 = 明确的换设备意图：supervisor 必须全静默（零探测/零换腿），
        // 随后由配对 socket 自己走既有 10s 等待（方案 §6 第 1 条）。
        failover?.stop();
        // 配对 = 明确的换设备意图：无条件清旧 token，防止 connect() 的 onopen
        // 用旧 token 抢先 auth 与 invite 认证在同一连接上赛跑（后到者 -32600）。
        const relayCandidates = [...new Set([relayUrl, ...(relays ?? [])].filter((u) => !!u))];
        set({ deviceToken: '', deviceId: '', relayUrl, hostId, relayCandidates });
        client.clearToken();
        client.configure(relayUrl, hostId, '');
        client.disconnect();
        client.connect();
      },

      switchRelay: (url) => {
        const s = get();
        if (!url || !s.hostId) return;
        // 手动切换是唯一「立即落库」入口（I1）：先校验，非法绝不落库（I14）。
        const normalized = normalizeRelayUrl(url);
        if (!normalized) return;
        const samePreference = normalized === normalizeRelayUrl(s.relayUrl);
        const sameClient = normalized === normalizeRelayUrl(client.relayUrl);
        // 同址 no-op 必须同时看 store 与 client：旧实现只看 store 会在「client 已切到
        // 自动尝试地址、store 仍是 last-good」时误 no-op（方案 §2.8 / D-5）。
        if (samePreference && sameClient && client.state === 'ready') return;
        // 候选列表与活跃地址一起持久化；重连后 auth 响应会再刷新候选。
        const relayCandidates = s.relayCandidates.includes(url) ? s.relayCandidates : [...s.relayCandidates, url];
        set({ relayUrl: url, relayCandidates });
        client.configure(url, s.hostId, s.deviceToken, s.deviceId);
        // 与自动换腿同一条「无 disconnected 帧」路径：摘 handler 后 close → connect。
        // 旧 disconnect() 会让 ConnIndicator 闪一帧红点（契约 33），且与 supervisor 的
        // onState 形成双事件；手动语义仍是「立即落库 + 立即起跑」。
        client.forceReconnect();
        failover?.onManualSwitch(url);
      },
      onPaired: (token, deviceId, deviceName, info) => {
        set({ deviceToken: token, deviceId, deviceName, hostInfo: info });
        // 配对 ready 事件可能早于 store token 落库：补喂一次，否则 supervisor 的
        // wasReady 不会置位，后续掉线不会进 3.5s grace（方案 §5.2 注）。
        failover?.onState('ready');
        void get().refreshAll('paired');
      },

      unpair: () => {
        // 解除配对 = 凭据失效：supervisor 必须停表、停探测（E14/E15）。
        failover?.stop();
        // 先让桌面删掉本机 Web Push 订阅（send 是同步入队的，随后断开也来得及送达）。
        if (client.isConnected() && get().deviceToken) {
          void client.call('push.unregister', undefined, 5_000).catch(() => undefined);
        }
        client.clearToken();
        client.disconnect();
        bumpRaceWindowEpoch();
        set({ deviceToken: '', deviceId: '', relayCandidates: [], hostInfo: null, deviceMetrics: null, sessionsLoaded: false, sessions: [], archivedLoaded: false, archivedSessions: [], digests: {}, approvals: [], notifications: [], crons: [], cronRuns: [], races: [], racesLoaded: false, raceDefaults: null, raceMessages: {}, raceMessageWindows: {}, raceArtifacts: {}, messageBodies: {}, drafts: {}, draftImages: {}, draftDocs: {}, draftFiles: {}, toolActivity: {}, taskProgressByKey: {}, subagentApply: {} });
      },

      refreshAll: async (reason?: string) => {
        const epoch = ++sessionListEpoch;
        const archivedEpoch = nextArchivedListEpoch();
        // 触发源归因（2026-10-08 补）：真机只测得到「有突发」（单窗 76 次被限流 ≈ 5.3/s），
        // 测不到**是谁触发的** —— 这台手机上 refreshAll 有 15 个调用点，逐点猜无法收口。
        // 这里只累计不落盘（一次整轮 9 个请求，上报本身也会变成负载），由页面就绪时
        // 汇成一行走 mlog（见 emitRefreshReasons）。
        refreshReasonCounts[reason ?? 'unknown'] = (refreshReasonCounts[reason ?? 'unknown'] ?? 0) + 1;
        /** 逐请求结算，**不用 Promise.all 六合一**：限流（4029）与未连接/超时（-32000）
         *  都是**连接级**的临时拒绝 —— 一个请求被拒不代表其余请求也不可用。旧实现任一
         *  被拒即整批 reject，`sessionsLoaded` 永远不置真、界面钉在加载态；而 SessionPage
         *  的兜底重试环以 `sessionsLoaded` 为闸，于是「越限流越重试、越重试越限流」自激。
         *  真机实测（2026-10-07）：单分钟 222 个 RPC、单窗 145 次被限流、连接被拖到
         *  rttMax 3095ms 后以 1006 断开。
         *  注意收益边界：**写入仍以 `session.list` 落地为闸**（两个 set 分支即原有口径），
         *  这里买到的是「单个投影被拒不再拖垮会话列表落地」，不是「六个字段各自独立落地」。 */
        const settle = <T>(
          p: Promise<T>,
        ): Promise<{ ok: true; v: T } | { ok: false; err: unknown }> =>
          p.then((v) => ({ ok: true as const, v })).catch((err: unknown) => ({ ok: false as const, err }));

        const [sR, aR, apR, nR, cR, stR] = await Promise.all([
          settle(client.call<SessionSummary[]>('session.list')),
          settle(client.call<SessionSummary[]>('session.listArchived')),
          settle(client.call<PendingApproval[]>('approval.list')),
          settle(client.call<RemoteNotificationItem[]>('notification.list')),
          settle(client.call<RemoteCronTask[]>('cron.list')),
          settle(client.call<PublicSettings>('settings.getPublic')),
        ]);
        // 链路级不可用（限流 4029 / 未连接与超时 -32000 / 连接生命周期整批 reject 的普通
        // Error）：本轮**不再追加任何请求**。轮末的 race.list / digests / applyStatus 在
        // 令牌桶见底、或连接正在重建时同样不可能成功，白白多占三格配额，只会把桶抽得更干
        // —— 那正是自激回路的燃料。
        // 普通 `Error` 也算链路级：`RpcClient.rejectAllPending`（onclose / disconnect /
        // 连接重置）用的正是 `new Error(msg)`，按构造只可能来自连接生命周期，不是服务端应答。
        const linkLevel = (err: unknown): boolean =>
          err instanceof RpcError ? err.code === 4029 || err.code === -32000 : true;
        const linkDown = [sR, aR, apR, nR, cR, stR].some((r) => !r.ok && linkLevel(r.err));
        // 乱序让位：回包在途期间已有更新的 session.list 请求发出（归档/删除的对账
        // 刷新），旧 sessions 整表覆盖直接丢弃——其余投影无互踩问题照常落地（旧一档
        // 的 approvals/notifications 无人再补，丢了反而缺更新）。墓碑过滤与
        // refreshSessions 同口径：归档前发出的旧快照不把刚划走的卡片写回首页。
        // 运行时守卫（与 cron.updated 推送路径同口径）：`call<T[]>` 的泛型只是
        // TS 断言，回包形状异常（服务端故障 / 测试替身对未覆盖方法默认返回 `{}`）
        // 时直接 set 会把数组字段写成对象、把 settings 冲成 `{}`，下游
        // `crons.find` / `settings.stt.enabled` 当场崩或静默失效。
        // 语义：形状不可信（**含请求本身被拒**）→ **保持现值**（不制造新状态）。
        // 归档档改为「失败保持现值」而非旧实现的 `catch(() => [])`：连接级失败把归档
        // 列表清空与 `refreshArchivedSessions` 的既定意图（「网络抖动不要清空页面」）相悖。
        const safeCrons = cR.ok && Array.isArray(cR.v) ? cR.v : get().crons;
        const safeApprovals = apR.ok && Array.isArray(apR.v) ? apR.v : get().approvals;
        const safeNotifications = nR.ok && Array.isArray(nR.v) ? nR.v : get().notifications;
        const safeArchived = aR.ok && Array.isArray(aR.v) ? aR.v : get().archivedSessions;
        // settings 以 engineOrder 为形状锚（与 settings.updated 推送路径 :1345 同口径）。
        const safeSettings =
          stR.ok && stR.v && Array.isArray(stR.v.engineOrder) ? stR.v : get().settings;
        const archivedPatch = archivedPatchFor(archivedEpoch, get().archivedSessions, safeArchived);
        if (epoch !== sessionListEpoch) {
          set({ ...archivedPatch, approvals: safeApprovals, notifications: safeNotifications, crons: safeCrons, settings: safeSettings });
        } else if (sR.ok && Array.isArray(sR.v)) {
          // 注：此处**不**给 sessions 兜底成 get().sessions —— 形状异常时应整体跳过本次
          // 对账（保留 dispatching/stream 等本地进行态），而非拿旧列表重跑 stripStaleActivity。
          // stripStaleActivity 会清「status=idle 且有 dispatching」的条目，而投递在途
          // （消息在途、回合未开始）时 status 恰为 idle —— 误清会让折叠组星轨不亮。
          const visible = mergeVisibleSessions(get().sessions, sR.v.filter((s) => !isSessionBuried(s.id)));
          set({ ...archivedPatch, sessions: visible, approvals: safeApprovals, notifications: safeNotifications, crons: safeCrons, settings: safeSettings, sessionsLoaded: true, ...stripStaleActivity(visible, get().dispatching, get().streamBySession) });
        }
        void reconcilePushNotifications([
          ...safeNotifications.filter((n) => !n.read).flatMap((n) => pushTagsForNotification(n)),
          ...safeApprovals.map((a) => approvalPushTag(a.requestId)),
        ]);
        // 成功口径 = 六个投影**全部** resolve（与旧实现逐字一致，勿按「列表落地」放宽）：
        // `HomePage` 的手动下拉刷新会读这个布尔值决定成败触觉与 toast
        // （`handleManualRefresh` 里 `listRes.value === true`）。用户在限流下等到的必须是
        // **如实的失败**，不能因为主列表恰好落地就冒认成功。
        const ok = [sR, aR, apR, nR, cR, stR].every((r) => r.ok);
        if (ok) lastRefreshAllOkAt = Date.now();
        if (!linkDown) {
          void get().refreshRaces(); // 重连/回前台全量刷新时同步赛马投影，避免 RacePage 短暂空态。
          void get().refreshDigests(); // 摘要与列表同轮刷新；旧桌面无此方法时静默降级
          void get().refreshSubagentApplyStatus(); // 生效进度同理：只靠实时事件会漏掉断线窗口
        }
        return ok;
      },

      reconcileApprovals: () => {
        if (!client.isConnected()) return Promise.resolve(null);
        if (approvalsReconcileInFlight) return approvalsReconcileInFlight;
        const run = (async (): Promise<PendingApproval[] | null> => {
          try {
            const list = await client.call<PendingApproval[]>('approval.list', undefined, 8_000);
            // 形状守卫生效：回包不是数组（旧桌面/测试替身）时保持现值，别把横幅刷成空。
            if (!Array.isArray(list)) return null;
            set({ approvals: list });
            return list;
          } catch {
            // 断连 / 限流 / 超时：保持现值 —— 由下一次推送或重连刷新纠正。
            return null;
          } finally {
            approvalsReconcileInFlight = undefined;
          }
        })();
        approvalsReconcileInFlight = run;
        return run;
      },

      setSubagentApplyStatus: (status) => {
        const prev = get().subagentApply[status.engine]?.pending ?? 0;
        // 快照在途时记名：回包必须为这些引擎让位（见模块头部的乱序说明）。
        subagentApplySnapshotPinned?.add(status.engine);
        set({
          subagentApply: mergeSubagentApplyStatus(get().subagentApply, status),
          // 证据档缺席 = 保持上次（「最近一次下发」语义）；有值才覆盖。
          ...(status.evidence
            ? { subagentApplyEvidence: { ...get().subagentApplyEvidence, [status.engine]: status.evidence } }
            : {}),
        });
        // 排队 → 归零 = 配置真正落地（引擎已按新配置重启/挂起）。用户此刻多半已离开
        // 设置页，给一次轻反馈；与桌面 SettingEffectToast 同一判定规则（@shared）。
        if (shouldAnnounceSubagentApply(prev, status)) get().showToast(t('settingEffectSubagents'), { duration: 4500 });
      },

      refreshSubagentApplyStatus: async () => {
        const seq = ++subagentApplySnapshotSeq;
        subagentApplySnapshotPinned = new Set();
        try {
          const res = await client.call<{ statuses?: SubagentApplyStatus[] }>(SUBAGENT_APPLY_RPC, undefined, 30_000);
          // 已有更晚的一次刷新发出 → 这次回包是旧账，整表替换会把它盖回去。
          if (seq !== subagentApplySnapshotSeq) return;
          const list: SubagentApplyStatus[] = [];
          for (const raw of Array.isArray(res?.statuses) ? res.statuses : []) {
            const clean = normalizeSubagentApplyStatus(raw);
            if (clean) list.push(clean);
          }
          const snapshot = replaceSubagentApplyStatus(list);
          // 在途期间到达过事件的引擎以事件值为准（快照是更早算出来的那份）。
          const cur = get().subagentApply;
          for (const engine of subagentApplySnapshotPinned) {
            if (cur[engine]) snapshot[engine] = cur[engine];
            else delete snapshot[engine];
          }
          set({ subagentApply: snapshot });
        } catch (err) {
          // 旧桌面没有这个方法：清空而不是留着断线期的旧状态（假排队永远不收敛）。
          // 其余错误（超时/断连）保留现状——下一次事件或刷新会纠正。
          if (seq === subagentApplySnapshotSeq && err instanceof RpcError && err.code === -32601) {
            set({ subagentApply: {} });
          }
        } finally {
          if (seq === subagentApplySnapshotSeq) subagentApplySnapshotPinned = null;
        }
      },

      refreshDigests: async () => {
        try {
          const list = await client.call<SessionDigest[]>('session.digests', undefined, 30_000);
          const next: Record<string, SessionDigest> = {};
          for (const d of list) next[d.id] = d;
          set({ digests: next });
        } catch {
          /* 静默：老桌面 -32601 / 断连窗口 —— 卡片按缺省渲染 */
        }
      },

      refreshSessions: async () => {
        const epoch = ++sessionListEpoch;
        try {
          const sessions = await client.call<SessionSummary[]>('session.list');
          // 旧回包作废（已有更新请求发出）；墓碑滤掉旧快照里刚划走的会话。
          // 形状守卫：非数组回包保持现值，勿把 `{}` 写进 sessions（下游 filter 会崩）。
          if (epoch === sessionListEpoch && Array.isArray(sessions)) {
            const visible = mergeVisibleSessions(get().sessions, sessions.filter((s) => !isSessionBuried(s.id)));
            set({ sessions: visible, sessionsLoaded: true, ...stripStaleActivity(visible, get().dispatching, get().streamBySession) });
          }
        } catch {
          /* 静默 */
        }
        void get().refreshDigests(); // 列表与摘要同轮（sessions tab 回访即刷新卡片）
      },

      refreshArchivedSessions: () =>
        refreshArchivedSessionsAction({
          call: (method) => client.call(method),
          current: () => get().archivedSessions,
          set: (patch) => set(patch),
        }),

      refreshRaces: async (sessionId) => {
        try {
          const result = await client.call<unknown>(
            'race.list',
            sessionId ? { sessionId } : undefined,
            15_000,
          );
          const list = Array.isArray(result) ? (result as RemoteRaceGroup[]) : [];
          if (!sessionId) {
            set({ races: list, racesLoaded: true });
          } else {
            const newIds = new Set(list.map((r) => r.id));
            const prev = get().races ?? [];
            const remaining = prev.filter((r) => {
              const belongs = r.parentSessionId === sessionId || Object.values(r.sessions).includes(sessionId);
              return !belongs && !newIds.has(r.id);
            });
            set({ races: [...list, ...remaining].sort((a, b) => b.updatedAt - a.updatedAt), racesLoaded: true });
          }
        } catch (err) {
          // 锁屏/断连（-32000）保留上一次列表：RacePage 回前台仍能渲染；
          // 带 sessionId 的局部刷新失败时也必须保留其它会话的赛马。
          // 旧桌面确实没有 race.list（-32601）时标记已加载，避免一直转圈。
          if (err instanceof RpcError && err.code === -32601) set({ racesLoaded: true });
        }
      },

      refreshRaceDefaults: async () => {
        try {
          const defaults = await client.call<RemoteRaceDefaults>('race.defaults', undefined, 15_000);
          set({ raceDefaults: defaults });
        } catch {
          // 旧桌面无此方法时保持 null，发令面板回退内置默认。
          set({ raceDefaults: null });
        }
      },

      fireRace: async (input) => {
        const docs = input.documents ?? [];
        const timeout = sendTimeoutMs(
          [...(input.images ?? []), ...docs].map((im) => ({ dataBase64: im.dataBase64 })),
          30_000,
          input.prompt,
        );
        const result = await client.call<RemoteRaceCreateResult>(
          'race.create',
          {
            parentSessionId: input.parentSessionId,
            prompt: input.prompt,
            roles: input.roles,
            racerC: input.racerC,
            preJudgeMode: input.preJudgeMode,
            designateStrategy: input.designateStrategy,
            designateComment: input.designateComment,
            images: input.images,
            // 文档走独立字段：服务端与旧 images 合并后统一校验（race.create 兼容两代客户端）。
            ...(docs.length > 0 ? { attachments: docs } : {}),
            contextSeed: input.contextSeed,
            contextRecipe: input.contextRecipe,
          },
          timeout,
        );
        // 就地插入返回投影，RaceStatusPill 立即出现，无需等下一轮 5s 轮询。
        set({ races: [result.race, ...(get().races ?? []).filter((r) => r.id !== result.race.id)], racesLoaded: true });
        return result;
      },

      loadRace: async (raceId) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.get', { raceId }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)], racesLoaded: true });
        } catch {
          // 页面仍可用本地 races 缓存；无缓存时页面自行展示空态。
        }
      },

      loadRaceMessages: (raceId, role) => loadRaceMessagesAction(client, set, get, raceId, role),
      loadOlderRaceMessages: (raceId, role, opts) => loadOlderRaceMessagesAction(client, set, get, raceId, role, opts),

      stopRace: async (raceId) => {
        await client.call('race.stop', { raceId }, 15_000);
        await get().loadRace(raceId);
      },

      stopRaceRole: async (raceId, role) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.stopRole', { raceId, role }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)] });
          return true;
        } catch {
          // 无在飞回合 / 旧桌面无此方法：如实返回失败，卡片据此报错而不是装成功。
          return false;
        }
      },

      resumeRace: async (raceId) => {
        await client.call('race.resume', { raceId }, 15_000);
        await get().loadRace(raceId);
      },

      /** 决策类操作共用：响应即最新投影（编排器同步落状态），就地覆盖无需等轮询。 */
      adoptRace: async (raceId, strategy, comment) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.adopt', { raceId, strategy, comment }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)] });
          return true;
        } catch {
          return false;
        }
      },

      reviseRace: async (raceId, annotation) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.revise', { raceId, annotation }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)] });
          return true;
        } catch {
          return false;
        }
      },

      finalizeRace: async (raceId) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.finalize', { raceId }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)] });
          return true;
        } catch {
          return false;
        }
      },

      loadRaceArtifact: async (raceId, kind) => {
        try {
          const result = await client.call<RemoteRaceArtifact>('race.artifact', { raceId, kind }, 30_000);
          set({ raceArtifacts: { ...get().raceArtifacts, [`${raceId}:${kind}`]: result.text } });
          return true;
        } catch {
          // 旧桌面无此方法（method_not_found）时保持缓存缺省：查看器转重试态，有本地摘要则先展示摘要。
          return false;
        }
      },

      loadMessageBody: async (sessionId, messageId) => {
        const key = `${sessionId}:${messageId}`;
        const inflight = messageBodyInflight.get(key);
        // 在途去重：同一张卡被连点/多处触发时只发一次请求（展开是手势后行为，无预取）。
        if (inflight) return inflight;
        const run = (async (): Promise<boolean> => {
          try {
            const body = await client.call<RemoteMessageBody>('session.messageBody', { sessionId, messageId }, 30_000);
            set({ messageBodies: { ...get().messageBodies, [key]: body } });
            return true;
          } catch {
            // 旧桌面无此方法（method_not_found）：保持缺省，卡继续折叠、可再次点按重试。
            return false;
          } finally {
            messageBodyInflight.delete(key);
          }
        })();
        messageBodyInflight.set(key, run);
        return run;
      },

      loadRaceMessageBody: async (raceId, role, sessionId, messageId) => {
        // 与会话面同一份缓存键（sessionId:messageId）：泳道消息就是该角色会话的消息，
        // 两处展开同一张卡不该各存一份。
        const key = `${sessionId}:${messageId}`;
        const inflight = messageBodyInflight.get(key);
        if (inflight) return inflight;
        const run = (async (): Promise<boolean> => {
          try {
            const body = await client.call<RemoteMessageBody>('race.messageBody', { raceId, role, messageId }, 30_000);
            set({ messageBodies: { ...get().messageBodies, [key]: body } });
            return true;
          } catch {
            // 旧桌面无 race.messageBody：卡保持折叠、可重试（与 session 面同一条容忍路径）。
            return false;
          } finally {
            messageBodyInflight.delete(key);
          }
        })();
        messageBodyInflight.set(key, run);
        return run;
      },

      overrideRaceAudit: async (raceId) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.overrideAudit', { raceId }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)] });
          return true;
        } catch {
          return false;
        }
      },

      eliminateRacer: async (raceId, role) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.eliminateRacer', { raceId, role }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)] });
          return true;
        } catch {
          return false;
        }
      },

      retryRacer: async (raceId, role) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.retryRacer', { raceId, role }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)] });
          return true;
        } catch {
          return false;
        }
      },

      acceptPreJudge: async (raceId) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.acceptPreJudge', { raceId }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)] });
          return true;
        } catch {
          return false;
        }
      },

      dismissPreJudge: async (raceId) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.dismissPreJudge', { raceId }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)] });
          return true;
        } catch {
          return false;
        }
      },

      updateRaceRole: async (raceId, role, cfg) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.updateRole', { raceId, role, cfg }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)] });
          return true;
        } catch {
          return false;
        }
      },

      restartRacePlanning: async (raceId) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.restartPlanning', { raceId }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)] });
          return true;
        } catch {
          return false;
        }
      },

      rerunRaceJudge: async (raceId) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.rerunJudge', { raceId }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)] });
          return true;
        } catch {
          return false;
        }
      },

      revokeRaceAdopt: async (raceId) => {
        try {
          const race = await client.call<RemoteRaceGroup>('race.revokeAdopt', { raceId }, 15_000);
          set({ races: [race, ...(get().races ?? []).filter((r) => r.id !== race.id)] });
          return true;
        } catch {
          return false;
        }
      },

      upsertSession: (summary) => {
        // 归档墓碑：与 session.updated 推送同口径，刚划走的会话不被在途回声写回首页。
        if (isSessionBuried(summary.id)) return;
        set({
          sessions: upsertSession(get().sessions, summary),
          sessionsLoaded: true,
        });
      },

      patchSession: (sessionId, patch) => {
        set({ sessions: get().sessions.map((s) => (s.id === sessionId ? { ...s, ...patch } : s)) });
      },

      archiveSession: async (sessionId) => {
        const prevSessions = get().sessions;
        const targetIndex = prevSessions.findIndex((s) => s.id === sessionId);
        const target = prevSessions[targetIndex];
        if (!target) return;
        if (target.locked) {
          get().showToast(translate('archiveLockedToast'));
          return;
        }

        // 乐观移除：卡片离场动画由组件自己播完，这里只负责数据与 RPC。
        set({ sessions: prevSessions.filter((s) => s.id !== sessionId) });
        // 归档投影同步（全量宇宙 = sessions ∪ archivedSessions）：首页 / 会话选择器的
        // 树形编排要沿 parentId 链穿过归档父级、把子会话挂到最近存活祖先下；只移除
        // 展示项会让归档瞬间子会话被提升为一级 root（层级塌陷）。
        const prevArchived = Array.isArray(get().archivedSessions) ? get().archivedSessions : [];
        set({ archivedSessions: [target, ...prevArchived.filter((s) => s.id !== sessionId)] });
        // 立墓碑不等 RPC 成功：RPC 在途期间，归档前生成的旧推送/旧快照回包就可能
        // 落地，晚立会先复活闪一次。失败回滚与撤销/还原时解除（见下）。
        burySession(sessionId);
        try {
          await client.call('session.setArchived', { sessionId, archived: true });
        } catch (err) {
          const code = err instanceof RpcError ? err.code : 0;
          if (code === 4011) get().showToast(translate('archiveLockedToast'));
          else if (code === 4009) get().showToast('会话进行中，无法归档');
          else get().showToast('归档失败');
          // 回滚前先解除墓碑：否则回滚用的 refreshSessions 回包同样被滤掉，卡片回不来。
          reviveSession(sessionId);
          void get().refreshSessions(); // 回滚乐观移除并与桌面对齐
          void get().refreshArchivedSessions(); // 同步撤回归档投影，避免幽灵归档条目
          return;
        }

        // 归档成功：弹出带「撤销」动作的 Toast
        get().showToast({
          message: '已归档对话',
          actionLabel: '撤销',
          onAction: async () => {
            // 撤销 = 收回归档意图，先解除墓碑：随后 listChanged → refreshAll 的对账
            // 回包才能把会话带回首页（否则被墓碑滤掉，撤销后卡片要等下轮刷新才回来）。
            reviveSession(sessionId);
            // 乐观还原到原位
            const curSessions = get().sessions;
            if (!curSessions.some((s) => s.id === sessionId)) {
              const next = [...curSessions];
              const insertAt = Math.min(targetIndex, next.length);
              next.splice(insertAt, 0, target);
              set({ sessions: next });
            }
            // 撤销同时撤回归档投影（否则全量宇宙残留 + 归档页幽灵条目）。
            set({
              archivedSessions: (Array.isArray(get().archivedSessions) ? get().archivedSessions : []).filter(
                (s) => s.id !== sessionId,
              ),
            });
            try {
              await client.call('session.setArchived', { sessionId, archived: false });
              get().showToast('已恢复对话');
            } catch {
              get().showToast('恢复失败');
              void get().refreshSessions();
              void get().refreshArchivedSessions();
            }
          },
        });
      },

      restoreArchivedSession: async (sessionId) => {
        const prev = Array.isArray(get().archivedSessions) ? get().archivedSessions : [];
        const target = prev.find((s) => s.id === sessionId);
        if (!target) return false;
        // 乐观移除归档卡；成功后普通列表由 session.listChanged 推送刷新，
        // 这里再显式刷一次覆盖事件丢失窗口。
        set({ archivedSessions: prev.filter((s) => s.id !== sessionId) });
        try {
          await client.call('session.setArchived', { sessionId, archived: false });
          // 归档页 5s 内极速还原：解除墓碑，否则下方 refreshSessions 会把刚还原的
          // 会话当回声滤掉、卡片回不到首页。
          reviveSession(sessionId);
          set({ sessions: [target, ...get().sessions.filter((s) => s.id !== sessionId)] });
          get().showToast(translate('archivedRestoreToast'));
          void get().refreshSessions();
          void get().refreshArchivedSessions();
          return true;
        } catch {
          get().showToast(translate('archivedRestoreFailed'));
          void get().refreshArchivedSessions();
          return false;
        }
      },

      deleteArchivedSession: async (sessionId) => {
        const prev = Array.isArray(get().archivedSessions) ? get().archivedSessions : [];
        const target = prev.find((s) => s.id === sessionId);
        if (!target) return false;
        set({ archivedSessions: prev.filter((s) => s.id !== sessionId) });
        try {
          await client.call('session.delete', { sessionId }, 120_000);
          get().showToast(translate('archivedDeleteToast'));
          return true;
        } catch {
          get().showToast(translate('archivedDeleteFailed'));
          void get().refreshArchivedSessions();
          return false;
        }
      },

      compactSession: async (sessionId) => {
        try {
          // 压缩可能是完整 /compact 回合，也可能仅提交即返回（codex/KAP）：
          // 超时放宽到 180s，toast 用「已开始」措辞，最终结果由消息流事件呈现。
          await client.call('session.compact', { sessionId }, 180_000);
          get().invalidateMessages(sessionId); // 压缩回合的落盘消息由三段式 refetch 收口
          get().showToast(translate('compactStarted'));
          // usage.update 事件通常已推送到位；这里再显式刷一次，覆盖事件丢失窗口。
          void client
            .call<SessionRuntimeView>('session.getRuntime', { sessionId }, 60_000)
            .then((v) => get().setRuntime(sessionId, v))
            .catch(() => undefined);
          void get().refreshSessions();
          void get().refreshDigests();
        } catch (err) {
          const code = err instanceof RpcError ? err.code : 0;
          if (code === 4009) get().showToast(translate('compactBusy'));
          else if (code === -32601) get().showToast(rpcErrorMessage(err, translate('compactFailed')));
          else if (code === -32000 || code === -32603) get().showToast(translate('compactFailed'));
          else if (err instanceof RpcError && err.message) get().showToast(err.message);
          else get().showToast(translate('compactFailed'));
          throw err;
        }
      },

      renameSession: (sessionId, title) =>
        renameSessionAction(
          {
            sessions: () => get().sessions,
            setSessions: (updater) => set((s) => ({ sessions: updater(s.sessions) })),
            call: (method, params) => client.call(method, params),
            isBuried: isSessionBuried,
            refresh: () => get().refreshSessions(),
          },
          sessionId,
          title,
        ),

        pinSession: async (sessionId, pinned) => {
          set({ sessions: get().sessions.map((s) => (s.id === sessionId ? { ...s, pinned } : s)) });
          try {
            await client.call('session.setPinned', { sessionId, pinned });
            get().showToast(translate('success'));
          } catch {
            get().showToast(translate('failed'));
            void get().refreshSessions(); // 回滚乐观更新并与桌面对齐
          }
        },

        lockSession: async (sessionId, locked) => {
          set({ sessions: get().sessions.map((s) => (s.id === sessionId ? { ...s, locked } : s)) });
          try {
            await client.call('session.setLocked', { sessionId, locked });
            get().showToast(translate('success'));
          } catch {
            get().showToast(translate('failed'));
            void get().refreshSessions(); // 回滚乐观更新并与桌面对齐
          }
        },

      /** 工作区实体的本地设置快照改写：桌面回包只有单个实体（rename）。
       *  以此为唯一真源 —— 首页分组名、创建抽屉列表同帧跟上。 */
      renameWorkspace: async (id, name) => {
        try {
          const ws = await client.call<RemoteWorkspaceEntry>('workspace.rename', { id, name }, 30_000);
          const cur = get().settings;
          if (cur) {
            set({ settings: { ...cur, workspaces: cur.workspaces.map((w) => (w.id === ws.id ? ws : w)) } });
          }
          return true;
        } catch (err) {
          // 实体已被别处移除（4004）：提示并全量对账，本地不会留一个点不动的幽灵组。
          get().showToast(err instanceof RpcError && err.code === 4004 ? translate('workspaceGone') : translate('failed'));
          if (err instanceof RpcError && err.code === 4004) void get().refreshAll('workspace-gone');
          return false;
        }
      },

      saveCron: async (task) => {
        try {
          const crons = await client.call<RemoteCronTask[]>('cron.save', { task }, 60_000);
          // 运行时守卫：`call<T[]>` 的泛型只是 TS 断言，服务端/替身返回非数组时
          // 直接 set 会让 crons 变成对象，下游 CronRail 的 `crons.find` 当场崩。
          // 与 cron.updated 推送路径（Array.isArray 守卫）同口径。
          set({ crons: Array.isArray(crons) ? crons : get().crons });
        } catch (err) {
          get().showToast(err instanceof RpcError ? err.message : '定时任务保存失败');
          throw err;
        }
      },

      deleteCron: async (id) => {
        try {
          const crons = await client.call<RemoteCronTask[]>('cron.delete', { id }, 60_000);
          set({ crons: Array.isArray(crons) ? crons : get().crons });
        } catch (err) {
          get().showToast(err instanceof RpcError ? err.message : '定时任务删除失败');
          throw err;
        }
      },

      refreshCronRuns: async (taskId) => {
        try {
          const res = await client.call<{ runs: CronRun[] }>('cron.runs', taskId ? { taskId } : {}, 30_000);
          // 旧桌面无此方法 / 响应缺 runs：保留旧快照（cron.runsUpdated 推送自愈）。
          if (!res || !Array.isArray(res.runs)) return;
          const runs = res.runs;
          // taskId 过滤拉取只覆盖该任务切片，其余任务台账保留；全量拉取整体替换。
          if (taskId) set({ cronRuns: [...get().cronRuns.filter((r) => r.taskId !== taskId), ...runs] });
          else set({ cronRuns: runs });
        } catch {
          /* 网络失败：保留旧快照 */
        }
      },

      actCronRail: async (sessionId, decision) => {
        const result = await client.call<CronRailActResult>(
          'cron.railAct',
          { sessionId, decision },
          60_000,
        );
        if (result.session) get().upsertSession(result.session);
        // 任务归属/列表变了：补拉全量任务，火起来的徽标与候选清单立即对齐
        // （桌面 cron.updated 推送仍会二次自愈，失败不阻断表态）。
        try {
          const crons = await client.call<RemoteCronTask[]>('cron.list');
          set({ crons: Array.isArray(crons) ? crons : get().crons });
        } catch {
          /* 忽略：推送自愈 */
        }
        return result;
      },

      updateSettings: async (patch) => {
        try {
          const next = await client.call<PublicSettings>('settings.update', patch);
          // 形状守卫（与 settings.updated 推送路径 :1345 同口径）：回包非 settings
          // 形状时保持现值，勿把 `{}` 写进 settings（下游 settings.stt.* 会静默失效）。
          if (next && Array.isArray(next.engineOrder)) set({ settings: next });
        } catch {
          get().showToast(t('settingsSaveFailed'));
          void get().refreshAll('settings-fail'); // 与桌面重新对齐
        }
      },

      showToast: (input, opts) => {
        let item: ToastItem;
        if (typeof input === 'string') {
          item = { message: input, ...(opts?.actionLabel ? { actionLabel: opts.actionLabel, onAction: opts.onAction } : {}) };
        } else {
          item = input;
        }
        set({ toast: item });
        const duration = opts?.duration ?? (item.actionLabel ? 4500 : 2500);
        setTimeout(() => {
          if (get().toast === item) set({ toast: null });
        }, duration);
      },

      /** 显式写入某会话的 runtime 视图（getRuntime 拉取结果；事件推送同此入口）。 */
      setRuntime: (sessionId, view) => {
        set({ runtimeBySession: { ...get().runtimeBySession, [sessionId]: view } });
        clearCtxOverflowDismissIfResolved(set, get, sessionId, view.usage);
      },

      handleEvent: (method, paramsRaw) => {
        const p = (paramsRaw ?? {}) as Record<string, unknown>;
        switch (method) {
          case 'device.metrics': {
            set({ deviceMetrics: p as unknown as DevicePerformanceMetrics });
            break;
          }
          case 'antigravity.warmup': {
            set({ antigravityWarmupStatus: p as unknown as AntigravityWarmupStatus });
            break;
          }
          case 'settings.updated': {
            // 桌面侧任意来源的设置变更（桌面设置页、手机端另一设备）→ 权威投影直接覆盖：
            // 否则本机 store 会拿着旧快照继续渲染/回写，跨端互相覆盖。
            // 以 engineOrder 数组做形状校验，异常/空载荷直接忽略，不清空本地设置。
            if (Array.isArray(p.engineOrder)) set({ settings: p as unknown as PublicSettings });
            break;
          }
          case SUBAGENT_APPLY_EVENT: {
            // 子代理配置生效进度（引擎级）：主进程是唯一真源，这里只落库 + 到点提示。
            const status = normalizeSubagentApplyStatus(paramsRaw);
            if (status) get().setSubagentApplyStatus(status);
            break;
          }
          case 'race.updated':
            // 编排器事件到达：刷新赛马投影。RacePage 也保留低频轮询兜底。
            void get().refreshRaces();
            break;
          case 'session.listChanged':
            scheduleListRefresh();
            break;
          case 'session.updated': {
            const summary = p as unknown as SessionSummary;
            // 归档墓碑：本端刚划走的会话，归档前生成的旧推送在途落地时整条丢弃——
            // 无条件前插会把卡片复活，且复活不会从 archivedSessions 摘除，造成
            // 首页/归档页双列表同现。
            if (isSessionBuried(summary.id)) break;
            set({
              sessions: upsertSession(get().sessions, summary),
            });
            scheduleDigestRefresh(); // 卡片摘要随状态翻转跟进（防抖合并）
            // dispatching/stream 残留自愈：会话回到 idle/error/closed 而本地仍标
            // 执行中（false 事件在断线窗口丢失时），就地清除防「永远执行中」。
            // stream 不删除只标 ended：最终正文由紧随的 refetch 落盘段接替，
            // 前缀对齐让 live 气泡无缝让位（删除会造出「正文消失再出现」空窗）。
            if (
              summary.status === 'idle' ||
              summary.status === 'error' ||
              summary.status === 'closed'
            ) {
              const d = { ...get().dispatching };
              const s = { ...get().streamBySession };
              const hadD = d[summary.id] !== undefined;
              const cur = s[summary.id];
              if (hadD) delete d[summary.id];
              if (cur && !cur.ended) s[summary.id] = { ...cur, ended: true };
              if (hadD || (cur && !cur.ended)) set({ dispatching: d, streamBySession: s });
            }
            break;
          }
          case 'session.dispatchAborted': {
            const sid = String(p.sessionId);
            set({ dispatchAborted: { ...get().dispatchAborted, [sid]: normalizeDispatchAborted(p) } });
            break;
          }
          case 'session.dispatching': {
            const dispatching = { ...get().dispatching, [String(p.sessionId)]: !!p.active };
            set({ dispatching });
            scheduleDigestRefresh();
            break;
          }
          case 'session.turnEnded': {
            // 三段式 refetch 的触发源：invalidate 让 SessionPage 自行按计划重拉。
            // 流式回显不删除只标 ended：live 气泡继续原位显示，随 refetch 落盘段
            // 前缀对齐逐段让位、被完全覆盖时自然消失（此前立即删除会造出
            // 「正文消失回工具页 → 完整结尾再出现」的空窗）。
            const sid = String(p.sessionId);
            const cur = get().streamBySession[sid];
            const streamBySession = { ...get().streamBySession };
            if (cur) streamBySession[sid] = { ...cur, ended: true };
            const dispatching = { ...get().dispatching };
            delete dispatching[sid];
            set({ streamBySession, dispatching });
            get().invalidateMessages(sid);
            scheduleDigestRefresh(); // 回合收口：成果摘要/todo 终态跟进
            break;
          }
          case 'session.invalidate': {
            // 执行过程可见性：桌面在 tool/plan/thinking 活动时节流推送，
            // 触发三段式 refetch 拉最新消息（工具行、计划卡、思考卡）。
            const sid = String(p.sessionId);
            if (p.reason === 'undo') get().clearStream(sid);
            // undo 回退：清掉该会话的子代理叠加层（回退后卡内容已变，旧增量不得留存）。
            if (p.reason === 'undo') set({ taskProgressByKey: pruneTaskProgressForSession(get().taskProgressByKey, sid) });
            get().invalidateMessages(sid);
            break;
          }
          case 'session.stream': {
            const sid = String(p.sessionId);
            const cur = get().streamBySession[sid];
            // 页面隐藏时跳过累积（省电）；回到前台由 refetch 收口，不追增量。
            if (document.hidden) break;
            const sameTurn = cur && cur.turnId === Number(p.turnId);
            set({
              streamBySession: {
                ...get().streamBySession,
                [sid]: { turnId: Number(p.turnId), text: (sameTurn ? cur.text : '') + String(p.append ?? '') },
              },
            });
            break;
          }
          case 'session.runtime': {
            const sid = String(p.sessionId);
            const view = p.runtime as SessionRuntimeView;
            // `partial`（会话销毁时的 retry 清除帧）只是**半帧**：整帧替换会把该会话
            // 缓存的 models / usage 抹空，直到下次懒唤醒才有完整投影。半帧一律合并，
            // 完整投影仍整帧替换（保持既有的「缺键即清空」语义）。
            const merged =
              p.partial === true
                ? { ...(get().runtimeBySession[sid] ?? ({} as SessionRuntimeView)), ...view }
                : view;
            set({ runtimeBySession: { ...get().runtimeBySession, [sid]: merged } });
            clearCtxOverflowDismissIfResolved(set, get, sid, view.usage);
            break;
          }
          case 'usage.update': {
            const sid = String(p.sessionId);
            const used = Number(p.used ?? 0);
            const size = Number(p.size ?? 0);
            const cur = get().runtimeBySession[sid];
            if (cur) {
              set({
                runtimeBySession: {
                  ...get().runtimeBySession,
                  [sid]: {
                    ...cur,
                    usage: { used, size },
                  },
                },
              });
              clearCtxOverflowDismissIfResolved(set, get, sid, { used, size });
            }
            break;
          }
          case 'approval.new': {
            const card = p as unknown as PendingApproval;
            set({ approvals: [...get().approvals.filter((a) => !(a.sessionId === card.sessionId && a.requestId === card.requestId)), card] });
            break;
          }
          case 'approval.resolved': {
            const sid = String(p.sessionId);
            const rid = String(p.requestId);
            const approvals = get().approvals.filter((a) => !(a.sessionId === sid && a.requestId === rid));
            set({ approvals });
            // 审片卡已解决：对应系统通知也不再有效，并按最新权威状态整体对账。
            void dismissPushNotifications([approvalPushTag(rid)]);
            void reconcilePushNotifications([
              ...get().notifications.filter((n) => !n.read).flatMap((n) => pushTagsForNotification(n)),
              ...approvals.map((a) => approvalPushTag(a.requestId)),
            ]);
            break;
          }
          case 'notification.updated': {
            const next = Array.isArray(p.items) ? (p.items as RemoteNotificationItem[]) : [];
            set({ notifications: next });
            // 任意端已读/清空后，系统通知栏按「未读 + 待审批」的最新权威状态对账。
            void reconcilePushNotifications([
              ...next.filter((n) => !n.read).flatMap((n) => pushTagsForNotification(n)),
              ...get().approvals.map((a) => approvalPushTag(a.requestId)),
            ]);
            break;
          }
          case 'cron.updated':
            set({ crons: Array.isArray(p.items) ? (p.items as RemoteCronTask[]) : get().crons });
            break;
          case 'cron.runsUpdated':
            // 运行台账全量推送（与 cron.updated 同通道同源）：直接整体替换。
            set({ cronRuns: Array.isArray(p.runs) ? (p.runs as CronRun[]) : get().cronRuns });
            break;
          case 'session.queued': {
            // 桌面队列快照推送（权威源）：派发/删除/编辑/拖拽/steer 全部实时到达。
            const qsid = typeof p.sessionId === 'string' ? p.sessionId : '';
            const qitems = Array.isArray(p.items) ? (p.items as RemoteQueuedItem[]) : [];
            if (qsid) get().applyQueuedSnapshot(qsid, qitems);
            break;
          }
          case 'session.queueConsumed': {
            // 桌面派发消费通知（精确信号，先于快照到达）：仅 dispatchNextQueued
            // 消费时推送，手动删除/编辑不推——SessionPage 据此把消失的队列行
            // 桥接成消息流 pending 气泡，消除「先 Working… 后气泡」空窗。
            const csid = typeof p.sessionId === 'string' ? p.sessionId : '';
            const citem = p.item as RemoteQueueConsumedItem | undefined;
            if (csid && citem && typeof citem.id === 'string' && typeof citem.text === 'string') {
              get().noteQueueConsumed(csid, citem);
            }
            break;
          }
          case 'session.toolActivity': {
            // browser/computer 工具 acting 投影（LivePill 数据源）：按源落位，
            // acting=false 边沿即复位（桌面 pushState 边沿推送，天然收口）。
            set({ toolActivity: applyToolActivityEvent(get().toolActivity, p) });
            break;
          }
          case 'session.taskProgress': {
            // 子代理 / 工作流卡的 300ms 增量叠加层：手机端过程流实时跟随，
            // 不必等 2.5s 整窗 refetch（否则步数跳变、抽屉滞后）。
            set({ taskProgressByKey: applyTaskProgressEvent(get().taskProgressByKey, p) });
            break;
          }
          default:
            break;
        }
      },

      clearStream: (sessionId) => {
        const current = get().streamBySession;
        if (!current[sessionId]) return;
        const streamBySession = { ...current };
        delete streamBySession[sessionId];
        set({ streamBySession });
      },

      invalidateMessages: (sessionId) => {
        const cur = get().messagesInvalidated[sessionId] ?? 0;
        set({ messagesInvalidated: { ...get().messagesInvalidated, [sessionId]: cur + 1 } });
      },

      enqueueTo: (sessionId, item) => {
        const list = get().queues[sessionId] ?? [];
        // session.enqueue 响应与 session.queued 推送可能乱序：同 id（clientId）
        // 已由快照先落盘时改为合并更新，避免短暂的双行同 key。
        const existingIndex = list.findIndex((q) => q.id === item.id);
        if (existingIndex >= 0) {
          const merged = [...list];
          const old = merged[existingIndex]!;
          merged[existingIndex] = { ...old, ...item, imageDatas: item.imageDatas ?? old.imageDatas };
          set({ queues: { ...get().queues, [sessionId]: merged } });
          return true;
        }
        // 上限拒绝必须让调用方感知（返回 false）——否则调用方继续清输入框/
        // 发 RPC，用户文本从输入框消失却不在任何队列里（静默丢失）。
        if (list.length >= 10) {
          get().showToast('队列已满（最多 10 条）');
          return false;
        }
        set({ queues: { ...get().queues, [sessionId]: [...list, item] } });
        return true;
      },

      removeQueued: (sessionId, id) => {
        set({ queues: { ...get().queues, [sessionId]: (get().queues[sessionId] ?? []).filter((q) => q.id !== id) } });
      },

      moveQueued: (sessionId, from, to) => {
        const list = [...(get().queues[sessionId] ?? [])];
        if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) return;
        const [it] = list.splice(from, 1);
        list.splice(to, 0, it);
        set({ queues: { ...get().queues, [sessionId]: list } });
      },

      setQueuedSteering: (sessionId, id, steering, steerAcked) => {
        set({
          queues: {
            ...get().queues,
            [sessionId]: (get().queues[sessionId] ?? []).map((q) =>
              q.id === id
                ? { ...q, steering, ...(steerAcked === undefined ? {} : { steerAcked }) }
                : q,
            ),
          },
        });
      },

      applyQueuedSnapshot: (sessionId, items) => {
        const prev = get().queues[sessionId] ?? [];
        // 本机未委托条目保留原位（桌面不知道它们）；synced 段整体替换为桌面
        // 投影（派发/删除/编辑/拖拽/steer 全部实时跟随桌面），同 id 沿用旧
        // createdAt（历史对账的 60s 匹配窗口依赖它）与 imageDatas（手机自己
        // 上传的图片 base64 不出主机，桌面只回传 imageCount，编辑回填时需要）。
        const projectedIds = new Set(items.map((it) => it.id));
        // 例外：本机兜底项关联的原 clientId 已出现在桌面快照里，说明委托实际
        // 成功，应撤掉本机项，避免同一消息出现 synced/本机两个重复行。
        const locals = prev.filter(
          (q) => !q.synced && !projectedIds.has(q.id) && !(q.fallbackForClientId && projectedIds.has(q.fallbackForClientId)),
        );
        const projected: QueuedMessage[] = items.map((it) => {
          // 优先同 id 旧项；其次可能是「session.enqueue 超时兜底」关联到该
          // clientId 的本机项，继承它的 createdAt/imageDatas，撤单不丢图。
          const old = prev.find((q) => q.id === it.id) ?? prev.find((q) => q.fallbackForClientId === it.id);
          return {
            id: it.id,
            text: it.text,
            createdAt: old?.createdAt ?? Date.now(),
            imageCount: it.imageCount ?? old?.imageDatas?.length,
            imageDatas: old?.imageDatas,
            // 文档张数：桌面投影带 documentCount（remote-upload 非图片附件），
            // 旧桌面无此字段时沿用本机暂存；documentDatas 本体不出主机。
            documentCount: it.documentCount ?? old?.documentDatas?.length ?? old?.documentCount,
            documentDatas: old?.documentDatas,
            // 文件魔法贴：桌面快照优先，旧桌面（无此字段）回退本机暂存，编辑回填不丢胶囊。
            // 两侧都先清洗 remote-upload 文档：上传文档不是工作区文件引用。
            fileAttachments: workspaceFileRefs(it.fileAttachments) ?? workspaceFileRefs(old?.fileAttachments),
            steering: it.steering,
            steerAcked: it.steerAcked === false ? false : undefined,
            goal: it.goal || undefined,
            synced: true,
          };
        });
        set({ queues: { ...get().queues, [sessionId]: [...locals, ...projected] } });
      },

      noteQueueConsumed: (sessionId, item) => {
        const list = get().consumedQueued[sessionId] ?? [];
        if (list.some((x) => x.id === item.id)) return;
        // 上限保护：未查看会话的通知不无限堆积（溢出弃最旧）。
        const next = [...list, item].slice(-10);
        set({ consumedQueued: { ...get().consumedQueued, [sessionId]: next } });
      },

      dismissConsumedQueued: (sessionId, ids) => {
        const list = get().consumedQueued[sessionId];
        if (!list?.length) return;
        const drop = new Set(ids);
        const next = list.filter((x) => !drop.has(x.id));
        const consumedQueued = { ...get().consumedQueued };
        if (next.length > 0) consumedQueued[sessionId] = next;
        else delete consumedQueued[sessionId];
        set({ consumedQueued });
      },

      setDraft: (sessionId, text) => {
        // 重写既有键必须挪到对象末尾：persist partialize 按插入顺序 slice(-10) 裁剪，
        // 否则「更晚首次写入」的旧键会把刚编辑的草稿挤出持久化集合，重载即丢草稿。
        const drafts = { ...get().drafts };
        delete drafts[sessionId];
        drafts[sessionId] = text;
        set({ drafts });
      },

      setDraftImages: (sessionId, images) => {
        const cur = get().draftImages[sessionId] ?? [];
        const next = typeof images === 'function' ? images(cur) : images;
        set({ draftImages: { ...get().draftImages, [sessionId]: next } });
      },

      setDraftDocs: (sessionId, docs) => {
        const cur = get().draftDocs[sessionId] ?? [];
        const next = typeof docs === 'function' ? docs(cur) : docs;
        set({ draftDocs: { ...get().draftDocs, [sessionId]: next } });
      },

      setDraftFiles: (sessionId, files) => {
        const cur = get().draftFiles[sessionId] ?? [];
        const next = typeof files === 'function' ? files(cur) : files;
        // 与 drafts 同口径：更新即挪到末尾，保证持久化裁剪按最近写入保留
        const draftFiles = { ...get().draftFiles };
        delete draftFiles[sessionId];
        draftFiles[sessionId] = next;
        set({ draftFiles });
      },

      markLocallyRead: (sessionId, updatedAt) => {
        if (!updatedAt || get().locallyRead[sessionId] === updatedAt) return;
        const next = { ...get().locallyRead, [sessionId]: updatedAt };
        // localStorage 配额保护：只留最近 ~300 个会话的已读账。
        const keys = Object.keys(next);
        if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete next[k];
        set({ locallyRead: next });
      },
    }),
    {
      name: PERSIST_KEY,
      storage: createJSONStorage(() => dualStorage),
      // 持久化语义（10 键投影、超长草稿整条跳过、imageDatas 剥离）在 remotePersist。
      // 参数显式标成 RemoteStore：直接传 partializePersistedState 会让 zustand 的
      // persist 泛型从「(state: PersistedState)」反推 T，把整个 store 收窄成
      // PersistedState（set/get 只剩 10 个键）。
      partialize: (s: RemoteStore) => partializePersistedState(s),
      onRehydrateStorage: () => () => {
        // 水合完成（微任务级）：置位标记并接线（ensureClientWiring 幂等，见模块尾部）。
        useRemoteStore.setState({ hydrated: true });
        mark(BOOT_MARKS.hydrated);
        ensureClientWiring();
      },
    },
  ),
);

/** 递增序号生成器（key 用）。 */
export function nextSeq(): number {
  return seq++;
}

// ---------------------------------------------------------------- 摘要刷新防抖

let digestRefreshTimer: ReturnType<typeof setTimeout> | undefined;

/** 事件驱动的摘要刷新（session.updated/dispatching/turnEnded 高频到达）：
 *  1.2s 防抖合并为一次 session.digests RPC —— 首页卡片「当前执行行」最多
 *  滞后 ~1.2s，与桌面总控台 activity 节流口径同量级。 */
function scheduleDigestRefresh(): void {
  if (digestRefreshTimer) return;
  digestRefreshTimer = setTimeout(() => {
    digestRefreshTimer = undefined;
    void useRemoteStore.getState().refreshDigests();
  }, 1200);
}

/** session.listChanged 触发的整轮刷新防抖（600ms 合并）。
 *  桌面侧已按「列表结构签名」收敛了推送频率（见 RemoteService.scheduleListChanged），
 *  这里再兜一层：多端同时归档/删除会连发，而整轮 refreshAll 会把首页各页的 effect
 *  一起拽起来（大页重取 + 列表整表替换 = 手机侧自己的 JS 饱和）。 */
let listRefreshTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleListRefresh(): void {
  if (listRefreshTimer) return;
  listRefreshTimer = setTimeout(() => {
    listRefreshTimer = undefined;
    void useRemoteStore.getState().refreshAll('list-changed');
  }, 600);
}

/** 自动触发源的整轮刷新「最小间隔」节流（供 store 的 onRefresh 与页面 effect 共用）。
 *
 *  为什么需要收口：`client.onRefresh` 在**每次认证成功**都会触发（连接每抖动一次就来一发），
 *  SessionPage 的 `connState → ready` effect 再来一次 —— 一次 flap 最多打 2 轮 refreshAll
 *  （约 12 个请求）。2026-10-07 真机实测连接反复以 1006 异常断开，这条足以把速率推回
 *  3/s 回填线以上，重新点燃「越限流越重试」的自激。
 *
 *  为什么窗口内**丢弃**而不是补一次尾部：这两个调用方触发的是**同一个事件**（本连接刚
 *  ready），尾部再打一轮是对同一份服务端状态的重复对账，白占配额；而本函数无返回值、
 *  无人 await，丢弃不会造成「调用方等不到结果」。窗口只有 1.5s，代价上限是「这 1.5s 内
 *  的对账由上一轮承担」。
 *  只覆盖**自动**触发源：用户手动下拉刷新是显式动作，必须立即真打一轮并拿到如实成败
 *  （`HomePage.handleManualRefresh` 读 `refreshAll()` 的返回值决定提示），不经此处、不被丢弃。 */
const AUTO_REFRESH_MIN_INTERVAL_MS = 1500;
let autoRefreshLastAt = 0;

/** refreshAll 触发源计数（只累计、不落盘 —— 上报本身也会变成负载）。 */
const refreshReasonCounts: Record<string, number> = {};

/** 汇出触发源分布并清零（由页面就绪后的上报时机调用）。
 *
 *  为什么需要（2026-10-08）：真机只测得到「有突发」（单窗 76 次被限流 ≈ 5.3/s），
 *  **测不到是谁触发的** —— 手机上 refreshAll 有十几个调用点，逐点猜无法收口。
 *  走 mlog 的 warn 通道（`mobile-YYYY-MM-DD.jsonl`），每次页面就绪最多一行。 */
export function emitRefreshReasons(): void {
  const keys = Object.keys(refreshReasonCounts);
  if (keys.length === 0) return;
  const snapshot = { ...refreshReasonCounts };
  for (const k of keys) delete refreshReasonCounts[k];
  const total = Object.values(snapshot).reduce((a, b) => a + b, 0);
  mlog.warn('perf.refreshAll', 'refreshAll 触发源分布', { total, byReason: snapshot });
}

/** 仅供单测：清掉触发源计数。 */
export function __resetRefreshReasonsForTest(): void {
  for (const k of Object.keys(refreshReasonCounts)) delete refreshReasonCounts[k];
}

/** 上次 refreshAll **成功落地**的时刻（数据新鲜度判据，见 refreshAllOnNavigate）。 */
let lastRefreshAllOkAt = 0;

/** 导航期挂载刷新：只在数据不可用或已陈旧时才真打。
 *
 *  为什么需要（2026-10-09 真机归因，数据说话）：`home-mount` / `session-mount` 是
 *  refreshAll 的**第一大来源** —— 某次 73 次里占 64 次（88%）。真机实测一条 17 分钟
 *  连接上有 **67 次 refreshAll，其中 37 次间隔 <3 秒**（p50 仅 2.6 秒），扇出
 *  `settings.getPublic/cron.list/notification.list/approval.list` 全部同步激增，
 *  并在 18:08 打出一个 **71 次被限流的窗口**。
 *  根因不是"用户乱点"：`App.tsx` 的路由容器带 `key={route.page}`，**任何**路由跳转
 *  （用户点进会话，或 `session.create` / `session.forkToEngine` / `session.setArchived`
 *  这类程序化跳转）都会让整棵子树卸载重挂载，于是 mount effect 每次导航都无条件打
 *  一轮 7 个请求 —— 而「在页面间导航」**并不改变服务端状态**，数据是几秒前刚拉的。
 *
 *  真正需要补数据的三条通道都已存在且不受影响：
 *   · 冷启动 / F5：`sessionsLoaded` 不在 persist 白名单里，重载后必为 false → 这里放行；
 *   · 断线重连：`client.onRefresh` → `scheduleAutoRefreshAll('auth-ok')`；
 *   · 回前台：`useForeground` → `refreshAll('foreground')`。
 *  实时更新另有 `session.updated` / `session.listChanged` 推送覆盖，故导航期的全量刷新
 *  只是**冗余兜底**，跳过它不损失正确性。 */
const NAVIGATE_REFRESH_MAX_AGE_MS = 60_000;

export function refreshAllOnNavigate(reason: string): void {
  const st = useRemoteStore.getState();
  // 认证窗口必须零业务 RPC：桌面把未认证业务帧按 4001 累计 5 次后关连接
  // （remoteService.ts:739-748）—— HomePage 挂载期的整轮刷新会把正在认证的连接打掉
  // （方案 §6 第 7 条 / I17）。重连中同理：此时请求只会在黑洞里耗满超时。
  if (st.connState === 'connecting' || st.connState === 'authenticating' || st.connState === 'reconnecting') {
    return;
  }
  if (!st.sessionsLoaded || Date.now() - lastRefreshAllOkAt > NAVIGATE_REFRESH_MAX_AGE_MS) {
    void st.refreshAll(reason);
  }
}

/** 仅供单测：清掉数据新鲜度判据的模块级状态。 */
export function __resetNavigateRefreshForTest(): void {
  lastRefreshAllOkAt = 0;
}

/** 自动触发源入口。`reason` 是**归因口径**的一部分，不要漏传（漏了会记为 unknown）。 */
export function scheduleAutoRefreshAll(reason: string): void {
  if (Date.now() - autoRefreshLastAt < AUTO_REFRESH_MIN_INTERVAL_MS) return; // 窗口内 → 由上一轮覆盖
  autoRefreshLastAt = Date.now();
  void useRemoteStore.getState().refreshAll(reason);
}

/** 仅供单测：清掉节流的模块级状态（上次执行时刻）。 */
export function __resetAutoRefreshForTest(): void {
  autoRefreshLastAt = 0;
}

// ---------------------------------------------------------------- RelayFailover（store 唯一决策者）

/** 内部相位（只用于诊断/测试；UI 只读 connRecovery 三态）。 */
type RelayFailoverPhase =
  | 'idle'
  | 'head-start'
  | 'probing'
  | 'connecting'
  | 'grace'
  | 'recovering'
  | 'stopped';

type RelayTimerKey = 'headStart' | 'attempt' | 'recovery' | 'grace' | 'round';

/** 连接状态分组（用数组而非 `||` 链：体量棘轮按短路节点计分支，勿改成逐项比较）。 */
const CONNECTING_STATES: readonly ClientState[] = ['connecting', 'authenticating'];
const LOST_STATES: readonly ClientState[] = ['reconnecting', 'disconnected'];
const CLIENT_BUSY_STATES: readonly ClientState[] = ['connecting', 'authenticating', 'ready'];

/** 探测终态 → 恢复卡原因（方案 §5.5）；reachable/cancelled 不产生失败原因。 */
const PROBE_FAILURE_REASON: Record<RelayProbeStatus, ConnRecoveryReason> = {
  reachable: null,
  cancelled: null,
  'host-offline': 'host-offline',
  capacity: 'capacity',
  timeout: 'timeout',
  protocol: 'unreachable',
  unreachable: 'unreachable',
  invalid: 'unreachable',
};

function recoveryReasonOf(status: RelayProbeStatus): ConnRecoveryReason {
  return PROBE_FAILURE_REASON[status];
}

/** 日志只记 host：完整 URL / query / token / hostId 一律不落盘（I18 / 契约 224）。 */
function hostOfRelayUrl(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return '';
  }
}

/**
 * 中继故障切换监督器（方案 §5.3 伪码落地）。
 *
 * 纯内存、无 React、无 socket：所有副作用经 `RelayFailoverDeps` 注入，故状态机可在
 * 单测里用 fake deps 精确驱动（不 mock 全局、不需要真 WebSocket）。
 *
 * 计时器纪律：每个回调都捕获世代号（attemptGen / probeGen），迟到回调直接 return；
 * ready / stop / retry / manualSwitch 必须清对应 timer；探测走 AbortController。
 */
export class RelayFailover {
  private phase: RelayFailoverPhase = 'idle';
  private armed = false;
  private started = false;
  /** 本次会话曾经 ready：用于区分冷启动（直接尝试）与掉线（先给 3.5s grace）。 */
  private wasReady = false;
  private activeAttemptUrl = '';
  private attemptGen = 0;
  private probeGen = 0;
  /** 本轮已探测过的候选（normalize 键）：多轮之间轮转补探，不永久截断第 3/4 条。 */
  private tried = new Set<string>();
  private probeResults: RelayProbeResult[] = [];
  private lastFailure: ConnRecoveryReason = null;
  private failureCount = 0;
  private downSince: number | null = null;
  private readyAt: number | null = null;
  private hiddenAt: number | null = null;
  private hiddenDurationMs = 0;
  private visibleAt: number | null = null;
  private visible = true;
  private startedAt = 0;
  /** 探测批次在跑（不等于 phase==='probing'：胜者/取消后批次即结束）。 */
  private probing = false;
  /** 当前腿是否已被确认失败：false 时探测胜者只挂起，绝不打断可能成功的在途连接。 */
  private legFailed = false;
  /** 已探测到可达、但当前腿尚未确认失败 → 挂起，等失败时兑现（2026-10-26 用户裁决）。 */
  private pendingWinner: { url: string; ms: number } | null = null;
  private timers: Partial<Record<RelayTimerKey, ReturnType<typeof setTimeout>>> = {};
  private probes = new Set<AbortController>();
  private unsubs: Array<() => void> = [];

  constructor(private deps: RelayFailoverDeps) {
    const s = deps.snapshot();
    // 冷启动时连接可能已在接线前就绪：必须记住 wasReady，否则后续掉线不会进 grace。
    this.activeAttemptUrl = s.clientRelayUrl || s.relayUrl;
    if (s.deviceToken && s.connState === 'ready') {
      this.armed = true;
      this.wasReady = true;
      this.readyAt = deps.now();
    }
    this.unsubs.push(deps.onState((state) => this.onState(state)));
    this.unsubs.push(deps.subscribeVisibility((visible) => this.onVisibility(visible)));
  }

  // ---------------------------------------------------------------- 公开事件

  start(reason: 'cold' | 'resume'): void {
    if (!this.hasCredentials()) return;
    this.armed = true;
    if (this.deps.snapshot().connState === 'ready') {
      // 已就绪：只记状态，后续掉线才进 grace；绝不因冷启动再开一条连接。
      this.wasReady = true;
      this.readyAt = this.deps.now();
      return;
    }
    // 隐藏页不发起新尝试（E16/I13）：visible 后由 onForeground → start('resume') 起跑。
    if (!this.visible) return;
    if (this.started) return; // A-13：多次接线/多次 init 只起一轮
    this.started = true;
    this.startedAt = this.deps.now();
    // 新一轮尝试先给当前腿机会：探测胜者只挂起，等它真的连不上再换。
    this.legFailed = false;
    this.pendingWinner = null;
    if (reason === 'cold') this.downSince = this.deps.now();
    this.downSince ??= this.deps.now();
    this.publish({ connRecovery: 'waiting', connRecoveryReason: null, connDownSince: this.downSince });
    this.armRecovery();
    const active = this.pickActive();
    if (!active) {
      this.failNoCandidate();
      return;
    }
    this.activeAttemptUrl = active;
    this.armHeadStart(RELAY_HEAD_START_MS);
    if (!this.deps.applyAttempt(active, null)) this.onAttemptFailed('unreachable');
    this.deps.log('start', { reason });
  }

  onState(state: ClientState): void {
    if (!this.hasCredentials()) return;
    if (state === 'ready') {
      // 配对成功后可复活（stop 之后 token 落库 + ready）：不能因 armed=false 丢掉 wasReady。
      this.armed = true;
      this.onReady();
      return;
    }
    if (!this.armed) return;
    if (CONNECTING_STATES.includes(state)) {
      this.onConnecting();
      return;
    }
    if (LOST_STATES.includes(state)) this.onLost();
  }

  onForeground(): void {
    if (!this.visible) return; // 隐藏页不启动新 attempt（I13）
    // 已停/已就绪/无凭据：回前台不动作（ready 由既有 probeAlive 收口）。
    if (this.halted() || !this.hasCredentials()) return;
    const now = this.deps.now();
    this.absorbHiddenOutage(); // 隐藏 >8s 且回前台探活判死 → 立即出卡（E9）
    this.armRecovery();
    if (!this.started) {
      this.start('resume');
      return;
    }
    if (now - this.startedAt > RELAY_ATTEMPT_DEADLINE_MS) {
      // 隐藏期间计时器被节流/停摆：回前台按墙钟重开一轮，不信任旧 startedAt。
      this.cancelProbes();
      this.clearAllTimers();
      this.started = false;
      this.start('resume');
    }
  }

  onManualSwitch(url: string): void {
    if (!this.hasCredentials()) return;
    if (!normalizeRelayUrl(url)) return;
    this.armed = true;
    this.downSince = this.deps.now();
    this.failureCount = 0;
    this.lastFailure = null;
    this.probeResults = [];
    this.tried.clear();
    this.cancelProbes();
    this.clearAllTimers();
    this.started = true;
    this.startedAt = this.deps.now();
    this.activeAttemptUrl = url;
    // 手动腿同样先给机会：胜者只挂起，等它真的连不上再换（不抢跑用户意图）。
    this.legFailed = false;
    this.pendingWinner = null;
    this.phase = 'head-start';
    this.publish({
      connRecovery: 'waiting',
      connRecoveryReason: null,
      connDownSince: this.downSince,
      connFailureAttempts: 0,
    });
    this.armRecovery();
    this.armHeadStart(RELAY_MANUAL_HEAD_START_MS);
    const st = this.deps.snapshot().connState;
    // 手动腿已快速失败（reconnecting/disconnected）→ 不必再等 1.5s，立刻探其它候选。
    if (LOST_STATES.includes(st)) {
      this.clearTimer('headStart');
      this.startProbes();
    }
    this.deps.log('manual-switch', {});
  }

  retryNow(): void {
    if (!this.hasCredentials()) return;
    this.armed = true;
    this.downSince = this.deps.now();
    this.failureCount = 0;
    this.lastFailure = null;
    this.tried.clear();
    this.probeResults = [];
    this.cancelProbes();
    this.clearAllTimers();
    this.started = true;
    this.startedAt = this.deps.now();
    // 重试同样先给当前腿机会：胜者挂起，等重试真的连不上再换。
    this.legFailed = false;
    this.pendingWinner = null;
    this.phase = 'head-start';
    this.publish({
      connRecovery: 'waiting',
      connRecoveryReason: null,
      connDownSince: this.downSince,
      connFailureAttempts: 0,
    });
    this.armRecovery();
    this.activeAttemptUrl = this.pickActive();
    if (!this.activeAttemptUrl) {
      this.failNoCandidate();
      return;
    }
    if (!this.deps.applyAttempt(this.activeAttemptUrl, 'connect-timeout', true)) {
      this.onAttemptFailed('unreachable');
      return;
    }
    this.armAttempt();
    this.startProbes(); // 用户点重试 → 立即探测，不再等 head start（C-4/D-7）
    this.deps.log('retry', {});
  }

  stop(): void {
    const wasActive = this.armed;
    this.armed = false;
    this.started = false;
    this.wasReady = false;
    this.phase = 'stopped';
    this.cancelProbes();
    this.clearAllTimers();
    this.downSince = null;
    this.readyAt = null;
    this.lastFailure = null;
    this.failureCount = 0;
    this.hiddenAt = null;
    this.hiddenDurationMs = 0;
    this.visibleAt = null;
    this.activeAttemptUrl = '';
    this.legFailed = false;
    this.pendingWinner = null;
    this.tried.clear();
    this.probeResults = [];
    this.publish({
      connRecovery: 'idle',
      connRecoveryReason: null,
      connDownSince: null,
      connReadyAt: null,
      connFailureAttempts: 0,
    });
    if (wasActive) this.deps.log('stop', {});
  }

  dispose(): void {
    this.stop();
    for (const off of this.unsubs) off();
    this.unsubs = [];
  }

  /** 仅测试/诊断。 */
  getPhase(): string {
    return this.phase;
  }

  /** 是否已有一轮在跑（接线判重）：bootstrap 不得把 client 目标从自动尝试拽回偏好。 */
  isRunning(): boolean {
    return this.started;
  }

  // ---------------------------------------------------------------- 状态迁移

  private onReady(): void {
    const url = this.activeAttemptUrl;
    this.clearAllTimers();
    this.cancelProbes();
    this.started = false;
    this.wasReady = true;
    this.readyAt = this.deps.now();
    this.downSince = null;
    this.failureCount = 0;
    this.lastFailure = null;
    this.hiddenAt = null;
    this.hiddenDurationMs = 0;
    this.tried.clear();
    this.probeResults = [];
    this.legFailed = false;
    this.pendingWinner = null;
    this.phase = 'idle';
    // 自动尝试绝不提前落库：只有 ready 后才把胜者提交为持久化偏好（I1/I3）。
    if (url) this.deps.commitRelay(url);
    this.publish({
      connRecovery: 'idle',
      connRecoveryReason: null,
      connDownSince: null,
      connReadyAt: this.readyAt,
      connFailureAttempts: 0,
    });
  }

  private onConnecting(): void {
    if (this.phase === 'grace') return; // grace 内只等；client 自身重试不改变宽限语义
    if (!this.started) {
      // 外部 forceReconnect / 手动刷新 / 回前台建连：接管观察，不重复 connect（A-16）。
      this.started = true;
      this.startedAt = this.deps.now();
      // 外部新建连同样先给当前腿机会；旧探测胜者不得抢跑。
      this.legFailed = false;
      this.pendingWinner = null;
      this.absorbHiddenOutage();
      const snap = this.deps.snapshot();
      // 优先当前 client 目标（可能是未落库的自动尝试），其次持久化偏好/候选。
      const active =
        [snap.clientRelayUrl, snap.relayUrl, this.pickActive()].find((u) => normalizeRelayUrl(u)) ?? '';
      if (!active) {
        this.failNoCandidate();
        return;
      }
      this.activeAttemptUrl = active;
      this.phase = 'head-start';
      this.armRecovery();
      this.publish({ connRecovery: 'waiting', connDownSince: this.downSince });
      this.armHeadStart(RELAY_HEAD_START_MS);
      return;
    }
    // client 自身同址重试：只重排 attempt deadline，不重启探测。
    this.armAttempt();
  }

  private onLost(): void {
    // 单次 WebSocket 瞬断不等于当前线路持续不可用：Wi-Fi 仍在时也可能出现 1006。
    // 只有 3.5s 自愈宽限或 12s 恢复预算耗尽才置 legFailed，避免挂起胜者抢跑。
    if (this.phase === 'grace') return; // grace 内只等（A-5）
    if (!this.started) {
      if (!this.wasReady) return;
      this.started = true;
      this.startedAt = this.deps.now();
      this.absorbHiddenOutage();
      this.activeAttemptUrl ||= this.pickActive();
      this.phase = 'grace';
      this.armRecovery(); // 离开 ready 即重新武装 8s 卡；hidden 已超 8s 则立即触发
      this.armGrace(RELAY_RECONNECT_GRACE_MS);
      return;
    }
    this.clearTimer('headStart');
    // 保留 attempt deadline 作为当前腿的恢复预算；已有胜者时只等预算或 ready，不重复探测。
    if (this.pendingWinner) return;
    // 让 client 自身 1s/2s 同址重试跑；探测并行找其它候选。
    this.startProbes();
  }

  /** 锁屏 >8s 后回前台，真正的断链可能发生在隐藏期：
   *  只有「回前台 8s 内发生的 state 变化」才消费 hiddenDuration（覆盖 6s probeAlive）；
   *  超过这个窗口的正常断链不得被旧隐藏时长误判成「已经断了 8s」。 */
  private absorbHiddenOutage(): void {
    if (this.downSince != null) return;
    const now = this.deps.now();
    const withinForegroundProbe =
      this.visibleAt != null && now - this.visibleAt <= RELAY_PROBE_ALIVE_MS + 2_000;
    if (withinForegroundProbe && this.hiddenDurationMs >= RELAY_RECOVERY_DEADLINE_MS) {
      this.downSince = now - this.hiddenDurationMs;
    }
    this.hiddenDurationMs = 0;
  }

  // ---------------------------------------------------------------- 计时器

  private armHeadStart(ms: number): void {
    this.clearTimer('headStart');
    this.phase = 'head-start';
    this.timers.headStart = setTimeout(() => {
      this.timers.headStart = undefined;
      if (this.halted()) return;
      this.startProbes();
    }, ms);
  }

  private startProbes(): void {
    if (this.halted() || !this.visible || this.probing) return;
    const snap = this.deps.snapshot();
    this.activeAttemptUrl ||= snap.clientRelayUrl || snap.relayUrl;
    const active = this.activeAttemptUrl;
    const all = orderRelayCandidates(active, snap.relayCandidates);
    const activeKey = normalizeRelayUrl(active);
    const others = all.filter((url) => normalizeRelayUrl(url) !== activeKey);
    // 按轮补位：先探本轮还没试过的；都试过再从头轮转。绝不永久截断第 3/4 条候选。
    const keyed = others.map((url) => ({ url, key: normalizeRelayUrl(url) ?? url }));
    const fresh = keyed.filter(({ key }) => !this.tried.has(key));
    const plan = (fresh.length > 0 ? fresh : keyed).slice(0, RELAY_MAX_PROBES);
    if (plan.length === 0) {
      this.armAttempt(); // 单候选：只等真连接 deadline
      return;
    }
    this.probing = true;
    this.phase = 'probing';
    this.probeResults = [];
    const gen = ++this.probeGen;
    const settleIfDone = (): void => {
      if (this.probes.size > 0) return;
      this.probing = false;
      if (this.probeResults.every((r) => r.status !== 'reachable')) {
        this.deps.log('probe-exhausted', {
          reason: this.lastFailure,
          elapsedMs: Math.max(0, this.deps.now() - this.startedAt),
        });
        this.armAttempt();
      }
    };
    for (const { url, key } of plan) {
      this.tried.add(key);
      const ac = new AbortController();
      this.probes.add(ac);
      this.deps.probe(url, snap.hostId, ac.signal).then(
        (result) => {
          if (gen !== this.probeGen) return; // 迟到结果一律丢弃
          this.probes.delete(ac);
          if (result.status === 'cancelled') {
            settleIfDone();
            return;
          }
          this.probeResults.push(result);
          if (result.status === 'reachable') {
            const from = this.activeAttemptUrl;
            this.cancelProbes();
            // 当前腿还没确认失败：胜者先挂起，绝不打断可能成功的在途连接
            // （用户 2026-10-26 裁决：只有一方连接不上时才自动切换）。
            if (!this.legFailed) {
              this.pendingWinner = { url: result.url, ms: result.ms };
              this.deps.log('probe-hold', {
                fromHost: hostOfRelayUrl(from),
                toHost: hostOfRelayUrl(result.url),
                ms: result.ms,
              });
              return;
            }
            this.switchTo(result.url, from, result.ms);
            return;
          }
          this.lastFailure = recoveryReasonOf(result.status) ?? this.lastFailure;
          this.publish({ connRecoveryReason: this.lastFailure });
          settleIfDone();
        },
        () => {
          if (gen !== this.probeGen) return;
          this.probes.delete(ac);
          settleIfDone();
        },
      );
    }
    this.armAttempt();
  }

  private cancelProbes(): void {
    this.probeGen += 1; // 迟到结果一律丢弃
    this.probing = false;
    for (const ac of this.probes) ac.abort();
    this.probes.clear();
  }

  /** 兑现一次自动换腿：只有当前腿确认失败后才会走到这里（手动换腿走 switchRelay）。 */
  private switchTo(url: string, from: string, ms: number): void {
    this.pendingWinner = null;
    // 新当前腿独立判定：旧腿的失败状态不得让它的一次瞬断立即触发再次换腿。
    this.legFailed = false;
    this.clearTimer('attempt');
    this.activeAttemptUrl = url;
    this.phase = 'connecting';
    if (!this.deps.applyAttempt(url, 'relay-rotate')) {
      this.activeAttemptUrl = from;
      this.onAttemptFailed('unreachable');
      return;
    }
    this.armAttempt();
    // 自动换腿是用户可感知的连接变更：给 5s 浮动提示（手动切换由 switchRelay 自己 toast）。
    this.deps.announceAutoSwitch();
    this.deps.log('probe-win', {
      fromHost: hostOfRelayUrl(from),
      toHost: hostOfRelayUrl(url),
      ms,
    });
  }

  private switchToPending(): void {
    const winner = this.pendingWinner;
    if (!winner) return;
    this.switchTo(winner.url, this.activeAttemptUrl, winner.ms);
  }

  private armAttempt(): void {
    this.clearTimer('attempt');
    const gen = ++this.attemptGen;
    this.timers.attempt = setTimeout(() => {
      if (gen !== this.attemptGen || this.halted()) return;
      // 12s 网络预算耗尽 = 当前腿连不上（黑洞兜底），探测胜者从此可以兑现。
      this.legFailed = true;
      this.lastFailure = 'timeout';
      this.publish({ connRecoveryReason: 'timeout' });
      this.deps.log('attempt-timeout', {
        reason: 'timeout',
        elapsedMs: Math.max(0, this.deps.now() - this.startedAt),
      });
      if (this.pendingWinner) {
        this.switchToPending();
        return;
      }
      this.scheduleRound();
    }, RELAY_ATTEMPT_DEADLINE_MS);
  }

  private armGrace(ms: number): void {
    this.clearTimer('grace');
    this.timers.grace = setTimeout(() => {
      this.timers.grace = undefined;
      if (this.halted()) return;
      const active = (this.activeAttemptUrl ||= this.pickActive());
      if (!active) {
        this.failNoCandidate();
        return;
      }
      this.started = true;
      this.startedAt = this.deps.now();
      this.phase = 'connecting';
      // 已 ready 过的腿掉线后，3.5s 内没有恢复才算确认失败；在此之前绝不换腿。
      this.legFailed = true;
      if (this.pendingWinner) {
        this.switchToPending();
        return;
      }
      // 刷新当前腿：同址也必须真重开（client 可能停在 connecting/authenticating 忙态）。
      this.deps.applyAttempt(active, 'relay-rotate', true);
      this.armAttempt();
      this.startProbes();
    }, ms);
  }

  private scheduleRound(): void {
    this.clearTimer('round');
    const delay = RELAY_ROUND_BACKOFF_MS[Math.min(this.failureCount, RELAY_ROUND_BACKOFF_MS.length - 1)];
    this.failureCount += 1;
    this.phase = 'recovering';
    this.timers.round = setTimeout(() => {
      this.timers.round = undefined;
      if (this.halted()) return;
      const active = (this.activeAttemptUrl ||= this.pickActive());
      if (!active) {
        this.failNoCandidate();
        return;
      }
      this.started = true;
      this.startedAt = this.deps.now();
      // 退避轮重开：同址忙态（尤其 auth 悬挂）必须强制重建，否则每轮只是重排计时器。
      if (!this.deps.applyAttempt(active, 'connect-timeout', true)) {
        this.onAttemptFailed('unreachable');
        return;
      }
      this.armAttempt();
      this.startProbes();
    }, delay);
  }

  private armRecovery(): void {
    this.downSince ??= this.deps.now();
    this.clearTimer('recovery');
    const remain = Math.max(0, RELAY_RECOVERY_DEADLINE_MS - (this.deps.now() - this.downSince));
    this.timers.recovery = setTimeout(() => {
      this.timers.recovery = undefined;
      if (this.halted()) return;
      // 8s 只负责出卡，**不取消**在途 attempt/probe（B-7）；成功即由 onReady 清掉。
      this.publish({
        connRecovery: 'failed',
        connRecoveryReason: this.lastFailure,
        connDownSince: this.downSince,
        connFailureAttempts: this.failureCount,
      });
      this.deps.log('recovery-card', {
        reason: this.lastFailure,
        elapsedMs: Math.max(0, this.deps.now() - this.downSince!),
      });
    }, remain);
  }

  private onAttemptFailed(reason: ConnRecoveryReason): void {
    this.legFailed = true;
    this.lastFailure = reason ?? 'unreachable';
    this.publish({ connRecoveryReason: this.lastFailure });
    if (this.pendingWinner) {
      this.switchToPending();
      return;
    }
    this.scheduleRound();
  }

  private failNoCandidate(): void {
    // E3：候选为空/全非法 → 不连接，直接给恢复卡（「重新配对」是出口）。
    this.cancelProbes();
    this.clearAllTimers();
    this.started = false;
    this.legFailed = false;
    this.pendingWinner = null;
    this.phase = 'recovering';
    this.downSince ??= this.deps.now();
    this.lastFailure = 'unreachable';
    this.publish({
      connRecovery: 'failed',
      connRecoveryReason: 'unreachable',
      connDownSince: this.downSince,
      connFailureAttempts: this.failureCount,
    });
    this.deps.log('invalid-candidates', { reason: 'unreachable' });
  }

  private onVisibility(visible: boolean): void {
    const now = this.deps.now();
    this.visible = visible;
    if (!visible) {
      // 隐藏页取消探测、清掉会「自行起跑」的计时器；recovery 计时保留（E16）。
      this.hiddenAt = now;
      this.visibleAt = null;
      this.cancelProbes();
      // 隐藏期网络可能已变：挂起的胜者作废，回前台重新探测。
      this.pendingWinner = null;
      this.clearTimer('headStart');
      this.clearTimer('attempt');
      this.clearTimer('grace');
      this.clearTimer('round');
      this.started &&= this.deps.snapshot().connState === 'ready';
      return;
    }
    this.hiddenDurationMs = this.hiddenAt != null ? Math.max(0, now - this.hiddenAt) : 0;
    this.hiddenAt = null;
    this.visibleAt = now;
    this.onForeground();
  }

  // ---------------------------------------------------------------- 小工具

  /** 已停表 / 已就绪：所有计时器回调的统一早退闸（stop 后 armed=false）。 */
  private halted(): boolean {
    return !this.armed || this.deps.snapshot().connState === 'ready';
  }

  private hasCredentials(): boolean {
    const s = this.deps.snapshot();
    return [s.hostId, s.deviceToken].every(Boolean);
  }

  private pickActive(): string {
    const s = this.deps.snapshot();
    // 当前 client 目标（可能是未落库的自动尝试）优先，其次持久化偏好，最后候选首位。
    return [s.clientRelayUrl, s.relayUrl, ...orderRelayCandidates('', s.relayCandidates)].find((u) =>
      normalizeRelayUrl(u),
    ) ?? '';
  }

  private publish(patch: RelayFailoverPatch): void {
    this.deps.publish(patch);
  }

  private clearTimer(name: RelayTimerKey): void {
    const timer = this.timers[name];
    if (timer !== undefined) clearTimeout(timer);
    this.timers[name] = undefined;
  }

  private clearAllTimers(): void {
    for (const key of ['headStart', 'attempt', 'recovery', 'grace', 'round'] as const) {
      this.clearTimer(key);
    }
  }
}

export function createRelayFailover(deps: RelayFailoverDeps): RelayFailover {
  return new RelayFailover(deps);
}

// ---------------------------------------------------------------- 端点所有权（自动尝试 vs 手动）

/** 自动尝试只改 client 目标，绝不写 store.relayUrl（I1/I3）；返回 false = 地址不可尝试。
 *
 *  `force` 的判据不是「client 忙不忙」，而是「这次尝试还有没有预算 / 是不是用户主动重试」：
 *  · `force=false`（首连 `start('cold')`、探测胜者换腿）：同址且 client 已在
 *    connecting/authenticating/ready 时早退，避免重复 connect 把健康在途连接打掉；
 *  · `force=true`（retryNow / 3.5s grace 到点 / 12s attempt 到点 / 退避轮重开）：
 *    同址也走 configure + forceReconnect —— 方案 F5 的「auth 悬挂由 12s attempt deadline
 *    + forceReconnect 收口」与 E12「点重试 → 重新尝试」都依赖它；早退会让「重试」只剩
 *    UI 动作（卡片藏 8s 再复现），网络层零动作。
 *  `ready` 是唯一例外：健康连接绝不由自动路径打掉（手动换腿走 switchRelay）。 */
function applyRelayAttempt(url: string, cause: ReconnectCause, force = false): boolean {
  const s = useRemoteStore.getState();
  if (![s.hostId, s.deviceToken].every(Boolean)) return false;
  const normalized = normalizeRelayUrl(url);
  if (!normalized) return false;
  const sameClient = normalized === normalizeRelayUrl(client.relayUrl);
  if (sameClient && CLIENT_BUSY_STATES.includes(client.state)) {
    // ready：健康连接绝不由自动路径打掉（手动换腿走 switchRelay，同址 no-op 同口径）。
    // connecting/authenticating：只有 force 才重建 —— 否则首连/探测期会重复 connect，
    // 把正在认证的连接打掉。
    if (client.state === 'ready' || !force) return true;
  }
  client.configure(url, s.hostId, s.deviceToken, s.deviceId);
  client.forceReconnect(cause); // 摘 handler 后 close，不闪 disconnected（契约 33）
  return true;
}

/** ready 后才提交：把胜者写回持久化偏好，并把它并入候选首位（原始串语义不变）。 */
function commitRelaySuccess(url: string): void {
  const s = useRemoteStore.getState();
  const merged = [...new Set([url, ...s.relayCandidates].filter(Boolean))];
  const unchanged = [
    s.relayUrl === url,
    merged.length === s.relayCandidates.length,
    merged.every((u, i) => u === s.relayCandidates[i]),
  ].every(Boolean);
  if (unchanged) return;
  useRemoteStore.setState({ relayUrl: url, relayCandidates: merged });
}

let failover: RelayFailover | null = null;

/** 隐藏页不探测的唯一信号源（不新增第二套三通道监听，见契约 18/§6 第 25 条）。 */
function subscribeRelayVisibility(cb: (visible: boolean) => void): () => void {
  const onVisibilityChange = (): void => cb(document.visibilityState === 'visible');
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => document.removeEventListener('visibilitychange', onVisibilityChange);
}

// ---------------------------------------------------------------- 客户端接线（模块级，一次性）

let wiringDone = false;

/** 幂等接线：事件监听 + 前台恢复通道 + 按持久化凭据引导连接。
 *  无论 persist 水合回调与 React effect 谁先执行、调用多少次都等价 ——
 *  消除 F5 时「监听器还没挂上就错过 auth 成功的刷新事件」导致的卡同步。 */
/** 回传上次异常启动的面包屑 + SW 侧导航取证（闪退发生在 auth 之前，只能下次启动补发）。
 *
 *  去重契约：**仅在收到 `{ok:true}` 后**才 ack / 清库；失败（含旧桌面 -32601）
 *  不重试、不外抛、不弹 toast —— 留到下次启动再试，天然限流。 */
async function flushBootVerdicts(): Promise<void> {
  try {
    const pending = takeBootVerdicts();
    const navTrail = await readNavTrail();
    if (pending.length === 0 && navTrail.length === 0) return;
    const res = await client.call<{ ok?: boolean; accepted?: string[] }>(
      'device.logs',
      { entries: [], boots: pending.map((p) => p.payload), navTrail },
      8_000,
    );
    if (res && res.ok) {
      // 只 ack 桌面**实际接收**的那批（审核 M5）。旧桌面不返回 accepted 时
      // 保守清空整批（避免无限重发），新桌面则精确 ack —— 坏帧/超限被丢弃的
      // 那几条会留到下次启动重试，不会被「已送达」误清。
      const accepted = Array.isArray(res.accepted) ? res.accepted : pending.map((p) => p.bootId);
      ackBootVerdicts(accepted);
      if (navTrail.length > 0) void clearNavTrail();
    }
  } catch {
    /* 旧桌面 / 离线：保持未上报，下次启动再试 */
  }
}

/**
 * 连接状态 → store 补丁（纯函数，便于测试锚定）。
 *
 * 链路不在位时清掉硬件告警投影：该指示器表达的是主机「当前」状态，断连期间
 * 推送到不了（remoteService.push 只走 authed conn），冻结的旧读数会把
 * 「电脑高负载」无限期挂在手机端（主机退出/崩溃后尤其误导）。
 * 重连时 auth 补推会立即带回最新快照，恢复判定不依赖这条清理。
 */
export function connStatePatch(state: ClientState): { connState: ClientState; deviceMetrics?: null } {
  return state === 'ready' ? { connState: state } : { connState: state, deviceMetrics: null };
}

function ensureClientWiring(): void {
  if (!wiringDone) {
    wiringDone = true;
    client.onState((st) => useRemoteStore.setState(connStatePatch(st)));
    // 日志上报出口：连接 ready 即挂上（早于任何业务 RPC）。不用 hydrated 门控 ——
    // 水合是异步的，首屏日志会在门控打开前积压甚至丢上下文。
    // 挂上时顺带把上次异常启动的面包屑送出去（闪退发生在 auth 之前，只能下次启动回传）。
    client.onState((st) => {
      if (st !== 'ready') return;
      setSink((entries) => {
        void client.call('device.logs', { entries }).catch(() => undefined);
      });
      // 顺便把上一次运行的 refreshAll 触发源分布汇出去（每次就绪最多一行）。
      emitRefreshReasons();
      void flushBootVerdicts();
    });
    client.onLatency((ms) => useRemoteStore.setState({ latencyMs: ms }));
    client.onRelays((relays) => {
      const s = useRemoteStore.getState();
      // 服务端候选为准（含主地址）+ 当前活跃地址兜底（防切换中态被清掉）。
      useRemoteStore.setState({ relayCandidates: [...new Set([...relays, s.relayUrl].filter((u) => !!u))] });
    });
    // 每次认证成功都会来一发（连接抖动即触发）→ 走合并节流，见 scheduleAutoRefreshAll。
    client.onRefresh(() => scheduleAutoRefreshAll('auth-ok'));
    client.onReplaced(() => useRemoteStore.setState({ replacedNotice: true }));
    client.onRevoked(() => {
      // 先 stop 再清 token/跳 #pair：撤销是权威结论，supervisor 不得换腿/探测（E15/I11）。
      failover?.stop();
      useRemoteStore.setState({ deviceToken: '', deviceId: '' });
      location.hash = '#pair';
    });
    client.onEvent((method, params) => useRemoteStore.getState().handleEvent(method, params));
    // store 层唯一决策者：状态机只经 deps 触达 client/store，便于 fake deps 单测（§5.3）。
    failover = createRelayFailover({
      snapshot: () => {
        const st = useRemoteStore.getState();
        return {
          relayUrl: st.relayUrl,
          clientRelayUrl: client.relayUrl, // 必须：自动尝试可能未落库
          relayCandidates: st.relayCandidates,
          hostId: st.hostId,
          deviceToken: st.deviceToken,
          deviceId: st.deviceId,
          connState: st.connState,
        };
      },
      applyAttempt: applyRelayAttempt,
      probe: (url, hostId, signal) => probeRelayReachability(url, hostId, { signal }),
      onState: (cb) => client.onState(cb),
      subscribeVisibility: subscribeRelayVisibility,
      publish: (patch) => useRemoteStore.setState(patch),
      commitRelay: commitRelaySuccess,
      // 自动换腿是用户可感知的连接变更：5s 浮动提示（手动切换由 switchRelay 自己 toast）。
      announceAutoSwitch: () => {
        useRemoteStore.getState().showToast(t('relayAutoSwitching'), { duration: 5_000 });
      },
      now: () => Date.now(),
      // 只记 host/枚举/耗时：mlog 没有按 key 打码，完整 URL/query/token/hostId 绝不入参。
      log: (event, data) => mlog.warn('relay.failover', event, data),
    });
    const onForeground = (): void => {
      client.ensureForegroundConnection();
      // 锁屏/切后台期间 supervisor 的计时器可能停摆：回前台按墙钟重算并接管（E8/E9）。
      failover?.onForeground();
      // 锁屏/切后台期间定时器停摆、事件推送可能已错过：回前台立即补一次
      // 赛马投影，避免 RacePage 停在「不存在或尚未同步」空态。
      void useRemoteStore.getState().refreshRaces();
    };
    // 三通道回前台对账的唯一实现（与 rpc/client 契约同源，见 hooks/useForeground）。
    subscribeForeground(onForeground);
  }
  const s = useRemoteStore.getState();
  if (![s.relayUrl, s.hostId, s.deviceToken].every(Boolean)) return;
  if (client.state === 'ready') {
    // 冷启动时连接可能已在接线前就绪：只记 wasReady（让后续掉线进 grace），不重连。
    useRemoteStore.setState({ connReadyAt: Date.now(), connRecovery: 'idle', connDownSince: null });
    failover?.onState('ready');
    return;
  }
  // 持久化偏好非法（E22）→ 退到候选首个合法项；全非法则出卡（E3）。
  const preferred = [s.relayUrl, ...orderRelayCandidates('', s.relayCandidates)].find((u) =>
    normalizeRelayUrl(u),
  );
  if (!preferred) {
    // E3/E22：候选为空或全非法 → 不把坏地址喂给 new WebSocket，直接给恢复卡。
    useRemoteStore.setState({
      connRecovery: 'failed',
      connRecoveryReason: 'unreachable',
      connDownSince: Date.now(),
      connFailureAttempts: 0,
    });
    return;
  }
  // 只有 supervisor 没在跑时才写 client 目标：自动换腿期间 client.relayUrl 是「正在
  // 尝试的腿」，这里若按 store 偏好重配会把在途 attempt 拽回 last-good（A-13/§2.8）。
  if (!failover?.isRunning()) {
    client.configure(preferred, s.hostId, s.deviceToken, s.deviceId);
  }
  // 内部 applyAttempt + forceReconnect；不重复 client.connect()（A-13/§5.2）。
  if (failover) failover.start('cold');
  else client.connect();
}

// persist 水合完成：置位标记并立即按凭据引导连接（微任务时序下先于 React effect）。
useRemoteStore.persist?.onFinishHydration?.(() => {
  useRemoteStore.setState({ hydrated: true });
  ensureClientWiring();
});
// 同步兜底：若水合在 create 时已完成（localStorage 同步路径），上面回调可能
// 已错过——拉一次状态对齐。onFinishHydration 在 v5 对已完成的首次水合也会触发，
// 这里只防极端时序。
queueMicrotask(() => {
  if (!useRemoteStore.getState().hydrated) return;
  ensureClientWiring();
});

// ------------------------------------------------- 分页 helper（薄包装 re-export）
//
// 只读分页实现已下沉到 `../services/remoteRpc`（契约 202：不留第二份定义）。
// 这里保持**原签名与导出名逐字不变**，页面与既有测试零改动；client 单例仍是
// 本模块唯一实例，由包装层显式注入 —— remoteRpc 内不 import 单例。

export {
  COLD_START_PAGE_LIMIT,
  OLDER_PAGE_MAX_WITH_ANCHOR,
  PAGE_BYTES_TARGET,
  PAGE_LIMIT_ABS_MIN,
  PAGE_LIMIT_MAX,
  adaptivePageLimit,
  estimateItemsBytes,
  learnPageBytes,
  nextPageLimit,
};

// 包装函数用 `*WithClient` 局部名 + 导出别名：公开名仍是 fetchOlderPage 等，
// 但 check-reuse --dupes 不会把「同名的薄包装」误报成第二份实现（契约 202）。
export {
  fetchOlderPageWithClient as fetchOlderPage,
  fetchOlderRangeWithClient as fetchOlderRange,
  loadTailWithClient as loadTail,
  loadTailWindowWithClient as loadTailWindow,
  loadRuntimeWithClient as loadRuntime,
};

function fetchOlderPageWithClient(
  sessionId: string,
  start: number,
  count: number,
  anchorId: string | undefined,
  expectTotal: number,
) {
  return rpcFetchOlderPage(client, sessionId, start, count, anchorId, expectTotal);
}

async function fetchOlderRangeWithClient(
  sessionId: string,
  missingStart: number,
  expectedTotal: number,
  pageCap: number,
  shouldAbort?: () => boolean,
  anchorId?: string,
): Promise<{ items: RemoteMessage[]; requests: number } | null> {
  return rpcFetchOlderRange(client, sessionId, missingStart, expectedTotal, pageCap, shouldAbort, anchorId);
}

async function loadTailWithClient(
  sessionId: string,
): Promise<{ total: number; items: RemoteMessage[] }> {
  return rpcLoadTail(client, sessionId);
}

async function loadTailWindowWithClient(
  sessionId: string,
  limit: number,
  opts: { adaptive?: boolean } = {},
): Promise<{ total: number; items: RemoteMessage[] }> {
  return rpcLoadTailWindow(client, sessionId, limit, opts);
}

async function loadRuntimeWithClient(sessionId: string): Promise<SessionRuntimeView> {
  return rpcLoadRuntime(client, sessionId);
}
