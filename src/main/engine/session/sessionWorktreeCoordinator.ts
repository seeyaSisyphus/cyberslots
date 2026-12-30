import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import type {
  AppSettings,
  EngineEvent,
  SessionMeta,
  SessionWorktree,
  UnifiedMessage,
  WorkspaceInfo,
  WorktreeEntry,
} from '@shared/types';
import type {
  SessionWorkspaceUpdateRequest,
  SessionWorkspaceUpdateResult,
  WorktreeBranchToWorktreeRequest,
  WorktreeBranchToWorktreeResult,
  WorktreeDeletePrecheck,
  WorktreeImplementPlanRequest,
  WorktreeImplementPlanResult,
  WorktreeIsolatePrecheck,
  WorktreeIsolatePrecheckRequest,
  WorktreeManageCheckout,
  WorktreeManageList,
  WorktreeManageRemoveCheckoutResult,
  WorktreeMergeApplyResult,
  WorktreeMergeFinalizeEntry,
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
import { isCustomAcpEngine } from '@shared/engines';
import type { SessionPolicy } from '@shared/sessionPolicy';
import { resolveWorkspaceName } from '@shared/workspaceName';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { NotifyOptions } from '../../notify';
import type { TrustService } from '../../trust/trustService';
import { isPathWithin } from '../../util/pathFlavor';
import {
  canonicalWorkspaceFolders,
  canonicalWorkspaceRoot,
  findWorkspacesByFingerprint,
  isSameWorkspacePath,
  workspaceDisplayName,
  workspacePathKey,
} from '../../workspace/workspacePaths';
import type { WorktreeCleanupResidue } from '@shared/worktreeIsolate';
import { getWorktreeWriteState } from '../../worktree/worktreeMerge';
import {
  mapWorkspaceToWorktreeStrict as defaultMapWorkspaceToWorktreeStrict,
  type WorktreeError,
  type worktreeService,
} from '../../worktree/WorktreeService';
import type { ChangeTracker } from '../changeTracker';
import { resolveCompactedHistory } from '../compactionHistory';
import type { FacetedEngineAdapter } from '../EngineAdapter';
import { shadowRepoNameFor } from '../shadowGitStaging';
import { evaluateHostControlCommand, type HostControlState } from '../ir';
import {
  buildHostControlState,
  resolveHandoffTakingOverForCall,
  resolveRaceWriteLockedForCall,
} from './hostControlState';
import type { MessageStore } from '../messageStore';
import { CWD_BOUND_SESSION_ENGINES } from '../sessionCwdBinding';
import { buildWorktreeMergeSummaryText, isNativeRehomeCodecAvailable, shouldWarnMergeReturnTrimsContext } from '../sessionRehome';
import {
  joinSeed,
  rebindNote,
  warningNote,
  workspaceChangeNote,
  worktreeMigrateNote,
} from '../workspaceFacts';
import { assertSessionWriteControlAllowed } from './sessionAccessGuard';
import {
  assertCustomAcpReadyForRuntime,
  inheritCustomAcpWorktreeTrust,
  revokeCustomAcpWorktreeTrust,
  type CustomAcpGrantedTarget,
} from './sessionCustomAcpGuards';
import type { LiveSession } from './sessionTypes';
import {
  branchSessionToWorktree,
  evaluateWorktreeIsolateEligibility,
  implementPlanInWorktree,
  type WorktreeBranchOutHost,
} from './worktreeBranchOut';

export interface WorktreeHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => AppSettings; set: (patch: Partial<AppSettings>) => AppSettings };
  readonly messageStore: Pick<MessageStore, 'stamp'> &
    Partial<Pick<MessageStore, 'peekLoaded' | 'readMessagesColdAsync'>>;
  readonly changes: Pick<ChangeTracker, 'rebindRoot' | 'destroyRoot'> &
    Partial<Pick<ChangeTracker, 'inspectForIsolate' | 'clearDiffCaches'>>;
  readonly dispatchingCount: Map<string, number>;
  readonly worktreeOpsBusy: Set<string>;
  readonly closingSessions?: ReadonlySet<string>;
  readonly undoingSessions?: ReadonlySet<string>;
  readonly compactingSessions?: ReadonlySet<string>;
  isCancelling?: (sessionId: string) => boolean;
  liveRaceWriteLockKey?: (sessionId: string) => string | undefined;
  readonly hostHandoffLease?: ReadonlyMap<string, string>;
  readonly rehomeTrimCache: Map<string, { signature: string; value: boolean }>;
  require: (sessionId: string) => LiveSession;
  policyOf: (meta: Pick<SessionMeta, 'raceId' | 'sidechat' | 'derivedKind'>) => SessionPolicy;
  getMessages: (sessionId: string) => UnifiedMessage[];
  currentModelFor: (sessionId: string) => string;
  isSessionBusy: (sessionId: string) => boolean;
  dispatchingBegin: (sessionId: string) => void;
  dispatchingEnd: (sessionId: string) => void;
  pinEngineSessionCwd: (s: LiveSession) => void;
  retireAdapter: (s: LiveSession) => FacetedEngineAdapter | undefined;
  bumpAdapterEpoch: (s: LiveSession) => number;
  cancelTurnRetry: (sessionId: string, reason: 'closed', emit?: boolean) => void;
  prepareCwdRehome: (
    s: LiveSession,
    trailingNote: string | undefined,
    mergeNote?: { id: string; text: string },
  ) => Promise<void>;
  trackStarting: (s: LiveSession, p: Promise<void>) => Promise<void>;
  rehomeRuntime: (s: LiveSession, adapter: FacetedEngineAdapter | undefined) => Promise<void>;
  replaySeedBudgetFor: (sessionId: string) => Promise<number>;
  forward: (sessionId: string, event: EngineEvent) => void;
  persistMetas: () => void;
  appendSystemNote: (sessionId: string, note: UnifiedMessage) => Promise<void>;
  readonly userDataDir: string;
  readonly trust: Pick<TrustService, 'isTrusted' | 'confirm'> & Partial<Pick<TrustService, 'revoke'>>;
  readonly worktree: Pick<
    typeof worktreeService,
    | 'stashResidues'
    | 'findOrphanedCheckouts'
    | 'create'
    | 'precheckDelete'
    | 'currentBranch'
    | 'mergePrecheck'
    | 'pendingSummary'
    | 'manageScanCheckouts'
    | 'manageScanBranches'
    | 'manageRemoveCheckout'
    | 'manageDeleteBranch'
    | 'quickCommit'
    | 'ensureAlive'
    | 'mergeApply'
    | 'mergeAbort'
    | 'mergeFinalizeEntry'
    | 'mergeCleanupEntry'
    | 'carryChanges'
    | 'cleanup'
    | 'markOwnership'
  > &
    Partial<Pick<typeof worktreeService, 'inspectForIsolate' | 'cleanupWithReport'>>;
  readonly branchOut?: Pick<
    WorktreeBranchOutHost,
    | 'nextId'
    | 'hydrateUnfinishedSubagents'
    | 'saveMessages'
    | 'deleteMessages'
    | 'dropUsageRowCacheEntry'
    | 'removeSeedFile'
    | 'persistMetasOrThrow'
    | 'usageSnapshotFor'
    | 'forkWindowFor'
    | 'supportsRuntimeFork'
    | 'ensureRuntime'
    | 'resolveInheritedAntigravitySlot'
    | 'inheritedBranchTitle'
    | 'agyRecovery'
    | 'resolveModelContextWindow'
    | 'notifyMetasChanged'
    | 'prompt'
    | 'markPlanImplemented'
    | 'close'
  >;
  notify: (opts: NotifyOptions) => void;
  mapRootToWorktree: (wt: SessionWorktree, root: string) => string;
  mapWorktreeToRoot: (wt: SessionWorktree, root: string) => string;
  mapWorkspaceToWorktreeStrict?: (
    wt: SessionWorktree,
    roots: readonly string[],
    activeCwd: string,
  ) => { mappedRoots: string[]; mappedCwd: string };
  sharesWorktree: (a: SessionWorktree | undefined, b: SessionWorktree | undefined) => boolean;
  uniqueWorktreeEntries: (wt: SessionWorktree) => ReadonlyArray<WorktreeEntry>;
  isWorktreeError: (err: unknown) => err is WorktreeError;
  createWorktreeError: (
    code: WorktreeError['code'],
    message: string,
    residues?: readonly WorktreeCleanupResidue[],
  ) => Error;
}

