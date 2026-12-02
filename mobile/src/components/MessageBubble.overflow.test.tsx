/**
 * @vitest-environment jsdom
 *
 * 手机端会话消息防溢出测试：
 * 验证包含超长无空格路径、URL 或堆栈的错误卡片具有防撑破与断行样式（min-w-0、max-w-full、overflowWrap: anywhere、break-words）。
 */
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { MessageBubble } from './MessageBubble';
import type { RemoteMessage } from '../rpc/protocol';

describe('MessageBubble 防溢出断行', () => {
  it('error 消息包含超长路径堆栈时正确挂载防撑破与断行样式', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const longError =
      "会话启动失败: dsh web 提前退出 at resolveBaseSync (file:///D:/work/demo-app/node_modules/.pnpm/tsx@4.22.4/node_modules/tsx/dist/CqMfTiWi.mjs:2:8745)\n" +
      "at resolveDirectorySync (file:///D:/work/demo-app/node_modules/.pnpm/tsx@4.22.4/node_modules/tsx/dist/CqMfTiWi.mjs:2:9958)\n" +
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

  /**
   * 超长提问折叠的「首帧即终态」契约（回归守卫）：
   * 初值必须按限高态渲染，实测只在 layout 期把「确实溢出」定案。若退回
   * `useState(false) + useEffect` 的写法，本条会在无 effect 的首帧（= 前插那一帧）
   * 排成全文高度、下一帧才回缩 —— 离底时这一缩会把 scrollTop 钳到会话末尾。
   * 用 renderToStaticMarkup（不跑 effect）直接观察首帧样式。
   */
  it('user 超长提问首帧即按限高渲染（不依赖 effect 收口）', () => {
    // SSR 下 React 会为 useLayoutEffect 打一句预期内警告（本用法只在测试里跑 SSR，
    // 真机是纯客户端）——只吞这一句，其它警告照常上抛，别掩盖真问题。
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      if (String(args[0]).includes('useLayoutEffect does nothing on the server')) return;
      console.warn(...args);
    });
    try {
      const html = renderToStaticMarkup(
        <MessageBubble
          msg={{ kind: 'user', id: 'usr-clamp', turnId: 1, text: '超长文本\n'.repeat(200), createdAt: Date.now() }}
        />,
      );
      expect(html).toContain('max-height:220px');
      // 未实测前不显展开钮（否则短文气泡会闪一个用不上的按钮）
      expect(html).not.toContain('h-[22px]');
    } finally {
      errSpy.mockRestore();
    }
  });

  /**
   * 限高态「总高恒定」契约：实测确认溢出后正文让出展开钮那一行（正文 220-26=194 +
   * 按钮行 26 = 未实测态的 220），于是状态切换只改气泡内部排版、不改消息列表高度。
   * 若这里退回「正文恒 220 + 按钮另加一行」，前插整段历史时会逐条在提交之后长高，
   * 离底累积成可见位移（探针实测约 27px × 条数）。
   */
  it('user 超长提问实测溢出后：正文让出按钮行、总高与未实测态相等', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, value: 500 });
    try {
      await act(async () => {
        root.render(<MessageBubble msg={{ kind: 'user', id: 'usr-clamp2', turnId: 1, text: '超长文本\n'.repeat(200), createdAt: Date.now() }} />);
      });

      const textBox = host.querySelector('[style*="overflow-wrap"]') as HTMLElement;
      expect(textBox.style.maxHeight).toBe('194px');
      // 按钮行高必须与常量一致（mt-1 4px + h-[22px]）—— 否则限高总高会漂移
      const btn = Array.from(host.querySelectorAll('button')).find((b) => b.className.includes('h-[22px]')) as HTMLElement;
      expect(btn).toBeTruthy();
    } finally {
      // finally 还原：断言失败也不许把 prototype 上的 scrollHeight 泄漏给后续用例
      if (desc) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', desc);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('user 短提问实测不溢出：解除限高且不显展开钮', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, value: 40 });
    try {
      await act(async () => {
        root.render(<MessageBubble msg={{ kind: 'user', id: 'usr-fit', turnId: 1, text: '短提问', createdAt: Date.now() }} />);
      });

      const textBox = host.querySelector('[style*="overflow-wrap"]') as HTMLElement;
      expect(textBox.style.maxHeight).toBe('');
      expect(Array.from(host.querySelectorAll('button')).some((b) => b.className.includes('h-[22px]'))).toBe(false);
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', desc);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('user 超长提问截断遮罩为平铺直角矩形，严禁 rounded-b- 挖洞漏字', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const userMsg: RemoteMessage = {
      kind: 'user',
      id: 'usr-1',
      turnId: 1,
      text: '超长文本\n'.repeat(30),
      createdAt: Date.now(),
    };

    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 500,
    });
    try {
      await act(async () => {
        root.render(<MessageBubble msg={userMsg} />);
      });

      const mask = host.querySelector('.pointer-events-none.absolute.inset-x-0.bottom-0') as HTMLElement;
      expect(mask).toBeTruthy();
      expect(mask.className).not.toContain('rounded-b');
    } finally {
      // finally 还原：断言失败也不许把 prototype 上的 scrollHeight 泄漏给同文件后续用例
      if (desc) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', desc);
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
