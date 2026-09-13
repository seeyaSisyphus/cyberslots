/**
 * SessionManager worktree 写操作占用闸（runWorktreeOp）测试：
 *  - 同会话重入拒绝（双端同时触发 finalize 防双重 cleanup/热重启）；
 *  - 共享同一检出的其它会话回合忙/占用时拒绝（fork/换引擎分支共享检出）；
 *  - 占用期 prompt 拒绝、steer 返回 false（AI 回合不撞 cleanup 强删）；
 *  - 占用期 isSessionBusy = true（cron 改走排队）；占用结束全部恢复。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, SessionMeta, SessionWorktree } from '@shared/types';
import type { WorktreeQuickCommitEntry } from '@shared/ipc';
import { worktreeService } from '../worktree/WorktreeService';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-wtop-'));
  dirs.push(state.dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeSM(): SessionManager {
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [] as unknown[],
    engineDefaults: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    vision: { enabled: false, targets: [] },
    mcpManager: false,
    mcpServers: [],
  };
  return new SessionManager(
    { get: () => settings } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

const WT: SessionWorktree = {
  branch: 'cs/test-0001',
  entries: [{ sourceRepo: 'D:/repo', repoRoot: 'D:/repo', branch: 'cs/test-0001', path: 'D:/wt/cs-test-0001', managed: true, baseCommit: 'x' }],
};

function metaOf(id: string, engine: EngineId, partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: 'D:/repo',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...partial,
  } as SessionMeta;
}

interface Live {
  meta: SessionMeta;
  adapter: unknown;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
}

function injectSession(sm: SessionManager, meta: SessionMeta): Live {
  const live: Live = { meta, adapter: undefined, adapterLastUsedAt: 0, bgAlive: 0, bgPending: 0 };
  (sm as unknown as { sessions: Map<string, Live> }).sessions.set(meta.id, live);
  return live;
}

/** 挂起 quickCommit 直到手动放行，模拟占用窗口（deferred 先行创建，
 *  return 时 release 已就绪；同一 promise 供多次调用，放行后即刻全解）。 */
function hangQuickCommit(): { release: () => void } {
  let release!: () => void;
  const pending = new Promise<WorktreeQuickCommitEntry[]>((res) => {
    release = () => res([]);
  });
  vi.spyOn(worktreeService, 'quickCommit').mockImplementation(() => pending);
  return { release };
}

describe('worktree 写操作占用闸', () => {
  it('同会话重入拒绝（占用中第二个写操作被忙闸拦截）', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('a', 'codex', { worktree: WT }));
    const { release } = hangQuickCommit();
    const p1 = sm.worktreeQuickCommit({ sessionId: 'a', title: 't' });
    // 占用期 dispatching 信号在忙闸处先行拦截（runWorktreeOp 的「请勿重复触发」为兜底）。
    await expect(sm.worktreeMergeApply('a')).rejects.toThrow(/结束后才能合并/);
    release();
    await expect(p1).resolves.toMatchObject({ ok: true });
  });

  it('共享检出的其它会话回合忙 → 写操作拒绝', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('a', 'codex', { worktree: WT }));
    injectSession(sm, metaOf('b', 'kimi', { worktree: WT, status: 'running' }));
    vi.spyOn(worktreeService, 'quickCommit').mockResolvedValue([]);
    await expect(sm.worktreeQuickCommit({ sessionId: 'a', title: 't' })).rejects.toThrow(/共享的隔离区/);
  });

  it('占用期：本会话 prompt 拒绝、steer 返回 false、isSessionBusy 视忙', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('a', 'codex', { worktree: WT }));
    const { release } = hangQuickCommit();
    const p1 = sm.worktreeQuickCommit({ sessionId: 'a', title: 't' });
    // 让占用闸先落定（quickCommit 挂起在 runWorktreeOp 内）。
    await new Promise((r) => setTimeout(r, 0));
    expect(sm.isSessionBusy('a')).toBe(true);
    await expect(sm.prompt('a', 'hello')).rejects.toThrow(/合流\/迁移隔离区/);
    await expect(sm.steer('a', 'hello')).resolves.toBe(false);
    release();
    await expect(p1).resolves.toMatchObject({ ok: true });
    // 占用结束全部恢复（同一 deferred 已解，第二次提交立即通过）
    expect(sm.isSessionBusy('a')).toBe(false);
    await expect(sm.worktreeQuickCommit({ sessionId: 'a', title: 't2' })).resolves.toMatchObject({ ok: true });
  });

  it('占用期：共享检出的其它会话 prompt 同拒', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('a', 'codex', { worktree: WT }));
    injectSession(sm, metaOf('b', 'kimi', { worktree: WT }));
    const { release } = hangQuickCommit();
    const p1 = sm.worktreeQuickCommit({ sessionId: 'a', title: 't' });
    await new Promise((r) => setTimeout(r, 0));
    await expect(sm.prompt('b', 'hello')).rejects.toThrow(/合流\/迁移隔离区/);
    release();
    await p1;
  });

  it('非共享检出的其它会话不受影响', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('a', 'codex', { worktree: WT }));
    const other: SessionWorktree = {
      branch: 'cs/test-0002',
      entries: [{ sourceRepo: 'D:/repo2', repoRoot: 'D:/repo2', branch: 'cs/test-0002', path: 'D:/wt/cs-test-0002', managed: true, baseCommit: 'x' }],
    };
    injectSession(sm, metaOf('c', 'kimi', { worktree: other }));
    const { release } = hangQuickCommit();
    const p1 = sm.worktreeQuickCommit({ sessionId: 'a', title: 't' });
    await new Promise((r) => setTimeout(r, 0));
    expect(sm.isSessionBusy('c')).toBe(false);
    release();
    await p1;
  });
});