/** 工作区实体、多根计算、隔离 worktree 合流/迁移与启动扫描协调器。 */
const WORKTREE_PENDING_SUMMARY_CONCURRENCY = 4;

export class SessionWorktreeCoordinator {
  constructor(private readonly host: WorktreeHost) {}

  sweepWorktreeWorkspaceEntities(): void {
    const settings = this.host.settings.get();
    const workspaces = settings.workspaces ?? [];
    if (workspaces.length === 0) return;
    const wtRoot = workspacePathKey(join(this.host.userDataDir, 'worktrees')) + '/';
    const kept = workspaces.filter(
      (w) => !w.folders.some((f) => workspacePathKey(f).startsWith(wtRoot)),
    );
    if (kept.length === workspaces.length) return;
    log.info('workspace', 'swept worktree-checkout workspace entities', {
      removed: workspaces.length - kept.length,
    });
    this.host.settings.set({ workspaces: kept });
  }

  async sweepStashResidues(): Promise<void> {
    const roots = [...this.host.sessions.values()]
      .flatMap((s) =>
        s.meta.worktree ? this.host.uniqueWorktreeEntries(s.meta.worktree).map((e) => e.repoRoot) : [],
      )
      .filter((r): r is string => !!r);
    if (roots.length === 0) return;
    const residues = await this.host.worktree.stashResidues(roots).catch((err) => {
      log.warn('worktree', 'stash residue scan failed', undefined, err instanceof Error ? err : undefined);
      return null;
    });
    if (residues === null || residues.length === 0) return;
    const total = residues.reduce((n, r) => n + r.entries.length, 0);
    const lines = residues
      .map((r) => `${r.repoRoot}: ${r.entries.map((e) => e.hash.slice(0, 12)).join(', ')}`)
      .join('\n');
    const text = L(
      `⚠ 检测到 ${total} 条上次合流未完成的临时暂存（你的未提交改动仍完整保存在 git stash 中，未被丢弃）：\n${lines}\n请回电脑端在对应源目录执行 git stash pop 恢复。`,
      `⚠ Found ${total} leftover temporary stash(es) from an unfinished merge — your uncommitted changes are fully preserved in git stash and were NOT discarded:\n${lines}\nRun git stash pop in the corresponding source folder to restore.`,
    );
    const residueRoots = new Set(residues.map((r) => r.repoRoot));
    const host = [...this.host.sessions.values()].find(
      (s) => s.meta.worktree && this.host.uniqueWorktreeEntries(s.meta.worktree).some((e) => residueRoots.has(e.repoRoot)),
    );
    if (host) {
      await this.host
        .appendSystemNote(host.meta.id, {
          kind: 'system',
          id: randomUUID(),
          turnId: -1,
          text,
          createdAt: Date.now(),
        })
        .catch(() => undefined);
    }
    this.host.notify({
      kind: 'error',
      title: L('未提交改动残留', 'Leftover uncommitted changes'),
      body: text,
      sessionId: host?.meta.id,
    });
    log.warn('worktree', 'leftover auto-stash residues found on startup', {
      repos: residues.length,
      entries: total,
    });
  }

  async sweepOrphanedCheckouts(): Promise<void> {
    const referenced = [...this.host.sessions.values()].flatMap((s) =>
      s.meta.worktree ? this.host.uniqueWorktreeEntries(s.meta.worktree).map((e) => e.path) : [],
    );
    const orphans = await this.host.worktree.findOrphanedCheckouts(referenced).catch((err) => {
      log.warn('worktree', 'orphan checkout sweep failed', undefined, err instanceof Error ? err : undefined);
      return null;
    });
    if (orphans === null || orphans.length === 0) return;
    const lines = orphans
      .map((o) => {
        if (!o.owner) return o.path;
        const ownerLabel = this.host.sessions.get(o.owner.sessionId)?.meta.title ?? o.owner.sessionId;
        return `${o.path}（${L('归属会话', 'owner session')}：${ownerLabel}）`;
      })
      .join('\n');
    const text = L(
      `检测到 ${orphans.length} 个已失联会话遗留的隔离检出目录（原始分支仍保留在源仓库，未丢失）：\n${lines}\n可在 设置 → Worktree 隔离 中查看与清理，确认无用后也可手动删除目录。`,
      `Found ${orphans.length} isolated checkout folder(s) left behind by lost sessions (their branches are still kept in the source repos — nothing was lost):\n${lines}\nReview and clean them up in Settings → Worktree isolation, or delete the folders manually once you confirm they are no longer needed.`,
    );
    this.host.notify({
      kind: 'taskComplete',
      title: L('遗留隔离检出', 'Orphaned isolated checkouts'),
      body: text,
    });
    log.warn('worktree', 'orphaned checkouts found on startup', { count: orphans.length });
  }

  effectiveWorkspaceRoots(meta: SessionMeta): string[] {
    if (meta.workspaceRoots?.length) return [...meta.workspaceRoots];
    const ws = meta.workspaceId
      ? this.host.settings.get().workspaces.find((w) => w.id === meta.workspaceId)
      : undefined;
    if (ws?.folders.length) return [...ws.folders];
    return meta.cwd ? [meta.cwd] : [];
  }

  cwdOf(sessionId: string): string | undefined {
    return this.host.sessions.get(sessionId)?.meta.cwd || undefined;
  }

  extraRootsOf(sessionId: string): string[] {
    const meta = this.host.sessions.get(sessionId)?.meta;
    if (!meta?.cwd) return [];
    return this.effectiveWorkspaceRoots(meta).filter((f) => !isSameWorkspacePath(f, meta.cwd));
  }

  async workspaceCreate(req: WorkspaceCreateRequest): Promise<WorkspaceCreateResult> {
    const roots = canonicalWorkspaceFolders(req.folders);
    if (roots.length < 2) {
      throw new Error(L('工作区至少需要 2 个目录', 'A workspace needs at least 2 folders'));
    }
    const settings = this.host.settings.get();
    const matches = findWorkspacesByFingerprint(settings.workspaces, roots);
    if (matches.length > 0) {
      const workspace = [...matches].sort((a, b) => b.createdAt - a.createdAt)[0]!;
      return { workspace, settings, reused: true };
    }
    const workspace: WorkspaceInfo = {
      id: randomUUID(),
      name: resolveWorkspaceName(req.name, roots),
      folders: roots,
      createdAt: Date.now(),
    };
    const next = this.host.settings.set({ workspaces: [...settings.workspaces, workspace] });
    log.info('workspace', 'workspace created', {
      workspaceId: workspace.id,
      folders: workspace.folders,
    });
    return { workspace, settings: next, reused: false };
  }

