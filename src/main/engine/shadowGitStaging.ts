/**
 * shadowGitStaging — 影子 git 统一暂存过滤、跳过路径持久化护栏与临时快照固定表。
 *
 * 从 `shadowGit.ts` / `changeTracker.ts` 拆分，保持单文件体量受控：
 * - `SkippedPathsStore`：持久化 `<gitdir>/info/skipped-paths`（契约 738 回退删盘防误删 + 契约 737 清单降级）；
 * - `stageShadowChanges`：`snapshot()` 与 `stageForDiff()` 共用的统一暂存原语（`ls-files` 增量发现 + `maxFileBytes` / 窄媒体过滤 + 原地冻结零假 D + D/F 与符号链接父链摘除）；
 * - `EphemeralHashPinStore`：保护拍完但尚在 await 途中的新 tree hash，阻断并发 GC 误回收（契约 615）。
 */

import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { ShadowRefusal } from '@shared/types';
import { log } from '../log/logger';
import { writeJsonAtomic } from '../util/atomicFile';
import {
  chunkPathspecs,
  DEFAULT_PATHSPEC_MAX_CHARS,
  fitsSinglePathspec,
  parsePorcelainV1Z,
  PathspecTooLongError,
} from '../util/gitPathspec';
import { pathKeyOf } from '../util/pathFlavor';
import type { InFlightTurnStart, PendingTurn } from './changeTrackerTypes';
import { prepareShadowIndexLock, recoverFailedShadowIndexLock } from './shadowGitLock';

/** root → 影子仓库目录名（40 位小写 sha1；零 Electron 依赖单源实现，ShadowGit 与 ShadowGitGuard 共用）。 */
export function shadowRepoNameFor(root: string): string {
  return createHash('sha1').update(root).digest('hex');
}

const STRIP_GIT_ENV_EXACT = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
  'GIT_TEMPLATE_DIR',
  // 继承的 pathspec 环境变量会导致 `git check-ignore` 直接以 128 拒绝执行或改变 pathspec 语义。
  'GIT_LITERAL_PATHSPECS',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
  // 继承的配置环境变量会覆盖影子仓 core.excludesFile 或注入外部配置，破坏历史规则隔离。
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
]);

/** 净化子进程环境变量并固定英文 locale（LC_ALL=C / LANGUAGE=C，契约 717）。 */
export function buildShadowGitEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...sourceEnv };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (STRIP_GIT_ENV_EXACT.has(upper) || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(upper) || upper === 'LC_ALL' || upper === 'LANGUAGE') {
      delete env[key];
    }
  }
  env.LC_ALL = 'C';
  env.LANGUAGE = 'C';
  return env;
}

/** 被体积闸门或纯二进制媒体/安装包过滤器跳过的路径台账（不写进 info/exclude，不污染契约 737 checkIgnored）。 */
export const SHADOW_SKIPPED_PATHS_NAME = 'skipped-paths';
export const SHADOW_SKIPPED_PATHS_MAX = 10_000;
export const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;

/** 极窄不可文本 diff 的媒体/安装包/SQLite WAL 后缀过滤器（仅作用于前置暂存过滤与 assessVisibleSet，绝不写入 info/exclude）。 */
const SHADOW_BINARY_SKIP_RE =
  /(?:\.(?:mp4|mov|mkv|avi|webm|m4v|wav|flac|aiff|appimage|deb|rpm|dmg|msi|pkg|iso|asar)|\.(?:sqlite3?|db)-(?:wal|shm))$/i;

export interface ShadowStageGitResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ShadowAddLockResult extends ShadowStageGitResult {
  lockBlocked: boolean;
  failureRecorded: boolean;
}

export interface ShadowStageHost {
  maxFileBytes(): number;
  normalizeRel(raw: string, root?: string): string;
  isValidRel(clean: string): boolean;
  isWinFlavor(root?: string): boolean;
  hasSafeParentChain(root: string, rel: string): boolean;
  git(gitdir: string, root: string, args: string[], opts?: { timeoutMs?: number; workTree?: boolean }): Promise<ShadowStageGitResult>;
  gitWithInput(
    gitdir: string,
    root: string,
    args: string[],
    input: string,
    opts?: { timeoutMs?: number; workTree?: boolean },
  ): Promise<ShadowStageGitResult>;
  runAddWithLockRecovery(
    gitdir: string,
    root: string,
    args: string[],
    scoped: boolean,
    stdinInput?: string,
    opts?: { deferFailureRecord?: boolean; deferClearFailure?: boolean },
  ): Promise<ShadowAddLockResult>;
  clearSnapshotFailure(root: string): void;
  recordAddFailure(root: string, opts: { scoped: boolean; lockBlocked: boolean; stderr: string }): void;
  skippedPaths: SkippedPathsStore;
}

export function isShadowBinarySkippedRel(rel: string, normalize: (r: string, root?: string) => string, root?: string): boolean {
  return SHADOW_BINARY_SKIP_RE.test(normalize(rel, root));
}

