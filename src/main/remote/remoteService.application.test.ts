/**
 * RemoteService × 应用服务层装配：注入的 application 必须原样到达 RpcHandler，
 * 且 `onSettingsApplied` 是到 `applyHiddenModelsSideEffects` 的薄委托 ——
 * index.ts 只经这个门面触发派生投影，不再深挖 `remote.rpc.*`。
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

import type { AppSettings } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import type { ApplicationServices } from '../composition/application';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

function makeService(application: ApplicationServices): RemoteService {
  const settings = {
    get: () => ({ remote: { enabled: false } }),
    set: () => ({ remote: { enabled: false } }),
  } as unknown as SettingsStore;
  const deps: RemoteServiceDeps = {
    settings,
    sessions: {
      list: () => [],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
    application,
  };
  return new RemoteService(deps, () => undefined);
}

describe('RemoteService × application composition', () => {
  it('注入的 application 经 svc.rpc 仍是同一实例（不再自建 fallback）', () => {
    const application = {
      settings: { update: vi.fn() },
      sessionLifecycle: { archive: vi.fn(), delete: vi.fn() },
    } as unknown as ApplicationServices;
    const svc = makeService(application);

    expect((svc.rpc as unknown as { applications(): ApplicationServices }).applications()).toBe(application);
  });

  it('onSettingsApplied 是薄委托：before/next 原样交给 rpc.applyHiddenModelsSideEffects', () => {
    const svc = makeService({
      settings: { update: vi.fn() },
      sessionLifecycle: { archive: vi.fn(), delete: vi.fn() },
    } as unknown as ApplicationServices);
    const spy = vi.fn();
    (svc.rpc as unknown as { applyHiddenModelsSideEffects: typeof spy }).applyHiddenModelsSideEffects = spy;
    const before = { language: 'zh' } as unknown as AppSettings;
    const next = { language: 'en' } as unknown as AppSettings;

    svc.onSettingsApplied(before, next);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(before, next);
  });

  it('onSettingsApplied 容忍 before 缺省（workspace.* 等不带前值的写入路径）', () => {
    const svc = makeService({
      settings: { update: vi.fn() },
      sessionLifecycle: { archive: vi.fn(), delete: vi.fn() },
    } as unknown as ApplicationServices);
    const spy = vi.fn();
    (svc.rpc as unknown as { applyHiddenModelsSideEffects: typeof spy }).applyHiddenModelsSideEffects = spy;
    const next = { language: 'en' } as unknown as AppSettings;

    svc.onSettingsApplied(undefined, next);

    expect(spy).toHaveBeenCalledWith(undefined, next);
  });
});
