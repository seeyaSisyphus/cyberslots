/**
 * InputUnlockManager 单测：口令放行的安全闸口语义 —
 * 6 位口令验证 / 设备级固定窗口（不滑动）/ 5 次失败锁 5 分钟（锁定期尝试不计数）
 * / 最小尝试间隔 / pin 与 ttl 变更全量作废 / timingSafeEqual 比较路径。
 */
import { describe, expect, it, vi, afterEach } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { createHash } from 'node:crypto';
import type { RemoteSettings } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { InputUnlockManager, generatePinSalt } from './inputUnlock';

function fakeStore(input: RemoteSettings['screencastInput']): SettingsStore {
  let cur: { remote: RemoteSettings } = {
    remote: {
      enabled: true,
      relayUrl: 'wss://example.com/ws',
      hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
      hostSecretEncrypted: '',
      devices: [],
      deviceTrustHours: 168,
      screencastInput: input,
    },
  };
  return {
    get: () => cur,
    set: (patch: Partial<{ remote: RemoteSettings }>) => {
      cur = { ...cur, ...patch };
      return cur;
    },
  } as unknown as SettingsStore;
}

function storeWithPin(pin: string, ttlMin = 30): SettingsStore {
  const salt = generatePinSalt();
  return fakeStore({
    pinSalt: salt,
    pinHash: createHash('sha256').update(`${salt}:${pin}`, 'utf8').digest('hex'),
    ttlMin,
  });
}

describe('InputUnlockManager', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('正确口令放行并返回到期时刻；固定窗口不滑动', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const m = new InputUnlockManager(storeWithPin('246810', 30));
    const r = m.unlock('dev1', '246810');
    expect(r.expiresAt).toBe(1_000_000 + 30 * 60_000);
    expect(m.isUnlocked('dev1')).toBe(true);
    // 窗口内再次成功解锁会重置窗口（显式重新输入口令 = 新窗口），但单纯
    // isUnlocked 查询/other 行为绝不续期（固定窗口语义）。
    vi.setSystemTime(1_000_000 + 10 * 60_000);
    expect(m.isUnlocked('dev1')).toBe(true);
    vi.setSystemTime(1_000_000 + 31 * 60_000);
    expect(m.isUnlocked('dev1')).toBe(false);
  });

  it('错误口令计数并在第 5 次后锁定 5 分钟；锁定窗内尝试不计数', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const m = new InputUnlockManager(storeWithPin('000000'));
    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(1_000_000 + i * 2000); // 越过 1s 最小尝试间隔
      expect(() => m.unlock('dev1', '111111')).toThrowError(/pin_failed/);
    }
    vi.setSystemTime(1_000_000 + 4 * 2000);
    expect(() => m.unlock('dev1', '111111')).toThrowError(/pin_locked/);
    // 锁定期内：正确口令也被拒，且不把锁定继续往后推（防 DoS 合法用户）。
    vi.setSystemTime(1_000_000 + 4 * 2000 + 60_000);
    expect(() => m.unlock('dev1', '000000')).toThrowError(/pin_locked/);
    // 锁满 5 分钟后恢复。
    vi.setSystemTime(1_000_000 + 4 * 2000 + 5 * 60_000 + 1000);
    expect(m.unlock('dev1', '000000').expiresAt).toBeGreaterThan(Date.now());
  });

  it('最小尝试间隔：同设备 1s 内的重复尝试直接拒绝', () => {
    vi.useFakeTimers({ now: 5_000_000 });
    const m = new InputUnlockManager(storeWithPin('000000'));
    expect(() => m.unlock('dev1', '111111')).toThrowError(/pin_failed/);
    expect(() => m.unlock('dev1', '111111')).toThrowError(/pin_throttled/);
  });

  it('未设置口令一律 pin_not_set；非法 pin 格式走参数校验', () => {
    const m = new InputUnlockManager(fakeStore(undefined));
    expect(m.pinSet).toBe(false);
    expect(() => m.unlock('dev1', '123456')).toThrowError(/pin_not_set/);
    const m2 = new InputUnlockManager(storeWithPin('123456'));
    expect(() => m2.unlock('dev1', 'abc')).toThrowError(/invalid_params/);
  });

  it('放行粒度是设备级：一台解锁不影响另一台；clearAll 全量作废', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const m = new InputUnlockManager(storeWithPin('123456'));
    m.unlock('dev1', '123456');
    expect(m.isUnlocked('dev1')).toBe(true);
    expect(m.isUnlocked('dev2')).toBe(false);
    expect(m.unlockedCount()).toBe(1);
    m.clearAll('test');
    expect(m.isUnlocked('dev1')).toBe(false);
    expect(m.unlockedCount()).toBe(0);
  });

  it('ttlMin 读取经 sanitize 钳位（5–480 分钟）', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const mLow = new InputUnlockManager(storeWithPin('123456', 1));
    expect(mLow.unlock('dev1', '123456').expiresAt).toBe(1_000_000 + 5 * 60_000);
    const mHigh = new InputUnlockManager(storeWithPin('123456', 999999));
    expect(mHigh.unlock('dev1', '123456').expiresAt).toBe(1_000_000 + 480 * 60_000);
  });
});
