/**
 * ShadowGitGuard 单测（Phase 1 从 SessionManager 抽出的影子 git 判拒/维护状态）。
 *
 * 钉住语义：
 *  ① 判拒广播只命中同 cwd 会话，同判拒（reason/files/bytes 全同）去重，变化才再广播；
 *  ② clearRefusal 与 publish 对称广播 refusal:null，未知 root 不广播；
 *  ③ maintenance 单飞（并发返回同一 promise、settle 后可重入）；
 *  ④ clean 不跑 gc；gc 强制跑并写 marker；startup 按 7 天节流；
 *  ⑤ marker 损坏读回 0，写失败 best-effort 不抛；
 *  ⑥ cwd='' 会话不进入 liveRoots，也不触发 gcShadow。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ShadowCleanResult } from '@shared/ipc';
import type { EngineEvent, ShadowRefusal } from '@shared/types';

import {
  ARCHIVED_BASELINE_KEEP_MS,
  ARCHIVED_FULL_KEEP_MS,
  isDeadManagedWorktree,
  keepModeForSession,
  sessionCatalogReadyFromFile,
  SHADOW_GC_FAILURE_BACKOFF_MS,
  SHADOW_GC_INTERVAL_MS,
  ShadowGitGuard,
  type ShadowGitGuardHost,
  type ShadowSessionInfo,
} from './shadowGitGuard';
import type { KeepHashMode } from '../changeTrackerHistorical';
import { shadowEventBus, type ShadowGitAllEvent } from '../shadowGitObserver';

vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const EMPTY_CLEAN: ShadowCleanResult = { removedRepos: 0, removedTmpPacks: 0, freedBytes: 0 };
const DAY_MS = 24 * 60 * 60 * 1000;

interface Forwarded {
  sessionId: string;
  event: EngineEvent;
}

interface Harness {
  guard: ShadowGitGuard;
  forwarded: Forwarded[];
  sessions: ShadowSessionInfo[];
  sweepCalls: Array<{ liveRoots: ReadonlySet<string>; removeOrphans: boolean }>;
  gcCalls: Array<{
    root: string;
    ids: string[];
    modes?: ReadonlyMap<string, KeepHashMode>;
    dropSessionIds?: ReadonlySet<string>;
    skipIfUnchanged?: boolean;
  }>;
  setNow: (value: number) => void;
  setCatalogReady: (value: boolean) => void;
  setSweep: (impl: (liveRoots: ReadonlySet<string>, opts: { removeOrphans: boolean }) => Promise<ShadowCleanResult>) => void;
  setGc: (
    impl: (
      root: string,
      ids: string[],
      opts?: {
        modes?: ReadonlyMap<string, KeepHashMode>;
        dropSessionIds?: ReadonlySet<string>;
        skipIfUnchanged?: boolean;
      },
    ) => Promise<{ beforeBytes: number; afterBytes: number; skippedLowDisk?: boolean; skippedUnchanged?: boolean } | null>,
  ) => void;
  setListRepos: (impl: () => Promise<string[]>) => void;
  setDestroyRepo: (impl: (name: string) => Promise<number>) => void;
  setIsRepoLocked: (impl: (root: string) => boolean) => void;
  gcControls: Array<{ root: string; control?: { signal?: AbortSignal; skipIfBusy?: boolean } }>;
}

let dirs: string[] = [];
let nowMs = 1_000_000_000_000;

function makeHarness(opts: { userDataDir?: string } = {}): Harness {
  const dir = opts.userDataDir ?? dirs[dirs.length - 1]!;
  const forwarded: Forwarded[] = [];
  const sessions: ShadowSessionInfo[] = [];
  const sweepCalls: Array<{ liveRoots: ReadonlySet<string>; removeOrphans: boolean }> = [];
  const gcCalls: Array<{
    root: string;
    ids: string[];
    modes?: ReadonlyMap<string, KeepHashMode>;
    dropSessionIds?: ReadonlySet<string>;
    skipIfUnchanged?: boolean;
  }> = [];
  const gcControls: Array<{ root: string; control?: { signal?: AbortSignal; skipIfBusy?: boolean } }> = [];
  let catalogReady = true;
  let sweepImpl: (liveRoots: ReadonlySet<string>, opts: { removeOrphans: boolean }) => Promise<ShadowCleanResult> = async () => EMPTY_CLEAN;
  let gcImpl: (
    root: string,
    ids: string[],
    opts?: {
      modes?: ReadonlyMap<string, KeepHashMode>;
      dropSessionIds?: ReadonlySet<string>;
      skipIfUnchanged?: boolean;
    },
  ) => Promise<{ beforeBytes: number; afterBytes: number; skippedLowDisk?: boolean; skippedUnchanged?: boolean; skippedBusy?: boolean } | null> = async () => ({
    beforeBytes: 10,
    afterBytes: 5,
  });
  let listReposImpl: () => Promise<string[]> = async () => [];
  let destroyRepoImpl: (name: string) => Promise<number> = async () => 0;
  let isRepoLockedImpl: (root: string) => boolean = () => false;
  const host: ShadowGitGuardHost = {
    listSessions: () => sessions,
    sessionCatalogReady: () => catalogReady,
    forward: (sessionId, event) => forwarded.push({ sessionId, event }),
    sweepShadow: (liveRoots, opts) => {
      sweepCalls.push({ liveRoots, removeOrphans: opts.removeOrphans });
      return sweepImpl(liveRoots, opts);
    },
    gcShadow: (root, ids, opts, control) => {
      gcCalls.push({
        root,
        ids,
        ...(opts?.modes ? { modes: opts.modes } : {}),
        ...(opts?.dropSessionIds ? { dropSessionIds: opts.dropSessionIds } : {}),
        ...(opts?.skipIfUnchanged !== undefined ? { skipIfUnchanged: opts.skipIfUnchanged } : {}),
      });
      if (control !== undefined) gcControls.push({ root, control });
      return gcImpl(root, ids, opts);
    },
    isRepoLocked: (root) => isRepoLockedImpl(root),
    listShadowRepos: () => listReposImpl(),
    destroyShadowRepo: (name) => destroyRepoImpl(name),
    userDataDir: () => dir,
    now: () => nowMs,
    emitShadowEvent: (event) => shadowEventBus.emit('shadow-git-event', event),
  };
  return {
    guard: new ShadowGitGuard(host),
    forwarded,
    sessions,
    sweepCalls,
    gcCalls,
    gcControls,
    setNow: (value) => {
      nowMs = value;
    },
    setCatalogReady: (value) => {
      catalogReady = value;
    },
    setSweep: (impl) => {
      sweepImpl = impl;
    },
    setGc: (impl) => {
      gcImpl = impl;
    },
    setListRepos: (impl) => {
      listReposImpl = impl;
    },
    setDestroyRepo: (impl) => {
      destroyRepoImpl = impl;
    },
    setIsRepoLocked: (impl) => {
      isRepoLockedImpl = impl;
    },
  };
}

function markerPath(dir: string): string {
  return join(dir, 'shadow-git', 'maintenance.json');
}

function writeMarker(dir: string, lastGc: number): void {
  mkdirSync(join(dir, 'shadow-git'), { recursive: true });
  writeFileSync(markerPath(dir), JSON.stringify({ lastGc }));
}

beforeEach(() => {
  nowMs = 1_000_000_000_000;
  dirs.push(mkdtempSync(join(tmpdir(), 'shadow-guard-')));
});

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe('ShadowGitGuard 判拒状态', () => {
  it('publishRefusal 只向同 cwd 会话广播，同判拒去重，变化才再广播', () => {
    const h = makeHarness();
    h.sessions.push({ id: 'a', cwd: '/root-x' }, { id: 'b', cwd: '/root-x' }, { id: 'c', cwd: '/other' });

    const refusal: ShadowRefusal = { reason: 'too-large', files: 100, bytes: 200 };
    h.guard.publishRefusal('/root-x', refusal);

    expect(h.forwarded.map((f) => f.sessionId)).toEqual(['a', 'b']);
    for (const f of h.forwarded) {
      expect(f.event).toEqual({ type: 'session.shadowRefusal', refusal });
    }

    // 同判拒（reason/files/bytes 全同）不再广播
    h.guard.publishRefusal('/root-x', { reason: 'too-large', files: 100, bytes: 200 });
    expect(h.forwarded).toHaveLength(2);

    // 规模变化 → 再广播一轮
    h.guard.publishRefusal('/root-x', { reason: 'too-large', files: 101, bytes: 200 });
    expect(h.forwarded).toHaveLength(4);
    expect(h.forwarded[3]!.event).toEqual({
      type: 'session.shadowRefusal',
      refusal: { reason: 'too-large', files: 101, bytes: 200 },
    });
  });

  it('clearRefusal 对称广播 null；未知 root 不广播', () => {
    const h = makeHarness();
    h.sessions.push({ id: 'a', cwd: '/root-x' }, { id: 'b', cwd: '/root-x' }, { id: 'c', cwd: '/other' });

    h.guard.publishRefusal('/root-x', { reason: 'scan-timeout' });
    expect(h.forwarded).toHaveLength(2);

    h.guard.clearRefusal('/root-x');
    expect(h.forwarded).toHaveLength(4);
    for (const f of h.forwarded.slice(2)) {
      expect(f.event).toEqual({ type: 'session.shadowRefusal', refusal: null });
    }

    // 本来就没记 → 不广播
    h.guard.clearRefusal('/root-x');
    h.guard.clearRefusal('/unknown');
    expect(h.forwarded).toHaveLength(4);
  });

  it('refusalForCwd 命中/未命中', () => {
    const h = makeHarness();
    expect(h.guard.refusalForCwd('/root-x')).toBeNull();

    const refusal: ShadowRefusal = { reason: 'drive-root' };
    h.guard.publishRefusal('/root-x', refusal);

    expect(h.guard.refusalForCwd('/root-x')).toEqual(refusal);
    expect(h.guard.refusalForCwd('/other')).toBeNull();
  });
});

describe('sessionCatalogReadyFromFile', () => {
  it('缺失或合法数组可读，非数组与坏 JSON 均 fail-closed', () => {
    const file = join(dirs[0]!, 'sessions.json');
    expect(sessionCatalogReadyFromFile(file)).toBe(true);
    writeFileSync(file, '[]');
    expect(sessionCatalogReadyFromFile(file)).toBe(true);
    writeFileSync(file, '{}');
    expect(sessionCatalogReadyFromFile(file)).toBe(false);
    writeFileSync(file, '{bad');
    expect(sessionCatalogReadyFromFile(file)).toBe(false);
  });
});

describe('ShadowGitGuard 维护', () => {
  it('maintenance 单飞：并发两次返回同一 promise，settle 后可重入', async () => {
    const h = makeHarness();
    h.sessions.push({ id: 'a', cwd: '/root-x' });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sweepCount = 0;
    h.setSweep(async () => {
      sweepCount++;
      await gate;
      return EMPTY_CLEAN;
    });

    const p1 = h.guard.maintenance('clean');
    const p2 = h.guard.maintenance('clean');
    expect(p2).toBe(p1);
    expect(sweepCount).toBe(1);

    release();
    await expect(p1).resolves.toEqual({ clean: EMPTY_CLEAN, gc: null });

    const p3 = h.guard.maintenance('clean');
    expect(p3).not.toBe(p1);
    await p3;
    expect(sweepCount).toBe(2);
  });

  it('显式 clean 才允许删除孤儿仓库，且不跑 gc', async () => {
    const h = makeHarness();
    h.sessions.push({ id: 'a', cwd: '/root-x' }, { id: 'b', cwd: '/other' }, { id: 'empty', cwd: '' });

    const res = await h.guard.maintenance('clean');

    expect(res.gc).toBeNull();
    expect(h.gcCalls).toHaveLength(0);
    expect(h.sweepCalls).toEqual([{ liveRoots: new Set(['/root-x', '/other']), removeOrphans: true }]);
  });

  it('startup/gc 即使空会话也只清临时文件，绝不删除整仓', async () => {
    const h = makeHarness();

    await h.guard.maintenance('startup');
    await h.guard.maintenance('gc');

    expect(h.sweepCalls).toEqual([
      { liveRoots: new Set(), removeOrphans: false },
      { liveRoots: new Set(), removeOrphans: false },
    ]);
  });

  it('会话目录不可信时所有维护 fail-closed，并落可读诊断事件', async () => {
    const h = makeHarness();
    h.setCatalogReady(false);
    const events: ShadowGitAllEvent[] = [];
    const onEvent = (event: ShadowGitAllEvent): void => {
      if (event.scope === 'maintain') events.push(event);
    };
    shadowEventBus.on('shadow-git-event', onEvent);
    try {
      const res = await h.guard.maintenance('clean');
      expect(res).toEqual({ clean: EMPTY_CLEAN, gc: null });
    } finally {
      shadowEventBus.off('shadow-git-event', onEvent);
    }

    expect(h.sweepCalls).toHaveLength(0);
    expect(h.gcCalls).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      status: 'warn',
      reason: 'session-catalog-not-ready',
      sessionCatalogReady: false,
      orphanRemovalEnabled: false,
      removedRepos: 0,
    });
  });

  it('gc 强制跑、聚合 repos/bytes 并写 marker，且不删孤儿仓库', async () => {
    const h = makeHarness();
    h.sessions.push({ id: 'a', cwd: '/root-x' }, { id: 'b', cwd: '/root-x' }, { id: 'c', cwd: '/other' });
    h.setGc(async (root) => (root === '/other' ? null : { beforeBytes: 100, afterBytes: 40 }));

    const res = await h.guard.maintenance('gc');

    expect(h.gcCalls).toEqual([
      { root: '/root-x', ids: ['a', 'b'] },
      { root: '/other', ids: ['c'] },
    ]);
    expect(res.gc).toEqual({ repos: 1, beforeBytes: 100, afterBytes: 40 });
    expect(res.clean).toEqual(EMPTY_CLEAN);
    expect(h.sweepCalls[0]?.removeOrphans).toBe(false);
    expect(JSON.parse(readFileSync(markerPath(dirs[0]!), 'utf8'))).toEqual({ lastGc: nowMs });
  });

  it('startup 距上次 ≤7 天跳过，>7 天执行', async () => {
    const h = makeHarness();
    h.sessions.push({ id: 'a', cwd: '/root-x' });

    writeMarker(dirs[0]!, nowMs - (7 * DAY_MS - 1));
    const skipped = await h.guard.maintenance('startup');
    expect(skipped.gc).toBeNull();
    expect(h.gcCalls).toHaveLength(0);

    writeMarker(dirs[0]!, nowMs - (SHADOW_GC_INTERVAL_MS + 1));
    const due = await h.guard.maintenance('startup');
    expect(due.gc).toEqual({ repos: 1, beforeBytes: 10, afterBytes: 5 });
    expect(h.gcCalls).toHaveLength(1);
    expect(h.sweepCalls.every((call) => !call.removeOrphans)).toBe(true);
  });

  it('marker 损坏读回 0（startup 视为到期）', async () => {
    const h = makeHarness();
    h.sessions.push({ id: 'a', cwd: '/root-x' });
    mkdirSync(join(dirs[0]!, 'shadow-git'), { recursive: true });
    writeFileSync(markerPath(dirs[0]!), '{not json');

    const res = await h.guard.maintenance('startup');

    expect(res.gc).not.toBeNull();
    expect(h.gcCalls).toHaveLength(1);
  });

  it('marker 写失败不抛（userDataDir 指向普通文件）', async () => {
    const blocker = join(dirs[0]!, 'blocker');
    writeFileSync(blocker, 'x');
    const h = makeHarness({ userDataDir: blocker });
    h.sessions.push({ id: 'a', cwd: '/root-x' });

    await expect(h.guard.maintenance('gc')).resolves.toMatchObject({
      gc: { repos: 1, beforeBytes: 10, afterBytes: 5 },
    });
  });

  it("cwd='' 会话不进入 liveRoots、不触发 gcShadow", async () => {
    const h = makeHarness();
    h.sessions.push({ id: 'empty', cwd: '' }, { id: 'x', cwd: '/root-x' });

    await h.guard.maintenance('gc');

    expect(h.sweepCalls[0]).toEqual({ liveRoots: new Set(['/root-x']), removeOrphans: false });
    expect(h.gcCalls).toEqual([{ root: '/root-x', ids: ['x'] }]);
  });

  it('★ 单仓 GC 抛错隔离：不中断后续仓库、正常推进 marker 并上报 failedRepos；全仓失败走 24h 退避', async () => {
    const h = makeHarness();
    h.sessions.push({ id: 'a', cwd: '/bad-root' }, { id: 'b', cwd: '/good-root' });
    h.setGc(async (root) => {
      if (root === '/bad-root') throw new Error('boom');
      return { beforeBytes: 100, afterBytes: 40 };
    });

    const partial = await h.guard.maintenance('gc');
    expect(partial.gc).toEqual({ repos: 1, beforeBytes: 100, afterBytes: 40, failedRepos: 1 });
    expect(JSON.parse(readFileSync(markerPath(dirs[0]!), 'utf8'))).toEqual({ lastGc: nowMs });

    // 全仓均失败：写入 24h 重试退避，避免每次启动无限打转也不掩盖整周故障
    h.setGc(async () => {
      throw new Error('all boom');
    });
    const allFail = await h.guard.maintenance('startup');
    expect(allFail.gc).toBeNull(); // 刚才已推进，未满 7 天跳过

    h.setNow(nowMs + SHADOW_GC_INTERVAL_MS + 1000);
    const retry = await h.guard.maintenance('startup');
    expect(retry.gc).toEqual({ repos: 0, beforeBytes: 0, afterBytes: 0, failedRepos: 2 });
    const backoff = JSON.parse(readFileSync(markerPath(dirs[0]!), 'utf8')) as { lastGc: number };
    expect(backoff.lastGc).toBe(nowMs - SHADOW_GC_INTERVAL_MS + SHADOW_GC_FAILURE_BACKOFF_MS);
  });

  it('★ 归档三档衰减（≤7d full / 7–30d baseline-only / >30d none）与 prune-archived 立即全清归档保活', async () => {
    expect(keepModeForSession({ id: 'a', cwd: '/r', archived: false }, nowMs, false)).toBe('full');
    expect(keepModeForSession({ id: 'b', cwd: '/r', archived: true, archivedAt: nowMs - ARCHIVED_FULL_KEEP_MS }, nowMs, false)).toBe('full');
    expect(keepModeForSession({ id: 'c', cwd: '/r', archived: true, archivedAt: nowMs - ARCHIVED_FULL_KEEP_MS - 1 }, nowMs, false)).toBe('baseline-only');
    expect(keepModeForSession({ id: 'd', cwd: '/r', archived: true, archivedAt: nowMs - ARCHIVED_BASELINE_KEEP_MS - 1 }, nowMs, false)).toBe('none');
    // 缺 archivedAt 回落 updatedAt；prune-archived 忽略年龄直接 none
    expect(keepModeForSession({ id: 'e', cwd: '/r', archived: true, updatedAt: nowMs - 40 * DAY_MS }, nowMs, false)).toBe('none');
    expect(keepModeForSession({ id: 'f', cwd: '/r', archived: true, archivedAt: nowMs - 1000 }, nowMs, true)).toBe('none');

    const h = makeHarness();
    h.sessions.push(
      { id: 'live', cwd: '/r', archived: false },
      { id: 'mid', cwd: '/r', archived: true, archivedAt: nowMs - 15 * DAY_MS },
      { id: 'old', cwd: '/r', archived: true, archivedAt: nowMs - 40 * DAY_MS },
    );
    await h.guard.maintenance('gc');
    expect(h.gcCalls[0]?.ids).toEqual(['live', 'mid']);
    expect(h.gcCalls[0]?.modes?.get('live')).toBe('full');
    expect(h.gcCalls[0]?.modes?.get('mid')).toBe('baseline-only');

    await h.guard.maintenance('prune-archived');
    expect(h.gcCalls[1]?.ids).toEqual(['live']);
  });

  it('★ 死托管 worktree 四重判定与双轨处置（startup/gc 压空不删仓，clean 整仓清除；普通缺失目录与含 meta.worktree 绝不误判）', async () => {
    const base = dirs[0]!;
    mkdirSync(join(base, 'shadow-git'), { recursive: true });
    mkdirSync(join(base, 'worktrees', '070218b2'), { recursive: true });
    const deadWt = join(base, 'worktrees', '070218b2', 'cs-1118-8wfe');
    const missingExternal = join(base, 'unmounted-project');

    expect(await isDeadManagedWorktree(deadWt, [{ id: 'r1', cwd: deadWt, hasWorktreeMeta: false }], base)).toBe(true);
    // 仍有 meta.worktree → 不可判死（可 ensureAlive 重建）
    expect(await isDeadManagedWorktree(deadWt, [{ id: 'r1', cwd: deadWt, hasWorktreeMeta: true }], base)).toBe(false);
    // 非 userData/worktrees 下的缺失目录（如网络盘掉线）→ 绝不判死（只认明确 ENOENT 与 userData/worktrees 归属）
    expect(await isDeadManagedWorktree(missingExternal, [{ id: 'x1', cwd: missingExternal, hasWorktreeMeta: false }], base)).toBe(false);

    const h = makeHarness();
    h.sessions.push(
      { id: 'r1', cwd: deadWt, hasWorktreeMeta: false },
      { id: 'x1', cwd: missingExternal, hasWorktreeMeta: false },
    );

    // gc 模式：死 worktree 传入空 ids（压空）且携带 dropSessionIds 防锁内复活，sweepShadow 禁止删整仓（契约 501）
    await h.guard.maintenance('gc');
    expect(h.sweepCalls[0]?.removeOrphans).toBe(false);
    expect(h.gcCalls[0]).toMatchObject({ root: deadWt, ids: [] });
    expect(h.gcCalls[0]?.dropSessionIds).toEqual(new Set(['r1']));
    expect(h.gcCalls[1]).toMatchObject({ root: missingExternal, ids: ['x1'] });

    // clean 模式：死 worktree 退出 liveRoots 由 sweepShadow 删除，普通缺失目录仍保在 liveRoots 内
    await h.guard.maintenance('clean');
    expect(h.sweepCalls[1]).toEqual({ liveRoots: new Set([missingExternal]), removeOrphans: true });
  });

  it('inspectRepos 按体积降序归类，destroyRepo 校验 40 位 hex 并落 maintain/destroy-repo 事件', async () => {
    const base = dirs[0]!;
    const sha1 = (await import('node:crypto')).createHash('sha1');
    const activeRoot = '/proj-active';
    const activeHash = sha1.update(activeRoot).digest('hex');
    const orphanHash = 'b'.repeat(40);
    mkdirSync(join(base, 'shadow-git', activeHash), { recursive: true });
    mkdirSync(join(base, 'shadow-git', orphanHash), { recursive: true });
    writeFileSync(join(base, 'shadow-git', activeHash, 'blob'), 'x'.repeat(200));
    writeFileSync(join(base, 'shadow-git', orphanHash, 'blob'), 'y'.repeat(500));

    const h = makeHarness();
    h.sessions.push({ id: 's1', cwd: activeRoot, archived: false });
    h.setListRepos(async () => [activeHash, orphanHash]);
    h.setDestroyRepo(async (name) => (name === orphanHash ? 500 : 0));

    const repos = await h.guard.inspectRepos();
    expect(repos.map((r) => [r.name, r.status, r.bytes])).toEqual([
      [orphanHash, 'orphan', 500],
      [activeHash, 'active', 200],
    ]);

    const events: ShadowGitAllEvent[] = [];
    const onEvent = (ev: ShadowGitAllEvent): void => {
      if (ev.scope === 'maintain') events.push(ev);
    };
    shadowEventBus.on('shadow-git-event', onEvent);
    try {
      expect(await h.guard.destroyRepo('../evil')).toEqual({ freedBytes: 0 });
      expect(await h.guard.destroyRepo(orphanHash)).toEqual({ freedBytes: 500 });
    } finally {
      shadowEventBus.off('shadow-git-event', onEvent);
    }
    expect(events[0]).toMatchObject({
      phase: 'destroy-repo',
      removedRepos: 1,
      removedRepoNames: [orphanHash],
      freedBytes: 500,
    });
  });

  it('inspectRepos 在 catalog 不可信时 fail-closed 抛错；软链 userDataDir 正确识别死托管 worktree', async () => {
    const { symlinkSync } = await import('node:fs');
    const base = dirs[0]!;
    const realData = join(base, 'real-userdata');
    const linkData = join(base, 'link-userdata');
    mkdirSync(join(realData, 'shadow-git'), { recursive: true });
    mkdirSync(join(realData, 'worktrees', '070218b2'), { recursive: true });
    symlinkSync(realData, linkData, 'dir');

    // 模拟 macOS /var → /private/var：session.cwd 是 realpath，而 userDataDir 是软链路径
    const deadWtRealPath = join(realData, 'worktrees', '070218b2', 'cs-symlink-dead');
    expect(await isDeadManagedWorktree(deadWtRealPath, [{ id: 'r1', cwd: deadWtRealPath, hasWorktreeMeta: false }], linkData)).toBe(true);

    // catalog 不可信时 inspectRepos 必须 fail-closed 抛错（绝不静默返回 [] 诱导误解为无仓库）
    const h = makeHarness();
    h.setCatalogReady(false);
    h.setListRepos(async () => ['a'.repeat(40)]);
    await expect(h.guard.inspectRepos()).rejects.toThrow();
  });

  it('跨模式 maintenance 串行不串味；prune-archived 只扫含归档仓且不推进全局 7 天 marker；skippedUnchanged 不掩盖 24h 退避', async () => {
    const h = makeHarness();
    h.sessions.push(
      { id: 's-active-only', cwd: '/proj-active-only', archived: false },
      { id: 's-archived', cwd: '/proj-with-archive', archived: true, archivedAt: nowMs - 2 * DAY_MS },
    );

    // 1. prune-archived 跳过 0 归档活跃仓，且不写 maintenance.json
    const markerPath = join(dirs[0]!, 'shadow-git', 'maintenance.json');
    await h.guard.maintenance('prune-archived');
    expect(h.gcCalls.map((c) => c.root)).toEqual(['/proj-with-archive']);
    expect(existsSync(markerPath)).toBe(false);

    // 2. 跨模式单飞：startup 挂起期间点 clean 必须排队执行 clean，而不是直接返回 startup 的结果
    let releaseSweep!: () => void;
    let calls = 0;
    const hCross = makeHarness();
    hCross.setSweep(async (_roots, opts) => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((r) => {
          releaseSweep = r;
        });
      }
      return { removedRepos: opts.removeOrphans ? 1 : 0, removedTmpPacks: 0, freedBytes: opts.removeOrphans ? 100 : 0 };
    });
    hCross.sessions.push({ id: 's1', cwd: '/a' });
    const pStartup = hCross.guard.maintenance('startup');
    const pClean = hCross.guard.maintenance('clean');
    expect(pClean).not.toBe(pStartup);
    releaseSweep();
    const [rStartup, rClean] = await Promise.all([pStartup, pClean]);
    expect(rStartup.clean.removedRepos).toBe(0);
    expect(rClean.clean.removedRepos).toBe(1);

    // 3. skippedUnchanged 小仓不得掩盖另一大仓失败/低磁盘跳过，仍须走 24h 退避而非 7 天
    nowMs += SHADOW_GC_INTERVAL_MS + 1000;
    const hBackoff = makeHarness();
    hBackoff.setGc(async (root) => {
      if (root === '/small-unchanged') return { beforeBytes: 100, afterBytes: 100, skippedUnchanged: true };
      return { beforeBytes: 1000, afterBytes: 1000, skippedLowDisk: true };
    });
    hBackoff.sessions.push({ id: 'a', cwd: '/small-unchanged' }, { id: 'b', cwd: '/big-low-disk' });
    const resBackoff = await hBackoff.guard.maintenance('startup');
    expect(resBackoff.gc?.skippedLowDiskRepos).toBe(1);
    const written = JSON.parse(readFileSync(join(dirs[0]!, 'shadow-git', 'maintenance.json'), 'utf8')) as { lastGc: number };
    expect(written.lastGc).toBe(nowMs - SHADOW_GC_INTERVAL_MS + SHADOW_GC_FAILURE_BACKOFF_MS);
  });

  it('destroyRepo 与 maintenance 严格串行不并发交错，且多模式排队时同模式单飞去重不互相覆盖', async () => {
    const order: string[] = [];
    let releaseDestroy!: () => void;
    let releaseClean!: () => void;
    const h = makeHarness();
    h.sessions.push({ id: 's1', cwd: '/proj-q' });
    h.setDestroyRepo(async () => {
      order.push('destroy:start');
      await new Promise<void>((r) => {
        releaseDestroy = r;
      });
      order.push('destroy:end');
      return 123;
    });
    h.setSweep(async (_roots, opts) => {
      const label = opts.removeOrphans ? 'clean' : 'other';
      order.push(`${label}:start`);
      if (opts.removeOrphans) {
        await new Promise<void>((r) => {
          releaseClean = r;
        });
      }
      order.push(`${label}:end`);
      return { removedRepos: opts.removeOrphans ? 1 : 0, removedTmpPacks: 0, freedBytes: 0 };
    });

    // 1. destroyRepo 进行中时发起 clean 与 gc，绝不得抢跑与 destroyRepo 并发
    const pDestroy = h.guard.destroyRepo('a'.repeat(40));
    const pClean1 = h.guard.maintenance('clean');
    const pGc = h.guard.maintenance('gc');
    // 2. 多模式排队下，重复请求 clean 必须命中 pendingByMode 单飞去重（不被 pGc 覆盖）
    const pClean2 = h.guard.maintenance('clean');
    expect(pClean2).toBe(pClean1);
    expect(order).toEqual(['destroy:start']);

    releaseDestroy();
    await pDestroy;
    // destroy 结束后才启动 clean，且 gc 仍在等待 clean 完成
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['destroy:start', 'destroy:end', 'clean:start']);

    releaseClean();
    await Promise.all([pClean1, pGc]);
    expect(order).toEqual(['destroy:start', 'destroy:end', 'clean:start', 'clean:end', 'other:start', 'other:end']);

    // 3. destroyRepo 抛错时必须补发 maintain/destroy-repo status:'error' 观测事件，且队列复位不卡死后续 maintenance
    const hErr = makeHarness();
    hErr.sessions.push({ id: 's1', cwd: '/proj-err' });
    hErr.setDestroyRepo(async () => {
      throw new Error('active turn blocks destroy');
    });
    const events: ShadowGitAllEvent[] = [];
    const onEv = (ev: ShadowGitAllEvent): void => {
      if (ev.scope === 'maintain' && ev.phase === 'destroy-repo') events.push(ev);
    };
    shadowEventBus.on('shadow-git-event', onEv);
    try {
      await expect(hErr.guard.destroyRepo('c'.repeat(40))).rejects.toThrow('active turn blocks destroy');
      const afterErr = await hErr.guard.maintenance('clean');
      expect(afterErr.clean).toEqual(EMPTY_CLEAN);
    } finally {
      shadowEventBus.off('shadow-git-event', onEv);
    }
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      phase: 'destroy-repo',
      status: 'error',
      error: 'active turn blocks destroy',
      removedRepos: 0,
    });
  });

  it('startup skipIfBusy 两阶段跳过忙仓、不推进 7 天标记并返回显式 skipped-busy 状态；显式 gc/clean/prune-archived 永不跳过', async () => {
    const base = dirs[0]!;
    mkdirSync(join(base, 'shadow-git'), { recursive: true });
    mkdirSync(join(base, 'worktrees', 'dead0001'), { recursive: true });
    const deadWt = join(base, 'worktrees', 'dead0001', 'cs-phase2');
    const busyRoot = '/busy-root';
    const idleRoot = '/idle-root';
    const prevMarker = nowMs - SHADOW_GC_INTERVAL_MS - 10_000;
    writeMarker(base, prevMarker);

    const h = makeHarness();
    h.sessions.push(
      { id: 's-busy', cwd: busyRoot },
      { id: 's-idle', cwd: idleRoot },
      { id: 's-dead', cwd: deadWt, hasWorktreeMeta: false },
    );
    let deadChecks = 0;
    h.setIsRepoLocked((root) => {
      if (root === busyRoot) return true; // 阶段一：等待前直接跳过
      if (root === deadWt) {
        deadChecks += 1;
        return deadChecks >= 2; // 阶段二：isDeadManagedWorktree 异步完成后变忙
      }
      return false;
    });
    h.setGc(async (root) => {
      if (root === idleRoot) return { beforeBytes: 100, afterBytes: 40 };
      return { beforeBytes: 50, afterBytes: 50, skippedBusy: true };
    });

    const events: ShadowGitAllEvent[] = [];
    const onEv = (ev: ShadowGitAllEvent): void => {
      if (ev.scope === 'maintain' && ev.phase === 'startup') events.push(ev);
    };
    shadowEventBus.on('shadow-git-event', onEv);
    let res;
    try {
      res = await h.guard.maintenance('startup', { skipIfBusy: true });
    } finally {
      shadowEventBus.off('shadow-git-event', onEv);
    }
    expect(h.gcCalls.map((c) => c.root)).toEqual([idleRoot]);
    expect(h.gcControls).toEqual([{ root: idleRoot, control: { skipIfBusy: true } }]);
    expect(res.skippedBusyRepos).toBe(2);
    expect(res.status).toBe('skipped-busy');
    expect(res.gc).toEqual({ repos: 1, beforeBytes: 100, afterBytes: 40, skippedBusyRepos: 2 });
    // 有忙仓被跳过时绝不推进 7 天标记
    expect(JSON.parse(readFileSync(markerPath(base), 'utf8'))).toEqual({ lastGc: prevMarker });
    expect(events[0]?.status).toBe('warn');

    // gcShadow 返回 skippedBusy:true 时同样计入 skippedBusyRepos 且不推进标记
    const hHostBusy = makeHarness();
    hHostBusy.sessions.push({ id: 's1', cwd: idleRoot });
    hHostBusy.setGc(async () => ({ beforeBytes: 100, afterBytes: 100, skippedBusy: true }));
    const rHostBusy = await hHostBusy.guard.maintenance('startup', { skipIfBusy: true });
    expect(rHostBusy).toMatchObject({
      skippedBusyRepos: 1,
      status: 'skipped-busy',
      gc: { repos: 0, beforeBytes: 0, afterBytes: 0, skippedBusyRepos: 1 },
    });
    expect(JSON.parse(readFileSync(markerPath(base), 'utf8'))).toEqual({ lastGc: prevMarker });

    // 显式 gc / clean / prune-archived 即使传入 skipIfBusy:true 且仓库持锁也绝不跳过
    const hExplicit = makeHarness();
    hExplicit.sessions.push({ id: 's1', cwd: busyRoot, archived: true, archivedAt: nowMs - 2 * DAY_MS });
    hExplicit.setIsRepoLocked(() => true);
    hExplicit.setGc(async () => ({ beforeBytes: 100, afterBytes: 50, skippedBusy: true }));
    const rGc = await hExplicit.guard.maintenance('gc', { skipIfBusy: true });
    expect(hExplicit.gcCalls.map((c) => c.root)).toEqual([busyRoot]);
    expect(hExplicit.gcControls).toEqual([]);
    expect(rGc.skippedBusyRepos).toBeUndefined();
    expect(rGc.gc).toEqual({ repos: 1, beforeBytes: 100, afterBytes: 50 });
    expect(JSON.parse(readFileSync(markerPath(base), 'utf8'))).toEqual({ lastGc: nowMs });

    await hExplicit.guard.maintenance('prune-archived', { skipIfBusy: true });
    expect(hExplicit.gcCalls).toHaveLength(2);
    await hExplicit.guard.maintenance('clean', { skipIfBusy: true });
    expect(hExplicit.sweepCalls[hExplicit.sweepCalls.length - 1]?.removeOrphans).toBe(true);
  });

  it('startup 单飞合并方向正确：不跳过调用方不合并进跳过运行；跳过调用方可合并进完整运行', async () => {
    const base = dirs[0]!;
    const prevMarker = nowMs - SHADOW_GC_INTERVAL_MS - 10_000;
    writeMarker(base, prevMarker);

    // Case 1: existing.skipIfBusy=true, incoming skipIfBusy=false -> 绝不合并，必须排队补跑完整 startup
    const h1 = makeHarness();
    h1.sessions.push({ id: 's1', cwd: '/r1' });
    let locked = true;
    h1.setIsRepoLocked(() => locked);
    let releaseFirstSweep!: () => void;
    let sweepCount = 0;
    h1.setSweep(async () => {
      sweepCount += 1;
      if (sweepCount === 1) {
        await new Promise<void>((r) => {
          releaseFirstSweep = r;
        });
      } else {
        locked = false;
      }
      return EMPTY_CLEAN;
    });
    const pSkip = h1.guard.maintenance('startup', { skipIfBusy: true });
    const pFull = h1.guard.maintenance('startup');
    expect(pFull).not.toBe(pSkip);
    releaseFirstSweep();
    const [rSkip, rFull] = await Promise.all([pSkip, pFull]);
    expect(rSkip.status).toBe('skipped-busy');
    expect(rSkip.skippedBusyRepos).toBe(1);
    expect(rFull.skippedBusyRepos).toBeUndefined();
    expect(h1.gcCalls.map((c) => c.root)).toEqual(['/r1']);
    expect(JSON.parse(readFileSync(markerPath(base), 'utf8'))).toEqual({ lastGc: nowMs });

    // Case 2: existing.skipIfBusy=false, incoming skipIfBusy=true -> 直接合并进完整运行，不重复排队
    const h2 = makeHarness();
    h2.sessions.push({ id: 's1', cwd: '/r1' });
    let releaseFullSweep!: () => void;
    h2.setSweep(async () => {
      await new Promise<void>((r) => {
        releaseFullSweep = r;
      });
      return EMPTY_CLEAN;
    });
    const pFullFirst = h2.guard.maintenance('startup');
    const pSkipSecond = h2.guard.maintenance('startup', { skipIfBusy: true });
    expect(pSkipSecond).toBe(pFullFirst);
    releaseFullSweep();
    await Promise.all([pFullFirst, pSkipSecond]);
    expect(h2.sweepCalls).toHaveLength(1);
  });

  it('AbortSignal 预中止/仓间中止/gc 中止均不吞错、不标 success、不推进 7 天标记，且排队中止不误伤在途维护', async () => {
    const base = dirs[0]!;
    const prevMarker = nowMs - SHADOW_GC_INTERVAL_MS - 10_000;
    writeMarker(base, prevMarker);

    // 1. 预中止：零副作用立即拒绝
    const hPre = makeHarness();
    hPre.sessions.push({ id: 's1', cwd: '/r1' });
    const acPre = new AbortController();
    acPre.abort(new DOMException('pre-aborted', 'AbortError'));
    await expect(hPre.guard.maintenance('startup', { signal: acPre.signal })).rejects.toThrow(/pre-aborted/);
    expect(hPre.sweepCalls).toHaveLength(0);
    expect(hPre.gcCalls).toHaveLength(0);
    expect(JSON.parse(readFileSync(markerPath(base), 'utf8'))).toEqual({ lastGc: prevMarker });

    // 2. 仓间中止：停止处理后续仓库、发 status:'error' 事件、不推进 marker
    const hMid = makeHarness();
    hMid.sessions.push({ id: 's1', cwd: '/r1' }, { id: 's2', cwd: '/r2' });
    const acMid = new AbortController();
    hMid.setGc(async (root) => {
      if (root === '/r1') acMid.abort(new DOMException('mid-abort', 'AbortError'));
      return { beforeBytes: 100, afterBytes: 50 };
    });
    const events: ShadowGitAllEvent[] = [];
    const onEv = (ev: ShadowGitAllEvent): void => {
      if (ev.scope === 'maintain' && ev.phase === 'startup') events.push(ev);
    };
    shadowEventBus.on('shadow-git-event', onEv);
    try {
      await expect(hMid.guard.maintenance('startup', { signal: acMid.signal })).rejects.toThrow(/mid-abort/);
    } finally {
      shadowEventBus.off('shadow-git-event', onEv);
    }
    expect(hMid.gcCalls.map((c) => c.root)).toEqual(['/r1']);
    expect(events[0]?.status).toBe('error');
    expect(JSON.parse(readFileSync(markerPath(base), 'utf8'))).toEqual({ lastGc: prevMarker });

    // 3. gcShadow 执行中抛中止：绝不吞进 failedRepos，原样拒绝
    const hInGc = makeHarness();
    hInGc.sessions.push({ id: 's1', cwd: '/r1' }, { id: 's2', cwd: '/r2' });
    const acInGc = new AbortController();
    hInGc.setGc(async () => {
      const err = new DOMException('gc-aborted', 'AbortError');
      acInGc.abort(err);
      throw err;
    });
    await expect(hInGc.guard.maintenance('startup', { signal: acInGc.signal })).rejects.toThrow(/gc-aborted/);
    expect(hInGc.gcCalls).toHaveLength(1);
    expect(JSON.parse(readFileSync(markerPath(base), 'utf8'))).toEqual({ lastGc: prevMarker });

    // 4. 排队等待期间中止：作业 #2 在作业 #1 仍阻塞时**立即**拒绝，不破坏作业 #1，也不影响后续作业 #3
    const hQueue = makeHarness();
    hQueue.sessions.push({ id: 's1', cwd: '/r1' });
    const order: string[] = [];
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    let sweepIdx = 0;
    hQueue.setSweep(async (_roots, opts) => {
      sweepIdx += 1;
      const tag = opts.removeOrphans ? `clean-${sweepIdx}` : `other-${sweepIdx}`;
      order.push(`${tag}:start`);
      if (sweepIdx === 1) {
        firstEntered();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      order.push(`${tag}:end`);
      return EMPTY_CLEAN;
    });
    const acQueued = new AbortController();
    const pFirst = hQueue.guard.maintenance('clean');
    await firstStarted;
    const pSecond = hQueue.guard.maintenance('startup', { signal: acQueued.signal });
    const pThird = hQueue.guard.maintenance('gc');
    acQueued.abort(new DOMException('queued-abort', 'AbortError'));
    // 关键：releaseFirst 尚未调用，pSecond 必须已立即拒绝
    await expect(pSecond).rejects.toThrow(/queued-abort/);
    expect(order).toEqual(['clean-1:start']);

    releaseFirst();
    await expect(pFirst).resolves.toEqual({ clean: EMPTY_CLEAN, gc: null });
    await pThird;
    expect(order).toEqual(['clean-1:start', 'clean-1:end', 'other-2:start', 'other-2:end']);
    expect((hQueue.guard as unknown as { queuePending: number }).queuePending).toBe(0);
  });
});
