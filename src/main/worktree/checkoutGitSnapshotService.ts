/**
 * checkoutGitSnapshotService — 按 `checkoutKey` 单源物化的只读 Git 状态快照服务。
 *
 * 解决多订阅并发重复 spawn git 的结构性放大：
 *  - `sessionGitState` / `gitShipProbe` / `fsService` 共享同一份按 `checkoutKey`（而非 `repoRoot`）
 *    索引的 Tier-1 物化快照（`head` / `branch` / `porcelainUnormal` / `caseInsensitive` / `gitDir` / `commonDir`）；
 *  - 维护 `repoLockKey → Set<checkoutKey>` 反向索引：单检出写只失效本检出（linked worktree 零互伤），
 *    共享仓级写（fetch / branch / ref 更新）精准扇出到同仓全部检出；
 *  - 以异步 `.git` 文件系统元数据指纹校验短 TTL 缓存（热命中 0 git spawn）；
 *  - 内建三张有界 LRU 派生缓存（全部收拢于类字段，满足 perf-hygiene P7）：
 *      1. `commitRangeDiffCache(repoLockKey, baseSha, headSha, caseInsensitive)`（不可变 SHA 对零重复 diff）；
 *      2. `pathIgnoreCache(checkoutKey, ignoreSig, pathKey)`（路径限定忽略复核，绝不跑全仓 `--ignored=traditional -uall`）；
 *      3. `fsIgnoredCache(checkoutKey, ignoreSig)` 与 `gitShipExtraCache(checkoutKey, headSha, branch, refsSig)`。
 */

import { lstat as lstatAsync, readFile as readFileAsync, stat as statAsync } from 'node:fs/promises';
import { join, resolve as resolvePath } from 'node:path';

import { BoundedLruCache } from '@shared/boundedCache';

import { parsePorcelainV1Z, type PorcelainV1ZRecord } from '../util/gitPathspec';
import { canonicalWorkspaceRoot, canonicalWorkspaceRootAsync, workspacePathKey } from '../workspace/workspacePaths';
import { gitReadExact, gitReadRaw, NOT_GIT_REPO_RE, probeRepoHead } from './gitRunner';

const SNAPSHOT_TTL_MS = 2_000;
const IDENTITY_TTL_MS = 10_000;
const DERIVED_CACHE_TTL_MS = 5_000;
const MAX_SMALL_GIT_META_BYTES = 4096;
const SAFE_GIT_REF_RE = /^refs\/[^\0\\]+$/;

export interface CheckoutIdentity {
  readonly rawTop: string;
  readonly canonicalTop: string;
  readonly checkoutKey: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly repoLockKey: string;
}

export type ResolveCheckoutIdentityResult =
  | { kind: 'git'; identity: CheckoutIdentity }
  | { kind: 'non-git' }
  | { kind: 'error'; code: number; stderr: string };

export interface CheckoutMetaFingerprint {
  readonly headText: string;
  readonly headMetaSig: string;
  readonly refsSig: string;
  readonly ignoreSig: string;
  readonly metaSig: string;
}

export interface CheckoutTier1Snapshot {
  readonly identity: CheckoutIdentity;
  readonly head: { kind: 'sha'; sha: string } | { kind: 'unborn' };
  readonly branch: string;
  readonly detached: boolean;
  readonly unborn: boolean;
  readonly porcelainUnormal: string;
  readonly records: readonly PorcelainV1ZRecord[];
  readonly caseInsensitive: boolean;
  readonly metaSig: string | null;
  readonly refsSig: string | null;
  readonly ignoreSig: string | null;
}

export type GetCheckoutSnapshotResult =
  | { kind: 'ok'; snapshot: CheckoutTier1Snapshot; fromCache: boolean; startedSeq: number }
  | { kind: 'non-git' }
  | { kind: 'error'; reason: string };

export interface GetCheckoutSnapshotOptions {
  /** 跳过短缓存与在飞共享，强制现场原子双检采样（回退/接受安全闸必传）。 */
  readonly fresh?: boolean;
  /** 跳过 2s 工作树快照缓存与既有在飞（保留 identity 缓存与单次 HEAD 指纹验证），用于文件 mtime 变化/revalidate 刷新并回写热缓存。 */
  readonly bypassSnapshotCache?: boolean;
  /** 仅跳过起始序列号 `<= minSnapshotSeq` 的既有缓存与在飞快照（严格单调整数，抗完成时间竞态与粗粒度时钟）。 */
  readonly minSnapshotSeq?: number;
  /** 仅跳过早于该时间戳（ms）的既有工作树缓存/在飞快照（兼容别名；与 `minSnapshotSeq` 并存时两者皆须满足）。 */
  readonly bypassCachedSnapshotBeforeMs?: number;
  /** 已知基线 HEAD sha（传递给 `probeRepoHead` 区分空仓与坏库）。 */
  readonly knownHeadForProbe?: string;
}

