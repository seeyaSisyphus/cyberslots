/**
 * worktreeBranchOut — 普通工作区会话（含 Plan 审批挂起态）派生独立隔离 Git Worktree 会话的垂直切片。
 *
 * 硬约束：
 *  - 严禁 import SessionManager 或具体引擎模块（D10），严禁出现引擎名字符串字面量比较；
 *  - 一切引擎分流只认 `ENGINE_MANIFESTS[engine].worktreeForkNativeCwdSafe`，
 *    原生通道只允许经过验证带新 cwd 的 fileFork 与 forkSourceable（绝不调用 forkable.fork()）；
 *  - 严禁向源会话引擎调用 `answerPermission`，Plan 实施分阶段兜底（prompt-failed 保子不丢）；
 *  - 所有日志经 `log.*`（scope `'worktree'`）。
 */

import { randomUUID } from 'node:crypto';

import { antigravityAccountPoolSupported } from '@shared/antigravity';
import { engineSupportsSessionProviderSwitch } from '@shared/codexProvider';
import { ENGINE_MANIFESTS } from '@shared/engines';
import type {
  WorktreeBranchToWorktreeRequest,
  WorktreeBranchToWorktreeResult,
  WorktreeImplementPlanRequest,
  WorktreeImplementPlanResult,
} from '@shared/ipc';
import { normalizePermissionMode } from '@shared/permissionModes';
import { isPlanReviewSurface } from '@shared/planAnnotation';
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
import type { WorktreeIsolateIneligibleReason, WorktreeIsolatePrecheck } from '@shared/worktreeIsolate';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { SessionIsolateChangeCheck } from '../changeTrackerTypes';
import {
  fitHandoverHistoryForWindow,
  prepareFileLevelFork,
  resolveCompactedHistory,
  serializeHandoverHistory,
} from '../compactionHistory';
import type { SessionAccountRecovery } from '../engineAccountRecovery';
import { resolveAntigravitySlotModelFallback } from '../engineCatalogFacade';
import { asForkSourceable } from '../EngineAdapter';
import { prepareHandoverDocuments } from '../handoverDocuments';
import { recoverInterruptedMessages } from '../historyRecovery';
import { estimateSeedTokens } from '../historySeed';
import { evaluateHostControlCommand, type HostControlState } from '../ir';
import type { WorktreeError } from '../../worktree/gitRunner';
import type { worktreeService } from '../../worktree/WorktreeService';
import { joinSeed, worktreeIsolateNote } from '../workspaceFacts';
import { freezeTurnModelSnapshots } from './sessionPersistenceHelpers';
import type { LiveSession } from './sessionTypes';

export interface WorktreeBranchOutHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => AppSettings };
  readonly worktree: Pick<
    typeof worktreeService,
    'create' | 'inspectForIsolate' | 'markOwnership' | 'cleanup'
  >;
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
  inspectChangesForIsolate: (sessionId: string, root: string) => Promise<SessionIsolateChangeCheck>;
  mapRootToWorktree: (wt: SessionWorktree, root: string) => string;
  createWorktreeError: (code: WorktreeError['code'], message: string) => Error;
  nextId: () => string;
  getMessages: (sessionId: string) => UnifiedMessage[];
  hydrateUnfinishedSubagents?: (sessionId: string, messages: readonly UnifiedMessage[]) => UnifiedMessage[];
  saveMessages: (sessionId: string, messages: UnifiedMessage[], opts?: { copyTranscriptsFrom?: string }) => Promise<void>;
  deleteMessages?: (sessionId: string) => Promise<void>;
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
  notifyMetasChanged: () => void;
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

type InteractionCard = Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }>;

function isUnansweredInteraction(m: UnifiedMessage): m is InteractionCard {
  if (m.kind !== 'permission' && m.kind !== 'ask_user') return false;
  if (m.answeredOptionId !== undefined || m.resolvedAt !== undefined) return false;
  if (m.kind === 'ask_user' && m.answeredOptionIds !== undefined) return false;
  return true;
}

