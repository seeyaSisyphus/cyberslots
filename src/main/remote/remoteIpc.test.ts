/**
 * registerRemoteIpc — 远程服务缺失时的降级注册。
 *
 * 契约（本任务定稿）：
 *  - service 参数允许 undefined；此时仍注册全部 13 个通道（11 invoke + 2 send），
 *    绝不出现「No handler registered」或设置页永久 BrandSpinner；
 *  - 读通道返回形状合法的降级 RemoteStatusView（enabled=false、lastError 点名原因），
 *    screencastInput 其余字段与 InputUnlockManager.view() 同源派生但 enabled 强制 false
 *    （无 service 时 configure/revoke 必然拒绝，显示口令控件会让渲染层假成功）、
 *    safeStorageAvailable 照实；
 *  - 写通道明确抛 'remote unavailable'（不假装成功、不触碰 hostSecret 明文）；
 *  - 2 个 send 通道 no-op；
 *  - service 非空时行为与现状完全一致（纯委托）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeStorage: true }));

vi.mock('electron', () => ({
  BrowserWindow: class {
    static fromWebContents(): undefined {
      return undefined;
    }
    static getAllWindows(): unknown[] {
      return [];
    }
  },
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('./secretStore', () => ({
  isSecretStorageAvailable: () => h.safeStorage,
  decryptSecret: vi.fn(() => 'plain'),
  encryptSecret: vi.fn(() => 'encrypted'),
  generateHostSecret: vi.fn(() => 'generated'),
}));

import { ipcMain } from 'electron';

import { IPC } from '@shared/ipc';
import type { RemoteStatusView } from '@shared/remote';
import type { RemoteSettings } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import type { RemoteService } from './remoteService';
import { registerRemoteIpc } from './remoteIpc';

type Handler = (e: unknown, ...args: unknown[]) => unknown;
type SendHandler = (e: unknown, ...args: unknown[]) => void;

const invoke = new Map<string, Handler>();
const send = new Map<string, SendHandler>();

const INVOKE_CHANNELS = [
  IPC.remoteGetStatus,
  IPC.remoteConfigure,
  IPC.remoteGetHostSecret,
  IPC.remoteGeneratePairing,
  IPC.remoteExportLanCert,
  IPC.remoteRevokeDevice,
  IPC.remotePushList,
  IPC.remotePushRemove,
  IPC.remoteScreencastInputGet,
  IPC.remoteScreencastInputConfigure,
  IPC.remoteScreencastInputRevoke,
] as const;

const SEND_CHANNELS = [IPC.remoteQueueSync, IPC.remoteQueueConsumed] as const;

/** 降级态必须明确拒绝的写通道（其余 3 个 invoke 是读通道）。 */
const WRITE_CHANNELS = [
  IPC.remoteConfigure,
  IPC.remoteGetHostSecret,
  IPC.remoteGeneratePairing,
  IPC.remoteExportLanCert,
  IPC.remoteRevokeDevice,
  IPC.remotePushRemove,
  IPC.remoteScreencastInputConfigure,
  IPC.remoteScreencastInputRevoke,
] as const;

function settingsStore(remote: Partial<RemoteSettings> = {}): SettingsStore {
  let cur = {
    remote: {
      enabled: false,
      relayUrl: '',
      hostId: '',
      hostSecretEncrypted: '',
      devices: [],
      deviceTrustHours: 168,
      ...remote,
    } as RemoteSettings,
  };
  return {
    get: () => cur,
    set: (patch: { remote?: RemoteSettings }) => {
      cur = { ...cur, ...patch };
      return cur;
    },
  } as unknown as SettingsStore;
}

function call(channel: string, ...args: unknown[]): unknown {
  const handler = invoke.get(channel);
  if (!handler) throw new Error(`handler not registered: ${channel}`);
  return handler({}, ...args);
}

