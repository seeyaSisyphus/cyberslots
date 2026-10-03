/**
 * @vitest-environment jsdom
 *
 * 首页与会话页 Header 右上角主动刷新对账行为回归：
 *  - 首页：点击右上角刷新按钮触发 refreshAll + pingOnce，并联动拉霸动效；
 *  - 会话页：点击右上角刷新按钮触发尾窗 refetch + runtime 刷新 + pingOnce，并弹出同步胶囊。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

// jsdom 缺失 API stub


// ---- mock RPC client ------------------
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import HomePage from './HomePage';
import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const callMock = vi.spyOn(client, 'call');
const forceReconnectMock = vi.spyOn(client, 'forceReconnect');
const pingOnceMock = vi.spyOn(client, 'pingOnce');
const probeAliveMock = vi.spyOn(client, 'probeAlive');


const now = 1_700_000_000_000;

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

describe('Header 右上角主动刷新与对账', () => {
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [
        { id: 'sess-1', title: '测试会话 1', engine: 'codex', status: 'idle', cwd: 'D:/proj', updatedAt: now, createdAt: now } as never,
      ],
      digests: {},
      approvals: [],
      notifications: [],
      crons: [],
      settings: undefined,
      toast: null,
      queues: {},
    });

    callMock.mockImplementation((method: string) => {
      if (method === 'session.list') {
        return Promise.resolve([
          { id: 'sess-1', title: '测试会话 1', engine: 'codex', status: 'idle', cwd: 'D:/proj', updatedAt: now, createdAt: now },
        ]);
      }
      if (method === 'engine.listAvailable' || method === 'project.list' || method === 'workspace.list' || method === 'cron.list' || method === 'approval.list' || method === 'notification.list') {
        return Promise.resolve([]);
      }
      if (method === 'session.getMeta') {
        return Promise.resolve({ id: 'sess-1', title: '测试会话 1', engine: 'codex', status: 'idle', cwd: 'D:/proj', modelId: 'gpt-5', createdAt: now, updatedAt: now });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({ models: { current: 'gpt-5', available: ['gpt-5'] }, modes: { current: 'default', available: ['default'], planMode: false } });
      }
      if (method === 'session.getMessagesTail') {
        return Promise.resolve({ total: 1, items: [{ id: 'm1', kind: 'user', text: '你好', createdAt: now }] });
      }
      if (method === 'session.getQueued') {
        return Promise.resolve({ sessionId: 'sess-1', items: [] });
      }
      return Promise.resolve({});
    });

    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    if (container) {
      container.remove();
      container = null;
    }
  });

  it('HomePage 渲染右上角刷新按钮，点击触发 refreshAll 与 pingOnce', async () => {
    const root = createRoot(container!);
    roots.push(root);
    await act(async () => {
      root.render(<HomePage />);
    });

    const refreshBtn = container!.querySelector('button[aria-label="刷新"]');
    expect(refreshBtn).toBeTruthy();

    await act(async () => {
      refreshBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(callMock).toHaveBeenCalledWith('session.list');
    expect(pingOnceMock).toHaveBeenCalled();
  });

  it('SessionPage 渲染右上角刷新按钮，点击触发增量对账', async () => {
    const root = createRoot(container!);
    roots.push(root);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-1" />);
    });

    const refreshBtn = container!.querySelector('button[aria-label="刷新"]');
    expect(refreshBtn).toBeTruthy();

    await act(async () => {
      refreshBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(callMock).toHaveBeenCalledWith('session.getMessagesTail', expect.objectContaining({ sessionId: 'sess-1' }), expect.any(Number));
    expect(pingOnceMock).toHaveBeenCalled();
    expect(probeAliveMock).toHaveBeenCalled();
  });
});