/**
 * git 不可用时的工作树体积兜底评估（BFS 遍历）：跳过影子 exclude 目录、`.git`、symlink 与无权限目录，
 * 并与 `assessVisibleSet` 保持完全一致的单文件上限与窄媒体过滤口径（在 flush 确认未超限、非 ENOENT 后计入文件数）。
 */
export async function assessShadowRootByBfs(
  root: string,
  deadline: number,
  opts: {
    excludeDirs: readonly string[];
    maxFiles: number;
    maxBytes: number;
    maxFileBytes: number;
    normalize: (r: string, root?: string) => string;
  },
): Promise<ShadowRefusal | null> {
  const skip = new Set(opts.excludeDirs.map((x) => x.replace(/\/+$/, '').toLowerCase()));
  skip.add('.git');
  let files = 0;
  let bytes = 0;
  const queue: string[] = [root];
  let batch: string[] = [];
  const flush = async (): Promise<boolean> => {
    if (batch.length === 0) return false;
    const pending = batch;
    batch = [];
    const sizes = await Promise.all(
      pending.map(async (f): Promise<number | null> => {
        try {
          const sz = (await stat(f)).size;
          return opts.maxFileBytes > 0 && sz > opts.maxFileBytes ? null : sz;
        } catch {
          return null;
        }
      }),
    );
    for (const s of sizes) {
      if (s === null) continue;
      files++;
      bytes += s;
    }
    return files > opts.maxFiles || bytes > opts.maxBytes;
  };
  while (queue.length > 0) {
    if (Date.now() > deadline) return { reason: 'scan-timeout', files, bytes };
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!skip.has(e.name.toLowerCase())) queue.push(join(dir, e.name));
      } else if (e.isFile()) {
        if (isShadowBinarySkippedRel(e.name, opts.normalize, root)) continue;
        batch.push(join(dir, e.name));
        if (batch.length >= 64 && (await flush())) return { reason: 'too-large', files, bytes };
      }
    }
  }
  if (await flush()) return { reason: 'too-large', files, bytes };
  return null;
}

/** 仅按当前磁盘状态判定路径是否正被单文件上限或窄媒体过滤跳过（用于识别冻结索引、排除 safety 覆盖与 external-after-claim 校验）。 */
export async function isCurrentlyShadowSkippedOnDisk(
  root: string,
  rels: readonly string[],
  opts: {
    maxFileBytes: number;
    normalize: (r: string, root?: string) => string;
    isValid: (clean: string) => boolean;
  },
): Promise<Set<string>> {
  const skipped = new Set<string>();
  for (let i = 0; i < rels.length; i += 64) {
    const batch = rels.slice(i, i + 64);
    await Promise.all(
      batch.map(async (raw) => {
        const clean = opts.normalize(raw, root);
        if (!opts.isValid(clean)) return;
        try {
          const st = await lstat(join(root, clean));
          if (!st.isFile()) return;
          if (SHADOW_BINARY_SKIP_RE.test(clean) || (opts.maxFileBytes > 0 && st.size > opts.maxFileBytes)) {
            skipped.add(raw);
          }
        } catch {
          /* 磁盘不存在时不再处于超限/媒体冻结态 */
        }
      }),
    );
  }
  return skipped;
}

export class SkippedPathsStore {
  private readonly cache = new Map<string, { paths: Set<string>; truncated: boolean; corrupt: boolean; dirty: boolean }>();
  private readonly evictGen = new Map<string, number>();

  private filePath(gitdir: string): string {
    return join(gitdir, 'info', SHADOW_SKIPPED_PATHS_NAME);
  }

