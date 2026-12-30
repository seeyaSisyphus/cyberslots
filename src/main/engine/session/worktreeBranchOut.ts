/**
 * worktreeBranchOut — 普通工作区会话（含 Plan 审批挂起态）派生独立隔离 Git Worktree 会话的垂直切片（纯编排器）。
 *
 * 硬约束：
 *  - 严禁 import SessionManager 或具体引擎模块（D10），严禁出现引擎名字符串字面量比较；
 *  - 一切引擎分流只认 `ENGINE_MANIFESTS[engine].worktreeForkNativeCwdSafe`，
 *    原生通道只允许经过验证带新 cwd 的 fileFork 与 forkSourceable（绝不调用 forkable.fork()）；
 *  - 资格策略收口于 `worktreeIsolatePolicy.ts`，派生提交与四产物磁盘回滚收口于 `sessionCreateTransaction.ts`；
 *  - 严禁向源会话引擎调用 `answerPermission`，Plan 实施分阶段兜底（prompt-failed 保子不丢）；
 *  - 所有日志经 `log.*`（scope `'worktree'`）。
 */

import { randomUUID } from 'node:crypto';

import { antigravityAccountPoolSupported } from '@shared/antigravity';
import { engineSupportsSessionProviderSwitch } from '@shared/codexProvider';
import { ENGINE_MANIFESTS, isCustomAcpEngine } from '@shared/engines';
import type {
  WorktreeBranchToWorktreeRequest,
  WorktreeBranchToWorktreeResult,
  WorktreeImplementPlanRequest,
  WorktreeImplementPlanResult,
} from '@shared/ipc';
import { normalizePermissionMode } from '@shared/permissionModes';
import type { SessionPolicy } from '@shared/sessionPolicy';
import {
  planModeSupported,
  type AppSettings,
  type EngineEvent,
  type EngineId,
  type PromptDeliveryResult,
  type PromptOrigin,
  type SessionMeta,
  type SessionWorktree,
  type UnifiedMessage,
} from '@shared/types';
import { validateWorktreeBranchName } from '@shared/worktreeBranchName';
import type { WorktreeCleanupResidue, WorktreeIsolatePrecheck } from '@shared/worktreeIsolate';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { NotifyOptions } from '../../notify';
import type { TrustService } from '../../trust/trustService';
import type { WorktreeError } from '../../worktree/gitRunner';
import type { worktreeService } from '../../worktree/WorktreeService';
import { workspacePathKey } from '../../workspace/workspacePaths';
import type { SessionIsolateChangeCheck } from '../changeTrackerTypes';
import {
  fitHandoverHistoryForWindow,
  prepareFileLevelFork,
  resolveCompactedHistory,
} from '../compactionHistory';
import { removeOmpForkFile } from '../compactionReaders';
import type { SessionAccountRecovery } from '../engineAccountRecovery';
import { resolveAntigravitySlotModelFallback } from '../engineCatalogFacade';
import { asForkSourceable } from '../EngineAdapter';
import { prepareHandoverDocuments } from '../handoverDocuments';
import { recoverInterruptedMessages } from '../historyRecovery';
import { estimateSeedTokens } from '../historySeed';
import type { HostControlState } from '../ir';
import { joinSeed, worktreeIsolateNote } from '../workspaceFacts';
import {
  attachResiduesToError,
  cleanupWorktreeAndReport,
  commitDerivedSession,
} from './sessionCreateTransaction';
import { freezeTurnModelSnapshots } from './sessionPersistenceHelpers';
import {
  copyCustomAcpMetaFields,
  inheritCustomAcpWorktreeTrust,
  revokeCustomAcpWorktreeTrust,
} from './sessionCustomAcpGuards';
import { resolveForkFileLevel } from './sessionForkHelpers';
import type { LiveSession } from './sessionTypes';
import {
  captureWorkspaceIsolateSnapshot,
  evaluateWorktreeIsolatePolicy,
  ineligibleErrorMessage,
  isUnansweredInteraction,
  verifyWorkspaceSnapshotUnchanged,
  type WorkspaceIsolateSnapshot,
} from './worktreeIsolatePolicy';

