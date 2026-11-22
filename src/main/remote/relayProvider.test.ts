import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cyberslots-relay-provider-test', getName: () => 'CyberSlots', getVersion: () => '0.1.0', isPackaged: false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('./secretStore', () => ({
  decryptSecret: () => 'secret-value',
  isSecretStorageAvailable: () => true,
}));

import {
  applyRemoteProviderConfigPatch,
  isRemoteProviderEnabled,
  isValidRemoteProviderId,
  sanitizeRemoteProviderOptions,
} from '@shared/remote';
import type { RemoteSettings } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { ConfiguredExtraRelayProvider, ConfiguredPrimaryRelayProvider } from './configuredRelayProvider';
import { LanRelayService } from './lanRelay';
import {
  collectOrderedAdvertisedUrls,
  collectOrderedLegSpecs,
  type RelayTransportProvider,
} from './relayProvider';
import { TailscaleRelayService } from './tailscaleRelay';

function makeStore(remote: Partial<RemoteSettings>): SettingsStore {
  return {
    get: () => ({ remote }),
  } as unknown as SettingsStore;
}

describe('可扩展传输通道配置契约 (@shared/remote)', () => {
  it('isValidRemoteProviderId 拒绝原型链保留键与非法字符，仅放行规范通道 id', () => {
    expect(isValidRemoteProviderId('tailscale')).toBe(true);
    expect(isValidRemoteProviderId('cloudflare_1-a')).toBe(true);
    expect(isValidRemoteProviderId('__proto__')).toBe(false);
    expect(isValidRemoteProviderId('constructor')).toBe(false);
    expect(isValidRemoteProviderId('prototype')).toBe(false);
    expect(isValidRemoteProviderId('1bad')).toBe(false);
    expect(isValidRemoteProviderId('BadUpper')).toBe(false);
  });

  it('isRemoteProviderEnabled 优先读取 providers[id].enabled，显式 false 覆盖旧版顶层布尔，未配置时回落兼容', () => {
    expect(isRemoteProviderEnabled(undefined, 'lan')).toBe(false);
    expect(isRemoteProviderEnabled({ lanRelayEnabled: true }, 'lan')).toBe(true);
    expect(isRemoteProviderEnabled({ tailscaleRelayEnabled: true }, 'tailscale')).toBe(true);
    expect(
      isRemoteProviderEnabled(
        { tailscaleRelayEnabled: true, providers: { tailscale: { enabled: false } } },
        'tailscale',
      ),
    ).toBe(false);
    expect(isRemoteProviderEnabled({ providers: { cloudflare: { enabled: true } } }, 'cloudflare')).toBe(true);
    expect(isRemoteProviderEnabled({ providers: {} }, 'constructor')).toBe(false);
    const inherited = Object.create({ lan: { enabled: true } }) as RemoteSettings['providers'];
    expect(isRemoteProviderEnabled({ providers: inherited, lanRelayEnabled: false }, 'lan')).toBe(false);
  });

  it('provider options 截断不劈开 UTF-16 代理对', () => {
    const value = 'a'.repeat(511) + '😀' + 'tail';
    const clean = sanitizeRemoteProviderOptions({ note: value });
    expect(clean?.note).toBe('a'.repeat(511));
    expect(clean?.note).not.toMatch(/[\uD800-\uDFFF]$/);
  });

  it('applyRemoteProviderConfigPatch 支持任意扩展通道合入/删除，并同步兼容布尔开关', () => {
    const step1 = applyRemoteProviderConfigPatch(
      { tailscaleRelayEnabled: true },
      {
        providers: {
          cloudflare: { enabled: true, options: { mode: 'quick', retries: 3, tls: true } },
          tailscale: { enabled: false },
        },
      },
    );
    expect(step1.providers).toEqual({
      cloudflare: { enabled: true, options: { mode: 'quick', retries: 3, tls: true } },
      tailscale: { enabled: false },
    });
    expect(step1.tailscaleRelayEnabled).toBeUndefined();

    // options 传 null 删除单个键；通道传 null 整体删除
    const step2 = applyRemoteProviderConfigPatch(step1, {
      providers: {
        cloudflare: { options: { retries: null } },
        tailscale: null,
      },
    });
    expect(step2.providers).toEqual({
      cloudflare: { enabled: true, options: { mode: 'quick', tls: true } },
    });

    // 非法 key 直接抛错拒绝
    expect(() =>
      applyRemoteProviderConfigPatch({}, { providers: { constructor: { enabled: true } } }),
    ).toThrow('invalid provider id');
  });

  it('同一请求冲突时 providers[id].enabled 优先；单独 legacy 补丁仍保留 options 并双向对齐', () => {
    const authoritative = applyRemoteProviderConfigPatch(
      { tailscaleRelayEnabled: true },
      { providers: { tailscale: { enabled: false } }, tailscaleRelayEnabled: true },
    );
    expect(authoritative.providers?.tailscale).toEqual({ enabled: false });
    expect(authoritative.tailscaleRelayEnabled).toBeUndefined();
    expect(isRemoteProviderEnabled(authoritative, 'tailscale')).toBe(false);

    const legacyOnly = applyRemoteProviderConfigPatch(
      { providers: { lan: { enabled: true, options: { mode: 'direct' } } }, lanRelayEnabled: true },
      { lanRelayEnabled: false },
    );
    expect(legacyOnly.providers?.lan).toEqual({ enabled: false, options: { mode: 'direct' } });
    expect(legacyOnly.lanRelayEnabled).toBeUndefined();
    expect(isRemoteProviderEnabled(legacyOnly, 'lan')).toBe(false);

    const legacyReenabled = applyRemoteProviderConfigPatch(legacyOnly, { lanRelayEnabled: true });
    expect(legacyReenabled.providers?.lan).toEqual({ enabled: true, options: { mode: 'direct' } });
    expect(legacyReenabled.lanRelayEnabled).toBe(true);
    expect(isRemoteProviderEnabled(legacyReenabled, 'lan')).toBe(true);

    const deleted = applyRemoteProviderConfigPatch(legacyReenabled, {
      providers: { lan: null },
      lanRelayEnabled: true,
    });
    expect(deleted.providers?.lan).toBeUndefined();
    expect(deleted.lanRelayEnabled).toBeUndefined();
    expect(() =>
      applyRemoteProviderConfigPatch({}, { providers: { lan: { enabled: 'false' as never } } }),
    ).toThrow('invalid provider enabled');
  });
});

