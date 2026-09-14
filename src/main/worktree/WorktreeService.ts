/**
 * WorktreeService —— 会话级 git worktree 隔离的创建 / 恢复 / 清理 / 迁移修复 / 合流。
 *
 * 语义边界（v2）：
 *   - 创建：从源检出当前 HEAD 建任务分支 + 独立检出，落在
 *     userData/worktrees/<repoHash>/<branch>/（源码仓库之外）；按源检出
 *     （checkoutTop）去重，同检出多目录共享一个 worktree（relCwd 映射）；
 *   - 混合工作区部分隔离：git 目录建隔离检出，非 git 目录直通源路径
 *     （mapRootToWorktree 对未命中条目恒等返回），warnings 点名提示；
 *   - 合流方向（主仓工作树永远零接触）：在任务自己的 worktree 里
 *     merge 基分支（冲突留在隔离区，AI 在自己写过代码的上下文里解）→ 基分支
 *     对任务分支纯 fast-forward → 源侧原子 ff（基分支有检出 = ff-only merge，
 *     无检出 = update-ref CAS）；冲突检测 = merge-tree --write-tree 零副作用
 *     预演（git ≥2.38，无能力降级为不预演）+ MERGE_HEAD/unmerged 探针
 *     （git 原生状态是唯一状态机，重启自愈）；
 *   - managed=false（历史附着会话遗留，附着入口已移除）：检出在托管路径下
 *     删除时随会话清理，分支永不删（防御性兜底，内容处置权在用户）；
 *   - fork = 开新方向：forkFrom 从父任务分支实时 tip 建独立检出（含未提交
 *     改动携带，复制语义父不动）；换引擎/sidechat 才共享原检出（同任务接力）；
 *   - 中途迁移（WT-43）：普通会话转隔离 —— 建检出后携带源检出未提交改动
 *     （tracked diff --binary 补丁 + untracked 文件复制，有界），失败全回滚；
 *   - 恢复（ensureAlive）：路径丢失按分支同路径重建，分支也没了抛类型化
 *     错误 —— 绝不静默回主仓库写盘；源仓库失踪单独报错（G8）；
 *   - 清理（cleanup）：脏工作区由 SessionManager.delete 的预检闸口阻断
 *     （渲染层弹窗确认后 force 重试）；分支有新增提交时保留分支只删检出；
 *   - 只读 git 一律 GIT_OPTIONAL_LOCKS=0（与 AI 自己的 commit 并发
 *     不抢 .git/index.lock）；日志只记摘要（路径/分支/计数/耗时），不记正文。
 */

import { app } from 'electron';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

import type {
  WorktreeDeletePrecheck,
  WorktreeDeletePrecheckEntry,
  WorktreeInspectResult,
  WorktreeMergeApplyEntry,
  WorktreeMergeApplyResult,
  WorktreeMergePrecheck,
  WorktreeMergePrecheckEntry,
  WorktreeQuickCommitEntry,
} from '@shared/ipc';
import type { EngineId, SessionWorktree, WorktreeEntry } from '@shared/types';

import { L } from '../i18n';
import { findNestedRepos } from '../fs/fsService';
import { log } from '../log/logger';
import { trustService } from '../trust/trustService';
import { canonicalWorkspaceRoot, isSameWorkspacePath } from '../workspace/workspacePaths';
import { linkSharedDeps, sourceTopOf } from './sharedDeps';

const execFileAsync = promisify(execFile);

/** 删除预检脏文件清单截断（ porcelain 可能上千行，确认框只需样本）。 */
const DIRTY_LIST_CAP = 50;

/** 类型化错误：IPC 序列化只留 message，渲染层/日志靠前缀识别类别。 */
export class WorktreeError extends Error {
  constructor(
    readonly code: 'NOT_GIT' | 'CREATE_FAILED' | 'SOURCE_MISSING' | 'BRANCH_MISSING' | 'CONFIRM_REQUIRED' | 'MERGE_NOT_READY' | 'MERGE_FAILED' | 'MIGRATE_FAILED',
    msg: string,
  ) {
    super(`WORKTREE_${code}: ${msg}`);
    this.name = 'WorktreeError';
  }
}

async function git(cwd: string, args: string[], timeoutMs = 15000): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { timeout: timeoutMs, windowsHide: true });
  return stdout.trim();
}

/** git 原样输出：diff patch 不能用 trim，末尾空上下文行是 hunk 的一部分。 */
async function gitExact(cwd: string, args: string[], timeoutMs = 15000): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

/** 只读 git：GIT_OPTIONAL_LOCKS=0 —— 不与 AI 自己并发的 commit 抢
 *  .git/index.lock（status/diff 默认会刷新 index 可选锁）。 */
async function gitRead(cwd: string, args: string[], timeoutMs = 15000): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: timeoutMs,
    windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  return stdout.trim();
}

/** 非零退码也返回（merge --write-tree 预演 / merge 冲突 = 正常分支而非异常）。 */
async function gitRaw(cwd: string, args: string[], timeoutMs = 15000): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['-C', cwd, ...args], { timeout: timeoutMs, windowsHide: true });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? (err instanceof Error ? err.message : String(err)) };
  }
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

/** porcelain v1 行解析：剥掉 XY 状态码 + 空格前缀（整段 trim 会让首行丢前导空格，
 *  用 1~2 状态字符 + 空格的容错正则），再去引号、rename 取目标侧。 */
function porcelainFiles(out: string): string[] {
  return out
    .split('\n')
    .map((l) => l.replace(/^[A-Z?! ]{1,2} /, '').trim())
    .filter(Boolean)
    .map((p) => p.replace(/^"|"$/g, '').split(' -> ').pop() ?? p);
}

/** 会话任务分支名：cs/MMDD-xxxx（4 位随机小写字母数字，撞名再后缀 -2/-3）。 */
export function baseBranchName(now = new Date(), rand = randomBytes(4)): string {
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const suffix = rand.toString('base64url').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 4).padEnd(4, '0');
  return `cs/${mm}${dd}-${suffix}`;
}

