import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonArrayAtomic } from '../../util/atomicFile';

import {
  antigravityAccountPoolSupported,
  clampAntigravityEffort,
  type AntigravityAccountSlotId,
} from '@shared/antigravity';
import {
  buildCustomAcpMetaFields,
  ensureCreateSessionTrust,
  inheritCustomAcpWorktreeTrust,
  resolveCreateSessionInitialState,
  resolveCustomAcpProfileForCreate,
} from './sessionCustomAcpGuards';
import { engineSupportsSessionProviderSwitch } from '@shared/codexProvider';
import type {
  AppSettings,
  ChatSelection,
  CronRailDecision,
  CronRailState,
  EngineEvent,
  EngineId,
  SessionMeta,
  SessionWorktree,
  UnifiedMessage,
} from '@shared/types';
import { isCustomAcpEngine } from '@shared/engines';
import { sanitizeDshPresetForContext } from '@shared/dshPresets';
import { planModeSupported } from '@shared/types';
import { capabilityOf } from '@shared/engineCapabilities';
import type {
  SessionChangeDiff,
  SessionChangeEntry,
  SessionCreateRequest,
  SessionRevertResult,
  UndoPreview,
} from '@shared/ipc';
import { IPC } from '@shared/ipc';
import { normalizePermissionMode } from '@shared/permissionModes';
import { isSessionArchiveBlocked } from '@shared/sessionActivity';
import type { RaceBuilderChangeSummary, RaceBuilderRevertResult } from '@shared/race';
import type { RaceContextSnapshot } from '@shared/raceContext';
import { destroyCleanedWorktreeShadowRoots } from '../shadowGitGc';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';
import type { SessionLinkDraftItem } from '@shared/sessionLink';
import type { SessionPolicy } from '@shared/sessionPolicy';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { isAbsolutePath, isPathWithin, pathKeyOf } from '../../util/pathFlavor';
import { isPathWithinPhysical } from '../../util/pathIdentity';
import type { TrustService } from '../../trust/trustService';
import { isSameWorkspacePath, normalizeWorkspacePath } from '../../workspace/workspacePaths';
import type { WorktreeError, worktreeService } from '../../worktree/WorktreeService';
import type { ChangeTracker } from '../changeTracker';
import { serializeHandoverForEngine } from '../compactionHistory';
import { forkIdentityForMeta } from '../historySeed';
import type { MessageStore } from '../messageStore';
import { hydrateUserSelectionsFromStore } from '../messageBodySidecar';
import { isUnfinishedSubagentCard } from '../subagentHandoverProgress';
import { buildInitialContextSeed } from '../systemPromptSeed';
import type { LedgerEngineId, UsageLedger, UsageRow } from '../../usage/usageLedger';
import { asCompactable, asSessionLifecycleFacet } from '../EngineAdapter';
import { evaluateHostControlCommand, type HostControlState } from '../ir';
import {
  buildHostControlState,
  formatHostControlUndoRejection,
  resolveHandoffTakingOverForCall,
  resolveRaceWriteLockedForCall,
} from './hostControlState';
import { resetRaceResultHandoffsAfterUndo } from './sessionRaceResultStore';
import {
  assertNotWorktreeBusy,
  assertNotWorktreeOrUndoBusy,
  assertSessionFileRollbackAllowed,
  assertSharedWorktreeIdle,
  runWithWorktreeBusySet,
} from './sessionAccessGuard';
import {
  createChangesListFlightGate,
  resolveChangesListFlightSpec,
  type ChangesListFlightSpec,
} from './changesListFlightGate';
import { awaitIdleHostHistoricalRecovery, runGuardedHistoricalRecovery } from './historicalRecoveryGate';
import { applyMarkReadMetaPatch, type MarkReadOptions, type MarkReadPatch } from './markReadPatch';
import { prepareRaceHandover, raceHandoverMetaFields } from './raceHandover';
import type { SessionQueueCoordinator } from './sessionQueueCoordinator';
import type { LiveSession, RenderTarget } from './sessionTypes';
import { runSessionTurnChanges, runSessionTurnChangesSummary, runSessionTurnFileDiff } from './turnChangesOps';
import { extractUsageRows } from './sessionUsageLedgerCoordinator';

export interface LifecycleOpsHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => AppSettings };
  readonly userDataDir: string;
  readonly trust: Pick<TrustService, 'isTrusted' | 'confirm'>;
  readonly worktree: Pick<typeof worktreeService, 'create' | 'markOwnership' | 'precheckDelete' | 'cleanup'> &
    Partial<Pick<typeof worktreeService, 'forkFrom' | 'classifySessionChanges' | 'classifySessionChangesDetailed'>>;
  createUntrustedWorkspaceError: (engine: EngineId, cwd: string, profileId?: string) => Error;
  createWorktreeError: (code: WorktreeError['code'], message: string) => Error;
  mapRootToWorktree: (wt: SessionWorktree, root: string) => string;
  sharesWorktree: (a: SessionWorktree | undefined, b: SessionWorktree | undefined) => boolean;
  supportsAgentPreset: (engine: EngineId) => boolean;
  retainTowerSessionHint: (meta: SessionMeta) => void;
  readonly messageStore: Pick<MessageStore, 'evict' | 'delete'> &
    Partial<
      Pick<
        MessageStore,
        | 'getHydratedSync'
        | 'getHydratedAsync'
        | 'hydrateMessagesSync'
        | 'hydrateUserSelectionsAsync'
        | 'isResident'
        | 'hasUnsettledDiskWrites'
        | 'diskFullStamp'
        | 'revOfIfResident'
      >
    >;
  readonly changes: Pick<
    ChangeTracker,
    | 'listMerged'
    | 'diffMerged'
    | 'revertMerged'
    | 'acceptMerged'
    | 'revertSafety'
    | 'undoLastRevert'
    | 'link'
    | 'absorb'
    | 'undoPreview'
    | 'undoRevert'
    | 'dropMark'
    | 'destroyRoot'
    | 'auditList'
    | 'baselineChangedPaths'
    | 'noteEdit'
    | 'noteShellEvidence'
  > &
    Partial<
      Pick<
        ChangeTracker,
        | 'linkedSessionIds'
        | 'touchedSummary'
        | 'revertSessionsToBaseline'
        | 'baselineGitHeadFor'
        | 'baselineGitHeadsFor'
        | 'baselineGitHeadForPath'
        | 'touchedPathsFor'
        | 'lifecycleGeneration'
        | 'invalidatePathIndex'
        | 'getDiffCacheEpoch'
        | 'getDiffCacheEpochForSession'
        | 'clearDiffCachesForSession'
        | 'getHistoricalRecoveryBaseline'
        | 'getHistoricalRecoveryWatermark'
        | 'setHistoricalRecoveryWatermark'
        | 'turnChanges'
        | 'turnChangesSummary'
        | 'turnFileDiff'
      >
    >;
  readonly usageRollbackLedger: Pick<UsageLedger, 'append'> & Partial<Pick<UsageLedger, 'entries'>>;
  readonly usageCheckpointLedger: Pick<UsageLedger, 'removeTurns'> & Partial<Pick<UsageLedger, 'append' | 'entries'>>;
  readonly closingSessions: Set<string>;
  readonly closingInFlight: Map<string, Promise<void>>;
  readonly undoingSessions: Set<string>;
  readonly compactingSessions?: Set<string>;
  readonly worktreeOpsBusy?: Set<string>;
  readonly liveRaceWriteLockKey?: (sessionId: string) => string | undefined;
  readonly hostHandoffLease?: ReadonlyMap<string, string>;
  readonly retiredPromptMarks: Map<string, Set<string>>;
  readonly recoveredChangeSessions: Set<string>;
  readonly queueCoordinator?: Pick<
    SessionQueueCoordinator,
    | 'enqueueCron'
    | 'enqueueRemote'
    | 'steerRemoteQueued'
    | 'removeRemoteQueued'
    | 'moveRemoteQueued'
    | 'onSessionUnarchived'
    | 'onSessionStatus'
    | 'onSessionClosed'
    | 'onSessionDeleted'
  > &
    Partial<Pick<SessionQueueCoordinator, 'onUndoSettled' | 'onSessionArchived'>>;
  readonly scanSettle: Map<string, Promise<void>>;
  readonly changeRollup?: {
    linkDerivedSession(sessionId: string): boolean;
    autoLinkAll(): number;
    absorbDerivedBeforeDelete(sessionId: string): Promise<void>;
    onChangesVisible?(sessionId: string): void;
  };
  getTarget: () => RenderTarget | undefined;
  require: (sessionId: string) => LiveSession;
  policyOf: (meta: Pick<SessionMeta, 'raceId' | 'sidechat' | 'derivedKind'>) => SessionPolicy;
  effectiveWorkspaceRoots: (meta: SessionMeta) => string[];
  makeScratchDir: (id: string) => string;
  forkWindowFor: (engine: EngineId, modelId: string, persisted?: number) => Promise<number | undefined>;
  nativeHandover: (
    codec: Parameters<typeof prepareRaceHandover>[5]['encodeNative'] extends (
      codec: infer C,
      ...args: never[]
    ) => unknown
      ? C
      : never,
    dir: string,
    model: string,
    history: UnifiedMessage[],
    preset?: string,
    modelProvider?: string,
  ) => ReturnType<Parameters<typeof prepareRaceHandover>[5]['encodeNative']>;
  startRuntime: (s: LiveSession) => Promise<void>;
  ensureRuntime?: (s: LiveSession) => Promise<void>;
  trackStarting: (s: LiveSession, p: Promise<void>) => Promise<void>;
  saveMessages: (sessionId: string, messages: UnifiedMessage[], opts?: { copyTranscriptsFrom?: string }) => Promise<void>;
  appendSystemNote?: (sessionId: string, note: UnifiedMessage) => Promise<void>;
  getMessages: (sessionId: string) => UnifiedMessage[];
  messagesFile: (sessionId: string) => string;
  isDispatching: (sessionId: string) => boolean;
  isCancelling?: (sessionId: string) => boolean;
  raceActiveForHost: (sessionId: string) => boolean;
  cancelTurnRetry: (sessionId: string, reason: 'closed', emit?: boolean) => void;
  checkpointInFlightUsage: (sessionId: string, adapter: LiveSession['adapter']) => void;
  markRetiredEpoch: (s: LiveSession, epoch?: number) => void;
  bumpAdapterEpoch: (s: LiveSession) => number;
  clearPendingSteerEcho: (sessionId: string) => void;
  abortPendingDispatches: (sessionId: string) => boolean;
  clearSubagentTranscriptCache: (sessionId: string) => void;
  flushBackgroundUsage: (sessionId: string, adapterOverride?: LiveSession['adapter']) => void;
  clearDeferredCompletion?: (sessionId: string) => boolean;
  hasActiveDerived?: (sessionId: string) => boolean;
  isHandovering?: (sessionId: string) => boolean;
  closeOrderingSession?: (sessionId: string) => void;
  resetEngineBgTasks: (s: LiveSession) => void;
  releaseBuiltinMcpSession: (sessionId: string) => void;
  emitLocal: (sessionId: string, event: EngineEvent) => void;
  onSessionClosed: (sessionId: string) => void;
  onSessionArchived?: (sessionId: string) => void;
  onUndoBlockerCleared?: (sessionId: string) => void;
  onRaceResultCardsReset?: (
    sessionId: string,
    cards: readonly Extract<UnifiedMessage, { kind: 'race_result' }>[],
  ) => void;
  pruneSubagentApplyPending: (sessionId: string) => void;
  onSessionDeletedState: (sessionId: string, deletedMeta: SessionMeta) => void;
  usageRows: (
    sessionId: string,
    fallbackModel?: string,
    fallbackEngine?: LedgerEngineId,
    sessionCreatedAt?: number,
    derivedKind?: SessionMeta['derivedKind'],
  ) => UsageRow[];
  finalizeDeletedSessionUsage: (sessionId: string, deletedMeta: SessionMeta, rows: UsageRow[]) => Promise<void>;
  dropUsageRowCacheEntry: (sessionId: string) => void;
  dropSearchIndex: (sessionId: string) => void;
  flushBatchNow: () => void;
  replaySeedBudgetForSync: (sessionId: string) => number;
  queueSeedDocumentUpgrade: (sessionId: string, expectedSeed: string) => void;
  forward: (sessionId: string, event: EngineEvent) => void;
  notifyMetasChanged: () => void;
  persistMetas: () => void;
  prepareRaceContextHandover: (
    snapshot: RaceContextSnapshot,
    engine: EngineId,
    modelId: string,
    cwd: string,
    agentPreset?: string,
    modelProvider?: string,
  ) => Promise<import('@shared/raceContext').RaceSessionHandover>;
  forgetSessionRuntimeStateOnClose: (sessionId: string) => void;
  resetSessionMetaOnUndo: (sessionId: string) => void;
  refreshSwarmSnapshot?: (sessionId: string, opts?: { force?: boolean }) => Promise<unknown>;
  pickBalancedAntigravitySlot?: (options: {
    sessionId: string;
    modelId?: string;
    effort?: string;
    preferredSlot?: AntigravityAccountSlotId;
    excludeSlot?: AntigravityAccountSlotId;
    requireCatalogConfirmed?: boolean;
  }) => AntigravityAccountSlotId | undefined;
  pickUsableAntigravitySlot?: (options?: {
    excludeSlot?: AntigravityAccountSlotId;
    modelId?: string;
    requireCatalogConfirmed?: boolean;
  }) => AntigravityAccountSlotId | undefined;
  isAntigravitySlotUsable?: (slot: AntigravityAccountSlotId) => boolean;
  hasRestrictedAntigravitySlot?: () => boolean;
  isAntigravitySlotModelUnavailable?: (slot: AntigravityAccountSlotId, modelId: string) => boolean;
  antigravityCatalogSupportForSlot?: (slot: AntigravityAccountSlotId, modelId: string) => 'yes' | 'no' | 'unknown';
  hasConfirmedAntigravityModelSlot?: (modelId: string, excludeSlot?: AntigravityAccountSlotId) => boolean;
  antigravitySlotEffortsForModel?: (
    slot: AntigravityAccountSlotId,
    modelId: string,
  ) => { efforts: string[]; defaultEffort?: string } | undefined;
}

