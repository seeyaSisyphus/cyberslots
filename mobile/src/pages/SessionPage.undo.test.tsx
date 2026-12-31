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



// ---- mock RPC client（工厂内不用外部变量，防 vi.mock 提升） ------------------
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { client } from '../store/remoteStore';
import { RpcError } from '../rpc/client';

const callMock = vi.spyOn(client, 'call');

/** 手机上传文档的 wire 载荷（name/mime/dataBase64，与主进程 remote-attachments 同形）。 */
const DOC_PAYLOAD = { name: '需求.pdf', mime: 'application/pdf', dataBase64: 'JVBERi0=' };

/** 会话状态翻转（本机队列自动派发的触发闸：busy true → false）。 */
function setSessionStatus(id: string, status: string): void {
  useRemoteStore.setState((st) => ({
    sessions: st.sessions.map((s) => (s.id === id ? ({ ...s, status } as never) : s)),
  }));
}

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
      um('user', { text: '后来的提问', turnId: 2 }),
      um('text', { text: '后来的回答', streaming: false, turnId: 2 }),
      um('turn_end', { stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 2 }, turnId: 2 }),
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

    useRemoteStore.setState({ drafts: { 's-undo': '正在编辑的草稿' } });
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
        await act(async () => {
          useRemoteStore.setState((st) => ({
            streamBySession: {
              ...st.streamBySession,
              's-undo': { turnId: 2, text: '后来的回答', ended: true },
            },
          }));
        });
        await act(async () => { confirmBtn!.click(); });
        // 回退 RPC + 本地截断 + 对账 refetch 全部走完
        await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
      }
      expect(callMock.mock.calls.some((c) => c[0] === 'session.undo')).toBe(true);
      expect(document.body.textContent).not.toContain('后来的回答');
      expect(document.body.textContent).toContain('较早的回答');
      expect(useRemoteStore.getState().streamBySession['s-undo']).toBeUndefined();
      expect(useRemoteStore.getState().drafts['s-undo']).toBe('正在编辑的草稿\n\n后来的提问');
      expect(errors).toEqual([]);
    } finally {
      console.error = origError;
      await act(async () => root.unmount());
      host.remove();
    }
  });

  // 破坏性自检：移除 stopLossOnUndoTimeout 分支（或只把超时调大而不做止损），
  // 本用例即红（textarea 为空、toast 走 undoFailed、确认框仍开着）。
  it('session.undo 回包超时：按预览正文回填输入框并关闭确认框（不再误报回退失败）', async () => {
    const msgs = [
      um('user', { text: '超时回填的提问' }),
      um('text', { text: '回答', streaming: false }),
      um('turn_end', { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }),
    ];
    seedSession('s-undo-timeout', msgs);
    useRemoteStore.setState({ drafts: { 's-undo-timeout': '超时前正在编辑' } });
    callMock.mockImplementation((method: string) => {
      if (method === 'session.undo') return Promise.reject(new RpcError(-32000, 'timeout'));
      if (method === 'session.undoPreview') return Promise.resolve({ files: [], unattributed: 0 });
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return Promise.resolve({ total: msgs.length, items: msgs });
      }
      if (method === 'session.getMeta') {
        return Promise.resolve({ id: 's-undo-timeout', title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', createdAt: now, updatedAt: now });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({ models: { current: 'gpt-5', available: ['gpt-5'] }, modes: { current: 'default', available: ['default'], planMode: false } });
      }
      return Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-undo-timeout" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      const bubbles = Array.from(document.querySelectorAll('div')).filter(
        (d) => d.textContent === '超时回填的提问' && d.closest('[data-msg-id]'),
      );
      const bubble = bubbles[bubbles.length - 1] as HTMLElement | undefined;
      expect(bubble).toBeTruthy();

      await act(async () => {
        bubble!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        await new Promise((r) => setTimeout(r, 420));
        bubble!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
      const undoBtn = Array.from(document.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('回退到此处'),
      );
      expect(undoBtn).toBeTruthy();
      await act(async () => { undoBtn!.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      const confirmBtn = Array.from(document.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('确认回退'),
      );
      expect(confirmBtn).toBeTruthy();
      await act(async () => { confirmBtn!.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 120)); });

      expect(callMock.mock.calls.some((c) => c[0] === 'session.undo')).toBe(true);
      // 超时止损：正文回到输入框（至少不让用户已输入的内容凭空消失）。
      const textarea = document.querySelector('textarea') as HTMLTextAreaElement | null;
      expect(textarea?.value).toBe('超时前正在编辑\n\n超时回填的提问');
      expect(useRemoteStore.getState().toast?.message).toContain('回退回包超时');
      // 确认框已关闭：再次回退必然 4000 not found，不能把用户困在重试里。
      expect(
        Array.from(document.querySelectorAll('button')).some((b) => b.textContent?.includes('确认回退')),
      ).toBe(false);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  // 破坏性自检（契约 203）：删掉 handleConfirmUndo 里的
  // `if (res.documents?.length) setDocs(draftDocumentsFromPayload(res.documents))`
  // → 本用例红（draftDocs 为空、chip 不上屏、重发载荷没有文档）。
  it('回退带文档的提问：documents 回填草稿、chip 上屏、可直接重发且重发后草稿清空', async () => {
    const msgs = [
      um('user', { text: '带文档的提问' }),
      um('text', { text: '回答', streaming: false }),
      um('turn_end', { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }),
    ];
    seedSession('s-undo-doc', msgs);
    callMock.mockImplementation((method: string) => {
      if (method === 'session.undo') return Promise.resolve({ text: '带文档的提问', documents: [DOC_PAYLOAD] });
      if (method === 'session.undoPreview') return Promise.resolve({ files: [], unattributed: 0 });
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return Promise.resolve({ total: msgs.length, items: msgs });
      }
      if (method === 'session.getMeta') {
        return Promise.resolve({ id: 's-undo-doc', title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', createdAt: now, updatedAt: now });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({ models: { current: 'gpt-5', available: ['gpt-5'] }, modes: { current: 'default', available: ['default'], planMode: false } });
      }
      return Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-undo-doc" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      const bubbles = Array.from(document.querySelectorAll('div')).filter(
        (d) => d.textContent === '带文档的提问' && d.closest('[data-msg-id]'),
      );
      const bubble = bubbles[bubbles.length - 1] as HTMLElement | undefined;
      expect(bubble).toBeTruthy();

      await act(async () => {
        bubble!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        await new Promise((r) => setTimeout(r, 420));
        bubble!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
      const undoBtn = Array.from(document.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('回退到此处'),
      );
      expect(undoBtn).toBeTruthy();
      await act(async () => { undoBtn!.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      const confirmBtn = Array.from(document.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('确认回退'),
      );
      expect(confirmBtn).toBeTruthy();
      await act(async () => { confirmBtn!.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 150)); });

      // ① 文档回到草稿真源（store）+ chip 上屏（原始文件名，不带落盘 uuid）
      const drafts = useRemoteStore.getState().draftDocs['s-undo-doc'] ?? [];
      expect(drafts.map((d) => d.name)).toEqual(['需求.pdf']);
      expect(drafts[0]?.size).toBe(5); // base64 'JVBERi0=' → 5 字节（按填充精确反算）
      expect(document.body.textContent).toContain('需求.pdf');
      // ② 正文同时回填
      const textarea = document.querySelector('textarea') as HTMLTextAreaElement | null;
      expect(textarea?.value).toBe('带文档的提问');

      // ③ 可直接重发：发送钮可用 → 点击 → session.send 载荷含该文档
      const sendBtn = document.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
      expect(sendBtn).toBeTruthy();
      expect(sendBtn!.disabled).toBe(false);
      await act(async () => {
        sendBtn!.click();
        await new Promise((r) => setTimeout(r, 80));
      });
      const sendCall = callMock.mock.calls.find((c) => c[0] === 'session.send');
      expect(sendCall).toBeTruthy();
      const payload = sendCall![1] as { text: string; attachments?: unknown };
      expect(payload.text).toBe('带文档的提问');
      expect(payload.attachments).toEqual([DOC_PAYLOAD]);
      // ④ 发送成功清空草稿：重发后 chip 不得残留在输入框
      expect(useRemoteStore.getState().draftDocs['s-undo-doc'] ?? []).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  // 破坏性自检（契约 203）：把 dispatchLocalQueued 里 doSend 的末参
  // `head.documentDatas` 去掉 → 本用例红（载荷只剩 text，没有文档）。
  it('本机队列带文档补发：session.send 载荷含该文档、出队且不残留草稿', async () => {
    const msgs = [
      um('user', { text: '先前的提问' }),
      um('text', { text: '回答', streaming: false }),
      um('turn_end', { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }),
    ];
    seedSession('s-queue-doc', msgs);
    // 初始 busy（running）：回合收尾翻 idle 才会触发本机队列自动派发。
    setSessionStatus('s-queue-doc', 'running');
    useRemoteStore.setState({
      queues: {
        's-queue-doc': [
          { id: 'q-doc-1', text: '队列里带文档的提问', createdAt: now, documentCount: 1, documentDatas: [DOC_PAYLOAD] },
        ],
      },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-queue-doc" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
      await act(async () => {
        setSessionStatus('s-queue-doc', 'idle');
        await new Promise((r) => setTimeout(r, 100));
      });

      const sendCall = callMock.mock.calls.find((c) => c[0] === 'session.send');
      expect(sendCall).toBeTruthy();
      const payload = sendCall![1] as { text: string; attachments?: unknown };
      expect(payload.text).toBe('队列里带文档的提问');
      expect(payload.attachments).toEqual([DOC_PAYLOAD]);
      // 出队 + 草稿不残留（补发用的是队列项里的 documentDatas，不回填输入框）
      expect(useRemoteStore.getState().queues['s-queue-doc'] ?? []).toEqual([]);
      expect(useRemoteStore.getState().draftDocs['s-queue-doc'] ?? []).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  // goal 队列项的补发出口（resendGoal）单独覆盖：走 session.goalSet 而不是
  // session.send，文档同样必须随 `attachments` 上送。
  it('本机队列 goal 项带文档补发：session.goalSet 载荷含该文档', async () => {
    const msgs = [
      um('user', { text: '先前的提问' }),
      um('text', { text: '回答', streaming: false }),
      um('turn_end', { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }),
    ];
    seedSession('s-queue-goal', msgs);
    setSessionStatus('s-queue-goal', 'running');
    useRemoteStore.setState({
      queues: {
        's-queue-goal': [
          { id: 'q-goal-1', text: '队列里的目标提问', createdAt: now, goal: true, documentCount: 1, documentDatas: [DOC_PAYLOAD] },
        ],
      },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-queue-goal" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
      await act(async () => {
        setSessionStatus('s-queue-goal', 'idle');
        await new Promise((r) => setTimeout(r, 100));
      });

      const goalCall = callMock.mock.calls.find((c) => c[0] === 'session.goalSet');
      expect(goalCall).toBeTruthy();
      const payload = goalCall![1] as { text: string; attachments?: unknown };
      expect(payload.text).toBe('队列里的目标提问');
      expect(payload.attachments).toEqual([DOC_PAYLOAD]);
      expect(useRemoteStore.getState().queues['s-queue-goal'] ?? []).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