describe('RelayTransportProvider 排序与元数据聚合', () => {
  it('按优先级 stable sort（primary 0 → tailscale 10 → lan 20 → custom 50 → extra 100），URL 去重保留高优先级元信息与 CA', () => {
    const primary = new ConfiguredPrimaryRelayProvider(() => ({ relayUrl: 'wss://vps.example/ws' }));
    const extra = new ConfiguredExtraRelayProvider(() => ({
      relayExtraUrls: ['wss://vps.example/ws', 'wss://backup.example/ws'],
    }));
    const custom: RelayTransportProvider = {
      id: 'cloudflare',
      kind: 'cloudflare',
      legSpecs: () => [{ url: 'ws://127.0.0.1:9192', kind: 'cloudflare', label: 'Cloudflare', ca: 'CF-CA' }],
      advertisedUrls: () => ['wss://demo.trycloudflare.com'],
      sync: vi.fn(),
      dispose: vi.fn(),
    };
    const lanLike: RelayTransportProvider = {
      id: 'lan',
      kind: 'lan',
      priority: 20,
      legSpecs: () => [{ url: 'wss://127.0.0.1:9190', kind: 'lan', ca: 'LAN-CA' }],
      advertisedUrls: () => ['wss://192.168.1.5:9190'],
      sync: vi.fn(),
      dispose: vi.fn(),
    };

    // 刻意按乱序注册，验证聚合输出仍严格受 priority 约束
    const specs = collectOrderedLegSpecs([extra, custom, lanLike, primary]);
    expect(specs).toEqual([
      { url: 'wss://vps.example/ws', kind: 'primary' },
      { url: 'wss://127.0.0.1:9190', kind: 'lan', ca: 'LAN-CA' },
      { url: 'ws://127.0.0.1:9192', kind: 'cloudflare', label: 'Cloudflare', ca: 'CF-CA' },
      { url: 'wss://backup.example/ws', kind: 'extra' },
    ]);

    const advertised = collectOrderedAdvertisedUrls([extra, custom, lanLike, primary]);
    expect(advertised).toEqual([
      'wss://vps.example/ws',
      'wss://192.168.1.5:9190',
      'wss://demo.trycloudflare.com',
      'wss://backup.example/ws',
    ]);
  });

  it('LanRelayService 与 TailscaleRelayService 消费 providers[id].enabled（显式 false 阻止启动）', () => {
    const lan = new LanRelayService({
      settings: makeStore({
        enabled: true,
        hostSecretEncrypted: 'enc',
        lanRelayEnabled: true,
        providers: { lan: { enabled: false } },
      }),
      onStateChange: vi.fn(),
    });
    lan.sync();
    expect(lan.view().enabled).toBe(false);
    lan.dispose();

    const ts = new TailscaleRelayService({
      settings: makeStore({
        enabled: true,
        hostSecretEncrypted: 'enc',
        tailscaleRelayEnabled: true,
        providers: { tailscale: { enabled: false } },
      }),
      onStateChange: vi.fn(),
      cli: {
        findBinary: () => '/usr/bin/tailscale',
        runStatus: vi.fn(),
        startServe: vi.fn(),
        stopServe: vi.fn(),
      },
    });
    ts.sync();
    expect(ts.view().enabled).toBe(false);
    ts.dispose();
  });
});
