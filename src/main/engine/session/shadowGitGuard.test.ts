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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ShadowCleanResult } from '@shared/ipc';
import type { EngineEvent, ShadowRefusal } from '@shared/types';

import { SHADOW_GC_INTERVAL_MS, ShadowGitGuard, type ShadowGitGuardHost } from './shadowGitGuard';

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
  sessions: Array<{ id: string; cwd: string }>;
  sweepCalls: Array<ReadonlySet<string>>;
  gcCalls: Array<{ root: string; ids: string[] }>;
  setNow: (value: number) => void;
  setSweep: (impl: (liveRoots: ReadonlySet<string>) => Promise<ShadowCleanResult>) => void;
  setGc: (impl: (root: string, ids: string[]) => Promise<{ beforeBytes: number; afterBytes: number } | null>) => void;
}

let dirs: string[] = [];
let nowMs = 1_000_000_000_000;

function makeHarness(opts: { userDataDir?: string } = {}): Harness {
  const dir = opts.userDataDir ?? dirs[dirs.length - 1]!;
  const forwarded: Forwarded[] = [];
  const sessions: Array<{ id: string; cwd: string }> = [];
  const sweepCalls: Array<ReadonlySet<string>> = [];
  const gcCalls: Array<{ root: string; ids: string[] }> = [];
  let sweepImpl: (liveRoots: ReadonlySet<string>) => Promise<ShadowCleanResult> = async () => EMPTY_CLEAN;
  let gcImpl: (root: string, ids: string[]) => Promise<{ beforeBytes: number; afterBytes: number } | null> = async () => ({
    beforeBytes: 10,
    afterBytes: 5,
  });
  const host: ShadowGitGuardHost = {
    listSessions: () => sessions,
    forward: (sessionId, event) => forwarded.push({ sessionId, event }),
    sweepShadow: (liveRoots) => {
      sweepCalls.push(liveRoots);
      return sweepImpl(liveRoots);
    },
    gcShadow: (root, ids) => {
      gcCalls.push({ root, ids });
      return gcImpl(root, ids);
    },
    userDataDir: () => dir,
    now: () => nowMs,
  };
  return {
    guard: new ShadowGitGuard(host),
    forwarded,
    sessions,
    sweepCalls,
    gcCalls,
    setNow: (value) => {
      nowMs = value;
    },
    setSweep: (impl) => {
      sweepImpl = impl;
    },
    setGc: (impl) => {
      gcImpl = impl;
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

  it('clean 不跑 gc 且 result.gc=null；liveRoots 只含非空 cwd', async () => {
    const h = makeHarness();
    h.sessions.push({ id: 'a', cwd: '/root-x' }, { id: 'b', cwd: '/other' }, { id: 'empty', cwd: '' });

    const res = await h.guard.maintenance('clean');

    expect(res.gc).toBeNull();
    expect(h.gcCalls).toHaveLength(0);
    expect(h.sweepCalls).toHaveLength(1);
    expect(h.sweepCalls[0]).toEqual(new Set(['/root-x', '/other']));
  });

  it('gc 强制跑、聚合 repos/bytes 并写 marker', async () => {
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

    expect(h.sweepCalls[0]).toEqual(new Set(['/root-x']));
    expect(h.gcCalls).toEqual([{ root: '/root-x', ids: ['x'] }]);
  });
});
