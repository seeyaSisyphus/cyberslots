import { randomUUID } from 'node:crypto';
import {
  buildSessionLinkDispatchModelEnvelope,
  type SessionLinkDraftItem,
  type SessionLinkPromptMeta,
} from '@shared/sessionLink';
import {
  attachSessionLinkPrefix,
  expandSessionLinkDisplayText,
  pruneAndExpandSessionLinkText,
  pruneOrphanSessionLinkMarkers,
} from '@shared/sessionLinkChips';
import { capabilityOf } from '@shared/engineCapabilities';
import { ENGINE_MANIFESTS, type SlashEnginePolicy } from '@shared/engines';
import {
  isAutomatedPromptOrigin,
  isKnownEngineId,
  type AppSettings,
  type ChatSelection,
  type EngineEvent,
  type EngineId,
  type GoalControlAction,
  type GoalInfo,
  type PromptDeliveryResult,
  type SessionMeta,
  type SessionWorktree,
  type UnifiedMessage,
  type WebDebugCard,
} from '@shared/types';
import { assertCustomAcpReadyForRuntime } from './sessionCustomAcpGuards';
import { L, mainLang } from '../../i18n';
import { log } from '../../log/logger';
import { isNativeSlashText, planPromptDispatch, routeSlashPrompt, skillReadInstruction, type SlashRoute } from '../../slash/slashService';
import { throwIfAborted } from '../../util/async';
import { isSamePath } from '../../util/pathFlavor';
import {
  isAntigravityModelUnavailableError,
  type SessionAccountRecovery,
} from '../engineAccountRecovery';
import { inlineImageMime } from '../attachments';
import { assertAutomatedPromptAllowed, automatedPromptBlockedError, automatedPromptBlockingStatus, type PromptOrigin } from '../automatedPromptGuard';
import type { ChangeTracker } from '../changeTracker';
import { resolveNativeDocumentExtensions } from '../documentPolicy';
import { documentExtension, enrichTextWithDocuments } from '../documents';
import {
  asCommandCatalogAware,
  asDocumentCapable,
  asGoalable,
  asPromptPreparable,
  asSkillPromptable,
  asSteerCancellable,
  asSteerable,
  asSubagentInspectable,
  asSwarmable,
  asTowerable,
  type SteerCancelResult,
} from '../EngineAdapter';
import { evaluateHostControlCommand } from '../ir';
import {
  assertHostControlPromptAllowed,
  buildHostControlState,
  resolveHandoffTakingOverForCall,
  resolveRaceWriteLockedForCall,
  type HostControlStateInput,
} from './hostControlState';
import {
  applyTier2RaceHandoffToPromptExtras,
  buildRecoveryReplayExtras,
  clearRaceHandoffSettlement,
  type PromptUserMsgExtrasLike,
} from './sessionRaceHandoffHelper';
import type { RaceHandoffTurnSettlementEntry } from './sessionManagerState';
import type { RetryRecord } from '../lifecycle/retryChain';
import type { MessageStore } from '../messageStore';
import { requestNativeContinue } from '../nativeContinue';
import {
  forkSessionIdentityFactsText,
  withForkSessionIdentityFacts,
  withWorkspaceFacts,
  workspaceFactsText,
} from '../workspaceFacts';
import type { RuntimeSnap } from './sessionEventRouter';
import {
  attestReadOnlySession,
  assertNotProviderHandovering,
  assertSessionWriteControlAllowed,
  assertReadOnlyPromptNotSlash,
} from './sessionAccessGuard';
import { readOnlyTurnConstraintFor, withReadOnlyTurnConstraint } from '../sessionConstraints';
import { assertTowerBaseSafe } from './sessionPersistenceHelpers';
import type { SteerLifecycleCoordinator } from './steerLifecycleCoordinator';
import type { SteerPolicy } from '@shared/steerPolicy';
import { sanitizeWebDebugCard } from '@shared/webDebugCard';
import type { TurnClock } from './turnClock';
import type { TurnOrdering } from './turnOrdering';
import type { CommandCausalityTracker } from './commandCausality';
import { awaitFirstCommandCatalog, type EngineHandoverReceipt, type LiveSession } from './sessionTypes';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';
import { XAgentDispatchUnavailableError } from '@shared/xagentDispatch';
import { applyXAgentDispatchEnvelope } from './xagentPromptEnvelope';
import {
  buildSeededPromptFrame,
  clampPromptSeedToFrameLimit,
  mergeUnseededDocumentResult,
  shrinkContextSeedIfNeeded,
} from './sessionSeedShrink';
import { hasActiveEngineBackgroundWork, hasPendingWork, isSessionBusy } from './sessionPromptActivity';

export { hasActiveEngineBackgroundWork } from './sessionPromptActivity';

export interface PromptHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => Pick<AppSettings, 'documentAttachments' | 'xagent'> };
  readonly newId?: () => string;
  readonly messageStore: Pick<MessageStore, 'remove'> &
    Partial<Pick<MessageStore, 'getHydratedSync' | 'hydrateMessagesSync'>>;
  readonly changes: Pick<ChangeTracker, 'dropMark' | 'markPrompt'>;
  readonly agyRecovery: Pick<SessionAccountRecovery, 'pending' | 'notePrompt' | 'cancel' | 'noteSteer' | 'noteGoal'> &
    Partial<
      Pick<
        SessionAccountRecovery,
        | 'recoverModelUnavailableBeforeTurn'
        | 'recoverCooledSlotBeforeTurn'
        | 'noteUserPersisted'
        | 'noteOriginEngineText'
        | 'currentSeedOrigin'
      >
    >;
  currentSeedOrigin?: (sessionId: string) => import('../engineAccountRecovery').AntigravityRecoveryOrigin | undefined;
  readonly turnClock: Pick<TurnClock, 'elapsed' | 'stamp' | 'clear'>;
  readonly steerEcho: Pick<SteerLifecycleCoordinator, 'hasPending' | 'track' | 'cancel' | 'flush' | 'clear'>;
  readonly steerPolicyOf?: (sessionId: string) => SteerPolicy;
  readonly onSteerDispatching?: (sessionId: string, messageId: string, epoch: number, turnId?: number) => void;
  readonly onSteerRejected?: (sessionId: string, messageId: string) => void;
  readonly onFallbackSteerCancelled?: (sessionId: string, messageId: string, reason: 'user' | 'engine') => void;
  readonly turnOrdering: Pick<
    TurnOrdering,
    | 'hasPendingSteer'
    | 'dispatchOwnerFor'
    | 'clearDispatchOwner'
    | 'setDispatchOwner'
    | 'waitCancelQuiescence'
    | 'armCancelQuiescence'
    | 'flushAcceptedBoundaryAfterTurnClose'
    | 'queueBoundarySteer'
  > &
    Partial<
      Pick<
        TurnOrdering,
        | 'beginCancel'
        | 'beginAdapterPrompt'
        | 'hasUnwindingAdapterPrompt'
        | 'beginBoundaryDispatch'
        | 'endBoundaryDispatch'
        | 'isBoundaryDispatchCancelled'
        | 'lastTurnEndWasAborting'
      >
    >;
  readonly dispatchingCount: Map<string, number>;
  readonly worktreeOpsBusy: Set<string>;
  readonly pendingDispatchAborts: Map<string, Set<AbortController>>;
  readonly pendingDispatchMeta: Map<AbortController, { userMessageId?: string; kind: 'prompt' | 'steer' | 'goal' }>;
  readonly retiredPromptMarks: Map<string, Set<string>>;
  readonly closingSessions?: ReadonlySet<string>;
  readonly undoingSessions: Set<string>;
  readonly compactingSessions?: ReadonlySet<string>;
  readonly liveRaceWriteLockKey?: (sessionId: string) => string | undefined;
  readonly hostHandoffLease?: ReadonlyMap<string, string>;
  readonly flushPendingRaceDoneMsgs?: (sessionId: string) => Promise<void>;
  readonly raceHandoffTurnSettlement?: Map<string, RaceHandoffTurnSettlementEntry>;
  readonly userStopPending: Set<string>;
  readonly userStopPendingOpenTurn?: Set<string>;
  readonly turnOpen: Set<string>;
  readonly seedInflight: Map<string, Promise<unknown>>;
  readonly seedPreserve: Set<string>;
  readonly seedErroredTurns: Set<string>;
  readonly handoverReceipts: Map<string, EngineHandoverReceipt>;
  readonly usageSeedCache: Map<string, { stamp: string; stampB?: string; used: number | undefined }>;
  readonly lastUsageSnapshot: Map<string, { used: number; size: number }>;
  readonly runtimeSnaps: Map<string, RuntimeSnap>;
  readonly retryPromptMarkers: Map<string, string>;
  readonly steerCancelInFlight: Map<string, { forwarded: boolean; refs: number }>;
  readonly goalDispatchInFlight: Set<string>;
  readonly goalStatus: Map<string, GoalInfo['status']>;
  readonly markPromptTimeoutMs: number;
  readonly documentFailureCache: {
    rememberFromError: (
      engine: EngineId,
      model: string,
      attachments: string[] | undefined,
      err: unknown,
    ) => void;
  };
  sharesWorktree: (a: SessionWorktree | undefined, b: SessionWorktree | undefined) => boolean;
  mapRootToWorktree: (wt: SessionWorktree, root: string) => string;
  hasNativeAccountRecovery: (engine: EngineId) => boolean;
  activeTurnIdForCancel: (sessionId: string) => number;
  cancelHostSubagent?: (subagentId: string, sessionId: string) => Promise<boolean> | undefined;
  notifyBuiltinMcpTurnEnded: (sessionId: string) => void;
  require: (sessionId: string) => LiveSession;
  ensureRuntime: (s: LiveSession, opts?: { unattendedAuto?: boolean }) => Promise<void>;
  cancelTurnRetry: (sessionId: string, reason: 'user-cancel' | 'superseded' | 'session-closed') => void;
  turnRetryOf: (sessionId: string) => RetryRecord | undefined;
  appendUserMessageFromPrompt: (
    sessionId: string,
    opts: {
      userMessageId?: string;
      text: string;
      attachments?: string[];
      selections?: ChatSelection[];
      webDebugCard?: WebDebugCard;
      raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult'];
      sentAsGoal?: boolean;
      xagentDispatch?: XAgentDispatchSpec;
      sessionLinks?: SessionLinkDraftItem[];
      sessionLink?: SessionLinkPromptMeta;
    },
  ) => boolean | void;
  materializeSessionLinks?: (
    hostSessionId: string,
    links: readonly SessionLinkDraftItem[],
    totalBudget?: number,
  ) => Promise<string>;
  effectiveWorkspaceRoots: (meta: SessionMeta) => string[];
  replaySeedBudgetForSync: (sessionId: string) => number;
  getMessages: (sessionId: string) => UnifiedMessage[];
  persistMetas: () => void;
  persistMetasNow?: () => Promise<void>;
  forward: (sessionId: string, event: EngineEvent) => void;
  flushBatchNow?: () => void;
  emitLocal?: (sessionId: string, event: EngineEvent) => void;
  onSyntheticEngineEvent?: (sessionId: string, event: EngineEvent) => void;
  touch: (meta: SessionMeta) => void;
  refreshTowerSnapshot: (sessionId: string) => Promise<unknown>;
  readonly commandCausality?: Pick<
    CommandCausalityTracker,
    'registerDispatch' | 'entryOf' | 'settleCommand'
  >;
  onUserPromptDispatched?: (sessionId: string) => void;
  onUserTurnDispatched?: (sessionId: string) => void;
  onUserCancel?: (sessionId: string) => void;
  onDispatchingEnded?: (sessionId: string) => void;
  onDispatchAbortCleared?: (sessionId: string) => void;
  isCancelling?: (sessionId: string) => boolean;
  isHandovering?: (sessionId: string) => boolean;
  isProviderHandovering?: (sessionId: string) => boolean;
}

