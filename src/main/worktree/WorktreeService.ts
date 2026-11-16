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
 *     （git 原生状态是唯一状态机，重启自愈）。源目录脏重叠两分：纯修改型
 *     （合流 M ∩ 用户 M）走 ffWithAutoStash「路径级临时 stash → ff → apply
 *     验证干净才 drop」，行级冲突全回滚（ref CAS 回旧 tip + 触及文件复原 +
 *     stash 重应用），任何失败路径 stash 保留并给出恢复指针；类型对撞
 *     （新增/删除/重命名/未跟踪/子模块）维持手动阻断；
 *   - managed=false（历史附着会话遗留，附着入口已移除）：检出在托管路径下
 *     删除时随会话清理，分支永不删（防御性兜底，内容处置权在用户）；
 *   - fork = 开新方向：forkFrom 从父任务分支实时 tip 建独立检出（含未提交
 *     改动携带，复制语义父不动）；父分支已被删除则逐仓降级为从源仓库当前
 *     状态起新隔离区（契约 369，warnings 如实点名未携带），源仓库失踪仍
 *     抛 SOURCE_MISSING；换引擎/sidechat 才共享原检出（同任务接力）；
 *   - 中途迁移（WT-43）：普通会话转隔离 —— 建检出后携带源检出未提交改动
 *     （tracked diff --binary 补丁 + untracked 文件复制，有界），失败全回滚；
 *   - 恢复（ensureAlive）：路径丢失按分支同路径重建，分支也没了抛类型化
 *     错误 —— 绝不静默回主仓库写盘；源仓库失踪单独报错（G8）；
 *   - 清理（cleanup）：脏工作区由 SessionManager.delete 的预检闸口阻断
 *     （渲染层弹窗确认后 force 重试）；分支有新增提交时保留分支只删检出；
 *   - 管理界面（契约 370，manage* 一族）：全量检出总览（扫描口径同契约 367
 *     但不滤台账引用）+ 托管分支清单（判据 = branch.<name>.base config，严禁
 *     命名模式猜测）+ 删除三段式闸（忙禁用 / 脏与未合流 CONFIRM_REQUIRED /
 *     分支去向语义），删除检出必经 removeCheckout（stripLinks 摘链红线）；
 *   - 只读 git 一律 GIT_OPTIONAL_LOCKS=0（与 AI 自己的 commit 并发
 *     不抢 .git/index.lock）；日志只记摘要（路径/分支/计数/耗时），不记正文。
 */

import { app } from 'electron';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';

