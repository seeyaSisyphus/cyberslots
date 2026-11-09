/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

import type { PublicSettings, UsageStatsResult } from '../rpc/protocol';
import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';
import UsageStatsTab, { loadSavedModelSort, saveModelSort, type ModelSortState } from './UsageStatsTab';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

/** `antigravity.accounts` 的合法空快照 — 旧用例的 RPC mock 也要覆盖这个方法。 */
function emptyAntigravityPool(): AntigravityAccountPoolSnapshot {
  return { activeSlot: 1, accounts: [], queriedAt: Date.now() };
}

describe('UsageStatsTab 手机端用量统计模型聚合与排序', () => {
  beforeEach(() => {
    global.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
    localStorage.clear();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      connState: 'ready',
      settings: { language: 'zh', displayCurrency: 'cny', cnyRate: 7.2, engineOrder: ['kimi', 'codex'] } as unknown as PublicSettings,
    });
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('loadSavedModelSort 与 saveModelSort 正确读写 localStorage 并对非法值容错', () => {
    // 初始无数据，默认 requests desc
    expect(loadSavedModelSort()).toEqual({ key: 'requests', dir: 'desc' });

    // 保存有效排序并读取
    saveModelSort({ key: 'cost', dir: 'asc' });
    expect(loadSavedModelSort()).toEqual({ key: 'cost', dir: 'asc' });

    // 保存其他维度
    saveModelSort({ key: 'input', dir: 'desc' });
    expect(loadSavedModelSort()).toEqual({ key: 'input', dir: 'desc' });

    // 损坏数据容错
    localStorage.setItem('cs_mobile_usage_model_sort', 'invalid json');
    expect(loadSavedModelSort()).toEqual({ key: 'requests', dir: 'desc' });

    // 非法 key / dir 容错
    localStorage.setItem('cs_mobile_usage_model_sort', JSON.stringify({ key: 'unknown_key', dir: 'asc' }));
    expect(loadSavedModelSort()).toEqual({ key: 'requests', dir: 'desc' });

    localStorage.setItem('cs_mobile_usage_model_sort', JSON.stringify({ key: 'cost', dir: 'invalid_dir' }));
    expect(loadSavedModelSort()).toEqual({ key: 'requests', dir: 'desc' });
  });

  it('渲染按模型聚合卡片并支持通过右上角排序按钮及菜单切换排序', async () => {
    const mockUsageStats: UsageStatsResult = {
      bucketMs: 86400000,
      buckets: [],
      totals: {
        totalTokens: 1000000,
        inputTokens: 800000,
        outputTokens: 200000,
        cachedTokens: 400000,
        requests: 50,
        questions: 30,
        costUsd: 10.5,
        costPartial: false,
      },
      byModel: [
        {
          model: 'glm-5.3',
          requests: 10,
          inputTokens: 100000,
          outputTokens: 20000,
          cachedTokens: 10000,
          costUsd: 100,
        },
        {
          model: 'deepseek-v4-flash',
          requests: 500,
          inputTokens: 500000,
          outputTokens: 50000,
          cachedTokens: 450000,
          costUsd: 5,
        },
        {
          model: 'claude-opus-4-6',
          requests: 20,
          inputTokens: 300000,
          outputTokens: 80000,
          cachedTokens: 200000,
          costUsd: 50,
        },
      ],
      byEngine: [],
    };

    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return mockUsageStats;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'antigravity.accounts') return emptyAntigravityPool();
      return null;
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<UsageStatsTab />);
    });

    // 验证「按模型」卡片与右上角排序按钮存在
    expect(host.textContent).toContain('按模型');
    expect(host.textContent).toContain('跨引擎同名合并');
    expect(host.textContent).toContain('排序');

    // 默认按 requests desc：deepseek-v4-flash (500) -> claude-opus-4-6 (20) -> glm-5.3 (10)
    const modelNodes = host.querySelectorAll('span[title]');
    const renderedModels = Array.from(modelNodes).map((n) => n.getAttribute('title'));
    expect(renderedModels).toEqual(['deepseek-v4-flash', 'claude-opus-4-6', 'glm-5.3']);

    // 查找右上角排序按钮
    const sortBtn = host.querySelector('button[aria-label="排序"]') as HTMLButtonElement;
    expect(sortBtn).toBeTruthy();

    // 点击排序按钮打开排序菜单
    await act(async () => {
      sortBtn.click();
    });

    // 验证菜单已弹出到 document.body
    expect(document.body.textContent).toContain('预估费用');
    expect(document.body.textContent).toContain('请求次数');
    expect(document.body.textContent).toContain('实际上行');
    expect(document.body.textContent).toContain('上行总量');
    expect(document.body.textContent).toContain('下行总量');
    expect(document.body.textContent).toContain('缓存占比');
    expect(document.body.textContent).toContain('模型名称');

    // 点击「预估费用」选项切换为按费用降序
    const costBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('预估费用'));
    expect(costBtn).toBeTruthy();

    await act(async () => {
      costBtn?.click();
    });

    // 验证 localStorage 已保存为 cost desc
    expect(loadSavedModelSort()).toEqual({ key: 'cost', dir: 'desc' });

    // 验证列表已按费用降序排序：glm-5.3 (100) -> claude-opus-4-6 (50) -> deepseek-v4-flash (5)
    const afterCostSort = Array.from(host.querySelectorAll('span[title]')).map((n) => n.getAttribute('title'));
    expect(afterCostSort).toEqual(['glm-5.3', 'claude-opus-4-6', 'deepseek-v4-flash']);

    // 再次点击排序按钮并点击已选中的「预估费用」，应当翻转为升序（asc）
    await act(async () => {
      sortBtn.click();
    });
    const costBtn2 = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('预估费用'));
    await act(async () => {
      costBtn2?.click();
    });

    // 验证升序后 localStorage 与列表排列
    expect(loadSavedModelSort()).toEqual({ key: 'cost', dir: 'asc' });
    const afterCostAsc = Array.from(host.querySelectorAll('span[title]')).map((n) => n.getAttribute('title'));
    expect(afterCostAsc).toEqual(['deepseek-v4-flash', 'claude-opus-4-6', 'glm-5.3']);

    // 切换到按「模型名称」排序（默认 asc）
    await act(async () => {
      sortBtn.click();
    });
    const modelNameBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('模型名称'));
    await act(async () => {
      modelNameBtn?.click();
    });

    expect(loadSavedModelSort()).toEqual({ key: 'model', dir: 'asc' });
    const afterModelAsc = Array.from(host.querySelectorAll('span[title]')).map((n) => n.getAttribute('title'));
    expect(afterModelAsc).toEqual(['claude-opus-4-6', 'deepseek-v4-flash', 'glm-5.3']);
    await act(async () => root.unmount());
    host.remove();
  });
  it('挂载时正确恢复已有 localStorage 排序设置', async () => {
    localStorage.setItem('cs_mobile_usage_model_sort', JSON.stringify({ key: 'requests', dir: 'desc' }));

    const mockUsageStats: UsageStatsResult = {
      bucketMs: 86400000,
      buckets: [],
      totals: { totalTokens: 100, inputTokens: 50, outputTokens: 50, cachedTokens: 0, requests: 5, questions: 1, costUsd: 1, costPartial: false },
      byModel: [
        { model: 'model-a', requests: 1, inputTokens: 10, outputTokens: 10, cachedTokens: 0, costUsd: 0 },
        { model: 'model-b', requests: 10, inputTokens: 10, outputTokens: 10, cachedTokens: 0, costUsd: 0 },
      ],
      byEngine: [],
    };

    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return mockUsageStats;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'antigravity.accounts') return emptyAntigravityPool();
      return null;
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<UsageStatsTab />);
    });

    const titles = Array.from(host.querySelectorAll('span[title]')).map((n) => n.getAttribute('title'));
    // requests desc: model-b (10 reqs) -> model-a (1 req)
    expect(titles).toEqual(['model-b', 'model-a']);

    await act(async () => root.unmount());
    host.remove();
  });

  it('英文环境下正确渲染排序菜单文案', async () => {
    useI18nStore.setState({ locale: 'en' });
    useRemoteStore.setState({
      settings: { language: 'en', displayCurrency: 'usd', cnyRate: 7.2 } as unknown as PublicSettings,
    });

    const mockUsageStats: UsageStatsResult = {
      bucketMs: 86400000,
      buckets: [],
      totals: { totalTokens: 100, inputTokens: 50, outputTokens: 50, cachedTokens: 0, requests: 5, questions: 1, costUsd: 1, costPartial: false },
      byModel: [
        { model: 'model-a', requests: 1, inputTokens: 10, outputTokens: 10, cachedTokens: 0, costUsd: 0 },
      ],
      byEngine: [],
    };

    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return mockUsageStats;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'antigravity.accounts') return emptyAntigravityPool();
      return null;
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<UsageStatsTab />);
    });

    expect(host.textContent).toContain('By Model');
    expect(host.textContent).toContain('Merged by name');
    expect(host.textContent).toContain('Sort');

    const sortBtn = host.querySelector('button[aria-label="Sort"]') as HTMLButtonElement;
    expect(sortBtn).toBeTruthy();

    await act(async () => {
      sortBtn.click();
    });

    expect(document.body.textContent).toContain('Est. Cost');
    expect(document.body.textContent).toContain('Requests');
    expect(document.body.textContent).toContain('Fresh Input');
    expect(document.body.textContent).toContain('Input Total');
    expect(document.body.textContent).toContain('Output Total');
    expect(document.body.textContent).toContain('Cache Rate');
    expect(document.body.textContent).toContain('Model Name');

    await act(async () => root.unmount());
    host.remove();
  });

  it('正确渲染包含 Claude 与 Gemini 系列的 Oh My Pi 账号配额卡片', async () => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      settings: { language: 'zh', displayCurrency: 'usd', cnyRate: 7.2 } as unknown as PublicSettings,
    });

    const mockUsageStats: UsageStatsResult = {
      bucketMs: 86400000,
      buckets: [],
      totals: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, requests: 0, questions: 0, costUsd: 0, costPartial: false },
      byModel: [],
      byEngine: [],
    };

    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return mockUsageStats;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') {
        return {
          ok: true,
          queriedAt: Date.now(),
          accounts: [
            {
              email: 'test-google@example.com',
              windows: [
                { family: 'claude', windowId: 'daily', windowLabel: 'Daily', remainingFraction: 1, resetsAt: Date.now() + 3600000, status: 'ok' },
                { family: 'gemini', windowId: 'daily', windowLabel: 'Daily', remainingFraction: 0.79, resetsAt: Date.now() + 7200000, status: 'ok' },
              ],
            },
          ],
        };
      }
      if (method === 'antigravity.accounts') return emptyAntigravityPool();
      return null;
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<UsageStatsTab />);
    });

    expect(host.textContent).toContain('Oh My Pi');
    expect(host.textContent).toContain('test-google@example.com');
    expect(host.textContent).toContain('Claude');
    expect(host.textContent).toContain('Gemini');
    expect(host.textContent).toContain('100%');
    expect(host.textContent).toContain('79%');

    await act(async () => root.unmount());
    host.remove();
  });
  it('正确渲染 Kimi 套餐余量并保证百分比与恢复时间网格结构对齐', async () => {
    const mockUsageStats: UsageStatsResult = {
      bucketMs: 86400000,
      buckets: [],
      totals: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, questions: 0, requests: 0, costUsd: 0, costPartial: false },
      byModel: [],
      byEngine: [],
    };

    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return mockUsageStats;
      if (method === 'usage.ompQuota') return { ok: true, accounts: [] };
      if (method === 'usage.providerQuota') {
        return [
          {
            provider: 'kimi',
            ok: true,
            queriedAt: Date.now(),
            tiers: [
              { name: 'five_hour', utilization: 0, resetsAt: Date.now() + 17640000 }, // 4h54m
              { name: 'weekly', utilization: 23, resetsAt: Date.now() + 518400000 },  // 6d0h
            ],
          },
        ];
      }
      if (method === 'antigravity.accounts') return emptyAntigravityPool();
      return null;
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<UsageStatsTab />);
    });

    expect(host.textContent).toContain('Kimi');
    expect(host.textContent).toContain('5小时');
    expect(host.textContent).toContain('7天');
    expect(host.textContent).toContain('0%');
    expect(host.textContent).toContain('23%');
    expect(host.textContent).toContain('恢复');

    // 验证 Grid 布局与两列对齐类名
    const grid = host.querySelector('.grid-cols-\\[1fr_auto_auto\\]');
    expect(grid).toBeTruthy();

    const percentSpans = grid?.querySelectorAll('.justify-self-end.text-right');
    expect(percentSpans?.length).toBe(2);

    const resetSpans = grid?.querySelectorAll('.justify-self-start.text-left');
    expect(resetSpans?.length).toBe(2);
    expect(resetSpans?.[0]?.textContent).toContain('恢复');
    expect(resetSpans?.[1]?.textContent).toContain('恢复');

    await act(async () => root.unmount());
    host.remove();
  });

  it('点击趋势图图例可切换对应折线与图例项激活态', async () => {
    const mockUsageStats: UsageStatsResult = {
      bucketMs: 3600000,
      buckets: [
        { ts: Date.now() - 3600000, inputTokens: 1000, outputTokens: 500, cachedTokens: 200, requests: 3, questions: 1, costUsd: 0.05 },
        { ts: Date.now(), inputTokens: 2000, outputTokens: 800, cachedTokens: 400, requests: 5, questions: 2, costUsd: 0.1 },
      ],
      totals: { totalTokens: 4700, inputTokens: 3000, outputTokens: 1300, cachedTokens: 600, questions: 3, requests: 8, costUsd: 0.15, costPartial: false },
      byModel: [],
      byEngine: [],
    };

    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return mockUsageStats;
      if (method === 'usage.ompQuota') return { ok: true, accounts: [] };
      if (method === 'usage.providerQuota') return [];
      if (method === 'antigravity.accounts') return emptyAntigravityPool();
      return null;
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<UsageStatsTab />);
    });

    const legendButtons = host.querySelectorAll('button[type="button"]');
    const inputBtn = Array.from(legendButtons).find((b) => b.textContent?.includes('实际上行'));
    const reqBtn = Array.from(legendButtons).find((b) => b.textContent?.includes('请求'));
    expect(inputBtn).toBeTruthy();
    expect(reqBtn).toBeTruthy();

    // 初始状态：未带 line-through
    expect(inputBtn?.className).not.toContain('line-through');

    // 点击实际上行图例 -> 切换为隐藏（添加 line-through）
    await act(async () => {
      inputBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(inputBtn?.className).toContain('line-through');

    // 再次点击 -> 恢复显示（移除 line-through）
    await act(async () => {
      inputBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(inputBtn?.className).not.toContain('line-through');

    await act(async () => root.unmount());
    host.remove();
  });

  it('页面卡片排版顺序与桌面一致：按模型 -> 套餐余量 -> Oh My Pi -> 使用趋势位于最底部', async () => {
    const mockUsageStats: UsageStatsResult = {
      bucketMs: 86400000,
      buckets: [
        { ts: Date.now(), inputTokens: 100, outputTokens: 50, cachedTokens: 0, requests: 1, questions: 1, costUsd: 0.01 },
      ],
      totals: { totalTokens: 150, inputTokens: 100, outputTokens: 50, cachedTokens: 0, questions: 1, requests: 1, costUsd: 0.01, costPartial: false },
      byModel: [
        { model: 'claude-3-5-sonnet', inputTokens: 100, outputTokens: 50, cachedTokens: 0, requests: 1, costUsd: 0.01 },
      ],
      byEngine: [],
    };

    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return mockUsageStats;
      if (method === 'usage.ompQuota') {
        return {
          ok: true,
          accounts: [
            {
              email: 'test@example.com',
              windows: [],
            },
          ],
        };
      }
      if (method === 'usage.providerQuota') {
        return [
          {
            provider: 'kimi',
            ok: true,
            tiers: [{ name: 'five_hour', utilization: 10, resetsAt: Date.now() + 10000 }],
          },
        ];
      }
      if (method === 'antigravity.accounts') return emptyAntigravityPool();
      return null;
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<UsageStatsTab />);
    });

    const headings = Array.from(host.querySelectorAll('h2')).map((h) => h.textContent?.trim());
    // 验证标题顺序：模型聚合 -> 套餐余量 -> Oh My Pi -> 使用趋势
    expect(headings).toEqual(['按模型', '套餐余量', 'Oh My Pi', '使用趋势']);

    await act(async () => root.unmount());
    host.remove();
  });

  it('趋势图同一自然日 hourly 数据时，X 轴刻度文本瘦身为 HH:00 且在基准线上渲染同心微圆点', async () => {
    const origDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 360 });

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
        byModel: [{ model: 'deepseek-flash', inputTokens: 13000, outputTokens: 5000, cachedTokens: 3000, requests: 25, costUsd: 0.15 }],
        byEngine: [],
      };

      vi.spyOn(client, 'call').mockImplementation(async (method) => {
        if (method === 'usage.stats') return sameDayStats;
        if (method === 'usage.ompQuota') return { ok: true, accounts: [] };
        if (method === 'usage.providerQuota') return [];
        if (method === 'antigravity.accounts') return emptyAntigravityPool();
        return null;
      });

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<UsageStatsTab />);
      });

      const svg = host.querySelector('svg[height="160"]');
      expect(svg).toBeTruthy();

      // 查找 X 轴刻度点（r=1.5 的微圆点与 r=2.8 的底衬圆）
      const tickDots = Array.from(svg?.querySelectorAll('circle[r="1.5"]') ?? []);
      const outerHalos = Array.from(svg?.querySelectorAll('circle[r="2.8"]') ?? []);
      expect(tickDots.length).toBeGreaterThanOrEqual(1);
      expect(outerHalos.length).toBe(tickDots.length);

      // 验证刻度点位于基准线 baseY = 160 - 20 = 140
      for (const dot of tickDots) {
        expect(dot.getAttribute('cy')).toBe('140');
      }

      // 查找 X 轴刻度文本：断言纯时间格式 HH:00，绝不包含日期斜杠 MM/
      const tickLabels = tickDots.map((dot) => dot.parentElement?.querySelector('text')?.textContent?.trim());
      expect(tickLabels.length).toBeGreaterThanOrEqual(1);
      for (const label of tickLabels) {
        expect(label).toMatch(/^\d{2}:00$/);
        expect(label).not.toContain('/');
      }

      await act(async () => root.unmount());
      host.remove();
    } finally {
      if (origDesc) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', origDesc);
      }
    }
  });
});
