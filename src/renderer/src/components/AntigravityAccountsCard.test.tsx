// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';

import * as clipboard from '../lib/clipboard';
import { useChatStore } from '../store/chatStore';
import { AntigravityAccountsCard } from './AntigravityAccountsCard';
import { AntigravityConfigCard } from './SettingsAntigravity';

const url = 'https://accounts.google.com/o/oauth2/auth?client_id=FAKE_CLIENT';
const secondUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=FAKE_SECOND';
const FRESH_AT = Date.now();
const pool: AntigravityAccountPoolSnapshot = {
  activeSlot: 1,
  queriedAt: FRESH_AT,
  accounts: [
    { slot: 1, isolated: false, configured: true, status: 'ready', email: 'account1@example.com', quota: { queriedAt: FRESH_AT, windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 0.5 }] } },
    { slot: 2, isolated: true, status: 'auth-required', login: { status: 'waiting-for-code', authorizationUrl: url } },
    { slot: 3, isolated: true, status: 'unverified' },
    { slot: 4, isolated: true, status: 'restricted' },
  ],
};

const roots: Root[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

type ApiMocks = {
  antigravityAccountsGet: ReturnType<typeof vi.fn>;
  antigravityAccountRefresh: ReturnType<typeof vi.fn>;
  antigravityAccountSelect: ReturnType<typeof vi.fn>;
  antigravityAccountLogin: ReturnType<typeof vi.fn>;
  antigravityAccountAuthSubmit: ReturnType<typeof vi.fn>;
  antigravityAccountLoginCancel: ReturnType<typeof vi.fn>;
  antigravityAccountLogout: ReturnType<typeof vi.fn>;
  antigravityAccountAdd: ReturnType<typeof vi.fn>;
  antigravityAccountRemove: ReturnType<typeof vi.fn>;
};

function mockApi(overrides: Partial<ApiMocks> = {}): ApiMocks {
  const api: ApiMocks = {
    antigravityAccountsGet: overrides.antigravityAccountsGet ?? vi.fn(async () => pool),
    antigravityAccountRefresh: overrides.antigravityAccountRefresh ?? vi.fn(async () => pool),
    antigravityAccountSelect: overrides.antigravityAccountSelect ?? vi.fn(async () => pool),
    antigravityAccountLogin: overrides.antigravityAccountLogin ?? vi.fn(async () => pool),
    antigravityAccountAuthSubmit: overrides.antigravityAccountAuthSubmit ?? vi.fn(async () => pool),
    antigravityAccountLoginCancel: overrides.antigravityAccountLoginCancel ?? vi.fn(async () => pool),
    antigravityAccountLogout: overrides.antigravityAccountLogout ?? vi.fn(async () => pool),
    antigravityAccountAdd: overrides.antigravityAccountAdd ?? vi.fn(async () => pool),
    antigravityAccountRemove: overrides.antigravityAccountRemove ?? vi.fn(async () => pool),
  };
  Object.defineProperty(window, 'cyberslots', { value: api, configurable: true });
  return api;
}

async function mount(): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<AntigravityAccountsCard />);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

async function click(container: HTMLElement, label: string, index = 0): Promise<void> {
  const buttons = [...container.querySelectorAll('button')].filter((button) => button.textContent?.trim() === label);
  expect(buttons[index]?.disabled).toBe(false);
  await act(async () => {
    buttons[index]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
  });
}

async function clickRefresh(container: HTMLElement): Promise<void> {
  const refreshBtn = container.querySelector<HTMLButtonElement>('button[aria-label="刷新账号状态"]');
  expect(refreshBtn?.disabled).toBe(false);
  await act(async () => {
    refreshBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
  });
}

async function pasteCallback(container: HTMLElement, value: string, index = 0): Promise<void> {
  const input = container.querySelectorAll<HTMLInputElement>('input[placeholder*="localhost"]')[index]!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
}

