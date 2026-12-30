/**
 * sessionPort — 会话子系统的显式结构化窄命令/查询/领域事件端口。
 *
 * 硬规则（P4.1）：零 `import type { SessionManager }`、零 `Pick<SessionManager, ...>`；
 * `app` / `race` / `cron` / `remote` 只依赖此处声明的显式方法契约，
 * `SessionManager` 在类声明处 `implements SessionPort` 由编译器强制结构满足。
 */

import type { BackgroundTaskSnapshot } from '@shared/backgroundTask';
import type { CancelSessionResult, OutboxMutationResult, SessionCreateRequest, SessionRaceResultPatchRequest } from '@shared/ipc';
import type { RaceBuilderChangeSummary, RaceBuilderRevertResult, RaceGroup } from '@shared/race';
import type { RaceContextSnapshot } from '@shared/raceContext';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';
import type { EffortSwitchEffect } from '@shared/effortSwitchEffect';
import type { ModelSwitchEffect } from '@shared/modelSwitchEffect';
import type { SessionLinkDraftItem, SessionLinkPromptMeta } from '@shared/sessionLink';
import type {
  ChatSelection,
  EngineEvent,
  EngineId,
  EngineSwitchOptions,
  PermissionMode,
  PromptDeliveryResult,
  PromptOrigin,
  RaceResultHandoffState,
  RaceResultPayload,
  SessionMeta,
  SessionUsageCost,
  ShadowRefusal,
  SlashCommandInfo,
  SteerCancelResult,
  UnifiedMessage,
  WebDebugCard,
} from '@shared/types';
import type { AntigravityRecoveryOutcome } from '../engine/antigravity/antigravityRecovery';
import type { TurnSettlementKernelProfile } from '../engine/ir';
import type { CommandSettlement } from '../engine/session/commandCausality';
import type { SessionDomainEventPort } from '../engine/session/domainEventPort';
import type { EngineHandoverReceipt } from '../engine/session/sessionTypes';
import type { OutboxEnqueueInput } from '../outbox/types';

export type { SessionDomainEventPort } from '../engine/session/domainEventPort';

export interface PassiveRaceResultCardRequest {
  sessionId: string;
  raceId: string;
  prompt: string;
  delivery: Omit<RaceResultPayload, 'raceId' | 'prompt'>;
  lang?: 'zh' | 'en';
  /** 仅在持久化真正落盘后调用（用于延迟盖章 `deliveredReceiptKey`）。 */
  onPersisted?: () => void;
  /** true = 立即落库（如 Exit ① 派发前或启动对账补建），不走回合边界挂起队列。 */
  immediate?: boolean;
}

export interface RemoteRuntimeSnapshotView {
  models?: { current: string; available: string[] };
  thinking?: { current: string; available: string[]; model?: string };
  modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
  commands?: SlashCommandInfo[];
}

