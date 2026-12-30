import { randomUUID } from 'node:crypto';

import { antigravityAccountPoolSupported } from '@shared/antigravity';
import { ENGINE_MANIFESTS } from '@shared/engines';
import * as acpGuard from './sessionCustomAcpGuards';
import { engineSupportsSessionProviderSwitch } from '@shared/codexProvider';
import { codexProviderScopeMatches, type CodexProviderSessionScope } from '../modelContextWindow';
import type {
  AppSettings,
  EngineEvent,
  EngineId,
  EngineSwitchFit,
  EngineSwitchHandover,
  EngineSwitchOptions,
  EngineSwitchPlan,
  PermissionMode,
  SessionMeta,
  SessionWorktree,
  UnifiedMessage,
} from '@shared/types';
import { ENGINE_LABELS, planModeSupported } from '@shared/types';
import { hiddenModelSlugs } from '@shared/modelCatalog';
import {
  formatEngineSwitchDetail,
  formatEngineSwitchTitle,
  fullHandoverBlocked,
  useNativeHandover,
  type EngineSwitchDividerMode,
} from '@shared/engineSwitch';
import { normalizePermissionMode } from '@shared/permissionModes';
import type { RaceContextSnapshot, RaceSessionHandover } from '@shared/raceContext';
import { markPendingRaceHandoffsConsumedForFork, projectHistoryForHandover } from '@shared/raceHandoverProjection';
import { L, mainLang } from '../../i18n';
import { log } from '../../log/logger';
import type { TrustService } from '../../trust/trustService';
import { isSameWorkspacePath } from '../../workspace/workspacePaths';
import { resolveAntigravitySlotModelFallback } from '../engineCatalogFacade';
import type { SessionAccountRecovery } from '../engineAccountRecovery';
import {
  asDocumentCapable,
  asForkSourceable,
  asForkable,
  asNativeInjectable,
  type FacetedEngineAdapter,
} from '../EngineAdapter';
import { codecFor, type NativeCodec, type NativeCodecStats } from '../codec';
import { countSynthesizedHandoverDiffs } from '../codec/handoverDiff';
import {
  estimateNativeTranscriptTokens,
  fitHandoverHistoryForWindow,
  planSwitchMeasurement,
  resolveCompactedHistory,
  serializeHandoverForEngine,
} from '../compactionHistory';
import {
  buildBranchFallbackNote,
  buildForkTextSeed,
  buildForkWarningsNote,
  commitForkOrRollback,
  resolveForkFileLevel,
} from './sessionForkHelpers';
import { prepareHandoverDocuments } from '../handoverDocuments';
import { isUnfinishedSubagentCard } from '../subagentHandoverProgress';
import { recoverInterruptedMessages } from '../historyRecovery';
import {
  SEED_RESERVE_RATIO,
  estimateSeedTokens,
  forkIdentityForMeta,
  handoverSeedBudget,
  handoverSinglePromptCharLimit,
  previewForkIdentityForSource,
  replaySeedBudget,
  serializeHistoryWithStats,
  type SeedForkIdentity,
  type SeedStats,
  textSeedFits,
} from '../historySeed';
import { buildInitialContextSeed } from '../systemPromptSeed';
import type { MessageStore } from '../messageStore';
import { CWD_BOUND_SESSION_ENGINES } from '../sessionCwdBinding';
import {
  formatNativeStatsSummary,
  isModelIdHidden,
  patchStoredSystemNote,
  runNativeHandover,
  runPendingNativeHandover,
  runPrepareCwdRehome,
  upsertUnexpectedSeedDowngradeNote,
  type CwdRehomeHost,
} from '../sessionRehome';
import type { RuntimeSnap } from './sessionEventRouter';
import { freezeTurnModelSnapshots } from './sessionPersistenceHelpers';
import { prepareRaceHandover } from './raceHandover';
import {
  injectSyntheticOriginForSeed,
  runSeedHistoryFor,
  type SeedHistoryForOptions,
  type SeedHistoryForResult,
  type SeedOriginInjection,
} from './sessionSeedShrink';
import { assertSessionWriteControlAllowed } from './sessionAccessGuard';
import { promoteSidechatEntry, type SidechatPromoteInflightEntry } from './sidechatPromote';
import type { EngineHandoverReceipt, LiveSession } from './sessionTypes';

export type { SeedHistoryForOptions, SeedHistoryForResult, SeedOriginInjection };

export interface SwitchHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => AppSettings };
  readonly trust?: Pick<TrustService, 'isTrusted' | 'confirm'> & Partial<Pick<TrustService, 'revoke'>>;
  readonly userDataDir?: string;
  readonly messageStore: MessageStore;
  resolveModelContextWindow: (engine: EngineId, modelId: string, codexProviderId?: string) => Promise<number | undefined>;
  resolveMaxEngineContextWindow?: (engine: EngineId, hiddenSlugs?: ReadonlySet<string>, codexProviderId?: string) => Promise<number | undefined>;
  resolveCodexProviderForSession?: (sessionProviderId?: string) => Promise<CodexProviderSessionScope | undefined>;
  readonly handoverReceipts: Map<string, EngineHandoverReceipt>;
  readonly forkEngineInflight: Map<string, Promise<SessionMeta>>;
  readonly compactingSessions: Set<string>;
  readonly runtimeSnaps: Map<string, RuntimeSnap>;
  readonly lastUsageSnapshot: Map<string, { used: number; size: number }>;
  readonly usageSeedCache: Map<string, { stamp: string; used: number | undefined }>;
  readonly seedInflight: Map<string, Promise<unknown>>;
  readonly worktree: {
    forkFrom: (
      wt: SessionWorktree,
      engine: EngineId,
    ) => Promise<{
      worktree: SessionWorktree;
      warnings: string[];
      pathMap: Array<{ from: string; to: string }>;
    }>;
    markOwnership: (wt: SessionWorktree, owner: { sessionId: string; engine: EngineId }) => Promise<void>;
    cleanup: (wt: SessionWorktree) => Promise<void>;
  };
  supportsRuntimeFork?: (engine: EngineId) => boolean;
  supportsAgentPreset: (engine: EngineId) => boolean;
  checkTargetModelIssue: (engine: EngineId, modelId: string) => Promise<EngineSwitchPlan['targetModelIssue']>;
  require: (sessionId: string) => LiveSession;
  hasPendingWork: (sessionId: string, ignoreIdleAdapter?: boolean, ignoreStarting?: boolean) => boolean;
  isUndoing?: (sessionId: string) => boolean;
  isClosing?: (sessionId: string) => boolean;
  isHandovering?: (sessionId: string) => boolean;
  isProviderHandovering?: (sessionId: string) => boolean;
  isWorktreeOpBlocking?: (sessionId: string) => boolean;
  isSessionBusy?: (sessionId: string) => boolean;
  getHydratedMessagesAsync?: (sessionId: string) => Promise<UnifiedMessage[]>;
  dropUsageRowCacheEntry?: (sessionId: string) => void;
  persistMetasOrThrow?: () => Promise<void>;
  persistMetasNow?: () => Promise<void>;
  ensureRuntime: (s: LiveSession) => Promise<void>;
  usageSnapshotFor: (sessionId: string) => { used: number; size: number } | undefined;
  persistMetas: () => void;
  getMessages: (sessionId: string) => UnifiedMessage[];
  saveMessages: (sessionId: string, messages: UnifiedMessage[], opts?: { copyTranscriptsFrom?: string }) => Promise<void>;
  deliverSessionSystemNote: (sessionId: string, note: UnifiedMessage) => void;
  appendSystemNote: (sessionId: string, note: UnifiedMessage) => Promise<void>;
  applySidechatDefaults: (meta: SessionMeta) => Promise<SessionMeta>;
  close: (sessionId: string) => Promise<void>;
  forward: (sessionId: string, event: EngineEvent) => void;
  forwardPatchedMessage: (sessionId: string, message: UnifiedMessage, afterId: string | null) => void;
  documentPlan: (s: LiveSession) => { nativeExtensions: Set<string>; forcedExtractExtensions: Set<string> };
  resetSwarmOnSwitch?: (sessionId: string) => void;
  readonly agyRecovery?: Partial<
    Pick<
      SessionAccountRecovery,
      | 'hasSlot'
      | 'isLoggedOut'
      | 'isAuthBlocked'
      | 'isSlotUsable'
      | 'hasRestrictedSlot'
      | 'pickBalancedSlot'
      | 'pickUsableSlot'
      | 'isSlotModelUnavailable'
      | 'catalogSupportForSlot'
      | 'hasConfirmedModelSlot'
      | 'clampEffortForSlot'
      | 'slotEmail'
      | 'currentSeedOrigin'
    >
  >;
}

/** 分叉、切引擎预检与原生/文本历史交接、种子生成/升级与 cwd rehome 协调器。 */
function isHandoverHistoryMessage(message: UnifiedMessage): boolean {
  return message.kind !== 'plan' || (Array.isArray(message.entries) && message.entries.length > 0);
}

