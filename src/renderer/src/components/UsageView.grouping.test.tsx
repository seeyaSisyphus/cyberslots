// @vitest-environment jsdom
/**
 * UsageView「按模型」自动合并展示：只读 chip、三态金额（— / ≥ / 金额）。
 *
 * 默认关闭 → 不出现 chip；开启 → chip + 副标题切换；unpriced → 「—」；
 * costPartial → 「≥」；组内多档费率（无 pricing 且非 unpriced）→ 仍显示金额。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, UsageStatsResult } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import UsageView from './UsageView';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  await act(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 50);
    await promise;
  });
  return container;
}

const stats: UsageStatsResult = {
  bucketMs: 3_600_000,
  buckets: [
    { ts: Date.now() - 3_600_000, inputTokens: 100, outputTokens: 10, cachedTokens: 0, requests: 2, questions: 1, costUsd: 0.01 },
  ],
  totals: {
    totalTokens: 100,
    inputTokens: 80,
    outputTokens: 20,
    cachedTokens: 0,
    questions: 1,
    requests: 4,
    costUsd: 0.02,
    costPartial: false,
  },
  byModel: [
    {
      model: 'qoder/cantus',
      requests: 2,
      inputTokens: 100,
      outputTokens: 10,
      cachedTokens: 0,
      costUsd: 0.001,
      pricing: { model: 'cantus 400k', input: 1, output: 2, cacheRead: 0.1 },
    },
    { model: 'unpriced-model', requests: 1, inputTokens: 10, outputTokens: 1, cachedTokens: 0, costUsd: 0, unpriced: true },
    {
      model: 'mixed-model',
      requests: 1,
      inputTokens: 20,
      outputTokens: 2,
      cachedTokens: 0,
      costUsd: 0.002,
      costPartial: true,
      pricing: { model: 'mixed', input: 1, output: 1, cacheRead: 0 },
    },
    { model: 'multi-rate', requests: 1, inputTokens: 30, outputTokens: 3, cachedTokens: 0, costUsd: 0.003, unpriced: false },
  ],
  byEngine: [],
};

function settings(enabled: boolean): AppSettings {
  return {
    language: 'zh',
    displayCurrency: 'usd',
    cnyRate: 7.2,
    usageGrouping: { enabled },
  } as unknown as AppSettings;
}

beforeEach(() => {
  global.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver;
  window.cyberslots = {
    ...(window.cyberslots || {}),
    usageStats: vi.fn().mockResolvedValue(stats),
    providerQuota: vi.fn().mockResolvedValue([]),
    ompQuota: vi.fn().mockResolvedValue({ ok: true, accounts: [] }),
  } as unknown as typeof window.cyberslots;
  useChatStore.setState({ shellView: { kind: 'usage' }, settings: settings(true) });
});

afterEach(() => {
  while (roots.length > 0) {
    const r = roots.pop();
    void act(() => r?.unmount());
  }
  vi.restoreAllMocks();
});

describe('UsageView 按模型自动合并', () => {
  /** 按模型名定位其行容器（模型名 span 的最近 div 即行）。 */
  const rowOf = (container: HTMLElement, name: string): HTMLElement | undefined =>
    Array.from(container.querySelectorAll('span'))
      .find((s) => s.textContent === name)
      ?.closest('div') as HTMLElement | undefined;

  it('开启：卡头出现只读 chip，悬浮 Tip 才显示口径；金额三分支（— / ≥ / 金额）', async () => {
    const container = await mount(<UsageView />);
    expect(container.textContent).toContain('已自动合并');
    // 用户裁决 2026-10-26：卡头常驻说明文字不再显示，桌面端走项目 Tip（悬浮才出）。
    expect(container.textContent).not.toContain('按渠道 + 模型合并');
    const chip = Array.from(container.querySelectorAll('span')).find((s) => s.textContent === '已自动合并');
    expect(chip).toBeTruthy();
    expect(chip!.className).toContain('inline-flex');
    expect(chip!.className).toContain('items-center');
    expect(chip!.className).toContain('leading-4');
    await act(async () => {
      chip!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, clientX: 10, clientY: 10 }));
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    // Tip portal 到 document.body，不在用量面板容器内。
    expect(document.body.textContent).toContain('按渠道 + 模型合并');
    // 行级三态（totals.costPartial=false，页面唯一的「≥」只能来自行级分支）。
    expect(rowOf(container, 'unpriced-model')?.textContent).toContain('—');
    expect(rowOf(container, 'mixed-model')?.textContent).toContain('≥');
    const multi = rowOf(container, 'multi-rate')?.textContent ?? '';
    expect(multi).not.toContain('—');
    expect(multi).toContain('$');
  });

  it('关闭：无 chip，副标题保持历史文案', async () => {
    useChatStore.setState({ settings: settings(false) });
    const container = await mount(<UsageView />);
    expect(container.textContent).not.toContain('已自动合并');
    expect(container.textContent).toContain('跨引擎同名模型已合并');
  });
});
