/**
 * worktreeIsolateProbe — 派生隔离 Worktree 的三态 Git 探测、逐检出清洁度复核与多根纯仓外核验。
 *
 * 复用 `gitRunner.ts` 的 `gitReadRaw`（固定 `LC_ALL=C` + 256MiB）、`NOT_GIT_REPO_RE`、
 * `probeRepoHead` 与 `dirtyFilesFor`（契约 393 软链豁免），以及 `sessionGitState.ts` 的
 * `classifySessionPathCandidate`（含悬空软链与嵌套仓 fail-closed）。
 */

import { log } from '../log/logger';
import { createScopedDirRealpathCache } from '../util/pathIdentity';
import { canonicalWorkspaceRoot, canonicalWorkspaceRootAsync, workspacePathKey } from '../workspace/workspacePaths';
import {
  dirtyFilesFor,
  gitErrTail,
  gitRead,
  gitReadRaw,
  NOT_GIT_REPO_RE,
  probeRepoHead,
} from './gitRunner';
import { classifySessionPathCandidate, countUncommittedSessionPaths } from './sessionGitState';

export interface RepoInfo {
  repoRoot: string;
  checkoutTop: string;
}

export type RepoProbeResult =
  | { kind: 'git'; repoRoot: string; checkoutTop: string }
  | { kind: 'non-git'; folder: string }
  | { kind: 'probe-failed'; folder: string; reason: string };

export type CheckoutCleanCheckResult =
  | { ok: true; headKind: 'sha' | 'unborn'; headSha: string }
  | { ok: false; kind: 'dirty'; dirtyCount: number }
  | { ok: false; kind: 'probe-failed'; reason: string };

export type IsolateSessionPathMode = 'single-root-committed' | 'multi-root-zero-change';

export interface InspectWorktreeForIsolateOptions {
  readonly sessionPathMode?: IsolateSessionPathMode;
  readonly sessionChangedAbsPaths?: readonly string[];
  readonly sessionChangedTotalCount?: number;
  /** 可选注入：保留 `WorktreeService.dirtyFilesFor` 的单测 spy 接缝。 */
  readonly dirtyFilesFn?: (checkoutPath: string) => Promise<string[]>;
}

export interface InspectWorktreeForIsolateResult {
  available: boolean;
  nonGitFolders: string[];
  probeFailedFolders?: string[];
  baseBranches: string[];
  sourceDirtyCount: number;
  sourceDirtyCheckFailed?: boolean;
  sourceDirtyFailedFolders?: string[];
  uncommittedSessionChangedCount?: number;
  inWorkspaceSessionChangedCount?: number;
  externalSessionChangedCount?: number;
  sessionCommitCheckFailed?: boolean;
}

/** 三态 Git 仓库探测（固定英文 locale，区分真实非 Git 目录与权限/超时/缺 git 故障）。 */
export async function probeRepoInfo(folder: string): Promise<RepoProbeResult> {
  const topRes = await gitReadRaw(folder, ['rev-parse', '--show-toplevel'], 15000);
  if (topRes.code !== 0) {
    const detail = gitErrTail(topRes);
    if (topRes.code > 0 && NOT_GIT_REPO_RE.test(topRes.stderr)) {
      return { kind: 'non-git', folder };
    }
    return {
      kind: 'probe-failed',
      folder,
      reason: detail || `git rev-parse exited with code ${topRes.code}`,
    };
  }
  const rawTop = topRes.stdout.trim();
  if (!rawTop) {
    return { kind: 'probe-failed', folder, reason: 'git rev-parse returned empty path' };
  }

  const listRes = await gitReadRaw(folder, ['worktree', 'list', '--porcelain'], 15000);
  if (listRes.code !== 0) {
    return {
      kind: 'probe-failed',
      folder,
      reason: gitErrTail(listRes) || `git worktree list exited with code ${listRes.code}`,
    };
  }
  const first = listRes.stdout.split(/\r?\n/).find((l) => l.startsWith('worktree '));
  const rawRepoRoot = first ? first.slice('worktree '.length).trim() : rawTop;
  const [repoRoot, checkoutTop] = await Promise.all([
    canonicalWorkspaceRootAsync(rawRepoRoot),
    canonicalWorkspaceRootAsync(rawTop),
  ]);
  return {
    kind: 'git',
    repoRoot,
    checkoutTop,
  };
}

