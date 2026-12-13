/**
 * @vitest-environment jsdom
 *
 * 慢上行多图发送回归（用户实测「三张图基本发不出去」）：
 *  - session.send 首次超时（-32000）→ 消息进本机兜底队列（带 retryNonce）；
 *  - 会话保持 idle（busy 永不翻转，旧的派发 effect 不触发）时，
 *    5s tick 必须自动补发该兜底项；
 *  - 补发复用同一 nonce（服务端 120s 去重，不会重复投递），成功后队列清空。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

// jsdom 缺失 API stub


// ---- mock RPC client（工厂内不用外部变量，防 vi.mock 提升） ------------------
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { RpcError } from '../rpc/client';

const callMock = vi.spyOn(client, 'call');

const now = 1_700_000_000_000;

function seedIdleSession(id: string): void {
  const st = useRemoteStore.getState();
  useRemoteStore.setState({
    sessions: [
      { id, title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', updatedAt: now, createdAt: now } as never,
      ...st.sessions,
    ],
  });
  callMock.mockImplementation((method: string) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({ id, title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', modelId: 'gpt-5', createdAt: now, updatedAt: now });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve({ models: { current: 'gpt-5', available: ['gpt-5'] }, modes: { current: 'default', available: ['default'], planMode: false } });
    }
    return Promise.resolve({});
  });
}

function typeIntoComposer(text: string): void {
  const ta = document.querySelector('textarea');
  expect(ta).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(ta, text);
  ta!.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('SessionPage 超时兜底自动补发', () => {
  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [],
      digests: {},
      approvals: [],
      settings: undefined,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      dispatching: {},
      runtimeBySession: {},
    });
    callMock.mockClear();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('session.send 超时 → 入本机队列 → tick 自动补发（同 nonce）→ 成功清队', async () => {
    seedIdleSession('s-retry');
    const sendNonces: string[] = [];
    let sendAttempts = 0;
    const baseImpl = callMock.getMockImplementation()!;
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'session.send') {
        sendAttempts += 1;
        sendNonces.push(String((params as { nonce?: string })?.nonce ?? ''));
        // 首次模拟慢上行超时；后续（tick 补发）成功
        if (sendAttempts === 1) return Promise.reject(new RpcError(-32000, 'timeout'));
        return Promise.resolve({ accepted: true, messageId: 'srv-m1' });
      }
      return baseImpl(method);
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-retry" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 60)); });

      // 输入并发送（会话 idle → 直发路径）
      await act(async () => { typeIntoComposer('带三张图的消息'); });
      const sendBtn = Array.from(document.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === '发送');
      expect(sendBtn).toBeTruthy();
      await act(async () => { sendBtn!.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 120)); });

      // 首次超时：消息进本机兜底队列（带 retryNonce），输入框已清空不重复
      expect(sendAttempts).toBe(1);
      const queued = useRemoteStore.getState().queues['s-retry'] ?? [];
      expect(queued.length).toBe(1);
      expect(queued[0]!.retryNonce).toBe(sendNonces[0]);

      // 会话全程 idle、busy 不翻转：旧实现到此为止（永远卡住）；
      // 5s tick 应自动补发——等对账 + 补发完成（tick 5s + 余量）。
      await act(async () => { await new Promise((r) => setTimeout(r, 6500)); });

      expect(sendAttempts).toBeGreaterThanOrEqual(2);
      expect(sendNonces[1]).toBe(sendNonces[0]); // 同 nonce，服务端去重
      expect((useRemoteStore.getState().queues['s-retry'] ?? []).length).toBe(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 25_000);

  it('archivedView=true 只读归档视图不渲染历史重试操作按钮（立即重试/取消/重试当前任务）', async () => {
    const archivedSession = {
      id: 's-arch',
      title: '归档会话',
      engine: 'codex',
      status: 'idle',
      cwd: 'D:/proj',
      updatedAt: now,
      createdAt: now,
      archived: true,
    };
    useRemoteStore.setState({
      archivedLoaded: true,
      archivedSessions: [archivedSession as never],
    });
    callMock.mockImplementation((method: string) => {
      if (method === 'session.archivedList') {
        return Promise.resolve([archivedSession]);
      }
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return Promise.resolve({
          items: [
            {
              kind: 'error',
              id: 'arch-err-1',
              turnId: 1,
              createdAt: now,
              message: 'HTTP 429 rate limit',
              retry: { attempt: 2, maxAttempts: 3, exhausted: true, reason: 'rate-limit' },
            },
          ],
          total: 1,
        });
      }
      return Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-arch" archivedView />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(host.textContent).toContain('已重试 2 次仍失败');
      const labels = Array.from(host.querySelectorAll('button')).map((b) => b.textContent?.trim());
      expect(labels).not.toContain('立即重试');
      expect(labels).not.toContain('取消');
      expect(labels).not.toContain('重试当前任务');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