function rejectPrecheck(
  sessionId: string,
  reason: WorktreeIsolateIneligibleReason,
  extra?: Partial<WorktreeIsolatePrecheck>,
): WorktreeIsolatePrecheck {
  const result: WorktreeIsolatePrecheck = {
    eligible: false,
    reason,
    changedCount: extra?.changedCount ?? 0,
    ...(extra?.externalChangedCount && extra.externalChangedCount > 0
      ? { externalChangedCount: extra.externalChangedCount }
      : {}),
    nonGitFolders: extra?.nonGitFolders ?? [],
    baseBranches: extra?.baseBranches ?? [],
    sourceDirtyCount: extra?.sourceDirtyCount ?? 0,
    ...(extra?.shadowRefusal ? { shadowRefusal: extra.shadowRefusal } : {}),
  };
  log.debug('worktree', 'isolate precheck', {
    sessionId,
    eligible: false,
    reason,
    changedCount: result.changedCount,
    ...(result.externalChangedCount ? { externalChangedCount: result.externalChangedCount } : {}),
    sourceDirtyCount: result.sourceDirtyCount,
  });
  return result;
}

function ineligibleErrorMessage(pre: WorktreeIsolatePrecheck): string {
  switch (pre.reason) {
    case 'archived':
      return L(
        '已归档会话无法派生隔离 Worktree（archived）',
        'Archived sessions cannot branch to an isolated worktree (archived)',
      );
    case 'busy':
      return L(
        '会话有正在执行或未决的交互，完成后再派生隔离 Worktree（busy）',
        'Session is busy or awaiting non-plan interaction — finish before branching to a worktree (busy)',
      );
    case 'multi-root-unverifiable':
      return L(
        '多目录工作区仅在确认所有目录均无未提交改动时可派生隔离 Worktree，请先提交或还原改动后重试（multi-root-unverifiable）',
        'Multi-root workspaces can branch only when every folder is verified free of uncommitted changes; commit or revert changes and retry (multi-root-unverifiable)',
      );
    case 'not-git':
      return L(
        '当前目录不是 Git 仓库，无法创建隔离 Worktree（not-git）',
        'Current workspace is not a Git repository (not-git)',
      );
    case 'shadow-unavailable':
      return L(
        '影子变更检查不可用，无法确认源目录未被本会话修改（shadow-unavailable）',
        'Shadow change tracking is unavailable to verify cleanliness (shadow-unavailable)',
      );
    case 'has-changes':
      return L(
        `当前会话有 ${pre.changedCount} 个未提交的文件改动，请先提交（commit）后再派生隔离 Worktree（has-changes）`,
        `Session has ${pre.changedCount} uncommitted file change(s); commit them before branching to a worktree (has-changes)`,
      );
    case 'not-eligible':
    default:
      return L(
        '当前会话不满足派生隔离 Worktree 的条件（not-eligible）',
        'Session is not eligible to branch into an isolated worktree (not-eligible)',
      );
  }
}