  private async load(gitdir: string): Promise<{ paths: Set<string>; truncated: boolean; corrupt: boolean; dirty: boolean }> {
    const cached = this.cache.get(gitdir);
    if (cached) return cached;
    const gen = this.evictGen.get(gitdir) ?? 0;
    const file = this.filePath(gitdir);
    const commit = (entry: { paths: Set<string>; truncated: boolean; corrupt: boolean; dirty: boolean }) => {
      if ((this.evictGen.get(gitdir) ?? 0) === gen) this.cache.set(gitdir, entry);
      return entry;
    };
    try {
      const text = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
      const raw = JSON.parse(text) as { paths?: unknown; truncated?: unknown };
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.paths)) {
        return commit({ paths: new Set<string>(), truncated: false, corrupt: true, dirty: false });
      }
      const paths = new Set<string>();
      for (const item of raw.paths) {
        if (typeof item !== 'string' || !item) {
          return commit({ paths: new Set<string>(), truncated: false, corrupt: true, dirty: false });
        }
        paths.add(item);
      }
      return commit({ paths, truncated: raw.truncated === true, corrupt: false, dirty: false });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      return commit({ paths: new Set<string>(), truncated: false, corrupt: code !== 'ENOENT', dirty: false });
    }
  }

  async record(
    gitdir: string,
    root: string,
    rels: readonly string[],
    normalize: (r: string, root?: string) => string,
    isValid: (clean: string) => boolean,
    isWinFlavor = false,
  ): Promise<void> {
    // 此前写盘失败置位 dirty 时，即便本轮 rels 为空也必须进入刷盘重试，防重启后丢失契约 738 记录。
    if (rels.length === 0 && !this.cache.get(gitdir)?.dirty) return;
    const entry = await this.load(gitdir);
    if (entry.corrupt) return;
    const seenLower = isWinFlavor ? new Set([...entry.paths].map((p) => p.toLowerCase())) : null;
    let changed = false;
    for (const raw of rels) {
      const clean = normalize(raw, root);
      if (!isValid(clean)) continue;
      if (seenLower ? seenLower.has(clean.toLowerCase()) : entry.paths.has(clean)) continue;
      if (entry.paths.size >= SHADOW_SKIPPED_PATHS_MAX) {
        if (!entry.truncated) {
          entry.truncated = true;
          changed = true;
        }
        break;
      }
      entry.paths.add(clean);
      seenLower?.add(clean.toLowerCase());
      changed = true;
    }
    if (!changed && !entry.dirty) return;
    try {
      await mkdir(join(gitdir, 'info'), { recursive: true });
      await writeJsonAtomic(this.filePath(gitdir), {
        ...(entry.truncated ? { truncated: true } : {}),
        paths: [...entry.paths],
      });
      entry.dirty = false;
    } catch (err) {
      entry.dirty = true;
      log.warn('changes', 'shadow skipped-paths persist failed', { gitdir }, err instanceof Error ? err : undefined);
    }
  }

  evictCache(gitdir: string): void {
    this.evictGen.set(gitdir, (this.evictGen.get(gitdir) ?? 0) + 1);
    this.cache.delete(gitdir);
  }

  async clear(gitdir: string): Promise<void> {
    this.evictGen.set(gitdir, (this.evictGen.get(gitdir) ?? 0) + 1);
    this.cache.delete(gitdir);
    try {
      await rm(this.filePath(gitdir), { force: true });
    } catch {
      /* ignore */
    }
  }

  async check(
    gitdir: string,
    root: string,
    rels: readonly string[],
    opts: {
      maxFileBytes: number;
      normalize: (r: string, root?: string) => string;
      isValid: (clean: string) => boolean;
      isWinFlavor: boolean;
    },
  ): Promise<{ ok: boolean; skipped: Set<string> }> {
    const skipped = new Set<string>();
    const entry = await this.load(gitdir);
    if (entry.corrupt || entry.truncated) {
      return { ok: false, skipped: new Set(rels) };
    }
    const lowerSet = opts.isWinFlavor ? new Set([...entry.paths].map((p) => p.toLowerCase())) : null;
    let ok = true;
    for (const raw of rels) {
      const clean = opts.normalize(raw, root);
      if (!opts.isValid(clean)) {
        ok = false;
        skipped.add(raw);
        continue;
      }
      if (
        (lowerSet ? lowerSet.has(clean.toLowerCase()) : entry.paths.has(clean)) ||
        SHADOW_BINARY_SKIP_RE.test(clean)
      ) {
        skipped.add(raw);
        continue;
      }
      if (opts.maxFileBytes > 0) {
        try {
          const st = await lstat(join(root, clean));
          if (st.isFile() && st.size > opts.maxFileBytes) skipped.add(raw);
        } catch (e) {
          if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            ok = false;
            skipped.add(raw);
          }
        }
      }
    }
    return { ok, skipped };
  }
}

async function classifyStageCandidates(
  host: ShadowStageHost,
  root: string,
  candidates: readonly string[],
): Promise<{
  okPaths: string[];
  skippedRels: string[];
  dfDirPaths: string[];
  symlinkEvictPaths: string[];
  statErrors: string[];
}> {
  const okPaths: string[] = [];
  const skippedRels: string[] = [];
  const dfDirPaths: string[] = [];
  const symlinkEvictPaths: string[] = [];
  const statErrors: string[] = [];
  const maxFile = host.maxFileBytes();
  for (let i = 0; i < candidates.length; i += 64) {
    const batch = candidates.slice(i, i + 64);
    const results = await Promise.all(
      batch.map(async (raw): Promise<{ kind: 'ok' | 'skip' | 'df' | 'sym-evict' | 'drop' | 'err'; rel: string; msg?: string }> => {
        if (raw.endsWith('/')) return { kind: 'drop', rel: raw };
        const clean = host.normalizeRel(raw, root);
        if (!host.isValidRel(clean)) return { kind: 'drop', rel: raw };
        if (!host.hasSafeParentChain(root, clean)) return { kind: 'sym-evict', rel: clean };
        try {
          const st = await lstat(join(root, clean));
          if (st.isDirectory()) return { kind: 'df', rel: clean };
          // 仅对磁盘现存普通文件做媒体后缀与单文件体积过滤（与 isCurrentlyShadowSkippedOnDisk/BFS 同口径；symlink 仅存目标路径文本，已真删盘的历史跟踪文件走 ENOENT→ok 正常出栈）。
          if (st.isFile() && SHADOW_BINARY_SKIP_RE.test(clean)) return { kind: 'skip', rel: clean };
          if (maxFile > 0 && st.isFile() && st.size > maxFile) return { kind: 'skip', rel: clean };
          return { kind: 'ok', rel: clean };
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'ok', rel: clean };
          return { kind: 'err', rel: clean, msg: `${clean}: ${code ?? (err instanceof Error ? err.message : String(err))}` };
        }
      }),
    );
    for (const r of results) {
      if (r.kind === 'ok') okPaths.push(r.rel);
      else if (r.kind === 'skip') skippedRels.push(r.rel);
      else if (r.kind === 'df') dfDirPaths.push(r.rel);
      else if (r.kind === 'sym-evict') symlinkEvictPaths.push(r.rel);
      else if (r.kind === 'err') statErrors.push(r.msg ?? r.rel);
    }
  }
  return { okPaths, skippedRels, dfDirPaths, symlinkEvictPaths, statErrors };
}

