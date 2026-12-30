/**
 * sessionRouterTypes —— SessionEventRouter 与拆分子模块共享的宿主端口与快照类型。
 */
import type {
  AppSettings,
  EngineEvent,
  EngineEventEnvelope,
  EngineId,
  PermissionMode,
  PromptDeliveryResult,
  SessionMeta,
  SessionWorktree,
  SlashCommandInfo,
  SwarmSnapshot,
  TowerSnapshot,
} from '@shared/types';
import type { EngineStreamEvent } from '@shared/engineEventOwnership';
import type { GoalClock } from '@shared/goalDuration';
import type { NotifyOptions } from '../../notify';
import type { PromptOrigin } from '../automatedPromptGuard';
import type { BackgroundTaskRegistry } from '../backgroundTaskRegistry';
import type { ChangeTracker } from '../changeTracker';
import type { RetryChain } from '../lifecycle/retryChain';
import type { MessageStore } from '../messageStore';
import type { TurnInvariantMonitor } from '../turnInvariantMonitor';
import type { CommandCausalityTracker } from './commandCausality';
import type { SessionQueueCoordinator } from './sessionQueueCoordinator';
import type { TurnOrdering } from './turnOrdering';
import type { LiveSession, RenderTarget, TurnErrorEntry } from './sessionTypes';

export interface RuntimeSnap {
  models?: { current: string; available: string[] };
  thinking?: { current: string; available: string[]; model?: string };
  modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
  commands?: SlashCommandInfo[];
}

