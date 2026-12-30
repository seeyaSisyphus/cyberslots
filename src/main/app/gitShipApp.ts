/**
 * gitShipApp — 会话级轻量 Git 收口应用层编排服务（仅依赖 GitShipSessionsPort + Git 领域内核）。
 *
 * 纪律：
 *  - 严禁注入 WorktreeAppService / ChangeTracker / SessionManager / coordinator 私有字段；
 *  - 写入口一律以服务端 effectiveWorkspaceRoots(meta) 重算合法 checkoutKey 白名单，禁信 IPC 传入路径。
 */

import { join } from 'node:path';

import {
  formatGitErrorOutput,
  GIT_OTHER_DIRTY_CAP,
  sortGitFiles,
  type GitCommitPlanBlockedItem,
  type GitCommitPlanEntry,
  type GitCommitPlanRepo,
  type GitCommitRepoResult,
  type GitCommitRequest,
  type GitCommitResult,
  type GitPushRepoResult,
  type GitPushRequest,
  type GitPushResult,
  type SessionGitCommitPlan,
  type SessionGitStatus,
} from '@shared/gitShip';
import type { SessionChangeEntry } from '@shared/ipc';
import { canonicalPathOrAncestorOf } from '../util/pathIdentity';
import { workspacePathKey } from '../workspace/workspacePaths';
import { commitCheckout, pushBranch } from '../worktree/gitShipOps';
import {
  computePathSignature,
  expandPorcelainEntries,
  isInsideNestedGitRepo,
  isUnmergedCode,
  netActionOfCodes,
  probeSessionGitStatus,
  probeSessionGitStatusWithPorcelain,
  readGitlinkPaths,
} from '../worktree/gitShipProbe';
import type { GitShipSessionsPort } from './gitShipPort';

const GIT_COMMIT_MSG_MAX_BYTES = 128 * 1024;
const SESSION_STATUS_TTL_MS = 2_000;

interface StatusFlightEntry {
  promise: Promise<SessionGitStatus>;
  gen: number;
}

export interface GitShipAppDeps {
  sessions: GitShipSessionsPort;
}

function normKey(p: string): string {
  // 已删除文件 realpath 必然失败，退回词法会保留 Windows 8.3 短名（RUNNER~1）与根的
  // 长名（runneradmin）判成两个身份；改按「最深存在祖先」归一，尾部段原样拼回。
  return workspacePathKey(canonicalPathOrAncestorOf(p));
}

function isUnderRoot(root: string, absPath: string): boolean {
  const rk = normKey(root);
  const ak = normKey(absPath);
  return ak === rk || ak.startsWith(rk.endsWith('/') ? rk : `${rk}/`);
}

function isUncommittedShadowEntry(entry: SessionChangeEntry): boolean {
  return entry.status !== 'accepted' && entry.gitState !== 'committed' && entry.gitState !== 'ignored';
}

export class GitShipAppService {
  private readonly statusCache = new Map<string, { at: number; data: SessionGitStatus }>();
  private readonly statusInFlight = new Map<string, StatusFlightEntry>();
  private readonly statusGen = new Map<string, number>();

  constructor(private readonly deps: GitShipAppDeps) {}

  private invalidateStatusCache(sessionId: string): void {
    this.statusGen.set(sessionId, (this.statusGen.get(sessionId) ?? 0) + 1);
    this.statusCache.delete(sessionId);
    this.statusInFlight.delete(sessionId);
  }

