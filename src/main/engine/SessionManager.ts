/**
 * SessionManager — owns every live engine session: creates adapters,
 * routes their events to the renderer, persists session metadata, and
 * guarantees no orphan child processes on shutdown.
 */

import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { WebContents } from 'electron';

import type {
  AppSettings,
  ChatSelection,
  CronRailDecision,
  CronRailState,
  EngineEvent,
  EngineEventEnvelope,
  EngineId,
  KimiCatalogModel,
  EngineSwitchFit,
  EngineSwitchOptions,
  EngineSwitchPlan,
  GoalControlAction,
  GoalInfo,
  PermissionMode,
  PromptDeliveryResult,
  QueuedMessage,
  ResolvedSubagentDef,
  SessionMeta,
  SessionUsageCost,
  ShadowRefusal,
  SlashCommandInfo,
  SubagentApplyStatus,
  TurnUsageCost,
  TurnUsageCostRequest,
  UnifiedMessage,
  UsageInfo,
  UsageModelSegment,
  UsageStatsQuery,
  UsageStatsResult,
  WebDebugCard,
  WorkflowAgentTranscript,
  SwarmBoardView,
  SwarmSnapshot,
  TowerSnapshot,
  TowerBranchList,
  TowerInboxView,
} from '@shared/types';
import type { AntigravityAccountSlotId } from '@shared/antigravity';
import { computeFamilyTimestamps, type SessionFamilyNode } from '@shared/sessionFamily';
import { sessionPolicyFor, type SessionPolicy } from '@shared/sessionPolicy';
import { sidechatIsolation } from '@shared/sidechat';
import { type RaceGroup } from '@shared/race';
import type {
  CancelSessionResult,
  SearchHit,
  SessionChangeDiff,
  SessionChangeEntry,
  SessionRevertResult,
  SessionSearchRequest,
  SessionWorkspaceUpdateRequest,
  SessionWorkspaceUpdateResult,
  ShadowMaintResult,
  UndoPreview,
  WorktreeDeletePrecheck,
  WorktreeManageList,
  WorktreeManageRemoveCheckoutResult,
  WorktreeMergeApplyResult,
  WorktreeMergeFinalizeRequest,
  WorktreeMergeFinalizeResult,
  WorktreeMergePrecheck,
  WorktreeMigrateRequest,
  WorktreeMigrateResult,
  WorktreePendingSummary,
  WorktreeQuickCommitResult,
  WorkspaceCreateRequest,
  WorkspaceCreateResult,
} from '@shared/ipc';
import { IPC, type OutboxMutationResult, type SessionCreateRequest, type SessionRaceResultPatchRequest } from '@shared/ipc';
import {
  asSteerBoundaryNotifying,
  asTowerable,
  type FacetedEngineAdapter,
  type SteerCancelResult,
} from './EngineAdapter';
import type { KapServerHost } from './kimi/KapServerHost';
import { ChangeTracker } from './changeTracker';
import { type MarkReadOptions } from './session/markReadPatch';
import { OutboxStore, type OutboxEnqueueInput, type OutboxMoveDirection } from '../outbox';
import { CommandCausalityTracker, type CommandSettlement } from './session/commandCausality';
import { SessionQueueCoordinator } from './session/sessionQueueCoordinator';
import { TurnClock } from './session/turnClock';
import { InFlightTurnTracker } from './session/inFlightTurnTracker';
import { SteerEchoTracker } from './session/steerEchoTracker';
import { hasOpenToolCards as messagesHaveOpenToolCards, TurnOrdering } from './session/turnOrdering';
import { sessionCatalogReadyFromFile, ShadowGitGuard } from './session/shadowGitGuard';
import { runUsageSeedOnStart } from './session/usageSeedStart';
import { BackgroundTaskRegistry, type BackgroundTaskEngineEvent } from './backgroundTaskRegistry';
import { classifyHostEvent } from './session/hostEventFilter';
import type { BackgroundTaskSnapshot } from '@shared/backgroundTask';
import { TurnOutputDurationTracker } from './outputDuration';
import { compatAudit } from './compatAudit';
import { TurnInvariantMonitor } from './turnInvariantMonitor';
import { readTowerSnapshot } from '../tower/towerSnapshot';
import { readTowerInbox } from '../tower/towerInbox';
import { readTowerBranches } from '../tower/towerBranches';
import { MessageStore, type MessageStartupFacts } from './messageStore';
import type { EngineCliUpdateBlocker } from './engineCliUpdate';
import { log } from '../log/logger';
import { writeJsonAtomic } from '../util/atomicFile';
import { UsageLedger, type LedgerEngineId, type UsageRow } from '../usage/usageLedger';
import { type AuthoritativeRow } from '../usage/phantomCheckpointRows';
import { type DerivedUsageSnapshot } from '../usage/derivedCostRollup';
import type { DirectUsageRecorder } from '../usage/directUsage';
import { RuntimeWireRecorder, isRuntimeWireRecorderEnabled } from './runtimeWire/recorder';
import { routeWireFrameBySession } from './runtimeWire/sessionRoute';
import { FlightRecorder, shouldEnableFlightRecorder, type IncidentBundleResult } from './runtimeWire/flightRecorder';
import { addProtocolIssueListener } from './ir/protocolIssue';
import { createAntigravitySessionRecovery } from './antigravity/antigravitySessionRecovery';
import { createAntigravityRecoveryPoolPort, disposeAntigravityAccountPool } from '../providers/antigravity/accountPool';
import {
  adaptLegacyToolProvider,
  collectBuiltinMcp,
  notifyBuiltinMcpTurnEnded,
  releaseBuiltinMcpSession,
  type BuiltinMcpProvider,
} from './builtinMcp';
import { PermissionRouter, type PermissionHandler } from './permissionRouter';
import { engineEffortsFor as resolveEngineEffortsFor } from './engineEffortProviders';
import type { BrowserToolProvider, ComputerToolProvider } from './toolProviders';
import type { OpencodeServerHost } from './opencode/OpencodeServerHost';
import type { OpencodeEventHub } from './opencode/OpencodeEventHub';
import type { DshServerHost } from './dsh/DshServerHost';
import type { DshCatalogService } from './dsh/DshCatalog';
import { kimiHomeDir } from '../config/engineConfigs';
import type { SettingsStore } from '../config/settings';
import { dirKey, trustService, UntrustedWorkspaceError } from '../trust/trustService';
import { resolveMaxEngineContextWindow, resolveModelContextWindow } from './modelContextWindow';
import { notifyWithSession } from '../notify';
import {
  mapRootToWorktree,
  mapWorktreeToRoot,
  sharesWorktree,
  uniqueWorktreeEntries,
  WorktreeError,
  worktreeService,
} from '../worktree/WorktreeService';
import { documentFailureCache } from './documentFailureCache';
import { shadowEventBus } from './shadowGitObserver';
import { retainTowerSessionHint } from '../tower/towerMigration';
import { repairCumulativeClaudeUsage } from './claude/cumulativeUsageRepair';
import { readWorkflowAgentTranscript } from './claude/workflowTranscript';
import { reconcileOmpToolPlaceholderHistory } from './ompShared/toolPlaceholder';
import { fetchOmpCatalogCached } from './ompShared/resolveOmp';
import { type PromptOrigin } from './automatedPromptGuard';
import { RetryChain, type RetryCancelReason, type RetryRecord } from './lifecycle/retryChain';
import { formatGoalDuration } from '@shared/goal';
import { type GoalClock } from '@shared/goalDuration';
import { BG_NOTICE_MAX_NAMES, bgNoticeRender, bgNoticeSeparator, type BgDoneNotice } from '@shared/bgNotice';
import { type SeedStats } from './historySeed';
import { type NativeCodec, type NativeCodecStats } from './codec';
import { type CwdRehomeHost } from './sessionRehome';
import {
  type EngineHostRefs,
  ENGINE_REGISTRY,
  buildEngineAdapterFromRegistry,
  buildKimiSecondaryModelConfig,
  codexSubagentOverrideArgsFor,
  engineDescriptorOf,
  isLiveEngineId,
  resolvePluginProtocolProfile,
  resolveSubagentDefsForMeta,
} from './engineRegistry';
import type { TurnSettlementKernelProfile } from './ir/protocolProfile';
import type {
  EngineHandoverReceipt,
  LiveSession,
  SessionManagerOptions,
  SubagentTranscriptCacheEntry,
  TurnErrorEntry,
} from './session/sessionTypes';
import { projectMetasForBroadcast } from './session/sessionTypes';
import { SessionPersistenceCoordinator, reconcileLoadedMessages, towerSnapshotChanged } from './session/sessionPersistenceHelpers';
import { SessionUsageLedgerCoordinator, normalizeModelName, rowSegments } from './session/sessionUsageLedgerCoordinator';
import { SessionUsageRuntimeCoordinator } from './session/sessionUsageRuntimeCoordinator';
import type { SessionDomainEventPort } from './session/domainEventPort';
import { SessionEventRouter } from './session/sessionEventRouter';
import { SessionSwitchCoordinator } from './session/sessionSwitchCoordinator';
import { SessionPromptCoordinator } from './session/sessionPromptCoordinator';
import { SessionRuntimeLifecycle } from './session/sessionRuntimeLifecycle';
import { SessionSubagentCoordinator } from './session/sessionSubagentCoordinator';
import { SessionWorktreeCoordinator } from './session/sessionWorktreeCoordinator';
import { SessionLifecycleOpsCoordinator } from './session/sessionLifecycleOpsCoordinator';
import { SessionSwarmCoordinator } from './session/sessionSwarmCoordinator';

export type {
  AdapterFactoryContext,
  EngineHandoverReceipt,
  SessionManagerClock,
  SessionManagerOptions,
} from './session/sessionTypes';
export { WorkspaceMissingError, projectMetasForBroadcast } from './session/sessionTypes';
export type { BrowserToolProvider, ComputerToolProvider } from './toolProviders';
import type { SessionPort } from '../app/sessionPort';

export class SessionManager implements SessionPort {
  private readonly nowMs: () => number;
  private readonly nextId: () => string;
  private readonly persistenceCoordinator: SessionPersistenceCoordinator;
  private readonly usageLedgerCoordinator: SessionUsageLedgerCoordinator;
  private readonly usageRuntimeCoordinator: SessionUsageRuntimeCoordinator;
  private readonly eventRouter: SessionEventRouter;
  private readonly switchCoordinator: SessionSwitchCoordinator;
  private readonly promptCoordinator: SessionPromptCoordinator;
  private readonly runtimeLifecycle: SessionRuntimeLifecycle;
  private readonly subagentCoordinator: SessionSubagentCoordinator;
  private readonly worktreeCoordinator: SessionWorktreeCoordinator;
  private readonly lifecycleOpsCoordinator: SessionLifecycleOpsCoordinator;
  private readonly swarmCoordinator: SessionSwarmCoordinator;
  private get hostsForRegistry(): EngineHostRefs {
    return {
      kapHost: this.kapHost,
      opencodeHost: this.opencodeHost,
      opencodeHub: this.opencodeHub,
      dshHost: this.dshHost,
      dshCatalog: this.dshCatalog,
    };
  }
  private get adapterEpochDrops(): number { return this.eventRouter.getAdapterEpochDrops(); }
  private get usageRowCache() { return this.usageLedgerCoordinator.getUsageRowCache(); }
  private get persistUsageCacheTimer() { return this.usageLedgerCoordinator.getPersistUsageCacheTimer(); }
  private set persistUsageCacheTimer(v: NodeJS.Timeout | null) { this.usageLedgerCoordinator.setPersistUsageCacheTimer(v); }
  private get warmupUsageRowCacheTimer() { return this.usageLedgerCoordinator.getWarmupUsageRowCacheTimer(); }
  private set warmupUsageRowCacheTimer(v: NodeJS.Timeout | null) { this.usageLedgerCoordinator.setWarmupUsageRowCacheTimer(v); }
  private get persistUsageCacheChain() { return this.usageLedgerCoordinator.getPersistUsageCacheChain(); }

  private readonly sessions = new Map<string, LiveSession>();
  /** forkToEngine 同键在途 promise —— 双击/超时重试只汇合到同一次切换，
   *  不会为每个重复请求各自创建一个新引擎分支。 */
  private readonly forkEngineInflight = new Map<string, Promise<SessionMeta>>();
  /** 切引擎交接的瞬时回执（键 = fork 产物会话 id；见 EngineHandoverReceipt）。
   *  生命周期与 meta.contextSeed 一致：forkToEngineInner 写入 → 首条 prompt 投递
   *  成功随种子一起清 / 会话删除清 / disposeAll 清。 */
  private readonly handoverReceipts = new Map<string, EngineHandoverReceipt>();
  /** 运行期 wire 采集器（默认关：只有显式开启才创建；见 runtimeWire/recorder.ts）。
   *  键 = sessionId；导出走 `exportRuntimeWireCapture`（IPC 由设置/诊断入口调用）。 */
  private readonly runtimeWireRecorders = new Map<string, RuntimeWireRecorder>();
  /** 各会话活跃 goal 状态（goal.update 事件维护）— 见 onEngineEvent。
   *  存状态而非布尔：cancel 联动暂停只对未终结的活跃态生效（blocked/complete
   *  已终结，再 pause 会把终态改回 paused）；挂起闸门沿用「非 complete 即占用」。 */
  private readonly goalStatus = new Map<string, GoalInfo['status']>();
  /** 各会话 goal 的**计时台账**（`advanceGoalClock` 状态），与两端 GoalBar/Pill 同源。
   *  存在理由是完成公告要与显示**同口径**（活跃耗时，暂停/中断不计入）—— 公告只在
   *  complete 那一刻算一次，若那时才起表就拿不到「此前暂停了多久」，故全程维护。
   *  goal 清空/会话关闭时删除（见 clearGoalTracking）。 */
  private readonly goalClocks = new Map<string, GoalClock>();
  /** 本轮计时台账（跨端乱序/单调性语义见 session/turnClock.ts）。 */
  private readonly turnClock: TurnClock;
  private readonly goalDispatchInFlight = new Set<string>();
  /** Goal 完成公告暂存（回合在跑时挂起，turn.ended 后补插 —— 公告排在最终输出
   *  之后；与旧渲染层 pendingGoalDone 同语义，权威迁移后由主进程承载）。 */
  private readonly pendingGoalDoneMsg = new Map<string, UnifiedMessage>();
  /** 后台任务完成公告合并窗（同轮多条同时收尾合成一条，防会话流刷屏）。 */
  private readonly bgNoticeBuf = new Map<string, { names: string[]; count: number; timer: ReturnType<typeof setTimeout> }>();
  private target: WebContents | undefined;
  /** 逐会话文件编辑台账 + 回退能力（变更面板接受/拒绝）。 */
  private readonly changes = new ChangeTracker();
  /** 运行时回合不变量观测（生产侧；测试期监视器的同源规则，只留痕不拦截）。 */
  private readonly turnInvariants = new TurnInvariantMonitor();
  private readonly flightRecorder = new FlightRecorder({
    userDataDir: () => this.userDataDir,
    getRecorder: (sessionId) => this.runtimeWireRecorders.get(sessionId),
    getSessionInfo: (sessionId) => {
      const s = this.sessions.get(sessionId);
      return s ? { engine: s.meta.engine, cwd: s.meta.cwd } : undefined;
    },
  });
  private readonly offProtocolIssue: () => void;
  private readonly turnOrdering = new TurnOrdering({
    turnOpen: (sessionId) => this.turnOpen.has(sessionId),
    activeTurnId: (sessionId) => this.activeTurnIdForCancel(sessionId),
    adapterEpoch: (sessionId) => this.sessions.get(sessionId)?.adapterEpoch ?? 0,
    toolCallExists: (sessionId, toolCallId) =>
      this.getMessages(sessionId).some((m) => m.kind === 'tool_call' && m.toolCallId === toolCallId),
    hasOpenToolCards: (sessionId, turnId) => messagesHaveOpenToolCards(this.getMessages(sessionId), turnId),
    hasStreamingTail: (sessionId, turnId, incomingType, incomingMessageId) => {
      const last = this.getMessages(sessionId).at(-1);
      if (!last || last.turnId !== turnId || (last.kind !== 'text' && last.kind !== 'thinking') || last.streaming !== true) {
        return false;
      }
      if (
        incomingMessageId !== undefined &&
        last.messageId !== undefined &&
        last.messageId !== incomingMessageId &&
        ((incomingType === 'text.delta' && last.kind === 'text') ||
          (incomingType === 'thinking.delta' && last.kind === 'thinking'))
      ) {
        return false;
      }
      return true;
    },
    forward: (sessionId, event) => this.forward(sessionId, event),
    pendingConfirmableSteerIds: (sessionId) => this.steerEcho.pendingIds(sessionId),
    cancelConfirmableSteer: (sessionId, messageId) => {
      this.forward(sessionId, { type: 'steer.cancelled', messageId, reason: 'engine' });
      this.cancelPendingSteerEcho(sessionId, messageId);
    },
    onCancelQuiescenceTimeout: (sessionId, turnId, epoch) => this.retireCancelQuiescenceAdapter(sessionId, turnId, epoch),
    log: (level, message, data) => log[level]('session', message, data),
  });
  /** 进程退出在途（disposeAll）：此后的适配器事件一律入口丢弃 —— 退出时已无
   *  「当前代」可比，dispose 终态不得触发通知/重试/落账。 */
  private shuttingDown = false;
  /** close() 在途的会话（懒唤醒闸门）：close 的 dispose 窗口内若 prompt/warmUp
   *  触发 ensureRuntime，spawn 取到的是 close 已推进过的新世代号，`runtimeGen`
   *  判据认不出来 → 已复位会话会被重新拉起。关闭期间一律拒绝，close 结束
   *  （status=closed）后正常放行（关闭后唤醒本身是合法语义）。 */
  private readonly closingSessions = new Set<string>();
  /** 进行中的 close promise：并发 close 复用同一个 promise，闸门不会因先返回的
   *  调用方 finally 提前解锁（第一个 finally 只会在整次 close 完成时执行）。 */
  private readonly closingInFlight = new Map<string, Promise<void>>();
  private readonly recoveredChangeSessions = new Set<string>();
  /** 主进程侧「当前回合助手正文」缓冲（供赛马角色产物交接；renderer
   *  持久化有防抖延迟，主进程不能依赖磁盘文件的即时性）。 */
  private readonly turnText = new Map<string, string>();
  private readonly turnOpen = new Set<string>();
  /** 每会话 LLM 输出流耗时跟踪器（t/s 分母：只累计 text/thinking delta
   *  区间，不把首 token 等待 / 工具执行 / 审批等待算进去）。 */
  private readonly turnOutputDuration = new Map<string, TurnOutputDurationTracker>();
    /** 懒重置标记：新回合开始时不立刻清空上回合产物，等本回合真正
     *  产出新内容（正文/工具活动）才清 —— 防无产出的自发回合（auto-
     *  compact 等）把赛马刚拿到的 transcript 产物摧毁成空串。 */
  private readonly turnFresh = new Set<string>();
  /** 回合内「工具前正文」暂存：工具启动会清空 turnText（收敛为最后一段
   *  连续正文）；若回合止于工具、没有再产出收尾总结，turnText 为空 ≠
   *  本回合无产出 —— transcript 回落此段，避免慢热/截断收尾的回合被
   *  赛马误判「未产出内容」。 */
  private readonly turnFallback = new Map<string, string>();
  /** 本回合计划文档全文（plan.document 通道，**权威**）：codex 原生 Plan item
   *  在协议层就声明 item/plan/delta 拼接 ≠ 完成态、以 item/completed 为权威，
   *  claude ExitPlanMode / opencode plan_exit 同属「一次性提交全文」。
   *  故它与流式正文**不可拼接**（拼接会把计划尾部与正文残片粘成一份不存在的
   *  文档 —— 2026-09-25 实测：plan 后一个 '已完成。' 的 text.delta 被追加进
   *  计划末尾）。transcript 对它是**整体替换**语义：有它就以它为准（正文只是
   *  提交计划后的一句寒暄），无它才走原有的正文/暂存回落链。 */
  private readonly turnPlanDoc = new Map<string, string>();
  /** 会话实时运行摘要（最新输出/当前工具/深度思考片段，供桌面萌宠等实时看板消费）。 */
  private readonly liveSnippets = new Map<string, string>();
  /** 每会话在途的「回合末改动扫描」链（scanTurnEnd 串行化 + 等待句柄）：
   *  shell 写文件没有 fileChange 事件，归属靠回合末影子快照 diff（有耗时），
   *  changesDigest 先等它落地，否则审计会拿到「改动尚未归档」的空摘要。 */
  private readonly scanSettle = new Map<string, Promise<void>>();
  /** 当前适配器代的 turnId 偏移：会话全局回合号 = base + 适配器局部号。
   *  各适配器的回合计数器都从 1 重启（切引擎/重启/resume 换实例即撞号），
   *  而渲染层按 turnId 折叠「已完成回合」——撞号会把进行中回合的过程块
   *  折进历史回合的 Worked 行（执行中界面全空、Working 指示被误抑制）。
   *  故每次 adapter 重建都以「会话历史最大回合号」为底续号（startRuntime）。 */
  private readonly turnIdBase = new Map<string, number>();
  /** 本进程已发出的最大会话全局回合号（重映射时同步推进，供续号取底）。 */
  private readonly maxSessionTurnId = new Map<string, number>();
  /** 「未入账后台用量」冲账的**单调时间戳**水位（每会话）。
   *  冲账行刻意不带 turnId（见 `flushBackgroundUsage`），其台账 merge 键退化为
   *  `legacy:${ts}|…` —— 同毫秒两次冲账会互相覆盖，故保证 ts 严格递增。 */
  private readonly bgFlushTs = new Map<string, number>();
  /** 完成语义延迟登记：turn.ended 时 backgroundPending=true（引擎后台任务
   *  存活或待接续）的会话未「消停」——不盖 completedAt、不发完成通知，等
   *  drain 统一实现（路径 A = 无挂起回合收尾；路径 B = background.status
   *  alive/pending 双归零且无活跃回合）。随会话删除清理。 */
  private readonly deferredCompletion = new Set<string>();
  /** 路径 B 的静默窗复核定时器（sessionId → timer）。账本归零帧与引擎自起接续的
   *  `turn.started` 走同一批事件、顺序无保证，故归零只登记、由本定时器在引擎
   *  静默后再兑现完成语义（见 `scheduleDeferredRealize`）。 */
  private readonly deferredRealizeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 「引擎已停手」的静默窗：期内仍有引擎事件（`adapterLastUsedAt` 前进）就顺延。 */
  private static readonly DEFERRED_REALIZE_QUIET_MS = 1_500;
  private readonly steerEcho: SteerEchoTracker;
  /** 显式 `cancelSteer` 在途的 (sessionId\0messageId) → 是否已由 adapter 自发
   *  emit 并下发过 `steer.cancelled`。adapter 成功路径会在 Promise 兑现前同步
   *  emit 一帧，cancelSteer 又会按返回值 forward 一帧（契约要求 reason:'user'）；
   *  两者只能出一帧：事件先到就以事件为准，否则由显式路径补发。用「在途集合」
   *  而非时间窗去重：同一队列项撤回后可以再次 steer/再次撤回，时间窗会误吞后续帧。 */
  private readonly steerCancelInFlight = new Map<string, { forwarded: boolean; refs: number }>();

  /** 提问 mark 快照的等待上限：影子 git 在同 root 多会话争用时可能排队
   *  数秒到数分钟，而 mark 只是「回退到此提问」的还原点、不是消息投递的
   *  前置条件。超时丢弃本次 mark（undo 自动降级为仅移除消息），prompt 照常
   *  下发，避免发送/回退路径被 ShadowGit 拖死。 */
  private readonly MARK_PROMPT_TIMEOUT_MS = 8_000;

  /** 已被 undo 移除的提问 id（sessionId → Set<messageId>）。在途 markPrompt
   *  快照完成时据此丢弃迟到 mark，防止「发送被取消后立即回退该提问」竞态
   *  把指向已删消息的孤儿 mark 写进台账。随会话删除清理。 */
  private readonly retiredPromptMarks = new Map<string, Set<string>>();

  /** 正在执行「回退到某个提问」的会话：事务期间拒绝新的 prompt/steer，
   *  避免渲染层切走后再切回时并发投递与消息截断/文件还原互相踩踏。 */
  private readonly undoingSessions = new Set<string>();

  /** 远程控制 runtime 快照（sessionId → 引擎喂过的 models/thinking/modes 最新值）。
   *  主进程自留一份，RemoteService 在手机打开会话时据此水合 available 列表 ——
   *  否则引擎 init 早于远程启用的事件只存在于渲染层内存，手机端永远只见 current。 */
  private readonly runtimeSnaps = new Map<
    string,
    {
      models?: { current: string; available: string[] };
      thinking?: { current: string; available: string[]; model?: string };
      modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
      commands?: SlashCommandInfo[];
    }
  >();

  /** 远程读取 runtime 快照；会话不存在返回 undefined（随删除清理）。 */
  remoteRuntimeSnapshot(sessionId: string):
    | {
        models?: { current: string; available: string[] };
        thinking?: { current: string; available: string[]; model?: string };
        modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
        commands?: SlashCommandInfo[];
      }
    | undefined {
    if (!this.sessions.has(sessionId)) return undefined;
    return this.runtimeSnaps.get(sessionId);
  }

  /** 远程读取后台任务计数（bgAlive/bgPending）—— 与桌面 chatStore 的 bgPending
   *  同源（background.status 事件在此镜像，见 handleEngineEvent），手机端徽标/
   *  输入占位据此投影；会话不存在返回 undefined（随删除清理）。 */
  remoteBackgroundCounts(sessionId: string): { alive: number; pending: number } | undefined {
    const rec = this.sessions.get(sessionId);
    if (!rec) return undefined;
    return { alive: rec.bgAlive ?? 0, pending: rec.bgPending ?? 0 };
  }

  /** 跨引擎后台任务台账快照（`background.task.*` 的权威全量视图）。
   *  会话不存在返回 null（随删除清理）；会话存在但从未收到台账帧时懒建空台账
   *  并返回空快照 —— 冷启动/重连补拉与 `background.tasks` 事件同形，消费端
   *  无需区分「没收到事件」与「确实没有任务」。 */
  backgroundTasksSnapshot(sessionId: string): BackgroundTaskSnapshot | null {
    return this.bgTasksFor(sessionId)?.snapshot() ?? null;
  }