export type CachedCommitRangeResult =
  | { kind: 'paths'; paths: ReadonlySet<string> }
  | { kind: 'unknown' };

interface IdentityCacheEntry {
  readonly at: number;
  readonly epoch: number;
  readonly result: { kind: 'git'; identity: CheckoutIdentity } | { kind: 'non-git' };
}

interface SnapshotCacheEntry {
  readonly at: number;
  readonly startedAt: number;
  readonly startedSeq: number;
  readonly epoch: number;
  readonly snapshot: CheckoutTier1Snapshot;
}

interface SnapshotInflightEntry {
  readonly epoch: number;
  readonly startedAt: number;
  readonly startedSeq: number;
  readonly promise: Promise<GetCheckoutSnapshotResult>;
}

function normalizeDirKey(dir: string): string {
  try {
    return workspacePathKey(canonicalWorkspaceRoot(dir));
  } catch {
    return workspacePathKey(dir);
  }
}

async function normalizeDirKeyAsync(dir: string): Promise<string> {
  try {
    return workspacePathKey(await canonicalWorkspaceRootAsync(dir));
  } catch {
    return workspacePathKey(dir);
  }
}

export async function statToken(target: string, followSymlink: boolean): Promise<string> {
  try {
    const st = followSymlink ? await statAsync(target) : await lstatAsync(target);
    return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'ENOENT' : 'ERR';
  }
}

export async function readSmallUtf8(target: string): Promise<string | null> {
  try {
    const st = await statAsync(target);
    if (!st.isFile() || st.size > MAX_SMALL_GIT_META_BYTES) return null;
    return (await readFileAsync(target, 'utf8')).trim();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? '' : null;
  }
}

/** 轻量异步读取 `.git` 目录元数据指纹（0 git 子进程）。 */
export async function computeCheckoutMetaFingerprint(
  identity: Pick<CheckoutIdentity, 'canonicalTop' | 'gitDir' | 'commonDir'>,
): Promise<CheckoutMetaFingerprint | null> {
  const headText = await readSmallUtf8(join(identity.gitDir, 'HEAD'));
  if (headText === null) return null;
  let refValue = '';
  if (headText.startsWith('ref:')) {
    const refRel = headText.slice('ref:'.length).trim();
    if (!refRel || refRel.includes('..') || !SAFE_GIT_REF_RE.test(refRel)) return null;
    const commonVal = await readSmallUtf8(join(identity.commonDir, refRel));
    if (commonVal === null) return null;
    if (commonVal) {
      refValue = commonVal;
    } else if (identity.gitDir !== identity.commonDir) {
      const localVal = await readSmallUtf8(join(identity.gitDir, refRel));
      if (localVal === null) return null;
      refValue = localVal;
    }
  }
  const [indexTok, packedTok, cfgTok, rootIgnoreTok, excludeTok] = await Promise.all([
    statToken(join(identity.gitDir, 'index'), true),
    statToken(join(identity.commonDir, 'packed-refs'), true),
    statToken(join(identity.commonDir, 'config'), true),
    statToken(join(identity.canonicalTop, '.gitignore'), false),
    statToken(join(identity.commonDir, 'info', 'exclude'), false),
  ]);
  const headMetaSig = `H:${headText}|F:${refValue}|P:${packedTok}`;
  const refsSig = `${headMetaSig}|C:${cfgTok}`;
  const ignoreSig = `I:${indexTok}|G:${rootIgnoreTok}|X:${excludeTok}`;
  const metaSig = `${refsSig}|${ignoreSig}`;
  return { headText, headMetaSig, refsSig, ignoreSig, metaSig };
}

function branchFromHeadText(headText: string | undefined): string | null {
  if (!headText) return null;
  if (headText.startsWith('ref:')) {
    const ref = headText.slice('ref:'.length).trim();
    if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length);
    return '';
  }
  return '';
}