/** 回合投递、排队状态、斜杠与文档预处理、中止与 Steer / Goal 控制协调器。 */
export class SessionPromptCoordinator {
  constructor(private readonly host: PromptHost) {}

  isDispatching(sessionId: string): boolean {
    return (this.host.dispatchingCount.get(sessionId) ?? 0) > 0;
  }

  waitTurnQuiescence(sessionId: string, signal?: AbortSignal): Promise<void> {
    return this.host.turnOrdering.waitCancelQuiescence(sessionId, signal);
  }

  worktreeOpBlocking(sessionId: string): boolean {
    if (this.host.worktreeOpsBusy.has(sessionId)) return true;
    const wt = this.host.sessions.get(sessionId)?.meta.worktree;
    if (!wt) return false;
    for (const x of this.host.sessions.values()) {
      if (x.meta.id !== sessionId && this.host.worktreeOpsBusy.has(x.meta.id) && this.host.sharesWorktree(x.meta.worktree, wt)) return true;
    }
    return false;
  }

  hasPendingWork(sessionId: string, ignoreIdleAdapter = false, ignoreStarting = false): boolean {
    return hasPendingWork(this.host, sessionId, ignoreIdleAdapter, ignoreStarting);
  }

  isSessionBusy(sessionId: string): boolean {
    return isSessionBusy(this.host, sessionId);
  }

  automatedPromptBlockingStatus(sessionId: string): 'running' | 'awaiting' | null {
    return automatedPromptBlockingStatus(this.host.sessions.get(sessionId)?.meta.status);
  }

  private canPreTurnAccountSwitch(s: LiveSession, sessionId: string): boolean {
    if (s.meta.status === 'running' || s.meta.status === 'awaiting') return false;
    if (this.host.turnOpen.has(sessionId)) return false;
    if ((this.host.dispatchingCount.get(sessionId) ?? 0) > 1) return false;
    if (this.host.undoingSessions.has(sessionId)) return false;
    if (this.host.compactingSessions?.has(sessionId) === true) return false;
    if (this.host.closingSessions?.has(sessionId) === true) return false;
    if (this.host.isCancelling?.(sessionId) === true) return false;
    if (this.host.steerEcho.hasPending(sessionId) || this.host.turnOrdering.hasPendingSteer(sessionId)) return false;
    if (this.host.goalStatus.get(sessionId) === 'active') return false;
    if (hasActiveEngineBackgroundWork(s)) return false;
    return true;
  }

  documentPlan(s: LiveSession): {
    nativeExtensions: Set<string>;
    forcedExtractExtensions: Set<string>;
  } {
    const docs = asDocumentCapable(s.adapter);
    const engineNative = docs?.nativeDocumentExtensions;
    if (!engineNative?.size) return { nativeExtensions: new Set(), forcedExtractExtensions: new Set() };
    const nativeExtensions = resolveNativeDocumentExtensions({
      engine: s.meta.engine,
      modelId: s.meta.modelId || '',
      engineNativeExtensions: engineNative,
      modelDocumentExtensions: docs?.modelDocumentExtensions?.(),
      settings: this.host.settings.get().documentAttachments,
    });
    const forcedExtractExtensions = new Set([...engineNative].filter((ext) => !nativeExtensions.has(ext)));
    return { nativeExtensions, forcedExtractExtensions };
  }

  withoutForcedExtractedDocuments(
    attachments: string[] | undefined,
    forcedExtractExtensions: ReadonlySet<string>,
  ): string[] | undefined {
    const rest = (attachments ?? []).filter((p) => !forcedExtractExtensions.has(documentExtension(p)));
    return rest.length ? rest : undefined;
  }

  dispatchingBegin(sessionId: string): void {
    const n = (this.host.dispatchingCount.get(sessionId) ?? 0) + 1;
    this.host.dispatchingCount.set(sessionId, n);
    this.stampTurnClock(sessionId);
    if (n === 1) this.host.forward(sessionId, { type: 'session.dispatching', active: true });
  }

  dispatchingEnd(sessionId: string): void {
    const n = (this.host.dispatchingCount.get(sessionId) ?? 0) - 1;
    if (n <= 0) {
      this.host.dispatchingCount.delete(sessionId);
      this.host.forward(sessionId, { type: 'session.dispatching', active: false });
      const s = this.host.sessions.get(sessionId);
      if (!s || (s.meta.status !== 'running' && s.meta.status !== 'awaiting')) this.clearTurnClock(sessionId);
      this.host.onDispatchingEnded?.(sessionId);
    } else {
      this.host.dispatchingCount.set(sessionId, n);
    }
  }

  private trackPendingDispatchAbort(
    sessionId: string,
    ctrl: AbortController,
    meta?: { userMessageId?: string; kind: 'prompt' | 'steer' | 'goal' },
  ): void {
    let set = this.host.pendingDispatchAborts.get(sessionId);
    if (!set) {
      set = new Set();
      this.host.pendingDispatchAborts.set(sessionId, set);
    }
    set.add(ctrl);
    if (meta) this.host.pendingDispatchMeta.set(ctrl, meta);
  }

  private untrackPendingDispatchAbort(sessionId: string, ctrl: AbortController): void {
    this.host.pendingDispatchMeta.delete(ctrl);
    const set = this.host.pendingDispatchAborts.get(sessionId);
    if (!set) return;
    set.delete(ctrl);
    if (set.size === 0) {
      this.host.pendingDispatchAborts.delete(sessionId);
      this.host.onDispatchAbortCleared?.(sessionId);
    }
  }

  abortPendingDispatches(sessionId: string): boolean {
    const set = this.host.pendingDispatchAborts.get(sessionId);
    if (!set?.size) return false;
    log.info('session', 'aborting pending dispatch(es)', {
      sessionId,
      count: set.size,
      targets: [...set]
        .map((c) => this.host.pendingDispatchMeta.get(c))
        .filter((m): m is { userMessageId?: string; kind: 'prompt' | 'steer' | 'goal' } => !!m)
        .map((m) => ({ id: m.userMessageId, kind: m.kind })),
    });
    const owner = this.host.turnOrdering.dispatchOwnerFor(sessionId, this.host.sessions.get(sessionId)?.adapterEpoch ?? 0);
    if (owner && [...set].some((ctrl) => this.host.pendingDispatchMeta.get(ctrl)?.userMessageId === owner.messageId)) {
      this.host.turnOrdering.clearDispatchOwner(sessionId, owner.messageId);
    }
    for (const ctrl of set) ctrl.abort();
    return true;
  }