async function removeIndexEntries(
  host: ShadowStageHost,
  gitdir: string,
  root: string,
  rels: readonly string[],
  scoped: boolean,
): Promise<ShadowStageGitResult> {
  if (rels.length === 0) return { code: 0, stdout: '', stderr: '', timedOut: false };
  const pre = prepareShadowIndexLock(gitdir, root);
  let res = await host.gitWithInput(
    gitdir,
    root,
    ['update-index', '--force-remove', '-z', '--stdin'],
    `${rels.join('\0')}\0`,
    { workTree: false },
  );
  let lockBlocked = pre.blocked;
  if (res.code !== 0) {
    const rec = recoverFailedShadowIndexLock(gitdir, root, pre.hadLock);
    lockBlocked ||= rec.blocked;
    if (rec.retryable && !res.timedOut) {
      res = await host.gitWithInput(
        gitdir,
        root,
        ['update-index', '--force-remove', '-z', '--stdin'],
        `${rels.join('\0')}\0`,
        { workTree: false },
      );
      if (res.code !== 0) lockBlocked ||= recoverFailedShadowIndexLock(gitdir, root, pre.hadLock).blocked;
    }
  }
  if (res.code !== 0) {
    host.recordAddFailure(root, { scoped, lockBlocked, stderr: res.stderr || 'update-index --force-remove failed' });
  }
  return res;
}

const PATHSPEC_ARGV_LIMIT_ERR = 'pathspec exceeds argv limit';

async function stageFilteredPaths(
  host: ShadowStageHost,
  gitdir: string,
  root: string,
  okPaths: readonly string[],
  scoped: boolean,
  deferFailureRecord = false,
): Promise<ShadowAddLockResult> {
  if (okPaths.length === 0) return { code: 0, stdout: '', stderr: '', timedOut: false, lockBlocked: false, failureRecorded: false };
  // 首探一律延迟记失败与延迟清错，防 git <2.25 报 unknown option 误计失败，也防分片循环中途清零 addFailures。
  let add = await host.runAddWithLockRecovery(
    gitdir,
    root,
    ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'],
    scoped,
    `${okPaths.join('\0')}\0`,
    { deferFailureRecord: true, deferClearFailure: true },
  );
  if (add.code !== 0 && /unknown option|unrecogni[sz]ed option|usage:/i.test(add.stderr)) {
    const addPrefix = ['add', '-A', '--'];
    const prefixCost = addPrefix.reduce((sum, arg) => sum + arg.length + 3, 0);
    let chunks: string[][];
    const oversizedPaths: string[] = [];
    try {
      chunks = chunkPathspecs(okPaths, { prefixArgs: addPrefix });
    } catch (err) {
      if (!(err instanceof PathspecTooLongError)) throw err;
      // 仅把满足单路径与整批预算的正常路径分片送入 argv；超限路径显式失败记录，绝不透传 argv。
      const validPaths: string[] = [];
      for (const p of okPaths) {
        if (fitsSinglePathspec(p) && prefixCost + p.length + 3 <= DEFAULT_PATHSPEC_MAX_CHARS) {
          validPaths.push(p);
        } else {
          oversizedPaths.push(p);
        }
      }
      chunks = validPaths.length > 0 ? chunkPathspecs(validPaths, { prefixArgs: addPrefix }) : [];
    }
    let chunkFailed = false;
    for (const chunk of chunks) {
      add = await host.runAddWithLockRecovery(
        gitdir,
        root,
        [...addPrefix, ...chunk],
        scoped,
        undefined,
        { deferFailureRecord: true, deferClearFailure: true },
      );
      if (add.code !== 0) {
        chunkFailed = true;
        break;
      }
    }
    if (!chunkFailed && oversizedPaths.length > 0) {
      const maxLen = Math.max(...oversizedPaths.map((p) => p.length));
      log.warn('changes', 'legacy git add rejected oversized pathspecs', {
        root,
        scoped,
        count: oversizedPaths.length,
        maxLen,
      });
      add = {
        code: 1,
        stdout: '',
        stderr: `${PATHSPEC_ARGV_LIMIT_ERR} (${oversizedPaths.length} oversized path(s), maxLen=${maxLen})`,
        timedOut: false,
        lockBlocked: false,
        failureRecorded: false,
      };
    }
  }
  if (add.code === 0) {
    host.clearSnapshotFailure(root);
    return add;
  }
  if (!deferFailureRecord && !add.failureRecorded) {
    host.recordAddFailure(root, { scoped, lockBlocked: add.lockBlocked, stderr: add.stderr });
    return { ...add, failureRecorded: true };
  }
  return add;
}

