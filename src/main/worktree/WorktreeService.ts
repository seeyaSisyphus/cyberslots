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
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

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
import { readOwnership, writeOwnership, type WorktreeOwnerRecord } from './ownership';
import { linkSharedDeps, listSharedDepLinks, sourceTopOf } from './sharedDeps';

const execFileAsync = promisify(execFile);

/** 删除预检脏文件清单截断（ porcelain 可能上千行，确认框只需样本）。 */
const DIRTY_LIST_CAP = 50;

/** 自动 stash 通道的重叠文件数上限：病态规模走人工阻断更安全（路径级
 *  stash push 单命令承载有限，且超大重叠本身就是该人工看一眼的信号）。 */
const AUTO_STASH_MAX_FILES = 100;

/** 自动 stash 条目标记前缀：正常路径 apply 干净后即 drop，故启动期扫到仍带此
 *  标记的条目 = 崩溃残留（见 stashResidues）。 */
const AUTO_STASH_MARKER = 'cyberslots-merge ';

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

/** git 子进程环境净化（按 env scrub，契约 366）：隔离区服务于
 *  任意用户仓库，父进程若残留 GIT_DIR / GIT_INDEX_FILE 等仓库/索引选择器（嵌套 git
 *  调用、IDE 钩子环境）会把命令定向到错误仓库/索引；GIT_CONFIG_* 覆盖系列同理
 *（会静默改写配置解析来源）。GIT_TERMINAL_PROMPT=0 防凭据提示把子进程挂死。
 *  保留 GIT_AUTHOR_* / GIT_COMMITTER_*（用户显式署名配置）。 */
const GIT_ENV_BLOCK = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_PREFIX',
  'GIT_QUARANTINE_PATH',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
];

/** 净化后的 git 子进程环境：复制 process.env → 删块名单与 GIT_CONFIG_KEY_* /
 *  GIT_CONFIG_VALUE_* 计数对 → 注入 GIT_TERMINAL_PROMPT=0 → 叠 extra。 */
export function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of GIT_ENV_BLOCK) delete env[k];
  for (const k of Object.keys(env)) {
    if (k.startsWith('GIT_CONFIG_KEY_') || k.startsWith('GIT_CONFIG_VALUE_')) delete env[k];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return { ...env, ...extra };
}

async function git(cwd: string, args: string[], timeoutMs = 15000): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { timeout: timeoutMs, windowsHide: true, env: gitEnv() });
  return stdout.trim();
}

/** git 原样输出：diff patch 不能用 trim，末尾空上下文行是 hunk 的一部分。 */
async function gitExact(cwd: string, args: string[], timeoutMs = 15000): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 * 1024, env: gitEnv() });
  return stdout;
}

/** 只读 git：GIT_OPTIONAL_LOCKS=0 —— 不与 AI 自己并发的 commit 抢
 *  .git/index.lock（status/diff 默认会刷新 index 可选锁）。 */
async function gitRead(cwd: string, args: string[], timeoutMs = 15000): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: timeoutMs,
    windowsHide: true,
    env: gitEnv({ GIT_OPTIONAL_LOCKS: '0' }),
  });
  return stdout.trim();
}

/** 只读 git 且保留原样输出：-z 记录可能以前导空格开头（porcelain 的 ` M`）或以
 *  空白结尾（带尾部空格的路径），trim 会破坏解析 —— 不能走 gitRead。 */
async function gitReadExact(cwd: string, args: string[], timeoutMs = 15000, extraEnv: Record<string, string> = {}): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
    env: gitEnv({ GIT_OPTIONAL_LOCKS: '0', ...extraEnv }),
  });
  return stdout;
}

/** 路径一律按字面量处理（GIT_LITERAL_PATHSPECS=1）：隔离区服务于任意用户仓库，
 *  Next.js `[id]`/`[...slug]` 等含 glob 元字符（`[`/`*`/`?`）的路径极常见 —— 不加
 *  这层，`git stash push/checkout/rm -- <path>` 会过度匹配（实测 `a[1].txt` 连
 *  `a1.txt` 一起收走/删除），是真实数据丢失口子。 */
const LIT: Record<string, string> = { GIT_LITERAL_PATHSPECS: '1' };

/** 非零退码也返回（merge --write-tree 预演 / merge 冲突 = 正常分支而非异常）。
 *  extraEnv 用于按字面量传 pathspec（见 LIT）。env 恒传净化副本 —— 「无 extraEnv
 *  就不传 env」的分叉会让默认继承的父进程 GIT_* 残留旁路净化（契约 366）。 */
async function gitRaw(cwd: string, args: string[], timeoutMs = 15000, extraEnv: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['-C', cwd, ...args], {
      timeout: timeoutMs,
      windowsHide: true,
      env: gitEnv(extraEnv),
    });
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