export interface WorktreeBranchOutHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => AppSettings };
  readonly trust?: Pick<TrustService, 'isTrusted' | 'confirm'> & Partial<Pick<TrustService, 'revoke'>>;
  readonly worktree: Pick<
    typeof worktreeService,
    'create' | 'inspectForIsolate' | 'markOwnership' | 'cleanup'
  > &
    Partial<Pick<typeof worktreeService, 'cleanupWithReport'>>;
  controlState: (s: LiveSession) => HostControlState;
  runWorktreeOp: <T>(
    s: LiveSession,
    actionZh: string,
    actionEn: string,
    fn: () => Promise<T>,
    opts?: { allowPlanAwaiting?: boolean },
  ) => Promise<T>;
  policyOf: (meta: Pick<SessionMeta, 'raceId' | 'sidechat' | 'derivedKind'>) => SessionPolicy;
  effectiveWorkspaceRoots: (meta: SessionMeta) => string[];
  inspectChangesForIsolate: (
    sessionId: string,
    primaryRoot: string,
    extraRoots?: readonly string[],
  ) => Promise<SessionIsolateChangeCheck>;
  mapRootToWorktree: (wt: SessionWorktree, root: string) => string;
  mapWorkspaceToWorktreeStrict?: (
    wt: SessionWorktree,
    roots: readonly string[],
    activeCwd: string,
  ) => { mappedRoots: string[]; mappedCwd: string };
  createWorktreeError: (
    code: WorktreeError['code'],
    message: string,
    residues?: readonly WorktreeCleanupResidue[],
  ) => Error;
  nextId: () => string;
  getMessages: (sessionId: string) => UnifiedMessage[];
  hydrateUnfinishedSubagents?: (sessionId: string, messages: readonly UnifiedMessage[]) => UnifiedMessage[];
  saveMessages: (
    sessionId: string,
    messages: UnifiedMessage[],
    opts?: { copyTranscriptsFrom?: string; skipUsageCache?: boolean },
  ) => Promise<void>;
  deleteMessages?: (sessionId: string) => Promise<void>;
  dropUsageRowCacheEntry?: (sessionId: string) => void;
  removeSeedFile?: (sessionId: string) => void;
  appendSystemNote: (sessionId: string, note: UnifiedMessage) => Promise<void>;
  currentModelFor: (sessionId: string) => string;
  usageSnapshotFor: (sessionId: string) => { used: number; size: number } | undefined;
  replaySeedBudgetFor: (sessionId: string) => Promise<number>;
  forkWindowFor: (engine: EngineId, modelId: string, persisted?: number, codexProviderId?: string) => Promise<number | undefined>;
  supportsRuntimeFork: (engine: EngineId) => boolean;
  ensureRuntime: (s: LiveSession) => Promise<void>;
  resolveInheritedAntigravitySlot: (
    srcMeta: Pick<SessionMeta, 'engine' | 'antigravityAccountSlot' | 'modelId'>,
    targetEngine: EngineId,
    targetModel?: string,
  ) => { slot: SessionMeta['antigravityAccountSlot']; changed: boolean };
  inheritedBranchTitle: (meta: SessionMeta) => string;
  agyRecovery?: Partial<Pick<SessionAccountRecovery, 'isSlotModelUnavailable' | 'clampEffortForSlot'>>;
  resolveModelContextWindow: (engine: EngineId, modelId: string, codexProviderId?: string) => Promise<number | undefined>;
  persistMetas: () => void;
  persistMetasOrThrow?: () => Promise<void>;
  notifyMetasChanged: () => void;
  notify?: (opts: NotifyOptions) => void;
  prompt: (
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    userMessageId?: string,
    origin?: PromptOrigin,
    userMsgExtras?: { displayText?: string },
    ack?: 'dispatch',
  ) => Promise<PromptDeliveryResult>;
  markPlanImplemented: (sessionId: string, messageId: string) => Promise<boolean>;
  forward: (sessionId: string, event: EngineEvent) => void;
  close: (sessionId: string) => Promise<void>;
  /** 可选单测接缝：未注入时默认走 compactionHistory.prepareFileLevelFork。 */
  prepareFileLevelFork?: typeof prepareFileLevelFork;
}

export type WorktreeBranchToWorktreeOptions = WorktreeBranchToWorktreeRequest & {
  exitPlanMode?: boolean;
  forPlan?: boolean;
  planRequestId?: string;
};

