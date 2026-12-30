/**
 * worktreeIsolatePolicy — 会话中途派生隔离 Worktree 的不可变工作区快照与资格策略域。
 *
 * 硬约束：
 *  - D10 零具体引擎直连、D3/D11 零 feature/remote 依赖；
 *  - 单根沿用已提交核验；多根开放「零仓内改动 + 全源检出 Git 可观测干净」通道（允许纯仓外 Plan 文件）；
 *  - 未来扩展多根已提交归因时仅在此文件新增策略分支，不改写编排器与 UI。
 */

import { ENGINE_MANIFESTS } from '@shared/engines';
import type { SessionPolicy } from '@shared/sessionPolicy';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import type { WorktreeIsolateIneligibleReason, WorktreeIsolatePrecheck } from '@shared/worktreeIsolate';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { canonicalWorkspaceRoot, workspacePathKey } from '../../workspace/workspacePaths';
import type { WorktreeError } from '../../worktree/gitRunner';
import type { InspectWorktreeForIsolateOptions, InspectWorktreeForIsolateResult } from '../../worktree/worktreeIsolateProbe';
import type { SessionIsolateChangeCheck } from '../changeTrackerTypes';
import { resolveCompactedHistory, serializeHandoverForEngine } from '../compactionHistory';
import { recoverInterruptedMessages } from '../historyRecovery';
import { evaluateHostControlCommand, type HostControlState } from '../ir';
import { isPlanReviewSurface } from '@shared/planAnnotation';
import { freezeTurnModelSnapshots } from './sessionPersistenceHelpers';
import { isCustomAcpReadyForWorktreeIsolate } from './sessionCustomAcpGuards';
import type { LiveSession } from './sessionTypes';

export interface WorkspaceIsolateSnapshot {
  readonly roots: readonly string[];
  readonly activeCwd: string;
  readonly workspaceId: string | undefined;
  readonly fingerprint: string;
}

export interface IsolatePolicyHost {
  readonly sessions: Map<string, LiveSession>;
  readonly worktree: {
    inspectForIsolate: (
      folders: string[],
      opts?: Omit<InspectWorktreeForIsolateOptions, 'dirtyFilesFn'>,
    ) => Promise<InspectWorktreeForIsolateResult>;
  };
  controlState: (s: LiveSession) => HostControlState;
  policyOf: (meta: Pick<SessionMeta, 'raceId' | 'sidechat' | 'derivedKind'>) => SessionPolicy;
  effectiveWorkspaceRoots: (meta: SessionMeta) => string[];
  inspectChangesForIsolate: (
    sessionId: string,
    primaryRoot: string,
    extraRoots?: readonly string[],
  ) => Promise<SessionIsolateChangeCheck>;
  getMessages: (sessionId: string) => UnifiedMessage[];
  hydrateUnfinishedSubagents?: (sessionId: string, messages: readonly UnifiedMessage[]) => UnifiedMessage[];
  currentModelFor: (sessionId: string) => string;
  replaySeedBudgetFor: (sessionId: string) => Promise<number>;
}

type InteractionCard = Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }>;

export function isUnansweredInteraction(m: UnifiedMessage): m is InteractionCard {
  if (m.kind !== 'permission' && m.kind !== 'ask_user') return false;
  if (m.answeredOptionId !== undefined || m.resolvedAt !== undefined) return false;
  if (m.kind === 'ask_user' && m.answeredOptionIds !== undefined) return false;
  return true;
}

/** 在锁内一次性冻结规范化工作区根、activeCwd 与有序指纹（旧会话回退 `workspaceId` 时防止二次读取分叉）。 */
export function captureWorkspaceIsolateSnapshot(
  meta: SessionMeta,
  effectiveWorkspaceRoots: (meta: SessionMeta) => string[],
): WorkspaceIsolateSnapshot | null {
  const rawRoots = effectiveWorkspaceRoots(meta);
  if (rawRoots.length === 0 || !meta.cwd) return null;
  const roots: string[] = [];
  for (const r of rawRoots) {
    if (!r) return null;
    try {
      roots.push(canonicalWorkspaceRoot(r));
    } catch {
      return null;
    }
  }
  let activeCwd: string;
  try {
    activeCwd = canonicalWorkspaceRoot(meta.cwd);
  } catch {
    return null;
  }
  const activeKey = workspacePathKey(activeCwd);
  if (!roots.some((r) => workspacePathKey(r) === activeKey)) {
    return null;
  }
  const fingerprint = `${roots.map((r) => workspacePathKey(r)).join('\0')}\u0001${activeKey}\u0001${meta.workspaceId ?? ''}`;
  return {
    roots,
    activeCwd,
    workspaceId: meta.workspaceId,
    fingerprint,
  };
}

