/**
 * @vitest-environment jsdom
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
import type { RemoteCronTask, SessionRuntimeView, SessionSummary } from '../rpc/protocol';

describe('SessionPage 定时任务角标数量显示', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return { total: 0, items: [] };
      }
      if (method === 'session.getRuntime') {
        return {
          models: { current: 'kimi-k1', available: ['kimi-k1'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        };
      }
      return {};
    });
    useI18nStore.setState({ locale: 'zh' });
    host = document.createElement('div');
    document.body.appendChild(host);

    useRemoteStore.setState({
      sessions: [
        {
          id: 'sess-cron-badge-1',
          engine: 'kimi',
          title: '定时任务测试会话',
          updatedAt: 2000,
        } as unknown as SessionSummary,
      ],
      connState: 'ready',
      sessionsLoaded: true,
      crons: [],
      races: [],
      runtimeBySession: {
        'sess-cron-badge-1': {
          models: { current: 'kimi-k1', available: ['kimi-k1'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        } as unknown as SessionRuntimeView,
      },
    });
  });

  afterEach(() => {
    host.remove();
  });

  it('当对话只有 1 个绑定定时任务时，标题右侧角标仍显示数量 1', async () => {
    const task1: RemoteCronTask = {
      id: 'cron-1',
      name: '每日报告',
      enabled: true,
      engine: 'kimi',
      cron: '0 9 * * *',
      prompt: 'test',
      sessionId: 'sess-cron-badge-1',
      createdAt: 1000,
    };

    useRemoteStore.setState({ crons: [task1] });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-cron-badge-1" />);
    });
    const cronBtn = host.querySelector('button[aria-label="查看本对话定时任务"]');
    expect(cronBtn).not.toBeNull();
    // 关键断言：即使只有 1 个任务，也必须显示数字 1
    expect(cronBtn?.textContent?.trim()).toBe('1');
  });

  it('当对话有 2 个绑定定时任务时，显示数量 2', async () => {
    const task1: RemoteCronTask = {
      id: 'cron-1',
      name: '每日报告 1',
      enabled: true,
      engine: 'kimi',
      cron: '0 9 * * *',
      prompt: 'test 1',
      sessionId: 'sess-cron-badge-1',
      createdAt: 1000,
    };
    const task2: RemoteCronTask = {
      id: 'cron-2',
      name: '每日报告 2',
      enabled: true,
      engine: 'kimi',
      cron: '0 18 * * *',
      prompt: 'test 2',
      sessionId: 'sess-cron-badge-1',
      createdAt: 1000,
    };

    useRemoteStore.setState({ crons: [task1, task2] });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-cron-badge-1" />);
    });

    const cronBtn = host.querySelector('button[aria-label="查看本对话定时任务"]');
    expect(cronBtn).not.toBeNull();
    expect(cronBtn?.textContent?.trim()).toBe('2');
  });
});