export function evaluateWorktreeIsolateEligibility(
  host: WorktreeBranchOutHost,
  sessionId: string,
  opts?: {
    forPlan?: boolean;
    planRequestId?: string;
    assumeWorktreeOpHeld?: boolean;
    snapshot?: WorkspaceIsolateSnapshot;
  },
): Promise<WorktreeIsolatePrecheck> {
  return evaluateWorktreeIsolatePolicy(host, sessionId, opts);
}

interface PreparedBranchHandover {
  readonly history: UnifiedMessage[];
  readonly branchModel: string;
  readonly branchEffort: SessionMeta['effort'];
  readonly inheritedSlot: SessionMeta['antigravityAccountSlot'];
  readonly engineSessionId?: string;
  readonly createdOmpForkFile?: string;
  readonly forkPendingFromId?: string;
  readonly forkPendingLastTurnId?: string;
  readonly contextSeed?: string;
  readonly isTextHandover: boolean;
  readonly branchSeedTokens?: number;
  readonly contextWindow?: number;
}

function fallbackStrictMap(
  host: WorktreeBranchOutHost,
  wt: SessionWorktree,
  roots: readonly string[],
  activeCwd: string,
): { mappedRoots: string[]; mappedCwd: string } {
  const mappedRoots: string[] = [];
  const seenMapped = new Set<string>();
  const seenInput = new Set<string>();
  for (const root of roots) {
    const mapped = host.mapRootToWorktree(wt, root);
    if (workspacePathKey(mapped) === workspacePathKey(root)) {
      throw host.createWorktreeError('NOT_GIT', root);
    }
    mappedRoots.push(mapped);
    seenInput.add(workspacePathKey(root));
    seenMapped.add(workspacePathKey(mapped));
  }
  if (seenMapped.size !== seenInput.size) {
    throw host.createWorktreeError('CREATE_FAILED', 'mapped workspace roots collapsed');
  }
  const mappedCwd = host.mapRootToWorktree(wt, activeCwd);
  if (workspacePathKey(mappedCwd) === workspacePathKey(activeCwd)) {
    throw host.createWorktreeError('NOT_GIT', activeCwd);
  }
  return { mappedRoots, mappedCwd };
}

