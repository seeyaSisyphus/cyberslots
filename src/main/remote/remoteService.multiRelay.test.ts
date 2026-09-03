import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// safeStorage 直通：测试环境启用远程（enabled() 三条件齐备）。
vi.mock('./secretStore', () => ({
  decryptSecret: () => 'test-secret',
  isSecretStorageAvailable: () => true,
}));
// ws 假实现：不触网，事件不触发（连接停在 connecting，connected=false）。
vi.mock('ws', () => {
  class FakeWS {
    static OPEN = 1;
    readyState = 0;
    on(): this {
      return this;
    }
    send(): void {}
    ping(): void {}
    close(): void {}
    terminate(): void {}
    removeAllListeners(): this {
      return this;
    }
  }
  return { default: FakeWS };
});

import type { RemoteSettings } from '@shared/types';
import { REMOTE_PROTOCOL_VERSION } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

interface ConnStateLike {
  connId: string;
  rawConnId?: string;
  leg?: { sendRaw: (frame: unknown) => void };
  authed: boolean;
  deviceId?: string;
  deviceName?: string;
  authFailures: number;
  lastSeenAt: number;
  unauthTimer?: NodeJS.Timeout;
  rate: { tokens: number; lastAt: number; overLimitStreak: number };
}

function settingsStore(remote: RemoteSettings): SettingsStore & { _set: (r: RemoteSettings) => void } {
  let cur: { remote: RemoteSettings } = { remote };
  const store = {
    get: () => cur,
    set: (patch: Partial<{ remote: RemoteSettings }>) => {
      cur = { ...cur, ...patch };
      return cur;
    },
    _set: (r: RemoteSettings) => {
      cur = { remote: r };
    },
  };
  return store as unknown as SettingsStore & { _set: (r: RemoteSettings) => void };
}

function makeService(extraUrls?: string[]): RemoteService {
  const remote: RemoteSettings = {
    enabled: true,
    relayUrl: 'wss://vps.example.com/ws',
    ...(extraUrls ? { relayExtraUrls: extraUrls } : {}),
    hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
    hostSecretEncrypted: 'encrypted',
    devices: [],
    deviceTrustHours: 168,
  };
  const deps: RemoteServiceDeps = {
    settings: settingsStore(remote),
    sessions: {} as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: {} as RemoteServiceDeps['cron'],
  };
  return new RemoteService(deps, () => undefined);
}

describe('RemoteService 多归（multi-homing）', () => {
  it('配对码 PairingOffer 携带全部候选中继（主地址 + 额外地址）', () => {
    const svc = makeService(['wss://lan.example.com/ws']);
    const { offer } = svc.pairing.generateInvite();
    expect(offer.relay).toBe('wss://vps.example.com/ws');
    expect(offer.relays).toEqual(['wss://vps.example.com/ws', 'wss://lan.example.com/ws']);
    svc.dispose();
  });

  it('单地址配置 relays 仅含主地址（手机端幂等刷新候选列表）', () => {
    const svc = makeService();
    const { offer } = svc.pairing.generateInvite();
    expect(offer.relays).toEqual(['wss://vps.example.com/ws']);
    svc.dispose();
  });

  it('auth 成功响应经所属腿单播且携带 relays', () => {
    const svc = makeService(['wss://lan.example.com/ws']);
    const issued = svc.registry.issueDeviceToken('Phone');
    const sent: unknown[] = [];
    const conn: ConnStateLike = {
      connId: 'r0:c1',
      rawConnId: 'c1',
      leg: { sendRaw: (f) => sent.push(f) },
      authed: false,
      authFailures: 0,
      lastSeenAt: Date.now(),
      rate: { tokens: 90, lastAt: Date.now(), overLimitStreak: 0 },
    };
    (svc as unknown as { conns: Map<string, ConnStateLike> }).conns.set(conn.connId, conn);
    (svc as unknown as { handleAuth: (c: ConnStateLike, id: number, p: Record<string, unknown>) => void }).handleAuth(conn, 1, {
      token: issued.token,
      type: 'device',
      deviceName: 'Phone',
      protocolVersion: REMOTE_PROTOCOL_VERSION,
    });
    expect(conn.authed).toBe(true);
    expect(sent).toHaveLength(1);
    const frame = sent[0] as { conn: string; rpc: { id: number; result: { ok: boolean; relays?: string[] } } };
    expect(frame.conn).toBe('c1'); // relay 视角的原始 connId（非命名空间键）
    expect(frame.rpc.id).toBe(1);
    expect(frame.rpc.result.ok).toBe(true);
    expect(frame.rpc.result.relays).toEqual(['wss://vps.example.com/ws', 'wss://lan.example.com/ws']);
    svc.dispose();
  });

  it('syncLegs 对账：地址列表增删对应腿；禁用全拆；凭据轮换全腿重建', () => {
    const svc = makeService(['wss://lan.example.com/ws']);
    svc.updateConfig();
    let legs = (svc as unknown as { legs: Map<string, unknown> }).legs;
    expect([...legs.keys()]).toEqual(['wss://vps.example.com/ws', 'wss://lan.example.com/ws']);
    expect(svc.statusView().relays.map((l) => l.url)).toEqual(['wss://vps.example.com/ws', 'wss://lan.example.com/ws']);
    expect(svc.statusView().connected).toBe(false); // 假 ws 永不 open

    // 删除额外地址 → 对应腿拆除，主地址腿保留（不重建）
    const store = (svc as unknown as { deps: RemoteServiceDeps }).deps.settings as unknown as SettingsStore & {
      _set: (r: RemoteSettings) => void;
    };
    const cur = store.get().remote!;
    const primaryLeg = legs.get('wss://vps.example.com/ws');
    store._set({ ...cur, relayExtraUrls: [] });
    svc.updateConfig();
    legs = (svc as unknown as { legs: Map<string, unknown> }).legs;
    expect([...legs.keys()]).toEqual(['wss://vps.example.com/ws']);
    expect(legs.get('wss://vps.example.com/ws')).toBe(primaryLeg);

    // 凭据轮换（hostSecretEncrypted 变化）→ 全腿重建
    store._set({ ...cur, relayExtraUrls: [], hostSecretEncrypted: 'encrypted-rotated' });
    svc.updateConfig();
    legs = (svc as unknown as { legs: Map<string, unknown> }).legs;
    expect(legs.get('wss://vps.example.com/ws')).not.toBe(primaryLeg);

    // 禁用 → 全腿拆除、状态聚合离线
    store._set({ ...store.get().remote!, enabled: false });
    svc.updateConfig();
    legs = (svc as unknown as { legs: Map<string, unknown> }).legs;
    expect(legs.size).toBe(0);
    expect(svc.statusView().connected).toBe(false);
    expect(svc.statusView().relays).toEqual([]);
    svc.dispose();
  });
});
