import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { RemoteSettings } from '@shared/types';
import { REMOTE_PROTOCOL_VERSION } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

interface ConnStateLike {
  connId: string;
  authed: boolean;
  deviceId?: string;
  deviceName?: string;
  authFailures: number;
  lastSeenAt: number;
  unauthTimer?: NodeJS.Timeout;
  rate: { tokens: number; lastAt: number; overLimitStreak: number };
}

function settingsStore(remote: RemoteSettings): SettingsStore {
  let cur: { remote: RemoteSettings } = { remote };
  return {
    get: () => cur,
    set: (patch: Partial<{ remote: RemoteSettings }>) => {
      cur = { ...cur, ...patch };
      return cur;
    },
  } as unknown as SettingsStore;
}

function makeService(): RemoteService {
  const remote: RemoteSettings = {
    enabled: true,
    relayUrl: 'wss://example.com/ws',
    hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
    hostSecretEncrypted: '',
    devices: [],
    deviceTrustHours: 168,
  };
  const deps: RemoteServiceDeps = {
    settings: settingsStore(remote),
    sessions: {} as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  return new RemoteService(deps, () => undefined);
}

function conn(id: string): ConnStateLike {
  return { connId: id, authed: false, authFailures: 0, lastSeenAt: 0, rate: { tokens: 90, lastAt: Date.now(), overLimitStreak: 0 } };
}

describe('RemoteService same-device multi-tab auth', () => {
  it('auth type=transfer 可兑换迁移票并签发新设备令牌', () => {
    const svc = makeService();
    const original = svc.registry.issueDeviceToken('Phone');
    const { ticket } = svc.transfer.issue(original.device.deviceId, original.device.deviceName);
    const c = conn('conn-transfer');
    (svc as unknown as { conns: Map<string, ConnStateLike> }).conns.set(c.connId, c);
    (svc as unknown as { handleAuth: (c: ConnStateLike, id: number, p: Record<string, unknown>) => void }).handleAuth(c, 7, {
      token: ticket,
      type: 'transfer',
      deviceName: 'Imported PWA',
      protocolVersion: REMOTE_PROTOCOL_VERSION,
    });
    expect(c.authed).toBe(true);
    expect(c.deviceId).not.toBe(original.device.deviceId);
    expect(svc.registry.authenticate(svc.registry.list().find((d) => d.deviceId === c.deviceId) ? ticket : '')).toBeUndefined();
  });

  it('同一 deviceId 的两条连接都认证成功，旧连接不被关闭', () => {
    const svc = makeService();
    const issued = svc.registry.issueDeviceToken('Phone');
    const params = {
      token: issued.token,
      type: 'device',
      deviceName: 'Phone',
      protocolVersion: REMOTE_PROTOCOL_VERSION,
    };
    const c1 = conn('conn-1');
    const c2 = conn('conn-2');
    (svc as unknown as { conns: Map<string, ConnStateLike> }).conns.set(c1.connId, c1);
    (svc as unknown as { conns: Map<string, ConnStateLike> }).conns.set(c2.connId, c2);

    (svc as unknown as { handleAuth: (c: ConnStateLike, id: number, p: Record<string, unknown>) => void }).handleAuth(c1, 1, params);
    (svc as unknown as { handleAuth: (c: ConnStateLike, id: number, p: Record<string, unknown>) => void }).handleAuth(c2, 2, params);

    const conns = (svc as unknown as { conns: Map<string, ConnStateLike> }).conns;
    expect(c1.authed).toBe(true);
    expect(c2.authed).toBe(true);
    expect(c1.deviceId).toBe(issued.device.deviceId);
    expect(c2.deviceId).toBe(issued.device.deviceId);
    expect(conns.size).toBe(2); // 旧实现会 closeClient 把 c1 移除
  });
});
