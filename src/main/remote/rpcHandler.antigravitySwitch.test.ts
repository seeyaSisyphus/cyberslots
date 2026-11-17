/**
 * session.switchAntigravityAccount RPC 回归测试：
 * - 非法槽位返回 -32602，业务拒收（如 busy）透传 RemoteError(4000) 不掩码；
 * - 切号成功后向远端推送 session.updated（含新 antigravityAccountSlot）；
 * - 按新绑定槽位水合 Antigravity 模型目录与思考深度，更新 fallback 并推 session.runtime。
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
}));

const { hydrateAntigravityAccountCatalog } = vi.hoisted(() => ({
  hydrateAntigravityAccountCatalog: vi.fn(),
}));
vi.mock('./antigravityAccounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./antigravityAccounts')>();
  return {
    ...actual,
    hydrateAntigravityAccountCatalog,
  };
});
vi.mock('../engine/engineCatalogFacade', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/engineCatalogFacade')>();
  return {
    ...actual,
    loadEngineConfigsSnap: vi.fn(async () => ({
      kimi: { exists: true, providers: [] },
      codex: { exists: true },
      opencode: { installed: true },
      omp: { installed: true },
      claude: { installed: true },
      dsh: { installed: false },
      pi: { installed: false },
    })),
  };
});

import type { AppSettings, SessionMeta } from '@shared/types';
import { RemoteError } from './deviceRegistry';
import { RpcHandler } from './rpcHandler';

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's-agy-rpc',
    engine: 'antigravity',
    title: 'agy-rpc',
    cwd: '/tmp/ws',
    chatMode: 'chat',
    modelId: 'gemini-4-hydrogen',
    antigravityAccountSlot: 1,
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  };
}

function makeHarness(switchImpl: (sessionId: string, slot: number) => Promise<SessionMeta>) {
  const currentMeta = makeMeta();
  const push = vi.fn();
  const pushRuntimeFor = vi.fn();
  const setThinkingFallback = vi.fn();
  const setModelLabels = vi.fn();
  const setModelFallback = vi.fn();
  const switchAntigravityAccount = vi.fn(switchImpl);

  const handler = new RpcHandler({
    settings: {
      get: () =>
        ({
          language: 'zh',
          antigravityCliPath: '/fake/agy',
          engineOrder: ['antigravity', 'codex', 'kimi'],
          remote: { enabled: true },
        }) as unknown as AppSettings,
    } as never,
    sessions: {
      list: () => [currentMeta],
      metaOf: (sid: string) => (sid === currentMeta.id ? currentMeta : undefined),
      isUndoing: () => false,
      engineEffortsFor: vi.fn(async () => undefined),
      switchAntigravityAccount,
    } as never,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: {
      push,
      pushRuntimeFor,
      setThinkingFallback,
      setModelLabels,
      setModelFallback,
    } as never,
    webPush: {} as never,
  } as never);

  return {
    handler,
    push,
    pushRuntimeFor,
    setThinkingFallback,
    setModelLabels,
    setModelFallback,
    switchAntigravityAccount,
  };
}

describe('RpcHandler · session.switchAntigravityAccount', () => {
  it('切号成功推送 session.updated、按目标槽位水合目录并推送 runtime', async () => {
    hydrateAntigravityAccountCatalog.mockResolvedValueOnce({
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      catalog: [
        { slug: 'gemini-4-hydrogen', displayName: 'Hydrogen Pro' },
        { slug: 'claude-opus-4-6', displayName: 'Claude Opus' },
      ],
    });
    const h = makeHarness(async (_sid, slot) => makeMeta({ antigravityAccountSlot: slot, updatedAt: 2 }));

    const res = await h.handler.handle(
      'session.switchAntigravityAccount',
      { sessionId: 's-agy-rpc', slot: 3 },
      { connId: 'conn-1', deviceId: 'dev-1', deviceName: 'Phone' },
    );

    expect(res).toMatchObject({ session: { id: 's-agy-rpc', antigravityAccountSlot: 3 } });
    expect(h.switchAntigravityAccount).toHaveBeenCalledWith('s-agy-rpc', 3);
    expect(h.push).toHaveBeenCalledWith(
      'session.updated',
      expect.objectContaining({ id: 's-agy-rpc', antigravityAccountSlot: 3 }),
    );
    expect(hydrateAntigravityAccountCatalog).toHaveBeenCalledWith(
      '/fake/agy',
      3,
      'gemini-4-hydrogen',
      expect.any(Function),
      expect.any(Function),
    );
    expect(h.setThinkingFallback).toHaveBeenCalledWith('antigravity', 'gemini-4-hydrogen', ['low', 'high'], 'high');
    expect(h.setModelLabels).toHaveBeenCalledWith('antigravity', {
      'gemini-4-hydrogen': 'Hydrogen Pro',
      'claude-opus-4-6': 'Claude Opus',
    });
    expect(h.setModelFallback).toHaveBeenCalledWith('antigravity', ['gemini-4-hydrogen', 'claude-opus-4-6']);
    expect(h.pushRuntimeFor).toHaveBeenCalledWith('s-agy-rpc');
  });

  it('非法槽位报错 -32602；业务拒收透传 RemoteError(4000)', async () => {
    const h = makeHarness(async () => {
      throw new Error('当前对话有回合进行中');
    });

    await expect(
      h.handler.handle(
        'session.switchAntigravityAccount',
        { sessionId: 's-agy-rpc', slot: 'bad' },
        { connId: 'conn-1', deviceId: 'dev-1', deviceName: 'Phone' },
      ),
    ).rejects.toMatchObject({ code: -32602 });

    try {
      await h.handler.handle(
        'session.switchAntigravityAccount',
        { sessionId: 's-agy-rpc', slot: 3 },
        { connId: 'conn-1', deviceId: 'dev-1', deviceName: 'Phone' },
      );
      expect.unreachable('should reject');
    } catch (err) {
      expect(err).toBeInstanceOf(RemoteError);
      expect((err as RemoteError).code).toBe(4000);
      expect((err as RemoteError).message).toContain('当前对话有回合进行中');
    }
  });
});
