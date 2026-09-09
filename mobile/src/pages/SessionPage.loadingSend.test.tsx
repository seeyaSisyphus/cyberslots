/**
 * @vitest-environment jsdom
 *
 * SessionPage 对话加载期间禁止发送契约测试：
 *  - 用户点进对话，在首屏消息拉取完成之前（tailLoaded 为 false）：
 *    即使在输入框输入了内容，发送按钮也必须保持禁用（disabled: true，opacity: 0.3）；
 *    点击发送按钮或按 Enter 键，均禁止触发发送（不调用 session.send / session.enqueue）；
 *  - 当首屏消息拉取成功、tailLoaded 变为 true 后：
 *    之前输入的内容保留，发送按钮解除禁用（disabled: false），点击可正常发送。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import type * as RpcClientModule from '../rpc/client';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;
Element.prototype.scrollIntoView = vi.fn();

const { callSpy } = vi.hoisted(() => ({
  callSpy: vi.fn(),
}));

let resolveInitialMessages: ((val: unknown) => void) | null = null;

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof RpcClientModule>();
  class RpcClientMock {
    call = callSpy;
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import SessionPage from './SessionPage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView, SessionSummary } from '../rpc/protocol';

function seedSession(id: string): void {
  useRemoteStore.setState({
    sessions: [
      {
        id,
        engine: 'kimi',
        title: '测试普通对话',
        status: 'idle',
        updatedAt: Date.now(),
      } as unknown as SessionSummary,
    ],
    connState: 'ready',
    sessionsLoaded: true,
    crons: [],
    races: [],
    dispatching: {},
    runtimeBySession: {
      [id]: {
        models: { current: 'kimi-k1', available: ['kimi-k1'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      } as unknown as SessionRuntimeView,
    },
  });
}

describe('SessionPage 对话加载完成之前禁止发送', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    callSpy.mockReset();
  });

  afterEach(() => {
    host.remove();
  });

  it('在对话加载完之前输入内容：发送按钮禁用，点发送与按Enter均禁止发送；加载完成后恢复可用并支持发送', async () => {
    const sid = 'sess-loading-guard-1';
    seedSession(sid);

    // 控制首屏 session.messages 处于 pending 挂起态
    let messagesPending = true;
    const initialLoadPromise = new Promise((resolve) => {
      resolveInitialMessages = (val) => {
        messagesPending = false;
        resolve(val);
      };
    });

    callSpy.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail' && messagesPending) {
        return initialLoadPromise;
      }
      if (method === 'session.send') {
        return Promise.resolve({ accepted: true, messageId: 'msg-ack-1' });
      }
      return Promise.resolve({});
    });

    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId={sid} />);
    });

    // 1. 在对话加载完之前，查找输入框并输入内容
    const textarea = host.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();

    await act(async () => {
      const proto = Object.getPrototypeOf(textarea);
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      desc?.set?.call(textarea, '这是加载期间输入的内容');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
      textarea!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // 2. 检查发送按钮：此时对话尚未加载完（tailLoaded=false），按钮必须处于禁用状态
    const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn?.disabled).toBe(true);
    expect(sendBtn?.getAttribute('style')).toContain('opacity: 0.3');

    // 3. 模拟点击被禁用的发送按钮，验证绝对不会发起 session.send
    await act(async () => {
      sendBtn?.click();
    });
    const sendCallsBefore = callSpy.mock.calls.filter(([m]) => m === 'session.send' || m === 'session.enqueue');
    expect(sendCallsBefore.length).toBe(0);

    // 4. 模拟在输入框中按下 Enter 键，验证绝对不会发起 session.send
    await act(async () => {
      textarea!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    const sendCallsAfterEnter = callSpy.mock.calls.filter(([m]) => m === 'session.send' || m === 'session.enqueue');
    expect(sendCallsAfterEnter.length).toBe(0);

    // 5. 让首屏消息拉取成功完成（tailLoaded 翻转为 true）
    await act(async () => {
      resolveInitialMessages?.({ items: [], total: 0 });
    });

    // 6. 对话加载完成后，重新获取发送按钮，应自动解除禁用，恢复可点击
    const enabledSendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(enabledSendBtn).not.toBeNull();
    expect(enabledSendBtn?.disabled).toBe(false);
    expect(enabledSendBtn?.getAttribute('style')).toContain('opacity: 1');

    // 7. 此时点击发送按钮，能够正常发起 session.send 发送
    await act(async () => {
      enabledSendBtn?.click();
    });

    const sendCallsFinal = callSpy.mock.calls.filter(([m]) => m === 'session.send');
    expect(sendCallsFinal.length).toBe(1);
    expect(sendCallsFinal[0][1]).toMatchObject({
      sessionId: sid,
      text: '这是加载期间输入的内容',
    });

    await act(async () => root.unmount());
  });

  it('会话处于运行中(inFlight)但首屏尚未加载完成时：输入内容后排队/发送按钮保持禁用', async () => {
    const sid = 'sess-loading-guard-2';
    useRemoteStore.setState({
      sessions: [
        {
          id: sid,
          engine: 'kimi',
          title: '测试执行中会话',
          status: 'running',
          updatedAt: Date.now(),
        } as unknown as SessionSummary,
      ],
      connState: 'ready',
      sessionsLoaded: true,
      crons: [],
      races: [],
      dispatching: {},
      runtimeBySession: {},
    });

    let resolveLoad: ((val: unknown) => void) | null = null;
    const loadPromise = new Promise((r) => { resolveLoad = r; });
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') return loadPromise;
      return Promise.resolve({});
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={sid} />);
    });

    // 输入内容
    const textarea = host.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    await act(async () => {
      const proto = Object.getPrototypeOf(textarea);
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      desc?.set?.call(textarea, '执行中尝试排队');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
      textarea!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // 按钮此时应渲染排队按钮，但因为未加载完成，必须为 disabled: true
    const queueBtn = host.querySelector('button[aria-label="排队"]') as HTMLButtonElement | null;
    expect(queueBtn).not.toBeNull();
    expect(queueBtn?.disabled).toBe(true);
    expect(queueBtn?.getAttribute('style')).toContain('opacity: 0.3');

    // 点击被禁用的排队按钮，不能发起 enqueue
    await act(async () => {
      queueBtn?.click();
    });
    const enqueueCalls = callSpy.mock.calls.filter(([m]) => m === 'session.enqueue');
    expect(enqueueCalls.length).toBe(0);

    // 完成加载后，排队按钮解除禁用
    await act(async () => {
      resolveLoad?.({ items: [], total: 0 });
    });

    const enabledQueueBtn = host.querySelector('button[aria-label="排队"]') as HTMLButtonElement | null;
    expect(enabledQueueBtn?.disabled).toBe(false);
    expect(enabledQueueBtn?.getAttribute('style')).toContain('opacity: 1');

    await act(async () => root.unmount());
  });
});
