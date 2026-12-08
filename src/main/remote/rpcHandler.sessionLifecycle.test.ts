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
import type { RaceViewModel } from '@shared/raceViewModel';
import type { ApplicationServices } from '../composition/application';
import { activityRace } from '../../../test/sessionActivityHookFixture';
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
  raceModels?: RaceViewModel[];
  dispatching?: boolean;
  undoing?: boolean;
  compacting?: boolean;
  dispatchingFor?: readonly string[];
  undoingFor?: readonly string[];
  compactingFor?: readonly string[];
  remoteCompacting?: boolean;
  remoteCompactingFor?: readonly string[];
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
    isDispatching: (id: string) => Boolean(opts.dispatching || opts.dispatchingFor?.includes(id)),
    isUndoing: (id: string) => Boolean(opts.undoing || opts.undoingFor?.includes(id)),
    isCompacting: (id: string) => Boolean(opts.compacting || opts.compactingFor?.includes(id)),
    // 这些是 fallback 路径（或旧实现）会直接调用的方法：注入生效时不得被触碰。
    setArchived: vi.fn(),
    delete: vi.fn(async () => undefined),
    setMode: vi.fn(async (_id: string, mode: string) => mode),
  };
  const viewModels = vi.fn(() => opts.raceModels ?? []);
  const pushRuntimeFor = vi.fn();
  const rpc = new RpcHandler({
    settings: { get: () => ({ language: 'zh' }) },
    sessions,
    notifications: {},
    cron: {},
    registry: {},
    tracker: {},
    service: { push: vi.fn(), pushRuntimeFor },
    webPush: {},
    race: opts.raceModels ? { viewModels } : undefined,
    application,
  } as never);
  const compactSet = (rpc as unknown as { compactingSessions: Set<string> }).compactingSessions;
  if (opts.remoteCompacting) {
    compactSet.add('s1');
  }
  for (const id of opts.remoteCompactingFor ?? []) {
    compactSet.add(id);
  }
  return { rpc, lifecycle, sessions, viewModels, pushRuntimeFor };
}

