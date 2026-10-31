/**
 * session.setArchived / session.delete 的应用服务锚点。
 *
 * 远程守卫（4004 / 4011 / 4009）必须原样保留，级联则必须交给显式注入的
 * `application.sessionLifecycle` —— 这两点任一丢失都会让手机端与桌面行为分叉。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  writeMobileLogs: vi.fn(),
}));

import type { SessionMeta } from '@shared/types';
import type { ApplicationServices } from '../composition/application';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

function meta(partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: 't',
    cwd: '/tmp/project',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    capabilities: { goal: true, steer: true, fork: true, compact: true },
    ...partial,
  };
}

function harness(opts: {
  sessions?: SessionMeta[];
  raceActive?: boolean;
  dispatching?: boolean;
  deleteError?: Error;
} = {}) {
  const lifecycle = {
    archive: vi.fn(),
    delete: vi.fn(async () => {
      if (opts.deleteError) throw opts.deleteError;
    }),
  };
  const application = { settings: {}, sessionLifecycle: lifecycle } as unknown as ApplicationServices;
  const sessions = {
    list: () => opts.sessions ?? [meta()],
    isDispatching: () => opts.dispatching ?? false,
    isUndoing: () => false,
    // 这些是 fallback 路径（或旧实现）会直接调用的方法：注入生效时不得被触碰。
    setArchived: vi.fn(),
    delete: vi.fn(async () => undefined),
  };
  const rpc = new RpcHandler({
    settings: { get: () => ({ language: 'zh' }) },
    sessions,
    notifications: {},
    cron: {},
    registry: {},
    tracker: {},
    service: { push: vi.fn() },
    webPush: {},
    race: opts.raceActive ? { list: () => [{ parentSessionId: 's1', stage: 'racing', interrupted: false }] } : undefined,
    application,
  } as never);
  return { rpc, lifecycle, sessions };
}

describe('session.delete — 远程守卫保持', () => {
  it('未归档会话 → 4004，且不触碰级联服务', async () => {
    const { rpc, lifecycle } = harness();
    await expect(rpc.handle('session.delete', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4004 });
    expect(lifecycle.delete).not.toHaveBeenCalled();
  });

  it('sidechat / 赛马分支 → 4004（归档页只删普通会话）', async () => {
    const sidechat = harness({ sessions: [meta({ archived: true, sidechat: true })] });
    await expect(sidechat.rpc.handle('session.delete', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4004 });
    expect(sidechat.lifecycle.delete).not.toHaveBeenCalled();

    const race = harness({ sessions: [meta({ archived: true, raceId: 'r1' })] });
    await expect(race.rpc.handle('session.delete', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4004 });
    expect(race.lifecycle.delete).not.toHaveBeenCalled();
  });

  it('成功路径走注入的服务，不传 opts（与原远程行为一致）', async () => {
    const { rpc, lifecycle, sessions } = harness({ sessions: [meta({ archived: true })] });
    await expect(rpc.handle('session.delete', { sessionId: 's1' }, ctx)).resolves.toEqual({});

    expect(lifecycle.delete.mock.calls).toEqual([['s1']]);
    expect(sessions.delete).not.toHaveBeenCalled();
  });

  it('级联异常如实上抛，不冒报成功', async () => {
    const { rpc } = harness({ sessions: [meta({ archived: true })], deleteError: new Error('worktree not merged') });
    await expect(rpc.handle('session.delete', { sessionId: 's1' }, ctx)).rejects.toThrow('worktree not merged');
  });
});

describe('session.setArchived — 远程守卫保持', () => {
  it('锁定会话归档 → 4011，服务不被调用', async () => {
    const { rpc, lifecycle } = harness({ sessions: [meta({ locked: true })] });
    await expect(rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4011 });
    expect(lifecycle.archive).not.toHaveBeenCalled();
  });

  it('执行中 / 发送在途 / 赛马进行中 → 4009', async () => {
    const running = harness({ sessions: [meta({ status: 'running' })] });
    await expect(running.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4009 });
    expect(running.lifecycle.archive).not.toHaveBeenCalled();

    const dispatching = harness({ dispatching: true });
    await expect(dispatching.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4009 });

    const raceActive = harness({ raceActive: true });
    await expect(raceActive.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4009 });
    expect(raceActive.lifecycle.archive).not.toHaveBeenCalled();
  });

  it('归档成功走注入的服务（会话→定时任务→通知的级联不在 RPC 内重写）', async () => {
    const { rpc, lifecycle, sessions } = harness();
    await expect(rpc.handle('session.setArchived', { sessionId: 's1', archived: true }, ctx)).resolves.toEqual({});

    expect(lifecycle.archive.mock.calls).toEqual([['s1', true]]);
    expect(sessions.setArchived).not.toHaveBeenCalled();
  });

  it('已归档会话还原：archived=false 透传给服务', async () => {
    const { rpc, lifecycle } = harness({ sessions: [meta({ archived: true })] });
    await expect(rpc.handle('session.setArchived', { sessionId: 's1', archived: false }, ctx)).resolves.toEqual({});
    expect(lifecycle.archive.mock.calls).toEqual([['s1', false]]);
  });
});

describe('sidechat.close — 级联共用应用服务', () => {
  it('成功路径走注入的 delete 服务（不再直接 sessions.delete，避免级联分叉）', async () => {
    const { rpc, lifecycle, sessions } = harness({ sessions: [meta({ sidechat: true })] });
    await expect(rpc.handle('sidechat.close', { sessionId: 's1' }, ctx)).resolves.toEqual({});

    expect(lifecycle.delete.mock.calls).toEqual([['s1']]);
    expect(sessions.delete).not.toHaveBeenCalled();
  });

  it('守卫保持：普通会话 → 4004，服务不被调用', async () => {
    const { rpc, lifecycle } = harness();
    await expect(rpc.handle('sidechat.close', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4004 });
    expect(lifecycle.delete).not.toHaveBeenCalled();
  });

  it('级联异常如实上抛，不冒报成功', async () => {
    const { rpc } = harness({ sessions: [meta({ sidechat: true })], deleteError: new Error('sidechat delete failed') });
    await expect(rpc.handle('sidechat.close', { sessionId: 's1' }, ctx)).rejects.toThrow('sidechat delete failed');
  });
});
