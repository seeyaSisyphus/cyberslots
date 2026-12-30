/**
 * ShadowGit — 影子 git 快照（按 Snapshot）。
 *
 * 为每个 workspace root 建一个**独立的 GIT_DIR**（userData/shadow-git/<hash>），
 * 用 `--work-tree=<root>` 叠在真实工作树上，与用户自己的 `.git` 完全隔离
 * （不污染、也不依赖用户仓库是不是 git）。
 *   - snapshot()  = `git add -A` + `git write-tree` → 内容寻址的 tree hash；
 *   - show()      = `git cat-file -p <hash>:<file>` 取快照里该文件内容；
 *   - diffStat()  = `git diff --cached --numstat/--name-status <hash>` 拿全部变更（--ignore-cr-at-eol 内容口径：纯行尾翻转不计入）；
 *   - diffNames() = `git diff --name-only <from> <to>` 两快照树间的变更文件清单；
 *   - merge3()    = `git merge-file -p` 三方合并（会话级精准回退的核心原语）；
 *   - revertFile()= `git checkout <hash> -- <file>`（不在快照 = 删除）。
 * tree hash 不可变、内容寻址：多会话各自持有自己的快照 hash，回退互不干扰。
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { access, lstat, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';
import { app } from 'electron';

import type { ShadowGitSettings, ShadowRefusal } from '@shared/types';
import { cutText } from '@shared/text';
import { log } from '../log/logger';
import { beginMainInFlight, noteMainActivity } from '../system/mainActivity';
import { recordGitCall } from '../system/gitTelemetry';
import { perfNow } from '@shared/perfWindow';
import { dirSize } from '../fs/dirSize';
import { throwIfAborted } from '../util/async';
import { createAsyncSemaphore, createKeyedMutex } from '../util/concurrency';
import { pathKeyOf, pathOpsForPaths } from '../util/pathFlavor';
import { canonicalPathOf } from '../util/pathIdentity';
import { shadowEventBus, generateTraceId } from './shadowGitObserver';
import { emptyExcludesPathFor, ensureEmptyExcludesFileAsync, readFreeDiskBytesAsync, SnapshotFlightCoalescer } from './shadowGitFs';
import { prepareShadowIndexLock, recoverFailedShadowIndexLock } from './shadowGitLock';
import { cleanStaleTmpPacksInDir, destroyShadowRepoByName, quickPackBytes, runShadowGc } from './shadowGitGc';
import {
  readSnapshotPairReadOnly,
  type ReadOnlySnapshotPairOpts,
  type ReadOnlySnapshotPairResult,
} from './shadowGitReadOnly';
import {
  assessShadowRootByBfs,
  buildShadowGitEnv,
  DEFAULT_MAX_FILE_BYTES,
  isCurrentlyShadowSkippedOnDisk,
  isShadowBinarySkippedRel as isShadowBinarySkippedRelImpl,
  shadowRepoNameFor,
  SkippedPathsStore,
  stageShadowChanges,
  type ShadowAddLockResult,
} from './shadowGitStaging';

const execFileAsync = promisify(execFile);

/** 影子 git 全局子进程并发上限（置于 per-root lock 内部，绝不包裹 lock，避免死锁与 NTFS/杀软风暴）。 */
const SHADOW_GIT_CONCURRENCY = 4;
const shadowGitSemaphore = createAsyncSemaphore(SHADOW_GIT_CONCURRENCY);

type GitResult = { code: number; stdout: string; stderr: string; timedOut: boolean };

/** execFile 的失败是否来自 **timeout 杀进程**（而不是 maxBuffer 爆掉）。
 *
 *  Node 在两种情况下都会以 `killed=true, signal='SIGTERM'` 结束子进程：
 *  显式 `timeout` 到期，以及 stdout 超过 `maxBuffer`（此外 maxBuffer 还带
 *  `code='ERR_CHILD_PROCESS_STDIO_MAXBUFFER'`）。二者语义天差地别：
 *  - timeout = **没扫完**（判据不可信 → scan-timeout 保库 + 冷却重试）；
 *  - maxBuffer = 输出太大（本次命令不可用 → 交回 BFS 回退，绝不能死循环重试）。
 *  因此判定必须显式排除 maxBuffer 的 code。 */
export function isTimeoutKill(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; killed?: unknown; signal?: unknown };
  if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return false;
  return e.killed === true && e.signal === 'SIGTERM';
}

export type FileStatus = 'modified' | 'added' | 'deleted';

/** 两树 raw diff 的一条：状态 + 两侧 blob hash（该侧不存在时 null，如新增的 old / 删除的 new）。 */
export type RawDiffEntry = { status: FileStatus; oldHash: string | null; newHash: string | null };

/** raw diff 里「该侧不存在」用全零 hash 表示（长度随 core.abbrev 变，故只认全零）。 */
const NULL_HASH_RE = /^0+$/;

/** 影子 git 操作调用方上下文（随事件落盘，辅助错误与慢操作归因）。 */
export interface ShadowOpContext {
  sessionId?: string;
  caller?: string;
}

/** `showChecked()` 的三态结果：严格区分「树中确无此文件」与「快照树/对象损坏或 git 异常」。 */
export type ShowCheckedResult =
  | { status: 'ok'; content: string }
  | { status: 'missing'; content: null }
  | { status: 'error'; content: null; error: string };

/** numstat 内部形态：binary 供 EOL 过滤判据使用（对外投影时只暴露增删数）。 */
type NumstatEntry = { adds: number; dels: number; binary: boolean };

/** `checkIgnored` / `checkIgnoredAtTree` 的三态结果：严格区分「命中忽略」「确认未忽略」与「探测失败/不可判定（fail-closed）」。 */
export type IgnoreCheckState = 'ignored' | 'not-ignored' | 'unknown';

export interface CheckIgnoredResult {
  /** 探测是否正常完成（exit 0 或真实 exit 1 且无异常/超时/信号）。 */
  ok: boolean;
  /** 明确命中忽略规则的路径集合（保留调用方入参形态）。 */
  ignored: Set<string>;
  /** 每个入参 rel 对应的三态结果（非法路径或失败一律为 'unknown'）。 */
  states: Map<string, IgnoreCheckState>;
}

/** `pathsInTree()` 的批量存在性探测结果（区分「树中确无」与「树/命令异常」）。 */
export interface PathsInTreeResult {
  ok: boolean;
  present: Set<string>;
}

/** 影子仓库忽略：用户真实 .git 与常见重目录，避免首次 add 卷入海量文件。 */
const SHADOW_EXCLUDE = ['.git/', 'node_modules/', '.venv/', 'venv/', 'dist/', 'out/', 'build/', 'target/', '.next/'];
const SHADOW_EXCLUDE_SEGMENTS = new Set(SHADOW_EXCLUDE.map((x) => x.replace(/\/+$/, '').toLowerCase()));
/** 影子仓库受控空全局排除文件名：通过 `-c core.excludesFile=<此空文件>` 彻底隔离宿主用户级全局 ignore，
 *  保证影子快照与历史树忽略复核（checkIgnoredAtTree）100% 封闭且可历史重放。 */

function isWinPathFlavor(root?: string): boolean {
  return root ? pathOpsForPaths(root) === win32 : process.platform === 'win32';
}

function shadowRelOf(root: string, abs: string): string {
  const rel = relative(root, abs);
  return isWinPathFlavor(root) ? rel.split('\\').join('/') : rel;
}

function normalizeShadowRel(raw: string, root?: string): string {
  const s = isWinPathFlavor(root) ? raw.replace(/\\/g, '/') : raw;
  return s.replace(/^\.\//, '');
}

function isValidShadowRel(clean: string): boolean {
  return !isAbsolute(clean) && !/^(?:$|\.$|[A-Za-z]:\/)|(?:^|\/)\.\.(?:\/|$)|\0/.test(clean);
}

type LsTreeEntry = { mode: string; type: string; sha: string; path: string };

function parseLsTreeEntries(stdout: string): LsTreeEntry[] {
  const out: LsTreeEntry[] = [];
  for (const rec of stdout.split('\0')) {
    const m = /^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(rec);
    if (m) out.push({ mode: m[1]!, type: m[2]!, sha: m[3]!, path: m[4]! });
  }
  return out;
}

function makeUnknownIgnoreResult(rels: readonly string[]): CheckIgnoredResult {
  return { ok: false, ignored: new Set(), states: new Map(rels.map((r) => [r, 'unknown'])) };
}

function groupShadowRels(
  rels: readonly string[],
  root: string,
  strictInvalid: boolean,
): { ok: boolean; valid: string[]; rawByClean: Map<string, string[]> } {
  const valid: string[] = [];
  const rawByClean = new Map<string, string[]>();
  for (const raw of rels) {
    const clean = normalizeShadowRel(raw, root);
    if (!isValidShadowRel(clean)) {
      if (strictInvalid) return { ok: false, valid, rawByClean };
      continue;
    }
    const list = rawByClean.get(clean);
    if (list) list.push(raw);
    else {
      rawByClean.set(clean, [raw]);
      valid.push(clean);
    }
  }
  return { ok: true, valid, rawByClean };
}

/** 校验 `root` 下 `rel` 的全部已存在父目录段均不是符号链接（防父目录 symlink 逃逸覆写/误删工作区外文件）。 */
function hasSafeShadowParentChain(root: string, rel: string): boolean {
  if (!isValidShadowRel(rel)) return false;
  const segs = rel.split('/');
  let cur = root;
  for (let i = 0; i < segs.length - 1; i += 1) {
    cur = join(cur, segs[i]!);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
    }
  }
  return true;
}

function writeRevertedBlobSync(
  root: string,
  rel: string,
  abs: string,
  data: Buffer,
  mode: string,
  exclusiveIfAbsent: boolean,
): void {
  if (!hasSafeShadowParentChain(root, rel)) throw new Error('unsafe parent symlink');
  let exists = true;
  let prevMode = 0;
  try {
    const st = lstatSync(abs);
    if (mode === '120000' || st.isSymbolicLink()) rmSync(abs, { force: true });
    else prevMode = st.mode & 0o777;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    exists = false;
  }
  mkdirSync(dirname(abs), { recursive: true });
  if (mode === '120000') {
    symlinkSync(data.toString('utf8'), abs);
    return;
  }
  writeFileSync(abs, data, { flag: !exists && exclusiveIfAbsent ? 'wx' : 'w' });
  if (process.platform !== 'win32' && (mode === '100755' || (prevMode & 0o111) !== 0)) {
    chmodSync(abs, mode === '100755' ? 0o755 : prevMode & ~0o111);
  }
}

/** 路径是否命中影子重目录排除清单（.git / node_modules / dist 等）：命中即彻底不进变更清单。 */
export function isHeavyShadowExcludedRel(rel: string, root?: string): boolean {
  return normalizeShadowRel(rel, root)
    .split('/')
    .some((seg) => SHADOW_EXCLUDE_SEGMENTS.has(seg.toLowerCase()));
}

/** 路径是否命中窄范围非文本媒体/安装包/WAL 过滤（不污染 .gitignore / checkIgnored）。 */
export function isShadowBinarySkippedRel(rel: string, root?: string): boolean {
  return isShadowBinarySkippedRelImpl(rel, normalizeShadowRel, root);
}

const DEFAULT_LIMITS: ShadowGitSettings = {
  maxFiles: 200_000,
  maxBytes: 1 * 1024 ** 3,
  minFreeBytes: 1.5 * 1024 ** 3,
  maxRepoBytes: 1 * 1024 ** 3,
  maxFileBytes: DEFAULT_MAX_FILE_BYTES,
  allowDriveRoot: false,
};

/** 规模扫描总时限：超时按**未判明**处理（scan-timeout），不销毁仓库。 */
const ASSESS_TIMEOUT_MS = 30_000;
/** scan-timeout 后的重试冷却：超时是**瞬时**的（I/O 抖动/机器繁忙），不能像
 *  真超限那样一票否决整个进程生命周期 —— 冷却过后放行重扫一次。 */
const SCAN_TIMEOUT_RETRY_MS = 120_000;
/** 磁盘空闲跳过快照的告警节流（每 root）。 */
const LOW_DISK_WARN_MS = 60_000;
/** 影子仓库体积检测节流（每 root，挂在 snapshot 成功路径上）。 */
const REPO_SIZE_CHECK_MS = 300_000;
/** statfs 结果缓存：回合起止/mark 密集快照点共享一次系统调用。 */
const STATFS_CACHE_MS = 10_000;
/** 普通 git 子命令默认超时（防损坏库 / 网络盘 / 僵尸锁把串行队列永久卡死）。 */
const DEFAULT_GIT_TIMEOUT_MS = 60_000;
/** `git gc --prune=now` 大仓压缩打包上限。 */
const GC_TIMEOUT_MS = 180_000;
/** `git merge-file` 默认超时。 */
const MERGE_TIMEOUT_MS = 30_000;
const VALID_TREE_HASH_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/** git blob 对象 hash（raw bytes 精确口径）：`<algo>("blob " + len + "\0" + bytes)`。
 *
 *  与 `git hash-object --stdin` 完全一致；导出给纯单测锁定「按 afterHash 长度
 *  选算法（40=sha1 / 64=sha256）」的语义，避免把 sha256 仓库硬算成 sha1。 */
export function gitBlobHashHex(bytes: Buffer, algo: 'sha1' | 'sha256'): string {
  const header = Buffer.from(`blob ${bytes.length}\0`, 'utf8');
  return createHash(algo).update(header).update(bytes).digest('hex');
}

