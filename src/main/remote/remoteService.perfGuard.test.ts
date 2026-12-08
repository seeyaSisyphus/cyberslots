import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => '/tmp/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import type { RemoteSettings } from '@shared/types';
import { PerfBudgetViolationError } from '@shared/channelPerfPolicy';
import type { SettingsStore } from '../config/settings';
import { log } from '../log/logger';
import { RemoteService, resetRemotePerfGuardsForTest, type RemoteServiceDeps } from './remoteService';
import type { RelayLeg } from './relayLeg';

function makeService(): RemoteService {
  const remote: RemoteSettings = {
    enabled: true,
    relayUrl: 'wss://example.com/ws',
    hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
    hostSecretEncrypted: '',
    devices: [],
    deviceTrustHours: 168,
  };
  let current = { remote };
  const settings = {
    get: () => current,
    set: (patch: Partial<typeof current>) => {
      current = { ...current, ...patch };
      return current;
    },
  } as unknown as SettingsStore;
  const deps: RemoteServiceDeps = {
    settings,
    sessions: {} as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  return new RemoteService(deps, () => undefined);
}

function attachAuthedConn(svc: RemoteService) {
  const sendRaw = vi.fn((_frame: unknown) => true);
  const conn = {
    connId: 'r0:c1',
    rawConnId: 'c1',
    authed: true,
    deviceId: 'device-1',
    authFailures: 0,
    lastSeenAt: Date.now(),
    leg: { sendRaw } as unknown as RelayLeg,
    rate: { tokens: 90, lastAt: Date.now(), overLimitStreak: 0, limited: 0, limitedByMethod: new Map(), limitedSince: Date.now() },
  };
  (svc as unknown as { conns: Map<string, typeof conn> }).conns.set(conn.connId, conn);
  return sendRaw;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  resetRemotePerfGuardsForTest();
});

describe('RemoteService performance guards', () => {
  it('strict oversized RPC responses throw the dedicated error; production responds and warns', async () => {
    const payload = 'x'.repeat(300 * 1024);
    const svc = makeService();
    const sendRaw = attachAuthedConn(svc);
    vi.spyOn(svc.rpc, 'handle').mockResolvedValue(payload);
    const invoke = () => (svc as unknown as {
      handleClientRpc: (connId: string, rpc: { method: string; id: number }) => Promise<void>;
    }).handleClientRpc('r0:c1', { method: 'session.list', id: 1 });

    vi.stubEnv('CS_PERF_STRICT', '1');
    vi.stubEnv('NODE_ENV', 'development');
    await expect(invoke()).rejects.toBeInstanceOf(PerfBudgetViolationError);
    expect(log.warn).toHaveBeenCalledWith('perf.remote', 'perf.strict', expect.objectContaining({ method: 'session.list' }));
    expect(sendRaw.mock.calls.at(-1)?.[0]).toMatchObject({ rpc: { id: 1, error: { code: -32603, message: 'perf_budget_exceeded' } } });

    vi.stubEnv('CS_PERF_STRICT', '0');
    await expect(invoke()).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith('perf.remote', 'payload bloat', expect.objectContaining({ method: 'session.list' }));
    svc.dispose();
  });

  it('non-stream push floods fail fast only in strict mode', () => {
    const svc = makeService();
    attachAuthedConn(svc);
    vi.stubEnv('CS_PERF_STRICT', '1');
    vi.stubEnv('NODE_ENV', 'development');
    for (let index = 0; index < 60; index += 1) svc.push('session.listChanged', {});
    expect(() => svc.push('session.listChanged', {})).toThrow(PerfBudgetViolationError);

    vi.stubEnv('CS_PERF_STRICT', '0');
    resetRemotePerfGuardsForTest();
    for (let index = 0; index <= 60; index += 1) svc.push('session.listChanged', {});
    expect(log.warn).toHaveBeenCalledWith('perf.remote', 'push flood', expect.objectContaining({ method: 'session.listChanged', frames: 61 }));
    svc.dispose();
  });

  it('counts actual unicast frames and exempts declared stream channels', () => {
    const svc = makeService();
    attachAuthedConn(svc);
    resetRemotePerfGuardsForTest();
    vi.stubEnv('CS_PERF_STRICT', '1');
    vi.stubEnv('NODE_ENV', 'development');
    for (let index = 0; index < 60; index += 1) {
      svc.pushTo('r0:c1', 'terminal.data', { sessionId: 's1', data: 'x' });
      svc.pushTo('r0:c1', 'session.stream', { sessionId: 's1', turnId: 1, append: 'x' });
    }
    expect(() => svc.pushTo('r0:c1', 'session.listChanged', {})).not.toThrow();
    for (let index = 0; index < 59; index += 1) svc.pushTo('r0:c1', 'session.listChanged', {});
    expect(() => svc.pushTo('r0:c1', 'session.listChanged', {})).toThrow(PerfBudgetViolationError);
    svc.dispose();
  });
});