import type {
  WorktreeDeletePrecheck,
  WorktreeDeletePrecheckEntry,
  WorktreeInspectResult,
  WorktreeManageBranch,
  WorktreeManageCheckout,
  WorktreeManageRemoveCheckoutResult,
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
import { canonicalWorkspaceRoot, isSameWorkspacePath, workspacePathKey } from '../workspace/workspacePaths';
import {
  chunkList,
  diffOpsParse,
  DIRTY_LIST_CAP,
  dirtyFilesFor as dirtyFilesForCheckout,
  existsOnDisk,
  filterDepLinks,
  git,
  gitEnv,
  gitErrTail,
  gitExact,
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
import { readOwnership, writeOwnership, type WorktreeOwnerRecord } from './ownership';
import { linkSharedDeps, listSharedDepLinks, sourceTopOf } from './sharedDeps';
import {
  manageDeleteBranch as runManageDeleteBranch,
  manageRemoveCheckout as runManageRemoveCheckout,
  manageScanBranches as runManageScanBranches,
  manageScanCheckouts as runManageScanCheckouts,
  type WorktreeManageHost,
} from './worktreeManage';

export { gitEnv, WorktreeError };

/** 自动 stash 通道的重叠文件数上限：病态规模走人工阻断更安全（路径级
 *  stash push 单命令承载有限，且超大重叠本身就是该人工看一眼的信号）。 */
const AUTO_STASH_MAX_FILES = 100;

/** 自动 stash 条目标记前缀：正常路径 apply 干净后即 drop，故启动期扫到仍带此
 *  标记的条目 = 崩溃残留（见 stashResidues）。 */
const AUTO_STASH_MARKER = 'cyberslots-merge ';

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

class WorktreeService {
  /** 同仓库创建/合流互斥锁（G5）：git worktree add / update-ref 并发会抢锁。 */
  private repoLocks = new Map<string, Promise<unknown>>();
  /** merge-tree --write-tree 能力（git ≥ 2.38）一次性探测缓存（机器级）。 */
  private mergeTreeCapable: boolean | null = null;
  private readonly manageHost: WorktreeManageHost = {
    repoMutex: (key, fn) => this.repoMutex(key, fn),
    removeCheckout: (repoRoot, path) => this.removeCheckout(repoRoot, path),
  };

  /** 检出脏文件清单（共享依赖软链豁免，全 dirty 判定唯一口径）。 */
  private dirtyFilesFor(checkoutPath: string): Promise<string[]> {
    return dirtyFilesForCheckout(checkoutPath);
  }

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
      const key = workspacePathKey(info.checkoutTop);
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
   * 类型化错误，绝不静默回主仓库写盘。错误文案带出路指引（BRANCH_MISSING
   * 可 fork 降级重开 —— 契约 369；SOURCE_MISSING 无基可降，指引仓库复位）。
   */
  async ensureAlive(wt: SessionWorktree): Promise<void> {
    for (const e of uniqueByPath(wt.entries)) {
      // 🔧 Fix: Always run linkSharedDeps even if path exists, to prevent fragile state
      // where node_modules is empty/fragile after git checkout (causes 'tsc not found' error)
      const needsLinking = !existsSync(e.path) || await this.isEmptyNodeModules(e.path);
      if (!needsLinking) continue;
      if (!existsSync(e.repoRoot) || !(await gitOk(e.repoRoot, ['rev-parse', '--git-dir']))) {
        // SOURCE_MISSING 不承诺 fork 出路：forkFrom 同样需要源仓库建检出，必然失败。
        throw new WorktreeError(
          'SOURCE_MISSING',
          L(
            `源仓库目录不存在或已被移动（${e.repoRoot}），无法恢复隔离区。对话历史完整保留；若仓库只是被移动/改名，恢复原路径后重新打开会话即可自动恢复。`,
            `The source repo folder is missing or was moved (${e.repoRoot}); the isolated checkout cannot be restored. Your conversation history is fully preserved — if the repo was just moved or renamed, restore it to its original path and reopen the conversation.`,
          ),
        );
      }
      if (!(await gitOk(e.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${e.branch}`]))) {
        throw new WorktreeError(
          'BRANCH_MISSING',
          L(
            `任务分支 ${e.branch} 已被删除（仓库：${e.repoRoot}），无法在隔离区继续。对话历史完整保留；可 fork 本对话，将从源仓库当前状态重新开始（丢失分支上的改动不携带）。`,
            `Task branch ${e.branch} was deleted (repo: ${e.repoRoot}); the isolated checkout cannot continue. Your conversation history is fully preserved — fork this conversation to restart from the source repo's current state (changes on the lost branch are not carried over).`,
          ),
        );
      }
      await mkdir(dirname(e.path), { recursive: true });
      await this.repoMutex(e.repoRoot, async () => {
        if (!existsSync(e.path)) {
          await git(e.repoRoot, ['worktree', 'add', e.path, e.branch], 60000);
        }
      });
      await linkSharedDeps(e.path, sourceTopOf(e));
      log.info('worktree', 'worktree restored from branch', { branch: e.branch, path: e.path });
    }
  }

  /** 检测 node_modules 是否残缺（空目录或软链目标不存在）。 */
  private async isEmptyNodeModules(path: string): Promise<boolean> {
    const nmPath = join(path, 'node_modules');
    if (!existsSync(nmPath)) return true;
    try {
      const entries = await readdir(nmPath);
      if (entries.length === 0) return true; // 空目录
      // 检查是否为软链接且目标存在
      const stat = await lstat(nmPath).catch(() => null);
      if (stat?.isSymbolicLink() && !existsSync((stat as any).target)) return true; // 断链
      return false; // 有内容且完整
    } catch {
      return true; // 无法读取视为残缺
    }
  }

  /**
   * 归属锚点标记（契约 365，best-effort：单条失败 log.warn 不抛）：把「检出属于
   * 哪个会话」写进各检出的 git admin 区（见 ownership.ts）。写入时机 = 创建 /
   * fork / 迁移成功后即刻 + ensureAlive 之后补标（重建检出会把锚点随 admin 目录
   * 一起抹掉）。已一致则跳过（幂等 —— 补标路径不制造写抖动）；归属漂移或记录
   * 缺失/损坏时重写。
   */
  async markOwnership(wt: SessionWorktree, info: { sessionId: string; engine: string }): Promise<void> {
    for (const e of uniqueByPath(wt.entries)) {
      try {
        const existing = await readOwnership(e.path);
        if (existing && existing.sessionId === info.sessionId && existing.engine === info.engine && existing.branch === e.branch && existing.sourceRepo === e.sourceRepo) continue;
        await writeOwnership(e.path, { version: 1, sessionId: info.sessionId, engine: info.engine, branch: e.branch, sourceRepo: e.sourceRepo, createdAt: Date.now() });
      } catch (err) {
        log.warn('worktree', 'ownership mark failed', { path: e.path, sessionId: info.sessionId }, err instanceof Error ? err : undefined);
      }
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
          dirtyFiles = (await this.dirtyFilesFor(e.path)).slice(0, DIRTY_LIST_CAP);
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

  /** 源目录（基分支检出处）脏重叠分类：合流将触及的文件（三点 diff = 分支自身
   *  改动集，分叉期基线独走的提交不算）∩ 该处未提交改动。
   *  autoStash = 纯修改型且**未暂存**（合流侧 op=M ∩ 用户侧 ` M`），可安全走临时
   *  stash 自动通道；hard = 一切类型对撞（合流新增 ∩ 未跟踪或被忽略的同名文件、
   *  合流删除 ∩ 用户改动、用户侧删除/未合并态、**任何已暂存改动（X≠空格）**、
   *  子模块 gitlink、超 AUTO_STASH_MAX_FILES 的病态规模）—— 维持手动阻断。
   *  已暂存项必须阻断：stash apply 不保 index，自动通道会静默降级暂存态。
   *  附带返回 ops（合流触及文件全量操作表），finalize 回滚复原时复用。 */
  private async classifyBaseOverlap(
    repoRoot: string,
    at: string,
    baseBranch: string,
    taskBranch: string,
  ): Promise<{ autoStash: string[]; hard: string[]; ops: Map<string, string> }> {
    // 必须三点 diff（merge-base..task = 分支自身改动集），绝不能用两点：基线超前于
    // 分叉点（用户在源目录又提交过）时，两点会把「基线独走的提交」反向呈现为 D/M，
    // 虚拟出「合流删除/修改 ∩ 源目录脏」的假对撞而误阻断——那些文件 finalize 的 ff
    // 根本不写（ff 只写分支带入的改动）。finalize 执行时任务分支已含基线
    // （merge-base = 基线 tip），三点 ≡ 两点，执行路径口径不变。
    const ops = diffOpsParse(await gitReadExact(repoRoot, ['diff', '--name-status', '--no-renames', '-z', `${baseBranch}...${taskBranch}`], 30000));
    if (ops.size === 0) return { autoStash: [], hard: [], ops };
    const dirty = porcelainStatus(await gitReadExact(at, ['status', '--porcelain', '-z', '--no-renames', '-uall'], 30000));
    const candidates: string[] = [];
    const hard: string[] = [];
    for (const [path, op] of ops) {
      const xy = dirty.get(path);
      if (op === 'A' && xy === undefined && existsOnDisk(at, path)) {
        // 合流新增 ∩ 源目录磁盘上已存在同名实体但 status 不可见 = 被忽略的文件/空目录/
        // 断链/junction：ff 会静默覆盖（或失败）且无 stash 可恢复 → 阻断。
        // 逐候选 lstat 探测，替代旧的全树 ignored 扫描（病态 ignored 目录下 >120s）。
        hard.push(path);
        continue;
      }
      if (xy === undefined) continue; // 不脏 = 无重叠
      if (op === 'M' && (xy === 'M ' || xy === ' M' || xy === 'MM')) candidates.push(path);
      else hard.push(path);
    }
    if (candidates.length === 0) return { autoStash: [], hard, ops };
    // 已暂存改动剔除（X ≠ ' '）：stash apply 不保 index，自动通道会静默降级暂存态。
    const staged: string[] = [];
    const plain: string[] = [];
    for (const p of candidates) (hasStaged(dirty.get(p) ?? '') ? staged : plain).push(p);
    hard.push(...staged);
    if (plain.length === 0) return { autoStash: [], hard, ops };
    // 子模块 gitlink：stash/pop 只动指针、不管内部内容 —— 剔除按 hard 处理。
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
          row.dirtyFiles = (await this.dirtyFilesFor(e.path)).slice(0, DIRTY_LIST_CAP);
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
        // 源目录脏重叠预检两分（classifyBaseOverlap）：纯修改型（合流 M ∩ 用户 M）
        // 进 baseAutoStashFiles —— finalize 走临时 stash 自动通道，不阻断；类型对撞
        // （新增/删除/重命名/未跟踪/子模块）进 baseDirtyFiles —— ff 必失败且无法
        // 自动处置，提前点名而不是点完才报错。
        if (row.baseCheckedOutAt && !row.alreadyMerged) {
          try {
            const { autoStash, hard } = await this.classifyBaseOverlap(e.repoRoot, row.baseCheckedOutAt, row.baseBranch, e.branch);
            if (hard.length > 0) row.baseDirtyFiles = hard.slice(0, DIRTY_LIST_CAP);
            if (autoStash.length > 0) row.baseAutoStashFiles = autoStash.slice(0, DIRTY_LIST_CAP);
          } catch {
            /* 只读探测失败不阻断（finalize 执行时重新分类 + git 原生拒绝兜底） */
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
        const dirty = await this.dirtyFilesFor(e.path);
        if (dirty.length > 0) {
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
   *  AI 新建未跟踪文件同样算产出；自建共享依赖软链豁免，见 dirtyFilesFor）。只读快速通道——不做冲突预演，单条目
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
          if ((await this.dirtyFilesFor(e.path)).length > 0) dirty = true;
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
          // 共享依赖软链（linkSharedDeps 挂的 node_modules symlink）不算产出：
          // 脏判定豁免（口径同 dirtyFilesFor）；add 用 pathspec 逐条字面量排除，
          // 绝不收进提交 —— 软链入树会随合流写进基线，而源检出同路径是真实目录，
          // ff 检出必然撞车。不用 GIT_LITERAL_PATHSPECS（会连 pathspec magic 一起
          // 关掉）；`:(exclude,literal)` 逐 path 自带字面量语义。
          const links = await listSharedDepLinks(e.path);
          const dirty = filterDepLinks(await gitRead(e.path, ['status', '--porcelain'], 30000), links);
          if (dirty.length === 0) return; // noop
          const add = await gitRaw(e.path, ['add', '-A', '--', '.', ...links.map((l) => `:(exclude,literal)${l}`)], 30000);
          if (add.code !== 0) {
            Object.assign(row, { status: 'error', error: (add.stderr || 'git add failed').slice(0, 300) });
            return;
          }
          // --no-verify：worktree 是历史快照，pre-commit 钩子引用的脚本
          //（如 scripts/lint-guard.mjs）在旧快照里可能不存在，钩子必挂会把
          //「立即提交」100% 挡死；程序化收编提交不跑 lint 语义上也成立。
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
  }

  /**
   * 合流收尾单条目（原子 ff 基分支）：校验（无进行中合并/未解冲突/脏/分支被切）
   * → 基线 tip 已含入任务分支 → 基分支有检出走 ff-only merge（纯修改型脏重叠走
   * ffWithAutoStash 自动通道；类型对撞维持手动阻断），无检出走 update-ref CAS
   *（old=旧 tip 防竞态，不碰任何工作树）。返回 ff 后的基线新 tip（= 任务分支 tip）
   * + autoStashed（本次临时收起并已恢复的重叠文件清单，供公告如实披露）。
   */
  async mergeFinalizeEntry(e: WorktreeEntry): Promise<{ tip: string; autoStashed?: string[] }> {
    return this.repoMutex(e.repoRoot, async () => {
      if (!existsSync(e.path)) throw new WorktreeError('MERGE_NOT_READY', 'checkout missing');
      const cur = await gitRead(e.path, ['branch', '--show-current']);
      if (cur !== e.branch) throw new WorktreeError('MERGE_NOT_READY', 'branch switched');
      if (await gitOk(e.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) {
        throw new WorktreeError('MERGE_NOT_READY', 'merge in progress (commit or abort first)');
      }
      const un = await gitRead(e.path, ['diff', '--name-only', '--diff-filter=U', '-z']).catch(() => '');
      if (un) throw new WorktreeError('MERGE_NOT_READY', 'unresolved conflicts');
      if ((await this.dirtyFilesFor(e.path)).length > 0) throw new WorktreeError('MERGE_NOT_READY', 'uncommitted changes');
      const head = await git(e.repoRoot, ['rev-parse', `refs/heads/${e.branch}`]);
      // 无新增提交 = 无产出需要 ff（旧数据缺 baseBranch 记录也能走通清理路径）。
      if ((await this.countCommitsAhead(e)) === 0) return { tip: head };
      const { baseBranch } = await this.resolveBaseBranch(e);
      if (!baseBranch) throw new WorktreeError('BRANCH_MISSING', 'no base branch recorded');
      const baseTip = await git(e.repoRoot, ['rev-parse', '--verify', `refs/heads/${baseBranch}`]).catch(() => '');
      if (!baseTip) throw new WorktreeError('BRANCH_MISSING', baseBranch);
      // 已被外部合入基线（用户自己的 git 工具合的）：无需 ff，直接以基线 tip 收账。
      if (await gitOk(e.repoRoot, ['merge-base', '--is-ancestor', e.branch, baseBranch])) return { tip: baseTip };
      if (!(await gitOk(e.repoRoot, ['merge-base', '--is-ancestor', baseTip, e.branch]))) {
        throw new WorktreeError('MERGE_NOT_READY', 'base tip not contained in task branch');
      }
      let autoStashed: string[] | undefined;
      if (head !== baseTip) {
        const at = await this.baseCheckoutPath(e.repoRoot, baseBranch);
        if (at) {
          // 执行时重新分类（绝不信任预检快照——预检与执行之间源目录可能又变了）。
          // 分类失败必须 fail-closed：放行裸 ff 会重新打开「合流新增 ∩ 被忽略同名
          // 文件被静默覆盖」的洞（git 对被忽略文件零保护），宁可阻断让用户重试。
          let cls: { autoStash: string[]; hard: string[]; ops: Map<string, string> };
          try {
            cls = await this.classifyBaseOverlap(e.repoRoot, at, baseBranch, e.branch);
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
            autoStashed = await this.ffWithAutoStash(at, e.repoRoot, baseBranch, baseTip, head, autoStash, ops);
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
    });
  }

  /**
   * 纯修改型脏重叠下的安全 ff（数据安全红线：stash 条目在确认恢复干净之前绝不 drop）：
   *  ① 路径级 `stash push` 只收起重叠文件（其余未提交改动原地不动）；
   *  ② `merge --ff-only`（失败原子 —— unpack-trees 不写半成品）；
   *  ③ `stash apply` 恢复（故意不用 pop：失败/冲突时条目天然保留），干净才 drop；
   *  ③冲突（行级真冲突）→ rollbackBaseFf 全回滚。
   * 返回实际收起并恢复的文件清单（供公告如实披露）。 */
  private async ffWithAutoStash(
    at: string,
    repoRoot: string,
    baseBranch: string,
    baseTip: string,
    head: string,
    files: string[],
    ops: Map<string, string>,
  ): Promise<string[]> {
    const marker = `${AUTO_STASH_MARKER}${baseTip.slice(0, 8)}→${head.slice(0, 8)}`;
    // push 前后对比 refs/stash：变了 = 我们确实创建了新条目；没变 = git 判定
    // 「No local changes to save」（重叠文件此刻已干净）→ 无需恢复。刻意不用
    // `stashIndexOf` 判定归属（它在瞬时失败时会误判「无条目」，进而在 ff 失败时
    // 谎报「已恢复原状」—— 用 refs/stash 比对不受该失败影响）。
    const stashBefore = await git(at, ['rev-parse', '-q', '--verify', 'refs/stash']).catch(() => '');
    const push = await gitRaw(at, ['stash', 'push', '-m', marker, '--', ...files], 60000, LIT);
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
      // 有我们创建的条目 → 尝试恢复；恢复成功才算「已恢复原状」。own=false 时
      // 确证无条目（改动本就在工作树里，未被我们动过），文案如实。
      const restored = own ? await this.restoreStash(at, stashHash, marker) : true;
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
    if (await this.applyStash(at, stashHash, marker)) {
      // apply 干净 → 验证通过，允许 drop。
      await this.dropStash(at, stashHash, marker);
      log.info('worktree', 'base ff with auto-stash done', { base: baseBranch, files: files.length });
      return files;
    }
    // 行级真冲突 → 全回滚（rollbackBaseFf 内部失败路径自带降级公告文案并抛错）。
    await this.rollbackBaseFf(at, repoRoot, baseBranch, baseTip, head, files, ops, stashHash, marker);
    throw new WorktreeError(
      'MERGE_FAILED',
      L(
        `源目录（${at}）的未提交改动与本次合流在同一文件行级冲突，合流未执行、一切已恢复原状。请在源目录提交或 stash 这些改动后重试：\n${files.join('\n')}`,
        `Your uncommitted changes in the source checkout (${at}) conflict line-by-line with this merge. Nothing was merged and everything was restored. Commit or stash those changes there, then retry:\n${files.join('\n')}`,
      ),
    );
  }

  /** 行级冲突后的全回滚：ref CAS 回旧 tip → 触及文件复原 → stash 重应用。
   *  ref 回滚 CAS 失败（基分支刚被外力推进）绝不强滚（会丢别人的提交）：降级为
   *  清冲突态 + 保住 stash + 精确指引（合流保留）。成功路径返回 void（调用方
   *  补抛「已回滚」公告）。 */
  private async rollbackBaseFf(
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
      // 外力已推进基分支：只清掉 overlap 文件的冲突态（回合流后版本），stash 保留。
      for (const chunk of chunkList(files, 50)) {
        await gitRaw(at, ['checkout', 'HEAD', '--', ...chunk], 60000, LIT).catch(() => undefined);
      }
      log.error('worktree', 'rollback refused: base moved externally; merge kept, stash preserved', { base: baseBranch, stash: stashHash.slice(0, 12) });
      throw new WorktreeError(
        'MERGE_FAILED',
        L(
          `未提交改动与合流内容行级冲突，且基分支刚被外部推进无法自动回滚 —— 合流已保留。你的未提交改动完整保存在 git stash（提交 ${stashHash.slice(0, 12)}），请回电脑端在源目录执行 git stash pop 恢复后自行处理。`,
          `Uncommitted changes conflict line-by-line with the merge, and the base branch was just moved externally, so the merge was kept. Your changes are fully preserved in git stash (commit ${stashHash.slice(0, 12)}); run git stash pop in the source folder to restore.`,
        ),
      );
    }
    const restoreErr = await this.restoreTouchedToTip(at, baseTip, ops);
    const restored = await this.restoreStash(at, stashHash, marker);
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

  /** 把合流触及的全部文件复原到指定 tip：M/D 从 tip 恢复（`checkout <tip> --` 同时
   *  清掉冲突态索引项），A（合流新增）从工作树+索引删除。分块执行防命令行超长。 */
  private async restoreTouchedToTip(at: string, tip: string, ops: Map<string, string>): Promise<string | null> {
    const restore = [...ops].filter(([, op]) => op !== 'A').map(([p]) => p);
    const remove = [...ops].filter(([, op]) => op === 'A').map(([p]) => p);
    for (const chunk of chunkList(restore, 50)) {
      const r = await gitRaw(at, ['checkout', tip, '--', ...chunk], 60000, LIT);
      if (r.code !== 0) return gitErrTail(r);
    }
    for (const chunk of chunkList(remove, 50)) {
      const r = await gitRaw(at, ['rm', '-f', '-q', '--ignore-unmatch', '--', ...chunk], 60000, LIT);
      if (r.code !== 0) return gitErrTail(r);
    }
    return null;
  }

  /** 在 stash 栈里按 commit hash + 标记信息定位条目下标（-1 = 不在；防用户并发
   *  压栈导致误操作别人的条目）。 */
  private async stashIndexOf(at: string, hash: string, marker: string): Promise<number> {
    const list = await git(at, ['stash', 'list', '--format=%H%x00%s'], 30000).catch(() => '');
    const lines = list.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const [h, subject] = lines[i]!.split('\0');
      if (h === hash && (subject ?? '').includes(marker)) return i;
    }
    return -1;
  }

  /** apply 我们的 stash 条目（保留条目）；返回 false = 条目失踪或冲突/失败。
   *  条目身份用 hash + marker 双判据核对；应用时**按 hash 直接寻址**（不用
   *  `stash@{idx}` —— 下标在核对与 apply 之间可能因用户并发压栈而漂移，会把
   *  别人的条目 apply 进工作树）。该窗口是亚秒级、需外部进程并发压栈，单测无法
   *  确定性注入，故 hash 寻址为契约性修复（无对应能红用例，见契约 203 豁免）。 */
  private async applyStash(at: string, hash: string, marker: string): Promise<boolean> {
    if ((await this.stashIndexOf(at, hash, marker)) < 0) {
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

  /** apply 干净后 drop；任何一步失败都保留条目（返回 false）。 */
  private async restoreStash(at: string, hash: string, marker: string): Promise<boolean> {
    if (!(await this.applyStash(at, hash, marker))) return false;
    await this.dropStash(at, hash, marker);
    return true;
  }

  /** 只在 apply 验证干净之后调用；drop 失败只记日志（内容已恢复，残留条目无害）。
   *  **残余 TOCTOU（已知、无法消除）**：`git stash drop <hash>` 在 git 2.53 实测被
   *  拒（`'…' is not a stash reference`，pop 同拒），drop 只能按 `stash@{idx}` 寻址；
   *  定位与 drop 之间若有外部进程压栈，下标漂移会误删别人的条目。缓解：drop 只在
   *  apply 干净后发生，且启动期 `stashResidues` 会扫出被误删后仍残留的带 marker 条目
   *  并公告（误删用户条目则无法追回 —— 属外部并发压栈的窄窗口，概率极低）。 */
  private async dropStash(at: string, hash: string, marker: string): Promise<void> {
    const idx = await this.stashIndexOf(at, hash, marker);
    if (idx < 0) return; // 条目已不在（内容已恢复，视为已清）
    const drop = await gitRaw(at, ['stash', 'drop', `stash@{${idx}}`], 30000);
    if (drop.code !== 0) log.warn('worktree', 'auto-stash drop failed (entry kept; content already restored)', { hash: hash.slice(0, 12) });
  }

  /**
   * 启动期扫描残留的自动 stash 条目（只读）：正常路径 apply 干净后会 drop，故任何
   * 仍带 `cyberslots-merge ` 标记的条目 = 崩溃/强杀/断电落在 push 与 apply 之间的
   * 残留 —— 用户改动此刻只在 stash 里、工作树已干净，用户不会收到任何提示，一个
   * `git stash clear` 即永久丢失。这里只**如实点名**（commit hash + 恢复指引），
   * 绝不自动 pop（可能误并进已变的源目录）。扫多个仓库去重（同 repoRoot 只扫一次）。 */
  async stashResidues(repoRoots: string[]): Promise<Array<{ repoRoot: string; entries: Array<{ hash: string; subject: string }> }>> {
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
        // 单仓库探测失败（非 git / 已删 / 权限 / git 不可用）跳过，但必须留痕 ——
        // 全仓失败时若静默，会把「扫描坏了」伪装成「没有残留」。
        log.warn('worktree', 'stash residue scan failed for repo', { repoRoot }, err instanceof Error ? err : undefined);
      }
    }
    return out;
  }

  /**
   * 孤儿检出扫描（契约 367，只读，供启动清扫点名）：userData/worktrees/
   * <repoHash>/<branchDir> 两级目录中，凡含 `.git` 文件（linked 检出标志；
   * 普通目录与主检出式的 `.git` 目录都跳过）且不在 referencedPaths（会话台账
   * 引用的检出路径，workspacePathKey 归一比对）者即为孤儿 —— 附归属锚点
   * （读不到 = null）返回。绝不删除任何东西；整体容错留痕不抛（扫描坏了
   * 绝不伪装成「没有孤儿」——失败日志与空结果可区分）。
   */
  async findOrphanedCheckouts(referencedPaths: string[]): Promise<Array<{ path: string; owner: WorktreeOwnerRecord | null }>> {
    const out: Array<{ path: string; owner: WorktreeOwnerRecord | null }> = [];
    try {
      const root = join(app.getPath('userData'), 'worktrees');
      const referenced = new Set(referencedPaths.map((p) => workspacePathKey(p)));
      for (const hashDir of await readdir(root).catch(() => [] as string[])) {
        const hashPath = join(root, hashDir);
        if (!(await stat(hashPath).catch(() => null))?.isDirectory()) continue;
        for (const branchDir of await readdir(hashPath).catch(() => [] as string[])) {
          const candidate = join(hashPath, branchDir);
          try {
            if (!(await stat(candidate).catch(() => null))?.isDirectory()) continue;
            const gitMarker = await lstat(join(candidate, '.git')).catch(() => null);
            if (!gitMarker?.isFile()) continue;
            if (referenced.has(workspacePathKey(candidate))) continue;
            out.push({ path: candidate, owner: await readOwnership(candidate) });
          } catch (err) {
            log.warn('worktree', 'orphan checkout probe failed', { path: candidate }, err instanceof Error ? err : undefined);
          }
        }
      }
    } catch (err) {
      log.warn('worktree', 'orphan checkout scan failed', undefined, err instanceof Error ? err : undefined);
    }
    return out;
  }

  // ------------------------------------------------------------ 管理界面（契约 370）

  /** 托管检出全量扫描（契约 370，委托 worktreeManage.ts）。 */
  manageScanCheckouts(): Promise<Array<Omit<WorktreeManageCheckout, 'session'>>> {
    return runManageScanCheckouts();
  }

  /** 遗留任务分支扫描（契约 370，委托 worktreeManage.ts）。 */
  manageScanBranches(repoRoots: string[]): Promise<WorktreeManageBranch[]> {
    return runManageScanBranches(repoRoots);
  }

  /** 管理界面删除检出（契约 370，委托 worktreeManage.ts）。 */
  manageRemoveCheckout(path: string, opts: { force?: boolean; keepBranch: boolean }): Promise<WorktreeManageRemoveCheckoutResult> {
    return runManageRemoveCheckout(this.manageHost, path, opts);
  }

  /** 管理界面删除遗留任务分支（契约 370，委托 worktreeManage.ts）。 */
  manageDeleteBranch(repoRoot: string, branch: string, force?: boolean): Promise<void> {
    return runManageDeleteBranch(this.manageHost, repoRoot, branch, force);
  }

  /** 合流后清理单条目（先删检出再删分支——分支挂在检出上时 git 拒删）：
   *  删除条件 = 基线 tip == 任务分支 tip（内容已完整含入基线）或分支本就
   *  无新增提交（无产出，ref 只是指向旧提交）；满足才删分支 + 清 config 双写。
   *  最后防线：finalize 与 cleanup 之间检出被塞了未提交改动（外部终端/另一
   *  实例——正常路径已被 SessionManager 占用闸封死）时绝不强删，整条目保留
   *  返回 'kept'，由编排方在公告里点名（分支也删不动：检出挂着 git 拒删）。 */
  async mergeCleanupEntry(e: WorktreeEntry, expectedTip: string): Promise<'removed' | 'kept'> {
    if (existsSync(e.path)) {
      const dirty = await this.dirtyFilesFor(e.path).catch(() => [] as string[]);
      if (dirty.length > 0) {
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
   * 降级（契约 369）：父任务分支已被删除时**不阻断 fork** —— 逐仓独立判定，
   * 该仓改从源仓库当前状态起新隔离区（基准优先级：父条目记录的合流目标
   * baseBranch 当前 tip → 仓 HEAD → 空仓库 orphan，对齐 addOne 空仓路径），
   * 丢失分支上的改动不携带且 warnings 如实点名；源仓库本身失踪 → 无基可降，
   * 仍抛 SOURCE_MISSING。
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
          let parentTip = await git(pe.repoRoot, ['rev-parse', '--verify', `refs/heads/${pe.branch}`]).catch(() => '');
          let degraded = false;
          if (!parentTip) {
            // 降级 fork（契约 369）：父分支被删不抛错；源仓库也没了 → 无基可降，必须失败。
            if (!existsSync(pe.repoRoot) || !(await gitOk(pe.repoRoot, ['rev-parse', '--git-dir']))) {
              throw new WorktreeError('SOURCE_MISSING', `${pe.repoRoot} (${pe.branch})`);
            }
            degraded = true;
            // 基准：父条目记录的合流目标当前 tip → 仓 HEAD →（空仓库）orphan。
            if (pe.baseBranch) {
              parentTip = await git(pe.repoRoot, ['rev-parse', '--verify', `refs/heads/${pe.baseBranch}`]).catch(() => '');
            }
            if (!parentTip) {
              parentTip = await git(pe.repoRoot, ['rev-parse', '--verify', 'HEAD']).catch(() => '');
            }
            log.warn('worktree', 'fork degraded: parent branch missing, rebased on source HEAD', { branch: pe.branch, repoRoot: pe.repoRoot, base: parentTip || '(orphan)' });
            warnings.push(
              L(
                `原任务分支 ${pe.branch} 已丢失，仓库 ${pe.repoRoot} 改为从源仓库当前状态重新开始；丢失分支上的改动未携带。`,
                `Original task branch ${pe.branch} is gone; ${pe.repoRoot} restarts from the source repo's current state — changes on the lost branch were NOT carried over.`,
              ),
            );
          }
          let branch = wanted;
          for (let i = 2; await gitOk(pe.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]); i++) {
            branch = `${wanted}-${i}`;
          }
          const path = worktreeDirFor(pe.repoRoot, branch);
          await mkdir(dirname(path), { recursive: true });
          if (parentTip) {
            await git(pe.repoRoot, ['worktree', 'add', path, '-b', branch, parentTip], 60000);
          } else {
            // 空仓库（unborn HEAD）：--orphan 需要 git ≥ 2.42（对齐 addOne 空仓路径）。
            await git(pe.repoRoot, ['worktree', 'add', '--orphan', branch, path], 60000);
          }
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
          // 降级路径不携带（契约 369）：父分支已删，父检出不可能还挂在该分支上
          //（git 不允许删仍被检出的分支），carryOne 无源可携带。
          if (!degraded && existsSync(pe.path) && !(await gitOk(pe.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']))) {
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
    const key = workspacePathKey(e.path);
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
