import { describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { RemoteSettings } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { DeviceRegistry } from './deviceRegistry';

function fakeStore(remote: RemoteSettings): SettingsStore {
  let cur = { remote };
  return {
    get: () => cur,
    set: (patch: Partial<{ remote: RemoteSettings }>) => {
      cur = { ...cur, ...patch };
      return cur;
    },
  } as unknown as SettingsStore;
}

describe('DeviceRegistry', () => {
  it('签发的设备令牌在后续会话中可通过 authenticate（F5 重连路径）', () => {
    const reg = new DeviceRegistry(fakeStore({ enabled: true, relayUrl: 'wss://example.com/ws', hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032', hostSecretEncrypted: '', devices: [] }));
    const issued = reg.issueDeviceToken('Phone');

    expect(issued.token).toMatch(/^[0-9a-f]{64}$/);
    // 这是本次缺陷的核心回归：authenticate 之前把「已哈希的 tokenHash」
    // 再哈希一次，导致 F5 后的 device token 认证永远 4001。
    expect(reg.authenticate(issued.token)?.deviceId).toBe(issued.device.deviceId);
    expect(reg.authenticate('f'.repeat(64))).toBeUndefined();
    expect(reg.authenticate('')).toBeUndefined();
  });
});