  async workspaceRename(id: string, name: string): Promise<WorkspaceCreateResult> {
    const settings = this.host.settings.get();
    const current = settings.workspaces.find((w) => w.id === id);
    if (!current) throw new Error(L('工作区不存在或已被移除', 'Workspace not found'));
    const workspace: WorkspaceInfo = { ...current, name: name.trim() || current.name };
    const next = this.host.settings.set({
      workspaces: settings.workspaces.map((w) => (w.id === id ? workspace : w)),
    });
    return { workspace, settings: next, reused: false };
  }

  workspaceRemove(id: string): AppSettings {
    const settings = this.host.settings.get();
    return this.host.settings.set({
      workspaces: settings.workspaces.filter((w) => w.id !== id),
    });
  }

  private async restartAfterRehome(
    s: LiveSession,
    adapter: FacetedEngineAdapter | undefined,
    trailingNote: string | undefined,
    mergeNote?: { id: string; text: string },
  ): Promise<void> {
    const prepared = this.host.prepareCwdRehome(s, trailingNote, mergeNote);
    const restarting = this.host.trackStarting(
      s,
      (async () => {
        let handedOff = false;
        try {
          await prepared;
          if (adapter) {
            handedOff = true;
            await this.host.rehomeRuntime(s, adapter);
          }
        } finally {
          if (adapter && !handedOff) {
            await adapter.dispose().catch(() => undefined);
            this.host.bumpAdapterEpoch(s);
          }
        }
      })(),
    );
    void restarting.catch(() => undefined);
    try {
      await prepared;
    } catch (err) {
      await restarting.catch(() => undefined);
      throw err;
    }
  }

