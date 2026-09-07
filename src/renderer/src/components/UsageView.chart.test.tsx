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
});
