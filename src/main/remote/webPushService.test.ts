import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/cyberslots-test-data' },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((s: string) => Buffer.from(`enc:${s}`, 'utf8')),
    decryptString: vi.fn((b: Buffer) => Buffer.from(b.toString('utf8').replace(/^enc:/, ''), 'utf8')),
  },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { WebPushService } from './webPushService';

function validSubscription(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    endpoint: 'https://fcm.googleapis.com/fcm/send/example',
    keys: { p256dh: 'A'.repeat(87), auth: 'B'.repeat(24) },
    ...overrides,
  };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cyberslots-webpush-'));
});

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('WebPushService', () => {
  it('config 惰性生成 VAPID，私钥只落 safeStorage 加密形态', () => {
    const svc = new WebPushService(join(dir, 'store.json'));
    const cfg = svc.config();
    expect(cfg.supported).toBe(true);
    expect(cfg.publicKey.length).toBeGreaterThan(80);
    const raw = JSON.parse(readFileSync(join(dir, 'store.json'), 'utf8')) as { vapid: { privateKeyEncrypted: string } };
    expect(Buffer.from(raw.vapid.privateKeyEncrypted, 'base64').toString('utf8')).toContain('enc:');
  });

  it('register 校验 https endpoint 与 url-safe base64 keys，并按设备覆盖', () => {
    const svc = new WebPushService(join(dir, 'store.json'));
    expect(() => svc.register('dev-1', validSubscription({ endpoint: 'http://bad.example/x' }))).toThrow('invalid push subscription');
    expect(() => svc.register('dev-1', validSubscription({ keys: { p256dh: 'A'.repeat(87), auth: 'not valid!' } }))).toThrow('invalid push subscription');

    svc.register('dev-1', validSubscription());
    svc.register('dev-1', validSubscription({ endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/other' }));
    expect(svc.hasSubscriptions()).toBe(true);

    svc.unregister('dev-1');
    expect(svc.hasSubscriptions()).toBe(false);
  });

  it('pruneToDevices 清掉已撤销/过期设备残留，空台账不触发落盘', () => {
    const svc = new WebPushService(join(dir, 'store.json'));
    svc.register('dev-1', validSubscription());
    svc.register('dev-2', validSubscription({ endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/two' }));
    svc.pruneToDevices(new Set(['dev-1']));
    expect(svc.hasSubscriptions()).toBe(true);
    svc.unregister('dev-1');
    expect(svc.hasSubscriptions()).toBe(false);

    svc.pruneToDevices(new Set());
    expect(svc.hasSubscriptions()).toBe(false);
  });

  it('list 注入设备名与活跃时间，不暴露完整 endpoint', () => {
    const svc = new WebPushService(join(dir, 'store.json'));
    svc.register('dev-1', validSubscription());
    const devices = new Map([
      ['dev-1', { deviceId: 'dev-1', deviceName: 'Phone', pairedAt: 1, lastSeenAt: Date.now() }],
    ]);
    const views = svc.list(devices);
    expect(views).toHaveLength(1);
    expect(views[0]?.deviceName).toBe('Phone');
    expect(views[0]?.endpointHost).toBe('fcm.googleapis.com');
    expect(views[0]?.lastSeenAt).toBeGreaterThan(0);
  });

  it('sendToDevice 无订阅返回 null，不访问网络', async () => {
    const svc = new WebPushService(join(dir, 'store.json'));
    await expect(svc.sendToDevice('nobody', { title: 't', body: 'b', url: '#home', tag: 'test' })).resolves.toBeNull();
  });
});