beforeEach(() => {
  invoke.clear();
  send.clear();
  vi.clearAllMocks();
  h.safeStorage = true;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (ipcMain.handle as any).mockImplementation((channel: string, listener: Handler) => {
    invoke.set(channel, listener);
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (ipcMain.on as any).mockImplementation((channel: string, listener: SendHandler) => {
    send.set(channel, listener);
  });
});

describe('service=undefined — 降级注册', () => {
  it('13 个通道全部注册（11 invoke + 2 send）', () => {
    registerRemoteIpc(undefined, settingsStore());

    expect([...invoke.keys()].sort()).toEqual([...INVOKE_CHANNELS].sort());
    expect([...send.keys()].sort()).toEqual([...SEND_CHANNELS].sort());
  });

  it('get-status 返回形状合法的降级 RemoteStatusView', async () => {
    registerRemoteIpc(
      undefined,
      settingsStore({
        enabled: true,
        relayUrl: 'wss://relay.example/ws',
        relayExtraUrls: ['wss://b.example/ws', ''],
        hostId: 'host-1',
        hostSecretEncrypted: 'enc',
        devices: [{ deviceId: 'd1', deviceName: 'phone', pairedAt: 1, lastSeenAt: 2, tokenHash: 'hash' }],
        deviceTrustHours: 999,
        mobileTheme: 'light',
        mobileLanguage: 'en',
        lanRelayEnabled: true,
        screencastInput: { enabled: true, everyday: 'off', computer: 'pin', ttlMin: 45, pinSalt: 'salt', pinHash: 'hash' },
      }),
    );

    const view = (await call(IPC.remoteGetStatus)) as RemoteStatusView;
    expect(view).toEqual({
      enabled: false,
      connected: false,
      relayUrl: 'wss://relay.example/ws',
      relayExtraUrls: ['wss://b.example/ws'],
      relays: [],
      lanRelay: { enabled: false, running: false, url: null },
      tailscaleRelay: { enabled: false, running: false, state: 'disabled', url: null, pwaUrl: null },
      hostId: 'host-1',
      hostSecretPresent: true,
      devices: [],
      deviceTrustHours: 999,
      mobileTheme: 'light',
      mobileLanguage: 'en',
      lastError: 'remote unavailable',
      protocolVersion: 1,
      reconnectAttempt: 0,
      safeStorageAvailable: true,
      screencastInput: { enabled: false, pinSet: true, ttlMin: 45, everyday: 'off', computer: 'pin', unlockedCount: 0 },
    });
    // 「界面说关、配置说开」：降级态必须如实说关，不能骗设置页继续等连接。
    expect(view.enabled).toBe(false);
    // 降级态必须隐藏口令控件：configure/revoke 无 service 必然拒绝，而渲染层
    // savePin/clearPin 会吞掉 rejection 并显示「已保存/已清除」假成功。
    // 回归锚点：把 enabled 改回 view() 原值（true）时本断言必须变红。
    expect(view.screencastInput.enabled).toBe(false);
  });

  it('screencast-input-get 同样返回降级视图，safeStorageAvailable 照实取', async () => {
    h.safeStorage = false;
    registerRemoteIpc(undefined, settingsStore());

    const view = (await call(IPC.remoteScreencastInputGet)) as RemoteStatusView;
    expect(view.enabled).toBe(false);
    expect(view.safeStorageAvailable).toBe(false);
    expect(view.lastError).toBe('remote unavailable');
  });

  it('push-list 返回空数组（不假装有设备）', async () => {
    registerRemoteIpc(undefined, settingsStore());
    expect(await call(IPC.remotePushList)).toEqual([]);
  });

  it.each(WRITE_CHANNELS)('%s 降级态明确拒绝', async (channel) => {
    registerRemoteIpc(undefined, settingsStore());
    await expect(call(channel) as Promise<unknown>).rejects.toThrow('remote unavailable');
  });

  it('2 个 send 通道 no-op 不抛', () => {
    registerRemoteIpc(undefined, settingsStore());
    expect(() => send.get(IPC.remoteQueueSync)!({}, [{ sessionId: 's', items: [] }])).not.toThrow();
    expect(() => send.get(IPC.remoteQueueConsumed)!({}, { sessionId: 's', item: {} })).not.toThrow();
  });
});

describe('service 非空 — 行为与现状一致（纯委托）', () => {
  it('13 通道仍全部注册，读写均委托给 service', async () => {
    const view = { enabled: true, connected: false } as RemoteStatusView;
    const statusView = vi.fn(() => view);
    const list = vi.fn(() => []);
    const webPushList = vi.fn(() => []);
    const handleQueuesSync = vi.fn();
    const handleQueueConsumed = vi.fn();
    const service = {
      statusView,
      registry: { list },
      webPush: { list: webPushList },
      handleQueuesSync,
      handleQueueConsumed,
    } as unknown as RemoteService;

    registerRemoteIpc(service, settingsStore());

    expect([...invoke.keys()].sort()).toEqual([...INVOKE_CHANNELS].sort());
    expect([...send.keys()].sort()).toEqual([...SEND_CHANNELS].sort());

    expect(await call(IPC.remoteGetStatus)).toBe(view);
    expect(await call(IPC.remotePushList)).toEqual([]);
    expect(statusView).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(webPushList).toHaveBeenCalledTimes(1);

    send.get(IPC.remoteQueueSync)!({}, [{ sessionId: 's', items: [] }]);
    expect(handleQueuesSync).toHaveBeenCalledTimes(1);
    send.get(IPC.remoteQueueConsumed)!({}, { sessionId: 's', item: {} });
    expect(handleQueueConsumed).toHaveBeenCalledTimes(1);
  });

  it('remoteConfigure 支持 tailscaleRelayEnabled 与清空 relayUrl；无 VPS 地址但有可用内置中继时允许生成配对码', async () => {
    const view = { enabled: true, connected: true } as RemoteStatusView;
    const store = settingsStore({ enabled: true, relayUrl: 'wss://old.example/ws', hostId: 'h1', hostSecretEncrypted: 'enc' });
    let hasRelay = true;
    const service = {
      statusView: vi.fn(() => view),
      updateConfig: vi.fn(),
      hasPairingRelay: vi.fn(() => hasRelay),
      pairing: {
        invalidate: vi.fn(),
        generateInvite: vi.fn(() => ({ pairingCode: 'cyberslots-pair:v1:abc', expiresAt: 12345 })),
      },
      registry: { list: vi.fn(() => []) },
      webPush: { list: vi.fn(() => []) },
    } as unknown as RemoteService;

    registerRemoteIpc(service, store);

    await call(IPC.remoteConfigure, { enabled: true, relayUrl: '', tailscaleRelayEnabled: true });
    expect(store.get().remote?.relayUrl).toBe('');
    expect(store.get().remote?.tailscaleRelayEnabled).toBe(true);
    expect(service.updateConfig).toHaveBeenCalled();

    // 非空非法 URL 仍拒绝
    await expect(call(IPC.remoteConfigure, { enabled: true, relayUrl: 'http://invalid' }) as Promise<unknown>).rejects.toThrow('invalid relayUrl');

    // 无 VPS 地址但内置 Tailscale/LAN 中继就绪 → 允许生成配对码
    await expect(call(IPC.remoteGeneratePairing)).resolves.toEqual({ pairingCode: 'cyberslots-pair:v1:abc', expiresAt: 12345 });

    // 两者都没有 → 明确拒绝
    hasRelay = false;
    await expect(call(IPC.remoteGeneratePairing) as Promise<unknown>).rejects.toThrow('relayUrl invalid');

    // 可扩展 providers 补丁：支持任意通道（如 cloudflare）启用/修改/清除并保持兼容布尔对齐
    await call(IPC.remoteConfigure, {
      enabled: true,
      providers: {
        tailscale: { enabled: false },
        cloudflare: { enabled: true, options: { mode: 'quick' } },
      },
    });
    expect(store.get().remote?.tailscaleRelayEnabled).toBeUndefined();
    expect(store.get().remote?.providers).toEqual({
      tailscale: { enabled: false },
      cloudflare: { enabled: true, options: { mode: 'quick' } },
    });

    await call(IPC.remoteConfigure, { enabled: true, providers: { cloudflare: null } });
    expect(store.get().remote?.providers?.cloudflare).toBeUndefined();
  });

  it('remoteExportLanCert 通过统一 exportProviderCert("lan") 端口委托导出', async () => {
    const view = { enabled: true, connected: false } as RemoteStatusView;
    const exportProviderCert = vi.fn(() => 'CERT-PEM-DATA');
    const service = {
      statusView: vi.fn(() => view),
      exportProviderCert,
      registry: { list: vi.fn(() => []) },
      webPush: { list: vi.fn(() => []) },
    } as unknown as RemoteService;
    const { dialog } = await import('electron');
    (dialog.showSaveDialog as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ canceled: true });

    registerRemoteIpc(service, settingsStore());
    expect(await call(IPC.remoteExportLanCert)).toBeNull();
    expect(exportProviderCert).toHaveBeenCalledWith('lan');
  });
});
