// @vitest-environment jsdom
/**
 * 在线费率状态条 / 手动刷新入口回归。
 *
 * 锁四件事（都是「用户看得见的行为」）：
 *   1) 拉到过在线表 → 显示「更新于 N 天前 + 在线条数」；
 *   2) 从未拉到 → 出降级提示（只有内置表生效），不得假装是最新的；
 *   3) 上次失败 → 出失败摘要，且刷新按钮**仍然可用**（否则用户没有出路）；
 *   4) 点刷新 → 走 pricingRefresh（跳过 7 天节流的入口），成功后状态就地更新，
 *      并回调 onRefreshed 让面板重拉生效表（上游可能整批改价/新增型号）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PricingRefreshStatus } from '@shared/pricingRefresh';
import { useChatStore } from '../store/chatStore';
import { PricingRefreshBar } from './PricingRefreshBar';

let container: HTMLDivElement;
let root: Root;
let refreshMock: (() => Promise<PricingRefreshStatus>) | undefined;

/** 两天前拉过：应显示「更新于 2 天前」。 */
function fresh(): PricingRefreshStatus {
  return {
    updatedAt: Date.now() - 2 * 86_400_000,
    onlineCount: 304,
    refreshing: false,
    usable: true,
    refreshEveryMs: 7 * 24 * 3_600_000,
  };
}

/** 从未拉到（只有内置表）+ 上次失败摘要。 */
function never(): PricingRefreshStatus {
  return {
    updatedAt: 0,
    onlineCount: 0,
    refreshing: false,
    usable: false,
    refreshEveryMs: 7 * 24 * 3_600_000,
    lastError: 'offline',
  };
}

function mount(status: PricingRefreshStatus | (() => Promise<PricingRefreshStatus>), onRefreshed?: () => void): void {
  window.cyberslots = new Proxy(
    {
      pricingStatus: () => (typeof status === 'function' ? status() : Promise.resolve(status)),
      pricingRefresh: () => (refreshMock ? refreshMock() : Promise.resolve(status as PricingRefreshStatus)),
    } as unknown as typeof window.cyberslots,
    {
      get(target, prop) {
        if (prop in target) return (target as unknown as Record<string, unknown>)[prop as string];
        if (typeof prop === 'string' && !prop.startsWith('__')) return () => Promise.resolve(undefined);
        return undefined;
      },
    },
  );
  act(() => root.render(<PricingRefreshBar onRefreshed={onRefreshed} />));
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

function clickRefresh(): void {
  const btn = Array.from(container.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('刷新费率'));
  if (!btn) throw new Error('未找到「刷新费率」按钮');
  act(() => (btn as HTMLButtonElement).click());
}

beforeEach(() => {
  refreshMock = undefined;
  useChatStore.setState({ settings: { language: 'zh' } as never });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('在线费率状态条与手动刷新', () => {
  it('拉到过在线表 → 显示更新时刻与在线条数，不出降级提示', async () => {
    mount(fresh());
    await flush();
    const text = container.textContent ?? '';
    expect(text).toContain('在线费率');
    expect(text).toContain('更新于 2 天前');
    expect(text).toContain('304 条');
    expect(text).not.toContain('尚未拉到在线费率');
  });

  it('从未拉到 → 降级提示（只有内置表生效）+ 失败摘要，按钮仍可用', async () => {
    mount(never());
    await flush();
    const text = container.textContent ?? '';
    expect(text).toContain('尚未拉到在线费率');
    expect(text).toContain('上次刷新失败：offline');
    const btn = Array.from(container.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('刷新费率'));
    expect(btn, '失败时必须保留刷新入口').toBeTruthy();
    expect((btn as HTMLButtonElement).disabled).toBe(false);
  });

  it('点刷新 → 走 pricingRefresh（跳过节流），状态就地更新并回调重拉生效表', async () => {
    const onRefreshed = vi.fn();
    const refreshed: PricingRefreshStatus = { ...fresh(), updatedAt: Date.now(), onlineCount: 305 };
    refreshMock = () => Promise.resolve(refreshed);
    mount(never(), onRefreshed);
    await flush();
    clickRefresh();
    await flush();
    expect(onRefreshed).toHaveBeenCalledTimes(1);
    const text = container.textContent ?? '';
    expect(text).toContain('更新于 刚刚');
    expect(text).toContain('305 条');
  });
});
