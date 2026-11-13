// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';

import { useI18nStore } from '../../i18n';
import { client } from '../../store/remoteStore';
import { haptics } from '../../services/haptics';
import { AntigravityAccounts } from './AntigravityAccounts';

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal<typeof import('../../rpc/client')>()),
);

const url = 'https://accounts.google.com/o/oauth2/auth?client_id=FAKE_CLIENT';
const pool: AntigravityAccountPoolSnapshot = {
  activeSlot: 1,
  queriedAt: 1,
  accounts: [
    {
      slot: 1, isolated: false, configured: true, status: 'ready', email: 'account1@example.com',
      quota: {
        queriedAt: 1,
        windows: [
          { channel: 'gemini', window: 'weekly', remainingFraction: 0.985 },
          { channel: 'gemini', window: '5h', remainingFraction: 1 },
          { channel: 'thirdParty', window: 'weekly', remainingFraction: 1 },
          { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
          { channel: 'argon', window: 'weekly', remainingFraction: 1 },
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
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

async function click(container: HTMLElement, label: string, index = 0): Promise<void> {
  const buttons = [...container.querySelectorAll('button')].filter((button) => button.textContent === label);
  expect(buttons[index]?.disabled).toBe(false);
  await act(async () => {
    buttons[index]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
  });
}

describe('AntigravityAccounts · 手机账号与登录', () => {
  it('设置卡只负责选号/登录/状态（不重复额度明细），并完成完整登录接线', async () => {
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

    // 账号池职责：标题/说明指向用量页，额度明细不再在设置页重复堆叠。
    expect(container.textContent).toContain('账号池管理');
    expect(container.textContent).toContain('account1@example.com');
    expect(container.textContent).toContain('详细额度见「用量」页');
    expect(container.textContent).not.toContain('98.5%');
    expect(container.textContent).not.toContain('Claude / GPT');
    expect(container.textContent).not.toContain('Argon');

    // 当前账号：Check + 当前状态按钮，且不重复额外 current 文本。
    const currentButton = [...container.querySelectorAll('button')].find((button) => button.textContent === '新会话当前使用');
    expect(currentButton?.disabled).toBe(true);
    expect(currentButton?.querySelector('svg')).toBeTruthy();
    expect(container.textContent).not.toContain('当前账号');

    // 窄屏自有响应式行：默认标题在上、全宽操作区在下；sm 起与 176px 操作区同排。
    const actionCluster = container.querySelector('[class*="sm:w-[176px]"]');
    expect(actionCluster).toBeTruthy();
    expect(actionCluster?.className).toContain('w-full');
    expect(actionCluster?.parentElement?.className).toContain('flex-col');
    expect(actionCluster?.parentElement?.className).toContain('sm:flex-row');
    const accountButtons = [...actionCluster!.querySelectorAll('button')];
    expect(accountButtons).toHaveLength(1);
    expect(accountButtons.every((button) => button.className.includes('h-8') && button.className.includes('active:scale-[0.98]'))).toBe(true);

    // 登录辅助按钮同样 32px 等高。
    for (const label of ['复制登录 URL', '提交登录', '取消']) {
      const button = [...container.querySelectorAll('button')].find((item) => item.textContent === label);
      expect(button?.className).toContain('h-8');
    }

    // restricted/error 与桌面同样使用 text-err；ready 保持弱化色。
    const restrictedStatus = [...container.querySelectorAll('div')].find((element) => element.textContent === '独立配置目录 · 账号受限，自动切号链已熔断');
    expect(restrictedStatus?.className).toContain('text-err');
    const readyStatus = [...container.querySelectorAll('div')].find((element) => element.textContent === '账号 1 · 默认配置 · 已登录，额度查询成功');
    expect(readyStatus?.className).not.toContain('text-err');

    expect(container.querySelector('textarea')?.value).toBe(url);

    expect(client.call).not.toHaveBeenCalledWith('antigravity.accountSelect', { slot: 2 }, 60_000);
    await click(container, '登录', 0);
    expect(hapticSpy).toHaveBeenCalledWith('light');
    expect(client.call).toHaveBeenCalledWith('antigravity.accountLogin', { slot: 2 }, 60_000);

    const input = container.querySelector<HTMLInputElement>('input[placeholder*="localhost"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'http://localhost:8123/callback?code=FAKE_CODE&state=fake');
    await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
    await click(container, '提交登录');
    expect(client.call).toHaveBeenCalledWith('antigravity.accountAuthSubmit', { slot: 2, input: 'http://localhost:8123/callback?code=FAKE_CODE&state=fake' }, 60_000);
    await click(container, '取消');
    expect(client.call).toHaveBeenCalledWith('antigravity.accountLoginCancel', { slot: 2 }, 60_000);
    const selectButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === '用于新会话');
    const loginButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === '登录');
    expect(selectButtons).toHaveLength(0);
    expect(loginButtons[1]?.disabled).toBe(true);
  });

  it('已登录槽显示退出登录并二次确认；未登录槽不显示用于新对话', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const loggedInPool: AntigravityAccountPoolSnapshot = {
      ...pool,
      accounts: pool.accounts.map((account) => account.slot === 2
        ? { ...account, configured: true, status: 'ready' }
        : account.slot === 3
          ? { ...account, configured: false, status: 'auth-required' }
          : account),
    };
    const loggedOutPool: AntigravityAccountPoolSnapshot = {
      ...loggedInPool,
      accounts: loggedInPool.accounts.map((account) => account.slot === 2
        ? { slot: 2, isolated: true, configured: false, status: 'auth-required' }
        : account),
    };
    callMock.mockImplementation(async (method) => method === 'antigravity.accountLogout' ? loggedOutPool : loggedInPool);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityAccounts />);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    const selectButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === '用于新会话');
    expect(selectButtons).toHaveLength(1);
    const loginButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === '登录');
    expect(loginButtons).toHaveLength(2);
    await click(container, '退出登录');
    expect(container.textContent).toContain('使用该账号的现有会话将无法继续');
    await click(container, '确认退出');
    expect(client.call).toHaveBeenCalledWith('antigravity.accountLogout', { slot: 2 }, 60_000);
    expect(container.textContent).not.toContain('退出登录');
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
    expect(container.textContent).not.toContain('账号 1');
    expect(container.textContent).not.toContain('账号 2');
    expect(container.textContent).not.toContain('未验证的独立账号');
    expect(container.textContent).not.toContain('用于新会话');
    expect(container.textContent).not.toContain('新会话当前使用');
    expect(container.textContent).not.toContain('退出登录');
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
      expect(container.textContent).toContain('已登录，额度查询成功');
    } finally {
      vi.useRealTimers();
    }
  });
});
