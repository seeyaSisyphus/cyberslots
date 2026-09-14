/**
 * @vitest-environment jsdom
 *
 * SessionPage 等待发送队列（QueuePanel）动画集成测试：
 *  - 消息进入队列时挂载 queue-row-in 展开进入动画；
 *  - 消息被手动删除时挂载 queue-row-out 淡出收起动画，220ms 离场期后彻底卸载；
 *  - 消息被出列派发消费时（session.queueConsumed）挂载 queue-row-dispatch 专属出列动画；
 *  - 队列清空时，队列外层行条挂载 rail-row-out 平滑收缩。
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
  class RpcErrorMock extends Error {
    constructor(public code: number, message: string) {
      super(message);
      this.name = 'RpcError';
    }
  }
  return { ...orig, RpcClient: RpcClientMock, RpcError: RpcErrorMock };
});

import SessionPage from './SessionPage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView, SessionSummary } from '../rpc/protocol';
import { haptics } from '../services/haptics';

function seedSession(id: string, extra?: Partial<SessionSummary>): void {
  useRemoteStore.setState({
    sessions: [
      {
        id,
        engine: 'kimi',
        title: '测试排队会话',
        status: 'running',
        updatedAt: 2000,
        ...extra,
      } as unknown as SessionSummary,
    ],
    connState: 'ready',
    sessionsLoaded: true,
    crons: [],
    races: [],
    planDismissed: {},
    queues: {},
    runtimeBySession: {
      [id]: {
        models: { current: 'kimi-k1', available: ['kimi-k1'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      } as unknown as SessionRuntimeView,
    },
  });
}

describe('SessionPage 排队队列动画集成测试', () => {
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

  it('队列项进入时带有 queue-row-in，手动删除时带有 queue-row-out，出列派发时带有 queue-row-dispatch', async () => {
    seedSession('s-q-1');

    // 初始队列有两条消息：item-1 和 item-2
    useRemoteStore.setState({
      queues: {
        's-q-1': [
          { id: 'item-1', text: '第一条排队消息', createdAt: 1000, synced: true },
          { id: 'item-2', text: '第二条排队消息', createdAt: 1001, synced: true },
        ],
      },
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="s-q-1" />);
      await vi.advanceTimersByTimeAsync(50);
    });

    // 1. 验证两条排队项均在场，并应用了 queue-row-in 入场动画
    expect(host.textContent).toContain('第一条排队消息');
    expect(host.textContent).toContain('第二条排队消息');

    const rows = host.querySelectorAll('.queue-row-in');
    expect(rows.length).toBeGreaterThanOrEqual(2);

    // 2. 模拟 item-2 被手动删除：从 queues['s-q-1'] 中移除
    await act(async () => {
      useRemoteStore.setState({
        queues: {
          's-q-1': [
            { id: 'item-1', text: '第一条排队消息', createdAt: 1000, synced: true },
          ],
        },
      });
    });

    // 验证 item-2 并没有瞬间消失（杜绝 1 帧空白），而是挂载了 queue-row-out 离场动画
    const deletedRow = host.querySelector('.queue-row-out');
    expect(deletedRow).not.toBeNull();
    expect(deletedRow?.textContent).toContain('第二条排队消息');

    // 前进 230ms 动画期结束，item-2 彻底卸载
    await act(async () => {
      await vi.advanceTimersByTimeAsync(230);
    });
    expect(host.textContent).not.toContain('第二条排队消息');

    // 3. 模拟 item-1 出列被消费（桌面派发消费 session.queueConsumed）
    await act(async () => {
      useRemoteStore.getState().noteQueueConsumed('s-q-1', { id: 'item-1', text: '第一条排队消息' });
      useRemoteStore.setState({
        queues: {
          's-q-1': [],
        },
      });
    });

    // 验证 item-1 挂载了专属的 queue-row-dispatch 出列动画
    const dispatchedRow = host.querySelector('.queue-row-dispatch');
    expect(dispatchedRow).not.toBeNull();
    expect(dispatchedRow?.textContent).toContain('第一条排队消息');

    // 动画播放完成后彻底卸载，队列外层也随之平滑退出（220ms单行出列 + 240ms整条收缩）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(host.querySelector('.queue-row-dispatch')).toBeNull();
    expect(host.querySelector('.queue-bump')).toBeNull();
    // 消息流中成功桥接出该项的用户气泡
    expect(host.textContent).toContain('第一条排队消息');
  });

  it('点击等待发送队列头部切换展开/折叠时触发 light 触觉反馈', async () => {
    const impactSpy = vi.spyOn(haptics, 'impact');
    seedSession('s-q-2');
    useRemoteStore.setState({
      queues: {
        's-q-2': [
          { id: 'item-1', text: '待发送消息', createdAt: 1000, synced: true },
        ],
      },
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="s-q-2" />);
      await vi.advanceTimersByTimeAsync(50);
    });
    const toggleBtn = host.querySelector('.queue-bump button') as HTMLButtonElement;
    expect(toggleBtn).not.toBeNull();

    await act(async () => {
      toggleBtn.click();
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(impactSpy).toHaveBeenCalledWith('light');
  });
});
