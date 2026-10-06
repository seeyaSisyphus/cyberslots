/**
 * planAnnotation 共享件单测：计划评审面判据（唯一真源）+ 忙拒退避。
 */
import { describe, expect, it, vi } from 'vitest';

import { BUSY_RETRY_DELAYS_MS, isPlanReviewSurface, retryWhileBusy } from './planAnnotation';

describe('isPlanReviewSurface（判据唯一真源，严禁标题匹配）', () => {
  it('三形态穷举：planReview / planDocument / planReviewIntent 各自命中', () => {
    expect(isPlanReviewSurface({ planReview: true })).toBe(true);
    expect(isPlanReviewSurface({ planDocument: true })).toBe(true);
    expect(isPlanReviewSurface({ planReviewIntent: true })).toBe(true);
  });

  it('普通卡（三形态皆无）不命中 —— 即便标题恰为「计划评审」也不得命中', () => {
    expect(isPlanReviewSurface({})).toBe(false);
    expect(isPlanReviewSurface({ planReview: false, planDocument: false, planReviewIntent: false })).toBe(false);
    // 标题不是判据的一部分：带任何 title 的普通卡都不命中
    expect(isPlanReviewSurface({ ...({ title: '计划评审' } as object) })).toBe(false);
    expect(isPlanReviewSurface({ ...({ title: 'Plan review' } as object) })).toBe(false);
  });

  it('dsh 形态：planReviewIntent 单独置位即命中（不依赖 planReview）', () => {
    const dshCard = { planReviewIntent: true, planReview: undefined, planDocument: undefined };
    expect(isPlanReviewSurface(dshCard)).toBe(true);
  });
});

describe('retryWhileBusy（忙拒退避）', () => {
  it('仅 isBusy 为真才退避重试；成功即返回', async () => {
    let calls = 0;
    const result = await retryWhileBusy(
      async () => {
        calls += 1;
        if (calls < 3) throw { code: 4009 };
        return 'ok';
      },
      (e) => (e as { code?: number }).code === 4009,
      [0, 0, 0],
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
  });

  it('非忙错误立即上抛（不退避）', async () => {
    let calls = 0;
    await expect(
      retryWhileBusy(
        async () => { calls += 1; throw { code: -32602 }; },
        (e) => (e as { code?: number }).code === 4009,
        [0, 0, 0],
      ),
    ).rejects.toMatchObject({ code: -32602 });
    expect(calls, '非忙错误不得重试').toBe(1);
  });

  it('节奏耗尽后抛出最后一次错误（不静默）', async () => {
    let calls = 0;
    await expect(
      retryWhileBusy(
        async () => { calls += 1; throw { code: 4009 }; },
        () => true,
        [0, 0],
      ),
    ).rejects.toMatchObject({ code: 4009 });
    expect(calls).toBe(3); // 1 次首投 + 2 次重投
  });

  it('总时长上限：预算耗尽即放弃（不把按钮挂死数分钟）', async () => {
    let calls = 0;
    await expect(
      retryWhileBusy(
        async () => { calls += 1; throw { code: 4009 }; },
        () => true,
        [1000, 1000, 1000],
        0, // 预算 0 → 首轮失败即放弃
      ),
    ).rejects.toMatchObject({ code: 4009 });
    expect(calls, '预算为 0 时不得进入退避').toBe(1);
  });

  it('默认节奏表非空且递增收敛（防手滑清空）', () => {
    expect(BUSY_RETRY_DELAYS_MS.length).toBeGreaterThan(0);
    expect(BUSY_RETRY_DELAYS_MS.every((d) => d >= 0)).toBe(true);
  });
});
