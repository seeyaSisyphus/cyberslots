import { app } from 'electron';
import { existsSync } from 'node:fs';
import { lstat, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  WorktreeManageBranch,
  WorktreeManageCheckout,
  WorktreeManageRemoveCheckoutResult,
} from '@shared/ipc';

import { L } from '../i18n';
import { log } from '../log/logger';
import {
  DIRTY_LIST_CAP,
  dirtyFilesFor,
  git,
  gitOk,
  gitRead,
  listCheckouts,
  WorktreeError,
} from './gitRunner';
import { readOwnership } from './ownership';
import { withWorktreeWrite } from './worktreeMerge';

/** 宿主操作接口：复用 WorktreeService 的仓库级互斥锁与安全拆链删除逻辑。 */
export interface WorktreeManageHost {
  repoMutex<T>(key: string, fn: () => Promise<T>): Promise<T>;
  removeCheckout(repoRoot: string, path: string): Promise<void>;
}

/** 从源仓库侧按基分支数领先提交（base..branch 两点 = 「branch 有而 base 没有」，
 *  与 countBranchCommits 的台账口径同族；管理扫描没有台账 baseCommit，基分支
 *  由 config 二级真相给出）。 */
async function countAheadOfBase(repoRoot: string, branch: string, base: string): Promise<number> {
  const out = await git(repoRoot, ['rev-list', '--count', `${base}..${branch}`]);
  const n = Number(out);
  return Number.isFinite(n) ? n : 0;
}

