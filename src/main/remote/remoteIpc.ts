/**
 * remoteIpc — 远程控制设置页 IPC（docs/远程控制实施规格.md §4.9）。
 *
 * 5 个 invoke + 1 个 renderer 状态推送。handler 抛错由统一包装记日志
 * （与 main/ipc.ts 同款）。remoteGetHostSecret 只把解密值返回给本地渲染层
 * 展示/复制给 VPS；日志与 remoteGetStatus 永不携带。
 */

import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

import { BrowserWindow, dialog, ipcMain } from 'electron';

import { sanitizeDeviceTrustHours, type RemotePushDeviceView, type RemoteQueueConsumedItem, type RemoteQueuedItem, type RemoteStatusView } from '@shared/remote';
import type { RemoteConfigureRequest, RemotePairingResult } from '@shared/ipc';
import { IPC } from '@shared/ipc';
import type { RemoteSettings } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { log } from '../log/logger';
import { decryptSecret, encryptSecret, generateHostSecret, isSecretStorageAvailable } from './secretStore';
import type { RemoteService } from './remoteService';

const SCOPE = 'remote.ipc';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type IpcHandler = (e: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown;

function handle(channel: string, fn: IpcHandler): void {
  ipcMain.handle(channel, async (e, ...args) => {
    try {
      return await fn(e, ...args);
    } catch (err) {
      log.error(SCOPE, 'handler failed', { channel }, err instanceof Error ? err : undefined);
      throw err;
    }
  });
}

/** 校验 relayUrl：仅 ws/wss、hostname 非空（path 建议 /ws 但不强制）。 */
function sanitizeRelayUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const u = new URL(raw.trim());
    if ((u.protocol !== 'wss:' && u.protocol !== 'ws:') || !u.hostname) return undefined;
    return raw.trim();
  } catch {
    return undefined;
  }
}

function emptyRemote(): RemoteSettings {
  return { enabled: false, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: sanitizeDeviceTrustHours(undefined) };
}