function hasHandoverHistory(messages: UnifiedMessage[]): boolean {
  return messages.some(isHandoverHistoryMessage);
}

function stripLeadingEmptyPlanMessages(messages: UnifiedMessage[]): UnifiedMessage[] {
  let firstHistoryIndex = 0;
  while (firstHistoryIndex < messages.length && !isHandoverHistoryMessage(messages[firstHistoryIndex]!)) firstHistoryIndex += 1;
  return firstHistoryIndex === 0 ? messages : messages.slice(firstHistoryIndex);
}

export const PLAN_SWITCH_WINDOW_TIMEOUT_MS = 3_000;

function withResolveTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  fallback: T,
): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      log.warn('session', 'planEngineSwitch lookup timed out', { label, timeoutMs });
      resolve(fallback);
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        log.warn('session', 'planEngineSwitch lookup failed', { label }, err);
        resolve(fallback);
      },
    );
  });
}

export class SessionSwitchCoordinator {
  private readonly promoteInflight = new Map<string, SidechatPromoteInflightEntry>();
  private readonly promoteInflightOpIds = new Map<string, string>();
  private readonly promoteOpResults = new Map<string, { sidechatId: string; sessionId: string }>();

  constructor(private readonly host: SwitchHost) {}

  resolveInheritedAntigravitySlot(
    srcMeta: Pick<SessionMeta, 'engine' | 'antigravityAccountSlot' | 'modelId'>,
    targetEngine: EngineId,
    targetModel?: string,
  ): { slot: SessionMeta['antigravityAccountSlot']; changed: boolean } {
    if (!antigravityAccountPoolSupported(targetEngine)) return { slot: srcMeta.antigravityAccountSlot, changed: false };
    const slot = srcMeta.antigravityAccountSlot;
    if (slot === undefined) return { slot: undefined, changed: false };
    const recovery = this.host.agyRecovery;
    if (!recovery) return { slot, changed: false };
    const removed = recovery.hasSlot ? !recovery.hasSlot(slot) : false;
    const loggedOut = recovery.isLoggedOut ? recovery.isLoggedOut(slot) : false;
    const authBlocked = recovery.isAuthBlocked ? recovery.isAuthBlocked(slot) : false;
    const effectiveModel = targetModel ?? srcMeta.modelId;
    const sourceInvalid = removed || loggedOut || authBlocked;
    const modelUnsupported =
      !sourceInvalid &&
      Boolean(effectiveModel) &&
      recovery.isSlotModelUnavailable?.(slot, effectiveModel!) === true;
    const unknownYieldsToConfirmed =
      !sourceInvalid &&
      !modelUnsupported &&
      Boolean(effectiveModel) &&
      recovery.catalogSupportForSlot?.(slot, effectiveModel!) === 'unknown' &&
      recovery.hasConfirmedModelSlot?.(effectiveModel!, slot) === true;
    if (!sourceInvalid && !modelUnsupported && !unknownYieldsToConfirmed) {
      return { slot, changed: false };
    }
    if (modelUnsupported || unknownYieldsToConfirmed) {
      if (recovery.hasRestrictedSlot?.() === true) return { slot, changed: false };
      const isAcceptable = (candidate: number): boolean =>
        candidate !== slot &&
        recovery.isSlotModelUnavailable?.(candidate, effectiveModel!) !== true &&
        (!unknownYieldsToConfirmed || recovery.catalogSupportForSlot?.(candidate, effectiveModel!) === 'yes');
      const balanced = recovery.pickBalancedSlot?.({
        modelId: effectiveModel,
        excludeSlot: slot,
        recordLease: false,
        ...(unknownYieldsToConfirmed ? { requireCatalogConfirmed: true } : {}),
      });
      if (balanced !== undefined && isAcceptable(balanced)) {
        return { slot: balanced, changed: true };
      }
      // 仅因源槽冷态（unknown）让位时，若全部实证槽在冷却/耗尽/登录中，保留源槽不降级
      if (unknownYieldsToConfirmed) return { slot, changed: false };
      const fallback = recovery.pickUsableSlot?.({
        excludeSlot: slot,
        modelId: effectiveModel,
      });
      if (fallback !== undefined && isAcceptable(fallback)) {
        return { slot: fallback, changed: fallback !== slot };
      }
      return { slot, changed: false };
    }
    // 403/ToS 全池熔断下禁止已删/登出/登录失效槽跨号绕过熔断：authBlocked 保留原绑槽，已删/登出仅清绑
    if (recovery.hasRestrictedSlot?.() === true) {
      return authBlocked && !removed && !loggedOut ? { slot, changed: false } : { slot: undefined, changed: true };
    }
    const fallback = recovery.pickUsableSlot?.({ excludeSlot: slot, modelId: effectiveModel });
    const compatibleFallback =
      fallback !== undefined &&
      (!effectiveModel || recovery.isSlotModelUnavailable?.(fallback, effectiveModel) !== true)
        ? fallback
        : undefined;
    return compatibleFallback !== undefined
      ? { slot: compatibleFallback, changed: compatibleFallback !== slot }
      : authBlocked && !removed && !loggedOut
        ? { slot, changed: false }
        : { slot: undefined, changed: true };
  }

  private hydrateUnfinishedSubagents(sessionId: string, messages: UnifiedMessage[]): UnifiedMessage[] {
    return typeof this.host.messageStore?.hydrateMessagesSync === 'function'
      ? this.host.messageStore.hydrateMessagesSync(sessionId, messages, (m) => isUnfinishedSubagentCard(m))
      : messages;
  }

  handoverHistorySnapshot(
    sessionId: string,
    fallbackModel: string,
  ): { raw: UnifiedMessage[]; recovered: UnifiedMessage[] } {
    const raw = stripLeadingEmptyPlanMessages(freezeTurnModelSnapshots(this.host.getMessages(sessionId), fallbackModel));
    return { raw, recovered: recoverInterruptedMessages(raw, { mode: 'handover' }) };
  }

  handoverSourceBusy(sessionId: string): boolean {
    return this.host.hasPendingWork(sessionId, true, true) || this.host.compactingSessions.has(sessionId);
  }

  async appendBusyHandoverNote(branchSessionId: string, worktreeForked: boolean): Promise<void> {
    const text = worktreeForked
      ? L(
          '源会话在切换时有任务执行：分支保留切换时的消息记录和代码，未完成的步骤显示为已取消；后续进展请查看源会话。',
          'The source session had work running during the switch. This branch keeps the messages and code from that moment; unfinished steps are shown as canceled. Follow the source session for further progress.',
        )
      : L(
          '源会话在切换时有任务执行：分支保留切换时的消息记录，未完成的步骤显示为已取消；后续进展请查看源会话。',
          'The source session had work running during the switch. This branch keeps the messages from that moment; unfinished steps are shown as canceled. Follow the source session for further progress.',
        );
    await this.host.appendSystemNote(branchSessionId, {
      kind: 'system',
      id: randomUUID(),
      turnId: -1,
      text,
      createdAt: Date.now(),
    });
  }

  async prepareRaceContextHandover(
    snapshot: RaceContextSnapshot,
    engine: EngineId,
    modelId: string,
    cwd: string,
    agentPreset?: string,
    modelProvider?: string,
  ): Promise<RaceSessionHandover> {
    const prepared = await prepareHandoverDocuments(snapshot.messages, new Set());
    const preparedSnapshot = prepared.messages === snapshot.messages
      ? snapshot
      : { ...snapshot, messages: prepared.messages };
    const initialContextSeed = buildInitialContextSeed(this.host.settings.get().engineDefaults, engine);
    const plan = await prepareRaceHandover(
      preparedSnapshot,
      engine,
      modelId,
      cwd,
      agentPreset,
      {
        resolveWindow: (target, model) => this.forkWindowFor(
          target,
          model,
          undefined,
          engineSupportsSessionProviderSwitch(target) ? modelProvider : undefined,
        ),
        encodeNative: (codec, dir, model, history, preset, mp) =>
          this.nativeHandover(codec, dir, model, history, preset, mp),
      },
      initialContextSeed,
      modelProvider,
    );
    return plan.messages === snapshot.messages ? plan : { ...plan, messages: snapshot.messages };
  }

