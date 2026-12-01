// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';
import { clearAntigravityPoolCache } from '@shared/antigravityPoolCache';

import { useI18nStore } from '../../i18n';
import { client } from '../../store/remoteStore';
import { haptics } from '../../services/haptics';
import { AntigravityAccounts } from './AntigravityAccounts';

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal<typeof import('../../rpc/client')>()),
);

const url = 'https://accounts.google.com/o/oauth2/auth?client_id=FAKE_CLIENT';
const FRESH_AT = Date.now();
const pool: AntigravityAccountPoolSnapshot = {
  activeSlot: 1,
  queriedAt: FRESH_AT,
  accounts: [
    {
      slot: 1, isolated: false, configured: true, status: 'ready', email: 'account1@example.com',
      quota: {
        queriedAt: FRESH_AT,
        windows: [
          { channel: 'gemini', window: 'weekly', remainingFraction: 0.985 },
          { channel: 'gemini', window: '5h', remainingFraction: 1 },
          { channel: 'thirdParty', window: 'weekly', remainingFraction: 1 },
          { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
        ],
      },
    },
    { slot: 2, isolated: true, status: 'auth-required', login: { status: 'waiting-for-code', authorizationUrl: url } },
    { slot: 3, isolated: true, status: 'unverified' },
    { slot: 4, isolated: true, status: 'restricted' },
  ],
};

const callMock = vi.spyOn(client, 'call');
const roots: Root[] = [];
beforeEach(() => {
  clearAntigravityPoolCache(client.call);
});
afterEach(async () => {
  clearAntigravityPoolCache(client.call);
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

async function click(container: HTMLElement, label: string, index = 0): Promise<void> {
  const buttons = [...container.querySelectorAll('button')].filter((button) => button.textContent?.trim() === label);
  expect(buttons[index]?.disabled).toBe(false);
  await act(async () => {
    buttons[index]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
  });
}

describe('AntigravityAccounts · 手机账号与登录', () => {
  it('设置卡显示双通道 5h/7d 紧凑额度、当前使用标识，并完成完整登录接线', async () => {
    useI18nStore.setState({ locale: 'zh' });
    callMock.mockImplementation(async () => pool);
    const hapticSpy = vi.spyOn(haptics, 'impact');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityAccounts />);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    // 账号池展示双通道紧凑剩余百分比（无进度条），重置倒计时引导至用量页。
    expect(container.textContent).toContain('账号池管理');
    expect(container.textContent).toContain('account1@example.com');
    expect(container.textContent).toContain('重置倒计时见「用量」页');
    expect(container.querySelectorAll('[role="progressbar"]')).toHaveLength(0);
    expect(container.textContent).toContain('Claude100%/100%');
    expect(container.textContent).toContain('Gemini100%/99%');
    expect(container.textContent).not.toContain('Argon');
    expect(container.textContent).not.toContain('98.5%');
    expect(container.textContent).not.toContain('Claude / GPT');

    // 当前账号：无边框 Check +「当前使用」状态文本（非按钮），且不出现旧文案与「当前账号」。
    const currentBadge = [...container.querySelectorAll('span')].find((el) => el.textContent === '当前使用');
    expect(currentBadge).toBeTruthy();
    expect(currentBadge?.parentElement?.querySelector('svg')).toBeTruthy();
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent?.includes('当前使用'))).toHaveLength(0);
    expect(container.textContent).not.toContain('当前账号');
    expect(container.textContent).not.toContain('新会话当前使用');
    expect(container.textContent).not.toContain('用于新会话');

    // 登录表单不平铺在列表行内；首行操作按钮为 h-7 + active:scale-[0.98]，抽屉辅助按钮保持 32px（h-8）。
    expect(container.querySelector('textarea')).toBeNull();
    const loginBtnsBefore = [...container.querySelectorAll('button')].filter((item) => item.textContent === '登录');
    expect(loginBtnsBefore.length).toBeGreaterThan(0);
    expect(loginBtnsBefore.every((button) => button.className.includes('h-7') && button.className.includes('active:scale-[0.98]'))).toBe(true);

    // 槽位角标与完整邮箱合并首行；不再展示「默认配置 / 独立配置目录 / 已登录」，仅非 ready 态展示语义状态行。
    const slot1Row = container.querySelector<HTMLElement>('[data-antigravity-slot="1"]')!;
    const slot1Badge = slot1Row.querySelector('[data-antigravity-slot-badge="1"]');
    expect(slot1Badge?.textContent).toBe('#1');
    expect(slot1Badge?.parentElement?.textContent).toContain('account1@example.com');
    expect(slot1Row.textContent).not.toContain('默认配置');
    expect(slot1Row.textContent).not.toContain('已登录');
    expect(container.textContent).not.toContain('默认配置');
    expect(container.textContent).not.toContain('独立配置目录');
    expect(container.textContent).not.toContain('已登录');

    const slot2Row = container.querySelector<HTMLElement>('[data-antigravity-slot="2"]')!;
    expect(slot2Row.querySelector('[data-antigravity-slot-badge]')).toBeNull();
    expect(slot2Row.textContent).toContain('#2');

    const restrictedStatus = [...container.querySelectorAll('div')].find((element) => element.textContent === '账号受限，自动切号链已熔断');
    expect(restrictedStatus).toBeTruthy();
    expect(restrictedStatus?.className).toContain('text-err');

    expect(client.call).not.toHaveBeenCalledWith('antigravity.accountSelect', { slot: 2 }, 60_000);
    await click(container, '继续登录', 0);
    expect(hapticSpy).toHaveBeenCalledWith('light');
    expect(client.call).not.toHaveBeenCalledWith('antigravity.accountLogin', { slot: 2 }, 60_000);

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.querySelector('textarea')?.value).toBe(url);
    for (const label of ['复制登录 URL', '提交登录', '取消登录']) {
      const button = [...dialog.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
      expect(button?.className).toContain('h-8');
    }

    const input = dialog.querySelector<HTMLInputElement>('input[placeholder*="localhost"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'http://localhost:8123/callback?code=FAKE_CODE&state=fake');
    await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
    await click(dialog, '提交登录');
    expect(client.call).toHaveBeenCalledWith('antigravity.accountAuthSubmit', { slot: 2, input: 'http://localhost:8123/callback?code=FAKE_CODE&state=fake' }, 60_000);
    await click(dialog, '取消登录');
    expect(client.call).toHaveBeenCalledWith('antigravity.accountLoginCancel', { slot: 2 }, 60_000);
    const selectButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent?.trim() === '切换');
    const loginButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent?.trim() === '登录');
    expect(selectButtons).toHaveLength(0);
    // 槽 2 为「继续登录」，「登录」按钮依次对应槽 3（unverified 禁用）与槽 4（restricted 可点）
    expect(loginButtons[0]?.disabled).toBe(true);
    expect(loginButtons[1]?.disabled).toBe(false);
  });

  it('点击「登录」立即展开抽屉并显示准备态，校验报错留驻抽屉且点遮罩不误关', async () => {
    useI18nStore.setState({ locale: 'zh' });
    let resolveLogin!: (snap: AntigravityAccountPoolSnapshot) => void;
    const unstartedPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: FRESH_AT,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'm1@example.com' },
        { slot: 2, isolated: true, configured: false, status: 'auth-required' },
      ],
    };
    const waitingPool: AntigravityAccountPoolSnapshot = {
      ...unstartedPool,
      accounts: [
        unstartedPool.accounts[0]!,
        { slot: 2, isolated: true, status: 'auth-required', login: { status: 'waiting-for-code', authorizationUrl: url } },
      ],
    };
    callMock.mockImplementation(async (method) => {
      if (method === 'antigravity.accountLogin') {
        return await new Promise<AntigravityAccountPoolSnapshot>((resolve) => { resolveLogin = resolve; });
      }
      if (method === 'antigravity.accountAuthSubmit') {
        throw new Error('回调地址格式不正确');
      }
      return unstartedPool;
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityAccounts />);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    await click(container, '登录', 0);
    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('正在启动 agy 并获取登录链接');
    expect(dialog.textContent).not.toContain('独立配置目录');

    // dismissable=false：点外层遮罩不会关掉登录抽屉
    const sheetOverlay = dialog.closest('.fixed');
    await act(async () => {
      sheetOverlay?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();

    await act(async () => {
      resolveLogin(waitingPool);
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(dialog.querySelector('textarea')?.value).toBe(url);

    const input = dialog.querySelector<HTMLInputElement>('input[placeholder*="localhost"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'bad-url');
    await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
    await click(dialog, '提交登录');
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('回调地址格式不正确');
  });

  it('已登录槽显示切换按钮并将退出登录收进更多菜单，未登录槽不显示切换', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const loggedInPool: AntigravityAccountPoolSnapshot = {
      ...pool,
      accounts: pool.accounts.map((account) => account.slot === 2
        ? {
            ...account,
            configured: true,
            status: 'ready',
            quota: {
              queriedAt: FRESH_AT,
              windows: [
                { channel: 'thirdParty', window: '5h', remainingFraction: 0.25 },
                { channel: 'thirdParty', window: 'weekly', remainingFraction: 0 },
                { channel: 'gemini', window: '5h', remainingFraction: 1 },
              ],
            },
          }
        : account.slot === 3
          ? { ...account, configured: false, status: 'auth-required' }
          : account),
    };
    const selectedPool: AntigravityAccountPoolSnapshot = {
      ...loggedInPool,
      activeSlot: 2,
    };
    const loggedOutPool: AntigravityAccountPoolSnapshot = {
      ...loggedInPool,
      accounts: loggedInPool.accounts.map((account) => account.slot === 2
        ? { slot: 2, isolated: true, configured: false, status: 'auth-required' }
        : account),
    };
    callMock.mockImplementation(async (method) => {
      if (method === 'antigravity.accountLogout') return loggedOutPool;
      if (method === 'antigravity.accountSelect') return selectedPool;
      return loggedInPool;
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityAccounts />);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    // 三档色阶：>30% text-ok、11–30% text-warn、<=10% text-err。
    const leafSpans = [...container.querySelectorAll('span')].filter((el) => el.childElementCount === 0);
    const pct25 = leafSpans.find((el) => el.textContent === '25%');
    const pct0 = leafSpans.find((el) => el.textContent === '0%');
    const pct100 = leafSpans.find((el) => el.textContent === '100%');
    expect(pct25?.className).toContain('text-warn');
    expect(pct0?.className).toContain('text-err');
    expect(pct100?.className).toContain('text-ok');

    const selectButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === '切换');
    expect(selectButtons).toHaveLength(1);
    const loginButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === '登录');
    expect(loginButtons).toHaveLength(2);

    await click(container, '切换');
    expect(client.call).toHaveBeenCalledWith('antigravity.accountSelect', { slot: 2 }, 60_000);

    // 退出登录默认收在更多菜单（⋯）中，展开后再触发原地二次确认。
    expect(document.body.textContent).not.toContain('退出登录');
    const moreBtn = container.querySelector<HTMLButtonElement>('button[aria-label="账号更多操作"]');
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      moreBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('退出登录');
    await click(document.body, '退出登录');
    expect(container.textContent).toContain('使用该账号的现有会话将无法继续');
    await click(container, '确认退出');
    expect(client.call).toHaveBeenCalledWith('antigravity.accountLogout', { slot: 2 }, 60_000);
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    });
    expect(document.body.textContent).not.toContain('退出登录');
    expect(container.querySelectorAll('button[aria-label="账号更多操作"]')).toHaveLength(0);
  });

  it('默认账号未登录或失效时仍保留登录入口', async () => {
    useI18nStore.setState({ locale: 'zh' });
    callMock.mockImplementation(async () => ({
      ...pool,
      accounts: pool.accounts.map((account) => account.slot === 1 || account.slot === 2 ? { ...account, configured: true, status: 'auth-required' as const } : account),
    }));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityAccounts />);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    await click(container, '登录', 0);
    expect(client.call).toHaveBeenCalledWith('antigravity.accountLogin', { slot: 1 }, 60_000);
  });

  it('非隔离平台（multiAccountSupported=false）收敛为默认单账号并隐藏多槽与切号按钮', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const winPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: false,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'win@example.com' },
        { slot: 2, isolated: true, configured: false, status: 'unverified' },
        { slot: 3, isolated: true, configured: false, status: 'unverified' },
        { slot: 4, isolated: true, configured: false, status: 'unverified' },
      ],
    };
    callMock.mockResolvedValue(winPool);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityAccounts />);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain('当前账号');
    expect(container.textContent).toContain('当前系统下 agy 共用系统凭据，仅支持默认账号');
    expect(container.textContent).toContain('win@example.com');
    expect(container.textContent).not.toContain('账号池管理');
    expect(container.textContent).not.toContain('#1');
    expect(container.textContent).not.toContain('#2');
    expect(container.textContent).not.toContain('未验证的独立账号');
    expect(container.textContent).not.toContain('切换');
    expect(container.textContent).not.toContain('当前使用');
    expect(container.textContent).not.toContain('退出登录');
    expect(container.querySelectorAll('button[aria-label="账号更多操作"]')).toHaveLength(0);
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '登录')).toHaveLength(0);

    callMock.mockResolvedValueOnce({
      ...winPool,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'unknown' },
        ...winPool.accounts.slice(1),
      ],
    });
    const refreshBtn = container.querySelector<HTMLButtonElement>('button[aria-label="刷新账号状态"]')!;
    await act(async () => {
      refreshBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('默认账号');
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '登录')).toHaveLength(0);

    callMock.mockResolvedValueOnce({
      ...winPool,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'restricted' },
        ...winPool.accounts.slice(1),
      ],
    });
    await act(async () => {
      refreshBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('默认账号');
    expect(container.textContent).toContain('账号受限，请检查账号状态或重新登录');
    expect(container.textContent).not.toContain('自动切号链已熔断');
    await click(container, '登录', 0);
    expect(client.call).toHaveBeenCalledWith('antigravity.accountLogin', { slot: 1 }, 60_000);
  });

  it('pool.refreshing 为 true 时显示加载态并定时轮询直至就绪', async () => {
    vi.useFakeTimers();
    try {
      useI18nStore.setState({ locale: 'zh' });
      callMock
        .mockResolvedValueOnce({
          activeSlot: 1,
          queriedAt: 1,
          refreshing: true,
          multiAccountSupported: false,
          accounts: [{ slot: 1, isolated: false, configured: true, status: 'unknown' }],
        })
        .mockResolvedValueOnce({
          activeSlot: 1,
          queriedAt: 2,
          refreshing: false,
          multiAccountSupported: false,
          accounts: [{ slot: 1, isolated: false, configured: true, status: 'ready', email: 'win@example.com' }],
        });
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      roots.push(root);
      await act(async () => {
        root.render(<AntigravityAccounts />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.textContent).toContain('加载中…');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(container.textContent).toContain('win@example.com');
      expect(container.textContent).not.toContain('加载中…');
      expect(container.textContent).not.toContain('已登录');
      expect(container.textContent).not.toContain('默认配置');
      expect(container.querySelectorAll('[data-antigravity-slot-badge]')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('支持动态添加/移除舰队槽位，单账号平台隐藏增删按钮', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const fleetPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'm1@example.com' },
        { slot: 2, isolated: true, configured: true, status: 'ready', email: 'm2@example.com' },
        { slot: 3, isolated: true, configured: false, status: 'auth-required' },
      ],
    };
    const addedPool: AntigravityAccountPoolSnapshot = {
      ...fleetPool,
      accounts: [...fleetPool.accounts, { slot: 4, isolated: true, configured: false, status: 'auth-required' }],
    };
    const afterRemove3: AntigravityAccountPoolSnapshot = {
      ...addedPool,
      accounts: addedPool.accounts.filter((a) => a.slot !== 3),
    };
    const afterRemove2: AntigravityAccountPoolSnapshot = {
      ...afterRemove3,
      accounts: afterRemove3.accounts.filter((a) => a.slot !== 2),
    };
    callMock.mockImplementation(async (method: string, params?: unknown) => {
      const slot = (params as { slot?: number } | undefined)?.slot;
      if (method === 'antigravity.accountsGet') return fleetPool;
      if (method === 'antigravity.accountAdd') return addedPool;
      if (method === 'antigravity.accountRemove' && slot === 3) return afterRemove3;
      if (method === 'antigravity.accountRemove' && slot === 2) return afterRemove2;
      return fleetPool;
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityAccounts />);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    // 模拟外层页面滚动容器：新增槽位后应滚动至可视区并脉冲高亮
    const outerScroller = document.createElement('div');
    const scrollToSpy = vi.fn();
    outerScroller.scrollTo = scrollToSpy;
    Object.defineProperty(outerScroller, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(outerScroller, 'clientHeight', { value: 600, configurable: true });
    vi.spyOn(outerScroller, 'getBoundingClientRect').mockReturnValue({
      top: 0, bottom: 600, left: 0, right: 400, width: 400, height: 600, x: 0, y: 0, toJSON: () => ({}),
    });
    const origGetComputedStyle = window.getComputedStyle;
    const computedStyleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (el === outerScroller) return { overflowY: 'auto' } as CSSStyleDeclaration;
      return origGetComputedStyle(el, pseudo);
    });
    container.parentElement?.insertBefore(outerScroller, container);
    outerScroller.appendChild(container);

    try {
      await click(container, '添加槽位');
      expect(callMock).toHaveBeenCalledWith('antigravity.accountAdd', {}, 60_000);
      expect(container.textContent).toContain('#4');
      const newRow = container.querySelector<HTMLElement>('[data-antigravity-slot="4"]')!;
      expect(newRow.className).toContain('search-flash');
      vi.spyOn(newRow, 'getBoundingClientRect').mockReturnValue({
        top: 720, bottom: 790, left: 0, right: 400, width: 400, height: 70, x: 0, y: 720, toJSON: () => ({}),
      });
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
      });
      expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth' }));
    } finally {
      computedStyleSpy.mockRestore();
    }

    const directRemove = container.querySelector<HTMLButtonElement>('button[aria-label="移除槽位"]');
    expect(directRemove).toBeTruthy();
    await act(async () => {
      directRemove?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(callMock).toHaveBeenCalledWith('antigravity.accountRemove', { slot: 3 }, 60_000);

    const moreBtn = container.querySelector<HTMLButtonElement>('button[aria-label="账号更多操作"]');
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      moreBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    await click(document.body, '移除槽位');
    expect(callMock).not.toHaveBeenCalledWith('antigravity.accountRemove', { slot: 2 }, 60_000);
    await click(container, '确认移除');
    expect(callMock).toHaveBeenCalledWith('antigravity.accountRemove', { slot: 2 }, 60_000);

    callMock.mockImplementation(async () => ({
      activeSlot: 1,
      multiAccountSupported: false,
      accounts: [{ slot: 1, isolated: false, configured: false, status: 'auth-required' }],
    }));
    const singleContainer = document.createElement('div');
    document.body.appendChild(singleContainer);
    const singleRoot = createRoot(singleContainer);
    roots.push(singleRoot);
    await act(async () => {
      singleRoot.render(<AntigravityAccounts />);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect([...singleContainer.querySelectorAll('button')].filter((b) => b.textContent?.includes('添加槽位'))).toHaveLength(0);
    expect(singleContainer.querySelectorAll('button[aria-label="移除槽位"]')).toHaveLength(0);
  });

  it('带旧邮箱的失效槽位发起登录后，未完成前不得显示「已登录，额度查询中…」或「切换」按钮', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const expiredPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'slot1@example.com' },
        { slot: 3, isolated: true, configured: true, status: 'auth-required', email: 'slot3@example.com' },
      ],
    };
    const waitingPool: AntigravityAccountPoolSnapshot = {
      ...expiredPool,
      accounts: [
        expiredPool.accounts[0]!,
        { slot: 3, isolated: true, configured: true, status: 'unknown', email: 'slot3@example.com', login: { status: 'waiting-for-code', authorizationUrl: url } },
      ],
    };
    const finishingPool: AntigravityAccountPoolSnapshot = {
      ...expiredPool,
      accounts: [
        expiredPool.accounts[0]!,
        { slot: 3, isolated: true, configured: true, status: 'auth-required', email: 'slot3@example.com', login: { status: 'finishing', authorizationUrl: url } },
      ],
    };
    callMock.mockImplementation(async (method) => {
      if (method === 'antigravity.accountLogin') return waitingPool;
      if (method === 'antigravity.accountAuthSubmit') return finishingPool;
      return expiredPool;
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityAccounts />);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    await click(container, '登录', 0);
    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(container.textContent).toContain('等待完成登录');
    expect(container.textContent).not.toContain('已登录，额度查询中');
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '切换')).toHaveLength(0);
    expect(container.querySelectorAll('button[aria-label="账号更多操作"]')).toHaveLength(0);

    const input = dialog.querySelector<HTMLInputElement>('input[placeholder*="localhost"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'http://localhost:1456/callback?code=FAKE_CODE');
    await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
    await click(dialog, '提交登录');
    expect(container.textContent).toContain('正在完成登录');
    expect(dialog.textContent).toContain('正在等待 agy 完成登录');
    expect(container.textContent).not.toContain('已登录，额度查询中');
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '切换')).toHaveLength(0);
  });

  it('24h staleQuota 状态行展示参考时间，单槽刷新只让目标槽旋转', async () => {
    useI18nStore.setState({ locale: 'zh' });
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
          email: 'm1@example.com',
          staleQuota: {
            queriedAt: staleAt,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.55 }],
          },
        },
        {
          slot: 2,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'm2@example.com',
          quota: {
            queriedAt: now,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.9 }],
          },
        },
      ],
    };
    callMock.mockImplementation(async (method, params) => {
      if (method === 'antigravity.accountRefresh') {
        const slot = (params as { slot: number }).slot;
        return { ...stalePool, refreshing: true, refreshingSlots: [slot] };
      }
      return stalePool;
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityAccounts />);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain('55%');
    expect(container.querySelector('[data-antigravity-slot="1"] [data-account-stale]')?.textContent).toBe('参考 · 2h');
    expect(container.querySelector('[data-antigravity-slot="1"]')?.textContent).not.toContain('已登录');

    const slotRefreshBtns = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="刷新此账号额度"]')];
    expect(slotRefreshBtns).toHaveLength(2);
    expect(slotRefreshBtns[0]!.disabled).toBe(false);
    expect(slotRefreshBtns[1]!.disabled).toBe(true);
    expect(slotRefreshBtns[1]!.querySelector('svg[aria-label="loading"]')).toBeTruthy();

    await act(async () => {
      slotRefreshBtns[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(client.call).toHaveBeenCalledWith('antigravity.accountRefresh', { slot: 1 }, 60_000);
  });

  it('refreshingScope 为 single 时顶部刷新按钮可点，为 all 时禁用防连点', async () => {
    useI18nStore.setState({ locale: 'zh' });
    callMock
      .mockResolvedValueOnce({
        activeSlot: 1,
        queriedAt: FRESH_AT,
        multiAccountSupported: true,
        refreshing: true,
        refreshingScope: 'single',
        refreshingSlots: [1],
        accounts: [{ slot: 1, isolated: false, configured: true, status: 'ready', email: 'm1@example.com' }],
      })
      .mockResolvedValue({
        activeSlot: 1,
        queriedAt: FRESH_AT,
        multiAccountSupported: true,
        refreshing: true,
        refreshingScope: 'all',
        refreshingSlots: [1],
        accounts: [{ slot: 1, isolated: false, configured: true, status: 'ready', email: 'm1@example.com' }],
      });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityAccounts />);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    const topBtn = container.querySelector<HTMLButtonElement>('button[aria-label="刷新账号状态"]');
    expect(topBtn?.disabled).toBe(false);

    await act(async () => {
      topBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(topBtn?.disabled).toBe(true);
  });

  it('error 态若仍保有 24h staleQuota，同时保留错误状态行与额度行参考时间', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const now = Date.now();
    const staleAt = now - 3 * 3_600_000;
    callMock.mockResolvedValue({
      activeSlot: 1,
      queriedAt: staleAt,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 6,
          isolated: true,
          configured: true,
          status: 'error',
          email: 'account@example.com',
          error: '额度接口超时',
          staleQuota: {
            queriedAt: staleAt,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.7 }],
          },
        },
      ],
    } satisfies AntigravityAccountPoolSnapshot);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityAccounts />);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    const row = container.querySelector<HTMLElement>('[data-antigravity-slot="6"]')!;
    expect(row.querySelector('[data-antigravity-slot-badge="6"]')?.textContent).toBe('#6');
    expect(row.textContent).toContain('account@example.com');
    expect(row.textContent).toContain('额度接口超时');
    expect(row.querySelector('[data-account-stale]')?.textContent).toBe('参考 · 3h');
  });

  it('最后一个槽位点击退出登录或移除槽位弹出原地确认框超出视窗时自动滚动定位', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const fleetPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: FRESH_AT,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'm1@example.com' },
        { slot: 2, isolated: true, configured: true, status: 'auth-required', email: 'm2@example.com' },
        { slot: 3, isolated: true, configured: true, status: 'ready', email: 'm3@example.com' },
      ],
    };
    callMock.mockResolvedValue(fleetPool);
    const scrollIntoViewSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => undefined);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityAccounts />);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    const outerScroller = document.createElement('div');
    const scrollToSpy = vi.fn();
    outerScroller.scrollTo = scrollToSpy;
    Object.defineProperty(outerScroller, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(outerScroller, 'clientHeight', { value: 600, configurable: true });
    outerScroller.scrollTop = 300;
    vi.spyOn(outerScroller, 'getBoundingClientRect').mockReturnValue({
      top: 0, bottom: 600, left: 0, right: 400, width: 400, height: 600, x: 0, y: 0, toJSON: () => ({}),
    });
    const origGetComputedStyle = window.getComputedStyle;
    const computedStyleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (el === outerScroller) return { overflowY: 'auto' } as CSSStyleDeclaration;
      return origGetComputedStyle(el, pseudo);
    });
    container.parentElement?.insertBefore(outerScroller, container);
    outerScroller.appendChild(container);

    try {
      // 1) 最后一个槽位（#3）点击更多 -> 退出登录：确认框落在视窗底边外时自动滚动进视野
      const lastMoreBtn = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="账号更多操作"]')].at(-1)!;
      await act(async () => {
        lastMoreBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });
      await click(document.body, '退出登录');
      const logoutConfirm = container.querySelector<HTMLElement>('[data-antigravity-confirm="logout-3"]')!;
      expect(logoutConfirm).toBeTruthy();
      vi.spyOn(logoutConfirm, 'getBoundingClientRect').mockReturnValue({
        top: 610, bottom: 730, left: 0, right: 400, width: 400, height: 120, x: 0, y: 610, toJSON: () => ({}),
      });
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
      });
      expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth' }));

      // 2) 确认框已在安全可视区内时（200..320），不触发多余滚动
      scrollToSpy.mockClear();
      const removeSlot2Btn = container.querySelector<HTMLButtonElement>('button[aria-label="移除槽位"]')!;
      await act(async () => {
        removeSlot2Btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });
      const removeConfirm2 = container.querySelector<HTMLElement>('[data-antigravity-confirm="remove-2"]')!;
      expect(removeConfirm2).toBeTruthy();
      vi.spyOn(removeConfirm2, 'getBoundingClientRect').mockReturnValue({
        top: 200, bottom: 320, left: 0, right: 400, width: 400, height: 120, x: 0, y: 200, toJSON: () => ({}),
      });
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
      });
      expect(scrollToSpy).not.toHaveBeenCalled();

      // 3) 最后一个槽位（#3）点击移除槽位且确认框超出视窗底边时同样自动滚动定位
      await act(async () => {
        lastMoreBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });
      await click(document.body, '移除槽位');
      const removeConfirm3 = container.querySelector<HTMLElement>('[data-antigravity-confirm="remove-3"]')!;
      expect(removeConfirm3).toBeTruthy();
      vi.spyOn(removeConfirm3, 'getBoundingClientRect').mockReturnValue({
        top: 620, bottom: 740, left: 0, right: 400, width: 400, height: 120, x: 0, y: 620, toJSON: () => ({}),
      });
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
      });
      expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth' }));
      expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    } finally {
      computedStyleSpy.mockRestore();
      scrollIntoViewSpy.mockRestore();
    }
  });
});
