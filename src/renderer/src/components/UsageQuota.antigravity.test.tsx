// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  antigravityAccountPoolToOmpQuota,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
} from '@shared/antigravity';
import type { OmpQuota } from '@shared/types';

import { OmpAccountsGrid, useAntigravityAccountPool } from './UsageQuota';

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
  return {
    activeSlot: 1,
    queriedAt: slot,
    accounts: [
      {
        slot,
        isolated: slot > 1,
        status: 'ready',
        quota: {
          queriedAt: slot,
          windows: [{ channel: 'gemini', window: 'weekly', remainingFraction }],
        },
      },
    ],
  };
}

describe('OmpAccountsGrid · Antigravity 账号标签与方案 A 水位网格', () => {
  it('优先用 label 展示，通道精简为 Claude/Gemini/Argon，右对齐无进度条且水位按 min(5h,7d)', async () => {
    const resetsAt = Date.now() + 2 * 3_600_000 + 5 * 60_000 + 30_000;
    const data: OmpQuota = {
      ok: true,
      queriedAt: 1,
      accounts: [
        {
          label: '账号 1',
          email: 'hidden@example.com',
          windows: [
            { channel: 'claude', channelLabel: 'Claude / GPT', windowId: '5h', windowLabel: '5h', remainingFraction: 1, resetsAt, status: 'ok' },
            { channel: 'claude', channelLabel: 'Claude / GPT', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 0.25, resetsAt: undefined, status: 'ok' },
            { channel: 'gemini', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 0.4, resetsAt: undefined, status: 'ok' },
            { channel: 'gemini-argon', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 0.65, resetsAt: undefined, status: 'ok' },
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
    expect(text).toContain('账号 1');
    expect(text).not.toContain('hidden@example.com');
    expect(text).toContain('Claude');
    expect(text).not.toContain('Claude / GPT');
    expect(text).toContain('Argon');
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
      { level: '65', tone: 'ok' },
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
      accounts: [{ label: '账号 2', windows: [], pending: true }],
    };
    const { container, root } = mount();
    await act(async () => root.render(<OmpAccountsGrid data={data} />));
    await flush();
    const text = container.textContent ?? '';
    expect(text).toContain('账号 2');
    expect(text).toContain('余量查询中');
  });

  it('合并计费池账号（argonInGemini: true）显示为 Gemini + Argon，不重复渲染独立 Argon 行', async () => {
    const mergedPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 8,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 8,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'merged@example.com',
          quota: {
            queriedAt: 1,
            argonInGemini: true,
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
    expect(text).toContain('merged@example.com');
    expect(text).toContain('Claude');
    expect(text).toContain('Gemini + Argon');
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
});

function Probe(): JSX.Element {
  const { pool, error, refresh } = useAntigravityAccountPool(true);
  const quota = pool
    ? antigravityAccountPoolToOmpQuota(pool, { slotLabel: (slot) => `账号 ${slot}` })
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
    expect(container.textContent).toContain('账号 1');
    expect(container.textContent).toContain('75%');

    const refreshButton = [...container.querySelectorAll('button')].find((b) => b.textContent === '刷新')!;
    await act(async () => {
      refreshButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(api.antigravityAccountsGet).toHaveBeenLastCalledWith(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('boom');
    // 旧快照不被清空，刷新失败不闪空
    expect(container.textContent).toContain('账号 1');
    expect(container.textContent).toContain('75%');

    await act(async () => {
      refreshButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('账号 2');
    expect(container.textContent).toContain('12%');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('首屏 refreshing 快照先出账号卡，轮询到后台刷新完成后补额度', async () => {
    const first: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 0,
      refreshing: true,
      accounts: [{ slot: 1, isolated: false, status: 'unknown', configured: true }],
    };
    const second = poolFor(1, 0.75);
    const api = {
      antigravityAccountsGet: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second),
    };
    Object.defineProperty(window, 'cyberslots', { value: api, configurable: true });

    const { container, root } = mount();
    await act(async () => root.render(<Probe />));
    await flush();
    expect(container.textContent).toContain('账号 1');
    expect(container.textContent).toContain('余量查询中');

    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 1_600));
    });
    expect(api.antigravityAccountsGet).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('75%');
  });
});
