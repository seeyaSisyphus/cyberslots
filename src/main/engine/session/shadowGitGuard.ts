import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import type { ShadowCleanResult, ShadowGcResult, ShadowMaintResult, ShadowRepoInfo } from '@shared/ipc';
import type { EngineEvent, ShadowRefusal } from '@shared/types';

import { dirSize } from '../../fs/dirSize';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { throwIfAborted } from '../../util/async';
import { writeJsonAtomicSync } from '../../util/atomicFile';
import { isPathWithin, isSamePath, pathKeyOf } from '../../util/pathFlavor';
import { canonicalPathOrAncestorOf } from '../../util/pathIdentity';
import type { KeepHashMode } from '../changeTrackerHistorical';
import type { ShadowGitAllEvent } from '../shadowGitObserver';
import { shadowRepoNameFor } from '../shadowGitStaging';

/** shadow-git 安全 gc 的触发间隔（启动维护按此节流；手动压缩不受限）。 */
export const SHADOW_GC_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/** 全量仓库均失败或全部因低磁盘跳过时的退避窗口（避免每次启动反复打转，也不掩盖故障整整 7 天）。 */
export const SHADOW_GC_FAILURE_BACKOFF_MS = 24 * 60 * 60 * 1000;
/** 已归档会话全量保活宽限期（7 天内误归档可随时取消归档做回合精准回退）。 */
export const ARCHIVED_FULL_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** 已归档会话基线只读回顾期（7–30 天保留 baselineHash 供只读 diff；>30 天停止保活）。 */
export const ARCHIVED_BASELINE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

export type ShadowMaintenanceMode = 'startup' | 'clean' | 'gc' | 'prune-archived';

export interface ShadowSessionInfo {
  id: string;
  cwd: string;
  archived?: boolean;
  archivedAt?: number;
  updatedAt?: number;
  createdAt?: number;
  /** 会话是否仍通过 meta.worktree.entries 持有托管 worktree 实体（有则可通过 ensureAlive 重建，不可判为死目录）。 */
  hasWorktreeMeta?: boolean;
}

export interface ShadowMaintenanceOptions {
  /** 可选取消信号：仓库间检查 throwIfAborted 并向 gcShadow 边界透传（不吞中止、不写成功标记）。 */
  signal?: AbortSignal;
  /** 仅后台 `startup` 模式生效：跳过此刻正忙的影子仓库（显式 clean / gc / prune-archived / destroyRepo 永不跳过）。 */
  skipIfBusy?: boolean;
}

export interface ShadowGcSingleResult {
  beforeBytes: number;
  afterBytes: number;
  skippedLowDisk?: boolean;
  skippedUnchanged?: boolean;
  skippedBusy?: boolean;
}

export interface ShadowMaintGcResult extends ShadowGcResult {
  /** 后台 startup 模式下因仓库正忙而跳过的仓库数（仅 > 0 时附加）。 */
  skippedBusyRepos?: number;
}

export interface ShadowMaintRunResult extends ShadowMaintResult {
  gc: ShadowMaintGcResult | null;
  /** 后台 startup 模式下因仓库正忙而跳过的仓库数（仅 > 0 时附加）。 */
  skippedBusyRepos?: number;
  /** 维护汇总态：skipped-busy 明确区分于 success（不推进 7 天标记）。 */
  status?: 'success' | 'skipped-busy' | 'warn' | 'error';
}

export function sessionCatalogReadyFromFile(metaFile: string): boolean {
  try {
    return !existsSync(metaFile) || Array.isArray(JSON.parse(readFileSync(metaFile, 'utf8')));
  } catch {
    return false;
  }
}

export interface ShadowCleanDetails extends ShadowCleanResult {
  removedRepoNames?: string[];
}

