/**
 * @vitest-environment jsdom
 *
 * 手机端用量页 Antigravity 账号池卡片：
 * - 仅渲染有真实 quota 的账号，标题用 `account.label`（「账号 N」），不拿 email 冒充；
 * - 三通道改为双通道（Claude / GPT、Gemini）与 5h/weekly、百分比、倒计时同轴；
 * - 卡片刷新只调 `antigravity.accounts({ refresh: true })`，不复用整体统计刷新；
 * - 刷新失败保留旧快照并就地报错；初次失败也给出带错误信息的卡片而不是静默空白。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';
import { antigravityAccountPoolToOmpQuota } from '@shared/antigravity';
import { writeAntigravityPoolCache } from '@shared/antigravityPoolCache';
import type { OmpAccountQuota, PublicSettings, UsageStatsResult } from '../rpc/protocol';
import UsageStatsTab, { OmpAccountRow } from './UsageStatsTab';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const EMPTY_STATS: UsageStatsResult = {
  bucketMs: 86_400_000,
  buckets: [],
  totals: {
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    requests: 0,
    questions: 0,
    costUsd: 0,
    costPartial: false,
  },
  byModel: [],
  byEngine: [],
};

const NOW = new Date('2026-11-09T08:00:00Z').getTime();

/** 账号 1 有双通道真实额度；账号 2 没有 `/usage` 数据 → 不应出卡。 */
function accountPool(base = NOW, gemini5h = 0.5): AntigravityAccountPoolSnapshot {
  return {
    activeSlot: 1,
    queriedAt: Date.now(),
    accounts: [
      {
        slot: 1,
        isolated: false,
        status: 'ready',
        quota: {
          queriedAt: Date.now(),
          windows: [
            { channel: 'gemini', window: '5h', remainingFraction: gemini5h, resetsAt: base + 5 * 3_600_000 + 30 * 60_000 + 30_000 },
            { channel: 'gemini', window: 'weekly', remainingFraction: 0.8, resetsAt: base + 3 * 86_400_000 + 2 * 3_600_000 + 30_000 },
            { channel: 'thirdParty', window: '5h', remainingFraction: 1, resetsAt: base + 4 * 3_600_000 + 30_000 },
            { channel: 'thirdParty', window: 'weekly', remainingFraction: 0.25, resetsAt: base + 6 * 86_400_000 + 30_000 },
          ],
        },
      },
      { slot: 2, isolated: true, status: 'ready' },
    ],
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  global.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver;
  localStorage.clear();
  vi.setSystemTime(NOW);
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({
    connState: 'ready',
    settings: {
      language: 'zh',
      displayCurrency: 'usd',
      cnyRate: 7.2,
      engineOrder: ['antigravity', 'omp'],
    } as unknown as PublicSettings,
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  vi.useRealTimers();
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

function refreshButton(): HTMLButtonElement {
  return host.querySelector('button[aria-label="刷新账号状态"]') as HTMLButtonElement;
}

describe('UsageStatsTab · Antigravity 账号池额度', () => {
  it('为有真实 quota 的账号出卡：账号标题、三通道、5h/weekly、百分比与倒计时', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'antigravity.accounts') return accountPool();
      return null;
    });

    await renderTab();

    const text = host.textContent ?? '';
    // 账号标题来自投影的 label（「账号 N」），无邮箱时不重复渲染槽位角标，没有 quota 的账号 2 不出卡。
    expect(text).toContain('账号 1');
    expect(text).not.toContain('账号 2');
    expect(host.querySelectorAll('[data-account-slot]')).toHaveLength(0);
    expect(text).toContain('Antigravity');

    // 双通道短名称：Claude / Gemini（不再堆叠冗余后缀），且每通道带 min(5h, 7d) 水位图。
    expect(text).toContain('Claude');
    expect(text).not.toContain('Claude / GPT');
    expect(text).toContain('Gemini');
    expect(text).not.toContain('Argon');
    expect(text).not.toContain('Gemini Argon');
    const levels = [...host.querySelectorAll('svg[data-quota-level]')].map((el) => ({
      level: el.getAttribute('data-quota-level'),
      tone: el.getAttribute('data-quota-tone'),
    }));
    expect(levels).toEqual([
      { level: '25', tone: 'warn' },
      { level: '50', tone: 'ok' },
    ]);

    // 5h / weekly 窗口标签与百分比。
    expect(text).toContain('5小时');
    expect(text).toContain('7天');
    expect(text).toContain('100%');
    expect(text).toContain('25%');
    expect(text).toContain('50%');
    expect(text).toContain('80%');

    // 倒计时逐行同轴展示。
    expect(text).toContain('恢复 5h30m');
    expect(text).toContain('恢复 4h0m');
    expect(text).toContain('恢复 3d2h');
    expect(text).toContain('恢复 6d0h');

    // 账号列表走 divide-y 一体化分组且不含百分比进度条
    const group = host.querySelector('.divide-y');
    expect(group).toBeTruthy();
    const bars = [...(group?.querySelectorAll('[style]') ?? [])].filter((el) => /^\d+%$/.test((el as HTMLElement).style.width));
    expect(bars).toEqual([]);
  });

  it('额度未返回时先显示账号卡与查询中，不阻塞其他内容', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'antigravity.accounts') {
        return {
          activeSlot: 1,
          queriedAt: 0,
          refreshing: true,
          accounts: [{ slot: 1, isolated: false, status: 'unknown', configured: true }],
        } satisfies AntigravityAccountPoolSnapshot;
      }
      return null;
    });

    await renderTab();

    expect(host.textContent).toContain('Antigravity');
    expect(host.textContent).toContain('账号 1');
    expect(host.textContent).toContain('额度查询中');
  });

  it('多账号刷新期间（含 ready 无额度占位与旧值保留）首屏齐出全部账号卡，不一个个蹦出', async () => {
    const fullQuota = accountPool(NOW, 0.72).accounts[0]!.quota!;
    const firstSnap: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: NOW,
      multiAccountSupported: true,
      refreshing: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'a1@example.com', quota: fullQuota },
        { slot: 2, isolated: true, configured: true, status: 'ready', email: 'a2@example.com' },
        { slot: 3, isolated: true, configured: true, status: 'unknown', email: 'a3@example.com' },
      ],
    };
    const finalSnap: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: NOW + 5000,
      multiAccountSupported: true,
      refreshing: false,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'a1@example.com', quota: fullQuota },
        { slot: 2, isolated: true, configured: true, status: 'ready', email: 'a2@example.com', quota: accountPool(NOW, 0.35).accounts[0]!.quota! },
        { slot: 3, isolated: true, configured: true, status: 'ready', email: 'a3@example.com', quota: accountPool(NOW, 0.91).accounts[0]!.quota! },
      ],
    };

    let accountCalls = 0;
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'antigravity.accounts') {
        accountCalls += 1;
        return accountCalls === 1 ? firstSnap : finalSnap;
      }
      return null;
    });

    await renderTab();

    // 首屏瞬间 3 个账号全部在位：均前置槽位微角标，1 号先显旧读数，2/3 号先出「额度查询中…」
    expect(host.textContent).toContain('a1@example.com');
    expect(host.textContent).toContain('a2@example.com');
    expect(host.textContent).toContain('a3@example.com');
    expect([...host.querySelectorAll('[data-account-slot]')].map((el) => el.textContent)).toEqual([
      '账号 1',
      '账号 2',
      '账号 3',
    ]);
    expect(host.textContent).toContain('72%');
    expect(host.textContent).toContain('额度查询中');

    // 1.5s 轮询拿回最终快照后原地补齐全部真实百分比
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 1_600));
    });
    expect(host.textContent).toContain('35%');
    expect(host.textContent).toContain('91%');
    expect(host.textContent).not.toContain('额度查询中');
  });

  it('刷新按钮只刷新账号池，刷新中显示 BrandSpinner 并保留旧快照', async () => {
    const calls: string[] = [];
    let resolveRefresh: ((snapshot: AntigravityAccountPoolSnapshot) => void) | undefined;
    let accountCalls = 0;

    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      calls.push(method);
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'antigravity.accounts') {
        accountCalls += 1;
        if (accountCalls === 1) return accountPool();
        return new Promise<AntigravityAccountPoolSnapshot>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return null;
    });

    await renderTab();
    expect(host.textContent).toContain('50%');
    const before = calls.length;

    await act(async () => {
      refreshButton().click();
      await Promise.resolve();
    });

    // 只有账号池 RPC 被重新调用，统计与其它额度不跟着刷新。
    expect(calls.slice(before)).toEqual(['antigravity.accounts']);
    expect(client.call).toHaveBeenCalledWith('antigravity.accounts', { refresh: true }, 60_000);
    expect(refreshButton().querySelector('svg[aria-label="loading"]')).toBeTruthy();
    // 刷新在途不清空旧快照。
    expect(host.textContent).toContain('账号 1');
    expect(host.textContent).toContain('50%');

    await act(async () => {
      resolveRefresh?.(accountPool(Date.now(), 0.4));
      await Promise.resolve();
    });

    expect(refreshButton().querySelector('svg[aria-label="loading"]')).toBeNull();
    expect(host.textContent).toContain('40%');
    expect(host.textContent).not.toContain('50%');
  });

  it('刷新失败时保留旧快照并就地显示错误', async () => {
    let accountCalls = 0;
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'antigravity.accounts') {
        accountCalls += 1;
        if (accountCalls === 1) return accountPool();
        throw new Error('host offline');
      }
      return null;
    });

    await renderTab();
    expect(host.textContent).toContain('50%');

    await act(async () => {
      refreshButton().click();
      await Promise.resolve();
    });

    expect(host.textContent).toContain('账号 1');
    expect(host.textContent).toContain('50%');
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('额度查询失败');
    expect(alert?.textContent).toContain('host offline');
  });

  it('单账号查询失败保留旧额度并显示账号级原因', async () => {
    const first = accountPool();
    let accountCalls = 0;
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'antigravity.accounts') {
        accountCalls += 1;
        if (accountCalls === 1) return first;
        return { ...first, accounts: [{ ...first.accounts[0]!, status: 'auth-required', error: 'quota timeout' }] };
      }
      return null;
    });

    await renderTab();
    await act(async () => {
      refreshButton().click();
      await Promise.resolve();
    });

    expect(host.textContent).toContain('50%');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('quota timeout');
  });

  it('已退出登录的未配置账号（configured === false）即使残留报错也不在手机端用量页显示', async () => {
    const pool = accountPool();
    pool.multiAccountSupported = true;
    pool.accounts.push({
      slot: 5,
      isolated: true,
      configured: false,
      status: 'error',
      error: 'authentication failed or timed out',
    });
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'antigravity.accounts') return pool;
      return null;
    });

    await renderTab();

    expect(host.textContent).toContain('账号 1');
    expect(host.textContent).not.toContain('账号 5');
    expect(host.textContent).not.toContain('authentication failed or timed out');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('未验证账号的能力说明不显示为查询失败', async () => {
    const pool = accountPool();
    pool.accounts.push({ slot: 3, isolated: true, status: 'unverified', error: 'shared OS credentials' });
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'antigravity.accounts') return pool;
      return null;
    });

    await renderTab();

    expect(host.textContent).toContain('50%');
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain('shared OS credentials');
  });

  it('初次加载失败时就地展示错误而不是静默空白', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'antigravity.accounts') throw new Error('account pool unavailable');
      return null;
    });

    await renderTab();

    expect(host.textContent).toContain('Antigravity');
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('额度查询失败');
    expect(alert?.textContent).toContain('account pool unavailable');
  });

  it('单账号平台无邮箱时显示「默认账号」并过滤隐匿槽位报错', async () => {
    const pool = accountPool();
    const singlePool: AntigravityAccountPoolSnapshot = {
      ...pool,
      multiAccountSupported: false,
      accounts: [
        { ...pool.accounts[0]!, email: undefined },
        { slot: 2, isolated: true, status: 'error', error: 'hidden slot error' },
      ],
    };
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'antigravity.accounts') return singlePool;
      return null;
    });

    await renderTab();

    expect(host.textContent).toContain('默认账号');
    expect(host.textContent).not.toContain('账号 1');
    expect(host.textContent).not.toContain('hidden slot error');
    expect(host.querySelectorAll('[data-account-slot]')).toHaveLength(0);
  });

  it('单账号平台有邮箱时只显示邮箱，不显示「账号 1」或「默认账号」槽位角标', async () => {
    const pool = accountPool();
    const singleWithEmail: AntigravityAccountPoolSnapshot = {
      ...pool,
      multiAccountSupported: false,
      accounts: [{ ...pool.accounts[0]!, email: 'win@example.com' }],
    };
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: Date.now() };
      if (method === 'antigravity.accounts') return singleWithEmail;
      return null;
    });

    await renderTab();

    expect(host.textContent).toContain('win@example.com');
    expect(host.textContent).not.toContain('账号 1');
    expect(host.textContent).not.toContain('默认账号');
    expect(host.querySelectorAll('[data-account-slot]')).toHaveLength(0);
  });

  it('去进度条与去胶囊框：右对齐共享网格（1fr 左栏 + 右侧数据列）+ 按通道 min 水位图与状态圆点语义', async () => {
    const base = NOW;
    const accounts: OmpAccountQuota[] = [
      {
        label: 'healthy@example.com',
        windows: [
          { channel: 'claude', channelLabel: 'Claude / GPT', windowId: '5h', windowLabel: '5h', remainingFraction: 1, resetsAt: base + 3_600_000, status: 'ok' },
          { channel: 'claude', channelLabel: 'Claude / GPT', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 0.48, resetsAt: base + 3 * 86_400_000, status: 'ok' },
          { channel: 'gemini', windowId: '5h', windowLabel: '5h', remainingFraction: 1, resetsAt: base + 3_600_000, status: 'ok' },
          { channel: 'gemini', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 0.25, resetsAt: base + 5 * 86_400_000, status: 'ok' },
        ],
      },
      {
        label: 'partial@example.com',
        windows: [
          { channel: 'claude', channelLabel: 'Claude / GPT', windowId: '5h', windowLabel: '5h', remainingFraction: 1, resetsAt: undefined, status: 'ok' },
          { channel: 'claude', channelLabel: 'Claude / GPT', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 0, resetsAt: undefined, status: 'exhausted' },
          { channel: 'gemini', windowId: '5h', windowLabel: '5h', remainingFraction: 0, resetsAt: undefined, status: 'exhausted' },
          { channel: 'gemini', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 0.71, resetsAt: undefined, status: 'ok' },
        ],
      },
      {
        label: 'empty@example.com',
        windows: [
          { channel: 'gemini', windowId: '5h', windowLabel: '5h', remainingFraction: 0, resetsAt: undefined, status: 'exhausted' },
        ],
      },
    ];

    await act(async () => {
      root.render(
        <div className="divide-y">
          {accounts.map((acc) => (
            <OmpAccountRow key={acc.label} account={acc} lang="zh" />
          ))}
        </div>,
      );
    });

    // 绝不渲染百分比进度条填充节点与带框胶囊
    const progressBars = [...host.querySelectorAll('[style]')].filter((el) => /^\d+%$/.test((el as HTMLElement).style.width));
    expect(progressBars).toEqual([]);
    expect(host.querySelector('.bg-amber-500\\/10')).toBeNull();

    // 左列 1fr 推开间距，右侧数据列与上方套餐余量同向贴右对齐
    const grids = [...host.querySelectorAll('.grid')];
    expect(grids[0]?.className).toContain('grid-cols-[1fr_auto_auto_minmax(60px,auto)]');
    expect(grids[1]?.className).toContain('grid-cols-[1fr_auto_auto]');

    // 水位图统一按通道内 min(5h, 7d) 计算，无分 5h 或 7d 归零一律见底告警
    const tanks = [...host.querySelectorAll('svg[data-quota-level]')].map((el) => ({
      level: el.getAttribute('data-quota-level'),
      tone: el.getAttribute('data-quota-tone'),
    }));
    expect(tanks).toEqual([
      { level: '48', tone: 'ok' },
      { level: '25', tone: 'warn' },
      { level: '0', tone: 'err' },
      { level: '0', tone: 'err' },
      { level: '0', tone: 'err' },
    ]);

    // 双窗口通道的水位图+通道名跨两行垂直居中（span 2）
    const claudeCell = [...host.querySelectorAll('div')].find(
      (el) => el.textContent === 'Claude' && (el as HTMLElement).style.gridRow === '1 / span 2',
    );
    expect(claudeCell).toBeTruthy();

    // 账号级状态点语义：全健康/非全零部分偏低→绿或琥珀、部分耗尽→琥珀、全部耗尽→红
    const statusDots = [...host.querySelectorAll('span.rounded-full')]
      .map((el) => (el as HTMLElement).style.background)
      .filter(Boolean);
    expect(statusDots).toEqual(['var(--warn)', 'var(--warn)', 'var(--err)']);
  });

  it('合并后的账号统一显示为 Gemini，不再渲染 Gemini + Argon 或独立 Argon 行', async () => {
    const mergedPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 8,
      queriedAt: NOW,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 8,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'merged@example.com',
          quota: {
            queriedAt: NOW,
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
    const projected = antigravityAccountPoolToOmpQuota(mergedPool);

    await act(async () => {
      root.render(
        <div className="divide-y">
          {projected.accounts.map((acc) => (
            <OmpAccountRow key={acc.label} account={acc} lang="zh" />
          ))}
        </div>,
      );
    });

    const text = host.textContent ?? '';
    expect(text).toContain('Account 8');
    expect(text).toContain('merged@example.com');
    expect(host.querySelector('[data-account-slot]')?.textContent).toBe('Account 8');
    expect(text).toContain('Claude');
    expect(text).toContain('Gemini');
    expect(text).not.toContain('Argon');
    expect(text).toContain('5小时');
    expect(text).toContain('7天');
    expect(text).toContain('99%');
    expect(text).toContain('28%');
    const tanks = [...host.querySelectorAll('svg[data-quota-level]')].map((el) => ({
      level: el.getAttribute('data-quota-level'),
      tone: el.getAttribute('data-quota-tone'),
    }));
    expect(tanks).toEqual([
      { level: '100', tone: 'ok' },
      { level: '28', tone: 'warn' },
    ]);
  });

  it('24h staleQuota 标记、单槽刷新与 antigravity.accountsUpdated 推送实时更新', async () => {
    const staleAt = NOW - 3 * 3_600_000;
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
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.35 }],
          },
        },
        {
          slot: 2,
          isolated: true,
          configured: true,
          status: 'ready',
          quota: {
            queriedAt: NOW,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.9 }],
          },
        },
      ],
    };

    const callSpy = vi.spyOn(client, 'call').mockImplementation(async (method, params) => {
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: NOW };
      if (method === 'antigravity.accounts') return stalePool;
      if (method === 'antigravity.accountRefresh') {
        const slot = (params as { slot: number }).slot;
        return { ...stalePool, refreshing: true, refreshingSlots: [slot] };
      }
      return null;
    });

    await renderTab();

    expect(host.querySelector('[data-account-stale]')?.textContent).toContain('参考 · 3h');
    const slotRefreshBtns = [...host.querySelectorAll<HTMLButtonElement>('button[aria-label="刷新此账号额度"]')];
    expect(slotRefreshBtns).toHaveLength(2);
    expect(slotRefreshBtns[0]!.disabled).toBe(false);
    expect(slotRefreshBtns[1]!.disabled).toBe(true);
    expect(slotRefreshBtns[1]!.querySelector('svg[aria-label="loading"]')).toBeTruthy();

    await act(async () => {
      slotRefreshBtns[0]!.click();
      await Promise.resolve();
    });
    expect(callSpy).toHaveBeenCalledWith('antigravity.accountRefresh', { slot: 1 }, 60_000);

    // 推送新快照后，立即消除 stale 标记并呈现实时额度
    await act(async () => {
      useRemoteStore.getState().handleEvent('antigravity.accountsUpdated', {
        activeSlot: 1,
        queriedAt: NOW,
        multiAccountSupported: true,
        refreshing: false,
        accounts: [
          {
            slot: 1,
            isolated: false,
            configured: true,
            status: 'ready',
            quota: {
              queriedAt: NOW,
              windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.95 }],
            },
          },
          stalePool.accounts[1]!,
        ],
      });
      await Promise.resolve();
    });
    expect(host.textContent).toContain('95%');
    expect(host.querySelector('[data-account-stale]')).toBeNull();
  });

  it('unpair() 调用 resetAntigravityPoolCache 清空存活组件快照且保留订阅以接收新主机推送', async () => {
    const initialPool: AntigravityAccountPoolSnapshot = {
      poolId: 'host-a',
      revision: 1,
      activeSlot: 1,
      queriedAt: NOW,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          email: 'old-host@example.com',
          quota: { queriedAt: NOW, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.42 }] },
        },
      ],
    };
    let currentRpcPool: AntigravityAccountPoolSnapshot = initialPool;
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: NOW };
      if (method === 'antigravity.accounts') return currentRpcPool;
      return null;
    });
    await renderTab();
    expect(host.textContent).toContain('old-host@example.com');
    expect(host.textContent).toContain('42%');

    // 解绑设备：存活组件应立即清空旧主机快照与设置
    currentRpcPool = { poolId: 'host-b', revision: 0, activeSlot: 1, queriedAt: NOW, multiAccountSupported: true, accounts: [] };
    await act(async () => {
      useRemoteStore.getState().unpair();
      await Promise.resolve();
    });
    expect(useRemoteStore.getState().settings).toBeNull();
    expect(host.textContent).not.toContain('old-host@example.com');
    expect(host.textContent).not.toContain('42%');

    // 重新连接新主机后（新主机下发 settings + accountsUpdated），存活组件无需重挂仍能实时收到新池推送
    await act(async () => {
      useRemoteStore.getState().handleEvent('settings.updated', {
        language: 'zh',
        displayCurrency: 'usd',
        cnyRate: 7.2,
        engineOrder: ['antigravity', 'omp'],
      });
      await Promise.resolve();
    });
    await act(async () => {
      useRemoteStore.getState().handleEvent('antigravity.accountsUpdated', {
        poolId: 'host-b',
        revision: 1,
        activeSlot: 1,
        queriedAt: NOW,
        multiAccountSupported: true,
        accounts: [
          {
            slot: 1,
            isolated: false,
            configured: true,
            status: 'ready',
            email: 'new-host@example.com',
            quota: { queriedAt: NOW, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.97 }] },
          },
        ],
      });
      await Promise.resolve();
    });
    expect(host.textContent).toContain('new-host@example.com');
    expect(host.textContent).toContain('97%');
  });

  it('未安装 agy（cliMissing: true）时手机端自动隐藏 Antigravity 模块，装好后按需自动展示', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'usage.stats') return EMPTY_STATS;
      if (method === 'usage.providerQuota') return [];
      if (method === 'usage.ompQuota') return { ok: false, accounts: [], queriedAt: NOW };
      if (method === 'antigravity.accounts') {
        return {
          poolId: 'host-missing',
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
              error: '未找到 agy（可能未安装或不在 PATH）',
            },
          ],
        } satisfies AntigravityAccountPoolSnapshot;
      }
      return null;
    });

    await renderTab();

    expect([...host.querySelectorAll('h2')].some((el) => el.textContent === 'Antigravity')).toBe(false);
    expect(host.textContent).not.toContain('未找到 agy');
    expect(host.querySelector('[role="alert"]')).toBeNull();

    // 主机安装好 agy 后写入共享池快照，手机端自动恢复展示 Antigravity 模块
    await act(async () => {
      writeAntigravityPoolCache(client.call, {
        poolId: 'host-missing',
        revision: 2,
        activeSlot: 1,
        queriedAt: NOW,
        multiAccountSupported: false,
        accounts: [
          {
            slot: 1,
            isolated: false,
            configured: true,
            status: 'ready',
            quota: {
              queriedAt: NOW,
              windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.64 }],
            },
          },
        ],
      });
      await Promise.resolve();
    });

    expect([...host.querySelectorAll('h2')].some((el) => el.textContent === 'Antigravity')).toBe(true);
    expect(host.textContent).toContain('64%');
  });
});