describe('AntigravityAccountsCard · 登录与账号操作', () => {
  it('登录在独立弹窗中打开，支持复制授权 URL、提交回调与显式取消登录', async () => {
    const api = mockApi();
    const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true);
    const container = await mount();

    // 列表行内不直接平铺表单；进行中槽位显示「继续登录」入口，点击后在视口居中弹窗打开。
    expect(container.querySelector('input[placeholder*="localhost"]')).toBeNull();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    await click(container, '继续登录', 0);

    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog).toBeTruthy();
    await click(dialog as HTMLElement, '复制登录 URL');
    expect(copy).toHaveBeenCalledWith(url);
    // 当前账号改为无边框 Check +「当前使用」标识（非按钮），且不再出现旧文案。
    expect(api.antigravityAccountSelect).not.toHaveBeenCalled();
    await pasteCallback(dialog as HTMLElement, 'http://127.0.0.1:8123/callback?code=FAKE_CODE');
    await click(dialog as HTMLElement, '提交登录');
    expect(api.antigravityAccountAuthSubmit).toHaveBeenCalledTimes(1);
    expect(api.antigravityAccountAuthSubmit).toHaveBeenCalledWith(2, 'http://127.0.0.1:8123/callback?code=FAKE_CODE');
    await click(dialog as HTMLElement, '取消登录');
    expect(api.antigravityAccountLoginCancel).toHaveBeenCalledWith(2);
    const selectButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent?.trim() === '切换');
    const loginButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent?.trim() === '登录');
    expect(selectButtons).toHaveLength(0);
    // 槽 2 处于继续登录态（取消 mock 仍保留原 pool），因此「登录」按钮依次对应槽 3（unverified 禁用）与槽 4（restricted 可点）
    expect(loginButtons[0]?.disabled).toBe(true);
    expect(loginButtons[1]?.disabled).toBe(false);
    expect([...container.querySelectorAll('button')].filter((button) => button.textContent?.includes('当前使用'))).toHaveLength(0);
    const currentBadge = [...container.querySelectorAll('span')].find((el) => el.textContent === '当前使用');
    expect(currentBadge).toBeTruthy();
    expect(currentBadge?.parentElement?.querySelector('svg')).toBeTruthy();
    expect(container.textContent).not.toContain('新会话当前使用');
    expect(container.textContent).not.toContain('用于新会话');
    // 账号池内直接展示双通道紧凑 5h/7d 剩余百分比（无进度条）；槽位角标与完整邮箱合并首行，去掉「默认配置 / 独立配置目录 / 已登录」。
    expect(container.textContent).toContain('账号池管理');
    expect(container.textContent).toContain('重置倒计时见「用量」页');
    const slot1Row = container.querySelector<HTMLElement>('[data-antigravity-slot="1"]')!;
    const slot1Badge = slot1Row.querySelector('[data-antigravity-slot-badge="1"]');
    expect(slot1Badge?.textContent).toBe('#1');
    expect(slot1Badge?.parentElement?.textContent).toContain('account1@example.com');
    const group = container.querySelector<HTMLElement>('[data-settings-group]')!;
    expect(group.textContent).not.toContain('默认配置');
    expect(group.textContent).not.toContain('独立配置目录');
    expect(group.textContent).not.toContain('已登录');
    const slot4Row = container.querySelector<HTMLElement>('[data-antigravity-slot="4"]')!;
    expect(slot4Row.querySelector('[data-antigravity-slot-badge]')).toBeNull();
    expect(slot4Row.textContent).toContain('账号受限，自动切号链已熔断');
    expect(container.querySelectorAll('[role="progressbar"]')).toHaveLength(0);
    expect(container.textContent).toContain('Gemini50%');
  });

  it('点击「登录」首帧立即弹窗显示准备中 loading；支持错误留驻与 ready 自动关闭', async () => {
    let resolveLogin!: (snap: AntigravityAccountPoolSnapshot) => void;
    const unstartedPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: FRESH_AT,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'account1@example.com' },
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
    const readyPool: AntigravityAccountPoolSnapshot = {
      ...unstartedPool,
      accounts: [
        unstartedPool.accounts[0]!,
        { slot: 2, isolated: true, configured: true, status: 'ready', email: 'slot2@example.com', login: { status: 'ready', authorizationUrl: url } },
      ],
    };
    const refreshedPool: AntigravityAccountPoolSnapshot = {
      ...unstartedPool,
      accounts: [
        unstartedPool.accounts[0]!,
        { slot: 2, isolated: true, status: 'auth-required' },
      ],
    };
    const api = mockApi({
      antigravityAccountsGet: vi.fn(async () => unstartedPool),
      antigravityAccountLogin: vi.fn(() => new Promise<AntigravityAccountPoolSnapshot>((resolve) => { resolveLogin = resolve; })),
      antigravityAccountAuthSubmit: vi.fn()
        .mockRejectedValueOnce(new Error('回调地址格式不正确'))
        .mockResolvedValueOnce(readyPool),
    });
    const container = await mount();

    // 点击「登录」在 RPC 尚未返回时就立刻弹出居中弹窗并展示准备提示
    await click(container, '登录', 0);
    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('正在启动 agy 并获取登录链接');
    expect(dialog.textContent).not.toContain('独立配置目录');
    expect(dialog.querySelector('.brand-sparkle')).toBeTruthy();

    // 点遮罩不能关闭带输入框/交互态的登录弹窗
    const backdrop = dialog.parentElement!;
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();

    // RPC 返回 URL 后切入输入回调码界面
    await act(async () => {
      resolveLogin(waitingPool);
      await Promise.resolve();
    });
    await flush();

    const urlInput = dialog.querySelector<HTMLInputElement>('input[readonly]');
    expect(urlInput?.value).toBe(url);
    const codeInput = dialog.querySelector<HTMLInputElement>('input[placeholder*="localhost"]')!;
    const cancelBtn = [...dialog.querySelectorAll('button')].find((button) => button.textContent === '取消登录')!;
    const submitBtn = [...dialog.querySelectorAll('button')].find((button) => button.textContent === '提交登录')!;
    expect(cancelBtn).toBeTruthy();
    expect(submitBtn).toBeTruthy();

    // 提交校验报错时保留弹窗与草稿，直接在弹窗内报错
    await pasteCallback(dialog, 'https://bad.example.com');
    await click(dialog, '提交登录');
    await flush();
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('回调地址格式不正确');
    expect(codeInput.value).toBe('https://bad.example.com');

    // 提交正确回调后达到 ready，弹窗关闭（动画退场后卸载）并清空草稿
    await pasteCallback(dialog, 'http://127.0.0.1:8123/callback?code=FAKE_CODE');
    await click(dialog, '提交登录');
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 260));
    });

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.querySelector('input[readonly]')).toBeNull();
    expect(document.body.querySelector('input[placeholder*="localhost"]')).toBeNull();
    expect(container.querySelector('[data-antigravity-slot="2"]')?.className).toContain('search-flash');

    // 登录槽已清空：后续快照不再带 login 时，不会重开登录弹窗
    api.antigravityAccountsGet.mockResolvedValue(refreshedPool);
    await clickRefresh(container);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it('首次加载失败只显示错误，不再同时保留永久 spinner', async () => {
    mockApi({ antigravityAccountsGet: vi.fn(async () => { throw new Error('账号池加载失败'); }) });
    const container = await mount();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('账号池加载失败');
    expect(container.querySelector('.brand-sparkle')).toBeNull();
  });

  it('多个登录槽各自的弹窗草稿互相隔离，关闭弹窗仅挂起不中断后台登录', async () => {
    const multiLoginPool: AntigravityAccountPoolSnapshot = {
      ...pool,
      accounts: pool.accounts.map((account) => account.slot === 4
        ? { ...account, login: { status: 'waiting-for-code', authorizationUrl: secondUrl } }
        : account),
    };
    const api = mockApi({ antigravityAccountsGet: vi.fn(async () => multiLoginPool) });
    const container = await mount();

    await click(container, '继续登录', 0);
    const dialog1 = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog1.querySelector<HTMLInputElement>('input[readonly]')?.value).toBe(url);
    await pasteCallback(dialog1, 'http://127.0.0.1:8123/callback?code=SLOT_TWO');

    // 点右上角关闭按钮只收起弹窗，不调用 cancelLogin
    const closeBtn = dialog1.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!;
    await act(async () => {
      closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 260));
    });
    expect(api.antigravityAccountLoginCancel).not.toHaveBeenCalled();

    // 打开槽 4 弹窗：草稿为空、URL 为 secondUrl
    await click(container, '继续登录', 1);
    const dialog2 = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog2.querySelector<HTMLInputElement>('input[readonly]')?.value).toBe(secondUrl);
    expect(dialog2.querySelector<HTMLInputElement>('input[placeholder*="localhost"]')?.value).toBe('');

    // 切回槽 2 弹窗：之前草稿仍保留
    await act(async () => {
      dialog2.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 260));
    });
    await click(container, '继续登录', 0);
    const dialogReopen = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialogReopen.querySelector<HTMLInputElement>('input[placeholder*="localhost"]')?.value).toBe('http://127.0.0.1:8123/callback?code=SLOT_TWO');
    expect(api.antigravityAccountAuthSubmit).not.toHaveBeenCalled();
  });

  it('已登录槽显示切换按钮并将退出登录收进更多菜单（支持 Esc 关闭与原地确认）；未登录槽不显示切换', async () => {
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
    const api = mockApi({
      antigravityAccountsGet: vi.fn(async () => loggedInPool),
      antigravityAccountSelect: vi.fn(async () => selectedPool),
      antigravityAccountLogout: vi.fn(async () => loggedOutPool),
    });
    const container = await mount();
    await flush();

    // 三档色阶：>30% text-ok、11–30% text-warn、<=10% text-err。
    const leafSpans = [...container.querySelectorAll('span')].filter((el) => el.childElementCount === 0);
    const pct25 = leafSpans.find((el) => el.textContent === '25%');
    const pct0 = leafSpans.find((el) => el.textContent === '0%');
    const pct100 = leafSpans.find((el) => el.textContent === '100%');
    expect(pct25?.className).toContain('text-warn');
    expect(pct0?.className).toContain('text-err');
    expect(pct100?.className).toContain('text-ok');

    const loginButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === '登录');
    // 只有未登录的槽 3、4 显示登录；默认槽 1 与已登录的槽 2 不再显示登录。
    expect(loginButtons).toHaveLength(2);
    const selectButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === '切换');
    // 已登录且非当前的槽 2 显示切换；未登录槽不显示该入口。
    expect(selectButtons).toHaveLength(1);
    expect(selectButtons[0]?.disabled).toBe(false);
    await click(container, '切换');
    expect(api.antigravityAccountSelect).toHaveBeenCalledWith(2);

    // 退出登录默认收在更多菜单（⋯）中，支持 Esc 收起。
    expect(document.body.textContent).not.toContain('退出登录');
    const moreBtn = container.querySelector<HTMLButtonElement>('button[aria-label="账号更多操作"]');
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      moreBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(moreBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(document.body.textContent).toContain('退出登录');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await Promise.resolve();
    });
    expect(moreBtn?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    });
    expect(document.body.textContent).not.toContain('退出登录');

    // 重新展开更多菜单后点击「退出登录」，原地弹出二次确认。
    await act(async () => {
      moreBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    await click(document.body, '退出登录');
    expect(container.textContent).toContain('使用该账号的现有会话将无法继续');
    const confirmLogoutBtn = [...container.querySelectorAll('button')].find((button) => button.textContent === '确认退出');
    expect(confirmLogoutBtn?.parentElement?.className).toContain('justify-end');
    await click(container, '确认退出');
    expect(api.antigravityAccountLogout).toHaveBeenCalledWith(2);
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    });
    expect(container.textContent).not.toContain('确认退出');
    expect(document.body.textContent).not.toContain('退出登录');
    expect(container.querySelectorAll('button[aria-label="账号更多操作"]')).toHaveLength(0);
  });

  it('默认账号未登录或失效时仍保留登录入口', async () => {
    const api = mockApi({
      antigravityAccountsGet: vi.fn(async () => ({
        ...pool,
        accounts: pool.accounts.map((account) => account.slot === 1 || account.slot === 2 ? { ...account, configured: true, status: 'auth-required' as const } : account),
      })),
    });
    const container = await mount();
    expect([...container.querySelectorAll('button')].filter((button) => button.textContent === '切换')).toHaveLength(0);
    await click(container, '登录', 0);
    expect(api.antigravityAccountLogin).toHaveBeenCalledWith(1);
  });

  it('非隔离平台（multiAccountSupported=false）收敛为默认单账号视图，不渲染未验证槽与选号按钮', async () => {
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
    const api = mockApi({ antigravityAccountsGet: vi.fn(async () => winPool) });
    const container = await mount();
    expect(container.textContent).toContain('当前账号');
    expect(container.textContent).toContain('当前系统下 agy 共用系统凭据');
    expect(container.textContent).toContain('win@example.com');
    expect(container.textContent).not.toContain('账号池管理');
    expect(container.textContent).not.toContain('默认配置');
    expect(container.textContent).not.toContain('已登录');
    expect(container.querySelectorAll('[data-antigravity-slot-badge]')).toHaveLength(0);
    expect(container.textContent).not.toContain('#1');
    expect(container.textContent).not.toContain('#2');
    expect(container.textContent).not.toContain('#3');
    expect(container.textContent).not.toContain('#4');
    expect(container.textContent).not.toContain('未验证的独立账号');
    expect(container.textContent).not.toContain('切换');
    expect(container.textContent).not.toContain('当前使用');
    expect(container.textContent).not.toContain('退出登录');
    expect(container.querySelectorAll('button[aria-label="账号更多操作"]')).toHaveLength(0);
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '登录')).toHaveLength(0);

    // unknown 冷启动状态不应闪出登录按钮；受限/未登录单账号文案也必须去掉多余槽位号与“自动切号链”。
    api.antigravityAccountsGet.mockResolvedValueOnce({
      ...winPool,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'unknown' },
        ...winPool.accounts.slice(1),
      ],
    });
    await clickRefresh(container);
    expect(container.textContent).toContain('默认账号');
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '登录')).toHaveLength(0);

    api.antigravityAccountsGet.mockResolvedValueOnce({
      ...winPool,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'restricted' },
        ...winPool.accounts.slice(1),
      ],
    });
    await clickRefresh(container);
    expect(container.textContent).toContain('默认账号');
    expect(container.textContent).toContain('账号受限，请检查账号状态或重新登录');
    expect(container.textContent).not.toContain('自动切号链已熔断');
    await click(container, '登录', 0);
    expect(api.antigravityAccountLogin).toHaveBeenCalledWith(1);
  });

  it('支持动态添加/移除舰队槽位，超过 6 个槽位启用滚动容器，单账号环境隐藏增删按钮', async () => {
    const fleetPool: AntigravityAccountPoolSnapshot = {
      ...pool,
      activeSlot: 1,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'slot1@example.com' },
        { slot: 2, isolated: true, configured: true, status: 'ready', email: 'slot2@example.com' },
        { slot: 3, isolated: true, configured: false, status: 'auth-required' },
        { slot: 4, isolated: true, configured: false, status: 'auth-required' },
        { slot: 5, isolated: true, configured: false, status: 'auth-required' },
        { slot: 6, isolated: true, configured: false, status: 'auth-required' },
        { slot: 7, isolated: true, configured: false, status: 'auth-required' },
      ],
    };
    const addedPool: AntigravityAccountPoolSnapshot = {
      ...fleetPool,
      accounts: [...fleetPool.accounts, { slot: 8, isolated: true, configured: false, status: 'auth-required' }],
    };
    const api = mockApi({
      antigravityAccountsGet: vi.fn(async () => fleetPool),
      antigravityAccountAdd: vi.fn(async () => addedPool),
      antigravityAccountRemove: vi.fn(async (slot: number) => ({
        ...addedPool,
        accounts: addedPool.accounts.filter((account) => account.slot !== slot),
      })),
    });
    const container = await mount();

    expect(container.querySelector('.max-h-\\[420px\\].overflow-y-auto')).toBeTruthy();

    const scrollGroup = container.querySelector('[data-settings-group]') as HTMLElement;
    const scrollToSpy = vi.fn();
    scrollGroup.scrollTo = scrollToSpy;
    Object.defineProperty(scrollGroup, 'scrollHeight', { value: 900, configurable: true });
    Object.defineProperty(scrollGroup, 'clientHeight', { value: 420, configurable: true });
    vi.spyOn(scrollGroup, 'getBoundingClientRect').mockReturnValue({
      top: 100, bottom: 520, left: 0, right: 500, width: 500, height: 420, x: 0, y: 100, toJSON: () => ({}),
    });
    const origGetComputedStyle = window.getComputedStyle;
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (el === scrollGroup) return { overflowY: 'auto' } as CSSStyleDeclaration;
      return origGetComputedStyle(el, pseudo);
    });

    await click(container, '添加槽位');
    expect(api.antigravityAccountAdd).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('#8');
    const newRow = container.querySelector<HTMLElement>('[data-antigravity-slot="8"]')!;
    expect(newRow.className).toContain('search-flash');
    vi.spyOn(newRow, 'getBoundingClientRect').mockReturnValue({
      top: 640, bottom: 700, left: 0, right: 500, width: 500, height: 60, x: 0, y: 640, toJSON: () => ({}),
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
    });
    expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth' }));

    // 未登录槽 3 直接点击移除按钮（无需二次确认）
    const directRemoveBtns = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="移除槽位"]')];
    expect(directRemoveBtns.length).toBeGreaterThanOrEqual(1);
    await act(async () => {
      directRemoveBtns[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(api.antigravityAccountRemove).toHaveBeenCalledWith(3);

    // 已登录槽 2 通过「更多」菜单（Portal 渲染于 document.body）进入内联确认后再移除
    const moreBtn = container.querySelector<HTMLButtonElement>('button[aria-label="账号更多操作"]');
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      moreBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    await click(document.body, '移除槽位');
    expect(api.antigravityAccountRemove).not.toHaveBeenCalledWith(2);
    expect(container.textContent).toContain('移除后将删除该槽位的独立配置目录与登录凭据');
    await click(container, '确认移除');
    expect(api.antigravityAccountRemove).toHaveBeenCalledWith(2);

    // 单账号平台隐藏「添加槽位」与「移除槽位」
    const singlePool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: false,
      accounts: [{ slot: 1, isolated: false, configured: false, status: 'auth-required' }],
    };
    mockApi({ antigravityAccountsGet: vi.fn(async () => singlePool) });
    const singleContainer = await mount();
    expect([...singleContainer.querySelectorAll('button')].filter((b) => b.textContent?.includes('添加槽位'))).toHaveLength(0);
    expect(singleContainer.querySelectorAll('button[aria-label="移除槽位"]')).toHaveLength(0);
  });

  it('带旧邮箱的失效槽位发起登录后，未完成前不得显示「已登录，额度查询中…」或「切换」按钮', async () => {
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
        // 即使后端或远端快照带上 status='unknown' + 旧邮箱，只要 login 在途也绝不能误报已登录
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
    const postLoginVerifyingPool: AntigravityAccountPoolSnapshot = {
      ...expiredPool,
      accounts: [
        expiredPool.accounts[0]!,
        { slot: 3, isolated: true, configured: true, status: 'unknown', email: 'slot3@example.com' },
      ],
    };
    const api = mockApi({
      antigravityAccountsGet: vi.fn(async () => expiredPool),
      antigravityAccountLogin: vi.fn(async () => waitingPool),
      antigravityAccountAuthSubmit: vi.fn(async () => finishingPool),
    });
    const container = await mount();
    expect(container.textContent).toContain('未登录或登录已失效');
    expect(container.textContent).not.toContain('已登录，额度查询中');

    await click(container, '登录', 0);
    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(container.textContent).toContain('等待完成登录');
    expect(container.textContent).not.toContain('已登录，额度查询中');
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '切换')).toHaveLength(0);
    expect(container.querySelectorAll('button[aria-label="账号更多操作"]')).toHaveLength(0);

    await pasteCallback(dialog, 'http://localhost:1456/callback?code=FAKE_CODE');
    await click(dialog, '提交登录');
    expect(container.textContent).toContain('正在完成登录');
    expect(dialog.textContent).toContain('正在等待 agy 完成登录');
    expect(container.textContent).not.toContain('已登录，额度查询中');
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '切换')).toHaveLength(0);

    // 真正完成 OAuth 登录并开始查询额度时，弹窗关闭且列表显示「已登录，额度查询中…」
    api.antigravityAccountsGet.mockResolvedValueOnce(postLoginVerifyingPool);
    await clickRefresh(container);
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 260));
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toContain('已登录，额度查询中');
  });

  it('24h staleQuota 状态行展示参考时间，单槽刷新只让对应槽旋转', async () => {
    const now = Date.now();
    const staleAt = now - 3 * 3_600_000;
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
          email: 's1@example.com',
          staleQuota: {
            queriedAt: staleAt,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.65 }],
          },
        },
        {
          slot: 2,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 's2@example.com',
          quota: {
            queriedAt: now,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.9 }],
          },
        },
      ],
    };
    const api = mockApi({
      antigravityAccountsGet: vi.fn(async () => stalePool),
      antigravityAccountRefresh: vi.fn(async (slot: number) => ({
        ...stalePool,
        refreshing: true,
        refreshingSlots: [slot],
      })),
    });
    const container = await mount();
    await flush();

    expect(container.textContent).toContain('65%');
    expect(container.querySelector('[data-antigravity-slot="1"] [data-account-stale]')?.textContent).toBe('参考 · 3h');
    expect(container.querySelector('[data-antigravity-slot="1"]')?.textContent).not.toContain('已登录');

    const slotRefreshBtns = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="刷新此账号额度"]')];
    expect(slotRefreshBtns).toHaveLength(2);
    expect(slotRefreshBtns[0]!.disabled).toBe(false);
    expect(slotRefreshBtns[1]!.disabled).toBe(true);
    expect(slotRefreshBtns[1]!.querySelector('.brand-sparkle')).toBeTruthy();

    await act(async () => {
      slotRefreshBtns[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(api.antigravityAccountRefresh).toHaveBeenCalledWith(1);
  });

  it('refreshingScope 为 single 时顶部「全部刷新」按钮保持可点，为 all 时禁用防连点', async () => {
    const basePool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: FRESH_AT,
      multiAccountSupported: true,
      refreshing: true,
      refreshingScope: 'single',
      refreshingSlots: [1],
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 's1@example.com' },
      ],
    };
    let onUpdated: ((snap: AntigravityAccountPoolSnapshot) => void) | undefined;
    mockApi({
      antigravityAccountsGet: vi.fn(async () => basePool),
    });
    Object.defineProperty(window.cyberslots, 'onAntigravityAccountsUpdated', {
      value: (cb: (snap: AntigravityAccountPoolSnapshot) => void) => {
        onUpdated = cb;
        return () => {
          onUpdated = undefined;
        };
      },
      configurable: true,
    });
    const container = await mount();
    await flush();

    const topBtn = container.querySelector<HTMLButtonElement>('button[aria-label="刷新账号状态"]');
    expect(topBtn).toBeTruthy();
    expect(topBtn?.disabled).toBe(false);

    await act(async () => {
      onUpdated?.({ ...basePool, refreshingScope: 'all' });
      await Promise.resolve();
    });
    expect(topBtn?.disabled).toBe(true);
  });

  it('error 态若仍保有 24h staleQuota，同时保留错误状态行与额度行参考时间', async () => {
    const now = Date.now();
    const staleAt = now - 4 * 3_600_000;
    mockApi({
      antigravityAccountsGet: vi.fn(async () => ({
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
      })),
    });
    const container = await mount();
    await flush();

    const row = container.querySelector<HTMLElement>('[data-antigravity-slot="6"]')!;
    expect(row.querySelector('[data-antigravity-slot-badge="6"]')?.textContent).toBe('#6');
    expect(row.textContent).toContain('account@example.com');
    expect(row.textContent).toContain('额度接口超时');
    expect(row.querySelector('[data-account-stale]')?.textContent).toBe('参考 · 4h');
  });

  it('最后一个槽位点击退出登录或移除槽位弹出原地确认框超出视窗时自动滚动定位，已在可视区内不乱滚', async () => {
    const scrollPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: FRESH_AT,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 's1@example.com' },
        { slot: 2, isolated: true, configured: true, status: 'ready', email: 's2@example.com' },
        { slot: 3, isolated: true, configured: false, status: 'auth-required' },
        { slot: 4, isolated: true, configured: false, status: 'auth-required' },
        { slot: 5, isolated: true, configured: false, status: 'auth-required' },
        { slot: 6, isolated: true, configured: true, status: 'auth-required', email: 's6@example.com' },
        { slot: 7, isolated: true, configured: true, status: 'ready', email: 's7@example.com' },
      ],
    };
    mockApi({ antigravityAccountsGet: vi.fn(async () => scrollPool) });
    const scrollIntoViewSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => undefined);
    const container = await mount();
    await flush();

    const scrollGroup = container.querySelector('[data-settings-group]') as HTMLElement;
    const outerScroller = document.createElement('div');
    const groupScrollTo = vi.fn();
    const outerScrollTo = vi.fn();
    scrollGroup.scrollTo = groupScrollTo;
    outerScroller.scrollTo = outerScrollTo;
    Object.defineProperty(scrollGroup, 'scrollHeight', { value: 988, configurable: true });
    Object.defineProperty(scrollGroup, 'clientHeight', { value: 420, configurable: true });
    scrollGroup.scrollTop = 480;
    Object.defineProperty(outerScroller, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(outerScroller, 'clientHeight', { value: 600, configurable: true });
    outerScroller.scrollTop = 0;

    vi.spyOn(scrollGroup, 'getBoundingClientRect').mockReturnValue({
      top: 100, bottom: 520, left: 0, right: 500, width: 500, height: 420, x: 0, y: 100, toJSON: () => ({}),
    });
    vi.spyOn(outerScroller, 'getBoundingClientRect').mockReturnValue({
      top: 40, bottom: 640, left: 0, right: 800, width: 800, height: 600, x: 0, y: 40, toJSON: () => ({}),
    });
    const origGetComputedStyle = window.getComputedStyle;
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (el === scrollGroup || el === outerScroller) return { overflowY: 'auto' } as CSSStyleDeclaration;
      return origGetComputedStyle(el, pseudo);
    });
    container.parentElement?.insertBefore(outerScroller, container);
    outerScroller.appendChild(container);

    // 1) 最后一个槽位（#7）点更多 -> 退出登录：确认框落在列表底边外（520..600），列表容器自动滚到底以显露确认框
    const moreBtns = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="账号更多操作"]')];
    const lastMoreBtn = moreBtns.at(-1)!;
    await act(async () => {
      lastMoreBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    await click(document.body, '退出登录');

    const logoutConfirm = container.querySelector<HTMLElement>('[data-antigravity-confirm="logout-7"]')!;
    expect(logoutConfirm).toBeTruthy();
    vi.spyOn(logoutConfirm, 'getBoundingClientRect').mockReturnValue({
      top: 520, bottom: 600, left: 0, right: 500, width: 500, height: 80, x: 0, y: 520, toJSON: () => ({}),
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
    });
    expect(groupScrollTo).toHaveBeenCalledWith({ top: 568, behavior: 'smooth' });
    expect(outerScrollTo).not.toHaveBeenCalled();

    // 2) 若确认框已在容器安全可视区内（200..280），再次触发移除确认时不得多余滚动
    groupScrollTo.mockClear();
    const removeSlot6Btn = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="移除槽位"]')].at(-1)!;
    await act(async () => {
      removeSlot6Btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    const removeConfirm6 = container.querySelector<HTMLElement>('[data-antigravity-confirm="remove-6"]')!;
    expect(removeConfirm6).toBeTruthy();
    vi.spyOn(removeConfirm6, 'getBoundingClientRect').mockReturnValue({
      top: 200, bottom: 280, left: 0, right: 500, width: 500, height: 80, x: 0, y: 200, toJSON: () => ({}),
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
    });
    expect(groupScrollTo).not.toHaveBeenCalled();
    expect(outerScrollTo).not.toHaveBeenCalled();

    // 3) 通过更多菜单触发最后一个槽位（#7）移除确认且同时超出内层与外层视口时，两层容器联动抵扣滚动
    await act(async () => {
      lastMoreBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    await click(document.body, '移除槽位');
    const removeConfirm7 = container.querySelector<HTMLElement>('[data-antigravity-confirm="remove-7"]')!;
    expect(removeConfirm7).toBeTruthy();
    vi.spyOn(removeConfirm7, 'getBoundingClientRect').mockReturnValue({
      top: 660, bottom: 740, left: 0, right: 500, width: 500, height: 80, x: 0, y: 660, toJSON: () => ({}),
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
    });
    expect(groupScrollTo).toHaveBeenCalledWith({ top: 568, behavior: 'smooth' });
    expect(outerScrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth' }));
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
  });
});

describe('AntigravityConfigCard · 自动切号开关按平台能力显隐', () => {
  const realState = useChatStore.getState();

  afterEach(async () => {
    for (const root of roots.splice(0)) await act(async () => root.unmount());
    useChatStore.setState({
      settings: realState.settings,
      antigravityModels: realState.antigravityModels,
      saveSettings: realState.saveSettings,
      refreshEngineConfigsTracked: realState.refreshEngineConfigsTracked,
      loadAntigravityCatalog: realState.loadAntigravityCatalog,
    });
  });

  function setupStore(saveSettings = vi.fn().mockResolvedValue(undefined), autoSwitch = false): ReturnType<typeof vi.fn> {
    useChatStore.setState({
      settings: { language: 'zh', antigravityCliPath: '', antigravityAutoSwitch: autoSwitch } as never,
      antigravityModels: [],
      saveSettings,
      refreshEngineConfigsTracked: vi.fn().mockResolvedValue({ snap: {}, stale: false }),
      loadAntigravityCatalog: vi.fn().mockResolvedValue({ models: [] }),
    });
    return saveSettings;
  }

  async function mountCard(): Promise<HTMLElement> {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityConfigCard snap={{ installed: true, version: '1.0.0', cliPath: 'agy' }} />);
    });
    await flush();
    await flush();
    return container;
  }

  it('非隔离平台隐藏「额度耗尽自动切号」；多账号平台显示且可切换', async () => {
    const saveSettings = setupStore();
    const unisolatedPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: false,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'win@example.com' },
        { slot: 2, isolated: true, configured: false, status: 'unverified' },
      ],
    };
    const api = mockApi({ antigravityAccountsGet: vi.fn(async () => unisolatedPool) });
    const container = await mountCard();
    expect(container.textContent).not.toContain('额度耗尽自动切号');
    expect(container.textContent).toContain('当前账号');
    expect(container.textContent).not.toContain('未验证的独立账号');

    // 切到多账号平台快照并刷新后，自动切号开关与账号池一并出现；移除无用「模型目录」区块，基础卡、账号池与预热各自独立成块。
    api.antigravityAccountsGet.mockResolvedValue({ ...pool, multiAccountSupported: true });
    await clickRefresh(container);
    expect(container.textContent).not.toContain('模型目录');
    expect(container.textContent).not.toContain('来自 ACP 只读探针');
    expect(container.textContent).toContain('额度耗尽自动切号');
    expect(container.textContent).toContain('账号池管理');
    expect(container.textContent).toContain('周限额预热');
    const sections = [...container.querySelectorAll('[data-settings-section]')];
    expect(sections).toHaveLength(2);
    const autoSwitchRow = [...container.querySelectorAll('[data-settings-row]')].find((row) =>
      row.textContent?.includes('额度耗尽自动切号'),
    );
    expect(autoSwitchRow?.parentElement?.contains(sections[0]!)).toBe(false);
    expect(autoSwitchRow?.parentElement?.contains(sections[1]!)).toBe(false);
    const autoSwitchToggle = [...(autoSwitchRow?.querySelectorAll('button') ?? [])].at(-1);
    expect(autoSwitchToggle).toBeTruthy();
    await act(async () => {
      autoSwitchToggle?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      await Promise.resolve();
    });
    expect(saveSettings).toHaveBeenCalledWith({ antigravityAutoSwitch: true });
  });

  it('历史配置开启了 antigravityAutoSwitch 时，加载中与非隔离平台仍必须隐藏开关', async () => {
    setupStore(vi.fn().mockResolvedValue(undefined), true);
    let resolvePool: ((snap: AntigravityAccountPoolSnapshot) => void) | undefined;
    const api = mockApi({
      antigravityAccountsGet: vi.fn(() => new Promise<AntigravityAccountPoolSnapshot>((resolve) => { resolvePool = resolve; })),
    });
    const container = await mountCard();
    expect(container.textContent).not.toContain('额度耗尽自动切号');

    await act(async () => {
      resolvePool?.({
        activeSlot: 1,
        queriedAt: 1,
        multiAccountSupported: false,
        accounts: [{ slot: 1, isolated: false, configured: true, status: 'ready', email: 'win@example.com' }],
      });
      await Promise.resolve();
    });
    await flush();
    expect(container.textContent).not.toContain('额度耗尽自动切号');

    api.antigravityAccountsGet.mockResolvedValue({ ...pool, multiAccountSupported: true });
    await clickRefresh(container);
    expect(container.textContent).toContain('额度耗尽自动切号');
  });
});