  async sessionWorkspaceUpdate(
    req: SessionWorkspaceUpdateRequest,
  ): Promise<SessionWorkspaceUpdateResult> {
    const s = this.host.require(req.sessionId);
    assertSessionWriteControlAllowed(s.meta, 'worktreeMigrate');
    if (s.starting) await s.starting;
    if (s.meta.chatMode !== 'work') {
      throw new Error(L('纯聊天会话不能添加项目', 'Chat sessions cannot join a workspace'));
    }
    this.assertIdleForWorktreeOps(s, '调整工作区', 'changing the workspace');
    const settings = this.host.settings.get();
    const tryCanonicalRoot = (p: string): string => {
      try {
        return canonicalWorkspaceRoot(p);
      } catch {
        return p;
      }
    };
    const currentRoots = this.effectiveWorkspaceRoots(s.meta).map(tryCanonicalRoot);
    const currentCwd = tryCanonicalRoot(s.meta.cwd);
    const setChanged = req.members !== undefined;
    let members = req.members
      ? canonicalWorkspaceFolders(req.members)
      : currentRoots.length
        ? currentRoots
        : canonicalWorkspaceFolders([s.meta.cwd]);
    if (members.length === 0) {
      throw new Error(L('至少需要一个工作区目录', 'At least one workspace folder is required'));
    }

    let activeCwd: string;
    if (req.activeCwd) {
      const wanted = canonicalWorkspaceRoot(req.activeCwd);
      activeCwd = members.find((m) => isSameWorkspacePath(m, wanted)) ?? wanted;
      if (!members.some((m) => isSameWorkspacePath(m, activeCwd))) {
        throw new Error(
          L('目标 active 目录不在当前工作区内', 'The active folder is not part of this workspace'),
        );
      }
    } else {
      activeCwd = members.find((m) => isSameWorkspacePath(m, currentCwd)) ?? members[0]!;
    }

    const activeChanged = !isSameWorkspacePath(activeCwd, currentCwd);
    const added = members.filter((m) => !currentRoots.some((r) => isSameWorkspacePath(r, m)));
    const removed = currentRoots.filter((r) => !members.some((m) => isSameWorkspacePath(m, r)));
    const orderChanged =
      setChanged && members.some((m, i) => !isSameWorkspacePath(m, currentRoots[i] ?? ''));
    if (!activeChanged && added.length === 0 && removed.length === 0 && !orderChanged) {
      return { meta: { ...s.meta }, settings };
    }

    if (s.meta.worktree && removed.length > 0) {
      throw new Error(
        L('隔离会话不能移除 worktree 目录', 'Isolated sessions cannot remove worktree folders'),
      );
    }

    const trustTargets: string[] = [];
    for (const m of members) {
      if (!currentRoots.some((r) => isSameWorkspacePath(r, m))) trustTargets.push(m);
    }
    if (activeChanged && !trustTargets.some((r) => isSameWorkspacePath(r, activeCwd))) {
      trustTargets.push(activeCwd);
    }
    for (const root of trustTargets) {
      const isCustomAcp = isCustomAcpEngine(s.meta.engine);
      const chk = isCustomAcp
        ? await this.host.trust.isTrusted(s.meta.engine, root, s.meta.customAcpEngineId)
        : await this.host.trust.isTrusted(s.meta.engine, root);
      if (!chk.trusted) {
        if (!isCustomAcp && settings.workspaceAutoTrust) {
          await this.host.trust.confirm(s.meta.engine, root);
        } else {
          return {
            meta: { ...s.meta },
            settings,
            untrusted: {
              engine: s.meta.engine,
              cwd: root,
              ...(isCustomAcp && s.meta.customAcpEngineId ? { profileId: s.meta.customAcpEngineId } : {}),
            },
          };
        }
      }
    }

    return this.runWorktreeOp(s, '调整工作区', 'changing the workspace', async () => {
    const wt = s.meta.worktree;
    const entityMembers = wt ? members.map((m) => this.host.mapWorktreeToRoot(wt, m)) : members;
    let workspaceId: string | undefined;
    let nextSettings = settings;
    let workspaceName: string | undefined;
    let pendingNewWorkspace: WorkspaceInfo | undefined;
    if (entityMembers.length > 1 && setChanged) {
      const matches = findWorkspacesByFingerprint(settings.workspaces, entityMembers);
      if (matches.length > 1 && !req.workspaceId) {
        return { meta: { ...s.meta }, settings, ambiguous: matches };
      }
      const selected = req.workspaceId
        ? matches.find((w) => w.id === req.workspaceId)
        : matches[0];
      if (req.workspaceId && !selected) {
        throw new Error(
          L('所选工作区不存在或目录集合已变化', 'The selected workspace no longer matches this folder set'),
        );
      }
      if (selected) {
        workspaceId = selected.id;
        workspaceName = selected.name;
      } else {
        pendingNewWorkspace = {
          id: randomUUID(),
          name: workspaceDisplayName(entityMembers),
          folders: entityMembers,
          createdAt: Date.now(),
        };
      }
    } else if (members.length > 1) {
      workspaceId = s.meta.workspaceId;
      workspaceName = workspaceId
        ? settings.workspaces.find((w) => w.id === workspaceId)?.name
        : undefined;
    }

    const prevEntries = s.meta.worktree ? [...s.meta.worktree.entries] : undefined;
    const prevWorkspaceId = s.meta.workspaceId;
    const prevWorkspaceRoots = s.meta.workspaceRoots ? [...s.meta.workspaceRoots] : undefined;
    const prevCwd = s.meta.cwd;
    const prevChatMode = s.meta.chatMode;
    const prevEngineSessionCwd = s.meta.engineSessionCwd;
    let createdExt: SessionWorktree | undefined;
    let addedGrants: CustomAcpGrantedTarget[] = [];
    let createdWorkspace = false;
    let metaMutated = false;

    let midJoinWarnings: string[] = [];
    try {
      if (s.meta.worktree && added.length > 0) {
        try {
          const ext = await this.host.worktree.create(
            added,
            s.meta.engine,
            s.meta.worktree.branch,
            s.meta.worktree.branchPathStyle ? { pathStyle: s.meta.worktree.branchPathStyle } : undefined,
          );
          createdExt = ext.worktree;
          addedGrants = await inheritCustomAcpWorktreeTrust({
            engine: s.meta.engine,
            profileId: s.meta.customAcpEngineId,
            worktree: ext.worktree,
            sourcePaths: added,
            mapSourceToTarget: (r) => this.host.mapRootToWorktree(ext.worktree, r),
            isTrusted: (eng, root, pid) => this.host.trust.isTrusted(eng, root, pid),
            confirm: (eng, root, pid) => this.host.trust.confirm(eng, root, pid),
          });
          members = members.map((m) => this.host.mapRootToWorktree(ext.worktree, m));
          if (added.some((m) => isSameWorkspacePath(m, activeCwd))) {
            activeCwd = this.host.mapRootToWorktree(ext.worktree, activeCwd);
          }
          midJoinWarnings = ext.warnings;
          log.info('worktree', 'mid-session folders isolated', {
            sessionId: s.meta.id,
            branch: s.meta.worktree.branch,
            added: added.length,
            entries: (prevEntries?.length ?? 0) + ext.worktree.entries.length,
          });
        } catch (err) {
          if (createdExt || !(this.host.isWorktreeError(err) && err.code === 'NOT_GIT')) throw err;
          midJoinWarnings = [
            L(
              `以下目录不在 git 仓库内，未做隔离（改动将直写源目录）：\n${added.join('\n')}`,
              `Not in git repositories, changes go straight to the source folders:\n${added.join('\n')}`,
            ),
          ];
        }
      }

      if (pendingNewWorkspace) {
        nextSettings = this.host.settings.set({ workspaces: [...settings.workspaces, pendingNewWorkspace] });
        createdWorkspace = true;
        workspaceId = pendingNewWorkspace.id;
        workspaceName = pendingNewWorkspace.name;
        log.info('workspace', 'workspace created from session', {
          sessionId: s.meta.id,
          workspaceId: pendingNewWorkspace.id,
          folders: entityMembers,
        });
      }
      metaMutated = true;
      if (s.meta.worktree && createdExt) {
        s.meta.worktree.entries.push(...createdExt.entries);
      }
      s.meta.workspaceId = workspaceId;
      s.meta.workspaceRoots = members;
      this.host.pinEngineSessionCwd(s);
      s.meta.cwd = activeCwd;
      s.meta.chatMode = 'work';
      this.host.persistMetas();
      if (activeChanged) {
        await this.rebindChangesRoot(s.meta.id, prevCwd, activeCwd, 'workspace active folder switch', {
          preserveIsolateHistory: true,
        });
      }
      this.host.forward(s.meta.id, {
        type: 'session.meta',
        patch: { cwd: activeCwd, workspaceId, workspaceRoots: members, chatMode: 'work' },
      });

      const needsRestart = activeChanged || added.length > 0 || removed.length > 0;
      const adapter = needsRestart ? this.host.retireAdapter(s) : undefined;
      if (needsRestart) this.host.cancelTurnRetry(s.meta.id, 'closed', false);
      const trailingNote = joinSeed(
        workspaceChangeNote({
          label: workspaceName,
          fallbackLabel: workspaceDisplayName(members),
          activeCwd,
          roots: members,
          added,
          removed,
          activeChanged,
        }),
        warningNote(midJoinWarnings),
      );
      await this.restartAfterRehome(s, adapter, trailingNote);
    } catch (err) {
      if (metaMutated) {
        if (s.meta.worktree && prevEntries) s.meta.worktree.entries = prevEntries;
        s.meta.workspaceId = prevWorkspaceId;
        s.meta.workspaceRoots = prevWorkspaceRoots;
        s.meta.cwd = prevCwd;
        s.meta.chatMode = prevChatMode;
        s.meta.engineSessionCwd = prevEngineSessionCwd;
        this.host.persistMetas();
      }
      if (createdWorkspace) {
        try {
          this.host.settings.set({ workspaces: settings.workspaces });
        } catch (rollbackErr) {
          log.warn('workspace', 'rollback created workspace failed', { sessionId: s.meta.id }, rollbackErr instanceof Error ? rollbackErr : undefined);
        }
      }
      await revokeCustomAcpWorktreeTrust(
        addedGrants,
        this.host.trust.revoke ? (eng, cwd, pid) => this.host.trust.revoke!(eng, cwd, pid) : undefined,
      );
      if (createdExt) {
        await this.host.worktree.cleanup(createdExt).catch((cleanupErr) => {
          log.warn('worktree', 'rollback mid-session checkout cleanup failed', { sessionId: s.meta.id }, cleanupErr instanceof Error ? cleanupErr : undefined);
        });
      }
      throw err;
    }

    log.info('session', 'session workspace updated', {
      sessionId: s.meta.id,
      workspaceId: s.meta.workspaceId,
      prevWorkspaceId,
      prevCwd,
      cwd: s.meta.cwd,
      roots: s.meta.workspaceRoots,
      added,
      removed,
    });

    return { meta: { ...s.meta }, settings: nextSettings };
    });
  }

  async worktreeDeletePrecheck(sessionId: string): Promise<WorktreeDeletePrecheck | null> {
    const wt = this.host.sessions.get(sessionId)?.meta.worktree;
    return wt ? this.host.worktree.precheckDelete(wt) : null;
  }

  async worktreeCurrentBranch(sessionId: string): Promise<string | null> {
    const wt = this.host.sessions.get(sessionId)?.meta.worktree;
    if (!wt) return null;
    return (await this.host.worktree.currentBranch(wt)) ?? wt.branch;
  }

  private controlState(s: LiveSession): HostControlState {
    return buildHostControlState({
      status: s.meta.status,
      closing: this.host.closingSessions?.has(s.meta.id),
      undoing: this.host.undoingSessions?.has(s.meta.id),
      compacting: this.host.compactingSessions?.has(s.meta.id),
      dispatching: (this.host.dispatchingCount.get(s.meta.id) ?? 0) > 0,
      worktreeBusy: this.host.worktreeOpsBusy.has(s.meta.id),
      archived: s.meta.archived,
      locked: s.meta.locked,
      cancelling: this.host.isCancelling?.(s.meta.id),
      raceWriteLocked: resolveRaceWriteLockedForCall(this.host.liveRaceWriteLockKey?.(s.meta.id)),
      handoffTakingOver: resolveHandoffTakingOverForCall(this.host.hostHandoffLease?.get(s.meta.id)),
    });
  }

  assertIdleForWorktreeOps(s: LiveSession, actionZh: string, actionEn: string): void {
    if (!evaluateHostControlCommand(this.controlState(s), 'worktreeOp').allowed) {
      throw new Error(L(`会话执行中，结束后才能${actionZh}`, `Finish the current turn before ${actionEn}`));
    }
  }