export class CheckoutGitSnapshotService {
  private globalEpoch = 0;
  /** 仓级失效单调计数与有界环形事件表：仅在当前解析仓（或环形溢出）受影响时才 bump，避免无关仓写操作误伤缓存（Round-8 P1）。 */
  private repoInvalidateSeq = 0;
  private readonly repoInvalidateEvents: Array<{ key: string; seq: number }> = [];
  private static readonly MAX_REPO_INVALIDATE_EVENTS = 32;
  /** 严格单调递增的快照采样序列号（抗完成时间回写竞态与 Windows 15.6ms Date.now 粗粒度时钟）。 */
  private snapshotSeq = 0;
  private readonly checkoutEpochs = new Map<string, number>();
  /** 每检出已下发/已失效的最高快照序列号（阻止旧在飞快照乱序覆盖更新的缓存或重填已被指纹判定作废的槽位）。 */
  private readonly checkoutLatestSeq = new Map<string, number>();

  /** 分配一个新的快照屏障序列号（冷分类调用前捕获，保证仅可复用晚于本调用启动的快照物化）。 */
  nextSnapshotSeq(): number {
    this.snapshotSeq += 1;
    return this.snapshotSeq;
  }

  /** 零 spawn 同步窥探已缓存的检出 canonicalTop（供分类器在飞行前确定祖先 `.gitignore` 截停根）。 */
  peekCanonicalTop(dir: string): string | undefined {
    const dirKey = normalizeDirKey(dir);
    const cached = this.identityCache.get(dirKey);
    if (cached && cached.epoch === this.globalEpoch && Date.now() - cached.at < IDENTITY_TTL_MS) {
      return cached.result.kind === 'git' ? cached.result.identity.canonicalTop : undefined;
    }
    return undefined;
  }
  private readonly repoToCheckouts = new Map<string, Set<string>>();
  private readonly checkoutToRepoLock = new Map<string, string>();
  private readonly dirToCheckoutKey = new Map<string, string>();

  private readonly identityCache = new BoundedLruCache<string, IdentityCacheEntry>({
    maxEntries: 128,
    maxBytes: 512 * 1024,
    sizeOf: (k) => k.length * 2 + 256,
  });
  private readonly identityInflight = new Map<string, Promise<ResolveCheckoutIdentityResult>>();

  private readonly caseInsensitiveCache = new BoundedLruCache<string, boolean>({
    maxEntries: 128,
    maxBytes: 64 * 1024,
    sizeOf: (k) => k.length * 2 + 32,
  });
  private readonly caseInsensitiveInflight = new Map<string, Promise<boolean>>();

  private readonly snapshotCache = new BoundedLruCache<string, SnapshotCacheEntry>({
    maxEntries: 64,
    maxBytes: 8 * 1024 * 1024,
    sizeOf: (k, v) => k.length * 2 + v.snapshot.porcelainUnormal.length * 2 + v.snapshot.records.length * 96 + 512,
  });
  private readonly snapshotInflight = new Map<string, SnapshotInflightEntry>();

  private readonly commitRangeDiffCache = new BoundedLruCache<string, CachedCommitRangeResult>({
    maxEntries: 128,
    maxBytes: 4 * 1024 * 1024,
    sizeOf: (k, v) => k.length * 2 + (v.kind === 'paths' ? v.paths.size * 64 : 64) + 128,
  });

  private readonly pathIgnoreCache = new BoundedLruCache<
    string,
    { checkoutKey: string; ignoreSig: string; rawOut: string; at: number }
  >({
    maxEntries: 64,
    maxBytes: 4 * 1024 * 1024,
    sizeOf: (k, v) => k.length * 2 + v.rawOut.length * 2 + 128,
  });

  private readonly fsIgnoredCache = new BoundedLruCache<
    string,
    { checkoutKey: string; ignoreSig: string; ignored: readonly string[]; at: number }
  >({
    maxEntries: 64,
    maxBytes: 4 * 1024 * 1024,
    sizeOf: (k, v) => k.length * 2 + v.ignored.length * 96 + 128,
  });

  private readonly gitShipExtraCache = new BoundedLruCache<
    string,
    { checkoutKey: string; value: unknown; at: number }
  >({
    maxEntries: 64,
    maxBytes: 1 * 1024 * 1024,
    sizeOf: (k) => k.length * 2 + 1024,
  });

