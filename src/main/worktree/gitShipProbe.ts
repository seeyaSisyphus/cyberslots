/**
 * gitShipProbe — 会话级轻量 Git 只读探测内核（repoRoot/checkoutTop 双键去重、
 * 三态 probe-failed、-uall 展开未跟踪目录、结构化 TOCTOU 签名、双领先指标、
 * 与 pushBranch 同源的 §5.4 推送目标解析器）。
 *
 * 全程只读 GIT_OPTIONAL_LOCKS=0 + 受 gitReadSemaphore 并发限流。
 */

import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

/** lstat 视角探测存在性：仅 ENOENT 返回 missing；EACCES/ENOTDIR/ELOOP 等 fail-closed 返回 error。 */
async function probePathExists(p: string): Promise<'exists' | 'missing' | 'error'> {
  try {
    await lstat(p);
    return 'exists';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'error';
  }
}

/** 读取真实索引中全部 gitlink (160000) 路径集合；失败抛错以保 fail-closed。 */
export async function readGitlinkPaths(checkoutTop: string): Promise<Set<string>> {
  const res = await gitReadRaw(checkoutTop, ['ls-files', '--stage', '-z'], 15_000);
  if (res.code !== 0) {
    throw new Error(res.stderr || `git ls-files --stage failed (code=${res.code})`);
  }
  const out = new Set<string>();
  for (const rec of res.stdout.split('\0')) {
    const m = rec.match(/^(\d+) [0-9a-f]+ \d+\t([\s\S]+)$/);
    if (m && m[1] === '160000') out.add(m[2]!);
  }
  return out;
}

import type {
  GitProbeFailure,
  GitRepoOpKind,
  GitRepoStatus,
  GitShipNetAction,
  SessionGitStatus,
} from '@shared/gitShip';
import { isSafeShortBranchInput, isUrlLikeRemote } from '@shared/gitShip';
import type { SessionWorktree } from '@shared/types';
import { parsePorcelainV1Z, type PorcelainV1ZRecord } from '../util/gitPathspec';
import { canonicalWorkspaceRoot, canonicalWorkspaceRootAsync, workspacePathKey } from '../workspace/workspacePaths';

async function canonicalWorkspaceKeyAsync(raw: string): Promise<string> {
  return workspacePathKey(await canonicalWorkspaceRootAsync(raw));
}

function createWorkspaceKeyMemo(): (raw: string) => Promise<string> {
  const cache = new Map<string, Promise<string>>();
  return (raw: string): Promise<string> => {
    const existing = cache.get(raw);
    if (existing) return existing;
    const p = canonicalWorkspaceKeyAsync(raw);
    cache.set(raw, p);
    return p;
  };
}

/** 保持旧 `.find()` 命中即停短路语义（排在匹配项之后的非法路径不会提前 reject 整次探测），并复用单次调用键缓存。 */
async function findWorktreeEntryByCheckoutKey(
  entries: SessionWorktree['entries'] | undefined,
  checkoutKey: string,
  keyFor: (raw: string) => Promise<string>,
): Promise<SessionWorktree['entries'][number] | undefined> {
  if (!entries) return undefined;
  for (const entry of entries) {
    if ((await keyFor(entry.path)) === checkoutKey) return entry;
  }
  return undefined;
}
import { checkoutGitSnapshotService, statToken } from './checkoutGitSnapshotService';
import { gitReadRaw, LIT, probeRepoHead } from './gitRunner';
import { isSharedDepLinkCandidate, isUnderSharedDepLinks, listSharedDepLinks } from './sharedDeps';
import { probeRepoInfo } from './worktreeIsolateProbe';

const LARGE_FILE_HASH_THRESHOLD_BYTES = 16 * 1024 * 1024;
export const GIT_PROBE_TIMEOUT_MS = 15_000;

export interface PushTargetResolution {
  kind: 'resolved' | 'mismatch' | 'no-remote' | 'url-remote' | 'invalid-input' | 'probe-failed';
  remote?: string;
  remoteBranch?: string;
  targetRef?: string;
  upstreamRemote?: string;
  upstreamBranch?: string;
  hasUpstream: boolean;
  pushMismatch: boolean;
  reason?: string;
}

export interface ExplicitPushTarget {
  remote?: string;
  remoteBranch?: string;
}

type ConfigReadAll = { ok: true; values: string[] } | { ok: false; error: string };

async function readGitConfigAll(cwd: string, key: string): Promise<ConfigReadAll> {
  const res = await gitReadRaw(cwd, ['config', '--get-all', key], GIT_PROBE_TIMEOUT_MS);
  if (res.code === 0) {
    return { ok: true, values: res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) };
  }
  if (res.code === 1) return { ok: true, values: [] };
  return { ok: false, error: res.stderr || `git config --get-all ${key} exited ${res.code}` };
}