  async runWorktreeOp<T>(
    s: LiveSession,
    actionZh: string,
    actionEn: string,
    fn: () => Promise<T>,
    opts?: { allowPlanAwaiting?: boolean },
  ): Promise<T> {
    const decision = evaluateHostControlCommand(
      this.controlState(s),
      opts?.allowPlanAwaiting ? 'worktreePlanBranch' : 'worktreeOp',
    );
    if (!decision.allowed) {
      if (decision.reason === 'worktree-busy') {
        throw new Error(
          L(`会话正在${actionZh}，请勿重复触发`, `Session is already ${actionEn} — wait for it to finish`),
        );
      }
      throw new Error(L(`会话执行中，结束后才能${actionZh}`, `Finish the current turn before ${actionEn}`));
    }
    const wt = s.meta.worktree;
    if (wt) {
      for (const x of this.host.sessions.values()) {
        if (x.meta.id === s.meta.id || !this.host.sharesWorktree(x.meta.worktree, wt)) continue;
        if (!evaluateHostControlCommand(this.controlState(x), 'worktreeOp').allowed) {
          throw new Error(
            L(
              `另一会话正在共享的隔离区内执行，结束后才能${actionZh}`,
              `Another session sharing this isolated checkout is busy — finish it before ${actionEn}`,
            ),
          );
        }
      }
    }
    this.host.worktreeOpsBusy.add(s.meta.id);
    this.host.dispatchingBegin(s.meta.id);
    try {
      return await fn();
    } finally {
      this.host.dispatchingEnd(s.meta.id);
      this.host.worktreeOpsBusy.delete(s.meta.id);
    }
  }

  async worktreeMergePrecheck(sessionId: string): Promise<WorktreeMergePrecheck | null> {
    const s = this.host.sessions.get(sessionId);
    if (!s?.meta.worktree) return null;
    const pre = await this.host.worktree.mergePrecheck(s.meta.worktree);
    // Step ① 零 I/O 短路：无原生会话 / 非 CWD 绑定 / 原生搬家 codec 可用 → 绝不读盘或触发冷加载。
    if (
      !s.meta.engineSessionId ||
      !CWD_BOUND_SESSION_ENGINES.has(s.meta.engine) ||
      isNativeRehomeCodecAvailable(s.meta.engine)
    ) {
      return pre;
    }
    const budget = await this.host.replaySeedBudgetFor(sessionId);
    // Step ② 查 rehomeTrimCache（此时 nativeCapable 必为 false，signature 不依赖 messages）。
    const signature = JSON.stringify([
      this.host.messageStore.stamp(sessionId),
      s.meta.engineSessionId,
      s.meta.engineSessionCwd,
      s.meta.cwd,
      s.meta.modelId,
      s.meta.contextWindow,
      false,
      budget,
    ]);
    const cached = this.host.rehomeTrimCache.get(sessionId);
    let trims: boolean;
    if (cached?.signature === signature) {
      trims = cached.value;
    } else {
      // Step ③ 真 cache miss：优先 peekLoaded，否则非驻留异步冷读；degraded 跳过写缓存。
      let messages: UnifiedMessage[];
      let degraded = false;
      const peeked = this.host.messageStore.peekLoaded?.(sessionId);
      if (peeked) {
        messages = peeked;
      } else if (typeof this.host.messageStore.readMessagesColdAsync === 'function') {
        const cold = await this.host.messageStore.readMessagesColdAsync(sessionId);
        messages = cold.messages;
        degraded = cold.degraded === true;
      } else {
        messages = this.host.getMessages(sessionId);
      }
      if (degraded) return pre;
      const effectiveMessages = (
        await resolveCompactedHistory(s.meta, messages, (sid) => this.host.sessions.get(sid)?.meta)
      ).messages;
      trims = shouldWarnMergeReturnTrimsContext({
        meta: s.meta,
        nativeCapable: false,
        messages: effectiveMessages,
        budget,
      });
      this.host.rehomeTrimCache.set(sessionId, { signature, value: trims });
    }
    return trims ? { ...pre, returnTrimsContext: true } : pre;
  }

  private pendingSummaryCache: { at: number; epoch: number; rosterSig: string; value: WorktreePendingSummary } | null = null;
  private pendingSummaryCacheGen = 0;

  invalidatePendingSummaryCache(): void {
    this.pendingSummaryCacheGen += 1;
    this.pendingSummaryCache = null;
  }