/** 会话创建、状态开关、关闭/删除、变更账本与回退协调器。 */
export class SessionLifecycleOpsCoordinator {
  private readonly changesListGate = createChangesListFlightGate((key) => {
    const sep = key.indexOf('\0');
    const sid = sep >= 0 ? key.slice(0, sep) : key;
    const meta = this.host.sessions.get(sid)?.meta;
    const scopedEpoch = this.host.changes.getDiffCacheEpochForSession;
    if (meta && scopedEpoch) {
      return scopedEpoch.call(this.host.changes, sid, meta.cwd);
    }
    return this.host.changes.getDiffCacheEpoch?.();
  });
  /** 空闲会话首次历史补账单飞表：防并发 changesList 重入同一会话恢复。 */
  private readonly recoveringChangeSessions = new Map<string, Promise<boolean>>();
  /** 在途期间新到来的补账请求（旧任务退场后串行补跑一轮，杜绝旧代挂起时丢弃新代恢复）。 */
  private readonly pendingChangeRecovery = new Set<string>();
  /** 宿主级后台补账调度单飞表与待续跑标记（保 host → child 串行序，防并发打散）。 */
  private readonly scheduledRecoveryHosts = new Set<string>();
  private readonly pendingHostRecovery = new Set<string>();
  /** 历史补账代次：close / delete / undoToMessage 递增，阻断在途异步任务越界落盘。 */
  private readonly changeRecoveryEpoch = new Map<string, number>();
  /** 中止冷却：绑定 (epoch, trackerGen, rootKey)，避免 rebindRoot / close / undo 等合法切换被误拦。 */
  private readonly changeRecoveryAbortState = new Map<
    string,
    { epoch: number; trackerGen: number; rootKey: string; until: number }
  >();
  private static readonly CHANGE_RECOVERY_ABORT_COOLDOWN_MS = 10_000;

  constructor(private readonly host: LifecycleOpsHost) {}

  private bumpChangeRecoveryEpoch(sessionId: string): void {
    this.changeRecoveryEpoch.set(sessionId, (this.changeRecoveryEpoch.get(sessionId) ?? 0) + 1);
    this.changeRecoveryAbortState.delete(sessionId);
  }

  async create(req: SessionCreateRequest): Promise<SessionMeta> {
    return this.createInner(req);
  }

  async createRaceRole(
    req: SessionCreateRequest,
    snapshot?: RaceContextSnapshot,
  ): Promise<SessionMeta> {
    return this.createInner(req, snapshot);
  }

