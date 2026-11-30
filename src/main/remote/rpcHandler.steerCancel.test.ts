/**
 * session.cancelSteer 远程 RPC 回归（手机端「引导中撤回」的服务端入口）。
 *
 * 覆盖：正常透传四种引擎裁决、messageId 校验、undoing 拒绝，以及本机
 * （非 synced）steer 必须把队列项 id 透传给 SessionManager.steer ——
 * 否则引擎侧没有按该 id 登记，手机端撤回永远找不到实体。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { AppSettings, SessionMeta, SteerCancelResult } from '@shared/types';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

function metaOf(id: string): SessionMeta {
  return {
    id,
    engine: 'claude',
    title: id,
    cwd: '/repo',
    chatMode: 'chat',
    modelId: 'claude-sonnet-5-5',
    permissionMode: 'default',
    planMode: false,
    status: 'running',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
}

function makeRpc(opts: { result?: SteerCancelResult; isUndoing?: boolean } = {}) {
  const sessions = {
    list: vi.fn(() => [metaOf('s1')]),
    require: vi.fn(() => metaOf('s1')),
    isUndoing: vi.fn(() => opts.isUndoing ?? false),
    isDispatching: vi.fn(() => false),
    cancelSteer: vi.fn(async () => opts.result ?? 'cancelled'),
    steer: vi.fn(async () => true),
    steerRemoteQueued: vi.fn(async () => true),
    enqueueRemote: vi.fn(async () => true),
    announceUser: vi.fn(),
    prompt: vi.fn(async () => undefined),
  };
  const rpc = new RpcHandler({
    settings: {
      get: () => ({ language: 'zh', engineOrder: ['claude'], remote: { enabled: false } }) as unknown as AppSettings,
    } as never,
    sessions: sessions as never,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: {
      push: vi.fn(),
      invalidateRuntime: vi.fn(),
      pushRuntimeFor: vi.fn(),
      promptEffort: vi.fn(() => undefined),
    } as never,
    webPush: {} as never,
    onSettingsChanged: vi.fn(),
  } as never);
  return { rpc, sessions };
}

describe('rpcHandler · session.cancelSteer', () => {
  it('正常透传 cancelled', async () => {
    const { rpc, sessions } = makeRpc();
    await expect(rpc.handle('session.cancelSteer', { sessionId: 's1', messageId: 'q1' }, ctx)).resolves.toEqual({
      ok: true,
      result: 'cancelled',
    });
    expect(sessions.cancelSteer).toHaveBeenCalledWith('s1', 'q1');
  });

  it('consumed / unsupported / unknown 原样透传', async () => {
    for (const result of ['consumed', 'unsupported', 'unknown'] as const) {
      const { rpc } = makeRpc({ result });
      await expect(rpc.handle('session.cancelSteer', { sessionId: 's1', messageId: 'q1' }, ctx)).resolves.toEqual({
        ok: true,
        result,
      });
    }
  });

  it('messageId 缺失 → invalid_params', async () => {
    const { rpc } = makeRpc();
    await expect(rpc.handle('session.cancelSteer', { sessionId: 's1' }, ctx)).rejects.toThrow(
      /invalid_params: messageId/,
    );
  });

  it('undoing → 4009', async () => {
    const { rpc } = makeRpc({ isUndoing: true });
    await expect(rpc.handle('session.cancelSteer', { sessionId: 's1', messageId: 'q1' }, ctx)).rejects.toThrow(
      /undoing/,
    );
  });

  it('本机 steer 必须把队列项 id 透传给 sessions.steer 并返回 typed outcome', async () => {
    const { rpc, sessions } = makeRpc();
    await expect(
      rpc.handle('session.steerQueued', { sessionId: 's1', id: 'q1', text: 'hi' }, ctx),
    ).resolves.toEqual({ ok: true, steered: true, outcome: 'steered' });
    expect(sessions.steer).toHaveBeenCalledWith('s1', 'hi', undefined, 'q1');

    // 停止扣留态下拒绝 steer 必须返回 outcome: 'held'（区分普通引擎不支持的 'rejected'）
    sessions.steer.mockResolvedValueOnce(false);
    (sessions as Record<string, unknown>).isUserStopped = vi.fn(() => true);
    await expect(
      rpc.handle('session.steerQueued', { sessionId: 's1', id: 'q2', text: 'held-msg' }, ctx),
    ).resolves.toEqual({ ok: true, steered: false, outcome: 'held' });

    sessions.steer.mockResolvedValueOnce(false);
    (sessions as Record<string, unknown>).isUserStopped = vi.fn(() => false);
    await expect(
      rpc.handle('session.steerQueued', { sessionId: 's1', id: 'q3', text: 'unsupported-msg' }, ctx),
    ).resolves.toEqual({ ok: true, steered: false, outcome: 'rejected' });
  });

  it('主进程自有队列模式下 synced steer 成功即同步回 ok，停止扣留态返回 outcome: held', async () => {
    const { rpc, sessions } = makeRpc();
    sessions.steerRemoteQueued.mockResolvedValue(true);

    await expect(
      rpc.handle('session.steerQueued', { sessionId: 's1', id: 'q1', text: 'hi', synced: true }, ctx),
    ).resolves.toEqual({ ok: true });
    expect(sessions.steerRemoteQueued).toHaveBeenCalledWith('s1', 'q1', 'hi');

    sessions.steerRemoteQueued.mockResolvedValueOnce(false);
    await expect(
      rpc.handle('session.steerQueued', { sessionId: 's1', id: 'q2', text: 'hi', synced: true }, ctx),
    ).resolves.toEqual({ ok: true, steered: false, outcome: 'held' });
  });

  it('synced steer 明确拒绝仍返回 desktop_queue_unavailable', async () => {
    const { rpc, sessions } = makeRpc();
    sessions.steerRemoteQueued.mockRejectedValue(new Error('steer rejected'));

    await expect(
      rpc.handle('session.steerQueued', { sessionId: 's1', id: 'q1', text: 'hi', synced: true }, ctx),
    ).rejects.toMatchObject({ code: -32000, message: 'desktop_queue_unavailable' });
  });

  it('普通 enqueue 遇到拒绝仍按失败处理，返回 desktop_queue_unavailable', async () => {
    const { rpc, sessions } = makeRpc();
    sessions.enqueueRemote.mockRejectedValue(new Error('enqueue rejected'));

    await expect(
      rpc.handle('session.enqueue', { sessionId: 's1', text: 'queued', clientId: 'q1' }, ctx),
    ).rejects.toMatchObject({ code: -32000, message: 'desktop_queue_unavailable' });
  });
});