export async function listGitRemotes(checkoutTop: string): Promise<string[]> {
  const res = await gitReadRaw(checkoutTop, ['remote'], GIT_PROBE_TIMEOUT_MS);
  if (res.code !== 0) {
    throw new Error(res.stderr || `git remote exited ${res.code}`);
  }
  return res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** 探测仓库正在进行的 git 状态操作（已知 gitDir 时直接异步 stat 零子进程，否则单进程 7 参 `rev-parse --git-path`，兼容 linked worktree 与 sequencer/todo，契约 365）。 */
export async function detectRepoOpInProgress(
  checkoutTop: string,
  knownGitDir?: string,
): Promise<GitRepoOpKind | undefined> {
  const checks: ReadonlyArray<{ marker: string; kind: GitRepoOpKind | 'sequencer' }> = [
    { marker: 'MERGE_HEAD', kind: 'merge' },
    { marker: 'rebase-merge', kind: 'rebase' },
    { marker: 'rebase-apply', kind: 'rebase' },
    { marker: 'CHERRY_PICK_HEAD', kind: 'cherry-pick' },
    { marker: 'REVERT_HEAD', kind: 'revert' },
    { marker: 'BISECT_LOG', kind: 'bisect' },
    { marker: 'sequencer/todo', kind: 'sequencer' },
  ];
  let resolvedPaths: string[];
  if (knownGitDir) {
    resolvedPaths = checks.map((c) => join(knownGitDir, c.marker));
  } else {
    const args = ['rev-parse', ...checks.flatMap((c) => ['--git-path', c.marker])];
    const res = await gitReadRaw(checkoutTop, args, 5000);
    if (res.code !== 0) {
      throw new Error(res.stderr || `git rev-parse --git-path exited ${res.code}`);
    }
    const lines = res.stdout.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    if (lines.length !== checks.length) {
      throw new Error(`git rev-parse --git-path line count mismatch (expected ${checks.length}, got ${lines.length})`);
    }
    resolvedPaths = lines.map((rawPath) => (rawPath ? (isAbsolute(rawPath) ? rawPath : join(checkoutTop, rawPath)) : ''));
  }
  for (let i = 0; i < checks.length; i += 1) {
    const abs = resolvedPaths[i]!;
    if (!abs) continue;
    const state = await probePathExists(abs);
    if (state === 'error') throw new Error(`cannot inspect git op marker ${checks[i]!.marker}`);
    if (state !== 'exists') continue;
    const kind = checks[i]!.kind;
    if (kind !== 'sequencer') return kind;
    try {
      const firstLine = (await readFile(abs, 'utf8')).split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? '';
      if (/^(?:pick|p)\b/i.test(firstLine)) return 'cherry-pick';
      if (/^revert\b/i.test(firstLine)) return 'revert';
    } catch {
      /* sequencer/todo 并发消失 — 安全忽略 */
    }
  }
  return undefined;
}

/** 校验用户传入的短分支名（前置硬闸 + git check-ref-format --branch）。 */
export async function validateShortBranchName(checkoutTop: string, branch: string): Promise<string | null> {
  const rb = branch.trim();
  if (!isSafeShortBranchInput(rb)) return null;
  const res = await gitReadRaw(checkoutTop, ['check-ref-format', '--branch', rb], 5000);
  if (res.code !== 0) return null;
  const normalized = res.stdout.trim();
  if (!normalized || normalized.startsWith('refs/') || normalized === '@') return null;
  return normalized;
}

function escapeGitConfigRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function readGitConfigRegexpLastMap(
  cwd: string,
  pattern: string,
): Promise<{ ok: true; map: Map<string, string> } | { ok: false; error: string }> {
  const res = await gitReadRaw(cwd, ['config', '--null', '--get-regexp', pattern], GIT_PROBE_TIMEOUT_MS);
  if (res.code === 1) return { ok: true, map: new Map() };
  if (res.code !== 0) {
    return { ok: false, error: res.stderr || `git config --get-regexp exited ${res.code}` };
  }
  const map = new Map<string, string>();
  for (const rec of res.stdout.split('\0')) {
    if (!rec) continue;
    const nl = rec.indexOf('\n');
    const key = (nl === -1 ? rec : rec.slice(0, nl)).toLowerCase();
    const val = nl === -1 ? '' : rec.slice(nl + 1).trim();
    if (key) map.set(key, val);
  }
  return { ok: true, map };
}

/**
 * 与 pushBranch 100% 同源的 §5.4 推送目标解析器（兼容 Git 2.43 + 保守三角流策略）。
 * 正常同名跟踪下 %(push:remoteref) 为空串；绝不静默把 feat/x 推上 origin/main。
 * 单次 `--get-regexp` 合并 4 次 config 查询，保留 branch 名原始大小写精确匹配。
 */
export async function resolvePushTarget(
  checkoutTop: string,
  branch: string,
  remotes: readonly string[],
  explicit?: ExplicitPushTarget,
): Promise<PushTargetResolution> {
  const refPrefix = `refs/heads/${branch}`;
  const branchRemoteKey = `branch.${branch}.remote`;
  const branchPushRemoteKey = `branch.${branch}.pushRemote`;
  const cfgPattern = `^(push\\.default|remote\\.pushdefault|branch\\.${escapeGitConfigRegex(branch)}\\.(remote|pushremote))$`;
  const [cfgRes, fer] = await Promise.all([
    readGitConfigRegexpLastMap(checkoutTop, cfgPattern),
    gitReadRaw(
      checkoutTop,
      [
        'for-each-ref',
        '--format=%(refname)%00%(push:remotename)%00%(push:remoteref)%00%(upstream:remotename)%00%(upstream:remoteref)',
        refPrefix,
      ],
      GIT_PROBE_TIMEOUT_MS,
    ),
  ]);

  if (!cfgRes.ok || fer.code !== 0) {
    const reason =
      (!cfgRes.ok && cfgRes.error) ||
      fer.stderr ||
      `for-each-ref exited ${fer.code}`;
    return {
      kind: 'probe-failed',
      hasUpstream: false,
      pushMismatch: true,
      reason,
    };
  }
  const pushDefault = cfgRes.map.get('push.default') ?? '';
  const cfgBranchRemote = cfgRes.map.get(branchRemoteKey.toLowerCase()) ?? '';
  const cfgBranchPushRemote = cfgRes.map.get(branchPushRemoteKey.toLowerCase()) ?? '';
  const cfgGlobalPushDefault = cfgRes.map.get('remote.pushdefault') ?? '';

  let pRN = '';
  let pRR = '';
  let uRN = '';
  let uRR = '';
  if (fer.stdout) {
    for (const line of fer.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const parts = line.split('\0');
      if (parts[0] === refPrefix) {
        pRN = (parts[1] ?? '').trim();
        pRR = (parts[2] ?? '').trim();
        uRN = (parts[3] ?? '').trim();
        uRR = (parts[4] ?? '').trim();
        break;
      }
    }
  }

  const upstreamRemote = uRN || undefined;
  const upstreamBranch = uRR ? uRR.replace(/^refs\/heads\//, '') : undefined;
  const hasUpstream = Boolean(uRN && uRR);

  // 3a) 显式传入 remote 或 remoteBranch —— 必须成对传入且过前置校验
  const hasExpRemote = explicit?.remote !== undefined;
  const hasExpBranch = explicit?.remoteBranch !== undefined;
  if (hasExpRemote || hasExpBranch) {
    const expRemote = (explicit?.remote ?? '').trim();
    const expBranch = (explicit?.remoteBranch ?? '').trim();
    if (!expRemote || !expBranch || isUrlLikeRemote(expRemote) || !remotes.includes(expRemote)) {
      return {
        kind: 'invalid-input',
        upstreamRemote,
        upstreamBranch,
        hasUpstream,
        pushMismatch: true,
        reason: 'remote and remoteBranch must be paired and valid named remote',
      };
    }
    const validBranch = await validateShortBranchName(checkoutTop, expBranch);
    if (!validBranch) {
      return {
        kind: 'invalid-input',
        upstreamRemote,
        upstreamBranch,
        hasUpstream,
        pushMismatch: true,
        reason: 'invalid target branch name',
      };
    }
    return {
      kind: 'resolved',
      remote: expRemote,
      remoteBranch: validBranch,
      targetRef: `refs/heads/${validBranch}`,
      upstreamRemote,
      upstreamBranch,
      hasUpstream,
      pushMismatch: false,
    };
  }

  const effectivePushRemote =
    pRN || cfgBranchPushRemote || cfgGlobalPushDefault || (!uRN ? cfgBranchRemote : '');

  // 3b) 前置 URL 检查（覆盖 push:remotename / branch.<n>.remote / branch.<n>.pushRemote / 生效时 remote.pushDefault）
  const activeGlobalPushDefault = !cfgBranchPushRemote && !pRN ? cfgGlobalPushDefault : '';
  if (
    (pRN && isUrlLikeRemote(pRN)) ||
    (cfgBranchRemote && isUrlLikeRemote(cfgBranchRemote)) ||
    (cfgBranchPushRemote && isUrlLikeRemote(cfgBranchPushRemote)) ||
    (activeGlobalPushDefault && isUrlLikeRemote(activeGlobalPushDefault))
  ) {
    return {
      kind: 'url-remote',
      upstreamRemote,
      upstreamBranch,
      hasUpstream,
      pushMismatch: false,
      reason: 'URL remote cannot be auto-bound as upstream',
    };
  }

  // 候选 target 检查显式 remote.<target>.push（涵盖 3c / 3d / 3f 全部兜底分支）
  const fallbackTarget =
    effectivePushRemote ||
    uRN ||
    (remotes.length === 1 ? remotes[0]! : remotes.includes('origin') ? 'origin' : '');
  let hasExplicitPushRefspec = false;
  if (fallbackTarget && remotes.includes(fallbackTarget)) {
    const pushSpecRes = await readGitConfigAll(checkoutTop, `remote.${fallbackTarget}.push`);
    if (!pushSpecRes.ok) {
      return {
        kind: 'probe-failed',
        upstreamRemote,
        upstreamBranch,
        hasUpstream,
        pushMismatch: true,
        reason: pushSpecRes.error,
      };
    }
    hasExplicitPushRefspec = pushSpecRes.values.length > 0;
  }

  // 3c) push:remoteref 精确同名
  if (
    pushDefault !== 'nothing' &&
    !hasExplicitPushRefspec &&
    effectivePushRemote &&
    pRR === refPrefix &&
    (!uRN || effectivePushRemote === uRN) &&
    (!uRR || uRR === refPrefix)
  ) {
    if (!remotes.includes(effectivePushRemote)) {
      return {
        kind: 'no-remote',
        upstreamRemote,
        upstreamBranch,
        hasUpstream,
        pushMismatch: false,
        reason: `configured push remote "${effectivePushRemote}" not found`,
      };
    }
    return {
      kind: 'resolved',
      remote: effectivePushRemote,
      remoteBranch: branch,
      targetRef: refPrefix,
      upstreamRemote,
      upstreamBranch,
      hasUpstream,
      pushMismatch: false,
    };
  }

  // 3d) 正常同名跟踪（Git 2.43 下 %(push:remoteref) 为空串）
  if (
    pushDefault !== 'nothing' &&
    !hasExplicitPushRefspec &&
    !pRR &&
    uRN &&
    uRR === refPrefix &&
    (!effectivePushRemote || effectivePushRemote === uRN)
  ) {
    if (!remotes.includes(uRN)) {
      return {
        kind: 'no-remote',
        upstreamRemote,
        upstreamBranch,
        hasUpstream,
        pushMismatch: false,
        reason: `configured upstream remote "${uRN}" not found`,
      };
    }
    return {
      kind: 'resolved',
      remote: uRN,
      remoteBranch: branch,
      targetRef: refPrefix,
      upstreamRemote,
      upstreamBranch,
      hasUpstream,
      pushMismatch: false,
    };
  }

  // 3e) 任一不一致（保守三角流策略：严禁静默误推 origin/main 或跨 remote）
  if (
    remotes.length === 0 &&
    !hasExplicitPushRefspec &&
    !(pRR && pRR !== refPrefix) &&
    !(uRR && uRR !== refPrefix) &&
    !(uRN && effectivePushRemote && effectivePushRemote !== uRN)
  ) {
    return {
      kind: 'no-remote',
      upstreamRemote,
      upstreamBranch,
      hasUpstream,
      pushMismatch: false,
      reason: 'no remotes configured',
    };
  }
  if (
    hasExplicitPushRefspec ||
    (pRR && pRR !== refPrefix) ||
    (uRR && uRR !== refPrefix) ||
    (uRN && effectivePushRemote && effectivePushRemote !== uRN) ||
    (!effectivePushRemote && Boolean(pRR)) ||
    pushDefault === 'nothing'
  ) {
    return {
      kind: 'mismatch',
      upstreamRemote,
      upstreamBranch,
      hasUpstream,
      pushMismatch: true,
      reason: 'push target mismatch or explicit refspec requires confirmation',
    };
  }

  // 3f) 无 upstream 且未传 remote：优先尊重有效具名 pushRemote，stale 直接 NO_REMOTE 不回落 origin
  if (effectivePushRemote) {
    if (!remotes.includes(effectivePushRemote)) {
      return {
        kind: 'no-remote',
        upstreamRemote,
        upstreamBranch,
        hasUpstream,
        pushMismatch: false,
        reason: `configured push remote "${effectivePushRemote}" not found`,
      };
    }
    return {
      kind: 'resolved',
      remote: effectivePushRemote,
      remoteBranch: branch,
      targetRef: refPrefix,
      upstreamRemote,
      upstreamBranch,
      hasUpstream,
      pushMismatch: false,
    };
  }

  const chosen = remotes.length === 1 ? remotes[0]! : remotes.includes('origin') ? 'origin' : '';
  if (!chosen) {
    return {
      kind: 'no-remote',
      upstreamRemote,
      upstreamBranch,
      hasUpstream,
      pushMismatch: false,
      reason: 'no single or origin remote available',
    };
  }
  return {
    kind: 'resolved',
    remote: chosen,
    remoteBranch: branch,
    targetRef: refPrefix,
    upstreamRemote,
    upstreamBranch,
    hasUpstream,
    pushMismatch: false,
  };
}

/** 校验路径位于 checkoutTop 内、无逃逸父目录软链（含断链软链）、且非 .git（大小写不敏感）。返回 posix 相对路径或 null。 */
export async function resolveSafeSingleRelPath(checkoutTop: string, absOrRel: string): Promise<string | null> {
  const topCanon = canonicalWorkspaceRoot(checkoutTop);
  const abs = isAbsolute(absOrRel) ? absOrRel : join(topCanon, absOrRel);
  const relRaw = relative(topCanon, abs);
  if (!relRaw || relRaw === '.' || relRaw === '..' || relRaw.startsWith(`..${sep}`) || relRaw.startsWith('../') || isAbsolute(relRaw)) {
    return null;
  }
  const posix = relRaw.split(sep).join('/').replace(/^\.\//, '');
  if (!posix || posix.split('/').some((seg) => seg.toLowerCase() === '.git')) return null;

  // 逐级检查父目录链不能经软链逃逸出 checkoutTop（叶子自身可为仓内软链）
  let cur = dirname(abs);
  const topKey = workspacePathKey(topCanon);
  for (;;) {
    const curKey = workspacePathKey(cur);
    if (curKey === topKey) break;
    try {
      const real = await realpath(cur);
      const realRel = relative(topCanon, real);
      if (
        realRel === '..' ||
        realRel.startsWith(`..${sep}`) ||
        realRel.startsWith('../') ||
        isAbsolute(realRel) ||
        realRel.split(sep).some((seg) => seg.toLowerCase() === '.git')
      ) {
        return null;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      // 断链 symlink 对 realpath 报 ENOENT → 额外 lstat 防止穿越到仓外不存在的目标。
      try {
        const st = await lstat(cur);
        if (st.isSymbolicLink()) return null;
      } catch (lerr) {
        if ((lerr as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return posix;
}

/** 探测目录 sub 下是否存在 `.git`；ENOTDIR 表示 sub 本身是文件（不可能含 `.git`），按 missing 处理。 */
async function probeDotGitExists(dir: string): Promise<'exists' | 'missing' | 'error'> {
  try {
    await lstat(join(dir, '.git'));
    return 'exists';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'error';
  }
}

/** 判定路径或其父目录是否包含嵌套 `.git` 仓（排除根自身；非 ENOENT/ENOTDIR 错误 fail-closed 返回 true）。 */
export async function isInsideNestedGitRepo(checkoutTop: string, relPosix: string): Promise<boolean> {
  const parts = relPosix.split('/').filter(Boolean);
  for (let i = 1; i <= parts.length; i += 1) {
    const sub = join(checkoutTop, ...parts.slice(0, i));
    const state = await probeDotGitExists(sub);
    if (state !== 'missing') return true;
  }
  return false;
}

/** 结构化 TOCTOU 签名（覆 ENOENT / symlink / gitlink / 非常规文件 / mode / >16MB 大文件）。 */
export async function computePathSignature(
  checkoutTop: string,
  relPosix: string,
  isGitlink = false,
): Promise<string> {
  const abs = join(checkoutTop, ...relPosix.split('/'));
  let st;
  try {
    st = await lstat(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    return `err:${(err as NodeJS.ErrnoException).code ?? 'unknown'}`;
  }
  if (st.isSymbolicLink()) {
    let target = '';
    try {
      target = await readlink(abs);
    } catch {
      target = '?';
    }
    return `symlink:${st.mode & 0o7777}:${target}`;
  }
  if (isGitlink) {
    // 未初始化子模块无 .git：若直接执行 git -C 会向上穿透到父仓！
    const dotGit = await probePathExists(join(abs, '.git'));
    if (dotGit === 'missing') return 'gitlink:uninit:clean';
    if (dotGit === 'error') return 'gitlink:err:dirty';
    const [head, dirty] = await Promise.all([
      gitReadRaw(abs, ['rev-parse', 'HEAD'], 5000),
      gitReadRaw(abs, ['status', '--porcelain', '-z', '-unormal'], 5000),
    ]);
    const headVal = head.code === 0 ? head.stdout.trim() : '?';
    return `gitlink:${headVal}:${dirty.code !== 0 || dirty.stdout ? 'dirty' : 'clean'}`;
  }
  if (st.isDirectory()) {
    return `dir:${st.mode & 0o7777}`;
  }
  const mode = st.mode & 0o7777;
  if (!st.isFile()) {
    return `special:${mode}`;
  }
  if (st.size > LARGE_FILE_HASH_THRESHOLD_BYTES) {
    return `stat:${mode}:${st.size}:${Math.trunc(st.mtimeMs)}:${Math.trunc(st.ctimeMs)}`;
  }
  const hashed = await gitReadRaw(checkoutTop, ['hash-object', '--', relPosix], 10_000, LIT);
  if (hashed.code !== 0) {
    return `stat:${mode}:${st.size}:${Math.trunc(st.mtimeMs)}:${Math.trunc(st.ctimeMs)}`;
  }
  return `file:${mode}:${st.size}:${hashed.stdout.trim()}`;
}

export interface ExpandedPorcelainResult {
  /** 同路径多条记录（如 git rm --cached 产生的 D + ??）完整保留！ */
  byPath: Map<string, string[]>;
  records: PorcelainV1ZRecord[];
  depLinks: string[];
  dirtyCount: number;
}

/**
 * 只读轻量 dirtyCount 探测：单次 `-unormal` porcelain + 按需 `isSharedDepLinkCandidate` O(depth) 判定，
 * 避免全树 `findPackageRoots` 扫描与 `-uall` 巨目录展开。
 */
export async function probePorcelainSummary(
  checkoutTop: string,
  preRecords?: readonly PorcelainV1ZRecord[],
): Promise<{ dirtyCount: number }> {
  let rawRecords: readonly PorcelainV1ZRecord[];
  if (preRecords !== undefined) {
    rawRecords = preRecords;
  } else {
    const rawRes = await gitReadRaw(checkoutTop, ['status', '--porcelain', '-z', '-unormal', '--no-renames'], 30_000, LIT);
    if (rawRes.code !== 0) {
      throw new Error(rawRes.stderr || `git status failed with code ${rawRes.code}`);
    }
    rawRecords = parsePorcelainV1Z(rawRes.stdout);
  }
  const paths = new Set<string>();
  const linkChecks = new Map<string, Promise<boolean>>();
  for (const rec of rawRecords) {
    const cleanPath = rec.path.endsWith('/') ? rec.path.slice(0, -1) : rec.path;
    if (rec.xy === '??' && (cleanPath === 'node_modules' || cleanPath.endsWith('/node_modules'))) {
      let check = linkChecks.get(cleanPath);
      if (!check) {
        check = isSharedDepLinkCandidate(checkoutTop, cleanPath);
        linkChecks.set(cleanPath, check);
      }
      if (await check) continue;
    }
    paths.add(cleanPath);
  }
  return { dirtyCount: paths.size };
}

/**
 * 展开工作区 porcelain 记录：
 * - 复用 parsePorcelainV1Z（--no-renames，保留同路径多条记录）；
 * - 遇到折叠的未跟踪目录 `?? dir/`（尾斜杠且非 symlink）时局部调 `-uall` 展开叶子；
 * - 跳过 sharedDeps 软链与嵌套 `.git` 目录（防止巨型未跟踪目录扫爆或误把 node_modules 软链带入）。
 */
export async function expandPorcelainEntries(
  checkoutTop: string,
  preRecords?: readonly PorcelainV1ZRecord[],
): Promise<ExpandedPorcelainResult> {
  let rawRecords: readonly PorcelainV1ZRecord[];
  let depLinks: string[];
  if (preRecords !== undefined) {
    rawRecords = preRecords;
    depLinks = await listSharedDepLinks(checkoutTop);
  } else {
    const [rawRes, links] = await Promise.all([
      gitReadRaw(checkoutTop, ['status', '--porcelain', '-z', '-unormal', '--no-renames'], 30_000, LIT),
      listSharedDepLinks(checkoutTop),
    ]);
    if (rawRes.code !== 0) {
      throw new Error(rawRes.stderr || `git status failed with code ${rawRes.code}`);
    }
    rawRecords = parsePorcelainV1Z(rawRes.stdout);
    depLinks = links;
  }
  const linkSet = new Set(depLinks.map((l) => (l.endsWith('/') ? l.slice(0, -1) : l)));
  const records: PorcelainV1ZRecord[] = [];
  const byPath = new Map<string, string[]>();

  const pushRecord = (rec: PorcelainV1ZRecord): void => {
    const cleanPath = rec.path.endsWith('/') ? rec.path.slice(0, -1) : rec.path;
    if (rec.xy === '??' && linkSet.has(cleanPath)) return;
    if (rec.xy === '??' && isUnderSharedDepLinks(cleanPath, depLinks)) return;
    records.push({ ...rec, path: cleanPath });
    const list = byPath.get(cleanPath);
    if (list) list.push(rec.xy);
    else byPath.set(cleanPath, [rec.xy]);
  };

  for (const rec of rawRecords) {
    if (rec.xy === '??' && rec.path.endsWith('/')) {
      const dirRel = rec.path.slice(0, -1);
      if (linkSet.has(dirRel) || isUnderSharedDepLinks(dirRel, depLinks)) continue;
      const absDir = join(checkoutTop, ...dirRel.split('/'));
      try {
        const st = await lstat(absDir);
        if (st.isSymbolicLink()) {
          pushRecord({ xy: rec.xy, path: dirRel });
          continue;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
      if ((await probePathExists(join(absDir, '.git'))) !== 'missing') {
        // 嵌套仓目录（或无法读取的 .git）不递归展开，交由 blocked 拦截
        pushRecord({ xy: rec.xy, path: dirRel });
        continue;
      }
      const subRes = await gitReadRaw(
        checkoutTop,
        ['status', '--porcelain', '-z', '-uall', '--no-renames', '--', dirRel],
        30_000,
        LIT,
      );
      if (subRes.code !== 0) {
        throw new Error(subRes.stderr || `git status -uall failed for ${dirRel} (code=${subRes.code})`);
      }
      for (const subRec of parsePorcelainV1Z(subRes.stdout)) {
        const cleanSub = subRec.path.endsWith('/') ? subRec.path.slice(0, -1) : subRec.path;
        if (linkSet.has(cleanSub) || isUnderSharedDepLinks(cleanSub, depLinks)) continue;
        pushRecord({ xy: subRec.xy, path: cleanSub });
      }
      continue;
    }
    pushRecord(rec);
  }

  return {
    byPath,
    records,
    depLinks,
    dirtyCount: byPath.size,
  };
}

const UNMERGED_CODES = new Set(['UU', 'AA', 'DD', 'AU', 'UD', 'UA', 'DU']);

export function isUnmergedCode(xy: string): boolean {
  return UNMERGED_CODES.has(xy);
}

/** 根据同路径全部 XY 码判定净动作（MD 归 D；--no-renames 无 R）。 */
export function netActionOfCodes(codes: readonly string[]): GitShipNetAction {
  if (codes.some(isUnmergedCode)) return 'U';
  if (codes.includes('??')) return 'A';
  for (const xy of codes) {
    const x = xy[0] ?? ' ';
    const y = xy[1] ?? ' ';
    // 工作树删除（即使暂存了修改，如 MD）净动作一律为 D
    if (y === 'D') return 'D';
    if (x === 'D' && y === ' ') return 'D';
  }
  for (const xy of codes) {
    const x = xy[0] ?? ' ';
    if (x === 'A') return 'A';
  }
  for (const xy of codes) {
    if (xy[0] === 'T' || xy[1] === 'T') return 'T';
  }
  return 'M';
}

export async function readHeadAndBranch(checkoutTop: string): Promise<{
  branch: string;
  detached: boolean;
  unborn: boolean;
  hasLocalCommit: boolean;
  headSha?: string;
  lastCommit?: { hash: string; subject: string };
}> {
  const [symRes, headProbe] = await Promise.all([
    gitReadRaw(checkoutTop, ['symbolic-ref', '--short', '-q', 'HEAD'], 5000),
    probeRepoHead(checkoutTop),
  ]);
  if (headProbe.kind === 'error') {
    throw new Error('failed to probe git HEAD');
  }
  if (symRes.code !== 0 && symRes.code !== 1) {
    throw new Error(`failed to probe git branch (code=${symRes.code}): ${symRes.stderr.trim()}`);
  }
  const branch = symRes.code === 0 ? symRes.stdout.trim() : '';
  const unborn = headProbe.kind === 'unborn';
  if (unborn && !branch) {
    throw new Error('failed to resolve unborn branch name');
  }
  const detached = !branch && headProbe.kind === 'sha';
  const hasLocalCommit = headProbe.kind === 'sha';
  const headSha = headProbe.kind === 'sha' ? headProbe.sha : undefined;
  let lastCommit: { hash: string; subject: string } | undefined;
  if (hasLocalCommit) {
    const logRes = await gitReadRaw(checkoutTop, ['log', '-1', '--format=%h%x00%s'], 5000);
    if (logRes.code === 0 && logRes.stdout.trim()) {
      const [hash, subject] = logRes.stdout.trim().split('\0');
      if (hash) lastCommit = { hash, subject: subject ?? '' };
    }
  }
  return { branch, detached, unborn, hasLocalCommit, headSha, lastCommit };
}

async function revListLeftRight(checkoutTop: string, leftRef: string, rightRef: string): Promise<{ ahead: number; behind: number } | null> {
  const res = await gitReadRaw(checkoutTop, ['rev-list', '--left-right', '--count', `${leftRef}...${rightRef}`], 5000);
  if (res.code !== 0) return null;
  const parts = res.stdout.trim().split(/\s+/);
  const behind = Number(parts[0]);
  const ahead = Number(parts[1]);
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return null;
  return { ahead, behind };
}

export interface ProbeRepoResult {
  status: GitRepoStatus;
  porcelain?: ExpandedPorcelainResult;
}

interface CachedGitShipExtra {
  remotes: string[];
  lastCommit?: { hash: string; subject: string };
  pushResolution: PushTargetResolution;
  pushAhead?: number;
  pushBehind?: number;
  mergeAhead?: number;
  /** 远端追踪松散 ref 路径与 stat 指纹，外部 fetch/push 改动远端 ref 时 0-spawn 瞬时判失效。 */
  remoteRefPath?: string;
  remoteRefTok?: string;
}

export async function probeCheckoutGitStatus(
  checkoutTop: string,
  repoRoot: string,
  opts?: { worktreeEntry?: { branch: string; baseCommit: string }; includePorcelain?: boolean; fresh?: boolean },
): Promise<ProbeRepoResult> {
  const snapRes = await checkoutGitSnapshotService.getCheckoutSnapshot(checkoutTop, { fresh: opts?.fresh });
  if (snapRes.kind !== 'ok') {
    throw new Error(snapRes.kind === 'error' ? snapRes.reason : 'not a git repository');
  }
  const { snapshot } = snapRes;
  const checkoutKey = snapshot.identity.checkoutKey;
  const repoLockKey = snapshot.identity.repoLockKey;
  const isLinkedWorktree = (await canonicalWorkspaceKeyAsync(repoRoot)) !== checkoutKey;
  const hasLocalCommit = snapshot.head.kind === 'sha';
  const headSha = snapshot.head.kind === 'sha' ? snapshot.head.sha : undefined;
  const branch = snapshot.branch;
  const detached = snapshot.detached;
  const unborn = snapshot.unborn;
  if (unborn && !branch) {
    throw new Error('failed to resolve unborn branch name');
  }

  const [opInProgress, porcelainResult] = await Promise.all([
    detectRepoOpInProgress(checkoutTop, snapshot.identity.gitDir),
    opts?.includePorcelain
      ? expandPorcelainEntries(checkoutTop, snapshot.records)
      : probePorcelainSummary(checkoutTop, snapshot.records),
  ]);
  const fullPorcelain = opts?.includePorcelain ? (porcelainResult as ExpandedPorcelainResult) : undefined;

  const wtKey = opts?.worktreeEntry ? `1:${opts.worktreeEntry.baseCommit}` : '0';
  const extraKey = snapshot.refsSig
    ? `${headSha ?? 'unborn'}\0${branch}\0${wtKey}\0${snapshot.refsSig}`
    : null;
  let cachedExtra =
    !opts?.fresh && extraKey
      ? checkoutGitSnapshotService.getCachedGitShipExtra<CachedGitShipExtra>(checkoutKey, extraKey)
      : undefined;
  if (cachedExtra?.remoteRefPath) {
    const curTok = await statToken(cachedExtra.remoteRefPath, true);
    if (curTok !== cachedExtra.remoteRefTok) {
      cachedExtra = undefined;
    }
  }

  let extra: CachedGitShipExtra;
  if (cachedExtra) {
    extra = cachedExtra;
  } else {
    const [remotes, lastCommit] = await Promise.all([
      listGitRemotes(checkoutTop),
      hasLocalCommit
        ? gitReadRaw(checkoutTop, ['log', '-1', '--format=%h%x00%s'], 5000).then((logRes) => {
            if (logRes.code === 0 && logRes.stdout.trim()) {
              const [hash, subject] = logRes.stdout.trim().split('\0');
              if (hash) return { hash, subject: subject ?? '' };
            }
            return undefined;
          })
        : Promise.resolve(undefined),
    ]);

    let pushResolution: PushTargetResolution = {
      kind: 'no-remote',
      hasUpstream: false,
      pushMismatch: false,
    };
    if (!unborn && !detached && branch) {
      pushResolution = await resolvePushTarget(checkoutTop, branch, remotes);
      if (pushResolution.kind === 'probe-failed') {
        throw new Error(pushResolution.reason ?? 'resolvePushTarget probe failed');
      }
    }

    let pushAhead: number | undefined;
    let pushBehind: number | undefined;
    let targetRemote: string | undefined;
    let targetRemoteBranch: string | undefined;
    if (
      hasLocalCommit &&
      pushResolution.kind === 'resolved' &&
      pushResolution.remote &&
      pushResolution.remoteBranch
    ) {
      targetRemote = pushResolution.remote;
      targetRemoteBranch = pushResolution.remoteBranch;
      const counts = await revListLeftRight(
        checkoutTop,
        `refs/remotes/${pushResolution.remote}/${pushResolution.remoteBranch}`,
        'HEAD',
      );
      if (counts) {
        pushAhead = counts.ahead;
        pushBehind = counts.behind;
      }
    } else if (
      hasLocalCommit &&
      pushResolution.upstreamRemote &&
      pushResolution.upstreamBranch
    ) {
      targetRemote = pushResolution.upstreamRemote;
      targetRemoteBranch = pushResolution.upstreamBranch;
      const counts = await revListLeftRight(
        checkoutTop,
        `refs/remotes/${pushResolution.upstreamRemote}/${pushResolution.upstreamBranch}`,
        'HEAD',
      );
      if (counts) {
        pushAhead = counts.ahead;
        pushBehind = counts.behind;
      }
    }

    let remoteRefPath: string | undefined;
    let remoteRefTok: string | undefined;
    if (
      targetRemote &&
      targetRemoteBranch &&
      !targetRemote.includes('..') &&
      !targetRemoteBranch.includes('..')
    ) {
      remoteRefPath = join(snapshot.identity.commonDir, 'refs', 'remotes', targetRemote, targetRemoteBranch);
      remoteRefTok = await statToken(remoteRefPath, true);
    } else if (!unborn && !detached && branch && !branch.includes('..') && remotes.length > 0) {
      const candidateRemote = remotes.includes('origin') ? 'origin' : remotes[0]!;
      if (candidateRemote && !candidateRemote.includes('..')) {
        remoteRefPath = join(snapshot.identity.commonDir, 'refs', 'remotes', candidateRemote, branch);
        remoteRefTok = await statToken(remoteRefPath, true);
      }
    }

    let mergeAhead: number | undefined;
    if (opts?.worktreeEntry && hasLocalCommit) {
      const range = opts.worktreeEntry.baseCommit ? `${opts.worktreeEntry.baseCommit}..HEAD` : 'HEAD';
      const countRes = await gitReadRaw(checkoutTop, ['rev-list', '--count', range], 5000);
      const n = Number(countRes.stdout.trim());
      if (countRes.code === 0 && Number.isFinite(n)) mergeAhead = n;
    }

    extra = {
      remotes,
      lastCommit,
      pushResolution,
      pushAhead,
      pushBehind,
      mergeAhead,
      ...(remoteRefPath ? { remoteRefPath, remoteRefTok } : {}),
    };
    if (extraKey) {
      checkoutGitSnapshotService.setCachedGitShipExtra(checkoutKey, extraKey, extra);
    }
  }

  const { remotes, lastCommit, pushResolution, pushAhead, pushBehind, mergeAhead } = extra;

  const status: GitRepoStatus = {
    checkoutKey,
    repoLockKey,
    checkoutTop,
    repoRoot,
    isLinkedWorktree,
    branch,
    detached,
    unborn,
    hasLocalCommit,
    ...(headSha ? { headSha } : {}),
    ...(opInProgress ? { opInProgress } : {}),
    hasUpstream: pushResolution.hasUpstream,
    ...(pushResolution.upstreamRemote ? { upstreamRemote: pushResolution.upstreamRemote } : {}),
    ...(pushResolution.upstreamBranch ? { upstreamBranch: pushResolution.upstreamBranch } : {}),
    ...(pushResolution.kind === 'resolved' && pushResolution.remote
      ? { pushRemote: pushResolution.remote, pushBranch: pushResolution.remoteBranch }
      : {}),
    ...(pushResolution.pushMismatch ? { pushMismatch: true } : {}),
    ...(pushAhead !== undefined ? { pushAhead } : {}),
    ...(pushBehind !== undefined ? { pushBehind } : {}),
    ...(mergeAhead !== undefined ? { mergeAhead } : {}),
    remotes,
    ...(lastCommit ? { lastCommit } : {}),
    dirtyCount: porcelainResult.dirtyCount,
  };

  return { status, porcelain: fullPorcelain };
}

/** 批量探测会话工作区所有根目录（同时返回展开后的 porcelain，供 commitPlan 复用消除双跑）。 */
export async function probeSessionGitStatusWithPorcelain(
  roots: readonly string[],
  activeCwd: string,
  worktree?: SessionWorktree,
  opts?: { fresh?: boolean },
): Promise<{ status: SessionGitStatus; porcelainByCheckout: Map<string, ExpandedPorcelainResult> }> {
  const seenCheckouts = new Map<string, { checkoutTop: string; repoRoot: string; folder: string }>();
  const nonGitRoots: string[] = [];
  const probeFailures: GitProbeFailure[] = [];
  const keyFor = createWorkspaceKeyMemo();
  let activeCheckoutKey: string | undefined;
  const activeKey = activeCwd ? await keyFor(activeCwd) : '';

  const probes = await Promise.all(roots.map((folder) => probeRepoInfo(folder)));
  for (let i = 0; i < roots.length; i += 1) {
    const folder = roots[i]!;
    const probed = probes[i]!;
    if (probed.kind === 'non-git') {
      nonGitRoots.push(folder);
      continue;
    }
    if (probed.kind === 'probe-failed') {
      const code = (await probePathExists(folder)) === 'missing' ? 'MISSING' : 'PROBE_FAILED';
      probeFailures.push({ root: folder, code, detail: probed.reason });
      continue;
    }
    const checkoutKey = workspacePathKey(probed.checkoutTop);
    if (!seenCheckouts.has(checkoutKey)) {
      seenCheckouts.set(checkoutKey, {
        checkoutTop: probed.checkoutTop,
        repoRoot: probed.repoRoot,
        folder,
      });
    }
    if (activeKey && (await keyFor(folder)) === activeKey) {
      activeCheckoutKey = checkoutKey;
    }
  }

  const porcelainByCheckout = new Map<string, ExpandedPorcelainResult>();
  const settled = await Promise.all(
    [...seenCheckouts.entries()].map(async ([checkoutKey, entry]) => {
      const wtEntry = await findWorktreeEntryByCheckoutKey(worktree?.entries, checkoutKey, keyFor);
      try {
        const probed = await probeCheckoutGitStatus(entry.checkoutTop, entry.repoRoot, {
          ...(wtEntry ? { worktreeEntry: { branch: wtEntry.branch, baseCommit: wtEntry.baseCommit } } : {}),
          includePorcelain: true,
          ...(opts?.fresh ? { fresh: true } : {}),
        });
        return { ok: true as const, checkoutKey, probed };
      } catch (err) {
        return {
          ok: false as const,
          failure: {
            checkoutKey,
            root: entry.checkoutTop,
            code: ((await probePathExists(entry.checkoutTop)) === 'missing' ? 'MISSING' : 'PROBE_FAILED') as GitProbeFailure['code'],
            detail: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }),
  );

  const repos: GitRepoStatus[] = [];
  for (const item of settled) {
    if (item.ok) {
      repos.push(item.probed.status);
      if (item.probed.porcelain) porcelainByCheckout.set(item.checkoutKey, item.probed.porcelain);
    } else {
      probeFailures.push(item.failure);
    }
  }

  if (!activeCheckoutKey && repos.length > 0) {
    activeCheckoutKey = repos[0]!.checkoutKey;
  }

  return {
    status: {
      repos,
      nonGitRoots,
      probeFailures,
      ...(activeCheckoutKey ? { activeCheckoutKey } : {}),
      isWorktree: Boolean(worktree),
    },
    porcelainByCheckout,
  };
}

/** 批量探测会话工作区所有根目录（按 checkoutKey 去重，严格三态 git / non-git / probe-failed）。 */
export async function probeSessionGitStatus(
  roots: readonly string[],
  activeCwd: string,
  worktree?: SessionWorktree,
  opts?: { fresh?: boolean },
): Promise<SessionGitStatus> {
  const seenCheckouts = new Map<string, { checkoutTop: string; repoRoot: string; folder: string }>();
  const nonGitRoots: string[] = [];
  const probeFailures: GitProbeFailure[] = [];
  const keyFor = createWorkspaceKeyMemo();
  let activeCheckoutKey: string | undefined;
  const activeKey = activeCwd ? await keyFor(activeCwd) : '';

  const probes = await Promise.all(roots.map((folder) => probeRepoInfo(folder)));
  for (let i = 0; i < roots.length; i += 1) {
    const folder = roots[i]!;
    const probed = probes[i]!;
    if (probed.kind === 'non-git') {
      nonGitRoots.push(folder);
      continue;
    }
    if (probed.kind === 'probe-failed') {
      const code = (await probePathExists(folder)) === 'missing' ? 'MISSING' : 'PROBE_FAILED';
      probeFailures.push({ root: folder, code, detail: probed.reason });
      continue;
    }
    const checkoutKey = workspacePathKey(probed.checkoutTop);
    if (!seenCheckouts.has(checkoutKey)) {
      seenCheckouts.set(checkoutKey, {
        checkoutTop: probed.checkoutTop,
        repoRoot: probed.repoRoot,
        folder,
      });
    }
    if (activeKey && (await keyFor(folder)) === activeKey) {
      activeCheckoutKey = checkoutKey;
    }
  }

  const repos: GitRepoStatus[] = [];
  for (const [checkoutKey, entry] of seenCheckouts) {
    const wtEntry = await findWorktreeEntryByCheckoutKey(worktree?.entries, checkoutKey, keyFor);
    try {
      const probed = await probeCheckoutGitStatus(entry.checkoutTop, entry.repoRoot, {
        ...(wtEntry ? { worktreeEntry: { branch: wtEntry.branch, baseCommit: wtEntry.baseCommit } } : {}),
        ...(opts?.fresh ? { fresh: true } : {}),
      });
      repos.push(probed.status);
    } catch (err) {
      probeFailures.push({
        checkoutKey,
        root: entry.checkoutTop,
        code: (await probePathExists(entry.checkoutTop)) === 'missing' ? 'MISSING' : 'PROBE_FAILED',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (!activeCheckoutKey && repos.length > 0) {
    activeCheckoutKey = repos[0]!.checkoutKey;
  }

  return {
    repos,
    nonGitRoots,
    probeFailures,
    ...(activeCheckoutKey ? { activeCheckoutKey } : {}),
    isWorktree: Boolean(worktree),
  };
}
