/**
 * project.list RPC 单测：
 * 1. 跨平台斜杠归一化（正反斜杠 D:\repo\app 与 D:/repo/app）去重合并为单个项目；
 * 2. 大小写与末尾斜杠归一化去重；
 * 3. worktree 会话归源仓库根（repoRoot），不暴露 userData 隔离检出，与源仓普通会话去重合并；
 * 4. 工作区内项目过滤（属于 settings.workspaces 的会话排除）；
 * 5. 按最近活跃时间（updatedAt）降序排序。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => true },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { RemoteProjectEntry } from '@shared/remote';
import type { SessionMeta, SessionWorktree } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';
import type { RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

function meta(partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: 't',
    cwd: 'D:\\ai-agent\\cyberslots',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 100,
    updatedAt: 100,
    pinned: false,
    capabilities: { goal: true, steer: true, fork: true, compact: true },
    ...partial,
  };
}

function makeService(
  metas: SessionMeta[],
  workspaces: Array<{ id: string; name: string; folders: string[] }> = [],
): RemoteService {
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({
        remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
        language: 'zh',
        workspaces,
      }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => metas,
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      isDispatching: () => false,
      isUndoing: () => false,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  return new RemoteService(deps, () => undefined);
}

describe('project.list RPC 去重与排序', () => {
  it('正反斜杠不同的同一路径合并为一个项目，消除重复 cyberslots', async () => {
    const svc = makeService([
      meta({ id: 's1', cwd: 'D:\\ai-agent\\cyberslots', updatedAt: 200 }),
      meta({ id: 's2', cwd: 'D:/ai-agent/cyberslots', updatedAt: 300 }),
      meta({ id: 's3', cwd: 'D:\\work\\demo-proxy', updatedAt: 150 }),
    ]);

    const res = (await svc.rpc.handle('project.list', {}, ctx)) as RemoteProjectEntry[];
    expect(res).toHaveLength(2);
    expect(res[0]!.name).toBe('cyberslots');
    expect(res[1]!.name).toBe('demo-proxy');
  });

  it('大小写与末尾斜杠不同的路径正确去重', async () => {
    const svc = makeService([
      meta({ id: 's1', cwd: 'D:\\ai-agent\\MyProject\\', updatedAt: 100 }),
      meta({ id: 's2', cwd: 'd:/ai-agent/myproject', updatedAt: 200 }),
    ]);

    const res = (await svc.rpc.handle('project.list', {}, ctx)) as RemoteProjectEntry[];
    expect(res).toHaveLength(1);
    expect(res[0]!.name.toLowerCase()).toBe('myproject');
  });

  it('worktree 会话贡献源仓库根，与同项目普通会话合并，不暴露隔离检出', async () => {
    const wt: SessionWorktree = {
      branch: 'cs/task-1',
      entries: [
        {
          sourceRepo: 'D:\\ai-agent\\cyberslots',
          repoRoot: 'D:/ai-agent/cyberslots',
          branch: 'cs/task-1',
          path: 'C:\\Users\\user\\AppData\\Roaming\\CyberSlots\\worktrees\\e4d32c21\\cs-task-1',
          managed: true,
          baseCommit: 'abc',
          baseBranch: 'main',
        },
      ],
    };

    const svc = makeService([
      meta({ id: 's1', cwd: 'C:\\Users\\user\\AppData\\Roaming\\CyberSlots\\worktrees\\e4d32c21\\cs-task-1', worktree: wt, updatedAt: 500 }),
      meta({ id: 's2', cwd: 'D:\\ai-agent\\cyberslots', updatedAt: 200 }),
    ]);

    const res = (await svc.rpc.handle('project.list', {}, ctx)) as RemoteProjectEntry[];
    expect(res).toHaveLength(1);
    expect(res[0]!.name).toBe('cyberslots');
    expect(res[0]!.cwd).not.toContain('worktrees');
  });

  it('排除归属现有工作区的会话', async () => {
    const svc = makeService(
      [
        meta({ id: 's1', cwd: 'D:\\ai-agent\\cyberslots', workspaceId: 'ws-1' }),
        meta({ id: 's2', cwd: 'D:\\work\\demo-proxy' }),
      ],
      [{ id: 'ws-1', name: 'WS', folders: ['D:\\ai-agent\\cyberslots'] }],
    );

    const res = (await svc.rpc.handle('project.list', {}, ctx)) as RemoteProjectEntry[];
    expect(res).toHaveLength(1);
    expect(res[0]!.name).toBe('demo-proxy');
  });

  it('按 updatedAt 降序排序', async () => {
    const svc = makeService([
      meta({ id: 's1', cwd: 'D:\\p1', updatedAt: 100 }),
      meta({ id: 's2', cwd: 'D:\\p2', updatedAt: 300 }),
      meta({ id: 's3', cwd: 'D:\\p3', updatedAt: 200 }),
    ]);

    const res = (await svc.rpc.handle('project.list', {}, ctx)) as RemoteProjectEntry[];
    expect(res.map((r) => r.name)).toEqual(['p2', 'p3', 'p1']);
  });

  it('derivedFamilyTimestamps（含 XAgent 冒泡时间戳）带动所属项目排到前排且不改写宿主 updatedAt', async () => {
    const m1 = meta({ id: 's1', cwd: 'D:\\p1', updatedAt: 100 });
    const m2 = meta({ id: 's2', cwd: 'D:\\p2', updatedAt: 300 });
    const svc = makeService([m1, m2]);
    (svc as unknown as { deps: RemoteServiceDeps }).deps.sessions.derivedFamilyTimestamps = () =>
      new Map([
        ['s1', 900],
        ['s2', 300],
      ]);

    const res = (await svc.rpc.handle('project.list', {}, ctx)) as RemoteProjectEntry[];
    expect(res.map((r) => r.name)).toEqual(['p1', 'p2']);
    expect(m1.updatedAt).toBe(100);
  });
});
