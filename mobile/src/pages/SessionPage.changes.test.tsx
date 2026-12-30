/**
 * @vitest-environment jsdom
 *
 * 手机端文件变更 rail 的真实刷新链路回归：
 * 隐藏后 AI 继续在同一 running 会话编辑文件，必须等变更台账 settle 后重拉并重现；
 * 不能只在下一次 turnEnded / 状态翻转时才发现新清单。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { useI18nStore } from '../i18n';
import { client, useRemoteStore } from '../store/remoteStore';
import type { RemoteMessage, RemoteSessionChangeEntry, SessionRuntimeView, SessionSummary } from '../rpc/protocol';

const SID = 's-changes-running';

/** 本用例的关闭键（跨 beforeEach / 用例内时序共享）。 */
const dismissedKeyRef = { current: '' };

function change(path: string, adds: number): RemoteSessionChangeEntry {
  return { path, name: path.split('/').pop()!, adds, dels: 0, status: 'modified', sessions: 1 };
}

function tool(id: string, status: 'in_progress' | 'completed'): RemoteMessage {
  return { kind: 'tool_call', id, turnId: 2, title: 'Edit b.ts', toolKind: 'edit', toolName: 'edit', status, createdAt: 200 };
}

describe('SessionPage 文件变更 rail 在运行中自动重现', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    useI18nStore.getState().setLocale('zh');
    dismissedKeyRef.current = 'D:/demo/a.ts:1:0:1@2:edit-b:in_progress';
    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [{ id: SID, title: '变更刷新', engine: 'opencode', status: 'running', updatedAt: 100 } as unknown as SessionSummary],
      archivedSessions: [],
      archivedLoaded: true,
      races: [],
      crons: [],
      approvals: [],
      notifications: [],
      settings: undefined,
      runtimeBySession: { [SID]: { models: { current: 'm', available: ['m'] }, modes: { current: 'default', available: ['default'] } } as unknown as SessionRuntimeView },
      messagesInvalidated: {},
      streamBySession: {},
      dispatching: {},
      changesDismissed: { [SID]: dismissedKeyRef.current },
      toast: null,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('隐藏旧清单后，文件工具终态触发延迟补拉；新清单到达即解除隐藏', async () => {
    let entries = [change('D:/demo/a.ts', 1)];
    let messages: RemoteMessage[] = [tool('edit-b', 'in_progress')];
    // 关闭时窗口里的编辑活动是 in_progress 的同一调用：点击时刻即当前活动，
    // 首屏重放不构成新进展（与真实时序一致 —— 关闭发生在终态之前）。
    const changeCalls: number[] = [];
    const changeFreshFlags: boolean[] = [];
    const changeModes: Array<string | undefined> = [];
    const rpcListeners: Array<(method: string, params: unknown) => void> = [];
    vi.spyOn(client, 'onEvent').mockImplementation((listener) => {
      rpcListeners.push(listener);
      return () => {
        const idx = rpcListeners.indexOf(listener);
        if (idx >= 0) rpcListeners.splice(idx, 1);
      };
    });
    vi.spyOn(client, 'call').mockImplementation((method: string, params?: unknown) => {
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return Promise.resolve({ total: messages.length, items: messages });
      }
      if (method === 'session.changesList') {
        changeCalls.push(Date.now());
        changeFreshFlags.push(Boolean((params as { fresh?: boolean } | undefined)?.fresh));
        changeModes.push((params as { mode?: string } | undefined)?.mode);
        return Promise.resolve(entries);
      }
      if (method === 'session.getQueued') return Promise.resolve({ sessionId: SID, items: [] });
      if (method === 'session.getRuntime') return Promise.resolve(useRemoteStore.getState().runtimeBySession[SID]);
      return Promise.resolve({});
    });

    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
      await vi.advanceTimersByTimeAsync(50);
    });
    // 旧清单隐藏（关闭键带编辑活动段或裸签名命中）；编辑卡 in_progress 是点击
    // 时的活动，不构成新进展 —— 首屏不弹出。
    expect(host.textContent).not.toContain('个文件变更');

    // 首次工具活动只抢到了尚未 settle 的旧清单；随后才产生新变更。
    await act(async () => {
      useRemoteStore.getState().handleEvent('session.invalidate', { sessionId: SID });
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(changeCalls.length).toBeGreaterThanOrEqual(2);
    // 编辑证据仍在 in_progress（消息窗尚未更新为终态）：不是新进展，保持隐藏；
    // 真正的重现由下一拍的终态活动 + settle 补拉驱动。
    expect(host.textContent).not.toContain('个文件变更');

    messages = [tool('edit-b', 'completed')];
    await act(async () => {
      useRemoteStore.getState().handleEvent('session.invalidate', { sessionId: SID });
      await vi.advanceTimersByTimeAsync(350);
    });
    // 终态是关闭之后的新进展：台帐新文件可能未到（settle 慢），行条先带旧清单弹出。
    expect(host.textContent).toContain('1 个文件变更');
    const settledCalls = changeCalls.length;

    entries = [change('D:/demo/a.ts', 1), change('D:/demo/b.ts', 2)];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(950);
    });
    expect(changeCalls.length).toBe(settledCalls + 1);
    expect(changeFreshFlags.every((flag) => !flag)).toBe(true);
    expect(host.textContent).toContain('2 个文件变更');
    // 关闭记忆未被新清单覆盖（解除隐藏 ≠ 重新落库），旧键在下次真进展前仍有效。
    expect(useRemoteStore.getState().changesDismissed[SID]).toBe(dismissedKeyRef.current);

    // 显式外部变更失效信号（session.changesInvalidated 经 client.onEvent 推送）走 revalidate 现查
    const beforeExt = changeFreshFlags.length;
    await act(async () => {
      for (const listener of [...rpcListeners]) {
        listener('session.changesInvalidated', { sessionId: SID });
      }
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(changeFreshFlags.length).toBe(beforeExt + 1);
    expect(changeModes[beforeExt]).toBe('revalidate');
  });
});
