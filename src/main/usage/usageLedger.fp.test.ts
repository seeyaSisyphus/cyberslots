/**
 * usageRowFpVariants 单测 —— 副本对账指纹的**表示无关性**。
 *
 * 为什么这条必须钉住：`input` 在历史上有两种表示（不含缓存 / 含缓存，相差恰好
 * `cached`）。`usageInputNormalization` 会把活行从前者改写成后者；若指纹只看
 * 单一表示，被修复的活行就认不出未修复表示的历史副本 → 同一批 API 调用被计两次
 * （实测 6 行 / 50 万 token）。这里钉住「两种表示互相命中」，同时钉住
 * 「不因放宽而误并不同行」。
 */
import { describe, expect, it } from 'vitest';

import { usageRowFpVariants } from './usageLedger';

const row = (o: Partial<{ ts: number; turnId: number; input: number; output: number; cached: number }> = {}) => ({
  ts: 1788258167128,
  turnId: 32,
  input: 73562,
  output: 608,
  cached: 18352,
  ...o,
});

describe('usageRowFpVariants', () => {
  it('cached === 0 → 单键（历史行为零变化）', () => {
    const v = usageRowFpVariants(row({ cached: 0, input: 100, output: 5 }));
    expect(v).toHaveLength(1);
    expect(v[0]).toBe('1788258167128|32|100|5|0');
  });

  it('cached > 0 → 双键：原值与「原值 + cached」都登记', () => {
    const v = usageRowFpVariants(row());
    expect(v).toHaveLength(2);
    expect(v).toContain('1788258167128|32|73562|608|18352');
    expect(v).toContain('1788258167128|32|91914|608|18352'); // 73562 + 18352
  });

  it('★ 表示无关：旧表示（不含缓存）与修复后表示（含缓存）互相命中', () => {
    // 台账副本记的是旧表示
    const legacy = usageRowFpVariants(row({ input: 73562 }));
    // 修复后的活行是含缓存表示
    const repaired = usageRowFpVariants(row({ input: 73562 + 18352 }));
    const overlap = legacy.filter((k) => repaired.includes(k));
    expect(overlap.length).toBeGreaterThan(0);
  });

  it('turnId 参与身份：同 ts 同值但不同回合不互相命中', () => {
    const a = usageRowFpVariants(row({ turnId: 1 }));
    const b = usageRowFpVariants(row({ turnId: 2 }));
    expect(a.some((k) => b.includes(k))).toBe(false);
  });

  it('ts 参与身份：同回合同值但不同落盘时刻不互相命中', () => {
    const a = usageRowFpVariants(row({ ts: 1000 }));
    const b = usageRowFpVariants(row({ ts: 2000 }));
    expect(a.some((k) => b.includes(k))).toBe(false);
  });

  it('output / cached 参与身份：任一不同即不命中', () => {
    const base = usageRowFpVariants(row());
    expect(base.some((k) => usageRowFpVariants(row({ output: 999 })).includes(k))).toBe(false);
    expect(base.some((k) => usageRowFpVariants(row({ cached: 4242 })).includes(k))).toBe(false);
  });
});