  async sessionStatus(sessionId: string, opts?: { fresh?: boolean }): Promise<SessionGitStatus> {
    const meta = this.deps.sessions.metaOf(sessionId);
    if (!meta || meta.chatMode !== 'work') {
      return { repos: [], nonGitRoots: [], probeFailures: [], isWorktree: false };
    }
    const fresh = opts?.fresh === true;
    if (!fresh) {
      const cached = this.statusCache.get(sessionId);
      if (cached && Date.now() - cached.at < SESSION_STATUS_TTL_MS) {
        return cached.data;
      }
      const inflight = this.statusInFlight.get(sessionId);
      if (inflight) return inflight.promise;
    } else {
      this.statusGen.set(sessionId, (this.statusGen.get(sessionId) ?? 0) + 1);
      this.statusCache.delete(sessionId);
    }
    const gen = this.statusGen.get(sessionId) ?? 0;
    const roots = this.deps.sessions.effectiveWorkspaceRoots(meta);
    const entry: StatusFlightEntry = {
      gen,
      promise: probeSessionGitStatus(roots, meta.cwd, meta.worktree, { fresh })
        .then((data) => {
          if ((this.statusGen.get(sessionId) ?? 0) === gen) {
            this.statusCache.set(sessionId, { at: Date.now(), data });
          }
          return data;
        })
        .finally(() => {
          if (this.statusInFlight.get(sessionId) === entry) {
            this.statusInFlight.delete(sessionId);
          }
        }),
    };
    this.statusInFlight.set(sessionId, entry);
    return entry.promise;
  }