/** 复核工作区快照未发生并发漂移（漂移则抛 WORKTREE_WORKSPACE_CHANGED）。 */
export function verifyWorkspaceSnapshotUnchanged(
  meta: SessionMeta,
  effectiveWorkspaceRoots: (meta: SessionMeta) => string[],
  snapshot: WorkspaceIsolateSnapshot,
  createWorktreeError: (code: WorktreeError['code'], message: string) => Error,
): void {
  const current = captureWorkspaceIsolateSnapshot(meta, effectiveWorkspaceRoots);
  if (!current || current.fingerprint !== snapshot.fingerprint) {
    throw createWorktreeError(
      'WORKSPACE_CHANGED',
      L(
        '工作区目录配置在创建过程中已变化，请重试',
        'Workspace folders changed while branching into an isolated worktree; please retry',
      ),
    );
  }
}

export function rejectPrecheck(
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
    ...(extra?.multiRootBlockKind ? { multiRootBlockKind: extra.multiRootBlockKind } : {}),
    ...(extra?.probeFailedFolders?.length ? { probeFailedFolders: extra.probeFailedFolders } : {}),
    ...(extra?.rootCount !== undefined ? { rootCount: extra.rootCount } : {}),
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
    ...(result.multiRootBlockKind ? { multiRootBlockKind: result.multiRootBlockKind } : {}),
    ...(result.externalChangedCount ? { externalChangedCount: result.externalChangedCount } : {}),
    sourceDirtyCount: result.sourceDirtyCount,
  });
  return result;
}