async function prepareBranchHandover(
  host: WorktreeBranchOutHost,
  src: LiveSession,
  newCwd: string,
  opts: { forceSeedOnly: boolean; extraSeedText?: string; childSessionId?: string },
): Promise<PreparedBranchHandover> {
  const engine = src.meta.engine;
  const inheritedSlot = host.resolveInheritedAntigravitySlot(src.meta, engine, src.meta.modelId);
  let branchFallback: ReturnType<typeof resolveAntigravitySlotModelFallback>;
  if (antigravityAccountPoolSupported(engine) && inheritedSlot.slot !== undefined && src.meta.modelId) {
    const cliPath = host.settings.get().antigravityCliPath;
    branchFallback = resolveAntigravitySlotModelFallback({
      cliPath,
      targetSlot: inheritedSlot.slot,
      modelId: src.meta.modelId,
      effort: src.meta.effort,
      preferredModelId: host.settings.get().engineDefaults?.[engine]?.modelId,
      isSlotModelUnavailable: host.agyRecovery?.isSlotModelUnavailable
        ? (target, model) => host.agyRecovery!.isSlotModelUnavailable!(target, model)
        : undefined,
    });
  }
  const branchModel = branchFallback?.toModelId ?? src.meta.modelId;
  const rawBranchEffort = branchFallback?.toEffort ?? src.meta.effort;
  const branchEffort =
    antigravityAccountPoolSupported(engine) && inheritedSlot.slot !== undefined && rawBranchEffort
      ? (host.agyRecovery?.clampEffortForSlot?.(inheritedSlot.slot, branchModel, rawBranchEffort) ?? rawBranchEffort)
      : rawBranchEffort;

  const rawHistory = freezeTurnModelSnapshots(host.getMessages(src.meta.id), branchModel);
  const history = recoverInterruptedMessages(rawHistory, { mode: 'handover' });
  const historyRecovered = history !== rawHistory;

  const manifestSafe = Boolean(ENGINE_MANIFESTS[engine]?.worktreeForkNativeCwdSafe);
  const forceSeedOnly =
    opts.forceSeedOnly ||
    !manifestSafe ||
    inheritedSlot.changed ||
    historyRecovered ||
    Boolean(src.meta.contextSeed);

  let fileFork: ReturnType<typeof prepareFileLevelFork> | undefined;
  let lazyFork: { threadId: string; lastTurnId?: string } | null = null;

  const fileForkFn = host.prepareFileLevelFork ?? prepareFileLevelFork;
  const rawFileFork = resolveForkFileLevel(
    src.meta,
    newCwd,
    host.usageSnapshotFor(src.meta.id),
    {
      seedOnly: forceSeedOnly,
      sourceCompacting: host.controlState(src).compacting,
      slotChanged: inheritedSlot.changed,
      runtimeEnsureFailed: false,
      allowTrimmedFork: !opts.forceSeedOnly && manifestSafe,
    },
    fileForkFn,
  );
  if (rawFileFork) {
    // P1-3：lazy fork (--resume <id> --fork-session) 只在原 cwd 项目目录有效，跨 worktree cwd 找不到源会话文件；
    // 只有真正把会话文件复制到新 cwd 项目的 file fork（claudeForkKind === 'file' 等）才能免文本 seed。
    fileFork = rawFileFork.claudeForkKind === 'lazy' ? undefined : rawFileFork;
    const hasFileFork = Boolean(fileFork?.engineSessionId || fileFork?.forkPendingFromId);
    const hasForkableHistory = history.length > 0 || Boolean(src.meta.engineSessionId);
    if (!forceSeedOnly && !rawFileFork.parentOverflowing && rawFileFork.claudeForkKind !== 'lazy' && !hasFileFork) {
      // P2-2：无历史且无 engineSessionId 且无活跃 adapter 时，不冷启引擎子进程空查 forkSource。
      if (!src.adapter && hasForkableHistory && host.supportsRuntimeFork(engine)) {
        await host.ensureRuntime(src).catch((err) => {
          log.warn(
            'worktree',
            'ensureRuntime failed during branch out; degrading to seed handover',
            { sessionId: src.meta.id, engine },
            err instanceof Error ? err : undefined,
          );
        });
      }
      // 严禁调用 asForkable(src.adapter)?.fork()：部分引擎原生 `:fork` 不接受新 cwd 参数（P0-2）。
      const forkSourceable = asForkSourceable(src.adapter);
      if (forkSourceable) {
        lazyFork = await forkSourceable.forkSource().catch(() => null);
      }
    }
  }
  const createdOmpForkFile = fileFork?.ompForkFile && fileFork.engineSessionId ? fileFork.engineSessionId : undefined;

  const hasNativeHandover = Boolean(
    fileFork?.engineSessionId || fileFork?.forkPendingFromId || lazyFork?.threadId,
  );
  const isTextHandover = !hasNativeHandover;

  let forkWindow: number | undefined;
  let seedText: string | undefined;
  if (isTextHandover) {
    const effectiveHistory = (
      await resolveCompactedHistory(src.meta, history, (sid) => host.sessions.get(sid)?.meta)
    ).messages;
    forkWindow = await host.forkWindowFor(engine, branchModel, src.meta.contextWindow, src.meta.codexProviderId);
    const seedSource = host.hydrateUnfinishedSubagents
      ? host.hydrateUnfinishedSubagents(src.meta.id, effectiveHistory)
      : effectiveHistory;
    const preparedDocs = (await prepareHandoverDocuments(seedSource, new Set())).messages;
    const forkIdentity =
      opts.childSessionId && opts.childSessionId !== src.meta.id
        ? { currentSessionId: opts.childSessionId, parentSessionId: src.meta.id }
        : undefined;
    const { stats } = fitHandoverHistoryForWindow(
      preparedDocs,
      forkWindow,
      engine,
      opts.extraSeedText || forkIdentity
        ? {
            ...(opts.extraSeedText ? { extraText: opts.extraSeedText } : {}),
            ...(forkIdentity ? { forkIdentity } : {}),
          }
        : undefined,
    );
    if (stats.text) seedText = stats.text;
  }

  const contextWindow = branchFallback
    ? ((await host.resolveModelContextWindow(engine, branchModel, src.meta.codexProviderId)) ?? forkWindow ?? src.meta.contextWindow)
    : (src.meta.contextWindow ?? forkWindow);

  return {
    history,
    branchModel,
    branchEffort,
    inheritedSlot: inheritedSlot.slot,
    engineSessionId: fileFork?.engineSessionId,
    createdOmpForkFile,
    forkPendingFromId: fileFork?.forkPendingFromId ?? lazyFork?.threadId,
    forkPendingLastTurnId: lazyFork?.lastTurnId,
    contextSeed: seedText,
    isTextHandover,
    ...(seedText ? { branchSeedTokens: estimateSeedTokens(seedText) } : {}),
    contextWindow,
  };
}