export function registerRemoteIpc(service: RemoteService, settings: SettingsStore): void {
  handle(IPC.remoteGetStatus, (): RemoteStatusView => service.statusView());

  handle(IPC.remoteConfigure, (_e, req: RemoteConfigureRequest): RemoteStatusView => {
    if (!req || typeof req.enabled !== 'boolean') throw new Error('invalid request');
    const cur = settings.get().remote;
    // safeStorage 不可用：拒绝启用（fail closed），绝不回退明文。
    if (req.enabled && !isSecretStorageAvailable()) {
      log.warn(SCOPE, 'enable rejected: safeStorage unavailable');
      throw new Error('safeStorage unavailable');
    }
    let next: RemoteSettings = cur ?? emptyRemote();
    if (req.relayUrl !== undefined) {
      const url = sanitizeRelayUrl(req.relayUrl);
      if (!url) throw new Error('invalid relayUrl');
      next = { ...next, relayUrl: url };
    }
    if (req.relayExtraUrls !== undefined) {
      if (!Array.isArray(req.relayExtraUrls)) throw new Error('invalid relayExtraUrls');
      // 多归额外地址：逐条校验（任一非法整批拒绝），去重/排除主地址，上限 4 条。
      const extras: string[] = [];
      for (const raw of req.relayExtraUrls) {
        const url = sanitizeRelayUrl(raw);
        if (!url) throw new Error('invalid relayExtraUrls');
        if (url !== next.relayUrl && !extras.includes(url)) extras.push(url);
        if (extras.length >= 4) break;
      }
      next = { ...next, relayExtraUrls: extras };
    }
    if (req.deviceTrustHours !== undefined) {
      next = { ...next, deviceTrustHours: sanitizeDeviceTrustHours(req.deviceTrustHours) };
    }
    if (req.lanRelayEnabled !== undefined) {
      next = { ...next, lanRelayEnabled: req.lanRelayEnabled === true || undefined };
    }
    if (req.mobileTheme !== undefined) {
      next = { ...next, mobileTheme: req.mobileTheme };
    }
    if (req.mobileLanguage !== undefined) {
      next = { ...next, mobileLanguage: req.mobileLanguage };
    }
    if (req.enabled) {
      if (!next.hostId) next = { ...next, hostId: randomUUID() }; // 首次启用生成 hostId
      if (!next.hostSecretEncrypted || req.rotateSecret === true) {
        // 首次启用或显式轮换：生成 hostSecret 并 safeStorage 加密落盘；
        // 明文只经 remoteGetHostSecret 给本地设置页复制（同步 VPS /etc/relay.env）。
        next = { ...next, hostSecretEncrypted: encryptSecret(generateHostSecret()) };
        log.info(SCOPE, 'host secret generated', { rotated: req.rotateSecret === true });
      }
    }
    next = { ...next, enabled: req.enabled };
    settings.set({ remote: next });
    if (!req.enabled) service.pairing.invalidate(); // 停用时作废未消费的邀请码
    service.updateConfig();
    log.info(SCOPE, 'configured', { enabled: req.enabled, relayUrlChanged: req.relayUrl !== undefined });
    return service.statusView();
  });

  handle(IPC.remoteGetHostSecret, (): string => {
    const cfg = settings.get().remote;
    if (!cfg?.hostSecretEncrypted) throw new Error('remote not configured');
    return decryptSecret(cfg.hostSecretEncrypted); // 失败向上抛（提示重新生成）
  });

  handle(IPC.remoteGeneratePairing, (): RemotePairingResult => {
    const cfg = settings.get().remote;
    if (!cfg?.enabled) throw new Error('remote disabled');
    if (!sanitizeRelayUrl(cfg.relayUrl)) throw new Error('relayUrl invalid');
    const { pairingCode, expiresAt } = service.pairing.generateInvite(); // 新码作废旧码
    return { pairingCode, expiresAt };
  });

  /** 导出内置局域网中继证书（手机安装用）：保存对话框落盘 cert.pem；取消返回 null。 */
  handle(IPC.remoteExportLanCert, async (e): Promise<string | null> => {
    const pem = service.exportLanCert(); // 未启用/未生成时向上抛
    const win = BrowserWindow.fromWebContents(e.sender);
    const res = await dialog.showSaveDialog(win ?? BrowserWindow.getAllWindows()[0]!, {
      title: 'CyberSlots LAN Relay Certificate',
      defaultPath: 'cyberslots-lan-relay.crt',
      filters: [{ name: 'Certificate', extensions: ['crt', 'pem'] }],
    });
    if (res.canceled || !res.filePath) return null;
    writeFileSync(res.filePath, pem, 'utf8');
    log.info(SCOPE, 'lan relay cert exported', { filePath: res.filePath });
    return res.filePath;
  });

  handle(IPC.remoteRevokeDevice, (_e, deviceId: unknown): RemoteStatusView => {
    if (typeof deviceId !== 'string') throw new Error('invalid deviceId');
    service.registry.revoke(deviceId);
    service.notifyRevoked(deviceId); // 在线则立即单播 device.revoked 并关闭该 conn
    log.info(SCOPE, 'device revoked via ipc', {});
    return service.statusView();
  });

  handle(IPC.remotePushList, (): RemotePushDeviceView[] => {
    const devices = new Map(service.registry.list().map((d) => [d.deviceId, d]));
    return service.webPush.list(devices);
  });

  handle(IPC.remotePushRemove, (_e, deviceId: unknown): RemotePushDeviceView[] => {
    if (typeof deviceId !== 'string') throw new Error('invalid deviceId');
    service.webPush.unregister(deviceId);
    log.info(SCOPE, 'push subscription removed via ipc', { deviceId });
    const devices = new Map(service.registry.list().map((d) => [d.deviceId, d]));
    return service.webPush.list(devices);
  });

  // 渲染层队列快照推送（send/on 无应答）：转发手机 session.queued + 维护镜像。
  ipcMain.on(IPC.remoteQueueSync, (_e, entries: Array<{ sessionId: string; items: RemoteQueuedItem[] }>) => {
    service.handleQueuesSync(entries);
  });

  // 渲染层队列项派发消费通知（send/on 无应答）：转发手机 session.queueConsumed。
  ipcMain.on(IPC.remoteQueueConsumed, (_e, entry: { sessionId: string; item: RemoteQueueConsumedItem }) => {
    service.handleQueueConsumed(entry);
  });
}
