/**
 * opencode 引擎把会话搬到新目录（`session.moved` / worktree 工具）时，
 * SessionManager 必须同步 meta.cwd/engineSessionCwd、重置跨根变更台账、并公告。
 *
 * 为什么必须有这组锚点：opencode v2 的 `session_move` 与 `worktree_*` 工具让模型
 * 能在回合安全边界把会话搬到 worktree/别的目录；适配器只负责更新自己的请求目录，
 * 主进程若不同步 meta，重启后 `cwdBoundResumeBlocked` 会误判 resume 失配 → 新建
 * 会话丢上下文，且 changeTracker 会拿旧根基线去 diff 新根（list/revert 全失效）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, SessionMeta, SessionWorktree, UnifiedMessage } from '@shared/types';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-oc-move-'));
  dirs.push(state.dir);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function injectSession(sm: SessionManager, id: string, patch: Partial<SessionMeta>): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: {
      id,
      engine: 'opencode',
      title: id,
      cwd: '/tmp/old',
      chatMode: 'work',
      modelId: 'm',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      ...patch,
    } as SessionMeta,
    adapter: null,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

interface Internals {
  onEngineEvent: (id: string, e: EngineEvent) => void;
  changes: { rebindRoot: (id: string, root: string, running: boolean) => Promise<void> };
  getMessages: (id: string) => UnifiedMessage[];
  sessions: Map<string, { meta: SessionMeta }>;
  pinEngineSessionCwd: (s: { meta: SessionMeta }) => void;
}

const internals = (sm: SessionManager): Internals => sm as unknown as Internals;

describe('SessionManager opencode 会话目录漂移', () => {
  it('★ session.meta.cwd 变化 → meta/engineSessionCwd 同步、变更台账 rebind、系统公告', () => {
    const sm = makeSM();
    injectSession(sm, 's1', { cwd: '/tmp/old', engineSessionCwd: '/tmp/old' });
    const i = internals(sm);
    const rebind = vi.spyOn(i.changes, 'rebindRoot').mockResolvedValue(undefined);

    i.onEngineEvent('s1', {
      type: 'session.meta',
      patch: { cwd: '/tmp/new', engineSessionCwd: '/tmp/new' },
    });

    const meta = i.sessions.get('s1')!.meta;
    expect(meta.cwd).toBe('/tmp/new');
    expect(meta.engineSessionCwd).toBe('/tmp/new');
    // 回合已结束（idle）：只清账，不重建 pending。
    expect(rebind).toHaveBeenCalledWith('s1', '/tmp/new', false);
    const notes = i.getMessages('s1').filter((m) => m.kind === 'system');
    expect(notes.some((m) => String((m as { text?: string }).text ?? '').includes('/tmp/new'))).toBe(true);
  });

  it('★ 回合中移动 → rebindRoot(running=true)（移动后编辑仍可归属）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', { cwd: '/tmp/old', engineSessionCwd: '/tmp/old', status: 'running' });
    const i = internals(sm);
    const rebind = vi.spyOn(i.changes, 'rebindRoot').mockResolvedValue(undefined);

    i.onEngineEvent('s1', {
      type: 'session.meta',
      patch: { cwd: '/tmp/new', engineSessionCwd: '/tmp/new' },
    });

    expect(rebind).toHaveBeenCalledWith('s1', '/tmp/new', true);
  });

  it('★ 同目录（尾斜杠/./ 差异）不触发 rebind 与公告', () => {
    const sm = makeSM();
    injectSession(sm, 's1', { cwd: '/tmp/repo', engineSessionCwd: '/tmp/repo' });
    const i = internals(sm);
    const rebind = vi.spyOn(i.changes, 'rebindRoot').mockResolvedValue(undefined);

    i.onEngineEvent('s1', { type: 'session.meta', patch: { cwd: '/tmp/./repo/' } });

    expect(rebind).not.toHaveBeenCalled();
    expect(i.getMessages('s1').filter((m) => m.kind === 'system')).toHaveLength(0);
  });

  it('★ engineSessionCwd 缺省时由 handler 补写为新 cwd（防 resume 失配误判）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', { cwd: '/tmp/old' });
    const i = internals(sm);
    vi.spyOn(i.changes, 'rebindRoot').mockResolvedValue(undefined);

    i.onEngineEvent('s1', { type: 'session.meta', patch: { cwd: '/tmp/new' } });

    expect(i.sessions.get('s1')!.meta.engineSessionCwd).toBe('/tmp/new');
  });

  it('★ 新 cwd 仍在旧 worktree 内 → 保留 worktree 归属', () => {
    const sm = makeSM();
    injectSession(sm, 's1', {
      cwd: '/tmp/wt',
      engineSessionCwd: '/tmp/wt',
      worktree: {
        branch: 'b',
        entries: [
          { sourceRepo: '/tmp/src', repoRoot: '/tmp/src', branch: 'b', path: '/tmp/wt', managed: true, baseCommit: 'abc' },
        ],
      } as SessionWorktree,
    });
    const i = internals(sm);
    vi.spyOn(i.changes, 'rebindRoot').mockResolvedValue(undefined);

    i.onEngineEvent('s1', { type: 'session.meta', patch: { cwd: '/tmp/wt/sub' } });

    expect(i.sessions.get('s1')!.meta.worktree).toBeDefined();
  });

  it('★ 新 cwd 不在旧 worktree 内 → 摘掉 worktree 归属', () => {
    const sm = makeSM();
    injectSession(sm, 's1', {
      cwd: '/tmp/wt',
      engineSessionCwd: '/tmp/wt',
      worktree: {
        branch: 'b',
        entries: [
          { sourceRepo: '/tmp/src', repoRoot: '/tmp/src', branch: 'b', path: '/tmp/wt', managed: true, baseCommit: 'abc' },
        ],
      } as SessionWorktree,
    });
    const i = internals(sm);
    vi.spyOn(i.changes, 'rebindRoot').mockResolvedValue(undefined);

    i.onEngineEvent('s1', { type: 'session.meta', patch: { cwd: '/tmp/other' } });

    expect(i.sessions.get('s1')!.meta.worktree).toBeUndefined();
  });

  it('★ pinEngineSessionCwd：cwd 绑死引擎缺省锚点时钉住旧 cwd（防用户换目录被对账倒回）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', { engine: 'opencode', cwd: '/tmp/old' });
    const i = internals(sm);
    const live = i.sessions.get('s1')!;

    i.pinEngineSessionCwd(live);

    expect(live.meta.engineSessionCwd).toBe('/tmp/old');
  });
});