/** 分支内容是否已全并入指定基分支（基分支已删 = false —— 内容必未并入）。 */
async function branchMergedInto(repoRoot: string, branch: string, base: string): Promise<boolean> {
  if (!(await gitOk(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${base}`]))) return false;
  return gitOk(repoRoot, ['merge-base', '--is-ancestor', branch, base]);
}

/** 单检出探测：每个字段独立容错（任何一步失败只降级该字段，不拖垮条目）。 */
async function probeManageCheckout(path: string): Promise<Omit<WorktreeManageCheckout, 'session'>> {
  const owner = await readOwnership(path);
  // 分支名从检出本身读（symbolic-ref；detached/读失败 = ''），严禁从目录名
  // 反推 —— 落盘目录名做过 `/`→`-` 替换，不可逆。
  const branch = await gitRead(path, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '');
  // repoRoot 与台账口径同源：`worktree list --porcelain` 首行（主工作区根）。
  // 源目录已删不碍事 —— linked 检出的 gitdir 指针在检出侧 .git 文件里。
  const repoRoot = await (async () => {
    try {
      const list = await git(path, ['worktree', 'list', '--porcelain']);
      const first = list.split('\n').find((l) => l.startsWith('worktree '));
      return first ? first.slice('worktree '.length).trim() : '';
    } catch {
      return '';
    }
  })();
  let createdAt: number | null = owner?.createdAt ?? null;
  if (createdAt === null) {
    const st = await stat(path).catch(() => null);
    createdAt = st ? Math.round(st.birthtimeMs) : null;
  }
  const repoAlive = repoRoot !== '' && existsSync(repoRoot) && (await gitOk(repoRoot, ['rev-parse', '--git-dir']));
  const branchExists = repoAlive && branch !== '' && (await gitOk(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]));
  let dirtyCount = 0;
  let dirtySample: string[] = [];
  try {
    const files = await dirtyFilesFor(path);
    dirtyCount = files.length;
    dirtySample = files.slice(0, DIRTY_LIST_CAP);
  } catch (err) {
    log.warn('worktree', 'manage dirty probe failed, treated as clean', { path }, err instanceof Error ? err : undefined);
  }
  let commitsAhead = 0;
  let merged = false;
  if (branchExists) {
    try {
      // 管理口径的基分支只认 config 双写二级真相（不走 resolveBaseBranch 的
      // 回落链：检出可能在 fork/外部操作后漂到别的分支上，回落会报错账）。
      const base = await git(repoRoot, ['config', `branch.${branch}.base`]).catch(() => '');
      if (base) {
        commitsAhead = await countAheadOfBase(repoRoot, branch, base);
        // merged = 分支已全并入基线（ancestor 判据），不设 ahead 前置 —— 本口径的
        // ahead 是当前 base..branch 计数（非台账分叉点快照），并入后恒归 0；
        // 「ahead>0 且 ancestor」在两点口径下矛盾恒假（台账口径见 precheckDelete）。
        merged = await branchMergedInto(repoRoot, branch, base);
      }
    } catch (err) {
      log.warn('worktree', 'manage ahead probe failed, treated as 0', { path, branch }, err instanceof Error ? err : undefined);
    }
  }
  return { path, repoRoot, branch, createdAt, owner, branchExists, dirtyCount, dirtySample, commitsAhead, merged };
}

/**
 * 托管检出全量扫描（契约 370）：遍历 `userData/worktrees/<hash>/<branch>/`
 * 两级目录中凡含 `.git` **文件**者（判据同契约 367，但**不滤会话引用** ——
 * 管理视图要的就是全量总览；归属四态由 SessionManager 反查台账后组装）。
 * 单条探测失败 = 该条目字段降级（''/0/null）+ log.warn，绝不整体抛
 * （对齐 precheckDelete 的「git 失败按干净计」与契约 367 的留痕纪律）。
 */
export async function manageScanCheckouts(): Promise<Array<Omit<WorktreeManageCheckout, 'session'>>> {
  const out: Array<Omit<WorktreeManageCheckout, 'session'>> = [];
  const root = join(app.getPath('userData'), 'worktrees');
  for (const hashDir of await readdir(root).catch(() => [] as string[])) {
    const hashPath = join(root, hashDir);
    if (!(await stat(hashPath).catch(() => null))?.isDirectory()) continue;
    for (const branchDir of await readdir(hashPath).catch(() => [] as string[])) {
      const candidate = join(hashPath, branchDir);
      try {
        if (!(await stat(candidate).catch(() => null))?.isDirectory()) continue;
        const gitMarker = await lstat(join(candidate, '.git')).catch(() => null);
        if (!gitMarker?.isFile()) continue;
        out.push(await probeManageCheckout(candidate));
      } catch (err) {
        log.warn('worktree', 'manage checkout probe failed', { path: candidate }, err instanceof Error ? err : undefined);
      }
    }
  }
  return out;
}

/**
 * 遗留任务分支扫描（契约 370）：托管分支的精确判据 = 仓内存在
 * `git config branch.<name>.base`（创建时双写的二级真相），**严禁** cs/* 命名
 * 模式匹配（用户自建分支与历史异名分支不得混入治理面）。挂在检出上的分支
 * 标 checkoutPath 保留在列表中（治理面完整可见；删除由 manageDeleteBranch
 * 拒绝，视图层据 checkoutPath 禁用）。死仓（目录失踪/非 git）整仓跳过 +
 * log.warn；单条分支探测失败降级字段。config 残留但分支已删的条目跳过
 * （没有治理对象；清扫残留 config 是删除路径的职责，扫描只读不写）。
 */
export async function manageScanBranches(repoRoots: string[]): Promise<WorktreeManageBranch[]> {
  const out: WorktreeManageBranch[] = [];
  for (const repoRoot of [...new Set(repoRoots)]) {
    if (!existsSync(repoRoot) || !(await gitOk(repoRoot, ['rev-parse', '--git-dir']))) {
      log.warn('worktree', 'manage branch scan skipped: repo gone', { repoRoot });
      continue;
    }
    try {
      const raw = await git(repoRoot, ['config', '--get-regexp', '^branch\\..*\\.base$']).catch(() => '');
      if (!raw) continue;
      const checkedOut = new Map<string, string>();
      for (const c of await listCheckouts(repoRoot).catch(() => [] as { path: string; branch: string }[])) {
        if (c.branch) checkedOut.set(c.branch, c.path);
      }
      for (const line of raw.split('\n')) {
        const m = line.match(/^branch\.(.+)\.base(?:\s+(.*))?$/);
        if (!m) continue;
        const branch = m[1]!;
        const base = (m[2] ?? '').trim() || null;
        try {
          if (!(await gitOk(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]))) continue;
          let commitsAhead = 0;
          let merged = false;
          if (base) {
            commitsAhead = await countAheadOfBase(repoRoot, branch, base).catch(() => 0);
            merged = await branchMergedInto(repoRoot, branch, base); // 口径见 probeManageCheckout
          }
          out.push({ repoRoot, branch, base, commitsAhead, merged, checkoutPath: checkedOut.get(branch) ?? null });
        } catch (err) {
          log.warn('worktree', 'manage branch probe failed', { repoRoot, branch }, err instanceof Error ? err : undefined);
        }
      }
    } catch (err) {
      log.warn('worktree', 'manage branch scan failed', { repoRoot }, err instanceof Error ? err : undefined);
    }
  }
  return out;
}

/**
 * 管理界面删除检出（契约 370 三段式闸的服务端部分）：
 *  - 脏（未提交改动，或有未合流提交）且未 force → CONFIRM_REQUIRED（前端凭
 *    manage-list 的 precheck 数据弹确认框后带 force 重试；本闸是防绕过双保险）；
 *  - keepBranch = 检出仍被会话台账引用（含归档）→ **绝不删分支**（会话走
 *    ensureAlive 自愈，契约语义）；无引用（孤儿）按 cleanup 语义：有未合入
 *    提交保分支，已并入/无产出连同分支删（branch -D + unset config 双写）；
 *  - 删除复用 removeCheckout（先 stripLinks 摘链 —— junction 穿透事故红线），
 *    源仓库失踪退化为直接删目录（同 cleanup 口径）；同 repoMutex 互斥。
 */
export async function manageRemoveCheckout(
  host: WorktreeManageHost,
  path: string,
  opts: { force?: boolean; keepBranch: boolean },
): Promise<WorktreeManageRemoveCheckoutResult> {
  const branch = await gitRead(path, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '');
  const repoRoot = await (async () => {
    try {
      const list = await git(path, ['worktree', 'list', '--porcelain']);
      const first = list.split('\n').find((l) => l.startsWith('worktree '));
      return first ? first.slice('worktree '.length).trim() : '';
    } catch {
      return '';
    }
  })();
  const repoAlive = repoRoot !== '' && existsSync(repoRoot) && (await gitOk(repoRoot, ['rev-parse', '--git-dir']));
  let dirtyFiles: string[] = [];
  let ahead = 0;
  let merged = false;
  if (existsSync(path)) {
    try {
      dirtyFiles = await dirtyFilesFor(path);
    } catch (err) {
      log.warn('worktree', 'manage remove precheck failed, treated as clean', { path }, err instanceof Error ? err : undefined);
    }
  }
  if (repoAlive && branch) {
    const base = await git(repoRoot, ['config', `branch.${branch}.base`]).catch(() => '');
    if (base) {
      ahead = await countAheadOfBase(repoRoot, branch, base).catch(() => 0);
      merged = await branchMergedInto(repoRoot, branch, base); // 口径见 probeManageCheckout
    }
  }
  if (!opts.force && (dirtyFiles.length > 0 || (ahead > 0 && !merged))) {
    throw new WorktreeError(
      'CONFIRM_REQUIRED',
      L(
        `检出含 ${dirtyFiles.length} 个未提交改动、${ahead > 0 && !merged ? `${ahead} 个未合流提交` : '无未合流提交'}，确认后才能删除`,
        `Checkout has ${dirtyFiles.length} uncommitted change(s) and ${ahead > 0 && !merged ? `${ahead} unmerged commit(s)` : 'no unmerged commits'} — confirmation required`,
      ),
    );
  }
  const mutexKey = repoAlive ? repoRoot : path;
  return withWorktreeWrite(() => host.repoMutex(mutexKey, async () => {
    if (repoAlive) await host.removeCheckout(repoRoot, path);
    else await rm(path, { recursive: true, force: true }).catch(() => undefined);
    let branchKept = true;
    if (!opts.keepBranch && repoAlive && branch && (await gitOk(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]))) {
      // 孤儿检出的分支处置（cleanup 语义）：已并入基线或无产出 → 连分支删；
      // 有未合入提交 → 保分支（内容处置权在用户，遗留分支区可再治理）。
      if (ahead === 0 || merged) {
        await git(repoRoot, ['branch', '-D', branch]).catch(() => undefined);
        await git(repoRoot, ['config', '--unset', `branch.${branch}.base`]).catch(() => undefined);
        branchKept = false;
      }
    }
    log.info('worktree', 'manage checkout removed', { path, branch, branchKept, keepBranch: opts.keepBranch, force: !!opts.force });
    return { branch, branchKept };
  }));
}

/**
 * 管理界面删除遗留任务分支（契约 370）：挂在任何检出上拒绝（git 本身也拒，
 * 提前给出可读文案）；已并入基线或无新增提交直接删；有未合入提交且未 force
 * → CONFIRM_REQUIRED（前端确认「删除后这些提交将难以找回」后带 force 重试）；
 * base 缺失（config 双写丢失）= 有无未合入提交不可知，fail-closed 按需确认
 * 处理。删除连同 unset config 双写，不留僵尸配置；分支已不存在时幂等清
 * config 后返回（删除语义已达成）。
 */
export async function manageDeleteBranch(host: WorktreeManageHost, repoRoot: string, branch: string, force?: boolean): Promise<void> {
  if (!existsSync(repoRoot) || !(await gitOk(repoRoot, ['rev-parse', '--git-dir']))) {
    throw new Error(L(`源仓库已不存在：${repoRoot}`, `Source repo is gone: ${repoRoot}`));
  }
  await withWorktreeWrite(() => host.repoMutex(repoRoot, async () => {
    if (!(await gitOk(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]))) {
      await git(repoRoot, ['config', '--unset', `branch.${branch}.base`]).catch(() => undefined);
      return;
    }
    const holder = (await listCheckouts(repoRoot).catch(() => [] as { path: string; branch: string }[])).find((c) => c.branch === branch);
    if (holder) {
      throw new Error(L(`分支正挂在检出 ${holder.path} 上，请先删除该检出`, `Branch is checked out at ${holder.path} — remove that checkout first`));
    }
    const base = (await git(repoRoot, ['config', `branch.${branch}.base`]).catch(() => '')) || null;
    let ahead = 0;
    let merged = false;
    if (base) {
      ahead = await countAheadOfBase(repoRoot, branch, base).catch(() => 0);
      merged = await branchMergedInto(repoRoot, branch, base); // 口径见 probeManageCheckout
    }
    if (!force && (base === null || (ahead > 0 && !merged))) {
      throw new WorktreeError(
        'CONFIRM_REQUIRED',
        base === null
          ? L('无法确认该分支是否有未合入提交（基线记录缺失），确认后才能删除', 'Cannot tell whether the branch has unmerged commits (base record missing) — confirmation required')
          : L(`分支有 ${ahead} 个未合入提交，删除后将难以找回`, `Branch has ${ahead} unmerged commit(s) that will be hard to recover`),
      );
    }
    await git(repoRoot, ['branch', '-D', branch]);
    await git(repoRoot, ['config', '--unset', `branch.${branch}.base`]).catch(() => undefined);
    log.info('worktree', 'manage branch deleted', { repoRoot, branch, base, ahead, merged, forced: !!force });
  }));
}