  async commitPlan(sessionId: string): Promise<SessionGitCommitPlan> {
    const meta = this.deps.sessions.metaOf(sessionId);
    if (!meta || meta.chatMode !== 'work') {
      return { repos: [], nonGitFileCounts: {}, shadowUnseenCount: 0, probeFailures: [], isWorktree: false };
    }
    const roots = this.deps.sessions.effectiveWorkspaceRoots(meta);
    const [{ status, porcelainByCheckout }, changes] = await Promise.all([
      probeSessionGitStatusWithPorcelain(roots, meta.cwd, meta.worktree, { fresh: true }),
      this.deps.sessions.changesForPlan(sessionId),
    ]);

    const changeByKey = new Map<string, SessionChangeEntry>();
    for (const entry of changes) {
      changeByKey.set(normKey(entry.path), entry);
    }
    const matchedShadowKeys = new Set<string>();

    const nonGitFileCounts: Record<string, number> = {};
    for (const ngRoot of status.nonGitRoots) {
      let count = 0;
      for (const entry of changes) {
        if (isUncommittedShadowEntry(entry) && isUnderRoot(ngRoot, entry.path)) {
          count += 1;
          matchedShadowKeys.add(normKey(entry.path));
        }
      }
      if (count > 0) nonGitFileCounts[ngRoot] = count;
    }

    const repos: GitCommitPlanRepo[] = [];
    for (const repoStatus of status.repos) {
      let porcelain: Awaited<ReturnType<typeof expandPorcelainEntries>>;
      let gitlinks: Set<string>;
      try {
        const preExpanded = porcelainByCheckout.get(repoStatus.checkoutKey);
        [porcelain, gitlinks] = await Promise.all([
          preExpanded ? Promise.resolve(preExpanded) : expandPorcelainEntries(repoStatus.checkoutTop),
          readGitlinkPaths(repoStatus.checkoutTop),
        ]);
      } catch (err) {
        status.probeFailures.push({
          checkoutKey: repoStatus.checkoutKey,
          root: repoStatus.checkoutTop,
          code: 'PROBE_FAILED',
          detail: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      const blocked: GitCommitPlanBlockedItem[] = [];
      const candidates: Array<{
        rel: string;
        absPath: string;
        netAction: GitCommitPlanEntry['netAction'];
        isGitlink: boolean;
        change?: SessionChangeEntry;
      }> = [];

      for (const [rel, codes] of porcelain.byPath) {
        const absPath = join(repoStatus.checkoutTop, ...rel.split('/'));
        const absKey = normKey(absPath);
        const change = changeByKey.get(absKey);
        const isGitlink = gitlinks.has(rel);
        const markBlockedShadow = (nestedDir = false): void => {
          if (change) matchedShadowKeys.add(absKey);
          if (nestedDir) {
            for (const entry of changes) {
              if (isUnderRoot(absPath, entry.path)) matchedShadowKeys.add(normKey(entry.path));
            }
          }
        };
        if (codes.some(isUnmergedCode)) {
          markBlockedShadow();
          blocked.push({ path: rel, reason: 'conflict' });
          continue;
        }
        if (!isGitlink && (await isInsideNestedGitRepo(repoStatus.checkoutTop, rel))) {
          markBlockedShadow(true);
          blocked.push({ path: rel, reason: 'nested-repo' });
          continue;
        }
        if (codes.includes('??') && codes.some((c) => c[0] === 'D')) {
          markBlockedShadow();
          blocked.push({ path: rel, reason: 'rm-cached' });
          continue;
        }
        if (codes.some((c) => c === 'AD')) {
          markBlockedShadow();
          blocked.push({ path: rel, reason: 'staged-deleted' });
          continue;
        }
        if (change) matchedShadowKeys.add(absKey);
        candidates.push({
          rel,
          absPath,
          netAction: netActionOfCodes(codes),
          isGitlink,
          change,
        });
      }

      const claimantsByAbs = await this.deps.sessions.pathClaimants(
        sessionId,
        repoStatus.checkoutTop,
        candidates.map((c) => c.absPath),
      );

      const exclusiveRaw: typeof candidates = [];
      const sharedOrExternalRaw: typeof candidates = [];
      const worktreeRaw: typeof candidates = [];
      const otherDirtyRaw: typeof candidates = [];

      for (const item of candidates) {
        const claimants = claimantsByAbs.get(item.absPath);
        const hasOther = Boolean(claimants && claimants.length > 0);
        if (status.isWorktree && repoStatus.isLinkedWorktree) {
          worktreeRaw.push(item);
        } else if (item.change && isUncommittedShadowEntry(item.change)) {
          if (hasOther || item.change.externalModified) sharedOrExternalRaw.push(item);
          else exclusiveRaw.push(item);
        } else {
          otherDirtyRaw.push(item);
        }
      }

      const sortRaw = (list: typeof candidates): typeof candidates =>
        sortGitFiles(list.map((c) => ({ ...c, path: c.rel }))).map(({ path: _p, ...rest }) => rest);

      const sortedExclusive = sortRaw(exclusiveRaw);
      const sortedShared = sortRaw(sharedOrExternalRaw);
      const sortedWorktree = sortRaw(worktreeRaw);
      const sortedOtherAll = sortRaw(otherDirtyRaw);

      // 先对 gitlink 剔除脏子模块并归入 blocked，再精确计算 otherDirtyTotal / otherDirtyTruncated。
      const filterDirtyGitlinks = async (list: typeof candidates): Promise<Array<{ item: (typeof candidates)[number]; signature?: string }>> => {
        const kept: Array<{ item: (typeof candidates)[number]; signature?: string }> = [];
        for (const item of list) {
          if (item.isGitlink) {
            const sig = await computePathSignature(repoStatus.checkoutTop, item.rel, true);
            if (sig.endsWith(':dirty')) {
              blocked.push({ path: item.rel, reason: 'gitlink-dirty' });
              continue;
            }
            kept.push({ item, signature: sig });
          } else {
            kept.push({ item });
          }
        }
        return kept;
      };

      const [keptExclusive, keptShared, keptWorktree, keptOtherAll] = await Promise.all([
        filterDirtyGitlinks(sortedExclusive),
        filterDirtyGitlinks(sortedShared),
        filterDirtyGitlinks(sortedWorktree),
        filterDirtyGitlinks(sortedOtherAll),
      ]);
      const otherDirtyTotal = keptOtherAll.length;
      const otherDirtyTruncated = otherDirtyTotal > GIT_OTHER_DIRTY_CAP;
      const keptOther = otherDirtyTruncated ? keptOtherAll.slice(0, GIT_OTHER_DIRTY_CAP) : keptOtherAll;

      const buildEntries = async (
        list: Array<{ item: (typeof candidates)[number]; signature?: string }>,
      ): Promise<GitCommitPlanEntry[]> => {
        const out: GitCommitPlanEntry[] = [];
        for (const { item, signature: precomputed } of list) {
          const signature = precomputed ?? (await computePathSignature(repoStatus.checkoutTop, item.rel, item.isGitlink));
          const claimants = claimantsByAbs.get(item.absPath);
          out.push({
            path: item.rel,
            absPath: item.absPath,
            netAction: item.netAction,
            ...(item.change ? { adds: item.change.adds, dels: item.change.dels } : {}),
            signature,
            ...(item.change?.gitState ? { gitState: item.change.gitState } : {}),
            ...(item.change?.externalModified ? { externalModified: true } : {}),
            ...(claimants && claimants.length > 0 ? { claimants: [...claimants] } : {}),
          });
        }
        return sortGitFiles(out);
      };

      const [exclusive, sharedOrExternal, worktreeFiles, otherDirty] = await Promise.all([
        buildEntries(keptExclusive),
        buildEntries(keptShared),
        buildEntries(keptWorktree),
        buildEntries(keptOther),
      ]);

      blocked.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

      repos.push({
        status: repoStatus,
        exclusive,
        sharedOrExternal,
        worktreeFiles,
        otherDirty,
        otherDirtyTotal,
        otherDirtyTruncated,
        blocked,
      });
    }

    let shadowUnseenCount = 0;
    for (const entry of changes) {
      if (
        isUncommittedShadowEntry(entry) &&
        !matchedShadowKeys.has(normKey(entry.path)) &&
        !status.probeFailures.some((f) => f.root && isUnderRoot(f.root, entry.path))
      ) {
        shadowUnseenCount += 1;
      }
    }

    return {
      repos,
      nonGitFileCounts,
      shadowUnseenCount,
      probeFailures: status.probeFailures,
      isWorktree: status.isWorktree,
    };
  }

  async commit(req: GitCommitRequest): Promise<GitCommitResult> {
    if (!req || typeof req.sessionId !== 'string' || !Array.isArray(req.repos)) {
      throw new Error('invalid commit request');
    }
    const normEntryPath = (p: string): string =>
      p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/{2,}/g, '/');
    const seenKeys = new Set<string>();
    for (const item of req.repos) {
      if (!item || typeof item.checkoutKey !== 'string' || typeof item.expectedBranch !== 'string' || typeof item.expectedHead !== 'string' || typeof item.message !== 'string' || !Array.isArray(item.entries)) {
        throw new Error('invalid commit repo item');
      }
      if (Buffer.byteLength(item.message, 'utf8') > GIT_COMMIT_MSG_MAX_BYTES) {
        throw new Error('commit message exceeds 128KB limit');
      }
      if (seenKeys.has(item.checkoutKey)) {
        throw new Error(`duplicate checkoutKey in commit request: ${item.checkoutKey}`);
      }
      seenKeys.add(item.checkoutKey);
      const entryPaths = new Set<string>();
      for (const e of item.entries) {
        if (!e || typeof e.path !== 'string' || typeof e.signature !== 'string') {
          throw new Error('invalid entry in commit request');
        }
        const np = normEntryPath(e.path);
        if (!np || entryPaths.has(np)) {
          throw new Error(`invalid or duplicate entry path in commit request: ${e.path}`);
        }
        entryPaths.add(np);
      }
    }
    this.deps.sessions.assertGitWritable(req.sessionId, 'gitCommit');
    const meta = this.deps.sessions.metaOf(req.sessionId);
    if (!meta) throw new Error('session not found');
    const roots = this.deps.sessions.effectiveWorkspaceRoots(meta);
    const status = await probeSessionGitStatus(roots, meta.cwd, meta.worktree, { fresh: true });
    const whitelist = new Map(status.repos.map((r) => [r.checkoutKey, r]));

    return this.deps.sessions.runGitWrite(req.sessionId, 'commit', async () => {
      // 探测 await 窗口期后复核可写闸，防期间归档/删除/派发子任务。
      this.deps.sessions.assertGitWritable(req.sessionId, 'gitCommit');
      const results: GitCommitRepoResult[] = [];
      for (const item of req.repos) {
        const allowed = whitelist.get(item.checkoutKey);
        if (!allowed) {
          const fmt = formatGitErrorOutput('checkout is not part of this session workspace');
          results.push({
            checkoutKey: item.checkoutKey,
            repoLockKey: '',
            branch: item.expectedBranch,
            status: 'error',
            code: 'PROBE_FAILED',
            stderrTail: fmt.stderrTail,
            detail: fmt.detail,
            truncated: fmt.truncated,
          });
          continue;
        }
        if (!item.message.trim()) {
          const fmt = formatGitErrorOutput('commit message is required');
          results.push({
            checkoutKey: allowed.checkoutKey,
            repoLockKey: allowed.repoLockKey,
            branch: item.expectedBranch,
            status: 'error',
            code: 'UNKNOWN',
            stderrTail: fmt.stderrTail,
            detail: fmt.detail,
            truncated: fmt.truncated,
          });
          continue;
        }
        const res = await commitCheckout({
          mode: 'selected-paths',
          checkoutKey: allowed.checkoutKey,
          repoLockKey: allowed.repoLockKey,
          checkoutTop: allowed.checkoutTop,
          expectedBranch: item.expectedBranch,
          expectedHead: item.expectedHead,
          message: item.message,
          entries: item.entries,
        });
        results.push(res);
        // HOOK_FAILED 也可能已由 lint-staged 等钩子改写工作树，同样失效 diff 缓存。
        if (res.status === 'done' || res.code === 'HOOK_FAILED') {
          this.invalidateStatusCache(req.sessionId);
          await this.deps.sessions.invalidateChangesForTarget(allowed.checkoutKey, 'checkout');
        }
      }
      return { results };
    });
  }

  async push(req: GitPushRequest): Promise<GitPushResult> {
    if (!req || typeof req.sessionId !== 'string' || !Array.isArray(req.repos)) {
      throw new Error('invalid push request');
    }
    const seenKeys = new Set<string>();
    for (const item of req.repos) {
      if (
        !item ||
        typeof item.checkoutKey !== 'string' ||
        typeof item.expectedBranch !== 'string' ||
        typeof item.expectedHead !== 'string' ||
        (item.remote !== undefined && typeof item.remote !== 'string') ||
        (item.remoteBranch !== undefined && typeof item.remoteBranch !== 'string') ||
        (item.setUpstream !== undefined && typeof item.setUpstream !== 'boolean')
      ) {
        throw new Error('invalid push repo item');
      }
      if (seenKeys.has(item.checkoutKey)) {
        throw new Error(`duplicate checkoutKey in push request: ${item.checkoutKey}`);
      }
      seenKeys.add(item.checkoutKey);
    }
    this.deps.sessions.assertGitWritable(req.sessionId, 'gitPush');
    const meta = this.deps.sessions.metaOf(req.sessionId);
    if (!meta) throw new Error('session not found');
    const roots = this.deps.sessions.effectiveWorkspaceRoots(meta);
    const status = await probeSessionGitStatus(roots, meta.cwd, meta.worktree, { fresh: true });
    const whitelist = new Map(status.repos.map((r) => [r.checkoutKey, r]));

    const results: GitPushRepoResult[] = [];
    for (const item of req.repos) {
      this.deps.sessions.assertGitWritable(req.sessionId, 'gitPush');
      const allowed = whitelist.get(item.checkoutKey);
      if (!allowed) {
        const fmt = formatGitErrorOutput('checkout is not part of this session workspace');
        results.push({
          checkoutKey: item.checkoutKey,
          repoLockKey: '',
          branch: item.expectedBranch,
          status: 'error',
          code: 'PROBE_FAILED',
          stderrTail: fmt.stderrTail,
          detail: fmt.detail,
          truncated: fmt.truncated,
        });
        continue;
      }
      const res = await pushBranch({
        checkoutKey: allowed.checkoutKey,
        repoLockKey: allowed.repoLockKey,
        checkoutTop: allowed.checkoutTop,
        expectedBranch: item.expectedBranch,
        expectedHead: item.expectedHead,
        ...(item.remote !== undefined ? { remote: item.remote } : {}),
        ...(item.remoteBranch !== undefined ? { remoteBranch: item.remoteBranch } : {}),
        ...(item.setUpstream !== undefined ? { setUpstream: item.setUpstream } : {}),
      });
      results.push(res);
      if (res.status === 'done') {
        this.invalidateStatusCache(req.sessionId);
        await this.deps.sessions.invalidateChangesForTarget(allowed.repoLockKey, 'repo');
      }
    }
    return { results };
  }
}
