/**
 * InputUnlockManager — 手机触控接管的口令放行管理（远程画面观测安全闸口）。
 *
 * 冻结语义（用户拍板）：
 *  - 全部源的接管一律要求口令（无 always 档）；放行粒度 = 设备级
 *    （Map<deviceId, expiresAt>），一次解锁有效期内对该设备所有源放行。
 *  - 固定有效期窗口（不滑动续期）：expiresAt = 解锁时刻 + ttlMin；到期自然失效。
 *  - ttlMin 自定义档位 5–480 分钟（8 小时封顶），默认 30；改口令/改有效期/吊销
 *    立即清空全部放行（紧急止血语义）。
 *  - 防爆破主进程强制（不信客户端计数）：同一设备最小尝试间隔 1s；连续失败 5 次
 *    锁 5 分钟；锁定窗口内的尝试直接拒绝且不计数（防「持续触发锁定」DoS 合法
 *    用户）；hash 比较用 timingSafeEqual 恒定时间。
 *  - 口令本体只经 RPC 入参短暂存在于内存：不落盘（settings 只存 salt+hash）、
 *    不进日志、不进 compat-audit（rpc 层参数脱敏名单含 pin）。
 *
 * 威胁模型诚实声明：防「手机被他人临时拿起」的越权注入；不防已持有整台电脑
 * 文件的攻击者（那时他不需要注入）。PIN 熵低的真正防线是 5 次锁定，不是 hash。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { sanitizeScreencastPinTtlMin, type RemoteScreencastInputView } from '@shared/remote';
import type { RemoteScreencastInputSettings } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { log } from '../log/logger';
import { RemoteError } from './deviceRegistry';

const SCOPE = 'remote.unlock';

/** RPC 错误码（与 mobile protocol.SCREENCAST_ERR 对齐）。 */
export const SCREENCAST_ERR = {
  unavailable: 4020,
  inputLocked: 4021,
  pinFailed: 4022,
  pinLockedOut: 4023,
  pinNotSet: 4024,
  inputDisabled: 4025,
} as const;

const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 5 * 60_000;
const MIN_ATTEMPT_INTERVAL_MS = 1000;

interface FailState {
  count: number;
  lockedUntil: number;
  lastAt: number;
}

function hashPin(salt: string, pin: string): Buffer {
  return createHash('sha256').update(`${salt}:${pin}`, 'utf8').digest();
}

export function generatePinSalt(): string {
  return randomBytes(16).toString('hex');
}

export class InputUnlockManager {
  /** 设备级放行表：固定窗口（不滑动），主进程重启全部作废。 */
  private readonly grants = new Map<string, number>();
  private readonly fails = new Map<string, FailState>();

  constructor(private readonly settings: SettingsStore) {}

  private cfg(): RemoteScreencastInputSettings {
    return this.settings.get().remote?.screencastInput ?? {};
  }

  get pinSet(): boolean {
    const c = this.cfg();
    return typeof c.pinSalt === 'string' && typeof c.pinHash === 'string';
  }

  get ttlMin(): number {
    return sanitizeScreencastPinTtlMin(this.cfg().ttlMin);
  }

  /** 该设备当前是否持有有效放行（惰性过期清理）。 */
  isUnlocked(deviceId: string): boolean {
    const exp = this.grants.get(deviceId);
    if (exp === undefined) return false;
    if (Date.now() >= exp) {
      this.grants.delete(deviceId);
      return false;
    }
    return true;
  }

  /** 当前有效放行数（设置页「吊销全部放行」旁展示）。 */
  unlockedCount(): number {
    const now = Date.now();
    let n = 0;
    for (const [id, exp] of this.grants) {
      if (now < exp) n++;
      else this.grants.delete(id);
    }
    return n;
  }

  /**
   * 口令验证放行。失败/锁定/未设置一律抛 RemoteError（码见 SCREENCAST_ERR）；
   * pin 参数永不进日志（只记成败摘要与剩余次数）。
   */
  unlock(deviceId: string, pin: unknown): { expiresAt: number } {
    if (!this.pinSet) throw new RemoteError(SCREENCAST_ERR.pinNotSet, 'pin_not_set');
    if (typeof pin !== 'string' || !/^\d{6}$/.test(pin)) {
      throw new RemoteError(-32602, 'invalid_params: pin');
    }
    const now = Date.now();
    const f = this.fails.get(deviceId);
    if (f && now < f.lockedUntil) {
      // 锁定窗口内的尝试不计数（防持续触发锁定造成永久 DoS）。
      throw new RemoteError(SCREENCAST_ERR.pinLockedOut, 'pin_locked', { lockedUntilMs: f.lockedUntil });
    }
    if (f && now - f.lastAt < MIN_ATTEMPT_INTERVAL_MS) {
      throw new RemoteError(SCREENCAST_ERR.pinLockedOut, 'pin_throttled', { lockedUntilMs: f.lastAt + MIN_ATTEMPT_INTERVAL_MS });
    }
    const c = this.cfg();
    const expect = Buffer.from(c.pinHash!, 'hex');
    const actual = hashPin(c.pinSalt!, pin);
    const ok = expect.length === actual.length && timingSafeEqual(expect, actual);
    if (!ok) {
      const count = (f?.count ?? 0) + 1;
      const lockedUntil = count >= MAX_ATTEMPTS ? now + LOCKOUT_MS : 0;
      this.fails.set(deviceId, { count: lockedUntil ? 0 : count, lockedUntil, lastAt: now });
      log.warn(SCOPE, 'pin verify failed', { deviceId, remaining: lockedUntil ? 0 : MAX_ATTEMPTS - count });
      if (lockedUntil) {
        throw new RemoteError(SCREENCAST_ERR.pinLockedOut, 'pin_locked', { lockedUntilMs: lockedUntil });
      }
      throw new RemoteError(SCREENCAST_ERR.pinFailed, 'pin_failed', { remainingAttempts: MAX_ATTEMPTS - count });
    }
    this.fails.delete(deviceId);
    const expiresAt = now + this.ttlMin * 60_000;
    this.grants.set(deviceId, expiresAt);
    log.info(SCOPE, 'input unlocked', { deviceId, ttlMin: this.ttlMin });
    return { expiresAt };
  }

  /** 清空全部放行（口令/有效期变更、设置页吊销按钮、远程停用时调用）。 */
  clearAll(reason: string): void {
    if (this.grants.size === 0) return;
    log.info(SCOPE, 'all grants revoked', { count: this.grants.size, reason });
    this.grants.clear();
  }

  /** 配置视图（remoteIpc / statusView 用；口令与 hash 永不外发）。 */
  view(): RemoteScreencastInputView {
    const c = this.cfg();
    return {
      enabled: c.enabled !== false,
      pinSet: this.pinSet,
      ttlMin: this.ttlMin,
      everyday: c.everyday === 'off' ? 'off' : 'pin',
      computer: c.computer === 'off' ? 'off' : 'pin',
      unlockedCount: this.unlockedCount(),
    };
  }
}