  /** 懒建会话级后台任务台账。emit 回调只走 `forward`（合批 + 远程旁路），
   *  **不**回灌 `onEngineEvent` —— 台账快照不是引擎事件，不应再进折叠/通知链。 */
  private bgTasksFor(sessionId: string): BackgroundTaskRegistry | undefined {
    const rec = this.sessions.get(sessionId);
    if (!rec) return undefined;
    if (!rec.bgTasks) {
      // 已关闭的会话不再建台账：close() 已 dispose，迟到的引擎帧不得把 rail
      // 复活。undo/重启路径会先把 status 改回 starting，antigravity 切号交接窗口也保留宿主账本。
      if (rec.meta.status === 'closed' && !this.agyRecovery.isHandovering(sessionId)) return undefined;
      rec.bgTasks = new BackgroundTaskRegistry(sessionId, (snapshot) => {
        this.forward(sessionId, { type: 'background.tasks', snapshot });
        this.usageRuntimeCoordinator.onBackgroundTasksSnapshot(sessionId, snapshot);
      });
    }
    return rec.bgTasks;
  }

  private resetEngineBgTasks(s: LiveSession): void {
    if (!s.bgTasks) return;
    s.bgTasks.reset({ keepHost: true });
    if (!s.bgTasks.hasHostTasks()) {
      s.bgTasks.dispose();
      s.bgTasks = undefined;
    }
  }

  /** 远程摘要签名：驻留或 pendingEvict 在飞写链期间用 store rev（内存权威）；
   *  未驻留合并快照 `.json` 与 `.journal.jsonl` 的 mtimeMs:size（防 journal 增量写或
   *  pendingEvict 延迟落地窗口内滑回旧盘戳）；文件都不存在返回 '0'，读取异常返回 undefined。 */
  messageStampForRemote(sessionId: string): string | undefined {
    const rev = this.messageStore.revOfIfResident(sessionId) ?? this.messageStore.pendingEvictRev?.(sessionId);
    if (rev !== undefined) return `r${rev}`;
    try {
      const f = this.messagesFile(sessionId);
      const jf = f.replace(/\.json$/, '.journal.jsonl');
      const sStat = existsSync(f) ? statSync(f) : undefined;
      const jStat = existsSync(jf) ? statSync(jf) : undefined;
      if (!sStat && !jStat) return '0';
      const base = sStat ? `${Math.floor(sStat.mtimeMs)}:${sStat.size}` : '0';
      return jStat ? `${base}+j${Math.floor(jStat.mtimeMs)}:${jStat.size}` : base;
    } catch {
      return undefined;
    }
  }

  private noteRuntimeSnap(
    sessionId: string,
    patch: Partial<NonNullable<ReturnType<SessionManager['remoteRuntimeSnapshot']>>>,
  ): void {
    const cur = this.runtimeSnaps.get(sessionId) ?? {};
    this.runtimeSnaps.set(sessionId, { ...cur, ...patch });
  }

  /** kimi KAP 目录（server 级共享缓存，见 `KapServerHost.fetchModelCatalog`）。
   *  远端目录水合**一次调用**同时取展示名与思考档位（手机端不持引擎目录）；
   *  桌面侧不经过这里 —— 它消费会话事件里的 `models.update.catalog` 载荷。 */
  kimiCatalog(): Promise<KimiCatalogModel[]> {
    return this.kapHost.fetchModelCatalog();
  }

  /** 引擎运行时目录 → 指定模型的思考档位值域与默认档（远程手机端选择器
   *  水合用）。opencode = /config/providers 的 reasoning variants 键名；
   *  dsh = session/modelCatalog 的 reasoning.efforts；omp = 模型目录 thinking[]
   *  （off/auto + 精细档，与桌面 effort.ts 的 omp 值域同口径）。目录拉取失败/模型
   *  无声明/引擎不适用 → undefined（手机端选择器保持隐藏）。 */
  async engineEffortsFor(engine: EngineId, modelId: string, antigravityCatalogKey?: string): Promise<{ efforts: string[]; defaultEffort?: string } | undefined> {
    return resolveEngineEffortsFor(engine, modelId, { opencode: this.opencodeHost, dsh: this.dshCatalog, ...(antigravityCatalogKey ? { antigravityCatalogKey } : {}) });
  }

  /** 逐 token IPC 合批（P0）：每帧（16ms）最多一次 webContents.send，
   *  多会话并发时把 IPC 唤醒从 N×token 频率降到 ~60 次/秒。 */
  private batchQueue: EngineEventEnvelope[] = [];

  /** 远程控制事件旁路（docs/远程控制实施规格.md §4.6）：flushBatch 取出批次后、
   *  target 检查之前调用 —— 窗口 reload/托盘隐藏时远程仍能收到事件（审批不漏）。 */
  private engineEventTap?: (batch: EngineEventEnvelope[]) => void;

  /** 注册远程控制事件旁路回调（RemoteService；undefined = 取消）。 */
  setEngineEventTap(cb: ((batch: EngineEventEnvelope[]) => void) | undefined): void {
    this.engineEventTap = cb;
  }

  /** 窄领域事件订阅港（主进程跨子系统消费 Session / 工具事件，替代手写回调散接）。 */
  get domainEvents(): SessionDomainEventPort {
    return this.eventRouter.domainEvents;
  }

  /** 外部工具信封（Browser / Computer 审批）经路由器统一盖 monotonic 序并走旁路 tap。 */
  emitExternalEnvelope(envelope: EngineEventEnvelope): EngineEventEnvelope {
    return this.eventRouter.emitExternalEnvelope(envelope);
  }

  /** 会话销毁清理回调（index.ts 接线：通知中心置已读 + RemoteService 清待审批/
   *  runtime 投影）。close 是 undo/换引擎/删除共用的复位口，统一在这里通知，
   *  避免每条调用路径各接线一次而漏清远端幽灵审批。 */
  onSessionClosed: ((sessionId: string) => void) | undefined;
  /** 主进程 OutboxStore 队列快照变动回调（index.ts 转发给 RemoteService 推送手机端）。 */
  onQueueSnapshot: ((sessionId: string, items: QueuedMessage[]) => void) | undefined;
  /** 主进程队列自动出队发送时的「已消费」通知（index.ts 转发给 RemoteService 补 pending 气泡）。 */
  onQueueConsumed: ((sessionId: string, item: QueuedMessage) => void) | undefined;

  /** 会话是否有主进程来源的投递在途（cron/赛马/远端发送等 dispatching 计数 >0）。 */
  isDispatching(sessionId: string): boolean {
    return this.promptCoordinator.isDispatching(sessionId);
  }

  /** 会话是否正在执行「回退到某个提问」事务（undo-to-prompt）。 */
  isUndoing(sessionId: string): boolean {
    return this.undoingSessions.has(sessionId);
  }
  isCompacting(sessionId: string): boolean {
    return this.compactingSessions.has(sessionId);
  }
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly BATCH_WINDOW_MS = 16;
  /** 空闲扫描周期：低频兜底，正常路径由「adapter 就绪/会话回 idle」即时触发。 */
  private readonly ADAPTER_SWEEP_INTERVAL_MS = 30 * 1000;
  private idleAdapterSweep: ReturnType<typeof setInterval> | null = null;

  /** 在途用量检查点周期：纯闪退兜底（强杀最多丢最后一个间隔），低频且仅在
   *  快照值有变化时写盘。 */
  private readonly USAGE_CHECKPOINT_SWEEP_MS = 30 * 1000;
  private usageCheckpointSweep: ReturnType<typeof setInterval> | null = null;

  /** 消息文件异步写串行链（sessionId → promise）：保顺序、防并发覆盖。 */
  /** 会话消息的主进程权威存储（内存 + journal + 快照）：引擎事件在 forward() 里
   *  折叠落库，渲染层只是同一份折叠的展示侧、永不落盘——渲染层卡顿/崩溃不再
   *  影响数据安全（2026-09-20 渲染层冻结 33 分钟致磁盘停更事故的根治）。 */
  private readonly messageStore = new MessageStore(
    // 与 `metaFile` 同因：目录**构造期**捕获（此处是惰性闭包，首次调用发生在
    // 构造函数体之后，届时 `this.userDataDir` 已落定）。写成现取
    // `app.getPath('userData')` 会让迟到写落到别的用例目录 —— 本套件
    // `messageStore.test.ts` 的 `managers[]` + `flushMessageWrites()` 收尾
    // 正是为对抗这个形态（见该文件头注释的 A/B 撞车实录）。
    () => join(this.userDataDir, 'messages'),
    // 会话创建时刻经闭包从 sessions 现取（meta 已在构造期 loadPersistedMetas 落定）：
    // 它是「哪些行是 fork/换引擎继承来的」判据（见 `@shared/usageSummary`）。
    (messages, sessionId) =>
      reconcileLoadedMessages(
        messages,
        this.sessions.get(sessionId)?.meta.createdAt,
        this.raceById,
        this.sessions.get(sessionId)?.meta.engine,
        sessionId,
        {
          repairCumulativeClaudeUsage,
          reconcileOmpToolPlaceholders: reconcileOmpToolPlaceholderHistory,
          reconcileToolHistory: (engine, msgs, sid) =>
            ENGINE_REGISTRY[engine]?.reconcileToolHistory?.(msgs, sid) ?? msgs,
          stripsImplausibleContextUsed: (engine) => ENGINE_REGISTRY[engine]?.stripsImplausibleContextUsed === true,
        },
      ),
    // 常驻预算淘汰的忙碌保护：在跑回合 / 在途投递 / 隔离区写操作 / 后台任务账本
    // 非零的会话绝不可被淘汰（淘汰是「先快照再摘表」，撞上在写的会话会丢数据）。
    // 宁可暂时超预算，也不许淘汰在跑会话。
    (sessionId) => this.hasPendingWork(sessionId),
  );

  /** 会话在途工作判据（消息常驻淘汰 + 退出闸门共用）；已删会话不算，
   *  `ignoreIdleAdapter` 排除空闲进程，`ignoreStarting` 排除「裸启动/warmup」
   *  （进程正在起但还没有任何回合在跑）。 */
  hasPendingWork(sessionId: string, ignoreIdleAdapter = false, ignoreStarting = false): boolean {
    return this.promptCoordinator.hasPendingWork(sessionId, ignoreIdleAdapter, ignoreStarting);
  }

  /** 派生历史快照：冻结模型归属 + 派生所有权下的崩溃收口 —— fork / 切引擎预检 / 真切共用同一语义。 */
  private handoverHistorySnapshot(
    sessionId: string,
    fallbackModel: string,
  ): { raw: UnifiedMessage[]; recovered: UnifiedMessage[] } {
    return this.switchCoordinator.handoverHistorySnapshot(sessionId, fallbackModel);
  }

  /** 派生历史（fork / 切引擎）的源忙碌判据：真在跑（回合/投递/后台任务…）或正在压缩。 */
  private handoverSourceBusy(sessionId: string): boolean {
    return this.switchCoordinator.handoverSourceBusy(sessionId);
  }

  /** 忙源派生的**会话事实公告**（fork / 切引擎共用，不走 toast）。 */
  private async appendBusyHandoverNote(branchSessionId: string, worktreeForked: boolean): Promise<void> {
    return this.switchCoordinator.appendBusyHandoverNote(branchSessionId, worktreeForked);
  }

  /** modes.update 折叠需要「事件生效前的 planMode」：meta 分支先更新会丢旧值，
   *  在该分支先 stash 到这里，foldCtxFor 消费后清除。 */
  private readonly foldPrevPlanMode = new Map<string, boolean>();
  /** 已删除会话的用量台账（删除时沉淀 turn_end 行，统计叠加 — 不受会话删除影响）。 */
  private readonly usageLedger: UsageLedger;
  /** 已回退回合的用量台账（undo 截断消息前沉淀，统计叠加 — 回退不缩水）。 */
  private readonly usageRollbackLedger: UsageLedger;
  /** 在途回合兜底台账（error/background 收尾终账、退出冲账、周期检查点）。
   *  渲染层对 error/background（无 showStats）不出 turn_end 统计行 —— 这三类
   *  已烧掉的 token 否则永不入账；聚合按 ${sessionId}:turn:${turnId} 去重补缺，
   *  消息文件正式行优先。 */
  private readonly usageCheckpointLedger: UsageLedger;
  /** 在途兜底记账：sessionId → 当前回合（引擎 / 模型 / 上次写入指纹）。
   *  turn.started 登记、turn.ended 收口；周期 sweep 与 disposeAll 冲账据此抓
   *  adapter 的 snapshotInFlightUsage 快照。 */
  private readonly inFlightTurn = new InFlightTurnTracker();
  /** 每会话最近一次 error 事件（turn.ended(error) 时作为重试判定输入）。 */
  private readonly turnError = new Map<string, TurnErrorEntry>();
  /** 每会话进行中的回合级自动重试链（懒创建；状态机在 RetryChain，本类只留判断与事件）。 */
  private readonly retryChains = new Map<string, RetryChain>();
  /** 重试协调器自己发出的 prompt 标记（避免 prompt() 入口把重试当成新消息取消）。 */
  private readonly retryPromptMarkers = new Map<string, string>();
  /** sessions.json 异步写串行链。 */
  private metaWriteChain: Promise<void> = Promise.resolve();
  private persistMetasTimer: ReturnType<typeof setTimeout> | null = null;
  /** 本实例的数据目录（构造期取一次，与上方三个 UsageLedger 同源）。
   *
   *  为什么必须**构造期**取而不是写盘时现取：`persistMetas()` 是 200ms 防抖、
   *  `persistUsageRowCacheNow()` 更是 2s 防抖 —— 定时器回调里再 `app.getPath()`
   *  拿到的是**回调执行那一刻**的目录。生产里 `resolveUserDataDir()` 只在
   *  app ready 前 `setPath` 一次，二者恒等；但测试用可变的模块级 `state.dir`
   *  切目录，于是上一个管理器的迟到定时器会把**它的**会话表写进**下一个用例**的
   *  目录（实测：B 用例的 sessions.json 里只有 A 的会话 → 读回 undefined 断言失败；
   *  且 rename 落在 afterEach 删目录之后 → ENOENT 噪音）。这属「用例间经真实 FS
   *  串味」，与被测逻辑无关；构造期捕获让实例只写自己的目录，结构上不可能串味。 */
  private readonly userDataDir: string;
  /** 挂起（改子代理配置 / 空闲收口）后尚未死透的 dispose：下次 spawn 前串行等，
   *  防旧进程残留状态锁把新进程打崩（见 awaitAdapterDisposal）。 */
  private readonly adapterDisposals = new Map<string, Promise<void>>();
  /** 最近一次 usage.update 的 {used,size} 快照 —— 切模型即时同步窗口
   *  （syncContextWindowForModel）的数据源；会话删除时清理。 */
  private readonly lastUsageSnapshot = new Map<string, { used: number; size: number }>();
  /** usageSnapshotFor 的种子记忆化（键 = messageStampForRemote，见该方法注释）：
   *  没有它，手机端每次 session.digests 都会把全部可见会话的历史整份重读。
   *  **只存消息派生量 used**（`undefined` = 无 turn_end）：窗口 size 每次现算，
   *  因为它会被不改消息的路径独立改写（见 usageSnapshotFor 注释）。 */
  private readonly usageSeedCache = new Map<string, { stamp: string; used: number | undefined }>();
  /** 合流裁剪预检按消息版本记忆化，避免移动端频繁 precheck 重序列化整份历史。 */
  private readonly rehomeTrimCache = new Map<string, { signature: string; value: boolean }>();
  /** 本回合带着种子发出、且**尚未判定**是否该保留它（见 promptInner 的种子存活标记）。
   *  由 onEngineEvent 的 turn.ended(error) 分支置位 → 清种子那一步据此跳过。 */
  private readonly seedPreserve = new Set<string>();
  /** 上面那轮的**失败判定结果**：turn.ended(error) 置入，promptInner 消费后即删。
   *  与 seedPreserve 分开的理由见 promptInner 的注释（不能拿「标记还在」当「失败了」）。 */
  private readonly seedErroredTurns = new Set<string>();
  /** 在途的补种 promise（键 = 会话 id）。**反应式降级**（adapter 发现 resume 目标缺失）
   *  触发补种时，窗口未知要异步解析目录（最长 2.5s）—— 而用户看到错误卡后往往**立刻**
   *  重发，那一发会落在补种完成之前 → 投出一条没有种子的裸消息（无声失忆）。
   *  promptInner 拼种子前 await 它，保证「说好要重播」的那一发真的带上了历史。 */
  private readonly seedInflight = new Map<string, Promise<unknown>>();
  /** 共享 server 引擎「改不了」不做缓存：归属随时可能翻转（用户先改设置、之后
   *  才开 kimi 会话触发 adopt；或外部实例被停掉后自有 server 接管），缓存会留下
   *  永不消散的假「未应用」/ 漏报。判据见 subagentApplyDegradedFor。 */
  private readonly offAgySlotInvalidated: () => void;
  private readonly agyRecovery = createAntigravitySessionRecovery({
    accountPool: createAntigravityRecoveryPoolPort({ rootDir: () => join(this.userDataDir, 'antigravity'), cliPath: () => this.settings.get().antigravityCliPath }),
    meta: (id) => this.sessions.get(id)?.meta,
    enabled: (meta) => ENGINE_REGISTRY[meta.engine]?.hasNativeAccountRecovery === true && this.settings.get().antigravityAutoSwitch === true && !meta.archived,
    handover: (sessionId, slot, replayOriginal) => this.handoverAntigravityAccount(sessionId, slot, replayOriginal),
    announce: (sessionId, text) => this.appendSystemText(sessionId, text),
    resume: (id, text, atts, effort) => this.prompt(id, text, atts, effort, undefined, 'auto', undefined, 'dispatch', true).then(() => {}),
    resumeGoal: (id, obj, atts) => this.setGoal(id, obj, atts),
  });