  async worktreePendingSummary(): Promise<WorktreePendingSummary> {
    const epoch = getWorktreeWriteState().epoch;
    const gen = this.pendingSummaryCacheGen;
    const now = Date.now();
    const targets = [...this.host.sessions.values()].filter((s) => s.meta.worktree && !s.meta.archived);
    // 绑定活跃 worktree 会话集合签名：自动覆盖新建/删除/归档/回迁/解绑脱离与条目分支基线变化。
    const rosterSig = targets
      .map(
        (s) =>
          `${s.meta.id}\0${s.meta.worktree!.branch}\0${s.meta.worktree!.entries
            .map((e) => `${e.repoRoot}\0${e.path}\0${e.branch}\0${e.baseBranch ?? ''}\0${e.baseCommit ?? ''}`)
            .join('|')}`,
      )
      .join('\n');
    if (
      this.pendingSummaryCache &&
      this.pendingSummaryCache.epoch === epoch &&
      this.pendingSummaryCache.rosterSig === rosterSig &&
      now - this.pendingSummaryCache.at < 5_000
    ) {
      return this.pendingSummaryCache.value;
    }
    const out: WorktreePendingSummary = {};
    const concurrency = Math.min(WORKTREE_PENDING_SUMMARY_CONCURRENCY, targets.length);
    let nextIdx = 0;
    const worker = async (): Promise<void> => {
      while (nextIdx < targets.length) {
        const s = targets[nextIdx++]!;
        try {
          out[s.meta.id] = await this.host.worktree.pendingSummary(s.meta.worktree!);
        } catch {
          /* 单会话探测失败视为无数据 */
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const ws = getWorktreeWriteState();
    if (ws.epoch === epoch && ws.activeWriters === 0 && gen === this.pendingSummaryCacheGen) {
      this.pendingSummaryCache = { at: Date.now(), epoch, rosterSig, value: out };
    }
    return out;
  }

  async worktreeManageList(): Promise<WorktreeManageList> {
    const probes = await this.host.worktree.manageScanCheckouts();
    const byPath = new Map<string, LiveSession>();
    const repoRoots = new Set<string>();
    for (const s of this.host.sessions.values()) {
      if (!s.meta.worktree) continue;
      for (const e of this.host.uniqueWorktreeEntries(s.meta.worktree)) {
        byPath.set(workspacePathKey(e.path), s);
        repoRoots.add(e.repoRoot);
      }
    }
    const checkouts: WorktreeManageCheckout[] = probes.map((p) => {
      if (p.repoRoot) repoRoots.add(p.repoRoot);
      const s =
        byPath.get(workspacePathKey(p.path)) ??
        (p.owner ? this.host.sessions.get(p.owner.sessionId) : undefined);
      return {
        ...p,
        session: s
          ? {
              id: s.meta.id,
              title: s.meta.title,
              archived: !!s.meta.archived,
              busy: this.manageBusyOf(s.meta.id),
            }
          : null,
      };
    });
    const branches = await this.host.worktree.manageScanBranches([...repoRoots]);
    return { checkouts, branches };
  }

  private manageBusyOf(sessionId: string): boolean {
    return this.host.isSessionBusy(sessionId) || (this.host.dispatchingCount.get(sessionId) ?? 0) > 0;
  }

  async worktreeManageRemoveCheckout(req: {
    path: string;
    force?: boolean;
  }): Promise<WorktreeManageRemoveCheckoutResult> {
    const key = workspacePathKey(req.path);
    const holders: LiveSession[] = [];
    for (const s of this.host.sessions.values()) {
      if (!s.meta.worktree) continue;
      if (this.host.uniqueWorktreeEntries(s.meta.worktree).some((e) => workspacePathKey(e.path) === key)) {
        holders.push(s);
      }
    }
    const isWithinCheckout = (p: string | undefined): boolean => !!p && isPathWithin(p, req.path);
    const busyInCheckout =
      holders.find((h) => this.manageBusyOf(h.meta.id)) ??
      [...this.host.sessions.values()].find(
        (s) =>
          this.manageBusyOf(s.meta.id) &&
          (isWithinCheckout(s.meta.cwd) ||
            s.meta.workspaceRoots?.some((r) => isWithinCheckout(r)) === true ||
            (s.meta.worktree !== undefined &&
              this.host
                .uniqueWorktreeEntries(s.meta.worktree)
                .some((e) => isPathWithin(req.path, e.path) || isPathWithin(e.path, req.path)))),
      );
    if (busyInCheckout) {
      throw new Error(
        L(
          `检出正被会话「${busyInCheckout.meta.title}」使用（执行中），结束后才能删除`,
          `Checkout is in use by session "${busyInCheckout.meta.title}" (running) — finish it before deleting`,
        ),
      );
    }
    const res = await this.host.worktree.manageRemoveCheckout(req.path, { force: req.force, keepBranch: holders.length > 0 });
    this.host.changes.clearDiffCaches?.();
    if (holders.length === 0) {
      await this.destroyUnreferencedWorktreeShadowRoots([req.path]);
    }
    return res;
  }

  private async destroyUnreferencedWorktreeShadowRoots(
    removedCheckouts: readonly string[],
    extraCandidates: readonly string[] = [],
  ): Promise<void> {
    const validRemoved = removedCheckouts.filter(Boolean);
    if (validRemoved.length === 0) return;
    const isUnderRemoved = (p: string): boolean => validRemoved.some((rc) => isPathWithin(p, rc));
    // 自动收集全部位于已移除检出子目录下的会话路径（兼容 monorepo entry.relCwd 与 worktreeMergeFinalize）。
    const candidates: string[] = [...validRemoved, ...extraCandidates];
    for (const s of this.host.sessions.values()) {
      if (s.meta.cwd && isUnderRemoved(s.meta.cwd)) candidates.push(s.meta.cwd);
      for (const r of s.meta.workspaceRoots ?? []) {
        if (r && isUnderRemoved(r)) candidates.push(r);
      }
    }
    // 按原始路径 sha1（shadowRepoNameFor）去重，确保 Windows 大小写/分隔符变体对应的真实影子目录均被清理；
    // 引用/归属判定仍按 pathKeyOf / isPathWithin 折叠比对。
    const seenRepos = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate || !isUnderRemoved(candidate)) continue;
      const repoId = shadowRepoNameFor(candidate);
      if (seenRepos.has(repoId)) continue;
      seenRepos.add(repoId);
      const key = workspacePathKey(candidate);
      const referenced = [...this.host.sessions.values()].some((x) => {
        // 检出目录已物理移除后，仅靠 cwd 挂在旧路径上、自身不持 meta.worktree 且已终态的派生会话（如赛马角色/XAgent）
        // 永远无法重建该目录，不得阻断其影子仓库销毁（根治 cs-1118-* 僵尸影子库泄漏）。
        if (!x.meta.worktree && this.host.policyOf(x.meta).familyLinked && !this.manageBusyOf(x.meta.id)) {
          return false;
        }
        if (x.meta.cwd && workspacePathKey(x.meta.cwd) === key) return true;
        if (x.meta.workspaceRoots?.some((r) => workspacePathKey(r) === key)) return true;
        if (
          x.meta.worktree &&
          this.host.uniqueWorktreeEntries(x.meta.worktree).some((e) => isPathWithin(candidate, e.path))
        ) {
          return true;
        }
        return false;
      });
      if (!referenced) {
        await this.host.changes.destroyRoot(candidate).catch(() => undefined);
      }
    }
  }

  private async rebindChangesRoot(
    sessionId: string,
    prevCwd: string,
    nextCwd: string,
    context: string,
    opts?: { preserveIsolateHistory?: boolean },
  ): Promise<void> {
    if (isSameWorkspacePath(prevCwd, nextCwd)) return;
    await this.host.changes.rebindRoot(sessionId, nextCwd, false, opts).catch((err) => {
      log.warn(
        'changes',
        `rebindRoot failed on ${context}`,
        { sessionId, cwd: nextCwd },
        err instanceof Error ? err : undefined,
      );
    });
  }

  async worktreeManageDeleteBranch(req: {
    repoRoot: string;
    branch: string;
    force?: boolean;
  }): Promise<void> {
    return this.host.worktree.manageDeleteBranch(req.repoRoot, req.branch, req.force);
  }

  async worktreeQuickCommit(req: {
    sessionId: string;
    title: string;
  }): Promise<WorktreeQuickCommitResult> {
    const s = this.host.require(req.sessionId);
    assertSessionWriteControlAllowed(s.meta, 'quickCommit');
    const wt = s.meta.worktree;
    if (!wt) throw this.host.createWorktreeError('MERGE_FAILED', 'not a worktree session');
    this.assertIdleForWorktreeOps(s, '提交', 'committing');
    const title = req.title.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!title) throw this.host.createWorktreeError('MERGE_FAILED', L('提交标题不能为空', 'commit title must not be empty'));
    const entries = await this.runWorktreeOp(s, '提交', 'committing', () =>
      this.host.worktree.quickCommit(wt, title),
    );
    const ok = entries.every((r) => r.status === 'done' || r.status === 'noop');
    const committed = entries.filter((r) => r.status === 'done');
    if (committed.length > 0) {
      this.host.changes.clearDiffCaches?.();
      const summary = committed.map((r) => `${r.branch}@${r.hash}`).join(', ');
      await this.host.appendSystemNote(s.meta.id, {
        kind: 'system',
        id: randomUUID(),
        turnId: -1,
        text: L(
          `📌 已在隔离区提交「${title}」（${summary}）。`,
          `📌 Committed in the isolated checkout: "${title}" (${summary}).`,
        ),
        createdAt: Date.now(),
      });
    }
    log.info('worktree', 'quick commit via panel', {
      sessionId: s.meta.id,
      ok,
      entries: entries.map((r) => r.status).join(','),
    });
    return { entries, ok };
  }