/** 会话只读查询端口（显式契约，解耦 `SessionManager` 实现）。 */
export interface SessionQueryPort {
  list(): SessionMeta[];
  metaOf(sessionId: string): SessionMeta | undefined;
  hasSession(sessionId: string): boolean;
  isArchived(sessionId: string): boolean;
  isSessionBusy(sessionId: string): boolean;
  isCancelling(sessionId: string): boolean;
  worktreeOpBlocking(sessionId: string): boolean;
  /** 宽口径后台任务活跃判定（`@shared/toolPresentation#hasActiveBackgroundWork`，覆盖全部后台任务来源）。 */
  hasActiveBackgroundWork(sessionId: string): boolean;
  isWorkspaceBusy?(sessionId: string): boolean;
  isDispatching?(sessionId: string): boolean;
  isUserStopped?(sessionId: string): boolean;
  liveRaceWriteLockKey?(sessionId: string): string | undefined;
  getMessages(sessionId: string): UnifiedMessage[];
  getMessagesAsync?(sessionId: string): Promise<UnifiedMessage[]>;
  getHydratedMessagesSync?(sessionId: string): UnifiedMessage[];
  transcript(sessionId: string): string;
  changesDigest(sessionId: string): Promise<string>;
  changesDigestMany?(sessionIds: readonly string[]): Promise<string>;
  changesList(sessionId: string, opts?: import('@shared/changesVisibility').ChangesListOptions): Promise<import('@shared/ipc').SessionChangeEntry[]>;
  awaitChangeRecovery(sessionId: string): Promise<void>;
  scratchRoot(): string;
  scratchDirOf(sessionId: string): string;
  sessionModelOf(sessionId: string): string | undefined;
  normalizeModelName(model: string): string;
  engineRef(sessionId: string): { engine: EngineId; engineSessionId?: string } | undefined;
  adapterEpochOf(sessionId: string): number;
  turnSettlementProfileFor(sessionId: string, engineVersion?: string): TurnSettlementKernelProfile | undefined;
  handoverReceipt(sessionId: string): EngineHandoverReceipt | undefined;
  automatedPromptBlockingStatus(sessionId: string): 'running' | 'awaiting' | null;
  waitTurnQuiescence?(sessionId: string, signal?: AbortSignal): Promise<void>;
  commandIdForTurn(sessionId: string, turnId: number, producerEpoch?: number): string | undefined;
  pendingAccountRecovery(sessionId: string): Promise<AntigravityRecoveryOutcome> | undefined;
  remoteRuntimeSnapshot?(sessionId: string): RemoteRuntimeSnapshotView | undefined;
  runtimeSnapshotFor?(sessionId: string): RemoteRuntimeSnapshotView | undefined;
  backgroundTasksSnapshot(sessionId: string): BackgroundTaskSnapshot | null;
  remoteBackgroundCounts?(sessionId: string): { alive: number; pending: number } | undefined;
  backgroundCountsFor?(sessionId: string): { alive: number; pending: number } | undefined;
  shadowRefusalFor(sessionId: string): ShadowRefusal | null;
  usageSnapshotFor(sessionId: string): { used: number; size: number } | undefined;
  towerSnapshotFor(sessionId: string): import('@shared/types').TowerSnapshot | null;
  towerRunningFor(sessionId: string): number | undefined;
  turnElapsedFor(sessionId: string): { id: string; ms: number } | undefined;
  messageStampForRemote(sessionId: string): string | undefined;
  sessionUsageCost(sessionId: string): SessionUsageCost;
  sessionUsageCostAsync?(sessionId: string): Promise<SessionUsageCost>;
  sessionTouchedSummary?(sessionIds: readonly string[], cwd: string): RaceBuilderChangeSummary | undefined;
  clampAntigravityEffortForSession?(
    sessionId: string,
    effort: string | undefined,
    modelIdOverride?: string,
  ): string | undefined;
}

