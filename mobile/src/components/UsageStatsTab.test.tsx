/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

import type { PublicSettings, UsageStatsResult } from '../rpc/protocol';
import UsageStatsTab, { loadSavedModelSort, saveModelSort, type ModelSortState } from './UsageStatsTab';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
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

    vi.spyOn(client, 'call').mockResolvedValue(mockUsageStats);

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

    vi.spyOn(client, 'call').mockResolvedValue(mockUsageStats);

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
});