  async worktreeMergeApply(sessionId: string): Promise<WorktreeMergeApplyResult> {
    {
      const s = this.host.sessions.get(sessionId);
      if (s) assertSessionWriteControlAllowed(s.meta, 'worktreeMerge');
    }
    const s = this.host.require(sessionId);
    if (!s.meta.worktree) throw this.host.createWorktreeError('MERGE_FAILED', 'not a worktree session');
    this.assertIdleForWorktreeOps(s, '合并', 'merging');
    return this.runWorktreeOp(s, '合并', 'merging', async () => {
      await this.host.worktree.ensureAlive(s.meta.worktree!);
      await this.host.worktree
        .markOwnership(s.meta.worktree!, { sessionId: s.meta.id, engine: s.meta.engine })
        .catch((err) => {
          log.warn(
            'worktree',
            'ownership re-mark failed on merge apply',
            { sessionId: s.meta.id },
            err instanceof Error ? err : undefined,
          );
        });
      try {
        return await this.host.worktree.mergeApply(s.meta.worktree!);
      } finally {
        this.host.changes.clearDiffCaches?.();
      }
    });
  }

  async worktreeMergeAbort(sessionId: string): Promise<void> {
    {
      const s = this.host.sessions.get(sessionId);
      if (s) assertSessionWriteControlAllowed(s.meta, 'worktreeMerge');
    }
    const s = this.host.require(sessionId);
    if (!s.meta.worktree) return;
    this.assertIdleForWorktreeOps(s, '中止合并', 'aborting the merge');
    await this.runWorktreeOp(s, '中止合并', 'aborting the merge', async () => {
      try {
        await this.host.worktree.mergeAbort(s.meta.worktree!);
      } finally {
        this.host.changes.clearDiffCaches?.();
      }
    });
  }

