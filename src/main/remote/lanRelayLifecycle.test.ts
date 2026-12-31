import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const proc = {
    running: false,
    start: vi.fn(),
    restart: vi.fn(),
    stop: vi.fn(),
    isRunning: vi.fn(),
  };
  return { secret: 'secret-1', proc, ips: ['192.168.1.20'], ifaces: null as Record<string, string[]> | null };
});

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cyberslots-lan-lifecycle' },
}));
vi.mock('node:os', () => ({
  networkInterfaces: () => {
    const map = h.ifaces ?? { eth0: h.ips };
    return Object.fromEntries(
      Object.entries(map).map(([name, addrs]) => [name, addrs.map((address) => ({ family: 'IPv4', internal: false, address }))]),
    );
  },
}));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: () => true,
  mkdirSync: vi.fn(),
  readFileSync: (file: string) => file.endsWith('meta.json') ? JSON.stringify({ ips: h.ips }) : 'CERT-PEM',
}));
vi.mock('selfsigned', () => ({
  default: { generate: vi.fn(async () => ({ cert: 'CERT-PEM', private: 'KEY-PEM' })) },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../util/atomicFile', () => ({ writeFileAtomicSync: vi.fn() }));
vi.mock('./secretStore', () => ({
  decryptSecret: () => h.secret,
  isSecretStorageAvailable: () => true,
}));
vi.mock('./managedRelayProcess', () => ({
  ManagedRelayProcess: class {
    isRunning(): boolean {
      return h.proc.running;
    }

    start(opts: { secret: string; onSpawned: () => void }): void {
      h.proc.start(opts);
      h.proc.running = true;
      opts.onSpawned();
    }

    restart(opts: { secret: string; onSpawned: () => void }): void {
      h.proc.restart(opts);
      h.proc.running = true;
      opts.onSpawned();
    }

    stop(): void {
      h.proc.stop();
      h.proc.running = false;
    }
  },
}));

import type { RemoteSettings } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { LanRelayService } from './lanRelay';

function makeStore(): SettingsStore {
  const remote: RemoteSettings = {
    enabled: true,
    relayUrl: '',
    hostId: 'host',
    hostSecretEncrypted: 'encrypted',
    devices: [],
    deviceTrustHours: 168,
    providers: { lan: { enabled: true } },
  };
  return { get: () => ({ remote }) } as unknown as SettingsStore;
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  h.secret = 'secret-1';
  h.ips = ['192.168.1.20'];
  h.ifaces = null;
  h.proc.running = false;
  vi.clearAllMocks();
});

describe('LanRelayService 密钥生命周期', () => {
  it('Host Secret 轮换后用新密钥重启 relay；未轮换保持幂等', async () => {
    const svc = new LanRelayService({ settings: makeStore(), onStateChange: vi.fn() });
    svc.sync();
    await flushAsync();
    expect(h.proc.start).toHaveBeenCalledTimes(1);
    expect(h.proc.start.mock.calls[0]?.[0].secret).toBe('secret-1');

    svc.sync();
    expect(h.proc.stop).not.toHaveBeenCalled();
    expect(h.proc.start).toHaveBeenCalledTimes(1);

    h.secret = 'secret-2';
    svc.sync();
    await flushAsync();
    expect(h.proc.stop).toHaveBeenCalledTimes(1);
    expect(h.proc.start).toHaveBeenCalledTimes(2);
    expect(h.proc.start.mock.calls[1]?.[0].secret).toBe('secret-2');
    expect(h.proc.start.mock.calls[1]?.[0].extraEnv).toMatchObject({
      RELAY_TLS_CERT: join('/tmp/cyberslots-lan-lifecycle', 'remote-lan', 'cert.pem'),
      RELAY_TLS_KEY: join('/tmp/cyberslots-lan-lifecycle', 'remote-lan', 'key.pem'),
    });
    expect(svc.legSpecs()[0]).toMatchObject({ ca: 'CERT-PEM' });
    expect(svc.exportCertificatePem()).toBe('CERT-PEM');
    svc.dispose();
  });

  it('运行中 LAN IP 集合变化会重签并重启，通告地址与证书同步更新', async () => {
    const svc = new LanRelayService({ settings: makeStore(), onStateChange: vi.fn() });
    svc.sync();
    await flushAsync();
    expect(svc.phoneUrls()).toEqual(['wss://192.168.1.20:9190']);

    h.ips = ['192.168.1.30'];
    svc.sync();
    await flushAsync();

    expect(h.proc.stop).toHaveBeenCalledTimes(1);
    expect(h.proc.start).toHaveBeenCalledTimes(2);
    expect(svc.phoneUrls()).toEqual(['wss://192.168.1.30:9190']);
    expect(svc.legSpecs()[0]?.ca).toBe('CERT-PEM');
    svc.dispose();
  });

  it('Harness 在无私有 IPv4 时只使用隔离 loopback 端点', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'defaultApp');
    Object.defineProperty(process, 'defaultApp', { value: true, configurable: true, writable: true });
    vi.stubEnv('CS_TEST_HARNESS', '1');
    h.ips = [];
    const svc = new LanRelayService({ settings: makeStore(), onStateChange: vi.fn() });
    try {
      svc.sync();
      await flushAsync();
      expect(svc.phoneUrls()).toEqual(['wss://127.0.0.1:9190']);
      expect(svc.view()).toMatchObject({ running: true, url: 'wss://127.0.0.1:9190', pwaUrl: 'https://127.0.0.1:9190' });
    } finally {
      svc.dispose();
      vi.unstubAllEnvs();
      if (descriptor) Object.defineProperty(process, 'defaultApp', descriptor);
      else Reflect.deleteProperty(process, 'defaultApp');
    }
  });

  it('虚拟网卡（docker0 / vEthernet WSL）降权排在物理局域网 IP 之后，并向 view 暴露 pwaUrl 与多端点清单', async () => {
    h.ifaces = {
      docker0: ['172.17.0.1'],
      'vEthernet (WSL)': ['10.0.0.5'],
      wlan0: ['192.168.1.20'],
    };
    const svc = new LanRelayService({ settings: makeStore(), onStateChange: vi.fn() });
    svc.sync();
    await flushAsync();

    expect(svc.phoneUrls()).toEqual([
      'wss://192.168.1.20:9190',
      'wss://10.0.0.5:9190',
      'wss://172.17.0.1:9190',
    ]);
    expect(svc.view()).toMatchObject({
      enabled: true,
      running: true,
      url: 'wss://192.168.1.20:9190',
      pwaUrl: 'https://192.168.1.20:9190',
    });
    expect(svc.view().endpoints).toEqual([
      { ip: '192.168.1.20', iface: 'wlan0', url: 'wss://192.168.1.20:9190', pwaUrl: 'https://192.168.1.20:9190' },
      { ip: '10.0.0.5', iface: 'vEthernet (WSL)', url: 'wss://10.0.0.5:9190', pwaUrl: 'https://10.0.0.5:9190', virtual: true },
      { ip: '172.17.0.1', iface: 'docker0', url: 'wss://172.17.0.1:9190', pwaUrl: 'https://172.17.0.1:9190', virtual: true },
    ]);
    svc.dispose();
  });
});
