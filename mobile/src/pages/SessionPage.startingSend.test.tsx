/**
 * @vitest-environment jsdom
 *
 * SessionPage 引擎启动期间发送按钮状态机测试：
 *  - 引擎启动中（status === 'starting'）且空输入：
 *    发送按钮展示为金色圆钮 + 白色 AI 三星芒动效（BrandSpinner），disabled 态；
 *  - 当输入文字时：
 *    立即切换为可点击的发送按钮（send 图标），支持直接发送并在引擎就绪后自动投递。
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

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof RpcClientModule>();
  const impl = (): Promise<Record<string, never>> => Promise.resolve({});
  class RpcClientMock {
    call = vi.fn(impl);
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

function seedStartingSession(id: string): void {
  useRemoteStore.setState({
    sessions: [
      {
        id,
        engine: 'kimi',
        title: '测试启动中会话',
        status: 'starting',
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

describe('SessionPage 引擎启动中发送按钮动效状态机', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
  });

  afterEach(() => {
    host.remove();
  });

  it('引擎启动中且空输入时：发送按钮渲染 BrandSpinner 三星芒 loading 动效并处于禁用状态', async () => {
    const sid = 'sess-starting-1';
    seedStartingSession(sid);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId={sid} />);
    });

    // 找到发送按钮（带引擎启动中文案）
    const sendBtn = host.querySelector('button[aria-label*="引擎启动中"]') as HTMLButtonElement | null;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn?.disabled).toBe(true);

    // 内部应包含 aria-label="loading" 的 BrandSpinner
    const spinner = sendBtn?.querySelector('svg[aria-label="loading"]');
    expect(spinner).not.toBeNull();
    expect(spinner?.getAttribute('viewBox')).toBe('0 0 24 24');

    await act(async () => root.unmount());
  });

  it('引擎启动中有输入时：发送按钮切换为可点击发送图标', async () => {
    const sid = 'sess-starting-2';
    seedStartingSession(sid);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId={sid} />);
    });

    const textarea = host.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();

    await act(async () => {
      const proto = Object.getPrototypeOf(textarea);
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      desc?.set?.call(textarea, '你好，世界');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
      textarea!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // 此时按钮应切换为发送模式，解除禁用，且不再包含 BrandSpinner
    const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn?.disabled).toBe(false);
    expect(sendBtn?.querySelector('svg[aria-label="loading"]')).toBeNull();

    await act(async () => root.unmount());
  });
});
