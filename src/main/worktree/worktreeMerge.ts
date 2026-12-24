/**
 * worktreeMerge —— 会话级 git worktree 合流（merge-back）链路（从 WorktreeService 提取）。
 *
 * 方向：基分支 merge 进任务分支（在隔离检出内，源仓工作树零接触）
 * → 基分支对任务分支纯 fast-forward → 源侧原子 ff。冲突留在隔离区解决，
 * 主仓永远干净；git 原生 MERGE_HEAD 是唯一状态机（重启自愈，不落自己的台账）。
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

import type {
  WorktreeMergeApplyEntry,
  WorktreeMergeApplyResult,
  WorktreeMergePrecheck,
  WorktreeMergePrecheckEntry,
  WorktreeQuickCommitEntry,
} from '@shared/ipc';
import type { SessionWorktree, WorktreeEntry } from '@shared/types';
import { hasDirtyWorktreeEntries } from '@shared/worktreeMergeRail';

import { L } from '../i18n';
import { log } from '../log/logger';
import { chunkPathspecs, PathspecTooLongError } from '../util/gitPathspec';
import { canonicalWorkspaceRoot, workspacePathKey } from '../workspace/workspacePaths';
import {
  diffOpsParse,
  DIRTY_LIST_CAP,
  dirtyFilesFor,
  existsOnDisk,
  filterDepLinks,
  git,
  gitEnv,
  gitErrTail,
  gitOk,
  gitRaw,
  gitRead,
  gitReadExact,
  hasStaged,
  listCheckouts,
  LIT,
  porcelainStatus,
  WorktreeError,
} from './gitRunner';
import { listSharedDepLinks } from './sharedDeps';
import type { WorktreeManageHost } from './worktreeManage';

/** 自动 stash 通道的重叠文件数上限：病态规模走人工阻断更安全（路径级
 *  stash push 单命令承载有限，且超大重叠本身就是该人工看一眼的信号）。 */
const AUTO_STASH_MAX_FILES = 100;

/** 自动 stash 条目标记前缀：正常路径 apply 干净后即 drop，故启动期扫到仍带此
 *  标记的条目 = 崩溃残留（见 stashResidues）。 */
const AUTO_STASH_MARKER = 'cyberslots-merge ';

const execFileAsync = promisify(execFile);

/** 本机 git 版本（major, minor）一次性探测缓存（机器级；仅缓存成功结果，瞬时失败允许重试）。 */
let gitVersionCache: readonly [number, number] | null = null;

/** 进程内 worktree 写操作世代与在途写者计数（覆盖多仓循环与回滚全程，供预检单飞判定写前/写后边界）。 */
let worktreeWriteEpoch = 0;
let activeWorktreeWriters = 0;

interface PrecheckFlight {
  epoch: number;
  promise: Promise<WorktreeMergePrecheck>;
}

/** 仅保存**在途**预检 Promise（绝不缓存已落定结果：外部/AI git 写入对本进程 epoch 不可见）。 */
const precheckInFlight = new Map<string, PrecheckFlight>();

/** 读取当前 worktree 写操作世代与活跃写者数。 */
export function getWorktreeWriteState(): { epoch: number; activeWriters: number } {
  return { epoch: worktreeWriteEpoch, activeWriters: activeWorktreeWriters };
}

/** 包裹任何会修改 worktree / 分支 / stash / ref 的写块：入场与 finally 均推进世代，多仓写全程维持 activeWriters > 0。 */
export async function withWorktreeWrite<T>(fn: () => Promise<T>): Promise<T> {
  worktreeWriteEpoch += 1;
  activeWorktreeWriters += 1;
  try {
    return await fn();
  } finally {
    activeWorktreeWriters -= 1;
    worktreeWriteEpoch += 1;
  }
}

function normPrecheckPath(p: string): string {
  try {
    return workspacePathKey(canonicalWorkspaceRoot(p));
  } catch {
    return workspacePathKey(p);
  }
}

function precheckSignature(wt: SessionWorktree): string {
  return uniqueEntriesByPath(wt.entries)
    .map((e) =>
      JSON.stringify([
        normPrecheckPath(e.sourceRepo),
        normPrecheckPath(e.repoRoot),
        normPrecheckPath(e.path),
        e.branch,
        e.baseBranch ?? '',
        e.baseCommit ?? '',
      ]),
    )
    .sort()
    .join('\n');
}

function gitRawWithInput(
  cwd: string,
  args: string[],
  input: string,
  timeoutMs = 60000,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      ['-C', cwd, ...args],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 256 * 1024 * 1024,
        env: gitEnv(extraEnv),
      },
      (err, stdout, stderr) => {
        const e = err as { code?: unknown; message?: unknown } | null;
        const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        const fallbackErr =
          e && !outStr && !errStr ? (err instanceof Error ? err.message : String(e.message ?? err)) : '';
        resolve({
          code: e ? (typeof e.code === 'number' ? e.code : -1) : 0,
          stdout: outStr,
          stderr: errStr || fallbackErr,
        });
      },
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

const PATHSPEC_OPT_ERR_RE = /unknown option|unrecogni[sz]ed option|usage:/i;
const PATHSPEC_ENV: Record<string, string> = { ...LIT, LC_ALL: 'C', LANGUAGE: 'C' };