  async fork(sessionId: string, opts?: { sidechat?: boolean }): Promise<SessionMeta> {
    const src = this.host.require(sessionId);
    acpGuard.assertCustomAcpForkAllowed(src.meta, opts);
    if (!opts?.sidechat) assertSessionWriteControlAllowed(src.meta, 'forkSession');
    const sourceBusyAtEntry = this.handoverSourceBusy(sessionId);
    let runtimeEnsureFailed = false;
    const needsRuntimeForFork =
      !sourceBusyAtEntry &&
      Boolean(src.adapter || src.meta.engineSessionId) &&
      (this.host.supportsRuntimeFork?.(src.meta.engine) ?? true);
    if (needsRuntimeForFork) {
      try {
        await this.host.ensureRuntime(src);
      } catch (err) {
        runtimeEnsureFailed = true;
        log.warn(
          'session',
          'ensureRuntime failed during fork; degrading to seed handover',
          { sessionId, engine: src.meta.engine },
          err instanceof Error ? err : undefined,
        );
      }
    }
    const id = randomUUID();
    const inheritedSlot = this.resolveInheritedAntigravitySlot(src.meta, src.meta.engine, src.meta.modelId);
    let branchFallback: ReturnType<typeof resolveAntigravitySlotModelFallback>;
    if (antigravityAccountPoolSupported(src.meta.engine) && inheritedSlot.slot !== undefined && src.meta.modelId) {
      const recovery = this.host.agyRecovery;
      const cliPath = this.host.settings.get().antigravityCliPath;
      branchFallback = resolveAntigravitySlotModelFallback({
        cliPath,
        targetSlot: inheritedSlot.slot,
        modelId: src.meta.modelId,
        effort: src.meta.effort,
        preferredModelId: this.host.settings.get().engineDefaults?.[src.meta.engine]?.modelId,
        isSlotModelUnavailable: recovery?.isSlotModelUnavailable
          ? (target, model) => recovery.isSlotModelUnavailable!(target, model)
          : undefined,
      });
    }
    const branchModel = branchFallback?.toModelId ?? src.meta.modelId;
    const rawBranchEffort = branchFallback?.toEffort ?? src.meta.effort;
    const branchEffort =
      antigravityAccountPoolSupported(src.meta.engine) && inheritedSlot.slot !== undefined && rawBranchEffort
        ? (this.host.agyRecovery?.clampEffortForSlot?.(inheritedSlot.slot, branchModel, rawBranchEffort) ?? rawBranchEffort)
        : rawBranchEffort;
    const { raw: rawHistory, recovered: history } = this.handoverHistorySnapshot(sessionId, branchModel);
    const historyRecovered = history !== rawHistory;

    let forkedWorktree: SessionWorktree | undefined;
    let forkTranslate: ((p: string) => string) | undefined;
    let forkedWarnings: string[] = [];
    let cwd = src.meta.cwd;
    let workspaceRoots = src.meta.workspaceRoots;
    // sidechat 临时只读分支共享父会话 cwd / worktree（绝不为其另建 git 检出）。
    if (src.meta.worktree && !opts?.sidechat) {
      const fk = await this.host.worktree.forkFrom(src.meta.worktree, src.meta.engine);
      forkedWorktree = fk.worktree;
      forkedWarnings = fk.warnings;
      await this.host.worktree.markOwnership(forkedWorktree, { sessionId: id, engine: src.meta.engine }).catch((err) => {
        log.warn('worktree', 'ownership mark failed on fork', { sessionId: id }, err instanceof Error ? err : undefined);
      });
      const translate = (p: string): string => fk.pathMap.find((m) => isSameWorkspacePath(m.from, p))?.to ?? p;
      forkTranslate = translate;
      cwd = translate(cwd);
      workspaceRoots = workspaceRoots?.map(translate);
    }

    const sourceBusy = sourceBusyAtEntry || this.handoverSourceBusy(sessionId);
    const seedOnly = sourceBusy || historyRecovered || inheritedSlot.changed || runtimeEnsureFailed || !!src.meta.contextSeed;
    const fileFork = resolveForkFileLevel(src.meta, cwd, this.host.usageSnapshotFor(sessionId), {
      seedOnly,
      sourceCompacting: this.host.compactingSessions.has(sessionId),
      slotChanged: inheritedSlot.changed,
      runtimeEnsureFailed,
    });
    const hasFileFork = !!(fileFork?.engineSessionId || fileFork?.forkPendingFromId);
    const createdOmpForkFile = fileFork?.ompForkFile && fileFork.engineSessionId ? fileFork.engineSessionId : undefined;
    const cwdChanged = !isSameWorkspacePath(cwd, src.meta.cwd);
    const preferLazyFork =
      (cwdChanged && CWD_BOUND_SESSION_ENGINES.has(src.meta.engine)) ||
      (Boolean(forkedWorktree) && !ENGINE_MANIFESTS[src.meta.engine]?.worktreeForkNativeCwdSafe);
    const forkable = asForkable(src.adapter);
    const native =
      !seedOnly && !fileFork?.parentOverflowing && !hasFileFork && !preferLazyFork && forkable
        ? await forkable.fork()
        : null;
    const forkSourceable = asForkSourceable(src.adapter);
    const lazyFork =
      !seedOnly && !fileFork?.parentOverflowing && !hasFileFork && !native && forkSourceable
        ? await forkSourceable.forkSource()
        : null;
    const useSeed = !(native || hasFileFork || lazyFork);
    const seedBundle = useSeed
      ? await buildForkTextSeed({
          srcMeta: src.meta,
          currentSessionId: id,
          history,
          lookupMeta: (sid) => this.host.sessions.get(sid)?.meta,
          resolveWindow: () => this.forkWindowFor(src.meta.engine, branchModel, src.meta.contextWindow, src.meta.codexProviderId),
          hydrateSubagents: (msgs) => this.hydrateUnfinishedSubagents(sessionId, msgs),
        })
      : undefined;
    const forkWindow = seedBundle?.forkWindow;
    const forkSeed = seedBundle?.forkSeed;
    const forkAnchor = [...history].reverse().find((m) => m.kind === 'user') as
      | { id: string; text: string }
      | undefined;

    const contextWindow = branchFallback
      ? ((await this.host.resolveModelContextWindow(src.meta.engine, branchModel, src.meta.codexProviderId)) ?? forkWindow ?? src.meta.contextWindow)
      : (src.meta.contextWindow ?? forkWindow);
    const meta: SessionMeta = {
      id,
      engine: src.meta.engine,
      antigravityAccountSlot: inheritedSlot.slot,
      ...(engineSupportsSessionProviderSwitch(src.meta.engine) && src.meta.codexProviderId?.trim()
        ? { codexProviderId: src.meta.codexProviderId.trim() }
        : {}),
      ...acpGuard.copyCustomAcpMetaFields(src.meta),
      ...acpGuard.copyNativeForkUsageBaseline(src.meta, native),
      cwd,
      chatMode: src.meta.chatMode,
      workspaceId: src.meta.workspaceId,
      workspaceRoots,
      worktree: forkedWorktree ?? src.meta.worktree,
      modelId: branchModel,
      effort: branchEffort,
      agentPreset: src.meta.agentPreset,
      subagentOverrides: src.meta.subagentOverrides,
      permissionMode: opts?.sidechat ? 'default' : normalizePermissionMode(src.meta.engine, src.meta.permissionMode),
      planMode: !opts?.sidechat && planModeSupported(src.meta.engine, src.meta.agentPreset) ? src.meta.planMode : false,
      engineSessionId: fileFork?.engineSessionId ?? native?.engineSessionId,
      forkPendingFromId: fileFork?.forkPendingFromId ?? lazyFork?.threadId,
      forkPendingLastTurnId: lazyFork?.lastTurnId,
      title: `⑂ ${this.inheritedBranchTitle(src.meta)}`,
      parentId: src.meta.id,
      sidechat: opts?.sidechat || undefined,
      chained: undefined,
      contextSeed: forkSeed?.text || undefined,
      ...(forkSeed?.text ? { contextSeedIsHandover: true, branchSeedTokens: estimateSeedTokens(forkSeed.text) } : {}),
      forkSeedCount: history.length,
      forkAnchorId: forkAnchor?.id,
      forkAnchorText: forkAnchor?.text.replace(/\s+/g, ' ').trim().slice(0, 60) || undefined,
      contextWindow,
      status: 'closed',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
      locked: false,
    };
    const addedTrustGrants =
      forkedWorktree && forkTranslate && this.host.trust
        ? await acpGuard.inheritCustomAcpWorktreeTrust({
            engine: src.meta.engine,
            profileId: src.meta.customAcpEngineId,
            worktree: forkedWorktree,
            parentWorktree: src.meta.worktree,
            sourcePaths: [src.meta.cwd, ...(src.meta.workspaceRoots ?? [])],
            mapSourceToTarget: forkTranslate,
            isTrusted: (eng, root, pid) => this.host.trust!.isTrusted(eng, root, pid),
            confirm: (eng, root, pid) => this.host.trust!.confirm(eng, root, pid),
          })
        : [];
    this.host.sessions.set(id, {
      meta,
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: Date.now(),
      bgAlive: 0,
      bgPending: 0,
    });
    let result: Awaited<ReturnType<typeof commitForkOrRollback>>;
    try {
      result = await commitForkOrRollback({
        id,
        parentId: sessionId,
        meta,
        history,
        sidechat: !!opts?.sidechat,
        createdOmpForkFile,
        forkedWorktree,
        applySidechatDefaults: (m) => this.host.applySidechatDefaults(m),
        persistMetas: () => this.host.persistMetas(),
        persistMetasOrThrow: this.host.persistMetasOrThrow ? () => this.host.persistMetasOrThrow!() : undefined,
        persistMetasNow: this.host.persistMetasNow ? () => this.host.persistMetasNow!() : undefined,
        saveMessages: (sid, msgs, saveOpts) => this.host.saveMessages(sid, msgs, saveOpts),
        deleteSession: (sid) => this.host.sessions.delete(sid),
        cleanupWorktree: (wt) => this.host.worktree.cleanup(wt),
      });
    } catch (err) {
      await acpGuard.revokeCustomAcpWorktreeTrust(
        addedTrustGrants,
        this.host.trust?.revoke ? (eng, root, pid) => this.host.trust!.revoke!(eng, root, pid) : undefined,
      );
      throw err;
    }
    // sidechat 依附源会话且隐藏 forkSeedCount 之前历史，只以「快照点」继续问答；
    // 忙源切换公告仅用于普通 fork 对话与切引擎。
    if (sourceBusy && !opts?.sidechat) await this.appendBusyHandoverNote(id, !!forkedWorktree);
    if (branchFallback && history.length > 0 && inheritedSlot.slot !== undefined) {
      await this.host.appendSystemNote(
        id,
        buildBranchFallbackNote(
          inheritedSlot.slot,
          this.host.agyRecovery?.slotEmail?.(inheritedSlot.slot),
          branchFallback,
        ),
      );
    }
    await this.appendForkWarnings(id, forkedWarnings);
    log.info('session', 'session forked', {
      sessionId: id,
      parentId: src.meta.id,
      engine: meta.engine,
      nativeFork: !!native || !!fileFork?.ompForkFile,
      claudeFork: fileFork?.claudeForkKind,
      lazyFork: lazyFork ? lazyFork.threadId : false,
      historyMessages: history.length,
      worktreeFork: forkedWorktree?.branch,
    });
    return result;
  }