  constructor(
    private readonly settings: SettingsStore,
    private readonly opencodeHost: OpencodeServerHost,
    private readonly opencodeHub: OpencodeEventHub,
    private readonly kapHost: KapServerHost,
    private readonly dshHost: DshServerHost,
    private readonly dshCatalog: DshCatalogService,
    private readonly directUsage: DirectUsageRecorder,
    private readonly options: SessionManagerOptions = {},
  ) {
    const smRef = this;
    this.nowMs = options.clock ? () => options.clock!.now() : Date.now;
    this.nextId = options.idGenerator ?? randomUUID;
    this.userDataDir = app.getPath('userData');
    // dsh 宿主是**单连接多逻辑流**：采集必须按帧里的 sessionId 路由到会话采集器，
    // 路由不到就丢（见 runtimeWire/sessionRoute.ts）。tap 常驻但只在有采集器时落帧。
    // 单测会以空桩构造本类（dshHost 为 {}），故按能力探测而非直接调用。
    if (typeof this.dshHost?.setWireTap === 'function') {
      this.dshHost.setWireTap({
        onOutbound: (frame) => this.routeRuntimeWireFrame('out', frame),
        onInbound: (frame) => this.routeRuntimeWireFrame('in', frame),
      });
    }
    this.turnInvariants.setViolationHandlers({
      onRuntimeViolation: (sessionId, _engine, violation) => {
        this.flightRecorder.captureIncident({
          sessionId,
          trigger: 'invariant-violation',
          detail: violation.code,
          codes: [violation.code],
        });
      },
      onSilentInvariant: (sessionId, _engine, violation) => {
        this.flightRecorder.captureIncident({
          sessionId,
          trigger: 'finalize-invariant',
          detail: violation.code,
          codes: [violation.code],
        });
      },
    });
    this.offProtocolIssue = addProtocolIssueListener((issue, severity) => {
      if (severity !== 'warn' && severity !== 'error') return;
      const sid = issue.sessionId ?? this.singleActiveSessionForEngine(issue.engine);
      if (!sid) return;
      this.flightRecorder.captureIncident({
        sessionId: sid,
        trigger: 'protocol-issue',
        detail: issue.detail,
        issues: [issue],
      });
    });
    // 本轮计时的活跃态判定必须晚绑定：sessions 表与 dispatching 状态都在构造后填充。
    this.turnClock = new TurnClock({
      isActiveTurn: (sessionId) => {
        const s = this.sessions.get(sessionId);
        return !!s && (s.meta.status === 'running' || s.meta.status === 'awaiting' || this.isDispatching(sessionId));
      },
      now: () => this.nowMs(),
      newId: () => this.nextId(),
    });
    this.outbox = new OutboxStore({
      filePath: join(this.userDataDir, 'outbox.json'),
    });
    this.outbox.onChange((sessionId, items) => {
      this.pushOutboxSnapshot(sessionId, items);
      this.onQueueSnapshot?.(sessionId, items);
    });
    this.queueCoordinator = new SessionQueueCoordinator({
      sessions: this.sessions,
      outbox: this.outbox,
      commandCausality: this.commandCausality,
      isDispatching: (sessionId) => this.isDispatching(sessionId),
      isUndoing: (sessionId) => this.isUndoing(sessionId),
      isCompacting: (sessionId) => this.compactingSessions.has(sessionId),
      isCancelling: (sessionId) =>
        (this.steerCancelInFlight.get(sessionId)?.refs ?? 0) > 0 || this.userStopPending.has(sessionId),
      isClosing: (sessionId) => this.closingSessions.has(sessionId),
      isAccountHandovering: (sessionId) => this.agyRecovery.isHandovering(sessionId),
      worktreeOpBlocking: (sessionId) => this.worktreeOpBlocking(sessionId),
      hasActiveTurnRetry: (sessionId) => this.turnRetryOf(sessionId) !== undefined,
      isShuttingDown: () => this.shuttingDown,
      prompt: (...args) => this.prompt(...args),
      steer: (...args) => this.steer(...args),
      cancelSteer: (...args) => this.cancelSteer(...args),
      setGoal: (...args) => this.setGoal(...args),
      onQueueConsumed: (sessionId, item) => this.onQueueConsumed?.(sessionId, item),
      newId: () => this.nextId(),
    });
    // steer 待回显台账的 host 全部晚绑定：sessions 表在构造后填充，forward 也
    // 会被测试替换；审计走注入回调，模块不持有 compatAudit 单例。
    this.steerEcho = new SteerEchoTracker({
      hasSession: (sessionId) => this.sessions.has(sessionId),
      engineOf: (sessionId) => this.sessions.get(sessionId)?.meta.engine,
      forward: (sessionId, event) => this.forward(sessionId, event),
      recordAudit: (engine, kind, detail, raw) => compatAudit.record(engine, kind, detail, raw),
    });
    this.usageLedger = new UsageLedger(join(this.userDataDir, 'usage-ledger.json'));
    this.swarmCoordinator = new SessionSwarmCoordinator({ sessions: this.sessions, userDataDir: this.userDataDir, forward: (id, ev) => this.forward(id, ev) });
    this.usageRollbackLedger = new UsageLedger(join(this.userDataDir, 'usage-rollback-ledger.json'));
    this.usageCheckpointLedger = new UsageLedger(join(this.userDataDir, 'usage-checkpoint-ledger.json'));
    
    this.persistenceCoordinator = new SessionPersistenceCoordinator({
      sessions: this.sessions,
      messageStore: this.messageStore,
      settings: this.settings,
      userDataDir: this.userDataDir,
      readHostSubagentTranscript: (engine, parentEngineId, agentId) =>
        ENGINE_REGISTRY[engine]?.readHostSubagentTranscript?.(this.dshHost, parentEngineId, agentId) ??
        Promise.resolve({ entries: [], unavailable: true }),
      readWorkflowAgentTranscript,
      derivedFamilyTimestamps: (metas) => this.derivedFamilyTimestamps(metas),
      stripLegacyStaleCapabilities: (meta) => ENGINE_REGISTRY[meta.engine]?.stripLegacyStaleCapabilities?.(meta) === true,
      turnText: this.turnText,
      turnFallback: this.turnFallback,
      turnPlanDoc: this.turnPlanDoc,
      liveSnippets: this.liveSnippets,
      getTarget: () => this.target,
      persistMetas: () => this.persistMetas(),
      isScratchChatDir: (meta) => this.isScratchChatDir(meta),
      onMessagesReplaced: (sessionId, messages) => this.usageLedgerCoordinator.onMessagesReplaced(sessionId, messages),
      messagesFile: (sessionId) => this.messagesFile(sessionId),
      diskMtimeMs: (sessionId) => this.diskMtimeMs(sessionId),
    });
    this.usageLedgerCoordinator = new SessionUsageLedgerCoordinator({
      sessions: this.sessions,
      messageStore: this.messageStore,
      settings: this.settings,
      userDataDir: this.userDataDir,
      tagsUsageRepairedOnWrite: (engine) =>
        !!engine && isLiveEngineId(engine) && ENGINE_REGISTRY[engine].tagsUsageRepairedOnWrite,
      usageLedger: this.usageLedger,
      usageRollbackLedger: this.usageRollbackLedger,
      usageCheckpointLedger: this.usageCheckpointLedger,
      directUsage: this.directUsage,
      messagesFile: (sessionId) => this.messagesFile(sessionId),
      diskMtimeMs: (sessionId) => this.diskMtimeMs(sessionId),
      usageRows: (...args) => this.usageRows(...args),
    });
    this.usageRuntimeCoordinator = new SessionUsageRuntimeCoordinator({
      sessions: this.sessions,
      settings: this.settings,
      tagsUsageRepairedOnWrite: (engine) =>
        typeof engine === 'string' && isLiveEngineId(engine) && ENGINE_REGISTRY[engine].tagsUsageRepairedOnWrite,
      resolveModelContextWindow: (engine, modelId) =>
        resolveModelContextWindow(engine, modelId, {
          opencodeHost: this.opencodeHost,
          dshCatalog: this.dshCatalog,
        }),
      usageRollbackLedger: this.usageRollbackLedger,
      usageCheckpointLedger: this.usageCheckpointLedger,
      turnOpen: this.turnOpen,
      turnOutputDuration: this.turnOutputDuration,
      turnIdBase: this.turnIdBase,
      maxSessionTurnId: this.maxSessionTurnId,
      bgFlushTs: this.bgFlushTs,
      deferredCompletion: this.deferredCompletion,
      deferredRealizeTimers: this.deferredRealizeTimers,
      lastUsageSnapshot: this.lastUsageSnapshot,
      usageSeedCache: this.usageSeedCache,
      inFlightTurn: this.inFlightTurn,
      policyOf: (meta) => this.policyOf(meta),
      messageStampForRemote: (sessionId) => this.messageStampForRemote(sessionId),
      getMessages: (sessionId) => this.getMessages(sessionId),
      knownContextWindowFor: (engine, modelId, excludeSessionId) =>
        this.knownContextWindowFor(engine, modelId, excludeSessionId),
      persistMetas: () => this.persistMetas(),
      forward: (sessionId, event) => this.forward(sessionId, event),
      raceRoleSessionsOf: (sessionId) => this.raceRoleSessionsOf(sessionId),
      usageRows: (...args) => this.usageRows(...args),
      repairLedgerRows: (sessionId, engine, rows) => this.repairLedgerRows(sessionId, engine, rows),
      authoritativeRowsFor: (sessionId) => this.authoritativeRowsFor(sessionId),
      notifyTaskComplete: (meta) => this.notifyTaskComplete(meta),
      flushBackgroundUsage: (...args) => this.flushBackgroundUsage(...args),
      ownUsageCost: (sessionId) => this.ownUsageCost(sessionId),
      derivedSessionSources: (sessionId) =>
        [...this.derivedSessionResolvers.entries()].flatMap(([kind, fn]) =>
          fn(sessionId).map((id) => ({ id, isRace: kind === 'race' })),
        ),
      derivedClosedSnapshots: (sessionId) =>
        [...this.derivedUsageResolvers.values()].flatMap((fn) => fn(sessionId)),
      onDeferredRealized: (sessionId) => {
        this.commandCausality.flushDeferredSettlement(sessionId);
        this.queueCoordinator.onBackgroundIdleTimeout(sessionId);
      },
      onBackgroundTasksDrained: (sid) => this.queueCoordinator.onBackgroundIdleTimeout(sid),
    });
    this.eventRouter = new SessionEventRouter({
      notify: (opts) => notifyWithSession(opts),
      uniqueWorktreeEntries,
      sessions: this.sessions,
      settings: this.settings,
      messageStore: this.messageStore,
      get changes() { return smRef.changes; },
      turnInvariants: this.turnInvariants,
      turnOrdering: this.turnOrdering,
      commandCausality: this.commandCausality,
      queueCoordinator: this.queueCoordinator,
      notifyBuiltinMcpTurnEnded: (sessionId) => notifyBuiltinMcpTurnEnded(this.builtinMcpProviders.values(), sessionId),
      turnError: this.turnError,
      retryChains: this.retryChains,
      userStopPending: this.userStopPending,
      retryPromptMarkers: this.retryPromptMarkers,
      foldPrevPlanMode: this.foldPrevPlanMode,
      runtimeSnaps: this.runtimeSnaps,
      lastUsageSnapshot: this.lastUsageSnapshot,
      usageSeedCache: this.usageSeedCache,
      seedPreserve: this.seedPreserve,
      seedErroredTurns: this.seedErroredTurns,
      seedInflight: this.seedInflight,
      deferredCompletion: this.deferredCompletion,
      scanSettle: this.scanSettle,
      goalDispatchInFlight: this.goalDispatchInFlight,
      goalStatus: this.goalStatus,
      goalClocks: this.goalClocks,
      pendingGoalDoneMsg: this.pendingGoalDoneMsg,
      steerCancelInFlight: this.steerCancelInFlight,
      turnText: this.turnText,
      turnOpen: this.turnOpen,
      turnFresh: this.turnFresh,
      turnFallback: this.turnFallback,
      turnPlanDoc: this.turnPlanDoc,
      liveSnippets: this.liveSnippets,
      batchWindowMs: this.BATCH_WINDOW_MS,
      isShuttingDown: () => this.shuttingDown,
      getTarget: () => this.target,
      getBatchQueue: () => this.batchQueue,
      setBatchQueue: (q) => { this.batchQueue = q; },
      getBatchTimer: () => this.batchTimer,
      setBatchTimer: (t) => { this.batchTimer = t; },
      getEngineEventTap: () => this.engineEventTap,
      bgTasksFor: (sessionId) => this.bgTasksFor(sessionId),
      withSessionTurnId: (sessionId, event) => this.withSessionTurnId(sessionId, event),
      observeAgyRecovery: (sessionId, event) => this.agyRecovery.observe(sessionId, event),
      trackTurnOutputDuration: (sessionId, event) => this.trackTurnOutputDuration(sessionId, event),
      trackUsageCheckpoint: (sessionId, event) => this.trackUsageCheckpoint(sessionId, event),
      noteAdapterUse: (s) => this.noteAdapterUse(s),
      recordSubagentApplyEvidence: (engine, evidence) =>
        this.subagentCoordinator.recordSubagentApplyEvidence(engine, evidence),
      stampTurnClock: (sessionId) => this.stampTurnClock(sessionId),
      clearTurnClock: (sessionId) => this.clearTurnClock(sessionId),
      flushBackgroundUsage: (...args) => this.flushBackgroundUsage(...args),
      onIncidentTrigger: (sessionId, trigger, detail) => {
        this.flightRecorder.captureIncident({ sessionId, trigger, detail, codes: [detail] });
      },
      markRetiredEpoch: (s, epoch) => this.markRetiredEpoch(s, epoch),
      bumpAdapterEpoch: (s) => this.bumpAdapterEpoch(s),
      persistMetas: () => this.persistMetas(),
      sweepIdleAdapters: () => this.sweepIdleAdapters(),
      flushEngineSubagentApply: (engine) => this.flushEngineSubagentApply(engine),
      deliverSessionSystemNote: (sessionId, note) => this.deliverSessionSystemNote(sessionId, note),
      getMessages: (sessionId) => this.getMessages(sessionId),
      seedHistoryFor: (sessionId) => this.seedHistoryFor(sessionId),
      noteRuntimeSnap: (sessionId, patch) => this.noteRuntimeSnap(sessionId, patch),
      syncContextWindowForModel: (sessionId, modelId) =>
        this.syncContextWindowForModel(sessionId, modelId ?? ''),
      scheduleDeferredRealize: (sessionId) => this.scheduleDeferredRealize(sessionId),
      queueBgNotice: (sessionId, name) => this.queueBgNotice(sessionId, name),
      announceGoalDone: (sessionId, objective, timeUsedSeconds) =>
        this.announceGoalDone(sessionId, objective, timeUsedSeconds),
      flushPendingSteerEcho: (sessionId, messageId, turnId) =>
        this.flushPendingSteerEcho(sessionId, messageId, turnId),
      cancelPendingSteerEcho: (sessionId, messageId) => this.cancelPendingSteerEcho(sessionId, messageId),
      replaySeedBudgetForSync: (sessionId) => this.replaySeedBudgetForSync(sessionId),
      queueSeedDocumentUpgrade: (sessionId, seed) => this.queueSeedDocumentUpgrade(sessionId, seed),
      notifySubagentApply: (engine) => this.notifySubagentApply(engine),
      refreshTowerSnapshot: (sessionId) =>
        this.refreshTowerSnapshot(sessionId).then(
          (snap) =>
            snap ?? {
              status: 'unreadable',
              missions: [],
              roster: [],
              reviewGate: [],
              inboxCount: 0,
              findingsCount: 0,
              readAt: Date.now(),
            },
        ),
      dropTowerSnapshot: (sessionId) => this.dropTowerSnapshot(sessionId),
      refreshSwarmSnapshot: (sessionId) => this.refreshSwarmSnapshot(sessionId),
      emitLiveSnippet: (sessionId, snippet) => this.emitLiveSnippet(sessionId, snippet),
      emitLocal: (sessionId, event) => this.emitLocal(sessionId, event),
      forward: (sessionId, event) => this.forward(sessionId, event),
      onEngineEvent: (...args) => this.onEngineEvent(...args),
      prompt: (sessionId, text, attachments, effort, systemPrompt, origin, opts) =>
        this.prompt(sessionId, text, attachments, effort, systemPrompt, origin, opts),
    });
    this.switchCoordinator = new SessionSwitchCoordinator({
      sessions: this.sessions,
      settings: this.settings,
      messageStore: this.messageStore,
      resolveModelContextWindow: (engine, modelId) =>
        resolveModelContextWindow(engine, modelId, {
          opencodeHost: this.opencodeHost,
          dshCatalog: this.dshCatalog,
        }),
      resolveMaxEngineContextWindow: (engine, hiddenSlugs) =>
        resolveMaxEngineContextWindow(
          engine,
          {
            opencodeHost: this.opencodeHost,
            dshCatalog: this.dshCatalog,
          },
          hiddenSlugs,
        ),
      handoverReceipts: this.handoverReceipts,
      forkEngineInflight: this.forkEngineInflight,
      compactingSessions: this.compactingSessions,
      worktree: worktreeService,
      supportsRuntimeFork: (engine) =>
        ENGINE_REGISTRY[engine]?.capability.fork.state === 'native' ||
        ENGINE_REGISTRY[engine]?.usesRuntimeForkSource === true,
      supportsAgentPreset: (engine) => ENGINE_REGISTRY[engine]?.supportsAgentPreset === true,
      checkTargetModelIssue: (engine, modelId) =>
        ENGINE_REGISTRY[engine]?.checkTargetModelIssue?.(modelId, {
          opencodeHost: this.opencodeHost,
          dshCatalog: this.dshCatalog,
        }) ?? Promise.resolve(undefined),
      runtimeSnaps: this.runtimeSnaps,
      lastUsageSnapshot: this.lastUsageSnapshot,
      usageSeedCache: this.usageSeedCache,
      seedInflight: this.seedInflight,
      require: (sessionId) => this.require(sessionId),
      hasPendingWork: (sessionId, ignoreIdleAdapter, ignoreStarting) =>
        this.hasPendingWork(sessionId, ignoreIdleAdapter, ignoreStarting),
      ensureRuntime: (s) => this.ensureRuntime(s),
      usageSnapshotFor: (sessionId) => this.usageSnapshotFor(sessionId),
      persistMetas: () => this.persistMetas(),
      getMessages: (sessionId) => this.getMessages(sessionId),
      saveMessages: (sessionId, messages) => this.saveMessages(sessionId, messages),
      deliverSessionSystemNote: (sessionId, note) => this.deliverSessionSystemNote(sessionId, note),
      appendSystemNote: (sessionId, note) => this.appendSystemNote(sessionId, note),
      applySidechatDefaults: (meta) => this.applySidechatDefaults(meta),
      close: (sessionId) => this.close(sessionId),
      forward: (sessionId, event) => this.forward(sessionId, event),
      forwardPatchedMessage: (sessionId, message, afterId) =>
        this.forwardPatchedMessage(sessionId, message, afterId),
      documentPlan: (s) => this.documentPlan(s),
      resetSwarmOnSwitch: (id) => this.swarmCoordinator.onUndo(id),
      agyRecovery: this.agyRecovery,
    });
    this.promptCoordinator = new SessionPromptCoordinator({
      sessions: this.sessions,
      settings: this.settings,
      messageStore: this.messageStore,
      get changes() { return smRef.changes; },
      agyRecovery: this.agyRecovery,
      turnClock: this.turnClock,
      steerEcho: this.steerEcho,
      dispatchingCount: this.dispatchingCount,
      worktreeOpsBusy: this.worktreeOpsBusy,
      pendingDispatchAborts: this.pendingDispatchAborts,
      pendingDispatchMeta: this.pendingDispatchMeta,
      retiredPromptMarks: this.retiredPromptMarks,
      undoingSessions: this.undoingSessions,
      compactingSessions: this.compactingSessions,
      userStopPending: this.userStopPending,
      turnOpen: this.turnOpen,
      seedInflight: this.seedInflight,
      seedPreserve: this.seedPreserve,
      documentFailureCache,
      sharesWorktree,
      mapRootToWorktree,
      hasNativeAccountRecovery: (engine) => ENGINE_REGISTRY[engine]?.hasNativeAccountRecovery === true,
      seedErroredTurns: this.seedErroredTurns,
      handoverReceipts: this.handoverReceipts,
      usageSeedCache: this.usageSeedCache,
      lastUsageSnapshot: this.lastUsageSnapshot,
      runtimeSnaps: this.runtimeSnaps,
      retryPromptMarkers: this.retryPromptMarkers,
      steerCancelInFlight: this.steerCancelInFlight,
      goalDispatchInFlight: this.goalDispatchInFlight,
      goalStatus: this.goalStatus,
      markPromptTimeoutMs: this.MARK_PROMPT_TIMEOUT_MS,
      turnOrdering: this.turnOrdering,
      activeTurnIdForCancel: (sessionId) => this.activeTurnIdForCancel(sessionId),
      cancelHostSubagent: (subagentId, sid) => this.dispatchHostSubagentCancel(subagentId, sid),
      notifyBuiltinMcpTurnEnded: (sessionId) => notifyBuiltinMcpTurnEnded(this.builtinMcpProviders.values(), sessionId),
      require: (sessionId) => this.require(sessionId),
      ensureRuntime: (s) => this.ensureRuntime(s),
      cancelTurnRetry: (sessionId, reason) =>
        this.cancelTurnRetry(sessionId, reason === 'session-closed' ? 'closed' : reason),
      turnRetryOf: (sessionId) => this.turnRetryOf(sessionId),
      appendUserMessageFromPrompt: (sessionId, opts) => this.appendUserMessageFromPrompt(sessionId, opts),
      effectiveWorkspaceRoots: (meta) => this.effectiveWorkspaceRoots(meta),
      replaySeedBudgetForSync: (sessionId) => this.replaySeedBudgetForSync(sessionId),
      getMessages: (sessionId) => this.getMessages(sessionId),
      persistMetas: () => this.persistMetas(),
      forward: (sessionId, event) => this.forward(sessionId, event),
      touch: (meta) => this.touch(meta),
      refreshTowerSnapshot: (sessionId) => this.refreshTowerSnapshot(sessionId),
      commandCausality: this.commandCausality,
      isCancelling: (id) => (this.steerCancelInFlight.get(id)?.refs ?? 0) > 0 || this.userStopPending.has(id),
      onUserPromptDispatched: (sessionId) => this.queueCoordinator.onUserPromptDispatched(sessionId),
      onUserCancel: (sessionId) => this.queueCoordinator.onUserCancel(sessionId),
      onDispatchingEnded: (sessionId) => this.queueCoordinator.onDispatchingEnded(sessionId),
    });
    this.runtimeLifecycle = new SessionRuntimeLifecycle({
      sessions: this.sessions,
      settings: this.settings,
      userDataDir: this.userDataDir,
      worktree: worktreeService,
      trust: trustService,
      createUntrustedWorkspaceError: (engine, cwd) => new UntrustedWorkspaceError(engine, cwd),
      isMissingResumeTarget: (engine, engineSessionId) =>
        ENGINE_REGISTRY[engine]?.isMissingResumeTarget?.(engineSessionId) === true,
      matchesLiveSessionRef: (engine, cwd, priorId, newId) =>
        Boolean(ENGINE_REGISTRY[engine]?.matchesLiveSessionRef?.(cwd, priorId, newId)),
      supportsModelNotFoundHeal: (engine) => ENGINE_REGISTRY[engine]?.supportsModelNotFoundHeal === true,
      refreshOmpCatalog: () => fetchOmpCatalogCached(true),
      messageStore: this.messageStore,
      turnInvariants: this.turnInvariants,
      agyRecovery: this.agyRecovery,
      turnClock: this.turnClock,
      steerEcho: this.steerEcho,
      usageLedger: this.usageLedger,
      usageRollbackLedger: this.usageRollbackLedger,
      usageCheckpointLedger: this.usageCheckpointLedger,
      closingSessions: this.closingSessions,
      undoingSessions: this.undoingSessions,
      compactingSessions: this.compactingSessions,
      adapterDisposals: this.adapterDisposals,
      turnIdBase: this.turnIdBase,
      lastUsageSnapshot: this.lastUsageSnapshot,
      inFlightTurn: this.inFlightTurn,
      turnOpen: this.turnOpen,
      turnFresh: this.turnFresh,
      liveSnippets: this.liveSnippets,
      turnError: this.turnError,
      userStopPending: this.userStopPending,
      retryChains: this.retryChains,
      retryPromptMarkers: this.retryPromptMarkers,
      handoverReceipts: this.handoverReceipts,
      goalStatus: this.goalStatus,
      runtimeWireRecorders: this.runtimeWireRecorders,
      isShuttingDown: () => this.shuttingDown,
      setShuttingDown: (value) => { this.shuttingDown = value; },
      isDispatching: (sessionId) => this.isDispatching(sessionId),
      hasPendingDispatchAbort: (sessionId) => (this.pendingDispatchAborts.get(sessionId)?.size ?? 0) > 0,
      hasPendingWork: (sessionId, ignoreIdleAdapter, ignoreStarting) =>
        this.hasPendingWork(sessionId, ignoreIdleAdapter, ignoreStarting),
      require: (sessionId) => this.require(sessionId),
      ensureRuntime: (s) => this.ensureRuntime(s),
      startRuntime: (s) => this.startRuntime(s),
      buildAdapter: (meta, resumeSessionId, startupFacts, adapterEpoch) =>
        this.buildAdapter(meta, resumeSessionId, startupFacts, adapterEpoch),
      injectPendingNativeHandover: (s, adapter) => this.injectPendingNativeHandover(s, adapter),
      seedHistoryFor: (sessionId, opts) => this.seedHistoryFor(sessionId, opts),
      rehomeHost: () => this.rehomeHost(),
      announceSeedDowngrade: (sessionId, engine, stats, budget) =>
        this.announceSeedDowngrade(sessionId, engine, stats, budget),
      seedUsageOnStart: (s, startupFacts) => this.seedUsageOnStart(s, startupFacts),
      sweepIdleAdapters: () => this.sweepIdleAdapters(),
      sessionMaxTurnId: (sessionId, startupFacts) =>
        startupFacts ? this.sessionMaxTurnId(sessionId, startupFacts) : 0,
      flushBackgroundUsage: (...args) => this.flushBackgroundUsage(...args),
      checkpointInFlightUsage: (sessionId, adapter) => this.checkpointInFlightUsage(sessionId, adapter),
      checkpointRow: (turnId, model, apiCalls, input, output, cached, contextUsed, ts, engine, byModel, durationMs, toolCalls, outputDurationMs, checkpointSource) =>
        this.checkpointRow(turnId, model, apiCalls, input, output, cached, contextUsed, ts, engine, byModel, durationMs, toolCalls, outputDurationMs, checkpointSource),
      flushBatch: () => this.flushBatch(),
      persistMetas: () => this.persistMetas(),
      persistMetasNow: () => this.persistMetasNow(),
      notifyMetasChanged: () => this.notifyMetasChanged(),
      persistUsageRowCacheNow: () => this.persistUsageRowCacheNow(),
      clearBackgroundTimers: () => this.clearBackgroundTimers(),
      disposeAccountPool: () => {
        this.offAgySlotInvalidated();
        return disposeAntigravityAccountPool();
      },
      setActiveAccountSlot: (slot) => this.agyRecovery.activateSlot(slot),
      appendSystemText: (sessionId, text) => this.appendSystemText(sessionId, text),
      cancel: (sessionId) => this.cancel(sessionId),
      close: (sessionId) => this.close(sessionId),
      getMessages: (sessionId) => this.getMessages(sessionId),
      forward: (sessionId, event) => this.forward(sessionId, event),
      onEngineEvent: (sessionId, event, adapterEpoch) => this.onEngineEvent(sessionId, event, adapterEpoch),
      adapterEpochFor: (s) => this.adapterEpochFor(s),
      resetModelFailureLimitFor: (s) => { s.modelFailureCount?.clear(); },
      clearSessionRuntimeModels: (sessionId) => {
        const snap = this.runtimeSnaps.get(sessionId);
        if (!snap) return;
        const next = { ...snap };
        delete next.models;
        delete next.thinking;
        this.runtimeSnaps.set(sessionId, next);
      },
      onRuntimeIdle: (sessionId) => this.queueCoordinator.onSessionStatus(sessionId, 'idle'),
      onBackgroundCleared: (sessionId) => {
        if (this.deferredCompletion.has(sessionId) && !this.turnOpen.has(sessionId)) {
          this.scheduleDeferredRealize(sessionId);
        }
        this.queueCoordinator.onBackgroundIdleTimeout(sessionId);
      },
      bumpOrderingEpoch: (sessionId) => this.turnOrdering.bumpEpoch(sessionId),
      hasPendingSteer: (sessionId) => this.turnOrdering.hasPendingSteer(sessionId),
      clearTurnOrdering: () => this.turnOrdering.clearAll(),
      resetEngineBgTasks: (s) => this.resetEngineBgTasks(s),
      hasActiveSwarm: (id) => this.swarmCoordinator.hasActiveSwarm(id),
      refreshSwarmSnapshot: (id) => this.refreshSwarmSnapshot(id),
    });
    if (this.options.adapterFactory) {
      Object.defineProperty(this.runtimeLifecycle, 'lastSpawnAt', { get: () => 0, set: () => undefined });
    }
    this.subagentCoordinator = new SessionSubagentCoordinator({
      sessions: this.sessions,
      settings: this.settings,
      messageStore: this.messageStore,
      subagentApplyPending: this.subagentApplyPending,
      sharedSubagentApplyPending: this.sharedSubagentApplyPending,
      subagentEvidence: this.subagentEvidence,
      listEngineIds: () => Object.values(ENGINE_REGISTRY).map((desc) => desc.id),
      attachHostConfigProviders: (getSettings, onApplyChange) => {
        for (const desc of Object.values(ENGINE_REGISTRY)) {
          desc.attachConfigProviders?.(this.hostsForRegistry, getSettings, () => onApplyChange(desc.id));
        }
      },
      restartSharedHostForSubagents: (engine) =>
        ENGINE_REGISTRY[engine]?.restartSharedHostForSubagents?.(this.hostsForRegistry),
      subagentApplyDegradedReason: (engine) =>
        ENGINE_REGISTRY[engine]?.subagentApplyDegradedReason?.(this.settings.get(), this.hostsForRegistry),
      externalEngineRunning: (engine) =>
        ENGINE_REGISTRY[engine]?.externalEngineRunning?.(this.hostsForRegistry) === true,
      stopSharedHostSync: (engine) => {
        ENGINE_REGISTRY[engine]?.stopSharedHostSync?.(this.hostsForRegistry);
      },
      resolveSubagentDefsForMeta,
      turnOpen: this.turnOpen,
      dispatchingCount: this.dispatchingCount,
      pendingDispatchAborts: this.pendingDispatchAborts,
      undoingSessions: this.undoingSessions,
      goalStatus: this.goalStatus,
      require: (sessionId) => this.require(sessionId),
      getMessages: (sessionId) => this.getMessages(sessionId),
      hasSteerPending: (sessionId) => this.steerEcho.hasPending(sessionId),
      policyOf: (meta) => this.policyOf(meta),
      canSuspendAdapter: (s) => this.canSuspendAdapter(s),
      suspendAdapter: (s, reason) => this.suspendAdapter(s, reason),
      ensureRuntime: (s) => this.ensureRuntime(s),
      flushBackgroundUsage: (...args) => this.flushBackgroundUsage(...args),
      markRetiredEpoch: (s, epoch) => this.markRetiredEpoch(s, epoch),
      bumpAdapterEpoch: (s) => this.bumpAdapterEpoch(s),
      forward: (sessionId, event) => this.forward(sessionId, event),
      persistMetas: () => this.persistMetas(),
      knownModelsFor: (sessionId) => this.knownModelsFor(sessionId),
      noteRuntimeSnap: (sessionId, patch) => this.noteRuntimeSnap(sessionId, patch),
      syncContextWindowForModel: (sessionId, modelId) => this.syncContextWindowForModel(sessionId, modelId),
      getPermissionInterceptor: () => this.permissionInterceptor,
      dispatchPermissionRoute: (requestId, optionId, note) => this.permissionRouter.dispatch(requestId, optionId, note),
      resetEngineBgTasks: (s) => this.resetEngineBgTasks(s),
      getOnSubagentApplyStatus: () => this.onSubagentApplyStatus,
      getOnEngineIdleForCliUpdate: () => this.onEngineIdleForCliUpdate,
    });
    this.worktreeCoordinator = new SessionWorktreeCoordinator({
      sessions: this.sessions,
      settings: this.settings,
      userDataDir: this.userDataDir,
      trust: trustService,
      worktree: worktreeService,
      notify: (opts) => notifyWithSession(opts),
      mapRootToWorktree,
      mapWorktreeToRoot,
      sharesWorktree,
      uniqueWorktreeEntries,
      isWorktreeError: (err): err is WorktreeError => err instanceof WorktreeError,
      createWorktreeError: (code, message) => new WorktreeError(code, message),
      messageStore: this.messageStore,
      get changes() { return smRef.changes; },
      dispatchingCount: this.dispatchingCount,
      worktreeOpsBusy: this.worktreeOpsBusy,
      rehomeTrimCache: this.rehomeTrimCache,
      require: (sessionId) => this.require(sessionId),
      policyOf: (meta) => this.policyOf(meta),
      getMessages: (sessionId) => this.getMessages(sessionId),
      currentModelFor: (sessionId) =>
        this.runtimeSnaps.get(sessionId)?.models?.current || this.sessions.get(sessionId)?.meta.modelId || '',
      isSessionBusy: (sessionId) => this.isSessionBusy(sessionId),
      dispatchingBegin: (sessionId) => this.dispatchingBegin(sessionId),
      dispatchingEnd: (sessionId) => this.dispatchingEnd(sessionId),
      pinEngineSessionCwd: (s) => this.pinEngineSessionCwd(s),
      retireAdapter: (s) => this.retireAdapter(s),
      bumpAdapterEpoch: (s) => this.bumpAdapterEpoch(s),
      cancelTurnRetry: (sessionId, reason, emit) => this.cancelTurnRetry(sessionId, reason, emit),
      prepareCwdRehome: (s, trailingNote, mergeNote) => this.prepareCwdRehome(s, trailingNote, mergeNote),
      trackStarting: (s, p) => this.trackStarting(s, p),
      rehomeRuntime: (s, adapter) => this.rehomeRuntime(s, adapter),
      replaySeedBudgetFor: (sessionId) => this.replaySeedBudgetFor(sessionId),
      forward: (sessionId, event) => this.forward(sessionId, event),
      persistMetas: () => this.persistMetas(),
      appendSystemNote: (sessionId, note) => this.appendSystemNote(sessionId, note),
    });
    this.lifecycleOpsCoordinator = new SessionLifecycleOpsCoordinator({
      sessions: this.sessions,
      settings: this.settings,
      userDataDir: this.userDataDir,
      trust: trustService,
      worktree: worktreeService,
      createUntrustedWorkspaceError: (engine, cwd) => new UntrustedWorkspaceError(engine, cwd),
      createWorktreeError: (code, message) => new WorktreeError(code, message),
      mapRootToWorktree,
      sharesWorktree,
      supportsAgentPreset: (engine) => ENGINE_REGISTRY[engine]?.supportsAgentPreset === true,
      retainTowerSessionHint,
      messageStore: this.messageStore,
      get changes() { return smRef.changes; },
      usageRollbackLedger: this.usageRollbackLedger,
      usageCheckpointLedger: this.usageCheckpointLedger,
      usageLedger: this.usageLedger,
      closingSessions: this.closingSessions,
      closingInFlight: this.closingInFlight,
      undoingSessions: this.undoingSessions,
      compactingSessions: this.compactingSessions,
      worktreeOpsBusy: this.worktreeOpsBusy,
      retiredPromptMarks: this.retiredPromptMarks,
      recoveredChangeSessions: this.recoveredChangeSessions,
      queueCoordinator: this.queueCoordinator,
      scanSettle: this.scanSettle,
      getTarget: () => this.target,
      require: (sessionId) => this.require(sessionId),
      policyOf: (meta) => this.policyOf(meta),
      effectiveWorkspaceRoots: (meta) => this.effectiveWorkspaceRoots(meta),
      makeScratchDir: (id) => this.makeScratchDir(id),
      forkWindowFor: (engine, modelId, persisted) => this.forkWindowFor(engine, modelId, persisted),
      nativeHandover: (codec, dir, model, history, preset) =>
        this.nativeHandover(codec, dir, model, history, preset),
      startRuntime: (s) => this.startRuntime(s),
      ensureRuntime: (s) => this.ensureRuntime(s),
      trackStarting: (s, p) => this.trackStarting(s, p),
      saveMessages: (sessionId, messages) => this.saveMessages(sessionId, messages),
      getMessages: (sessionId) => this.getMessages(sessionId),
      messagesFile: (sessionId) => this.messagesFile(sessionId),
      isDispatching: (sessionId) => this.isDispatching(sessionId),
      raceActiveForHost: (sessionId) => this.raceActiveForHost(sessionId),
      cancelTurnRetry: (sessionId, reason, emit) => this.cancelTurnRetry(sessionId, reason, emit),
      checkpointInFlightUsage: (sessionId, adapter) => this.checkpointInFlightUsage(sessionId, adapter),
      markRetiredEpoch: (s, epoch) => this.markRetiredEpoch(s, epoch),
      bumpAdapterEpoch: (s) => this.bumpAdapterEpoch(s),
      clearPendingSteerEcho: (sessionId) => this.clearPendingSteerEcho(sessionId),
      abortPendingDispatches: (sessionId) => this.abortPendingDispatches(sessionId),
      clearSubagentTranscriptCache: (sessionId) => this.clearSubagentTranscriptCache(sessionId),
      flushBackgroundUsage: (...args) => this.flushBackgroundUsage(...args),
      hasActiveDerived: (sessionId) => [...this.derivedActiveResolvers.values()].some((fn) => fn(sessionId)),
      isHandovering: (sessionId) => this.agyRecovery.isHandovering(sessionId),
      closeOrderingSession: (sessionId) => this.turnOrdering.closeSession(sessionId),
      resetEngineBgTasks: (s) => this.resetEngineBgTasks(s),
      releaseBuiltinMcpSession: (sessionId) => releaseBuiltinMcpSession(this.builtinMcpProviders.values(), sessionId),
      emitLocal: (sessionId, event) => this.emitLocal(sessionId, event),
      onSessionClosed: (sessionId) => {
        this.eventRouter.domainEvents.emitSessionClosed(sessionId);
        this.onSessionClosed?.(sessionId);
      },
      pruneSubagentApplyPending: (sessionId) => this.pruneSubagentApplyPending(sessionId),
      onSessionDeletedState: (sessionId, deletedMeta) => this.onSessionDeletedState(sessionId, deletedMeta),
      usageRows: (...args) => this.usageRows(...args),
      dropUsageRowCacheEntry: (sessionId) => this.usageLedgerCoordinator.dropCacheEntry(sessionId),
      dropSearchIndex: (sessionId) => this.dropSearchIndex(sessionId),
      flushBatchNow: () => this.flushBatchNow(),
      replaySeedBudgetForSync: (sessionId) => this.replaySeedBudgetForSync(sessionId),
      queueSeedDocumentUpgrade: (sessionId, expectedSeed) => this.queueSeedDocumentUpgrade(sessionId, expectedSeed),
      forward: (sessionId, event) => this.forward(sessionId, event),
      notifyMetasChanged: () => this.notifyMetasChanged(),
      persistMetas: () => this.persistMetas(),
      prepareRaceContextHandover: (snapshot, engine, modelId, cwd, agentPreset) =>
        this.prepareRaceContextHandover(snapshot, engine, modelId, cwd, agentPreset),
      forgetSessionRuntimeStateOnClose: (sessionId) => this.forgetSessionRuntimeStateOnClose(sessionId),
      isCancelling: (id) => (this.steerCancelInFlight.get(id)?.refs ?? 0) > 0 || this.userStopPending.has(id),
      resetSessionMetaOnUndo: (sessionId) => {
        this.goalClocks.delete(sessionId);
        if (this.goalStatus.delete(sessionId)) this.forward(sessionId, { type: 'goal.update', goal: null });
        this.swarmCoordinator.onUndo(sessionId);
      },
      refreshSwarmSnapshot: (id, o) => this.refreshSwarmSnapshot(id, o),
    });

    this.loadPersistedMetas();
    this.offAgySlotInvalidated = this.agyRecovery.onSlotInvalidated((slot, reason) => {
      void this.runtimeLifecycle.reconcileInvalidatedAntigravitySlot(slot, reason);
    });
    void this.runtimeLifecycle.reconcileUnavailableAntigravitySlots();
    this.loadUsageRowCache();
    this.scheduleWarmupUsageRowCache();
    this.idleAdapterSweep = setInterval(() => {
      this.sweepIdleAdapters();
      this.evaluateLongSilenceInvariants();
      // 常驻预算兜底（放在 sweepIdleAdapters 之外：它内部有 idle.length===0 早退，
      // 而绝大多数无 adapter 的会话恰恰不在 idle 里 —— 放里面等于永不执行）。
      // 用**收敛式**闸：读路径只淘汰干净会话后，脏会话全靠这里回收，而旧版
      // 每 tick 只淘汰 1 个 → 积压可停留数百 MB～GB（审核主要项 M1）。
      void this.messageStore.enforceResidentCapFully().catch(() => undefined);
    }, this.ADAPTER_SWEEP_INTERVAL_MS);
    this.idleAdapterSweep.unref?.();
    this.usageCheckpointSweep = setInterval(() => this.sweepUsageCheckpoints(), this.USAGE_CHECKPOINT_SWEEP_MS);
    this.usageCheckpointSweep.unref?.();
    // kimi 引擎原生信任桥（KAP REST）：trustService 统一卡口经此读写 kimi home
    // 的 workspace-trust 记录（ACP 每次新进程启动读同一记录，两个通道一并覆盖）。
    trustService.setKimiTrustBridge({
      check: (cwd) => this.kimiTrustCheck(cwd),
      confirm: (cwd) => this.kimiTrustConfirm(cwd),
    });
    this.sweepWorktreeWorkspaceEntities();
    // ShadowGit host 晚绑定；维护时复核会话目录可读。
    this.shadowGuard = new ShadowGitGuard({
      listSessions: () => [...this.sessions.values()].map((s) => ({ id: s.meta.id, cwd: s.meta.cwd })),
      sessionCatalogReady: () => sessionCatalogReadyFromFile(this.metaFile),
      forward: (sessionId, event) => this.forward(sessionId, event),
      sweepShadow: (liveRoots, opts) => this.changes.sweepShadow(liveRoots, opts),
      gcShadow: (root, keepSessionIds) => this.changes.gcShadow(root, keepSessionIds),
      userDataDir: () => app.getPath('userData'),
      emitShadowEvent: (ev) => shadowEventBus.emitEvent(ev),
    });
    // 影子 git 容量闸门：阈值同步 + 判拒会话公告（防整盘 cwd 把 userData 所在盘塞满）。
    // settings 无订阅机制，阈值运行期改动最迟下次启动生效。
    this.changes.setLimits(this.settings.get().shadowGit);
    this.changes.onShadowRefused = (root, refusal) => this.shadowGuard.publishRefusal(root, refusal);
    this.changes.onShadowRecovered = (root) => this.shadowGuard.clearRefusal(root);
  }