  private async createInner(
    req: SessionCreateRequest,
    contextSnapshot?: RaceContextSnapshot,
  ): Promise<SessionMeta> {
    const id = randomUUID();
    const settings = this.host.settings.get();
    const parentMeta =
      req.derivedKind === 'xagent' && req.parentSessionId
        ? this.host.sessions.get(req.parentSessionId)?.meta
        : undefined;
    const parentIsWork = parentMeta?.chatMode === 'work';
    const workspace =
      (!parentMeta || parentIsWork) && req.workspaceId
        ? settings.workspaces.find((w) => w.id === req.workspaceId)
        : undefined;
    const parentRoots = parentMeta && parentIsWork ? this.host.effectiveWorkspaceRoots(parentMeta) : [];
    const cwd = normalizeWorkspacePath(
      parentMeta
        ? parentIsWork
          ? req.cwd || parentMeta.cwd || workspace?.folders[0] || ''
          : ''
        : workspace?.folders[0] ?? req.cwd ?? '',
    );
    const customAcpProfile = resolveCustomAcpProfileForCreate(req);

    const creatingWorktree = req.worktree?.mode === 'new' && !!cwd;
    const xagentCrossEngineWork = Boolean(parentMeta && parentIsWork && req.engine !== parentMeta.engine);
    const pendingStoreConfirmRoots = await ensureCreateSessionTrust({
      engine: req.engine,
      cwd,
      extraRoots: (parentMeta && parentIsWork ? parentRoots : (workspace?.folders ?? [])).filter(
        (r) => r && !isSameWorkspacePath(r, cwd),
      ),
      xagentCrossEngineWork,
      workspaceAutoTrust: settings.workspaceAutoTrust,
      profileId: customAcpProfile?.id,
      isTrusted: (eng, root, pid) => this.host.trust.isTrusted(eng, root, pid),
      confirm: (eng, root, pid) => this.host.trust.confirm(eng, root, pid),
      createUntrustedError: (eng, root, pid) => this.host.createUntrustedWorkspaceError(eng, root, pid),
    });
    let worktreeMeta: SessionWorktree | undefined;
    let worktreeWarnings: string[] = [];
    let effectiveCwd = cwd;
    let effectiveRoots =
      parentRoots.length > 0
        ? [...parentRoots]
        : workspace
          ? [...workspace.folders]
          : cwd
            ? [cwd]
            : undefined;
    if (creatingWorktree) {
      let trustSourcePaths: string[] = [];
      let trustMap: (sourcePath: string) => string;
      let trustParentWorktree: SessionWorktree | undefined;
      if (parentMeta?.worktree && this.host.worktree.forkFrom) {
        const forked = await this.host.worktree.forkFrom(parentMeta.worktree, req.engine);
        worktreeMeta = forked.worktree;
        worktreeWarnings = forked.warnings;
        trustParentWorktree = parentMeta.worktree;
        const translateRoot = (r: string): string =>
          forked.pathMap.find((m) => isSameWorkspacePath(m.from, r))?.to ??
          this.host.mapRootToWorktree(forked.worktree, r);
        effectiveCwd = translateRoot(cwd);
        effectiveRoots = effectiveRoots?.map(translateRoot);
        trustSourcePaths = [cwd, ...parentRoots];
        trustMap = translateRoot;
      } else {
        const baseFolders =
          parentRoots.length > 0 ? parentRoots : workspace ? workspace.folders : [cwd];
        const created = await this.host.worktree.create(baseFolders, req.engine);
        worktreeMeta = created.worktree;
        worktreeWarnings = created.warnings;
        effectiveCwd = this.host.mapRootToWorktree(created.worktree, cwd);
        effectiveRoots = effectiveRoots?.map((r) => this.host.mapRootToWorktree(created.worktree, r));
        trustSourcePaths = [cwd, ...baseFolders];
        trustMap = (r) => this.host.mapRootToWorktree(created.worktree, r);
      }
      await this.host.worktree.markOwnership(worktreeMeta, { sessionId: id, engine: req.engine }).catch((err) => {
        log.warn(
          'worktree',
          'ownership mark failed on create',
          { sessionId: id },
          err instanceof Error ? err : undefined,
        );
      });
      if (customAcpProfile) {
        await inheritCustomAcpWorktreeTrust({
          engine: req.engine,
          profileId: customAcpProfile.id,
          worktree: worktreeMeta,
          parentWorktree: trustParentWorktree,
          sourcePaths: trustSourcePaths,
          mapSourceToTarget: trustMap,
          isTrusted: (eng, root, pid) => this.host.trust.isTrusted(eng, root, pid),
          confirm: (eng, root, pid) => this.host.trust.confirm(eng, root, pid),
        });
      }
    }
    if (pendingStoreConfirmRoots.length > 0) {
      if (!creatingWorktree) {
        for (const root of pendingStoreConfirmRoots) {
          await this.host.trust.confirm(req.engine, root).catch(() => undefined);
        }
      } else if (effectiveRoots) {
        const managedRoots = (worktreeMeta?.entries ?? [])
          .filter((e) => e.managed)
          .map((e) => normalizeWorkspacePath(e.path));
        for (const root of effectiveRoots) {
          const norm = normalizeWorkspacePath(root);
          if (!norm || managedRoots.some((m) => isPathWithin(norm, m))) continue;
          if (pendingStoreConfirmRoots.some((p) => isSameWorkspacePath(p, norm))) {
            await this.host.trust.confirm(req.engine, norm).catch(() => undefined);
          }
        }
      }
    }
    const modelId = req.modelId ?? settings.engineDefaults?.[req.engine]?.modelId ?? '';
    const allowChatPreset = !cwd && !workspace && req.derivedKind !== 'xagent' && !req.raceId;
    const rawAgentPreset = this.host.supportsAgentPreset(req.engine)
      ? (req.agentPreset || settings.engineDefaults?.[req.engine]?.agentPreset || undefined)
      : undefined;
    const agentPreset = sanitizeDshPresetForContext(rawAgentPreset, allowChatPreset);
    const sessionCwd = effectiveCwd || this.host.makeScratchDir(id);
    const providerParentMeta = req.parentSessionId
      ? this.host.sessions.get(req.parentSessionId)?.meta
      : undefined;
    const inheritedCodexProviderId = engineSupportsSessionProviderSwitch(req.engine)
      ? req.codexProviderId?.trim() ||
        (providerParentMeta?.engine === req.engine ? providerParentMeta.codexProviderId?.trim() || undefined : undefined)
      : undefined;
    const handover = contextSnapshot
      ? await this.host.prepareRaceContextHandover(
          contextSnapshot,
          req.engine,
          modelId,
          sessionCwd,
          agentPreset,
          inheritedCodexProviderId,
        )
      : undefined;
    const initialContextSeed = buildInitialContextSeed(settings.engineDefaults, req.engine);
    const isAgy = antigravityAccountPoolSupported(req.engine);
    const rawInheritedAgySlot =
      req.derivedKind === 'xagent' && req.parentSessionId && isAgy
        ? this.host.sessions.get(req.parentSessionId)?.meta.antigravityAccountSlot
        : undefined;
    const balancedModelId = modelId || settings.engineDefaults?.[req.engine]?.modelId || undefined;
    const initialEffort =
      req.effort === null ? undefined : (req.effort || settings.engineDefaults?.[req.engine]?.effort || undefined);
    const inheritedSlotUsable =
      rawInheritedAgySlot !== undefined &&
      (this.host.isAntigravitySlotUsable ? this.host.isAntigravitySlotUsable(rawInheritedAgySlot) : true);
    const inheritedSlotModelBlocked =
      inheritedSlotUsable &&
      Boolean(balancedModelId && this.host.isAntigravitySlotModelUnavailable?.(rawInheritedAgySlot, balancedModelId));
    const inheritedSlotEfforts =
      inheritedSlotUsable && !inheritedSlotModelBlocked && balancedModelId && initialEffort
        ? this.host.antigravitySlotEffortsForModel?.(rawInheritedAgySlot, balancedModelId)
        : undefined;
    const inheritedSlotEffortBlocked = Boolean(
      initialEffort &&
        inheritedSlotEfforts &&
        inheritedSlotEfforts.efforts.length > 0 &&
        !inheritedSlotEfforts.efforts.includes(initialEffort),
    );
    const inheritedSlotUnknownYields =
      inheritedSlotUsable &&
      !inheritedSlotModelBlocked &&
      Boolean(balancedModelId) &&
      this.host.antigravityCatalogSupportForSlot?.(rawInheritedAgySlot, balancedModelId!) === 'unknown' &&
      this.host.hasConfirmedAntigravityModelSlot?.(balancedModelId!, rawInheritedAgySlot) === true;
    const inheritedAgySlotUsable =
      inheritedSlotUsable && !inheritedSlotModelBlocked ? rawInheritedAgySlot : undefined;
    const inheritedAgySlotCompatible =
      inheritedAgySlotUsable !== undefined && !inheritedSlotEffortBlocked && !inheritedSlotUnknownYields
        ? inheritedAgySlotUsable
        : undefined;
    // 独立跨引擎渠道（赛马 / XAgent / 无头定时任务）支持从池级模型总集选型：
    // - 同引擎 XAgent 父槽健康且已兼容目标模型/思考档、且用户关闭 antigravityAutoSwitch 时严格继承父槽，不触发均衡分槽；
    // - 其余场景（开启 autoSwitch、无继承槽、或父槽不可用/缺模型/缺思考档/冷态让位给目录实证槽）均按模型能力与负载均衡调度；
    // - 若号池存在 403/ToS 受限槽（全池熔断），严禁跨槽调度或二次兜底绕过熔断。
    const shouldScheduleAgySlot =
      isAgy &&
      (Boolean(req.raceId) || req.derivedKind === 'xagent' || req.scheduleAntigravitySlot === true) &&
      !(
        req.derivedKind === 'xagent' &&
        settings.antigravityAutoSwitch !== true &&
        inheritedAgySlotCompatible !== undefined
      );
    const poolRestricted = shouldScheduleAgySlot && this.host.hasRestrictedAntigravitySlot?.() === true;
    const requireConfirmedOverride =
      inheritedSlotUnknownYields && settings.antigravityAutoSwitch !== true && rawInheritedAgySlot !== undefined;
    const rawBalancedAgySlot =
      shouldScheduleAgySlot && !poolRestricted
        ? this.host.pickBalancedAntigravitySlot?.({
            sessionId: id,
            modelId: balancedModelId,
            ...(initialEffort ? { effort: initialEffort } : {}),
            preferredSlot: inheritedAgySlotUsable,
            ...(requireConfirmedOverride
              ? { excludeSlot: rawInheritedAgySlot, requireCatalogConfirmed: true }
              : {}),
          })
        : undefined;
    const balancedAgySlot =
      rawBalancedAgySlot !== undefined &&
      !(balancedModelId && this.host.isAntigravitySlotModelUnavailable?.(rawBalancedAgySlot, balancedModelId))
        ? rawBalancedAgySlot
        : undefined;
    const fallbackAgySlot =
      shouldScheduleAgySlot &&
      !poolRestricted &&
      balancedAgySlot === undefined &&
      inheritedAgySlotUsable === undefined &&
      balancedModelId
        ? (() => {
            const picked = this.host.pickUsableAntigravitySlot?.({
              ...(rawInheritedAgySlot !== undefined ? { excludeSlot: rawInheritedAgySlot } : {}),
              modelId: balancedModelId,
            });
            return picked !== undefined && !this.host.isAntigravitySlotModelUnavailable?.(picked, balancedModelId)
              ? picked
              : undefined;
          })()
        : undefined;
    const assignedAgySlot = balancedAgySlot ?? fallbackAgySlot ?? inheritedAgySlotUsable;
    const slotEfforts =
      assignedAgySlot !== undefined && balancedModelId && initialEffort
        ? this.host.antigravitySlotEffortsForModel?.(assignedAgySlot, balancedModelId)
        : undefined;
    const effectiveEffort =
      slotEfforts && slotEfforts.efforts.length > 0
        ? clampAntigravityEffort(initialEffort, slotEfforts.efforts, slotEfforts.defaultEffort)
        : initialEffort;
    const initialState = resolveCreateSessionInitialState(req.engine, modelId, effectiveEffort, customAcpProfile);
    const meta: SessionMeta = {
      id,
      engine: req.engine,
      title: req.title ?? L('新会话', 'New chat'),
      cwd: sessionCwd,
      chatMode: cwd ? 'work' : 'chat',
      workspaceId: parentMeta
        ? parentIsWork
          ? (workspace?.id ?? parentMeta.workspaceId)
          : undefined
        : workspace?.id,
      workspaceRoots: effectiveRoots,
      worktree: worktreeMeta,
      derivedKind: req.raceId ? 'raceRole' : req.derivedKind,
      raceId: req.raceId,
      parentId: req.raceId || req.derivedKind === 'xagent' ? req.parentSessionId : undefined,
      ...(assignedAgySlot !== undefined ? { antigravityAccountSlot: assignedAgySlot } : {}),
      ...(inheritedCodexProviderId ? { codexProviderId: inheritedCodexProviderId } : {}),
      ...buildCustomAcpMetaFields(customAcpProfile),
      ...raceHandoverMetaFields(handover, initialContextSeed, req.engine),
      modelId: initialState.modelId,
      effort: initialState.effort,
      permissionMode: normalizePermissionMode(
        req.engine,
        req.permissionMode ?? settings.defaultPermissionMode,
      ),
      planMode: planModeSupported(req.engine, agentPreset)
        ? (req.planMode ?? settings.defaultPlanMode)
        : false,
      agentPreset,
      status: initialState.status,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
      locked: false,
    };
    this.host.sessions.set(id, {
      meta,
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: Date.now(),
      bgAlive: 0,
      bgPending: 0,
    });
    this.host.changeRollup?.linkDerivedSession(id);
    this.host.persistMetas();
    log.info('session', 'session created', {
      sessionId: id,
      engine: meta.engine,
      chatMode: meta.chatMode,
      cwd: meta.cwd,
      workspaceId: meta.workspaceId,
      raceId: meta.raceId,
      worktree: meta.worktree?.branch,
      modelId: meta.modelId || undefined,
      effort: meta.effort,
      permissionMode: meta.permissionMode,
      ...(meta.antigravityAccountSlot !== undefined ? { antigravityAccountSlot: meta.antigravityAccountSlot } : {}),
    });
    if (worktreeWarnings.length > 0) {
      const note: UnifiedMessage = {
        kind: 'system',
        id: randomUUID(),
        turnId: -1,
        text: worktreeWarnings.map((w) => `⚠ ${w}`).join('\n'),
        createdAt: Date.now(),
      };
      await this.host.saveMessages(id, [note]);
      if (req.derivedKind === 'xagent' && req.parentSessionId && this.host.sessions.has(req.parentSessionId)) {
        const label = req.title ?? L('子代理', 'Subagent');
        const parentNote: UnifiedMessage = {
          kind: 'system',
          id: randomUUID(),
          turnId: -1,
          text: worktreeWarnings.map((w) => `⚠ [${label}] ${w}`).join('\n'),
          createdAt: Date.now(),
        };
        await this.host.appendSystemNote?.(req.parentSessionId, parentNote)?.catch(() => undefined);
      }
    }
    const live = this.host.sessions.get(id)!;
    if (handover) {
      await this.host.saveMessages(
        id,
        handover.messages,
        req.parentSessionId ? { copyTranscriptsFrom: req.parentSessionId } : undefined,
      );
    }
    if (!initialState.skipColdStart) {
      void this.host.trackStarting(live, this.host.startRuntime(live)).catch(() => undefined);
    }
    return meta;
  }