  /**
   * Sidechat 一键转正（保留原只读 sidechat 不关闭）：委托 `sidechatPromoteEntry`。
   */
  promoteSidechat(sidechatId: string, opId?: string): Promise<SessionMeta> {
    return promoteSidechatEntry(
      {
        host: this.host,
        resolveInheritedAntigravitySlot: (m, e, model) => this.resolveInheritedAntigravitySlot(m, e, model),
        handoverHistorySnapshot: (sid, fallback) => this.handoverHistorySnapshot(sid, fallback),
        forkWindowFor: (engine, modelId, persisted, provider) =>
          this.forkWindowFor(engine, modelId, persisted, provider),
        hydrateUnfinishedSubagents: (sid, msgs) => this.hydrateUnfinishedSubagents(sid, msgs),
        inheritedBranchTitle: (m) => this.inheritedBranchTitle(m),
      },
      { inflight: this.promoteInflight, inflightOpIds: this.promoteInflightOpIds, opResults: this.promoteOpResults },
      sidechatId,
      opId,
    );
  }

  async forkToEngine(
    sessionId: string,
    engine: SessionMeta['engine'],
    opts?: EngineSwitchOptions,
  ): Promise<SessionMeta> {
    const src = this.host.sessions.get(sessionId);
    if (src) assertSessionWriteControlAllowed(src.meta, 'forkToEngine');
    const ho = opts?.handover;
    const hoKey = ho?.mode ?? 'full';
    const key = `${sessionId}->${engine}:${opts?.customAcpEngineId ?? ''}:${opts?.modelId ?? ''}:${opts?.effort ?? ''}:${opts?.agentPreset ?? ''}:${hoKey}`;
    const inflight = this.host.forkEngineInflight.get(key);
    if (inflight) return inflight;
    const task = this.forkToEngineInner(sessionId, engine, opts);
    this.host.forkEngineInflight.set(key, task);
    try {
      return await task;
    } finally {
      if (this.host.forkEngineInflight.get(key) === task) this.host.forkEngineInflight.delete(key);
    }
  }

  resolveSwitchTarget(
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
    return acpGuard.resolveSessionSwitchTarget({
      srcMeta: src.meta,
      engine,
      settings: this.host.settings.get(),
      supportsAgentPreset: this.host.supportsAgentPreset(engine),
      opts,
    });
  }

  private async codexProviderForSession(sessionProviderId?: string): Promise<CodexProviderSessionScope | undefined> {
    return this.host.resolveCodexProviderForSession?.(sessionProviderId);
  }

  async planEngineSwitch(
    sessionId: string,
    engine: SessionMeta['engine'],
    opts?: EngineSwitchOptions,
    needProseFit = true,
  ): Promise<EngineSwitchPlan> {
    const src = this.host.require(sessionId);
    acpGuard.resolveCustomAcpSwitchTarget(src.meta, engine, opts, false);
    const { recovered: history } = this.handoverHistorySnapshot(sessionId, src.meta.modelId);
    const { targetModel } = this.resolveSwitchTarget(src, engine, opts);
    const codexProvider = engineSupportsSessionProviderSwitch(engine)
      ? await this.codexProviderForSession(
          engine === src.meta.engine ? src.meta.codexProviderId : undefined,
        )
      : undefined;
    const codexProviderId = codexProvider?.providerId;
    const [resolvedWindow, targetModelIssue] = targetModel
      ? await Promise.all([
          withResolveTimeout<number | undefined>(
            this.host.resolveModelContextWindow(engine, targetModel, codexProviderId),
            PLAN_SWITCH_WINDOW_TIMEOUT_MS,
            `contextWindow:${engine}`,
            undefined,
          ),
          withResolveTimeout<EngineSwitchPlan['targetModelIssue']>(
            this.targetModelIssueFor(engine, targetModel),
            PLAN_SWITCH_WINDOW_TIMEOUT_MS,
            `targetModelIssue:${engine}`,
            'catalog-unavailable',
          ),
        ])
      : [undefined, undefined];
    const window = resolvedWindow && resolvedWindow > 0 ? resolvedWindow : this.knownContextWindowFor(engine, targetModel, undefined, codexProvider);
    const nativeCapable = this.nativeHandoverCapable(engine, targetModel, history);
    const measurementHistory = projectHistoryForHandover(
      this.hydrateUnfinishedSubagents(sessionId, history),
      { includePending: true },
    );
    const previewForkIdentity = previewForkIdentityForSource(src.meta);
    const { plan, effectiveHistory } = planSwitchMeasurement({
      srcMeta: src.meta,
      history: measurementHistory,
      engine,
      targetModel,
      window,
      nativeCapable,
      targetModelIssue,
      lookupSession: (sid) => this.host.sessions.get(sid)?.meta,
      ...(previewForkIdentity ? { forkIdentity: previewForkIdentity } : {}),
    });
    if (!nativeCapable && !textSeedFits(window, plan.seedChars, engine, plan.estTokens)) plan.tier = 'over';
    if (nativeCapable && plan.tier === 'over' && plan.window && plan.window > 0 && plan.estTokens > plan.window) {
      const maxWindow = await this.maxAvailableContextWindowFor(engine, plan.window, codexProvider);
      if (maxWindow > 0) plan.maxModelWindow = maxWindow;
    }
    return needProseFit && plan.tier === 'over'
      ? { ...plan, ...this.keepProseFitFor(plan, effectiveHistory, engine, previewForkIdentity) }
      : plan;
  }

  private maxKnownContextWindowFor(
    engine: SessionMeta['engine'],
    hiddenSlugs?: ReadonlySet<string>,
    codexProvider?: CodexProviderSessionScope,
  ): number | undefined {
    let max: number | undefined;
    for (const s of this.host.sessions.values()) {
      if (s.meta.engine !== engine || !codexProviderScopeMatches(s.meta, codexProvider)) continue;
      if (isModelIdHidden(s.meta.modelId, hiddenSlugs)) continue;
      const win = s.meta.contextWindow;
      if (win && win > 0 && (max === undefined || win > max)) max = win;
    }
    return max;
  }

  private async maxAvailableContextWindowFor(
    engine: SessionMeta['engine'],
    currentWindow: number,
    codexProvider?: CodexProviderSessionScope,
  ): Promise<number> {
    const hidden = new Set(hiddenModelSlugs(this.host.settings.get(), engine));
    const catalogMax = this.host.resolveMaxEngineContextWindow
      ? await withResolveTimeout<number | undefined>(
          this.host.resolveMaxEngineContextWindow(engine, hidden, codexProvider?.providerId).catch(() => undefined),
          PLAN_SWITCH_WINDOW_TIMEOUT_MS,
          `maxContextWindow:${engine}`,
          undefined,
        )
      : undefined;
    // 目录/别名表已声明有效窗口时直接采信（不拿历史会话残留值盖过当前目录，避免已移除模型或改配别名虚抬窗口）；
    // 仅目录不报窗口时（如 dsh / 目录未就绪）才回退同引擎已学最大窗口。
    if (catalogMax && catalogMax > 0) return Math.max(currentWindow, catalogMax);
    const knownMax = this.maxKnownContextWindowFor(engine, hidden, codexProvider);
    return Math.max(currentWindow, knownMax ?? 0);
  }