export interface ShadowGitGuardHost {
  /** 全量会话快照（含 cwd=''；模块内逐字跳过空 cwd，保持原逻辑位置）。 */
  listSessions(): ShadowSessionInfo[];
  /** 会话目录是否已可信加载；读取失败时所有维护都必须 fail-closed。 */
  sessionCatalogReady(): boolean;
  /** 下发渲染层（晚绑定：`(id, e) => this.forward(id, e)`，禁止构造期缓存）。 */
  forward(sessionId: string, event: EngineEvent): void;
  /** 清扫孤儿仓库 + 陈旧 tmp_pack（晚绑定委托 ChangeTracker）。 */
  sweepShadow(liveRoots: ReadonlySet<string>, opts: { removeOrphans: boolean }): Promise<ShadowCleanDetails>;
  /** 安全 gc（晚绑定委托 ChangeTracker）。 */
  gcShadow(
    root: string,
    keepSessionIds: string[],
    opts?: {
      modes?: ReadonlyMap<string, KeepHashMode>;
      dropSessionIds?: ReadonlySet<string>;
      skipIfUnchanged?: boolean;
      caller?: string;
    },
    control?: {
      signal?: AbortSignal;
      skipIfBusy?: boolean;
    },
  ): Promise<ShadowGcSingleResult | null>;
  /** 可选：判定某 root 的影子仓库此刻是否正持锁（仅用于 startup 模式的 skipIfBusy 快路径）。 */
  isRepoLocked?(root: string): boolean;
  /** 列出磁盘上现存的影子仓库目录名（可选：用于设置页按仓巡检）。 */
  listShadowRepos?(): Promise<string[]>;
  /** 按目录名删除单个影子仓库（可选：用于设置页手动清仓）。 */
  destroyShadowRepo?(name: string): Promise<number>;
  /** 调用时现取 userData 路径（不 import electron）。 */
  userDataDir(): string;
  /** 默认 Date.now（用于节流、归档衰减与 marker 时间戳）。 */
  now?(): number;
  /** 影子 git 观测事件总线回调（由宿主注入，隔离 shadowGitObserver 单例 / electron 依赖）。 */
  emitShadowEvent?(event: ShadowGitAllEvent): void;
}

/** 计算单个会话在本次 GC 中的快照保活档位（仅影响 GC 保活集，不改写消息或 JSON 台账）。 */
export function keepModeForSession(s: ShadowSessionInfo, now: number, dropAllArchived: boolean): KeepHashMode {
  if (!s.archived) return 'full';
  if (dropAllArchived) return 'none';
  const refTs = s.archivedAt ?? s.updatedAt ?? s.createdAt;
  if (typeof refTs !== 'number' || !Number.isFinite(refTs)) return 'full';
  const age = Math.max(0, now - refTs);
  if (age <= ARCHIVED_FULL_KEEP_MS) return 'full';
  if (age <= ARCHIVED_BASELINE_KEEP_MS) return 'baseline-only';
  return 'none';
}

function isDeadManagedWorktreeCandidate(
  root: string,
  entries: readonly ShadowSessionInfo[],
  userDataDir: string,
): boolean {
  if (!root || !userDataDir) return false;
  if (entries.some((e) => e.hasWorktreeMeta === true)) return false;
  const wtBase = resolve(userDataDir, 'worktrees');
  if (isPathWithin(root, wtBase) && !isSamePath(root, wtBase)) return true;
  // 兼容软链 userDataDir（如 macOS /var → /private/var）：先用纯字符串段快筛含 /worktrees/ 的路径再交异步 realpath 复核，
  // 普通非 worktree 路径 0 微任务、0 syscall 同步放行。
  return pathKeyOf(root).includes('/worktrees/');
}

/**
 * 确定性判定「不可复活的死托管 worktree」（四重闸门，严守契约 337 & 501）：
 *  (a) 路径严格位于 `<userData>/worktrees/`（含 realpath 归一化）之下（与 shadow-git 同在本地 userData 盘，天然隔离网络盘/外接盘）；
 *  (b) `<userData>` 与 `<userData>/shadow-git` 当前在线可读（契约 337 所属根探针）；
 *  (c) 对 `root` 执行 `lstat` 明确返回 `ENOENT` / `ENOTDIR`（遇 `EACCES`/`EIO`/`EBUSY` 一律 fail-closed 返回 false）；
 *  (d) 该路径下没有任何会话持有 `hasWorktreeMeta === true`（有 `meta.worktree` 者仍可走 `ensureAlive` 重建）。
 */
