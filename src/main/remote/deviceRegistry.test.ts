import { describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { RemoteSettings } from '@shared/types';
import { DEFAULT_DEVICE_TRUST_HOURS, sanitizeDeviceTrustHours } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import { DeviceRegistry } from './deviceRegistry';

function fakeStore(remote: RemoteSettings) {
  let cur: { remote: RemoteSettings } = { remote };
  const store = {
    get: () => cur,
    set: (patch: Partial<{ remote: RemoteSettings }>) => {
      cur = { ...cur, ...patch };
      return cur;
    },
    _peek: () => cur,
  };
  return store as unknown as SettingsStore & { _peek: () => { remote: RemoteSettings } };
}

function remote(devices: RemoteSettings['devices'] = [], trustHours = DEFAULT_DEVICE_TRUST_HOURS): RemoteSettings {
  return {
    enabled: true,
    relayUrl: 'wss://example.com/ws',
    hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
    hostSecretEncrypted: '',
    devices,
    deviceTrustHours: sanitizeDeviceTrustHours(trustHours),
  };
}

describe('DeviceRegistry', () => {
  it('签发的设备令牌在后续会话中可通过 authenticate（F5 重连路径）', () => {
    const reg = new DeviceRegistry(fakeStore(remote()));
    const issued = reg.issueDeviceToken('Phone');

    expect(issued.token).toMatch(/^[0-9a-f]{64}$/);
    // 本次缺陷的核心回归：authenticate 之前把「已哈希的 tokenHash」
    // 再哈希一次，导致 F5 后的 device token 认证永远 4001。
    expect(reg.authenticate(issued.token)?.deviceId).toBe(issued.device.deviceId);
    expect(reg.authenticate('f'.repeat(64))).toBeUndefined();
    expect(reg.authenticate('')).toBeUndefined();
  });

  it('超过信任窗口未活跃的设备会被自动移除，且不再通过认证', () => {
    const store = fakeStore(remote([], 2));
    const reg = new DeviceRegistry(store);
    const issued = reg.issueDeviceToken('Phone');

    // 把 lastSeenAt 拨到 3 小时前（信任窗口 2 小时）
    const cur = store._peek().remote;
    cur.devices[0] = { ...cur.devices[0]!, lastSeenAt: Date.now() - 3 * 3_600_000 };

    expect(reg.authenticate(issued.token)).toBeUndefined();
    expect(store._peek().remote.devices).toHaveLength(0);
  });

  it('信任窗口默认 168 小时（7 天）', () => {
    expect(DEFAULT_DEVICE_TRUST_HOURS).toBe(168);
    expect(sanitizeDeviceTrustHours(undefined)).toBe(168);
    expect(sanitizeDeviceTrustHours(999999)).toBe(24 * 365);
  });

  it('touchLastSeen 重写设置时透传非受管字段（lanRelayEnabled / tailscaleRelayEnabled 等不被抹掉）', () => {
    const store = fakeStore(remote());
    const reg = new DeviceRegistry(store);
    const issued = reg.issueDeviceToken('Phone');
    // 模拟配置页打开局域网中继、Tailscale 与扩展通道后，手机 ping 触发节流的 lastSeenAt 落盘。
    store._peek().remote.lanRelayEnabled = true;
    store._peek().remote.tailscaleRelayEnabled = true;
    store._peek().remote.providers = {
      tailscale: { enabled: true },
      cloudflare: { enabled: true, options: { mode: 'named' } },
    };
    reg.touchLastSeen(issued.device.deviceId);
    // 首调必写（无节流基线）：全量透传不得丢任何扩展通道字段。
    const after = store._peek().remote;
    expect(after.lanRelayEnabled).toBe(true);
    expect(after.tailscaleRelayEnabled).toBe(true);
    expect(after.providers).toEqual({
      tailscale: { enabled: true },
      cloudflare: { enabled: true, options: { mode: 'named' } },
    });
    expect(after.devices[0]!.lastSeenAt).toBeGreaterThan(issued.device.pairedAt - 1);
  });
});