  knownContextWindowFor(
    engine: SessionMeta['engine'],
    modelId: string,
    excludeSessionId?: string,
    codexProvider?: CodexProviderSessionScope,
  ): number | undefined {
    if (!modelId) return undefined;
    let best: { win: number; at: number } | undefined;
    for (const s of this.host.sessions.values()) {
      if (excludeSessionId && s.meta.id === excludeSessionId) continue;
      if (s.meta.engine !== engine || s.meta.modelId !== modelId || !codexProviderScopeMatches(s.meta, codexProvider)) continue;
      const win = s.meta.contextWindow;
      if (!win || win <= 0) continue;
      const at = s.meta.updatedAt ?? 0;
      if (!best || at > best.at) best = { win, at };
    }
    return best?.win;
  }

  nativeHandoverCapable(
    engine: SessionMeta['engine'],
    targetModel: string,
    history: UnifiedMessage[],
  ): boolean {
    if (!history.length || !targetModel) return false;
    const codec = codecFor(engine);
    if (!codec) return false;
    try {
      return !codec.available || codec.available();
    } catch {
      return false;
    }
  }

  async targetModelIssueFor(
    engine: SessionMeta['engine'],
    modelId: string,
  ): Promise<EngineSwitchPlan['targetModelIssue']> {
    if (!modelId) return undefined;
    return this.host.checkTargetModelIssue(engine, modelId);
  }

  keepProseFitFor(
    plan: EngineSwitchPlan,
    history: UnifiedMessage[],
    engine: SessionMeta['engine'],
    forkIdentity?: SeedForkIdentity,
  ): { keepProseFit?: EngineSwitchFit } {
    if (plan.tier !== 'over') return {};
    const { stats: fit, budgetChars, estTokens } = fitHandoverHistoryForWindow(
      history,
      plan.window,
      engine,
      forkIdentity ? { forkIdentity } : undefined,
    );
    return {
      keepProseFit: {
        seedChars: fit.text.length,
        estTokens,
        budgetChars,
        keptToolOutputs: fit.keptToolOutputs,
        droppedToolOutputs: fit.droppedToolOutputs,
        droppedTurns: fit.droppedTurns,
        truncated: fit.truncated,
        keptSubagentOutputs: fit.keptSubagentOutputs,
        ...(fit.compactedDiffOutputs > 0 ? { compactedDiffOutputs: fit.compactedDiffOutputs } : {}),
      },
    };
  }

  nativeHandover(
    codec: NativeCodec,
    cwd: string,
    model: string,
    history: UnifiedMessage[],
    agentPreset?: string,
    modelProvider?: string,
  ): { engineSessionId: string; chars: number; path: string; stats: NativeCodecStats } | undefined {
    return runNativeHandover(codec, cwd, model, history, agentPreset, this.host.userDataDir, modelProvider);
  }

  async injectPendingNativeHandover(s: LiveSession, adapter: FacetedEngineAdapter): Promise<void> {
    await runPendingNativeHandover(
      {
        ...this.rehomeHost(),
        dropPendingHandoverReceipt: (sid) => this.dropPendingHandoverReceipt(sid),
        setCompletedHandoverReceipt: (sid, stats) => {
          this.host.handoverReceipts.set(sid, {
            mode: 'full',
            turns: stats.turns,
            droppedTurns: 0,
            truncated: false,
            seedChars: 0,
            native: true,
            nativeStats: { toolCalls: stats.toolCalls, images: stats.images, imagesSkipped: stats.imagesSkipped },
          });
        },
        clearUsageSeedCache: (sid) => {
          this.host.usageSeedCache.delete(sid);
        },
        maxAvailableContextWindow: (eng, currentWindow) => this.maxAvailableContextWindowFor(eng, currentWindow),
        forward: (sid, event) => this.host.forward(sid, event),
        closeSession: (sid) => this.host.close(sid),
        patchDividerDetail: (sid, detail) => this.patchDividerDetail(sid, detail),
        documentNativeExtensions: (target) => this.host.documentPlan(target as LiveSession).nativeExtensions,
        adapterModelDocumentExtensions: () => asDocumentCapable(s.adapter)?.modelDocumentExtensions?.(),
        nativeInjectTransport: () => asNativeInjectable(adapter)?.nativeInjectTransport(),
      },
      s,
    );
  }

  dropPendingHandoverReceipt(sessionId: string): void {
    this.host.handoverReceipts.delete(sessionId);
  }

  async announceSeedDowngrade(
    sessionId: string,
    engine: SessionMeta['engine'],
    stats: SeedStats | undefined,
    budget: number | undefined,
  ): Promise<void> {
    await upsertUnexpectedSeedDowngradeNote({
      sessionId,
      engine,
      stats,
      budget,
      messages: this.host.getMessages(sessionId),
      messageStore: this.host.messageStore,
      forwardPatched: (next, afterId) => this.host.forwardPatchedMessage(sessionId, next, afterId),
      appendSystemNote: (note) => this.host.appendSystemNote(sessionId, note),
    });
  }

  replaySeedBudgetForSync(sessionId: string): number {
    const s = this.host.sessions.get(sessionId);
    const window = this.host.lastUsageSnapshot.get(sessionId)?.size || s?.meta.contextWindow;
    return Math.min(replaySeedBudget(window), handoverSeedBudget(window, s?.meta.engine));
  }