export interface EventRouterHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => Pick<AppSettings, 'errorRetry' | 'notifications' | 'language'> };
  readonly messageStore: Pick<MessageStore, 'fold' | 'append' | 'flush' | 'snapshot' | 'digestOf'> &
    Partial<Pick<MessageStore, 'getHydratedSync' | 'hydrateMessagesSync' | 'digestOfIfResident' | 'residentSummaryOfIfResident'>>;
  readonly changes: Pick<
    ChangeTracker,
    | 'noteTurnEnded'
    | 'scanTurnEnd'
    | 'onTurnStart'
    | 'rebindRoot'
    | 'noteFileCapable'
    | 'noteShellPaths'
    | 'noteOpaqueWrite'
    | 'noteEdit'
    | 'noteToolTerminal'
  > &
    Partial<Pick<ChangeTracker, 'beginBackgroundAttribution' | 'takeBackgroundAttributionRoot'>>;
  readonly turnInvariants: Pick<TurnInvariantMonitor, 'observe'>;
  readonly turnOrdering: Pick<
    TurnOrdering,
    'dropRetiredEvent' | 'beforeEngineEvent' | 'retireTurn' | 'dispatchOwnerFor' | 'completeTurnStart'
  > & Partial<Pick<TurnOrdering, 'afterEngineEvent' | 'dispatchOwnersFor'>>;
  readonly turnError: Map<string, TurnErrorEntry>;
  readonly retryChains: Map<string, RetryChain>;
  readonly userStopPending: Set<string>;
  readonly userStopPendingOpenTurn?: Set<string>;
  readonly retryPromptMarkers: Map<string, string>;
  readonly foldPrevPlanMode: Map<string, boolean>;
  readonly runtimeSnaps: Map<string, RuntimeSnap>;
  readonly lastUsageSnapshot: Map<string, { used: number; size: number }>;
  readonly usageSeedCache: Map<string, { stamp: string; stampB?: string; used: number | undefined }>;
  readonly seedPreserve: Set<string>;
  readonly seedErroredTurns: Set<string>;
  readonly seedInflight: Map<string, Promise<unknown>>;
  readonly deferredCompletion: Set<string>;
  readonly scanSettle: Map<string, Promise<void>>;
  readonly goalDispatchInFlight: Set<string>;
  readonly goalStatus: Map<string, import('@shared/types').GoalInfo['status']>;
  readonly goalClocks: Map<string, GoalClock>;
  readonly pendingGoalDoneMsg: Map<string, import('@shared/types').UnifiedMessage>;
  readonly steerCancelInFlight: Map<string, { forwarded: boolean; refs: number }>;
  readonly turnText: Map<string, string>;
  readonly turnTextChunks?: Map<string, string[]>;
  readonly turnTextTail?: Map<string, string>;
  readonly liveSnippetAt?: Map<string, number>;
  readonly turnOpen: Set<string>;
  readonly turnFresh: Set<string>;
  readonly turnFallback: Map<string, string>;
  readonly turnPlanDoc: Map<string, string>;
  readonly liveSnippets: Map<string, string>;
  readonly batchWindowMs: number;
  isShuttingDown: () => boolean;
  getTarget: () => RenderTarget | undefined;
  notify: (opts: NotifyOptions) => void;
  uniqueWorktreeEntries: (wt: SessionWorktree) => ReadonlyArray<{ path: string; repoRoot: string }>;
  effectiveWorkspaceRoots?: (meta: SessionMeta) => string[];
  getBatchQueue: () => EngineEventEnvelope[];
  setBatchQueue: (queue: EngineEventEnvelope[]) => void;
  getBatchTimer: () => ReturnType<typeof setTimeout> | null;
  setBatchTimer: (timer: ReturnType<typeof setTimeout> | null) => void;
  bgTasksFor: (sessionId: string) => BackgroundTaskRegistry | undefined;
  withSessionTurnId: (sessionId: string, event: EngineEvent) => EngineEvent;
  observeAgyRecovery: (sessionId: string, event: EngineEvent) => void;
  hasPendingAccountRecovery?: (sessionId: string) => boolean;
  unattendedAutoForAccountRecovery: (sessionId: string) => boolean;
  clearRetryRetainedAgyAttempt?: (sessionId: string) => void;
  bindAccountRecoveryCommandId?: (sessionId: string, commandId: string) => void;
  trackTurnOutputDuration: (sessionId: string, event: EngineEvent) => EngineEvent;
  trackUsageCheckpoint: (sessionId: string, event: EngineEvent) => void;
  noteAdapterUse: (s: LiveSession) => void;
  recordSubagentApplyEvidence: (engine: EngineId, evidence: 'ack' | 'assumed') => void;
  recordSubagentApplyState?: (
    engine: EngineId,
    sessionId: string,
    applied: boolean,
    evidence?: 'ack' | 'assumed',
    key?: string,
    reverted?: boolean,
  ) => void;
  stampTurnClock: (sessionId: string) => void;
  clearTurnClock: (sessionId: string) => void;
  flushBackgroundUsage: (sessionId: string, adapter?: LiveSession['adapter']) => void;
  markRetiredEpoch: (s: LiveSession, epoch?: number) => void;
  bumpAdapterEpoch: (s: LiveSession) => number;
  persistMetas: () => void;
  sweepIdleAdapters: () => void;
  flushEngineSubagentApply: (engine: EngineId) => void;
  notifyEngineIdleListeners?: (engine: EngineId) => void;
  deliverSessionSystemNote: (sessionId: string, note: import('@shared/types').UnifiedMessage) => void;
  getMessages: (sessionId: string) => import('@shared/types').UnifiedMessage[];
  seedHistoryFor: (sessionId: string) => Promise<unknown>;
  noteRuntimeSnap: (sessionId: string, patch: Partial<RuntimeSnap>) => void;
  syncContextWindowForModel: (sessionId: string, modelId?: string) => void;
  scheduleDeferredRealize: (sessionId: string) => void;
  clearDeferredCompletion?: (sessionId: string) => boolean;
  hasActiveDerived?: (sessionId: string) => boolean;
  hasPendingDerivedContinuation?: (sessionId: string) => boolean;
  queueBgNotice: (sessionId: string, name?: string) => void;
  cancelBgNotice?: (sessionId: string) => void;
  announceGoalDone: (sessionId: string, objective: string, timeUsedSeconds: number) => void;
  flushPendingRaceDoneMsgs?: (sessionId: string) => Promise<void>;
  flushPendingSteerEcho: (sessionId: string, messageId: string, turnId?: number) => void;
  cancelPendingSteerEcho: (sessionId: string, messageId: string, preserveLateConfirmation?: boolean) => void;
  notifyBuiltinMcpTurnEnded: (sessionId: string) => void;
  replaySeedBudgetForSync: (sessionId: string) => number;
  queueSeedDocumentUpgrade: (sessionId: string, seed: string) => void;
  notifySubagentApply?: (engine: EngineId) => void;
  refreshTowerSnapshot: (sessionId: string) => Promise<TowerSnapshot>;
  dropTowerSnapshot: (sessionId: string) => void;
  refreshSwarmSnapshot?: (sessionId: string) => Promise<SwarmSnapshot | null>;
  onIncidentTrigger?: (sessionId: string, trigger: 'watchdog-kill' | 'adapter-exit', detail: string) => void;
  emitLiveSnippet: (sessionId: string, snippet: string) => void;
  emitLocal: (sessionId: string, event: EngineEvent) => void;
  forward: (sessionId: string, event: EngineEvent) => EngineEventEnvelope | void;
  onEngineEvent: (sessionId: string, event: EngineEvent, adapterEpoch?: number) => void;
  currentSeedOrigin?: (sessionId: string) => import('../engineAccountRecovery').AntigravityRecoveryOrigin | undefined;
  buildEffectiveSeedHistory?: (
    sessionId: string,
    rawMessages: readonly import('@shared/types').UnifiedMessage[],
    opts?: { skipCompaction?: boolean; syntheticOrigin?: import('../engineAccountRecovery').AntigravityRecoveryOrigin },
  ) => Promise<import('@shared/types').UnifiedMessage[]>;
  prompt: (
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    systemPrompt?: string,
    origin?: PromptOrigin,
    opts?: { displayText?: string; dispatchKind?: import('../engineAccountRecovery').AntigravityPromptDispatchKind },
  ) => Promise<PromptDeliveryResult>;
  readonly commandCausality?: Pick<
    CommandCausalityTracker,
    'bindTurnStarted' | 'settleByTurn' | 'reopenTurnForRetry' | 'settleDispatched'
  > &
    Partial<Pick<CommandCausalityTracker, 'deferTurnSettlement' | 'flushDeferredSettlement' | 'reopenDeferredForRetry'>>;
  readonly queueCoordinator?: Pick<
    SessionQueueCoordinator,
    | 'onTurnStarted'
    | 'onTurnEnded'
    | 'onSteerConfirmed'
    | 'onSteerCancelled'
    | 'onUserEcho'
    | 'onRetrySettledOrDismissed'
    | 'onBackgroundIdleTimeout'
  > &
    Partial<Pick<SessionQueueCoordinator, 'onSessionStatus' | 'onGoalSettled'>>;
  cancelSession?: (sessionId: string) => Promise<unknown>;
  onTurnSettledWithCommand?: (
    sessionId: string,
    event: Extract<EngineStreamEvent, { type: 'turn.ended' }>,
    commandId?: string,
  ) => void;
}