  private changePathInsideSession(meta: SessionMeta, path: string): boolean {
    if (!path || !isAbsolutePath(path)) return false;
    const roots = this.host.effectiveWorkspaceRoots(meta);
    return roots.some((root) => isPathWithinPhysical(path, root));
  }

  private idleChangeSession(sessionId: string): LiveSession | undefined {
    const blocked = this.host.closingSessions.has(sessionId) || this.host.undoingSessions.has(sessionId);
    if (blocked) return undefined;
    const live = this.host.sessions.get(sessionId);
    return live?.meta.status === 'idle' ? live : undefined;
  }

  private isAbortCooldownActive(sessionId: string, epoch: number, trackerGen: number, rootKey: string): boolean {
    const cd = this.changeRecoveryAbortState.get(sessionId);
    if (!cd) return false;
    const same = `${cd.epoch}|${cd.trackerGen}|${cd.rootKey}` === `${epoch}|${trackerGen}|${rootKey}`;
    return same && cd.until > Date.now();
  }

  private async recoverHistoricalChanges(sessionId: string, root: string): Promise<boolean> {
    if (this.host.recoveredChangeSessions.has(sessionId)) return false;
    if (this.recoveringChangeSessions.has(sessionId)) {
      this.pendingChangeRecovery.add(sessionId);
      return false;
    }
    const startEpoch = this.changeRecoveryEpoch.get(sessionId) ?? 0;
    const startTrackerGen = this.host.changes.lifecycleGeneration?.(sessionId) ?? 0;
    const rootKey = pathKeyOf(root);
    if (this.isAbortCooldownActive(sessionId, startEpoch, startTrackerGen, rootKey)) return false;
    let task!: Promise<boolean>;
    const isCurrent = (): boolean => {
      const live = this.idleChangeSession(sessionId);
      if (!live || this.recoveringChangeSessions.get(sessionId) !== task) return false;
      const curState = `${this.changeRecoveryEpoch.get(sessionId) ?? 0}|${this.host.changes.lifecycleGeneration?.(sessionId) ?? 0}|${pathKeyOf(live.meta.cwd)}`;
      return curState === `${startEpoch}|${startTrackerGen}|${rootKey}`;
    };
    task = (async (): Promise<boolean> => {
      const outcome = await runGuardedHistoricalRecovery({
        sessionId,
        root,
        store: this.host.messageStore,
        getMessagesFallback: (id) => this.host.getMessages(id),
        changes: this.host.changes,
        isCurrent,
      });
      if (outcome.aborted) {
        this.changeRecoveryAbortState.set(sessionId, {
          epoch: startEpoch,
          trackerGen: startTrackerGen,
          rootKey,
          until: Date.now() + SessionLifecycleOpsCoordinator.CHANGE_RECOVERY_ABORT_COOLDOWN_MS,
        });
        return false;
      }
      if (isCurrent()) {
        this.changeRecoveryAbortState.delete(sessionId);
        this.host.recoveredChangeSessions.add(sessionId);
        if (outcome.added > 0) {
          this.changesListGate.invalidateSession(sessionId);
          this.host.changeRollup?.onChangesVisible?.(sessionId);
          return true;
        }
      }
      return false;
    })().finally(() => {
      if (this.recoveringChangeSessions.get(sessionId) === task) {
        this.recoveringChangeSessions.delete(sessionId);
        const live = this.pendingChangeRecovery.delete(sessionId) ? this.idleChangeSession(sessionId) : undefined;
        if (live && !this.host.recoveredChangeSessions.has(sessionId)) {
          void this.recoverHistoricalChanges(sessionId, live.meta.cwd).catch(() => undefined);
        }
      }
    });
    this.recoveringChangeSessions.set(sessionId, task);
    return task;
  }

  /** 主动调度并等待指定宿主会话的历史补账落定（零新增 AST 分支，委托 historicalRecoveryGate）。 */
  awaitChangeRecovery(sessionId: string): Promise<void> {
    return awaitIdleHostHistoricalRecovery(
      sessionId,
      (id) => this.idleChangeSession(id),
      (id, cwd) => this.recoverHistoricalChanges(id, cwd),
      (id, meta) => this.recoverLinkedDerivedChanges(id, meta),
      (id) => this.recoveringChangeSessions.get(id),
      (hostId) => this.host.changes.linkedSessionIds?.(hostId) ?? [],
      (id) => this.host.recoveredChangeSessions.has(id),
      {
        getSession: (id) => this.host.sessions.get(id),
        effectiveWorkspaceRoots: (meta) => this.host.effectiveWorkspaceRoots(meta),
        sameWorkspacePath: isSameWorkspacePath,
      },
    );
  }

  private scheduleHistoricalRecovery(sessionId: string, meta: SessionMeta): void {
    if (this.scheduledRecoveryHosts.has(sessionId)) {
      this.pendingHostRecovery.add(sessionId);
      return;
    }
    this.scheduledRecoveryHosts.add(sessionId);
    void (async () => {
      await this.recoverHistoricalChanges(sessionId, meta.cwd);
      await this.recoverLinkedDerivedChanges(sessionId, meta);
    })()
      .catch((err) => {
        log.warn(
          'changes',
          'background historical recovery failed',
          { sessionId },
          err instanceof Error ? err : undefined,
        );
      })
      .finally(() => {
        this.scheduledRecoveryHosts.delete(sessionId);
        const live = this.pendingHostRecovery.delete(sessionId) ? this.idleChangeSession(sessionId) : undefined;
        if (live) this.scheduleHistoricalRecovery(sessionId, live.meta);
      });
  }

  private async recoverLinkedDerivedChanges(hostSessionId: string, hostMeta: SessionMeta): Promise<void> {
    const linkedIds = this.host.changes.linkedSessionIds?.(hostSessionId) ?? [];
    if (linkedIds.length === 0) return;
    const hostRoots = this.host.effectiveWorkspaceRoots(hostMeta);
    let anyChildAdded = false;
    for (const childId of linkedIds) {
      const child = this.idleChangeSession(childId);
      if (!child || this.host.recoveredChangeSessions.has(childId)) continue;
      if (!child.meta.cwd || !hostRoots.some((r) => isSameWorkspacePath(r, child.meta.cwd))) continue;
      if (await this.recoverHistoricalChanges(childId, child.meta.cwd)) {
        anyChildAdded = true;
      }
    }
    // 非 parentId 挂接或未开上卷的子会话补账新增时，兜底通知宿主刷新视图。
    if (anyChildAdded) {
      this.changesListGate.invalidateSession(hostSessionId);
      this.host.changeRollup?.onChangesVisible?.(hostSessionId);
    }
  }

  async changesList(
    sessionId: string,
    opts?: import('@shared/changesVisibility').ChangesListOptions,
  ): Promise<SessionChangeEntry[]> {
    const s = this.host.sessions.get(sessionId);
    if (!s) return [];
    const flightKey = `${sessionId}\0${pathKeyOf(s.meta.cwd)}`;
    const spec = resolveChangesListFlightSpec(opts);
    if (spec.gateFresh) {
      const clearScoped = this.host.changes.clearDiffCachesForSession;
      return this.changesListGate.run(
        flightKey,
        () => this.computeChangesList(s, spec, Boolean(clearScoped)),
        {
          fresh: true,
          safetyGate: spec.classifyFresh,
          prepareFresh: clearScoped ? () => clearScoped.call(this.host.changes, sessionId, s.meta.cwd) : undefined,
        },
      );
    }
    return this.changesListGate.run(flightKey, () => this.computeChangesList(s, spec, false));
  }

  private async computeChangesList(
    s: LiveSession,
    spec: ChangesListFlightSpec,
    skipListFreshClear = false,
  ): Promise<SessionChangeEntry[]> {
    const sessionId = s.meta.id;
    this.host.changeRollup?.autoLinkAll();
    if (s.meta.status === 'idle') {
      // 历史补账改为后台异步推进，绝不阻塞 changesList 首次返回（补账落账后经 onChangesVisible 通知刷新）。
      this.scheduleHistoricalRecovery(sessionId, s.meta);
    }
    const includeSuspects =
      s.meta.worktree?.entries.some((entry) => entry.managed && entry.path === s.meta.cwd) === true;
    const entries = await this.host.changes.listMerged(sessionId, s.meta.cwd, {
      includeSuspects,
      mode: spec.mode,
      ...(spec.gateFresh && !skipListFreshClear ? { fresh: true } : {}),
    });
    if (entries.length === 0 || !this.host.worktree.classifySessionChanges) return entries;
    const roots = this.host.effectiveWorkspaceRoots(s.meta);
    const baselineGitHead = this.host.changes.baselineGitHeadFor?.(sessionId, s.meta.cwd);
    const baselineGitHeads = this.host.changes.baselineGitHeadsFor?.(sessionId, s.meta.cwd);
    const classifyInputs = entries.map((entry) => {
      const ownerHead = this.host.changes.baselineGitHeadForPath?.(sessionId, entry.path, s.meta.cwd);
      return ownerHead !== undefined ? { ...entry, baselineGitHead: ownerHead } : entry;
    });
    try {
      const states = await this.host.worktree.classifySessionChanges(classifyInputs, roots, {
        ...(baselineGitHead !== undefined ? { baselineGitHead } : {}),
        ...(baselineGitHeads && baselineGitHeads.size > 0 ? { baselineGitHeads } : {}),
        baselineGitRoot: s.meta.cwd,
        ...(spec.classifyFresh ? { fresh: true } : { snapshotFresh: spec.gateFresh }),
      });
      if (states.size === 0) return entries;
      return entries.map((entry) => {
        const gitState = states.get(entry.path);
        return gitState ? { ...entry, gitState } : entry;
      });
    } catch {
      return entries;
    }
  }