  async replaySeedBudgetFor(sessionId: string): Promise<number> {
    const sync = this.replaySeedBudgetForSync(sessionId);
    const s = this.host.sessions.get(sessionId);
    if (!s || (this.host.lastUsageSnapshot.get(sessionId)?.size ?? 0) > 0 || (s.meta.contextWindow ?? 0) > 0) return sync;
    const modelAtRequest = s.meta.modelId;
    const size = await Promise.race([
      this.host.resolveModelContextWindow(s.meta.engine, s.meta.modelId, s.meta.codexProviderId),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_500)),
    ]).catch(() => undefined);
    if (size && size > 0 && s.meta.modelId === modelAtRequest && s.meta.contextWindow !== size) {
      s.meta.contextWindow = size;
      this.host.persistMetas();
    }
    return Math.min(replaySeedBudget(size), handoverSeedBudget(size, s.meta.engine));
  }

  async forkWindowFor(
    engine: SessionMeta['engine'],
    modelId: string,
    persisted?: number,
    codexProviderId?: string,
  ): Promise<number | undefined> {
    if (persisted && persisted > 0) return persisted;
    const size = await Promise.race([
      this.host.resolveModelContextWindow(engine, modelId, codexProviderId),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_500)),
    ]).catch(() => undefined);
    if (!size || size <= 0) {
      log.warn('session', 'fork window unresolved — seed budget falls back to the 40k floor', {
        engine,
        modelId,
        persistedWindow: persisted ?? null,
      });
      return undefined;
    }
    return size;
  }

  /** 为种子序列化构造统一有效历史（压缩摘要 → 合成缺失 origin 提问 → 交接投影）；供 seedHistoryFor / buildShrunkSeed / upgradeSeedWithDocuments / contextLost 复用。 */
  async buildEffectiveSeedHistory(
    sessionId: string,
    rawMessages: readonly UnifiedMessage[],
    opts?: { skipCompaction?: boolean; syntheticOrigin?: SeedOriginInjection },
  ): Promise<UnifiedMessage[]> {
    const s = this.host.sessions.get(sessionId);
    if (!s) return [...rawMessages];
    const compacted = opts?.skipCompaction
      ? [...rawMessages]
      : (await resolveCompactedHistory(s.meta, [...rawMessages], (sid) => this.host.sessions.get(sid)?.meta)).messages;
    const withOrigin = injectSyntheticOriginForSeed(compacted, opts?.syntheticOrigin);
    return projectHistoryForHandover(withOrigin);
  }

  async upgradeSeedWithDocuments(sessionId: string, expectedSeed: string): Promise<void> {
    const s = this.host.sessions.get(sessionId);
    if (!s || s.meta.contextSeed !== expectedSeed) return;
    const rawHistory = this.hydrateUnfinishedSubagents(sessionId, this.host.getMessages(sessionId));
    const effective = await this.buildEffectiveSeedHistory(sessionId, rawHistory, {
      skipCompaction: Boolean(s.meta.raceHandoverReceipt),
      syntheticOrigin: this.host.agyRecovery?.currentSeedOrigin?.(sessionId),
    });
    const prepared = await prepareHandoverDocuments(effective, new Set());
    if (prepared.messages === effective) return;
    if (s.meta.contextSeed !== expectedSeed) return;
    const forkIdentity = forkIdentityForMeta(s.meta);
    const nextSeed = serializeHandoverForEngine(
      s.meta.engine,
      prepared.messages,
      this.replaySeedBudgetForSync(sessionId),
      forkIdentity ? { forkIdentity } : undefined,
    ).text;
    if (!nextSeed) return;
    s.meta.contextSeed = nextSeed;
    const delta = estimateSeedTokens(nextSeed) - estimateSeedTokens(expectedSeed);
    if (s.meta.branchSeedTokens !== undefined && delta > 0) s.meta.branchSeedTokens += delta;
    this.host.usageSeedCache.delete(sessionId);
    this.host.persistMetas();
    log.info('session', 'context-lost seed upgraded with document text', {
      sessionId,
      chars: nextSeed.length,
    });
  }

  queueSeedDocumentUpgrade(sessionId: string, expectedSeed: string): void {
    const prev = this.host.seedInflight.get(sessionId);
    const task = (prev ?? Promise.resolve())
      .then(() => this.upgradeSeedWithDocuments(sessionId, expectedSeed))
      .catch((err) => {
        log.warn('session', 'seed document upgrade failed', {
          sessionId,
          message: err instanceof Error ? err.message : String(err),
        });
      });
    this.host.seedInflight.set(sessionId, task);
    void task.finally(() => {
      if (this.host.seedInflight.get(sessionId) === task) this.host.seedInflight.delete(sessionId);
    });
  }

  async seedHistoryFor(
    sessionId: string,
    opts?: SeedHistoryForOptions,
  ): Promise<SeedHistoryForResult> {
    if (!this.host.sessions.has(sessionId)) return { wrote: false, reason: 'no-session' };
    const budget = await this.replaySeedBudgetFor(sessionId);
    return runSeedHistoryFor(this.host, sessionId, opts, budget, (sid, raw, o) =>
      this.buildEffectiveSeedHistory(sid, raw, o),
    );
  }

  inheritedBranchTitle(meta: SessionMeta): string {
    let title = meta.title;
    let parentId = meta.parentId;
    const seen = new Set<string>();
    while ((title === '新会话' || title === 'New chat') && parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = this.host.sessions.get(parentId);
      if (!parent) break;
      title = parent.meta.title;
      parentId = parent.meta.parentId;
    }
    return title.replace(/^(?:[⑂⇄] )+/, '');
  }

  private async switchEmptySessionInPlace(
    src: LiveSession,
    sessionId: string,
    engine: SessionMeta['engine'],
    opts: EngineSwitchOptions | undefined,
    plan: EngineSwitchPlan,
    target: ReturnType<SessionSwitchCoordinator['resolveSwitchTarget']>,
  ): Promise<SessionMeta> {
    if (this.handoverSourceBusy(sessionId) || hasHandoverHistory(this.host.getMessages(sessionId))) {
      throw new Error(
        L(
          '源会话刚刚开始执行或已有新消息，本次切换已取消；请等当前回合结束后重试。',
          'The source session just started running or received new messages; this switch was cancelled — retry after the current turn finishes.',
        ),
      );
    }
    await this.host.close(sessionId);
    src.meta.engine = engine;
    const clearedCodexProvider =
      src.meta.codexProviderId !== undefined && !engineSupportsSessionProviderSwitch(engine);
    if (clearedCodexProvider) delete src.meta.codexProviderId;
    const customAcpPatch = acpGuard.syncCustomAcpMetaOnInPlaceSwitch(src.meta, engine, opts);
    const inheritedSlot = this.resolveInheritedAntigravitySlot(src.meta, engine, target.targetModel);
    if (inheritedSlot.changed) src.meta.antigravityAccountSlot = inheritedSlot.slot;
    src.meta.engineSessionId = undefined;
    src.meta.engineSessionCwd = undefined;
    src.meta.towerRetainFromEngineSessionId = undefined;
    this.host.resetSwarmOnSwitch?.(src.meta.id);
    if (target.engineChanged || opts?.modelId || opts?.effort !== undefined || inheritedSlot.changed) {
      src.meta.modelId = target.targetModel;
      const rawEffort = target.engineChanged || opts?.modelId || opts?.effort !== undefined ? target.targetEffort : src.meta.effort;
      src.meta.effort =
        antigravityAccountPoolSupported(engine) && src.meta.antigravityAccountSlot !== undefined && rawEffort
          ? (this.host.agyRecovery?.clampEffortForSlot?.(src.meta.antigravityAccountSlot, src.meta.modelId, rawEffort) ?? rawEffort)
          : rawEffort;
    }
    if (target.engineChanged || opts?.agentPreset !== undefined) {
      src.meta.agentPreset = target.targetPreset;
      src.meta.planMode = src.meta.planMode === true && planModeSupported(engine, target.targetPreset);
    }
    src.meta.permissionMode = target.targetPermissionMode;
    if (plan.window && plan.window > 0) src.meta.contextWindow = plan.window;
    else delete src.meta.contextWindow;
    if (target.engineChanged || inheritedSlot.changed || clearedCodexProvider || customAcpPatch || opts?.modelId || opts?.effort !== undefined || opts?.agentPreset !== undefined) {
      this.host.runtimeSnaps.delete(src.meta.id);
      this.host.persistMetas();
      this.host.forward(src.meta.id, {
        type: 'session.meta',
        patch: {
          engine: src.meta.engine,
          modelId: src.meta.modelId,
          ...(inheritedSlot.changed ? { antigravityAccountSlot: src.meta.antigravityAccountSlot } : {}),
          ...(clearedCodexProvider ? { codexProviderId: undefined } : {}),
          ...(customAcpPatch ?? {}),
          effort: src.meta.effort,
          permissionMode: src.meta.permissionMode,
          planMode: src.meta.planMode,
          agentPreset: src.meta.agentPreset,
          contextWindow: src.meta.contextWindow,
        },
      });
    } else {
      this.host.persistMetas();
    }
    log.info('session', 'empty session engine switched in place', { sessionId, engine });
    return src.meta;
  }

  private async forkToEngineInner(
    sessionId: string,
    engine: SessionMeta['engine'],
    opts?: EngineSwitchOptions,
  ): Promise<SessionMeta> {
    const src = this.host.require(sessionId);
    const acpProfile = acpGuard.resolveCustomAcpSwitchTarget(src.meta, engine, opts, true);
    const sourceBusyAtEntry = this.handoverSourceBusy(sessionId);
    const { recovered: history } = this.handoverHistorySnapshot(sessionId, src.meta.modelId);
    const switchTarget = this.resolveSwitchTarget(src, engine, opts);
    const { engineChanged, targetModel, targetEffort, targetPreset, targetPermissionMode } = switchTarget;
    const handover: EngineSwitchHandover = opts?.handover ?? { mode: 'full' };
    const plan = await this.planEngineSwitch(sessionId, engine, opts, false);

    if (plan.targetModelIssue === 'not-in-catalog') {
      throw new Error(
        L(
          `目标模型 ${plan.targetModelId} 不在 ${ENGINE_LABELS[engine]} 的模型目录里；请先在设置中更换目标模型再切换。`,
          `Target model ${plan.targetModelId} is not in ${ENGINE_LABELS[engine]}'s catalog; choose an available model in Settings before switching.`,
        ),
      );
    }
    if (fullHandoverBlocked(plan, handover.mode)) {
      const targetLabel = `${ENGINE_LABELS[engine]}·${plan.targetModelId}`;
      const fallbackBudget = handoverSeedBudget(undefined, engine).toLocaleString('en-US');
      throw new Error(
        plan.window
          ? plan.nativeCapable === true
            ? plan.estTokens > plan.window
              ? L(
                  `原生转录估算 ≈${plan.estTokens} tokens，已超过 ${targetLabel} 窗口 ≈${plan.window} tokens，且目标引擎不支持超窗压缩或没有比当前历史更大的可用模型；直接切换会无法继续或压缩，请改选「正文全留（只裁早期工具输出）」再切换。`,
                  `Native transcript estimate ≈${plan.estTokens} tokens exceeds ${targetLabel}'s ≈${plan.window}-token window, and the target engine cannot compact over-window history nor switch to a larger model; choose "keep all prose (trims early tool output)" before switching.`,
                )
              : L(
                  `原生转录估算 ≈${plan.estTokens} tokens，已进入 ${targetLabel} 窗口 ≈${plan.window} tokens 的预留带（系统提示/工具定义/输出需要余量）；切过去不会出现超窗行条，请改选「正文全留」或换更大窗口的模型。`,
                  `Native transcript estimate ≈${plan.estTokens} tokens is inside the reserve band of ${targetLabel}'s ≈${plan.window}-token window (system prompt / tool definitions / output need headroom); switching would show no overflow rail — choose "keep all prose" or a larger-window model.`,
                )
            : plan.overReason === 'single-prompt-limit'
              ? L(
                  `上下文全量交接超过单次投递上限（字符数）：历史 ${plan.turns} 轮，约 ${plan.seedChars} 字符（估算 ≈${plan.estTokens} tokens）。请改选「正文全留（只裁早期工具输出）」再切换。`,
                  `Full-context handover exceeds the single-message delivery limit (character count): ${plan.turns} turns, about ${plan.seedChars} characters (estimated ≈${plan.estTokens} tokens). Choose "keep all prose (trims early tool output)".`,
                )
              : L(
                  `上下文全量交接超出目标可用窗口（装不下目标窗口）：历史 ${plan.turns} 轮估算 ≈${plan.estTokens} tokens（${plan.seedChars} 字符；目标窗口 ${plan.window}）。请改选「正文全留（只裁早期工具输出）」再切换。`,
                  `Full-context handover exceeds the target usable window (does not fit the target window): ${plan.turns} turns estimated ≈${plan.estTokens} tokens (${plan.seedChars} characters; target window ${plan.window}). Choose "keep all prose (trims early tool output)".`,
                )
          : L(
              `历史过大，无法整体交接：${plan.turns} 轮估算 ≈${plan.estTokens} tokens（${plan.seedChars} 字符），且 ${targetLabel} 的窗口未知（引擎未上报）。请改选「正文全留（按保守 ${fallbackBudget} 字符预算）」或换窗口更大的引擎/模型后重试。`,
              `History too large to hand over in full: ${plan.turns} turns estimated ≈${plan.estTokens} tokens (${plan.seedChars} characters), and the ${targetLabel} window is unknown (never reported). Choose "keep all prose (conservative ${fallbackBudget}-character budget)" or switch to an engine/model with a larger window.`,
            ),
      );
    }
    if (history.length === 0 && !sourceBusyAtEntry) {
      return this.switchEmptySessionInPlace(src, sessionId, engine, opts, plan, switchTarget);
    }

    const nativeCodec = useNativeHandover(plan, { mode: handover.mode, hasHistory: history.length > 0 })
      ? codecFor(engine)
      : undefined;
    const pendingInject = nativeCodec && !nativeCodec.encode ? nativeCodec.engine : undefined;
    const projectedHistory = projectHistoryForHandover(history, { includePending: true });
    const handoverHistory = (
      await resolveCompactedHistory(src.meta, projectedHistory, (sid) => this.host.sessions.get(sid)?.meta, {
        withDocuments: !pendingInject,
      })
    ).messages;
    const id = randomUUID();
    let forkedWorktree: SessionWorktree | undefined;
    let forkTranslate: ((p: string) => string) | undefined;
    let forkedWarnings: string[] = [];
    let cwd = src.meta.cwd;
    let workspaceRoots = src.meta.workspaceRoots;
    if (src.meta.worktree) {
      const fk = await this.host.worktree.forkFrom(src.meta.worktree, engine);
      forkedWorktree = fk.worktree;
      forkedWarnings = fk.warnings;
      await this.host.worktree.markOwnership(forkedWorktree, { sessionId: id, engine }).catch((err) => {
        log.warn('worktree', 'ownership mark failed on engine fork', { sessionId: id }, err instanceof Error ? err : undefined);
      });
      const translate = (p: string): string => fk.pathMap.find((m) => isSameWorkspacePath(m.from, p))?.to ?? p;
      forkTranslate = translate;
      cwd = translate(cwd);
      workspaceRoots = workspaceRoots?.map(translate);
    }
    const targetModelId = targetModel;
    const inheritedCodexProviderId =
      engine === src.meta.engine && engineSupportsSessionProviderSwitch(engine)
        ? src.meta.codexProviderId?.trim() || undefined
        : undefined;
    const codexProvider = engineSupportsSessionProviderSwitch(engine)
      ? await this.codexProviderForSession(inheritedCodexProviderId)
      : undefined;
    const handoverWithProgress = pendingInject
      ? handoverHistory
      : this.hydrateUnfinishedSubagents(sessionId, handoverHistory);
    const preparedHandover = pendingInject
      ? undefined
      : await prepareHandoverDocuments(handoverWithProgress, new Set());
    const handoverForEncoding = preparedHandover?.messages ?? handoverWithProgress;
    // 文档提取正文 / 未完成子代理进度回填后，原生转录体量可能超出预检下界；写盘前复用同一窗口闸复核一次。
    if (handover.mode === 'full' && nativeCodec?.encode && plan.window && plan.window > 0) {
      const postDocTokens = estimateNativeTranscriptTokens(handoverForEncoding, engine);
      if (postDocTokens > Math.floor(plan.window * (1 - SEED_RESERVE_RATIO))) {
        const maxModelWindow =
          plan.maxModelWindow ??
          (postDocTokens > plan.window ? await this.maxAvailableContextWindowFor(engine, plan.window, codexProvider) : undefined);
        if (
          fullHandoverBlocked(
            {
              ...plan,
              tier: 'over',
              estTokens: postDocTokens,
              nativeCapable: true,
              ...(maxModelWindow && maxModelWindow > 0 ? { maxModelWindow } : {}),
            },
            handover.mode,
          )
        ) {
          if (forkedWorktree) {
            await this.host.worktree.cleanup(forkedWorktree).catch((err) => {
              log.warn('worktree', 'cleanup after post-doc native handover rejection failed', { sessionId, engine }, err);
            });
          }
          const docsExtracted = !!preparedHandover && preparedHandover.messages !== handoverWithProgress;
          const targetLabel = `${ENGINE_LABELS[engine]}·${plan.targetModelId}`;
          throw new Error(
            docsExtracted
              ? L(
                  `补齐文档正文后，原生转录估算 ≈${postDocTokens} tokens 超出 ${targetLabel} 窗口 ≈${plan.window} tokens 可用范围；请改选「正文全留（只裁早期工具输出）」或换更大窗口模型后重试。`,
                  `After extracting attached documents, the native transcript estimate ≈${postDocTokens} tokens exceeds the usable capacity of ${targetLabel}'s ≈${plan.window}-token window; choose "keep all prose (trims early tool output)" or a larger-window model and retry.`,
                )
              : L(
                  `补齐未完成子代理进度后，原生转录估算 ≈${postDocTokens} tokens 超出 ${targetLabel} 窗口 ≈${plan.window} tokens 可用范围；请改选「正文全留（只裁早期工具输出）」或换更大窗口模型后重试。`,
                  `After hydrating unfinished subagent progress, the native transcript estimate ≈${postDocTokens} tokens exceeds the usable capacity of ${targetLabel}'s ≈${plan.window}-token window; choose "keep all prose (trims early tool output)" or a larger-window model and retry.`,
                ),
          );
        }
      }
    }
    const native =
      nativeCodec?.encode
        ? this.nativeHandover(nativeCodec, cwd, targetModelId, handoverForEncoding, targetPreset, inheritedCodexProviderId)
        : undefined;
    const nativeish = !!native || !!pendingInject;
    if (handover.mode === 'full' && plan.nativeCapable && !nativeish) {
      if (plan.seedChars > handoverSinglePromptCharLimit(engine)) {
        if (forkedWorktree) {
          await this.host.worktree.cleanup(forkedWorktree).catch((err) => {
            log.warn('worktree', 'cleanup after rejected full handover failed', { sessionId, engine }, err);
          });
        }
        throw new Error(
          L(
            '原生交接失败，且全量文本种子超过可投递上限；请改选「正文全留」后重试。',
            'Native handover failed and the full text seed exceeds the deliverability ceiling; choose "keep all prose" and retry.',
          ),
        );
      }
    }
    const forkIdentity =
      id !== src.meta.id
        ? { currentSessionId: id, parentSessionId: src.meta.id }
        : undefined;
    const seed = nativeish
      ? undefined
      : handover.mode === 'keep-prose'
        ? fitHandoverHistoryForWindow(
            handoverForEncoding,
            plan.window,
            engine,
            forkIdentity ? { forkIdentity } : undefined,
          ).stats
        : serializeHistoryWithStats(handoverForEncoding, {
            budget: 'full',
            ...(forkIdentity ? { forkIdentity } : {}),
          });
    const seedText = seed?.text ?? '';
    if (handover.mode === 'full' && !nativeish && !textSeedFits(plan.window, seedText, engine)) {
      if (forkedWorktree) {
        await this.host.worktree.cleanup(forkedWorktree).catch((err) => {
          log.warn('worktree', 'cleanup after rejected full handover failed', { sessionId, engine }, err);
        });
      }
      throw new Error(
        plan.nativeCapable
          ? L(
              '原生交接失败，且全量文本种子超过可投递上限；请改选「正文全留」后重试。',
              'Native handover failed and the full text seed exceeds the deliverability ceiling; choose "keep all prose" and retry.',
            )
          : L(
              '全量交接的文本种子（含图历史 / 压缩摘要 / 文档提取正文）超过可投递上限；请改选「正文全留」后重试。',
              'The full-context text seed (image-bearing history / compaction summary / extracted document text) exceeds the deliverability ceiling; choose "keep all prose" and retry.',
            ),
      );
    }

    const carriedChars = native ? native.chars : seedText.length;
    const seedCarriedTurns = Math.max(0, (seed?.turns ?? 0) - (seed?.droppedTurns ?? 0));
    const keptOut = seed?.keptToolOutputs ?? 0;
    const droppedOut = seed?.droppedToolOutputs ?? 0;
    const keptSub = seed?.keptSubagentOutputs ?? 0;
    const compactedDiff = native
      ? countSynthesizedHandoverDiffs(handoverForEncoding)
      : (seed?.compactedDiffOutputs ?? 0);
    const handoverTokens = nativeish
      ? estimateNativeTranscriptTokens(handoverForEncoding, engine)
      : estimateSeedTokens(seedText);
    const inheritedSlot = this.resolveInheritedAntigravitySlot(src.meta, engine, targetModel);
    const effectiveTargetEffort =
      antigravityAccountPoolSupported(engine) && inheritedSlot.slot !== undefined && targetEffort
        ? (this.host.agyRecovery?.clampEffortForSlot?.(inheritedSlot.slot, targetModel, targetEffort) ?? targetEffort)
        : targetEffort;
    const meta: SessionMeta = {
      id,
      engine,
      antigravityAccountSlot: inheritedSlot.slot,
      ...(inheritedCodexProviderId ? { codexProviderId: inheritedCodexProviderId } : {}),
      ...acpGuard.buildCustomAcpMetaFields(acpProfile),
      cwd,
      chatMode: src.meta.chatMode,
      workspaceId: src.meta.workspaceId,
      workspaceRoots,
      worktree: forkedWorktree ?? src.meta.worktree,
      engineSessionId: native?.engineSessionId,
      title: this.inheritedBranchTitle(src.meta),
      parentId: src.meta.id,
      chained: true,
      ...(seedText ? { contextSeed: seedText } : {}),
      ...(seedText ? { contextSeedIsHandover: true } : {}),
      ...(pendingInject ? { nativeHandoverPending: pendingInject } : {}),
      modelId: targetModel,
      subagentOverrides: engineChanged ? undefined : src.meta.subagentOverrides,
      effort: effectiveTargetEffort,
      agentPreset: targetPreset,
      permissionMode: targetPermissionMode,
      planMode: planModeSupported(engine, targetPreset) ? src.meta.planMode : false,
      ...(plan.window && plan.window > 0 ? { contextWindow: plan.window } : {}),
      branchSeedTokens: handoverTokens,
      status: 'closed',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
      locked: false,
    };
    const addedTrustGrants =
      forkedWorktree && forkTranslate && acpProfile && this.host.trust
        ? await acpGuard.inheritCustomAcpWorktreeTrust({
            engine,
            profileId: acpProfile.id,
            worktree: forkedWorktree,
            parentWorktree: src.meta.worktree,
            sourcePaths: [src.meta.cwd, ...(src.meta.workspaceRoots ?? [])],
            mapSourceToTarget: forkTranslate,
            isTrusted: (eng, root, pid) => this.host.trust!.isTrusted(eng, root, pid),
            confirm: (eng, root, pid) => this.host.trust!.confirm(eng, root, pid),
          })
        : [];
    let divider!: UnifiedMessage;
    try {
      this.host.sessions.set(id, {
        meta,
        adapter: undefined,
        adapterEpoch: 0,
        adapterLastUsedAt: Date.now(),
        bgAlive: 0,
        bgPending: 0,
      });
      if (pendingInject) {
        this.host.handoverReceipts.set(id, {
          mode: handover.mode,
          turns: plan.turns,
          droppedTurns: 0,
          truncated: false,
          seedChars: 0,
          native: true,
        });
      } else {
        this.host.handoverReceipts.set(id, {
          mode: handover.mode,
          turns: native ? native.stats.turns : seedCarriedTurns,
          droppedTurns: native ? 0 : (seed?.droppedTurns ?? 0),
          truncated: native ? false : (seed?.truncated ?? false),
          seedChars: carriedChars,
          seedTokens: handoverTokens,
          ...(handover.mode === 'keep-prose' && !native
            ? {
                keptToolOutputs: keptOut,
                droppedToolOutputs: droppedOut,
                keptSubagentOutputs: keptSub,
                ...(compactedDiff > 0 ? { compactedDiffOutputs: compactedDiff } : {}),
              }
            : compactedDiff > 0
              ? { compactedDiffOutputs: compactedDiff }
              : {}),
          native: !!native,
          ...(native
            ? {
                nativeStats: {
                  toolCalls: native.stats.toolCalls,
                  images: native.stats.images,
                  imagesSkipped: native.stats.imagesSkipped,
                },
              }
            : {}),
        });
      }
      this.host.persistMetas();

      const lang = mainLang();
      const capImages = nativeCodec?.capability.images ?? false;
      const nativeSummary = native ? formatNativeStatsSummary(capImages, native.stats) : undefined;
      const handoverMode: EngineSwitchDividerMode = native ? 'native' : pendingInject ? 'pending-inject' : handover.mode;
      const { fromLabel, toLabel } = acpGuard.resolveEngineSwitchLabels(src.meta, engine, acpProfile);
      divider = {
        kind: 'system',
        id: randomUUID(),
        turnId: -1,
        text: formatEngineSwitchTitle(fromLabel, toLabel, handoverMode, lang),
        detail: formatEngineSwitchDetail({
          mode: handoverMode,
          lang,
          turns: native ? native.stats.turns : seedCarriedTurns,
          droppedTurns: seed?.droppedTurns ?? 0,
          chars: carriedChars,
          tokens: handoverTokens,
          keptToolOutputs: keptOut,
          droppedToolOutputs: droppedOut,
          keptSubagents: keptSub,
          ...(compactedDiff > 0 ? { compactedDiffOutputs: compactedDiff } : {}),
          truncated: seed?.truncated ?? false,
          nativeDetail: nativeSummary?.[lang] ?? '',
        }),
        createdAt: Date.now(),
      };
      await this.host.saveMessages(
        id,
        [...markPendingRaceHandoffsConsumedForFork(history, handover.mode), divider],
        { copyTranscriptsFrom: sessionId },
      );
    } catch (err) {
      await acpGuard.revokeCustomAcpWorktreeTrust(
        addedTrustGrants,
        this.host.trust?.revoke ? (eng, root, pid) => this.host.trust!.revoke!(eng, root, pid) : undefined,
      );
      throw err;
    }
    if (src.meta.status === 'error' && !sourceBusyAtEntry) {
      src.meta.status = src.adapter ? 'idle' : 'closed';
      this.host.persistMetas();
      this.host.forward(src.meta.id, { type: 'session.status', status: src.meta.status });
    }
    if (sourceBusyAtEntry || this.handoverSourceBusy(sessionId)) {
      await this.appendBusyHandoverNote(id, !!forkedWorktree);
    }
    await this.appendForkWarnings(id, forkedWarnings);
    log.info('session', 'session forked to engine', {
      sessionId: id,
      parentId: src.meta.id,
      fromEngine: src.meta.engine,
      toEngine: engine,
      historyMessages: history.length,
      handoverMode: handover.mode,
      handoverKind: native ? 'native-transcript' : pendingInject ? 'native-pending-inject' : 'text-seed',
      nativeCodec: nativeCodec?.engine,
      handoverTurns: native ? native.stats.turns : pendingInject ? plan.turns : seedCarriedTurns,
      ...(handover.mode === 'keep-prose' && !native && !pendingInject
        ? {
            keptToolOutputs: keptOut,
            droppedToolOutputs: droppedOut,
            keptSubagentOutputs: keptSub,
            ...(compactedDiff > 0 ? { compactedDiffOutputs: compactedDiff } : {}),
          }
        : compactedDiff > 0 && !pendingInject
          ? { compactedDiffOutputs: compactedDiff }
          : {}),
      engineSessionId: native?.engineSessionId,
      toolCalls: native?.stats.toolCalls,
      images: native?.stats.images,
      imagesSkipped: native?.stats.imagesSkipped,
      droppedTurns: native ? 0 : (seed?.droppedTurns ?? 0),
      truncated: native ? false : (seed?.truncated ?? false),
      carriedChars,
      tier: plan.tier,
    });
    return meta;
  }

  private async appendForkWarnings(sessionId: string, warnings: readonly string[]): Promise<void> {
    if (warnings.length === 0) return;
    await this.host.appendSystemNote(sessionId, buildForkWarningsNote(warnings));
  }

  patchDividerDetail(sessionId: string, detail: string): UnifiedMessage | undefined {
    return patchStoredSystemNote(
      this.host.messageStore,
      sessionId,
      { kind: 'last-switch-divider' },
      { detail },
      (next, afterId) => this.host.forwardPatchedMessage(sessionId, next, afterId),
    );
  }

  rehomeHost(): CwdRehomeHost {
    return {
      userDataDir: this.host.userDataDir,
      getMessages: (sid) => this.host.getMessages(sid),
      getHydratedMessagesAsync: (sid) => this.host.messageStore.getHydratedAsync(sid),
      lookupSessionMeta: (sid) => this.host.sessions.get(sid)?.meta,
      effectiveModelId: (sid, meta) => meta.modelId || this.host.runtimeSnaps.get(sid)?.models?.current || '',
      settings: () => this.host.settings.get(),
      persistMetas: () => this.host.persistMetas(),
      seedHistoryFor: (sid, opts) => this.seedHistoryFor(sid, opts),
      patchNoteById: (sid, noteId, patch) =>
        patchStoredSystemNote(this.host.messageStore, sid, { kind: 'id', id: noteId }, patch, (next, afterId) =>
          this.host.forwardPatchedMessage(sid, next, afterId),
        ),
      appendSystemNote: (sid, note) => this.host.appendSystemNote(sid, note),
    };
  }

  async prepareCwdRehome(
    s: LiveSession,
    trailingNote: string | undefined,
    mergeNote?: { id: string; text: string },
  ): Promise<void> {
    await runPrepareCwdRehome(this.rehomeHost(), s, trailingNote, mergeNote);
  }
}
