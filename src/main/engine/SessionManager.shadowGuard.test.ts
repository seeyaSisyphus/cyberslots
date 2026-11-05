/**
 * ShadowGitGuard 接线回归（Phase 1 抽取新增）。
 *
 * 既有 changeTracker.test.ts 只覆盖台账/diff/revert 语义（对
 * onShadowRefused / onShadowRecovered / sweepShadow / gcShadow 零命中），
 * src/main/engine/shadowGitGuard.test.ts 只测 ShadowGit.onRefused/onRecovered
 * 回调 —— 都不经过 SessionManager 的接线。本文件钉住：
 *  - 真实 changes.onShadowRefused/onShadowRecovered → guard 判拒去重广播/恢复广播；
 *  - sm.shadowMaintenance('clean'|'gc') 经真实门面委托到 ChangeTracker 并保持单飞；
 *  - cwd='' 会话不进入 liveRoots、不触发 gcShadow。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ShadowCleanResult } from '@shared/ipc';
import type { EngineEvent, SessionMeta, ShadowRefusal } from '@shared/types';

import { SessionManager } from './SessionManager';
import { ShadowGit } from './shadowGit';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const EMPTY_CLEAN: ShadowCleanResult = { removedRepos: 0, removedTmpPacks: 0, freedBytes: 0 };

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const sm of managers.splice(0)) await sm.flushMessageWrites().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-shadow-guard-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const sm = new SessionManager(
    {
      get: () =>
        ({
          cnyRate: 7.2,
          workspaces: [],
          engineDefaults: {},
          browserUse: { enabled: false },
          mcpManager: false,
          mcpServers: [],
          errorRetry: { enabled: false },
          notifications: { taskComplete: false, error: false },
        }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  return sm;
}

function metaOf(id: string, cwd: string): SessionMeta {
  return {
    id,
    engine: 'claude',
    title: id,
    cwd,
    chatMode: 'chat',
    modelId: 'deepseek-chat',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
}

interface SmInternals {
  sessions: Map<string, { meta: SessionMeta; adapter: unknown; adapterLastUsedAt: number; bgAlive: number; bgPending: number }>;
  forward: (sessionId: string, event: EngineEvent) => void;
  changes: {
    onShadowRefused?: (root: string, refusal: ShadowRefusal) => void;
    onShadowRecovered?: (root: string) => void;
    sweepShadow: (liveRoots: ReadonlySet<string>, opts: { removeOrphans: boolean }) => Promise<ShadowCleanResult>;
    gcShadow: (root: string, keepSessionIds: string[]) => Promise<{ beforeBytes: number; afterBytes: number } | null>;
  };
}

function internals(sm: SessionManager): SmInternals {
  return sm as unknown as SmInternals;
}

function injectSession(sm: SessionManager, id: string, cwd: string): void {
  internals(sm).sessions.set(id, {
    meta: metaOf(id, cwd),
    adapter: { dispose: async () => undefined },
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

/** 捕获 forward 的下发事件（guard 的 host.forward 是晚绑定，替换即生效）。 */
function captureForward(sm: SessionManager): Array<{ sessionId: string; event: EngineEvent }> {
  const forwarded: Array<{ sessionId: string; event: EngineEvent }> = [];
  internals(sm).forward = (sessionId, event) => {
    forwarded.push({ sessionId, event });
  };
  return forwarded;
}

