/**
 * deviceRegistry — 已配对设备台账（docs/远程控制实施规格.md §4.7）。
 *
 * 持久化到 settings.remote.devices（磁盘实体已随身份分离落 remote-identity.json）；
 * 磁盘只存 tokenHash = sha256(token)，明文 deviceToken 仅在签发时返回一次。
 * auth 用 timingSafeEqual 比对 hash；撤销即时生效（每次请求处理前复验）；
 * lastSeenAt 1h 节流落盘。
 */

import { createHash, randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';

import type { PairedDevicePublic, RemoteDeviceRecord, RemoteSettings } from '@shared/types';
import { sanitizeDeviceTrustHours } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import { log } from '../log/logger';

const SCOPE = 'remote.device';
export const MAX_DEVICES = 8;
const DEVICE_NAME_MAX = 64;

const sha256hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** token 指纹（sha256 前 8 hex）：日志可核对同源性，不可逆推原文。 */
export const tokenFingerprint = (token: string): string => sha256hex(token).slice(0, 8);

/** 常量时间比较两个 64 位 hex 摘要。disk 上 tokenHash 本身就是
 *  sha256(deviceToken) hex；这里绝不能再把已哈希值当原文二次哈希，
 *  否则后续 F5 的设备令牌认证会永远 4001（配对当次 invite 路径不受影响）。 */
function safeEqual(aHex: string, bHex: string): boolean {
  const ha = Buffer.from(aHex, 'hex');
  const hb = Buffer.from(bHex, 'hex');
  return ha.length === hb.length && timingSafeEqual(ha, hb);
}

/** RPC 错误（code 见规格 §3.8 错误码表）。 */
export class RemoteError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RemoteError';
  }
}

export class DeviceRegistry {
  constructor(private readonly settings: SettingsStore) {}

  /** 当前台账快照（脱敏视图，永不携带 tokenHash）。读取时顺手清掉过期设备。 */
  list(): PairedDevicePublic[] {
    return this.pruneExpired(this.raw()).devices.map(({ deviceId, deviceName, pairedAt, lastSeenAt }) => ({
      deviceId,
      deviceName,
      pairedAt,
      lastSeenAt,
    }));
  }

  has(deviceId: string): boolean {
    return this.raw().devices.some((d) => d.deviceId === deviceId);
  }

  /**
   * 签发新设备令牌：token 明文只此一次返回，settings 只存 hash。
   * 设备满 8 台抛 RemoteError(4029)。
   */
  issueDeviceToken(deviceName: string): { device: PairedDevicePublic; token: string } {
    const cur = this.pruneExpired(this.raw());
    if (cur.devices.length >= MAX_DEVICES) {
      throw new RemoteError(4029, 'too_many_devices');
    }
    const name = (deviceName || 'device').slice(0, DEVICE_NAME_MAX);
    const token = randomBytes(32).toString('hex');
    const record: RemoteDeviceRecord = {
      deviceId: randomUUID(),
      deviceName: name,
      tokenHash: sha256hex(token),
      pairedAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    this.write({ ...cur, devices: [...cur.devices, record] });
    log.info(SCOPE, 'device paired', { deviceId: record.deviceId, total: cur.devices.length + 1, tokenFp: tokenFingerprint(token) });
    return {
      device: { deviceId: record.deviceId, deviceName: record.deviceName, pairedAt: record.pairedAt, lastSeenAt: record.lastSeenAt },
      token,
    };
  }

  /** 校验明文 token → 命中的设备（未命中 undefined）。 */
  authenticate(token: string): PairedDevicePublic | undefined {
    if (!token || typeof token !== 'string') return undefined;
    const tokenHash = sha256hex(token);
    const cur = this.pruneExpired(this.raw());
    const hit = cur.devices.find((d) => typeof d.tokenHash === 'string' && safeEqual(tokenHash, d.tokenHash));
    return hit
      ? { deviceId: hit.deviceId, deviceName: hit.deviceName, pairedAt: hit.pairedAt, lastSeenAt: hit.lastSeenAt }
      : undefined;
  }

  revoke(deviceId: string): void {
    const cur = this.raw();
    if (!cur.devices.some((d) => d.deviceId === deviceId)) return;
    this.write({ ...cur, devices: cur.devices.filter((d) => d.deviceId !== deviceId) });
    log.info(SCOPE, 'device revoked', { deviceId });
  }

  /** 完整 remote 设置组（含 tokenHash；仅持久化路径使用）。 */
  private raw(): RemoteSettings {
    const r = this.settings.get().remote;
    const providers = r?.providers
      ? Object.fromEntries(
          Object.entries(r.providers).map(([id, cfg]) => [
            id,
            {
              ...cfg,
              ...(cfg.options ? { options: { ...cfg.options } } : {}),
            },
          ]),
        )
      : undefined;
    return {
      // 契约 34：全量透传非受管扩展字段（providers / relayExtraUrls / mobileTheme 等），
      // 防止未来新增通道配置在 touchLastSeen 等回写路径被白名单静默抹掉。
      ...(r ?? {}),
      enabled: r?.enabled ?? false,
      relayUrl: r?.relayUrl ?? '',
      hostId: r?.hostId ?? '',
      hostSecretEncrypted: r?.hostSecretEncrypted ?? '',
      devices: Array.isArray(r?.devices) ? [...r.devices] : [],
      deviceTrustHours: sanitizeDeviceTrustHours(r?.deviceTrustHours),
      ...(providers ? { providers } : {}),
    };
  }


  /** 移除超过信任窗口未活跃的设备，腾出 8 台名额并避免过期 token 长期占用。 */
  private pruneExpired(cur: RemoteSettings): RemoteSettings {
    const trustMs = sanitizeDeviceTrustHours(cur.deviceTrustHours) * 3_600_000;
    const now = Date.now();
    const devices = cur.devices.filter((d) => {
      const seen = typeof d.lastSeenAt === 'number' && Number.isFinite(d.lastSeenAt) ? d.lastSeenAt : d.pairedAt;
      return now - seen <= trustMs;
    });
    if (devices.length === cur.devices.length) return cur;
    log.info(SCOPE, 'expired devices pruned', { removed: cur.devices.length - devices.length, trustHours: sanitizeDeviceTrustHours(cur.deviceTrustHours) });
    const next = { ...cur, devices };
    this.write(next);
    return next;
  }

  private write(next: RemoteSettings): void {
    this.settings.set({ remote: next });
  }

  private lastSeenFlush = new Map<string, number>();

  /** lastSeenAt 刷新：1h 节流写盘（默认信任窗口 168h，小时级粒度足够；
   *  2026-09-15 事故教训——60s 一次的全量设置重写放大了半截写失败的事故窗口）。 */
  touchLastSeen(deviceId: string): void {
    const now = Date.now();
    const last = this.lastSeenFlush.get(deviceId) ?? 0;
    if (now - last < 3_600_000) return;
    this.lastSeenFlush.set(deviceId, now);
    const cur = this.raw();
    const idx = cur.devices.findIndex((d) => d.deviceId === deviceId);
    if (idx < 0) return;
    const prev = cur.devices[idx]!;
    cur.devices[idx] = { ...prev, lastSeenAt: now };
    this.settings.set({ remote: cur });
  }
}
