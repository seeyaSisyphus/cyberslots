/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);
vi.mock('../log/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../log/logger')>()),
  mlog: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), flush: vi.fn() },
}));

import { __resetMobilePerfForTest, emitMobilePerfWarn, useRemoteStore } from './remoteStore';

afterEach(() => {
  delete process.env.CS_PERF_LOG;
  useRemoteStore.setState({ settings: undefined });
});

describe('mobile performance reporting', () => {
  beforeEach(() => {
    __resetMobilePerfForTest();
    warn.mockReset();
    delete process.env.CS_PERF_LOG;
    useRemoteStore.setState({ settings: undefined });
  });

  it('emits warn only and throttles each operation for at least 60 seconds', () => {
    let now = 0;
    const clock = vi.spyOn(globalThis.performance, 'now').mockImplementation(() => now);
    emitMobilePerfWarn('refreshAll', 'refreshAll slow', { ms: 1600 });
    emitMobilePerfWarn('refreshAll', 'refreshAll slow', { ms: 1700 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('perf.mobile', 'refreshAll slow', { ms: 1600 });
    now = 59_999;
    emitMobilePerfWarn('refreshAll', 'refreshAll slow', { ms: 1800 });
    expect(warn).toHaveBeenCalledTimes(1);
    now = 60_000;
    emitMobilePerfWarn('refreshAll', 'refreshAll slow', { ms: 1900 });
    expect(warn).toHaveBeenCalledTimes(2);
    clock.mockRestore();
  });

  it('does not report when globally disabled', () => {
    process.env.CS_PERF_LOG = 'off';
    emitMobilePerfWarn('sessionSwitch', 'session switch slow', { ms: 2000 });
    expect(warn).not.toHaveBeenCalled();
  });

  it('honors the host runtime flag even without a browser process.env', () => {
    useRemoteStore.setState({ settings: { perfLogEnabled: false } as never });
    emitMobilePerfWarn('sessionSwitch', 'session switch slow', { ms: 2000 });
    expect(warn).not.toHaveBeenCalled();
  });
});