/** 统一工作树暂存（snapshot 与 stageForDiff 共用）。 */
export async function stageShadowChanges(
  host: ShadowStageHost,
  gitdir: string,
  root: string,
  paths?: readonly string[],
): Promise<ShadowStageGitResult> {
  const scoped = !!paths && paths.length > 0;
  const winFlavor = host.isWinFlavor(root);
  if (scoped) {
    const initial = await classifyStageCandidates(host, root, paths);
    if (initial.statErrors.length > 0) {
      return { code: 1, stdout: '', stderr: `lstat failed: ${initial.statErrors[0]}`, timedOut: false };
    }
    const okPaths = [...initial.okPaths];
    const skippedRels = [...initial.skippedRels];
    let pendingDirs = [...initial.dfDirPaths];
    let pendingEvicts = [...initial.dfDirPaths, ...initial.symlinkEvictPaths];
    for (let depth = 0; depth < 4 && (pendingDirs.length > 0 || pendingEvicts.length > 0); depth += 1) {
      if (pendingEvicts.length > 0) {
        const rmRes = await removeIndexEntries(host, gitdir, root, pendingEvicts, true);
        if (rmRes.code !== 0) return rmRes;
      }
      if (pendingDirs.length === 0) break;
      const nestedLs = await host.git(gitdir, root, [
        'ls-files',
        '--modified',
        '--deleted',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        ...pendingDirs,
      ]);
      if (nestedLs.code !== 0) return nestedLs;
      const uniqueNested = [...new Set(nestedLs.stdout.split('\0').filter(Boolean))];
      if (uniqueNested.length === 0) break;
      const nested = await classifyStageCandidates(host, root, uniqueNested);
      if (nested.statErrors.length > 0) {
        return { code: 1, stdout: '', stderr: `lstat failed: ${nested.statErrors[0]}`, timedOut: false };
      }
      okPaths.push(...nested.okPaths);
      skippedRels.push(...nested.skippedRels);
      pendingDirs = nested.dfDirPaths;
      pendingEvicts = [...nested.dfDirPaths, ...nested.symlinkEvictPaths];
    }
    await host.skippedPaths.record(gitdir, root, skippedRels, host.normalizeRel, host.isValidRel, winFlavor);
    if (okPaths.length === 0) return { code: 0, stdout: '', stderr: '', timedOut: false };
    const add = await stageFilteredPaths(host, gitdir, root, okPaths, true);
    if (add.code === 0 || add.timedOut || add.lockBlocked || add.stderr.startsWith(PATHSPEC_ARGV_LIMIT_ERR)) return add;
    const retryPaths: string[] = [];
    for (const path of okPaths) {
      if (!fitsSinglePathspec(path)) {
        retryPaths.push(path);
        continue;
      }
      const status = await host.git(gitdir, root, [
        'status',
        '--ignored',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--no-renames',
        '--',
        path,
      ]);
      const hasRaw = status.stdout.split('\0').some(Boolean);
      const records = parsePorcelainV1Z(status.stdout);
      if (status.code === 0 && (!hasRaw || (records.length > 0 && records.every((rec) => rec.xy === '!!')))) continue;
      retryPaths.push(path);
    }
    if (retryPaths.length === okPaths.length) return add;
    if (retryPaths.length === 0) return { ...add, code: 0, stderr: '' };
    return stageFilteredPaths(host, gitdir, root, retryPaths, true);
  }

  const checkCleanLock = (hadLock: boolean): ShadowStageGitResult | null => {
    if (!hadLock) return null;
    const rec = recoverFailedShadowIndexLock(gitdir, root, true);
    if (!rec.blocked) return null;
    const blockedRes: ShadowStageGitResult = { code: 1, stdout: '', stderr: 'index.lock blocked', timedOut: false };
    host.recordAddFailure(root, { scoped: false, lockBlocked: true, stderr: blockedRes.stderr });
    return blockedRes;
  };

  const runUnscopedOnce = async (
    deferFailureRecord: boolean,
  ): Promise<{ result: ShadowStageGitResult; unmatchedRetryable: boolean; deferredFailure: boolean; lockBlocked: boolean }> => {
    const pre = prepareShadowIndexLock(gitdir, root);
    const ls = await host.git(gitdir, root, [
      'ls-files',
      '--modified',
      '--deleted',
      '--others',
      '--exclude-standard',
      '-z',
    ]);
    if (ls.code !== 0) {
      const rec = recoverFailedShadowIndexLock(gitdir, root, pre.hadLock);
      host.recordAddFailure(root, { scoped: false, lockBlocked: pre.blocked || rec.blocked, stderr: ls.stderr });
      return { result: ls, unmatchedRetryable: false, deferredFailure: false, lockBlocked: pre.blocked || rec.blocked };
    }
    const candidates = [...new Set(ls.stdout.split('\0').filter(Boolean))];
    if (candidates.length === 0) {
      const blocked = checkCleanLock(pre.hadLock);
      if (blocked) return { result: blocked, unmatchedRetryable: false, deferredFailure: false, lockBlocked: true };
      host.clearSnapshotFailure(root);
      return { result: { code: 0, stdout: '', stderr: '', timedOut: false }, unmatchedRetryable: false, deferredFailure: false, lockBlocked: false };
    }
    const { okPaths, skippedRels, dfDirPaths, symlinkEvictPaths, statErrors } = await classifyStageCandidates(host, root, candidates);
    if (statErrors.length > 0) {
      const res: ShadowStageGitResult = { code: 1, stdout: '', stderr: `lstat failed: ${statErrors[0]}`, timedOut: false };
      host.recordAddFailure(root, { scoped: false, lockBlocked: false, stderr: res.stderr });
      return { result: res, unmatchedRetryable: false, deferredFailure: false, lockBlocked: false };
    }
    if (dfDirPaths.length > 0 || symlinkEvictPaths.length > 0) {
      const rmRes = await removeIndexEntries(host, gitdir, root, [...dfDirPaths, ...symlinkEvictPaths], false);
      if (rmRes.code !== 0) return { result: rmRes, unmatchedRetryable: false, deferredFailure: false, lockBlocked: false };
    }
    if (dfDirPaths.length > 0) {
      const nestedLs = await host.git(gitdir, root, [
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        ...dfDirPaths,
      ]);
      if (nestedLs.code !== 0) {
        host.recordAddFailure(root, { scoped: false, lockBlocked: false, stderr: nestedLs.stderr || 'nested ls-files failed' });
        return { result: nestedLs, unmatchedRetryable: false, deferredFailure: false, lockBlocked: false };
      }
      const nested = await classifyStageCandidates(host, root, [...new Set(nestedLs.stdout.split('\0').filter(Boolean))]);
      if (nested.statErrors.length > 0) {
        const res: ShadowStageGitResult = { code: 1, stdout: '', stderr: `lstat failed: ${nested.statErrors[0]}`, timedOut: false };
        host.recordAddFailure(root, { scoped: false, lockBlocked: false, stderr: res.stderr });
        return { result: res, unmatchedRetryable: false, deferredFailure: false, lockBlocked: false };
      }
      okPaths.push(...nested.okPaths);
      skippedRels.push(...nested.skippedRels);
    }
    await host.skippedPaths.record(gitdir, root, skippedRels, host.normalizeRel, host.isValidRel, winFlavor);
    if (okPaths.length === 0) {
      const blocked = checkCleanLock(pre.hadLock);
      if (blocked) return { result: blocked, unmatchedRetryable: false, deferredFailure: false, lockBlocked: true };
      host.clearSnapshotFailure(root);
      return { result: { code: 0, stdout: '', stderr: '', timedOut: false }, unmatchedRetryable: false, deferredFailure: false, lockBlocked: false };
    }
    const add = await stageFilteredPaths(host, gitdir, root, okPaths, false, deferFailureRecord);
    const unmatchedRetryable =
      add.code !== 0 && !add.timedOut && /did not match any files|pathspec .* did not match/i.test(add.stderr);
    return {
      result: add,
      unmatchedRetryable,
      deferredFailure: deferFailureRecord && add.code !== 0 && !unmatchedRetryable && !add.failureRecorded,
      lockBlocked: add.lockBlocked,
    };
  };

  const first = await runUnscopedOnce(true);
  if (first.unmatchedRetryable) return (await runUnscopedOnce(false)).result;
  if (first.deferredFailure) {
    host.recordAddFailure(root, { scoped: false, lockBlocked: first.lockBlocked, stderr: first.result.stderr });
  }
  return first.result;
}