/** worktree 检出落盘目录：userData/worktrees/<repoHash8>/<branch 目录化>/。 */
export function worktreeDirFor(repoRoot: string, branch: string): string {
  const hash = createHash('sha1').update(repoRoot).digest('hex').slice(0, 8);
  return join(app.getPath('userData'), 'worktrees', hash, branch.replace(/\//g, '-'));
}

/** 仓库信息：repoRoot = 主工作区根（分组键）；checkoutTop = 本检出根
 *（源目录本身在 linked worktree 里时与 repoRoot 不同，relCwd 按本检出口径，
 *  HEAD/基分支名也按本检出解析 —— 用户在自己检出里看到什么就从什么建）。 */
interface RepoInfo {
  repoRoot: string;
  checkoutTop: string;
}

async function repoInfo(folder: string): Promise<RepoInfo | undefined> {
  try {
    const top = await git(folder, ['rev-parse', '--show-toplevel']);
    if (!top) return undefined;
    const list = await git(folder, ['worktree', 'list', '--porcelain']);
    const first = list.split('\n').find((l) => l.startsWith('worktree '));
    return { repoRoot: first ? first.slice('worktree '.length).trim() : top, checkoutTop: top };
  } catch {
    return undefined; // 非 git 目录 / git 未安装
  }
}

/** 创建计划：按源检出（checkoutTop）去重 —— 同检出多目录共享一个 worktree；
 *  主仓与 linked worktree 里的目录分属不同 checkoutTop（HEAD 可能不同），各建各的。 */
interface PlanRepo {
  repoRoot: string;
  checkoutTop: string;
  folders: { sourceRepo: string; relCwd?: string }[];
}

/** 把源目录映射到 worktree 内生效路径（子目录项目 = worktree 内同相对位置；
 *  未命中条目（混合模式直通的非 git 目录）恒等返回原路径）。 */
export function mapRootToWorktree(wt: SessionWorktree, root: string): string {
  const e = wt.entries.find((en) => isSameWorkspacePath(en.sourceRepo, root));
  if (!e) return root;
  return e.relCwd ? join(e.path, ...e.relCwd.split('/')) : e.path;
}

/** 反映射（合流回源）：worktree 内生效路径 → 用户侧源目录；未命中恒等返回。 */
export function mapWorktreeToRoot(wt: SessionWorktree, root: string): string {
  const e = wt.entries.find((en) => isSameWorkspacePath(en.relCwd ? join(en.path, ...en.relCwd.split('/')) : en.path, root));
  return e ? e.sourceRepo : root;
}

/** 同一路径判重（sidechat/换引擎分支与原会话共享同一 worktree；fork 已独立）。 */
export function sharesWorktree(a: SessionWorktree | undefined, b: SessionWorktree | undefined): boolean {
  if (!a || !b) return false;
  return a.entries.some((ea) => b.entries.some((eb) => isSameWorkspacePath(ea.path, eb.path)));
}

/** worktree list --porcelain 解析：检出路径 → 分支名（detached 为 ''）。 */
async function listCheckouts(cwd: string): Promise<{ path: string; branch: string }[]> {
  const out = await gitRead(cwd, ['worktree', 'list', '--porcelain']);
  const out2: { path: string; branch: string }[] = [];
  let cur: { path: string; branch: string } | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice('worktree '.length).trim(), branch: '' };
      out2.push(cur);
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    }
  }
  return out2;
}

class WorktreeService {
  /** 同仓库创建/合流互斥锁（G5）：git worktree add / update-ref 并发会抢锁。 */
  private repoLocks = new Map<string, Promise<unknown>>();
  /** merge-tree --write-tree 能力（git ≥ 2.38）一次性探测缓存（机器级）。 */
  private mergeTreeCapable: boolean | null = null;

  private repoMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.repoLocks.set(
      key,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  /** worktree 开关可用性预查：逐目录 git 判定（v2 混合模式 = 至少一个 git 目录即可用，
   *  非 git 目录直通源路径、由渲染层文案点名）。 */
  async inspect(folders: string[]): Promise<WorktreeInspectResult> {
    const nonGit: string[] = [];
    for (const f of folders) {
      if (!(await repoInfo(f))) nonGit.push(f);
    }
    return { available: folders.length > nonGit.length && folders.length > 0, nonGitFolders: nonGit };
  }

  /** 创建计划（混合模式分区）：git 目录按源检出去重；非 git 目录直通（不进计划）。
   *  全部非 git 才抛 NOT_GIT（单目录非 git 项目禁用开关的兜底防御）。 */
  private async plan(folders: string[]): Promise<{ repos: PlanRepo[]; passedThrough: string[] }> {
    const byCheckout = new Map<string, PlanRepo>();
    const passedThrough: string[] = [];
    for (const raw of folders) {
      const folder = canonicalWorkspaceRoot(raw);
      const info = await repoInfo(folder);
      if (!info) {
        passedThrough.push(folder);
        continue;
      }
      const rel = relative(info.checkoutTop, folder);
      const relCwd = rel && !rel.startsWith('..') ? rel.split(sep).join('/') : undefined;
      const key = process.platform === 'win32' ? info.checkoutTop.toLowerCase() : info.checkoutTop;
      const slot = byCheckout.get(key) ?? { repoRoot: info.repoRoot, checkoutTop: info.checkoutTop, folders: [] };
      slot.folders.push({ sourceRepo: folder, relCwd });
      byCheckout.set(key, slot);
    }
    if (byCheckout.size === 0) {
      throw new WorktreeError('NOT_GIT', passedThrough.join(', '));
    }
    return { repos: [...byCheckout.values()], passedThrough };
  }

  /**
   * 创建会话 worktree：全仓库成功才返回；任一失败回滚已建检出与分支，
   * 不留空目录。返回 SessionWorktree + 提示（子模块/嵌套仓库/直通目录）。
   * wantedBranch：隔离会话中途新增目录时传会话既有分支名（保持同分支语义）。
   */
  async create(folders: string[], engine: EngineId, wantedBranch?: string): Promise<{ worktree: SessionWorktree; warnings: string[] }> {
    const started = Date.now();
    const { repos, passedThrough } = await this.plan(folders);
    const wanted = wantedBranch ?? baseBranchName();
    const entries: WorktreeEntry[] = [];
    // 回滚账本：已建（path, branch, repoRoot）三元组。
    const built: { path: string; branch: string; repoRoot: string }[] = [];
    // 依赖清单漂移的 package 根（未共享 node_modules，创建警告透出）。
    const drifted: string[] = [];
    try {
      for (const repo of repos) {
        await this.repoMutex(repo.repoRoot, async () => {
          const one = await this.addOne(repo.checkoutTop, repo.repoRoot, wanted);
          built.push({ path: one.path, branch: one.branch, repoRoot: repo.repoRoot });
          for (const rel of (await linkSharedDeps(one.path, repo.checkoutTop)).drifted) {
            drifted.push(rel ? `${repo.checkoutTop}/${rel}` : repo.checkoutTop);
          }
          for (const f of repo.folders) {
            entries.push({
              sourceRepo: f.sourceRepo,
              repoRoot: repo.repoRoot,
              branch: one.branch,
              path: one.path,
              managed: true,
              baseCommit: one.baseCommit,
              baseBranch: one.baseBranch || undefined,
              relCwd: f.relCwd,
            });
          }
        });
      }
    } catch (err) {
      for (const b of built.reverse()) {
        await this.removeCheckout(b.repoRoot, b.path).catch(() => undefined);
        await git(b.repoRoot, ['branch', '-D', b.branch]).catch(() => undefined);
      }
      log.warn('worktree', 'worktree create failed, rolled back', { engine, repos: repos.length, rolledBack: built.length });
      throw err instanceof WorktreeError ? err : new WorktreeError('CREATE_FAILED', err instanceof Error ? err.message : String(err));
    }
    const worktree: SessionWorktree = { branch: entries[0]?.branch ?? wanted, entries };
    // 信任继承（G1）：源目录已过 create 的 trust 门；worktree 新路径对本程序
    // 存储与各引擎原生配置都是陌生路径，不继承则 codex 只读沙盒卡死写盘。
    const targets = [...new Set(entries.map((e) => mapRootToWorktree(worktree, e.sourceRepo)))];
    await trustService.inheritTrusted(engine, targets);
    const warnings = await this.collectWarnings(entries);
    if (drifted.length > 0) {
      warnings.push(L(`以下目录依赖清单与源仓不一致，未共享 node_modules（需在隔离检出内跑验证时请先 npm install）：\n${drifted.join('\n')}`, `Dependency manifests differ from the source; node_modules was not shared for (run npm install inside the checkout to verify):\n${drifted.join('\n')}`));
    }
    if (passedThrough.length > 0) {
      warnings.push(L(`以下目录不在 git 仓库内，未做隔离（改动将直写源目录）：\n${passedThrough.join('\n')}`, `Not in git repositories, changes go straight to the source folders:\n${passedThrough.join('\n')}`));
    }
    log.info('worktree', 'worktree created', { engine, branch: worktree.branch, repos: built.length, folders: entries.length, passedThrough: passedThrough.length, warnings: warnings.length, ms: Date.now() - started });
    return { worktree, warnings };
  }

  /** 单仓建 worktree（HEAD/基分支名按源检出口径解析）：撞名自动 -2/-3；
   *  空仓库（unborn HEAD）走 --orphan；基分支名双写仓内 config 防台账丢失（orca）。 */
  private async addOne(checkoutTop: string, repoRoot: string, wanted: string): Promise<{ path: string; branch: string; baseCommit: string; baseBranch: string }> {
    let branch = wanted;
    for (let i = 2; await gitOk(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]); i++) {
      branch = `${wanted}-${i}`;
    }
    const path = worktreeDirFor(repoRoot, branch);
    await mkdir(dirname(path), { recursive: true });
    const head = await git(checkoutTop, ['rev-parse', '--verify', 'HEAD']).catch(() => '');
    const baseBranch = await git(checkoutTop, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '');
    if (head) {
      await git(repoRoot, ['worktree', 'add', path, '-b', branch, head], 60000);
    } else {
      // 空仓库：--orphan 需要 git ≥ 2.42，失败按结构化报错透出。
      await git(repoRoot, ['worktree', 'add', '--orphan', branch, path], 60000);
    }
    if (baseBranch) {
      await git(repoRoot, ['config', `branch.${branch}.base`, baseBranch]).catch(() => undefined);
    }
    return { path, branch, baseCommit: head, baseBranch };
  }