  /** 当前检出代次（供下游按 checkoutKey 隔离校验，支持子目录键经 dirToCheckoutKey 解析）。 */
  epochOf(checkoutKey: string): string {
    const resolved =
      this.dirToCheckoutKey.get(checkoutKey) ??
      this.dirToCheckoutKey.get(normalizeDirKey(checkoutKey)) ??
      checkoutKey;
    return `${this.globalEpoch}:${this.checkoutEpochs.get(resolved) ?? 0}`;
  }

  private bumpCheckoutEpoch(checkoutKey: string): void {
    this.checkoutEpochs.set(checkoutKey, (this.checkoutEpochs.get(checkoutKey) ?? 0) + 1);
    this.checkoutLatestSeq.delete(checkoutKey);
    this.snapshotCache.delete(checkoutKey);
    this.snapshotInflight.delete(checkoutKey);
    this.fsIgnoredCache.delete(checkoutKey);
    for (const key of [...this.pathIgnoreCache.keys()]) {
      if (this.pathIgnoreCache.get(key)?.checkoutKey === checkoutKey) {
        this.pathIgnoreCache.delete(key);
      }
    }
    for (const key of [...this.gitShipExtraCache.keys()]) {
      if (this.gitShipExtraCache.get(key)?.checkoutKey === checkoutKey) {
        this.gitShipExtraCache.delete(key);
      }
    }
    for (const [dirKey, ck] of [...this.dirToCheckoutKey.entries()]) {
      if (ck === checkoutKey) {
        this.identityCache.delete(dirKey);
      }
    }
  }

  /**
   * 精准失效检出快照与派生缓存：
   *  - 省略 targetKey：全局清空；
   *  - `scope === 'checkout'`（默认）：仅失效目标 checkoutKey，linked worktree 同仓其余检出保持热命中；
   *  - `scope === 'repo'`：通过 `repoLockKey → Set<checkoutKey>` 反向索引扇出失效同仓全部检出。
   */
  invalidate(targetKey?: string, scope: 'checkout' | 'repo' = 'checkout'): void {
    if (!targetKey) {
      this.globalEpoch += 1;
      this.checkoutEpochs.clear();
      this.checkoutLatestSeq.clear();
      this.repoToCheckouts.clear();
      this.checkoutToRepoLock.clear();
      this.dirToCheckoutKey.clear();
      this.identityCache.clear();
      this.identityInflight.clear();
      this.caseInsensitiveCache.clear();
      this.caseInsensitiveInflight.clear();
      this.snapshotCache.clear();
      this.snapshotInflight.clear();
      this.commitRangeDiffCache.clear();
      this.pathIgnoreCache.clear();
      this.fsIgnoredCache.clear();
      this.gitShipExtraCache.clear();
      return;
    }
    const norm = normalizeDirKey(targetKey);
    if (scope === 'repo') {
      this.repoInvalidateSeq += 1;
      this.repoInvalidateEvents.push({ key: norm, seq: this.repoInvalidateSeq });
      if (this.repoInvalidateEvents.length > CheckoutGitSnapshotService.MAX_REPO_INVALIDATE_EVENTS) {
        this.repoInvalidateEvents.shift();
      }
      const mapped = this.dirToCheckoutKey.get(norm);
      const repoKey = this.repoToCheckouts.has(norm)
        ? norm
        : (mapped ? this.checkoutToRepoLock.get(mapped) : this.checkoutToRepoLock.get(norm));
      const members = repoKey ? this.repoToCheckouts.get(repoKey) : undefined;
      if (members && members.size > 0) {
        for (const ck of members) this.bumpCheckoutEpoch(ck);
        return;
      }
      if (mapped) {
        this.bumpCheckoutEpoch(mapped);
        return;
      }
      // 保守兜底：按前缀匹配所有受影响检出
      let matched = false;
      for (const ck of [...this.checkoutEpochs.keys(), ...this.snapshotCache.keys()]) {
        if (ck === norm || ck.startsWith(`${norm}/`)) {
          this.bumpCheckoutEpoch(ck);
          matched = true;
        }
      }
      if (!matched) this.bumpCheckoutEpoch(norm);
      return;
    }
    const mapped = this.dirToCheckoutKey.get(norm) ?? norm;
    this.bumpCheckoutEpoch(mapped);
    this.identityCache.delete(norm);
  }

