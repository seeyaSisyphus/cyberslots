/**
 * 「全零用量帧不计调用」与「缓存命中的真调用仍要计」（见 `piTurnAccounting.ts` 文件头）。
 *
 * 反例自检：把判定从 `breakdown.inputTokens > 0 || outputTokens > 0` 改成只看原始
 * `usage.input > 0` → 「只有缓存命中的调用仍计一次」必红；改成恒 true →
 * 「全零帧（中止/错误）不计调用」必红。
 */
import { describe, expect, it } from 'vitest';

import { piMessageUsage } from './piTurnAccounting';

describe('piMessageUsage · 全零帧不计调用', () => {
  it('★ 三桶全零（中止/错误帧）：不算一次调用，也不产 breakdown', () => {
    const r = piMessageUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(r.countable).toBe(false);
    expect(r.breakdown).toBeUndefined();
    expect(r.totals).toBeUndefined();
  });

  it('usage 整体缺席：不算调用', () => {
    expect(piMessageUsage(undefined).countable).toBe(false);
  });

  it('usage 对象里一个数都没有（只有 cost）：不算调用（没有 token 就没有这次响应）', () => {
    // 只给 cost、一个 token 数都没有：合法形状（PiUsage 全字段可选），不需要任何类型断言。
    expect(piMessageUsage({ cost: { total: 0.5 } }).countable).toBe(false);
  });
});

describe('piMessageUsage · 有真实 token 才算', () => {
  it('普通帧：input/output 计入三桶', () => {
    const r = piMessageUsage({ input: 10, output: 2 });
    expect(r.countable).toBe(true);
    expect(r.breakdown).toMatchObject({ inputTokens: 10, outputTokens: 2 });
    expect(r.totals).toMatchObject({ billedInput: 10, total: 12 });
  });

  it('★ 只有缓存命中（input=0、cacheRead=500）：**仍计一次**，且缓存折进 inputTokens', () => {
    const r = piMessageUsage({ input: 0, cacheRead: 500, output: 5 });
    expect(r.countable, '只看 usage.input 会漏掉缓存命中的调用').toBe(true);
    expect(r.breakdown).toMatchObject({ inputTokens: 500, cachedInputTokens: 500, outputTokens: 5 });
  });

  it('★ 只有 cacheWrite（写缓存也计费）：仍计一次', () => {
    const r = piMessageUsage({ cacheWrite: 300 });
    expect(r.countable).toBe(true);
    expect(r.breakdown).toMatchObject({ inputTokens: 300 });
  });

  it('只有 output（没有输入侧）：仍计一次', () => {
    expect(piMessageUsage({ output: 7 }).countable).toBe(true);
  });

  it('缺失的桶按 0 处理（不把 undefined 当 NaN 传播）', () => {
    const r = piMessageUsage({ input: 3 });
    expect(r.breakdown).toMatchObject({ inputTokens: 3, cachedInputTokens: 0, outputTokens: 0 });
  });
});

describe('piMessageUsage · 费用不编造', () => {
  it('有 cost.total 就带出来', () => {
    expect(piMessageUsage({ input: 1, cost: { total: 0.0042 } }).costUsd).toBeCloseTo(0.0042);
  });

  it('没有 cost 就不带 costUsd 键（不是 0）', () => {
    expect('costUsd' in piMessageUsage({ input: 1 })).toBe(false);
  });

  it('cost.total = 0 也算有值（明确免费 ≠ 未知）', () => {
    expect(piMessageUsage({ input: 1, cost: { total: 0 } }).costUsd).toBe(0);
  });
});
