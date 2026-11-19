// @vitest-environment jsdom
/**
 * UsageView 折线图交互测试：
 * 点击图例可以显示、隐藏对应折线与图例项激活态切换。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';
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
      engineAvailability: null,
      settings: { language: 'zh', displayCurrency: 'cny', cnyRate: 7.2 } as unknown as AppSettings,
    });
  });

  afterEach(() => {
    while (roots.length > 0) {
      const r = roots.pop();
      void act(() => r?.unmount());
    }
    useChatStore.setState({ engineAvailability: null });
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

  it('Antigravity 整卡展示三通道，单账号刷新失败保留旧额度并显示原因', async () => {
    const now = Date.now();
    const pool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: now,
      accounts: [{
        slot: 1,
        isolated: false,
        status: 'ready',
        quota: {
          queriedAt: now,
          windows: [
            { channel: 'thirdParty', window: '5h', remainingFraction: 0.82 },
            { channel: 'gemini', window: 'weekly', remainingFraction: 0.4 },
            { channel: 'argon', window: 'weekly', remainingFraction: 0.65 },
          ],
        },
      }],
    };
    const getAccounts = vi.fn()
      .mockResolvedValueOnce(pool)
      .mockResolvedValueOnce({
        ...pool,
        accounts: [{ ...pool.accounts[0]!, status: 'auth-required', error: 'quota timeout' }],
      });
    window.cyberslots.antigravityAccountsGet = getAccounts;
    const { container } = await mount(<UsageView />);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 650);
      await promise;
    });

    expect(container.textContent).toContain('Antigravity');
    expect(container.textContent).toContain('账号 1');
    expect(container.textContent).toContain('Claude');
    expect(container.textContent).toContain('Gemini');
    expect(container.textContent).toContain('Argon');
    expect(container.textContent).toContain('82%');
    expect(container.querySelectorAll('svg[data-quota-level]').length).toBe(3);

    const heading = [...container.querySelectorAll('h2')].find((item) => item.textContent === 'Antigravity')!;
    const refresh = heading.parentElement?.querySelector('button');
    expect(refresh).toBeTruthy();
    await act(async () => {
      refresh!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 650);
      await promise;
    });

    expect(getAccounts).toHaveBeenLastCalledWith(true);
    expect(container.textContent).toContain('82%');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('quota timeout');
  });

  it('未验证账号的能力说明不显示为查询失败', async () => {
    const now = Date.now();
    window.cyberslots.antigravityAccountsGet = vi.fn(async (): Promise<AntigravityAccountPoolSnapshot> => ({
      activeSlot: 1,
      queriedAt: now,
      accounts: [{ slot: 2, isolated: true, status: 'unverified', error: 'shared OS credentials' }],
    }));
    const { container } = await mount(<UsageView />);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 50);
      await promise;
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain('shared OS credentials');
  });

  it('单账号平台无邮箱时显示「默认账号」并过滤隐匿槽位报错', async () => {
    const now = Date.now();
    window.cyberslots.antigravityAccountsGet = vi.fn(async (): Promise<AntigravityAccountPoolSnapshot> => ({
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: false,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          quota: { queriedAt: now, windows: [{ channel: 'thirdParty', window: '5h', remainingFraction: 0.7 }] },
        },
        { slot: 2, isolated: true, status: 'error', error: 'hidden slot error' },
      ],
    }));
    const { container } = await mount(<UsageView />);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 650);
      await promise;
    });
    expect(container.textContent).toContain('默认账号');
    expect(container.textContent).not.toContain('账号 1');
    expect(container.textContent).not.toContain('hidden slot error');
  });

  it('已退出登录的未配置账号（configured === false）即使残留报错也不在用量页显示', async () => {
    const now = Date.now();
    window.cyberslots.antigravityAccountsGet = vi.fn(async (): Promise<AntigravityAccountPoolSnapshot> => ({
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          quota: { queriedAt: now, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.9 }] },
        },
        {
          slot: 5,
          isolated: true,
          configured: false,
          status: 'error',
          error: 'authentication failed or timed out',
        },
      ],
    }));
    const { container } = await mount(<UsageView />);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 650);
      await promise;
    });
    expect(container.textContent).toContain('账号 1');
    expect(container.textContent).not.toContain('账号 5');
    expect(container.textContent).not.toContain('authentication failed or timed out');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    // 桌面端打开用量面板不得再自动请求 ompQuota（切断 omp google-antigravity 旁路）
    expect(window.cyberslots.ompQuota).not.toHaveBeenCalled();
  });

  it('未安装 agy（cliMissing: true）时自动隐藏 Antigravity 模块，安装后按需自动展示', async () => {
    const now = Date.now();
    let pushListener: ((snap: AntigravityAccountPoolSnapshot) => void) | undefined;
    window.cyberslots.antigravityAccountsGet = vi.fn(async (): Promise<AntigravityAccountPoolSnapshot> => ({
      poolId: 'p-missing',
      revision: 1,
      activeSlot: 1,
      queriedAt: 0,
      multiAccountSupported: false,
      cliMissing: true,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'error',
          error: '未找到 agy（可能未安装或不在 PATH）：请安装 Antigravity CLI，或在设置中填写 agy 可执行文件路径',
        },
      ],
    }));
    window.cyberslots.onAntigravityAccountsUpdated = vi.fn((cb: (snap: AntigravityAccountPoolSnapshot) => void) => {
      pushListener = cb;
      return () => {
        pushListener = undefined;
      };
    });

    const { container } = await mount(<UsageView />);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 650);
      await promise;
    });

    expect([...container.querySelectorAll('h2')].some((el) => el.textContent === 'Antigravity')).toBe(false);
    expect(container.textContent).not.toContain('未找到 agy');
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // 安装 agy 并下发无 cliMissing 的新快照后，Antigravity 模块按需自动出现
    await act(async () => {
      pushListener?.({
        poolId: 'p-missing',
        revision: 2,
        activeSlot: 1,
        queriedAt: now,
        multiAccountSupported: false,
        accounts: [
          {
            slot: 1,
            isolated: false,
            configured: true,
            status: 'ready',
            quota: {
              queriedAt: now,
              windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.77 }],
            },
          },
        ],
      });
      await Promise.resolve();
    });
    expect([...container.querySelectorAll('h2')].some((el) => el.textContent === 'Antigravity')).toBe(true);
    expect(container.textContent).toContain('77%');
  });

  it('未安装引擎自动隐藏筛选按钮，装好后按需自动展示，选中引擎失效时回落「全部」', async () => {
    const usageCalls: Array<{ engine?: string }> = [];
    window.cyberslots.usageStats = vi.fn(async (q) => {
      usageCalls.push({ engine: q?.engine });
      return mockStats;
    });

    useChatStore.setState({
      engineAvailability: {
        codex: true,
        claude: true,
        kimi: false,
        opencode: false,
        omp: false,
        dsh: false,
        pi: false,
        antigravity: false,
      },
    });

    const { container } = await mount(<UsageView />);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 50);
      await promise;
    });

    // 仅渲染已安装引擎（Codex / Claude Code），未装引擎（如 Kimi Code / DeepSeek Harness / Pi / Antigravity）不占筛选栏
    const filterButtons = Array.from(container.querySelectorAll('button')).filter(
      (b) => b.querySelector('svg.lucide-layout-grid') || b.querySelector('svg[aria-hidden="true"]'),
    );
    expect(filterButtons).toHaveLength(3); // 全部 + codex + claude

    // 点击第二个引擎按钮（Claude Code -> filterButtons[2]）筛选为 claude
    await act(async () => {
      filterButtons[2]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(usageCalls[usageCalls.length - 1]).toEqual({ engine: 'claude' });

    // 模拟装上了 dsh 且 claude 失效：筛选按钮自动更新，且已选的 claude 自动回落到全部
    await act(async () => {
      useChatStore.setState({
        engineAvailability: {
          codex: true,
          claude: false,
          kimi: false,
          opencode: false,
          omp: false,
          dsh: true,
          pi: false,
          antigravity: false,
        },
      });
      await Promise.resolve();
    });

    const updatedButtons = Array.from(container.querySelectorAll('button')).filter(
      (b) => b.querySelector('svg.lucide-layout-grid') || b.querySelector('svg[aria-hidden="true"]'),
    );
    expect(updatedButtons).toHaveLength(3); // 全部 + codex + dsh
    expect(usageCalls[usageCalls.length - 1]).toEqual({ engine: undefined });
  });
});