/** cwd 是否就是盘符根（E:\ / \\server\share\ / /）——整盘工作区直接拒用影子 git。 */
export function isDriveRoot(root: string): boolean {
  if (!root.trim()) return false;
  const strip = (p: string): string => p.replace(/[\\/]+$/, '').toLowerCase();
  const n = resolve(root);
  return strip(n) !== '' && strip(n) === strip(parse(n).root);
}

export class ShadowGit {
  private readonly base = join(app.getPath('userData'), 'shadow-git');
  /** root → gitdir（已初始化）| null（不可用）。 */
  private readonly ready = new Map<string, Promise<string | null>>();
  /** root → 串行互斥锁（排空即自动回收 Map 条目），避免并发 git 操作抢 index 锁。 */
  private readonly locks = createKeyedMutex<string>();
  /** root → snapshot 单飞合并器（1 个在飞 + 至多 1 个尾沿排队，保证后到调用必拍到自身抵达后的树态）。 */
  private readonly snapshotCoalescer = new SnapshotFlightCoalescer<string | null>();
  /** root → 判拒原因（进程生命周期内缓存；判拒后 ensure 直接返 null）。 */
  private readonly refusals = new Map<string, ShadowRefusal>();
  /** root → scan-timeout 判拒时刻（冷却判据；见 ensure 的瞬时判据分支）。 */
  private readonly scanTimeoutAt = new Map<string, number>();
  /** root → 运行期快照/索引加锁持续失败判拒（瞬时不销毁库，恢复后触发 onRecovered）。 */
  private readonly snapshotRefusals = new Map<string, ShadowRefusal>();
  /** root → 连续无路径限定 add 失败次数（阈值 ≥ 2 或被活锁卡住即置 snapshot-failed）。 */
  private readonly addFailures = new Map<string, number>();
  /** root → 最近一次全量/加锁 diff 阶段失败标记（供 ChangeTracker 判定空 stat 不可信）。 */
  private readonly diffFailedRoots = new Set<string>();
  /** root → 上次低磁盘告警 ts（节流）。 */
  private readonly lowDiskWarnAt = new Map<string, number>();
  /** root → 上次仓库体积检测 ts（节流）。 */
  private readonly repoSizeCheckedAt = new Map<string, number>();
  /** root → 仓库体积检测代次（gc/destroy/destroyRepo 递增，防旧异步 dirSize 回写错拒）。 */
  private readonly repoSizeGen = new Map<string, number>();
  /** gitdir → 已跳过大文件/媒体路径持久化护栏（info/skipped-paths，契约 738 回退防误删）。 */
  private readonly skippedPaths = new SkippedPathsStore();
  /** statfs 缓存（STATFS_CACHE_MS 内共享）。 */
  private statfsCache: { at: number; free: number } | null = null;

  private maxFileBytes(): number {
    const v = this.limits.maxFileBytes;
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : DEFAULT_MAX_FILE_BYTES;
  }

  /** 容量闸门阈值：SessionManager 运行期同步 settings.shadowGit 覆盖。 */
  limits: ShadowGitSettings = { ...DEFAULT_LIMITS };
  /** 判拒回调（每次 ensure 命中拒绝态都触发，公告去重由调用方负责）。 */
  onRefused?: (root: string, refusal: ShadowRefusal) => void;
  /** **恢复**回调：瞬时判拒（scan-timeout）冷却到期、重扫成功后触发。
   *
   *  为什么必须有它：调用方（SessionManager）按 root 记忆「已广播的判拒」并投影给
   *  桌面行条 / 手机 pill，而那份记忆**只写不清**。改动前三个 reason 都是永久判据，
   *  单向记忆自洽；`scan-timeout` 是第一个**瞬时**判据，其文案明确承诺「稍后会自动
   *  重试并恢复」—— 没有这条回调，恢复后提示永不消失，用户被一句不再为真的话
   *  一直挂着（2026-09-29 审核 A1/B3 独立指出）。 */
  onRecovered?: (root: string) => void;

  /** root → 仓库目录名（sha1）；孤儿清扫按目录名反查活引用。 */
  static repoNameFor(root: string): string {
    return shadowRepoNameFor(root);
  }

  private gitdirFor(root: string): string {
    return join(this.base, ShadowGit.repoNameFor(root));
  }

  private lockRepo<T>(repoKey: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.locks.run(repoKey.toLowerCase(), fn, signal);
  }

  /** 判定指定仓库键（sha1(root) 目录名，大小写无关）此刻是否正持有串行锁。 */
  isRepoLocked(repoKey: string): boolean {
    return this.locks.isLocked(repoKey.toLowerCase());
  }

  /** 等待指定仓库键当前串行锁队列排空（供锁忙快返后异步收敛通知使用）。 */
  whenRepoUnlocked(repoKey: string): Promise<void> {
    return this.locks.waitIdle(repoKey.toLowerCase());
  }

  private lock<T>(root: string, fn: () => Promise<T>): Promise<T> {
    return this.lockRepo(ShadowGit.repoNameFor(root), fn);
  }

  private findCanonicalKey(
    keys: ReadonlyMap<string, unknown> | ReadonlySet<string>,
    root: string,
  ): string | undefined {
    if (keys.size === 0) return undefined;
    if (keys.has(root)) return root;
    const canonKey = pathKeyOf(canonicalPathOf(root));
    for (const k of keys.keys()) {
      if (pathKeyOf(canonicalPathOf(k)) === canonKey) return k;
    }
    return undefined;
  }

  private findRefusalEntry(
    map: ReadonlyMap<string, ShadowRefusal>,
    root: string,
  ): { key: string; refusal: ShadowRefusal } | null {
    const key = this.findCanonicalKey(map, root);
    return key !== undefined ? { key, refusal: map.get(key)! } : null;
  }

  hadRecentDiffFailure(root: string): boolean {
    return this.findCanonicalKey(this.diffFailedRoots, root) !== undefined;
  }

  private deleteMatchingKeys(
    target: { delete(k: string): unknown; keys(): Iterable<string> },
    root: string,
    canonKey: string,
  ): string[] {
    const removed: string[] = [];
    for (const k of [...target.keys()]) {
      if (k === root || pathKeyOf(canonicalPathOf(k)) === canonKey) {
        target.delete(k);
        removed.push(k);
      }
    }
    return removed;
  }

  private clearSnapshotFailure(root: string): void {
    if (!(this.addFailures.size + this.diffFailedRoots.size + this.snapshotRefusals.size)) return;
    const canonKey = pathKeyOf(canonicalPathOf(root));
    this.deleteMatchingKeys(this.addFailures, root, canonKey);
    this.deleteMatchingKeys(this.diffFailedRoots, root, canonKey);
    const clearedRefusalKeys = this.deleteMatchingKeys(this.snapshotRefusals, root, canonKey);
    if (clearedRefusalKeys.length > 0 && !this.findRefusalEntry(this.refusals, root)) {
      log.info('changes', 'shadow git snapshot recovered', { root, clearedAliases: clearedRefusalKeys.length });
      for (const k of new Set([root, ...clearedRefusalKeys])) this.onRecovered?.(k);
    }
  }

  private recordAddFailure(root: string, opts: { scoped: boolean; lockBlocked: boolean; stderr: string }): void {
    if (opts.scoped && !opts.lockBlocked) return;
    const count = (this.addFailures.get(root) ?? 0) + 1;
    this.addFailures.set(root, count);
    this.diffFailedRoots.add(root);
    if (opts.lockBlocked || count >= 2) {
      const refusal: ShadowRefusal = { reason: 'snapshot-failed' };
      this.snapshotRefusals.set(root, refusal);
      log.warn('changes', 'shadow git snapshot refused after add failure', {
        root,
        count,
        lockBlocked: opts.lockBlocked,
        error: opts.stderr.slice(0, 200),
      });
      this.onRefused?.(root, refusal);
    }
  }

  private async runAddWithLockRecovery(
    gitdir: string,
    root: string,
    args: string[],
    scoped: boolean,
    stdinInput?: string,
    opts?: { deferFailureRecord?: boolean; deferClearFailure?: boolean },
  ): Promise<ShadowAddLockResult> {
    const execAdd = (): Promise<GitResult> =>
      stdinInput !== undefined ? this.gitWithInput(gitdir, root, args, stdinInput) : this.git(gitdir, root, args);
    const pre = await prepareShadowIndexLock(gitdir, root);
    let add = await execAdd();
    let lockBlocked = pre.blocked;
    if (add.code !== 0) {
      const rec = await recoverFailedShadowIndexLock(gitdir, root, pre.hadLock);
      lockBlocked ||= rec.blocked;
      // 超时被杀的 add -A 若遗留孤儿 index.lock 仍需清理，但不得盲目整趟重跑一次慢操作。
      if (rec.retryable && !add.timedOut) {
        add = await execAdd();
        if (add.code !== 0) {
          const post = await recoverFailedShadowIndexLock(gitdir, root, pre.hadLock);
          lockBlocked ||= post.blocked;
        }
      }
    }
    let failureRecorded = false;
    if (add.code === 0) {
      if (!opts?.deferClearFailure) this.clearSnapshotFailure(root);
    } else if (!opts?.deferFailureRecord || lockBlocked) {
      this.recordAddFailure(root, { scoped, lockBlocked, stderr: add.stderr });
      failureRecorded = true;
    }
    return { ...add, lockBlocked, failureRecorded };
  }

  /** 净化子进程环境变量并固定英文 locale（单一真源见 buildShadowGitEnv）。 */
  private gitEnv(): NodeJS.ProcessEnv {
    return buildShadowGitEnv();
  }

  private emptyExcludesPath(gitdir: string): string {
    return emptyExcludesPathFor(gitdir);
  }

  private ensureEmptyExcludesFileAsync(gitdir: string, requireHead = false): Promise<string> {
    return ensureEmptyExcludesFileAsync(gitdir, requireHead);
  }

  /** 影子仓库的固定坐标 + 机器可读参数（单一真源，text/buffer 通道共用）。 */
  private async gitArgv(gitdir: string, root: string, args: string[], workTree = true): Promise<string[]> {
    const emptyExcl = await this.ensureEmptyExcludesFileAsync(gitdir, true);
    return [
      // 路径输出一律机器可读：调用方另加 -z 走 NUL 记录（不经过 C-style
      // 引号）；quotePath=false 是双保险（-z 下 git 本就不再引号）。
      '-c',
      'core.quotePath=false',
      '-c',
      'core.ignoreStat=false',
      '-c',
      'core.splitIndex=false',
      // 显式固定空 core.excludesFile：隔离用户默认 ~/.gitconfig / ~/.config/git/ignore，
      // 配合 gitEnv() 删除全部 GIT_CONFIG_*，避免不可历史重放的外部忽略源导致基线缺失或误删预存文件。
      '-c',
      `core.excludesFile=${emptyExcl}`,
      // 所有 rel/`.` 都是**字面** pathspec：默认 glob 语义下 `[x].txt`
      // 会同时命中 `x.txt`，scoped diff 会把未 touched 的文件带进本会话。
      '--literal-pathspecs',
      '--git-dir',
      gitdir,
      ...(workTree ? ['--work-tree', root] : []),
      ...args,
    ];
  }

  private async git(
    gitdir: string,
    root: string,
    args: string[],
    opts?: { timeoutMs?: number; workTree?: boolean },
  ): Promise<GitResult> {
    noteMainActivity('git');
    const endInFlight = beginMainInFlight('git');
    const start = perfNow();
    const workTree = opts?.workTree !== false;
    try {
      const argv = await this.gitArgv(gitdir, root, args, workTree);
      const { stdout, stderr } = await shadowGitSemaphore.run(() =>
        execFileAsync('git', argv, {
          cwd: workTree ? root : gitdir,
          env: this.gitEnv(),
          windowsHide: true,
          maxBuffer: 64 * 1024 * 1024,
          timeout: opts?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
        }),
      );
      recordGitCall('shadowGit', args, perfNow() - start, { ok: true });
      return { code: 0, stdout, stderr, timedOut: false };
    } catch (e) {
      const err = e as { code?: unknown; stdout?: string; stderr?: string };
      const timedOut = isTimeoutKill(e);
      recordGitCall('shadowGit', args, perfNow() - start, { ok: false, timedOut });
      // 先留原始 code 再做数值归一化：isTimeoutKill 必须能看见 maxBuffer 的
      // 字符串 code（归一化后它就变成 1，与普通失败不可区分）。
      return {
        code: typeof err.code === 'number' ? err.code : 1,
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? String(e),
        timedOut,
      };
    } finally {
      endInFlight();
    }
  }

  /** 带 stdin 输入的 git 子命令（用于 `--stdin` 批量对象探针，避免巨型 argv）。 */
  private async gitWithInput(
    gitdir: string,
    root: string,
    args: string[],
    input: string,
    opts?: { timeoutMs?: number; workTree?: boolean },
  ): Promise<GitResult> {
    noteMainActivity('git');
    const endInFlight = beginMainInFlight('git');
    const start = perfNow();
    const workTree = opts?.workTree !== false;
    try {
      const argv = await this.gitArgv(gitdir, root, args, workTree);
      return await shadowGitSemaphore.run(
        () =>
          new Promise<GitResult>((resolve, reject) => {
            try {
              const child = execFile(
                'git',
                argv,
                {
                  cwd: workTree ? root : gitdir,
                  env: this.gitEnv(),
                  windowsHide: true,
                  maxBuffer: 64 * 1024 * 1024,
                  timeout: opts?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
                },
                (err, stdout, stderr) => {
                  const rawCode = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : undefined;
                  const timedOut = err ? isTimeoutKill(err) : false;
                  recordGitCall('shadowGit', args, perfNow() - start, { ok: !err, timedOut });
                  resolve({
                    code: err ? (rawCode ?? 1) : 0,
                    stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
                    stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
                    timedOut,
                  });
                },
              );
              child.stdin?.on('error', () => {
                /* 子进程早退关闭管道时吞掉 EPIPE，结果以 execFile 回调为准 */
              });
              child.stdin?.end(input);
            } catch (err) {
              reject(err);
            }
          }),
      );
    } finally {
      endInFlight();
    }
  }

