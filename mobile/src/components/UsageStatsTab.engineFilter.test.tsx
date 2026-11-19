/**
 * @vitest-environment jsdom
 *
 * 手机端用量页引擎筛选自适应展开胶囊（Active Expansion）测试：
 * - 默认选中「全部」：全部项展开文案「全部」，其余引擎收拢为纯图标（w-8）；
 * - 点击某一引擎：被点引擎展开「图标 + 引擎名」，「全部」自动收拢为纯图标（w-8）；
 * - 触发 haptics.selection() 触觉反馈；
 * - 下方副标题联动显示当前选中的引擎名称（如「全部引擎 · 今日 用量」或「Claude Code · 今日 用量」）；
 * - 英文环境下「All」与「All engines」正确渲染。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PublicSettings, UsageStatsResult } from '../rpc/protocol';
import UsageStatsTab from './UsageStatsTab';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';

let host: HTMLDivElement;
let root: Root;

function mockSettings(engineOrder = ['claude', 'omp', 'kimi']): PublicSettings {
  return {
    language: 'zh',
    displayCurrency: 'cny',
    cnyRate: 7.2,
    engineOrder,
    usageGrouping: { enabled: true },
  } as unknown as PublicSettings;
}

function mockStats(): UsageStatsResult {
  return {
    bucketMs: 86_400_000,
    buckets: [],
    totals: {
      totalTokens: 1000,
      inputTokens: 800,
      outputTokens: 200,
      cachedTokens: 400,
      requests: 10,
      questions: 5,
      costUsd: 0.5,
      costPartial: false,
    },
    byModel: [
      {
        model: 'claude-3-7-sonnet',
        requests: 10,
        inputTokens: 800,
        outputTokens: 200,
        cachedTokens: 400,
        costUsd: 0.5,
      },
    ],
    byEngine: [],
  };
}

beforeEach(() => {
  global.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver;
  localStorage.clear();
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({ connState: 'ready', settings: mockSettings() });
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

async function renderTab(): Promise<void> {
  await act(async () => {
    root.render(<UsageStatsTab />);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe('UsageStatsTab 引擎筛选自适应展开胶囊', () => {
  it('默认状态：全部项展开文字，其余引擎为纯图标且附带 title/aria-label', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return mockStats();
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      return null;
    });

    await renderTab();

    // 找到筛选容器中的全部按钮与引擎按钮
    const allBtn = host.querySelector('button[aria-label="全部"]') as HTMLButtonElement;
    expect(allBtn).toBeTruthy();
    expect(allBtn.className).toContain('px-2.5');
    expect(allBtn.textContent).toContain('全部');

    const claudeBtn = host.querySelector('button[aria-label="Claude Code"]') as HTMLButtonElement;
    expect(claudeBtn).toBeTruthy();
    // 未选中态收拢为 w-8 px-0 纯图标，不含文本
    expect(claudeBtn.className).toContain('w-8');
    expect(claudeBtn.className).toContain('px-0');
    expect(claudeBtn.textContent).toBe('');

    // 副标题对账
    expect(host.textContent).toContain('全部引擎 · 今日 用量');
  });

  it('★ 旧宿主投影的已退役引擎 id 不进筛选条（不留「原始 id + 空白图标」幽灵项）', async () => {
    // 现场：手机 PWA 已更新、桌面宿主仍旧版 → settings.engineOrder 仍带已退役引擎 id。
    // 展示层不收敛时这里会多出一颗空白图标按钮（aria-label 只有原始 id）。去掉
    // `filterKnownEngineIds` → 本断言转红。
    useRemoteStore.setState({ connState: 'ready', settings: mockSettings(['claude', 'retired-engine', 'omp']) });
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return mockStats();
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      return null;
    });

    await renderTab();

    const allBtn = host.querySelector('button[aria-label="全部"]') as HTMLButtonElement;
    expect(allBtn).toBeTruthy();
    expect(host.querySelector('button[aria-label="retired-engine"]')).toBeNull();

    // 筛选行里除「全部」外的每一项都必须有引擎字形（无空白圆片），且顺序保持宿主序。
    const row = allBtn.parentElement as HTMLElement;
    const engineBtns = Array.from(row.querySelectorAll('button')).filter((b) => b !== allBtn);
    expect(engineBtns.map((b) => b.getAttribute('aria-label'))).toEqual(['Claude Code', 'Oh My Pi']);
    for (const btn of engineBtns) expect(btn.querySelector('svg')).toBeTruthy();
  });

  it('点击引擎按钮：该项展开文字，全部按钮收拢为纯图标，副标题同步更新', async () => {
    const hapticsSpy = vi.spyOn(haptics, 'selection');
    const statsCalls: unknown[] = [];

    vi.spyOn(client, 'call').mockImplementation(async (method, params) => {
      if (method === 'usage.stats') {
        statsCalls.push(params);
        return mockStats();
      }
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      return null;
    });

    await renderTab();

    const claudeBtn = host.querySelector('button[aria-label="Claude Code"]') as HTMLButtonElement;
    const allBtn = host.querySelector('button[aria-label="全部"]') as HTMLButtonElement;

    // 点击 Claude Code
    await act(async () => {
      claudeBtn.click();
    });

    expect(hapticsSpy).toHaveBeenCalledTimes(1);

    // Claude Code 展开文字
    expect(claudeBtn.className).toContain('px-2.5');
    expect(claudeBtn.textContent).toContain('Claude Code');

    // 全部按钮收拢为 w-8 纯图标
    expect(allBtn.className).toContain('w-8');
    expect(allBtn.className).toContain('px-0');
    expect(allBtn.textContent).toBe('');

    // 副标题联动更新为 Claude Code · 今日 用量
    expect(host.textContent).toContain('Claude Code · 今日 用量');

    // RPC 调用带有 engine: 'claude'
    expect(statsCalls.length).toBeGreaterThan(1);
    expect(statsCalls[statsCalls.length - 1]).toMatchObject({ engine: 'claude' });

    // 再点回全部
    await act(async () => {
      allBtn.click();
    });

    expect(hapticsSpy).toHaveBeenCalledTimes(2);
    expect(allBtn.className).toContain('px-2.5');
    expect(allBtn.textContent).toContain('全部');
    expect(claudeBtn.className).toContain('w-8');
    expect(claudeBtn.textContent).toBe('');
    expect(host.textContent).toContain('全部引擎 · 今日 用量');
    expect(statsCalls[statsCalls.length - 1]).toMatchObject({ engine: undefined });
  });

  it('英文环境下：全部展开为 All，副标题显示 All engines', async () => {
    useI18nStore.setState({ locale: 'en' });
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return mockStats();
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      return null;
    });

    await renderTab();

    const allBtn = host.querySelector('button[aria-label="All"]') as HTMLButtonElement;
    expect(allBtn).toBeTruthy();
    expect(allBtn.textContent).toContain('All');
    expect(host.textContent).toContain('All engines · Today Usage');
  });

  it('未安装引擎不在筛选条展示；刷新探测到新装引擎后按需自动出现，失效引擎回落「全部」', async () => {
    let listPhase = 1;
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return mockStats();
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'engine.listAvailable') {
        if (listPhase === 1) {
          return [
            { id: 'claude', label: 'Claude Code', available: true },
            { id: 'omp', label: 'Oh My Pi', available: false },
            { id: 'kimi', label: 'Kimi Code', available: false },
          ];
        }
        return [
          { id: 'claude', label: 'Claude Code', available: false },
          { id: 'omp', label: 'Oh My Pi', available: true },
          { id: 'kimi', label: 'Kimi Code', available: true },
        ];
      }
      return null;
    });

    await renderTab();

    expect(host.querySelector('button[aria-label="Claude Code"]')).toBeTruthy();
    expect(host.querySelector('button[aria-label="Oh My Pi"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Kimi Code"]')).toBeNull();

    // 选中 Claude Code
    await act(async () => {
      (host.querySelector('button[aria-label="Claude Code"]') as HTMLButtonElement).click();
    });
    expect(host.textContent).toContain('Claude Code · 今日 用量');

    // 模拟桌面端安装 omp/kimi 且卸载 claude，点击刷新后带 force: true 重探并自动更新筛选栏与回落「全部」
    listPhase = 2;
    const refreshBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('刷新'),
    ) as HTMLButtonElement;
    expect(refreshBtn).toBeTruthy();

    await act(async () => {
      refreshBtn.click();
      await Promise.resolve();
    });

    expect(client.call).toHaveBeenCalledWith('engine.listAvailable', { force: true }, 30_000);
    expect(host.querySelector('button[aria-label="Claude Code"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Oh My Pi"]')).toBeTruthy();
    expect(host.querySelector('button[aria-label="Kimi Code"]')).toBeTruthy();
    expect(host.textContent).toContain('全部引擎 · 今日 用量');
  });
});