/** 核验单个源检出处于干净状态并读取三态 HEAD（供 create 前后及跨仓终态复核共用）。 */
export async function verifyCheckoutCleanWithHead(
  canonicalTop: string,
  dirtyFilesFn: (checkoutPath: string) => Promise<string[]> = dirtyFilesFor,
): Promise<CheckoutCleanCheckResult> {
  const [head, dirtyRes] = await Promise.all([
    probeRepoHead(canonicalTop),
    dirtyFilesFn(canonicalTop).then(
      (files) => ({ ok: true as const, files }),
      (err: unknown) => ({
        ok: false as const,
        reason: err instanceof Error ? err.message : String(err),
      }),
    ),
  ]);
  if (head.kind === 'error') {
    return { ok: false, kind: 'probe-failed', reason: `HEAD probe failed for ${canonicalTop}` };
  }
  if (!dirtyRes.ok) {
    return { ok: false, kind: 'probe-failed', reason: dirtyRes.reason };
  }
  if (dirtyRes.files.length > 0) {
    return { ok: false, kind: 'dirty', dirtyCount: dirtyRes.files.length };
  }
  return {
    ok: true,
    headKind: head.kind,
    headSha: head.kind === 'sha' ? head.sha : '',
  };
}

/**
 * 派生隔离 Worktree 的只读 Git 探测。
 * - `single-root-committed`：单仓核验 `sessionChangedAbsPaths` 是否已全部进 HEAD；
 * - `multi-root-zero-change`：逐检出核验每条路径是否词法+物理+悬空软链均属纯仓外（支持同仓并列子目录）。
 */