/** 从 porcelain 原始输出剔除共享依赖软链条目（只剔 `??` 未跟踪形 —— 已跟踪
 *  路径的改动照常算脏）。软链是 git 视角的非目录条目，仓库 `node_modules/`
 *  目录型 ignore 覆盖不到；兼容 Windows junction 被 git 报成目录形（尾部斜杠）。 */
function filterDepLinks(raw: string, links: string[]): string[] {
  if (!raw || links.length === 0) return porcelainFiles(raw);
  const linkSet = new Set(links);
  const kept = raw
    .split('\n')
    .filter((line) => {
      if (!line.startsWith('??')) return true;
      const p = line.slice(3).replace(/^"|"$/g, '');
      return !linkSet.has(p.endsWith('/') ? p.slice(0, -1) : p);
    })
    .join('\n');
  return porcelainFiles(kept);
}

/** `status --porcelain -z --no-renames` 解析：path → XY 状态码（-z 无引号转义，
 *  --no-renames 下每条记录恰好 `XY path`，rename 展开为独立 A/D 条）。 */
function porcelainStatus(out: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rec of out.split('\0')) {
    if (rec.length < 4) continue;
    map.set(rec.slice(3), rec.slice(0, 2));
  }
  return map;
}

/** XY 状态码是否含已暂存改动（X ≠ ' ' 且非 `??`）。已暂存项不能进自动 stash 通道：
 *  `stash push` 默认不保存 index，`stash apply`（无 `--index`）只恢复工作树 ——
 *  用户「已 git add」的暂存态会被静默降级；而 `--index` 在 ff 已推进基线的场景
 *  下会因 index 基线不符而失败（实测 `conflicts in index. Try without --index`）。
 *  故一律归 hard 手动阻断，绝不冒篡改暂存态的风险。 */
function hasStaged(xy: string): boolean {
  if (xy === '??' || xy.length < 1) return false;
  return xy[0] !== ' ' && xy[0] !== '?';
}

/** `diff --name-status -z --no-renames` 解析：path → 操作码（M/A/D/T…；
 *  --no-renames 保证无 `R100\0old\0new` 三段记录，rename 呈现为 D+A 对）。 */
function diffOpsParse(out: string): Map<string, string> {
  const map = new Map<string, string>();
  const parts = out.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const op = parts[i]!;
    const path = parts[i + 1]!;
    if (op && path) map.set(path, op);
  }
  return map;
}

/** 磁盘存在性探测（含被 ignore 的文件、空目录、断链 symlink、junction）：lstat 视角。
 *  替代旧的全树 `ls-files --others --ignored` 扫描 —— 该扫描在含病态自嵌套 ignored
 *  目录（如 .dev 下的 node_modules 无限嵌套）的仓库里 >120s，把预检拖到移动端 RPC
 *  超时；逐候选 lstat 是 O(合流触及文件数) 次 syscall，微秒级。
 *  语义：ENOENT = 不存在（放行）；ENOTDIR = 上级路径组件是文件（dir/file 冲突，ff
 *  同样会失败）→ 按「存在」阻断；其余错误（EACCES 等）一律 fail-closed 按「存在」处理，
 *  绝不漏检重新打开静默覆盖洞。 */