  /** 解析目录所属检出身份（单进程 `rev-parse --show-toplevel --git-dir --git-common-dir` + 单飞 + 10s 短缓存）。 */
  async resolveCheckoutIdentity(
    dir: string,
    opts?: { fresh?: boolean },
  ): Promise<ResolveCheckoutIdentityResult> {
    const dirKey = normalizeDirKey(dir);
    if (!opts?.fresh) {
      const cached = this.identityCache.get(dirKey);
      if (cached && cached.epoch === this.globalEpoch && Date.now() - cached.at < IDENTITY_TTL_MS) {
        return cached.result;
      }
      const inflight = this.identityInflight.get(dirKey);
      if (inflight) return inflight;
    }

    const startGlobal = this.globalEpoch;
    const startRepoInv = this.repoInvalidateSeq;
    const p = (async (): Promise<ResolveCheckoutIdentityResult> => {
      const res = await gitReadRaw(dir, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'], 8000);
      if (res.code !== 0) {
        if (res.code === 128 && NOT_GIT_REPO_RE.test(res.stderr)) {
          const nonGit = { kind: 'non-git' as const };
          if (this.globalEpoch === startGlobal) {
            this.identityCache.set(dirKey, { at: Date.now(), epoch: startGlobal, result: nonGit });
          }
          return nonGit;
        }
        return { kind: 'error', code: res.code, stderr: res.stderr };
      }
      const lines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const rawTop = lines[0];
      if (!rawTop) {
        return { kind: 'error', code: -1, stderr: 'incomplete rev-parse output' };
      }
      const canonicalTop = await canonicalWorkspaceRootAsync(rawTop);
      const checkoutKey = workspacePathKey(canonicalTop);
      const rawGitDir = lines[1] ?? join(canonicalTop, '.git');
      const rawCommonDir = lines[2] ?? rawGitDir;
      const gitDir = resolvePath(dir, rawGitDir);
      const commonDir = resolvePath(dir, rawCommonDir);
      const repoLockKey = await normalizeDirKeyAsync(commonDir);
      const identity: CheckoutIdentity = {
        rawTop,
        canonicalTop,
        checkoutKey,
        gitDir,
        commonDir,
        repoLockKey,
      };
      if (this.globalEpoch === startGlobal) {
        const result = { kind: 'git' as const, identity };
        this.identityCache.set(dirKey, { at: Date.now(), epoch: startGlobal, result });
        this.identityCache.set(checkoutKey, { at: Date.now(), epoch: startGlobal, result });
        this.dirToCheckoutKey.set(dirKey, checkoutKey);
        this.dirToCheckoutKey.set(checkoutKey, checkoutKey);
        this.checkoutToRepoLock.set(checkoutKey, repoLockKey);
        let set = this.repoToCheckouts.get(repoLockKey);
        if (!set) {
          set = new Set<string>();
          this.repoToCheckouts.set(repoLockKey, set);
        }
        set.add(checkoutKey);
        if (this.repoInvalidateSeq !== startRepoInv) {
          const ringOverflowed =
            this.repoInvalidateEvents.length >= CheckoutGitSnapshotService.MAX_REPO_INVALIDATE_EVENTS &&
            this.repoInvalidateEvents[0]!.seq > startRepoInv + 1;
          const touchedThisRepo =
            ringOverflowed ||
            this.repoInvalidateEvents.some(
              (ev) => ev.seq > startRepoInv && (ev.key === repoLockKey || ev.key === checkoutKey || ev.key === dirKey),
            );
          if (touchedThisRepo) {
            this.bumpCheckoutEpoch(checkoutKey);
          }
        }
        return result;
      }
      return { kind: 'git', identity };
    })().finally(() => {
      if (this.identityInflight.get(dirKey) === p) this.identityInflight.delete(dirKey);
    });
    if (!opts?.fresh) {
      this.identityInflight.set(dirKey, p);
    }
    return p;
  }

  /** 探测检出仓库 `core.ignorecase`（每 checkoutKey 缓存 + 单飞）。 */
  async detectCaseInsensitive(canonicalTop: string, checkoutKey: string): Promise<boolean> {
    const cached = this.caseInsensitiveCache.get(checkoutKey);
    if (cached !== undefined) return cached;
    const inflight = this.caseInsensitiveInflight.get(checkoutKey);
    if (inflight) return inflight;
    const p = (async (): Promise<boolean> => {
      if (process.platform === 'win32') {
        this.caseInsensitiveCache.set(checkoutKey, true);
        return true;
      }
      try {
        const res = await gitReadRaw(canonicalTop, ['config', '--get', '--bool', 'core.ignorecase'], 5000);
        if (res.code === 0) {
          const parsed = res.stdout.trim().toLowerCase() === 'true';
          this.caseInsensitiveCache.set(checkoutKey, parsed);
          return parsed;
        }
      } catch {
        /* fallback */
      }
      this.caseInsensitiveCache.set(checkoutKey, false);
      return false;
    })().finally(() => {
      if (this.caseInsensitiveInflight.get(checkoutKey) === p) this.caseInsensitiveInflight.delete(checkoutKey);
    });
    this.caseInsensitiveInflight.set(checkoutKey, p);
    return p;
  }

  /**
   * 获取指定目录所属检出的 Tier-1 物化快照：
   *  - 常规模式：按 `checkoutKey` 命中 2s 短缓存（异步 `.git` 指纹强验证 = 0 spawn）或同检出单飞合并；
   *  - `fresh: true`：穿透缓存与既有在飞，执行原子 `headBefore → status -unormal → headAfter` 采样。
   */
  async getCheckoutSnapshot(
    dir: string,
    opts?: GetCheckoutSnapshotOptions,
  ): Promise<GetCheckoutSnapshotResult> {
    const fresh = opts?.fresh === true;
    const idRes = await this.resolveCheckoutIdentity(dir, { fresh });
    if (idRes.kind === 'non-git') return { kind: 'non-git' };
    if (idRes.kind === 'error') {
      return { kind: 'error', reason: idRes.stderr || `rev-parse exited ${idRes.code}` };
    }
    const { identity } = idRes;
    const { checkoutKey } = identity;

    if (fresh) {
      const freshSeq = this.nextSnapshotSeq();
      return this.materializeSnapshot(identity, opts?.knownHeadForProbe, true, freshSeq);
    }

    const minSeq = opts?.minSnapshotSeq;
    const minValidAt = opts?.bypassCachedSnapshotBeforeMs;
    let startEpoch = this.checkoutEpochs.get(checkoutKey) ?? 0;
    let startGlobal = this.globalEpoch;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      startEpoch = this.checkoutEpochs.get(checkoutKey) ?? 0;
      startGlobal = this.globalEpoch;
      let skipInflight = false;
      if (!opts?.bypassSnapshotCache) {
        const cached = this.snapshotCache.get(checkoutKey);
        if (
          cached &&
          cached.epoch === startEpoch &&
          this.globalEpoch === startGlobal &&
          Date.now() - cached.at < SNAPSHOT_TTL_MS &&
          (minSeq === undefined || cached.startedSeq > minSeq) &&
          (minValidAt === undefined || cached.startedAt > minValidAt) &&
          cached.snapshot.metaSig !== null
        ) {
          const currentFp = await computeCheckoutMetaFingerprint(identity);
          if ((this.checkoutEpochs.get(checkoutKey) ?? 0) !== startEpoch || this.globalEpoch !== startGlobal) {
            // 指纹采样期间发生 invalidate：刷新最新代次重查，严禁拿旧 startEpoch 覆写新代次的 checkoutLatestSeq/snapshotInflight。
            continue;
          }
          const postFpLatestSeq = this.checkoutLatestSeq.get(checkoutKey) ?? 0;
          if (this.snapshotCache.get(checkoutKey) !== cached || cached.startedSeq < postFpLatestSeq) {
            // 指纹采样期间已有并发 bypassSnapshotCache 淘汰/更新了缓存：重查最新槽位，严禁返回已作废的旧干净快照。
            continue;
          }
          if (currentFp !== null && currentFp.metaSig === cached.snapshot.metaSig) {
            return { kind: 'ok', snapshot: cached.snapshot, fromCache: true, startedSeq: cached.startedSeq };
          }
          if (this.snapshotCache.get(checkoutKey) === cached) {
            this.checkoutLatestSeq.set(checkoutKey, this.nextSnapshotSeq());
            this.snapshotCache.delete(checkoutKey);
          }
          skipInflight = true;
        }

        const latestSeq = this.checkoutLatestSeq.get(checkoutKey) ?? 0;
        const existing = skipInflight ? undefined : this.snapshotInflight.get(checkoutKey);
        if (
          existing &&
          existing.epoch === startEpoch &&
          this.globalEpoch === startGlobal &&
          existing.startedSeq >= latestSeq &&
          (minSeq === undefined || existing.startedSeq > minSeq) &&
          (minValidAt === undefined || existing.startedAt > minValidAt)
        ) {
          return existing.promise;
        }
      } else {
        this.checkoutLatestSeq.set(checkoutKey, this.nextSnapshotSeq());
        this.snapshotCache.delete(checkoutKey);
      }
      break;
    }
    startEpoch = this.checkoutEpochs.get(checkoutKey) ?? 0;
    startGlobal = this.globalEpoch;

    const flightStartedAt = Date.now();
    const flightStartedSeq = this.nextSnapshotSeq();
    this.checkoutLatestSeq.set(checkoutKey, flightStartedSeq);
    const run = this.materializeSnapshot(identity, opts?.knownHeadForProbe, false, flightStartedSeq)
      .then((res) => {
        if (
          res.kind === 'ok' &&
          res.snapshot.metaSig !== null &&
          (this.checkoutEpochs.get(checkoutKey) ?? 0) === startEpoch &&
          this.globalEpoch === startGlobal
        ) {
          const latestSeq = this.checkoutLatestSeq.get(checkoutKey) ?? 0;
          const prev = this.snapshotCache.get(checkoutKey);
          if (
            flightStartedSeq >= latestSeq &&
            (!prev || prev.epoch !== startEpoch || flightStartedSeq >= prev.startedSeq)
          ) {
            this.snapshotCache.set(checkoutKey, {
              at: Date.now(),
              startedAt: flightStartedAt,
              startedSeq: flightStartedSeq,
              epoch: startEpoch,
              snapshot: res.snapshot,
            });
          }
        }
        return res;
      })
      .finally(() => {
        if (this.snapshotInflight.get(checkoutKey)?.promise === run) {
          this.snapshotInflight.delete(checkoutKey);
        }
      });
    this.snapshotInflight.set(checkoutKey, {
      epoch: startEpoch,
      startedAt: flightStartedAt,
      startedSeq: flightStartedSeq,
      promise: run,
    });
    return run;
  }

