/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;
Element.prototype.scrollIntoView = vi.fn();

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../rpc/client')>();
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
import { client } from '../store/remoteStore';
import type { RemoteMessage, SessionRuntimeView } from '../rpc/protocol';

const callMock = vi.spyOn(client, 'call');

const sampleMessages: RemoteMessage[] = [
  { id: 'm-1', turnId: 1, kind: 'user', text: '你好', createdAt: 1000 },
  { id: 'm-2', turnId: 1, kind: 'text', text: '你好！有什么我可以帮你的？', streaming: false, createdAt: 1010 },
  { id: 'm-3', turnId: 2, kind: 'user', text: '第二轮测试消息', createdAt: 2000 },
  { id: 'm-4', turnId: 2, kind: 'text', text: '这是第二轮回答', streaming: false, createdAt: 2010 },
];

describe('SessionPage 对话顶部羽化过渡测试', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    useI18nStore.setState({ locale: 'zh' });
    host = document.createElement('div');
    document.body.appendChild(host);

    useRemoteStore.setState({
      sessions: [
        {
          id: 'sess-topmask-1',
          engine: 'kimi',
          title: '顶部羽化测试会话',
          cwd: '/test',
          status: 'idle',
          chatMode: 'work',
          modelId: 'default',
          permissionMode: 'default',
          planMode: false,
          pinned: false,
          updatedAt: Date.now(),
        },
      ],
      runtimeBySession: {
        'sess-topmask-1': {
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        } as unknown as SessionRuntimeView,
      },
      sessionsLoaded: true,
      connState: 'ready',
    });

    callMock.mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return { total: sampleMessages.length, items: sampleMessages };
      }
      if (method === 'session.getRuntime') {
        return {
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        };
      }
      if (method === 'session.getQueued') {
        return { sessionId: 'sess-topmask-1', items: [] };
      }
      return {};
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    host.remove();
  });

  const getMask = (el: HTMLElement | null): string => {
    if (!el) return '';
    const key = Object.keys(el).find((k) => k.startsWith('__reactProps'));
    const style = (key ? (el as unknown as Record<string, { style?: Record<string, string> }>)[key]?.style : {}) ?? {};
    return style.maskImage || style.WebkitMaskImage || el.style.maskImage || el.style.webkitMaskImage || '';
  };

  it('初始未滚动状态无顶部遮罩，向上滚动时动态激活 36px 羽化渐变，滚回顶部恢复清晰', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-topmask-1" />);
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
    });

    const scrollEl = host.querySelector('.session-scroll') as HTMLDivElement | null;
    expect(scrollEl).toBeTruthy();

    // 1. 初始未滚动状态（scrollTop <= 2）：无顶部羽化遮罩，保证顶部消息/控件完全清晰
    Object.defineProperty(scrollEl, 'scrollTop', { value: 0, writable: true, configurable: true });
    await act(async () => {
      scrollEl?.dispatchEvent(new Event('scroll'));
    });
    const initialMask = getMask(scrollEl);
    expect(initialMask).toBe('');

    // 2. 向上滚动（scrollTop = 30 > 2）：触发顶部 36px 羽化渐变遮罩，消除硬切
    Object.defineProperty(scrollEl, 'scrollTop', { value: 30, writable: true, configurable: true });
    await act(async () => {
      scrollEl?.dispatchEvent(new Event('scroll'));
    });
    const scrolledMask = getMask(scrollEl);
    expect(scrolledMask).toContain('transparent 0px');
    expect(scrolledMask).toContain('36px');
    expect(scrolledMask).toContain('#000 100%');

    // 3. 滚回最顶部（scrollTop = 0）：恢复无遮罩
    Object.defineProperty(scrollEl, 'scrollTop', { value: 0, writable: true, configurable: true });
    await act(async () => {
      scrollEl?.dispatchEvent(new Event('scroll'));
    });
    const resetMask = getMask(scrollEl);
    expect(resetMask).toBe('');

    await act(async () => {
      root.unmount();
    });
  });

  it('切换到新会话时遮罩状态自动重置', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-topmask-1" />);
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
    });

    const scrollEl = host.querySelector('.session-scroll') as HTMLDivElement | null;
    expect(scrollEl).toBeTruthy();

    // 向上滚动激活遮罩
    Object.defineProperty(scrollEl, 'scrollTop', { value: 50, writable: true, configurable: true });
    await act(async () => {
      scrollEl?.dispatchEvent(new Event('scroll'));
    });
    expect(getMask(scrollEl)).toContain('transparent 0px');

    // 切换到未滚动的第二个会话
    useRemoteStore.setState({
      sessions: [
        ...useRemoteStore.getState().sessions,
        {
          id: 'sess-topmask-2',
          engine: 'kimi',
          title: '会话2',
          cwd: '/test',
          status: 'idle',
          chatMode: 'work',
          modelId: 'default',
          permissionMode: 'default',
          planMode: false,
          pinned: false,
          updatedAt: Date.now(),
        },
      ],
    });
    await act(async () => {
      root.render(<SessionPage sessionId="sess-topmask-2" />);
    });

    // 新会话尚未滚动时遮罩应已重置
    expect(getMask(scrollEl)).toBe('');

    await act(async () => {
      root.unmount();
    });
  });
});