  async worktreeMergeFinalize(req: WorktreeMergeFinalizeRequest): Promise<WorktreeMergeFinalizeResult> {
    const s = this.host.require(req.sessionId);
    assertSessionWriteControlAllowed(s.meta, 'worktreeMerge');
    const wt = s.meta.worktree;
    if (!wt) throw this.host.createWorktreeError('MERGE_FAILED', 'not a worktree session');
    this.assertIdleForWorktreeOps(s, '合并', 'merging');
    if (req.cleanup !== req.returnToSource) {
      throw this.host.createWorktreeError('MERGE_FAILED', L('清理与回源必须同时选择', 'cleanup and returnToSource must be paired'));
    }
    if (req.cleanup) {
      const lastRef = ![...this.host.sessions.values()].some(
        (x) => x.meta.id !== s.meta.id && this.host.sharesWorktree(x.meta.worktree, wt),
      );
      if (!lastRef) {
        throw this.host.createWorktreeError(
          'MERGE_FAILED',
          L(
            'fork/换引擎分支仍在共享该隔离区，不能清理（可保留隔离区合并）',
            'Branched sessions still share this isolated checkout; merge without cleanup',
          ),
        );
      }
    }
    return this.runWorktreeOp(s, '合并', 'merging', async () => {
      await this.host.worktree.ensureAlive(wt);
      await this.host.worktree
        .markOwnership(wt, { sessionId: s.meta.id, engine: s.meta.engine })
        .catch((err) => {
          log.warn(
            'worktree',
            'ownership re-mark failed on merge finalize',
            { sessionId: s.meta.id },
            err instanceof Error ? err : undefined,
          );
        });
      const rows: WorktreeMergeFinalizeEntry[] = [];
      const tips = new Map<string, string>();
      try {
        for (const e of this.host.uniqueWorktreeEntries(wt)) {
          try {
            const fin = await this.host.worktree.mergeFinalizeEntry(e);
            tips.set(e.path, fin.tip);
            rows.push({
              sourceRepo: e.sourceRepo,
              branch: e.branch,
              status: 'done',
              baseTip: fin.tip,
              ...(fin.autoStashed?.length ? { autoStashCount: fin.autoStashed.length } : {}),
            });
          } catch (err) {
            rows.push({
              sourceRepo: e.sourceRepo,
              branch: e.branch,
              status: 'error',
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      } finally {
        this.host.changes.clearDiffCaches?.();
      }
      const ok = rows.every((r) => r.status === 'done');
      let returned = false;
      const stashedTotal = rows.reduce((n, r) => n + (r.autoStashCount ?? 0), 0);
      const stashNote =
        stashedTotal > 0
          ? L(
              `\nℹ 源目录 ${stashedTotal} 个未提交改动已临时收起，合流后已自动恢复。`,
              `\nℹ ${stashedTotal} uncommitted change(s) in the source checkout were temporarily stashed and restored after the merge.`,
            )
          : '';
      let mergeNote: { id: string; text: string } | undefined;
      const prevCwd = s.meta.cwd;
      const prevRoots = s.meta.workspaceRoots ? [...s.meta.workspaceRoots] : [];
      const removedCheckouts: string[] = [];
      if (ok && req.cleanup) {
        const kept: string[] = [];
        for (const e of this.host.uniqueWorktreeEntries(wt)) {
          const r = await this.host.worktree.mergeCleanupEntry(e, tips.get(e.path)!).catch((err) => {
            log.warn(
              'worktree',
              'merge cleanup entry failed',
              { branch: e.branch, path: e.path },
              err instanceof Error ? err : undefined,
            );
            return 'failed' as const;
          });
          if (r === 'kept') kept.push(e.path);
          else if (r === 'removed') removedCheckouts.push(e.path);
        }
        const text = buildWorktreeMergeSummaryTextCompat(rows, kept, stashNote);
        const note: UnifiedMessage = {
          kind: 'system',
          id: randomUUID(),
          turnId: -1,
          text,
          createdAt: Date.now(),
        };
        mergeNote = { id: note.id, text };
        await this.host.appendSystemNote(s.meta.id, note);
      } else if (ok && stashedTotal > 0) {
        await this.host.appendSystemNote(s.meta.id, {
          kind: 'system',
          id: randomUUID(),
          turnId: -1,
          text: stashNote.trimStart(),
          createdAt: Date.now(),
        });
      }
      if (ok && req.returnToSource) {
        await this.rebindFromWorktree(s, wt, mergeNote);
        returned = true;
      }
      if (removedCheckouts.length > 0) {
        await this.destroyUnreferencedWorktreeShadowRoots(removedCheckouts, [prevCwd, ...prevRoots]);
      }
      log.info('worktree', 'merge finalized', {
        sessionId: s.meta.id,
        ok,
        cleanup: req.cleanup,
        returned,
        entries: rows.map((r) => r.status).join(','),
      });
      return { entries: rows, ok, returned };
    });
  }

  private async rebindFromWorktree(
    s: LiveSession,
    wt: SessionWorktree,
    mergeNote?: { id: string; text: string },
  ): Promise<void> {
    const prevCwd = s.meta.cwd;
    this.host.pinEngineSessionCwd(s);
    s.meta.cwd = this.host.mapWorktreeToRoot(wt, s.meta.cwd);
    if (s.meta.workspaceRoots) {
      s.meta.workspaceRoots = s.meta.workspaceRoots.map((r) => this.host.mapWorktreeToRoot(wt, r));
    }
    s.meta.worktree = undefined;
    this.host.persistMetas();
    await this.rebindChangesRoot(s.meta.id, prevCwd, s.meta.cwd, 'return from worktree');
    this.host.forward(s.meta.id, {
      type: 'session.meta',
      patch: { cwd: s.meta.cwd, workspaceRoots: s.meta.workspaceRoots, worktree: undefined },
    });
    const adapter = this.host.retireAdapter(s);
    await this.restartAfterRehome(s, adapter, rebindNote(s.meta.cwd), mergeNote);
  }

  async worktreeMigrate(req: WorktreeMigrateRequest): Promise<WorktreeMigrateResult> {
    const s = this.host.require(req.sessionId);
    assertSessionWriteControlAllowed(s.meta, 'worktreeMigrate');
    if (s.meta.chatMode !== 'work') {
      throw new Error(L('纯聊天会话不能迁移到隔离区', 'Chat sessions cannot migrate to an isolated worktree'));
    }
    if (s.meta.worktree) throw new Error(L('本会话已是隔离会话', 'This session is already isolated'));
    if (!this.host.policyOf(s.meta).worktreeMigratable) {
      throw new Error(L('赛马角色会话不支持隔离迁移', 'Race role sessions cannot migrate to an isolated worktree'));
    }
    assertCustomAcpReadyForRuntime(s.meta, Boolean(s.adapter));
    this.assertIdleForWorktreeOps(s, '迁移到隔离区', 'migrating to an isolated worktree');
    return this.runWorktreeOp(s, '迁移到隔离区', 'migrating to an isolated worktree', async () => {
      const roots = this.effectiveWorkspaceRoots(s.meta);
      if (roots.length === 0) throw this.host.createWorktreeError('NOT_GIT', s.meta.cwd);
      const created = await this.host.worktree.create(roots, s.meta.engine);
      const warnings = [...created.warnings];
      if (req.carryChanges) {
        try {
          const carried = await this.host.worktree.carryChanges(created.worktree.entries);
          warnings.push(...carried.warnings);
        } catch (err) {
          await this.host.worktree.cleanup(created.worktree).catch(() => undefined);
          throw err;
        }
      }
      await this.host.worktree
        .markOwnership(created.worktree, { sessionId: s.meta.id, engine: s.meta.engine })
        .catch((err) => {
          log.warn(
            'worktree',
            'ownership mark failed on migrate',
            { sessionId: s.meta.id },
            err instanceof Error ? err : undefined,
          );
        });
      await inheritCustomAcpWorktreeTrust({
        engine: s.meta.engine,
        profileId: s.meta.customAcpEngineId,
        worktree: created.worktree,
        sourcePaths: [s.meta.cwd, ...roots],
        mapSourceToTarget: (r) => this.host.mapRootToWorktree(created.worktree, r),
        isTrusted: (eng, root, pid) => this.host.trust.isTrusted(eng, root, pid),
        confirm: (eng, root, pid) => this.host.trust.confirm(eng, root, pid),
      });
      const prevCwd = s.meta.cwd;
      this.host.pinEngineSessionCwd(s);
      s.meta.cwd = this.host.mapRootToWorktree(created.worktree, s.meta.cwd);
      if (s.meta.workspaceRoots) {
        s.meta.workspaceRoots = s.meta.workspaceRoots.map((r) => this.host.mapRootToWorktree(created.worktree, r));
      }
      s.meta.worktree = created.worktree;
      this.host.persistMetas();
      await this.rebindChangesRoot(s.meta.id, prevCwd, s.meta.cwd, 'migrate to worktree');
      this.host.forward(s.meta.id, {
        type: 'session.meta',
        patch: { cwd: s.meta.cwd, workspaceRoots: s.meta.workspaceRoots, worktree: created.worktree },
      });
      const adapter = this.host.retireAdapter(s);
      await this.restartAfterRehome(
        s,
        adapter,
        worktreeMigrateNote(created.worktree.branch, s.meta.cwd),
      );
      if (warnings.length > 0) {
        await this.host.appendSystemNote(s.meta.id, {
          kind: 'system',
          id: randomUUID(),
          turnId: -1,
          text: warnings.map((w) => `⚠ ${w}`).join('\n'),
          createdAt: Date.now(),
        });
      }
      log.info('worktree', 'session migrated to worktree', {
        sessionId: s.meta.id,
        branch: created.worktree.branch,
        carried: req.carryChanges,
        warnings: warnings.length,
      });
      return { meta: { ...s.meta }, warnings };
    });
  }

  private branchOutHost(): WorktreeBranchOutHost {
    const extra = this.host.branchOut;
    if (!extra || !this.host.changes.inspectForIsolate || !this.host.worktree.inspectForIsolate) {
      throw new Error('worktree branch-out dependencies missing on WorktreeHost');
    }
    return {
      sessions: this.host.sessions,
      settings: this.host.settings,
      trust: this.host.trust,
      worktree: {
        create: (...args) => this.host.worktree.create(...args),
        // 严禁把 inspectForIsolate 解构成自由函数：WorktreeService / ChangeTracker 方法依赖内部 this（P0-2）。
        inspectForIsolate: (...args) => this.host.worktree.inspectForIsolate!(...args),
        markOwnership: (...args) => this.host.worktree.markOwnership(...args),
        cleanup: (...args) => this.host.worktree.cleanup(...args),
        ...(this.host.worktree.cleanupWithReport
          ? { cleanupWithReport: (...args) => this.host.worktree.cleanupWithReport!(...args) }
          : {}),
      },
      controlState: (s) => this.controlState(s),
      runWorktreeOp: (s, zh, en, fn, opts) => this.runWorktreeOp(s, zh, en, fn, opts),
      policyOf: (meta) => this.host.policyOf(meta),
      effectiveWorkspaceRoots: (meta) => this.effectiveWorkspaceRoots(meta),
      inspectChangesForIsolate: (sessionId, root, extraRoots) =>
        this.host.changes.inspectForIsolate!(sessionId, root, extraRoots),
      mapRootToWorktree: (wt, root) => this.host.mapRootToWorktree(wt, root),
      mapWorkspaceToWorktreeStrict:
        this.host.mapWorkspaceToWorktreeStrict ?? defaultMapWorkspaceToWorktreeStrict,
      createWorktreeError: (code, msg, residues) => this.host.createWorktreeError(code, msg, residues),
      getMessages: (sessionId) => this.host.getMessages(sessionId),
      appendSystemNote: (sessionId, note) => this.host.appendSystemNote(sessionId, note),
      currentModelFor: (sessionId) => this.host.currentModelFor(sessionId),
      replaySeedBudgetFor: (sessionId) => this.host.replaySeedBudgetFor(sessionId),
      persistMetas: () => this.host.persistMetas(),
      notify: this.host.notify,
      forward: (sessionId, event) => this.host.forward(sessionId, event),
      ...extra,
    };
  }

  worktreeIsolatePrecheck(req: WorktreeIsolatePrecheckRequest): Promise<WorktreeIsolatePrecheck> {
    return evaluateWorktreeIsolateEligibility(this.branchOutHost(), req.sessionId, {
      forPlan: req.forPlan,
      planRequestId: req.planRequestId,
    });
  }

  worktreeBranchToWorktree(req: WorktreeBranchToWorktreeRequest): Promise<WorktreeBranchToWorktreeResult> {
    const s = this.host.sessions.get(req.sessionId);
    if (s) assertSessionWriteControlAllowed(s.meta, 'worktreeIsolate');
    return branchSessionToWorktree(this.branchOutHost(), req);
  }

  worktreeImplementPlanInWorktree(req: WorktreeImplementPlanRequest): Promise<WorktreeImplementPlanResult> {
    const s = this.host.sessions.get(req.sessionId);
    if (s) assertSessionWriteControlAllowed(s.meta, 'worktreeIsolate');
    return implementPlanInWorktree(this.branchOutHost(), req);
  }
}

function buildWorktreeMergeSummaryTextCompat(
  rows: WorktreeMergeFinalizeEntry[],
  kept: string[],
  stashNote: string,
): string {
  return buildWorktreeMergeSummaryText({ rows, kept, stashNote });
}
