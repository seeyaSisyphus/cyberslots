/**
 * @vitest-environment jsdom
 *
 * 手机端用量页「按渠道自动合并」只读消费：
 * - 开启：卡头出现 chip、副标题切换、金额三态（— / ≥ / 金额）；
 * - 关闭：无 chip、保持历史副标题；
 * - 设置变化（settings.updated）→ load 依赖生效，立即重算而不是等 30s 轮询。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PublicSettings, UsageStatsResult } from '../rpc/protocol';
import UsageStatsTab from './UsageStatsTab';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

let host: HTMLDivElement;
let root: Root;

function settings(enabled: boolean): PublicSettings {
  return {
    language: 'zh',
    displayCurrency: 'cny',
    cnyRate: 7.2,
    engineOrder: ['kimi'],
    usageGrouping: { enabled },
  } as unknown as PublicSettings;
}

function stats(): UsageStatsResult {
  return {
    bucketMs: 86_400_000,
    buckets: [],
    totals: {
      totalTokens: 100,
      inputTokens: 80,
      outputTokens: 20,
      cachedTokens: 0,
      requests: 4,
      questions: 2,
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
        unpriced: false,
      },
      { model: 'unpriced-model', requests: 1, inputTokens: 10, outputTokens: 1, cachedTokens: 0, costUsd: 0, unpriced: true },
      { model: 'mixed-model', requests: 1, inputTokens: 20, outputTokens: 2, cachedTokens: 0, costUsd: 0.002, costPartial: true, unpriced: false },
    ],
    byEngine: [],
  };
}

async function renderTab(): Promise<void> {
  await act(async () => {
    root.render(<UsageStatsTab />);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  global.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver;
  localStorage.clear();
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({ connState: 'ready', settings: settings(true) });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  void act(() => root.unmount());
  host.remove();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('UsageStatsTab 自动合并只读状态', () => {
  it('开启：chip + 「—」/「≥」三态；chip 不引入 span[title]（不打红排序断言）', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return stats();
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      return null;
    });
    await renderTab();
    expect(host.textContent).toContain('已自动合并');
    // 用户裁决 2026-10-26：卡头常驻说明文字不再显示，点击 chip 才出 tip。
    expect(host.textContent).not.toContain('按渠道 + 模型合并');
    const chip = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '已自动合并');
    expect(chip).toBeTruthy();
    expect(chip!.className).toContain('inline-flex');
    expect(chip!.className).toContain('items-center');
    expect(chip!.className).toContain('leading-4');
    expect(chip!.parentElement?.className).toContain('inline-flex');
    expect(chip!.parentElement?.className).toContain('items-center');
    await act(async () => chip!.click());
    expect(host.textContent).toContain('按渠道 + 模型合并');
    // 行级三态（totals.costPartial=false，页面唯一的「≥」只能来自行级分支）。
    const rowOf = (name: string): HTMLElement | undefined =>
      Array.from(host.querySelectorAll('span'))
        .find((s) => s.textContent === name)
        ?.closest('div.rounded-xl') as HTMLElement | undefined;
    expect(rowOf('unpriced-model')?.textContent).toContain('—');
    expect(rowOf('mixed-model')?.textContent).toContain('≥');
    // 模型名仍是唯一带 title 的 span（chip 不挂 title）。
    const titles = Array.from(host.querySelectorAll('span[title]')).map((n) => n.getAttribute('title'));
    expect(titles).toEqual(expect.arrayContaining(['qoder/cantus', 'unpriced-model', 'mixed-model']));
  });

  it('关闭：无 chip，保持「跨引擎同名合并」副标题', async () => {
    useRemoteStore.setState({ settings: settings(false) });
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return stats();
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      return null;
    });
    await renderTab();
    expect(host.textContent).not.toContain('已自动合并');
    expect(host.textContent).toContain('跨引擎同名合并');
  });

  it('settings.updated 翻转开关 → 立即重新 load（不等 30s 轮询）', async () => {
    let statsCalls = 0;
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') {
        statsCalls += 1;
        return stats();
      }
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      return null;
    });
    await renderTab();
    const before = statsCalls;
    await act(async () => {
      useRemoteStore.setState({ settings: settings(false) });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(statsCalls).toBeGreaterThan(before);
  });
});
