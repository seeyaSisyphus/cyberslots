/**
 * @vitest-environment jsdom
 *
 * 回退到提问的移动端整链路回归：mock RPC client 与 remoteStore，
 * 渲染 SessionPage 并走完「长按提问 → 回退到此处 → 确认回退 → 截断窗口重渲染」
 * 全流程，捕获任何渲染期 TypeError（用户实测报
 * "Cannot read properties of undefined (reading 'length')"）。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

// jsdom 缺失 API stub
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;


// ---- mock RPC client（工厂内不用外部变量，防 vi.mock 提升） ------------------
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

const callMock = vi.spyOn(client, 'call');

let now = 1_700_000_000_000;

function um(kind: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: `m${now++}`, turnId: 1, createdAt: now, kind, ...over };
}

function seedSession(id: string, msgs: Array<Record<string, unknown>>): void {
  const st = useRemoteStore.getState();
  useRemoteStore.setState({
    sessions: [
      {
        id,
        title: '测试会话',
        engine: 'codex',
        status: 'idle',
        cwd: 'D:/proj',
        updatedAt: now,
        createdAt: now,
      } as never,
      ...st.sessions,
    ],
  });
  callMock.mockImplementation((method: string) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({
        id,
        title: '测试会话',
        engine: 'codex',
        status: 'idle',
        cwd: 'D:/proj',
        modelId: 'gpt-5',
        createdAt: now,
        updatedAt: now,
      });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve({
        models: { current: 'gpt-5', available: ['gpt-5'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      });
    }
    if (method === 'session.getMessagesTail') {
      return Promise.resolve({ total: msgs.length, items: msgs });
    }
    if (method === 'session.getMessages') {
      return Promise.resolve({ total: msgs.length, items: msgs });
    }
    if (method === 'session.undoPreview') {
      return Promise.resolve({ files: [], unattributed: 0 });
    }
    if (method === 'session.undo') {
      return Promise.resolve({ text: '被回退的提问' });
    }
    if (method === 'session.getUserImages') {
      return Promise.resolve({});
    }
    return Promise.resolve({});
  });
}

describe('SessionPage 回退提问整链路', () => {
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

  it('渲染含 plan / ask_user / 工具组 / turn_end 的消息流不抛错', async () => {
    const msgs = [
      um('user', { text: '第一问' }),
      um('thinking', { text: '思考', streaming: false }),
      um('tool_call', { toolKind: 'read', toolName: 'read', title: 'Read a.ts', status: 'completed' }),
      um('text', { text: '第一答', streaming: false }),
      um('turn_end', { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } }),
      um('user', { text: '第二问' }),
      um('plan', { entries: [{ content: '任务A', status: 'completed' }, { content: '任务B', status: 'pending' }] }),
      um('ask_user', {
        question: '选哪个？',
        requestId: 'req-1',
        options: [{ optionId: 'a', name: '甲', kind: 'allow_once' }],
        answeredOptionId: 'a',
      }),
      um('text', { text: '第二答', streaming: false }),
      um('turn_end', { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 8 } }),
    ];
    seedSession('s-test', msgs);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const errors: unknown[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      const first = args[0];
      if (first instanceof Error) errors.push(first);
      else origError(...(args as [unknown, ...unknown[]]));
    };

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-test" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
      expect(errors).toEqual([]);
    } finally {
      console.error = origError;
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('长按提问 → 回退到此处 → 确认回退 → 截断重渲染全链路不抛错', async () => {
    // 「回退较早提问」：窗口里第一问在 plan/ask_user/工具组之前
    const msgs = [
      um('user', { text: '较早的提问' }),
      um('thinking', { text: '思考', streaming: false }),
      um('tool_call', { toolKind: 'read', toolName: 'read', title: 'Read a.ts', status: 'completed' }),
      um('tool_call', { toolKind: 'execute', toolName: 'bash', title: 'npm test', status: 'completed' }),
      um('plan', { entries: [{ content: '任务A', status: 'completed' }, { content: '任务B', status: 'in_progress' }] }),
      um('text', { text: '较早的回答', streaming: false }),
      um('turn_end', { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } }),
      um('user', { text: '后来的提问' }),
      um('text', { text: '后来的回答', streaming: false }),
      um('turn_end', { stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 2 } }),
    ];
    // undo 后服务端返回的截断消息（回退掉「后来的提问」）
    const afterUndo = msgs.slice(0, 7);
    let current = msgs;
    seedSession('s-undo', msgs);
    callMock.mockImplementation((method: string) => {
      if (method === 'session.undo') {
        current = afterUndo;
        return Promise.resolve({ text: '后来的提问' });
      }
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return Promise.resolve({ total: current.length, items: current });
      }
      if (method === 'session.undoPreview') {
        return Promise.resolve({ files: [{ path: 'D:/proj/a.ts', name: 'a.ts', adds: 2, dels: 1, status: 'modified', sessions: 1 }], unattributed: 0 });
      }
      if (method === 'session.getMeta') {
        return Promise.resolve({ id: 's-undo', title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', createdAt: now, updatedAt: now });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({ models: { current: 'gpt-5', available: ['gpt-5'] }, modes: { current: 'default', available: ['default'], planMode: false } });
      }
      return Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const errors: unknown[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      const first = args[0];
      if (first instanceof Error) errors.push(first);
      else origError(...(args as [unknown, ...unknown[]]));
    };

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-undo" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      // 1. 找到 user 气泡（后来的提问是列表里第二个 user 气泡文本）
      // 注意：外层 data-item-key 包装的 textContent 也是纯文本，必须取最深的那个
      // 文本 div，mousedown 才能冒泡经过绑定了 useLongPress 的 max-w-[85%] 容器。
      // 限定在消息流 [data-msg-id] 内查找——吸顶提问胶囊（QuestionPin）是纯只读
      // 浮动层，其文案与气泡正文相同，不参与长按。
      const bubbles = Array.from(document.querySelectorAll('div')).filter(
        (d) => d.textContent === '后来的提问' && d.closest('[data-msg-id]'),
      );
      const bubble = bubbles[bubbles.length - 1];
      expect(bubble).toBeTruthy();

      // 2. 用 mousedown 模拟长按（useLongPress 同时支持桌面端鼠标长按），
      //    等待超过 threshold 后 PromptActionMenu 会挂到 body。
      const el = bubble as HTMLElement;
      await act(async () => {
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        await new Promise((r) => setTimeout(r, 420));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
      const undoBtn = Array.from(document.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('回退到此处'),
      );
      expect(undoBtn).toBeTruthy();
      if (undoBtn) {
        await act(async () => { undoBtn.click(); });
        // UndoSheet 弹出后等 preview
        await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
        const confirmBtn = Array.from(document.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('确认回退'),
        );
        expect(confirmBtn).toBeTruthy();
        await act(async () => { confirmBtn!.click(); });
        // 回退 RPC + 本地截断 + 对账 refetch 全部走完
        await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
      }
      expect(callMock.mock.calls.some((c) => c[0] === 'session.undo')).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      console.error = origError;
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
