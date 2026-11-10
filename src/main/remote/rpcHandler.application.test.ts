import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../usage/providerQuota', () => ({ getProviderQuotas: vi.fn() }));
vi.mock('../usage/ompQuota', () => ({ queryOmpQuota: vi.fn() }));

import type { AppSettings } from '@shared/types';
import type { ApplicationServices } from '../composition/application';
import { queryOmpQuota } from '../usage/ompQuota';
import { getProviderQuotas } from '../usage/providerQuota';
import { RpcHandler } from './rpcHandler';

describe('RpcHandler application composition', () => {
  it('显式注入的应用服务优先于 fallback，生产双端共享同一实例', () => {
    const application = { settings: { update: vi.fn() } } as unknown as ApplicationServices;
    const rpc = new RpcHandler({ application } as never);

    expect((rpc as unknown as { applications(): ApplicationServices }).applications()).toBe(application);
  });

  it('未注入的测试构造只在首次使用时创建并复用一个 fallback 容器', () => {
    const rpc = new RpcHandler({ settings: {}, sessions: {} } as never);
    const read = () => (rpc as unknown as { applications(): ApplicationServices }).applications();

    const first = read();
    expect(first.settings).toBeDefined();
    expect(read()).toBe(first);
  });

  it('usage.providerQuota 与 usage.ompQuota 各走各的查询通道（不得 fallthrough 串响应）', async () => {
    const providerResult = [{ provider: 'kimi', accounts: [] }];
    const ompResult = { ok: true, accounts: [], queriedAt: 1 };
    vi.mocked(getProviderQuotas).mockResolvedValue(providerResult as never);
    vi.mocked(queryOmpQuota).mockResolvedValue(ompResult as never);
    const rpc = new RpcHandler({} as never);
    const ctx = {} as never;

    await expect(rpc.handle('usage.providerQuota', { force: true }, ctx)).resolves.toBe(providerResult);
    expect(getProviderQuotas).toHaveBeenLastCalledWith(true);
    await expect(rpc.handle('usage.ompQuota', { force: false }, ctx)).resolves.toBe(ompResult);
    expect(queryOmpQuota).toHaveBeenLastCalledWith(false);
  });

  it('settings.update 用服务返回的权威 before 驱动派生副作用（不是本地快照）', async () => {
    const before = { language: 'zh', themeMode: 'dark' } as unknown as AppSettings;
    // 完整到能过 toPublicSettings 的投影面（含 remote 的空壳，避免可选链外解引用）。
    const next = {
      language: 'en',
      themeMode: 'light',
      remote: { enabled: false },
      notifications: { taskComplete: true, question: true, error: true },
      vision: { enabled: false },
      browserUse: { enabled: false, mode: 'managed' },
      computerUse: false,
      computerUseMode: 'foreground',
      engineOrder: [],
      errorRetry: { enabled: false, maxAttempts: 3 },
    } as unknown as AppSettings;
    const localSnapshot = { language: 'zh', themeMode: 'dark', stale: true } as unknown as AppSettings;
    const application = {
      settings: { update: vi.fn(() => ({ before, patch: { themeMode: 'light' }, next })) },
    } as unknown as ApplicationServices;
    const rpc = new RpcHandler({
      settings: { get: () => localSnapshot },
      sessions: { list: () => [] },
      notifications: {},
      cron: {},
      registry: {},
      tracker: {},
      service: { push: vi.fn() },
      webPush: {},
      application,
    } as never);
    const apply = vi.fn();
    (rpc as unknown as { applyHiddenModelsSideEffects: typeof apply }).applyHiddenModelsSideEffects = apply;
    (rpc as unknown as { broadcastSettings: () => void }).broadcastSettings = vi.fn();

    await rpc.handle('settings.update', { themeMode: 'light' }, { connId: 'c1', deviceId: 'd1' });

    expect(apply).toHaveBeenCalledWith(before, next);
    expect(apply.mock.calls[0]?.[0]).not.toBe(localSnapshot);
  });
});
