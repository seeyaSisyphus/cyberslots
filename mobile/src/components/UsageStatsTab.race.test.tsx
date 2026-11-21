/**
 * @vitest-environment jsdom
 *
 * 用量页并发拉取仲裁（`reqEpochRef` / `quotaReqEpochRef`）回归。
 *
 * 事故形态：用户快速切范围/引擎，慢的首次 `usage.stats` 或 `usage.providerQuota`
 * 在新请求之后才回，旧数据把新筛选的结果盖掉；或旧请求的 error / finally 把新请求
 * 刚收尾的 loading 又打开、把页面刷成「加载失败」。本文件钉住「后发请求唯一可写」
 * 与「providerQuota 独立通道」两条出口。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderQuotaInfo, PublicSettings, UsageStatsResult } from '../rpc/protocol';
import { useI18nStore } from '../i18n';
import { client, useRemoteStore } from '../store/remoteStore';
import UsageStatsTab from './UsageStatsTab';

interface StatsParams {
  startTs: number;
  endTs: number;
  engine?: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stats(totalTokens: number): UsageStatsResult {
  return {
    bucketMs: 86_400_000,
    buckets: [],
    totals: {
      totalTokens,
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
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({
    connState: 'ready',
    settings: {
      language: 'zh',
      displayCurrency: 'usd',
      cnyRate: 7.2,
      engineOrder: ['claude'],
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

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

function buttonByText(text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === text,
  );
  expect(found, `button "${text}"`).toBeTruthy();
  return found!;
}

function refreshButton(): HTMLButtonElement {
  const found = [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
    button.textContent?.includes('刷新'),
  );
  expect(found).toBeTruthy();
  return found!;
}

describe('UsageStatsTab · 快速切换时的慢回包竞态', () => {
  it('范围切换：慢的首次 usage.stats / usage.providerQuota 后到，不覆盖新结果、不重开 loading/error', async () => {
    const statsRequests: Array<{ params: StatsParams; d: Deferred<UsageStatsResult> }> = [];
    const quotaRequest = deferred<ProviderQuotaInfo[]>();

    const callSpy = vi.spyOn(client, 'call').mockImplementation(((method: string, params?: unknown) => {
      if (method === 'usage.stats') {
        const d = deferred<UsageStatsResult>();
        statsRequests.push({ params: params as StatsParams, d });
        return d.promise;
      }
      if (method === 'usage.providerQuota') return quotaRequest.promise;
      if (method === 'engine.listAvailable') return Promise.resolve([{ id: 'claude', available: true }]);
      return Promise.resolve(undefined);
    }) as never);

    await renderTab();
    expect(statsRequests).toHaveLength(1);
    // 首次请求仍在途：首屏加载态。
    expect(host.textContent).toContain('正在加载用量统计');

    // 快速切到「近7天」：第二次请求发出并立即返回新结果。
    await act(async () => {
      buttonByText('近7天').click();
      await Promise.resolve();
    });
    expect(statsRequests).toHaveLength(2);
    const first = statsRequests[0]!;
    const second = statsRequests[1]!;
    expect(first.params.engine).toBeUndefined();
    expect(second.params.engine).toBeUndefined();
    expect(second.params.startTs).not.toBe(first.params.startTs);

    second.d.resolve(stats(67_890));
    await flush();
    expect(host.textContent).toContain('67,890');
    expect(host.textContent).not.toContain('12,345');
    expect(host.textContent).not.toContain('统计加载失败');
    expect(refreshButton().disabled).toBe(false);

    // 旧请求最后才回：整份作废，连 loading / error 也不得提交。
    first.d.resolve(stats(12_345));
    await flush();
    expect(host.textContent).toContain('67,890');
    expect(host.textContent).not.toContain('12,345');
    expect(host.textContent).not.toContain('正在加载用量统计');
    expect(host.textContent).not.toContain('统计加载失败');
    expect(refreshButton().disabled).toBe(false);

    // providerQuota 是独立通道：慢回包在统计新结果之后到达，只补余量，不动 stats。
    quotaRequest.resolve([
      {
        provider: 'deepseek',
        ok: true,
        balances: [{ currency: 'USD', amount: 12.34 }],
        queriedAt: Date.now(),
      },
    ]);
    await flush();
    expect(host.textContent).toContain('$12.34');
    expect(host.textContent).toContain('67,890');
    expect(callSpy).toHaveBeenCalledWith('usage.providerQuota', {}, 20_000);
  });

  it('引擎切换：慢的首次请求随后失败，不得把新引擎的成功结果刷成错误态', async () => {
    const statsRequests: Array<{ params: StatsParams; d: Deferred<UsageStatsResult> }> = [];

    vi.spyOn(client, 'call').mockImplementation(((method: string, params?: unknown) => {
      if (method === 'usage.stats') {
        const d = deferred<UsageStatsResult>();
        statsRequests.push({ params: params as StatsParams, d });
        return d.promise;
      }
      if (method === 'usage.providerQuota') return Promise.resolve([]);
      if (method === 'engine.listAvailable') return Promise.resolve([{ id: 'claude', available: true }]);
      return Promise.resolve(undefined);
    }) as never);

    await renderTab();
    expect(statsRequests).toHaveLength(1);

    const claudeChip = host.querySelector<HTMLButtonElement>('button[aria-label="Claude Code"]');
    expect(claudeChip).toBeTruthy();
    await act(async () => {
      claudeChip!.click();
      await Promise.resolve();
    });

    expect(statsRequests).toHaveLength(2);
    const second = statsRequests[1]!;
    expect(second.params.engine).toBe('claude');

    second.d.resolve(stats(98_765));
    await flush();
    expect(host.textContent).toContain('98,765');
    expect(refreshButton().disabled).toBe(false);

    // 旧引擎请求最后失败：不得提交 error（否则新结果被「加载失败」盖住）。
    statsRequests[0]!.d.reject(new Error('old engine request failed'));
    await flush();
    expect(host.textContent).toContain('98,765');
    expect(host.textContent).not.toContain('统计加载失败');
    expect(host.textContent).not.toContain('old engine request failed');
    expect(refreshButton().disabled).toBe(false);
  });
});