export async function inspectWorktreeForIsolate(
  folders: string[],
  opts?: InspectWorktreeForIsolateOptions,
): Promise<InspectWorktreeForIsolateResult> {
  const dirtyFilesFn = opts?.dirtyFilesFn ?? dirtyFilesFor;
  const nonGitFolders: string[] = [];
  const probeFailedFolders: string[] = [];
  const seenCheckouts = new Set<string>();
  const checkoutInfos: Array<{ rawTop: string; canonicalTop: string }> = [];
  const folderPairs: Array<{ raw: string; canonical: string }> = [];

  for (const raw of folders) {
    const folder = canonicalWorkspaceRoot(raw);
    folderPairs.push({ raw, canonical: folder });
    const probed = await probeRepoInfo(folder);
    if (probed.kind === 'non-git') {
      nonGitFolders.push(raw);
      continue;
    }
    if (probed.kind === 'probe-failed') {
      probeFailedFolders.push(raw);
      log.warn('worktree', 'isolate repo probe failed', { folder: raw, reason: probed.reason });
      continue;
    }
    const key = workspacePathKey(probed.checkoutTop);
    if (!seenCheckouts.has(key)) {
      seenCheckouts.add(key);
      checkoutInfos.push({ rawTop: probed.checkoutTop, canonicalTop: probed.checkoutTop });
    }
  }

  const baseBranches: string[] = [];
  let sourceDirtyCount = 0;
  let sourceDirtyCheckFailed = false;
  const sourceDirtyFailedFolders: string[] = [];
  for (const { canonicalTop } of checkoutInfos) {
    const branch = (await gitRead(canonicalTop, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '')).trim();
    if (branch) baseBranches.push(branch);
    const dirty = await dirtyFilesFn(canonicalTop).catch((err: unknown) => {
      sourceDirtyCheckFailed = true;
      sourceDirtyFailedFolders.push(canonicalTop);
      log.warn('worktree', 'isolate source dirty check failed', { checkout: canonicalTop }, err instanceof Error ? err : undefined);
      return [];
    });
    sourceDirtyCount += dirty.length;
  }

  const available = folders.length > 0 && nonGitFolders.length === 0 && probeFailedFolders.length === 0;
  const sessionPaths = opts?.sessionChangedAbsPaths ?? [];
  const totalReported = opts?.sessionChangedTotalCount ?? sessionPaths.length;
  const mode: IsolateSessionPathMode =
    opts?.sessionPathMode ?? (folders.length > 1 ? 'multi-root-zero-change' : 'single-root-committed');

  let uncommittedSessionChangedCount: number | undefined;
  let inWorkspaceSessionChangedCount: number | undefined;
  let externalSessionChangedCount: number | undefined;
  let sessionCommitCheckFailed: boolean | undefined;

  if (totalReported > 0 || sessionPaths.length > 0) {
    if (!available) {
      if (mode === 'multi-root-zero-change') {
        inWorkspaceSessionChangedCount = Math.max(totalReported, sessionPaths.length);
      } else {
        uncommittedSessionChangedCount = Math.max(totalReported, sessionPaths.length);
      }
    } else if (mode === 'multi-root-zero-change') {
      const nestedCache = new Map<string, boolean>();
      const dirCache = createScopedDirRealpathCache();
      const externalKeys = new Set<string>();
      let inWorkspace = Math.max(0, totalReported - sessionPaths.length);
      for (const rawAbs of sessionPaths) {
        let allExternal = true;
        let candidateExternalKey: string | undefined;
        for (const checkout of checkoutInfos) {
          const classified = classifySessionPathCandidate(
            checkout.rawTop,
            checkout.canonicalTop,
            rawAbs,
            folderPairs,
            nestedCache,
            dirCache,
          );
          if (classified.kind !== 'external') {
            allExternal = false;
            break;
          }
          candidateExternalKey = classified.key;
        }
        if (allExternal && candidateExternalKey) {
          externalKeys.add(candidateExternalKey);
        } else if (!allExternal) {
          inWorkspace += 1;
        }
      }
      inWorkspaceSessionChangedCount = inWorkspace;
      if (externalKeys.size > 0) {
        externalSessionChangedCount = externalKeys.size;
      }
    } else if (checkoutInfos.length === 1) {
      const res = await countUncommittedSessionPaths(
        checkoutInfos[0]!.rawTop,
        checkoutInfos[0]!.canonicalTop,
        sessionPaths,
        folderPairs,
      );
      uncommittedSessionChangedCount = res.uncommittedCount + Math.max(0, totalReported - sessionPaths.length);
      if (res.externalCount > 0) externalSessionChangedCount = res.externalCount;
      if (res.checkFailed) sessionCommitCheckFailed = true;
    } else {
      uncommittedSessionChangedCount = Math.max(totalReported, sessionPaths.length);
    }
  }

  return {
    available,
    nonGitFolders,
    ...(probeFailedFolders.length > 0 ? { probeFailedFolders } : {}),
    baseBranches,
    sourceDirtyCount,
    ...(sourceDirtyCheckFailed ? { sourceDirtyCheckFailed: true } : {}),
    ...(sourceDirtyFailedFolders.length > 0 ? { sourceDirtyFailedFolders } : {}),
    ...(uncommittedSessionChangedCount !== undefined ? { uncommittedSessionChangedCount } : {}),
    ...(inWorkspaceSessionChangedCount !== undefined ? { inWorkspaceSessionChangedCount } : {}),
    ...(externalSessionChangedCount !== undefined ? { externalSessionChangedCount } : {}),
    ...(sessionCommitCheckFailed ? { sessionCommitCheckFailed: true } : {}),
  };
}
