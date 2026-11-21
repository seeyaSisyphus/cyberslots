/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { __resetInterruptedTasksStateForTest } from '../store/interruptedTasks';

const callMock = vi.spyOn(client, 'call');
const SID = 's-page-int';
const now = 1_700_000_000_000;

describe('SessionPage · 重启中断行条与 keepInterrupted 已读豁免', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    __resetInterruptedTasksStateForTest();
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [
        {
          id: SID,
          title: '重启打断详情页',
          engine: 'codex',
          status: 'idle',
          interrupted: { at: now - 5000 },
          cwd: '/repo',
          updatedAt: now,
          createdAt: now - 10_000,
        } as never,
      ],
      digests: {},
      approvals: [],
      settings: undefined,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      dispatching: {},
      runtimeBySession: {},
      refreshSessions: vi.fn().mockResolvedValue(undefined),
    });

    callMock.mockReset();
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getMeta') {
        return Promise.resolve({
          id: SID,
          title: '重启打断详情页',
          engine: 'codex',
          status: 'idle',
          interrupted: { at: now - 5000 },
          cwd: '/repo',
          modelId: 'gpt-5',
          createdAt: now - 10_000,
          updatedAt: now,
        });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          capabilities: { tower: true, goal: true, steer: true, fork: true, compact: true },
        });
      }
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return Promise.resolve({ total: 0, items: [], messages: [] });
      }
      return Promise.resolve({ accepted: true });
    });

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    __resetInterruptedTasksStateForTest();
    vi.restoreAllMocks();
  });

  it('挂载与卸载均以 keepInterrupted: true 调用 session.markRead，且渲染底部恢复行条', async () => {
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(callMock).toHaveBeenCalledWith('session.markRead', { sessionId: SID, keepInterrupted: true });
    expect(host.textContent).toContain('此会话曾因重启中断');
    expect(host.textContent).toContain('继续处理');

    callMock.mockClear();
    await act(async () => {
      root.unmount();
    });
    root = createRoot(host);
    expect(callMock).toHaveBeenCalledWith('session.markRead', { sessionId: SID, keepInterrupted: true });
  });

  it('停留在会话页期间收到 Path B 推来的 unread=true（updatedAt 未变）时立即回写权威已读', async () => {
    useRemoteStore.setState((s) => ({
      sessions: s.sessions.map((x) => (x.id === SID ? { ...x, unread: false } : x)),
    }));
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    callMock.mockClear();

    await act(async () => {
      useRemoteStore.setState((s) => ({
        sessions: s.sessions.map((x) =>
          x.id === SID ? { ...x, unread: true, completedAt: now + 5000 } : x,
        ),
      }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(callMock).toHaveBeenCalledWith('session.markRead', { sessionId: SID, keepInterrupted: true });
  });
});