  /** G9 提示：子模块（.gitmodules）与嵌套仓库内容不随隔离检出包含。 */
  private async collectWarnings(entries: WorktreeEntry[]): Promise<string[]> {
    const warnings: string[] = [];
    const seen = new Set<string>();
    for (const e of entries) {
      if (seen.has(e.path)) continue;
      seen.add(e.path);
      if (existsSync(join(e.path, '.gitmodules'))) {
        warnings.push(L('子模块内容未包含在隔离检出中（需在隔离区自行初始化）', 'Submodule contents are not included in the isolated checkout'));
      }
      try {
        const nested = await findNestedRepos(e.sourceRepo);
        if (nested.length > 0) {
          warnings.push(L('嵌套 git 仓库内容未包含在隔离检出中', 'Nested git repositories are not included in the isolated checkout'));
        }
      } catch {
        /* 探测失败不阻断创建 */
      }
    }
    return [...new Set(warnings)];
  }

  /**
   * 恢复保障（重启/懒唤醒 spawn 前）：路径在 → 直接过；路径丢失但分支在 →
   * 同路径重建检出（引擎 resume 的 cwd 不变）；分支也没了 / 源仓库失踪 →
   * 类型化错误，绝不静默回主仓库写盘。
   */
  async ensureAlive(wt: SessionWorktree): Promise<void> {
    for (const e of uniqueByPath(wt.entries)) {
      if (existsSync(e.path)) continue;
      if (!existsSync(e.repoRoot) || !(await gitOk(e.repoRoot, ['rev-parse', '--git-dir']))) {
        throw new WorktreeError('SOURCE_MISSING', `${e.repoRoot} (${e.branch})`);
      }
      if (!(await gitOk(e.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${e.branch}`]))) {
        throw new WorktreeError('BRANCH_MISSING', `${e.branch} (${e.repoRoot})`);
      }
      await mkdir(dirname(e.path), { recursive: true });
      await this.repoMutex(e.repoRoot, async () => {
        await git(e.repoRoot, ['worktree', 'add', e.path, e.branch], 60000);
      });
      await linkSharedDeps(e.path, sourceTopOf(e));
      log.info('worktree', 'worktree restored from branch', { branch: e.branch, path: e.path });
    }
  }

  /**
   * 删除预检（G2）：逐检出读脏文件（porcelain，截断 DIRTY_LIST_CAP）与分支
   * 新增提交数；分支内容已全并入基线时标 merged（删除对话框据此外显
   * 「已合并，分支将一并删除」而非笼统「保留分支」）。检出路径已丢失 →
   * 该条目按干净计（无可丢内容）。git 失败同样按干净计 —— 删除主流程
   * 不应被只读探测卡死。
   */
  async precheckDelete(wt: SessionWorktree): Promise<WorktreeDeletePrecheck> {
    const entries: WorktreeDeletePrecheckEntry[] = [];
    for (const e of uniqueByPath(wt.entries)) {
      let dirtyFiles: string[] = [];
      let commitsAhead = 0;
      let merged = false;
      if (existsSync(e.path)) {
        try {
          const out = await gitRead(e.path, ['status', '--porcelain'], 30000);
          dirtyFiles = porcelainFiles(out).slice(0, DIRTY_LIST_CAP);
          commitsAhead = await this.countCommitsAhead(e);
          merged = commitsAhead > 0 && (await this.isMergedIntoBase(e));
        } catch (err) {
          log.warn('worktree', 'delete precheck failed, treated as clean', { path: e.path, branch: e.branch }, err instanceof Error ? err : undefined);
        }
      }
      entries.push({ sourceRepo: e.sourceRepo, branch: e.branch, path: e.path, dirtyFiles, commitsAhead, merged });
    }
    return {
      entries,
      dirty: entries.some((e) => e.dirtyFiles.length > 0),
      hasCommits: entries.some((e) => e.commitsAhead > 0 && !e.merged),
    };
  }

  /** 分支内容是否已全并入基线（合流后再删会话的场景：已合并的分支不保留）。 */
  private async isMergedIntoBase(e: WorktreeEntry): Promise<boolean> {
    const { baseBranch } = await this.resolveBaseBranch(e);
    if (!baseBranch) return false;
    if (!(await gitOk(e.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${baseBranch}`]))) return false;
    return gitOk(e.repoRoot, ['merge-base', '--is-ancestor', e.branch, baseBranch]);
  }