/** 会话命令与订阅端口（显式契约，解耦 `SessionManager` 实现）。 */
export interface SessionCommandPort {
  create(req: SessionCreateRequest): Promise<SessionMeta>;
  createRaceRole(req: SessionCreateRequest, snapshot?: RaceContextSnapshot): Promise<SessionMeta>;
  setArchived(sessionId: string, archived: boolean): void;
  delete(sessionId: string, opts?: { worktreeForce?: boolean }): Promise<void>;
  prompt(
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    userMessageId?: string,
    origin?: PromptOrigin,
    userMsgExtras?: {
      selections?: ChatSelection[];
      webDebugCard?: WebDebugCard;
      raceResult?: RaceResultPayload;
      displayText?: string;
      xagentDispatch?: XAgentDispatchSpec;
      sessionLinks?: SessionLinkDraftItem[];
      sessionLink?: SessionLinkPromptMeta;
      dispatchContext?: string;
      bypassRaceHostLockKey?: string;
      raceHandoffEligible?: boolean;
      /** 仅内存态的 Exit ① 接管租约放行令牌（绝不落盘）。 */
      handoffLeaseToken?: string;
    },
    ack?: 'dispatch',
    skipAccountRecoveryWait?: boolean,
    commandId?: string,
    onAccepted?: () => void,
  ): Promise<PromptDeliveryResult>;
  cancel(sessionId: string): Promise<CancelSessionResult>;
  steer(
    sessionId: string,
    text: string,
    attachments?: string[],
    messageId?: string,
    displayText?: string,
    selections?: ChatSelection[],
    xagentDispatch?: XAgentDispatchSpec,
    commandId?: string,
    webDebugCard?: WebDebugCard,
    sessionLinks?: SessionLinkDraftItem[],
    bypassRaceHostLockKey?: string,
  ): Promise<boolean>;
  cancelSteer(sessionId: string, messageId: string): Promise<SteerCancelResult>;
  setPlanMode(sessionId: string, active: boolean): Promise<boolean>;
  outboxEnqueue(req: OutboxEnqueueInput): OutboxMutationResult;
  /** Exit ① 宿主接管原子单飞租约：已被其他调用持有时返回 `null`。 */
  acquireHandoffLease(sessionId: string): string | null;
  /** 验令牌释放 Exit ① 接管租约，并立即唤醒 Outbox 排队派发。 */
  releaseHandoffLease(sessionId: string, token: string): void;
  /** 赛马退出写锁时通知宿主立即尝试唤醒因写锁滞留的 Outbox 队列。 */
  onRaceWriteLockChanged(sessionId: string): void;
  /** 清理宿主消息中残留的 `planExitRequestId`（Exit ① 接管取消旧审批后收口）。 */
  clearHostPlanExitRequestId?(sessionId: string): Promise<void>;
  /** Tier 1 被动赛马结果卡交付（回合在跑时自动缓冲并在回合边界紧随 turn_end 落盘）。 */
  deliverPassiveRaceResultCard?(req: PassiveRaceResultCardRequest): Promise<boolean>;
  /** 原位更新 `kind: 'race_result'` 卡的内部接力同步态（Exit ① 受理后置 consumedInline 等）。 */
  patchRaceResultCardHandoff?(
    sessionId: string,
    raceId: string,
    updater: (prev: RaceResultHandoffState | undefined) => RaceResultHandoffState | undefined,
  ): Promise<boolean>;
  /** 启动期注册宿主写锁键权威查询器。 */
  setRaceWriteLockResolver?(resolver: (sessionId: string) => string | undefined): void;
  rename(sessionId: string, title: string): void;
  setModel(sessionId: string, modelId: string): Promise<ModelSwitchEffect | undefined>;
  setEffort?(sessionId: string, effort: string | null): Promise<EffortSwitchEffect>;
  switchProvider?(
    req: import('@shared/codexProvider').SwitchProviderRequest,
  ): Promise<import('@shared/codexProvider').SwitchProviderResult>;
  forkToEngine(sessionId: string, engine: SessionMeta['engine'], opts?: EngineSwitchOptions): Promise<SessionMeta>;
  enqueueCron(
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    taskName: string,
    opts?: { modelId?: string; effort?: string; manual?: boolean },
  ): string;
  announceUser(
    sessionId: string,
    text: string,
    attachments?: string[],
    messageId?: string,
    opts?: { sentAsGoal?: boolean; selections?: ChatSelection[] },
  ): void;
  appendSystemText(sessionId: string, text: string): Promise<void>;
  appendSystemNote?(sessionId: string, note: UnifiedMessage): Promise<void>;
  setSessionLinkMaterializer?(
    fn: (hostSessionId: string, links: readonly SessionLinkDraftItem[], totalBudget?: number) => Promise<string>,
  ): void;
  patchRaceResultCard(req: SessionRaceResultPatchRequest): Promise<boolean>;
  revertBuilderSessions?(
    hostSessionId: string | undefined,
    sessionIds: readonly string[],
    root: string,
  ): Promise<RaceBuilderRevertResult>;
  linkRaceRoleFamilies(hostOfRace: (raceId: string) => string | undefined): void;
  setRaceLookup(lookup: (raceId: string) => RaceGroup | undefined): void;
  subscribe(sessionId: string, cb: (event: EngineEvent) => void): () => void;
  onCommandSettled(commandId: string, listener: (settlement: CommandSettlement) => void): () => void;
  refreshSubagentRoles(changed?: EngineId[]): void;
  refreshBuiltinAgentOverrides(changed?: EngineId[]): void;
  requestSubagentApply(engine: EngineId): void;
  readonly domainEvents: SessionDomainEventPort;
}

/** 组合端口（供同时读写会话的宿主协调器使用）。 */
export type SessionPort = SessionCommandPort & SessionQueryPort;

/** 通道 A 需求提炼临时会话窄端口（供 `src/main/race/SpecDistillService.ts` 消费，守 D4 零反向依赖）。 */
export interface SpecDistillSessionPort {
  list(): SessionMeta[];
  metaOf(sessionId: string): SessionMeta | undefined;
  hasSession(sessionId: string): boolean;
  isArchived(sessionId: string): boolean;
  getMessages(sessionId: string): UnifiedMessage[];
  scratchRoot(): string;
  scratchDirOf(sessionId: string): string;
  create(req: SessionCreateRequest): Promise<SessionMeta>;
  prompt(
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
  ): Promise<PromptDeliveryResult>;
  cancel(sessionId: string): Promise<CancelSessionResult>;
  delete(sessionId: string, opts?: { worktreeForce?: boolean }): Promise<void>;
  subscribe(sessionId: string, cb: (event: EngineEvent) => void): () => void;
  snapshotSessionUsage(sessionId: string): {
    usage: import('@shared/types').UsageInfo;
    costUsd?: number;
    resolvedModel?: string;
    genMs?: number;
    rateMs?: number;
    rateOutput?: number;
  } | undefined;
  registerDerivedSessionsResolver(kind: string, resolver: (parentSessionId: string) => string[]): () => void;
  registerDerivedUsageResolver(
    kind: string,
    resolver: (parentSessionId: string) => import('../usage/derivedCostRollup').DerivedUsageSnapshot[],
  ): () => void;
  readonly domainEvents: Pick<
    SessionDomainEventPort,
    'onSessionDeleted' | 'onSessionArchived' | 'onSessionClosed'
  >;
}