  /** 回退/接受写操作前的现查安全闸：清 diff 缓存 + 跳过单飞表 + 剥离 tracked:false（防影子 git 降级绕过真实 Git 保护）
   *  + 覆盖直接路径/touched 全集；mode='revert' 统一按非 accepted 口径保护（防旧台账单文件强回退绕过）；
   *  同时收集已忽略路径集合供批量回退/接受按方案 2A 跳过（单文件回退仍允许显式回退有基线的已忽略文件）；探测异常返回 checkFailed=true。 */
  private async committedPathsForSafetyGate(
    s: LiveSession,
    mode: 'revert' | 'accept',
    path?: string,
  ): Promise<{ committed: Set<string>; ignored: Set<string>; checkFailed: boolean }> {
    const classifyDetailed = this.host.worktree.classifySessionChangesDetailed;
    const classifyPlain = this.host.worktree.classifySessionChanges;
    if (!classifyDetailed && !classifyPlain) {
      return { committed: new Set(), ignored: new Set(), checkFailed: false };
    }
    const includeSuspects =
      s.meta.worktree?.entries.some((entry) => entry.managed && entry.path === s.meta.cwd) === true;
    const entries = await this.host.changes.listMerged(s.meta.id, s.meta.cwd, { includeSuspects, fresh: true });
    const candidates: Array<{
      path: string;
      status?: 'modified' | 'added' | 'deleted' | 'accepted';
      gitState?: SessionChangeEntry['gitState'];
      baselineGitHead?: string;
    }> = [];
    const seen = new Set<string>();
    const provisionalIgnored = new Set<string>();
    const addCandidate = (
      itemPath: string,
      status: 'modified' | 'added' | 'deleted' | 'accepted' = 'modified',
      gitState?: SessionChangeEntry['gitState'],
    ): void => {
      const k = pathKeyOf(itemPath);
      if (seen.has(k)) return;
      seen.add(k);
      const ownerHead = this.host.changes.baselineGitHeadForPath?.(s.meta.id, itemPath, s.meta.cwd);
      candidates.push({
        path: itemPath,
        // 回退安全闸一律不走 accepted-only 豁免（旧台账无 baselineGitHead 时同样锁住已提交文件）
        status: mode === 'revert' ? 'modified' : status,
        ...(gitState === 'ignored' ? { gitState } : {}),
        ...(ownerHead !== undefined ? { baselineGitHead: ownerHead } : {}),
      });
    };
    if (path) {
      const targetKey = pathKeyOf(path);
      const matched = entries.find((e) => pathKeyOf(e.path) === targetKey);
      const inTouched =
        matched !== undefined ||
        (this.host.changes.touchedPathsFor
          ? this.host.changes.touchedPathsFor(s.meta.id, s.meta.cwd).some((p) => pathKeyOf(p) === targetKey)
          : true);
      if (inTouched) {
        addCandidate(path, matched?.status ?? 'modified', matched?.gitState);
        if (matched?.gitState === 'ignored') provisionalIgnored.add(targetKey);
      }
    } else {
      for (const e of entries) {
        addCandidate(e.path, e.status, e.gitState);
        if (e.gitState === 'ignored') provisionalIgnored.add(pathKeyOf(e.path));
      }
      if (this.host.changes.touchedPathsFor) {
        for (const touchedPath of this.host.changes.touchedPathsFor(s.meta.id, s.meta.cwd)) {
          addCandidate(touchedPath, 'modified');
        }
      }
    }
    if (candidates.length === 0) return { committed: new Set(), ignored: new Set(), checkFailed: false };

    const roots = this.host.effectiveWorkspaceRoots(s.meta);
    const baselineGitHead = this.host.changes.baselineGitHeadFor?.(s.meta.id, s.meta.cwd);
    const baselineGitHeads = this.host.changes.baselineGitHeadsFor?.(s.meta.id, s.meta.cwd);
    const opts = {
      ...(baselineGitHead !== undefined ? { baselineGitHead } : {}),
      ...(baselineGitHeads && baselineGitHeads.size > 0 ? { baselineGitHeads } : {}),
      baselineGitRoot: s.meta.cwd,
      fresh: true,
    };
    try {
      const res = classifyDetailed
        ? await classifyDetailed(candidates, roots, opts)
        : { states: await classifyPlain!(candidates, roots, opts), checkFailed: false };
      const committed = new Set<string>();
      const ignored = new Set<string>();
      const classifiedKeys = new Set<string>();
      for (const [p, st] of res.states) {
        const k = pathKeyOf(p);
        classifiedKeys.add(k);
        if (st === 'committed') committed.add(k);
        else if (st === 'ignored') ignored.add(k);
      }
      // 非 Git 目录 / 空仓时真实 Git 分类为空，沿用台账基于 .gitignore 判出的预置 ignored；
      // 若真实 Git 已给出明确状态（如 git add -f 强制跟踪文件），则以真实 Git 状态为准。
      for (const k of provisionalIgnored) {
        if (!classifiedKeys.has(k)) ignored.add(k);
      }
      return { committed, ignored, checkFailed: res.checkFailed };
    } catch (err) {
      log.warn(
        'changes',
        'safety gate git classification failed',
        { sessionId: s.meta.id, mode, singlePath: !!path },
        err instanceof Error ? err : undefined,
      );
      return { committed: new Set(), ignored: new Set(), checkFailed: true };
    }
  }

  changesDiff(sessionId: string, path: string): Promise<SessionChangeDiff> {
    const s = this.host.sessions.get(sessionId);
    if (!s || !this.changePathInsideSession(s.meta, path)) {
      return Promise.resolve({ path, before: null, after: null });
    }
    return this.host.changes.diffMerged(sessionId, s.meta.cwd, path);
  }

  invalidateChangesSession(sessionId: string): void {
    this.changesListGate.invalidateSession(sessionId);
  }

  async changesRevert(sessionId: string, path?: string, force?: boolean): Promise<SessionRevertResult> {
    const s = this.host.sessions.get(sessionId);
    if (!s) return { reverted: [], conflicts: [] };
    assertSessionFileRollbackAllowed(s.meta, 'fileRollback');
    assertNotWorktreeOrUndoBusy(this.host.worktreeOpsBusy, this.host.undoingSessions, sessionId, '会话正在执行工作区/提交操作，请稍后再回退变更', 'Workspace or Git operation is in progress — wait before reverting changes');
    assertSharedWorktreeIdle(this.host.worktreeOpsBusy, sessionId, s.meta.worktree, this.host.sessions, this.host.sharesWorktree, '共享该隔离区的另一会话正在执行操作，请稍后再回退变更', 'Another session sharing this isolated checkout is busy — wait before reverting changes');
    if (s.meta.archived) {
      throw new Error(L('已归档会话不能回退变更', 'Archived sessions cannot revert file changes'));
    }
    if (path && !this.changePathInsideSession(s.meta, path)) {
      return { reverted: [], conflicts: [] };
    }
    return runWithWorktreeBusySet(this.host.worktreeOpsBusy, sessionId, async () => {
      this.bumpChangeRecoveryEpoch(sessionId);
      let excludePaths: Set<string> | undefined;
      const gate = await this.committedPathsForSafetyGate(s, 'revert', path);
      if (gate.checkFailed) {
        throw new Error(
          L(
            '无法确认文件 Git 提交状态，已中止回退以保护已提交内容',
            'Unable to verify Git commit status; revert aborted to protect committed files',
          ),
        );
      }
      if (path) {
        if (gate.committed.has(pathKeyOf(path))) {
          return { reverted: [], conflicts: [] };
        }
      } else if (gate.committed.size > 0 || gate.ignored.size > 0) {
        excludePaths = new Set([...gate.committed, ...gate.ignored]);
      }
      try {
        return await this.host.changes.revertMerged(sessionId, s.meta.cwd, path, force, excludePaths);
      } finally {
        this.changesListGate.invalidateSession(sessionId);
      }
    });
  }

  async changesAccept(sessionId: string, path?: string): Promise<void> {
    const s = this.host.sessions.get(sessionId);
    if (!s) return;
    assertSessionFileRollbackAllowed(s.meta, 'fileRollback');
    assertNotWorktreeOrUndoBusy(this.host.worktreeOpsBusy, this.host.undoingSessions, sessionId, '会话正在执行工作区/提交操作，请稍后再接受变更', 'Workspace or Git operation is in progress — wait before accepting changes');
    assertSharedWorktreeIdle(this.host.worktreeOpsBusy, sessionId, s.meta.worktree, this.host.sessions, this.host.sharesWorktree, '共享该隔离区的另一会话正在执行操作，请稍后再接受变更', 'Another session sharing this isolated checkout is busy — wait before accepting changes');
    if (path && !this.changePathInsideSession(s.meta, path)) {
      const inLedger = (this.host.changes.touchedPathsFor?.(sessionId, s.meta.cwd) ?? []).some(
        (p) => pathKeyOf(p) === pathKeyOf(path),
      );
      if (!inLedger) return;
    }
    return runWithWorktreeBusySet(this.host.worktreeOpsBusy, sessionId, async () => {
      let excludePaths: Set<string> | undefined;
      const gate = await this.committedPathsForSafetyGate(s, 'accept', path);
      if (gate.checkFailed) {
        throw new Error(
          L(
            '无法确认文件 Git 提交状态，已中止接受以保护已提交内容',
            'Unable to verify Git commit status; accept aborted to protect committed files',
          ),
        );
      }
      if (path) {
        const k = pathKeyOf(path);
        if (gate.committed.has(k) || gate.ignored.has(k)) return;
      } else if (gate.committed.size > 0 || gate.ignored.size > 0) {
        excludePaths = new Set([...gate.committed, ...gate.ignored]);
      }
      try {
        await this.host.changes.acceptMerged(sessionId, s.meta.cwd, path, excludePaths);
      } finally {
        this.changesListGate.invalidateSession(sessionId);
      }
    });
  }

  changesRevertSafety(sessionId: string): { files: string[]; ts: number } | null {
    return this.host.sessions.has(sessionId) ? this.host.changes.revertSafety(sessionId) : null;
  }

  async changesUndoRevert(sessionId: string): Promise<string[]> {
    const s = this.host.sessions.get(sessionId);
    if (!s) return [];
    assertSessionFileRollbackAllowed(s.meta, 'fileRollback');
    assertNotWorktreeOrUndoBusy(this.host.worktreeOpsBusy, this.host.undoingSessions, sessionId, '会话正在执行工作区/提交操作，请稍后再撤销回退', 'Workspace or Git operation is in progress — wait before undoing revert');
    assertSharedWorktreeIdle(this.host.worktreeOpsBusy, sessionId, s.meta.worktree, this.host.sessions, this.host.sharesWorktree, '共享该隔离区的另一会话正在执行操作，请稍后再撤销回退', 'Another session sharing this isolated checkout is busy — wait before undoing revert');
    if (s.meta.archived) {
      throw new Error(L('已归档会话不能撤销回退', 'Archived sessions cannot undo a revert'));
    }
    return runWithWorktreeBusySet(this.host.worktreeOpsBusy, sessionId, async () => {
      this.bumpChangeRecoveryEpoch(sessionId);
      try {
        return await this.host.changes.undoLastRevert(sessionId, s.meta.cwd);
      } finally {
        this.changesListGate.invalidateSession(sessionId);
      }
    });
  }

  linkChanges(hostSessionId: string, builderSessionId: string): void {
    const host = this.host.sessions.get(hostSessionId);
    const builder = this.host.sessions.get(builderSessionId);
    if (!host || !builder || !host.meta.cwd || !builder.meta.cwd) return;
    const hostRoots = this.host.effectiveWorkspaceRoots(host.meta);
    const sameWorkspace =
      isSameWorkspacePath(host.meta.cwd, builder.meta.cwd) ||
      hostRoots.some((root) => isSameWorkspacePath(root, builder.meta.cwd));
    if (!sameWorkspace) {
      log.warn('changes', 'derived session cwd differs from host; skip change linking', {
        hostSessionId,
        builderSessionId,
        hostCwd: host.meta.cwd,
        builderCwd: builder.meta.cwd,
      });
      return;
    }
    try {
      this.host.changes.link(hostSessionId, builderSessionId, builder.meta.cwd);
    } finally {
      this.changesListGate.invalidateSession(hostSessionId);
      this.changesListGate.invalidateSession(builderSessionId);
    }
  }

