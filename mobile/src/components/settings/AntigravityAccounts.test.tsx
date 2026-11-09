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
      slot: 1, isolated: false, status: 'ready', email: 'account1@example.com',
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
    expect(accountButtons).toHaveLength(2);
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

    await click(container, '用于新会话');
    expect(client.call).toHaveBeenCalledWith('antigravity.accountSelect', { slot: 2 }, 60_000);
    expect(hapticSpy).toHaveBeenCalledWith('light');
    await click(container, '登录', 1);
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
    expect(selectButtons[1]?.disabled).toBe(true);
    expect(loginButtons[2]?.disabled).toBe(true);
  });
});