export async function gitRawPathspec(
  cwd: string,
  prefixArgs: string[],
  paths: readonly string[],
  timeoutMs = 60000,
  allowChunkFallback = true,
  exec?: {
    rawWithInput?: typeof gitRawWithInput;
    raw?: typeof gitRaw;
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (paths.length === 0) return { code: 0, stdout: '', stderr: '' };
  const runWithInput = exec?.rawWithInput ?? gitRawWithInput;
  const runRaw = exec?.raw ?? gitRaw;
  const res = await runWithInput(
    cwd,
    [...prefixArgs, '--pathspec-from-file=-', '--pathspec-file-nul'],
    `${paths.join('\0')}\0`,
    timeoutMs,
    PATHSPEC_ENV,
  );
  if (res.code === 0 || !PATHSPEC_OPT_ERR_RE.test(res.stderr)) return res;
  let chunks: string[][];
  try {
    chunks = chunkPathspecs(paths, { prefixArgs: [...prefixArgs, '--'] });
  } catch (err) {
    if (err instanceof PathspecTooLongError) {
      return { code: -1, stdout: '', stderr: err.message };
    }
    throw err;
  }
  if (!allowChunkFallback) {
    if (chunks.length > 1) {
      return { code: -1, stdout: '', stderr: 'pathspec budget exceeded for legacy git command' };
    }
    return runRaw(cwd, [...prefixArgs, '--', ...(chunks[0] ?? [])], timeoutMs, PATHSPEC_ENV);
  }
  let last = res;
  for (const chunk of chunks) {
    last = await runRaw(cwd, [...prefixArgs, '--', ...chunk], timeoutMs, PATHSPEC_ENV);
    if (last.code !== 0) return last;
  }
  return last;
}

/** 按检出路径去重（同仓多目录共享同一 worktree，清理/预检/合流只跑一遍）。 */
export function uniqueEntriesByPath(entries: WorktreeEntry[]): WorktreeEntry[] {
  const seen = new Set<string>();
  const out: WorktreeEntry[] = [];
  for (const e of entries) {
    const key = workspacePathKey(e.path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

/** 本机 git 版本下限判定（机器级缓存，与具体仓库 cwd 解耦）。 */
async function gitVersionAtLeast(major: number, minor: number): Promise<boolean> {
  if (gitVersionCache === null) {
    try {
      const { stdout } = await execFileAsync('git', ['version'], {
        timeout: 15000,
        windowsHide: true,
        env: gitEnv({ GIT_OPTIONAL_LOCKS: '0' }),
      });
      const m = stdout.match(/\bgit version\s+(\d+)\.(\d+)/i) ?? stdout.match(/(\d+)\.(\d+)/);
      if (m) gitVersionCache = [Number(m[1]), Number(m[2])];
    } catch {
      /* 瞬时失败不写负缓存，下次重探 */
    }
  }
  if (gitVersionCache === null) return false;
  return gitVersionCache[0] > major || (gitVersionCache[0] === major && gitVersionCache[1] >= minor);
}

/** merge-tree --write-tree 能力（git ≥ 2.38）。 */
async function canMergeTree(): Promise<boolean> {
  return gitVersionAtLeast(2, 38);
}

/** git merge --no-verify 能力（git ≥ 2.24，绕过 pre-merge-commit / commit-msg 钩子）。 */
async function canMergeNoVerify(): Promise<boolean> {
  return gitVersionAtLeast(2, 24);
}

/** 合流目标分支解析：记录值 → 仓内 config 双写（orca 式防台账丢失）→
 *  主仓当前检出分支（回落，UI 明示需用户确认）。 */
export async function resolveBaseBranch(e: WorktreeEntry): Promise<{ baseBranch: string; fallback: boolean }> {
  if (e.baseBranch) return { baseBranch: e.baseBranch, fallback: false };
  const cfg = await git(e.repoRoot, ['config', `branch.${e.branch}.base`]).catch(() => '');
  if (cfg) return { baseBranch: cfg, fallback: false };
  const cur = await git(e.repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '');
  return { baseBranch: cur, fallback: true };
}

/** 分支内容是否已全并入基线（合流后再删会话的场景：已合并的分支不保留）。 */
export async function isMergedIntoBase(e: WorktreeEntry, knownBaseBranch?: string): Promise<boolean> {
  const baseBranch = knownBaseBranch ?? (await resolveBaseBranch(e)).baseBranch;
  if (!baseBranch) return false;
  if (!(await gitOk(e.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${baseBranch}`]))) return false;
  return gitOk(e.repoRoot, ['merge-base', '--is-ancestor', e.branch, baseBranch]);
}

export async function countCommitsAhead(e: WorktreeEntry): Promise<number> {
  const range = e.baseCommit ? `${e.baseCommit}..HEAD` : 'HEAD';
  const out = await git(e.path, ['rev-list', '--count', range]);
  const n = Number(out);
  return Number.isFinite(n) ? n : 0;
}

/** 从源仓库侧按分支名数新增提交（不依赖检出存在 —— 清理时检出可能已删）。 */
export async function countBranchCommits(repoRoot: string, e: WorktreeEntry): Promise<number> {
  const range = e.baseCommit ? `${e.baseCommit}..${e.branch}` : e.branch;
  const out = await git(repoRoot, ['rev-list', '--count', range]);
  const n = Number(out);
  return Number.isFinite(n) ? n : 0;
}

/** 基分支当前检出位置（null = 未检出 → finalize 走 update-ref CAS）。 */
async function baseCheckoutPath(repoRoot: string, baseBranch: string): Promise<string | null> {
  try {
    const list = await listCheckouts(repoRoot);
    return list.find((c) => c.branch === baseBranch)?.path ?? null;
  } catch {
    return null;
  }
}

/** 源目录（基分支检出处）脏重叠分类。 */
async function classifyBaseOverlap(
  repoRoot: string,
  at: string,
  baseBranch: string,
  taskBranch: string,
): Promise<{ autoStash: string[]; hard: string[]; ops: Map<string, string> }> {
  const ops = diffOpsParse(await gitReadExact(repoRoot, ['diff', '--name-status', '--no-renames', '-z', `${baseBranch}...${taskBranch}`], 30000));
  if (ops.size === 0) return { autoStash: [], hard: [], ops };
  const dirty = porcelainStatus(await gitReadExact(at, ['status', '--porcelain', '-z', '--no-renames', '-uall'], 30000));
  const candidates: string[] = [];
  const hard: string[] = [];
  for (const [path, op] of ops) {
    const xy = dirty.get(path);
    if (op === 'A' && xy === undefined && existsOnDisk(at, path)) {
      hard.push(path);
      continue;
    }
    if (xy === undefined) continue;
    if (op === 'M' && (xy === 'M ' || xy === ' M' || xy === 'MM')) candidates.push(path);
    else hard.push(path);
  }
  if (candidates.length === 0) return { autoStash: [], hard, ops };
  const staged: string[] = [];
  const plain: string[] = [];
  for (const p of candidates) (hasStaged(dirty.get(p) ?? '') ? staged : plain).push(p);
  hard.push(...staged);
  if (plain.length === 0) return { autoStash: [], hard, ops };
  const modes = await gitRead(at, ['ls-files', '-s', '-z', '--', ...plain], 30000).catch(() => '');
  const gitlinks = new Set<string>();
  for (const rec of modes.split('\0')) {
    const m = rec.match(/^(\d+) [0-9a-f]+ \d+\t(.*)$/);
    if (m && m[1] === '160000') gitlinks.add(m[2]!);
  }
  let autoStash = plain.filter((p) => !gitlinks.has(p));
  for (const p of plain) if (gitlinks.has(p)) hard.push(p);
  if (autoStash.length > AUTO_STASH_MAX_FILES) {
    log.warn('worktree', 'auto-stash overlap too large, manual block instead', { files: autoStash.length });
    hard.push(...autoStash);
    autoStash = [];
  }
  return { autoStash, hard, ops };
}

async function precheckSingleEntry(e: WorktreeEntry): Promise<WorktreeMergePrecheckEntry> {
  const row: WorktreeMergePrecheckEntry = {
    sourceRepo: e.sourceRepo,
    branch: e.branch,
    path: e.path,
    baseBranch: '',
    baseBranchFallback: false,
    baseMissing: false,
    branchSwitched: false,
    checkoutMissing: false,
    mergeInProgress: false,
    unresolvedFiles: [],
    dirtyFiles: [],
    commitsAhead: 0,
    baseMoved: false,
    behind: 0,
    conflictFiles: null,
    baseCheckedOutAt: null,
  };
  const repoAlive = existsSync(e.repoRoot) && (await gitOk(e.repoRoot, ['rev-parse', '--git-dir']));
  if (repoAlive) {
    const { baseBranch, fallback } = await resolveBaseBranch(e);
    row.baseBranch = baseBranch;
    row.baseBranchFallback = fallback;
    row.baseMissing = !baseBranch || !(await gitOk(e.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${baseBranch}`]));
  } else {
    row.baseMissing = true;
  }
  row.checkoutMissing = !existsSync(e.path);
  if (!row.checkoutMissing) {
    try {
      const cur = await gitRead(e.path, ['branch', '--show-current']);
      row.branchSwitched = cur !== e.branch;
      row.dirtyFiles = (await dirtyFilesFor(e.path)).slice(0, DIRTY_LIST_CAP);
      row.commitsAhead = await countCommitsAhead(e);
      row.mergeInProgress = await gitOk(e.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
      if (row.mergeInProgress) {
        const un = await gitRead(e.path, ['diff', '--name-only', '--diff-filter=U', '-z']).catch(() => '');
        row.unresolvedFiles = un.split('\0').filter(Boolean);
      }
    } catch {
      /* 只读探测失败按干净/零计（同删除预检口径），不卡死主流程 */
    }
  } else if (repoAlive) {
    row.commitsAhead = await countBranchCommits(e.repoRoot, e).catch(() => 0);
  }
  if (repoAlive && !row.baseMissing && row.commitsAhead > 0) {
    row.alreadyMerged = await isMergedIntoBase(e, row.baseBranch);
    const baseTip = await git(e.repoRoot, ['rev-parse', `refs/heads/${row.baseBranch}`]).catch(() => '');
    const mergeBase = baseTip ? await git(e.repoRoot, ['merge-base', row.baseBranch, e.branch]).catch(() => '') : '';
    row.baseMoved = !!mergeBase && mergeBase !== baseTip && !row.alreadyMerged;
    if (row.baseMoved) {
      row.behind = Number(await gitRead(e.repoRoot, ['rev-list', '--count', `${e.branch}..${row.baseBranch}`]).catch(() => '0')) || 0;
      if (!row.checkoutMissing && (await canMergeTree())) {
        const r = await gitRaw(e.repoRoot, ['merge-tree', '--write-tree', '--name-only', '-z', row.baseBranch, e.branch], 60000);
        const tokens = r.stdout.split('\0');
        const names: string[] = [];
        for (let i = 1; i < tokens.length; i++) {
          const t = tokens[i]!;
          if (t === '') break;
          names.push(t);
        }
        row.conflictFiles = r.code === 0 ? [] : names;
      }
    } else if (mergeBase) {
      row.conflictFiles = [];
    }
    row.baseCheckedOutAt = await baseCheckoutPath(e.repoRoot, row.baseBranch);
    if (row.baseCheckedOutAt && !row.alreadyMerged) {
      try {
        const { autoStash, hard } = await classifyBaseOverlap(e.repoRoot, row.baseCheckedOutAt, row.baseBranch, e.branch);
        if (hard.length > 0) row.baseDirtyFiles = hard.slice(0, DIRTY_LIST_CAP);
        if (autoStash.length > 0) row.baseAutoStashFiles = autoStash.slice(0, DIRTY_LIST_CAP);
      } catch {
        /* 只读探测失败不阻断（finalize 执行时重新分类 + git 原生拒绝兜底） */
      }
    }
  }
  return row;
}

async function executeMergePrecheck(wt: SessionWorktree): Promise<WorktreeMergePrecheck> {
  const entries = await Promise.all(uniqueEntriesByPath(wt.entries).map((e) => precheckSingleEntry(e)));
  return {
    entries,
    // 面板专用：已合入但仍有未提交改动的检出也要提供先提交/阻断入口；与行条 dirty 提示口径不同。
    dirty: entries.some((r) => r.dirtyFiles.length > 0),
    mergeable: entries.some((r) => r.commitsAhead > 0 && !r.alreadyMerged && !r.baseMissing && !r.branchSwitched && !r.checkoutMissing && !(r.baseDirtyFiles && r.baseDirtyFiles.length > 0)),
    nothingToMerge: entries.every((r) => r.commitsAhead === 0 || !!r.alreadyMerged),
  };
}

/** 合流预检（纯只读）：按规范化 entries 签名做在途单飞（仅在无写者且世代一致时合并；写世代漂移最多有界重试 1 次）。 */
export async function runMergePrecheck(wt: SessionWorktree): Promise<WorktreeMergePrecheck> {
  const key = precheckSignature(wt);
  let retries = 0;
  while (true) {
    const { epoch: startEpoch, activeWriters } = getWorktreeWriteState();
    const hit = precheckInFlight.get(key);
    if (activeWriters === 0 && hit && hit.epoch === startEpoch) {
      const result = await hit.promise;
      const after = getWorktreeWriteState();
      if (after.activeWriters === 0 && after.epoch !== startEpoch && retries < 1) {
        retries += 1;
        continue;
      }
      return result;
    }

    const canRegister = activeWriters === 0;
    const flightPromise = executeMergePrecheck(wt);
    if (canRegister) {
      const cleanup = (): void => {
        if (precheckInFlight.get(key)?.promise === flightPromise) precheckInFlight.delete(key);
      };
      precheckInFlight.set(key, { epoch: startEpoch, promise: flightPromise });
      void flightPromise.then(cleanup, cleanup);
    }

    const result = await flightPromise;
    const after = getWorktreeWriteState();
    if (after.activeWriters === 0 && after.epoch !== startEpoch && retries < 1) {
      retries += 1;
      continue;
    }
    return result;
  }
}

/** 合流第一步：worktree 内 merge 基分支（冲突态在此产生；源仓工作树零接触）。 */
export function runMergeApply(host: WorktreeManageHost, wt: SessionWorktree): Promise<WorktreeMergeApplyResult> {
  return withWorktreeWrite(async () => {
  const out: WorktreeMergeApplyEntry[] = [];
  for (const e of uniqueEntriesByPath(wt.entries)) {
    const row: WorktreeMergeApplyEntry = { sourceRepo: e.sourceRepo, branch: e.branch, status: 'noop' };
    try {
      if (!existsSync(e.path)) {
        row.status = 'error';
        row.error = L('隔离检出路径已丢失（重新打开会话可自动恢复）', 'Isolated checkout is missing (reopen the session to restore)');
        out.push(row);
        continue;
      }
      const cur = await gitRead(e.path, ['branch', '--show-current']);
      if (cur !== e.branch) {
        row.status = 'error';
        row.error = L('隔离区分支已被切换到别处', 'Checkout branch was switched');
        out.push(row);
        continue;
      }
      const dirty = await dirtyFilesFor(e.path);
      if (dirty.length > 0) {
        row.status = 'error';
        row.error = L('隔离区有未提交改动（请先提交）', 'Uncommitted changes in the isolated checkout');
        out.push(row);
        continue;
      }
      if ((await countCommitsAhead(e)) === 0) {
        row.status = 'noop';
        out.push(row);
        continue;
      }
      const { baseBranch } = await resolveBaseBranch(e);
      if (await isMergedIntoBase(e, baseBranch)) {
        row.status = 'noop';
        out.push(row);
        continue;
      }
      if (!baseBranch || !(await gitOk(e.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${baseBranch}`]))) {
        row.status = 'error';
        row.error = L('基分支已不存在', 'Base branch no longer exists');
        out.push(row);
        continue;
      }
      const baseTip = await git(e.repoRoot, ['rev-parse', `refs/heads/${baseBranch}`]);
      const mergeBase = await git(e.repoRoot, ['merge-base', baseBranch, e.branch]).catch(() => '');
      if (!mergeBase) {
        row.status = 'error';
        row.error = L('基线与任务分支历史不相关，无法自动合并', 'Unrelated histories; cannot auto-merge');
        out.push(row);
        continue;
      }
      if (mergeBase === baseTip) {
        row.status = 'ready';
        out.push(row);
        continue;
      }
      // 反向 merge 只是把已提交的基线吸收进任务分支以实现后续纯 ff，非用户新写业务提交；
      // 传 `--no-verify`（git ≥ 2.24，对齐 quickCommit）跳过 pre-merge-commit / commit-msg 钩子，
      // 防止仓库自定义 commit-msg 规则或旧快照缺脚本把非交互式 `Merge branch ...` 永久拦死。
      const mergeArgs = (await canMergeNoVerify())
        ? ['merge', '--no-edit', '--no-verify', baseBranch]
        : ['merge', '--no-edit', baseBranch];
      await host.repoMutex(e.repoRoot, async () => {
        const r = await gitRaw(e.path, mergeArgs, 120000);
        if (r.code === 0) {
          row.status = 'merged';
          return;
        }
        const un = await gitRead(e.path, ['diff', '--name-only', '--diff-filter=U', '-z']).catch(() => '');
        const files = un.split('\0').filter(Boolean);
        if (files.length > 0) {
          row.status = 'conflicted';
          row.conflictFiles = files;
        } else {
          await git(e.path, ['merge', '--abort']).catch(() => undefined);
          row.status = 'error';
          row.error = (r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n').slice(0, 400) || 'merge failed';
        }
      });
    } catch (err) {
      row.status = 'error';
      row.error = err instanceof Error ? err.message.slice(0, 300) : String(err);
    }
    out.push(row);
  }
  const conflicted = out.some((r) => r.status === 'conflicted');
  const readyToFinalize = out.length > 0 && out.every((r) => r.status === 'ready' || r.status === 'merged' || r.status === 'noop');
  log.info('worktree', 'merge apply', { branch: wt.branch, statuses: out.map((r) => r.status).join(','), conflicted });
  return { entries: out, conflicted, readyToFinalize };
  });
}

/** 冲突态中止：逐检出 merge --abort（无 MERGE_HEAD 的跳过）。 */
export function runMergeAbort(wt: SessionWorktree): Promise<void> {
  return withWorktreeWrite(async () => {
    for (const e of uniqueEntriesByPath(wt.entries)) {
      if (!existsSync(e.path)) continue;
      if (await gitOk(e.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) {
        await git(e.path, ['merge', '--abort'], 30000).catch((err) => {
          log.warn('worktree', 'merge abort failed', { branch: e.branch, path: e.path }, err instanceof Error ? err : undefined);
        });
        log.info('worktree', 'merge aborted', { branch: e.branch, path: e.path });
      }
    }
  });
}

/** 轻量待合流探测。 */
export async function runPendingSummary(wt: SessionWorktree): Promise<{ ahead: number; merging: boolean; dirty: boolean }> {
  let ahead = 0;
  let merging = false;
  const dirtyEntries: Array<{ mergeInProgress: boolean; commitsAhead: number; alreadyMerged: boolean; dirtyFiles: string[] }> = [];
  for (const e of uniqueEntriesByPath(wt.entries)) {
    let aheadOfBranch = 0;
    try {
      aheadOfBranch = await countBranchCommits(e.repoRoot, e);
    } catch { /* 分支/基线丢失按 0 计 */ }
    let absorbed = false;
    if (aheadOfBranch > 0) {
      try {
        absorbed = e.baseBranch ? await gitOk(e.repoRoot, ['merge-base', '--is-ancestor', e.branch, e.baseBranch]) : false;
      } catch { /* 基线丢失按未合入 */ }
    }
    if (!absorbed) ahead += aheadOfBranch;
    try {
      if (await gitOk(e.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) merging = true;
    } catch { /* 检出丢失按非合并态 */ }
    let dirtyFiles: string[] = [];
    if (!absorbed) {
      try {
        dirtyFiles = await dirtyFilesFor(e.path);
      } catch { /* 检出丢失按非脏 */ }
    }
    dirtyEntries.push({ mergeInProgress: false, commitsAhead: 0, alreadyMerged: absorbed, dirtyFiles });
  }
  return { ahead, merging, dirty: hasDirtyWorktreeEntries(dirtyEntries) };
}

/** 程序化快速提交（面板/抽屉「立即提交」）。 */
export function runQuickCommit(
  host: WorktreeManageHost,
  wt: SessionWorktree,
  title: string,
): Promise<WorktreeQuickCommitEntry[]> {
  return withWorktreeWrite(async () => {
  const out: WorktreeQuickCommitEntry[] = [];
  for (const e of uniqueEntriesByPath(wt.entries)) {
    await host.repoMutex(e.repoRoot, async () => {
      const row: WorktreeQuickCommitEntry = { sourceRepo: e.sourceRepo, branch: e.branch, status: 'noop' };
      out.push(row);
      if (!existsSync(e.path)) {
        Object.assign(row, { status: 'error', error: 'checkout missing' });
        return;
      }
      try {
        const links = await listSharedDepLinks(e.path);
        const dirty = filterDepLinks(
          await gitReadExact(e.path, ['status', '--porcelain', '-z', '--no-renames'], 30000),
          links,
        );
        if (dirty.length === 0) return;
        // 已被 .gitignore 忽略的软链/junction（如 Windows 下 junction 命中 `node_modules/`）
        // 若再带 `:(exclude,literal)` 传给 `git add -A -- .`，git 会报「ignored by .gitignore」非零退出；
        // 仅对未被忽略（会出现在 porcelain 中的 symlink）加排除 pathspec。
        const excludeLinks: string[] = [];
        for (const l of links) {
          if (!(await gitOk(e.path, ['check-ignore', '-q', '--', l]))) excludeLinks.push(l);
        }
        const addArgs = excludeLinks.length
          ? ['add', '-A', '--', '.', ...excludeLinks.map((l) => `:(exclude,literal)${l}`)]
          : ['add', '-A'];
        const add = await gitRaw(e.path, addArgs, 30000);
        if (add.code !== 0) {
          Object.assign(row, { status: 'error', error: (add.stderr || 'git add failed').slice(0, 300) });
          return;
        }
        const commit = await gitRaw(e.path, ['commit', '--no-verify', '-m', title], 60000);
        if (commit.code !== 0) {
          Object.assign(row, { status: 'error', error: (commit.stderr || commit.stdout || 'git commit failed').slice(0, 300) });
          return;
        }
        const hash = await gitRead(e.path, ['rev-parse', '--short', 'HEAD']).catch(() => '');
        Object.assign(row, { status: 'done', hash });
        log.info('worktree', 'quick commit', { branch: e.branch, path: e.path, hash });
      } catch (err) {
        Object.assign(row, { status: 'error', error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
      }
    });
  }
  return out;
  });
}

/** 合流收尾单条目（原子 ff 基分支）。 */
export function runMergeFinalizeEntry(
  host: WorktreeManageHost,
  e: WorktreeEntry,
): Promise<{ tip: string; autoStashed?: string[] }> {
  return withWorktreeWrite(() => host.repoMutex(e.repoRoot, async () => {
    if (!existsSync(e.path)) throw new WorktreeError('MERGE_NOT_READY', 'checkout missing');
    const cur = await gitRead(e.path, ['branch', '--show-current']);
    if (cur !== e.branch) throw new WorktreeError('MERGE_NOT_READY', 'branch switched');
    if (await gitOk(e.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) {
      throw new WorktreeError('MERGE_NOT_READY', 'merge in progress (commit or abort first)');
    }
    const un = await gitRead(e.path, ['diff', '--name-only', '--diff-filter=U', '-z']).catch(() => '');
    if (un) throw new WorktreeError('MERGE_NOT_READY', 'unresolved conflicts');
    if ((await dirtyFilesFor(e.path)).length > 0) throw new WorktreeError('MERGE_NOT_READY', 'uncommitted changes');
    const head = await git(e.repoRoot, ['rev-parse', `refs/heads/${e.branch}`]);
    if ((await countCommitsAhead(e)) === 0) return { tip: head };
    const { baseBranch } = await resolveBaseBranch(e);
    if (!baseBranch) throw new WorktreeError('BRANCH_MISSING', 'no base branch recorded');
    const baseTip = await git(e.repoRoot, ['rev-parse', '--verify', `refs/heads/${baseBranch}`]).catch(() => '');
    if (!baseTip) throw new WorktreeError('BRANCH_MISSING', baseBranch);
    if (await gitOk(e.repoRoot, ['merge-base', '--is-ancestor', e.branch, baseBranch])) return { tip: baseTip };
    if (!(await gitOk(e.repoRoot, ['merge-base', '--is-ancestor', baseTip, e.branch]))) {
      throw new WorktreeError('MERGE_NOT_READY', 'base tip not contained in task branch');
    }
    let autoStashed: string[] | undefined;
    if (head !== baseTip) {
      const at = await baseCheckoutPath(e.repoRoot, baseBranch);
      if (at) {
        let cls: { autoStash: string[]; hard: string[]; ops: Map<string, string> };
        try {
          cls = await classifyBaseOverlap(e.repoRoot, at, baseBranch, e.branch);
        } catch (err) {
          log.warn('worktree', 'base overlap classification failed; blocking merge (fail-closed)', { base: baseBranch }, err instanceof Error ? err : undefined);
          throw new WorktreeError(
            'MERGE_FAILED',
            L(
              `源目录（${at}）未提交改动检测失败，为安全起见未执行合流，请重试。`,
              `Could not check the source checkout (${at}) for uncommitted changes — merge not performed for safety, please retry.`,
            ),
          );
        }
        const { autoStash, hard, ops } = cls;
        if (hard.length > 0) {
          throw new WorktreeError(
            'MERGE_FAILED',
            L(
              `源目录（${at}）有未提交改动与本次合流类型对撞（新增/删除/重命名等无法自动处置），请先在源目录提交或 stash 后重试：\n${hard.join('\n')}`,
              `The source checkout (${at}) has uncommitted changes colliding with this merge (add/delete/rename — cannot be handled automatically). Commit or stash them there first:\n${hard.join('\n')}`,
            ),
          );
        }
        if (autoStash.length > 0) {
          autoStashed = await ffWithAutoStash(at, e.repoRoot, baseBranch, baseTip, head, autoStash, ops);
        } else {
          const r = await gitRaw(at, ['merge', '--ff-only', head], 60000);
          if (r.code !== 0) {
            throw new WorktreeError(
              'MERGE_FAILED',
              L(
                `源目录（${at}）有未提交改动与本次合流重叠，请先在源目录提交或 stash 后重试。git: ${gitErrTail(r)}`,
                `The source checkout (${at}) has uncommitted changes overlapping this merge — commit or stash them there first. git: ${gitErrTail(r)}`,
              ),
            );
          }
        }
      } else {
        const r = await gitRaw(e.repoRoot, ['update-ref', `refs/heads/${baseBranch}`, head, baseTip]);
        if (r.code !== 0) throw new WorktreeError('MERGE_FAILED', (r.stderr || 'update-ref failed').trim().slice(0, 300));
      }
    }
    log.info('worktree', 'base fast-forwarded', { branch: e.branch, base: baseBranch, tip: head.slice(0, 8), autoStashed: autoStashed?.length ?? 0 });
    return { tip: head, ...(autoStashed?.length ? { autoStashed } : {}) };
  }));
}

async function ffWithAutoStash(
  at: string,
  repoRoot: string,
  baseBranch: string,
  baseTip: string,
  head: string,
  files: string[],
  ops: Map<string, string>,
): Promise<string[]> {
  const marker = `${AUTO_STASH_MARKER}${baseTip.slice(0, 8)}→${head.slice(0, 8)}`;
  const stashBefore = await git(at, ['rev-parse', '-q', '--verify', 'refs/stash']).catch(() => '');
  const push = await gitRawPathspec(at, ['stash', 'push', '-m', marker], files, 60000, false);
  if (push.code !== 0) {
    throw new WorktreeError(
      'MERGE_FAILED',
      L(
        `源目录未提交改动临时收起失败，合流未执行（你的改动未被动过）。git: ${gitErrTail(push)}`,
        `Failed to temporarily stash the overlapping changes — merge not performed (your changes were not touched). git: ${gitErrTail(push)}`,
      ),
    );
  }
  const stashHash = await git(at, ['rev-parse', '-q', '--verify', 'refs/stash']).catch(() => '');
  const own = stashHash !== '' && stashHash !== stashBefore;
  if (!own) log.warn('worktree', 'auto-stash push reported no entry created (files already clean?)', { files: files.length });
  const ff = await gitRaw(at, ['merge', '--ff-only', head], 60000);
  if (ff.code !== 0) {
    const restored = own ? await restoreStash(at, stashHash, marker) : true;
    throw new WorktreeError(
      'MERGE_FAILED',
      restored
        ? L(
            `合流被 git 拒绝，源目录未提交改动已恢复原状。git: ${gitErrTail(ff)}`,
            `Merge was refused by git; your uncommitted changes were restored untouched. git: ${gitErrTail(ff)}`,
          )
        : L(
            `合流被 git 拒绝，且自动恢复未提交改动失败 —— 改动完整保存在 git stash（提交 ${stashHash.slice(0, 12)}），请回电脑端在源目录执行 git stash pop 恢复。git: ${gitErrTail(ff)}`,
            `Merge was refused by git and restoring your uncommitted changes failed — they are fully preserved in git stash (commit ${stashHash.slice(0, 12)}); run git stash pop in the source folder to restore. git: ${gitErrTail(ff)}`,
          ),
    );
  }
  if (!own) return [];
  if (await applyStash(at, stashHash, marker)) {
    await dropStash(at, stashHash, marker);
    log.info('worktree', 'base ff with auto-stash done', { base: baseBranch, files: files.length });
    return files;
  }
  await rollbackBaseFf(at, repoRoot, baseBranch, baseTip, head, files, ops, stashHash, marker);
  throw new WorktreeError(
    'MERGE_FAILED',
    L(
      `源目录（${at}）的未提交改动与本次合流在同一文件行级冲突，合流未执行、一切已恢复原状。请在源目录提交或 stash 这些改动后重试：\n${files.join('\n')}`,
      `Your uncommitted changes in the source checkout (${at}) conflict line-by-line with this merge. Nothing was merged and everything was restored. Commit or stash those changes there, then retry:\n${files.join('\n')}`,
    ),
  );
}

async function rollbackBaseFf(
  at: string,
  repoRoot: string,
  baseBranch: string,
  baseTip: string,
  head: string,
  files: string[],
  ops: Map<string, string>,
  stashHash: string,
  marker: string,
): Promise<void> {
  const back = await gitRaw(repoRoot, ['update-ref', `refs/heads/${baseBranch}`, baseTip, head]);
  if (back.code !== 0) {
    await gitRawPathspec(at, ['checkout', 'HEAD'], files, 60000).catch(() => undefined);
    log.error('worktree', 'rollback refused: base moved externally; merge kept, stash preserved', { base: baseBranch, stash: stashHash.slice(0, 12) });
    throw new WorktreeError(
      'MERGE_FAILED',
      L(
        `未提交改动与合流内容行级冲突，且基分支刚被外部推进无法自动回滚 —— 合流已保留。你的未提交改动完整保存在 git stash（提交 ${stashHash.slice(0, 12)}），请回电脑端在源目录执行 git stash pop 恢复后自行处理。`,
        `Uncommitted changes conflict line-by-line with the merge, and the base branch was just moved externally, so the merge was kept. Your changes are fully preserved in git stash (commit ${stashHash.slice(0, 12)}); run git stash pop in the source folder to restore.`,
      ),
    );
  }
  const restoreErr = await restoreTouchedToTip(at, baseTip, ops);
  const restored = await restoreStash(at, stashHash, marker);
  if (restoreErr || !restored) {
    log.error('worktree', 'rollback partial failure', { restoreErr, restored, stash: stashHash.slice(0, 12) });
    throw new WorktreeError(
      'MERGE_FAILED',
      L(
        `行级冲突回滚中恢复未提交改动失败 —— 改动完整保存在 git stash（提交 ${stashHash.slice(0, 12)}），请回电脑端在源目录执行 git stash pop 恢复。`,
        `Restoring your uncommitted changes failed during rollback — they are fully preserved in git stash (commit ${stashHash.slice(0, 12)}); run git stash pop in the source folder to restore.`,
      ),
    );
  }
  log.info('worktree', 'merge rolled back after line-level conflict; changes restored', { base: baseBranch, files: files.length });
}

async function restoreTouchedToTip(at: string, tip: string, ops: Map<string, string>): Promise<string | null> {
  const restore = [...ops].filter(([, op]) => op !== 'A').map(([p]) => p);
  const remove = [...ops].filter(([, op]) => op === 'A').map(([p]) => p);
  const restoreRes = await gitRawPathspec(at, ['checkout', tip], restore, 60000);
  if (restoreRes.code !== 0) return gitErrTail(restoreRes) || `git exited with code ${restoreRes.code}`;
  const removeRes = await gitRawPathspec(at, ['rm', '-f', '-q', '--ignore-unmatch'], remove, 60000);
  if (removeRes.code !== 0) return gitErrTail(removeRes) || `git exited with code ${removeRes.code}`;
  return null;
}

async function stashIndexOf(at: string, hash: string, marker: string): Promise<number> {
  const list = await git(at, ['stash', 'list', '--format=%H%x00%s'], 30000).catch(() => '');
  const lines = list.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const [h, subject] = lines[i]!.split('\0');
    if (h === hash && (subject ?? '').includes(marker)) return i;
  }
  return -1;
}

async function applyStash(at: string, hash: string, marker: string): Promise<boolean> {
  if ((await stashIndexOf(at, hash, marker)) < 0) {
    log.error('worktree', 'auto-stash entry missing before apply', { hash: hash.slice(0, 12) });
    return false;
  }
  const apply = await gitRaw(at, ['stash', 'apply', hash], 60000);
  if (apply.code !== 0) {
    log.warn('worktree', 'auto-stash apply did not go clean (line conflict?)', { hash: hash.slice(0, 12), tail: gitErrTail(apply) });
    return false;
  }
  return true;
}

async function restoreStash(at: string, hash: string, marker: string): Promise<boolean> {
  if (!(await applyStash(at, hash, marker))) return false;
  await dropStash(at, hash, marker);
  return true;
}

async function dropStash(at: string, hash: string, marker: string): Promise<void> {
  const idx = await stashIndexOf(at, hash, marker);
  if (idx < 0) return;
  const drop = await gitRaw(at, ['stash', 'drop', `stash@{${idx}}`], 30000);
  if (drop.code !== 0) log.warn('worktree', 'auto-stash drop failed (entry kept; content already restored)', { hash: hash.slice(0, 12) });
}

/** 启动期扫描残留的自动 stash 条目（只读）。 */
export async function runStashResidues(
  repoRoots: string[],
): Promise<Array<{ repoRoot: string; entries: Array<{ hash: string; subject: string }> }>> {
  const out: Array<{ repoRoot: string; entries: Array<{ hash: string; subject: string }> }> = [];
  for (const repoRoot of [...new Set(repoRoots)]) {
    try {
      const list = await gitRead(repoRoot, ['stash', 'list', '--format=%H%x00%s'], 30000);
      const entries: Array<{ hash: string; subject: string }> = [];
      for (const line of list.split('\n')) {
        if (!line) continue;
        const [hash, subject] = line.split('\0');
        if (hash && (subject ?? '').includes(AUTO_STASH_MARKER)) entries.push({ hash, subject: subject ?? '' });
      }
      if (entries.length > 0) out.push({ repoRoot, entries });
    } catch (err) {
      log.warn('worktree', 'stash residue scan failed for repo', { repoRoot }, err instanceof Error ? err : undefined);
    }
  }
  return out;
}

/** 合流后清理单条目（先删检出再删分支——分支挂在检出上时 git 拒删）。 */
export function runMergeCleanupEntry(
  host: WorktreeManageHost,
  e: WorktreeEntry,
  expectedTip: string,
): Promise<'removed' | 'kept'> {
  return withWorktreeWrite(async () => {
    if (existsSync(e.path)) {
      const dirty = await dirtyFilesFor(e.path).catch(() => [] as string[]);
      if (dirty.length > 0) {
        log.warn('worktree', 'merge cleanup kept dirty checkout', { branch: e.branch, path: e.path });
        return 'kept';
      }
    }
    await host.removeCheckout(e.repoRoot, e.path);
    if (!(await gitOk(e.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${e.branch}`]))) return 'removed';
    const { baseBranch } = await resolveBaseBranch(e);
    const tip = baseBranch ? await git(e.repoRoot, ['rev-parse', '--verify', `refs/heads/${baseBranch}`]).catch(() => '') : '';
    const contained = tip !== '' && tip === expectedTip;
    const noProduce = await countBranchCommits(e.repoRoot, e).then((n) => n === 0, () => false);
    if (contained || noProduce) {
      await git(e.repoRoot, ['branch', '-D', e.branch]).catch(() => undefined);
      await git(e.repoRoot, ['config', '--unset', `branch.${e.branch}.base`]).catch(() => undefined);
      log.info('worktree', 'task branch deleted after merge', { branch: e.branch, base: baseBranch, contained, noProduce });
    }
    return 'removed';
  });
}