  sessionTouchedSummary(
    sessionIds: readonly string[],
    cwd: string,
    refusedReason?: string,
  ): RaceBuilderChangeSummary | undefined {
    return this.host.changes.touchedSummary?.(sessionIds, cwd, refusedReason);
  }

  async revertBuilderSessions(
    hostSessionId: string | undefined,
    sessionIds: readonly string[],
    root: string,
  ): Promise<RaceBuilderRevertResult> {
    if (!this.host.changes.revertSessionsToBaseline) {
      return { reverted: false, reason: 'unavailable' };
    }
    try {
      return await this.host.changes.revertSessionsToBaseline(sessionIds, root, hostSessionId);
    } finally {
      this.changesListGate.invalidateSession(hostSessionId);
      sessionIds.forEach((id) => this.changesListGate.invalidateSession(id));
    }
  }

  async absorbChanges(hostSessionId: string, sourceSessionId: string): Promise<void> {
    let prev: Promise<void> | undefined;
    let pending: Promise<void> | undefined;
    while ((pending = this.host.scanSettle.get(sourceSessionId)) && pending !== prev) {
      prev = pending;
      await pending.catch(() => {});
    }
    const host = this.host.sessions.get(hostSessionId);
    const source = this.host.sessions.get(sourceSessionId);
    if (!host || !source || !host.meta.cwd || !source.meta.cwd) return;
    const hostRoots = this.host.effectiveWorkspaceRoots(host.meta);
    const sameWorkspace =
      isSameWorkspacePath(host.meta.cwd, source.meta.cwd) ||
      hostRoots.some((r) => isSameWorkspacePath(r, source.meta.cwd));
    if (!sameWorkspace) {
      log.warn('changes', 'derived session cwd differs from host; skip change absorbing', {
        hostSessionId,
        sourceSessionId,
        hostCwd: host.meta.cwd,
        sourceCwd: source.meta.cwd,
      });
      return;
    }
    try {
      this.host.changes.absorb(hostSessionId, sourceSessionId, source.meta.cwd);
    } finally {
      this.changesListGate.invalidateSession(hostSessionId);
      this.changesListGate.invalidateSession(sourceSessionId);
    }
  }

  linkRaceRoleFamilies(hostOfRace: (raceId: string) => string | undefined): void {
    let linked = 0;
    for (const s of this.host.sessions.values()) {
      const raceId = s.meta.raceId;
      if (!this.host.policyOf(s.meta).familyLinked || s.meta.parentId) continue;
      const hostSessionId = hostOfRace(raceId!);
      if (!hostSessionId || !this.host.sessions.has(hostSessionId)) continue;
      s.meta.parentId = hostSessionId;
      linked += 1;
    }
    if (linked > 0) {
      this.host.persistMetas();
      log.info('session', 'backfilled race role family links', { linked });
    }
    this.host.changeRollup?.autoLinkAll();
  }

  undoPreview(sessionId: string, messageId: string): Promise<UndoPreview | null> {
    const s = this.host.sessions.get(sessionId);
    if (s?.meta.archived) return Promise.resolve(null);
    return s ? this.host.changes.undoPreview(sessionId, s.meta.cwd, messageId) : Promise.resolve(null);
  }

  turnChanges(sessionId: string, messageId: string) {
    return runSessionTurnChanges(this.host, sessionId, messageId);
  }

  turnChangesSummary(sessionId: string) {
    return runSessionTurnChangesSummary(this.host, sessionId);
  }

  turnFileDiff(sessionId: string, messageId: string, path: string) {
    return runSessionTurnFileDiff(this.host, sessionId, messageId, path);
  }

  messageExists(sessionId: string, messageId: string): boolean {
    const messages = this.host.getMessages(sessionId);
    return messages.some((m) => m.kind === 'user' && m.id === messageId);
  }

  async undoToMessage(
    sessionId: string,
    messageId: string,
  ): Promise<{ text: string; attachments?: string[]; selections?: ChatSelection[]; sentAsGoal?: boolean; xagentDispatch?: XAgentDispatchSpec; sessionLinks?: SessionLinkDraftItem[] }> {
    const s = this.host.require(sessionId);
    const ctrl = this.controlState(sessionId, s);
    const undoDecision = evaluateHostControlCommand(ctrl, 'undo');
    if (!undoDecision.allowed) {
      throw new Error(formatHostControlUndoRejection(undoDecision.reason));
    }
    this.host.undoingSessions.add(sessionId);
    this.bumpChangeRecoveryEpoch(sessionId);
    this.host.recoveredChangeSessions.delete(sessionId);
    let completed = false;
    try {
      const messages = this.host.getMessages(sessionId);
      const idx = messages.findIndex((m) => m.kind === 'user' && m.id === messageId);
      if (idx < 0) throw new Error(L('未找到该提问', 'Question message not found'));
      const target = messages[idx] as Extract<UnifiedMessage, { kind: 'user' }>;

      let retired = this.host.retiredPromptMarks.get(sessionId);
      if (!retired) {
        retired = new Set();
        this.host.retiredPromptMarks.set(sessionId, retired);
      }
      for (const m of messages.slice(idx)) {
        if (m.kind === 'user') retired.add(m.id);
      }

      // 只读 sidechat 保留纯消息回退，仅拦截磁盘文件级回退（ChangeTracker 审计快照仍保留）。
      if (this.host.policyOf(s.meta).allowFileRollback) {
        await this.host.changes.undoRevert(sessionId, s.meta.cwd, messageId);
      }
      await this.host.changes.dropMark(sessionId, messageId).catch(() => undefined);

      try {
        const bakFile = this.host.messagesFile(sessionId).replace(/\.json$/, '.undo-bak.json');
        const cutMsg = messages[idx];
        const anchorBeforeId = idx > 0 ? (messages[idx - 1]?.id ?? null) : null;
        const header = {
          version: 1,
          sessionId,
          undoneAt: Date.now(),
          cutIndex: idx,
          cutMessageId: cutMsg?.id ?? null,
          anchorBeforeId,
        };
        const prefix = `${JSON.stringify(header).slice(0, -1)},"removed":`;
        await writeJsonArrayAtomic(bakFile, messages.slice(idx), { prefix, suffix: '}' });
      } catch {
        /* best effort */
      }
      const removedUsageRows = extractUsageRows(
        messages,
        s.meta.modelId,
        idx,
        s.meta.engine,
        s.meta.createdAt,
        s.meta.derivedKind === 'xagent',
      ).map((r) => (
        isCustomAcpEngine(r.engine || s.meta.engine) && s.meta.customAcpEngineId && !r.customAcpEngineId
          ? { ...r, customAcpEngineId: s.meta.customAcpEngineId }
          : r
      ));
      if (removedUsageRows.length > 0) {
        await this.host.usageRollbackLedger.append(sessionId, s.meta.engine, removedUsageRows, {
          merge: true,
        });
        await this.host.usageCheckpointLedger.removeTurns(
          sessionId,
          removedUsageRows.map((r) => r.turnId).filter((t): t is number => t !== undefined),
        );
      }
      const removedIds = messages.slice(idx).map((m) => m.id);
      const { messages: truncated, resetCards } = resetRaceResultHandoffsAfterUndo(
        messages.slice(0, idx),
        new Set(removedIds),
      );
      this.host.dropUsageRowCacheEntry(sessionId);
      await this.host.saveMessages(sessionId, truncated);
      this.host.onRaceResultCardsReset?.(sessionId, resetCards);
      this.host.flushBatchNow();
      const webTarget = this.host.getTarget();
      log.info('session', 'messages truncated broadcast', {
        sessionId,
        messageId,
        kept: truncated.length,
        removedCount: removedIds.length,
        removedIds: removedIds.slice(0, 20),
        delivered: !!(webTarget && !webTarget.isDestroyed()),
      });
      if (webTarget && !webTarget.isDestroyed()) {
        try {
          webTarget.send(IPC.sessionMessagesTruncated, { sessionId, messageId });
        } catch {
          /* ignore */
        }
      }

      this.host.retainTowerSessionHint(s.meta);
      await this.close(sessionId);
      s.meta.engineSessionId = undefined;
      s.meta.engineSessionCwd = undefined;
      this.host.resetSessionMetaOnUndo(sessionId);
      const replaySource =
        truncated.length > 0 && typeof this.host.messageStore?.hydrateMessagesSync === 'function'
          ? this.host.messageStore.hydrateMessagesSync(sessionId, truncated, (m) => isUnfinishedSubagentCard(m))
          : truncated;
      const forkIdentity = forkIdentityForMeta(s.meta);
      const replaySeed =
        replaySource.length > 0
          ? serializeHandoverForEngine(
              s.meta.engine,
              replaySource,
              this.host.replaySeedBudgetForSync(sessionId),
              forkIdentity ? { forkIdentity } : undefined,
            ).text
          : undefined;
      s.meta.contextSeed = replaySeed;
      if (replaySeed) this.host.queueSeedDocumentUpgrade(sessionId, replaySeed);
      s.meta.contextSeedIsHandover = undefined;
      this.host.persistMetas();
      log.info('session', 'undo to message completed', {
        sessionId,
        messageId,
        keptMessages: truncated.length,
        removedMessages: messages.length - idx,
        contextSeedChars: s.meta.contextSeed?.length ?? 0,
      });

      completed = true;
      const hydratedSelections = await hydrateUserSelectionsFromStore(
        this.host.messageStore,
        join(this.host.userDataDir, 'messages'),
        sessionId,
        target,
      );
      return {
        text: target.text,
        attachments: target.attachments,
        selections: hydratedSelections,
        sentAsGoal: target.sentAsGoal,
        xagentDispatch: target.xagentDispatch,
        ...(target.sessionLinks?.length ? { sessionLinks: target.sessionLinks } : {}),
      };
    } finally {
      this.changesListGate.invalidateSession(sessionId);
      this.host.undoingSessions.delete(sessionId);
      if (completed) this.host.queueCoordinator?.onUndoSettled?.(sessionId);
      const latest = this.host.sessions.get(sessionId);
      if (latest) this.host.queueCoordinator?.onSessionStatus?.(sessionId, latest.meta.status);
      this.host.onUndoBlockerCleared?.(sessionId);
    }
  }

