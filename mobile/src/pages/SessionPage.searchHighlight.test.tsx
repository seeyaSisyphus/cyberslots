/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';


const scrollIntoViewSpy = vi.fn();
Element.prototype.scrollIntoView = scrollIntoViewSpy;

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { client } from '../store/remoteStore';
import type { RemoteMessage, SessionRuntimeView } from '../rpc/protocol';

const callMock = vi.spyOn(client, 'call');

const sampleMessages: RemoteMessage[] = [
  { id: 'm-target-1', turnId: 1, kind: 'user', text: '搜索定位第一问', createdAt: 1000 },
  { id: 'm-ans-1', turnId: 1, kind: 'text', text: '这是回答内容', streaming: false, createdAt: 1010 },
  { id: 'm-target-2', turnId: 2, kind: 'user', text: '这是第二问', createdAt: 2000 },
];

describe('SessionPage search highlight & scroll positioning', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    useI18nStore.setState({ locale: 'zh' });
    host = document.createElement('div');
    document.body.appendChild(host);

    useRemoteStore.setState({
      sessions: [
        {
          id: 'sess-highlight-1',
          engine: 'kimi',
          title: '搜索测试会话',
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
        'sess-highlight-1': {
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
      if (method === 'session.getUserImages') return {};
      if (method === 'session.getMeta') {
        return {
          id: 'sess-highlight-1',
          engine: 'kimi',
          title: '搜索测试会话',
          cwd: '/test',
          status: 'idle',
        };
      }
      return {};
    });
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('点击搜索结果携带 messageId 进入会话：由定位事务接管落位并闪烁高亮', async () => {
    // 设置搜索高亮信号
    useRemoteStore.getState().setSearchHighlight({
      sessionId: 'sess-highlight-1',
      messageId: 'm-target-1',
      nonce: 12345,
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-highlight-1" />);
    });

    // 触发消息渲染与定位定时器
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    // 目标节点存在，且由定位事务挂上 search-flash 脉冲高亮（落点 + 高亮原子完成）
    const targetEl = host.querySelector('[data-msg-id="m-target-1"]');
    expect(targetEl).not.toBeNull();
    expect(targetEl?.classList.contains('search-flash')).toBe(true);

    // 定位事务不再走 scrollIntoView 老路径（同会话第二套定位循环已消灭）：
    // 本用例的 jsdom 无布局引擎，目标坐标与视口重合（距离 < 48px）→ 事务直接瞬移收口。
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    const scroller = host.querySelector('.session-scroll') as HTMLElement | null;
    expect(scroller).not.toBeNull();

    // 验证高亮信号已被成功消费清空
    expect(useRemoteStore.getState().searchHighlight).toBeNull();

    // 2 秒后事务自己的定时器摘掉高亮（观感与旧实现一致）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(targetEl?.classList.contains('search-flash')).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });
});