  /** 生命周期策略唯一入口：按 raceId/sidechat 改变语义的判断一律经此，禁止内联散落。
   *  语义见 `@shared/sessionPolicy`；赛马业务（结果卡/家族写入/用量归并计算）不走这里。 */
  private policyOf(meta: Pick<SessionMeta, 'raceId' | 'sidechat' | 'derivedKind'>): SessionPolicy {
    return sessionPolicyFor(meta);
  }

  /** 共享 server 引擎的全局子代理配置接线（组合根调用一次，早于任何 spawn）。 */
  attachHostConfigProviders(): void {
    this.subagentCoordinator.attachHostConfigProviders();
  }

  /** 启动清扫：旧版本曾把隔离会话的 worktree 检出路径（userData/worktrees/...） 持久化为工作区实体且只增不减。 */
  private sweepWorktreeWorkspaceEntities(): void {
    this.worktreeCoordinator.sweepWorktreeWorkspaceEntities();
  }

  /** 启动期残留自动 stash 扫描（只读）：崩溃/强杀/断电若落在自动 stash 通道的 */
  async sweepStashResidues(): Promise<void> {
    return this.worktreeCoordinator.sweepStashResidues();
  }

  /** 启动期孤儿隔离检出扫描（契约 367，只读 + 通知中心点名，**绝不自动删**） */
  async sweepOrphanedCheckouts(): Promise<void> {
    return this.worktreeCoordinator.sweepOrphanedCheckouts();
  }

  // ---------------------------------------------------------- workspaceTrust（kimi 桥）

