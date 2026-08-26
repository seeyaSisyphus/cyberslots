import { describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { RemoteSettings } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { DeviceRegistry } from './deviceRegistry';
import { DeviceTransferManager } from './deviceTransfer';

function fakeStore(): SettingsStore & { _peek: () => RemoteSettings } {
  let remote: RemoteSettings = {
    enabled: true,
    relayUrl: 'wss://example.com/ws',
    hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
    hostSecretEncrypted: '',
    devices: [],
    deviceTrustHours: 168,
  };
  const store = {
    get: () => ({ remote }),
    set: (patch: { remote?: RemoteSettings }) => {
      if (patch.remote) remote = patch.remote;
      return { remote };
    },
    _peek: () => remote,
  };
  return store as unknown as SettingsStore & { _peek: () => RemoteSettings };
}

describe('DeviceTransferManager', () => {
  it('迁移票可兑换为新 device token，且一张票只能使用一次', () => {
    const registry = new DeviceRegistry(fakeStore());
    const manager = new DeviceTransferManager(registry);
    const original = registry.issueDeviceToken('iPhone');

    const { ticket } = manager.issue(original.device.deviceId, original.device.deviceName);
    expect(ticket).toMatch(/^[0-9a-f]{64}$/);

    const transferred = manager.consume(ticket, 'Imported PWA');
    expect(transferred.token).toMatch(/^[0-9a-f]{64}$/);
    expect(transferred.deviceName).toBe('Imported PWA');
    expect(registry.authenticate(transferred.token)?.deviceId).toBe(transferred.deviceId);
    expect(registry.authenticate(original.token)?.deviceId).toBe(original.device.deviceId);

    expect(() => manager.consume(ticket, 'Again')).toThrow('invalid_transfer');
  });
});