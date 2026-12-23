// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  antigravityAccountPoolToOmpQuota,
  antigravityPoolQuotaSummary,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
} from '@shared/antigravity';
import type { OmpQuota, ProviderQuotaInfo, UsageStatsResult } from '@shared/types';

import { AntigravityFlyoutQuotaRow, FLYOUT_QUOTA_GRID_CLS, OmpAccountsGrid, UsageQuickButton, useAntigravityAccountPool } from './UsageQuota';
import { useRaceStore } from '../store/raceStore';

const roots: Root[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function mount(): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  return { container, root };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

function poolFor(slot: AntigravityAccountSlotId, remainingFraction: number): AntigravityAccountPoolSnapshot {
  const now = Date.now();
  return {
    activeSlot: 1,
    queriedAt: now,
    accounts: [
      {
        slot,
        isolated: slot > 1,
        status: 'ready',
        quota: {
          queriedAt: now,
          windows: [{ channel: 'gemini', window: 'weekly', remainingFraction }],
        },
      },
    ],
  };
}

describe('OmpAccountsGrid · Antigravity 账号标签与方案 A 水位网格', () => {
  it('优先用 label 展示，通道精简为 Claude/Gemini，右对齐无进度条且水位按 min(5h,7d)', async () => {
    const resetsAt = Date.now() + 2 * 3_600_000 + 5 * 60_000 + 30_000;
    const data: OmpQuota = {
      ok: true,
      queriedAt: 1,
      accounts: [
        {
          label: '#1',
          email: 'hidden@example.com',
          windows: [
            { channel: 'claude', channelLabel: 'Claude / GPT', windowId: '5h', windowLabel: '5h', remainingFraction: 1, resetsAt, status: 'ok' },
            { channel: 'claude', channelLabel: 'Claude / GPT', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 0.25, resetsAt: undefined, status: 'ok' },
            { channel: 'gemini', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 0.4, resetsAt: undefined, status: 'ok' },
          ],
        },
        {
          email: 'legacy@example.com',
          windows: [
            { channel: 'gemini', windowId: '5h', windowLabel: '5h', remainingFraction: 0, resetsAt: undefined, status: 'exhausted' },
          ],
        },
      ],
    };
    const { container, root } = mount();
    await act(async () => root.render(<OmpAccountsGrid data={data} />));
    await flush();

    const text = container.textContent ?? '';
    expect(text).toContain('#1');
    expect(text).not.toContain('hidden@example.com');
    expect(text).toContain('Claude');
    expect(text).not.toContain('Claude / GPT');
    expect(text).not.toContain('Argon');
    expect(text).not.toContain('Gemini Argon');
    expect(text).toContain('legacy@example.com');
    expect(text.match(/Gemini/g)?.length).toBeGreaterThanOrEqual(2);
    expect(text).toContain('100%');
    expect(text).toContain('25%');
    expect(text).toContain('0%');
    expect(text).toMatch(/恢复 \d+h\d+m/);

    // 3 列桌面网格外壳 + 卡内右对齐网格 + 无水平进度条
    const outerGrid = container.firstElementChild as HTMLElement;
    expect(outerGrid.className).toContain('lg:grid-cols-3');
    const innerGrids = [...container.querySelectorAll('.tabular-nums')];
    expect(innerGrids[0]?.className).toContain('grid-cols-[1fr_auto_auto_minmax(56px,auto)]');
    expect(innerGrids[1]?.className).toContain('grid-cols-[1fr_auto_auto]');
    const bars = [...container.querySelectorAll('[style]')].filter((el) => /^\d+%$/.test((el as HTMLElement).style.width));
    expect(bars).toEqual([]);

    // 水位按通道 min(5h, 7d) 绘制且双窗口通道跨行垂直居中（1 / span 2）
    const levels = [...container.querySelectorAll('svg[data-quota-level]')].map((el) => ({
      level: el.getAttribute('data-quota-level'),
      tone: el.getAttribute('data-quota-tone'),
    }));
    expect(levels).toEqual([
      { level: '25', tone: 'warn' },
      { level: '40', tone: 'ok' },
      { level: '0', tone: 'err' },
    ]);
    const claudeCell = [...container.querySelectorAll('span')].find((el) => el.textContent === 'Claude')?.parentElement;
    expect(claudeCell?.style.gridRow).toBe('1 / span 2');

    // 账号级三态健康圆点：账号 1 含 25% → warn；账号 2 全 0% → err
    const dots = [...container.querySelectorAll('[data-account-tone]')].map((el) => el.getAttribute('data-account-tone'));
    expect(dots).toEqual(['warn', 'err']);
  });

  it('pending 账号先出卡：显示账号名与查询中，不显示空额度', async () => {
    const data: OmpQuota = {
      ok: true,
      queriedAt: 1,
      accounts: [{ label: '#2', windows: [], pending: true }],
    };
    const { container, root } = mount();
    await act(async () => root.render(<OmpAccountsGrid data={data} />));
    await flush();
    const text = container.textContent ?? '';
    expect(text).toContain('#2');
    expect(text).toContain('余量查询中');
  });

  it('已合并 Argon 的账号统一显示为 Gemini，不再展示 Gemini + Argon', async () => {
    const now = Date.now();
    const mergedPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 8,
      queriedAt: now,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 8,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'merged@example.com',
          quota: {
            queriedAt: now,
            windows: [
              { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
              { channel: 'thirdParty', window: 'weekly', remainingFraction: 1 },
              { channel: 'gemini', window: '5h', remainingFraction: 0.99 },
              { channel: 'gemini', window: 'weekly', remainingFraction: 0.28 },
            ],
          },
        },
      ],
    };
    const data = antigravityAccountPoolToOmpQuota(mergedPool);
    const { container, root } = mount();
    await act(async () => root.render(<OmpAccountsGrid data={data} />));
    await flush();

    const text = container.textContent ?? '';
    expect(text).toContain('#8');
    expect(text).toContain('merged@example.com');
    expect(container.querySelector('[data-account-slot]')?.textContent).toBe('#8');
    expect(text).toContain('Claude');
    expect(text).toContain('Gemini');
    expect(text).not.toContain('Argon');
    expect(text).toContain('99%');
    expect(text).toContain('28%');
    const levels = [...container.querySelectorAll('svg[data-quota-level]')].map((el) => ({
      level: el.getAttribute('data-quota-level'),
      tone: el.getAttribute('data-quota-tone'),
    }));
    expect(levels).toEqual([
      { level: '100', tone: 'ok' },
      { level: '28', tone: 'warn' },
    ]);
  });

  it('多账号有邮箱时在卡头左侧前置 shrink-0 槽位徽标（含 pending 态）；无邮箱与单账号平台不重复显示', async () => {
    const now = Date.now();
    const multiPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: true,
      refreshing: true,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          email: 'alice.long@example.com',
          quota: { queriedAt: now, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.8 }] },
        },
        {
          slot: 2,
          isolated: true,
          configured: true,
          status: 'ready',
          quota: { queriedAt: now, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.6 }] },
        },
        {
          slot: 3,
          isolated: true,
          configured: true,
          status: 'unknown',
          email: 'pending3@example.com',
        },
      ],
    };
    const multiQuota = antigravityAccountPoolToOmpQuota(multiPool, { slotLabel: (s) => `#${s}`, now });
    const m1 = mount();
    await act(async () => m1.root.render(<OmpAccountsGrid data={multiQuota} />));
    await flush();

    const slotBadges = [...m1.container.querySelectorAll('[data-account-slot]')];
    expect(slotBadges.map((el) => el.textContent)).toEqual(['#1', '#3']);
    expect(slotBadges.every((el) => el.className.includes('shrink-0') && el.className.includes('rounded-md'))).toBe(true);
    expect(m1.container.textContent).toContain('alice.long@example.com');
    expect(m1.container.textContent).toContain('#2');
    expect(m1.container.textContent).toContain('pending3@example.com');
    // 无邮箱的 #2 只出现一次标题文本，不额外叠加徽标
    expect(m1.container.textContent?.match(/#2/g)).toHaveLength(1);

    const singlePool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: false,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          email: 'single@example.com',
          quota: { queriedAt: now, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.9 }] },
        },
      ],
    };
    const singleQuota = antigravityAccountPoolToOmpQuota(singlePool, { slotLabel: () => '默认账号', now });
    const m2 = mount();
    await act(async () => m2.root.render(<OmpAccountsGrid data={singleQuota} />));
    await flush();
    expect(m2.container.textContent).toContain('single@example.com');
    expect(m2.container.textContent).not.toContain('#1');
    expect(m2.container.textContent).not.toContain('默认账号');
    expect(m2.container.querySelectorAll('[data-account-slot]')).toHaveLength(0);
  });
});