function makeCleanupWithReport(host: WorktreeBranchOutHost) {
  return async (wt: SessionWorktree): Promise<{ residues: WorktreeCleanupResidue[] }> => {
    if (host.worktree.cleanupWithReport) {
      return host.worktree.cleanupWithReport(wt);
    }
    await host.worktree.cleanup(wt);
    return { residues: [] };
  };
}

async function throwWithCleanup(
  host: WorktreeBranchOutHost,
  childId: string,
  worktree: SessionWorktree,
  err: unknown,
): Promise<never> {
  const residues = await cleanupWorktreeAndReport(
    { cleanupWithReport: makeCleanupWithReport(host), notify: host.notify },
    childId,
    worktree,
  );
  if (residues.length > 0) {
    throw attachResiduesToError(err, residues, host.createWorktreeError);
  }
  throw err;
}

function throwIneligible(host: WorktreeBranchOutHost, pre: WorktreeIsolatePrecheck): never {
  throw host.createWorktreeError(
    'INELIGIBLE',
    `${pre.reason ?? 'not-eligible'}: ${ineligibleErrorMessage(pre)}`,
  );
}

async function branchSessionToWorktreeLocked(
  host: WorktreeBranchOutHost,
  src: LiveSession,
  req: WorktreeBranchToWorktreeOptions,
): Promise<WorktreeBranchToWorktreeResult> {
  const snapshot = captureWorkspaceIsolateSnapshot(src.meta, host.effectiveWorkspaceRoots);
  const pre = await evaluateWorktreeIsolateEligibility(host, req.sessionId, {
    forPlan: req.forPlan,
    planRequestId: req.planRequestId,
    assumeWorktreeOpHeld: true,
    ...(snapshot ? { snapshot } : {}),
  });
  if (!pre.eligible) {
    throwIneligible(host, pre);
  }
  if (!snapshot) {
    throwIneligible(host, {
      eligible: false,
      reason: 'not-eligible',
      changedCount: 0,
      nonGitFolders: [],
      baseBranches: [],
      sourceDirtyCount: 0,
    });
  }

  let customBranch = '';
  if (req.branchName !== undefined) {
    const checked = validateWorktreeBranchName(req.branchName);
    if (!checked.ok) {
      throw host.createWorktreeError('INVALID_BRANCH', checked.code);
    }
    customBranch = checked.normalized;
  }

  verifyWorkspaceSnapshotUnchanged(
    src.meta,
    host.effectiveWorkspaceRoots,
    snapshot,
    host.createWorktreeError,
  );

  const created = await host.worktree.create(
    [...snapshot.roots],
    src.meta.engine,
    customBranch || undefined,
    {
      ...(customBranch ? { exactBranch: true, pathStyle: 'custom-slug' as const } : { pathStyle: 'legacy' as const }),
      requireAllGit: true,
      nonGitPolicy: 'reject',
      cleanlinessPolicy: snapshot.roots.length > 1 ? 'require-clean-verified' : 'any',
    },
  );

  const childId = host.nextId();
  let strictMap: { mappedRoots: string[]; mappedCwd: string };
  try {
    strictMap = host.mapWorkspaceToWorktreeStrict
      ? host.mapWorkspaceToWorktreeStrict(created.worktree, snapshot.roots, snapshot.activeCwd)
      : fallbackStrictMap(host, created.worktree, snapshot.roots, snapshot.activeCwd);
  } catch (err) {
    return throwWithCleanup(host, childId, created.worktree, err);
  }

  let handover: PreparedBranchHandover | undefined;
  let isolateNote: string;
  try {
    await host.worktree
      .markOwnership(created.worktree, { sessionId: childId, engine: src.meta.engine })
      .catch((err) => {
        log.warn(
          'worktree',
          'ownership mark failed on isolate branch',
          { sessionId: childId, branch: created.worktree.branch },
          err instanceof Error ? err : undefined,
        );
      });

    isolateNote = worktreeIsolateNote(
      created.worktree.branch,
      strictMap.mappedCwd,
      snapshot.roots,
      strictMap.mappedRoots,
    );
    handover = await prepareBranchHandover(host, src, strictMap.mappedCwd, {
      forceSeedOnly: Boolean(req.exitPlanMode || req.forPlan),
      extraSeedText: isolateNote,
      childSessionId: childId,
    });

    verifyWorkspaceSnapshotUnchanged(
      src.meta,
      host.effectiveWorkspaceRoots,
      snapshot,
      host.createWorktreeError,
    );
  } catch (err) {
    if (handover?.createdOmpForkFile) {
      await removeOmpForkFile(handover.createdOmpForkFile).catch(() => undefined);
    }
    return throwWithCleanup(host, childId, created.worktree, err);
  }

  const contextSeed = joinSeed(handover.contextSeed, isolateNote);
  const finalBranchSeedTokens =
    handover.isTextHandover && contextSeed
      ? estimateSeedTokens(contextSeed)
      : handover.branchSeedTokens;
  const forkAnchor = [...handover.history].reverse().find((m) => m.kind === 'user') as
    | { id: string; text: string }
    | undefined;
  const now = Date.now();
  const planMode = req.exitPlanMode
    ? false
    : planModeSupported(src.meta.engine, src.meta.agentPreset)
      ? src.meta.planMode
      : false;

  const childMeta: SessionMeta = {
    id: childId,
    parentId: src.meta.id,
    engine: src.meta.engine,
    antigravityAccountSlot: handover.inheritedSlot,
    ...(engineSupportsSessionProviderSwitch(src.meta.engine) && src.meta.codexProviderId?.trim()
      ? { codexProviderId: src.meta.codexProviderId.trim() }
      : {}),
    ...copyCustomAcpMetaFields(src.meta),
    cwd: strictMap.mappedCwd,
    chatMode: src.meta.chatMode,
    workspaceId: snapshot.workspaceId,
    workspaceRoots: strictMap.mappedRoots,
    worktree: created.worktree,
    modelId: handover.branchModel,
    effort: handover.branchEffort,
    agentPreset: src.meta.agentPreset,
    subagentOverrides: src.meta.subagentOverrides,
    permissionMode: normalizePermissionMode(src.meta.engine, src.meta.permissionMode),
    planMode,
    engineSessionId: handover.engineSessionId,
    forkPendingFromId: handover.forkPendingFromId,
    forkPendingLastTurnId: handover.forkPendingLastTurnId,
    title: host.inheritedBranchTitle(src.meta),
    contextSeed,
    ...(handover.isTextHandover ? { contextSeedIsHandover: true as const } : {}),
    ...(finalBranchSeedTokens !== undefined ? { branchSeedTokens: finalBranchSeedTokens } : {}),
    forkSeedCount: handover.history.length,
    forkAnchorId: forkAnchor?.id,
    forkAnchorText: forkAnchor?.text.replace(/\s+/g, ' ').trim().slice(0, 60) || undefined,
    contextWindow: handover.contextWindow,
    status: 'closed',
    createdAt: now,
    updatedAt: now,
    pinned: false,
    locked: false,
  };

  const noteLines = [
    L(
      `⎇ 已基于原对话创建隔离 Worktree 会话（分支 ${created.worktree.branch}）`,
      `⎇ Created isolated worktree session from the original conversation (branch ${created.worktree.branch})`,
    ),
    ...(pre.externalChangedCount && pre.externalChangedCount > 0
      ? [
          L(
            `本会话另有 ${pre.externalChangedCount} 个工作区外文件改动，不受隔离区影响。`,
            `${pre.externalChangedCount} file change(s) outside the workspace are not affected by worktree isolation.`,
          ),
        ]
      : []),
    ...created.warnings.map((w) => `⚠ ${w}`),
  ];
  const creationNote: UnifiedMessage = {
    kind: 'system',
    id: randomUUID(),
    turnId: -1,
    text: noteLines.join('\n'),
    createdAt: Date.now(),
  };

  const addedTrustGrants =
    isCustomAcpEngine(src.meta.engine) && host.trust
      ? await inheritCustomAcpWorktreeTrust({
          engine: src.meta.engine,
          profileId: src.meta.customAcpEngineId,
          worktree: created.worktree,
          sourcePaths: [snapshot.activeCwd, ...snapshot.roots],
          mapSourceToTarget: (r) => host.mapRootToWorktree(created.worktree, r),
          isTrusted: (eng, root, pid) => host.trust!.isTrusted(eng, root, pid),
          confirm: (eng, root, pid) => host.trust!.confirm(eng, root, pid),
        })
      : [];

  try {
    await commitDerivedSession(
      {
        sessions: host.sessions,
        saveMessages: host.saveMessages,
        deleteMessages: host.deleteMessages,
        dropUsageRowCacheEntry: host.dropUsageRowCacheEntry,
        removeSeedFile: host.removeSeedFile,
        persistMetas: host.persistMetas,
        persistMetasOrThrow: host.persistMetasOrThrow,
        notifyMetasChanged: host.notifyMetasChanged,
        cleanupWithReport: makeCleanupWithReport(host),
        createWorktreeError: host.createWorktreeError,
        notify: host.notify,
      },
      {
        childId,
        liveSession: {
          meta: childMeta,
          adapter: undefined,
          adapterEpoch: 0,
          adapterLastUsedAt: now,
          bgAlive: 0,
          bgPending: 0,
        },
        messages: [...handover.history, creationNote],
        copyTranscriptsFrom: src.meta.id,
        worktree: created.worktree,
      },
    );
  } catch (err) {
    if (handover.createdOmpForkFile) {
      await removeOmpForkFile(handover.createdOmpForkFile).catch(() => undefined);
    }
    await revokeCustomAcpWorktreeTrust(
      addedTrustGrants,
      host.trust?.revoke ? (eng, root, pid) => host.trust!.revoke!(eng, root, pid) : undefined,
    );
    throw err;
  }

  log.info('worktree', 'session branched to isolated worktree', {
    sourceSessionId: src.meta.id,
    childSessionId: childId,
    branch: created.worktree.branch,
    textHandover: handover.isTextHandover,
    warnings: created.warnings.length,
  });

  return { meta: { ...childMeta }, warnings: created.warnings };
}