export function ineligibleErrorMessage(pre: WorktreeIsolatePrecheck): string {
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
      if (pre.multiRootBlockKind === 'session-changed') {
        return L(
          '本多目录对话已有工作区内文件改动记录，不支持零改动转入隔离 Worktree（即使已提交也不适用）（multi-root-unverifiable）',
          'This multi-folder conversation already has recorded in-workspace file changes and cannot use zero-change branching even after committing (multi-root-unverifiable)',
        );
      }
      if (pre.multiRootBlockKind === 'source-dirty') {
        const count = pre.sourceDirtyCount || pre.changedCount;
        return L(
          `多目录工作区源目录当前有 ${count} 处未提交改动，清理或提交后即可派生隔离 Worktree（multi-root-unverifiable）`,
          `Source folders in this multi-folder workspace have ${count} uncommitted change(s); clean or commit them before branching (multi-root-unverifiable)`,
        );
      }
      return L(
        '多目录工作区仅在本会话没有工作区内文件改动记录、且所有源目录均无未提交改动时可派生隔离 Worktree（multi-root-unverifiable）',
        'Multi-root workspaces can branch only when the session has no recorded in-workspace file changes and every source folder is verified free of uncommitted changes (multi-root-unverifiable)',
      );
    case 'not-git':
      return L(
        '当前目录不是 Git 仓库，无法创建隔离 Worktree（not-git）',
        'Current workspace is not a Git repository (not-git)',
      );
    case 'git-probe-failed':
      return L(
        'Git 仓库状态探测失败，无法确认工作区是否干净，请重试（git-probe-failed）',
        'Failed to probe Git status; cannot verify workspace cleanliness. Please retry (git-probe-failed)',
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

export async function evaluateWorktreeIsolatePolicy(
  host: IsolatePolicyHost,
  sessionId: string,
  opts?: {
    forPlan?: boolean;
    planRequestId?: string;
    assumeWorktreeOpHeld?: boolean;
    snapshot?: WorkspaceIsolateSnapshot;
  },
): Promise<WorktreeIsolatePrecheck> {
  const s = host.sessions.get(sessionId);
  if (
    !s ||
    s.meta.chatMode !== 'work' ||
    s.meta.worktree ||
    s.meta.sidechat ||
    !host.policyOf(s.meta).worktreeMigratable ||
    !isCustomAcpReadyForWorktreeIsolate(s.meta, Boolean(s.adapter))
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

  const rawRoots = host.effectiveWorkspaceRoots(s.meta);
  if (rawRoots.length === 0) {
    return rejectPrecheck(sessionId, 'not-git');
  }
  const snapshot = opts?.snapshot ?? captureWorkspaceIsolateSnapshot(s.meta, host.effectiveWorkspaceRoots);
  if (!snapshot) {
    return rejectPrecheck(sessionId, 'not-eligible');
  }

  const activeKey = workspacePathKey(snapshot.activeCwd);
  const extraRoots = snapshot.roots.filter((r) => workspacePathKey(r) !== activeKey);
  const chk = await host.inspectChangesForIsolate(
    s.meta.id,
    snapshot.activeCwd,
    extraRoots.length > 0 ? extraRoots : undefined,
  );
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

  const isMultiRoot = snapshot.roots.length > 1;
  const sessionChangedAbsPaths =
    chk.changedCount > 0 && chk.changedAbsPaths && chk.changedAbsPaths.length > 0
      ? chk.changedAbsPaths
      : undefined;
  const gitInfo = await host.worktree.inspectForIsolate([...snapshot.roots], {
    sessionPathMode: isMultiRoot ? 'multi-root-zero-change' : 'single-root-committed',
    ...(sessionChangedAbsPaths ? { sessionChangedAbsPaths, sessionChangedTotalCount: chk.changedCount } : {}),
  });
  const rootMeta = isMultiRoot ? { rootCount: snapshot.roots.length } : {};

  if (gitInfo.probeFailedFolders && gitInfo.probeFailedFolders.length > 0) {
    return rejectPrecheck(sessionId, 'git-probe-failed', {
      probeFailedFolders: gitInfo.probeFailedFolders,
      baseBranches: gitInfo.baseBranches,
      sourceDirtyCount: gitInfo.sourceDirtyCount,
      ...rootMeta,
    });
  }
  if (!gitInfo.available || gitInfo.nonGitFolders.length > 0) {
    return rejectPrecheck(sessionId, 'not-git', {
      nonGitFolders: gitInfo.nonGitFolders,
      baseBranches: gitInfo.baseBranches,
      sourceDirtyCount: gitInfo.sourceDirtyCount,
      ...rootMeta,
    });
  }

  const externalChangedCount = gitInfo.externalSessionChangedCount ?? 0;

  if (isMultiRoot) {
    // 多根零改动策略：探针异常归 git-probe-failed；历史改动/仓内改动归 session-changed；源目录脏归 source-dirty。
    if (gitInfo.sourceDirtyCheckFailed) {
      return rejectPrecheck(sessionId, 'git-probe-failed', {
        probeFailedFolders: gitInfo.sourceDirtyFailedFolders?.length
          ? gitInfo.sourceDirtyFailedFolders
          : [...snapshot.roots],
        baseBranches: gitInfo.baseBranches,
        sourceDirtyCount: gitInfo.sourceDirtyCount,
        ...(externalChangedCount > 0 ? { externalChangedCount } : {}),
        ...rootMeta,
      });
    }
    if (chk.priorRootChangeRecorded) {
      return rejectPrecheck(sessionId, 'multi-root-unverifiable', {
        multiRootBlockKind: 'session-changed',
        changedCount: Math.max(chk.changedCount, 1),
        baseBranches: gitInfo.baseBranches,
        sourceDirtyCount: gitInfo.sourceDirtyCount,
        ...(externalChangedCount > 0 ? { externalChangedCount } : {}),
        ...rootMeta,
      });
    }
    const inWorkspaceChanged =
      typeof gitInfo.inWorkspaceSessionChangedCount === 'number'
        ? gitInfo.inWorkspaceSessionChangedCount
        : chk.changedCount;
    if (inWorkspaceChanged > 0) {
      return rejectPrecheck(sessionId, 'multi-root-unverifiable', {
        multiRootBlockKind: 'session-changed',
        changedCount: inWorkspaceChanged,
        baseBranches: gitInfo.baseBranches,
        sourceDirtyCount: gitInfo.sourceDirtyCount,
        ...(externalChangedCount > 0 ? { externalChangedCount } : {}),
        ...rootMeta,
      });
    }
    if (gitInfo.sourceDirtyCount > 0) {
      return rejectPrecheck(sessionId, 'multi-root-unverifiable', {
        multiRootBlockKind: 'source-dirty',
        changedCount: gitInfo.sourceDirtyCount,
        baseBranches: gitInfo.baseBranches,
        sourceDirtyCount: gitInfo.sourceDirtyCount,
        ...(externalChangedCount > 0 ? { externalChangedCount } : {}),
        ...rootMeta,
      });
    }
  } else if (chk.changedCount > 0) {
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
    const stats = serializeHandoverForEngine(s.meta.engine, seedEffective, budget);
    rehomeTrimsContext = stats.truncated || stats.droppedTurns > 0 || stats.droppedToolOutputs > 0;
  }

  log.debug('worktree', 'isolate precheck', {
    sessionId,
    eligible: true,
    changedCount: 0,
    ...(externalChangedCount > 0 ? { externalChangedCount } : {}),
    sourceDirtyCount: gitInfo.sourceDirtyCount,
    ...(isMultiRoot ? { rootCount: snapshot.roots.length } : {}),
  });

  return {
    eligible: true,
    changedCount: 0,
    ...(externalChangedCount > 0 ? { externalChangedCount } : {}),
    ...rootMeta,
    nonGitFolders: [],
    baseBranches: gitInfo.baseBranches,
    sourceDirtyCount: gitInfo.sourceDirtyCount,
    ...(rehomeTrimsContext ? { rehomeTrimsContext: true } : {}),
  };
}