  markPromptBestEffort(
    sessionId: string,
    root: string,
    messageId: string,
    signal: AbortSignal,
    shareRunningTurn = false,
  ): Promise<void> {
    const deadline = new AbortController();
    const guard = AbortSignal.any([signal, deadline.signal]);
    const mark = this.host.changes
      .markPrompt(sessionId, root, messageId, {
        signal: guard,
        isMessageAlive: () => !this.host.retiredPromptMarks.get(sessionId)?.has(messageId),
        shareRunningTurn,
      })
      .catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        log.warn('changes', 'prompt mark snapshot timed out — undo for this question degrades to message-only', {
          sessionId,
          messageId,
          timeoutMs: this.host.markPromptTimeoutMs,
        });
        deadline.abort();
        resolve();
      }, this.host.markPromptTimeoutMs);
    });
    return Promise.race([mark, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  private abortable<T>(signal: AbortSignal, p: Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void p.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  private hostControlInput(
    sessionId: string,
    live: LiveSession | undefined,
    opts?: {
      closingOverride?: boolean;
      cancelling?: boolean;
      bypassRaceHostLockKey?: string;
      handoffLeaseToken?: string;
    },
  ): HostControlStateInput {
    return {
      status: live?.meta.status ?? 'idle',
      closing: opts?.closingOverride ?? this.host.closingSessions?.has(sessionId),
      undoing: this.host.undoingSessions.has(sessionId),
      compacting: this.host.compactingSessions?.has(sessionId),
      dispatching: this.isDispatching(sessionId),
      worktreeBusy: this.worktreeOpBlocking(sessionId),
      archived: live?.meta.archived,
      locked: live?.meta.locked,
      cancelling: opts?.cancelling ?? false,
      raceWriteLocked: resolveRaceWriteLockedForCall(
        this.host.liveRaceWriteLockKey?.(sessionId),
        opts?.bypassRaceHostLockKey,
      ),
      handoffTakingOver: resolveHandoffTakingOverForCall(
        this.host.hostHandoffLease?.get(sessionId),
        opts?.handoffLeaseToken,
      ),
    };
  }

  async prompt(
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    userMessageId?: string,
    origin: PromptOrigin = 'user',
    userMsgExtras?: PromptUserMsgExtrasLike,
    ack?: 'dispatch',
    skipAccountRecoveryWait = false,
    commandId?: string,
    onAccepted?: () => void,
    onPostAckError?: (info: { reason: string; turnStarted: boolean }) => void,
  ): Promise<PromptDeliveryResult> {
    const live = this.host.sessions.get(sessionId);
    assertNotProviderHandovering(this.host.isProviderHandovering, sessionId);
    assertHostControlPromptAllowed(
      this.hostControlInput(sessionId, live, {
        closingOverride: this.host.closingSessions?.has(sessionId) === true && this.host.isHandovering?.(sessionId) !== true,
        bypassRaceHostLockKey: userMsgExtras?.bypassRaceHostLockKey,
        handoffLeaseToken: userMsgExtras?.handoffLeaseToken,
      }),
    );
    const sanitizedWebDebugCard = sanitizeWebDebugCard(userMsgExtras?.webDebugCard);
    if (userMsgExtras?.webDebugCard !== undefined) {
      userMsgExtras = { ...userMsgExtras, webDebugCard: sanitizedWebDebugCard };
    }
    if (userMsgExtras?.xagentDispatch !== undefined) {
      if (!live) throw new XAgentDispatchUnavailableError('session_not_found');
      const prepared = applyXAgentDispatchEnvelope({
        meta: live.meta,
        xagentEnabled: this.host.settings.get().xagent?.enabled,
        text,
        attachments,
        selections: userMsgExtras.selections,
        extras: userMsgExtras,
        newId: this.host.newId ?? randomUUID,
      });
      text = prepared.text;
      userMsgExtras = prepared.extras;
    }
    if (!this.host.retryPromptMarkers.has(sessionId)) this.host.cancelTurnRetry(sessionId, 'superseded');
    if (origin === 'user') {
      this.host.userStopPending.delete(sessionId);
      this.host.userStopPendingOpenTurn?.delete(sessionId);
      this.host.onUserPromptDispatched?.(sessionId);
    }
    const causalCommandId = this.host.commandCausality?.registerDispatch(commandId, sessionId, origin);
    const ctrl = new AbortController();
    this.trackPendingDispatchAbort(sessionId, ctrl, { userMessageId, kind: 'prompt' });
    this.dispatchingBegin(sessionId);
    let dispatched = false;
    let releaseAdapterPrompt: (() => void) | undefined;
    let notifyDispatchAck: (() => void) | undefined;
    let persisted = false;
    let phase: 'runtime' | 'marking' | 'appended' = 'runtime';
    const dispatchState = {
      markPersisted: (): void => {
        persisted = true;
        phase = 'appended';
      },
      setPhase: (next: 'marking'): void => {
        if (!persisted) phase = next;
      },
    };
    const markDispatched = (): void => {
      dispatched = true;
      releaseAdapterPrompt = this.host.turnOrdering.beginAdapterPrompt?.(sessionId);
      this.host.userStopPending.delete(sessionId);
      this.host.userStopPendingOpenTurn?.delete(sessionId);
      if (origin === 'user') this.host.onUserTurnDispatched?.(sessionId);
      onAccepted?.();
      this.untrackPendingDispatchAbort(sessionId, ctrl);
      notifyDispatchAck?.();
    };
    const run = async (): Promise<PromptDeliveryResult> => {
      let result: PromptDeliveryResult = { delivered: true };
      try {
        await this.promptInner(
          sessionId,
          text,
          attachments,
          effort,
          userMessageId,
          origin,
          ctrl.signal,
          markDispatched,
          userMsgExtras,
          dispatchState,
          causalCommandId,
          skipAccountRecoveryWait,
        );
      } catch (err) {
        this.host.turnOrdering.clearDispatchOwner(sessionId, userMessageId);
        if (!dispatched) clearRaceHandoffSettlement(this.host, sessionId);
        if (dispatched) {
          const closingByUser =
            (this.host.closingSessions?.has(sessionId) === true ||
              this.host.sessions.get(sessionId)?.closedByUser === true) &&
            this.host.isHandovering?.(sessionId) !== true;
          const unresolvedEntry = causalCommandId ? this.host.commandCausality?.entryOf(causalCommandId) : undefined;
          const reopenedForRetry =
            causalCommandId !== undefined &&
            unresolvedEntry !== undefined &&
            unresolvedEntry.turnId === undefined &&
            !this.host.turnOpen.has(sessionId) &&
            (this.host.turnRetryOf(sessionId)?.phase === 'waiting' ||
              (!skipAccountRecoveryWait && this.host.agyRecovery.pending(sessionId) !== undefined));
          const unresolvedByTurn = causalCommandId
            ? unresolvedEntry !== undefined && !reopenedForRetry
            : !this.host.turnOpen.has(sessionId);
          const turnStarted = causalCommandId
            ? reopenedForRetry || !(unresolvedEntry !== undefined && unresolvedEntry.turnId === undefined)
            : this.host.turnOpen.has(sessionId);
          const msg = err instanceof Error ? err.message : String(err);
          if (
            ack === 'dispatch' &&
            !closingByUser &&
            (unresolvedByTurn || this.host.turnOpen.has(sessionId)) &&
            this.host.sessions.has(sessionId)
          ) {
            // ack:'dispatch' 下 markDispatched 之后 adapter.prompt 抛错且未发 turn.ended 时，
            // 优先经 onSyntheticEngineEvent（主事件路由）补发 error + turn.ended（及清 running 态），
            // 阻止 Path B 误发假 taskComplete、防止 turnOpen/running 永久卡死并同步向 UI 报错。
            // 若尚未开回合，必须使用哨兵 turnId=0（不得借用已退役的上一回合 turnId，否则会被 dropRetiredEvent 丢弃）。
            const tid = turnStarted
              ? (unresolvedEntry?.turnId ?? this.host.activeTurnIdForCancel(sessionId))
              : 0;
            const emitSynthetic = this.host.onSyntheticEngineEvent ?? this.host.emitLocal;
            emitSynthetic?.(sessionId, {
              type: 'error',
              source: 'engine',
              turnId: tid,
              message: msg,
              ...(turnStarted ? {} : { transient: false }),
            });
            emitSynthetic?.(sessionId, { type: 'turn.ended', turnId: tid, stopReason: 'error' });
            const liveAfter = this.host.sessions.get(sessionId);
            if (liveAfter && (liveAfter.meta.status === 'running' || liveAfter.meta.status === 'awaiting')) {
              emitSynthetic?.(sessionId, { type: 'session.status', status: 'error', detail: msg });
            }
          }
          if (causalCommandId && !reopenedForRetry) {
            this.host.commandCausality?.settleCommand(
              causalCommandId,
              closingByUser ? 'aborted' : 'error',
              closingByUser ? undefined : msg,
            );
          }
          if (ack === 'dispatch' && !closingByUser) {
            try {
              onPostAckError?.({ reason: msg, turnStarted });
            } catch (hookErr) {
              log.warn('session', 'onPostAckError callback failed', { sessionId }, hookErr);
            }
          }
          throw err;
        }
        // 未送达：撤库与 pending；显式中止按预期取消返回，其余错误继续上抛。
        let rolledBack = false;
        if (persisted && userMessageId) {
          try {
            rolledBack = this.host.messageStore.remove(sessionId, userMessageId);
          } catch (e) {
            log.warn('session', 'rollback of aborted prompt message failed', { sessionId, userMessageId }, e instanceof Error ? e : undefined);
          }
        }
        this.host.forward(sessionId, {
          type: 'session.dispatchAborted',
          ...(userMessageId ? { messageId: userMessageId } : {}),
          origin,
          persisted,
          phase,
        });
        if (!ctrl.signal.aborted) {
          if (causalCommandId && !this.host.commandCausality?.entryOf(causalCommandId)?.wasQueued) {
            this.host.commandCausality?.settleCommand(causalCommandId, 'error', err instanceof Error ? err.message : String(err));
          }
          throw err;
        }
        if (causalCommandId && !this.host.commandCausality?.entryOf(causalCommandId)?.wasQueued) {
          this.host.commandCausality?.settleCommand(causalCommandId, 'aborted');
        }
        log.info('session', 'prompt dispatch cancelled before reaching engine', {
          sessionId,
          userMessageId,
          persisted,
          rolledBack,
          phase,
          origin,
        });
        result = { delivered: false, reason: 'aborted', persisted, ...(persisted ? { rolledBack } : {}), phase };
      } finally {
        try {
          this.untrackPendingDispatchAbort(sessionId, ctrl);
          this.dispatchingEnd(sessionId);
        } finally {
          releaseAdapterPrompt?.();
        }
      }
      return result;
    };
    if (ack !== 'dispatch') return run();
    return new Promise<PromptDeliveryResult>((resolve, reject) => {
      let settled = false;
      notifyDispatchAck = () => {
        if (settled) return;
        settled = true;
        // dispatch ack 解析前立即冲刷 16ms 合批队列，避免 dispatching:true 与用户消息回声晚于 IPC 回执到达渲染层。
        this.host.flushBatchNow?.();
        resolve({ delivered: true });
      };
      void run().then(
        (result) => {
          if (settled) return;
          settled = true;
          resolve(result);
        },
        (err: unknown) => {
          if (!settled) {
            settled = true;
            reject(err);
            return;
          }
          log.error('session', 'prompt failed after dispatch acknowledgement', { sessionId, userMessageId, origin }, err);
        },
      );
    });
  }

  private guardAutomatedPrompt(s: LiveSession, origin: PromptOrigin, skipAccountRecoveryWait = false): void {
    try {
      assertAutomatedPromptAllowed(s.meta.status, origin);
      if (isAutomatedPromptOrigin(origin) && !skipAccountRecoveryWait && (this.host.dispatchingCount.get(s.meta.id) ?? 0) > 1) {
        throw automatedPromptBlockedError('running', s.meta.id);
      }
    } catch (err) {
      log.info('session', 'automated prompt blocked by delivery guard', {
        sessionId: s.meta.id,
        status: s.meta.status,
        dispatchingCount: this.host.dispatchingCount.get(s.meta.id) ?? 0,
      });
      throw err;
    }
  }

  async promptInner(
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    effort: string | undefined,
    userMessageId: string | undefined,
    origin: PromptOrigin,
    signal: AbortSignal,
    markDispatched: () => void,
    userMsgExtras?: PromptUserMsgExtrasLike,
    dispatchState?: { markPersisted: () => void; setPhase: (p: 'marking') => void },
    commandId?: string,
    skipAccountRecoveryWait = false,
  ): Promise<void> {
    throwIfAborted(signal);
    if (!skipAccountRecoveryWait) {
      const pendingRecovery = this.host.agyRecovery.pending(sessionId);
      if (pendingRecovery) await this.abortable(signal, pendingRecovery);
    }
    throwIfAborted(signal);
    const s = this.host.require(sessionId);
    if (!isKnownEngineId(s.meta.engine)) {
      throw new Error(
        L(
          `引擎 "${s.meta.engine}" 已退役或不可用，历史记录保持只读；可切引擎或分支后继续`,
          `Engine "${s.meta.engine}" is retired or unavailable; history remains read-only — switch or fork to continue`,
        ),
      );
    }
    assertCustomAcpReadyForRuntime(s.meta, Boolean(s.adapter));
    await this.abortable(signal, this.host.turnOrdering.waitCancelQuiescence(sessionId, signal));
    throwIfAborted(signal);
    this.guardAutomatedPrompt(s, origin, skipAccountRecoveryWait);
    userMsgExtras = await applyTier2RaceHandoffToPromptExtras(
      this.host,
      sessionId,
      text,
      userMsgExtras,
      userMessageId,
      commandId,
    );
    throwIfAborted(signal);
    const unattendedAuto = origin === 'cron';
    const recoveryExtras = buildRecoveryReplayExtras(userMsgExtras);
    const dispatchKind = userMsgExtras?.dispatchKind ?? 'external';
    const needRaceTailCheck =
      !userMessageId &&
      dispatchKind === 'external' &&
      origin === 'auto' &&
      Boolean(s.meta.raceId);
    const hasNativeRecovery =
      !unattendedAuto && this.host.hasNativeAccountRecovery(s.meta.engine);
    const msgsBeforePrompt =
      needRaceTailCheck || hasNativeRecovery ? this.host.getMessages(sessionId) : [];
    const preAnnouncedTail = needRaceTailCheck && msgsBeforePrompt.at(-1)?.kind === 'user';
    this.host.agyRecovery.notePrompt(sessionId, {
      text,
      attachments,
      effort,
      ...(unattendedAuto ? { unattendedAuto: true } : {}),
      ...(commandId ? { commandId } : {}),
      ...(recoveryExtras ? { extras: recoveryExtras } : {}),
      dispatchKind,
      ...(userMessageId ? { userMessageId } : {}),
      ...(preAnnouncedTail ? { preAnnouncedTail: true } : {}),
    });
    const displayText = pruneOrphanSessionLinkMarkers(
      userMsgExtras?.displayText ?? text,
      userMsgExtras?.sessionLinks,
    );
    const appendUser = (): void => {
      if (userMessageId) {
        this.host.turnOrdering.setDispatchOwner(sessionId, {
          messageId: userMessageId,
          origin,
          epoch: s.adapterEpoch ?? 0,
          ...(commandId ? { commandId } : {}),
        });
        this.host.forward(sessionId, {
          type: 'user.echo',
          turnId: -1,
          text: displayText,
          attachments,
          messageId: userMessageId,
          ...(userMsgExtras?.selections?.length ? { selections: userMsgExtras.selections } : {}),
          ...(userMsgExtras?.webDebugCard ? { webDebugCard: userMsgExtras.webDebugCard } : {}),
          ...(userMsgExtras?.xagentDispatch ? { xagentDispatch: userMsgExtras.xagentDispatch } : {}),
          ...(userMsgExtras?.sessionLinks?.length ? { sessionLinks: userMsgExtras.sessionLinks } : {}),
          ...(userMsgExtras?.sessionLink ? { sessionLink: userMsgExtras.sessionLink } : {}),
          ...(userMsgExtras?.raceResult ? { raceResult: userMsgExtras.raceResult } : {}),
        });
        const persisted = this.host.appendUserMessageFromPrompt(sessionId, {
          userMessageId,
          text: displayText,
          attachments,
          selections: userMsgExtras?.selections,
          webDebugCard: userMsgExtras?.webDebugCard,
          raceResult: userMsgExtras?.raceResult,
          xagentDispatch: userMsgExtras?.xagentDispatch,
          sessionLinks: userMsgExtras?.sessionLinks,
          sessionLink: userMsgExtras?.sessionLink,
        });
        if (persisted !== false) {
          this.host.agyRecovery.noteUserPersisted?.(sessionId, userMessageId);
        }
        dispatchState?.markPersisted();
      }
    };
    if (s.meta.interrupted) {
      s.meta.interrupted = undefined;
      this.host.persistMetas();
      this.host.forward(sessionId, { type: 'session.meta', patch: { interrupted: undefined } });
    }
    // 隐藏派生子会话（xagent / specDistill；赛马角色有 raceId 独立管理）跳过 markPromptBestEffort，
    // 免白跑 shadow.snapshot（尤其 specDistill 在空 scratch 目录）；
    // 定时任务（Cron）保留快照以支持普通对话内「回退到此提问 / 单轮文件变更」。
    const marking =
      userMessageId && s.meta.cwd && s.meta.derivedKind !== 'xagent' && s.meta.derivedKind !== 'specDistill'
        ? this.markPromptBestEffort(sessionId, s.meta.cwd, userMessageId, signal)
        : undefined;
    const earlyPendingSeed = this.host.seedInflight.get(s.meta.id);
    if (earlyPendingSeed) {
      await this.abortable(signal, earlyPendingSeed);
      throwIfAborted(signal);
    }
    if (
      !skipAccountRecoveryWait &&
      hasNativeRecovery &&
      this.host.agyRecovery.recoverCooledSlotBeforeTurn &&
      this.canPreTurnAccountSwitch(s, sessionId)
    ) {
      const priorCount = preAnnouncedTail ? msgsBeforePrompt.length - 1 : msgsBeforePrompt.length;
      const skipSeed = priorCount <= 0 || (!s.meta.engineSessionId && Boolean(s.meta.contextSeed));
      try {
        await this.abortable(
          signal,
          this.host.agyRecovery.recoverCooledSlotBeforeTurn(sessionId, {
            replayOriginal: preAnnouncedTail,
            skipSeed,
            modelId: s.desiredModel || s.meta.modelId,
            ...(preAnnouncedTail ? { seedOpts: { dropPreAnnouncedTail: true } } : {}),
          }),
        );
      } catch (err) {
        if (signal.aborted) throw err;
        log.warn('session', 'pre-turn account switch failed; continuing on current slot', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      throwIfAborted(signal);
    }
    let runtime = this.abortable(signal, this.host.ensureRuntime(s, { unattendedAuto }));
    const wt = s.meta.worktree;
    const roots = this.host.effectiveWorkspaceRoots(s.meta);
    const mapped = wt?.entries?.length ? roots.map((r) => this.host.mapRootToWorktree(wt, r)) : roots;
    const extraRoots =
      !s.meta.cwd || (wt && (!s.meta.workspaceRoots?.length || !wt.entries?.length))
        ? []
        : mapped.filter((r) => r && !isSamePath(r, s.meta.cwd));
    const spaceAfterBareSlash =
      (ENGINE_MANIFESTS[s.meta.engine].slashPolicy as SlashEnginePolicy).nativeSlashTrailingSeed === 'skill-prefix';
    const isSlashInput = text.trimStart().startsWith('/');
    let nativeSlash = false;
    let facts: string | undefined;
    let expandForFacts = false;
    let routedExpandForFacts = false;
    const recomputeSlashContext = (): void => {
      nativeSlash = isNativeSlashText(s.meta.engine, text, this.host.runtimeSnaps.get(sessionId)?.commands);
      facts = nativeSlash ? undefined : workspaceFactsText(s.meta, mapped, s.meta.contextSeed);
      expandForFacts = !!s.meta.contextSeed || !!facts;
    };
    const nextExpandForFacts = (): boolean => {
      const nextNative = isNativeSlashText(s.meta.engine, text, this.host.runtimeSnaps.get(sessionId)?.commands);
      const nextFacts = nextNative ? undefined : workspaceFactsText(s.meta, mapped, s.meta.contextSeed);
      return !!s.meta.contextSeed || !!nextFacts;
    };
    const routeCurrentSlash = (): Promise<SlashRoute | null> => {
      routedExpandForFacts = expandForFacts;
      return isSlashInput
        ? routeSlashPrompt(
            s.meta.cwd,
            s.meta.engine,
            text,
            this.host.runtimeSnaps.get(sessionId)?.commands,
            { expandForFacts, extraRoots },
          ).catch(() => null)
        : Promise.resolve(null);
    };
    recomputeSlashContext();
    let route = await this.abortable(signal, routeCurrentSlash());
    const registryFace = capabilityOf(s.meta.engine, 'commandCatalog')?.state !== 'unsupported';
    if (isSlashInput && (!route || (registryFace && route.type !== 'command'))) {
      await this.abortable(signal, awaitFirstCommandCatalog(runtime, s)).catch(() => undefined);
      recomputeSlashContext();
      route = await this.abortable(signal, routeCurrentSlash());
    }
    assertReadOnlyPromptNotSlash(s.meta, Boolean(route) || nativeSlash);
    const expandedEngineBase = pruneAndExpandSessionLinkText(text, userMsgExtras?.sessionLinks);
    let linkPrefix = '';
    if (userMsgExtras?.sessionLinks?.length && this.host.materializeSessionLinks) {
      linkPrefix = await this.abortable(
        signal,
        this.host.materializeSessionLinks(
          sessionId,
          userMsgExtras.sessionLinks,
          userMsgExtras.sessionLink?.dispatchReadBudget,
        ),
      );
    }
    const dispatchNotice = buildSessionLinkDispatchModelEnvelope(
      userMsgExtras?.sessionLink,
      mainLang(),
    );
    const combinedLinkPrefix = [dispatchNotice, userMsgExtras?.dispatchContext, linkPrefix]
      .filter(Boolean)
      .join('\n\n');
    const attachLinks = (body: string, trail = false): string =>
      attachSessionLinkPrefix(
        body,
        combinedLinkPrefix,
        trail,
        trail && spaceAfterBareSlash && /^\/skill:[^\s]/i.test(body.trimStart()),
      );
    let engineText = attachLinks(expandedEngineBase, nativeSlash && !route);
    let seedAttached = false;
    const prepareAttachments = async (baseText: string): Promise<{ text: string; attachments?: string[] } | null> => {
      if (!attachments?.length) return null;
      const plan = await this.abortable(
        signal,
        runtime.then(() => this.documentPlan(s)),
      );
      const doc = await enrichTextWithDocuments(
        baseText,
        attachments,
        signal,
        plan.nativeExtensions,
        plan.forcedExtractExtensions,
      );
      const remaining = this.withoutForcedExtractedDocuments(attachments, plan.forcedExtractExtensions);
      return { text: doc.text, attachments: remaining };
    };
    const pendingSeedWrite = this.host.seedInflight.get(s.meta.id);
    if (pendingSeedWrite) {
      await this.abortable(signal, pendingSeedWrite);
      throwIfAborted(signal);
    }
    await shrinkContextSeedIfNeeded(this.host, s, signal, (sig, p) => this.abortable(sig, p));
    if (isSlashInput && nextExpandForFacts() !== routedExpandForFacts) {
      recomputeSlashContext();
      route = await this.abortable(signal, routeCurrentSlash());
      assertReadOnlyPromptNotSlash(s.meta, Boolean(route) || nativeSlash);
    }
    let initialRoute = route;
    let lastAppliedSeed = s.meta.contextSeed;
    let promptFallbackMode: 'command' | 'skill' | undefined;
    let slashCommandExpanded = false;
    const applyDispatchPlan = (seed: string | undefined): void => {
      lastAppliedSeed = seed;
      const planned = planPromptDispatch({
        engine: s.meta.engine,
        seed,
        route: initialRoute,
        text: initialRoute ? text : expandedEngineBase,
        nativeSlash,
      });
      seedAttached = planned.seedAttached;
      slashCommandExpanded = planned.expanded;
      route = planned.route;
      facts = nativeSlash && !slashCommandExpanded ? undefined : workspaceFactsText(s.meta, mapped, seed);
      if (!planned.route) {
        const body = initialRoute
          ? pruneAndExpandSessionLinkText(planned.engineText, userMsgExtras?.sessionLinks)
          : planned.engineText;
        engineText = attachLinks(body, nativeSlash && !planned.expanded);
        return;
      }
      if (planned.route.type === 'command' && (promptFallbackMode === 'command' || !asCommandCatalogAware(s.adapter)?.command)) {
        engineText = attachLinks(expandedEngineBase, nativeSlash);
        return;
      }
      if (planned.route.type === 'skill' && (promptFallbackMode === 'skill' || !asSkillPromptable(s.adapter))) {
        const cleanSkillArgs = planned.route.args
          ? pruneAndExpandSessionLinkText(planned.route.args, userMsgExtras?.sessionLinks)
          : '';
        engineText = attachLinks(skillReadInstruction(planned.route.path, cleanSkillArgs));
        return;
      }
      engineText = planned.engineText;
    };
    applyDispatchPlan(s.meta.contextSeed);
    const prepareToken = randomUUID();
    let prepareStarted = false;
    let handedOffToAdapter = false;
    let turnPrepared = false;
    const runPreparePrompt = async (): Promise<void> => {
      const preparable = asPromptPreparable(s.adapter);
      if (!preparable) return;
      prepareStarted = true;
      await this.abortable(signal, preparable.preparePrompt(effort, prepareToken));
      throwIfAborted(signal);
    };
    const cleanupPreparedPrompt = (): void => {
      if (prepareStarted && !handedOffToAdapter) {
        asPromptPreparable(s.adapter)?.cancelPreparedPrompt?.(prepareToken);
      }
      prepareStarted = false;
    };
    const ensurePreparedForTurn = async (): Promise<void> => {
      if (turnPrepared) return;
      for (let attempt = 0; ; attempt += 1) {
        try {
          await runtime;
          await runPreparePrompt();
          await attestReadOnlySession(s, 'prompt');
          break;
        } catch (err) {
          cleanupPreparedPrompt();
          if (
            attempt === 0 &&
            hasNativeRecovery &&
            isAntigravityModelUnavailableError(err) &&
            this.host.agyRecovery.recoverModelUnavailableBeforeTurn
          ) {
            throwIfAborted(signal);
            const priorCount = preAnnouncedTail ? msgsBeforePrompt.length - 1 : msgsBeforePrompt.length;
            const skipSeed = priorCount <= 0 || (!s.meta.engineSessionId && Boolean(s.meta.contextSeed));
            const switched = await this.abortable(
              signal,
              this.host.agyRecovery.recoverModelUnavailableBeforeTurn(sessionId, {
                replayOriginal: preAnnouncedTail,
                skipSeed,
                ...(preAnnouncedTail ? { seedOpts: { dropPreAnnouncedTail: true } } : {}),
              }),
            );
            if (switched) {
              throwIfAborted(signal);
              runtime = this.abortable(signal, this.host.ensureRuntime(s, { unattendedAuto }));
              continue;
            }
          }
          throw err;
        }
      }
      turnPrepared = true;
      const latePendingSeed = this.host.seedInflight.get(s.meta.id);
      if (latePendingSeed) {
        await this.abortable(signal, latePendingSeed);
        throwIfAborted(signal);
      }
      if (s.meta.contextSeed !== lastAppliedSeed) {
        await shrinkContextSeedIfNeeded(this.host, s, signal, (sig, p) => this.abortable(sig, p));
        if (isSlashInput && nextExpandForFacts() !== routedExpandForFacts) {
          recomputeSlashContext();
          initialRoute = await this.abortable(signal, routeCurrentSlash());
          assertReadOnlyPromptNotSlash(s.meta, Boolean(initialRoute) || nativeSlash);
        }
        applyDispatchPlan(s.meta.contextSeed);
      }
    };
    const tryDispatchStructuredRoute = async (): Promise<boolean> => {
      if (route?.type === 'command') {
        await runtime;
        const cmdAware = asCommandCatalogAware(s.adapter);
        if (cmdAware?.command) {
          await ensurePreparedForTurn();
          if (route?.type === 'command') {
            const commandArgs = attachSessionLinkPrefix(
              pruneAndExpandSessionLinkText(route.args, userMsgExtras?.sessionLinks),
              combinedLinkPrefix,
            );
            const prepared = await prepareAttachments(commandArgs);
            throwIfAborted(signal);
            appendUser();
            dispatchState?.setPhase('marking');
            await this.abortable(signal, marking ?? Promise.resolve());
            throwIfAborted(signal);
            this.guardAutomatedPrompt(s, origin, skipAccountRecoveryWait);
            markDispatched();
            handedOffToAdapter = true;
            await cmdAware.command(
              route.name,
              prepared?.text ?? commandArgs,
              prepared ? prepared.attachments : attachments,
              route.path,
              route.skill,
              effort,
            );
            this.host.touch(s.meta);
            return true;
          }
        } else {
          promptFallbackMode = 'command';
          engineText = attachLinks(expandedEngineBase, nativeSlash);
        }
      }
      if (route?.type === 'skill') {
        await runtime;
        const skillPromptable = asSkillPromptable(s.adapter);
        if (skillPromptable) {
          await ensurePreparedForTurn();
          if (route?.type === 'skill') {
            const cleanSkillArgs = route.args
              ? pruneAndExpandSessionLinkText(route.args, userMsgExtras?.sessionLinks)
              : undefined;
            const skillPayload = attachSessionLinkPrefix(cleanSkillArgs ?? '', combinedLinkPrefix);
            const prepared = await prepareAttachments(skillPayload);
            throwIfAborted(signal);
            appendUser();
            dispatchState?.setPhase('marking');
            await this.abortable(signal, marking ?? Promise.resolve());
            throwIfAborted(signal);
            this.guardAutomatedPrompt(s, origin, skipAccountRecoveryWait);
            markDispatched();
            handedOffToAdapter = true;
            await skillPromptable.promptSkill(route.name, route.path, prepared?.text ?? skillPayload);
            this.host.touch(s.meta);
            return true;
          }
        } else {
          const cleanSkillArgs = route.args
            ? pruneAndExpandSessionLinkText(route.args, userMsgExtras?.sessionLinks)
            : undefined;
          promptFallbackMode = 'skill';
          engineText = attachSessionLinkPrefix(skillReadInstruction(route.path, cleanSkillArgs ?? ''), combinedLinkPrefix);
        }
      }
      return false;
    };
    try {
      if (await tryDispatchStructuredRoute()) return;
      await ensurePreparedForTurn();
      if (await tryDispatchStructuredRoute()) return;
      const expandLinks = (a: string) => pruneAndExpandSessionLinkText(a, userMsgExtras?.sessionLinks);
      const baseUnseeded =
        promptFallbackMode === 'skill' && route?.type === 'skill'
          ? attachLinks(skillReadInstruction(route.path, expandLinks(route.args)))
          : attachLinks(expandedEngineBase, nativeSlash && !route);
      const mergedDocs = mergeUnseededDocumentResult(
        baseUnseeded,
        engineText,
        attachments?.length ? await prepareAttachments(baseUnseeded) : null,
        attachments,
      );
      throwIfAborted(signal);
      let engineAttachments = mergedDocs.attachments;
      engineText = mergedDocs.engineText;
      if (mergedDocs.seedDropped) seedAttached = false;
      this.host.agyRecovery.noteOriginEngineText?.(sessionId, mergedDocs.originText, engineAttachments);
      appendUser();
      dispatchState?.setPhase('marking');
      await this.abortable(signal, marking ?? Promise.resolve());
      throwIfAborted(signal);
      this.host.touch(s.meta);
      const identityFacts = forkSessionIdentityFactsText(s.meta);
      const seedCarriesIdentity = (seed: string | undefined, attached: boolean): boolean =>
        Boolean(
          attached &&
            seed &&
            s.meta.parentId &&
            seed.includes(`current_session_id=${s.meta.id}\n`) &&
            seed.includes(`forked_from_session_id=${s.meta.parentId}\n`),
        );
      const applyIdentityFacts = (body: string, seed: string | undefined, attached: boolean): string =>
        withForkSessionIdentityFacts(
          body,
          !identityFacts || seedCarriesIdentity(seed, attached) ? undefined : identityFacts,
        );
      engineText = withReadOnlyTurnConstraint(
        withWorkspaceFacts(
          nativeSlash && !slashCommandExpanded
            ? engineText
            : applyIdentityFacts(engineText, lastAppliedSeed, seedAttached),
          facts,
        ),
        readOnlyTurnConstraintFor(s.meta),
      );
      const clamped = await clampPromptSeedToFrameLimit({
        host: this.host,
        session: s,
        signal,
        abortable: (sig, p) => this.abortable(sig, p),
        engineText,
        seedAttached,
        attachments: engineAttachments,
        rebuildFrame: (nextSeed) =>
          buildSeededPromptFrame({
            engine: s.meta.engine,
            nextSeed,
            initialRoute,
            text,
            expandedEngineBase,
            nativeSlash,
            docSuffix: mergedDocs.docSuffix,
            computeFacts: (sd) => workspaceFactsText(s.meta, mapped, sd),
            attachLinks,
            expandLinks,
            wrapFacts: withWorkspaceFacts,
            wrapIdentity: identityFacts
              ? (b, sd, attached) => applyIdentityFacts(b, sd, attached)
              : undefined,
            wrapReadOnly: (b) => withReadOnlyTurnConstraint(b, readOnlyTurnConstraintFor(s.meta)),
          }),
      });
      engineText = clamped.engineText;
      seedAttached = clamped.seedAttached;
      const promptStart = Date.now();
      log.info('session', 'prompt dispatched', {
        sessionId,
        engine: s.meta.engine,
        modelId: s.meta.modelId || 'engine-default',
        chars: engineText.length,
        attachments: engineAttachments?.length ?? 0,
        effort: effort ?? 'engine-current',
        slashCommand: slashCommandExpanded,
      });
      throwIfAborted(signal);
      try {
        this.guardAutomatedPrompt(s, origin, skipAccountRecoveryWait);
        markDispatched();
        handedOffToAdapter = true;
        if (seedAttached) this.host.seedPreserve.add(s.meta.id);
        await s.adapter?.prompt(engineText, engineAttachments, effort);
        const erred = this.host.seedErroredTurns.delete(s.meta.id);
        this.host.seedPreserve.delete(s.meta.id);
        if (seedAttached && !erred) {
          s.meta.contextSeed = undefined;
          s.meta.contextSeedIsHandover = undefined;
          if (s.meta.raceHandoverReceipt?.pending) {
            s.meta.raceHandoverReceipt = { ...s.meta.raceHandoverReceipt, pending: undefined };
            this.host.forward(s.meta.id, { type: 'session.meta', patch: { raceHandoverReceipt: s.meta.raceHandoverReceipt } });
          }
          // 立即串行落盘并删除外置 .txt 种子文件，避免 200ms 防抖窗口内进程崩溃导致已消费历史冷启复活。
          if (this.host.persistMetasNow) {
            await this.host.persistMetasNow();
          } else {
            this.host.persistMetas();
          }
        }
        if (!s.meta.contextSeed) this.host.handoverReceipts.delete(s.meta.id);
        log.info('session', 'prompt turn completed', { sessionId, ms: Date.now() - promptStart });
      } catch (err) {
        if (engineAttachments?.length) {
          this.host.documentFailureCache.rememberFromError(
            s.meta.engine,
            s.meta.modelId || 'engine-default',
            engineAttachments,
            err,
          );
        }
        log.error('session', 'prompt turn failed', { sessionId, ms: Date.now() - promptStart }, err);
        this.host.seedPreserve.delete(s.meta.id);
        this.host.seedErroredTurns.delete(s.meta.id);
        throw err;
      }
      this.host.touch(s.meta);
    } finally {
      cleanupPreparedPrompt();
    }
  }

  async cancelSubagents(
    sessionId: string,
    subagentIds: string[],
  ): Promise<{ cancelled: number; noop: number; failed: number }> {
    const s = this.host.require(sessionId);
    const subInspectable = asSubagentInspectable(s.adapter);
    const ids = [...new Set(subagentIds.filter((id) => typeof id === 'string' && id.length > 0))];
    const hostAttempts = ids.map((id) => ({ id, hostPromise: this.host.cancelHostSubagent?.(id, sessionId) }));
    if (hostAttempts.some((a) => a.hostPromise === undefined) && !subInspectable?.cancelSubagent) {
      throw new Error(L('该引擎不支持单独取消子代理', 'This engine does not support cancelling a subagent'));
    }
    let cancelled = 0;
    let noop = 0;
    let failed = 0;
    for (const { id, hostPromise } of hostAttempts) {
      try {
        const ok =
          hostPromise !== undefined ? await hostPromise : await subInspectable!.cancelSubagent!(id);
        if (ok) cancelled += 1;
        else noop += 1;
      } catch (err) {
        failed += 1;
        log.warn('session', 'subagent cancel failed', { sessionId, subagentId: id }, err);
      }
    }
    log.info('session', 'subagent cancel requested', { sessionId, ids: ids.length, cancelled, noop, failed });
    return { cancelled, noop, failed };
  }

  async cancel(sessionId: string): Promise<{ goalPauseFailed?: boolean }> {
    log.info('session', 'turn cancel requested', { sessionId });
    this.host.onUserCancel?.(sessionId);
    const s = this.host.require(sessionId);
    this.host.turnOrdering.clearDispatchOwner(sessionId);
    this.host.cancelTurnRetry(sessionId, 'user-cancel');
    const releaseCancel = this.host.turnOrdering.beginCancel?.(sessionId);
    try {
      const pendingAborted = this.abortPendingDispatches(sessionId);
      if (this.host.hasNativeAccountRecovery(s.meta.engine)) await this.host.agyRecovery.cancel(sessionId);
      let goalPauseFailed = false;
      const activeTurnAtStart = s.meta.status === 'running' || s.meta.status === 'awaiting' || this.host.turnOpen.has(sessionId);
      const goalCommandInFlight = !pendingAborted && this.host.goalDispatchInFlight.has(sessionId);
      const goalable = asGoalable(s.adapter);
      if ((activeTurnAtStart || goalCommandInFlight) && this.host.goalStatus.get(sessionId) === 'active' && goalable?.controlGoal) {
        let pauseRejected = false;
        const pause = goalable.controlGoal('pause').catch((err) => {
          pauseRejected = true;
          log.warn('session', 'goal pause on cancel failed', { sessionId, error: String(err) });
        });
        const settled = await Promise.race([
          pause.then(
            () => 'ok' as const,
            () => 'err' as const,
          ),
          new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3000)),
        ]);
        goalPauseFailed = pauseRejected || settled === 'timeout';
      }
      const hasOpenTurn =
        activeTurnAtStart || s.meta.status === 'running' || s.meta.status === 'awaiting' || this.host.turnOpen.has(sessionId);
      const unwindingEndedTurn =
        !hasOpenTurn && !pendingAborted && this.host.turnOrdering.hasUnwindingAdapterPrompt?.(sessionId) === true;
      if (hasOpenTurn || (!pendingAborted && !unwindingEndedTurn)) {
        this.host.userStopPending.add(sessionId);
        if (hasOpenTurn) this.host.userStopPendingOpenTurn?.add(sessionId);
        else this.host.userStopPendingOpenTurn?.delete(sessionId);
        const preCancelTurnId = this.host.turnOpen.has(sessionId) ? this.host.activeTurnIdForCancel(sessionId) : 0;
        await s.adapter?.cancel();
        const postCancelTurnId = this.host.turnOpen.has(sessionId) ? this.host.activeTurnIdForCancel(sessionId) : 0;
        const cancelTurnId = postCancelTurnId > 0 ? postCancelTurnId : preCancelTurnId;
        if (cancelTurnId > 0 && this.host.turnOpen.has(sessionId)) {
          this.host.turnOrdering.armCancelQuiescence(s.meta.id, cancelTurnId);
        }
      } else if (unwindingEndedTurn) {
        log.info('session', 'turn cancel skipped for already-ended unwinding prompt', { sessionId });
      } else {
        log.info('session', 'turn cancel consumed by pending dispatch', { sessionId });
      }
      this.host.notifyBuiltinMcpTurnEnded(sessionId);
      return { goalPauseFailed: goalPauseFailed || undefined };
    } finally {
      releaseCancel?.();
    }
  }

  async continueTurn(sessionId: string): Promise<boolean> {
    if (this.host.isProviderHandovering?.(sessionId)) return false;
    const s = this.host.sessions.get(sessionId);
    if (!s) return false;
    const continueDecision = evaluateHostControlCommand(
      buildHostControlState(
        this.hostControlInput(sessionId, s, { cancelling: this.host.isCancelling?.(sessionId) }),
      ),
      'continueTurn',
    );
    if (!continueDecision.allowed) return false;
    const continued = await requestNativeContinue({
      archived: s.meta.archived,
      status: s.meta.status,
      ensureRuntime: () => this.host.ensureRuntime(s),
      adapter: () => s.adapter,
      onError: (err) =>
        log.warn('session', 'native continue unavailable', {
          sessionId,
          engine: s.meta.engine,
          err: err instanceof Error ? err.message : String(err),
        }),
    });
    if (continued) {
      this.host.userStopPending.delete(sessionId);
      this.host.userStopPendingOpenTurn?.delete(sessionId);
      this.host.onUserPromptDispatched?.(sessionId);
      this.host.onUserTurnDispatched?.(sessionId);
    }
    return continued;
  }

  async steer(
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
  ): Promise<boolean> {
    if (this.host.isProviderHandovering?.(sessionId)) return false;
    const live = this.host.sessions.get(sessionId);
    const steerDecision = evaluateHostControlCommand(
      buildHostControlState(this.hostControlInput(sessionId, live, { bypassRaceHostLockKey })),
      'steer',
    );
    if (!steerDecision.allowed) return false;
    if (xagentDispatch !== undefined) {
      if (!live) throw new XAgentDispatchUnavailableError('session_not_found');
      const prepared = applyXAgentDispatchEnvelope({
        meta: live.meta,
        xagentEnabled: this.host.settings.get().xagent?.enabled,
        text,
        attachments,
        selections,
        extras: { displayText, xagentDispatch },
        newId: this.host.newId ?? randomUUID,
      });
      text = prepared.text;
      displayText = prepared.extras?.displayText;
      xagentDispatch = prepared.extras?.xagentDispatch;
    }
    const effectiveMessageId = messageId?.trim() ? messageId : randomUUID();
    const ctrl = new AbortController();
    this.trackPendingDispatchAbort(sessionId, ctrl, { userMessageId: effectiveMessageId, kind: 'steer' });
    let dispatched = false;
    const markDispatched = (): void => {
      dispatched = true;
      this.untrackPendingDispatchAbort(sessionId, ctrl);
    };
    const sanitizedWebDebugCard = sanitizeWebDebugCard(webDebugCard);
    try {
      return await this.steerInner(
        sessionId,
        text,
        attachments,
        effectiveMessageId,
        ctrl.signal,
        markDispatched,
        displayText,
        selections,
        xagentDispatch,
        commandId,
        sanitizedWebDebugCard,
        sessionLinks,
      );
    } catch (err) {
      if (ctrl.signal.aborted && !dispatched) return false;
      throw err;
    } finally {
      this.untrackPendingDispatchAbort(sessionId, ctrl);
    }
  }

  async cancelSteer(sessionId: string, messageId: string): Promise<SteerCancelResult> {
    const s = this.host.require(sessionId);
    const adapter = s.adapter;
    if (!adapter) return 'unknown';
    const steerCancellable = asSteerCancellable(adapter);
    if (!steerCancellable) return 'unsupported';
    let result: SteerCancelResult;
    const inFlightKey = this.steerCancelKey(sessionId, messageId);
    const marker = this.host.steerCancelInFlight.get(inFlightKey) ?? { forwarded: false, refs: 0 };
    marker.refs += 1;
    this.host.steerCancelInFlight.set(inFlightKey, marker);
    try {
      result = await steerCancellable.cancelSteer(messageId);
    } catch (err) {
      log.warn('session', 'cancelSteer failed', { sessionId, messageId }, err);
      return 'unknown';
    } finally {
      marker.refs -= 1;
      if (marker.refs <= 0) this.host.steerCancelInFlight.delete(inFlightKey);
    }
    if (result === 'cancelled') {
      this.cancelPendingSteerEcho(sessionId, messageId);
      if (!marker.forwarded) {
        if (this.host.onFallbackSteerCancelled) {
          this.host.onFallbackSteerCancelled(sessionId, messageId, 'user');
        } else {
          this.host.forward(sessionId, { type: 'steer.cancelled', messageId, reason: 'user' });
        }
      }
    }
    return result;
  }

  private async steerInner(
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    messageId: string,
    signal: AbortSignal,
    markDispatched: () => void,
    displayText?: string,
    selections?: ChatSelection[],
    xagentDispatch?: XAgentDispatchSpec,
    commandId?: string,
    webDebugCard?: WebDebugCard,
    sessionLinks?: SessionLinkDraftItem[],
  ): Promise<boolean> {
    throwIfAborted(signal);
    const s = this.host.require(sessionId);
    await this.abortable(signal, this.host.turnOrdering.waitCancelQuiescence(sessionId, signal));
    throwIfAborted(signal);
    if (this.host.userStopPending.has(sessionId) || this.host.isCancelling?.(sessionId) === true) {
      return false;
    }
    assertReadOnlyPromptNotSlash(s.meta, text.trimStart().startsWith('/'));
    await this.abortable(signal, attestReadOnlySession(s, 'steer'));
    const steerable = asSteerable(s.adapter);
    if (!steerable) return false;
    const confirmable = this.host.steerPolicyOf
      ? this.host.steerPolicyOf(sessionId).ackMode === 'confirmable'
      : !!steerable.steerConfirmable;
    const echoText = pruneOrphanSessionLinkMarkers(displayText ?? text, sessionLinks);
    const cleanSteerBase = pruneOrphanSessionLinkMarkers(text, sessionLinks);
    let sendText = sessionLinks?.length ? expandSessionLinkDisplayText(cleanSteerBase, sessionLinks) : cleanSteerBase;
    if (sessionLinks?.length && this.host.materializeSessionLinks) {
      const linkPrefix = await this.abortable(
        signal,
        this.host.materializeSessionLinks(sessionId, sessionLinks),
      );
      if (linkPrefix) {
        sendText = sendText ? `${linkPrefix}\n\n${sendText}` : linkPrefix;
      }
    }
    let sendAttachments = attachments;
    if (attachments?.length) {
      const plan = this.documentPlan(s);
      const doc = await this.abortable(
        signal,
        enrichTextWithDocuments(sendText, attachments, signal, plan.nativeExtensions, plan.forcedExtractExtensions),
      );
      sendText = doc.text;
      sendAttachments = this.withoutForcedExtractedDocuments(attachments, plan.forcedExtractExtensions);
    }
    let ok = false;
    throwIfAborted(signal);
    if (this.host.userStopPending.has(sessionId) || this.host.isCancelling?.(sessionId) === true) {
      return false;
    }
    const epochBefore = s.adapterEpoch ?? 0;
    const preTurnOpen = this.host.turnOpen.has(sessionId);
    if (confirmable) {
      this.trackPendingSteerEcho(sessionId, messageId, echoText, sendAttachments, selections, xagentDispatch, commandId, webDebugCard, sessionLinks);
    }
    if (!confirmable) {
      this.host.turnOrdering.beginBoundaryDispatch?.(sessionId, messageId, commandId);
    }
    try {
      try {
        if (s.meta.cwd && s.meta.derivedKind !== 'xagent' && s.meta.derivedKind !== 'specDistill') {
          await this.abortable(signal, this.markPromptBestEffort(sessionId, s.meta.cwd, messageId, signal, true));
        }
        throwIfAborted(signal);
        if (this.host.userStopPending.has(sessionId) || this.host.isCancelling?.(sessionId) === true) {
          return false;
        }
        sendText = withReadOnlyTurnConstraint(sendText, readOnlyTurnConstraintFor(s.meta));
        markDispatched();
        const acceptTurnId = this.host.activeTurnIdForCancel(sessionId);
        this.host.onSteerDispatching?.(
          sessionId,
          messageId,
          epochBefore,
          acceptTurnId > 0 ? acceptTurnId : undefined,
        );
        ok = await steerable.steer(sendText, sendAttachments, messageId);
      } finally {
        if (!ok) {
          this.host.onSteerRejected?.(sessionId, messageId);
          if (s.meta.derivedKind !== 'xagent' && s.meta.derivedKind !== 'specDistill') {
            await this.host.changes.dropMark(sessionId, messageId).catch(() => undefined);
          }
          if (confirmable) this.cancelPendingSteerEcho(sessionId, messageId);
        }
      }
      if (!ok) return false;
      this.host.agyRecovery.noteSteer(sessionId, text, attachments, s.meta.effort);
      const selExtra = {
        ...(selections?.length ? { selections } : {}),
        ...(webDebugCard ? { webDebugCard } : {}),
        ...(xagentDispatch !== undefined ? { xagentDispatch } : {}),
        ...(sessionLinks?.length ? { sessionLinks } : {}),
        ...(commandId ? { commandId } : {}),
      };
      const epochChanged = (s.adapterEpoch ?? 0) !== epochBefore;
      const postTurnOpen = this.host.turnOpen.has(sessionId);
      const stoppingNow = this.host.userStopPending.has(sessionId) || this.host.isCancelling?.(sessionId) === true;
      const postTurnAborting = !postTurnOpen && this.host.turnOrdering.lastTurnEndWasAborting?.(sessionId) === true;
      if (confirmable) {
        if (epochChanged || stoppingNow || (preTurnOpen && !postTurnOpen && postTurnAborting)) {
          this.host.onFallbackSteerCancelled?.(sessionId, messageId, 'engine');
        }
        return true;
      }
      if (!confirmable) {
        if (this.host.turnOrdering.isBoundaryDispatchCancelled?.(sessionId, messageId)) {
          return true;
        }
        if (epochChanged || stoppingNow) {
          this.host.onFallbackSteerCancelled?.(sessionId, messageId, 'engine');
          return true;
        }
        if (preTurnOpen && !postTurnOpen) {
          this.host.turnOrdering.flushAcceptedBoundaryAfterTurnClose(sessionId, {
            messageId,
            text: echoText,
            attachments: sendAttachments,
            ...selExtra,
            boundaryReady: true,
          });
          if (!postTurnAborting) {
            log.info('session', 'steer accepted as turn ended; echoed immediately after turn_end', {
              sessionId,
              messageId,
            });
          }
        } else if (!postTurnOpen) {
          if (postTurnAborting) {
            this.host.turnOrdering.flushAcceptedBoundaryAfterTurnClose(sessionId, {
              messageId,
              text: echoText,
              attachments: sendAttachments,
              ...selExtra,
              boundaryReady: true,
            });
          } else {
            this.host.turnOrdering.queueBoundarySteer(sessionId, {
              messageId,
              text: echoText,
              attachments: sendAttachments,
              ...selExtra,
              boundaryReady: true,
            });
          }
        } else {
          const activeTurnId = this.host.activeTurnIdForCancel(sessionId);
          this.host.turnOrdering.queueBoundarySteer(sessionId, { messageId, text: echoText, attachments: sendAttachments, ...selExtra, activeTurnId });
        }
      }
      return true;
    } finally {
      if (!confirmable) {
        this.host.turnOrdering.endBoundaryDispatch?.(sessionId, messageId);
      }
    }
  }

  steerCancelKey(sessionId: string, messageId: string): string {
    return `${sessionId}\u0000${messageId}`;
  }

  trackPendingSteerEcho(
    sessionId: string,
    messageId: string,
    text: string,
    attachments?: string[],
    selections?: ChatSelection[],
    xagentDispatch?: XAgentDispatchSpec,
    commandId?: string,
    webDebugCard?: WebDebugCard,
    sessionLinks?: SessionLinkDraftItem[],
  ): void {
    this.host.steerEcho.track(
      sessionId,
      messageId,
      text,
      attachments,
      selections,
      xagentDispatch,
      commandId,
      sanitizeWebDebugCard(webDebugCard),
      sessionLinks,
    );
  }

  cancelPendingSteerEcho(sessionId: string, messageId: string, preserveLateConfirmation = false): void {
    this.host.steerEcho.cancel(sessionId, messageId, preserveLateConfirmation);
  }

  flushPendingSteerEcho(sessionId: string, messageId: string, turnId = 0): void {
    this.host.steerEcho.flush(sessionId, messageId, turnId);
  }

  clearPendingSteerEcho(sessionId: string): void {
    this.host.steerEcho.clear(sessionId);
  }

  async setGoal(
    sessionId: string,
    objective: string,
    attachments?: string[],
    userMessageId?: string,
    commandId?: string,
    onAccepted?: () => void,
    extras?: { selections?: ChatSelection[]; displayText?: string; bypassRaceHostLockKey?: string },
    skipAccountRecoveryWait = false,
  ): Promise<void> {
    const s = this.host.require(sessionId);
    assertNotProviderHandovering(this.host.isProviderHandovering, sessionId);
    assertSessionWriteControlAllowed(s.meta, 'setGoal');
    assertHostControlPromptAllowed(
      this.hostControlInput(sessionId, s, { bypassRaceHostLockKey: extras?.bypassRaceHostLockKey }),
      'setGoal',
    );
    const causalCommandId = this.host.commandCausality?.registerDispatch(commandId, sessionId, 'goal');
    this.host.goalDispatchInFlight.add(sessionId);
    const ctrl = new AbortController();
    this.trackPendingDispatchAbort(sessionId, ctrl, { userMessageId, kind: 'goal' });
    this.dispatchingBegin(sessionId);
    let goalDispatched = false;
    const markDispatched = (): void => {
      goalDispatched = true;
      this.host.userStopPending.delete(sessionId);
      this.host.userStopPendingOpenTurn?.delete(sessionId);
      if (!skipAccountRecoveryWait) {
        this.host.onUserPromptDispatched?.(sessionId);
        this.host.onUserTurnDispatched?.(sessionId);
      }
      onAccepted?.();
      this.untrackPendingDispatchAbort(sessionId, ctrl);
    };
    try {
      await this.setGoalInner(
        s,
        sessionId,
        objective,
        attachments,
        ctrl.signal,
        markDispatched,
        userMessageId,
        causalCommandId,
        extras,
        skipAccountRecoveryWait,
      );
    } catch (err) {
      if (causalCommandId && (goalDispatched || !this.host.commandCausality?.entryOf(causalCommandId)?.wasQueued)) {
        this.host.commandCausality?.settleCommand(causalCommandId, 'error', err instanceof Error ? err.message : String(err));
      }
      throw err;
    } finally {
      this.untrackPendingDispatchAbort(sessionId, ctrl);
      this.dispatchingEnd(sessionId);
      this.host.goalDispatchInFlight.delete(sessionId);
    }
  }

  private async setGoalInner(
    s: LiveSession,
    sessionId: string,
    objective: string,
    attachments: string[] | undefined,
    signal: AbortSignal,
    markDispatched: () => void,
    userMessageId?: string,
    commandId?: string,
    extras?: { selections?: ChatSelection[]; displayText?: string },
    skipAccountRecoveryWait = false,
  ): Promise<void> {
    throwIfAborted(signal);
    if (!skipAccountRecoveryWait) {
      const pendingRecovery = this.host.agyRecovery.pending(sessionId);
      if (pendingRecovery) await this.abortable(signal, pendingRecovery);
    }
    throwIfAborted(signal);
    await this.abortable(signal, this.host.ensureRuntime(s));
    throwIfAborted(signal);
    const goalable = asGoalable(s.adapter);
    if (!goalable) throw new Error(L(`引擎 ${s.meta.engine} 不支持原生 Goal`, `Engine ${s.meta.engine} does not support native Goal`));
    this.host.agyRecovery.noteGoal(sessionId, objective, attachments, {
      ...(commandId ? { commandId } : {}),
    });
    const displayText = extras?.displayText ?? objective;
    if (userMessageId) {
      this.host.turnOrdering.setDispatchOwner(sessionId, {
        messageId: userMessageId,
        origin: 'user',
        epoch: s.adapterEpoch ?? 0,
        ...(commandId ? { commandId } : {}),
      });
      this.host.appendUserMessageFromPrompt(sessionId, {
        userMessageId,
        text: displayText,
        attachments,
        ...(extras?.selections?.length ? { selections: extras.selections } : {}),
        sentAsGoal: true,
      });
    }
    try {
      let text = objective;
      let rest = attachments;
      if (attachments?.length) {
        const plan = await this.abortable(signal, Promise.resolve(this.documentPlan(s)));
        text = (
          await this.abortable(
            signal,
            enrichTextWithDocuments(
              objective,
              attachments,
              signal,
              plan.nativeExtensions,
              plan.forcedExtractExtensions,
            ),
          )
        ).text;
        rest = this.withoutForcedExtractedDocuments(attachments, plan.forcedExtractExtensions);
      }
      if (rest?.length) {
        const imgTag = L('[图片]', '[Image]');
        const attTag = L('[附件]', '[Attachment]');
        text = [text, ...rest.map((p) => (inlineImageMime(p) ? `${imgTag} ${p}` : `${attTag} ${p}`))]
          .filter(Boolean)
          .join('\n');
      }
      throwIfAborted(signal);
      markDispatched();
      await goalable.setGoal(text);
    } catch (err) {
      this.host.turnOrdering.clearDispatchOwner(sessionId, userMessageId);
      if (userMessageId) this.host.messageStore.remove(sessionId, userMessageId);
      throw err;
    }
  }

  async controlGoal(sessionId: string, action: GoalControlAction): Promise<void> {
    assertNotProviderHandovering(this.host.isProviderHandovering, sessionId);
    const s = this.host.require(sessionId);
    assertSessionWriteControlAllowed(s.meta, 'goalControl');
    await this.host.ensureRuntime(s);
    const goalable = asGoalable(s.adapter);
    if (!goalable?.controlGoal) throw new Error(L(`引擎 ${s.meta.engine} 不支持原生 Goal`, `Engine ${s.meta.engine} does not support native Goal`));
    await goalable.controlGoal(action);
  }

  async setSwarm(sessionId: string, active: boolean): Promise<void> {
    assertNotProviderHandovering(this.host.isProviderHandovering, sessionId);
    const s = this.host.require(sessionId);
    assertSessionWriteControlAllowed(s.meta, 'setSwarm');
    await this.host.ensureRuntime(s);
    const swarmable = asSwarmable(s.adapter);
    if (!swarmable) throw new Error(L(`引擎 ${s.meta.engine} 不支持原生 Swarm`, `Engine ${s.meta.engine} does not support native Swarm`));
    await swarmable.setSwarm(active);
  }

  async setTower(sessionId: string, active: boolean, base?: string): Promise<void> {
    assertNotProviderHandovering(this.host.isProviderHandovering, sessionId);
    const s = this.host.require(sessionId);
    assertSessionWriteControlAllowed(s.meta, 'setTower');
    await this.host.ensureRuntime(s);
    const towerable = asTowerable(s.adapter);
    if (!towerable) throw new Error(L(`引擎 ${s.meta.engine} 不支持原生塔模式`, `Engine ${s.meta.engine} does not support native tower mode`));
    if (active) await assertTowerBaseSafe(s.meta.cwd, base);
    await towerable.setTower(active, base);
    void this.host.refreshTowerSnapshot(sessionId).catch(() => undefined);
  }

  turnElapsedFor(sessionId: string): { id: string; ms: number } | undefined {
    return this.host.turnClock.elapsed(sessionId);
  }

  stampTurnClock(sessionId: string): void {
    this.host.turnClock.stamp(sessionId);
  }

  clearTurnClock(sessionId: string): void {
    this.host.turnClock.clear(sessionId);
  }
}
