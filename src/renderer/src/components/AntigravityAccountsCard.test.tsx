// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';

import * as clipboard from '../lib/clipboard';
import { AntigravityAccountsCard } from './AntigravityAccountsCard';

const url = 'https://accounts.google.com/o/oauth2/auth?client_id=FAKE_CLIENT';
const secondUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=FAKE_SECOND';
const pool: AntigravityAccountPoolSnapshot = {
  activeSlot: 1,
  queriedAt: 1,
  accounts: [
    { slot: 1, isolated: false, configured: true, status: 'ready', email: 'account1@example.com', quota: { queriedAt: 1, windows: [{ channel: 'argon', window: 'weekly', remainingFraction: 0.5 }] } },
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
  antigravityAccountSelect: ReturnType<typeof vi.fn>;
  antigravityAccountLogin: ReturnType<typeof vi.fn>;
  antigravityAccountAuthSubmit: ReturnType<typeof vi.fn>;
  antigravityAccountLoginCancel: ReturnType<typeof vi.fn>;
  antigravityAccountLogout: ReturnType<typeof vi.fn>;
};

function mockApi(overrides: Partial<ApiMocks> = {}): ApiMocks {
  const api: ApiMocks = {
    antigravityAccountsGet: overrides.antigravityAccountsGet ?? vi.fn(async () => pool),
    antigravityAccountSelect: overrides.antigravityAccountSelect ?? vi.fn(async () => pool),
    antigravityAccountLogin: overrides.antigravityAccountLogin ?? vi.fn(async () => pool),
    antigravityAccountAuthSubmit: overrides.antigravityAccountAuthSubmit ?? vi.fn(async () => pool),
    antigravityAccountLoginCancel: overrides.antigravityAccountLoginCancel ?? vi.fn(async () => pool),
    antigravityAccountLogout: overrides.antigravityAccountLogout ?? vi.fn(async () => pool),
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
  const buttons = [...container.querySelectorAll('button')].filter((button) => button.textContent === label);
  expect(buttons[index]?.disabled).toBe(false);
  await act(async () => {
    buttons[index]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
  });
}

async function pasteCallback(container: HTMLElement, value: string, index = 0): Promise<void> {
  const input = container.querySelectorAll<HTMLInputElement>('input[placeholder*="localhost"]')[index]!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
}

describe('AntigravityAccountsCard · 登录与账号操作', () => {
  it('复制授权 URL，提交完整回调，且提交只发生一次', async () => {
    const api = mockApi();
    const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true);
    const container = await mount();
    await click(container, '复制登录 URL');
    expect(copy).toHaveBeenCalledWith(url);
    // 当前账号按钮改为 Check +「新会话当前使用」，不再出现在「用于新会话」列表中
    expect(api.antigravityAccountSelect).not.toHaveBeenCalled();
    await pasteCallback(container, 'http://127.0.0.1:8123/callback?code=FAKE_CODE');
    await click(container, '提交登录');
    expect(api.antigravityAccountAuthSubmit).toHaveBeenCalledTimes(1);
    expect(api.antigravityAccountAuthSubmit).toHaveBeenCalledWith(2, 'http://127.0.0.1:8123/callback?code=FAKE_CODE');
    await click(container, '取消');
    expect(api.antigravityAccountLoginCancel).toHaveBeenCalledWith(2);
    const selectButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === '用于新会话');
    const loginButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === '登录');
    // 列表只剩 3 个可选槽（槽 1 已是当前账号），索引 1 = 未验证的槽 3
    expect(selectButtons).toHaveLength(0);
    expect(loginButtons[1]?.disabled).toBe(true);
    const currentButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === '新会话当前使用');
    expect(currentButtons).toHaveLength(1);
    expect(currentButtons[0]?.disabled).toBe(true);
    // 设置卡只负责选号/登录/状态，详细额度已移至用量页
    expect(container.textContent).toContain('账号池管理');
    expect(container.textContent).toContain('account1@example.com');
    expect(container.textContent).not.toContain('50%');
    expect(container.textContent).not.toContain('Argon');
  });

  it('登录 ready 后面板关闭并清空登录槽，旧授权 URL 与粘贴提示不再出现', async () => {
    const readyPool: AntigravityAccountPoolSnapshot = {
      ...pool,
      accounts: pool.accounts.map((account) => account.slot === 2
        ? { ...account, status: 'ready', login: { status: 'ready', authorizationUrl: url } }
        : account),
    };
    const refreshedPool: AntigravityAccountPoolSnapshot = {
      ...pool,
      accounts: pool.accounts.map((account) => account.slot === 2
        ? { slot: 2, isolated: true, status: 'auth-required' }
        : account),
    };
    const api = mockApi({ antigravityAccountAuthSubmit: vi.fn(async () => readyPool) });
    const container = await mount();    expect(container.querySelector('textarea')?.value).toBe(url);
    await pasteCallback(container, 'http://127.0.0.1:8123/callback?code=FAKE_CODE');
    await click(container, '提交登录');
    await flush();

    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('input[placeholder*="localhost"]')).toBeNull();
    expect(container.textContent).not.toContain('复制登录 URL');
    expect(container.textContent).not.toContain('提交登录');
    expect(container.textContent).not.toContain('粘贴完整 localhost 回调地址或授权码');

    // 登录槽已清空：后续快照不再带 login 时，不会因残留 loginSlot 重开登录面板
    api.antigravityAccountsGet.mockResolvedValue(refreshedPool);
    const refresh = container.querySelector<HTMLButtonElement>('button[aria-label="刷新账号状态"]')!;
    await act(async () => {
      refresh.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('input[placeholder*="localhost"]')).toBeNull();
    expect(container.textContent).not.toContain('粘贴完整 localhost 回调地址或授权码');
  });

  it('首次加载失败只显示错误，不再同时保留永久 spinner', async () => {
    mockApi({ antigravityAccountsGet: vi.fn(async () => { throw new Error('账号池加载失败'); }) });
    const container = await mount();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('账号池加载失败');
    expect(container.querySelector('.brand-sparkle')).toBeNull();
  });

  it('多个登录面板各自保存草稿，输入不会互相镜像', async () => {
    const multiLoginPool: AntigravityAccountPoolSnapshot = {
      ...pool,
      accounts: pool.accounts.map((account) => account.slot === 4
        ? { ...account, login: { status: 'waiting-for-code', authorizationUrl: secondUrl } }
        : account),
    };
    const api = mockApi({ antigravityAccountsGet: vi.fn(async () => multiLoginPool) });
    const container = await mount();
    const inputs = container.querySelectorAll<HTMLInputElement>('input[placeholder*="localhost"]');
    expect(inputs).toHaveLength(2);
    await pasteCallback(container, 'http://127.0.0.1:8123/callback?code=SLOT_TWO', 0);
    expect(inputs[0]?.value).toBe('http://127.0.0.1:8123/callback?code=SLOT_TWO');
    expect(inputs[1]?.value).toBe('');
    expect(api.antigravityAccountAuthSubmit).not.toHaveBeenCalled();
  });

  it('已登录槽显示退出登录并原地二次确认；未登录槽不显示用于新对话；默认槽已登录时不显示登录按钮', async () => {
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
    const api = mockApi({ antigravityAccountsGet: vi.fn(async () => loggedInPool), antigravityAccountLogout: vi.fn(async () => loggedOutPool) });
    const container = await mount();
    await flush();
    const loginButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === '登录');
    // 只有未登录的槽 3、4 显示登录；默认槽 1 与已登录的槽 2 不再显示登录。
    expect(loginButtons).toHaveLength(2);
    const selectButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === '用于新会话');
    // 已登录且非当前的槽 2 才可用于新会话；未登录槽不显示该入口。
    expect(selectButtons).toHaveLength(1);
    expect(selectButtons[0]?.disabled).toBe(false);
    await click(container, '退出登录');
    expect(container.textContent).toContain('使用该账号的现有会话将无法继续');
    await click(container, '确认退出');
    expect(api.antigravityAccountLogout).toHaveBeenCalledWith(2);
    expect(container.textContent).not.toContain('确认退出');
    expect(container.textContent).not.toContain('退出登录');
  });

  it('默认账号未登录或失效时仍保留登录入口', async () => {
    const api = mockApi({
      antigravityAccountsGet: vi.fn(async () => ({
        ...pool,
        accounts: pool.accounts.map((account) => account.slot === 1 || account.slot === 2 ? { ...account, configured: true, status: 'auth-required' as const } : account),
      })),
    });
    const container = await mount();
    expect([...container.querySelectorAll('button')].filter((button) => button.textContent === '用于新会话')).toHaveLength(0);
    await click(container, '登录', 0);
    expect(api.antigravityAccountLogin).toHaveBeenCalledWith(1);
  });
});
