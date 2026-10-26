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

import type { AppSettings, SessionMeta } from '@shared/types';
import { RemoteError } from './deviceRegistry';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };
const META = {
  id: 's1',
  engine: 'kimi',
  title: 'tower-test',
  cwd: '/repo',
  chatMode: 'work',
  modelId: 'kimi/k3.1-pro',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  archived: false,
  sidechat: false,
  createdAt: 1,
  updatedAt: 1,
  pinned: false,
} as SessionMeta;

function makeRpc(failure?: unknown) {
  const sessions = {
    list: vi.fn(() => [META]),
    setTower: vi.fn(async () => {
      if (failure !== undefined) throw failure;
    }),
  };
  const service = { pushRuntimeFor: vi.fn() };
  const rpc = new RpcHandler({
    settings: {
      get: () => ({ language: 'zh', engineOrder: ['kimi'], remote: { enabled: false } }) as unknown as AppSettings,
    } as never,
    sessions: sessions as never,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: service as never,
    webPush: {} as never,
  });
  return { rpc, sessions, service };
}

describe('RpcHandler · session.setTower', () => {
  it('成功返回 null 并推送 runtime', async () => {
    const { rpc, sessions, service } = makeRpc();
    await expect(rpc.handle('session.setTower', { sessionId: 's1', active: true }, ctx)).resolves.toBeNull();
    expect(sessions.setTower).toHaveBeenCalledWith('s1', true);
    expect(service.pushRuntimeFor).toHaveBeenCalledWith('s1');
  });

  it('active 非布尔值时在校验层拒绝，不触碰引擎', async () => {
    const { rpc, sessions } = makeRpc();
    await expect(rpc.handle('session.setTower', { sessionId: 's1', active: 1 }, ctx)).rejects.toMatchObject({
      code: -32602,
      message: 'invalid_params: active',
    });
    expect(sessions.setTower).not.toHaveBeenCalled();
  });

  it('KAP 50001 以业务错误保留占用原因，不跌落为 internal_error', async () => {
    const detail =
      'KAP POST /sessions/session_new/profile → another live session owns the workspace tower ' +
      '(session /engine-onboard pi (session_owner)) (code 50001)';
    const { rpc } = makeRpc(new Error(detail));
    await expect(rpc.handle('session.setTower', { sessionId: 's1', active: true }, ctx)).rejects.toMatchObject({
      code: 4000,
      message: detail,
    });
  });

  it('已有 RemoteError 原样上抛，不改写业务码', async () => {
    const original = new RemoteError(4009, 'busy');
    const { rpc } = makeRpc(original);
    await expect(rpc.handle('session.setTower', { sessionId: 's1', active: true }, ctx)).rejects.toBe(original);
  });
});
