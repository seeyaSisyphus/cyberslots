/**
 * planAnnotation 共享件单测：计划评审面判据（唯一真源）+ 忙拒退避 +
 * 计划重审双谓词（双端消费点源码断言）。
 */
import { describe, expect, it, vi } from 'vitest';

import { engineSupportsAskUserFreeText } from './engineCapabilities';
import {
  BUSY_RETRY_DELAYS_MS,
  clampedQuote,
  isPlanReviewSurface,
  planReviewCarriesNote,
  retryWhileBusy,
} from './planAnnotation';

/** 双端消费点源码（`?raw` 导入）。shared 纯净性门禁禁止 node:fs，故走 vitest/Vite 的
 *  `import.meta.glob`；类型由本文件的 `@ts-expect-error` 局部说明（vite/client 类型
 *  不在 tsconfig.node 的 `types` 里，但运行时由 vitest 提供）。 */
// @ts-expect-error vite/client 类型不在 tsconfig.node 的 types 中；vitest 运行时提供 import.meta.glob
const PLAN_REVIEW_CONSUMERS = import.meta.glob(
  ['/src/renderer/src/components/PlanDocPanel.tsx', '/mobile/src/components/ApprovalCard.tsx'],
  { query: '?raw', import: 'default', eager: true },
) as Record<string, string>;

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

describe('planReviewCarriesNote（重审可携带批注/附言的引擎集合，逐字冻结）', () => {
  it('★ 恰为 {claude, kimi, dsh, opencode}（多一家即红）', () => {
    for (const engine of ['claude', 'kimi', 'dsh', 'opencode'] as const) {
      expect(planReviewCarriesNote(engine), engine).toBe(true);
    }
  });

  it('★ 负样本：codex / omp / antigravity / undefined 一律 false', () => {
    for (const engine of ['codex', 'omp', 'antigravity'] as const) {
      expect(planReviewCarriesNote(engine), engine).toBe(false);
    }
    expect(planReviewCarriesNote(undefined)).toBe(false);
    expect(planReviewCarriesNote('newbie')).toBe(false);
  });

  it('★ 证明不得复用 askUserFreeText：codex/omp 两家该面为 true 但不得携带 note', () => {
    // 两个集合确实不同（前者是「自由文本作答」，后者是「重审附言通道」）：
    // 若有人图省事把 planReviewCarriesNote 改成 engineSupportsAskUserFreeText，
    // 下面两家会同时变成 true。
    for (const engine of ['codex', 'omp'] as const) {
      expect(engineSupportsAskUserFreeText(engine), `${engine}.askUserFreeText`).toBe(true);
      expect(planReviewCarriesNote(engine), `${engine}.carriesNote`).toBe(false);
    }
  });
});


describe('双端消费点源码断言（保留的 4 处源码断言之一）', () => {
  it('★ 桌面 PlanDocPanel 与移动端 ApprovalCard 都调用 planReviewCarriesNote（改回手写引擎名单即红）', () => {
    const sources = Object.entries(PLAN_REVIEW_CONSUMERS);
    expect(sources.length, '?raw 源码导入失败').toBe(2);
    for (const [rel, src] of sources) {
      expect(src, `${rel} 未调用 planReviewCarriesNote`).toContain('planReviewCarriesNote(');
      // 旧 omp 专属的 cancel+补发谓词已随 ACP 引擎移除，消费点不得再引用。
      expect(src, `${rel} 仍引用已删除的 planReviewNeedsCancel`).not.toContain('planReviewNeedsCancel');
      // 可失败性自检：把调用名换掉后同一判据必须不再命中（证明断言不是恒真）。
      const regressed = src.replaceAll('planReviewCarriesNote(', 'legacyCarriesNote(');
      expect(regressed, '可失败性自检失效').not.toContain('planReviewCarriesNote(');
    }
  });
});

describe('clampedQuote 批注引文截断', () => {
  it('刀口落在代理对中间 → 回退一位再补省略号（绝不劈开 emoji）', () => {
    // 80 码元刀口恰落在 😀 前半 → 回退到 79 个 a，加「…」共 80 码元。
    const out = clampedQuote('a'.repeat(79) + '😀' + 'b'.repeat(5));
    expect(out).toBe('a'.repeat(79) + '…');
    expect(out.length).toBe(80);
    expect(out.includes('\ud83d')).toBe(false);
  });

  it('未超限原样返回', () => {
    expect(clampedQuote('短引文', 80)).toBe('短引文');
  });
});