  private async materializeSnapshot(
    identity: CheckoutIdentity,
    knownHeadForProbe: string | undefined,
    strictDoubleHeadProbe: boolean,
    startedSeq: number,
  ): Promise<GetCheckoutSnapshotResult> {
    const { canonicalTop, checkoutKey } = identity;
    const caseInsensitivePromise = this.detectCaseInsensitive(canonicalTop, checkoutKey);

    let stableHead: { kind: 'sha'; sha: string } | { kind: 'unborn' } | null = null;
    let porcelainUnormal = '';
    let fpAfter: CheckoutMetaFingerprint | null = null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const [fpBefore, headBefore] = await Promise.all([
        computeCheckoutMetaFingerprint(identity),
        probeRepoHead(canonicalTop, knownHeadForProbe),
      ]);
      if (headBefore.kind === 'error') {
        return { kind: 'error', reason: 'failed to probe git HEAD' };
      }
      try {
        porcelainUnormal = await gitReadExact(
          canonicalTop,
          ['status', '--porcelain', '-z', '-unormal', '--no-renames'],
          15_000,
        );
      } catch (err) {
        return { kind: 'error', reason: err instanceof Error ? err.message : String(err) };
      }

      fpAfter = await computeCheckoutMetaFingerprint(identity);
      const canTrustHeadFingerprint =
        !strictDoubleHeadProbe &&
        fpBefore !== null &&
        fpAfter !== null &&
        fpBefore.headMetaSig === fpAfter.headMetaSig;

      let headAfter: Awaited<ReturnType<typeof probeRepoHead>>;
      if (canTrustHeadFingerprint) {
        headAfter = headBefore;
      } else {
        headAfter = await probeRepoHead(canonicalTop, knownHeadForProbe);
      }
      if (headAfter.kind === 'error') {
        return { kind: 'error', reason: 'failed to verify git HEAD after status' };
      }
      if (headBefore.kind === 'unborn' && headAfter.kind === 'unborn') {
        stableHead = { kind: 'unborn' };
        break;
      }
      if (headBefore.kind === 'sha' && headAfter.kind === 'sha' && headBefore.sha === headAfter.sha) {
        stableHead = { kind: 'sha', sha: headAfter.sha };
        break;
      }
    }