export async function evaluateWorktreeIsolateEligibility(
  host: WorktreeBranchOutHost,
  sessionId: string,
  opts?: { forPlan?: boolean; planRequestId?: string; assumeWorktreeOpHeld?: boolean },
): Promise<WorktreeIsolatePrecheck> {
  const s = host.sessions.get(sessionId);
  if (
    !s ||
    s.meta.chatMode !== 'work' ||
    s.meta.worktree ||
    s.meta.sidechat ||
    !host.policyOf(s.meta).worktreeMigratable
  ) {
    return rejectPrecheck(sessionId, 'not-eligible');
  }
  if (s.meta.archived) {
    return rejectPrecheck(sessionId, 'archived');
  }

  const command = opts?.forPlan ? 'worktreePlanBranch' : 'worktreeOp';
  const rawControl = host.controlState(s);
  const controlState = opts?.assumeWorktreeOpHeld
    ? { ...rawControl, worktreeBusy: false, dispatching: false }
    : rawControl;
  const decision = evaluateHostControlCommand(controlState, command);
  if (!decision.allowed) {
    return rejectPrecheck(sessionId, 'busy');
  }

  const messages = host.getMessages(sessionId);
  if (opts?.forPlan && s.meta.status === 'awaiting') {
    const unanswered = messages.filter(isUnansweredInteraction);
    const hasBlockingCard = unanswered.some((card) => {
      const matchesReq = Boolean(opts.planRequestId && card.requestId === opts.planRequestId);
      return !matchesReq && !isPlanReviewSurface(card);
    });
    if (hasBlockingCard) {
      return rejectPrecheck(sessionId, 'busy');
    }
  }

  const roots = host.effectiveWorkspaceRoots(s.meta);
  if (roots.length === 0) {
    return rejectPrecheck(sessionId, 'not-git');
  }

  const chk = await host.inspectChangesForIsolate(s.meta.id, roots[0]!);
  if (
    chk.ledgerUnavailable ||
    chk.shadowUnavailable ||
    chk.missingBaselineAfterTurns ||
    chk.unverifiedClosedTurn === true
  ) {
    return rejectPrecheck(sessionId, 'shadow-unavailable', {
      ...(chk.shadowRefusal ? { shadowRefusal: chk.shadowRefusal } : {}),
    });
  }
  if (!chk.hasBaseline && messages.some((m) => m.kind === 'turn_end' || m.kind === 'tool_call')) {
    return rejectPrecheck(sessionId, 'shadow-unavailable', {
      ...(chk.shadowRefusal ? { shadowRefusal: chk.shadowRefusal } : {}),
    });
  }
  if (chk.closedScanPending) {
    return rejectPrecheck(sessionId, 'busy');
  }
  if (opts?.forPlan && s.meta.status === 'awaiting') {
    if (chk.openTurnUnverifiedWrite) {
      return rejectPrecheck(sessionId, 'busy');
    }
  } else if (chk.openTurnPending) {
    return rejectPrecheck(sessionId, 'busy');
  }

  const sessionChangedAbsPaths =
    chk.changedCount > 0 && chk.changedAbsPaths && chk.changedAbsPaths.length > 0
      ? chk.changedAbsPaths
      : undefined;
  const gitInfo = await host.worktree.inspectForIsolate(
    roots,
    sessionChangedAbsPaths ? { sessionChangedAbsPaths } : undefined,
  );
  if (!gitInfo.available || gitInfo.nonGitFolders.length > 0) {
    return rejectPrecheck(sessionId, 'not-git', {
      nonGitFolders: gitInfo.nonGitFolders,
      baseBranches: gitInfo.baseBranches,
      sourceDirtyCount: gitInfo.sourceDirtyCount,
    });
  }
  const externalChangedCount = gitInfo.externalSessionChangedCount ?? 0;
  if (
    roots.length > 1 &&
    (gitInfo.sourceDirtyCheckFailed || chk.changedCount > 0 || gitInfo.sourceDirtyCount > 0)
  ) {
    // 多根先只开放零改动通道：不做跨仓提交态归因；任一根脏或探测失败都 fail-closed。
    return rejectPrecheck(sessionId, 'multi-root-unverifiable', {
      changedCount: Math.max(chk.changedCount, gitInfo.sourceDirtyCount),
      baseBranches: gitInfo.baseBranches,
      sourceDirtyCount: gitInfo.sourceDirtyCount,
      ...(externalChangedCount > 0 ? { externalChangedCount } : {}),
    });
  }
  if (chk.changedCount > 0) {
    if (gitInfo.sessionCommitCheckFailed) {
      return rejectPrecheck(sessionId, 'shadow-unavailable', {
        baseBranches: gitInfo.baseBranches,
        sourceDirtyCount: gitInfo.sourceDirtyCount,
        ...(externalChangedCount > 0 ? { externalChangedCount } : {}),
      });
    }
    let uncommittedCount = chk.changedCount;
    if (sessionChangedAbsPaths && typeof gitInfo.uncommittedSessionChangedCount === 'number') {
      const unresolved = Math.max(0, chk.changedCount - sessionChangedAbsPaths.length);
      uncommittedCount = gitInfo.uncommittedSessionChangedCount + unresolved;
    }
    if (uncommittedCount > 0) {
      return rejectPrecheck(sessionId, 'has-changes', {
        changedCount: uncommittedCount,
        baseBranches: gitInfo.baseBranches,
        sourceDirtyCount: gitInfo.sourceDirtyCount,
        ...(externalChangedCount > 0 ? { externalChangedCount } : {}),
      });
    }
  }

  let rehomeTrimsContext = false;
  const manifest = ENGINE_MANIFESTS[s.meta.engine];
  const willSeedHandover = Boolean(opts?.forPlan || !manifest?.worktreeForkNativeCwdSafe);
  if (willSeedHandover && messages.length > 0) {
    const recovered = recoverInterruptedMessages(
      freezeTurnModelSnapshots(messages, host.currentModelFor(s.meta.id)),
      { mode: 'handover' },
    );
    const effective = (
      await resolveCompactedHistory(s.meta, recovered, (sid) => host.sessions.get(sid)?.meta)
    ).messages;
    const budget = await host.replaySeedBudgetFor(s.meta.id);
    const seedEffective = host.hydrateUnfinishedSubagents
      ? host.hydrateUnfinishedSubagents(s.meta.id, effective)
      : effective;
    const stats = serializeHandoverHistory(seedEffective, budget);
    rehomeTrimsContext = stats.truncated || stats.droppedTurns > 0 || stats.droppedToolOutputs > 0;
  }

  log.debug('worktree', 'isolate precheck', {
    sessionId,
    eligible: true,
    changedCount: 0,
    ...(externalChangedCount > 0 ? { externalChangedCount } : {}),
    sourceDirtyCount: gitInfo.sourceDirtyCount,
  });

  return {
    eligible: true,
    changedCount: 0,
    ...(externalChangedCount > 0 ? { externalChangedCount } : {}),
    nonGitFolders: [],
    baseBranches: gitInfo.baseBranches,
    sourceDirtyCount: gitInfo.sourceDirtyCount,
    ...(rehomeTrimsContext ? { rehomeTrimsContext: true } : {}),
  };
}