export async function branchSessionToWorktree(
  host: WorktreeBranchOutHost,
  req: WorktreeBranchToWorktreeOptions,
): Promise<WorktreeBranchToWorktreeResult> {
  const src = host.sessions.get(req.sessionId);
  if (!src) {
    const missingPre = await evaluateWorktreeIsolateEligibility(host, req.sessionId, {
      forPlan: req.forPlan,
      planRequestId: req.planRequestId,
    });
    throwIneligible(host, missingPre);
  }

  return host.runWorktreeOp(
    src,
    '派生隔离工作区',
    'branching to an isolated worktree',
    () => branchSessionToWorktreeLocked(host, src, req),
    { allowPlanAwaiting: req.forPlan === true },
  );
}

export async function implementPlanInWorktree(
  host: WorktreeBranchOutHost,
  req: WorktreeImplementPlanRequest,
): Promise<WorktreeImplementPlanResult> {
  const src = host.sessions.get(req.sessionId);
  if (!src) {
    const missingPre = await evaluateWorktreeIsolateEligibility(host, req.sessionId, {
      forPlan: true,
      planRequestId: req.planRequestId,
    });
    throwIneligible(host, missingPre);
  }

  // P0-4：用单次 runWorktreeOp 持锁贯穿「派生子会话 → 冷启并派发首轮实施 → 双侧标已实施 → 收口源会话」，
  // 防止 prompt 异步冷启窗口被并发派生/审批/消息重入。
  return host.runWorktreeOp(
    src,
    '在隔离工作区实施计划',
    'implementing plan in isolated worktree',
    async () => {
      let childMeta: SessionMeta;
      let warnings: string[];
      if (req.resumeChildSessionId) {
        const existingChild = host.sessions.get(req.resumeChildSessionId);
        if (
          !existingChild ||
          existingChild.meta.parentId !== req.sessionId ||
          !existingChild.meta.worktree ||
          existingChild.meta.engine !== src.meta.engine
        ) {
          throw host.createWorktreeError(
            'INELIGIBLE',
            'resumeChildSessionId does not match an isolated child session of this source session',
          );
        }
        childMeta = existingChild.meta;
        warnings = [];
      } else {
        const branched = await branchSessionToWorktreeLocked(host, src, {
          sessionId: req.sessionId,
          exitPlanMode: true,
          forPlan: true,
          planRequestId: req.planRequestId,
        });
        childMeta = branched.meta;
        warnings = branched.warnings;
      }

      const implementPrompt = L('按上面的计划开始实施吧。', 'Go ahead and implement the plan above.');
      let promptError: string | undefined;
      try {
        const delivery = await host.prompt(
          childMeta.id,
          implementPrompt,
          undefined,
          undefined,
          host.nextId(),
          undefined,
          undefined,
          'dispatch',
        );
        if (!delivery.delivered) {
          promptError = delivery.reason ?? 'not_delivered';
        }
      } catch (err) {
        promptError = err instanceof Error ? err.message : String(err);
      }

      if (promptError !== undefined) {
        log.warn('worktree', 'implement plan prompt dispatch failed after child created', {
          sourceSessionId: req.sessionId,
          childSessionId: childMeta.id,
          resumed: Boolean(req.resumeChildSessionId),
          error: promptError,
        });
        const freshChild = host.sessions.get(childMeta.id)?.meta ?? childMeta;
        return {
          meta: { ...freshChild },
          warnings,
          stage: 'prompt-failed',
          promptError,
        };
      }

      const sourceMessages = host.getMessages(req.sessionId);
      const resolveIds = new Set<string>();
      if (req.planRequestId) resolveIds.add(req.planRequestId);
      for (const m of sourceMessages) {
        if (isUnansweredInteraction(m) && m.requestId) {
          resolveIds.add(m.requestId);
        }
        if (m.kind === 'text' && m.planDoc && !m.planImplemented && m.planExitRequestId) {
          resolveIds.add(m.planExitRequestId);
        }
      }

      // 绝不向源引擎调用 answerPermission（会唤醒源引擎继续写源目录）；只对本地待批卡做视觉折叠。
      // 先在 src 仍驻留 MessageStore 时转发权限折叠与 closed 状态，再落盘 markPlanImplemented，
      // 这样 session.planImplemented 触发远端 session.invalidate 时快照已含完整折叠态，且避免 close 后重载。
      for (const requestId of resolveIds) {
        host.forward(req.sessionId, { type: 'permission.resolved', requestId });
      }
      host.forward(req.sessionId, { type: 'session.status', status: 'closed' });

      const targetPlanMessageId =
        req.messageId ?? [...sourceMessages].reverse().find((m) => m.kind === 'text' && m.planDoc && !m.planImplemented)?.id;
      if (targetPlanMessageId) {
        await host.markPlanImplemented(req.sessionId, targetPlanMessageId).catch((err) => {
          log.warn(
            'worktree',
            'markPlanImplemented failed on source session',
            { sessionId: req.sessionId, messageId: targetPlanMessageId },
            err instanceof Error ? err : undefined,
          );
        });
        await host.markPlanImplemented(childMeta.id, targetPlanMessageId).catch((err) => {
          log.warn(
            'worktree',
            'markPlanImplemented failed on child session',
            { sessionId: childMeta.id, messageId: targetPlanMessageId },
            err instanceof Error ? err : undefined,
          );
        });
      }

      await host.close(req.sessionId).catch((err) => {
        log.warn(
          'worktree',
          'failed to close source session after plan implement in worktree',
          { sessionId: req.sessionId },
          err instanceof Error ? err : undefined,
        );
      });
      host.notifyMetasChanged();

      const freshChild = host.sessions.get(childMeta.id)?.meta ?? childMeta;
      return {
        meta: { ...freshChild },
        warnings,
        stage: 'dispatched',
      };
    },
    { allowPlanAwaiting: true },
  );
}