function Probe(): JSX.Element {
  const { pool, error, refresh } = useAntigravityAccountPool(true);
  const quota = pool
    ? antigravityAccountPoolToOmpQuota(pool, { slotLabel: (slot) => `#${slot}` })
    : undefined;
  return (
    <div>
      <button type="button" onClick={() => refresh(true)}>刷新</button>
      {error && <div role="alert">{error}</div>}
      {quota && <OmpAccountsGrid data={quota} />}
    </div>
  );
}

describe('useAntigravityAccountPool', () => {
  it('刷新失败保留旧快照并就地返回错误，成功后更新快照', async () => {
    const first = poolFor(1, 0.75);
    const second = poolFor(2, 0.12);
    const api = {
      antigravityAccountsGet: vi
        .fn()
        .mockResolvedValueOnce(first)
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce(second),
    };
    Object.defineProperty(window, 'cyberslots', { value: api, configurable: true });

    const { container, root } = mount();
    await act(async () => root.render(<Probe />));
    await flush();
    expect(api.antigravityAccountsGet).toHaveBeenCalledWith(false);
    expect(container.textContent).toContain('#1');
    expect(container.textContent).toContain('75%');

    const refreshButton = [...container.querySelectorAll('button')].find((b) => b.textContent === '刷新')!;
    await act(async () => {
      refreshButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(api.antigravityAccountsGet).toHaveBeenLastCalledWith(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('boom');
    // 旧快照不被清空，刷新失败不闪空
    expect(container.textContent).toContain('#1');
    expect(container.textContent).toContain('75%');

    await act(async () => {
      refreshButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('#2');
    expect(container.textContent).toContain('12%');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('首屏 refreshing 快照先出账号卡（含 ready 暂缺额度），轮询到后台刷新完成后补额度', async () => {
    const first: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 0,
      multiAccountSupported: true,
      refreshing: true,
      accounts: [
        { slot: 1, isolated: false, status: 'unknown', configured: true },
        { slot: 2, isolated: true, status: 'ready', configured: true },
      ],
    };
    const second = poolFor(1, 0.75);
    const api = {
      antigravityAccountsGet: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second),
    };
    Object.defineProperty(window, 'cyberslots', { value: api, configurable: true });

    const { container, root } = mount();
    await act(async () => root.render(<Probe />));
    await flush();
    expect(container.textContent).toContain('#1');
    expect(container.textContent).toContain('#2');
    expect(container.textContent).toContain('余量查询中');

    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 1_600));
    });
    expect(api.antigravityAccountsGet).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('75%');
  });
});

describe('UsageQuickButton · 今日用量小窗接入 Antigravity 方案 B 三行同轴余量', () => {
  const MOCK_TODAY: UsageStatsResult = {
    bucketMs: 3_600_000,
    buckets: [],
    byEngine: [],
    byModel: [],
    totals: {
      totalTokens: 1_200_000,
      inputTokens: 1_000_000,
      outputTokens: 200_000,
      cachedTokens: 500_000,
      questions: 10,
      requests: 42,
      costUsd: 1.5,
      costPartial: false,
    },
  };

  it('悬浮弹出小窗：Antigravity 排在 Kimi 之后、DeepSeek 之前，三通道渲染电池水位 + 剩X% + 可用号数', async () => {
    const now = Date.now();
    const providerQuotas: ProviderQuotaInfo[] = [
      {
        provider: 'kimi',
        ok: true,
        queriedAt: now,
        tiers: [
          { name: 'five_hour', utilization: 10, resetsAt: now + 1_800_000 },
          { name: 'weekly', utilization: 95, resetsAt: now + 18 * 3_600_000 + 16 * 60_000 },
        ],
      },
      {
        provider: 'deepseek',
        ok: true,
        queriedAt: now,
        balances: [{ currency: 'CNY', amount: 812.5 }],
      },
    ];
    const pool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          quota: {
            queriedAt: now,
            windows: [
              { channel: 'thirdParty', window: '5h', remainingFraction: 0.8 },
              { channel: 'thirdParty', window: 'weekly', remainingFraction: 0.5 },
              { channel: 'gemini', window: 'weekly', remainingFraction: 0.9 },
            ],
          },
        },
        {
          slot: 2,
          isolated: true,
          configured: true,
          status: 'ready',
          quota: {
            queriedAt: now,
            windows: [
              { channel: 'thirdParty', window: 'weekly', remainingFraction: 0 },
              { channel: 'gemini', window: 'weekly', remainingFraction: 0.7 },
            ],
          },
        },
      ],
    };

    Object.defineProperty(window, 'cyberslots', {
      value: {
        usageStats: vi.fn().mockResolvedValue(MOCK_TODAY),
        providerQuota: vi.fn().mockResolvedValue(providerQuotas),
        antigravityAccountsGet: vi.fn().mockResolvedValue(pool),
      },
      configurable: true,
    });

    const { container, root } = mount();
    await act(async () => root.render(<UsageQuickButton />));

    const wrapper = container.firstElementChild as HTMLElement;
    await act(async () => {
      wrapper.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 280));
    });
    await flush();

    const text = container.textContent ?? '';
    expect(text).toContain('今日用量');
    const kimiIdx = text.indexOf('Kimi');
    const agyIdx = text.indexOf('Antigravity');
    const dsIdx = text.indexOf('DeepSeek');
    expect(kimiIdx).toBeGreaterThan(-1);
    expect(agyIdx).toBeGreaterThan(kimiIdx);
    expect(dsIdx).toBeGreaterThan(agyIdx);

    const agyRow = container.querySelector('[data-antigravity-flyout-quota]')!;
    expect(agyRow).not.toBeNull();
    const levels = [...agyRow.querySelectorAll('svg[data-quota-level]')].map((el) => ({
      level: el.getAttribute('data-quota-level'),
      tone: el.getAttribute('data-quota-tone'),
    }));
    // Claude: (50 + 0) / 2 = 25 (warn), Gemini: (90 + 70) / 2 = 80 (ok)
    expect(levels).toEqual([
      { level: '25', tone: 'warn' },
      { level: '80', tone: 'ok' },
    ]);

    const accounts = [...agyRow.querySelectorAll('[data-antigravity-accounts]')].map((el) => ({
      text: el.textContent,
      err: el.className.includes('text-err'),
    }));
    expect(accounts).toEqual([
      { text: '1/2', err: false },
      { text: '2/2', err: false },
    ]);
    expect(agyRow.textContent).toContain('剩25%');
    expect(agyRow.textContent).toContain('剩80%');

    // 对齐契约：Kimi 与 Antigravity 共享同一三列网格（含 gap-x-2 与 62px 尾列防两位数小时倒计时碰撞）且尾列右贴边缘，DeepSeek 余额行铺满右栏
    expect(text).toContain('剩5%');
    expect(text).toMatch(/18h1[56]m/);
    const channelRows = [...agyRow.querySelectorAll('[data-antigravity-channel]')];
    expect(channelRows.every((el) => el.className === FLYOUT_QUOTA_GRID_CLS)).toBe(true);
    expect(FLYOUT_QUOTA_GRID_CLS).toContain('grid-cols-[1fr_48px_62px]');
    expect(FLYOUT_QUOTA_GRID_CLS).toContain('gap-x-2');
    const sharedGridRows = [...container.querySelectorAll('.grid-cols-\\[1fr_48px_62px\\]')];
    expect(sharedGridRows.length).toBe(4); // 2 条 Kimi (5h/7d) + 2 条 Antigravity 通道同源共享网格
    expect(container.querySelector('.justify-between.gap-2')?.textContent).toContain('¥812.50');
  });

  it('单账号模式渲染恢复倒计时而非可用号比；无倒计时且无兄弟时间窗时收拢尾列右对齐；未装 agy 不渲染；纯 Antigravity 用户正常渲染', async () => {
    const now = Date.now();
    const singleSummary = antigravityPoolQuotaSummary(
      {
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
              windows: [
                { channel: 'thirdParty', window: '5h', remainingFraction: 0.9 },
                { channel: 'thirdParty', window: 'weekly', remainingFraction: 0.4, resetsAt: now + 2 * 3_600_000 + 600_000 },
                { channel: 'gemini', window: 'weekly', remainingFraction: 0.85 },
              ],
            },
          },
        ],
      },
      now,
    );

    const { container, root } = mount();
    await act(async () => root.render(<AntigravityFlyoutQuotaRow summary={singleSummary} />));
    await flush();
    expect(container.querySelector('[data-antigravity-accounts]')).toBeNull();
    expect(container.textContent).toContain('Claude');
    expect(container.textContent).toContain('Gemini');
    expect(container.textContent).not.toContain('Gemini+');
    expect(container.textContent).toContain('剩40%');
    expect(container.textContent).toMatch(/2h\d+m/);
    expect(container.querySelector('[data-antigravity-channel]')?.className).toBe(FLYOUT_QUOTA_GRID_CLS);

    // 单账号满额无倒计时且无兄弟时间窗行时收拢尾列，避免右侧留空；若有兄弟时间窗行则保三列对齐 %
    const fullSingle = antigravityPoolQuotaSummary(poolFor(1, 1), now);
    const fullSolo = mount();
    await act(async () => fullSolo.root.render(<AntigravityFlyoutQuotaRow summary={fullSingle} />));
    await flush();
    expect(fullSolo.container.querySelector('[data-antigravity-channel]')?.className).toContain('grid-cols-[1fr_auto]');

    const fullWithSibling = mount();
    await act(async () => fullWithSibling.root.render(<AntigravityFlyoutQuotaRow summary={fullSingle} hasSiblingTiers />));
    await flush();
    expect(fullWithSibling.container.querySelector('[data-antigravity-channel]')?.className).toBe(FLYOUT_QUOTA_GRID_CLS);

    // 未安装 agy（cliMissing: true 或 status: error 且无 quota）时小窗不渲染 Antigravity 行
    Object.defineProperty(window, 'cyberslots', {
      value: {
        usageStats: vi.fn().mockResolvedValue(MOCK_TODAY),
        providerQuota: vi.fn().mockResolvedValue([]),
        antigravityAccountsGet: vi.fn().mockResolvedValue({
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
              error: 'missing cli',
              staleQuota: { queriedAt: now - 3_600_000, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.5 }] },
            },
          ],
        } satisfies AntigravityAccountPoolSnapshot),
      },
      configurable: true,
    });

    const m2 = mount();
    await act(async () => m2.root.render(<UsageQuickButton />));
    await act(async () => {
      (m2.container.firstElementChild as HTMLElement).dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 280));
    });
    await flush();
    expect(m2.container.querySelector('[data-antigravity-flyout-quota]')).toBeNull();

    // 纯 Antigravity 用户（providerQuota = []）仍正常渲染 Antigravity 余量行
    Object.defineProperty(window, 'cyberslots', {
      value: {
        usageStats: vi.fn().mockResolvedValue(MOCK_TODAY),
        providerQuota: vi.fn().mockResolvedValue([]),
        antigravityAccountsGet: vi.fn().mockResolvedValue(poolFor(1, 0.65)),
      },
      configurable: true,
    });
    const m3 = mount();
    await act(async () => m3.root.render(<UsageQuickButton />));
    await act(async () => {
      (m3.container.firstElementChild as HTMLElement).dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 280));
    });
    await flush();
    expect(m3.container.querySelector('[data-antigravity-flyout-quota]')?.textContent).toContain('剩65%');
  });

  it('24h staleQuota 标记、单槽点击刷新与 onAntigravityAccountsUpdated 渐进推送同步', async () => {
    const now = Date.now();
    const staleAt = now - 2 * 3_600_000;
    const stalePool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: staleAt,
      multiAccountSupported: true,
      refreshing: true,
      refreshingSlots: [2],
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          staleQuota: {
            queriedAt: staleAt,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.42 }],
          },
        },
        {
          slot: 2,
          isolated: true,
          configured: true,
          status: 'ready',
          quota: {
            queriedAt: now,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.9 }],
          },
        },
      ],
    };

    const flyoutSummary = antigravityPoolQuotaSummary(stalePool, now);
    const fMount = mount();
    await act(async () => fMount.root.render(<AntigravityFlyoutQuotaRow summary={flyoutSummary} />));
    await flush();
    expect(fMount.container.querySelector('[data-antigravity-stale]')?.textContent).toContain('参考 · 2h');

    let pushListener: ((snap: AntigravityAccountPoolSnapshot) => void) | undefined;
    const onUpdated = vi.fn((cb: (snap: AntigravityAccountPoolSnapshot) => void) => {
      pushListener = cb;
      return () => {
        pushListener = undefined;
      };
    });
    const refreshSingle = vi.fn(async (slot: number) => ({
      ...stalePool,
      refreshing: true,
      refreshingSlots: [slot],
    }));
    const api = {
      antigravityAccountsGet: vi.fn().mockResolvedValue(stalePool),
      antigravityAccountRefresh: refreshSingle,
      onAntigravityAccountsUpdated: onUpdated,
    };
    Object.defineProperty(window, 'cyberslots', { value: api, configurable: true });

    function SingleSlotProbe(): JSX.Element {
      const { pool, refreshingSlot, refreshAccount } = useAntigravityAccountPool(true, 2);
      const quota = pool
        ? antigravityAccountPoolToOmpQuota(pool, { slotLabel: (s) => `#${s}`, now })
        : undefined;
      return quota ? (
        <OmpAccountsGrid data={quota} refreshingSlot={refreshingSlot} onRefreshSlot={refreshAccount} />
      ) : (
        <div />
      );
    }

    const gMount = mount();
    await act(async () => gMount.root.render(<SingleSlotProbe />));
    await flush();

    expect(api.antigravityAccountsGet).toHaveBeenCalledWith(false, 2);
    expect(gMount.container.querySelector('[data-account-stale]')?.textContent).toContain('参考 · 2h');
    const refreshBtns = [...gMount.container.querySelectorAll<HTMLButtonElement>('button[aria-label="刷新此账号额度"]')];
    expect(refreshBtns).toHaveLength(2);
    // 仅槽 2 在 refreshingSlots 中显示旋转，槽 1 可点击刷新
    expect(refreshBtns[0]!.disabled).toBe(false);
    expect(refreshBtns[1]!.disabled).toBe(true);
    expect(refreshBtns[1]!.querySelector('.brand-sparkle')).toBeTruthy();

    await act(async () => {
      refreshBtns[0]!.click();
      await Promise.resolve();
    });
    expect(refreshSingle).toHaveBeenCalledWith(1);

    // 收到主进程渐进推送后，无需等轮询即更新到最新实时额度并清除 stale 标记
    const freshPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: true,
      refreshing: false,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          quota: {
            queriedAt: now,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.88 }],
          },
        },
        stalePool.accounts[1]!,
      ],
    };
    await act(async () => {
      pushListener?.(freshPool);
      await Promise.resolve();
    });
    expect(gMount.container.textContent).toContain('88%');
    expect(gMount.container.querySelector('[data-account-stale]')).toBeNull();
  });

  it('UsageQuickButton：已打开的 hover 小窗在 openRace 切入赛马时立即收起', async () => {
    vi.useFakeTimers();
    const prevDesc = Object.getOwnPropertyDescriptor(window, 'cyberslots');
    try {
      Object.defineProperty(window, 'cyberslots', {
        configurable: true,
        value: {
          usageStats: vi.fn().mockResolvedValue({
            totals: { costUsd: 1.2, inputTokens: 10, outputTokens: 20, cachedInputTokens: 0, requests: 1 },
            byEngine: [],
          }),
          providerQuota: vi.fn().mockResolvedValue([]),
          antigravityAccountsGet: vi.fn().mockResolvedValue(null),
          raceGet: vi.fn().mockResolvedValue(null),
        },
      });
      useRaceStore.setState({ activeRaceId: null, setupOpen: false, tuneOpen: false });
      const { container, root } = mount();
      await act(async () => {
        root.render(<UsageQuickButton />);
      });
      const trigger = container.querySelector('button')!;
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        trigger.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
        vi.advanceTimersByTime(300);
      });
      expect(document.body.querySelector('.w-\\[292px\\]')).not.toBeNull();

      await act(async () => {
        useRaceStore.getState().openRace('r-usage-test');
      });
      // openRace 立刻触发退出（pop-out + pointer-events-none），动画结束后彻底卸载
      const leavingEl = document.body.querySelector('.w-\\[292px\\]');
      expect(leavingEl === null || leavingEl.className.includes('pop-out')).toBe(true);
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(document.body.querySelector('.w-\\[292px\\]')).toBeNull();
    } finally {
      if (prevDesc) Object.defineProperty(window, 'cyberslots', prevDesc);
      useRaceStore.setState({ activeRaceId: null });
      vi.useRealTimers();
    }
  });
});