interface PreparedBranchHandover {
  readonly history: UnifiedMessage[];
  readonly branchModel: string;
  readonly branchEffort: SessionMeta['effort'];
  readonly inheritedSlot: SessionMeta['antigravityAccountSlot'];
  readonly engineSessionId?: string;
  readonly forkPendingFromId?: string;
  readonly forkPendingLastTurnId?: string;
  readonly contextSeed?: string;
  readonly isTextHandover: boolean;
  readonly branchSeedTokens?: number;
  readonly contextWindow?: number;
}

async function prepareBranchHandover(
  host: WorktreeBranchOutHost,
  src: LiveSession,
  newCwd: string,
  opts: { forceSeedOnly: boolean; extraSeedText?: string },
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

  if (!forceSeedOnly) {
    const fileForkFn = host.prepareFileLevelFork ?? prepareFileLevelFork;
    const rawFileFork = fileForkFn(src.meta, newCwd, host.usageSnapshotFor(src.meta.id));
    // P1-3：lazy fork (--resume <id> --fork-session) 只在原 cwd 项目目录有效，跨 worktree cwd 找不到源会话文件；
    // 只有真正把会话文件复制到新 cwd 项目的 file fork（claudeForkKind === 'file' 等）才能免文本 seed。
    fileFork = rawFileFork.claudeForkKind === 'lazy' ? undefined : rawFileFork;
    const hasFileFork = Boolean(fileFork?.engineSessionId || fileFork?.forkPendingFromId);
    const hasForkableHistory = history.length > 0 || Boolean(src.meta.engineSessionId);
    if (!rawFileFork.parentOverflowing && rawFileFork.claudeForkKind !== 'lazy' && !hasFileFork) {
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
    const { stats } = fitHandoverHistoryForWindow(
      preparedDocs,
      forkWindow,
      engine,
      opts.extraSeedText ? { extraText: opts.extraSeedText } : undefined,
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
    forkPendingFromId: fileFork?.forkPendingFromId ?? lazyFork?.threadId,
    forkPendingLastTurnId: lazyFork?.lastTurnId,
    contextSeed: seedText,
    isTextHandover,
    ...(seedText ? { branchSeedTokens: estimateSeedTokens(seedText) } : {}),
    contextWindow,
  };
}

async function branchSessionToWorktreeLocked(
  host: WorktreeBranchOutHost,
  src: LiveSession,
  req: WorktreeBranchToWorktreeOptions,
): Promise<WorktreeBranchToWorktreeResult> {
  const pre = await evaluateWorktreeIsolateEligibility(host, req.sessionId, {
    forPlan: req.forPlan,
    planRequestId: req.planRequestId,
    assumeWorktreeOpHeld: true,
  });
  if (!pre.eligible) {
    throw new Error(ineligibleErrorMessage(pre));
  }

  let customBranch = '';
  if (req.branchName !== undefined) {
    const checked = validateWorktreeBranchName(req.branchName);
    if (!checked.ok) {
      throw host.createWorktreeError('INVALID_BRANCH', checked.code);
    }
    customBranch = checked.normalized;
  }

  const roots = host.effectiveWorkspaceRoots(src.meta);
  const created = await host.worktree.create(
    roots,
    src.meta.engine,
    customBranch || undefined,
    customBranch
      ? { exactBranch: true, pathStyle: 'custom-slug' }
      : { pathStyle: 'legacy' },
  );

  let childAdded = false;
  const childId = host.nextId();
  try {
    const newCwd = host.mapRootToWorktree(created.worktree, src.meta.cwd);
    const newRoots = src.meta.workspaceRoots
      ? src.meta.workspaceRoots.map((r) => host.mapRootToWorktree(created.worktree, r))
      : [newCwd];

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

    const isolateNote = worktreeIsolateNote(created.worktree.branch, newCwd, roots, newRoots);
    const handover = await prepareBranchHandover(host, src, newCwd, {
      forceSeedOnly: Boolean(req.exitPlanMode || req.forPlan),
      extraSeedText: isolateNote,
    });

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
      cwd: newCwd,
      chatMode: src.meta.chatMode,
      workspaceId: src.meta.workspaceId,
      workspaceRoots: newRoots,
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

    host.sessions.set(childId, {
      meta: childMeta,
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: now,
      bgAlive: 0,
      bgPending: 0,
    });
    childAdded = true;
    host.persistMetas();
    await host.saveMessages(childId, handover.history, { copyTranscriptsFrom: src.meta.id });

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
    await host.appendSystemNote(childId, {
      kind: 'system',
      id: randomUUID(),
      turnId: -1,
      text: noteLines.join('\n'),
      createdAt: Date.now(),
    });
    host.notifyMetasChanged();

    log.info('worktree', 'session branched to isolated worktree', {
      sourceSessionId: src.meta.id,
      childSessionId: childId,
      branch: created.worktree.branch,
      textHandover: handover.isTextHandover,
      warnings: created.warnings.length,
    });

    return { meta: { ...childMeta }, warnings: created.warnings };
  } catch (err) {
    if (childAdded) {
      host.sessions.delete(childId);
      host.persistMetas();
      await host.deleteMessages?.(childId).catch(() => undefined);
    }
    await host.worktree.cleanup(created.worktree).catch(() => undefined);
    throw err;
  }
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
    throw new Error(ineligibleErrorMessage(missingPre));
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
    throw new Error(ineligibleErrorMessage(missingPre));
  }

  // P0-4：用单次 runWorktreeOp 持锁贯穿「派生子会话 → 冷启并派发首轮实施 → 双侧标已实施 → 收口源会话」，
  // 防止 prompt 异步冷启窗口被并发派生/审批/消息重入。
  return host.runWorktreeOp(
    src,
    '在隔离工作区实施计划',
    'implementing plan in isolated worktree',
    async () => {
      const branched = await branchSessionToWorktreeLocked(host, src, {
        sessionId: req.sessionId,
        exitPlanMode: true,
        forPlan: true,
        planRequestId: req.planRequestId,
      });
      const childMeta = branched.meta;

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
          error: promptError,
        });
        const freshChild = host.sessions.get(childMeta.id)?.meta ?? childMeta;
        return {
          meta: { ...freshChild },
          warnings: branched.warnings,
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
        warnings: branched.warnings,
        stage: 'dispatched',
      };
    },
    { allowPlanAwaiting: true },
  );
}
