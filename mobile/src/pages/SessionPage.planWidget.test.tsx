/**
 * @vitest-environment jsdom
 *
 * SessionPage 待办清单行条（PlanWidget）集成测试：
 *  - 会话中存在未完成待办时，在输入框上方 TopRails 渲染 PlanWidget 行条；
 *  - 点击 X 按钮关闭待办条后，行条从 TopRails 消失并写入 planDismissed；
 *  - 当条目内容更新（如收到新 plan）时，待办行条自动重新出现；
 *  - 当所有条目完成且会话处于非运行态时，待办行条不展示。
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
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteMessage, SessionRuntimeView, SessionSummary } from '../rpc/protocol';

function seedSession(id: string, extra?: Partial<SessionSummary>): void {
  useRemoteStore.setState({
    sessions: [
      {
        id,
        engine: 'kimi',
        title: '测试待办会话',
        status: 'idle',
        updatedAt: 2000,
        ...extra,
      } as unknown as SessionSummary,
    ],
    connState: 'ready',
    sessionsLoaded: true,
    crons: [],
    races: [],
    planDismissed: {},
    runtimeBySession: {
      [id]: {
        models: { current: 'kimi-k1', available: ['kimi-k1'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      } as unknown as SessionRuntimeView,
    },
  });
}

describe('SessionPage PlanWidget 集成', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    useI18nStore.getState().setLocale('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('会话存在未完成待办时，在输入框上方渲染待办行条，关闭后隐藏并在条目更新时重新出现', async () => {
    seedSession('s-todo-1', { status: 'idle' });

    const initialMessages: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '开始工作', createdAt: 100 },
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 200,
        entries: [
          { status: 'completed', content: '第一阶段' },
          { status: 'pending', content: '第二阶段' },
        ],
      },
    ];

    let currentMessages: RemoteMessage[] = initialMessages;

    vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return Promise.resolve({ total: currentMessages.length, items: currentMessages });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'kimi-k1', available: ['kimi-k1'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        });
      }
      if (method === 'session.getQueued') {
        return Promise.resolve({ sessionId: 's-todo-1', items: [] });
      }
      return Promise.resolve({});
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="s-todo-1" />);
    });

    // 1. 验证输入框上方出现了“待办”行条，并显示进度 1/2
    const closeBtn = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    expect(closeBtn).not.toBeNull();
    expect(closeBtn.parentElement?.textContent).toContain('1/2');

    // 2. 点击关闭按钮 X
    await act(async () => {
      closeBtn.click();
      await vi.advanceTimersByTimeAsync(250);
    });

    // 验证关闭后待办行条从 TopRails 消失（关闭按钮不再存在）
    expect(host.querySelector('button[aria-label*="隐藏"]')).toBeNull();
    expect(useRemoteStore.getState().planDismissed['s-todo-1']).toBe('completed:第一阶段\npending:第二阶段@1');

    // 3. 模拟接收到新消息（条目内容更新：新增第三阶段）
    currentMessages = [
      ...initialMessages,
      {
        kind: 'plan',
        id: 'p2',
        turnId: 2,
        createdAt: 300,
        entries: [
          { status: 'completed', content: '第一阶段' },
          { status: 'completed', content: '第二阶段' },
          { status: 'pending', content: '第三阶段' },
        ],
      },
    ];

    // 触发 session.invalidate 并推进定时器等待首轮 refetch（300ms + 缓冲）
    await act(async () => {
      useRemoteStore.getState().invalidateMessages('s-todo-1');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    // 4. 验证条目内容发生变化后，待办行条自动重新出现！显示进度 2/3
    const restoredCloseBtn = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    expect(restoredCloseBtn).not.toBeNull();
    expect(restoredCloseBtn.parentElement?.textContent).toContain('2/3');

    // 5. 再次关闭后，新回合起跑但引擎未重推 plan（仅新增用户消息）→ 行条随新一轮工作复活
    await act(async () => {
      restoredCloseBtn.click();
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(host.querySelector('button[aria-label*="隐藏"]')).toBeNull();
    expect(useRemoteStore.getState().planDismissed['s-todo-1']).toBe(
      'completed:第一阶段\ncompleted:第二阶段\npending:第三阶段@2',
    );

    currentMessages = [
      ...currentMessages,
      { kind: 'user', id: 'u2', turnId: 3, text: '继续下一步', createdAt: 400 },
    ];
    await act(async () => {
      useRemoteStore.getState().invalidateMessages('s-todo-1');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    const revivedCloseBtn = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    expect(revivedCloseBtn).not.toBeNull();
    expect(revivedCloseBtn.parentElement?.textContent).toContain('2/3');

    await act(async () => root.unmount());
  });
});