  private async kimiTrustApi<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const home = kimiHomeDir();
    const info = await this.kapHost.ensure(home);
    const res = await fetch(`${info.origin}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const env = (await res.json()) as { code: number; msg?: string; data?: T };
    if (!res.ok || env.code !== 0) {
      throw new Error(`KAP ${method} ${path} → ${res.status}/${env.code}${env.msg ? ` ${env.msg}` : ''}`);
    }
    return env.data as T;
  }

  private async kimiTrustCheck(cwd: string): Promise<boolean | undefined> {
    const list = await this.kimiTrustApi<{ items?: Array<{ id: string; root: string }> }>('GET', '/workspaces');
    const key = dirKey(cwd);
    const hit = (list.items ?? []).find((w) => dirKey(w.root) === key);
    // 未注册过的目录不可能有信任记录；check 不做注册副作用
    if (!hit) return false;
    const t = await this.kimiTrustApi<{ trusted: boolean }>('GET', `/workspaces/${encodeURIComponent(hit.id)}/trust`);
    return !!t?.trusted;
  }

  private async kimiTrustConfirm(cwd: string): Promise<void> {
    const key = dirKey(cwd);
    const list = await this.kimiTrustApi<{ items?: Array<{ id: string; root: string }> }>('GET', '/workspaces');
    const hit = (list.items ?? []).find((w) => dirKey(w.root) === key);
    const id = hit?.id ?? (await this.kimiTrustApi<{ id: string }>('POST', '/workspaces', { root: cwd })).id;
    await this.kimiTrustApi('POST', `/workspaces/${encodeURIComponent(id)}/trust`);
  }

  /** Renderer webContents that receives engine events. */
  attach(target: WebContents): void {
    this.target = target;
    this.pushAllOutboxSnapshots();
    this.queueCoordinator.onHostAttached();
  }

  private pushOutboxSnapshot(sessionId: string, items: QueuedMessage[]): void {
    const t = this.target as (WebContents & { isDestroyed?: () => boolean }) | undefined;
    if (!t || t.isDestroyed?.()) return;
    t.send(IPC.outboxSnapshot, sessionId, items);
  }

  private pushAllOutboxSnapshots(): void {
    const t = this.target as (WebContents & { isDestroyed?: () => boolean }) | undefined;
    if (!t || t.isDestroyed?.()) return;
    for (const [sessionId, items] of Object.entries(this.outbox.snapshot())) {
      t.send(IPC.outboxSnapshot, sessionId, items);
    }
  }

  outboxSnapshot(): Record<string, QueuedMessage[]> {
    return this.outbox.snapshot();
  }

  outboxList(sessionId: string): QueuedMessage[] {
    return this.outbox.get(sessionId);
  }

  outboxEnqueue(req: OutboxEnqueueInput): OutboxMutationResult {
    return this.queueCoordinator.enqueue(req);
  }

  outboxRemove(sessionId: string, itemId: string): OutboxMutationResult {
    return this.queueCoordinator.remove(sessionId, itemId);
  }

  outboxMove(sessionId: string, itemId: string, direction: OutboxMoveDirection): OutboxMutationResult {
    return this.queueCoordinator.move(sessionId, itemId, direction);
  }

  outboxSteer(sessionId: string, itemId: string): Promise<OutboxMutationResult> {
    return this.queueCoordinator.steerQueued(sessionId, itemId);
  }

  outboxCancelSteer(sessionId: string, itemId: string): Promise<OutboxMutationResult> {
    return this.queueCoordinator.cancelSteerQueued(sessionId, itemId);
  }

  outboxReplaceAll(next: Record<string, QueuedMessage[]>): void {
    this.outbox.replaceAll(next);
  }

  commandIdForTurn(sessionId: string, turnId: number, producerEpoch?: number): string | undefined {
    const epoch = producerEpoch ?? this.sessions.get(sessionId)?.adapterEpoch ?? 0;
    return this.commandCausality.commandIdForTurn(sessionId, epoch, turnId);
  }

  onCommandSettled(commandId: string, listener: (settlement: CommandSettlement) => void): () => void {
    return this.commandCausality.onSettled(commandId, listener);
  }

  /** N 路内置 MCP 工具提供方（browser / computer / 未来通用 MCP 服务）；key 为 provider.id。 */
  private readonly builtinMcpProviders = new Map<string, BuiltinMcpProvider>();
  /** 前缀路由式审批应答器（browser: / computer: / 宿主转发前缀，不进引擎）。 */
  private readonly permissionRouter = new PermissionRouter();
  private readonly subagentCancelHandlers = new Map<
    string,
    (subagentId: string, sessionId: string) => Promise<boolean> | boolean
  >();
  /** 遗留单槽审批应答拦截器（保持向后兼容，优先于前缀路由器或与其协同）。 */
  private permissionInterceptor: PermissionHandler | undefined;
  /** 注册通用内置 MCP 提供方（按 provider.id 去重），返回取消函数。 */
  registerBuiltinMcpProvider(provider: BuiltinMcpProvider): () => void {
    this.builtinMcpProviders.set(provider.id, provider);
    return () => {
      if (this.builtinMcpProviders.get(provider.id) === provider) this.builtinMcpProviders.delete(provider.id);
    };
  }

  setBrowserTools(provider: BrowserToolProvider | undefined): void {
    if (!provider) this.builtinMcpProviders.delete('browser');
    else this.registerBuiltinMcpProvider(adaptLegacyToolProvider('browser', 'browser', provider, (ctx) => ctx.settings.browserUse.enabled));
  }

  setComputerTools(provider: ComputerToolProvider | undefined): void {
    if (!provider) this.builtinMcpProviders.delete('computer');
    else this.registerBuiltinMcpProvider(adaptLegacyToolProvider('computer', 'computer', provider, (ctx) => ctx.settings.computerUse));
  }

  /** 按宿主会话查其发起的全部赛马的角色会话 id（sessionUsageCost 赛马归并用）。
   *  注入而非直接依赖 RaceManager —— 依赖方向是 RaceManager → SessionManager，
   *  反向直接引用会成环；index.ts 在两者都构造完成后装配。 */
  private raceRoleSessionsOf: (parentSessionId: string) => string[] = () => [];
  private readonly derivedSessionResolvers = new Map<string, (parentSessionId: string) => string[]>();
  private readonly derivedUsageResolvers = new Map<string, (parentSessionId: string) => DerivedUsageSnapshot[]>();
  private readonly derivedActiveResolvers = new Map<string, (parentSessionId: string) => boolean>();
  private readonly derivedFamilyResolvers = new Map<string, () => SessionFamilyNode[]>();

  setRaceRoleSessionsResolver(resolver: (parentSessionId: string) => string[]): void {
    this.raceRoleSessionsOf = resolver;
  }

  /** 注册派生子会话解析器（用量归并到宿主对话总账），返回取消函数。 */
  registerDerivedSessionsResolver(
    kind: string,
    resolver: (parentSessionId: string) => string[],
  ): () => void {
    this.derivedSessionResolvers.set(kind, resolver);
    return () => {
      if (this.derivedSessionResolvers.get(kind) === resolver) this.derivedSessionResolvers.delete(kind);
    };
  }

  /** 注册已删派生子会话的持久化用量快照提供者（子会话销毁后仍保留总账归并）。 */
  registerDerivedUsageResolver(
    kind: string,
    resolver: (parentSessionId: string) => DerivedUsageSnapshot[],
  ): () => void {
    this.derivedUsageResolvers.set(kind, resolver);
    return () => {
      if (this.derivedUsageResolvers.get(kind) === resolver) this.derivedUsageResolvers.delete(kind);
    };
  }

  /** 注册宿主在途派生任务判定器（归档前拦截在跑子代理）。 */
  registerDerivedActiveResolver(kind: string, resolver: (parentSessionId: string) => boolean): () => void {
    this.derivedActiveResolvers.set(kind, resolver);
    return () => {
      if (this.derivedActiveResolvers.get(kind) === resolver) this.derivedActiveResolvers.delete(kind);
    };
  }

  /** 注册派生任务虚拟家族节点提供器（排序期冒泡，不改写宿主 updatedAt）。 */
  registerDerivedFamilyResolver(kind: string, resolver: () => SessionFamilyNode[]): () => void {
    this.derivedFamilyResolvers.set(kind, resolver);
    return () => {
      if (this.derivedFamilyResolvers.get(kind) === resolver) this.derivedFamilyResolvers.delete(kind);
    };
  }

  /** 计算全量家族时间戳（真实会话 ∪ 派生虚拟节点，防遗漏已释放派生任务）。 */
  derivedFamilyTimestamps(metas: readonly SessionMeta[]): Map<string, number> {
    if (this.derivedFamilyResolvers.size === 0) return computeFamilyTimestamps([...metas]);
    const nodes: SessionFamilyNode[] = [...metas];
    for (const resolve of this.derivedFamilyResolvers.values()) nodes.push(...resolve());
    return computeFamilyTimestamps(nodes);
  }

  registerPermissionHandler(prefix: string, handler: PermissionHandler): () => void {
    return this.permissionRouter.register(prefix, handler);
  }

  registerSubagentCancelHandler(
    prefix: string,
    handler: (subagentId: string, sessionId: string) => Promise<boolean> | boolean,
  ): () => void {
    this.subagentCancelHandlers.set(prefix, handler);
    return () => {
      if (this.subagentCancelHandlers.get(prefix) === handler) {
        this.subagentCancelHandlers.delete(prefix);
      }
    };
  }

  private dispatchHostSubagentCancel(subagentId: string, sessionId: string): Promise<boolean> | undefined {
    for (const [prefix, handler] of this.subagentCancelHandlers) {
      if (subagentId.startsWith(prefix)) {
        return Promise.resolve(handler(subagentId, sessionId));
      }
    }
    return undefined;
  }

  /** 按 raceId 取赛马权威终局态（加载期收敛对齐赛马结果卡用）。
   *  与 {@link setRaceRoleSessionsResolver} 同因注入：依赖方向是
   *  RaceManager → SessionManager，反向直接引用会成环。惰性求值（每次收敛
   *  现调），RaceManager 侧是纯内存查表，无额外读盘。 */
  private raceById: (raceId: string) => RaceGroup | undefined = () => undefined;

  setRaceLookup(lookup: (raceId: string) => RaceGroup | undefined): void {
    this.raceById = lookup;
  }

  /** 该会话名下是否有**进行中**的赛马（宿主归档闸口用）。同因注入：
   *  依赖方向是 RaceManager → SessionManager，反向直接引用会成环。
   *  惰性求值（每次归档现调），RaceManager 侧是纯内存查表。 */
  private raceActiveForHost: (sessionId: string) => boolean = () => false;

  setRaceActiveResolver(resolver: (sessionId: string) => boolean): void {
    this.raceActiveForHost = resolver;
  }

  /** 文档附件处理计划：nativeExtensions = 可直接走引擎原生通道的扩展名 */
  private documentPlan(s: LiveSession): {
    nativeExtensions: Set<string>;
    forcedExtractExtensions: Set<string>;
  } {
    return this.promptCoordinator.documentPlan(s);
  }

  /** 过滤掉「本可原生发送、但策略判定改本地提取」的文档附件。 */
  private withoutForcedExtractedDocuments(
    attachments: string[] | undefined,
    forcedExtractExtensions: ReadonlySet<string>,
  ): string[] | undefined {
    return this.promptCoordinator.withoutForcedExtractedDocuments(attachments, forcedExtractExtensions);
  }

  setPermissionInterceptor(fn: PermissionHandler | undefined): void {
    this.permissionInterceptor = fn;
  }

  /** 全量会话列表（含 sidechat/赛马角色会话）。按家族时间戳降序：子分支的活动
   *  在排序期冒泡到根（computeFamilyTimestamps，宇宙取全量会话），父级自身
   *  updatedAt 保持真实 —— 展示时间与排序解耦。 */
  list(): SessionMeta[] {
    const metas = [...this.sessions.values()].map((s) => s.meta);
    const familyTimes = this.derivedFamilyTimestamps(metas);
    return metas.sort((a, b) => (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt));
  }

  /** 广播口径的会话列表（剥掉 contextSeed；落盘不受影响 —— 见
   *  projectMetasForBroadcast 里「为什么只剥广播不剥落盘」）。 */
  listForBroadcast(): SessionMeta[] {
    return projectMetasForBroadcast(this.list());
  }

  /** 切引擎交接的瞬时回执（只读；缺席 = undefined，调用方回落自身推算）。
   *  返回浅拷贝，防调用方改到内部台账。 */
  handoverReceipt(sessionId: string): EngineHandoverReceipt | undefined {
    const r = this.handoverReceipts.get(sessionId);
    return r ? { ...r } : undefined;
  }

  /** 赛马完整历史的交接准备：复用切引擎的窗口与 codec 流程，不创建额外交付会话。 */
  async prepareRaceContextHandover(
    snapshot: import('@shared/raceContext').RaceContextSnapshot,
    engine: EngineId,
    modelId: string,
    cwd: string,
    agentPreset?: string,
  ): Promise<import('@shared/raceContext').RaceSessionHandover> {
    return this.switchCoordinator.prepareRaceContextHandover(snapshot, engine, modelId, cwd, agentPreset);
  }

  async create(req: SessionCreateRequest): Promise<SessionMeta> {
    return this.lifecycleOpsCoordinator.create(req);
  }

  /** 主进程赛马角色专用：快照不进入 SessionCreateRequest/IPC，渲染层无法伪造历史。 */
  async createRaceRole(req: SessionCreateRequest, snapshot?: import('@shared/raceContext').RaceContextSnapshot): Promise<SessionMeta> {
    return this.lifecycleOpsCoordinator.createRaceRole(req, snapshot);
  }

  /** prompt 投递在途计数（同会话可能并发：cron 与用户同时发送等）——
   *  0↔1 跳变时才推事件，防并发路数互相提前清除。 */
  private readonly dispatchingCount = new Map<string, number>();

  /** worktree 写操作（合流/迁移）占用中的会话——执行期 prompt/steer 拒绝、
   *  cron 视忙排队、共享同一检出的其它会话写操作与提问同拒。防止 AI 回合
   *  在检出里写文件撞上 cleanup 强删（未提交工作丢失），及双端同时触发的
   *  重入（双重 cleanup/双重热重启）。 */
  private readonly worktreeOpsBusy = new Set<string>();

  /** 尚未真正交到引擎的投递取消控制器（sessionId → controllers）。
   *  prompt 的引擎启动/斜杠路由展开/文档提取、steer 的文档提取都属于
   *  「投递在途」——用户点输入框中止时这些阶段没有引擎回合可 interrupt，
   *  必须由本表直接叫停；
   *  一旦内容已发给 adapter（markPromptDispatched / steer 出口）即摘除，
   *  交回 adapter.cancel 的回合中断路径。 */
  private readonly pendingDispatchAborts = new Map<string, Set<AbortController>>();

  /** 用户中止待盖章账本（sessionId）：cancel() 真正把中断发给 adapter 时记账，
   *  该回合的 turn.ended 到达时统一打 userStopped 标记并消账。引擎未必把中止
   *  收尾映射为 cancelled/interrupted（claude 在异步子代理挂起窗/注入回合被
   *  interrupt 会按 end_turn/background 收尾），且手机端 RPC 中止不进渲染层
   *  stopRequested 账本 —— 队列扣留必须以本盖章为准。turn.started 清陈旧账
   * （空窗停止/回合已自然结束才记账的竞态），防误伤后续正常回合。 */
  private readonly userStopPending = new Set<string>();

  private dispatchingBegin(sessionId: string): void {
    this.promptCoordinator.dispatchingBegin(sessionId);
  }

  private dispatchingEnd(sessionId: string): void {
    this.promptCoordinator.dispatchingEnd(sessionId);
  }

  /** 在途投递的**判别元数据**（ctrl → 这条投递是谁）：`aborting pending
   *  dispatch(es)` 只记 count 时，排查「幽灵提问」只能靠 mark 时间戳反推是
   *  哪条消息被中止（2026-10-01 实测：判定窗口仅 617ms）。带上 userMessageId
   *  后，一次中止能直接点名到具体消息。 */
  private readonly pendingDispatchMeta = new Map<AbortController, { userMessageId?: string; kind: 'prompt' | 'steer' | 'goal' }>();

  /** 叫停该会话所有「尚未交到引擎」的投递（prompt/steer 的转写期）；
   *  返回是否确有在途投递。 */
  private abortPendingDispatches(sessionId: string): boolean {
    return this.promptCoordinator.abortPendingDispatches(sessionId);
  }

  /** best-effort 提问 mark 快照：独立超时 + 会话删除/undo 后丢弃迟到结果。 */
  private markPromptBestEffort(
    sessionId: string,
    root: string,
    messageId: string,
    signal: AbortSignal,
    shareRunningTurn = false,
  ): Promise<void> {
    return this.promptCoordinator.markPromptBestEffort(sessionId, root, messageId, signal, shareRunningTurn);
  }

  /** 清掉定时器与登记态；emit=true 时同步一条 turn.retry.cancelled 给渲染层。 */
  private cancelTurnRetry(sessionId: string, reason: RetryCancelReason, emit = true): void {
    this.eventRouter.cancelTurnRetry(sessionId, reason, emit);
  }

  /** 渲染层「取消自动重试」按钮：waiting 只清定时器；running 顺带中断当前重试回合。 */
  cancelAutoRetry(sessionId: string): void {
    this.eventRouter.cancelAutoRetry(sessionId);
  }

  /** 只读查询：该会话现存的链实例（未起过链/已结清并删表 → undefined），**不创建**。 */
  /** 该会话的重试链实例（无链 → undefined）。**只读诊断接缝**：返回的是内核对象本身，
   *  仅供测试/诊断查询 `get()`，生产写操作一律走下面的具名方法（cancel/fail/fire）。
   *  公开而非 private：既有单测需要强制 running 相位时用 `chain.begin(retryId)`（真实
   *  API），私有字段直读正是 G6 要消灭的旁路。 */
  retryChainFor(sessionId: string): RetryChain | undefined {
    return this.eventRouter.retryChainFor(sessionId);
  }

  /** 当前会话的重试链记录（无链/已结清 → undefined）；只读。 */
  private turnRetryOf(sessionId: string): RetryRecord | undefined {
    return this.eventRouter.turnRetryOf(sessionId);
  }

  /** 取该会话的重试链，首次起链时按 sessionId 绑定钩子懒创建。 */
  private ensureRetryChain(sessionId: string): RetryChain {
    return this.eventRouter.ensureRetryChain(sessionId);
  }

  private async fireTurnRetry(sessionId: string): Promise<void> {
    return this.eventRouter.fireTurnRetry(sessionId);
  }

  /** turn.ended 到达时推进重试状态机；只补发 retry 事件，不拦截原事件。 */
  private handleTurnEndedRetry(sessionId: string, event: Extract<EngineEvent, { type: 'turn.ended' }>): void {
    this.eventRouter.handleTurnEndedRetry(sessionId, event);
  }

  /** 投递在途事件包装：cron/赛马/回退重放等主进程来源的 prompt 没有渲染层 */
  async prompt(
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    userMessageId?: string,
    origin: PromptOrigin = 'user',
    /** 渲染层组装的完整用户消息字段（选区魔法贴/网页调试卡/赛马结果卡）——主进程据此把
     *  用户消息落库（渲染层不再负责落盘）。 */
    userMsgExtras?: { selections?: ChatSelection[]; webDebugCard?: WebDebugCard; raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult']; displayText?: string },
    ack?: 'dispatch',
    skipAccountRecoveryWait = false,
    commandId?: string,
    onAccepted?: () => void,
  ): Promise<PromptDeliveryResult> {
    return this.promptCoordinator.prompt(
      sessionId,
      text,
      attachments,
      effort,
      userMessageId,
      origin,
      userMsgExtras,
      ack,
      skipAccountRecoveryWait,
      commandId,
      onAccepted,
    );
  }

  private async promptInner(
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    effort: string | undefined,
    userMessageId: string | undefined,
    origin: PromptOrigin,
    signal: AbortSignal,
    markDispatched: () => void,
    userMsgExtras?: {
      selections?: ChatSelection[];
      webDebugCard?: WebDebugCard;
      raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult'];
      displayText?: string;
    },
    /** 投递阶段账本（由 prompt() 持有）：落库点回报「已落库」、各等待段回报阶段，
     *  供中止分支区分「从未落库」与「已落库未送达」。 */
    dispatchState?: { markPersisted: () => void; setPhase: (p: 'marking') => void },
  ): Promise<void> {
    return this.promptCoordinator.promptInner(sessionId, text, attachments, effort, userMessageId, origin, signal, markDispatched, userMsgExtras, dispatchState);
  }

  /** Lazily revive the engine process for sessions closed by app restart. */
  private ensureRuntime(s: LiveSession): Promise<void> {
    return this.runtimeLifecycle.ensureRuntime(s);
  }

  /** Wait briefly for an async dispose on a suspended adapter. */
  private awaitAdapterDisposal(sessionId: string): Promise<void> {
    return this.runtimeLifecycle.awaitAdapterDisposal(sessionId);
  }

  /** Spawn + 握手；create（后台）与 ensureRuntime（懒唤醒）共用。 */
  private noteAdapterUse(s: LiveSession): void {
    this.runtimeLifecycle.noteAdapterUse(s);
  }

  /** Registers an in-flight startRuntime promise; only the registrar's own */
  private trackStarting(s: LiveSession, p: Promise<void>): Promise<void> {
    return this.runtimeLifecycle.trackStarting(s, p);
  }

  private async startRuntime(s: LiveSession): Promise<void> {
    return this.runtimeLifecycle.startRuntime(s);
  }

  /** @param healBudget 本次启动链上还剩几次「模型失效自愈」机会。 */
  private async startRuntimeInner(s: LiveSession, healBudget = 1): Promise<void> {
    return this.runtimeLifecycle.startRuntimeInner(s, healBudget);
  }

  /** 登记「该事件世代已预期消亡」：换代后的残留帧只 debug/计数，不刷 WARN。
   *  幂等；会话对象随 delete 一并回收，无需额外清理。 */
  private markRetiredEpoch(s: LiveSession, epoch: number = s.adapterEpoch ?? 0): void {
    this.runtimeLifecycle.markRetiredEpoch(s, epoch);
  }

  /** *摘引用但不推进 epoch**：rehome 等「会话仍存活、旧回合终态仍须广播」的 路径专用（契约 210）。 */
  private retireAdapter(s: LiveSession): FacetedEngineAdapter | undefined {
    return this.runtimeLifecycle.retireAdapter(s);
  }

  /** 推进事件世代（与 `retireAdapter` 配对；摘引用与 bump 分开是为了让 rehome
   *  的 dispose 窗口内旧终态仍可见）。 */
  private bumpAdapterEpoch(s: LiveSession): number {
    return this.runtimeLifecycle.bumpAdapterEpoch(s);
  }

  /** 当前活跃或最近回合的 turnId（宿主注入 `tool.upsert` 归属用）。 */
  currentTurnId(sessionId: string): number {
    return this.activeTurnIdForCancel(sessionId);
  }

  private activeTurnIdForCancel(sessionId: string): number {
    return this.inFlightTurn.get(sessionId)?.turnId ?? this.maxSessionTurnId.get(sessionId) ?? 0;
  }

  private retireCancelQuiescenceAdapter(sessionId: string, turnId: number, epoch: number): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const adapter = this.retireAdapter(s);
    this.onEngineEvent(sessionId, {
      type: 'turn.ended',
      turnId,
      stopReason: 'cancelled',
      userStopped: true,
    }, epoch);
    this.bumpAdapterEpoch(s);
    void adapter?.dispose().catch(() => undefined);
  }

  /** 摘除当前适配器引用并**同步推进事件世代**：这是「旧代消亡」的唯一正确姿势。 */
  private detachAdapter(s: LiveSession): FacetedEngineAdapter | undefined {
    return this.runtimeLifecycle.detachAdapter(s);
  }

  /** cwd 绑死引擎：用户显式换 cwd 前若 engineSessionCwd 缺省，先钉在旧 cwd 上 —— */
  private pinEngineSessionCwd(s: LiveSession): void {
    this.runtimeLifecycle.pinEngineSessionCwd(s);
  }

  /** 会话是否运行在应用自管的 scratch 目录（纯聊天会话；含其 fork 继承父会话 scratch 目录的情况）。 */
  private isScratchChatDir(meta: SessionMeta): boolean {
    return this.runtimeLifecycle.isScratchChatDir(meta);
  }

  /** 判断一个已存在的 adapter 是否可以安全挂起。 */
  private canSuspendAdapter(s: LiveSession): boolean {
    return this.runtimeLifecycle.canSuspendAdapter(s);
  }

  /** 空闲 adapter 的 LRU + TTL 收口。 */
  private sweepIdleAdapters(): void {
    this.runtimeLifecycle.sweepIdleAdapters();
  }

  /** 挂起单个会话的引擎进程（dispose adapter，保留 engineSessionId 与磁盘历史， 下次发送懒唤醒并按原会话续接）。 */
  private suspendAdapter(s: LiveSession, reason: string): void {
    this.runtimeLifecycle.suspendAdapter(s, reason);
  }

  /** 引擎 → 待生效的子代理配置变更（会话级：codex/omp）。
   *  spawn 级配置（--config / -c agents.*）只在进程启动时读入，所以「让改动
   *  生效」= 让当前进程结束：空闲时立即挂起（下次发送懒唤醒，原生续接不丢
   *  上下文），在执行中则留着，等该引擎回到空闲再挂起。 */
  private readonly subagentApplyPending = new Map<EngineId, Set<string>>();

  /** 共享 server 引擎（opencode/kimi）的待生效标记：全局作用域，改一份影响该
   *  引擎全部会话，所以要等**该引擎任一会话都不在跑**才允许重启 server。 */
  private readonly sharedSubagentApplyPending = new Set<EngineId>();
  /** 各引擎最近一次下发的证据档（ack = 引擎回执 / assumed = 只算已投递）。
   *  由适配器的 subagents.update 事件写入（SSOT 在主进程），随 apply 状态一起推送。 */
  private readonly subagentEvidence = new Map<EngineId, 'ack' | 'assumed'>();

  /** 标记子代理配置「待生效」。 */
  private markSubagentApplyPending(engine: EngineId, onlySessionId?: string): void {
    this.subagentCoordinator.markSubagentApplyPending(engine, onlySessionId);
  }

  /** 该引擎是否所有会话都可安全停 engine（共享 server 重启的前置条件）。 */
  private engineFullyIdle(engine: EngineId): boolean {
    return this.subagentCoordinator.engineFullyIdle(engine);
  }

  /** 该引擎当前「挡着共享 server 换代」的会话数（一条真源：既做换代判据， 也做 UI 报数）。 */
  private engineBusySessions(engine: EngineId): number {
    return this.subagentCoordinator.engineBusySessions(engine);
  }

  /** 共享 server 引擎：全引擎空闲时重启 server 让新配置生效（引擎侧会话
   *  持久化 + adapter 懒重连，重启无损）。忙则留待 idle 事件再试。 */
  private flushSharedSubagentApply(engine: EngineId): void {
    this.subagentCoordinator.flushSharedSubagentApply(engine);
  }

  /** 尽力让待生效配置落地：能挂起的立刻挂起，剩下的留到空闲（sweep / 回合收尾 会再次调用）。 */
  private flushSubagentApplyPending(engine: EngineId): void {
    this.subagentCoordinator.flushSubagentApplyPending(engine);
  }

  /** 生效进度推送出口（注册见 index.ts：同时转发渲染层与在线手机端）。
   *  pending=0 表示该引擎已无待生效会话（已挂起 / 已重启 / 本就空闲）。 */
  onSubagentApplyStatus: ((status: SubagentApplyStatus) => void) | undefined;

  /** 该引擎此刻是否「改得动但写不进对方进程」/「想清除但清不掉」： - `external`：kimi 复用用户自跑的 web 实例，且确实配了统一子代理模型 （inherit 时没有要写的东西，不算降级）。 */
  private subagentApplyDegradedFor(engine: EngineId): 'external' | 'residual' | undefined {
    return this.subagentCoordinator.subagentApplyDegradedFor(engine);
  }

  /** 单引擎生效状态的唯一计算点（推送与快照共用：分两处各算一套必然漂移）。 */
  private computeSubagentApplyStatus(engine: EngineId): SubagentApplyStatus {
    return this.subagentCoordinator.computeSubagentApplyStatus(engine);
  }

  private notifySubagentApply(engine: EngineId): void {
    this.subagentCoordinator.notifySubagentApply(engine);
  }

  /** 全量快照：**每个有子代理能力的引擎都出条目**（含 pending=0 的）。 */
  subagentApplyStatusSnapshot(): SubagentApplyStatus[] {
    return this.subagentCoordinator.subagentApplyStatusSnapshot();
  }

  /** 某会话此刻是否仍挡着「它自己的改动」生效（会话级引擎：codex/omp）。 */
  subagentApplyPendingFor(engine: EngineId, sessionId: string): boolean {
    return this.subagentCoordinator.subagentApplyPendingFor(engine, sessionId);
  }

  /** 渲染层重载（窗口重开 / did-finish-load）后回放待生效状态：pending 是主进程 */
  pushSubagentApplyStatus(): void {
    this.subagentCoordinator.pushSubagentApplyStatus();
  }

  /** 引擎回到空闲 / 回合收尾时的统一收口：会话级挂起 + 共享 server 重启
   *  + 排队中的引擎 CLI 升级（用户点了升级但当时有对话在跑）。 */
  private flushEngineSubagentApply(engine: EngineId): void {
    this.subagentCoordinator.flushEngineSubagentApply(engine);
  }

  /** 引擎 CLI 升级的排队收口钩子（组合根接线：flushQueuedEngineCliUpdate）。
   *  未接线时（单测/未启用）静默跳过。 */
  onEngineIdleForCliUpdate: ((engine: EngineId) => void) | undefined;

  /** 会话关闭/删除：从待生效集合摘除（进程都没了，无需再挂起），防 pending 计数虚高
   *  （设置页「N 个对话执行结束后自动生效」会一直挂着不收敛）。 */
  private pruneSubagentApplyPending(sessionId: string): void {
    this.subagentCoordinator.pruneSubagentApplyPending(sessionId);
  }

  /** 单独取消**运行中的后台子代理**（不打断主回合；只对实现了 `cancelSubagent` 的 适配器可用）。 */
  async cancelSubagents(
    sessionId: string,
    subagentIds: string[],
  ): Promise<{ cancelled: number; noop: number; failed: number }> {
    return this.promptCoordinator.cancelSubagents(sessionId, subagentIds);
  }

  async cancel(sessionId: string): Promise<CancelSessionResult> {
    return this.promptCoordinator.cancel(sessionId);
  }

  /** 预热：选中会话时提前唤醒引擎（已在跑则无操作）， 使模型/思考深度/命令等 models.update 事件即时就绪。 */
  async warmUp(sessionId: string): Promise<void> {
    return this.runtimeLifecycle.warmUp(sessionId);
  }

  /** 会话是否仍存在（含重启后懒恢复的「已持久化待唤醒」状态）。 */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** O(1) 元数据读取：高频赛马投影/派发不得用 list() 触发全量家族排序。 */
  metaOf(sessionId: string): SessionMeta | undefined {
    return this.sessions.get(sessionId)?.meta;
  }

  /** 会话是否已归档（归档 = 只读查看态，定时任务应暂停调度）。 */
  isArchived(sessionId: string): boolean {
    return !!this.sessions.get(sessionId)?.meta.archived;
  }

  /** 会话是否正在接收/执行消息 — cron 任务在对话里继续时跳过忙会话， 避免并发插话打断正在进行的回合。 */
  isSessionBusy(sessionId: string): boolean {
    return this.promptCoordinator.isSessionBusy(sessionId);
  }

  /** 自动发送会被安全门拦截的当前状态（running/awaiting；否则 null）。 */
  automatedPromptBlockingStatus(sessionId: string): 'running' | 'awaiting' | null {
    return this.promptCoordinator.automatedPromptBlockingStatus(sessionId);
  }

  pendingAccountRecovery(sessionId: string) {
    return this.agyRecovery.pendingOutcome(sessionId);
  }

  /**
   * Sidechat: fork an existing session into an independent branch.
   * Preferred path is the engine's native session/fork; kimi CLI 0.29.1
   * rejects it (-32601, scripts/probe-fork.mjs), so we fall back to a
   * fresh engine session seeded with the serialized parent history on
   * first prompt. Either way the full parent context is preserved (native
   * engineSessionId or contextSeed) and the folded history is copied into
   * the branch's message store so it survives restarts — but the branch
   * records forkSeedCount so SideChatPanel can hide that inherited history
   * and only render questions asked inside the branch (§4.8).
   */
  async fork(sessionId: string, opts?: { sidechat?: boolean }): Promise<SessionMeta> {
    return this.switchCoordinator.fork(sessionId, opts);
  }

  /**
   * sidechat 分支初始化（**唯一真源**）：plan 隔离 + 引擎默认思考档。
   *
   * 桌面 `openSidechat` 与手机 `sidechat.open` 都只经 `fork({sidechat:true})`
   * 建分支 —— 初始化必须在这里一次做完，两端只消费返回值。旧实现两处各抄一份
   * （且手机端还是 fork 之后补写），新增引擎/默认档时必然漂移。
   *
   * @returns 生效后的 meta（planMode / effort 为最终值）。
   */
  private async applySidechatDefaults(meta: SessionMeta): Promise<SessionMeta> {
    // codex：分支以 plan 模式硬隔离（其余引擎的 guard/none 形态见 @shared/sidechat）。
    // setPlanMode 内部按 planModeSupported 收敛并落盘，返回值即生效值。
    if (sidechatIsolation(meta.engine) === 'plan') {
      meta.planMode = await this.setPlanMode(meta.id, true);
    }
    // 分支思考档：本程序每引擎默认优先（与 create 同链）；未配置默认则沿用
    // fork 继承的父会话已选档（不动 meta，走引擎默认解析链）。
    const defaultEffort = this.settings.get().engineDefaults?.[meta.engine]?.effort;
    if (defaultEffort) this.setEffort(meta.id, defaultEffort);
    // 以会话表里的权威 meta 收口：将来 setPlanMode / setEffort 若改为返回新
    // 对象，这里也不会把旧值漏给调用端。
    return this.sessions.get(meta.id)?.meta ?? meta;
  }

  /** “换引擎继续聊”入口：同会话同目标引擎的并发请求汇合到同一个 promise。 */
  async forkToEngine(
    sessionId: string,
    engine: SessionMeta['engine'],
    opts?: EngineSwitchOptions,
  ): Promise<SessionMeta> {
    return this.switchCoordinator.forkToEngine(sessionId, engine, opts);
  }

  /** 切引擎的目标模型/思考档/preset 解析 —— **唯一真源**：`planEngineSwitch`（预检） */
  private resolveSwitchTarget(
    src: { meta: SessionMeta },
    engine: SessionMeta['engine'],
    opts?: EngineSwitchOptions,
  ): {
    engineChanged: boolean;
    targetModel: string;
    targetEffort: string | undefined;
    targetPreset: string | undefined;
    targetPermissionMode: PermissionMode;
  } {
    return this.switchCoordinator.resolveSwitchTarget(src, engine, opts);
  }

  /** 切引擎预检（纯测量）：**不建会话、不建 worktree、不写盘、不改 meta** —— 「拒绝/让用户决策」必须发生在任何副作用之前，所以双端先问这里再动手。 */
  async planEngineSwitch(
    sessionId: string,
    engine: SessionMeta['engine'],
    opts?: EngineSwitchOptions,
    /** 要不要算「正文全留」档的取舍（`EngineSwitchPlan.keepProseFit`）：**双端决策框要，
     *  内部调用不要**。它是 over 档唯一的重活（逐条量工具输出 + 一次真渲染，大历史实测
     *  数十到数百毫秒且占主进程），而 fork 侧与 cron 只用到 window/tier/turns/estTokens
     *  —— 顺手算一遍等于白付一次整份序列化的钱（fork 内再调一次）。
     *  它**只服务双端决策框**：台账/回执/公告读的都是 fork 时的真种子统计，与这里无关
     *  （cron 台账读 `handoverReceipt`，不是 plan）。 */
    needProseFit = true,
  ): Promise<EngineSwitchPlan> {
    return this.switchCoordinator.planEngineSwitch(sessionId, engine, opts, needProseFit);
  }

  /** 同 engine+model 的**已学窗口**（会话 meta 由引擎回合实报回填）。 */
  private knownContextWindowFor(
    engine: SessionMeta['engine'],
    modelId: string,
    /** 排除某会话（切模型桥接必须排除**自己**：setModel 已把 meta.modelId 改成
     *  新模型，而 meta.contextWindow 还是旧模型的值 —— 不排除就会把旧窗口当成
     *  新模型的「已学窗口」返回，A3 行条不消失 / 切小窗漏报超窗）。 */
    excludeSessionId?: string,
  ): number | undefined {
    return this.switchCoordinator.knownContextWindowFor(engine, modelId, excludeSessionId);
  }

  /** 目标引擎当前是否具备**可用**的原生交接 codec。 */
  private nativeHandoverCapable(
    engine: SessionMeta['engine'],
    targetModel: string,
    history: UnifiedMessage[],
  ): boolean {
    return this.switchCoordinator.nativeHandoverCapable(engine, targetModel, history);
  }

  /** over 档的出路测算：给出「正文全留、工具输出按预算回填」档的确切取舍 （保留几条完整输出、丢掉几条、是否另有整轮省略/硬截断）。 */
  private keepProseFitFor(plan: EngineSwitchPlan, history: UnifiedMessage[], engine: SessionMeta['engine']): { keepProseFit?: EngineSwitchFit } {
    return this.switchCoordinator.keepProseFitFor(plan, history, engine);
  }

  /** 原生交接（最高保真档）：把统一消息日志（IR）经目标引擎的 codec 合成为 */
  private nativeHandover(
    codec: NativeCodec,
    cwd: string,
    model: string,
    history: UnifiedMessage[],
    agentPreset?: string,
  ): { engineSessionId: string; chars: number; path: string; stats: NativeCodecStats } | undefined {
    return this.switchCoordinator.nativeHandover(codec, cwd, model, history, agentPreset);
  }

  /** **协议级**原生交接的延迟注入（只有 `inject` 没有 `encode` 的 codec）。 */
  private async injectPendingNativeHandover(s: LiveSession, adapter: FacetedEngineAdapter): Promise<void> {
    return this.switchCoordinator.injectPendingNativeHandover(s, adapter);
  }

  /** 撤掉 fork 时为协议级交接预写的回执（见 `forkToEngineInner` 的 pendingInject 分支）。 */
  private dropPendingHandoverReceipt(sessionId: string): void {
    this.switchCoordinator.dropPendingHandoverReceipt(sessionId);
  }

  /** 「引擎侧上下文降级 → 本地历史重播」的**如实披露**（双端同达：走 appendSystemNote → noteAppended → 手机端 refetch）。 */
  private async announceSeedDowngrade(
    sessionId: string,
    engine: SessionMeta['engine'],
    stats: SeedStats | undefined,
    budget: number | undefined,
  ): Promise<void> {
    return this.switchCoordinator.announceSeedDowngrade(sessionId, engine, stats, budget);
  }

  /** 「丢上下文→重播」的窗口感知预算（内存快照 → meta.contextWindow → 40k 地板）， 再按引擎收敛到 `handoverSeedBudget` 的单条投递上限。 */
  private replaySeedBudgetForSync(sessionId: string): number {
    return this.switchCoordinator.replaySeedBudgetForSync(sessionId);
  }

  /** 同上，但**多一路目录解析**（`resolveModelContextWindow`，带 2.5s 超时）——用于
   *  async 上下文（补种、undo）。超时/失败即回落同步两源，绝不阻塞主流程超过 2.5s。 */
  private async replaySeedBudgetFor(sessionId: string): Promise<number> {
    return this.switchCoordinator.replaySeedBudgetFor(sessionId);
  }

  /** fork 的**窗口解析**（决策 B，2026-09-27；2026-10-02 改为返回窗口本身而非预算）： **优先持久化窗口** → 目录解析（带超时） → undefined（诚实未知）。 */
  private async forkWindowFor(engine: SessionMeta['engine'], modelId: string, persisted?: number): Promise<number | undefined> {
    return this.switchCoordinator.forkWindowFor(engine, modelId, persisted);
  }

  /** 把「种子文档升级」登记为 `seedInflight`：紧接着的 prompt 会 await 它（M2 的 「错误卡后立刻重发」机制），避免旧（只有路径）种子先被用掉、升级结果又因 种子不等被丢弃。 */
  private queueSeedDocumentUpgrade(sessionId: string, expectedSeed: string): void {
    this.switchCoordinator.queueSeedDocumentUpgrade(sessionId, expectedSeed);
  }

  /** 把本会话当前历史序列化进 `contextSeed`（下一条 prompt 自动附带重播）。 */
  private async seedHistoryFor(
    sessionId: string,
    opts?: { branchSeed?: 'replace' | 'add'; replayOriginal?: boolean },
  ): Promise<{ wrote: boolean; stats?: SeedStats; budget?: number }> {
    return this.switchCoordinator.seedHistoryFor(sessionId, opts);
  }

  /** 分支标题继承：源会话仍是默认哨兵（新会话/New chat）时，沿 parentId 找 最近的非默认祖先标题。 */
  private inheritedBranchTitle(meta: SessionMeta): string {
    return this.switchCoordinator.inheritedBranchTitle(meta);
  }

  async compact(sessionId: string): Promise<void> {
    return this.lifecycleOpsCoordinator.compact(sessionId);
  }

  /** 原生「继续生成」：调用实现了 `Continuable` facet 的适配器，以空 prompt 续跑 上一回合失败且可续的请求（dsh `conversationContinuation`）。 */
  async continueTurn(sessionId: string): Promise<boolean> {
    return this.promptCoordinator.continueTurn(sessionId);
  }

  /** 压缩在途的会话集（主进程权威，跨渲染层重挂载存活）。 */
  private readonly compactingSessions = new Set<string>();

  /** 本会话 AI 编辑过的文件清单（含 +/- 与变更类型）。 */
  async changesList(sessionId: string): Promise<SessionChangeEntry[]> {
    return this.lifecycleOpsCoordinator.changesList(sessionId);
  }

  /** 单文件编辑前/后内容（diff 视图）。主对话入口会解析到实际归属会话。 */
  changesDiff(sessionId: string, path: string): Promise<SessionChangeDiff> {
    return this.lifecycleOpsCoordinator.changesDiff(sessionId, path);
  }

  /** 回退（默认只撤销实际归属会话的改动；force = 整文件恢复到基线）；path 省略 = 全部。
   *  已归档会话是只读查看态：不允许回退文件。 */
  changesRevert(sessionId: string, path?: string, force?: boolean): Promise<SessionRevertResult> {
    return this.lifecycleOpsCoordinator.changesRevert(sessionId, path, force);
  }

  /** 接受（保留改动、标记已接受）；path 省略 = 全部。主对话入口会落到实际归属会话。 */
  async changesAccept(sessionId: string, path?: string): Promise<void> {
    return this.lifecycleOpsCoordinator.changesAccept(sessionId, path);
  }

  /** 变更面板「撤销回退」入口的可用性（上次回退的反悔快照文件清单）。 */
  changesRevertSafety(sessionId: string): { files: string[]; ts: number } | null {
    return this.lifecycleOpsCoordinator.changesRevertSafety(sessionId);
  }

  /** 撤销上次回退：恢复回退前内容并重新挂账（单槽消费）。已归档会话只读，不可撤销回退。 */
  async changesUndoRevert(sessionId: string): Promise<string[]> {
    return this.lifecycleOpsCoordinator.changesUndoRevert(sessionId);
  }

  /** 把赛马 Builder 会话挂到主对话的变更台账（同 cwd 才挂接；幂等）。 */
  linkChanges(hostSessionId: string, builderSessionId: string): void {
    this.lifecycleOpsCoordinator.linkChanges(hostSessionId, builderSessionId);
  }

  /** 把同工作区派生子会话（XAgent `'shared'`）的变更台账吸纳进宿主台账（子会话即将删除时保账用）。 */
  absorbChanges(hostSessionId: string, sourceSessionId: string): void {
    this.lifecycleOpsCoordinator.absorbChanges(hostSessionId, sourceSessionId);
  }

  /** 补齐历史赛马角色会话的宿主家族挂接（幂等；旧数据迁移用）。
   *
   *  2026-09-25 之前的赛马角色会话落盘时没有 parentId —— 于是「按更新时间
   *  排序」时角色会话的活动顶不起宿主行（用户实证：宿主显示 13:41，同名
   *  下角色会话已到 21:47）。挂接只写 family 关系，绝不物理改写宿主
   *  updatedAt（红线见契约 22「会话展示时间与家族排序键解耦」）。
   *
   *  调用方在启动时传入 raceId → 宿主会话 id 的投影；只对**尚无 parentId**
   *  的角色会话落值，已有挂接（或角色会话/宿主已被删）一律跳过，重复启动
   *  无副作用。
   */
  linkRaceRoleFamilies(hostOfRace: (raceId: string) => string | undefined): void {
    this.lifecycleOpsCoordinator.linkRaceRoleFamilies(hostOfRace);
  }

  /** 回退到某提问将撤销的本会话文件清单 + 未归属变更计数；null = 该提问无快照（旧消息/cron 注入）。
   *  已归档会话只读：不提供回退预览。 */
  undoPreview(sessionId: string, messageId: string): Promise<UndoPreview | null> {
    return this.lifecycleOpsCoordinator.undoPreview(sessionId, messageId);
  }

  /** 查询主进程权威消息库中是否存在指定消息 ID。 */
  messageExists(sessionId: string, messageId: string): boolean {
    return this.lifecycleOpsCoordinator.messageExists(sessionId, messageId);
  }

  /**
   * 回退到某个提问：还原文件 → 截断消息（先全量备份）→ 重置引擎
   * 上下文（下次 prompt 以截断后历史作 contextSeed 新建引擎会话）。
   * 返回被移除的提问内容供输入框回填。
   */
  async undoToMessage(
    sessionId: string,
    messageId: string,
  ): Promise<{ text: string; attachments?: string[]; selections?: ChatSelection[]; sentAsGoal?: boolean }> {
    return this.lifecycleOpsCoordinator.undoToMessage(sessionId, messageId);
  }

  /** Steer the running turn; false = not supported / not steerable (re-queue). */
  async steer(
    sessionId: string,
    text: string,
    attachments?: string[],
    messageId?: string,
    displayText?: string,
    selections?: ChatSelection[],
  ): Promise<boolean> {
    return this.promptCoordinator.steer(sessionId, text, attachments, messageId, displayText, selections);
  }

  /** 撤回一条已被引擎受理、尚未消费的 steer（「引导中」撤回）。 */
  async cancelSteer(sessionId: string, messageId: string): Promise<SteerCancelResult> {
    return this.promptCoordinator.cancelSteer(sessionId, messageId);
  }

  /** 登记待确认的 steer 回显（实现与超时兜底语义见
   *  session/steerEchoTracker.ts）。 */
  private trackPendingSteerEcho(
    sessionId: string,
    messageId: string,
    text: string,
    attachments?: string[],
  ): void {
    this.promptCoordinator.trackPendingSteerEcho(sessionId, messageId, text, attachments);
  }

  /** 取消登记（注入被拒/会话关闭）：不回显、只清定时器。 */
  private cancelPendingSteerEcho(sessionId: string, messageId: string): void {
    this.promptCoordinator.cancelPendingSteerEcho(sessionId, messageId);
  }

  /** 真实 steer.confirmed 的回显出口。 */
  private flushPendingSteerEcho(sessionId: string, messageId: string, turnId = 0): void {
    this.promptCoordinator.flushPendingSteerEcho(sessionId, messageId, turnId);
  }

  private clearPendingSteerEcho(sessionId: string): void {
    this.promptCoordinator.clearPendingSteerEcho(sessionId);
  }

  /** Engine-native goal (codex thread/goal 或 kimi KAP goal_objective)。 */
  async setGoal(
    sessionId: string,
    objective: string,
    attachments?: string[],
    userMessageId?: string,
    commandId?: string,
    onAccepted?: () => void,
    extras?: { selections?: ChatSelection[]; displayText?: string },
  ): Promise<void> {
    return this.promptCoordinator.setGoal(sessionId, objective, attachments, userMessageId, commandId, onAccepted, extras);
  }

  async controlGoal(sessionId: string, action: GoalControlAction): Promise<void> {
    return this.promptCoordinator.controlGoal(sessionId, action);
  }

  /** 原生 swarm 模式开关（kimi KAP）。 */
  async setSwarm(sessionId: string, active: boolean): Promise<void> {
    return this.promptCoordinator.setSwarm(sessionId, active);
  }

  swarmSnapshotFor(id: string): SwarmSnapshot | null { return this.swarmCoordinator.snapshotFor(id); }
  swarmBoardFor(id: string): Promise<SwarmBoardView> { return this.swarmCoordinator.boardFor(id); }
  refreshSwarmSnapshot(id: string, o?: { force?: boolean }): Promise<SwarmSnapshot | null> { return this.swarmCoordinator.refresh(id, o); }

  /** 原生塔模式开关（kimi KAP）。 */
  async setTower(sessionId: string, active: boolean, base?: string): Promise<void> {
    return this.promptCoordinator.setTower(sessionId, active, base);
  }

  // ---------------------------------------------------------------- 本轮计时

  /** 本轮执行已流逝毫秒 + 回合身份（实现与跨端乱序/单调性语义见
   *  session/turnClock.ts）。无活跃回合返回 undefined。 */
  turnElapsedFor(sessionId: string): { id: string; ms: number } | undefined {
    return this.promptCoordinator.turnElapsedFor(sessionId);
  }

  /** 空闲→忙碌跳变盖章（已忙碌不重盖，语义见 session/turnClock.ts）。 */
  private stampTurnClock(sessionId: string): void {
    this.promptCoordinator.stampTurnClock(sessionId);
  }

  /** 回表（非运行态 / 回合收尾，语义见 session/turnClock.ts）。 */
  private clearTurnClock(sessionId: string): void {
    this.promptCoordinator.clearTurnClock(sessionId);
  }

  // ---------------------------------------------------------------- 塔（Tower）

  /** 会话级塔快照缓存（进程内瞬态，不落盘）。
   *  与影子 git 判拒同教训：**状态类数据必须有一条补拉通道**，否则切会话/
   *  冷启动/重连后行条与看板丢失。 */
  private readonly towerSnapshots = new Map<string, TowerSnapshot>();
  /** 在途重读（单飞：塔一次动作可能连发多个 Tower* 结果，避免并发读盘风暴）。 */
  private readonly towerSnapshotInFlight = new Map<string, Promise<TowerSnapshot>>();
  /** 在途重读期间到达过「手动刷新」请求 —— 合并到那一次读盘上，但仍要推帧。
   *  不这样做的话：用户点刷新的那一刻恰好有自动重读在飞（单飞把它吞掉），
   *  推送就被去重逻辑吃掉，远端年龄不动（「点了没反应」）。 */
  private readonly towerSnapshotForce = new Set<string>();

  /** 当前引擎对话实例的塔快照（null = 从未读过 / 会话不存在）。渲染层行条与手机端
   *  runtime 投影的同一真源。 */
  towerSnapshotFor(sessionId: string): TowerSnapshot | null {
    return this.towerSnapshots.get(sessionId) ?? null;
  }

  /** 塔的实时在跑成员数（补拉用）。与 bg / shadowRefusal 同教训：**状态类数据必须
   *  有补拉通道**，否则手机冷启动/重连后「N 在跑」显示 0，直到计数下次变化才修正
   *  （而塔的成员可能整段运行期不再变化 —— 那就是持续的错误读数）。
   *  真源是适配器台账，故走 adapter 的可选方法；无该面返回 undefined（不编造 0）。 */
  towerRunningFor(sessionId: string): number | undefined {
    const rec = this.sessions.get(sessionId);
    return asTowerable(rec?.adapter)?.towerRunningCount?.();
  }

  /** 塔基准分支候选（开塔弹层下拉的数据源）。
   *
   *  **只读**：不碰适配器、不碰引擎会话，只对该会话的 `cwd` 跑纯查询 git 子命令
   *  （见 `towerBranches` 模块头注释）。故**无需 ensureRuntime** —— 开塔弹层要在
   *  用户点开关之前就把候选摆出来，此时引擎进程可能还没起（拉起来只为读分支名
   *  是纯粹的浪费，且会让弹层多等几秒）。
   *
   *  会话不存在时给 `error` 而不是空列表：谎报「这个仓库没有分支」会让用户去
   *  查仓库，而真实原因是会话已经不在了。 */
  async towerBranchesFor(sessionId: string): Promise<TowerBranchList> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, reason: 'error', current: null, branches: [] };
    return readTowerBranches(s.meta.cwd);
  }

  /** 读该当前引擎对话实例的塔收件箱（只读；见 `towerInbox` 模块头注释）。
   *
   *  **无需 ensureRuntime**（与 `towerBranchesFor` 同因）：纯读盘，不碰适配器、
   *  不碰引擎会话 —— 用户点开收件箱时引擎可能还没起，拉起来只为读几个 md 是浪费。
   *
   *  会话不存在时给 `unreadable` 而不是空列表：谎报「没有消息」会让用户以为塔
   *  什么都没收到，而真实原因是会话已经不在了。 */
  async towerInboxFor(sessionId: string): Promise<TowerInboxView> {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, reason: 'unreadable', messages: [], omitted: 0 };
    return readTowerInbox(s.meta.cwd, s.meta.engineSessionId || undefined);
  }

  /** 主动把在跑成员数推给渲染层（IPC 补拉通道调用；见 towerRunningFor 的注释）。 */
  pushTowerMemberCount(sessionId: string): void {
    const running = this.towerRunningFor(sessionId);
    if (running === undefined) return;
    this.forward(sessionId, { type: 'tower.members', running, total: running });
  }

  /**
   * 重读塔快照并推送（幂等、单飞、永不抛错）。
   *
   * 触发点：
   *   · 会话水合 / 切会话（渲染层补拉走 towerSnapshotFor）
   *   · `tower.update` 变 true
   *   · **任意 `Tower*` 工具结果到达**（塔每次动作都会重写 state.json，而那个
   *     调用我们已经看得见 —— 这就是免费的失效信号，不需要文件监听）
   *   · 用户手动刷新（远端 `session.towerSnapshot`，见 `force`）
   *
   * `force` = 即使内容无实质变化也推一帧。**只有手动刷新该用它**：
   * 自动触发点靠去重降噪，而手动刷新必须让消费端拿到新 `readAt` —— 远端没有
   * IPC 返回值那种本地回写通道，不推帧就等于「用户点了刷新，年龄却不动」。
   */
  async refreshTowerSnapshot(
    sessionId: string,
    opts?: { force?: boolean },
  ): Promise<TowerSnapshot | null> {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    // 先登记再判单飞：在途期间到达的手动刷新也要兑现「必须推帧」。
    if (opts?.force) this.towerSnapshotForce.add(sessionId);
    const existing = this.towerSnapshotInFlight.get(sessionId);
    if (existing) return existing;
    // 实例身份必须拿引擎会话 id（session_<uuid>），不能用应用裸 uuid（F1 回归锚点）。
    // 引擎尚未建会话时传 undefined，读取器返回 not-initialized，绝不读其他对话或旧共享塔。
    const ownerId = s.meta.engineSessionId || undefined;
    const run = readTowerSnapshot(s.meta.cwd, ownerId)
      .catch((err): TowerSnapshot => {
        log.warn('tower', 'snapshot read failed', { sessionId }, err instanceof Error ? err : undefined);
        return {
          status: 'unreadable',
          missions: [],
          roster: [],
          reviewGate: [],
          inboxCount: 0,
          findingsCount: 0,
          readAt: Date.now(),
        };
      })
      .then((snap) => {
        this.towerSnapshotInFlight.delete(sessionId);
        // 取走并清除「手动刷新」登记（一次读盘只兑现一次）。
        const force = this.towerSnapshotForce.delete(sessionId);
        // 会话可能在读盘期间被删 —— 丢弃结果，不往已消失的会话推事件。
        if (!this.sessions.has(sessionId)) return snap;
        const prev = this.towerSnapshots.get(sessionId);
        this.towerSnapshots.set(sessionId, snap);
        // 只在**实质变化**时推送（readAt 每次都变，不能进比较）；
        // 手动刷新例外 —— 它要的就是新 readAt（见方法的 `force` 说明）。
        if (force || !prev || towerSnapshotChanged(prev, snap)) {
          this.forward(sessionId, { type: 'tower.snapshot', snapshot: snap });
        }
        return snap;
      });
    this.towerSnapshotInFlight.set(sessionId, run);
    return run;
  }

  /** 会话删除时清缓存（防进程内无界增长 + 防 id 复用时串数据）。 */
  private dropTowerSnapshot(sessionId: string): void {
    this.towerSnapshots.delete(sessionId);
    this.towerSnapshotInFlight.delete(sessionId);
    this.towerSnapshotForce.delete(sessionId);
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    return this.subagentCoordinator.setModel(sessionId, modelId);
  }

  /** KAP 会话锁接管：仅在用户确认另一个 Kimi Code 进程已退出时调用。 */
  async takeoverSession(sessionId: string): Promise<void> {
    return this.subagentCoordinator.takeoverSession(sessionId);
  }

  /** KAP 会话重载：重读 config / 插件 / 技能 / 子代理目录；引擎忙碌时回 40901，
   *  由调用方决定排队或提示。 */
  async reloadSession(sessionId: string): Promise<void> {
    return this.subagentCoordinator.reloadSession(sessionId);
  }

  async switchAntigravityAccount(sessionId: string, slot: AntigravityAccountSlotId): Promise<SessionMeta> {
    return this.runtimeLifecycle.switchAntigravityAccountManual(sessionId, slot);
  }

  /** 子代理模型会话覆盖：写 meta 并持久化，随后通知活跃 adapter（claude 会在
   *  下一条消息回合边界重启生效）。模型值 'inherit' 会压过全局具体模型。 */
  async setSubagentModel(sessionId: string, engine: EngineId, slug: string, model: string): Promise<void> {
    return this.subagentCoordinator.setSubagentModel(sessionId, engine, slug, model);
  }

  /** settings.subagentRoles 变更后刷新活跃会话的 adapter（defs 已是合并态）。 */
  refreshSubagentRoles(changed?: EngineId[]): void {
    this.subagentCoordinator.refreshSubagentRoles(changed);
  }

  /** 引擎内置代理覆盖变更（进程级 env 开关 + 同名接管，如 claude「Explore 跟随主模型」）：与 */
  refreshBuiltinAgentOverrides(changed?: EngineId[]): void {
    this.subagentCoordinator.refreshBuiltinAgentOverrides(changed);
  }

  /** 外部入口：请求某引擎的子代理配置落地。 */
  requestSubagentApply(engine: EngineId): void {
    this.subagentCoordinator.requestSubagentApply(engine);
  }

  /** 引擎 CLI 升级的忙闸：该引擎此刻**确有在途工作**的会话数（0 = 可安全停全部进程）。 */
  engineCliUpdateBlockers(engine: EngineId): number {
    return this.subagentCoordinator.engineCliUpdateBlockers(engine);
  }

  /** 忙闸明细：与计数同一实现（不会分叉），只用于留痕/诊断，不含会话标题等用户内容。 */
  engineCliUpdateBlockersDetail(engine: EngineId): EngineCliUpdateBlocker[] {
    return this.subagentCoordinator.engineCliUpdateBlockersDetail(engine);
  }

  /** 引擎 CLI 升级：停掉该引擎全部进程并**等死透**。 */
  /**
   * 该引擎当前是否有**外部实例**在跑（本程序未托管、由用户自己启动并被 adopt 的那一份）。
   *
   * 为什么升级要用它挡在破坏性阶段之前：`engineCliUpdateBlockers` 只数本程序的会话，
   * 外部实例没有会话 → 忙闸给出 0，npm 就会在用户正在用的那份 CLI 上替换包文件；
   * 停引擎也停不掉它（`kapHost.stop()` 只收自己 spawn 的子进程）。结果是版本表显示
   * 新版本、用户手里的 server 仍跑旧代码。实现失败一律降级 false（不得让升级异常）。
   */
  externalEngineRunning(engine: EngineId): boolean {
    return this.subagentCoordinator.externalEngineRunning(engine);
  }

  async stopEngineForCliUpdate(engine: EngineId): Promise<void> {
    return this.subagentCoordinator.stopEngineForCliUpdate(engine);
  }

  /** kimi KAP 统一子代理模型  host ensure 参数（全局作用域、server 重启生效）。
   *
   *  这里给的是**语义态**，不是最终 wire 形态：wire 由 KapServerHost.patchSecondaryModel
   *  按 server 现状自适应补全（引擎的 POST /config 是 deepMerge 语义，只覆盖不删除，
   *  写错形态会留下非法配置）。 */
  private kimiSecondaryModelConfig(settings: AppSettings): { key: string; payload: Record<string, unknown> } | undefined {
    return buildKimiSecondaryModelConfig(settings);
  }

  /** codex 子代理角色 -> 临时 role toml + -c agents.*.config_file 覆盖。
   *  文件按内容指纹写 userData/codex-agents（绝对路径，永不改写用户 ~/.codex）。
   *  角色清单走 resolveSubagentDefs（内置 ⊕ 已存 ⊕ 会话覆盖）——codex 是 spawn 级
   *  配置，只读全局表会让会话级覆盖永远到不了引擎。 */
  private codexSubagentOverrideArgs(meta: SessionMeta): string[] {
    return codexSubagentOverrideArgsFor(this.resolveSubagentDefs(meta));
  }

  /**
   * 本会话的**运行期 wire 采集器**（默认关；见 runtimeWire/recorder.ts）。
   *
   * 只做两件事：按开关决定是否创建、按会话复用同一实例。路径令牌优先用 home 与
   * 会话 cwd —— 这两处是诊断帧里最常见的泄漏源。
   */
  private singleActiveSessionForEngine(engine: EngineId): string | undefined {
    const matches = [...this.sessions.values()].filter((s) => s.adapter && s.meta.engine === engine);
    return matches.length === 1 ? matches[0]!.meta.id : undefined;
  }

  private evaluateLongSilenceInvariants(): void {
    const now = this.nowMs();
    for (const s of this.sessions.values()) {
      if (!s.adapter || s.meta.status !== 'idle') continue;
      if (now - s.adapterLastUsedAt < 10 * 60_000) continue;
      this.turnInvariants.evaluateSilentFinalize(s.meta.id, s.meta.engine);
    }
  }

  private runtimeWireRecorderFor(meta: SessionMeta): RuntimeWireRecorder | undefined {
    const s = this.settings.get();
    if (
      !isRuntimeWireRecorderEnabled() &&
      s.engineWireRuntime !== true &&
      !shouldEnableFlightRecorder({ engine: meta.engine, settings: s })
    ) {
      return undefined;
    }
    const existing = this.runtimeWireRecorders.get(meta.id);
    if (existing) return existing;
    // 上界：只保留最近 16 个会话的采集器（默认关，开了也不许随会话数无限长）。
    if (this.runtimeWireRecorders.size >= 16) {
      const oldest = this.runtimeWireRecorders.keys().next().value;
      if (oldest !== undefined) this.runtimeWireRecorders.delete(oldest);
    }
    const recorder = new RuntimeWireRecorder(
      { engine: meta.engine, maxFrames: 2000 },
      [
        { from: app.getPath('home'), to: '<home>' },
        { from: meta.cwd, to: '<cwd>' },
      ],
    );
    this.runtimeWireRecorders.set(meta.id, recorder);
    return recorder;
  }

  /** dsh 宿主帧 → 会话采集器（按帧内 sessionId 路由；路由不到丢弃，防跨会话串帧）。 */
  private routeRuntimeWireFrame(direction: 'in' | 'out', frame: unknown): void {
    if (this.runtimeWireRecorders.size === 0) return;
    routeWireFrameBySession(this.runtimeWireRecorders, direction, frame);
  }

  /** 导出本会话的运行期采集（候选夹具：wire + snapshot，source=runtime-capture）。 */
  exportRuntimeWireCapture(
    sessionId: string,
    scenario: string,
  ): { wire: string; snapshot: Record<string, unknown> } | undefined {
    const recorder = this.runtimeWireRecorders.get(sessionId);
    if (!recorder) return undefined;
    return recorder.exportFixture({ scenario });
  }

  /** 用户点「报告问题」或手动触发取证：将内存环形缓冲原子落盘到 userData/engine-wire。 */
  reportSessionIncident(sessionId: string, note?: string): IncidentBundleResult | undefined {
    return this.flightRecorder.captureIncident({
      sessionId,
      trigger: 'user-report',
      detail: note?.trim() || 'user-reported',
    });
  }
  /** 全局角色表 ⊕ 会话覆盖 ⊖ 最终下发 defs（model='inherit' 折叠为 undefined）。
   *  角色清单取 mergedSubagentRoles（内置 ⊕ 已存）——与 UI 同源：内置角色即便从没
   *  在设置页存过也会出现在列表里，其会话级覆盖必须能一路走到引擎（否则面板可点、
   *  defs 里却查无此角色，覆盖静默失效）。
   *  **未改动的内置角色除外**：它们本来就不在旧 defs 里（旧实现只看已存表），
   *  纳入会凭空产生非空指纹 —— codex/claude 的 `subagents.update` 会把「零配置」
   *  误报成「有改动待生效」，codex 还会拿空 description/prompt 写壳覆盖原生角色。
   *  即：只有「非内置」或「确有 model/prompt 增量」的角色才下发。 */
  private resolveSubagentDefs(meta: SessionMeta): ResolvedSubagentDef[] {
    return resolveSubagentDefsForMeta(meta, this.settings.get());
  }

  /** 持久化会话级思考深度（渲染层 picker/新建默认写入；null = 清除， 回落到引擎默认解析链）。 */
  setEffort(sessionId: string, effort: string | null): void {
    this.subagentCoordinator.setEffort(sessionId, effort);
  }

  /** 权限档写入口。 */
  async setMode(sessionId: string, mode: PermissionMode): Promise<PermissionMode> {
    return this.subagentCoordinator.setMode(sessionId, mode);
  }

  /** 计划模式独立开关：与 setMode 的权限轴解耦 —— 进/出 plan 不动
   *  meta.permissionMode，修复单枚举时代「退 plan 丢 yolo」（2026-08-07）。 */
  async setPlanMode(sessionId: string, active: boolean): Promise<boolean> {
    return this.subagentCoordinator.setPlanMode(sessionId, active);
  }

  answerPermission(sessionId: string, requestId: string, optionId?: string | string[], note?: string): void {
    this.subagentCoordinator.answerPermission(sessionId, requestId, optionId, note);
  }

  /** Push a user-message echo to the renderer for prompts sent from main (cron/race/remote).
   *  messageId 可选：远端发送传与 prompt(...) 相同的 id，使 user.echo 落盘后
   *  undo-to-prompt 链路完整（cron/race 老调用方不传，行为不变）。
   *  sentAsGoal：远程 goal 提交（session.goalSet）的目标内容回显 —— 引擎 goal
   *  通道不产出用户消息，不落 echo 的话目标文本在两端消息流里都不可见。 */
  announceUser(
    sessionId: string,
    text: string,
    attachments?: string[],
    messageId?: string,
    opts?: { sentAsGoal?: boolean; selections?: ChatSelection[] },
  ): void {
    this.forward(sessionId, {
      type: 'user.echo',
      turnId: 0,
      text,
      attachments,
      ...(opts?.selections?.length ? { selections: opts.selections } : {}),
      ...(messageId ? { messageId } : {}),
      ...(opts?.sentAsGoal ? { sentAsGoal: true } : {}),
    });
  }

  /** 渲染层来源提问的用户消息落库（主进程权威消息库的职责）——仅当携带 */
  private appendUserMessageFromPrompt(
    sessionId: string,
    opts: {
      userMessageId?: string;
      text: string;
      attachments?: string[];
      selections?: ChatSelection[];
      webDebugCard?: WebDebugCard;
      raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult'];
      sentAsGoal?: boolean;
    },
  ): void {
    this.persistenceCoordinator.appendUserMessageFromPrompt(sessionId, opts);
  }

  /** 定时任务在绑定会话忙碌时改为插入主进程 OutboxStore 排队队列（与用户手打排队同一
   *  FIFO，回合结束自动出队发送；原子持久化，应用重启不丢）；返回因果关联 commandId。 */
  enqueueCron(sessionId: string, text: string, attachments: string[] | undefined, taskName: string): string {
    return this.lifecycleOpsCoordinator.enqueueCron(sessionId, text, attachments, taskName);
  }

  readonly outbox: OutboxStore;
  readonly commandCausality = new CommandCausalityTracker(() => this.nowMs(), () => this.nextId());
  private readonly queueCoordinator: SessionQueueCoordinator;

  /** 手机端在会话忙碌时排队（session.enqueue RPC）：折进渲染层同一 outbox FIFO */
  enqueueRemote(
    sessionId: string,
    text: string,
    attachments?: string[],
    clientId?: string,
    goal?: boolean,
    extras: { selections?: ChatSelection[] } = {},
  ): Promise<boolean> {
    return this.lifecycleOpsCoordinator.enqueueRemote(sessionId, text, attachments, clientId, goal, extras);
  }

  /** 手机端引导已委托桌面的排队消息（session.steerQueued RPC）：转发渲染层 */
  steerRemoteQueued(sessionId: string, id: string, text: string): Promise<boolean> {
    return this.lifecycleOpsCoordinator.steerRemoteQueued(sessionId, id, text);
  }

  /** 手机端删除排队项（session.removeQueued RPC）：转发渲染层按 id 出队
   *  （幂等：未命中视为已删，回执 ok）。 */
  removeRemoteQueued(sessionId: string, id: string): Promise<boolean> {
    return this.lifecycleOpsCoordinator.removeRemoteQueued(sessionId, id);
  }

  /** 手机端拖拽排序（session.moveQueued RPC）：转发渲染层按 id 移到同序位。 */
  moveRemoteQueued(sessionId: string, id: string, to: number): Promise<boolean> {
    return this.lifecycleOpsCoordinator.moveRemoteQueued(sessionId, id, to);
  }

  rename(sessionId: string, title: string): void {
    this.lifecycleOpsCoordinator.rename(sessionId, title);
  }

  markRead(sessionId: string, opts?: MarkReadOptions): void {
    this.lifecycleOpsCoordinator.markRead(sessionId, opts);
  }

  /** 归档/还原 — 只改展示态，不碰引擎进程与消息数据（区别于删除）。 */
  setArchived(sessionId: string, archived: boolean): void {
    this.lifecycleOpsCoordinator.setArchived(sessionId, archived);
  }

  /** 置顶/取消置顶 — 只改展示态（侧栏「置顶对话」分组），不碰引擎进程。 */
  setPinned(sessionId: string, pinned: boolean): void {
    this.lifecycleOpsCoordinator.setPinned(sessionId, pinned);
  }

  /** 锁定/解锁对话 — 只改展示态；锁定时禁止归档，必须解锁后才能归档。 */
  setLocked(sessionId: string, locked: boolean): void {
    this.lifecycleOpsCoordinator.setLocked(sessionId, locked);
  }

  /** 「定时任务去向」rail：fork / 切引擎产出新会话时写入一次性快照
   *  （成员资格冻结，行内容对这批 id 实时读取）；不碰引擎进程。 */
  setCronRail(sessionId: string, rail: CronRailState): void {
    this.lifecycleOpsCoordinator.setCronRail(sessionId, rail);
  }

  /** rail 表态落定（decision 写入后永久消失，不再因源会话变化重新点亮）。 */
  resolveCronRail(sessionId: string, decision: CronRailDecision): void {
    this.lifecycleOpsCoordinator.resolveCronRail(sessionId, decision);
  }

  // ---------------------------------------------------------- session workspace

  /** 会话当前生效的根目录（优先会话快照；旧数据回退工作区实体定义）。 */
  private effectiveWorkspaceRoots(meta: SessionMeta): string[] {
    return this.worktreeCoordinator.effectiveWorkspaceRoots(meta);
  }

  /** 创建命名工作区。同集合已存在 → 复用（不产生重复实体）。 */
  async workspaceCreate(req: WorkspaceCreateRequest): Promise<WorkspaceCreateResult> {
    return this.worktreeCoordinator.workspaceCreate(req);
  }

  /** 工作区创建后只允许重命名；目录集合通过会话 slot 增删产生。 */
  async workspaceRename(id: string, name: string): Promise<WorkspaceCreateResult> {
    return this.worktreeCoordinator.workspaceRename(id, name);
  }

  /** 从侧栏移除工作区实体。绑定会话保留自己的 workspaceRoots 快照继续工作。 */
  workspaceRemove(id: string): AppSettings {
    return this.worktreeCoordinator.workspaceRemove(id);
  }

  /** 会话级工作区变更（唯一入口）： - members = 完整目录集合 → 增删目录；单目录自动恢复为普通项目。 */
  async sessionWorkspaceUpdate(req: SessionWorkspaceUpdateRequest): Promise<SessionWorkspaceUpdateResult> {
    return this.worktreeCoordinator.sessionWorkspaceUpdate(req);
  }

  /** 在飞回合的最后一次可用快照入账（close / rehome 共用；同 turnId 覆盖式
   *  merge，不叠加）。调用方必须在 dispose **之前**传入适配器。 */
  private checkpointInFlightUsage(sessionId: string, adapter: FacetedEngineAdapter | undefined): void {
    this.usageRuntimeCoordinator.checkpointInFlightUsage(sessionId, adapter);
  }

  /** 会话工作区变化后的引擎热重启：dispose 旧进程 → 以 engineSessionId 续接。 */
  private async rehomeRuntime(s: LiveSession, adapter: FacetedEngineAdapter | undefined): Promise<void> {
    return this.runtimeLifecycle.rehomeRuntime(s, adapter);
  }

  async close(sessionId: string): Promise<void> {
    return this.lifecycleOpsCoordinator.close(sessionId);
  }

  async delete(sessionId: string, opts?: { worktreeForce?: boolean }): Promise<void> {
    return this.lifecycleOpsCoordinator.delete(sessionId, opts);
  }

  /** worktree 删除预检（渲染层确认框数据源）；非 worktree 会话 = null。 */
  async worktreeDeletePrecheck(sessionId: string): Promise<WorktreeDeletePrecheck | null> {
    return this.worktreeCoordinator.worktreeDeletePrecheck(sessionId);
  }

  /** worktree 实时分支（头部 chip）；读失败/非 worktree 回落 meta 记录值或 null。 */
  async worktreeCurrentBranch(sessionId: string): Promise<string | null> {
    return this.worktreeCoordinator.worktreeCurrentBranch(sessionId);
  }

  // ------------------------------------------------------------ worktree 合流 / 迁移

  /** 本会话或共享同一检出的会话是否有 worktree 写操作占用（prompt/steer 拦截用）。 */
  private worktreeOpBlocking(sessionId: string): boolean {
    return this.promptCoordinator.worktreeOpBlocking(sessionId);
  }

  /** 合流预检（只读）；非 worktree 会话 = null。 */
  async worktreeMergePrecheck(sessionId: string): Promise<WorktreeMergePrecheck | null> {
    return this.worktreeCoordinator.worktreeMergePrecheck(sessionId);
  }

  /** 全部未归档 worktree 会话的轻量待合流汇总（侧栏/手机端「仅看待合流」筛选 数据源）。 */
  async worktreePendingSummary(): Promise<WorktreePendingSummary> {
    return this.worktreeCoordinator.worktreePendingSummary();
  }

  // ------------------------------------------------------------ 隔离工作区管理界面（契约 370）

  /** 管理列表（设置页「Worktree 隔离」管理视图数据源）：WorktreeService 全量 探测 + 会话台账反查组装归属四态真源（session 字段；WorktreeService 不碰 sessions）。 */
  async worktreeManageList(): Promise<WorktreeManageList> {
    return this.worktreeCoordinator.worktreeManageList();
  }

  /** 管理界面删除检出（契约 370 三段式闸：忙禁用 → 脏 force → 分支保留语义）。 */
  async worktreeManageRemoveCheckout(req: { path: string; force?: boolean }): Promise<WorktreeManageRemoveCheckoutResult> {
    return this.worktreeCoordinator.worktreeManageRemoveCheckout(req);
  }

  /** 管理界面删除遗留任务分支（挂检出拒绝 / 未合入 force 闸在 WorktreeService）。 */
  async worktreeManageDeleteBranch(req: { repoRoot: string; branch: string; force?: boolean }): Promise<void> {
    return this.worktreeCoordinator.worktreeManageDeleteBranch(req);
  }

  /** 程序化快速提交（合流面板/手机抽屉「立即提交」）：固定纯 git 路径，不经引擎。 */
  async worktreeQuickCommit(req: { sessionId: string; title: string }): Promise<WorktreeQuickCommitResult> {
    return this.worktreeCoordinator.worktreeQuickCommit(req);
  }

  /** 合流第一步：worktree 内 merge 基分支（检出丢失先按分支重建）。 */
  async worktreeMergeApply(sessionId: string): Promise<WorktreeMergeApplyResult> {
    return this.worktreeCoordinator.worktreeMergeApply(sessionId);
  }

  /** 冲突态中止（merge --abort）。 */
  async worktreeMergeAbort(sessionId: string): Promise<void> {
    return this.worktreeCoordinator.worktreeMergeAbort(sessionId);
  }

  /** 合流收尾编排：逐仓 ff 基分支（原子）→ 全部成功且 cleanup → 删检出 + 删任务分支（内容已含入基线才删）→ returnToSource → 会话反映射回源目录 热重启。 */
  async worktreeMergeFinalize(req: WorktreeMergeFinalizeRequest): Promise<WorktreeMergeFinalizeResult> {
    return this.worktreeCoordinator.worktreeMergeFinalize(req);
  }

  /** 中途迁移（WT-43）：普通 work 会话 → 隔离会话。 */
  async worktreeMigrate(req: WorktreeMigrateRequest): Promise<WorktreeMigrateResult> {
    return this.worktreeCoordinator.worktreeMigrate(req);
  }

  /** 会话级系统公告落账（system 消息追加，不入回合统计）+ 同步渲染层内存
   *  （markPlanImplemented 同模式：直写磁盘不通知的话，打开中的会话看不到这条
   *  公告，且渲染层下一次防抖落盘会用旧内存把磁盘上的公告盖掉）。 */
  /** 系统公告统一投递：主进程权威库落账 + 回声同步渲染层视图（按 id 去重）。
   *  替代旧「渲染层本地插入 + 防抖落盘」——渲染层健康状况不再影响公告落盘。 */
  private deliverSessionSystemNote(sessionId: string, note: UnifiedMessage): void {
    this.messageStore.append(sessionId, note);
    this.messageStore.flush(sessionId);
    this.forward(sessionId, { type: 'session.noteAppended', message: note });
  }

  /** Goal 完成公告：构建系统消息；回合在跑则暂存（turn.ended 补插，公告排在
   *  最终输出之后），空闲立即投递。仅「本地经历过进行中」的 goal 才公告
   *  （wasActive 口径与桌面通知一致）。 */
  private announceGoalDone(sessionId: string, objective: string, timeUsedSeconds: number): void {
    const lang = this.settings.get().language === 'en' ? 'en' : 'zh';
    const doneMsg: UnifiedMessage = {
      kind: 'system',
      id: this.nextId(),
      turnId: -1,
      text:
        lang === 'zh'
          ? `🎯 Goal「${objective}」执行完成 · 用时 ${formatGoalDuration(timeUsedSeconds, 'zh')}`
          : `🎯 Goal "${objective}" completed · took ${formatGoalDuration(timeUsedSeconds, 'en')}`,
      createdAt: this.nowMs(),
    };
    const status = this.sessions.get(sessionId)?.meta.status;
    if (status === 'running' || status === 'awaiting') {
      this.pendingGoalDoneMsg.set(sessionId, doneMsg);
      return;
    }
    this.deliverSessionSystemNote(sessionId, doneMsg);
  }

  /** 后台任务完成收进合并窗（同轮多条到点合成一条公告）。 */
  private queueBgNotice(sessionId: string, name?: string): void {
    const prev = this.bgNoticeBuf.get(sessionId);
    if (prev) clearTimeout(prev.timer);
    const names = [...(prev?.names ?? []), ...(name ? [name] : [])];
    const count = (prev?.count ?? 0) + 1;
    const timer = setTimeout(() => this.flushBgNotice(sessionId), 1200);
    timer.unref?.();
    this.bgNoticeBuf.set(sessionId, { names, count, timer });
  }

  /** 兑现合并窗口：按条数与有无任务名选文案（四键文案与桌面 shell.ts 同文 ——
   *  落盘 text 是回退；双端 UI 按结构化 notice 载荷以本端 locale 重渲染）。 */
  private flushBgNotice(sessionId: string): void {
    const buf = this.bgNoticeBuf.get(sessionId);
    if (!buf) return;
    clearTimeout(buf.timer);
    this.bgNoticeBuf.delete(sessionId);
    if (!this.sessions.has(sessionId)) return; // 会话已删：不投递（防 ghost）
    const lang = this.settings.get().language === 'en' ? 'en' : 'zh';
    const r = bgNoticeRender({ names: buf.names, count: buf.count }, bgNoticeSeparator(lang));
    const text =
      lang === 'zh'
        ? r.key === 'bgNoticeDone' ? `后台任务已完成：${r.params.name}，结果将在本轮结束后自动接续。`
          : r.key === 'bgNoticeDoneUnnamed' ? '后台任务已完成，结果将在本轮结束后自动接续。'
          : r.key === 'bgNoticeDoneMany' ? `后台任务已完成：${r.params.names}（共 ${r.params.count} 个），结果将在本轮结束后自动接续。`
          : `${r.params.count} 个后台任务已完成，结果将在本轮结束后自动接续。`
        : r.key === 'bgNoticeDone' ? `Background task finished: ${r.params.name}; its result will continue in a follow-up turn.`
          : r.key === 'bgNoticeDoneUnnamed' ? 'Background task finished; its result will continue in a follow-up turn.'
          : r.key === 'bgNoticeDoneMany' ? `Background tasks finished: ${r.params.names} (${r.params.count} total); their results will continue in a follow-up turn.`
          : `${r.params.count} background tasks finished; their results will continue in a follow-up turn.`;
    const notice: BgDoneNotice = { type: 'bgDone', names: buf.names.slice(0, BG_NOTICE_MAX_NAMES), count: buf.count };
    this.deliverSessionSystemNote(sessionId, { kind: 'system', id: this.nextId(), turnId: -1, text, notice, createdAt: this.nowMs() });
  }

  private async appendSystemNote(sessionId: string, note: UnifiedMessage): Promise<void> {
    this.deliverSessionSystemNote(sessionId, note);
    await this.messageStore.whenIdle(sessionId);
  }

  /** 把 `detail` 原位写回本会话**最后一条切换分割线**（`⇄ …` 系统消息），并同步 渲染层内存。 */
  private patchDividerDetail(sessionId: string, detail: string): UnifiedMessage | undefined {
    return this.switchCoordinator.patchDividerDetail(sessionId, detail);
  }

  private rehomeHost(): CwdRehomeHost {
    return this.switchCoordinator.rehomeHost();
  }

  private async prepareCwdRehome(
    s: LiveSession,
    trailingNote: string | undefined,
    mergeNote?: { id: string; text: string },
  ): Promise<void> {
    return this.switchCoordinator.prepareCwdRehome(s, trailingNote, mergeNote);
  }

  /** 把「主进程已改写库内容」这件事送到渲染层：**只带 ops**（`put` 原位替换） */
  private forwardPatchedMessage(sessionId: string, message: UnifiedMessage, afterId: string | null): void {
    this.eventRouter.forwardPatchedMessage(sessionId, message, afterId);
  }

  /** 渲染层直发系统公告的 IPC 入口（自动切号等）：统一走 appendSystemNote
   *  落盘 + noteAppended 回声，手机端经 remoteService invalidate 重拉可见。 */
  async appendSystemText(sessionId: string, text: string): Promise<void> {
    const s = this.require(sessionId);
    const note: UnifiedMessage = { kind: 'system', id: this.nextId(), turnId: -1, text, createdAt: this.nowMs() };
    await this.appendSystemNote(s.meta.id, note);
  }

  private seedUsageOnStart(s: LiveSession, startupFacts?: MessageStartupFacts): Promise<void> {
    return runUsageSeedOnStart({
      getContextWindow: () => s.meta.contextWindow,
      getBranchSeedTokens: () => s.meta.branchSeedTokens,
      getSnapshot: () => this.lastUsageSnapshot.get(s.meta.id),
      isCurrent: () => this.sessions.get(s.meta.id) === s,
      getRuntimeGen: () => s.runtimeGen,
      findLastMessage: (accept) => startupFacts
        ? Promise.resolve(startupFacts.message)
        : this.messageStore.readStartupFactsAsync(s.meta.id, accept).then((facts) => facts.message),
      emit: (used, size) => this.onEngineEvent(s.meta.id, { type: 'usage.update', used, size, origin: 'resume-seed' }),
    });
  }

  /** 远端 buildRuntimeView 的 usage 回落（与 bg / shadowRefusal 同构）：事件缓存 缺失（引擎自手机连上以来未启动过）时从消息库种子推导，保证手机端冷连接 即见上下文占用。 */
  usageSnapshotFor(sessionId: string): { used: number; size: number } | undefined {
    return this.usageRuntimeCoordinator.usageSnapshotFor(sessionId);
  }

  /** 切模型后把上下文窗口即时同步到双端：目录/习得值已知且与当前缓存不同 时，合成一帧带 origin:'model-switch' 的 usage.update（标记为桥接帧， 非引擎实时上报）。 */
  private syncContextWindowForModel(sessionId: string, modelId: string): void {
    this.usageRuntimeCoordinator.syncContextWindowForModel(sessionId, modelId);
  }

  /** 切模型桥接的 used 兜底：**不读消息库**（usageSnapshotFor 的懒加载在大历史上
   *  实测 2.7s/458MB，切模型不能变成一次同步整库加载）。只认交接分支的占用种子。 */
  private seedSnapshotForBridge(sessionId: string): { used: number; size: number } | undefined {
    return this.usageRuntimeCoordinator.seedSnapshotForBridge(sessionId);
  }

  // ------------------------------------------------------- shadow-git 维护

  /** 影子 git 判拒状态 + 容量维护（判拒去重、单飞、7 天 gc 节流与 marker 语义
   *  见 session/shadowGitGuard.ts）。判拒是**工作区级能力状态**，不是对话事件 ——
   *  只广播瞬态事件，绝不写进消息流。 */
  private readonly shadowGuard: ShadowGitGuard;

  /** 会话所属工作区的判拒状态（null = 未拒用 / 尚未探测）。渲染层行条与手机端
   *  runtime 投影的同一真源：进程内记忆，重启后首次快照探测时重新学习。 */
  shadowRefusalFor(sessionId: string): ShadowRefusal | null {
    const cwd = this.sessions.get(sessionId)?.meta.cwd;
    if (!cwd) return null;
    return this.shadowGuard.refusalForCwd(cwd);
  }

  shadowMaintenance(mode: 'startup' | 'clean' | 'gc'): Promise<ShadowMaintResult> {
    return this.shadowGuard.maintenance(mode);
  }

  // -------------------------------------------------- message persistence

  /** 会话工作目录（工具服务解析模型传来的相对路径用）。 */
  cwdOf(sessionId: string): string | undefined {
    return this.worktreeCoordinator.cwdOf(sessionId);
  }

  /** 会话「额外工作区根」（多根会话中除 cwd 外的其余根）—— 斜线命令扫描用。 */
  extraRootsOf(sessionId: string): string[] {
    return this.worktreeCoordinator.extraRootsOf(sessionId);
  }

  /** 会话消息读取统一走 messageStore（内存权威；懒加载磁盘快照+journal）。
   *  孤儿态收敛在 store 加载期完成（读路径不再回写磁盘）：执行中/后台未结
   *  会话始终驻留内存，天然跳过收敛——与旧「busy 时不收敛」同语义。 */
  getMessages(sessionId: string): UnifiedMessage[] {
    return this.messageStore.get(sessionId);
  }

  /** Workflow 子代理执行过程：按 (messageId, agentId) 读该 agent 的逐字转录。 */
  async workflowAgentTranscript(
    sessionId: string,
    messageId: string,
    agentId: string,
  ): Promise<WorkflowAgentTranscript> {
    return this.persistenceCoordinator.workflowAgentTranscript(sessionId, messageId, agentId);
  }

  private cacheSubagentTranscript(key: string, entry: SubagentTranscriptCacheEntry): void {
    this.persistenceCoordinator.cacheSubagentTranscript(key, entry);
  }

  private clearSubagentTranscriptCache(sessionId: string): void {
    this.persistenceCoordinator.clearSubagentTranscriptCache(sessionId);
  }

  /** 远程（手机端）标记计划消息「已实施」：主进程直写后立即同步渲染层内存
   * （sessionPlanImplemented 推送），渲染层视图经推送按 id 定格。 */
  async markPlanImplemented(sessionId: string, messageId: string): Promise<boolean> {
    return this.persistenceCoordinator.markPlanImplemented(sessionId, messageId);
  }

  /** 就地改写落库的赛马结果卡（交付态翻案：人工放行）。 */
  async patchRaceResultCard(req: SessionRaceResultPatchRequest): Promise<boolean> {
    return this.persistenceCoordinator.patchRaceResultCard(req);
  }

  /** 整包替换（fork/切引擎历史复制、undo 截断后的整体写）。 */
  saveMessages(sessionId: string, messages: UnifiedMessage[]): Promise<void> {
    return this.persistenceCoordinator.saveMessages(sessionId, messages);
  }

  async flushMessageWrites(sessionId?: string): Promise<void> {
    return this.persistenceCoordinator.flushMessageWrites(sessionId);
  }

  /** 磁盘快照 mtime（未驻留会话的内容戳依据；缺失返回 0 = 永不复用旧缓存）。 */
  private diskMtimeMs(sessionId: string): number {
    try {
      return statSync(this.messagesFile(sessionId)).mtimeMs;
    } catch {
      return 0;
    }
  }

  private messagesFile(sessionId: string): string {
    // 构造期捕获的目录（与 `metaFile` / messageStore 同源）：本函数被 3s 防抖的
    // `warmupUsageRowCache` 与异步写链调用，现取目录同样会让迟到写串到别的用例。
    return join(this.userDataDir, 'messages', `${sessionId}.json`);
  }
  // -------------------------------------------------------- global search
  // -------------------------------------------------------- global search

  /** 跨会话全文搜索：先匹配标题，再按家族时间戳降序扫描消息文件匹配内容。 */
  async search(req: SessionSearchRequest): Promise<SearchHit[]> {
    return this.persistenceCoordinator.search(req);
  }

  // -------------------------------------------------------- usage stats

  /** 模型名归一（聚合 key）：claude 别名槽位（sonnet/opus/haiku/fable/default/custom）
   *  解析为实际后端模型（读 ~/.claude/settings.json env，非别名原样返回）——不限引擎
   *  （引擎切换/分叉后 claude 时期写入的行挂在当前引擎下）；全引擎统一去
   *  `provider/modelID` 前缀（opencode/omp 的 slug 及 kimi 等透传上游名）；剥离方括号
   *  后缀（上下文窗口/档位标记，如 `deepseek-v4-pro[1M]`、`minimax-m3[1m]`）；最终转小写
   *  （`MiniMax-M3`/`minimax-m3` 合桶）。
   *
   *  **冒号前缀**（`wb:global:deepseek-v4.1-flash`、`deepseek:deepseek-flash`、
   *  `openrouter/qwen/qwen3.8-27b:free`）同样剥掉 —— 那是 cc-switch 生成目录里的
   *  供应商分段，不是模型身份的一部分。不剥的后果是**按模型明细整行消失**：
   *  费率表按裸模型名建键，查不到费率的段 `costUsd = 0`，而 `ownUsageCost` 的
   *  byModel 只收 `costUsd > 0` 的桶 → 该模型在面板里连行都没有（2026-09-25 用户
   *  实测：会话 2.66 亿 token 里 2.17 亿的 `wb:global:…` 整段不见，只剩 k3 与
   *  deepseek-flash 两行）。与 `modelContextWindow` 的冒号后缀兜底同一判据
   *  （那边从目录侧、这边从用量侧），两处必须同口径。 */
  static normalizeModelName(model: string): string {
    return normalizeModelName(model);
  }

  /** 实例端口形态，供通过 `SessionQueryPort` 消费而不直接值引用 `SessionManager` 类。 */
  normalizeModelName(model: string): string {
    return SessionManager.normalizeModelName(model);
  }

  private loadUsageRowCache(): void {
    this.usageLedgerCoordinator.loadUsageRowCache();
  }
  private schedulePersistUsageRowCache(): void {
    this.usageLedgerCoordinator.schedulePersistUsageRowCache();
  }

  private async persistUsageRowCacheNow(): Promise<void> {
    return this.usageLedgerCoordinator.persistUsageRowCacheNow();
  }

  private scheduleWarmupUsageRowCache(): void {
    this.usageLedgerCoordinator.scheduleWarmupUsageRowCache();
  }

  /** 索引预算闸：用插入序做 LRU（淘汰从队头、刷新移到尾部），O(1)。 */
  private dropSearchIndex(sessionId: string): void {
    this.persistenceCoordinator.dropSearchIndex(sessionId);
  }

  /** 单个会话累计估算费用（会话顶栏「本对话累计用量」）： = 会话自身消耗（ownUsageCost）+ 赛马归并 —— 本对话作为宿主发起的全部 赛马的角色会话消耗。 */
  sessionUsageCost(sessionId: string): SessionUsageCost {
    return this.usageRuntimeCoordinator.sessionUsageCost(sessionId);
  }

  /** 读取单会话当前累计用量与费用快照（不含赛马归并；用于派生会话终止回收前留档）。 */
  snapshotSessionUsage(sessionId: string): { usage: UsageInfo; costUsd?: number; resolvedModel?: string } | undefined {
    return this.usageRuntimeCoordinator.snapshotSessionUsage(sessionId);
  }

  /** 单会话自身消耗（不含赛马归并） */
  private ownUsageCost(sessionId: string): {
    cost: SessionUsageCost;
    rows: { calls: number; input: number; output: number; cached: number };
    genMs: number;
    rateMs: number;
    rateOutput: number;
  } | null {
    return this.usageRuntimeCoordinator.ownUsageCost(sessionId);
  }

  /** 单条回答（turn_end 统计行）费用估算：渲染层传当前消息快照批量计算， 因此新回合无需等消息文件落盘，历史行也能按当前费率表即时重算。 */
  turnUsageCosts(sessionId: string, turns: TurnUsageCostRequest[]): TurnUsageCost[] {
    return this.usageRuntimeCoordinator.turnUsageCosts(sessionId, turns);
  }

  private static rowSegments(row: UsageRow) {
    return rowSegments(row);
  }

  /** 聚合各会话消息文件里的 turn_end 用量（含统一折算 USD 的费用估算）：requests 口径为 */
  usageStats(query: UsageStatsQuery): UsageStatsResult {
    return this.usageLedgerCoordinator.usageStats(query);
  }

  /** 会话的**权威来源行**（幻影检查点行判据的比对基）：消息文件 `turn_end` ∪ 回退台账 ∪ 删除台账。 */
  private authoritativeRowsFor(sessionId: string): AuthoritativeRow[] {
    return this.usageLedgerCoordinator.authoritativeRowsFor(sessionId);
  }

  /** 台账里的 claude 累计行 → 逐回合增量（单点，读侧与写侧共用）。 */
  private repairLedgerRows(sessionId: string, engine: LedgerEngineId, rows: readonly UsageRow[]): UsageRow[] {
    return this.usageLedgerCoordinator.repairLedgerRows(sessionId, engine, rows);
  }

  /** 缓存条目的**内容新鲜度**（行命中与「缓存的 mtimeMs 是否可信」共用同一判据）： - 驻留：条目必须由**本代**（本进程）算出，且 `r<rev>` 与当前内容戳一致。 */
  private usageRowCacheFresh(
    sessionId: string,
    hit: { resident?: boolean; gen?: string; stamp?: string; diskStamp?: string },
  ): boolean {
    return this.usageLedgerCoordinator.usageRowCacheFresh(sessionId, hit);
  }

  private usageRows(
    sessionId: string,
    fallbackModel?: string,
    fallbackEngine?: LedgerEngineId,
    /** 本会话创建时刻（继承行判据）。**删除路径必须显式传入**：该路径已先执行
     *  `this.sessions.delete(sessionId)`，回读恒为 undefined → `isInheritedTurnEnd`
     *  对每行都返回 false，继承行过滤静默失效并沉淀进全局台账（实测 46 条目 /
     *  770 行 / 5.37e9 token 与存活会话逐指纹重复）。其余调用点缺省回读 meta。 */
    sessionCreatedAt?: number,
  ): UsageRow[] {
    return this.usageLedgerCoordinator.usageRows(sessionId, fallbackModel, fallbackEngine, sessionCreatedAt);
  }

  /** Kill every child process — called on app quit (anti-orphan). */
  async disposeAll(): Promise<void> {
    this.offProtocolIssue();
    await this.runtimeLifecycle.disposeAll();
    this.persistenceCoordinator.clearAll();
    this.usageLedgerCoordinator.clearAll();
    this.eventRouter.clearAll();
    this.steerEcho.clearAll();
    this.queueCoordinator.clearAll();
    this.outbox.dispose();
    this.commandCausality.clearAll();
    this.clearBgNoticeTimers();
    this.clearDeferredRealizeTimers();
    this.swarmCoordinator.clearAll();
    for (const store of [
      this.pendingGoalDoneMsg,
      this.goalDispatchInFlight,
      this.goalStatus,
      this.goalClocks,
      this.deferredCompletion,
      this.retiredPromptMarks,
      this.pendingDispatchAborts,
      this.pendingDispatchMeta,
      this.userStopPending,
      this.steerCancelInFlight,
      this.recoveredChangeSessions,
      this.compactingSessions,
      this.forkEngineInflight,
      this.worktreeOpsBusy,
      this.dispatchingCount,
      this.turnText,
      this.turnOpen,
      this.turnFresh,
      this.turnFallback,
      this.turnPlanDoc,
      this.turnOutputDuration,
      this.turnIdBase,
      this.maxSessionTurnId,
      this.bgFlushTs,
      this.liveSnippets,
      this.scanSettle,
      this.lastUsageSnapshot,
      this.usageSeedCache,
      this.rehomeTrimCache,
      this.seedPreserve,
      this.seedErroredTurns,
      this.seedInflight,
      this.foldPrevPlanMode,
      this.runtimeSnaps,
      this.towerSnapshots,
      this.towerSnapshotInFlight,
      this.towerSnapshotForce,
      this.subagentApplyPending,
      this.sharedSubagentApplyPending,
      this.subagentEvidence,
      this.closingSessions,
      this.closingInFlight,
      this.adapterDisposals,
      this.undoingSessions,
      this.runtimeWireRecorders,
    ] as const) {
      store.clear();
    }
  }

  // ---------------------------------------------------------------- private

  private async handoverAntigravityAccount(sessionId: string, slot: AntigravityAccountSlotId, replayOriginal: boolean): Promise<void> {
    return this.runtimeLifecycle.handoverAntigravityAccount(sessionId, slot, replayOriginal);
  }

  /** 适配器事件 sink 的唯一构造点：捕获 `(sessionId, epoch)`，事件到达时按会话 当前代比对。 */
  private adapterEventSink(sessionId: string, adapterEpoch: number): (event: EngineEvent) => void {
    return (event: EngineEvent): void => this.onEngineEvent(sessionId, event, adapterEpoch);
  }

  /** @param adapterEpoch 构造期捕获的事件世代（见 LiveSession.adapterEpoch）：
   *  本适配器的 sink 绑定这个号，之后会话只要推进 epoch（close/rehome/suspend/
   *  CLI 升级/engine-exited），它的任何帧都会在 onEngineEvent 入口被丢弃。 */
  private async buildAdapter(meta: SessionMeta, resumeSessionId?: string, startupFacts?: MessageStartupFacts, adapterEpoch = 0): Promise<FacetedEngineAdapter> {
    const sink = this.adapterEventSink(meta.id, adapterEpoch);
    if (this.options.adapterFactory) {
      const injected = await this.options.adapterFactory(meta.engine, meta.id, { meta, sink, resumeSessionId, startupFacts, adapterEpoch });
      asSteerBoundaryNotifying(injected)?.setSteerBoundaryListener(() => {
        if ((this.sessions.get(meta.id)?.adapterEpoch ?? 0) === adapterEpoch) this.turnOrdering.noteSteerBoundary(meta.id);
      });
      return injected;
    }
    const settings = this.settings.get();
    const extraRoots = this.extraRootsOf(meta.id);
    const builtinMcp = collectBuiltinMcp(this.builtinMcpProviders.values(), {
      sessionId: meta.id,
      meta,
      settings,
      engine: meta.engine,
    });
    const mcpEntries = settings.mcpManager ? settings.mcpServers : [];
    const effectiveResumeSessionId = engineDescriptorOf(meta.engine).isResumeBlockedByCwd(meta, resumeSessionId)
      ? undefined
      : resumeSessionId;
    const quietResumeFallback = effectiveResumeSessionId
      ? !(startupFacts ?? await this.messageStore.readStartupFactsAsync(meta.id, () => false)).hasHistory
      : undefined;
    const runtimeWire = this.runtimeWireRecorderFor(meta);
    const subagentDefs = this.resolveSubagentDefs(meta);
    const adapter = await buildEngineAdapterFromRegistry({
      meta,
      settings,
      userDataDir: this.userDataDir,
      sink,
      hosts: {
        kapHost: this.kapHost,
        opencodeHost: this.opencodeHost,
        opencodeHub: this.opencodeHub,
        dshHost: this.dshHost,
        dshCatalog: this.dshCatalog,
      },
      resumeSessionId,
      effectiveResumeSessionId,
      quietResumeFallback,
      startupFacts,
      extraRoots,
      builtinMcp,
      mcpEntries,
      runtimeWire,
      subagentDefs,
    });
    asSteerBoundaryNotifying(adapter)?.setSteerBoundaryListener(() => {
      if ((this.sessions.get(meta.id)?.adapterEpoch ?? 0) === adapterEpoch) {
        this.turnOrdering.noteSteerBoundary(meta.id);
      }
    });
    return adapter;
  }

  /** 适配器局部回合号 → 会话全局回合号（同一适配器代内 base 恒定、局部号 单调递增 → 全局号单调）。 */
  private withSessionTurnId(sessionId: string, event: EngineEvent): EngineEvent {
    return this.usageRuntimeCoordinator.withSessionTurnId(sessionId, event);
  }

  /** LLM 输出流耗时（t/s 分母）跟踪：在 turn.ended 上补 outputDurationMs。 */
  private trackTurnOutputDuration(sessionId: string, event: EngineEvent): EngineEvent {
    return this.usageRuntimeCoordinator.trackTurnOutputDuration(sessionId, event);
  }

  private sessionMaxTurnId(sessionId: string, startupFacts: MessageStartupFacts): number {
    return this.usageRuntimeCoordinator.sessionMaxTurnId(sessionId, startupFacts);
  }

  // ------------------------------------------------ 在途兜底记账（checkpoint ledger）

  /** 构造兜底台账行。 */
  private checkpointRow(
    turnId: number | undefined,
    model: string,
    calls: number,
    input: number,
    output: number,
    cached: number,
    contextUsed: number | undefined,
    ts = Date.now(),
    engine?: LedgerEngineId,
    /** 按模型分账（多模型回合才有；各段之和 ≡ 上面三个总量参数）。 */
    byModel?: UsageModelSegment[],
    /** 随本批 token 同批入账的派生模型流生成时长（ms）：异步子代理批次才有。
     *  刻意只作数据列 —— 严禁进 merge 键/内容指纹（否则历史副本双计）。 */
    genMs?: number,
    /** 本行内**子会话**工具调用次数（dsh 子代理/workflow 成员补读）。同样只作数据列，
     *  严禁进 merge 键/内容指纹。 */
    toolCalls?: number,
    outputDurationMs?: number,
    checkpointSource?: UsageRow['checkpointSource'],
  ): UsageRow {
    return this.usageRuntimeCoordinator.checkpointRow(turnId, model, calls, input, output, cached, contextUsed, ts, engine, byModel, genMs, toolCalls, outputDurationMs, checkpointSource);
  }

  /** **冲账**：把「引擎已发生、但不属于任何在途回合」的用量落成兜底台账行。 */
  /**
   * 路径 B 的静默窗复核：账本归零只登记「待兑现」，等引擎真正静默后再落完成语义。
   *
   * 为什么不能当场兑现：引擎在最后一个后台子代理结束时**立刻自起接续回合**，
   * `background.status{alive:0,pending:0}` 与接续回合的 `turn.started` 走同一批
   * 事件、到达顺序无保证。只看「此刻 turnOpen 为空」就会在引擎刚要开跑时盖章报喜
   * （2026-11-09 真机实证：10:35:31 通知任务完成，引擎随后又干了 13 分钟）。
   *
   * 判据是**活性**而非时钟：窗口内只要还有任何引擎事件（`adapterLastUsedAt` 前进
   * 或回合仍在开），就顺延一轮；`adapterLastUsedAt` 此前只用于「能不能杀」，这里
   * 复用同一信号回答「在不在跑」。
   */
  private scheduleDeferredRealize(sessionId: string): void {
    this.usageRuntimeCoordinator.scheduleDeferredRealize(sessionId);
  }

  private flushBackgroundUsage(sessionId: string, adapterOverride?: FacetedEngineAdapter): void {
    this.usageRuntimeCoordinator.flushBackgroundUsage(sessionId, adapterOverride);
  }

  /** 引擎事件中枢的兜底记账钩子（onEngineEvent 在 withSessionTurnId 之后调用 —— event.turnId 已是会话全局号，与渲染层 turn_end 行同空间，去重键天然对齐）。 */
  private trackUsageCheckpoint(sessionId: string, event: EngineEvent): void {
    this.usageRuntimeCoordinator.trackUsageCheckpoint(sessionId, event);
  }

  /** 周期检查点（纯闪退兜底）：在途回合快照值有变化才 merge 写盘；同回合键
   *  覆盖为最新累计值（非增量，永不叠加），强杀最多丢最后一个间隔。 */
  private sweepUsageCheckpoints(): void {
    this.usageRuntimeCoordinator.sweepUsageCheckpoints();
  }

  /** 宿主服务受控事件注入白名单口（不经 adapterEpoch/withSessionTurnId/turnOrdering）。
   *  仅放行 tool.upsert / permission.request|resolved / background.task.*，关闭状态拒收。 */
  injectHostEvent(sessionId: string, event: EngineEvent): boolean {
    if (this.shuttingDown) return false;
    const s = this.sessions.get(sessionId);
    if (!s || (s.meta.status === 'closed' && !this.agyRecovery.isHandovering(sessionId))) return false;
    const verdict = classifyHostEvent(
      event,
      (taskId) => this.backgroundTasksSnapshot(sessionId)?.tasks.some((t) => t.id === taskId && t.owner === 'host') === true,
    );
    if (verdict.kind === 'background') {
      this.bgTasksFor(sessionId)?.applyEvent(event as BackgroundTaskEngineEvent);
      return true;
    }
    if (verdict.kind === 'reject') {
      if (verdict.unsupportedType) {
        log.warn('session', 'injectHostEvent rejected unsupported event type', { sessionId, type: event.type });
      }
      return false;
    }
    this.maybeNotify(s.meta, event);
    this.emitLocal(sessionId, event);
    this.forward(sessionId, event);
    if (!this.turnOpen.has(sessionId)) {
      this.messageStore.flush(sessionId);
    }
    return true;
  }

  private onEngineEvent(sessionId: string, event: EngineEvent, adapterEpoch?: number): void {
    this.eventRouter.onEngineEvent(sessionId, event, adapterEpoch);
  }

  /** Goal 完成通知（聚焦与否都入中心；OS toast 由中心判失焦）— 调用方已判过「曾活跃」。 */
  private notifyGoalComplete(meta: SessionMeta, objective: string): void {
    this.eventRouter.notifyGoalComplete(meta, objective);
  }

  /** 「任务完成」通知统一出口：turn.ended 正常路径与后台 drain（路径 B）
   *  共用 —— 先落库通知中心（永不丢），失焦弹窗由中心判定。 */
  private notifyTaskComplete(meta: SessionMeta): void {
    this.eventRouter.notifyTaskComplete(meta);
  }

  /** 事件通知：先落库通知中心（永不丢），OS toast 仅失焦时由中心补弹。 */
  private maybeNotify(meta: SessionMeta, event: EngineEvent): void {
    this.eventRouter.maybeNotify(meta, event);
  }

  /** 显式撤回在途时的 `steer.cancelled` 跟踪键。 */
  private steerCancelKey(sessionId: string, messageId: string): string {
    return this.promptCoordinator.steerCancelKey(sessionId, messageId);
  }

  private forward(sessionId: string, event: EngineEvent): void {
    this.eventRouter.forward(sessionId, event);
  }

  /** 立即冲刷在途合批（不等 16ms 窗口到点）：用于「必须排在某个 IPC 之前」的 信封序场景。 */
  private flushBatchNow(): void {
    this.eventRouter.flushBatchNow();
  }

  /** 合批窗口到点：一次性把积压事件发给渲染层；目标销毁/退出时清空。 */
  private flushBatch(): void {
    this.eventRouter.flushBatch();
  }

  /** 会话元数据变更监听（返回取消函数）；persistMetas 完成时触发。 */
  onMetasChanged(listener: () => void): () => void {
    return this.eventRouter.onMetasChanged(listener);
  }

  /** 立即广播台账变更（不等 persistMetas 的 200ms 防抖落盘）。 */
  notifyMetasChanged(): void {
    this.eventRouter.notifyMetasChanged();
  }

  private emitMetasChanged(): void {
    this.eventRouter.emitMetasChanged();
  }

  /** 内部订阅某会话的引擎事件（返回取消函数）；赛马编排器据此观察
   *  turn.ended 推进阶段，与 renderer 事件转发互不影响。 */
  subscribe(sessionId: string, cb: (event: EngineEvent) => void): () => void {
    return this.eventRouter.subscribe(sessionId, cb);
  }

  private emitLocal(sessionId: string, event: EngineEvent): void {
    this.eventRouter.emitLocal(sessionId, event);
  }

  /** 本回合正文重置点（turnText/fallback/计划文档一并清）。 */
  private resetTurnText(sessionId: string, opts?: { keepPlanDoc?: boolean }): void {
    this.eventRouter.resetTurnText(sessionId, opts);
  }

  private trackTurnText(sessionId: string, event: EngineEvent): void {
    this.eventRouter.trackTurnText(sessionId, event);
  }

  /** 最新一个回合的助手正文（赛马角色间产物交接用）。 */
  transcript(sessionId: string): string {
    return this.persistenceCoordinator.transcript(sessionId);
  }

  /** 会话实时运行摘要（优先内存 liveSnippets，回退到最近 assistant 文本消息）。 */
  getLiveSnippet(sessionId: string): string | undefined {
    return this.persistenceCoordinator.getLiveSnippet(sessionId);
  }

  /** 监听会话实时输出变动（萌宠等气泡订阅）。 */
  onLiveActivity(listener: (sessionId: string, snippet: string) => void): () => void {
    return this.persistenceCoordinator.onLiveActivity(listener);
  }

  private emitLiveSnippet(sessionId: string, snippet: string): void {
    this.persistenceCoordinator.emitLiveSnippet(sessionId, snippet);
  }

  /** 赛马交接/计时用的引擎身份（引擎 id + 引擎侧会话 id）；会话不存在 → undefined。 */
  engineRef(sessionId: string): { engine: EngineId; engineSessionId?: string } | undefined {
    const m = this.sessions.get(sessionId)?.meta;
    return m ? { engine: m.engine, engineSessionId: m.engineSessionId } : undefined;
  }

  adapterEpochOf(sessionId: string): number {
    return this.sessions.get(sessionId)?.adapterEpoch ?? 0;
  }

  turnSettlementProfileFor(sessionId: string, engineVersion?: string): TurnSettlementKernelProfile | undefined {
    const s = this.sessions.get(sessionId);
    return s ? resolvePluginProtocolProfile(s.meta.engine, engineVersion)?.turnSettlement : undefined;
  }

  /** 赛马费用估算用的会话模型名（用户选择值，可能为 claude 别名槽位，
   *  调用方须经 SessionManager.normalizeModelName 归一）；会话不存在 → undefined。 */
  sessionModelOf(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.meta.modelId;
  }

  /** Builder 改动的文本摘要（供审计角色对照 diff）；无改动返回空串， 占位文案由调用方（auditPrompt）决定。 */
  async changesDigest(sessionId: string): Promise<string> {
    return this.lifecycleOpsCoordinator.changesDigest(sessionId);
  }

  private require(sessionId: string): LiveSession {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`unknown session: ${sessionId}`);
    return s;
  }

  /** 刷新该会话自身的 updatedAt 后落盘（排序期家族冒泡由 computeFamilyTimestamps 承载）。 */
  private touch(meta: SessionMeta): void {
    meta.updatedAt = this.nowMs();
    this.persistMetas();
  }

  /** 纯聊天会话的 scratch 目录根（应用自管，非用户工作区）。 */
  private scratchRoot(): string {
    return this.runtimeLifecycle.scratchRoot();
  }

  /** 会话删除时清理其自管产物（仅 `delete()` 调用；**不可**挂 `close()`） */
  private removeSessionArtifacts(meta: SessionMeta): void {
    this.persistenceCoordinator.removeSessionArtifacts(meta);
  }

  private scratchDirOf(id: string): string {
    return this.runtimeLifecycle.scratchDirOf(id);
  }

  private makeScratchDir(id: string): string {
    return this.runtimeLifecycle.makeScratchDir(id);
  }

  private get metaFile(): string {
    return join(this.userDataDir, 'sessions.json');
  }

  /** sessions.json 防抖 + 异步原子写：状态变更频繁但无需每次同步阻塞
   *  事件循环；退出时由 disposeAll 强制 flush。 */
  private persistMetas(): void {
    if (this.persistMetasTimer) return;
    this.persistMetasTimer = setTimeout(() => {
      this.persistMetasTimer = null;
      void this.persistMetasNow();
    }, 200);
  }

  persistMetasNow(): Promise<void> {
    const file = this.metaFile;
    const run = async (): Promise<void> => {
      try {
        await writeJsonAtomic(file, this.list());
      } catch (err) {
        log.error('session', 'persist sessions.json failed', { count: this.sessions.size }, err);
      }
    };
    const next = this.metaWriteChain.then(run, run);
    this.metaWriteChain = next;
    next.finally(() => this.emitMetasChanged()).catch(() => {});
    return next;
  }

  private adapterEpochFor(s: LiveSession): number {
    return s.adapterEpoch ?? 0;
  }

  private knownModelsFor(sessionId: string): { current: string; available: string[] } | undefined {
    return this.runtimeSnaps.get(sessionId)?.models;
  }

  private clearTimerMap<T>(map: Map<string, T>, timerOf: (v: T) => ReturnType<typeof setTimeout>, sessionId?: string): void {
    if (sessionId !== undefined) {
      const entry = map.get(sessionId);
      if (entry !== undefined) { clearTimeout(timerOf(entry)); map.delete(sessionId); }
      return;
    }
    for (const entry of map.values()) clearTimeout(timerOf(entry));
    map.clear();
  }

  private clearBgNoticeTimers(sessionId?: string): void {
    this.clearTimerMap(this.bgNoticeBuf, (e) => e.timer, sessionId);
  }

  private clearDeferredRealizeTimers(sessionId?: string): void {
    this.clearTimerMap(this.deferredRealizeTimers, (t) => t, sessionId);
  }

  private forgetSessionRuntimeStateOnClose(sessionId: string): void {
    this.turnInvariants.evaluateSilentFinalize(sessionId, this.sessions.get(sessionId)?.meta.engine);
    this.turnInvariants.reset(sessionId);
    this.turnClock.forgetSession(sessionId);
    this.eventRouter.forgetRuntimeFold(sessionId);
    this.clearBgNoticeTimers(sessionId);
    for (const store of [
      this.inFlightTurn,
      this.turnOpen,
      this.liveSnippets,
      this.turnText,
      this.turnError,
      this.userStopPending,
      this.foldPrevPlanMode,
      this.deferredCompletion,
      this.pendingGoalDoneMsg,
    ] as const) {
      store.delete(sessionId);
    }
  }

  private onSessionDeletedState(sessionId: string, deletedMeta: SessionMeta): void {
    this.turnInvariants.evaluateSilentFinalize(sessionId, deletedMeta.engine);
    this.flightRecorder.forgetSession(sessionId);
    this.turnClock.forgetSession(sessionId);
    this.turnInvariants.forget(sessionId);
    this.clearBgNoticeTimers(sessionId);
    this.changes.clear(sessionId);
    this.removeSessionArtifacts(deletedMeta);
    this.eventRouter.forgetSession(sessionId);
    this.clearDeferredRealizeTimers(sessionId);
    for (const store of [
      this.runtimeWireRecorders,
      this.goalStatus,
      this.goalClocks,
      this.goalDispatchInFlight,
      this.pendingGoalDoneMsg,
      this.handoverReceipts,
      this.turnText,
      this.turnFallback,
      this.turnPlanDoc,
      this.turnFresh,
      this.lastUsageSnapshot,
      this.usageSeedCache,
      this.rehomeTrimCache,
      this.liveSnippets,
      this.turnOpen,
      this.inFlightTurn,
      this.turnOutputDuration,
      this.turnIdBase,
      this.maxSessionTurnId,
      this.bgFlushTs,
      this.deferredCompletion,
      this.retiredPromptMarks,
      this.pendingDispatchAborts,
      this.userStopPending,
      this.recoveredChangeSessions,
      this.foldPrevPlanMode,
      this.scanSettle,
      this.turnError,
      this.retryPromptMarkers,
      this.seedPreserve,
      this.seedErroredTurns,
      this.seedInflight,
      this.runtimeSnaps,
    ] as const) {
      store.delete(sessionId);
    }
    const retryChain = this.retryChains.get(sessionId);
    if (retryChain) {
      retryChain.dispose();
      this.retryChains.delete(sessionId);
    }
    const steerPrefix = `${sessionId}\u0000`;
    for (const k of [...this.steerCancelInFlight.keys()]) {
      if (k.startsWith(steerPrefix)) this.steerCancelInFlight.delete(k);
    }
    this.dropTowerSnapshot(sessionId);
    this.swarmCoordinator.drop(sessionId);
  }

  private clearBackgroundTimers(): void {
    if (this.idleAdapterSweep) {
      clearInterval(this.idleAdapterSweep);
      this.idleAdapterSweep = null;
    }
    if (this.usageCheckpointSweep) {
      clearInterval(this.usageCheckpointSweep);
      this.usageCheckpointSweep = null;
    }
    this.usageLedgerCoordinator.disposeTimers();
    this.clearDeferredRealizeTimers();
    this.clearBgNoticeTimers();
    if (this.persistMetasTimer) {
      clearTimeout(this.persistMetasTimer);
      this.persistMetasTimer = null;
    }
  }


  private loadPersistedMetas(): void {
    this.persistenceCoordinator.loadPersistedMetas(this.metaFile);
  }
}