    if (!stableHead) {
      return { kind: 'error', reason: 'HEAD drifted across consecutive status probes' };
    }

    let branch = branchFromHeadText(fpAfter?.headText);
    if (branch === null) {
      const symRes = await gitReadRaw(canonicalTop, ['symbolic-ref', '--short', '-q', 'HEAD'], 5000);
      if (symRes.code !== 0 && symRes.code !== 1) {
        return { kind: 'error', reason: symRes.stderr.trim() || `symbolic-ref exited ${symRes.code}` };
      }
      branch = symRes.code === 0 ? symRes.stdout.trim() : '';
    }
    const unborn = stableHead.kind === 'unborn';
    const detached = !branch && !unborn;
    const caseInsensitive = await caseInsensitivePromise;
    const records = parsePorcelainV1Z(porcelainUnormal);

    return {
      kind: 'ok',
      fromCache: false,
      startedSeq,
      snapshot: {
        identity,
        head: stableHead,
        branch,
        detached,
        unborn,
        porcelainUnormal,
        records,
        caseInsensitive,
        metaSig: fpAfter?.metaSig ?? null,
        refsSig: fpAfter?.refsSig ?? null,
        ignoreSig: fpAfter?.ignoreSig ?? null,
      },
    };
  }

  /** 不可变提交区间 diff 缓存读取（按 `repoLockKey` 共享跨 worktree 不可变 SHA 对）。 */
  getCachedCommitRangeDiff(
    repoLockKey: string,
    baseSha: string,
    headSha: string,
    caseInsensitive: boolean,
  ): CachedCommitRangeResult | undefined {
    const key = `${repoLockKey}\0${baseSha}\0${headSha}\0${caseInsensitive ? 1 : 0}`;
    return this.commitRangeDiffCache.get(key);
  }

  setCachedCommitRangeDiff(
    repoLockKey: string,
    baseSha: string,
    headSha: string,
    caseInsensitive: boolean,
    value: CachedCommitRangeResult,
  ): void {
    const key = `${repoLockKey}\0${baseSha}\0${headSha}\0${caseInsensitive ? 1 : 0}`;
    this.commitRangeDiffCache.set(key, value);
  }

  getCachedPathIgnore(checkoutKey: string, ignoreSig: string, relsKey: string): string | undefined {
    const key = `${checkoutKey}\0${ignoreSig}\0${relsKey}`;
    const hit = this.pathIgnoreCache.get(key);
    if (!hit || hit.ignoreSig !== ignoreSig || Date.now() - hit.at >= DERIVED_CACHE_TTL_MS) {
      if (hit) this.pathIgnoreCache.delete(key);
      return undefined;
    }
    return hit.rawOut;
  }

  setCachedPathIgnore(checkoutKey: string, ignoreSig: string, relsKey: string, rawOut: string): void {
    const key = `${checkoutKey}\0${ignoreSig}\0${relsKey}`;
    this.pathIgnoreCache.set(key, { checkoutKey, ignoreSig, rawOut, at: Date.now() });
  }

  getCachedFsIgnored(checkoutKey: string, ignoreSig: string): readonly string[] | undefined {
    const hit = this.fsIgnoredCache.get(checkoutKey);
    if (!hit || hit.ignoreSig !== ignoreSig || Date.now() - hit.at >= DERIVED_CACHE_TTL_MS) {
      if (hit) this.fsIgnoredCache.delete(checkoutKey);
      return undefined;
    }
    return hit.ignored;
  }

  setCachedFsIgnored(checkoutKey: string, ignoreSig: string, ignored: readonly string[]): void {
    this.fsIgnoredCache.set(checkoutKey, { checkoutKey, ignoreSig, ignored, at: Date.now() });
  }

  getCachedGitShipExtra<T>(checkoutKey: string, keySuffix: string): T | undefined {
    const fullKey = `${checkoutKey}\0${keySuffix}`;
    const hit = this.gitShipExtraCache.get(fullKey);
    if (!hit || Date.now() - hit.at >= DERIVED_CACHE_TTL_MS) {
      if (hit) this.gitShipExtraCache.delete(fullKey);
      return undefined;
    }
    return hit.value as T;
  }

  setCachedGitShipExtra<T>(checkoutKey: string, keySuffix: string, value: T): void {
    this.gitShipExtraCache.set(`${checkoutKey}\0${keySuffix}`, { checkoutKey, value, at: Date.now() });
  }
}

export const checkoutGitSnapshotService = new CheckoutGitSnapshotService();
