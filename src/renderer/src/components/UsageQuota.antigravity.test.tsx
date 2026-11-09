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

describe('OmpAccountsGrid · Antigravity 账号标签与通道展示名', () => {
  it('优先用 label 展示与作 key，channelLabel 覆盖通道徽标，缺省时回落旧行为', async () => {
    const resetsAt = Date.now() + 2 * 3_600_000 + 5 * 60_000;
    const data: OmpQuota = {
      ok: true,
      queriedAt: 1,
      accounts: [
        {
          label: '账号 1',
          email: 'hidden@example.com',
          windows: [
            { channel: 'claude', channelLabel: 'Claude / GPT', windowId: '5h', windowLabel: '5h', remainingFraction: 0.82, resetsAt, status: 'ok' },
            { channel: 'gemini', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 0.4, resetsAt: undefined, status: 'ok' },
            { channel: 'gemini-argon', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 0.65, resetsAt: undefined, status: 'ok' },
          ],
        },
        {
          email: 'legacy@example.com',
          windows: [
            { channel: 'gemini', windowId: '5h', windowLabel: '5h', remainingFraction: 0.12, resetsAt: undefined, status: 'ok' },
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
    expect(text).toContain('Claude / GPT');
    expect(text).toContain('Gemini Argon');
    expect(text).toContain('legacy@example.com');
    // 缺省 channelLabel 的旧数据仍走既有 Gemini 徽标（两个账号各一组）
    expect(text.match(/Gemini/g)?.length).toBeGreaterThanOrEqual(2);
    expect(text).toContain('82%');
    expect(text).toContain('12%');
    expect(text).toMatch(/\(\d+h\d+m\)/);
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
