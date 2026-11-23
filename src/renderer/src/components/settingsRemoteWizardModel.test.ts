import { describe, expect, it } from 'vitest';

import type { RemoteStatusView } from '@shared/remote';
import {
  deriveVpsPwaUrl,
  detectNewPairedDevice,
  getPrimaryLegError,
  getWizardBlocker,
  inferDefaultWizardChannel,
  isSelectedChannelReady,
  shouldAutoOpenWizard,
  shouldShowTailscalePromptOnError,
} from './settingsRemoteWizardModel';

function makeStatus(overrides: Partial<RemoteStatusView> = {}): RemoteStatusView {
  return {
    enabled: false,
    connected: false,
    relayUrl: '',
    relayExtraUrls: [],
    relays: [],
    lanRelay: { enabled: false, running: false, url: null },
    tailscaleRelay: { enabled: false, running: false, state: 'disabled', url: null, pwaUrl: null },
    relayProviders: [],
    canGeneratePairing: false,
    hostId: '',
    hostSecretPresent: false,
    devices: [],
    deviceTrustHours: 168,
    protocolVersion: 1,
    reconnectAttempt: 0,
    safeStorageAvailable: true,
    screencastInput: { enabled: false, pinSet: false, ttlMin: 30, everyday: 'pin', computer: 'pin', unlockedCount: 0 },
    ...overrides,
  };
}

describe('settingsRemoteWizardModel', () => {
  it('仅在全新未配置且无启用通道时自动展开向导', () => {
    expect(shouldAutoOpenWizard(makeStatus())).toBe(true);
    expect(shouldAutoOpenWizard(makeStatus({ relayUrl: 'wss://relay.example.com/ws' }))).toBe(false);
    expect(shouldAutoOpenWizard(makeStatus({ lanRelay: { enabled: true, running: false, url: null } }))).toBe(false);
    expect(shouldAutoOpenWizard(makeStatus({ tailscaleRelay: { enabled: true, running: false, state: 'checking', url: null, pwaUrl: null } }))).toBe(false);
    expect(shouldAutoOpenWizard(makeStatus({ devices: [{ deviceId: 'd1', deviceName: 'iPhone', pairedAt: 1, lastSeenAt: 1 }] }))).toBe(false);
    expect(shouldAutoOpenWizard(makeStatus({ relayProviders: [{ id: 'cf', kind: 'cf', enabled: true, running: false, url: null }] }))).toBe(false);
  });

  it('正确识别 safeStorage 缺失与 remote unavailable 前置阻断', () => {
    expect(getWizardBlocker(makeStatus({ safeStorageAvailable: false }))).toBe('safe_storage');
    expect(getWizardBlocker(makeStatus({ lastError: 'remote unavailable' }))).toBe('unavailable');
    expect(getWizardBlocker(makeStatus())).toBeNull();
  });

  it('单腿核验就绪状态：VPS 填错或 4003 拒连即使 canGeneratePairing=true 也不算就绪', () => {
    const vps4003 = makeStatus({
      enabled: true,
      relayUrl: 'wss://vps.example.com/ws',
      canGeneratePairing: true,
      relays: [{ url: 'wss://vps.example.com/ws', kind: 'primary', connected: false, reconnectAttempt: 2, lastError: 'host secret rejected' }],
    });
    expect(isSelectedChannelReady(vps4003, 'vps')).toBe(false);
    expect(getPrimaryLegError(vps4003)).toBe('host secret rejected');

    const vpsReady = makeStatus({
      enabled: true,
      relayUrl: 'wss://vps.example.com/ws',
      relays: [{ url: 'wss://vps.example.com/ws', kind: 'primary', connected: true, reconnectAttempt: 0 }],
    });
    expect(isSelectedChannelReady(vpsReady, 'vps')).toBe(true);
    expect(deriveVpsPwaUrl('wss://vps.example.com/ws')).toBe('https://vps.example.com');
    expect(deriveVpsPwaUrl('ws://127.0.0.1:9090/ws')).toBeNull();
  });

  it('按基线设备列表增量识别新配对设备并推断默认通道', () => {
    const baseline = new Set(['d1']);
    expect(
      detectNewPairedDevice(
        [
          { deviceId: 'd1', deviceName: 'Old', pairedAt: 1, lastSeenAt: 2 },
          { deviceId: 'd2', deviceName: 'iPhone 16', pairedAt: 3, lastSeenAt: 3 },
        ],
        baseline,
      )?.deviceName,
    ).toBe('iPhone 16');

    expect(inferDefaultWizardChannel(makeStatus({ lanRelay: { enabled: true, running: false, url: null } }))).toBe('lan');
    expect(shouldShowTailscalePromptOnError('permission_denied')).toBe(true);
    expect(shouldShowTailscalePromptOnError('serve_disabled')).toBe(false);
  });
});
