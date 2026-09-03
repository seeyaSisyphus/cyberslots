/**
 * pairingManager — 一次性配对邀请（docs/远程控制实施规格.md §4.7）。
 *
 * invite = 256bit hex、10 分钟过期、一次性、新码作废旧码；磁盘只存
 * sha256(invite)。防「手机已收到签发但响应丢失」：首次消费后把明文
 * deviceToken 在内存保留 30s，同 invite + 同 deviceName 重试返回同一 token；
 * 其余一律 invalid_invite（不区分过期/已用/伪造，避免探测）。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import type { PairingOffer } from '@shared/remote';
import { REMOTE_PROTOCOL_VERSION } from '@shared/remote';
import { app } from 'electron';
import type { DeviceRegistry } from './deviceRegistry';
import { log } from '../log/logger';

const SCOPE = 'remote.pairing';
const INVITE_TTL_MS = 10 * 60 * 1000;
const REISSUE_GRACE_MS = 30_000;

interface InviteState {
  hash: Buffer;
  expiresAt: number;
  /** 首次消费时刻 + 宽限记录：30s 内同 invite 同 deviceName 重试返回同一 token。 */
  consumedAt?: number;
  consumed?: { deviceName: string; deviceId: string; token: string };
}

const sha256buf = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();

function safeEqualBuf(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export class PairingManager {
  private invite: InviteState | undefined;

  constructor(
    private readonly registry: DeviceRegistry,
    private readonly getConfig: () => { relayUrl: string; hostId: string; relays: string[] },
  ) {}

  /** 生成新配对码：作废旧码。返回可直接编码成 QR 的 PairingOffer。 */
  generateInvite(): { offer: PairingOffer; pairingCode: string; expiresAt: number } {
    const invite = randomBytes(32).toString('hex');
    const expiresAt = Date.now() + INVITE_TTL_MS;
    this.invite = { hash: sha256buf(invite), expiresAt };
    const cfg = this.getConfig();
    const offer: PairingOffer = {
      v: 1,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      relay: cfg.relayUrl,
      // 多归候选列表（含主地址）：手机端据此保存全部可切换地址；单地址时不带该字段。
      ...(cfg.relays.length > 0 ? { relays: cfg.relays } : {}),
      hostId: cfg.hostId,
      invite,
      expiresAt,
      hostName: app.getName(),
    };
    // pairingCode = cyberslots-pair:v1:<base64url(UTF-8(JSON))> —— 与渲染层 QR 编码一致，
    // 粘贴通道直接消费同一字符串（主进程生成免去两端 base64 实现漂移）。
    const json = JSON.stringify(offer);
    const b64url = Buffer.from(json, 'utf8').toString('base64url');
    log.info(SCOPE, 'pairing invite generated', { expiresAt });
    return { offer, pairingCode: `cyberslots-pair:v1:${b64url}`, expiresAt };
  }

  /**
   * 消费邀请：校验 + 签发设备令牌；失败统一抛 Error('invalid_invite')。
   * 首次消费后 30s 内同 invite 同 deviceName 重试返回同一 deviceToken（防响应丢失），
   * 30s 后必须重新扫码。设备满 8 台向上抛 RemoteError(4029)。
   */
  consumeInvite(token: string, deviceName: string): { deviceId: string; deviceName: string; token: string } {
    const cur = this.invite;
    if (!cur || !token || typeof token !== 'string') throw new Error('invalid_invite');
    if (Date.now() > cur.expiresAt) {
      this.invite = undefined;
      log.info(SCOPE, 'invite rejected: expired');
      throw new Error('invalid_invite');
    }
    if (!safeEqualBuf(sha256buf(token), cur.hash)) {
      log.info(SCOPE, 'invite rejected: mismatch');
      throw new Error('invalid_invite');
    }
    const name = String(deviceName ?? '').slice(0, 64);
    // 已消费过：只允许宽限期内的同设备重试（响应丢失兜底）。
    if (cur.consumed) {
      const rec = cur.consumed;
      if (
        cur.consumedAt !== undefined &&
        Date.now() - cur.consumedAt <= REISSUE_GRACE_MS &&
        rec.deviceName === name &&
        this.registry.has(rec.deviceId)
      ) {
        log.info(SCOPE, 'invite re-issue within grace window', { deviceId: rec.deviceId });
        return { deviceId: rec.deviceId, deviceName: rec.deviceName, token: rec.token };
      }
      log.info(SCOPE, 'invite rejected: already used');
      throw new Error('invalid_invite');
    }
    const issued = this.registry.issueDeviceToken(name);
    cur.consumedAt = Date.now();
    cur.consumed = { deviceName: issued.device.deviceName, deviceId: issued.device.deviceId, token: issued.token };
    log.info(SCOPE, 'invite consumed', { deviceId: issued.device.deviceId });
    return { deviceId: issued.device.deviceId, deviceName: issued.device.deviceName, token: issued.token };
  }

  /** 用户主动作废当前邀请（生成新码前旧码即失效）。 */
  invalidate(): void {
    this.invite = undefined;
  }
}