  /** 与 git() 同坐标/同环境的 **原始字节** 通道（showBytes 用）。
   *  不能复用 git()：它按 utf8 解码 stdout，非法 UTF-8 会被替换成 U+FFFD，
   *  而回执校验必须拿到与 git blob 完全一致的字节。 */
  private async gitBuffer(
    gitdir: string,
    root: string,
    args: string[],
    opts?: { timeoutMs?: number },
  ): Promise<{ code: number; stdout: Buffer; stderr: string }> {
    noteMainActivity('git');
    const endInFlight = beginMainInFlight('git');
    const start = perfNow();
    try {
      const argv = await this.gitArgv(gitdir, root, args);
      return await shadowGitSemaphore.run(
        () =>
          new Promise<{ code: number; stdout: Buffer; stderr: string }>((resolve, reject) => {
            try {
              execFile(
                'git',
                argv,
                {
                  cwd: root,
                  env: this.gitEnv(),
                  windowsHide: true,
                  maxBuffer: 64 * 1024 * 1024,
                  encoding: 'buffer',
                  timeout: opts?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
                },
                (err, stdout, stderr) => {
                  const code = err && typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : err ? 1 : 0;
                  recordGitCall('shadowGit', args, perfNow() - start, { ok: !err, timedOut: isTimeoutKill(err) });
                  resolve({
                    code,
                    stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ''),
                    stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? ''),
                  });
                },
              );
            } catch (err) {
              reject(err);
            }
          }),
      );
    } finally {
      endInFlight();
    }
  }

  private ensure(root: string): Promise<string | null> {
    // 拒绝态在 ready 记忆化之外先查（先 O(1) 原键、未命中再按规范化物理键兜底，防 Windows 大小写/斜杠变体反复重扫 too-large）。
    const refusedEntry = this.findRefusalEntry(this.refusals, root);
    if (refusedEntry) {
      const { key: refusedKey, refusal: refused } = refusedEntry;
      // scan-timeout 是**瞬时**判据（没扫完 ≠ 太大）：冷却到期即摘除拒绝态与
      // ready 记忆化，让本次调用重新扫一遍。真超限/drive-root 仍恒拒（它们的
      // 判据由工作树规模决定，不会自己变好；规模真变了由用户重启或改设置触发）。
      if (refused.reason === 'scan-timeout' && Date.now() - (this.scanTimeoutAt.get(refusedKey) ?? 0) > SCAN_TIMEOUT_RETRY_MS) {
        this.refusals.delete(refusedKey);
        this.scanTimeoutAt.delete(refusedKey);
        this.ready.delete(refusedKey);
        this.ready.delete(root);
        log.info('changes', 'shadow git scan-timeout cooldown elapsed; retrying assessment', { root });
        // 通知调用方撤下「暂时不可用」的行条/pill —— 重扫若再失败会照常重新判拒，
        // 故这里先撤后判是安全的（失败即立刻再广播一次判拒，UI 不会漏）。
        for (const k of new Set([refusedKey, root])) this.onRecovered?.(k);
      } else {
        this.onRefused?.(root, refused);
        return Promise.resolve(null);
      }
    }
    let p = this.ready.get(root);
    if (p) return p;
    p = (async () => {
      // 容量闸门：盘根（整盘 cwd）瞬时拒；规模扫描超阈值/超时拒（调用方已持 this.lock(root)，直调 refuseUnlocked 杜绝重入死锁）。
      if (!this.limits.allowDriveRoot && isDriveRoot(root)) {
        await this.refuseUnlocked(root, { reason: 'drive-root' });
        return null;
      }
      // 快速闸：maxFiles<=0 = 明确不放行任何文件，无需先建库再扫（也避免对
      // 盘根跑 ls-files）。必须在 init 之前，否则这里会白建一个马上被 refuse
      // 销毁的影子库。
      if (this.limits.maxFiles <= 0) {
        // 体积未知：不是「工作树 0 字节」，留给展示层用「未统计」占位。
        await this.refuseUnlocked(root, { reason: 'too-large', files: 0 });
        return null;
      }
      const gitdir = this.gitdirFor(root);
      const hadRepo = existsSync(join(gitdir, 'HEAD'));
      if (hadRepo && this.limits.maxRepoBytes > 0) {
        const packBytes = await quickPackBytes(gitdir);
        if (packBytes > this.limits.maxRepoBytes) {
          await this.refuseUnlocked(root, { reason: 'repo-too-large', bytes: packBytes });
          return null;
        }
      }
      try {
        if (!hadRepo) {
          mkdirSync(gitdir, { recursive: true });
          const init = await this.git(gitdir, root, ['init', '-q']);
          if (init.code !== 0) {
            log.warn('changes', 'shadow git init failed — change tracking disabled for this root', {
              root,
              stderr: init.stderr.slice(0, 300),
            });
            return null;
          }
          const configs: Array<[string, string]> = [
            ['core.autocrlf', 'false'],
            ['core.longpaths', 'true'],
            ['core.symlinks', 'true'],
            ['core.fsmonitor', 'false'],
            ['feature.manyFiles', 'true'],
            ['index.version', '4'],
            ['core.untrackedCache', 'true'],
            ['gc.auto', '0'],
          ];
          for (const [k, v] of configs) {
            await this.git(gitdir, root, ['config', k, v]);
          }
        }
        // info/exclude 幂等补写（HEAD 已存在时也写）：规模闸门的 git 可见集
        // 依赖 `ls-files --exclude-standard`，旧版本建的影子库可能缺这个文件
        // 或内容已过期；只在 init 分支写会让老库把 node_modules 等重目录算进去。
        // 刻意不拷贝用户真实 `.git/info/exclude` 并通过 empty-excludes 隔离用户级全局 core.excludesFile，
        // 保持影子仓库与用户 `.git` 及不可历史重放的外部全局忽略源完全隔离；
        // 仅被真实 `.git/info/exclude` 或全局 core.excludesFile 排除的文件保留影子基线与 Diff/安全回退能力，
        // 同时由真实 Git 分类器（sessionGitState）按 `!!` 归入「已忽略」分组。
        try {
          mkdirSync(join(gitdir, 'info'), { recursive: true });
          writeFileSync(join(gitdir, 'info', 'exclude'), SHADOW_EXCLUDE.join('\n') + '\n', 'utf8');
          writeFileSync(this.emptyExcludesPath(gitdir), '', 'utf8');
        } catch {
          /* ignore */
        }
      } catch (err) {
        log.warn('changes', 'shadow git ensure failed — change tracking disabled for this root', { root }, err);
        return null;
      }
      // 规模闸门放在库初始化之后：按 `git ls-files --cached --others
      // --exclude-standard` 的可见集计数（与 `git add -A` 同源、尊重
      // .gitignore / 影子 info/exclude），而不是原始 BFS 文件数。
      const over = await this.assessRoot(root, gitdir);
      if (over) {
        await this.refuseUnlocked(root, over);
        return null;
      }
      return gitdir;
    })();
    if (!this.findRefusalEntry(this.refusals, root)) {
      this.ready.set(root, p);
    }
    return p;
  }

  /** 判拒：记入拒绝表（此后 ensure 直接返 null）。**销毁遗留影子仓库仅限
   *  「该 root 确实不该有影子库」的两种**：drive-root（整盘 cwd）与 too-large
   *  （真超限，整盘塞盘事故的清场路径）；repo-too-large 保库（活会话基线仍可
   *  用），scan-timeout 也保库（见下）。
   *
   *  **scan-timeout 绝不可销毁**：它是「没扫完」，不是「太大」——判据本身不可信，
   *  销毁等于用一次 I/O 抖动抹掉所有会话的 baseline 对象。2026-09-29 事故：
   *  cyberslots 根（10115 文件 / 210MB，远低于 20 万 / 4GiB 两道闸）扫描超 30s
   *  → 被归成 too-large → 整仓销毁（freedBytes 311MB）→ 527 份变更台账里 504 份
   *  的 baselineHash 变成悬空引用 → diffStat 恒 `fatal: bad object` → 赛马审计
   *  摘要恒为「（无文件改动）」→ 审计对空摘要判 FAIL、修复回环空转。 */
  /** 无锁外部入口判拒：获取 repo 锁后在锁内复核 expectedRepoSizeGen，封闭 GC/destroy 后置误拒竞态。 */
  private refuse(root: string, refusal: ShadowRefusal, expectedRepoSizeGen?: number): Promise<void> {
    return this.lock(root, async () => {
      if (expectedRepoSizeGen !== undefined && (this.repoSizeGen.get(root) ?? 0) !== expectedRepoSizeGen) {
        return;
      }
      await this.refuseUnlocked(root, refusal);
    });
  }

  private async refuseUnlocked(root: string, refusal: ShadowRefusal): Promise<void> {
    this.refusals.set(root, refusal);
    if (refusal.reason === 'scan-timeout') this.scanTimeoutAt.set(root, Date.now());
    let freedBytes = 0;
    const destructive = refusal.reason === 'drive-root' || refusal.reason === 'too-large';
    if (destructive) {
      const gitdir = this.gitdirFor(root);
      try {
        if (existsSync(join(gitdir, 'HEAD'))) {
          freedBytes = await dirSize(gitdir);
          this.ready.delete(root);
          this.bumpRepoSizeGen(root);
          this.skippedPaths.evictCache(gitdir);
          await rm(gitdir, { recursive: true, force: true }).catch(() => undefined);
          await access(gitdir).catch(() => undefined);
        }
      } catch {
        /* best effort */
      }
    }
    log.warn('changes', 'shadow git refused for root', {
      root,
      reason: refusal.reason,
      files: refusal.files,
      bytes: refusal.bytes,
      freedBytes,
      // 销毁与否是最要命的语义差别（悬空 baseline 全由它引起）—— 必须留痕可查。
      destroyed: destructive,
    });
    // 判拒是「本 root 从此没有影子快照」的唯一原因：事件面必须能回答「哪天、哪个 root、为什么」。
    shadowEventBus.emitEvent({
      timestamp: Date.now(),
      traceId: generateTraceId(),
      root,
      scope: 'refuse',
      phase: 'assess',
      status: 'warn',
      reason: refusal.reason,
      files: refusal.files,
      bytes: refusal.bytes,
      destroyed: destructive,
    });
    this.onRefused?.(root, refusal);
  }

  /** 该 root 的判拒原因（null = 未拒用；兼容 Windows 大小写/斜杠/realpath 变体）。 */
  refusalReason(root: string): ShadowRefusal | null {
    return (
      this.findRefusalEntry(this.refusals, root)?.refusal ??
      this.findRefusalEntry(this.snapshotRefusals, root)?.refusal ??
      null
    );
  }

  /** 暴露 refusalReason 供 ChangeTracker 调用（用于 baseline 自愈门禁）。 */
  getRefusalReason(root: string): ShadowRefusal | null {
    return this.refusalReason(root);
  }

  /** 隔离预检专用双口径影子状态查询（双向匹配原路径与 realpath，防 symlink 根与规范根间漏报拒用）。 */
  getIsolateShadowStatus(root: string): { refusal: ShadowRefusal | null; diffFailed: boolean } {
    const refusal = this.refusalReason(root);
    let diffFailed = this.diffFailedRoots.has(root);
    if (diffFailed || this.diffFailedRoots.size === 0) {
      return { refusal, diffFailed };
    }
    const canonKey = pathKeyOf(canonicalPathOf(root));
    for (const k of this.diffFailedRoots) {
      if (pathKeyOf(canonicalPathOf(k)) === canonKey) {
        diffFailed = true;
        break;
      }
    }
    return { refusal, diffFailed };
  }

  /**
   * 规模扫描入口：创建**单一** 30s deadline，先按 git 可见集计数；git 不可用
   * 时（非零退出 / 输出超过 maxBuffer）退回旧 BFS，并共享同一 deadline。
   * 超时 = scan-timeout（保库 + 冷却重试），与真超限严格区分。
   */
  private async assessRoot(root: string, gitdir: string): Promise<ShadowRefusal | null> {
    const deadline = Date.now() + ASSESS_TIMEOUT_MS;
    const visible = await this.assessVisibleSet(root, gitdir, deadline);
    if (visible !== 'fallback') return visible;
    return this.assessByBfs(root, deadline);
  }

  /**
   * git 可见集口径的规模扫描（与 `git add -A` 同源）。
   *
   *  `ls-files --cached --others --exclude-standard` = 索引里已有的 + 未跟踪但
   *  不被 .gitignore/影子 info/exclude 忽略的文件。这正是快照实际会纳入的集合：
   *  大工作区里常见的 `node_modules/`、`dist/`、本地缓存等 gitignore 产物不再
   *  被当成「工作树规模」误判 too-large。
   *
   *  - `-z`：NUL 记录，非 ASCII 路径不被引号化；
   *  - Set 去重（--cached 与 --others 理论上不重叠，但索引态异常时可能重复）；
   *  - 尾斜杠条目 = 嵌套仓库 gitlink：按 1 文件 0 字节计；
   *  - 64 条/批 lstat：ENOENT 跳过（扫描期间被删），其它 stat 错误按 0 字节但
   *    仍计 1 文件（宁可多看不可漏看）；
   *  - 超时没有可信的部分结果：返回 scan-timeout 而不是把已解析条数当结论。
   *  - 非零退出返回 'fallback'（**绝不 fail-open**：git 失败时不能当 0 文件放行）。 */
  private async assessVisibleSet(
    root: string,
    gitdir: string,
    deadline: number,
  ): Promise<ShadowRefusal | null | 'fallback'> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { reason: 'scan-timeout', files: 0 };
    const ls = await this.git(gitdir, root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      timeoutMs: Math.max(1, remaining),
    });
    const listed = new Set<string>();
    for (const p of ls.stdout.split('\0')) if (p) listed.add(p);
    if (ls.timedOut) {
      // 没扫完 ≠ 太大：保库 + 冷却重试（files 只作诊断投影）。字节未统计，
      // 不投影假的 bytes=0（展示层会据此显示「未统计」占位）。
      return { reason: 'scan-timeout', files: listed.size };
    }
    if (ls.code !== 0) return 'fallback';
    // 先按纯内存正则剔除被过滤媒体/安装包再触发快速文件数闸门，与 assessByBfs 口径一致。
    const paths = [...listed].filter((p) => !isShadowBinarySkippedRel(p, root));
    if (paths.length > this.limits.maxFiles) {
      // 文件数闸在 lstat 之前命中：字节数未知（同上，不伪造 0 B）。
      return { reason: 'too-large', files: paths.length };
    }
    const maxFile = this.maxFileBytes();
    let files = 0;
    let bytes = 0;
    for (let i = 0; i < paths.length; i += 64) {
      const batch = paths.slice(i, i + 64);
      const sizes = await Promise.all(
        batch.map(async (rel): Promise<number | null> => {
          if (rel.endsWith('/')) return 0; // 嵌套仓库 gitlink
          try {
            const st = await lstat(join(root, rel));
            if (maxFile > 0 && st.isFile() && st.size > maxFile) return null;
            return st.size;
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; // 扫描期间消失
            return 0;
          }
        }),
      );
      for (const s of sizes) {
        if (s === null) continue;
        files++;
        bytes += s;
      }
      if (Date.now() > deadline) return { reason: 'scan-timeout', files, bytes };
      if (files > this.limits.maxFiles) return { reason: 'too-large', files, bytes };
      if (bytes > this.limits.maxBytes) return { reason: 'too-large', files, bytes };
    }
    return null;
  }

  /**
   * 旧 BFS 口径（git 不可用时的兜底）：累计工作树文件数/字节数，超阈值或超时返回判拒原因（null = 放行）。
   * 逻辑下沉至 `shadowGitStaging.ts` 保持单文件体量与分支预算受控。
   */
  private async assessByBfs(root: string, deadline: number): Promise<ShadowRefusal | null> {
    return assessShadowRootByBfs(root, deadline, {
      excludeDirs: SHADOW_EXCLUDE,
      maxFiles: this.limits.maxFiles,
      maxBytes: this.limits.maxBytes,
      maxFileBytes: this.maxFileBytes(),
      normalize: normalizeShadowRel,
    });
  }

  /** userData 所在盘对当前用户可用空闲字节（优先 bavail 排除 Linux ext4 root 保留块；探测失败放行不阻断快照）。 */
  private async freeDiskBytes(fresh = false): Promise<number> {
    const now = Date.now();
    if (!fresh && this.statfsCache && now - this.statfsCache.at < STATFS_CACHE_MS) return this.statfsCache.free;
    const free = await readFreeDiskBytesAsync(app.getPath('userData'));
    if (Number.isFinite(free)) this.statfsCache = { at: now, free };
    return free;
  }

  /** 磁盘空闲地板：低于 minFreeBytes 跳过快照（节流 warn），防影子仓库写爆系统盘。 */
  private async lowOnDisk(root: string): Promise<boolean> {
    if (this.limits.minFreeBytes <= 0) return false;
    const free = await this.freeDiskBytes();
    if (free >= this.limits.minFreeBytes) return false;
    const now = Date.now();
    if (now - (this.lowDiskWarnAt.get(root) ?? 0) > LOW_DISK_WARN_MS) {
      this.lowDiskWarnAt.set(root, now);
      log.warn('changes', 'shadow snapshot skipped: low disk space', {
        root,
        freeBytes: free,
        minFreeBytes: this.limits.minFreeBytes,
      });
    }
    return true;
  }

  /** 仓库体积上限（节流 + fire-and-forget）：超 maxRepoBytes 转拒绝态，后续快照全拒。 */
  private checkRepoSize(root: string, gitdir: string): void {
    if (this.limits.maxRepoBytes <= 0) return;
    const now = Date.now();
    if (now - (this.repoSizeCheckedAt.get(root) ?? 0) < REPO_SIZE_CHECK_MS) return;
    this.repoSizeCheckedAt.set(root, now);
    const gen = this.repoSizeGen.get(root) ?? 0;
    void dirSize(gitdir)
      .then((bytes) => {
        if ((this.repoSizeGen.get(root) ?? 0) !== gen) return;
        if (bytes > this.limits.maxRepoBytes) void this.refuse(root, { reason: 'repo-too-large', bytes }, gen);
      })
      .catch(() => undefined);
  }

  /** 仅按当前磁盘状态判定路径是否正被大文件/媒体过滤冻结（供回退 safety 排除与 external-after-claim 校验）。 */
  checkCurrentlyShadowSkipped(root: string, rels: readonly string[]): Promise<Set<string>> {
    if (rels.length === 0) return Promise.resolve(new Set());
    return isCurrentlyShadowSkippedOnDisk(root, rels, {
      maxFileBytes: this.maxFileBytes(),
      normalize: normalizeShadowRel,
      isValid: isValidShadowRel,
    });
  }

  /**
   * 判定相对路径是否曾因单文件体积上限或纯二进制媒体/安装包过滤被影子快照跳过。
   * 契约 738 回退删盘护栏与契约 737 清单降级共用：文件损坏/截断/非 ENOENT stat 失败均 fail-closed（ok=false）。
   */
  async checkShadowSkipped(root: string, rels: readonly string[]): Promise<{ ok: boolean; skipped: Set<string> }> {
    if (rels.length === 0) return { ok: true, skipped: new Set() };
    return this.lock(root, async () => {
      const gitdir = this.existingGitdir(root);
      if (!gitdir) return { ok: false, skipped: new Set(rels) };
      return this.skippedPaths.check(gitdir, root, rels, {
        maxFileBytes: this.maxFileBytes(),
        normalize: normalizeShadowRel,
        isValid: isValidShadowRel,
        isWinFlavor: isWinPathFlavor(root),
      });
    });
  }

  private async stageChanges(gitdir: string, root: string, paths?: readonly string[]): Promise<GitResult> {
    return stageShadowChanges(
      {
        maxFileBytes: () => this.maxFileBytes(),
        normalizeRel: normalizeShadowRel,
        isValidRel: isValidShadowRel,
        isWinFlavor: isWinPathFlavor,
        hasSafeParentChain: hasSafeShadowParentChain,
        git: (gd, r, args, opts) => this.git(gd, r, args, opts),
        gitWithInput: (gd, r, args, input, opts) => this.gitWithInput(gd, r, args, input, opts),
        runAddWithLockRecovery: (gd, r, args, scoped, stdin, opts) =>
          this.runAddWithLockRecovery(gd, r, args, scoped, stdin, opts),
        clearSnapshotFailure: (r) => this.clearSnapshotFailure(r),
        recordAddFailure: (r, o) => this.recordAddFailure(r, o),
        skippedPaths: this.skippedPaths,
      },
      gitdir,
      root,
      paths,
    );
  }

  /** 快照当前工作树 → tree hash（尊重工作树 .gitignore + 影子 exclude + 单文件体积/纯二进制过滤）。
   *
   *  失败路径（ensure 失败 / 低磁盘跳过 / `add -A` 或 `write-tree` 非零退出）
   *  此前一律 `return null` 且**零留痕** —— 调用方只看到「基线没拍成」，
   *  排查时无从区分「磁盘不够 / git 挂了 / 判拒中」。故每次快照都发一条事件。 */
  snapshot(root: string, ctx?: ShadowOpContext): Promise<string | null> {
    return this.snapshotCoalescer.schedule(ShadowGit.repoNameFor(root), () => this.executeSnapshot(root, ctx));
  }

  private executeSnapshot(root: string, ctx?: ShadowOpContext): Promise<string | null> {
    return this.lock(root, async () => {
      const traceId = generateTraceId();
      const startedAt = Date.now();
      let phase: 'init' | 'add' | 'writeTree' = 'init';
      let error = '';
      let hash: string | null = null;
      const gitdir = await this.ensure(root);
      if (gitdir && !(await this.lowOnDisk(root))) {
        phase = 'add';
        const add = await this.stageChanges(gitdir, root);
        if (add.code === 0) {
          phase = 'writeTree';
          const wt = await this.git(gitdir, root, ['write-tree']);
          hash = wt.code === 0 ? wt.stdout.trim() || null : null;
          if (!hash) error = wt.stderr.slice(0, 300) || 'write-tree returned no hash';
        } else {
          error = add.stderr.slice(0, 300) || 'add -A failed';
        }
      }
      if (hash && gitdir) this.checkRepoSize(root, gitdir);
      shadowEventBus.emitEvent({
        timestamp: Date.now(),
        traceId,
        root,
        scope: 'snapshot',
        phase,
        status: hash ? 'success' : error ? 'error' : 'warn',
        durationMs: Date.now() - startedAt,
        hash: hash ?? undefined,
        error: error || undefined,
        ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...(ctx?.caller ? { caller: ctx.caller } : {}),
      });
      return hash;
    });
  }

  private async stageForDiff(gitdir: string, root: string, paths?: readonly string[]): Promise<GitResult> {
    return this.stageChanges(gitdir, root, paths);
  }

  private diffError(...stages: Array<readonly [string, GitResult]>): string {
    return stages
      .filter(([, result]) => result.code !== 0)
      .map(([stage, result]) => {
        const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
        return `${stage}: ${cutText(detail, 500)}${result.timedOut ? ' (timed out)' : ''}`;
      })
      .join('\n');
  }

  /** 发一条 diff 事件（高频路径：JSONL 侧只落失败/慢样本，全量计数进指标）。 */
  private emitDiff(
    root: string,
    traceId: string,
    phase: 'diffStat' | 'diffNames' | 'diffRaw' | 'diffNumstat' | 'diffPatch' | 'show' | 'merge3' | 'revert',
    baselineHash: string,
    paths: readonly string[] | undefined,
    startedAt: number,
    ok: boolean,
    resultsCount: number,
    error?: string,
    ctx?: ShadowOpContext,
  ): void {
    shadowEventBus.emitEvent({
      timestamp: Date.now(),
      traceId,
      root,
      scope: 'diff',
      phase,
      status: ok ? 'success' : 'error',
      durationMs: Date.now() - startedAt,
      baselineHash: baselineHash.slice(0, 8),
      paths: paths?.length ?? 0,
      resultsCount,
      ok,
      error,
      ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
      ...(ctx?.caller ? { caller: ctx.caller } : {}),
    });
  }

  /** 某快照 tree hash 是否仍可在库中解析。
   *
   *  用途：台账里的 `baselineHash` 是**裸引用**，快照对象可能已被销毁（见
   *  refuse 的 scan-timeout 事故）或被 gc 清掉。悬空基线的后果是**静默**的：
   *  diffStat 恒 `fatal: bad object` → 变更清单恒空 → 赛马审计摘要恒为
   *  「（无文件改动）」。故调用方（ChangeTracker.onTurnStart）需要这个探针来
   *  识别悬空并重拍基线 —— 不探就永远自愈不了。 */
  async hasSnapshot(root: string, hash: string): Promise<boolean> {
    return this.lock(root, async () => {
      const gitdir = await this.ensure(root);
      if (!gitdir) return false;
      const r = await this.git(gitdir, root, ['cat-file', '-e', `${hash}^{tree}`]);
      return r.code === 0;
    });
  }

  /**
   * 深度校验一组 tree hash 的**全对象图连通性**（不仅顶层 tree 存在，内部所有
   * subtree 与 blob 对象均未缺失）。只读操作：库未建时不建仓，直接报告 missing。
   */
  async verifyTreesConnectivity(
    root: string,
    hashes: readonly string[],
  ): Promise<{ ok: boolean; checkedCount: number; missingObjects: string[]; error?: string }> {
    const unique = [...new Set(hashes)].filter((h) => VALID_TREE_HASH_RE.test(h));
    if (unique.length === 0) return { ok: true, checkedCount: 0, missingObjects: [] };
    return this.lock(root, async () => {
      const gitdir = this.gitdirFor(root);
      if (!existsSync(join(gitdir, 'HEAD'))) {
        return { ok: false, checkedCount: unique.length, missingObjects: [], error: 'shadow repo missing' };
      }
      const batchInput = unique.map((h) => `${h}^{tree}\n`).join('');
      const headProbe = await this.gitWithInput(gitdir, root, ['cat-file', '--batch-check'], batchInput);
      const missingObjects: string[] = [];
      const existingTrees: string[] = [];
      const lines = headProbe.stdout.split(/\r?\n/).filter(Boolean);
      for (let i = 0; i < unique.length; i++) {
        const line = lines[i] ?? '';
        if (line.endsWith(' missing') || !line) {
          missingObjects.push(unique[i]!);
        } else {
          existingTrees.push(unique[i]!);
        }
      }
      if (existingTrees.length === 0) {
        return {
          ok: false,
          checkedCount: unique.length,
          missingObjects,
          ...(headProbe.code !== 0 ? { error: cutText(headProbe.stderr.trim() || 'cat-file failed', 300) } : {}),
        };
      }
      const rev = await this.gitWithInput(
        gitdir,
        root,
        ['rev-list', '--objects', '--missing=print', '--stdin'],
        existingTrees.map((h) => `${h}\n`).join(''),
      );
      for (const line of rev.stdout.split(/\r?\n/)) {
        if (line.startsWith('?')) {
          const sha = line.slice(1).trim().split(/\s+/)[0];
          if (sha) missingObjects.push(sha);
        }
      }
      const ok = missingObjects.length === 0 && rev.code === 0 && headProbe.code === 0;
      const error =
        rev.code !== 0
          ? cutText(rev.stderr.trim() || `rev-list exited ${rev.code}`, 300)
          : headProbe.code !== 0
            ? cutText(headProbe.stderr.trim() || `cat-file exited ${headProbe.code}`, 300)
            : undefined;
      return { ok, checkedCount: unique.length, missingObjects, ...(error ? { error } : {}) };
    });
  }

  /**
   * 读取快照内文件正文（**三态可判**）：
   * - `ok`：成功读出正文；
   * - `missing`：快照 tree 本身存在且 `ls-tree` 确认当时无此文件（当时为新建/未创建）；
   * - `error`：ensure 失败、快照 tree 悬空/损坏、blob 丢失或 git 异常（调用方**不得**视为「当时不存在」）。
   */
  async showChecked(root: string, hash: string, abs: string, ctx?: ShadowOpContext): Promise<ShowCheckedResult> {
    const rel = shadowRelOf(root, abs);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      return { status: 'error', content: null, error: 'invalid path outside root' };
    }
    const startedAt = Date.now();
    const traceId = generateTraceId();
    return this.lock(root, async () => {
      const gitdir = await this.ensure(root);
      if (!gitdir) {
        const error = 'shadow git unavailable for root';
        this.emitDiff(root, traceId, 'show', hash, [rel], startedAt, false, 0, error, ctx);
        return { status: 'error', content: null, error };
      }
      const r = await this.git(gitdir, root, ['cat-file', '-p', `${hash}:${rel}`]);
      if (r.code === 0) {
        this.emitDiff(root, traceId, 'show', hash, [rel], startedAt, true, 1, undefined, ctx);
        return { status: 'ok', content: r.stdout };
      }
      const treeProbe = await this.git(gitdir, root, ['cat-file', '-e', `${hash}^{tree}`]);
      if (treeProbe.code !== 0) {
        const error = cutText(treeProbe.stderr.trim() || r.stderr.trim() || 'snapshot tree missing', 300);
        log.warn('changes', 'showChecked failed: snapshot tree unreadable', { root, hash: hash.slice(0, 8), rel, error });
        this.emitDiff(root, traceId, 'show', hash, [rel], startedAt, false, 0, error, ctx);
        return { status: 'error', content: null, error };
      }
      const ls = await this.git(gitdir, root, ['ls-tree', '-z', hash, '--', rel]);
      if (ls.code !== 0) {
        const error = cutText(ls.stderr.trim() || `ls-tree exited ${ls.code}`, 300);
        log.warn('changes', 'showChecked failed: ls-tree failed', { root, hash: hash.slice(0, 8), rel, error });
        this.emitDiff(root, traceId, 'show', hash, [rel], startedAt, false, 0, error, ctx);
        return { status: 'error', content: null, error };
      }
      if (ls.stdout.split('\0').every((entry) => entry === '')) {
        this.emitDiff(root, traceId, 'show', hash, [rel], startedAt, true, 0, undefined, ctx);
        return { status: 'missing', content: null };
      }
      const error = cutText(r.stderr.trim() || 'snapshot blob unreadable', 300);
      log.warn('changes', 'showChecked failed: blob unreadable despite tree entry', {
        root,
        hash: hash.slice(0, 8),
        rel,
        error,
      });
      this.emitDiff(root, traceId, 'show', hash, [rel], startedAt, false, 0, error, ctx);
      return { status: 'error', content: null, error };
    });
  }

  /** 快照里某文件的内容（null = 快照中不存在或读取异常；需区分两者时请用 `showChecked`）。 */
  async show(root: string, hash: string, abs: string, ctx?: ShadowOpContext): Promise<string | null> {
    const res = await this.showChecked(root, hash, abs, ctx);
    return res.status === 'ok' ? res.content : null;
  }

  /** 零副作用只读读取 `(beforeHash, afterHash)` 双侧快照正文（绝不 init/assess/refuse/destroy 影子仓）。 */
  readSnapshotPairReadOnly(
    root: string,
    beforeHash: string,
    afterHash: string,
    abs: string,
    opts: ReadOnlySnapshotPairOpts,
  ): Promise<ReadOnlySnapshotPairResult> {
    return readSnapshotPairReadOnly(
      {
        gitdirFor: (r) => this.gitdirFor(r),
        lockRepo: (repoKey, fn, signal) => this.lockRepo(repoKey, fn, signal),
        normalizeRel: normalizeShadowRel,
        isValidRel: isValidShadowRel,
        isWinFlavor: isWinPathFlavor,
        isBinarySkippedRel: isShadowBinarySkippedRel,
        isTimeoutKill,
        validTreeHashRe: VALID_TREE_HASH_RE,
      },
      root,
      beforeHash,
      afterHash,
      abs,
      opts,
    );
  }

  /** 快照里某文件的**原始字节**（null = 快照中不存在/不可读）。
   *
   *  与 show() 的差别只在解码：回执校验要按 git blob 协议精确计算 hash，
   *  非法 UTF-8 一旦被 `toString('utf8')` 替换成 U+FFFD 就再也无法往返。 */
  async showBytes(root: string, hash: string, abs: string): Promise<Buffer | null> {
    const rel = shadowRelOf(root, abs);
    return this.lock(root, async () => {
      const gitdir = await this.ensure(root);
      if (!gitdir) return null;
      const r = await this.gitBuffer(gitdir, root, ['cat-file', '-p', `${hash}:${rel}`]);
      return r.code === 0 ? r.stdout : null;
    });
  }

  /** 自快照以来的全部变更（相对路径 → 增删/类型）。
   *  paths 给定时只刷新/比对这些路径（posix、相对 root）—— 调用方 ChangeTracker.list
   *  只关心本会话碰过的那几个文件，而整树口径的代价随根规模线性上涨：实测
   *  C:/Users/user/.omp（影子 index 1.39 万文件、影子库 674MB）单次冷缓存
   *  `add -A` + 两次全树 diff ≈ 15s，而该会话 touched 的常见规模是个位数文件。
   *  paths 省略/为空 = 整树口径（原语义；供需要「发现变更」的 undoPreview 等调用方）。 */
  async diffStat(
    root: string,
    hash: string,
    paths?: readonly string[],
    ctx?: ShadowOpContext,
  ): Promise<Map<string, { adds: number; dels: number; status: FileStatus }>> {
    return (await this.diffStatChecked(root, hash, paths, ctx)).changes;
  }

  /** 与 diffStat 同口径，但额外如实回报「本次 git 调用是否可信」。
   *
   *  为什么必须能区分：diffStat 在 ensure 失败 / spawn 错误 / 基线悬空时同样
   *  返回**空 Map**，与「真的已经没有差异」不可区分。修剪类调用方（ChangeTracker
   *  的 touched prune）若把不可信空结果当「与基线一致」，一次 git 抖动就会把
   *  合法变更连同证据永久清账。`ok=false` 时调用方必须罢手。 */
  async diffStatChecked(
    root: string,
    hash: string,
    paths?: readonly string[],
    ctx?: ShadowOpContext,
  ): Promise<{ ok: boolean; changes: Map<string, { adds: number; dels: number; status: FileStatus }> }> {
    const startedAt = Date.now();
    const traceId = generateTraceId();
    return this.lock(root, async () => {
      const out = new Map<string, { adds: number; dels: number; status: FileStatus }>();
      const gitdir = await this.ensure(root);
      if (!gitdir) {
        this.emitDiff(root, traceId, 'diffStat', hash, paths, startedAt, false, 0, 'shadow git unavailable for root', ctx);
        return { ok: false, changes: out };
      }
      // 路径限定时 add 也带同一 pathspec：`-A` 语义下未跟踪的新建文件照常入 index，
      // 但不必为与本次查询无关的文件做整树 stat/哈希（那正是慢的来源）。索引因此
      // 只在这几个路径上保持新鲜 —— 需要全量的调用方各自跑一次整树 add（snapshot/
      // 不带 paths 的 diffStat），口径不变。
      const scoped = !!paths && paths.length > 0;
      const spec = scoped ? [...paths] : ['.'];
      const add = await this.stageForDiff(gitdir, root, paths); // 刷新 index=工作树，纳入新建/删除
      // -z：路径输出机器可读（`STATUS\0path\0`），非 ASCII 路径不再被引号化。
      const nam = await this.git(gitdir, root, [
        'diff',
        '--cached',
        '--name-status',
        '--no-renames',
        '-z',
        hash,
        '--',
        ...spec,
      ]);
      const status = new Map<string, FileStatus>();
      if (nam.code === 0) {
        const tokens = nam.stdout.split('\0');
        for (let i = 0; i + 1 < tokens.length; i += 2) {
          const code = tokens[i]!;
          const file = tokens[i + 1]!;
          if (!code || !file) continue;
          status.set(file, code.startsWith('A') ? 'added' : code.startsWith('D') ? 'deleted' : 'modified');
        }
      }
      // --ignore-cr-at-eol：用户仓库 autocrlf 的 stash/checkout 往返会翻转磁盘行尾，
      // 基线字节精确（core.autocrlf=false）时裸 numstat 把每行都记成增删。flag 后
      // 0/0 的 M 文件即纯行尾翻转。git 2.14+ 支持；不识别（usage 错误）时回退裸命令。
      let num = await this.git(gitdir, root, [
        'diff',
        '--cached',
        '--numstat',
        '--no-renames',
        '-z',
        '--ignore-cr-at-eol',
        hash,
        '--',
        ...spec,
      ]);
      if (num.code !== 0 && /unknown option|unrecogni[sz]ed option|usage:/i.test(num.stderr)) {
        num = await this.git(gitdir, root, ['diff', '--cached', '--numstat', '--no-renames', '-z', hash, '--', ...spec]);
      }
      for (const [file, e] of this.parseNumstat(num.stdout)) {
        const st = status.get(file) ?? 'modified';
        // M + 0/0（非二进制）= 纯行尾/文件末尾换行/mode 翻转，无内容变更 → 不进统计。
        // A/D + 0/0 = 空文件增删（真实文件级变更），二进制（-）照常 —— 都必须保留。
        // 注：T（typechange）在上方 name-status 解析处归并为 modified，极罕见；
        // T+0/0 随 M 一并滤除，接受。
        if (!e.binary && st === 'modified' && e.adds === 0 && e.dels === 0) continue;
        out.set(file, { adds: e.adds, dels: e.dels, status: st });
      }
      // numstat 成功时：name-status 不受 --ignore-cr-at-eol 影响，仍列出 EOL 文件，
      // 照旧补回会以 +0/-0 混进面板 → 只补非 M 条目。
      // numstat 整体失败（基线 hash 损坏、spawn 错误等非 usage 失败，stdout 为空）时：
      // 若照旧收紧，真实 modified 文件会从面板静默消失 → 必须保持旧兜底（可见性优先）。
      const numstatOk = num.code === 0;
      if (!numstatOk)
        log.warn('changes', 'diffStat numstat failed — keep name-status fallback entries visible', {
          stderr: num.stderr.slice(0, 300),
        });
      for (const [file, st] of status)
        if (!out.has(file) && !(numstatOk && st === 'modified'))
          out.set(file, { adds: 0, dels: 0, status: st });
      // 可信判据：index 刷新成功，且至少一条 diff 命令成功。两条都失败 =
      // 基线悬空 / git 不可用 / 命令异常，空 Map 不代表「无差异」。
      const ok = add.code === 0 && (nam.code === 0 || numstatOk);
      const error = ok ? undefined : this.diffError(['add', add], ['name-status', nam], ['numstat', num]);
      this.emitDiff(root, traceId, 'diffStat', hash, paths, startedAt, ok, out.size, error, ctx);
      return { ok, changes: out };
    });
  }

  /**
   * 解析 `git diff --raw -z` 输出：记录形如 `:<meta>\0<path>\0`（成对 NUL
   * token）。调用方一律带 `--no-abbrev`（全长 40 字符）：`core.abbrev=auto`
   * 会随对象数增长自动升位，缩写形态随之变化 —— 台账里落账的 hash 若按缩写
   * 存，跨进程/跨回合比较就会因长度不同而恒不等（回退被永久误拦）。两侧缺失
   * 用全零占位 → 投影为 null。
   *
   *  **必须用 -z**：默认输出对非 ASCII/特殊字符路径做 C-style 引号（`"\346..."`），
   * 与台账的 UTF-8 rel 永不相等 → 文件从 diffNames/统计/afterHash 全链路静默
   * 消失。NUL 记录里路径原样保留（不 trim、不 strip 空白）。
   */
  private parseRawDiff(stdout: string): Map<string, RawDiffEntry> {
    const out = new Map<string, RawDiffEntry>();
    const tokens = stdout.split('\0');
    for (let i = 0; i + 1 < tokens.length; i += 1) {
      const metaTok = tokens[i]!;
      if (!metaTok.startsWith(':')) continue;
      const meta = metaTok.slice(1).split(' ');
      if (meta.length < 5) continue;
      const file = tokens[i + 1]!;
      if (!file) continue;
      const oldHash = meta[2]!;
      const newHash = meta[3]!;
      const code = meta[4]!;
      out.set(file, {
        status: code.startsWith('A') ? 'added' : code.startsWith('D') ? 'deleted' : 'modified',
        oldHash: NULL_HASH_RE.test(oldHash) ? null : oldHash,
        newHash: NULL_HASH_RE.test(newHash) ? null : newHash,
      });
      i += 1; // 消费 path token
    }
    return out;
  }

  /** 解析 `git diff --numstat -z` 输出：NUL 分隔记录（`<adds>\t<dels>\t<path>`；
   *  二进制侧为 `-`）。路径为第二个 TAB 之后的**全部**内容（可含空格/制表符），
   *  不 trim —— 默认非 -z 输出会对非 ASCII 路径加 C-style 引号，导致键永不匹配。 */
  private parseNumstat(stdout: string): Map<string, NumstatEntry> {
    const out = new Map<string, NumstatEntry>();
    for (const rec of stdout.split('\0')) {
      if (!rec) continue;
      const t1 = rec.indexOf('\t');
      if (t1 < 0) continue;
      const t2 = rec.indexOf('\t', t1 + 1);
      if (t2 < 0) continue;
      const a = rec.slice(0, t1);
      const d = rec.slice(t1 + 1, t2);
      const file = rec.slice(t2 + 1);
      if (!file) continue; // --no-renames 下不应出现空路径；renames 记录保守跳过
      const binary = a === '-' || d === '-';
      out.set(file, {
        adds: binary ? 0 : parseInt(a, 10) || 0,
        dels: binary ? 0 : parseInt(d, 10) || 0,
        binary,
      });
    }
    return out;
  }

  /**
   * 两快照树之间的 raw diff：相对路径 → 状态 + 两侧 blob hash。
   * 纯 tree-to-tree（不碰 index/工作树）；需要判别成败时请用 `diffRawBetweenChecked`。
   */
  async diffRawBetween(
    root: string,
    from: string,
    to: string,
    paths?: readonly string[],
    ctx?: ShadowOpContext,
  ): Promise<Map<string, RawDiffEntry>> {
    return (await this.diffRawBetweenChecked(root, from, to, paths, ctx)).changes;
  }

  /** diffRawBetween 的成败可判形态：失败时发 `diffRaw` 错误事件与 warn 日志。 */
  async diffRawBetweenChecked(
    root: string,
    from: string,
    to: string,
    paths?: readonly string[],
    ctx?: ShadowOpContext,
  ): Promise<{ ok: boolean; changes: Map<string, RawDiffEntry> }> {
    const startedAt = Date.now();
    const traceId = generateTraceId();
    return this.lock(root, async () => {
      const empty = new Map<string, RawDiffEntry>();
      const gitdir = await this.ensure(root);
      if (!gitdir) {
        this.emitDiff(root, traceId, 'diffRaw', from, paths, startedAt, false, 0, 'shadow git unavailable for root', ctx);
        return { ok: false, changes: empty };
      }
      const spec = paths && paths.length > 0 ? [...paths] : ['.'];
      // --no-abbrev：落账/比较一律用全长 hash（缩写长度会随 core.abbrev 升位）。
      const r = await this.git(gitdir, root, ['diff', '--raw', '--no-abbrev', '--no-renames', '-z', from, to, '--', ...spec]);
      if (r.code !== 0) {
        const error = cutText(r.stderr.trim() || `diff --raw exited ${r.code}`, 300);
        log.warn('changes', 'diffRawBetween failed', { root, from: from.slice(0, 8), to: to.slice(0, 8), error });
        this.emitDiff(root, traceId, 'diffRaw', from, paths, startedAt, false, 0, error, ctx);
        return { ok: false, changes: empty };
      }
      const changes = this.parseRawDiff(r.stdout);
      this.emitDiff(root, traceId, 'diffRaw', from, paths, startedAt, true, changes.size, undefined, ctx);
      return { ok: true, changes };
    });
  }

  /** 两快照树之间的增删行数（`-w` 可忽略空白差异；`--ignore-cr-at-eol`
   *  可忽略行尾 CR 差异；二进制侧记 0）。失败返回空 Map。
   *  需要区分「成功但无差异」与「调用失败」时用 diffNumstatBetweenChecked。 */
  async diffNumstatBetween(
    root: string,
    from: string,
    to: string,
    paths?: readonly string[],
    opts?: { ignoreWhitespace?: boolean; ignoreCrAtEol?: boolean },
    ctx?: ShadowOpContext,
  ): Promise<Map<string, { adds: number; dels: number }>> {
    return (await this.diffNumstatBetweenChecked(root, from, to, paths, opts, ctx)).changes;
  }

  /** diffNumstatBetween 的**成败可判**形态：`ok=false` = ensure 失败 / 最终 git
   *  命令非零退出（含忽略类标志回退后仍失败）/ 解析抛错。
   *
   *  调用方不得把 `ok=false` 的空表读成「git 成功但无差异」：`git diff -w`
   *  对语义无变化的文件是**整条省略**（不是输出 `0 0`），「缺席 = 零语义变更」
   *  只有在调用本身成功时才成立；否则会把每个文件都臆造成纯格式改动。 */
  async diffNumstatBetweenChecked(
    root: string,
    from: string,
    to: string,
    paths?: readonly string[],
    opts?: { ignoreWhitespace?: boolean; ignoreBlankLines?: boolean; ignoreCrAtEol?: boolean },
    ctx?: ShadowOpContext,
  ): Promise<{ ok: boolean; changes: Map<string, { adds: number; dels: number }> }> {
    const startedAt = Date.now();
    const traceId = generateTraceId();
    return this.lock(root, async () => {
      const out = new Map<string, { adds: number; dels: number }>();
      const gitdir = await this.ensure(root);
      if (!gitdir) {
        this.emitDiff(root, traceId, 'diffNumstat', from, paths, startedAt, false, 0, 'shadow git unavailable for root', ctx);
        return { ok: false, changes: out };
      }
      const args = ['diff', '--numstat', '--no-renames', '-z'];
      if (opts?.ignoreWhitespace) args.push('-w');
      if (opts?.ignoreBlankLines) args.push('--ignore-blank-lines');
      if (opts?.ignoreCrAtEol) args.push('--ignore-cr-at-eol');
      const spec = paths && paths.length > 0 ? [...paths] : ['.'];
      args.push(from, to, '--', ...spec);
      let r = await this.git(gitdir, root, args);
      // 老 git 不识别某个忽略标志（2.14 前的 --ignore-cr-at-eol 等）时，回退必须
      // **只删 stderr 点名的那一个**：它决定了剩余标志是否仍然生效。绝不能按
      // 「累积删除」一次性剥掉全部标志（那会在只缺一个标志的 git 上永久丢掉其它
      // 忽略语义，把语义差异误读成纯格式）。两个新标志都不被试别出来时才退到裸
      // numstat（口径退化为无忽略，而不是整表为空）。
      const ignoreFlags = ['-w', '--ignore-blank-lines', '--ignore-cr-at-eol'];
      const requested = ignoreFlags.filter((f) => args.includes(f));
      const usageFailed =
        r.code !== 0 && /unknown option|unrecogni[sz]ed option|usage:/i.test(r.stderr);
      if (usageFailed && requested.length > 0) {
        let retryArgs: string[] | null = null;
        if (r.stderr.includes('--ignore-cr-at-eol') && args.includes('--ignore-cr-at-eol')) {
          retryArgs = args.filter((a) => a !== '--ignore-cr-at-eol');
        } else if (r.stderr.includes('--ignore-blank-lines') && args.includes('--ignore-blank-lines')) {
          retryArgs = args.filter((a) => a !== '--ignore-blank-lines');
        } else if (requested.some((f) => f !== '-w')) {
          retryArgs = args.filter((a) => !ignoreFlags.includes(a));
        }
        if (retryArgs) r = await this.git(gitdir, root, retryArgs);
      }
      if (r.code !== 0) {
        const error = cutText(r.stderr.trim() || `diff --numstat exited ${r.code}`, 300);
        log.warn('changes', 'diffNumstatBetween failed', { root, from: from.slice(0, 8), to: to.slice(0, 8), error });
        this.emitDiff(root, traceId, 'diffNumstat', from, paths, startedAt, false, 0, error, ctx);
        return { ok: false, changes: out };
      }
      try {
        for (const [file, e] of this.parseNumstat(r.stdout)) out.set(file, { adds: e.adds, dels: e.dels });
      } catch (err) {
        const error = err instanceof Error ? cutText(err.message, 300) : 'parseNumstat failed';
        log.warn('changes', 'diffNumstatBetween parse failed', { root, from: from.slice(0, 8), to: to.slice(0, 8), error });
        this.emitDiff(root, traceId, 'diffNumstat', from, paths, startedAt, false, 0, error, ctx);
        // 解析失败时已有条目来源不可信，整表作废（不可与「成功空表」混同）。
        return { ok: false, changes: new Map<string, { adds: number; dels: number }>() };
      }
      this.emitDiff(root, traceId, 'diffNumstat', from, paths, startedAt, true, out.size, undefined, ctx);
      return { ok: true, changes: out };
    });
  }

  /** 两快照树之间的 unified=0 patch（按相对路径分组；只供「纯格式」行级守卫）。
   *
   *  为什么用 patch 而不是再读两份全文：格式化守卫只关心**改动行**是否仅
   *  首尾空白/空行差异；-U0 只输出变更行，配对成本最低。git 失败/不可用时
   *  `ok=false`（调用方必须保持「未知」，不得据此臆造纯格式）。 */
  async diffPatchBetween(
    root: string,
    from: string,
    to: string,
    paths?: readonly string[],
    ctx?: ShadowOpContext,
  ): Promise<{ ok: boolean; patches: Map<string, string> }> {
    const startedAt = Date.now();
    const traceId = generateTraceId();
    return this.lock(root, async () => {
      const patches = new Map<string, string>();
      const gitdir = await this.ensure(root);
      if (!gitdir) {
        this.emitDiff(root, traceId, 'diffPatch', from, paths, startedAt, false, 0, 'shadow git unavailable for root', ctx);
        return { ok: false, patches };
      }
      const spec = paths && paths.length > 0 ? [...paths] : ['.'];
      const r = await this.git(gitdir, root, [
        'diff',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--unified=0',
        '--no-renames',
        from,
        to,
        '--',
        ...spec,
      ]);
      if (r.code !== 0) {
        const error = cutText(r.stderr.trim() || `diff --unified=0 exited ${r.code}`, 300);
        log.warn('changes', 'diffPatchBetween failed', { root, from: from.slice(0, 8), to: to.slice(0, 8), error });
        this.emitDiff(root, traceId, 'diffPatch', from, paths, startedAt, false, 0, error, ctx);
        return { ok: false, patches };
      }
      let current: { rel: string; lines: string[] } | null = null;
      const flush = (): void => {
        if (current) patches.set(current.rel, current.lines.join('\n'));
        current = null;
      };
      for (const line of r.stdout.split('\n')) {
        if (line.startsWith('diff --git ')) {
          flush();
          continue;
        }
        if (line.startsWith('+++ ')) {
          const p = line.slice(4);
          current = p === '/dev/null' ? current : { rel: p.startsWith('b/') ? p.slice(2) : p, lines: [] };
          continue;
        }
        if (line.startsWith('--- ')) {
          const p = line.slice(4);
          if (!current && p !== '/dev/null') current = { rel: p.startsWith('a/') ? p.slice(2) : p, lines: [] };
          continue;
        }
        if (line.startsWith('\\')) continue; // "\ No newline at end of file"
        current?.lines.push(line);
      }
      flush();
      this.emitDiff(root, traceId, 'diffPatch', from, paths, startedAt, true, patches.size, undefined, ctx);
      return { ok: true, patches };
    });
  }

  /**
   * diffStat 的**详细**形态：额外给出两侧 blob hash（供回退 hash 闸门/精确归因）。
   * 统计口径与 diffStat 完全一致（scoped `add -A` → `--cached --raw` 取状态+hash →
   * `--cached --numstat --ignore-cr-at-eol` 取行数；M+0/0 纯 EOL 过滤 + numstat
   * 失败时保留 name-status 兜底条目）。diffStat 本身保持不变（其他调用方依赖）。
   */
  async diffStatDetailed(
    root: string,
    hash: string,
    paths?: readonly string[],
    ctx?: ShadowOpContext,
  ): Promise<Map<string, { adds: number; dels: number; status: FileStatus; oldHash: string | null; newHash: string | null }>> {
    return (await this.diffStatDetailedChecked(root, hash, paths, ctx)).changes;
  }

  /** diffStatDetailed 的**成败可判**形态（同 diffStatChecked 的语义）：
   *  `ok=false` = 本次 git 调用不可信（ensure/raw/numstat 均失败），空表不能
   *  读成「没有差异」。回退预览的 stale/unknown 判定必须区分这一点。 */
  async diffStatDetailedChecked(
    root: string,
    hash: string,
    paths?: readonly string[],
    ctx?: ShadowOpContext,
  ): Promise<{ ok: boolean; changes: Map<string, { adds: number; dels: number; status: FileStatus; oldHash: string | null; newHash: string | null }> }> {
    const startedAt = Date.now();
    const traceId = generateTraceId();
    return this.lock(root, async () => {
      const out = new Map<
        string,
        { adds: number; dels: number; status: FileStatus; oldHash: string | null; newHash: string | null }
      >();
      const gitdir = await this.ensure(root);
      if (!gitdir) {
        this.emitDiff(root, traceId, 'diffStat', hash, paths, startedAt, false, 0, 'shadow git unavailable for root', ctx);
        return { ok: false, changes: out };
      }
      const scoped = !!paths && paths.length > 0;
      const spec = scoped ? [...paths] : ['.'];
      const add = await this.stageForDiff(gitdir, root, paths);
      // --no-abbrev：台账 lastWriteHash / 回退闸门按全长 hash 落账与比较
      // （缩写长度会随 core.abbrev 升位，跨进程比较会恒不等）。
      const raw = await this.git(gitdir, root, [
        'diff',
        '--cached',
        '--raw',
        '--no-abbrev',
        '--no-renames',
        '-z',
        hash,
        '--',
        ...spec,
      ]);
      const parsed = raw.code === 0 ? this.parseRawDiff(raw.stdout) : new Map<string, RawDiffEntry>();
      let num = await this.git(gitdir, root, [
        'diff',
        '--cached',
        '--numstat',
        '--no-renames',
        '-z',
        '--ignore-cr-at-eol',
        hash,
        '--',
        ...spec,
      ]);
      if (num.code !== 0 && /unknown option|unrecogni[sz]ed option|usage:/i.test(num.stderr)) {
        num = await this.git(gitdir, root, ['diff', '--cached', '--numstat', '--no-renames', '-z', hash, '--', ...spec]);
      }
      for (const [file, e] of this.parseNumstat(num.stdout)) {
        const entry = parsed.get(file) ?? { status: 'modified' as FileStatus, oldHash: null, newHash: null };
        // M + 0/0（非二进制）= 纯行尾/文件末尾换行/mode 翻转，无内容变更 → 不进统计。
        if (!e.binary && entry.status === 'modified' && e.adds === 0 && e.dels === 0) continue;
        out.set(file, { adds: e.adds, dels: e.dels, ...entry });
      }
      // numstat 成功时纯 EOL 的 M 已滤除；numstat 整体失败（基线损坏等）时必须保留
      // 状态条目（可见性优先），与 diffStat 的兜底口径一致。
      const numstatOk = num.code === 0;
      if (!numstatOk)
        log.warn('changes', 'diffStatDetailed numstat failed — keep raw-status fallback entries visible', {
          stderr: num.stderr.slice(0, 300),
        });
      for (const [file, entry] of parsed)
        if (!out.has(file) && !(numstatOk && entry.status === 'modified'))
          out.set(file, { adds: 0, dels: 0, ...entry });
      // 可信判据与 diffStatChecked 同口径：index 刷新成功，且至少一条 diff 命令成功。
      const ok = add.code === 0 && (raw.code === 0 || numstatOk);
      const error = ok ? undefined : this.diffError(['add', add], ['raw', raw], ['numstat', num]);
      this.emitDiff(root, traceId, 'diffStat', hash, paths, startedAt, ok, out.size, error, ctx);
      return { ok, changes: out };
    });
  }

  /** diffNames 的成败可判形态：失败时发 `diffNames` 错误事件与 warn 日志。 */
  async diffNamesChecked(
    root: string,
    from: string,
    to: string,
    ctx?: ShadowOpContext,
  ): Promise<{ ok: boolean; files: string[] }> {
    const startedAt = Date.now();
    const traceId = generateTraceId();
    return this.lock(root, async () => {
      const gitdir = await this.ensure(root);
      if (!gitdir) {
        this.emitDiff(root, traceId, 'diffNames', from, undefined, startedAt, false, 0, 'shadow git unavailable for root', ctx);
        return { ok: false, files: [] };
      }
      const r = await this.git(gitdir, root, ['diff', '--name-only', '--no-renames', '-z', from, to, '--', '.']);
      if (r.code !== 0) {
        const error = cutText(r.stderr.trim() || `diff --name-only exited ${r.code}`, 300);
        log.warn('changes', 'diffNames failed', { root, from: from.slice(0, 8), to: to.slice(0, 8), error });
        this.emitDiff(root, traceId, 'diffNames', from, undefined, startedAt, false, 0, error, ctx);
        return { ok: false, files: [] };
      }
      // -z：NUL 分隔、路径原样（非 ASCII 不再被 C-style 引号化 —— 引号串与台账
      // rel 永不相等，会让回合的 E2 文件在树 diff 里命中失败）。
      const files = r.stdout.split('\0').filter(Boolean);
      this.emitDiff(root, traceId, 'diffNames', from, undefined, startedAt, true, files.length, undefined, ctx);
      return { ok: true, files };
    });
  }

  /** 两个快照树之间发生变化的文件（相对 posix 路径；纯 tree-to-tree，不碰 index/工作树）。 */
  async diffNames(root: string, from: string, to: string, ctx?: ShadowOpContext): Promise<string[]> {
    return (await this.diffNamesChecked(root, from, to, ctx)).files;
  }

  /**
   * 三方合并（git merge-file）：把 base→other 的改动应用到 current 上。
   * 会话级精准回退的用法：current=磁盘现状（含其他会话/手改）、base=本会话
   * 某回合后的内容、other=该回合前的内容 → base→other 即「撤销本会话该回合」，
   * 合并结果 = 撤销本会话改动、保留他人后续改动。
   * conflicts>0 时 content 带冲突标记，调用方**不得写盘**。不走仓库（无需 lock）。
   */
  async merge3(current: string, base: string, other: string): Promise<{ content: string; conflicts: number }> {
    const dir = mkdtempSync(join(tmpdir(), 'cs-merge-'));
    try {
      const cur = join(dir, 'cur');
      const bse = join(dir, 'base');
      const oth = join(dir, 'oth');
      writeFileSync(cur, current, 'utf8');
      writeFileSync(bse, base, 'utf8');
      writeFileSync(oth, other, 'utf8');
      const start = perfNow();
      noteMainActivity('git');
      const endInFlight = beginMainInFlight('git');
      try {
        const { stdout } = await shadowGitSemaphore.run(() =>
          execFileAsync('git', ['merge-file', '-p', cur, bse, oth], {
            env: this.gitEnv(),
            windowsHide: true,
            maxBuffer: 64 * 1024 * 1024,
            timeout: MERGE_TIMEOUT_MS,
          }),
        );
        recordGitCall('shadowGit', ['merge-file'], perfNow() - start, { ok: true });
        return { content: stdout, conflicts: 0 };
      } catch (e) {
        // merge-file 退出码 = 冲突块数（>0）；负数/其他 = 真错误（git 不可用等）向上抛。
        const err = e as { code?: unknown; stdout?: string };
        const code = typeof err.code === 'number' ? err.code : -1;
        recordGitCall('shadowGit', ['merge-file'], perfNow() - start, { ok: code > 0, timedOut: isTimeoutKill(e) });
        if (code > 0) return { content: err.stdout ?? '', conflicts: code };
        throw e;
      } finally {
        endInFlight();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** 回退单文件到快照（不在快照 = 删除该文件）。
   *
   *  **hash 不可解析时必须是 no-op**：快照对象可能已被销毁（见 refuse 的
   *  scan-timeout 事故）/被 gc 清掉，此时 `checkout` 与 `ls-tree` 都以 128
   *  失败且 stdout 为空 —— 旧实现据此判「文件不在快照里」→ rmSync 删掉磁盘上
   *  的用户文件（**数据丢失**，最小仓库实测复现）。故先花一次 cat-file 确认
   *  快照存在，不存在就原样返回。
   *
   *  **返回值**：`true` = 磁盘确实动了（恢复或删除）；`false` = 未动（快照缺失
   *  或命令异常）。调用方必须按它决定是否记「已回退」—— 旧签名返回 void，
   *  调用方无条件 `done = true`，于是 no-op 也被计进 `reverted` 并把文件从台账
   *  摘掉：**没回退却报成功**（2026-09-29 审核 A5/B5 独立指出，与本轮事故同型）。 */
  async revertFile(
    root: string,
    hash: string,
    abs: string,
    ctx?: ShadowOpContext,
    guard?: {
      /** 即将删除 abs 前同步复核（返回 false = 拒绝删盘并返回 false，防异步 TOCTOU 误删外部替换/新建文件）。 */
      canDelete?: () => boolean;
      /** 即将覆盖写入 abs 前同步复核（防异步 TOCTOU 覆盖外部新建或改写的文件）。 */
      canOverwrite?: () => boolean;
    },
  ): Promise<boolean> {
    const rel = shadowRelOf(root, abs);
    const startedAt = Date.now();
    const traceId = generateTraceId();
    return this.lock(root, async () => {
      const fail = (error: string): false => {
        this.emitDiff(root, traceId, 'revert', hash, [rel], startedAt, false, 0, error, ctx);
        return false;
      };
      const gitErr = (stderr: string, fallback: string): string => cutText(stderr.trim() || fallback, 300);
      const errMsg = (err: unknown, fallback: string): string => cutText(err instanceof Error ? err.message : fallback, 300);
      const gitdir = await this.ensure(root);
      if (!gitdir) return fail('shadow git unavailable for root');
      // 快照本体是否还在：不在 = 无从回退，绝不当作「不在快照 = 删除」。
      const known = await this.git(gitdir, root, ['cat-file', '-e', `${hash}^{tree}`]);
      if (known.code !== 0) {
        log.warn('changes', 'revert skipped: snapshot object missing (dangling hash)', { root, hash, rel });
        return fail(gitErr(known.stderr, 'snapshot object missing (dangling hash)'));
      }
      // 先只读解析快照条目与 blob 字节，全部异步结束后再同步复核 guard 并写/删盘（空目标走 wx 独占创建），
      // 彻底消除 git checkout 异步子进程窗口内的覆盖/删盘 TOCTOU 竞态。
      const ls = await this.git(gitdir, root, ['ls-tree', '-z', hash, '--', rel]);
      if (ls.code !== 0) {
        log.warn('changes', 'revert skipped: ls-tree failed, keeping file as-is', { root, hash, rel, code: ls.code });
        return fail(gitErr(ls.stderr, `ls-tree exited ${ls.code}`));
      }
      const entries = parseLsTreeEntries(ls.stdout);
      const entry = entries.find((e) => e.path === rel);
      const supported = entry?.type === 'blob' && ['100644', '100755', '120000'].includes(entry.mode);
      if (entries.length > 0 && !supported) {
        log.warn('changes', 'revert skipped: unsupported tree entry', { root, hash: hash.slice(0, 8), rel });
        return fail('revert skipped: unsupported tree entry');
      }
      try {
        if (entry) {
          const blob = await this.gitBuffer(gitdir, root, ['cat-file', 'blob', entry.sha]);
          if (blob.code !== 0) {
            const error = gitErr(blob.stderr, `cat-file blob exited ${blob.code}`);
            log.warn('changes', 'revert failed: snapshot blob unreadable', { root, hash: hash.slice(0, 8), rel, error });
            return fail(error);
          }
          if (guard?.canOverwrite?.() === false) {
            log.warn('changes', 'revert overwrite aborted by guard', { root, hash: hash.slice(0, 8), rel });
            return fail('revert overwrite aborted by guard');
          }
          writeRevertedBlobSync(root, rel, abs, blob.stdout, entry.mode, Boolean(guard?.canOverwrite));
          this.emitDiff(root, traceId, 'revert', hash, [rel], startedAt, true, 1, undefined, ctx);
          return true;
        }
        if (!hasSafeShadowParentChain(root, rel)) {
          log.warn('changes', 'revert delete aborted: unsafe parent symlink', { root, hash: hash.slice(0, 8), rel });
          return fail('revert delete aborted: unsafe parent symlink');
        }
        if (existsSync(abs)) {
          if (guard?.canDelete?.() === false) {
            log.warn('changes', 'revert delete aborted by guard (identity mismatch or TOCTOU)', { root, hash: hash.slice(0, 8), rel });
            return fail('revert delete aborted by guard (identity mismatch or TOCTOU)');
          }
          rmSync(abs, { force: true });
          this.emitDiff(root, traceId, 'revert', hash, [rel], startedAt, true, 1, undefined, ctx);
          return true;
        }
      } catch (err) {
        const error = errMsg(err, 'revert fs operation failed');
        log.warn('changes', 'revert fs operation failed', { root, hash: hash.slice(0, 8), rel, error });
        return fail(error);
      }
      this.emitDiff(root, traceId, 'revert', hash, [rel], startedAt, true, 0, undefined, ctx);
      return false; // 本就不存在 → 无可回退
    });
  }

  private existingGitdir(root: string): string | null {
    if (this.findRefusalEntry(this.refusals, root)) return null;
    const gitdir = this.gitdirFor(root);
    return existsSync(join(gitdir, 'HEAD')) ? gitdir : null;
  }

  /** 批量探测相对路径在指定快照树 `treeHash` 中是否存在（只读；异常返回 ok=false，绝不伪装成缺失）。 */
  async pathsInTree(root: string, treeHash: string, rels: readonly string[]): Promise<PathsInTreeResult> {
    const present = new Set<string>();
    if (rels.length === 0) return { ok: true, present };
    const grouped = groupShadowRels(rels, root, true);
    if (!grouped.ok) return { ok: false, present };
    const { valid, rawByClean } = grouped;
    return this.lock(root, async () => {
      const gitdir = this.existingGitdir(root);
      if (!gitdir) return { ok: false, present };
      const known = await this.git(gitdir, root, ['cat-file', '-e', `${treeHash}^{tree}`]);
      if (known.code !== 0) return { ok: false, present };
      for (let i = 0; i < valid.length; i += 100) {
        const chunk = valid.slice(i, i + 100);
        const ls = await this.git(gitdir, root, ['ls-tree', '-r', '-z', '--name-only', treeHash, '--', ...chunk]);
        if (ls.code !== 0) return { ok: false, present };
        for (const token of ls.stdout.split('\0').filter(Boolean)) {
          for (const orig of rawByClean.get(token) ?? [token]) present.add(orig);
        }
      }
      return { ok: true, present };
    });
  }

  /** 执行 `git check-ignore --no-index -z --stdin` 并返回严格三态结果（exit 0 / 真实 exit 1 / 失败 unknown）。 */
  private async runCheckIgnore(
    gitdir: string,
    workTree: string,
    rels: readonly string[],
    rootForFlavor: string,
    timeoutMs = 15_000,
  ): Promise<CheckIgnoredResult> {
    const ignored = new Set<string>();
    const states = new Map<string, IgnoreCheckState>(rels.map((raw) => [raw, 'unknown']));
    const { valid, rawByClean } = groupShadowRels(rels, rootForFlavor, false);
    if (valid.length === 0) return { ok: false, ignored, states };
    const emptyExcl = await this.ensureEmptyExcludesFileAsync(gitdir);
    const env: NodeJS.ProcessEnv = { ...this.gitEnv(), GIT_OPTIONAL_LOCKS: '0' };
    const argv = [
      '-c',
      'core.quotePath=false',
      '-c',
      `core.excludesFile=${emptyExcl}`,
      '--git-dir',
      gitdir,
      '--work-tree',
      workTree,
      'check-ignore',
      '--no-index',
      '-z',
      '--stdin',
    ];
    const start = perfNow();
    noteMainActivity('git');
    const endInFlight = beginMainInFlight('git');
    let res: {
      ok: boolean;
      matched: boolean;
      stdout: string;
      stderr: string;
      code: number | string | undefined;
      timedOut: boolean;
    };
    try {
      res = await shadowGitSemaphore.run(
        () =>
          new Promise((resolvePromise, rejectPromise) => {
            try {
              const child = execFile(
                'git',
                argv,
                {
                  cwd: workTree,
                  env,
                  windowsHide: true,
                  maxBuffer: 16 * 1024 * 1024,
                  timeout: timeoutMs,
                },
                (err, stdout, stderr) => {
                  const outText = String(stdout ?? '');
                  const errText = String(stderr ?? '');
                  if (!err) {
                    resolvePromise({ ok: true, matched: true, stdout: outText, stderr: errText, code: 0, timedOut: false });
                    return;
                  }
                  const e = err as { code?: unknown; killed?: unknown; signal?: unknown };
                  const timedOut = isTimeoutKill(err);
                  const isCleanNoMatch =
                    e.code === 1 &&
                    e.killed !== true &&
                    !e.signal &&
                    errText.trim().length === 0;
                  resolvePromise({
                    ok: isCleanNoMatch,
                    matched: false,
                    stdout: outText,
                    stderr: errText,
                    code: ['number', 'string'].includes(typeof e.code) ? (e.code as number | string) : undefined,
                    timedOut,
                  });
                },
              );
              child.stdin?.on('error', () => {
                /* git 早退关闭管道时吞掉 EPIPE，结果以 execFile 回调为准 */
              });
              child.stdin?.end(`${valid.join('\0')}\0`);
            } catch (err) {
              rejectPromise(err);
            }
          }),
      );
    } finally {
      endInFlight();
    }
    recordGitCall('shadowGit', ['check-ignore'], perfNow() - start, { ok: res.ok, timedOut: res.timedOut });
    if (!res.ok) {
      log.warn('changes', 'shadow check-ignore failed (fail-closed unknown)', {
        root: rootForFlavor,
        code: res.code,
        timedOut: res.timedOut,
        stderr: cutText(res.stderr.trim(), 240),
      });
      return { ok: false, ignored, states };
    }
    const matchedTokens = new Set<string>(res.matched ? res.stdout.split('\0').filter(Boolean) : []);
    for (const [clean, originals] of rawByClean) {
      const isHit = matchedTokens.has(clean);
      for (const orig of originals) {
        states.set(orig, isHit ? 'ignored' : 'not-ignored');
        if (isHit) ignored.add(orig);
      }
    }
    return { ok: true, ignored, states };
  }

  /** 只读查询相对路径在当前工作区 `.gitignore` / exclude 下是否被忽略（三态，失败 fail-closed 为 unknown）。
   *  `git check-ignore` 拒绝 `--literal-pathspecs`，故构造不含该参数的 argv，使用 `--no-index`
   *  避免受影子 index 残留影响，并通过 NUL 分隔 stdin 批量传递字面路径，全程 `GIT_OPTIONAL_LOCKS=0`。 */
  async checkIgnored(
    root: string,
    rels: readonly string[],
    opts?: { timeoutMs?: number },
  ): Promise<CheckIgnoredResult> {
    if (rels.length === 0) return { ok: true, ignored: new Set(), states: new Map() };
    return this.lock(root, async () => {
      const gitdir = this.existingGitdir(root);
      if (!gitdir) return makeUnknownIgnoreResult(rels);
      return this.runCheckIgnore(gitdir, root, rels, root, opts?.timeoutMs);
    });
  }

  /** 按历史快照树 `treeHash` 时刻的 `.gitignore` 规则只读求值相对路径是否被忽略（三态，失败 fail-closed）。
   *  用于在「基线时被忽略、会话中被取消忽略或加否定规则」的迁移场景下，防止回退将基线前预存文件误当作新建删除。 */
  async checkIgnoredAtTree(
    root: string,
    treeHash: string,
    rels: readonly string[],
    opts?: { timeoutMs?: number },
  ): Promise<CheckIgnoredResult> {
    if (rels.length === 0) return { ok: true, ignored: new Set(), states: new Map() };
    const ignoreCandidateSet = new Set<string>(['.gitignore']);
    for (const clean of groupShadowRels(rels, root, false).valid) {
      const parts = clean.split('/');
      for (let i = 0; i < parts.length - 1; i += 1) {
        ignoreCandidateSet.add(`${parts.slice(0, i + 1).join('/')}/.gitignore`);
      }
    }
    const ignoreCandidates = [...ignoreCandidateSet];
    return this.lock(root, async () => {
      const gitdir = this.existingGitdir(root);
      if (!gitdir) return makeUnknownIgnoreResult(rels);
      const known = await this.git(gitdir, root, ['cat-file', '-e', `${treeHash}^{tree}`]);
      if (known.code !== 0) return makeUnknownIgnoreResult(rels);
      const blobs: Array<{ rel: string; sha: string }> = [];
      for (let i = 0; i < ignoreCandidates.length; i += 100) {
        const chunk = ignoreCandidates.slice(i, i + 100);
        const ls = await this.git(gitdir, root, ['ls-tree', '-r', '-z', treeHash, '--', ...chunk]);
        if (ls.code !== 0) return makeUnknownIgnoreResult(rels);
        for (const entry of parseLsTreeEntries(ls.stdout)) {
          if (entry.type === 'blob' && ['100644', '100755'].includes(entry.mode)) {
            blobs.push({ rel: entry.path, sha: entry.sha });
          }
        }
      }
      const tmpWorkTree = mkdtempSync(join(tmpdir(), 'cs-shadow-ign-'));
      try {
        for (const blob of blobs) {
          const content = await this.gitBuffer(gitdir, root, ['cat-file', 'blob', blob.sha]);
          if (content.code !== 0) return makeUnknownIgnoreResult(rels);
          const dest = join(tmpWorkTree, ...blob.rel.split('/'));
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, content.stdout);
        }
        return await this.runCheckIgnore(gitdir, tmpWorkTree, rels, root, opts?.timeoutMs);
      } catch (err) {
        log.warn('changes', 'shadow checkIgnoredAtTree failed (fail-closed unknown)', { root, treeHash: treeHash.slice(0, 8) }, err);
        return makeUnknownIgnoreResult(rels);
      } finally {
        try {
          rmSync(tmpWorkTree, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    });
  }

  private bumpRepoSizeGen(root: string): void {
    this.repoSizeGen.set(root, (this.repoSizeGen.get(root) ?? 0) + 1);
  }

  /** 清空某 root 关联的全部内存缓存与运行期失败/判拒态；返回是否清除了任一已广播判拒。 */
  private resetRootMemory(root: string, clearRefusal: boolean): boolean {
    this.ready.delete(root);
    this.addFailures.delete(root);
    this.diffFailedRoots.delete(root);
    this.repoSizeCheckedAt.delete(root);
    this.scanTimeoutAt.delete(root);
    this.lowDiskWarnAt.delete(root);
    this.bumpRepoSizeGen(root);
    const hadSnap = this.snapshotRefusals.delete(root);
    const hadRef = clearRefusal && this.refusals.delete(root);
    return hadSnap || hadRef;
  }

  private collectRootsForRepoName(key: string): string[] {
    const all = [
      ...this.ready.keys(),
      ...this.refusals.keys(),
      ...this.snapshotRefusals.keys(),
      ...this.addFailures.keys(),
      ...this.diffFailedRoots,
      ...this.repoSizeCheckedAt.keys(),
      ...this.scanTimeoutAt.keys(),
    ];
    return [...new Set(all)].filter((r) => ShadowGit.repoNameFor(r) === key);
  }

  /** 会话/工作区清理时删除影子仓库（持 repo 级锁，异步删盘并仅在真实删净后清判拒与广播恢复）。 */
  async destroy(root: string): Promise<void> {
    await this.lock(root, async () => {
      this.bumpRepoSizeGen(root);
      const gitdir = this.gitdirFor(root);
      await rm(gitdir, { recursive: true, force: true }).catch(() => undefined);
      this.skippedPaths.evictCache(gitdir);
      const stillExists = await access(gitdir).then(() => true, () => false);
      if (stillExists) {
        this.ready.delete(root);
        this.bumpRepoSizeGen(root);
        return;
      }
      if (this.resetRootMemory(root, true)) this.onRecovered?.(root);
    });
  }

  // ------------------------------------------------------------ maintenance

  /** 磁盘上现存的影子仓库目录名清单（sha1(root)；无 base 目录 = []）。 */
  async listRepos(): Promise<string[]> {
    try {
      const entries = await readdir(this.base, { withFileTypes: true });
      return entries.filter((e) => e.isDirectory() && /^[0-9a-f]{40}$/i.test(e.name)).map((e) => e.name);
    } catch {
      return [];
    }
  }

  /** 按目录名整仓删除（孤儿/手动清仓用）。无条件持 repo 级锁防冷启动撕裂；删除失败抛出错误不谎报释放字节。 */
  async destroyRepo(name: string, opts?: { beforeRemove?: () => void }): Promise<number> {
    const key = typeof name === 'string' ? name.toLowerCase() : '';
    return destroyShadowRepoByName({
      base: this.base,
      name,
      lockRepo: (rk, fn) => this.lockRepo(rk, fn),
      collectMatchedRoots: () => this.collectRootsForRepoName(key),
      canDestroy: opts?.beforeRemove,
      onBeforeRemove: (r) => this.bumpRepoSizeGen(r),
      evictSkippedPaths: (gd) => this.skippedPaths.evictCache(gd),
      invalidateReady: (r) => {
        this.ready.delete(r);
        this.bumpRepoSizeGen(r);
      },
      resetRootMemory: (r, clearRefusal) => this.resetRootMemory(r, clearRefusal),
      onRecovered: this.onRecovered,
    });
  }

  /** 清陈旧 tmp_pack_*（被打断的 pack 进程残骸；<1 天的视为在途不动）。 */
  async cleanStaleTmpPacks(name: string): Promise<{ removed: number; freedBytes: number }> {
    return cleanStaleTmpPacksInDir(this.base, name);
  }

  /**
   * 安全 gc：纯 `--git-dir` 执行（不依赖工作区目录在磁盘上仍存在），在 `this.lock(root)` 内动态
   * 采集保活集 → 批投影 → 磁盘预检 → `kept === 0` 清僵尸索引 → `gc --prune=now`（详见 `shadowGitGc.ts`）。
   */
  async gc(
    root: string,
    keepHashes: Iterable<string> | (() => Iterable<string>),
    ctx?: ShadowOpContext & {
      canClearEmptyIndex?: () => boolean;
      skipIfUnchanged?: boolean;
    },
    control?: {
      signal?: AbortSignal;
      skipIfBusy?: boolean;
    },
  ): Promise<{ beforeBytes: number; afterBytes: number; skippedLowDisk?: boolean; skippedUnchanged?: boolean; skippedBusy?: boolean } | null> {
    const repoKey = ShadowGit.repoNameFor(root).toLowerCase();
    const run = () => {
      throwIfAborted(control?.signal);
      // 入口即递增代次，防止前序快照的异步 dirSize 在 repack 临时膨胀期回写误报 repo-too-large。
      this.bumpRepoSizeGen(root);
      return runShadowGc(
        {
          gitdirFor: (r) => this.gitdirFor(r),
          minFreeBytes: () => this.limits.minFreeBytes,
          maxRepoBytes: () => this.limits.maxRepoBytes,
          gcTimeoutMs: () => GC_TIMEOUT_MS,
          freeDiskBytes: (fresh) => this.freeDiskBytes(fresh),
          git: (gd, r, args, opts) => this.git(gd, r, args, opts),
          gitWithInput: (gd, r, args, input, opts) => this.gitWithInput(gd, r, args, input, opts),
          clearSkippedPaths: (gd) => this.skippedPaths.clear(gd),
          recoverRepoTooLargeIfBelow: (r, beforeBytes, afterBytes) => {
            this.bumpRepoSizeGen(r);
            if (
              this.refusals.get(r)?.reason === 'repo-too-large' &&
              this.limits.maxRepoBytes > 0 &&
              afterBytes <= this.limits.maxRepoBytes
            ) {
              this.refusals.delete(r);
              this.ready.delete(r);
              log.info('changes', 'shadow git repo-too-large recovered after gc', { root: r, beforeBytes, afterBytes });
              this.onRecovered?.(r);
            }
          },
        },
        root,
        keepHashes,
        ctx,
      );
    };
    if (control?.skipIfBusy) {
      throwIfAborted(control.signal);
      const attempt = await this.locks.tryRunIfIdle(repoKey, run);
      if (!attempt.acquired) {
        return { beforeBytes: 0, afterBytes: 0, skippedBusy: true };
      }
      return attempt.value;
    }
    return this.locks.run(repoKey, run, control?.signal);
  }
}
