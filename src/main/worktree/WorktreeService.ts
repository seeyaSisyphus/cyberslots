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
  WorktreeMergeApplyResult,
  WorktreeMergePrecheck,
  WorktreeQuickCommitEntry,
} from '@shared/ipc';
import type { EngineId, SessionWorktree, WorktreeBranchPathStyle, WorktreeEntry } from '@shared/types';
import { sanitizeWorktreeBranchSlug, validateWorktreeBranchName } from '@shared/worktreeBranchName';
import { WORKTREE_RESIDUES_MARKER, type WorktreeCleanupResidue } from '@shared/worktreeIsolate';

import { L } from '../i18n';
import { findNestedRepos } from '../fs/fsService';
import { log } from '../log/logger';
import { trustService } from '../trust/trustService';
import { canonicalPathOf } from '../util/pathIdentity';
import { canonicalWorkspaceRoot, isSameWorkspacePath, workspacePathKey } from '../workspace/workspacePaths';
import {
  DIRTY_LIST_CAP,
  dirtyFilesFor as dirtyFilesForCheckout,
  git,
  gitEnv,
  gitExact,
  gitOk,
  gitReadExact,
  gitReadRaw,
  WorktreeError,
} from './gitRunner';
import {
  classifySessionChangeGitStates,
  classifySessionChangeGitStatesDetailed,
  isRelativeEscape,
  type ClassifySessionChangesOptions,
  type SessionChangeGitInput,
} from './sessionGitState';
import {
  inspectWorktreeForIsolate,
  probeRepoInfo,
  verifyCheckoutCleanWithHead,
  type InspectWorktreeForIsolateOptions,
  type InspectWorktreeForIsolateResult,
} from './worktreeIsolateProbe';
import { readOwnership, writeOwnership, type WorktreeOwnerRecord } from './ownership';
import { isPushActive, resolveRepoLockKey, withRepoWrite, withWorktreeWrite } from './repoWriteGate';
import { isUnderSharedDepLinks, linkSharedDeps, listSharedDepLinks, sourceTopOf } from './sharedDeps';
import {
  manageDeleteBranch as runManageDeleteBranch,
  manageRemoveCheckout as runManageRemoveCheckout,
  manageScanBranches as runManageScanBranches,
  manageScanCheckouts as runManageScanCheckouts,
  type WorktreeManageHost,
} from './worktreeManage';
import {
  countBranchCommits as countRepoBranchCommits,
  countCommitsAhead as countCheckoutCommitsAhead,
  isMergedIntoBase as isBranchMergedIntoBase,
  runMergeAbort,
  runMergeApply,
  runMergeCleanupEntry,
  runMergeFinalizeEntry,
  runMergePrecheck,
  runPendingSummary,
  runQuickCommit,
  runStashResidues,
} from './worktreeMerge';

export { gitEnv, WorktreeError };

/** 会话任务分支名：cs/MMDD-xxxx（4 位随机小写字母数字，撞名再后缀 -2/-3）。 */
export function baseBranchName(now = new Date(), rand = randomBytes(4)): string {
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const suffix = rand.toString('base64url').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 4).padEnd(4, '0');
  return `cs/${mm}${dd}-${suffix}`;
}