  private controlState(sessionId: string, s: LiveSession): HostControlState {
    return buildHostControlState({
      status: s.meta.status,
      closing: this.host.closingSessions.has(sessionId),
      undoing: this.host.undoingSessions.has(sessionId),
      compacting: this.host.compactingSessions?.has(sessionId),
      dispatching: this.host.isDispatching(sessionId),
      worktreeBusy: this.host.worktreeOpsBusy?.has(sessionId),
      archived: s.meta.archived,
      locked: s.meta.locked,
      cancelling: this.host.isCancelling?.(sessionId),
      raceWriteLocked: resolveRaceWriteLockedForCall(this.host.liveRaceWriteLockKey?.(sessionId)),
      handoffTakingOver: resolveHandoffTakingOverForCall(this.host.hostHandoffLease?.get(sessionId)),
    });
  }

  async compact(sessionId: string): Promise<void> {
    const s = this.host.require(sessionId);
    if (capabilityOf(s.meta.engine, 'compact')?.state === 'unsupported') {
      throw new Error(L(`引擎 ${s.meta.engine} 不支持上下文压缩`, `Engine ${s.meta.engine} does not support context compaction`));
    }
    const compactDecision = evaluateHostControlCommand(this.controlState(sessionId, s), 'compact');
    if (!compactDecision.allowed) {
      throw new Error(
        compactDecision.reason === 'compacting'
          ? L('压缩已在进行中，请等它完成', 'A compaction is already in progress — wait for it to finish')
          : L('会话忙碌或状态不允许压缩', 'Session is busy — cannot compact right now'),
      );
    }
    this.host.compactingSessions?.add(sessionId);
    try {
      await (this.host.ensureRuntime ? this.host.ensureRuntime(s) : this.host.startRuntime(s));
      const compactable = asCompactable(s.adapter);
      if (!compactable) {
        throw new Error(L(`引擎 ${s.meta.engine} 不支持上下文压缩`, `Engine ${s.meta.engine} does not support context compaction`));
      }
      log.info('session', 'context compaction requested', { sessionId, engine: s.meta.engine });
      await compactable.compact();
    } finally {
      this.host.compactingSessions?.delete(sessionId);
    }
  }

  enqueueCron(
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    taskName: string,
    opts?: { modelId?: string; effort?: string; manual?: boolean },
  ): string {
    if (this.host.queueCoordinator) {
      return this.host.queueCoordinator.enqueueCron(sessionId, text, attachments, taskName, opts);
    }
    this.host.forward(sessionId, { type: 'cron.enqueue', text, attachments, taskName });
    return '';
  }

  enqueueRemote(
    sessionId: string,
    text: string,
    attachments?: string[],
    clientId?: string,
    goal?: boolean,
    extras: {
      selections?: ChatSelection[];
      displayText?: string;
      xagentDispatch?: XAgentDispatchSpec;
      sessionLinks?: SessionLinkDraftItem[];
      dispatchContext?: string;
      bypassRaceHostLockKey?: string;
      raceHandoffEligible?: boolean;
    } = {},
  ): Promise<boolean> {
    if (!this.host.queueCoordinator) return Promise.reject(new Error('queue coordinator unavailable'));
    return this.host.queueCoordinator.enqueueRemote(sessionId, text, attachments, clientId, goal, extras);
  }

  steerRemoteQueued(sessionId: string, id: string, text: string): Promise<boolean> {
    if (!this.host.queueCoordinator) return Promise.reject(new Error('queue coordinator unavailable'));
    return this.host.queueCoordinator.steerRemoteQueued(sessionId, id, text);
  }

  removeRemoteQueued(sessionId: string, id: string): Promise<boolean> {
    if (!this.host.queueCoordinator) return Promise.reject(new Error('queue coordinator unavailable'));
    return this.host.queueCoordinator.removeRemoteQueued(sessionId, id);
  }

  moveRemoteQueued(sessionId: string, id: string, to: number): Promise<boolean> {
    if (!this.host.queueCoordinator) return Promise.reject(new Error('queue coordinator unavailable'));
    return this.host.queueCoordinator.moveRemoteQueued(sessionId, id, to);
  }

  rename(sessionId: string, title: string): void {
    const s = this.host.require(sessionId);
    const titleUpdatedAt = Math.max(Date.now(), (s.meta.titleUpdatedAt ?? 0) + 1);
    s.meta.title = title;
    s.meta.titleUpdatedAt = titleUpdatedAt;
    this.host.forward(sessionId, { type: 'session.meta', patch: { title, titleUpdatedAt } });
    this.host.notifyMetasChanged();
    this.host.persistMetas();
  }

  markRead(sessionId: string, opts?: MarkReadOptions): void {
    const s = this.host.sessions.get(sessionId);
    if (!s) return;
    const patch = applyMarkReadMetaPatch(s.meta, opts);
    if (!patch) return;
    this.host.persistMetas();
    this.host.forward(sessionId, { type: 'session.meta', patch });
  }