export async function isDeadManagedWorktree(
  root: string,
  entries: readonly ShadowSessionInfo[],
  userDataDir: string,
): Promise<boolean> {
  if (!isDeadManagedWorktreeCandidate(root, entries, userDataDir)) return false;
  const wtBase = resolve(userDataDir, 'worktrees');
  const realWtBase = await realpath(wtBase).catch(async () =>
    join(await realpath(userDataDir).catch(() => resolve(userDataDir)), 'worktrees'),
  );
  // 目标 worktree 可能已不存在，realpath 需沿最近存在祖先解析（Windows 8.3 短路径如
  // RUNNER~1 与 realWtBase 的长路径写法不同，纯词法比较会漏判）。
  const canonicalRoot = canonicalPathOrAncestorOf(root);
  const underWt =
    (isPathWithin(root, wtBase) && !isSamePath(root, wtBase)) ||
    (isPathWithin(root, realWtBase) && !isSamePath(root, realWtBase)) ||
    (isPathWithin(canonicalRoot, realWtBase) && !isSamePath(canonicalRoot, realWtBase));
  if (!underWt) return false;
  const resolvedRoot = resolve(root);
  try {
    await stat(userDataDir);
    await stat(join(userDataDir, 'shadow-git'));
  } catch {
    return false;
  }
  try {
    await lstat(resolvedRoot);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/**
 * 影子 git 判拒状态 + 容量维护。
 *
 * 判拒是**工作区级能力状态**，不是对话事件 —— 广播瞬态事件（渲染层行条）+ 供远程
 * runtime 投影/渲染层重连后补拉，绝不写进消息流。
 *
 * 维护单飞：启动延迟任务与设置页手动按钮共用，防并发重入。
 */
export class ShadowGitGuard {
  /** root → 已广播的判拒（进程内；判拒本身由 ShadowGit 记忆，这里只做
   *  「状态变化才广播」的去重，避免每次 ensure 命中都刷事件）。 */
  private readonly refusals = new Map<string, ShadowRefusal>();
  /** 按模式分槽的维护单飞表 + 跨维护/手动清仓共享的在途计数与严格串行队尾。 */
  private readonly pendingByMode = new Map<
    ShadowMaintenanceMode,
    { promise: Promise<ShadowMaintRunResult>; skipIfBusy: boolean }
  >();
  private queuePending = 0;
  private queueTail: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly host: ShadowGitGuardHost) {
    this.now = host.now ?? Date.now;
  }

  publishRefusal(root: string, refusal: ShadowRefusal): void {
    const prev = this.refusals.get(root);
    const same =
      prev?.reason === refusal.reason && prev?.files === refusal.files && prev?.bytes === refusal.bytes;
    this.refusals.set(root, refusal);
    if (same) return;
    for (const s of this.host.listSessions()) {
      if (s.cwd !== root) continue;
      this.host.forward(s.id, { type: 'session.shadowRefusal', refusal });
    }
  }

  refusalForCwd(cwd: string): ShadowRefusal | null {
    return this.refusals.get(cwd) ?? null;
  }

  clearRefusal(root: string): void {
    if (!this.refusals.delete(root)) return;
    for (const s of this.host.listSessions()) {
      if (s.cwd !== root) continue;
      this.host.forward(s.id, { type: 'session.shadowRefusal', refusal: null });
    }
  }

  maintenance(mode: ShadowMaintenanceMode, opts?: ShadowMaintenanceOptions): Promise<ShadowMaintRunResult> {
    const signal = opts?.signal;
    const allowSkipIfBusy = mode === 'startup' && opts?.skipIfBusy === true;
    if (signal?.aborted) {
      try {
        throwIfAborted(signal);
      } catch (err) {
        return Promise.reject(err);
      }
    }
    const existing = this.pendingByMode.get(mode);
    const canCoalesce =
      existing !== undefined &&
      !signal &&
      (allowSkipIfBusy || !existing.skipIfBusy);
    if (canCoalesce) return existing.promise;
    const prevTail = this.queueTail;
    const startImmediately = this.queuePending === 0;
    this.queuePending += 1;
    let callerStarted = false;
    let detachQueueAbort: (() => void) | undefined;
    const exec = (): Promise<ShadowMaintRunResult> => {
      callerStarted = true;
      detachQueueAbort?.();
      try {
        throwIfAborted(signal);
        return this.run(mode, { signal, allowSkipIfBusy });
      } catch (err) {
        return Promise.reject(err);
      }
    };
    const slot = (startImmediately ? exec() : prevTail.then(exec, exec)).finally(() => {
      this.queuePending -= 1;
      if (this.pendingByMode.get(mode)?.promise === slot) this.pendingByMode.delete(mode);
    });
    if (!signal) {
      this.pendingByMode.set(mode, { promise: slot, skipIfBusy: allowSkipIfBusy });
    }
    this.queueTail = slot.then(() => undefined, () => undefined);
    if (!signal || startImmediately) return slot;
    return new Promise<ShadowMaintRunResult>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        if (detachQueueAbort) {
          signal.removeEventListener('abort', onAbort);
          detachQueueAbort = undefined;
        }
      };
      const onAbort = (): void => {
        if (settled || callerStarted) return;
        settled = true;
        cleanup();
        try {
          throwIfAborted(signal);
        } catch (err) {
          reject(err);
        }
      };
      detachQueueAbort = cleanup;
      signal.addEventListener('abort', onAbort, { once: true });
      slot.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
    });
  }

  /** 列出磁盘上全部影子仓库的体积与归属分类（按体积降序，供设置页按仓管理；catalog 不可信时 fail-closed 抛明确错误）。 */
  async inspectRepos(): Promise<ShadowRepoInfo[]> {
    if (!this.host.sessionCatalogReady()) {
      throw new Error(
        L(
          '会话索引暂不可用（sessions.json 无法读取），已中止巡检以保护数据',
          'Session catalog unavailable (sessions.json unreadable) — inspection aborted for safety',
        ),
      );
    }
    const names = this.host.listShadowRepos ? await this.host.listShadowRepos() : [];
    if (names.length === 0) return [];
    const userDataDir = this.host.userDataDir();
    const sessions = this.host.listSessions();
    // 先按 pathKeyOf 聚合同物理目录的全部会话（防 Windows 大小写/尾斜杠变体拆桶丢失 hasWorktreeMeta），再映射到各物理 repo hash。
    const byRootKey = new Map<string, { root: string; rawRoots: Set<string>; entries: ShadowSessionInfo[] }>();
    for (const s of sessions) {
      if (!s.cwd) continue;
      const rk = pathKeyOf(s.cwd);
      let group = byRootKey.get(rk);
      if (!group) {
        group = { root: s.cwd, rawRoots: new Set(), entries: [] };
        byRootKey.set(rk, group);
      }
      group.rawRoots.add(s.cwd);
      group.entries.push(s);
    }
    const byHash = new Map<string, { root: string; entries: ShadowSessionInfo[] }>();
    for (const group of byRootKey.values()) {
      for (const rawRoot of group.rawRoots) {
        byHash.set(shadowRepoNameFor(rawRoot), { root: rawRoot, entries: group.entries });
      }
    }
    const baseDir = join(userDataDir, 'shadow-git');
    const infos = await Promise.all(
      names.map(async (name): Promise<ShadowRepoInfo> => {
        const key = name.toLowerCase();
        const bytes = await dirSize(join(baseDir, name)).catch(() => 0);
        const bucket = byHash.get(key);
        if (!bucket) {
          return { name, root: null, bytes, activeSessions: 0, archivedSessions: 0, status: 'orphan' };
        }
        const seenActive = new Set<string>();
        const seenArchived = new Set<string>();
        for (const e of bucket.entries) {
          if (e.archived) seenArchived.add(e.id);
          else seenActive.add(e.id);
        }
        const dead = await isDeadManagedWorktree(bucket.root, bucket.entries, userDataDir);
        const status: ShadowRepoInfo['status'] = dead
          ? 'dead-worktree'
          : seenActive.size > 0
            ? 'active'
            : 'archived';
        return {
          name,
          root: bucket.root,
          bytes,
          activeSessions: seenActive.size,
          archivedSessions: seenArchived.size,
          status,
        };
      }),
    );
    return infos.sort((a, b) => b.bytes - a.bytes);
  }

  /** 用户显式手动删除单个影子仓库（与维护队列串行，仅删除影子快照，绝不触碰真实工作区文件）。 */
  destroyRepo(name: string): Promise<{ freedBytes: number }> {
    if (typeof name !== 'string' || !/^[0-9a-f]{40}$/i.test(name) || !this.host.destroyShadowRepo) {
      return Promise.resolve({ freedBytes: 0 });
    }
    const key = name.toLowerCase();
    const runDestroy = async (): Promise<{ freedBytes: number }> => {
      const traceId = this.nextTraceId();
      const startedAt = Date.now();
      try {
        const freedBytes = await this.host.destroyShadowRepo!(key);
        const removed = freedBytes > 0;
        log.info('session', 'shadow-git repo manually destroyed', { name: key, freedBytes });
        this.host.emitShadowEvent?.({
          timestamp: Date.now(),
          traceId,
          root: '',
          scope: 'maintain',
          phase: 'destroy-repo',
          status: 'success',
          durationMs: Date.now() - startedAt,
          sessionCatalogReady: this.host.sessionCatalogReady(),
          orphanRemovalEnabled: true,
          removedRepos: removed ? 1 : 0,
          removedTmpPacks: 0,
          removedRepoNames: removed ? [key] : [],
          freedBytes,
        });
        return { freedBytes };
      } catch (err) {
        this.host.emitShadowEvent?.({
          timestamp: Date.now(),
          traceId,
          root: '',
          scope: 'maintain',
          phase: 'destroy-repo',
          status: 'error',
          durationMs: Date.now() - startedAt,
          sessionCatalogReady: this.host.sessionCatalogReady(),
          orphanRemovalEnabled: true,
          removedRepos: 0,
          removedTmpPacks: 0,
          removedRepoNames: [],
          freedBytes: 0,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    };
    const prevTail = this.queueTail;
    const startImmediately = this.queuePending === 0;
    this.queuePending += 1;
    const p = (startImmediately ? runDestroy() : prevTail.then(runDestroy, runDestroy)).finally(() => {
      this.queuePending -= 1;
    });
    this.queueTail = p.then(() => undefined, () => undefined);
    return p;
  }

  private nextTraceId(): string {
    return createHash('md5').update(`${this.now()}-${Math.random()}`).digest('hex').slice(0, 16);
  }

  private groupByRoot(sessions: readonly ShadowSessionInfo[]): Map<string, ShadowSessionInfo[]> {
    const byRoot = new Map<string, ShadowSessionInfo[]>();
    for (const s of sessions) {
      if (!s.cwd) continue;
      const list = byRoot.get(s.cwd) ?? [];
      list.push(s);
      byRoot.set(s.cwd, list);
    }
    return byRoot;
  }

  private async run(
    mode: ShadowMaintenanceMode,
    runOpts?: { signal?: AbortSignal; allowSkipIfBusy: boolean },
  ): Promise<ShadowMaintRunResult> {
    const signal = runOpts?.signal;
    const allowSkipIfBusy = mode === 'startup' && runOpts?.allowSkipIfBusy === true;
    const traceId = this.nextTraceId();
    const startedAt = Date.now();
    const initialSessions = this.host.listSessions();
    const sessionIdsCount = new Set(initialSessions.filter((s) => s.cwd).map((s) => s.id)).size;
    if (!this.host.sessionCatalogReady()) {
      const clean = { removedRepos: 0, removedTmpPacks: 0, freedBytes: 0 };
      log.warn('session', 'shadow-git maintenance skipped — session catalog not ready', { mode, sessionIdsCount });
      this.host.emitShadowEvent?.({
        timestamp: Date.now(),
        traceId,
        root: '',
        scope: 'maintain',
        phase: mode,
        status: 'warn',
        durationMs: Date.now() - startedAt,
        sessionIdsCount,
        sessionCatalogReady: false,
        orphanRemovalEnabled: false,
        removedRepos: 0,
        removedTmpPacks: 0,
        freedBytes: 0,
        reason: 'session-catalog-not-ready',
      });
      return { clean, gc: null };
    }
    try {
      throwIfAborted(signal);
      const userDataDir = this.host.userDataDir();
      const initialByRoot = this.groupByRoot(initialSessions);
      // 按 pathKeyOf 聚合同物理目录的全部会话再做死 worktree 判定（防大小写/斜杠变体漏判 hasWorktreeMeta）。
      const entriesByRootKey = new Map<string, ShadowSessionInfo[]>();
      for (const s of initialSessions) {
        if (!s.cwd) continue;
        const rk = pathKeyOf(s.cwd);
        const list = entriesByRootKey.get(rk) ?? [];
        list.push(s);
        entriesByRootKey.set(rk, list);
      }
      const deadRoots = new Set<string>();
      const deadKeyCache = new Map<string, boolean>();
      for (const root of initialByRoot.keys()) {
        throwIfAborted(signal);
        const rk = pathKeyOf(root);
        let isDead = deadKeyCache.get(rk);
        if (isDead === undefined) {
          const allEntries = entriesByRootKey.get(rk) ?? [];
          isDead =
            isDeadManagedWorktreeCandidate(root, allEntries, userDataDir) &&
            (await isDeadManagedWorktree(root, allEntries, userDataDir));
          deadKeyCache.set(rk, isDead);
        }
        if (isDead) deadRoots.add(root);
      }

      throwIfAborted(signal);
      const orphanRemovalEnabled = mode === 'clean';
      // 显式 clean：死托管 worktree 退出 liveRoots，交由 sweepShadow 整仓清除并落 removedRepoNames（契约 501）；
      // startup/gc/prune-archived：只清陈旧 tmp_pack，绝不删整仓目录。
      const sweepLiveRoots = new Set<string>();
      for (const root of initialByRoot.keys()) {
        if (orphanRemovalEnabled && deadRoots.has(root)) continue;
        sweepLiveRoots.add(root);
      }
      const clean = await this.host.sweepShadow(sweepLiveRoots, { removeOrphans: orphanRemovalEnabled });
      throwIfAborted(signal);

      let gc: ShadowMaintGcResult | null = null;
      let failedRepos = 0;
      let skippedLowDiskRepos = 0;
      let skippedBusyRepos = 0;
      const due = this.now() - this.readMarker() > SHADOW_GC_INTERVAL_MS;
      const shouldGc = mode === 'gc' || mode === 'prune-archived' || (mode === 'startup' && due);
      if (shouldGc) {
        const dropAllArchived = mode === 'prune-archived';
        const nowTs = this.now();
        // prune-archived 仅针对包含已归档会话或死托管 worktree 的仓库，不波及零归档活跃大仓；
        // 统一复用按 pathKeyOf 合并后的 entriesByRootKey，保证 Windows 大小写变体下筛选与调度优先级一致。
        const mergedEntriesFor = (root: string, fallback: ShadowSessionInfo[]): ShadowSessionInfo[] =>
          entriesByRootKey.get(pathKeyOf(root)) ?? fallback;
        const targetEntries = dropAllArchived
          ? [...initialByRoot.entries()].filter(
              ([root, entries]) => deadRoots.has(root) || mergedEntriesFor(root, entries).some((e) => e.archived),
            )
          : [...initialByRoot.entries()];
        // 调度优先级：先跑死托管 worktree 与全 none 归档仓（零临时盘开销、立刻释放大块空间），再跑其余活仓。
        const priorityOf = (root: string, entries: readonly ShadowSessionInfo[]): number => {
          if (deadRoots.has(root)) return 0;
          if (entries.every((e) => keepModeForSession(e, nowTs, dropAllArchived) === 'none')) return 1;
          return 2;
        };
        const orderedRoots = targetEntries
          .map(([root, entries], idx) => ({ root, prio: priorityOf(root, mergedEntriesFor(root, entries)), idx }))
          .sort((a, b) => a.prio - b.prio || a.idx - b.idx)
          .map((x) => x.root);

        gc = { repos: 0, beforeBytes: 0, afterBytes: 0 };
        let attempted = 0;
        let compactedRepos = 0;
        const control =
          allowSkipIfBusy || signal
            ? { ...(signal ? { signal } : {}), ...(allowSkipIfBusy ? { skipIfBusy: true } : {}) }
            : undefined;
        for (const root of orderedRoots) {
          throwIfAborted(signal);
          // 阶段一（等待前快检）：仅后台 startup + skipIfBusy 时跳过正持锁仓库，避免阻塞启动维护。
          if (allowSkipIfBusy && this.host.isRepoLocked?.(root)) {
            skippedBusyRepos += 1;
            continue;
          }
          // 逐仓现查最新会话集合，消除多仓 GC 耗时期间新建/换根/派生会话被遗漏的竞态（Blocker B-2）。
          const freshRootKey = pathKeyOf(root);
          const freshEntries = this.host.listSessions().filter((s) => s.cwd && pathKeyOf(s.cwd) === freshRootKey);
          const deadNow =
            isDeadManagedWorktreeCandidate(root, freshEntries, userDataDir) &&
            (await isDeadManagedWorktree(root, freshEntries, userDataDir));
          throwIfAborted(signal);
          // 阶段二（执行前复检）：isDeadManagedWorktree 异步等待期间若仓库变忙，同样跳过而不抢锁。
          if (allowSkipIfBusy && this.host.isRepoLocked?.(root)) {
            skippedBusyRepos += 1;
            continue;
          }
          const nowCur = this.now();
          const ids: string[] = [];
          const modes = new Map<string, KeepHashMode>();
          let dropSessionIds: Set<string> | undefined;
          let hasNonFullMode = false;
          if (!deadNow) {
            for (const entry of freshEntries) {
              const keepMode = keepModeForSession(entry, nowCur, dropAllArchived);
              if (keepMode === 'none') {
                hasNonFullMode = true;
                continue;
              }
              const prevMode = modes.get(entry.id);
              // 同一会话如多次命中同 root，取更强保活档位（full > baseline-only）。
              if (!prevMode) {
                ids.push(entry.id);
                modes.set(entry.id, keepMode);
              } else if (prevMode !== 'full' && keepMode === 'full') {
                modes.set(entry.id, 'full');
              }
              if (keepMode !== 'full') hasNonFullMode = true;
            }
          } else {
            hasNonFullMode = true;
            dropSessionIds = new Set(freshEntries.map((e) => e.id));
          }

          attempted += 1;
          try {
            const opts =
              hasNonFullMode || mode === 'startup'
                ? {
                    ...(hasNonFullMode ? { modes } : {}),
                    ...(dropSessionIds && dropSessionIds.size > 0 ? { dropSessionIds } : {}),
                    ...(mode === 'startup' ? { skipIfUnchanged: true } : {}),
                    caller: `shadowGuard:${mode}`,
                  }
                : undefined;
            const r = control
              ? await this.host.gcShadow(root, ids, opts, control)
              : opts
                ? await this.host.gcShadow(root, ids, opts)
                : await this.host.gcShadow(root, ids);
            throwIfAborted(signal);
            if (r) {
              if (allowSkipIfBusy && r.skippedBusy) {
                skippedBusyRepos += 1;
              } else if (r.skippedLowDisk) {
                skippedLowDiskRepos += 1;
              } else {
                gc.repos += 1;
                gc.beforeBytes += r.beforeBytes;
                gc.afterBytes += r.afterBytes;
                if (!r.skippedUnchanged) compactedRepos += 1;
              }
            }
          } catch (err) {
            if (signal?.aborted) throw err;
            failedRepos += 1;
            log.warn('session', 'shadow-git gc failed for root; continuing', { mode, root }, err);
          }
        }
        if (failedRepos > 0) gc.failedRepos = failedRepos;
        if (skippedLowDiskRepos > 0) gc.skippedLowDiskRepos = skippedLowDiskRepos;
        if (skippedBusyRepos > 0) gc.skippedBusyRepos = skippedBusyRepos;

        // prune-archived 只扫含归档仓，不推进全局 7 天启动节流 marker；
        // 后台 startup 有跳过忙仓（skippedBusyRepos > 0）时绝不推进 7 天标记（避免假成功延迟整周）；
        // 其余 startup/gc 下，仅当存在未跳过的真实压包成功（或无任何失败/低磁盘阻塞）才推进 7 天，否则写 24h 退避。
        if (mode !== 'prune-archived' && skippedBusyRepos === 0) {
          const allBlocked = attempted > 0 && compactedRepos === 0 && (failedRepos > 0 || skippedLowDiskRepos > 0);
          if (allBlocked) {
            this.writeMarker(this.now() - SHADOW_GC_INTERVAL_MS + SHADOW_GC_FAILURE_BACKOFF_MS);
          } else {
            this.writeMarker(this.now());
          }
        }
        log.info('session', 'shadow-git gc finished', {
          mode,
          repos: gc.repos,
          failedRepos,
          skippedLowDiskRepos,
          skippedBusyRepos,
          deadWorktreeRoots: deadRoots.size,
          beforeBytes: gc.beforeBytes,
          afterBytes: gc.afterBytes,
        });
      }

      const maintStatus: 'success' | 'warn' | 'error' =
        failedRepos > 0 && (gc?.repos ?? 0) === 0
          ? 'error'
          : failedRepos > 0 || skippedLowDiskRepos > 0 || skippedBusyRepos > 0
            ? 'warn'
            : 'success';
      const maintReason =
        failedRepos > 0 && (gc?.repos ?? 0) === 0
          ? 'all-repos-failed'
          : failedRepos > 0
            ? 'partial-gc-failed'
            : skippedBusyRepos > 0
              ? 'skipped-busy'
              : undefined;
      this.host.emitShadowEvent?.({
        timestamp: Date.now(),
        traceId,
        root: '',
        scope: 'maintain',
        phase: mode,
        status: maintStatus,
        durationMs: Date.now() - startedAt,
        sessionIdsCount,
        sessionCatalogReady: true,
        orphanRemovalEnabled,
        reposProcessed: gc?.repos ?? 0,
        ...(failedRepos > 0 ? { failedRepos } : {}),
        ...(skippedLowDiskRepos > 0 ? { skippedLowDiskRepos } : {}),
        ...(skippedBusyRepos > 0 ? { skippedBusyRepos } : {}),
        ...(deadRoots.size > 0 ? { deadWorktreeRoots: deadRoots.size } : {}),
        ...(maintReason ? { reason: maintReason } : {}),
        removedRepos: clean.removedRepos,
        removedTmpPacks: clean.removedTmpPacks,
        removedRepoNames: clean.removedRepoNames,
        freedBytes: clean.freedBytes + (gc ? gc.beforeBytes - gc.afterBytes : 0),
      });
      if (skippedBusyRepos > 0) {
        return {
          clean,
          gc,
          skippedBusyRepos,
          status: failedRepos > 0 || skippedLowDiskRepos > 0 ? 'warn' : 'skipped-busy',
        };
      }
      return { clean, gc };
    } catch (error) {
      this.host.emitShadowEvent?.({
        timestamp: Date.now(),
        traceId,
        root: '',
        scope: 'maintain',
        phase: mode,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startedAt,
        sessionIdsCount,
        sessionCatalogReady: true,
        orphanRemovalEnabled: mode === 'clean',
      });
      throw error;
    }
  }

  private markerFile(): string {
    return join(this.host.userDataDir(), 'shadow-git', 'maintenance.json');
  }

  private readMarker(): number {
    try {
      const j = JSON.parse(readFileSync(this.markerFile(), 'utf8')) as { lastGc?: unknown };
      return typeof j.lastGc === 'number' ? j.lastGc : 0;
    } catch {
      return 0;
    }
  }

  private writeMarker(ts = this.now()): void {
    try {
      mkdirSync(join(this.host.userDataDir(), 'shadow-git'), { recursive: true });
      writeJsonAtomicSync(this.markerFile(), { lastGc: ts });
    } catch {
      /* best effort */
    }
  }
}