/** 刚拍完但尚在 await 途中未落账的快照 hash 临时固定表 + root 活跃作业探针（契约 615）。 */
export class EphemeralHashPinStore {
  private readonly pins = new Map<string, Map<string, number>>();
  /** 按 root 规范键索引的在途活跃操作租约计数（markPrompt / revert / undoRevert / undoLastRevert / baselineRevert）。 */
  private readonly activeOpsByRoot = new Map<string, number>();
  /** 按 repoName（sha1(root)）索引的在途固定/操作计数，供冷启动 destroyShadowRepo 拦阻在途回退/快照。 */
  private readonly pinsByRepoName = new Map<string, number>();

  /** 登记一个工作区级活跃快照/回退操作租约（同步生效、幂等释放），消除 await snapshot() 微任务窗口内的删仓抢跑。 */
  beginActiveOp(root: string): () => void {
    if (!root) return () => undefined;
    const key = pathKeyOf(root);
    const repoKey = shadowRepoNameFor(root);
    this.activeOpsByRoot.set(key, (this.activeOpsByRoot.get(key) ?? 0) + 1);
    this.pinsByRepoName.set(repoKey, (this.pinsByRepoName.get(repoKey) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const nextRoot = (this.activeOpsByRoot.get(key) ?? 0) - 1;
      if (nextRoot <= 0) this.activeOpsByRoot.delete(key);
      else this.activeOpsByRoot.set(key, nextRoot);
      const nextRepo = (this.pinsByRepoName.get(repoKey) ?? 0) - 1;
      if (nextRepo <= 0) this.pinsByRepoName.delete(repoKey);
      else this.pinsByRepoName.set(repoKey, nextRepo);
    };
  }

  pin(root: string, hash: string | null | undefined): () => void {
    if (!hash) return () => undefined;
    const key = pathKeyOf(root);
    const repoKey = shadowRepoNameFor(root);
    let bag = this.pins.get(key);
    if (!bag) {
      bag = new Map();
      this.pins.set(key, bag);
    }
    bag.set(hash, (bag.get(hash) ?? 0) + 1);
    this.pinsByRepoName.set(repoKey, (this.pinsByRepoName.get(repoKey) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.pins.get(key);
      if (cur) {
        const next = (cur.get(hash) ?? 0) - 1;
        if (next <= 0) cur.delete(hash);
        else cur.set(hash, next);
        if (cur.size === 0) this.pins.delete(key);
      }
      const nextRepo = (this.pinsByRepoName.get(repoKey) ?? 0) - 1;
      if (nextRepo <= 0) this.pinsByRepoName.delete(repoKey);
      else this.pinsByRepoName.set(repoKey, nextRepo);
    };
  }

  valuesForRoot(root: string): Iterable<string> {
    return this.pins.get(pathKeyOf(root))?.keys() ?? [];
  }

  hasActiveTurnWorkForRoot(
    root: string,
    deps: {
      inFlightTurnStarts: ReadonlyMap<string, InFlightTurnStart>;
      closedInFlightStarts: ReadonlyMap<string, InFlightTurnStart[]>;
      pendingTurns: ReadonlyMap<string, PendingTurn>;
      closedPendings: ReadonlyMap<string, PendingTurn[]>;
      scanningPendings: ReadonlyMap<string, PendingTurn[]>;
      rebinds: ReadonlyMap<string, unknown>;
      rebindTargets?: ReadonlyMap<string, ReadonlySet<string>>;
      sessionRoots: ReadonlyMap<string, string>;
      sessionCwdFor?: (id: string) => string | undefined;
    },
  ): boolean {
    const key = pathKeyOf(root);
    if ((this.activeOpsByRoot.get(key) ?? 0) > 0 || (this.pins.get(key)?.size ?? 0) > 0) return true;
    for (const inf of deps.inFlightTurnStarts.values()) {
      if (pathKeyOf(inf.root) === key) return true;
    }
    for (const list of deps.closedInFlightStarts.values()) {
      if (list.some((inf) => pathKeyOf(inf.root) === key)) return true;
    }
    const matchesPendingRoot = (sid: string, p: PendingTurn): boolean => {
      const r = p.root ?? deps.sessionRoots.get(sid) ?? deps.sessionCwdFor?.(sid);
      return r !== undefined && pathKeyOf(r) === key;
    };
    for (const [sid, p] of deps.pendingTurns) {
      if (matchesPendingRoot(sid, p)) return true;
    }
    for (const [sid, list] of deps.closedPendings) {
      if (list.some((p) => matchesPendingRoot(sid, p))) return true;
    }
    for (const [sid, list] of deps.scanningPendings) {
      if (list.some((p) => matchesPendingRoot(sid, p))) return true;
    }
    for (const sid of deps.rebinds.keys()) {
      const targets = deps.rebindTargets?.get(sid);
      if (targets && [...targets].some((r) => pathKeyOf(r) === key)) return true;
      const r = deps.sessionRoots.get(sid) ?? deps.sessionCwdFor?.(sid);
      if (!r || pathKeyOf(r) === key) return true;
    }
    return false;
  }

  /** 在 shadow.lock(root) 内补采同 root 全部在途/待扫回合所属会话的全量保活集（含 marks/turns/lastUndoSafety/baseline，契约 615）。 */
  collectActiveTurnHashesForRoot(
    root: string,
    deps: {
      pendingTurns: ReadonlyMap<string, PendingTurn>;
      closedPendings: ReadonlyMap<string, PendingTurn[]>;
      scanningPendings: ReadonlyMap<string, PendingTurn[]>;
      keepFullForSession: (sid: string) => string[];
      sessionRoots: ReadonlyMap<string, string>;
      sessionCwdFor?: (id: string) => string | undefined;
    },
  ): string[] {
    const key = pathKeyOf(root);
    const out = new Set<string>();
    const activeSids = new Set<string>();
    const checkPending = (sid: string, p: PendingTurn): void => {
      const r = p.root ?? deps.sessionRoots.get(sid) ?? deps.sessionCwdFor?.(sid);
      if (!r || pathKeyOf(r) !== key) return;
      if (p.hash) out.add(p.hash);
      activeSids.add(sid);
    };
    for (const [sid, p] of deps.pendingTurns) checkPending(sid, p);
    for (const [sid, list] of deps.closedPendings) for (const p of list) checkPending(sid, p);
    for (const [sid, list] of deps.scanningPendings) for (const p of list) checkPending(sid, p);
    for (const sid of activeSids) {
      for (const h of deps.keepFullForSession(sid)) out.add(h);
    }
    return [...out];
  }

  /** 判断指定 40 位 repo hash 对应的任意工作区是否存在活跃在途回合/回退/换根（供手动清仓前拦阻）。 */
  hasActiveTurnWorkForRepoName(
    repoName: string,
    deps: {
      inFlightTurnStarts: ReadonlyMap<string, InFlightTurnStart>;
      closedInFlightStarts: ReadonlyMap<string, InFlightTurnStart[]>;
      pendingTurns: ReadonlyMap<string, PendingTurn>;
      closedPendings: ReadonlyMap<string, PendingTurn[]>;
      scanningPendings: ReadonlyMap<string, PendingTurn[]>;
      rebinds: ReadonlyMap<string, unknown>;
      rebindTargets?: ReadonlyMap<string, ReadonlySet<string>>;
      sessionRoots: ReadonlyMap<string, string>;
      sessionCwdFor?: (id: string) => string | undefined;
    },
  ): boolean {
    const key = repoName.toLowerCase();
    if ((this.pinsByRepoName.get(key) ?? 0) > 0) return true;
    const candidates = new Set<string>();
    const add = (r: string | undefined): void => {
      if (r && shadowRepoNameFor(r) === key) candidates.add(r);
    };
    for (const r of deps.sessionRoots.values()) add(r);
    for (const inf of deps.inFlightTurnStarts.values()) add(inf.root);
    for (const list of deps.closedInFlightStarts.values()) for (const inf of list) add(inf.root);
    for (const [sid, p] of deps.pendingTurns) add(p.root ?? deps.sessionRoots.get(sid) ?? deps.sessionCwdFor?.(sid));
    for (const [sid, list] of deps.closedPendings) {
      for (const p of list) add(p.root ?? deps.sessionRoots.get(sid) ?? deps.sessionCwdFor?.(sid));
    }
    for (const [sid, list] of deps.scanningPendings) {
      for (const p of list) add(p.root ?? deps.sessionRoots.get(sid) ?? deps.sessionCwdFor?.(sid));
    }
    for (const sid of deps.rebinds.keys()) {
      for (const r of deps.rebindTargets?.get(sid) ?? []) add(r);
      add(deps.sessionRoots.get(sid) ?? deps.sessionCwdFor?.(sid));
    }
    for (const r of candidates) {
      if (this.hasActiveTurnWorkForRoot(r, deps)) return true;
    }
    return false;
  }
}

/**
 * 在 `shadow.lock(root)` 锁内实时采集某工作区的全量 GC 保活 hash 集（契约 615）：
 * 1) 按档位采集外部传入的 `keepSessionIds`（若锁排队期间会话被取消归档并出现在 `liveNowIds` 中，自动升为 `full`）；
 * 2) 补采锁排队期间新建/换根/取消归档且未在 `dropSessionIds` 内的最新活跃会话（全量 `full`）；
 * 3) 补采全部临时固定 hash 与同 root 在途/待扫回合所属会话的全量保活集。
 */
export function collectGcKeepHashesInLock<Mode extends string>(params: {
  root: string;
  keepSessionIds: readonly string[];
  modes?: ReadonlyMap<string, Mode>;
  dropSessionIds?: ReadonlySet<string>;
  liveSessionIdsForRoot?: (root: string) => Iterable<string>;
  keepHashes: (sid: string, mode: Mode | 'full') => Iterable<string>;
  ephemeralPins: EphemeralHashPinStore;
  pendingTurns: ReadonlyMap<string, PendingTurn>;
  closedPendings: ReadonlyMap<string, PendingTurn[]>;
  scanningPendings: ReadonlyMap<string, PendingTurn[]>;
  sessionRoots: ReadonlyMap<string, string>;
  sessionCwdFor?: (id: string) => string | undefined;
}): { hashes: string[]; sessionCount: number } {
  const hashSet = new Set<string>();
  const liveNow = new Set<string>(params.liveSessionIdsForRoot?.(params.root) ?? []);
  const fullCollected = new Set<string>();
  const sessionIdsSeen = new Set<string>();
  for (const id of params.keepSessionIds) {
    sessionIdsSeen.add(id);
    const rawMode = params.modes?.get(id) ?? ('full' as Mode | 'full');
    const mode = rawMode !== 'full' && liveNow.has(id) ? 'full' : rawMode;
    if (mode === 'full') fullCollected.add(id);
    for (const h of params.keepHashes(id, mode)) hashSet.add(h);
  }
  for (const sid of liveNow) {
    if (params.dropSessionIds?.has(sid) || fullCollected.has(sid)) continue;
    sessionIdsSeen.add(sid);
    fullCollected.add(sid);
    for (const h of params.keepHashes(sid, 'full')) hashSet.add(h);
  }
  for (const h of params.ephemeralPins.valuesForRoot(params.root)) {
    hashSet.add(h);
  }
  for (const h of params.ephemeralPins.collectActiveTurnHashesForRoot(params.root, {
    pendingTurns: params.pendingTurns,
    closedPendings: params.closedPendings,
    scanningPendings: params.scanningPendings,
    keepFullForSession: (sid) => [...params.keepHashes(sid, 'full')],
    sessionRoots: params.sessionRoots,
    sessionCwdFor: params.sessionCwdFor,
  })) {
    hashSet.add(h);
  }
  return { hashes: [...hashSet], sessionCount: sessionIdsSeen.size };
}