/** worktree 检出落盘目录：userData/worktrees/<repoHash8>/<branch 目录化>/。 */
export function worktreeDirFor(
  repoRoot: string,
  branch: string,
  pathStyle: WorktreeBranchPathStyle = 'legacy',
): string {
  const hash = createHash('sha1').update(repoRoot).digest('hex').slice(0, 8);
  const dirName =
    pathStyle === 'custom-slug'
      ? sanitizeWorktreeBranchSlug(branch, createHash('sha1').update(branch).digest('hex').slice(0, 6))
      : branch.replace(/\//g, '-');
  return join(app.getPath('userData'), 'worktrees', hash, dirName);
}

/** 仓库信息：repoRoot = 主工作区根（分组键）；checkoutTop = 本检出根
 *（源目录本身在 linked worktree 里时与 repoRoot 不同，relCwd 按本检出口径，
 *  HEAD/基分支名也按本检出解析 —— 用户在自己检出里看到什么就从什么建）。 */
interface RepoInfo {
  repoRoot: string;
  checkoutTop: string;
}

async function repoInfo(folder: string): Promise<RepoInfo | undefined> {
  const probed = await probeRepoInfo(folder);
  return probed.kind === 'git' ? { repoRoot: probed.repoRoot, checkoutTop: probed.checkoutTop } : undefined;
}

/** 创建计划：按源检出（checkoutTop）去重 —— 同检出多目录共享一个 worktree；
 *  主仓与 linked worktree 里的目录分属不同 checkoutTop（HEAD 可能不同），各建各的。 */
interface PlanRepo {
  repoRoot: string;
  checkoutTop: string;
  folders: { sourceRepo: string; relCwd?: string }[];
}

export interface WorktreeCreateOptions {
  exactBranch?: boolean;
  pathStyle?: WorktreeBranchPathStyle;
  /** 向后兼容别名：true 等价于 `nonGitPolicy: 'reject'`。 */
  requireAllGit?: boolean;
  nonGitPolicy?: 'passthrough' | 'reject';
  cleanlinessPolicy?: 'any' | 'require-clean-verified';
}

function entryTargetPath(en: WorktreeEntry): string {
  return en.relCwd ? join(en.path, ...en.relCwd.split('/')) : en.path;
}

function findWorktreeEntryForSource(wt: SessionWorktree, root: string): WorktreeEntry | undefined {
  return (
    wt.entries.find((en) => isSameWorkspacePath(en.sourceRepo, root)) ??
    wt.entries.find((en) => isSameWorkspacePath(en.sourceRepo, canonicalPathOf(root)))
  );
}

/** 把源目录映射到 worktree 内生效路径（子目录项目 = worktree 内同相对位置；
 *  未命中条目（混合模式直通的非 git 目录）恒等返回原路径）。 */
export function mapRootToWorktree(wt: SessionWorktree, root: string): string {
  const e = findWorktreeEntryForSource(wt, root);
  return e ? entryTargetPath(e) : root;
}

/** 严格多根映射（中途派生专用）：任一根或 activeCwd 未命中条目、直通源路径或发生子目录坍缩一律抛错。 */
export function mapWorkspaceToWorktreeStrict(
  wt: SessionWorktree,
  roots: readonly string[],
  activeCwd: string,
): { mappedRoots: string[]; mappedCwd: string } {
  const mappedRoots: string[] = [];
  const seenInput = new Set<string>();
  const seenMapped = new Set<string>();
  for (const root of roots) {
    const entry = findWorktreeEntryForSource(wt, root);
    if (!entry) throw new WorktreeError('NOT_GIT', root);
    const mapped = entryTargetPath(entry);
    if (workspacePathKey(mapped) === workspacePathKey(root)) {
      throw new WorktreeError('NOT_GIT', root);
    }
    mappedRoots.push(mapped);
    seenInput.add(workspacePathKey(canonicalWorkspaceRoot(root)));
    seenMapped.add(workspacePathKey(mapped));
  }
  if (seenMapped.size !== seenInput.size) {
    throw new WorktreeError('CREATE_FAILED', 'mapped workspace roots collapsed');
  }
  const activeEntry = findWorktreeEntryForSource(wt, activeCwd);
  if (!activeEntry) throw new WorktreeError('NOT_GIT', activeCwd);
  const mappedCwd = entryTargetPath(activeEntry);
  if (workspacePathKey(mappedCwd) === workspacePathKey(activeCwd)) {
    throw new WorktreeError('NOT_GIT', activeCwd);
  }
  return { mappedRoots, mappedCwd };
}

/** 反映射（合流回源）：worktree 内生效路径 → 用户侧源目录；未命中恒等返回。 */
export function mapWorktreeToRoot(wt: SessionWorktree, root: string): string {
  const e =
    wt.entries.find((en) => isSameWorkspacePath(entryTargetPath(en), root)) ??
    wt.entries.find((en) => isSameWorkspacePath(entryTargetPath(en), canonicalPathOf(root)));
  return e ? e.sourceRepo : root;
}

/** 同一路径判重（sidechat/换引擎分支与原会话共享同一 worktree；fork 已独立）。 */
export function sharesWorktree(a: SessionWorktree | undefined, b: SessionWorktree | undefined): boolean {
  if (!a || !b) return false;
  return a.entries.some((ea) => b.entries.some((eb) => isSameWorkspacePath(ea.path, eb.path)));
}

class WorktreeService {
  private readonly manageHost: WorktreeManageHost = {
    repoMutex: (key, fn) => this.repoMutex(key, fn),
    removeCheckout: (repoRoot, path) => this.removeCheckout(repoRoot, path),
  };

  /** 检出脏文件清单（共享依赖软链豁免，全 dirty 判定唯一口径）。 */
  private dirtyFilesFor(checkoutPath: string): Promise<string[]> {
    return dirtyFilesForCheckout(checkoutPath);
  }

  private async repoMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return withRepoWrite(await resolveRepoLockKey(key, { strict: true }), fn);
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

  /** 只读批量分类会话变更文件相对真实 Git 仓库 HEAD 的提交态（供变更 Rail/Tab 与批量安全闸消费）。 */
  classifySessionChanges(
    entries: readonly SessionChangeGitInput[],
    roots: readonly string[],
    opts?: ClassifySessionChangesOptions,
  ) {
    return classifySessionChangeGitStates(entries, roots, opts);
  }

  /** 带探测失败标记的只读提交态分类（回退/接受安全闸用，确认有效 Git 仓探测异常时 fail-closed）。 */
  classifySessionChangesDetailed(
    entries: readonly SessionChangeGitInput[],
    roots: readonly string[],
    opts?: ClassifySessionChangesOptions,
  ) {
    return classifySessionChangeGitStatesDetailed(entries, roots, opts);
  }

  /** 普通会话派生隔离 Worktree 的只读 Git 探测（GIT_OPTIONAL_LOCKS=0 + LC_ALL=C + 软链豁免）。 */
  inspectForIsolate(
    folders: string[],
    opts?: Omit<InspectWorktreeForIsolateOptions, 'dirtyFilesFn'>,
  ): Promise<InspectWorktreeForIsolateResult> {
    return inspectWorktreeForIsolate(folders, {
      ...opts,
      dirtyFilesFn: (checkoutPath) => this.dirtyFilesFor(checkoutPath),
    });
  }

  /** 创建计划（混合模式分区）：git 目录按规范化源检出去重；非 git 目录按策略直通或拒绝。 */
  private async plan(
    folders: string[],
    opts?: { nonGitPolicy?: 'passthrough' | 'reject' },
  ): Promise<{ repos: PlanRepo[]; passedThrough: string[] }> {
    const rejectNonGit = opts?.nonGitPolicy === 'reject';
    const byCheckout = new Map<string, PlanRepo>();
    const passedThrough: string[] = [];
    for (const raw of folders) {
      const folder = canonicalWorkspaceRoot(raw);
      const probed = await probeRepoInfo(folder);
      if (probed.kind === 'probe-failed') {
        if (rejectNonGit) {
          throw new WorktreeError('GIT_PROBE_FAILED', `${folder}: ${probed.reason}`);
        }
        passedThrough.push(folder);
        continue;
      }
      if (probed.kind === 'non-git') {
        passedThrough.push(folder);
        continue;
      }
      const rel = relative(probed.checkoutTop, folder);
      let relCwd: string | undefined;
      if (rel) {
        if (isRelativeEscape(rel, sep)) {
          if (rejectNonGit) {
            throw new WorktreeError('GIT_PROBE_FAILED', `folder escaped checkout top: ${folder}`);
          }
          relCwd = undefined;
        } else {
          relCwd = rel.split(sep).join('/');
        }
      }
      const key = workspacePathKey(probed.checkoutTop);
      const slot =
        byCheckout.get(key) ?? { repoRoot: probed.repoRoot, checkoutTop: probed.checkoutTop, folders: [] };
      slot.folders.push({ sourceRepo: folder, relCwd });
      byCheckout.set(key, slot);
    }
    if (byCheckout.size === 0) {
      throw new WorktreeError('NOT_GIT', passedThrough.join(', '));
    }
    return { repos: [...byCheckout.values()], passedThrough };
  }

  /**
   * 创建会话 worktree：全仓库成功才返回；任一失败在规范化 repoMutex 下逆序回滚并校验残留。
   * wantedBranch：隔离会话中途新增目录时传会话既有分支名（保持同分支语义）。
   * nonGitPolicy / requireAllGit：严禁非 Git 直通或探测失败降级；
   * cleanlinessPolicy === 'require-clean-verified'：每仓 add 前后 + 多检出终态复核 HEAD 与干净态。
   */
  async create(
    folders: string[],
    engine: EngineId,
    wantedBranch?: string,
    opts?: WorktreeCreateOptions,
  ): Promise<{ worktree: SessionWorktree; warnings: string[] }> {
    const started = Date.now();
    const exactBranch = opts?.exactBranch === true;
    const nonGitPolicy: 'passthrough' | 'reject' =
      opts?.nonGitPolicy ?? (opts?.requireAllGit ? 'reject' : 'passthrough');
    const requireClean = opts?.cleanlinessPolicy === 'require-clean-verified';
    let resolvedWanted = wantedBranch;
    if (exactBranch) {
      if (typeof wantedBranch !== 'string') {
        throw new WorktreeError('INVALID_BRANCH', 'empty branch name');
      }
      const checked = validateWorktreeBranchName(wantedBranch);
      if (!checked.ok || !checked.normalized) {
        throw new WorktreeError('INVALID_BRANCH', checked.ok ? 'empty branch name' : checked.code);
      }
      resolvedWanted = checked.normalized;
    }
    const { repos, passedThrough } = await this.plan(folders, { nonGitPolicy });
    if (nonGitPolicy === 'reject' && passedThrough.length > 0) {
      throw new WorktreeError('NOT_GIT', passedThrough.join(', '));
    }
    const wanted = resolvedWanted ?? baseBranchName();
    const resolvedStyle: WorktreeBranchPathStyle = opts?.pathStyle ?? (exactBranch ? 'custom-slug' : 'legacy');
    const entries: WorktreeEntry[] = [];
    const built: { path: string; branch: string; repoRoot: string; checkoutTop: string }[] = [];
    const preHeads = new Map<string, { headKind: 'sha' | 'unborn'; headSha: string }>();
    const drifted: string[] = [];
    await withWorktreeWrite(async () => {
    try {
      for (const repo of repos) {
        await this.repoMutex(repo.repoRoot, async () => {
          if (requireClean) {
            const pre = await verifyCheckoutCleanWithHead(repo.checkoutTop, (p) => this.dirtyFilesFor(p));
            if (!pre.ok) {
              if (pre.kind === 'dirty') {
                throw new WorktreeError('SOURCE_DIRTY', `${repo.checkoutTop} (${pre.dirtyCount})`);
              }
              throw new WorktreeError('GIT_PROBE_FAILED', `${repo.checkoutTop}: ${pre.reason}`);
            }
            preHeads.set(workspacePathKey(repo.checkoutTop), { headKind: pre.headKind, headSha: pre.headSha });
          }
          const one = await this.addOne(repo.checkoutTop, repo.repoRoot, wanted, resolvedStyle, exactBranch);
          built.push({ path: one.path, branch: one.branch, repoRoot: repo.repoRoot, checkoutTop: repo.checkoutTop });
          if (requireClean) {
            const expected = preHeads.get(workspacePathKey(repo.checkoutTop))!;
            const post = await verifyCheckoutCleanWithHead(repo.checkoutTop, (p) => this.dirtyFilesFor(p));
            if (!post.ok) {
              if (post.kind === 'dirty') {
                throw new WorktreeError('SOURCE_DIRTY', `${repo.checkoutTop} (${post.dirtyCount})`);
              }
              throw new WorktreeError('GIT_PROBE_FAILED', `${repo.checkoutTop}: ${post.reason}`);
            }
            if (post.headKind !== expected.headKind || post.headSha !== expected.headSha) {
              throw new WorktreeError('SOURCE_DIRTY', `${repo.checkoutTop}: HEAD drifted during create`);
            }
          }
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
      // 多检出线性化点：全部建完后做一次跨检出终态复核；单检出（含同仓并列子目录）已由单锁内 post-add 复核保证。
      if (requireClean && repos.length > 1) {
        for (const repo of repos) {
          const expected = preHeads.get(workspacePathKey(repo.checkoutTop))!;
          await this.repoMutex(repo.repoRoot, async () => {
            const finalChk = await verifyCheckoutCleanWithHead(repo.checkoutTop, (p) => this.dirtyFilesFor(p));
            if (!finalChk.ok) {
              if (finalChk.kind === 'dirty') {
                throw new WorktreeError('SOURCE_DIRTY', `${repo.checkoutTop} (${finalChk.dirtyCount})`);
              }
              throw new WorktreeError('GIT_PROBE_FAILED', `${repo.checkoutTop}: ${finalChk.reason}`);
            }
            if (finalChk.headKind !== expected.headKind || finalChk.headSha !== expected.headSha) {
              throw new WorktreeError('SOURCE_DIRTY', `${repo.checkoutTop}: HEAD drifted before completion`);
            }
          });
        }
      }
    } catch (err) {
      const residues = await this.cleanupBuiltWithReport(built.reverse());
      log.warn('worktree', 'worktree create failed, rolled back', {
        engine,
        repos: repos.length,
        rolledBack: built.length,
        residues: residues.length,
      });
      if (err instanceof WorktreeError) {
        if (residues.length === 0) throw err;
        const markerIdx = err.message.indexOf(WORKTREE_RESIDUES_MARKER);
        const body = (markerIdx >= 0 ? err.message.slice(0, markerIdx) : err.message).trim();
        const seen = new Set<string>();
        const merged: WorktreeCleanupResidue[] = [];
        for (const r of [...(err.residues ?? []), ...residues]) {
          const k = `${r.repoRoot}\0${r.path}\0${r.branch}\0${r.stage}`;
          if (!seen.has(k)) {
            seen.add(k);
            merged.push(r);
          }
        }
        throw new WorktreeError(err.code, body.replace(/^WORKTREE_[A-Z_]+:\s*/, ''), merged);
      }
      throw new WorktreeError(
        'CREATE_FAILED',
        err instanceof Error ? err.message : String(err),
        residues.length > 0 ? residues : undefined,
      );
    }
    });
    const worktree: SessionWorktree = {
      branch: entries[0]?.branch ?? wanted,
      entries,
      ...(resolvedStyle === 'custom-slug' ? { branchPathStyle: resolvedStyle } : {}),
    };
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

  /** 单仓建 worktree（HEAD/基分支名按源检出口径解析）：默认撞名自动 -2/-3；exactBranch=true 严格校验并拒撞名；
   *  空仓库（unborn HEAD）走 --orphan；基分支名双写仓内 config 防台账丢失（orca）。 */
  private async addOne(
    checkoutTop: string,
    repoRoot: string,
    wanted: string,
    pathStyle: WorktreeBranchPathStyle = 'legacy',
    exactBranch = false,
  ): Promise<{ path: string; branch: string; baseCommit: string; baseBranch: string }> {
    let branch = wanted;
    if (exactBranch) {
      if (!(await gitOk(repoRoot, ['check-ref-format', '--branch', wanted]))) {
        throw new WorktreeError('INVALID_BRANCH', wanted);
      }
      if (await gitOk(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${wanted}`])) {
        throw new WorktreeError('BRANCH_EXISTS', wanted);
      }
    } else {
      for (let i = 2; await gitOk(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]); i++) {
        branch = `${wanted}-${i}`;
      }
    }
    const path = worktreeDirFor(repoRoot, branch, pathStyle);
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
      await withWorktreeWrite(async () => {
        await mkdir(dirname(e.path), { recursive: true });
        await this.repoMutex(e.repoRoot, async () => {
          if (!existsSync(e.path)) {
            await git(e.repoRoot, ['worktree', 'add', e.path, e.branch], 60000);
          }
        });
        await linkSharedDeps(e.path, sourceTopOf(e));
      });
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
  private isMergedIntoBase(e: WorktreeEntry): Promise<boolean> {
    return isBranchMergedIntoBase(e);
  }

  private countCommitsAhead(e: WorktreeEntry): Promise<number> {
    return countCheckoutCommitsAhead(e);
  }

  /** 从源仓库侧按分支名数新增提交（不依赖检出存在 —— 清理时检出可能已删）。 */
  private countBranchCommits(repoRoot: string, e: WorktreeEntry): Promise<number> {
    return countRepoBranchCommits(repoRoot, e);
  }

  /**
   * 末引用清理（SessionManager.delete 闸口通过后调用）：移除检出（脏由
   * 调用方确认过，直接 --force）；分支无新增提交才一并删除，有提交保留。
   * managed=false（附着已有分支）：分支永不删；检出仅当在托管路径
   * （userData/worktrees）下才移除 —— 用户自己的检出碰都不碰。
   * 源仓库已失踪时退化为直接删目录（分支无账可对）。
   */
  async cleanup(wt: SessionWorktree): Promise<void> {
    await this.cleanupWithReport(wt);
  }

  /** 带残留校验的末引用清理：逐仓持规范化 repoMutex，删分支后清 `branch.<name>.base`，失败如实上报。 */
  async cleanupWithReport(wt: SessionWorktree): Promise<{ residues: WorktreeCleanupResidue[] }> {
    const managedRoot = join(app.getPath('userData'), 'worktrees');
    const residues: WorktreeCleanupResidue[] = [];
    await withWorktreeWrite(async () => {
    for (const e of uniqueByPath(wt.entries)) {
      const repoAlive = existsSync(e.repoRoot) && (await gitOk(e.repoRoot, ['rev-parse', '--git-dir']));
      const checkoutOurs = isSameWorkspacePath(dirname(e.path), join(managedRoot, createHash('sha1').update(e.repoRoot).digest('hex').slice(0, 8)));
      if (repoAlive) {
        let lockKey: string;
        try {
          lockKey = await resolveRepoLockKey(e.repoRoot, { strict: true });
        } catch (err) {
          residues.push({
            repoRoot: e.repoRoot,
            path: e.path,
            branch: e.branch,
            stage: 'remove-checkout',
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        await withRepoWrite(lockKey, async () => {
          if (isPushActive(lockKey, e.branch)) {
            residues.push({
              repoRoot: e.repoRoot,
              path: e.path,
              branch: e.branch,
              stage: 'remove-checkout',
              error: 'push in progress',
            });
            log.warn('worktree', 'cleanupWithReport skipped: push in progress', { branch: e.branch, path: e.path });
            return;
          }
          let ahead = 1;
          if (e.managed) {
            try {
              ahead = await this.countBranchCommits(e.repoRoot, e);
              if (ahead > 0 && (await this.isMergedIntoBase(e))) ahead = 0;
            } catch {
              ahead = 1; // 读不出来按有提交保守保留
            }
          }
          let checkoutRemoved = false;
          if (e.managed || checkoutOurs) {
            try {
              await this.removeCheckoutVerified(e.repoRoot, e.path);
              checkoutRemoved = true;
            } catch (err) {
              residues.push({
                repoRoot: e.repoRoot,
                path: e.path,
                branch: e.branch,
                stage: 'remove-checkout',
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          const canDeleteBranch = e.managed && ahead === 0 && !existsSync(e.path);
          if (canDeleteBranch) {
            const refProbe = await gitReadRaw(e.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${e.branch}`]);
            if (refProbe.code === 0) {
              try {
                await git(e.repoRoot, ['branch', '-D', e.branch]);
                await git(e.repoRoot, ['config', '--unset', `branch.${e.branch}.base`]).catch(() => undefined);
                if (await gitOk(e.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${e.branch}`])) {
                  residues.push({
                    repoRoot: e.repoRoot,
                    path: e.path,
                    branch: e.branch,
                    stage: 'delete-branch',
                    error: 'branch still exists after delete',
                  });
                }
              } catch (err) {
                residues.push({
                  repoRoot: e.repoRoot,
                  path: e.path,
                  branch: e.branch,
                  stage: 'delete-branch',
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            } else if (refProbe.code === 1) {
              // 仅在确认分支已不存在（exit 1）时清理 base 标记，避免瞬时 git 失败误删契约 370 托管标记。
              await git(e.repoRoot, ['config', '--unset', `branch.${e.branch}.base`]).catch(() => undefined);
            }
          }
          log.info('worktree', 'worktree cleaned', {
            branch: e.branch,
            path: e.path,
            branchKept: !e.managed || ahead > 0,
            checkoutRemoved,
          });
        });
      } else if (e.managed || checkoutOurs) {
        try {
          await rm(e.path, { recursive: true, force: true });
          if (existsSync(e.path)) {
            throw new Error(`checkout path still exists after rm: ${e.path}`);
          }
          log.info('worktree', 'worktree dir removed (source repo gone)', { branch: e.branch, path: e.path });
        } catch (err) {
          residues.push({
            repoRoot: e.repoRoot,
            path: e.path,
            branch: e.branch,
            stage: 'remove-checkout',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    });
    return { residues };
  }

  private async cleanupBuiltWithReport(
    built: ReadonlyArray<{ path: string; branch: string; repoRoot: string }>,
  ): Promise<WorktreeCleanupResidue[]> {
    const residues: WorktreeCleanupResidue[] = [];
    for (const b of built) {
      try {
        await this.repoMutex(b.repoRoot, async () => {
          try {
            await this.removeCheckoutVerified(b.repoRoot, b.path);
          } catch (err) {
            residues.push({
              repoRoot: b.repoRoot,
              path: b.path,
              branch: b.branch,
              stage: 'remove-checkout',
              error: err instanceof Error ? err.message : String(err),
            });
            return;
          }
          if (await gitOk(b.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${b.branch}`])) {
            try {
              await git(b.repoRoot, ['branch', '-D', b.branch]);
              await git(b.repoRoot, ['config', '--unset', `branch.${b.branch}.base`]).catch(() => undefined);
              if (await gitOk(b.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${b.branch}`])) {
                residues.push({
                  repoRoot: b.repoRoot,
                  path: b.path,
                  branch: b.branch,
                  stage: 'delete-branch',
                  error: 'branch still exists after delete',
                });
              }
            } catch (err) {
              residues.push({
                repoRoot: b.repoRoot,
                path: b.path,
                branch: b.branch,
                stage: 'delete-branch',
                error: err instanceof Error ? err.message : String(err),
              });
            }
          } else {
            await git(b.repoRoot, ['config', '--unset', `branch.${b.branch}.base`]).catch(() => undefined);
          }
        });
      } catch (err) {
        residues.push({
          repoRoot: b.repoRoot,
          path: b.path,
          branch: b.branch,
          stage: 'remove-checkout',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return residues;
  }

  private async removeCheckoutVerified(repoRoot: string, path: string): Promise<void> {
    if (!existsSync(path)) return;
    await this.stripLinks(path);
    let lastErr: unknown;
    try {
      await git(repoRoot, ['worktree', 'remove', '--force', path], 60000);
    } catch (err) {
      lastErr = err;
      await rm(path, { recursive: true, force: true }).catch((rmErr) => {
        lastErr = rmErr;
      });
      await git(repoRoot, ['worktree', 'prune']).catch(() => undefined);
    }
    if (existsSync(path)) {
      throw lastErr instanceof Error ? lastErr : new Error(`checkout path still exists: ${path}`);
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
  // 委托 worktreeMerge.ts 实现。

  /** 合流预检（纯只读）：脏/提交计数/基分支状态/冲突预演/进行中合并恢复态。 */
  mergePrecheck(wt: SessionWorktree): Promise<WorktreeMergePrecheck> {
    return runMergePrecheck(wt);
  }

  /** 合流第一步：worktree 内 merge 基分支（冲突态在此产生；源仓工作树零接触）。 */
  mergeApply(wt: SessionWorktree): Promise<WorktreeMergeApplyResult> {
    return runMergeApply(this.manageHost, wt);
  }

  /** 冲突态中止：逐检出 merge --abort（无 MERGE_HEAD 的跳过）。 */
  mergeAbort(wt: SessionWorktree): Promise<void> {
    return runMergeAbort(wt);
  }

  /** 轻量待合流探测。 */
  pendingSummary(wt: SessionWorktree): Promise<{ ahead: number; merging: boolean; dirty: boolean }> {
    return runPendingSummary(wt);
  }

  /** 程序化快速提交（面板/抽屉「立即提交」）。 */
  quickCommit(wt: SessionWorktree, title: string): Promise<WorktreeQuickCommitEntry[]> {
    return runQuickCommit(this.manageHost, wt, title);
  }

  /** 合流收尾单条目（原子 ff 基分支）。 */
  mergeFinalizeEntry(e: WorktreeEntry): Promise<{ tip: string; autoStashed?: string[] }> {
    return runMergeFinalizeEntry(this.manageHost, e);
  }

  /** 启动期扫描残留的自动 stash 条目（只读）。 */
  stashResidues(repoRoots: string[]): Promise<Array<{ repoRoot: string; entries: Array<{ hash: string; subject: string }> }>> {
    return runStashResidues(repoRoots);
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

  /** 迁徙后单仓双向修复指针（走规范化 repoMutex 与写世代跟踪）。 */
  repairWorktreePointer(repoRoot: string, path: string): Promise<void> {
    return this.repoMutex(repoRoot, async () => {
      await git(repoRoot, ['worktree', 'repair', path]);
    });
  }

  /** 合流后清理单条目（先删检出再删分支——分支挂在检出上时 git 拒删）。 */
  mergeCleanupEntry(e: WorktreeEntry, expectedTip: string): Promise<'removed' | 'kept'> {
    return runMergeCleanupEntry(this.manageHost, e, expectedTip);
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
    await withWorktreeWrite(async () => {
      for (const e of uniqueByPath(entries)) {
        const info = await repoInfo(e.sourceRepo);
        if (!info) continue; // 直通目录无携带语义
        await this.carryOne(info.checkoutTop, e.path, e.sourceRepo, warnings);
      }
    });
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
    // 排除自建共享依赖软链（契约 393：仓库 `node_modules/` 尾斜杠 ignore 盖不住 symlink，
    // 裸 ls-files --others 会把软链列成未跟踪条目，stat 穿透到目录再因 !isFile() 误计入 skipped）。
    const [others, sharedLinks] = await Promise.all([
      gitReadExact(co, ['ls-files', '--others', '--exclude-standard', '-z'], 60000),
      listSharedDepLinks(co),
    ]);
    const files = others.split('\0').filter((rel) => rel && !isUnderSharedDepLinks(rel, sharedLinks));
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
    await withWorktreeWrite(async () => {
    try {
      for (const pe of uniqueByPath(parent.entries)) {
        if (!(await gitOk(pe.repoRoot, ['rev-parse', '--git-dir']))) {
          throw new WorktreeError('SOURCE_MISSING', `${pe.repoRoot} (${pe.branch})`);
        }
        await this.repoMutex(pe.repoRoot, async () => {
          let parentTip = await git(pe.repoRoot, ['rev-parse', '--verify', `refs/heads/${pe.branch}`]).catch(() => '');
          let degraded = false;
          if (!parentTip) {
            // 降级 fork（契约 369）：父分支被删不抛错；源仓库也没了 → 无基可降，必须失败。
            if (!(await gitOk(pe.repoRoot, ['rev-parse', '--git-dir']))) {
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
          // 未提交改动携带（复制语义，父检出原样保留）先于共享依赖建链执行：
          // ① 避免携带阶段误穿透新挂的 node_modules 软链；
          // ② linkSharedDeps 基于携带后的真实依赖清单判定是否可共享，
          //    防止父检出未提交改过依赖却仍误链源仓旧 node_modules。
          // 父检出丢失 → 仅从分支重建；父检出正处于合并中（MERGE_HEAD）→ 不携带（diff 会带冲突标记）。
          // 降级路径不携带（契约 369）：父分支已删，父检出不可能还挂在该分支上
          //（git 不允许删仍被检出的分支），carryOne 无源可携带。
          if (!degraded && existsSync(pe.path) && !(await gitOk(pe.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']))) {
            await this.carryOne(pe.path, path, pe.branch, warnings);
          }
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
    });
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
  await withWorktreeWrite(async () => {
    for (const m of metas as { worktree?: SessionWorktree }[]) {
      for (const e of m?.worktree?.entries ?? []) {
        if (!e.managed || !e.repoRoot || !e.path) continue;
        const key = `${e.repoRoot}|${e.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!existsSync(e.repoRoot) || !existsSync(e.path)) continue;
        try {
          await worktreeService.repairWorktreePointer(e.repoRoot, e.path);
          repaired += 1;
        } catch (err) {
          log.warn('worktree', 'worktree repair after migration failed', { branch: e.branch, path: e.path }, err instanceof Error ? err : undefined);
        }
      }
    }
  });
  if (repaired > 0) log.info('worktree', 'worktrees repaired after data dir migration', { repaired });
  return repaired;
}
