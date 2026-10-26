/**
 * Pi · worktree fork 必须由**目标 cwd 的进程**重建会话（R3 P1-1 回归）。
 *
 * 官方 `SessionManager.open` 用**会话头里的 cwd** 运行工具；源进程内 `clone` 写的新头
 * cwd 仍是源 worktree A。分支 UI 显示 B 而 read/bash/edit/write 全在 A → 隔离与归属
 * 双破坏，且 `engineSessionCwd` 会被写成 B 永久掩盖。
 *
 * 本测试钉死编排层决策：cwd 变更的 cwd 绑定引擎**不得**调 `adapter.fork()`，改走
 * `forkSource()`，分支 meta 落 `forkPendingFromId`（分支首启 `--fork` 在 B 重建头）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineAdapter } from '../src/main/engine/EngineAdapter';
import { SessionManager } from '../src/main/engine/SessionManager';
import { worktreeService } from '../src/main/worktree/WorktreeService';
import type { SessionMeta, SessionWorktree } from '@shared/types';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-pi-wt-fork-'));
  dirs.push(state.dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeSM(): SessionManager {
  return new SessionManager(
    {
      get: () => ({
        cnyRate: 7.2,
        workspaceAutoTrust: true,
        workspaces: [],
        engineDefaults: {},
        browserUse: { enabled: false },
        computerUse: undefined,
        vision: { enabled: false, targets: [] },
        mcpManager: false,
        mcpServers: [],
        errorRetry: { enabled: false },
        notifications: { taskComplete: false, error: false },
      }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

const WT_A: SessionWorktree = {
  branch: 'cs/a',
  entries: [{ sourceRepo: '/repoA', repoRoot: '/repoA', branch: 'cs/a', path: '/repoA', managed: true, baseCommit: 'x' }],
};
const WT_B: SessionWorktree = {
  branch: 'cs/b',
  entries: [{ sourceRepo: '/repoA', repoRoot: '/repoA', branch: 'cs/b', path: '/repoB', managed: true, baseCommit: 'x' }],
};

function injectParent(sm: SessionManager, meta: Partial<SessionMeta>, adapter: Partial<EngineAdapter>): void {
  const it = sm as unknown as {
    sessions: Map<string, { meta: SessionMeta; adapter: unknown; adapterLastUsedAt: number; bgAlive: number; bgPending: number }>;
    messageStore: { append: (s: string, m: unknown) => void };
  };
  it.sessions.set('p1', {
    meta: {
      id: 'p1',
      engine: 'pi',
      title: '父',
      cwd: '/repoA',
      chatMode: 'work',
      modelId: 'anthropic/claude-sonnet-4',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      engineSessionId: '/sessions/src.jsonl',
      ...meta,
    } as SessionMeta,
    adapter,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
  it.messageStore.append('p1', { kind: 'user', id: 'u1', turnId: 1, text: '问', createdAt: 1 });
  it.messageStore.append('p1', { kind: 'text', id: 'a1', turnId: 1, text: '答', streaming: false, createdAt: 1 });
}

describe('Pi worktree fork · cwd 变更走惰性分叉（不在源 worktree 里 clone）', () => {
  it('★ worktree fork：不调 adapter.fork，改 forkSource；分支 cwd=B 且落 forkPendingFromId', async () => {
    const sm = makeSM();
    const forkSpy = vi.spyOn(worktreeService, 'forkFrom').mockResolvedValue({
      worktree: WT_B,
      warnings: [],
      pathMap: [{ from: '/repoA', to: '/repoB' }],
    });
    vi.spyOn(worktreeService, 'markOwnership').mockResolvedValue(undefined);
    const nativeFork = vi.fn(async () => ({ engineSessionId: '/sessions/clone.jsonl' }));
    const forkSource = vi.fn(async () => ({ threadId: '/sessions/src.jsonl' }));
    injectParent(sm, { worktree: WT_A }, { fork: nativeFork, forkSource, dispose: async () => undefined });

    const branch = await sm.fork('p1');

    expect(forkSpy).toHaveBeenCalledTimes(1);
    // 源进程内 clone 会写「头 cwd=A」的新会话 —— 绝不能走。
    expect(nativeFork).not.toHaveBeenCalled();
    expect(forkSource).toHaveBeenCalledTimes(1);
    expect(branch.cwd).toBe('/repoB');
    expect(branch.forkPendingFromId).toBe('/sessions/src.jsonl');
    expect(branch.engineSessionId).toBeUndefined();
    // 惰性原生分叉不带种子（否则双份灌历史）。
    expect(branch.contextSeed).toBeUndefined();
    expect(branch.worktree).toBe(WT_B);
  });

  it('对照：非 worktree 的 Pi fork 仍用原生 clone（cwd 未变）', async () => {
    const sm = makeSM();
    const nativeFork = vi.fn(async () => ({ engineSessionId: '/sessions/clone.jsonl' }));
    const forkSource = vi.fn(async () => ({ threadId: '/sessions/src.jsonl' }));
    injectParent(sm, { cwd: '/repoA' }, { fork: nativeFork, forkSource, dispose: async () => undefined });

    const branch = await sm.fork('p1');

    expect(nativeFork).toHaveBeenCalledTimes(1);
    expect(forkSource).not.toHaveBeenCalled();
    expect(branch.engineSessionId).toBe('/sessions/clone.jsonl');
    expect(branch.cwd).toBe('/repoA');
  });
});