const raceOf = (
  phase: 'running' | 'awaiting' | 'interrupted',
): RaceViewModel =>
  phase === 'awaiting'
    ? activityRace({ id: 'r1', host: 's1', stage: 'judging', awaitingDecision: true, updatedAt: 100 })
    : phase === 'interrupted'
      ? activityRace({ id: 'r1', host: 's1', stage: 'building', interrupted: true, updatedAt: 100 })
      : activityRace({ id: 'r1', host: 's1', stage: 'building', updatedAt: 100 });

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

  it('执行中 / 发送在途 / 赛马进行中 → 4009（raceActive 来自 viewModels）', async () => {
    const running = harness({ sessions: [meta({ status: 'running' })] });
    await expect(running.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4009 });
    expect(running.lifecycle.archive).not.toHaveBeenCalled();

    const dispatching = harness({ dispatching: true });
    await expect(dispatching.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4009 });

    const raceActive = harness({ raceModels: [raceOf('running')] });
    await expect(raceActive.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4009 });
    expect(raceActive.lifecycle.archive).not.toHaveBeenCalled();
    // 只读投影不下发角色正文（includeBodies:false）。
    expect(raceActive.viewModels).toHaveBeenCalledWith({ includeBodies: false });
  });

  it('undoing / compacting / 赛马 awaitingDecision 拦截；赛马 interrupted 不拦', async () => {
    const undoing = harness({ undoing: true });
    await expect(undoing.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4009 });

    const compacting = harness({ compacting: true });
    await expect(compacting.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4009 });

    const remoteCompacting = harness({ remoteCompacting: true });
    await expect(remoteCompacting.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4009 });

    const raceAwaiting = harness({ raceModels: [raceOf('awaiting')] });
    await expect(raceAwaiting.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4009 });

    // 被打断的赛马可归档（不影响「还原/继续」入口）。
    const raceInterrupted = harness({ raceModels: [raceOf('interrupted')] });
    await expect(raceInterrupted.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).resolves.toEqual({});
    expect(raceInterrupted.lifecycle.archive.mock.calls).toEqual([['s1', true]]);

    // 名下 sidechat 分支全活跃口径（running / awaiting / starting / dispatching / undoing / compacting）→ 4009；
    // error 与 idle+unread 不拦截。
    for (const status of ['running', 'awaiting', 'starting'] as const) {
      const blocked = harness({
        sessions: [meta({ id: 's1' }), meta({ id: 'sc-1', parentId: 's1', sidechat: true, status })],
      });
      await expect(blocked.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4009 });
      expect(blocked.lifecycle.archive).not.toHaveBeenCalled();
    }
    for (const h of [
      harness({ sessions: [meta({ id: 's1' }), meta({ id: 'sc-1', parentId: 's1', sidechat: true })], dispatchingFor: ['sc-1'] }),
      harness({ sessions: [meta({ id: 's1' }), meta({ id: 'sc-1', parentId: 's1', sidechat: true })], undoingFor: ['sc-1'] }),
      harness({ sessions: [meta({ id: 's1' }), meta({ id: 'sc-1', parentId: 's1', sidechat: true })], compactingFor: ['sc-1'] }),
      harness({ sessions: [meta({ id: 's1' }), meta({ id: 'sc-1', parentId: 's1', sidechat: true })], remoteCompactingFor: ['sc-1'] }),
    ]) {
      await expect(h.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4009 });
      expect(h.lifecycle.archive).not.toHaveBeenCalled();
    }

    for (const allowedMeta of [
      meta({ id: 'sc-idle', parentId: 's1', sidechat: true, status: 'idle', unread: true }),
      meta({ id: 'sc-err', parentId: 's1', sidechat: true, status: 'error', unread: true }),
    ]) {
      const ok = harness({ sessions: [meta({ id: 's1' }), allowedMeta] });
      await expect(ok.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).resolves.toEqual({});
      expect(ok.lifecycle.archive).toHaveBeenCalledWith('s1', true);
    }
  });

  it('锁定守卫 4011 先于忙碌判定（同时有在跑赛马仍是 4011）', async () => {
    const locked = harness({ sessions: [meta({ locked: true })], raceModels: [raceOf('running')] });
    await expect(locked.rpc.handle('session.setArchived', { sessionId: 's1' }, ctx)).rejects.toMatchObject({ code: 4011 });
    expect(locked.lifecycle.archive).not.toHaveBeenCalled();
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

describe('session.setMode — 放行 sidechat 分支、拒绝归档与赛马', () => {
  it('sidechat 分支允许切换权限并推送 runtime', async () => {
    const { rpc, sessions, pushRuntimeFor } = harness({ sessions: [meta({ sidechat: true })] });
    await expect(rpc.handle('session.setMode', { sessionId: 's1', mode: 'auto' }, ctx)).resolves.toEqual({ mode: 'auto' });
    expect(sessions.setMode).toHaveBeenCalledWith('s1', 'auto');
    expect(pushRuntimeFor).toHaveBeenCalledWith('s1');
  });

  it('归档或赛马角色会话仍被 4004 拦截', async () => {
    const archived = harness({ sessions: [meta({ archived: true })] });
    await expect(archived.rpc.handle('session.setMode', { sessionId: 's1', mode: 'auto' }, ctx)).rejects.toMatchObject({ code: 4004 });
    expect(archived.sessions.setMode).not.toHaveBeenCalled();

    const race = harness({ sessions: [meta({ raceId: 'r1' })] });
    await expect(race.rpc.handle('session.setMode', { sessionId: 's1', mode: 'auto' }, ctx)).rejects.toMatchObject({ code: 4004 });
    expect(race.sessions.setMode).not.toHaveBeenCalled();
  });
});
