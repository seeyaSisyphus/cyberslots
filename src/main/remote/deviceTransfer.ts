/**
 * deviceTransfer  已配对设备到另一个浏览器上下文的迁移票。
 *
 * 场景：用户先在 Safari/Chrome 页签配对，之后「添加到主屏幕」。部分移动
 * 平台（尤其 iOS 独立 PWA）会给主屏应用一套隔离的 localStorage，导致新
 * 上下文没有任何 device token。已配对上下文可申请一张 10 分钟一次性迁移票，
 * 新上下文用 `auth { type:'transfer', token:<ticket> }` 兑换成新的 device token。
 * 旧上下文完全不受影响；迁移票不暴露长期 device token。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import type { DeviceRegistry } from './deviceRegistry';
import { log } from '../log/logger';

const SCOPE = 'remote.transfer';
const TICKET_TTL_MS = 10 * 60 * 1000;

interface TransferRecord {
  deviceId: string;
  deviceName: string;
  expiresAt: number;
}

const sha256hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const safeEqual = (a: string, b: string): boolean => {
  const ha = Buffer.from(a, 'hex');
  const hb = Buffer.from(b, 'hex');
  return ha.length === hb.length && timingSafeEqual(ha, hb);
};

export class DeviceTransferManager {
  private readonly tickets = new Map<string, TransferRecord>();

  constructor(private readonly registry: DeviceRegistry) {}

  /** 为一个已认证设备签发一次性迁移票（同设备重复申请会作废旧票）。 */
  issue(deviceId: string, deviceName?: string): { ticket: string; expiresAt: number } {
    const now = Date.now();
    this.prune(now);
    for (const [hash, rec] of this.tickets) {
      if (rec.deviceId === deviceId) this.tickets.delete(hash);
    }
    const ticket = randomBytes(32).toString('hex');
    const expiresAt = now + TICKET_TTL_MS;
    this.tickets.set(sha256hex(ticket), {
      deviceId,
      deviceName: (deviceName || 'Phone').slice(0, 64),
      expiresAt,
    });
    log.info(SCOPE, 'device transfer ticket generated', { deviceId, expiresAt });
    return { ticket, expiresAt };
  }

  /** 兑换迁移票  签发新 device token（票一次性，过期/伪造统一 invalid_transfer）。
   *  新上下文名优先用发起兑换时填写的 deviceName（例如用户给桌面 PWA 起的名字），
   *  未填写时才沿用原设备名。 */
  consume(ticket: string, fallbackName: string): { deviceId: string; deviceName: string; token: string } {
    if (!ticket || typeof ticket !== 'string') throw new Error('invalid_transfer');
    const hash = sha256hex(ticket);
    const rec = this.tickets.get(hash);
    if (!rec || rec.expiresAt <= Date.now()) {
      this.tickets.delete(hash);
      throw new Error('invalid_transfer');
    }
    this.tickets.delete(hash);
    const issued = this.registry.issueDeviceToken((fallbackName || rec.deviceName || 'Phone').slice(0, 64));
    log.info(SCOPE, 'device transfer ticket consumed', { fromDeviceId: rec.deviceId, newDeviceId: issued.device.deviceId });
    return { deviceId: issued.device.deviceId, deviceName: issued.device.deviceName, token: issued.token };
  }

  private prune(now: number): void {
    for (const [hash, rec] of this.tickets) {
      if (rec.expiresAt <= now) this.tickets.delete(hash);
    }
  }
}
