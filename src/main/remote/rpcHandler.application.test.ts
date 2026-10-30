import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));

import type { ApplicationServices } from '../composition/application';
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
});
