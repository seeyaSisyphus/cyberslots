/**
 * @vitest-environment jsdom
 *
 * 手机端会话消息防溢出测试：
 * 验证包含超长无空格路径、URL 或堆栈的错误卡片具有防撑破与断行样式（min-w-0、max-w-full、overflowWrap: anywhere、break-words）。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it } from 'vitest';

import { MessageBubble } from './MessageBubble';
import type { RemoteMessage } from '../rpc/protocol';

describe('MessageBubble 防溢出断行', () => {
  it('error 消息包含超长路径堆栈时正确挂载防撑破与断行样式', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const longError =
      "会话启动失败: dsh web 提前退出 at resolveBaseSync (file:///D:/work/demo-dsh/node_modules/.pnpm/tsx@4.22.4/node_modules/tsx/dist/CqMfTiWi.mjs:2:8745)\n" +
      "at resolveDirectorySync (file:///D:/work/demo-dsh/node_modules/.pnpm/tsx@4.22.4/node_modules/tsx/dist/CqMfTiWi.mjs:2:9958)\n" +
      "{ code: 'ERR_MODULE_NOT_FOUND' } Node.js v24.20.0";

    const errorMsg: RemoteMessage = {
      kind: 'error',
      id: 'err-1',
      turnId: 1,
      message: longError,
      createdAt: Date.now(),
    };

    await act(async () => {
      root.render(<MessageBubble msg={errorMsg} />);
    });

    const errorCard = host.querySelector('.rounded-xl') as HTMLElement;
    expect(errorCard).toBeTruthy();
    // 验证外层防撑破类
    expect(errorCard.className).toContain('min-w-0');
    expect(errorCard.className).toContain('max-w-full');
    expect(errorCard.className).toContain('flex');

    // 验证图标与文本分离
    const iconSpan = errorCard.querySelector('span') as HTMLElement;
    expect(iconSpan).toBeTruthy();
    expect(iconSpan.className).toContain('shrink-0');
    expect(iconSpan.textContent?.trim()).toBe('✗');

    // 验证内容容器具有换行及任意断行样式
    const textContainer = errorCard.querySelector('div') as HTMLElement;
    expect(textContainer).toBeTruthy();
    expect(textContainer.className).toContain('whitespace-pre-wrap');
    expect(textContainer.className).toContain('[overflow-wrap:anywhere]');
    expect(textContainer.className).toContain('break-words');
    expect(textContainer.style.overflowWrap).toBe('anywhere');
    expect(textContainer.style.wordBreak).toBe('break-word');

    await act(async () => root.unmount());
    host.remove();
  });

  it('system 消息正确挂载防撑破与断行样式且普通通知左对齐显示', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const systemMsg: RemoteMessage = {
      kind: 'system',
      id: 'sys-1',
      turnId: 1,
      text: '后台任务已完成，结果将在本轮结束后自动接续。',
      createdAt: Date.now(),
    };

    await act(async () => {
      root.render(<MessageBubble msg={systemMsg} />);
    });

    const sysEl = host.firstElementChild as HTMLElement;
    expect(sysEl).toBeTruthy();
    expect(sysEl.className).toContain('min-w-0');
    expect(sysEl.className).toContain('max-w-full');
    expect(sysEl.className).toContain('[overflow-wrap:anywhere]');
    expect(sysEl.className).toContain('text-ink-faint');
    expect(sysEl.className).not.toContain('text-center');
    expect(sysEl.textContent).toBe('后台任务已完成，结果将在本轮结束后自动接续。');
    expect(sysEl.textContent).not.toContain('—');
    expect(sysEl.style.overflowWrap).toBe('anywhere');

    await act(async () => root.unmount());
    host.remove();
  });

  it('引擎切换系统消息渲染为居中横线分割线', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const switchMsg: RemoteMessage = {
      kind: 'system',
      id: 'sys-switch',
      turnId: 1,
      text: '⇄ 已切换引擎 DeepSeek Harness → Oh My Pi，上下文已接续',
      createdAt: Date.now(),
    };

    await act(async () => {
      root.render(<MessageBubble msg={switchMsg} />);
    });

    const switchEl = host.firstElementChild as HTMLElement;
    expect(switchEl).toBeTruthy();
    expect(switchEl.className).toContain('flex');
    expect(switchEl.className).toContain('items-center');
    expect(switchEl.className).toContain('min-w-0');
    expect(switchEl.className).toContain('max-w-full');
    expect(switchEl.textContent).toBe('⇄ 已切换引擎 DeepSeek Harness → Oh My Pi，上下文已接续');
    expect(switchEl.querySelectorAll('.bg-line')).toHaveLength(2);

    await act(async () => root.unmount());
    host.remove();
  });
});