describe('SessionManager ShadowGitGuard 接线', () => {
  it('changes.onShadowRefused 去重广播、onShadowRecovered 对称广播 null', () => {
    const sm = makeSM();
    injectSession(sm, 's1', '/root-x');
    injectSession(sm, 's2', '/root-x');
    injectSession(sm, 's3', '/other');
    const forwarded = captureForward(sm);
    const changes = internals(sm).changes;

    const refusal: ShadowRefusal = { reason: 'too-large', files: 100, bytes: 200 };
    changes.onShadowRefused!('/root-x', refusal);

    expect(forwarded.map((f) => f.sessionId)).toEqual(['s1', 's2']);
    for (const f of forwarded) {
      expect(f.event).toEqual({ type: 'session.shadowRefusal', refusal });
    }

    // 同判拒不再广播
    changes.onShadowRefused!('/root-x', { reason: 'too-large', files: 100, bytes: 200 });
    expect(forwarded).toHaveLength(2);

    // files 变化 → 再广播两条
    changes.onShadowRefused!('/root-x', { reason: 'too-large', files: 101, bytes: 200 });
    expect(forwarded).toHaveLength(4);

    // 恢复 → 两条 refusal:null
    changes.onShadowRecovered!('/root-x');
    expect(forwarded).toHaveLength(6);
    for (const f of forwarded.slice(4)) {
      expect(f.event).toEqual({ type: 'session.shadowRefusal', refusal: null });
    }

    // 未知 root → 不广播
    changes.onShadowRecovered!('/unknown');
    expect(forwarded).toHaveLength(6);
  });

  it('shadowMaintenance(clean) 委托显式删除模式、不跑 gc、cwd=空不进入 liveRoots', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', '/root-x');
    injectSession(sm, 's2', '/other');
    injectSession(sm, 'empty', '');
    const changes = internals(sm).changes;

    const sweep = vi.fn(async (_roots: ReadonlySet<string>) => EMPTY_CLEAN);
    const gc = vi.fn(async () => ({ beforeBytes: 1, afterBytes: 1 }));
    changes.sweepShadow = sweep;
    changes.gcShadow = gc;

    const res = await sm.shadowMaintenance('clean');

    expect(res.gc).toBeNull();
    expect(res.clean).toEqual(EMPTY_CLEAN);
    expect(gc).not.toHaveBeenCalled();
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(sweep).toHaveBeenCalledWith(new Set(['/root-x', '/other']), { removeOrphans: true });
  });

  it('shadowMaintenance(gc) 每个非空 root 各一次 gcShadow，清扫禁止删除整仓', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', '/root-x');
    injectSession(sm, 's2', '/other');
    injectSession(sm, 'empty', '');
    const changes = internals(sm).changes;

    const sweep = vi.fn(async (_roots: ReadonlySet<string>) => EMPTY_CLEAN);
    const gc = vi.fn(async (root: string, _ids: string[]) =>
      root === '/other' ? null : { beforeBytes: 100, afterBytes: 40 },
    );
    changes.sweepShadow = sweep;
    changes.gcShadow = gc;

    const res = await sm.shadowMaintenance('gc');

    expect(gc).toHaveBeenCalledTimes(2);
    expect(gc).toHaveBeenCalledWith('/root-x', ['s1']);
    expect(gc).toHaveBeenCalledWith('/other', ['s2']);
    expect(res.gc).toEqual({ repos: 1, beforeBytes: 100, afterBytes: 40 });
    expect(sweep).toHaveBeenCalledWith(new Set(['/root-x', '/other']), { removeOrphans: false });
  });

  it('sessions.json 损坏时 readiness=false，显式清理也不触达 sweep/gc', async () => {
    writeFileSync(join(state.dir, 'sessions.json'), '{not json');
    const sm = makeSM();
    const changes = internals(sm).changes;
    const sweep = vi.fn(async (_roots: ReadonlySet<string>) => EMPTY_CLEAN);
    const gc = vi.fn(async () => ({ beforeBytes: 1, afterBytes: 1 }));
    changes.sweepShadow = sweep;
    changes.gcShadow = gc;

    const res = await sm.shadowMaintenance('clean');

    expect(res).toEqual({ clean: EMPTY_CLEAN, gc: null });
    expect(sweep).not.toHaveBeenCalled();
    expect(gc).not.toHaveBeenCalled();
  });

  it('部分会话时启动维护真实链路仍保留所有影子仓库', async () => {
    const sm = makeSM();
    const included = join(state.dir, 'included');
    const omitted = join(state.dir, 'omitted');
    mkdirSync(included, { recursive: true });
    mkdirSync(omitted, { recursive: true });
    writeFileSync(join(included, 'a.txt'), 'a\n');
    writeFileSync(join(omitted, 'b.txt'), 'b\n');
    const shadow = new ShadowGit();
    expect(await shadow.snapshot(included)).toBeTruthy();
    expect(await shadow.snapshot(omitted)).toBeTruthy();
    const includedRepo = ShadowGit.repoNameFor(included);
    const omittedRepo = ShadowGit.repoNameFor(omitted);
    injectSession(sm, 's1', included);

    const res = await sm.shadowMaintenance('startup');

    expect(res.clean.removedRepos).toBe(0);
    expect(await shadow.listRepos()).toEqual(expect.arrayContaining([includedRepo, omittedRepo]));
  });

  it('shadowMaintenance 单飞：并发两次同一 promise，settle 后可重入', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', '/root-x');
    const changes = internals(sm).changes;

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sweep = vi.fn(async (_roots: ReadonlySet<string>) => {
      await gate;
      return EMPTY_CLEAN;
    });
    changes.sweepShadow = sweep;

    const p1 = sm.shadowMaintenance('clean');
    const p2 = sm.shadowMaintenance('clean');
    expect(p2).toBe(p1);
    expect(sweep).toHaveBeenCalledTimes(1);

    release();
    await expect(p1).resolves.toEqual({ clean: EMPTY_CLEAN, gc: null });

    const p3 = sm.shadowMaintenance('clean');
    expect(p3).not.toBe(p1);
    await p3;
    expect(sweep).toHaveBeenCalledTimes(2);
  });
});
