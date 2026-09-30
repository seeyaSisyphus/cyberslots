// @vitest-environment jsdom
/**
 * UsageView 折线图交互测试：
 * 点击图例可以显示、隐藏对应折线与图例项激活态切换。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, UsageStatsResult } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import UsageView from './UsageView';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

const mockStats: UsageStatsResult = {
  bucketMs: 3600000,
  buckets: [
    { ts: Date.now() - 3600000, inputTokens: 5000, outputTokens: 2000, cachedTokens: 1000, requests: 10, questions: 2, costUsd: 0.05 },
    { ts: Date.now(), inputTokens: 8000, outputTokens: 3000, cachedTokens: 2000, requests: 15, questions: 3, costUsd: 0.1 },
  ],
  totals: { totalTokens: 18000, inputTokens: 13000, outputTokens: 5000, cachedTokens: 3000, questions: 5, requests: 25, costUsd: 0.15, costPartial: false },
  byModel: [],
  byEngine: [],
};

describe('UsageView 折线图图例点击显隐', () => {
  beforeEach(() => {
    global.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;

    // mock window.cyberslots
    window.cyberslots = {
      ...(window.cyberslots || {}),
      usageStats: vi.fn().mockResolvedValue(mockStats),
      providerQuota: vi.fn().mockResolvedValue([]),
      ompQuota: vi.fn().mockResolvedValue({ ok: true, accounts: [] }),
    } as unknown as typeof window.cyberslots;

    useChatStore.setState({
      usageOpen: true,
      settings: { language: 'zh', displayCurrency: 'cny', cnyRate: 7.2 } as unknown as AppSettings,
    });
  });

  afterEach(() => {
    while (roots.length > 0) {
      const r = roots.pop();
      void act(() => r?.unmount());
    }
    vi.restoreAllMocks();
  });

  it('渲染 4 个交互式图例按钮，点击可切换折线显隐态与删除线样式', async () => {
    const { container } = await mount(<UsageView />);

    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 50);
      await promise;
    });

    // 查找图例按钮
    const legendButtons = Array.from(container.querySelectorAll('button')).filter(
      (b) => b.textContent?.includes('输入') || b.textContent?.includes('请求次数'),
    );
    expect(legendButtons.length).toBeGreaterThanOrEqual(2);

    const inputBtn = legendButtons.find((b) => b.textContent?.includes('输入'));
    const reqBtn = legendButtons.find((b) => b.textContent?.includes('请求次数'));
    expect(inputBtn).toBeTruthy();
    expect(reqBtn).toBeTruthy();

    // 初始状态：未带 line-through
    expect(inputBtn?.querySelector('.line-through')).toBeNull();
    expect(inputBtn?.className).not.toContain('line-through');

    // 点击输入 -> 切换为隐藏（添加 line-through）
    await act(async () => {
      inputBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(inputBtn?.querySelector('.line-through')).toBeTruthy();

    // 再次点击 -> 恢复显示
    await act(async () => {
      inputBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(inputBtn?.querySelector('.line-through')).toBeNull();

    // 点击请求次数 -> 切换为隐藏
    await act(async () => {
      reqBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(reqBtn?.querySelector('.line-through')).toBeTruthy();
  });

  it('同一自然日 hourly 数据时，X 轴刻度文本瘦身为 HH:00 且在基准线上渲染同心微圆点', async () => {
    const origDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 600 });

    try {
      const dayStart = new Date(2026, 8, 29, 0, 0, 0).getTime();
      const dayLater = new Date(2026, 8, 29, 5, 0, 0).getTime();
      const sameDayStats: UsageStatsResult = {
        bucketMs: 3600000,
        buckets: [
          { ts: dayStart, inputTokens: 5000, outputTokens: 2000, cachedTokens: 1000, requests: 10, questions: 2, costUsd: 0.05 },
          { ts: dayLater, inputTokens: 8000, outputTokens: 3000, cachedTokens: 2000, requests: 15, questions: 3, costUsd: 0.1 },
        ],
        totals: { totalTokens: 18000, inputTokens: 13000, outputTokens: 5000, cachedTokens: 3000, questions: 5, requests: 25, costUsd: 0.15, costPartial: false },
        byModel: [],
        byEngine: [],
      };
      window.cyberslots.usageStats = vi.fn(async () => sameDayStats);

      const { container } = await mount(<UsageView />);
      await act(async () => {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 50);
        await promise;
      });

      const svg = container.querySelector('svg[height="280"]');
      expect(svg).toBeTruthy();

      // 查找 X 轴刻度点（r=1.6 的微圆点与 r=3 的底衬圆）
      const tickDots = Array.from(svg?.querySelectorAll('circle[r="1.6"]') ?? []);
      const outerHalos = Array.from(svg?.querySelectorAll('circle[r="3"]') ?? []);
      expect(tickDots.length).toBeGreaterThanOrEqual(1);
      expect(outerHalos.length).toBe(tickDots.length);

      // 验证刻度点全部位于基准线 baseY = 280 - 26 = 254
      for (const dot of tickDots) {
        expect(dot.getAttribute('cy')).toBe('254');
      }

      // 查找 X 轴刻度文本：断言纯时间格式 HH:00，绝不包含日期斜杠 MM/
      const tickLabels = tickDots.map((dot) => dot.parentElement?.querySelector('text')?.textContent?.trim());
      expect(tickLabels.length).toBeGreaterThanOrEqual(1);
      for (const label of tickLabels) {
        expect(label).toMatch(/^\d{2}:00$/);
        expect(label).not.toContain('/');
      }
    } finally {
      if (origDesc) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', origDesc);
      }
    }
  });
});
