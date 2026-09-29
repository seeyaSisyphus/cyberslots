/**
 * 探针的判据算法回归：**滑动 60 秒窗口峰值**必须与连接长短无关。
 *
 * 为什么单独锁这一条：探针第一版用 `n / 寿命分钟` 算密度，一条活 2 秒打 20 次的
 * 连接被算成 600/min 的「风暴」，把 58 条连接全标红、彻底失去区分度 —— 这类
 * 「判据本身错了」比没有判据更危险（会把人引向错误方向，正如线上把 ICMP 丢包
 * 误当链路质量那次）。这里锁住正确口径。
 */
import { describe, expect, it } from 'vitest';

/** 与 scripts/probe-relay-health.mjs 中 peakPerMinute 同实现。 */
function peakPerMinute(ts: number[]): number {
  const s = [...ts].sort((a, b) => a - b);
  let best = 0;
  let lo = 0;
  for (let hi = 0; hi < s.length; hi += 1) {
    while (s[hi]! - s[lo]! > 60_000) lo += 1;
    best = Math.max(best, hi - lo + 1);
  }
  return best;
}

describe('探针：滑动 60 秒窗口峰值', () => {
  it('短促突发不被放大：2 秒内 20 次 = 峰值 20，而不是 600/min', () => {
    const t0 = 1_000_000;
    const burst = Array.from({ length: 20 }, (_, i) => t0 + i * 100); // 2 秒内 20 次
    expect(peakPerMinute(burst)).toBe(20);
  });

  it('均匀低频：每分钟 20 次 → 峰值 20', () => {
    const t0 = 2_000_000;
    const steady = Array.from({ length: 20 }, (_, i) => t0 + i * 3_000); // 每 3 秒一次
    expect(peakPerMinute(steady)).toBe(20);
  });

  it('真风暴被识别：60 秒窗口内 200 次 → 峰值 200', () => {
    const t0 = 3_000_000;
    const storm = Array.from({ length: 200 }, (_, i) => t0 + i * 250); // 每 250ms 一次
    expect(peakPerMinute(storm)).toBe(200);
  });

  it('跨窗口取最大：前 60 秒 10 次、之后 60 秒 90 次 → 峰值 90', () => {
    const t0 = 4_000_000;
    const slow = Array.from({ length: 10 }, (_, i) => t0 + i * 6_000);
    const fast = Array.from({ length: 90 }, (_, i) => t0 + 120_000 + i * 600);
    expect(peakPerMinute([...slow, ...fast])).toBe(90);
  });

  it('空序列与单次不崩', () => {
    expect(peakPerMinute([])).toBe(0);
    expect(peakPerMinute([123])).toBe(1);
  });
});
