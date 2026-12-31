/**
 * @vitest-environment jsdom
 *
 * SessionPage 首屏 5001 错误可见性与重试恢复测试：
 *  - `5001 session_messages_degraded`：不再无限停在「加载中…」，展示明确错误提示与重试按钮，发送按钮保持禁用；
 *  - 点击重试恢复成功后错误态消失、消息上屏、发送恢复可用；
 *  - `5001 session_messages_unstable`：展示一致性读取失败提示；
 *  - 非 5001 瞬态错误（如超时）：维持轻量「加载中…」，不误报损坏。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { callSpy } = vi.hoisted(() => ({
  callSpy: vi.fn(),
}));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), { call: callSpy }),
);

import { RpcError } from '../rpc/client';
import SessionPage from './SessionPage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView, SessionSummary } from '../rpc/protocol';

function seedSession(id: string): void {
  useRemoteStore.setState({
    sessions: [
      {
        id,
        engine: 'dsh',
        title: 'GitHub CI故障排查',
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
        models: { current: 'deepseek', available: ['deepseek'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      } as unknown as SessionRuntimeView,
    },
  });
}

async function flushTicks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('SessionPage 首屏 5001 错误提示与重试', () => {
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

  it('5001 session_messages_degraded：展示错误态与重试按钮，不卡「加载中…」，重试成功后恢复上屏', async () => {
    const sid = 'sess-degraded-1';
    seedSession(sid);
    let fail = true;
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') {
        if (fail) return Promise.reject(new RpcError(5001, 'session_messages_degraded'));
        return Promise.resolve({
          total: 1,
          items: [{ id: 'm1', kind: 'text', turnId: 1, text: '已恢复消息', streaming: false, createdAt: 1 }],
        });
      }
      return Promise.resolve({});
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={sid} />);
    });
    await flushTicks();

    const alert = host.querySelector('[data-testid="session-initial-load-error"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('会话消息读取异常');
    expect(alert?.textContent).toContain('桌面端消息存储存在损坏或降级状态');
    expect(host.textContent).not.toContain('加载中…');

    const retryBtn = alert?.querySelector('button');
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.textContent).toContain('重试');

    const sendBtnDuringErr = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(sendBtnDuringErr?.disabled).toBe(true);

    fail = false;
    await act(async () => {
      retryBtn!.click();
    });
    await flushTicks();

    expect(host.querySelector('[data-testid="session-initial-load-error"]')).toBeNull();
    expect(host.textContent).toContain('已恢复消息');

    await act(async () => root.unmount());
  });

  it('5001 session_messages_unstable：展示一致性读取失败提示', async () => {
    const sid = 'sess-unstable-1';
    seedSession(sid);
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') {
        return Promise.reject(new RpcError(5001, 'session_messages_unstable'));
      }
      return Promise.resolve({});
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={sid} />);
    });
    await flushTicks();

    const alert = host.querySelector('[data-testid="session-initial-load-error"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('桌面端消息正在频繁更新');

    await act(async () => root.unmount());
  });

  it('非 5001 瞬态错误（如 timeout）：保持轻量「加载中…」，不误报存储损坏', async () => {
    const sid = 'sess-timeout-1';
    seedSession(sid);
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') {
        return Promise.reject(new RpcError(-32000, 'timeout'));
      }
      return Promise.resolve({});
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={sid} />);
    });
    await flushTicks();

    expect(host.querySelector('[data-testid="session-initial-load-error"]')).toBeNull();
    expect(host.textContent).toContain('加载中…');

    await act(async () => root.unmount());
  });
});