function existsOnDisk(root: string, rel: string): boolean {
  try {
    lstatSync(join(root, rel));
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** git 失败输出的摘要尾巴（尾部两行、300 字截断）——错误公告统一口径。 */
function gitErrTail(r: { stdout: string; stderr: string }): string {
  return (r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 300);
}

function chunkList<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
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

  /** 检出脏文件清单（共享依赖软链豁免，全 dirty 判定唯一口径）：linkSharedDeps
   *  挂进检出的 node_modules 是 symlink/junction —— git 视角的非目录条目，仓库
   *  `node_modules/` 目录型 ignore（尾斜杠只匹配目录）覆盖不到它，裸 porcelain
   *  会把自家软链误报成未提交产出，进而堵死合流/删除预检/管理界面删除闸、
   *  甚至被 quickCommit 的 add -A 收进任务分支（软链随合流写进基线的灾难口子）。 */
  private async dirtyFilesFor(checkoutPath: string): Promise<string[]> {
    return filterDepLinks(await gitRead(checkoutPath, ['status', '--porcelain'], 30000), await listSharedDepLinks(checkoutPath));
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

  /**
   * 管理界面全量检出扫描（契约 370）：userData/worktrees/<repoHash>/<branchDir>
   * 两级目录中凡含 `.git` **文件**者（判据同契约 367，但**不滤会话引用** ——
   * 管理视图要的就是全量总览；归属四态由 SessionManager 反查台账后组装）。
   * 单条探测失败 = 该条目字段降级（''/0/null）+ log.warn，绝不整体抛
   * （对齐 precheckDelete 的「git 失败按干净计」与契约 367 的留痕纪律）。
   */
  async manageScanCheckouts(): Promise<Array<Omit<WorktreeManageCheckout, 'session'>>> {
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
          out.push(await this.probeManageCheckout(candidate));
        } catch (err) {
          log.warn('worktree', 'manage checkout probe failed', { path: candidate }, err instanceof Error ? err : undefined);
        }
      }
    }
    return out;
  }

  /** 单检出探测：每个字段独立容错（任何一步失败只降级该字段，不拖垮条目）。 */
  private async probeManageCheckout(path: string): Promise<Omit<WorktreeManageCheckout, 'session'>> {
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
      const files = await this.dirtyFilesFor(path);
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
          commitsAhead = await this.countAheadOfBase(repoRoot, branch, base);
          // merged = 分支已全并入基线（ancestor 判据），不设 ahead 前置 —— 本口径的
          // ahead 是当前 base..branch 计数（非台账分叉点快照），并入后恒归 0；
          // 「ahead>0 且 ancestor」在两点口径下矛盾恒假（台账口径见 precheckDelete）。
          merged = await this.branchMergedInto(repoRoot, branch, base);
        }
      } catch (err) {
        log.warn('worktree', 'manage ahead probe failed, treated as 0', { path, branch }, err instanceof Error ? err : undefined);
      }
    }
    return { path, repoRoot, branch, createdAt, owner, branchExists, dirtyCount, dirtySample, commitsAhead, merged };
  }

  /** 从源仓库侧按基分支数领先提交（base..branch 两点 = 「branch 有而 base 没有」，
   *  与 countBranchCommits 的台账口径同族；管理扫描没有台账 baseCommit，基分支
   *  由 config 二级真相给出）。 */
  private async countAheadOfBase(repoRoot: string, branch: string, base: string): Promise<number> {
    const out = await git(repoRoot, ['rev-list', '--count', `${base}..${branch}`]);
    const n = Number(out);
    return Number.isFinite(n) ? n : 0;
  }

  /** 分支内容是否已全并入指定基分支（基分支已删 = false —— 内容必未并入）。 */
  private async branchMergedInto(repoRoot: string, branch: string, base: string): Promise<boolean> {
    if (!(await gitOk(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${base}`]))) return false;
    return gitOk(repoRoot, ['merge-base', '--is-ancestor', branch, base]);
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
  async manageScanBranches(repoRoots: string[]): Promise<WorktreeManageBranch[]> {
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
              commitsAhead = await this.countAheadOfBase(repoRoot, branch, base).catch(() => 0);
              merged = await this.branchMergedInto(repoRoot, branch, base); // 口径见 probeManageCheckout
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
  async manageRemoveCheckout(path: string, opts: { force?: boolean; keepBranch: boolean }): Promise<WorktreeManageRemoveCheckoutResult> {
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
        dirtyFiles = await this.dirtyFilesFor(path);
      } catch (err) {
        log.warn('worktree', 'manage remove precheck failed, treated as clean', { path }, err instanceof Error ? err : undefined);
      }
    }
    if (repoAlive && branch) {
      const base = await git(repoRoot, ['config', `branch.${branch}.base`]).catch(() => '');
      if (base) {
        ahead = await this.countAheadOfBase(repoRoot, branch, base).catch(() => 0);
        merged = await this.branchMergedInto(repoRoot, branch, base); // 口径见 probeManageCheckout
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
    return this.repoMutex(mutexKey, async () => {
      if (repoAlive) await this.removeCheckout(repoRoot, path);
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
    });
  }

  /**
   * 管理界面删除遗留任务分支（契约 370）：挂在任何检出上拒绝（git 本身也拒，
   *  提前给出可读文案）；已并入基线或无新增提交直接删；有未合入提交且未 force
   *  → CONFIRM_REQUIRED（前端确认「删除后这些提交将难以找回」后带 force 重试）；
   *  base 缺失（config 双写丢失）= 有无未合入提交不可知，fail-closed 按需确认
   *  处理。删除连同 unset config 双写，不留僵尸配置；分支已不存在时幂等清
   *  config 后返回（删除语义已达成）。
   */
  async manageDeleteBranch(repoRoot: string, branch: string, force?: boolean): Promise<void> {
    if (!existsSync(repoRoot) || !(await gitOk(repoRoot, ['rev-parse', '--git-dir']))) {
      throw new Error(L(`源仓库已不存在：${repoRoot}`, `Source repo is gone: ${repoRoot}`));
    }
    await this.repoMutex(repoRoot, async () => {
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
        ahead = await this.countAheadOfBase(repoRoot, branch, base).catch(() => 0);
        merged = await this.branchMergedInto(repoRoot, branch, base); // 口径见 probeManageCheckout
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