  /** 批量标记已读：去重后就地应用补丁，有变更时仅落盘一次，再逐条下发 session.meta。 */
  markReadBatch(sessionIds: readonly string[], opts?: MarkReadOptions): string[] {
    const patched: Array<{ id: string; patch: MarkReadPatch }> = [];
    const seen = new Set<string>();
    for (const id of sessionIds) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const s = this.host.sessions.get(id);
      if (!s) continue;
      const patch = applyMarkReadMetaPatch(s.meta, opts);
      if (!patch) continue;
      patched.push({ id, patch });
    }
    if (patched.length === 0) return [];
    this.host.persistMetas();
    for (const { id, patch } of patched) {
      this.host.forward(id, { type: 'session.meta', patch });
    }
    return patched.map((item) => item.id);
  }

  setArchived(sessionId: string, archived: boolean): void {
    const s = this.host.require(sessionId);
    if (archived) {
      const archiveDecision = evaluateHostControlCommand(this.controlState(sessionId, s), 'archive');
      if (!archiveDecision.allowed && archiveDecision.reason === 'locked') {
        throw new Error(L('对话已锁定，请先解锁后再归档', 'This chat is locked — unlock it before archiving'));
      }
      if (!this.host.policyOf(s.meta).archivable) {
        throw new Error(
          s.meta.derivedKind === 'raceRole'
            ? L(
                '赛马角色会话不可归档（随赛马收官自动结束）',
                'Race role sessions cannot be archived (they end with the race)',
              )
            : L('子代理或临时派生会话不可归档（随任务结束自动销毁）', 'Derived sessions cannot be archived'),
        );
      }
      if (!archiveDecision.allowed) {
        if (archiveDecision.reason === 'worktree-busy') {
          throw new Error(L('工作区操作进行中，结束后才能归档', 'Finish workspace operations before archiving'));
        }
        throw new Error(
          L(
            '会话执行中或等待应答，结束后才能归档',
            'Finish the running turn (or answer the pending prompt) before archiving',
          ),
        );
      }
      if (this.host.raceActiveForHost(sessionId)) {
        throw new Error(
          L('名下赛马进行中，结束后才能归档', 'A race under this session is running — finish it before archiving'),
        );
      }
      if (this.host.hasActiveDerived?.(sessionId)) {
        throw new Error(
          L('名下子代理运行中，结束后才能归档', 'Subagent tasks under this session are running — finish them before archiving'),
        );
      }
      if (this.hasActiveSidechat(sessionId)) {
        throw new Error(
          L(
            '名下 Sidechat 分支进行中，结束后才能归档',
            'A sidechat branch under this session is running — finish it before archiving',
          ),
        );
      }
    }
    s.meta.archived = archived;
    s.meta.archivedAt = archived ? Date.now() : undefined;
    this.host.changes.invalidatePathIndex?.();
    if (archived) {
      s.meta.unread = false;
      this.host.cancelTurnRetry(sessionId, 'closed', false);
      this.host.clearDeferredCompletion?.(sessionId);
      this.host.queueCoordinator?.onSessionArchived?.(sessionId);
      this.host.onSessionArchived?.(sessionId);
    }
    this.host.persistMetas();
    this.host.forward(sessionId, {
      type: 'session.meta',
      patch: { archived, archivedAt: s.meta.archivedAt, unread: s.meta.unread },
    });
    const lifecycle = asSessionLifecycleFacet(s.adapter);
    if (!archived && lifecycle?.restoreSession) {
      void lifecycle.restoreSession().catch((err) => {
        log.warn('session', 'session restore after unarchive failed', {
          sessionId,
          detail: err instanceof Error ? err.message : String(err),
        });
      });
    }
    if (!archived) {
      this.host.queueCoordinator?.onSessionUnarchived(sessionId);
    }
  }

  private hasActiveSidechat(sessionId: string): boolean {
    for (const child of this.host.sessions.values()) {
      if (!child.meta.sidechat || child.meta.parentId !== sessionId) continue;
      if (
        isSessionArchiveBlocked({
          status: child.meta.status,
          dispatching: this.host.isDispatching(child.meta.id),
          undoing: this.host.undoingSessions.has(child.meta.id),
          compacting: this.host.compactingSessions?.has(child.meta.id) === true,
        })
      ) {
        return true;
      }
    }
    return false;
  }

  setPinned(sessionId: string, pinned: boolean): void {
    const s = this.host.require(sessionId);
    s.meta.pinned = pinned;
    this.host.persistMetas();
    this.host.forward(sessionId, { type: 'session.meta', patch: { pinned } });
  }

  setLocked(sessionId: string, locked: boolean): void {
    const s = this.host.require(sessionId);
    s.meta.locked = locked;
    this.host.persistMetas();
    this.host.forward(sessionId, { type: 'session.meta', patch: { locked } });
  }

  setCronRail(sessionId: string, rail: CronRailState): void {
    const s = this.host.require(sessionId);
    s.meta.cronRail = rail;
    this.host.persistMetas();
    this.host.forward(sessionId, { type: 'session.meta', patch: { cronRail: rail } });
  }

  resolveCronRail(sessionId: string, decision: CronRailDecision): void {
    const s = this.host.require(sessionId);
    const rail = s.meta.cronRail;
    if (!rail) return;
    const next: CronRailState = { ...rail, decision, at: Date.now() };
    s.meta.cronRail = next;
    this.host.persistMetas();
    this.host.forward(sessionId, { type: 'session.meta', patch: { cronRail: next } });
  }

  async close(sessionId: string): Promise<void> {
    const inFlight = this.host.closingInFlight.get(sessionId);
    if (inFlight) return inFlight;
    const s = this.host.sessions.get(sessionId);
    if (!s) return;
    evaluateHostControlCommand(this.controlState(sessionId, s), 'close');
    this.host.closingSessions.add(sessionId);
    const run = (async () => {
      try {
        await this.closeSession(sessionId, s);
      } finally {
        this.host.closingSessions.delete(sessionId);
        this.host.closingInFlight.delete(sessionId);
      }
    })();
    this.host.closingInFlight.set(sessionId, run);
    return run;
  }

  /** 销毁广播已越过全部同步清理；监听者立即投递下一条时不再撞 closing 闸门。 */
  private releaseClosingForDestroyedBroadcast(sessionId: string): void {
    this.host.closingSessions.delete(sessionId);
    this.host.closingInFlight.delete(sessionId);
  }

  private async closeSession(sessionId: string, s: LiveSession): Promise<void> {
    this.host.checkpointInFlightUsage(sessionId, s.adapter);
    s.closedByUser = true;
    s.runtimeGen = (s.runtimeGen ?? 0) + 1;
    this.host.markRetiredEpoch(s);
    this.host.closeOrderingSession?.(sessionId);
    this.host.bumpAdapterEpoch(s);
    const handovering = this.host.isHandovering?.(sessionId) ?? false;
    this.host.clearPendingSteerEcho(sessionId);
    this.host.cancelTurnRetry(sessionId, 'closed', false);
    if (!handovering) this.host.abortPendingDispatches(sessionId);
    this.host.clearSubagentTranscriptCache(sessionId);
    this.bumpChangeRecoveryEpoch(sessionId);
    this.changesListGate.invalidateSession(sessionId);
    this.host.recoveredChangeSessions.delete(sessionId);
    const hadAdapter = !!s.adapter;
    const adapter = s.adapter;
    this.host.flushBackgroundUsage(sessionId);
    s.adapter = undefined;
    await adapter?.dispose().catch(() => undefined);
    this.host.forgetSessionRuntimeStateOnClose(sessionId);
    this.host.releaseBuiltinMcpSession(sessionId);
    const mcpDir = join(this.host.userDataDir, 'claude-mcp');
    const mcpPattern = claudeMcpConfigFilePattern(sessionId);
    try {
      for (const name of await readdir(mcpDir)) {
        if (!mcpPattern.test(name)) continue;
        await rm(join(mcpDir, name), { force: true }).catch(() => undefined);
      }
    } catch { /* ignore missing dir */ }
    s.meta.status = 'closed';
    if (handovering) {
      this.host.resetEngineBgTasks(s);
    } else {
      s.bgTasks?.reset();
      s.bgTasks?.dispose();
      s.bgTasks = undefined;
    }
    if (s.bgAlive > 0 || s.bgPending > 0) {
      s.bgAlive = 0;
      s.bgPending = 0;
      this.host.forward(sessionId, { type: 'background.status', change: 'reset', alive: 0, pending: 0 });
    }
    await this.host.messageStore.evict(sessionId).catch(() => undefined);
    if (!handovering) {
      this.releaseClosingForDestroyedBroadcast(sessionId);
      this.host.emitLocal(sessionId, { type: 'session.status', status: 'closed', detail: 'destroyed' });
      this.host.queueCoordinator?.onSessionClosed(sessionId);
      this.host.onSessionClosed(sessionId);
      void this.host.refreshSwarmSnapshot?.(sessionId, { force: true });
    }
    this.host.pruneSubagentApplyPending(sessionId);
    log.info('session', 'session closed', {
      sessionId,
      engine: s.meta.engine,
      engineWasRunning: hadAdapter,
    });
    this.host.persistMetas();
  }

  async delete(sessionId: string, opts?: { worktreeForce?: boolean }): Promise<void> {
    if (!this.host.sessions.has(sessionId)) return;
    const deletedMeta = this.host.sessions.get(sessionId)!.meta;
    const wt = deletedMeta.worktree;
    assertNotWorktreeBusy(this.host.worktreeOpsBusy, sessionId, '会话正在执行工作区/提交操作，结束后才能删除', 'Finish the active workspace or Git operation before deleting this session');
    assertSharedWorktreeIdle(this.host.worktreeOpsBusy, sessionId, wt, this.host.sessions, this.host.sharesWorktree);
    return runWithWorktreeBusySet(this.host.worktreeOpsBusy, sessionId, async () => {
    // 只读 sidechat 共享父会话 worktree 且从不登记 ownership，删除分支绝不清理检出。
    const wtLastRef =
      !!wt &&
      !deletedMeta.sidechat &&
      ![...this.host.sessions.values()].some(
        (x) => x.meta.id !== sessionId && this.host.sharesWorktree(x.meta.worktree, wt),
      );
    if (wt && wtLastRef && !opts?.worktreeForce && !deletedMeta.sidechat && !this.host.policyOf(deletedMeta).hidden) {
      const pre = await this.host.worktree.precheckDelete(wt);
      if (pre.dirty) {
        throw this.host.createWorktreeError(
          'CONFIRM_REQUIRED',
          `${pre.entries.reduce((n, e) => n + e.dirtyFiles.length, 0)} dirty file(s)`,
        );
      }
    }
    const engine = deletedMeta.engine;
    const modelId = deletedMeta.modelId;
    this.bumpChangeRecoveryEpoch(sessionId);
    await this.host.changeRollup?.absorbDerivedBeforeDelete(sessionId);
    await this.close(sessionId);
    this.host.sessions.delete(sessionId);
    this.host.queueCoordinator?.onSessionDeleted(sessionId);
    this.host.onSessionDeletedState(sessionId, deletedMeta);
    const allRootsOf = (meta: SessionMeta): string[] => {
      const seen = new Set<string>();
      const roots: string[] = [];
      const add = (r: string | undefined): void => {
        if (!r) return;
        const k = pathKeyOf(r);
        if (seen.has(k)) return;
        seen.add(k);
        roots.push(r);
      };
      add(meta.cwd);
      for (const r of this.host.effectiveWorkspaceRoots(meta)) add(r);
      for (const entry of meta.worktree?.entries ?? []) add(entry.path);
      return roots;
    };
    const remainingRootKeys = new Set<string>();
    for (const x of this.host.sessions.values()) {
      for (const r of allRootsOf(x.meta)) remainingRootKeys.add(pathKeyOf(r));
    }
    for (const root of allRootsOf(deletedMeta)) {
      if (!remainingRootKeys.has(pathKeyOf(root))) {
        void this.host.changes.destroyRoot(root).catch(() => undefined);
      }
    }
    this.host.persistMetas();
    const rows = this.host.usageRows(sessionId, modelId, engine, deletedMeta.createdAt, deletedMeta.derivedKind);
    this.host.dropUsageRowCacheEntry(sessionId);
    this.host.dropSearchIndex(sessionId);
    await this.host.finalizeDeletedSessionUsage(sessionId, deletedMeta, rows);
    await this.host.messageStore.delete(sessionId);
    if (wt && wtLastRef) {
      await this.host.worktree
        .cleanup(wt)
        .then(() =>
          destroyCleanedWorktreeShadowRoots({
            wt,
            remainingSessions: this.host.sessions.values(),
            remainingRootKeys,
            allRootsOf,
            policyOf: (meta) => this.host.policyOf(meta),
            isDispatching: (id) => this.host.isDispatching(id),
            undoingSessions: this.host.undoingSessions,
            compactingSessions: this.host.compactingSessions,
            destroyRoot: (root) => this.host.changes.destroyRoot(root),
          }).catch(() => undefined),
        )
        .catch((err) => {
          log.warn(
            'worktree',
            'worktree cleanup failed',
            { sessionId, branch: wt.branch },
            err instanceof Error ? err : undefined,
          );
        });
    }
    log.info('session', 'session deleted', { sessionId, engine });
    });
  }

  private formatChangesDigest(entries: readonly SessionChangeEntry[], widened: number): string {
    if (!entries.length) return '';
    const body = entries
      .map(
        (c) =>
          `${c.status === 'accepted' ? '✓' : c.status === 'added' ? 'A' : c.status === 'deleted' ? 'D' : 'M'} ${c.path} (+${c.adds}/-${c.dels})${c.status === 'accepted' ? L(' [已接受]', ' [accepted]') : ''}`,
      )
      .join('\n');
    if (!widened) return body;
    return `${body}\n\n${L(
      `（注：以上清单中有 ${widened} 项是按「本会话各回合写窗口内的全部变化」补入的，归属存疑，可能属于并行会话的写入；请对照最终方案核实归属，勿据此直接判「越权写入」）`,
      `(Note: ${widened} entr${widened === 1 ? 'y' : 'ies'} in the list above ${widened === 1 ? 'was' : 'were'} added from all write windows of this session's turns; ${widened === 1 ? 'its attribution is' : 'their attributions are'} uncertain and may belong to parallel sessions. Verify ownership against the final plan rather than judging "unauthorized writes" from this digest alone.)`,
    )}`;
  }

  async changesDigest(sessionId: string): Promise<string> {
    return this.changesDigestMany([sessionId]);
  }

  /** 汇总多个会话（如赛马修复期换执行者后的历任 builder）的审计改动摘要：
   *  按上场先后去重合并同路径条目——优先保留早任会话（持有赛前基线 → 当前磁盘的累计 diff），
   *  除非早任已标 `accepted` 而后任又对其改动；任一会话直接命中即消去 widened 存疑标记。 */
  async changesDigestMany(sessionIds: readonly string[]): Promise<string> {
    const uniqueIds = [...new Set(sessionIds.filter(Boolean))];
    if (uniqueIds.length === 0) return '';
    if (uniqueIds.length === 1) {
      const sid = uniqueIds[0]!;
      await (this.host.scanSettle.get(sid) ?? Promise.resolve()).catch(() => {});
      const s = this.host.sessions.get(sid);
      if (!s) return '';
      const { entries, widened } = await this.host.changes.auditList(sid, s.meta.cwd);
      return this.formatChangesDigest(entries, widened);
    }
    const merged = new Map<string, { entry: SessionChangeEntry; widened: boolean }>();
    for (const sid of uniqueIds) {
      await (this.host.scanSettle.get(sid) ?? Promise.resolve()).catch(() => {});
      const s = this.host.sessions.get(sid);
      if (!s) continue;
      const { entries, widened } = await this.host.changes.auditList(sid, s.meta.cwd);
      const directCount = Math.max(0, entries.length - widened);
      entries.forEach((entry, idx) => {
        const isWidened = idx >= directCount;
        const key = pathKeyOf(entry.path);
        const prev = merged.get(key);
        if (!prev) {
          merged.set(key, { entry, widened: isWidened });
          return;
        }
        const nextWidened = prev.widened && isWidened;
        const nextEntry =
          prev.entry.status === 'accepted' && entry.status !== 'accepted' ? entry : prev.entry;
        merged.set(key, { entry: nextEntry, widened: nextWidened });
      });
    }
    const entries: SessionChangeEntry[] = [];
    let widenedTotal = 0;
    for (const item of merged.values()) {
      entries.push(item.entry);
      if (item.widened) widenedTotal += 1;
    }
    return this.formatChangesDigest(entries, widenedTotal);
  }
}

/** 匹配某会话产生的全部私有 Claude MCP 配置文件（历史名、`.e<epoch>-<leaseSeq>`、`.e<epoch>-stdio-<seq>`），严防 `s1` 误删 `s10`。 */
export function claudeMcpConfigFilePattern(sessionId: string): RegExp {
  const escapedSid = sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^claude-mcp-${escapedSid}(?:\\.e\\d+(?:-(?:stdio-)?\\d+)?)?\\.json$`);
}
