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
import { IPC } from '@shared/ipc';
import { REMOTE_PROTOCOL_VERSION, type RemoteStatusView } from '@shared/remote';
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
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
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

  it('RPC 结果为 null 时原样下发（不改写为 {}）——session.undoPreview 无快照场景', async () => {
    const svc = makeService();
    const sent: unknown[] = [];
    const conn: ConnStateLike = {
      connId: 'r0:c1',
      rawConnId: 'c1',
      leg: { sendRaw: (f) => sent.push(f) },
      authed: true,
      deviceId: 'd1',
      deviceName: 'Phone',
      authFailures: 0,
      lastSeenAt: Date.now(),
      rate: { tokens: 90, lastAt: Date.now(), overLimitStreak: 0 },
    };
    (svc as unknown as { conns: Map<string, ConnStateLike> }).conns.set(conn.connId, conn);
    // 2026-09-03 事故：result ?? {} 把 undoPreview 的 null 改成 {}，手机端
    // UndoSheet 读 preview.files.length 崩到错误边界（"reading 'length'"）。
    (svc as unknown as { rpc: { handle: (m: string) => Promise<unknown> } }).rpc = {
      handle: async (m: string) => (m === 'session.undoPreview' ? null : undefined),
    };
    const handle = (svc as unknown as {
      handleClientRpc: (connId: string, rpc: { jsonrpc: string; id: number; method: string; params?: Record<string, unknown> }) => Promise<void>;
    }).handleClientRpc.bind(svc);

    await handle('r0:c1', { jsonrpc: '2.0', id: 1, method: 'session.undoPreview' });
    await handle('r0:c1', { jsonrpc: '2.0', id: 2, method: 'session.markRead' });
    expect(sent).toHaveLength(2);
    const nullFrame = sent[0] as { rpc: { id: number; result?: unknown } };
    const voidFrame = sent[1] as { rpc: { id: number; result?: unknown } };
    expect(nullFrame.rpc.result).toBeNull(); // null 保真：手机端据此走「无快照」分支
    expect(voidFrame.rpc.result).toEqual({}); // undefined（void 方法）仍补空对象，帧形不变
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

  it('Tailscale Serve 注入：零 VPS 主地址时兜底进 PairingOffer.relay、双端各自用回环与 ts.net 地址', () => {
    const remote: RemoteSettings = {
      enabled: true,
      relayUrl: '',
      tailscaleRelayEnabled: true,
      hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
      hostSecretEncrypted: 'encrypted',
      devices: [],
      deviceTrustHours: 168,
    };
    const svc = new RemoteService(
      {
        settings: settingsStore(remote),
        sessions: {} as RemoteServiceDeps['sessions'],
        notifications: {} as RemoteServiceDeps['notifications'],
        cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
      },
      () => undefined,
    );
    const tsRelay = {
      id: 'tailscale',
      kind: 'tailscale' as const,
      priority: 10,
      legSpecs: () => [{ url: 'ws://127.0.0.1:9191', kind: 'tailscale' as const }],
      advertisedUrls: () => ['wss://my-pc.tail1234.ts.net:9191'],
      statusView: () => ({
        enabled: true,
        running: true,
        state: 'running' as const,
        url: 'wss://my-pc.tail1234.ts.net:9191',
        pwaUrl: 'https://my-pc.tail1234.ts.net:9191',
        dnsName: 'my-pc.tail1234.ts.net',
      }),
      sync: vi.fn(),
      dispose: vi.fn(),
    };
    svc.registerProvider(tsRelay);
    svc.updateConfig();

    const legs = (svc as unknown as { legs: Map<string, unknown> }).legs;
    expect([...legs.keys()]).toEqual(['ws://127.0.0.1:9191']);
    expect(svc.hasPairingRelay()).toBe(true);
    const { offer } = svc.pairing.generateInvite();
    expect(offer.relay).toBe('wss://my-pc.tail1234.ts.net:9191');
    expect(offer.relays).toEqual(['wss://my-pc.tail1234.ts.net:9191']);
    expect(svc.statusView().tailscaleRelay.running).toBe(true);
    expect(svc.statusView().relays[0]?.kind).toBe('tailscale');
    expect(svc.statusView().canGeneratePairing).toBe(true);
    expect(tsRelay.sync).toHaveBeenCalledTimes(1);

    svc.dispose();
    expect(tsRelay.dispose).toHaveBeenCalledTimes(1);
  });

  it('扩展演练：注册第 3 个虚拟隧道通道（如 cloudflare）无需改 RemoteService 即可接入腿排序、自定义 CA、配对与清理', () => {
    const remote: RemoteSettings = {
      enabled: true,
      relayUrl: '',
      relayExtraUrls: ['wss://fallback.example.com/ws'],
      hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
      hostSecretEncrypted: 'encrypted',
      devices: [],
      deviceTrustHours: 168,
    };
    const svc = new RemoteService(
      {
        settings: settingsStore(remote),
        sessions: {} as RemoteServiceDeps['sessions'],
        notifications: {} as RemoteServiceDeps['notifications'],
        cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
      },
      () => undefined,
    );
    const cfProvider = {
      id: 'cloudflare',
      kind: 'cloudflare',
      priority: 30,
      legSpecs: () => [{ url: 'ws://127.0.0.1:9192', kind: 'cloudflare', label: 'Cloudflare Tunnel', ca: 'CUSTOM-PEM' }],
      advertisedUrls: () => ['wss://demo.trycloudflare.com'],
      statusSummary: () => ({
        id: 'cloudflare',
        kind: 'cloudflare',
        label: 'Cloudflare Tunnel',
        enabled: true,
        running: true,
        url: 'wss://demo.trycloudflare.com',
        pwaUrl: 'https://demo.trycloudflare.com',
        capabilities: { qr: true, retry: true },
      }),
      exportCertificatePem: () => 'CUSTOM-PEM',
      sync: vi.fn(),
      dispose: vi.fn(),
    };

    svc.registerProvider(cfProvider);
    svc.updateConfig();

    const legs = (svc as unknown as { legs: Map<string, unknown> }).legs;
    // priority 30 < extra priority 100：自定义隧道自动排在额外中继之前
    expect([...legs.keys()]).toEqual(['ws://127.0.0.1:9192', 'wss://fallback.example.com/ws']);
    const view = svc.statusView();
    expect(view.relays).toEqual([
      expect.objectContaining({ url: 'ws://127.0.0.1:9192', kind: 'cloudflare', label: 'Cloudflare Tunnel' }),
      expect.objectContaining({ url: 'wss://fallback.example.com/ws', kind: 'extra' }),
    ]);
    expect(view.relayProviders).toEqual([
      expect.objectContaining({ id: 'cloudflare', label: 'Cloudflare Tunnel', pwaUrl: 'https://demo.trycloudflare.com' }),
    ]);
    expect(view.canGeneratePairing).toBe(true);
    expect(svc.exportProviderCert('cloudflare')).toBe('CUSTOM-PEM');
    const { offer } = svc.pairing.generateInvite();
    expect(offer.relay).toBe('wss://demo.trycloudflare.com');
    expect(offer.relays).toEqual(['wss://demo.trycloudflare.com', 'wss://fallback.example.com/ws']);

    svc.dispose();
    expect(cfProvider.dispose).toHaveBeenCalledTimes(1);
  });

  it('Provider 替换销毁旧实例；dispose 后迟到回调与重复清理均不会复活 RelayLeg', () => {
    const svc = makeService();
    const previous = {
      id: 'cloudflare',
      kind: 'cloudflare',
      legSpecs: () => [],
      advertisedUrls: () => [],
      sync: vi.fn(),
      dispose: vi.fn(),
    };
    const next = {
      id: 'cloudflare',
      kind: 'cloudflare',
      legSpecs: () => [{ url: 'ws://127.0.0.1:9192', kind: 'cloudflare' }],
      advertisedUrls: () => [],
      sync: vi.fn(),
      dispose: vi.fn(),
    };
    svc.registerProvider(previous);
    svc.registerProvider(next);
    expect(previous.dispose).toHaveBeenCalledTimes(1);
    expect((svc as unknown as { legs: Map<string, unknown> }).legs.has('ws://127.0.0.1:9192')).toBe(true);

    svc.updateConfig();
    expect((svc as unknown as { legs: Map<string, unknown> }).legs.has('ws://127.0.0.1:9192')).toBe(true);
    svc.dispose();
    expect(next.dispose).toHaveBeenCalledTimes(1);
    expect((svc as unknown as { legs: Map<string, unknown> }).legs.size).toBe(0);

    svc.syncLegs();
    svc.updateConfig();
    svc.dispose();
    expect(next.dispose).toHaveBeenCalledTimes(1);
    expect((svc as unknown as { legs: Map<string, unknown> }).legs.size).toBe(0);
  });

  it('单个扩展通道抛错不阻断其他通道，注册 id 在入口处校验', () => {
    const svc = makeService();
    const broken = {
      id: 'cloudflare',
      kind: 'cloudflare',
      legSpecs: () => { throw new Error('spec boom'); },
      advertisedUrls: () => { throw new Error('advertise boom'); },
      statusSummary: () => { throw new Error('status boom'); },
      sync: () => { throw new Error('sync boom'); },
      dispose: vi.fn(),
    };
    svc.registerProvider(broken);
    expect(() => svc.updateConfig()).not.toThrow();
    const view = svc.statusView();
    expect(view.relays.map((leg) => leg.url)).toEqual(['wss://vps.example.com/ws']);
    expect(view.relayProviders).toEqual([
      expect.objectContaining({ id: 'cloudflare', state: 'error', running: false, error: 'status boom' }),
    ]);
    expect(() => svc.registerProvider({ ...broken, id: 'invalidId' })).toThrow('invalid provider id');
    svc.dispose();
  });

  it('invite 配对消费认证成功后立即向桌面推送最新 statusView（含新配对设备）', () => {
    const remote: RemoteSettings = {
      enabled: true,
      relayUrl: 'wss://vps.example.com/ws',
      hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
      hostSecretEncrypted: 'encrypted',
      devices: [],
      deviceTrustHours: 168,
    };
    const send = vi.fn();
    const fakeWin = { isDestroyed: () => false, webContents: { isLoading: () => false, send } } as never;
    const svc = new RemoteService(
      {
        settings: settingsStore(remote),
        sessions: {} as RemoteServiceDeps['sessions'],
        notifications: {} as RemoteServiceDeps['notifications'],
        cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
      },
      () => fakeWin,
    );
    const { offer } = svc.pairing.generateInvite();
    const conn: ConnStateLike = {
      connId: 'r0:c2',
      rawConnId: 'c2',
      leg: { sendRaw: vi.fn() },
      authed: false,
      authFailures: 0,
      lastSeenAt: Date.now(),
      rate: { tokens: 90, lastAt: Date.now(), overLimitStreak: 0 },
    };
    (svc as unknown as { conns: Map<string, ConnStateLike> }).conns.set(conn.connId, conn);
    (svc as unknown as { handleAuth: (c: ConnStateLike, id: number, p: Record<string, unknown>) => void }).handleAuth(conn, 7, {
      token: offer.invite,
      type: 'invite',
      deviceName: 'iPhone 16',
      protocolVersion: REMOTE_PROTOCOL_VERSION,
    });

    const statusPushes = send.mock.calls.filter(([ch]) => ch === IPC.remoteStatusChanged);
    expect(statusPushes.length).toBeGreaterThanOrEqual(1);
    const latest = statusPushes[statusPushes.length - 1]![1] as RemoteStatusView;
    expect(latest.devices.map((d) => d.deviceName)).toContain('iPhone 16');
    svc.dispose();
  });
});