  private async countCommitsAhead(e: WorktreeEntry): Promise<number> {
    const range = e.baseCommit ? `${e.baseCommit}..HEAD` : 'HEAD';
    const out = await git(e.path, ['rev-list', '--count', range]);
    const n = Number(out);
    return Number.isFinite(n) ? n : 0;
  }

  /** 从源仓库侧按分支名数新增提交（不依赖检出存在 —— 清理时检出可能已删）。 */
  private async countBranchCommits(repoRoot: string, e: WorktreeEntry): Promise<number> {
    const range = e.baseCommit ? `${e.baseCommit}..${e.branch}` : e.branch;
    const out = await git(repoRoot, ['rev-list', '--count', range]);
    const n = Number(out);
    return Number.isFinite(n) ? n : 0;
  }

  /**
   * 末引用清理（SessionManager.delete 闸口通过后调用）：移除检出（脏由
   * 调用方确认过，直接 --force）；分支无新增提交才一并删除，有提交保留。
   * managed=false（附着已有分支）：分支永不删；检出仅当在托管路径
   * （userData/worktrees）下才移除 —— 用户自己的检出碰都不碰。
   * 源仓库已失踪时退化为直接删目录（分支无账可对）。
   */
  async cleanup(wt: SessionWorktree): Promise<void> {
    const managedRoot = join(app.getPath('userData'), 'worktrees');
    for (const e of uniqueByPath(wt.entries)) {
      const repoAlive = existsSync(e.repoRoot) && (await gitOk(e.repoRoot, ['rev-parse', '--git-dir']));
      const checkoutOurs = isSameWorkspacePath(dirname(e.path), join(managedRoot, createHash('sha1').update(e.repoRoot).digest('hex').slice(0, 8)));
      if (repoAlive) {
        // 分支处置先于检出删除（git 账本在源仓库侧，顺序无关，但先算清账再
        // 动手更直观）：无新增提交 = 分支上无任何内容，随检出一起清；有提交保留；
        // 已全并入基线（合流过）按无产出处理 —— 保留只会留下僵尸分支。
        let ahead = 1;
        if (e.managed) {
          try {
            ahead = await this.countBranchCommits(e.repoRoot, e);
            if (ahead > 0 && (await this.isMergedIntoBase(e))) ahead = 0;
          } catch {
            ahead = 1; // 读不出来按有提交保守保留
          }
        }
        if (e.managed || checkoutOurs) await this.removeCheckout(e.repoRoot, e.path);
        if (e.managed && ahead === 0 && (await gitOk(e.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${e.branch}`]))) {
          await git(e.repoRoot, ['branch', '-D', e.branch]).catch(() => undefined);
        }
        log.info('worktree', 'worktree cleaned', { branch: e.branch, path: e.path, branchKept: !e.managed || ahead > 0, checkoutRemoved: e.managed || checkoutOurs });
      } else if (e.managed || checkoutOurs) {
        await rm(e.path, { recursive: true, force: true }).catch(() => undefined);
        log.info('worktree', 'worktree dir removed (source repo gone)', { branch: e.branch, path: e.path });
      }
    }
  }

  private async removeCheckout(repoRoot: string, path: string): Promise<void> {
    if (!existsSync(path)) return;
    // 先摘链再删：`git worktree remove --force` 在 Windows 会穿透 junction 删
    // 目标内容（本机实测）——会话在检出里建过 node_modules junction 指主仓时，
    // 合流/删除清理会顺手清空主仓依赖（2026-09 连环 node_modules 被清的根因）。
    // Node fs.rm 已实测不穿透，兜底路径天然安全。
    await this.stripLinks(path);
    try {
      await git(repoRoot, ['worktree', 'remove', '--force', path], 60000);
    } catch {
      // git 拒绝（检出损坏/指针断裂）→ 直接删目录兜底，再让 git 自愈账本。
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
      await git(repoRoot, ['worktree', 'prune']).catch(() => undefined);
    }
  }

  /** 摘除目录树内的 symlink/junction（只解链、绝不触碰链接目标）：
   *  用 lstat 判定（junction 在 Dirent 层报成 directory，lstat.isSymbolicLink 才可靠）。
   *  真实 node_modules 目录不进入——巨型依赖树无检索价值，外链也不会藏在里面。 */
  private async stripLinks(root: string): Promise<void> {
    const walk = async (dir: string): Promise<void> => {
      const names = await readdir(dir).catch(() => [] as string[]);
      for (const name of names) {
        const p = join(dir, name);
        const st = await lstat(p).catch(() => undefined);
        if (!st) continue;
        if (st.isSymbolicLink()) {
          await unlink(p).catch(() => undefined);
          continue;
        }
        if (st.isDirectory() && name !== 'node_modules') await walk(p);
      }
    };
    await walk(root);
  }

  /** 会话实时分支（头部 chip）：读失败 = null（调用方回落 meta 记录值）。 */
  async currentBranch(wt: SessionWorktree): Promise<string | null> {
    const first = wt.entries[0];
    if (!first || !existsSync(first.path)) return null;
    try {
      const out = await git(first.path, ['branch', '--show-current']);
      return out || null;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------ 合流（merge-back）
  // 方向：基分支 merge 进任务分支（在隔离检出内，源仓工作树零接触）
  // → 基分支对任务分支纯 fast-forward → 源侧原子 ff。冲突留在隔离区解决，
  // 主仓永远干净；git 原生 MERGE_HEAD 是唯一状态机（重启自愈，不落自己的台账）。

  /** merge-tree --write-tree 能力一次性探测（git ≥ 2.38，机器级缓存）。 */
  private async canMergeTree(cwd: string): Promise<boolean> {
    if (this.mergeTreeCapable !== null) return this.mergeTreeCapable;
    try {
      const v = await gitRead(cwd, ['version']);
      const m = v.match(/(\d+)\.(\d+)/);
      this.mergeTreeCapable = !!m && (Number(m![1]) > 2 || (Number(m![1]) === 2 && Number(m![2]) >= 38));
    } catch {
      this.mergeTreeCapable = false;
    }
    return this.mergeTreeCapable;
  }

  /** 合流目标分支解析：记录值 → 仓内 config 双写（orca 式防台账丢失）→
   *  主仓当前检出分支（回落，UI 明示需用户确认）。 */
  private async resolveBaseBranch(e: WorktreeEntry): Promise<{ baseBranch: string; fallback: boolean }> {
    if (e.baseBranch) return { baseBranch: e.baseBranch, fallback: false };
    const cfg = await git(e.repoRoot, ['config', `branch.${e.branch}.base`]).catch(() => '');
    if (cfg) return { baseBranch: cfg, fallback: false };
    const cur = await git(e.repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '');
    return { baseBranch: cur, fallback: true };
  }

  /** 基分支当前检出位置（null = 未检出 → finalize 走 update-ref CAS）。 */
  private async baseCheckoutPath(repoRoot: string, baseBranch: string): Promise<string | null> {
    try {
      const list = await listCheckouts(repoRoot);
      return list.find((c) => c.branch === baseBranch)?.path ?? null;
    } catch {
      return null;
    }
  }

  /** 合流预检（纯只读）：脏/提交计数/基分支状态/冲突预演/进行中合并恢复态。 */
  async mergePrecheck(wt: SessionWorktree): Promise<WorktreeMergePrecheck> {
    const entries: WorktreeMergePrecheckEntry[] = [];
    for (const e of uniqueByPath(wt.entries)) {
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
        const { baseBranch, fallback } = await this.resolveBaseBranch(e);
        row.baseBranch = baseBranch;
        row.baseBranchFallback = fallback;
        row.baseMissing = !baseBranch || !(await gitOk(e.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${baseBranch}`]));
      } else {
        row.baseMissing = true; // 源仓失踪：合流不可能，只剩清理路径
      }
      row.checkoutMissing = !existsSync(e.path);
      if (!row.checkoutMissing) {
        try {
          const cur = await gitRead(e.path, ['branch', '--show-current']);
          row.branchSwitched = cur !== e.branch; // '' = detached，同样算被切走
          const out = await gitRead(e.path, ['status', '--porcelain'], 30000);
          row.dirtyFiles = porcelainFiles(out).slice(0, DIRTY_LIST_CAP);
          row.commitsAhead = await this.countCommitsAhead(e);
          row.mergeInProgress = await gitOk(e.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
          if (row.mergeInProgress) {
            const un = await gitRead(e.path, ['diff', '--name-only', '--diff-filter=U', '-z']).catch(() => '');
            row.unresolvedFiles = un.split('\0').filter(Boolean);
          }
        } catch {
          /* 只读探测失败按干净/零计（同删除预检口径），不卡死主流程 */
        }
      } else if (repoAlive) {
        row.commitsAhead = await this.countBranchCommits(e.repoRoot, e).catch(() => 0);
      }
      if (repoAlive && !row.baseMissing && row.commitsAhead > 0) {
        // 外部合并检测（用户在自己的 git 工具里合过了）：分支已全并入基线 →
        // 无需任何合并动作，只剩清理路径。
        row.alreadyMerged = await this.isMergedIntoBase(e);
        const baseTip = await git(e.repoRoot, ['rev-parse', `refs/heads/${row.baseBranch}`]).catch(() => '');
        const mergeBase = baseTip ? await git(e.repoRoot, ['merge-base', row.baseBranch, e.branch]).catch(() => '') : '';
        row.baseMoved = !!mergeBase && mergeBase !== baseTip && !row.alreadyMerged;
        if (row.baseMoved) {
          row.behind = Number(await gitRead(e.repoRoot, ['rev-list', '--count', `${e.branch}..${row.baseBranch}`]).catch(() => '0')) || 0;
          // 冲突预演（零副作用虚拟合并）；mergeBase 为空 = 历史不相关，
          // 不预演（真实合并时 git 自会拒绝并透出）。
          if (!row.checkoutMissing && (await this.canMergeTree(e.repoRoot))) {
            const r = await gitRaw(e.repoRoot, ['merge-tree', '--write-tree', '--name-only', '-z', row.baseBranch, e.branch], 60000);
            // 输出格式（git ≥2.38）：OID\0 <冲突文件名>\0… \0 <逐冲突详情记录>…
            // —— 取 OID 之后、空 token 之前的段落；无冲突时只有 OID。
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
          row.conflictFiles = []; // 基线未动 = 纯 ff，无冲突可能
        }
        row.baseCheckedOutAt = await this.baseCheckoutPath(e.repoRoot, row.baseBranch);
        // 源目录脏重叠预检：合流触及文件（基线→任务分支的 delta）∩ 基分支检出处的
        // 未提交改动 —— 交集非空则 ff 必被 git 拒绝，提前点名而不是点完才报错。
        if (row.baseCheckedOutAt && !row.alreadyMerged) {
          try {
            const touched = (await gitRead(e.repoRoot, ['diff', '--name-only', `${row.baseBranch}..${e.branch}`], 30000)).split('\n').filter(Boolean);
            if (touched.length > 0) {
              const dirtyOut = await gitRead(row.baseCheckedOutAt, ['status', '--porcelain'], 30000);
              const dirtySet = new Set(porcelainFiles(dirtyOut));
              const overlap = touched.filter((f) => dirtySet.has(f)).slice(0, DIRTY_LIST_CAP);
              if (overlap.length > 0) row.baseDirtyFiles = overlap;
            }
          } catch {
            /* 只读探测失败不阻断（finalize 的 git 原生拒绝 + 友好文案兜底） */
          }
        }
      }
      entries.push(row);
    }
    return {
      entries,
      dirty: entries.some((r) => r.dirtyFiles.length > 0),
      mergeable: entries.some((r) => r.commitsAhead > 0 && !r.alreadyMerged && !r.baseMissing && !r.branchSwitched && !r.checkoutMissing && !(r.baseDirtyFiles && r.baseDirtyFiles.length > 0)),
      nothingToMerge: entries.every((r) => r.commitsAhead === 0 || !!r.alreadyMerged),
    };
  }

  /** 合流第一步：worktree 内 merge 基分支（冲突态在此产生；源仓工作树零接触）。 */
  async mergeApply(wt: SessionWorktree): Promise<WorktreeMergeApplyResult> {
    const out: WorktreeMergeApplyEntry[] = [];
    for (const e of uniqueByPath(wt.entries)) {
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
        const dirty = await gitRead(e.path, ['status', '--porcelain'], 30000);
        if (dirty) {
          row.status = 'error';
          row.error = L('隔离区有未提交改动（请先提交）', 'Uncommitted changes in the isolated checkout');
          out.push(row);
          continue;
        }
        if ((await this.countCommitsAhead(e)) === 0 || (await this.isMergedIntoBase(e))) {
          row.status = 'noop'; // 无产出 / 已被外部合入基线
          out.push(row);
          continue;
        }
        const { baseBranch } = await this.resolveBaseBranch(e);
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
          row.status = 'ready'; // 基线未动 → 纯 ff，无需 worktree 内合并
          out.push(row);
          continue;
        }
        await this.repoMutex(e.repoRoot, async () => {
          const r = await gitRaw(e.path, ['merge', '--no-edit', baseBranch], 120000);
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
            // 无冲突文件但失败（如 merge 自身报错）→ 中止残留的 MERGE_HEAD 不留半态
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
  }

  /** 冲突态中止：逐检出 merge --abort（无 MERGE_HEAD 的跳过）。 */
  async mergeAbort(wt: SessionWorktree): Promise<void> {
    for (const e of uniqueByPath(wt.entries)) {
      if (!existsSync(e.path)) continue;
      if (await gitOk(e.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) {
        await git(e.path, ['merge', '--abort'], 30000).catch((err) => {
          log.warn('worktree', 'merge abort failed', { branch: e.branch, path: e.path }, err instanceof Error ? err : undefined);
        });
        log.info('worktree', 'merge aborted', { branch: e.branch, path: e.path });
      }
    }
  }

  /** 轻量待合流探测（侧栏/手机端「仅看待合流」筛选 + 分支图标默认高亮数据源）：
   *  ahead = 分叉点起尚未被基线包含的提交合计（merge-base --is-ancestor 先判
   *  外部已并入，口径同 precheck 的 alreadyMerged）；merging = 任一条目
   *  MERGE_HEAD 在；dirty = 任一检出有未提交改动（porcelain 含 untracked——
   *  AI 新建未跟踪文件同样算产出）。只读快速通道——不做冲突预演，单条目
   *  失败按 0/非合并态/非脏计，不拖垮整表。 */
  async pendingSummary(wt: SessionWorktree): Promise<{ ahead: number; merging: boolean; dirty: boolean }> {
    let ahead = 0;
    let merging = false;
    let dirty = false;
    for (const e of uniqueWorktreeEntries(wt)) {
      try {
        const absorbed = e.baseBranch ? await gitOk(e.repoRoot, ['merge-base', '--is-ancestor', e.branch, e.baseBranch]) : false;
        if (!absorbed) ahead += await this.countBranchCommits(e.repoRoot, e);
      } catch { /* 分支/基线丢失按 0 计（同删除预检口径） */ }
      try {
        if (await gitOk(e.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) merging = true;
      } catch { /* 检出丢失按非合并态 */ }
      if (!dirty) {
        try {
          if (porcelainFiles(await gitRead(e.path, ['status', '--porcelain'], 30000)).length > 0) dirty = true;
        } catch { /* 检出丢失按非脏 */ }
      }
    }
    return { ahead, merging, dirty };
  }

  /** 程序化快速提交（面板/抽屉「立即提交」）：逐脏检出 git add -A → git commit -m。
   *  固定纯 git 路径 —— 不经引擎/AI，瞬时确定（「让 AI 提交」的模板提示词核心
   *  动作本来就是这个）。多仓共用同一标题（用户显式指定，语义明确）。
   *  闸口（会话归属/忙闸/空标题）在 SessionManager 层；这里只按当前脏状态执行，
   *  单条目失败记 error 不中断其余（同 finalize 口径）。 */
  async quickCommit(wt: SessionWorktree, title: string): Promise<WorktreeQuickCommitEntry[]> {
    const out: WorktreeQuickCommitEntry[] = [];
    for (const e of uniqueWorktreeEntries(wt)) {
      await this.repoMutex(e.repoRoot, async () => {
        const row: WorktreeQuickCommitEntry = { sourceRepo: e.sourceRepo, branch: e.branch, status: 'noop' };
        out.push(row);
        if (!existsSync(e.path)) {
          Object.assign(row, { status: 'error', error: 'checkout missing' });
          return;
        }
        try {
          const dirty = porcelainFiles(await gitRead(e.path, ['status', '--porcelain'], 30000));
          if (dirty.length === 0) return; // noop
          const add = await gitRaw(e.path, ['add', '-A'], 30000);
          if (add.code !== 0) {
            Object.assign(row, { status: 'error', error: (add.stderr || 'git add failed').slice(0, 300) });
            return;
          }
          // commit 可能触发 pre-commit 钩子（husky/lint-staged），超时给宽。
          const commit = await gitRaw(e.path, ['commit', '-m', title], 60000);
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
  }

  /**
   * 合流收尾单条目（原子 ff 基分支）：校验（无进行中合并/未解冲突/脏/分支被切）
   * → 基线 tip 已含入任务分支 → 基分支有检出走 ff-only merge（工作树同步，
   * 脏文件被 git 原生拒绝），无检出走 update-ref CAS（old=旧 tip 防竞态，
   * 不碰任何工作树）。返回 ff 后的基线新 tip（= 任务分支 tip）。
   */
  async mergeFinalizeEntry(e: WorktreeEntry): Promise<string> {
    return this.repoMutex(e.repoRoot, async () => {
      if (!existsSync(e.path)) throw new WorktreeError('MERGE_NOT_READY', 'checkout missing');
      const cur = await gitRead(e.path, ['branch', '--show-current']);
      if (cur !== e.branch) throw new WorktreeError('MERGE_NOT_READY', 'branch switched');
      if (await gitOk(e.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) {
        throw new WorktreeError('MERGE_NOT_READY', 'merge in progress (commit or abort first)');
      }
      const un = await gitRead(e.path, ['diff', '--name-only', '--diff-filter=U', '-z']).catch(() => '');
      if (un) throw new WorktreeError('MERGE_NOT_READY', 'unresolved conflicts');
      const dirty = await gitRead(e.path, ['status', '--porcelain'], 30000);
      if (dirty) throw new WorktreeError('MERGE_NOT_READY', 'uncommitted changes');
      const head = await git(e.repoRoot, ['rev-parse', `refs/heads/${e.branch}`]);
      // 无新增提交 = 无产出需要 ff（旧数据缺 baseBranch 记录也能走通清理路径）。
      if ((await this.countCommitsAhead(e)) === 0) return head;
      const { baseBranch } = await this.resolveBaseBranch(e);
      if (!baseBranch) throw new WorktreeError('BRANCH_MISSING', 'no base branch recorded');
      const baseTip = await git(e.repoRoot, ['rev-parse', '--verify', `refs/heads/${baseBranch}`]).catch(() => '');
      if (!baseTip) throw new WorktreeError('BRANCH_MISSING', baseBranch);
      // 已被外部合入基线（用户自己的 git 工具合的）：无需 ff，直接以基线 tip 收账。
      if (await gitOk(e.repoRoot, ['merge-base', '--is-ancestor', e.branch, baseBranch])) return baseTip;
      if (!(await gitOk(e.repoRoot, ['merge-base', '--is-ancestor', baseTip, e.branch]))) {
        throw new WorktreeError('MERGE_NOT_READY', 'base tip not contained in task branch');
      }
      if (head !== baseTip) {
        const at = await this.baseCheckoutPath(e.repoRoot, baseBranch);
        if (at) {
          const r = await gitRaw(at, ['merge', '--ff-only', head], 60000);
          if (r.code !== 0) {
            const tail = (r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 300);
            throw new WorktreeError(
              'MERGE_FAILED',
              L(
                `源目录（${at}）有未提交改动与本次合流重叠，请先在源目录提交或 stash 后重试。git: ${tail}`,
                `The source checkout (${at}) has uncommitted changes overlapping this merge — commit or stash them there first. git: ${tail}`,
              ),
            );
          }
        } else {
          const r = await gitRaw(e.repoRoot, ['update-ref', `refs/heads/${baseBranch}`, head, baseTip]);
          if (r.code !== 0) throw new WorktreeError('MERGE_FAILED', (r.stderr || 'update-ref failed').trim().slice(0, 300));
        }
      }
      log.info('worktree', 'base fast-forwarded', { branch: e.branch, base: baseBranch, tip: head.slice(0, 8) });
      return head;
    });
  }

  /** 合流后清理单条目（先删检出再删分支——分支挂在检出上时 git 拒删）：
   *  删除条件 = 基线 tip == 任务分支 tip（内容已完整含入基线）或分支本就
   *  无新增提交（无产出，ref 只是指向旧提交）；满足才删分支 + 清 config 双写。
   *  最后防线：finalize 与 cleanup 之间检出被塞了未提交改动（外部终端/另一
   *  实例——正常路径已被 SessionManager 占用闸封死）时绝不强删，整条目保留
   *  返回 'kept'，由编排方在公告里点名（分支也删不动：检出挂着 git 拒删）。 */
  async mergeCleanupEntry(e: WorktreeEntry, expectedTip: string): Promise<'removed' | 'kept'> {
    if (existsSync(e.path)) {
      const dirty = await gitRead(e.path, ['status', '--porcelain'], 30000).catch(() => '');
      if (dirty) {
        log.warn('worktree', 'merge cleanup kept dirty checkout', { branch: e.branch, path: e.path });
        return 'kept';
      }
    }
    await this.removeCheckout(e.repoRoot, e.path);
    if (!(await gitOk(e.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${e.branch}`]))) return 'removed';
    const { baseBranch } = await this.resolveBaseBranch(e);
    const tip = baseBranch ? await git(e.repoRoot, ['rev-parse', '--verify', `refs/heads/${baseBranch}`]).catch(() => '') : '';
    const contained = tip !== '' && tip === expectedTip;
    const noProduce = await this.countBranchCommits(e.repoRoot, e).then((n) => n === 0, () => false);
    if (contained || noProduce) {
      await git(e.repoRoot, ['branch', '-D', e.branch]).catch(() => undefined);
      await git(e.repoRoot, ['config', '--unset', `branch.${e.branch}.base`]).catch(() => undefined);
      log.info('worktree', 'task branch deleted after merge', { branch: e.branch, base: baseBranch, contained, noProduce });
    }
    return 'removed';
  }

  // ------------------------------------------------------------ 中途迁移（WT-43）

  /**
   * 携带源检出未提交改动进隔离检出（迁移链路第二步，建检出由 create 完成）：
   * tracked = `git diff --binary HEAD` 补丁 apply（unborn HEAD 回落 --cached）；
   * untracked = ls-files --others --exclude-standard 清单逐文件复制（有界：
   * ≤2000 个、单文件 ≤50MB、总量 ≤300MB，超额跳过并进 warnings）。
   * apply 失败抛 MIGRATE_FAILED —— 调用方负责回滚已建检出与分支。
   */
  async carryChanges(entries: WorktreeEntry[]): Promise<{ warnings: string[] }> {
    const warnings: string[] = [];
    for (const e of uniqueByPath(entries)) {
      const info = await repoInfo(e.sourceRepo);
      if (!info) continue; // 直通目录无携带语义
      await this.carryOne(info.checkoutTop, e.path, e.sourceRepo, warnings);
    }
    return { warnings };
  }

  /** 单检出携带：tracked diff 补丁 + untracked 复制（有界）。apply 失败抛 MIGRATE_FAILED。 */
  private async carryOne(co: string, destPath: string, label: string, warnings: string[]): Promise<void> {
    const hasHead = await gitOk(co, ['rev-parse', '--verify', 'HEAD']);
    // diff 必须保留原样末尾：空上下文行是一个空格，trim 会触发 git apply: corrupt patch。
    const diff = await gitExact(co, hasHead ? ['diff', '--binary', '--full-index', 'HEAD'] : ['diff', '--binary', '--full-index', '--cached'], 120000);
    if (diff) {
      const tmp = join(tmpdir(), `cs-migrate-${randomBytes(4).toString('hex')}.patch`);
      await writeFile(tmp, diff, 'utf8');
      try {
        await git(destPath, ['apply', '--whitespace=nowarn', tmp], 120000).catch((err) => {
          throw new WorktreeError('MIGRATE_FAILED', err instanceof Error ? err.message.slice(0, 300) : String(err));
        });
      } finally {
        await rm(tmp, { force: true }).catch(() => undefined);
      }
    }
    const others = await gitRead(co, ['ls-files', '--others', '--exclude-standard', '-z'], 60000);
    const files = others.split('\0').filter(Boolean);
    let copied = 0;
    let totalBytes = 0;
    let skipped = 0;
    for (const rel of files) {
      if (copied >= 2000 || totalBytes >= 300 * 1024 * 1024) {
        skipped += 1;
        continue;
      }
      try {
        const st = await stat(join(co, rel));
        if (!st.isFile() || st.size > 50 * 1024 * 1024) {
          skipped += 1;
          continue;
        }
        const dest = join(destPath, rel);
        await mkdir(dirname(dest), { recursive: true });
        await copyFile(join(co, rel), dest);
        copied += 1;
        totalBytes += st.size;
      } catch {
        skipped += 1;
      }
    }
    if (skipped > 0) {
      warnings.push(L(`${label}：${skipped} 个未跟踪文件未随迁移携带（超限或不可读）`, `${label}: ${skipped} untracked file(s) not carried (over limit or unreadable)`));
    }
    log.info('worktree', 'carried uncommitted changes', { dest: destPath, patchBytes: diff.length, untrackedCopied: copied, untrackedSkipped: skipped });
  }

  /**
   * fork 隔离会话 = 开新方向：从父会话任务分支的实时 tip 建新 worktree
   *（含全部已提交工作），父检出的未提交改动按复制语义携带（carryOne；
   * 父检出丢失时跳过携带、仅从分支重建——分支账本在仓内不受影响）。
   * fork 的 baseCommit = 父分支 tip（fork 自己的产出从分叉点起计）；
   * baseBranch 继承父的合流目标（两个方向最终都合回同一基线，冲突由
   * 合流预检如实呈现）。全仓库成功才返回；失败回滚已建检出与分支。
   * 返回 pathMap（父生效路径 → 新生效路径）供调用方翻译 cwd/workspaceRoots。
   */
  async forkFrom(parent: SessionWorktree, engine: EngineId): Promise<{ worktree: SessionWorktree; warnings: string[]; pathMap: { from: string; to: string }[] }> {
    const started = Date.now();
    const wanted = baseBranchName();
    const entries: WorktreeEntry[] = [];
    const built: { path: string; branch: string; repoRoot: string }[] = [];
    const warnings: string[] = [];
    const pathMap: { from: string; to: string }[] = [];
    // 依赖清单漂移的 package 根（未共享 node_modules，fork 警告透出）。
    const drifted: string[] = [];
    try {
      for (const pe of uniqueByPath(parent.entries)) {
        await this.repoMutex(pe.repoRoot, async () => {
          if (!(await gitOk(pe.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${pe.branch}`]))) {
            throw new WorktreeError('BRANCH_MISSING', `${pe.branch} (${pe.repoRoot})`);
          }
          const parentTip = await git(pe.repoRoot, ['rev-parse', `refs/heads/${pe.branch}`]);
          let branch = wanted;
          for (let i = 2; await gitOk(pe.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]); i++) {
            branch = `${wanted}-${i}`;
          }
          const path = worktreeDirFor(pe.repoRoot, branch);
          await mkdir(dirname(path), { recursive: true });
          await git(pe.repoRoot, ['worktree', 'add', path, '-b', branch, parentTip], 60000);
          if (pe.baseBranch) {
            await git(pe.repoRoot, ['config', `branch.${branch}.base`, pe.baseBranch]).catch(() => undefined);
          }
          built.push({ path, branch, repoRoot: pe.repoRoot });
          for (const rel of (await linkSharedDeps(path, sourceTopOf(pe))).drifted) {
            drifted.push(rel ? `${sourceTopOf(pe)}/${rel}` : sourceTopOf(pe));
          }
          // 同仓多目录共享同一检出：fork 条目与父条目一一对应（同 path/branch）
          for (const se of parent.entries.filter((x) => isSameWorkspacePath(x.path, pe.path))) {
            entries.push({
              sourceRepo: se.sourceRepo,
              repoRoot: pe.repoRoot,
              branch,
              path,
              managed: true,
              baseCommit: parentTip,
              baseBranch: se.baseBranch,
              relCwd: se.relCwd,
            });
            pathMap.push({
              from: se.relCwd ? join(se.path, ...se.relCwd.split('/')) : se.path,
              to: se.relCwd ? join(path, ...se.relCwd.split('/')) : path,
            });
          }
          // 未提交改动携带（复制语义，父检出原样保留）；父检出丢失 → 仅从分支
          // 重建；父检出正处于合并中（MERGE_HEAD）→ 不携带（diff 会带冲突标记）。
          if (existsSync(pe.path) && !(await gitOk(pe.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']))) {
            await this.carryOne(pe.path, path, pe.branch, warnings);
          }
        });
      }
    } catch (err) {
      for (const b of built.reverse()) {
        await this.removeCheckout(b.repoRoot, b.path).catch(() => undefined);
        await git(b.repoRoot, ['branch', '-D', b.branch]).catch(() => undefined);
      }
      log.warn('worktree', 'worktree fork failed, rolled back', { engine, rolledBack: built.length });
      throw err instanceof WorktreeError ? err : new WorktreeError('CREATE_FAILED', err instanceof Error ? err.message : String(err));
    }
    const worktree: SessionWorktree = { branch: entries[0]?.branch ?? wanted, entries };
    const targets = [...new Set(entries.map((e) => mapRootToWorktree(worktree, e.sourceRepo)))];
    await trustService.inheritTrusted(engine, targets);
    if (drifted.length > 0) {
      warnings.push(L(`以下目录依赖清单与源仓不一致，未共享 node_modules（需在隔离检出内跑验证时请先 npm install）：\n${drifted.join('\n')}`, `Dependency manifests differ from the source; node_modules was not shared for (run npm install inside the checkout to verify):\n${drifted.join('\n')}`));
    }
    log.info('worktree', 'worktree forked', { engine, from: parent.branch, branch: worktree.branch, repos: built.length, ms: Date.now() - started });
    return { worktree, warnings, pathMap };
  }
}

/** 按检出路径去重（同仓多目录共享同一 worktree，清理/预检/合流只跑一遍）。 */
function uniqueByPath(entries: WorktreeEntry[]): WorktreeEntry[] {
  const seen = new Set<string>();
  const out: WorktreeEntry[] = [];
  for (const e of entries) {
    const key = process.platform === 'win32' ? e.path.toLowerCase() : e.path;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

/** 按检出路径去重的条目视图（SessionManager 编排层逐仓操作用）。 */
export function uniqueWorktreeEntries(wt: SessionWorktree): WorktreeEntry[] {
  return uniqueByPath(wt.entries);
}

export const worktreeService = new WorktreeService();

/**
 * 数据目录迁移后的 worktree 双指针修复（G10）：sessions.json 里的托管
 * worktree 路径已被 rebase 到新目录，但源仓库 .git/worktrees/<name>/gitdir
 * 仍指旧路径 —— 逐个 `git worktree repair <newPath>` 双向修复。尽力而为：
 * 源仓库失踪的跳过（会话恢复时走 ensureAlive 的报错链路）。
 */
export async function repairMigratedWorktrees(targetUserData: string): Promise<number> {
  let metas: unknown;
  try {
    metas = JSON.parse(await readFile(join(targetUserData, 'sessions.json'), 'utf8'));
  } catch {
    return 0;
  }
  if (!Array.isArray(metas)) return 0;
  const seen = new Set<string>();
  let repaired = 0;
  for (const m of metas as { worktree?: SessionWorktree }[]) {
    for (const e of m?.worktree?.entries ?? []) {
      if (!e.managed || !e.repoRoot || !e.path) continue;
      const key = `${e.repoRoot}|${e.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!existsSync(e.repoRoot) || !existsSync(e.path)) continue;
      try {
        await git(e.repoRoot, ['worktree', 'repair', e.path]);
        repaired += 1;
      } catch (err) {
        log.warn('worktree', 'worktree repair after migration failed', { branch: e.branch, path: e.path }, err instanceof Error ? err : undefined);
      }
    }
  }
  if (repaired > 0) log.info('worktree', 'worktrees repaired after data dir migration', { repaired });
  return repaired;
}
