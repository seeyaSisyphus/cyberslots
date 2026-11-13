/**
 * @vitest-environment jsdom
 *
 * 手机端用量页 Antigravity 账号池卡片：
 * - 仅渲染有真实 quota 的账号，标题用 `account.label`（「账号 N」），不拿 email 冒充；
 * - 三通道（Claude / GPT、Gemini、Gemini Argon）与 5h/weekly、百分比、倒计时同轴；
 * - 卡片刷新只调 `antigravity.accounts({ refresh: true })`，不复用整体统计刷新；
 * - 刷新失败保留旧快照并就地报错；初次失败也给出带错误信息的卡片而不是静默空白。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';
import type { PublicSettings, UsageStatsResult } from '../rpc/protocol';
import UsageStatsTab from './UsageStatsTab';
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

/** 账号 1 有三通道真实额度；账号 2 没有 `/usage` 数据 → 不应出卡。 */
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
            { channel: 'argon', window: 'weekly', remainingFraction: 0.9 },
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
    // 账号标题来自投影的 label（「账号 N」），且没有 quota 的账号 2 不出卡。
    expect(text).toContain('账号 1');
    expect(text).not.toContain('账号 2');
    expect(text).toContain('Antigravity');

    // 三通道徽标：thirdParty 归入 claude 后用 channelLabel 展示「Claude / GPT」。
    expect(text).toContain('Claude / GPT');
    expect(text).toContain('Gemini');
    expect(text).toContain('Gemini Argon');

    // 5h / weekly 窗口标签与百分比。
    expect(text).toContain('5小时');
    expect(text).toContain('7天');
    expect(text).toContain('100%');
    expect(text).toContain('25%');
    expect(text).toContain('50%');
    expect(text).toContain('80%');
    expect(text).toContain('90%');

    // 倒计时逐行同轴展示；argon 无 resetsAt 时不伪造倒计时。
    expect(text).toContain('恢复 5h30m');
    expect(text).toContain('恢复 4h0m');
    expect(text).toContain('恢复 3d2h');
    expect(text).toContain('恢复 6d0h');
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
  });
});
