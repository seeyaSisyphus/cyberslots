import { describe, expect, it } from 'vitest';

import { readMonotonicClock, stepMonotonicClock } from './monotonicClock';

describe('monotonicClock', () => {
  it('同 clockId 按锚点平滑外推，样本值相等重渲染不重置走针起点', () => {
    let state = stepMonotonicClock(null, {
      clockId: 'c1',
      elapsedMs: 10_000,
      ticking: true,
      now: 1_000,
    });
    expect(readMonotonicClock(state, 1_000)).toBe(10_000);
    expect(readMonotonicClock(state, 4_000)).toBe(13_000);

    // 4s 时因父组件其它字段刷新导致同一样本重传 → anchoredAt 必须保持 1_000。
    const unchanged = stepMonotonicClock(state, {
      clockId: 'c1',
      elapsedMs: 10_000,
      ticking: true,
      now: 4_000,
    });
    expect(unchanged).toBe(state);
    expect(readMonotonicClock(unchanged, 5_000)).toBe(14_000);
  });

  it('乱序更小的权威样本被整帧忽略，不会倒退；更大样本正常向前重锚', () => {
    let state = stepMonotonicClock(null, {
      clockId: 'turn-A',
      elapsedMs: 300_000,
      ticking: true,
      now: 10_000,
    });
    state = stepMonotonicClock(state, {
      clockId: 'turn-A',
      elapsedMs: 12_000,
      ticking: true,
      now: 11_000,
    });
    expect(readMonotonicClock(state, 11_000)).toBe(301_000);

    state = stepMonotonicClock(state, {
      clockId: 'turn-A',
      elapsedMs: 305_000,
      ticking: true,
      now: 12_000,
    });
    expect(readMonotonicClock(state, 12_000)).toBe(305_000);
  });

  it('切换 clockId 允许回表重启；暂停状态不追加本地增量且不向后跳变', () => {
    let state = stepMonotonicClock(null, {
      clockId: 'turn-A',
      elapsedMs: 300_000,
      ticking: true,
      now: 10_000,
    });
    // 本地已走到 305_000ms，此时远端降落稍早的停表值 304_200ms → 冻结在 305_000。
    state = stepMonotonicClock(state, {
      clockId: 'turn-A',
      elapsedMs: 304_200,
      ticking: false,
      now: 15_000,
    });
    expect(readMonotonicClock(state, 15_000)).toBe(305_000);
    expect(readMonotonicClock(state, 25_000)).toBe(305_000);

    // 换新身份：立刻按新起表。
    state = stepMonotonicClock(state, {
      clockId: 'turn-B',
      elapsedMs: 2_000,
      ticking: true,
      now: 26_000,
    });
    expect(readMonotonicClock(state, 26_000)).toBe(2_000);
    expect(readMonotonicClock(state, 28_000)).toBe(4_000);
  });

  it('elapsedMs 缺省或非有限数字返回 null', () => {
    expect(
      stepMonotonicClock(null, { clockId: 'c1', elapsedMs: undefined, ticking: false, now: 100 }),
    ).toBeNull();
    expect(
      stepMonotonicClock(null, { clockId: 'c1', elapsedMs: Number.NaN, ticking: false, now: 100 }),
    ).toBeNull();
  });
});
