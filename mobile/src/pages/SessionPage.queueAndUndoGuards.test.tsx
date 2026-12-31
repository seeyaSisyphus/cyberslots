// @vitest-environment jsdom
/**
 * F8 & F9 对抗审计回归测试（真实执行 `useSessionSendAndQueue` 与 `useSessionActions` hooks）：
 *  1) F8: 用户已删除的队列项在在途发送失败 / 4005 fallback 失败时绝不复活；
 *     已归档/已关闭会话不复活；`q.synced` 走 4005 fallback 失败时经 `session.getQueued` 对账，不造虚假本地副本；
 *  2) F9: `handleRequestUndo` 在切会话/连点下丢弃迟到 `undoPreview`；
 *     `handleConfirmUndo` 切走后不污染目标会话 B 的输入/文档/弹窗，而是仅写回原会话 A 的草稿槽并使 A 消息失效。
 */
import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { RpcError } from '../rpc/client';
import type { QueuedMessage } from '../store/remoteStore';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { useSessionSharedRefs } from './session/sessionSharedRefs';
import { useSessionActions, type UseSessionActionsResult } from './session/useSessionActions';
import { useSessionSendAndQueue, type UseSessionSendAndQueueResult } from './session/useSessionSendAndQueue';
import { editQueuedItemAction, type SessionQueueActionsHost } from './session/sessionQueueActions';
import { selectionChipLabeler } from '@shared/selectionChips';

const callMock = vi.spyOn(client, 'call');
const roots: Root[] = [];

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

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
    drafts: {},
    draftImages: {},
    draftFiles: {},
  });
  callMock.mockReset();
});

afterEach(async () => {
  while (roots.length > 0) {
    const r = roots.pop();
    await act(async () => {
      r?.unmount();
    });
  }
  document.body.innerHTML = '';
});

describe('F8 · 移动端队列发送/引导失败恢复守卫', () => {
  function mountQueueHarness(sid: string) {
    let api!: UseSessionSendAndQueueResult;
    function Harness({ sessionId }: { sessionId: string }) {
      const session = useRemoteStore((s) => s.sessions.find((x) => x.id === sessionId));
      const queue = useRemoteStore((s) => s.queues[sessionId]);
      const tailLoadedRef = useRef(true);
      const cancelSkipRef = useRef(new Set<string>());
      const inputRef = useRef<HTMLTextAreaElement>(null);
      const dispatchedIdsRef = useRef(new Set<string>());
      const steerBridgeSkipRef = useRef(new Set<string>());
      const [goalMode, setGoalMode] = React.useState(false);
      const [, setXagentOpen] = React.useState(false);
      const [docs, setDocs] = React.useState<never[]>([]);
      const [steeringId, setSteeringId] = React.useState<string | null>(null);
      const [cancellingId, setCancellingId] = React.useState<string | null>(null);
      api = useSessionSendAndQueue({
        sessionId,
        session,
        runtime: undefined,
        isZh: true,
        tailLoaded: true,
        tailLoadedRef,
        goalMode,
        setGoalMode,
        setXagentOpen,
        goalCapable: true,
        goalLiveEdit: false,
        cancelSkipRef,
        input: '',
        setInput: () => undefined,
        images: [],
        setImages: () => undefined,
        fileChips: [],
        setDraftFiles: () => undefined,
        docs,
        docPayload: [],
        setDocs: setDocs as never,
        ensureDocsSendable: () => true,
        clearDrafts: () => undefined,
        restoreDrafts: () => undefined,
        inputRef,
        isVoiceBusy: () => false,
        completeVoiceFinish: () => '',
        setPending: () => undefined,
        setPreviews: () => undefined,
        refetch: async () => true,
        refetchLadder: async () => undefined,
        setQueueExpanded: () => undefined,
        steeringId,
        setSteeringId,
        cancellingId,
        setCancellingId,
        dispatchedIdsRef,
        steerBridgeSkipRef,
        queue,
      });
      return null;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => {
      root.render(<Harness sessionId={sid} />);
    });
    return { getApi: () => api };
  }

  it('4005 兜底发送期间用户删除本机项或会话被关闭/归档，均不再复活到 queues', async () => {
    useRemoteStore.setState({
      sessions: [{ id: 's-q', engine: 'codex', status: 'running', title: 'Q', cwd: '/w', createdAt: 1, updatedAt: 1 } as never],
      queues: {
        's-q': [
          { id: 'local-1', text: 'local item', createdAt: 1, synced: false },
          { id: 'local-closed', text: 'closed item', createdAt: 2, synced: false },
        ],
      },
    });

    const sendDef1 = deferred<unknown>();
    const sendDef2 = deferred<unknown>();
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'session.steerQueued') {
        return Promise.reject(new RpcError(4005, 'idle'));
      }
      if (method === 'session.send') {
        const text = (params as { text?: string })?.text;
        return text === 'local item' ? sendDef1.promise : sendDef2.promise;
      }
      return Promise.resolve({});
    });

    const { getApi } = mountQueueHarness('s-q');

    // Case A: local-1 触发 4005 兜底直发，在途期间用户删除 local-1，随后 session.send 失败
    const q1: QueuedMessage = { id: 'local-1', text: 'local item', createdAt: 1, synced: false };
    await act(async () => {
      await getApi().steerQueuedItem(q1);
    });
    await act(async () => {
      await getApi().deleteQueuedItem(q1);
    });
    await act(async () => {
      sendDef1.reject(new RpcError(-32000, 'network fail'));
      await flushMicrotasks();
    });
    expect((useRemoteStore.getState().queues['s-q'] ?? []).some((x) => x.id === 'local-1')).toBe(false);

    // Case B: local-closed 触发 4005 兜底，在途期间会话转为 closed，随后 session.send 失败
    const q2: QueuedMessage = { id: 'local-closed', text: 'closed item', createdAt: 2, synced: false };
    await act(async () => {
      await getApi().steerQueuedItem(q2);
    });
    useRemoteStore.setState((st) => ({
      sessions: st.sessions.map((s) => (s.id === 's-q' ? ({ ...s, status: 'closed' } as never) : s)),
    }));
    await act(async () => {
      sendDef2.reject(new RpcError(-32000, 'network fail'));
      await flushMicrotasks();
    });
    expect((useRemoteStore.getState().queues['s-q'] ?? []).some((x) => x.id === 'local-closed')).toBe(false);

    // Case C: 会话仅带 archivedAt（未从 sessions 剔除）同样不复活
    const sendDef3 = deferred<unknown>();
    callMock.mockImplementation((method: string) => {
      if (method === 'session.steerQueued') return Promise.reject(new RpcError(4005, 'idle'));
      if (method === 'session.send') return sendDef3.promise;
      return Promise.resolve({});
    });
    const q3: QueuedMessage = { id: 'local-arch', text: 'archived item', createdAt: 3, synced: false };
    useRemoteStore.setState((st) => ({
      sessions: st.sessions.map((s) => (s.id === 's-q' ? ({ ...s, status: 'running', archivedAt: undefined } as never) : s)),
      queues: { 's-q': [q3] },
    }));
    await act(async () => {
      await getApi().steerQueuedItem(q3);
    });
    useRemoteStore.setState((st) => ({
      sessions: st.sessions.map((s) => (s.id === 's-q' ? ({ ...s, archivedAt: 12345 } as never) : s)),
    }));
    await act(async () => {
      sendDef3.reject(new RpcError(-32000, 'network fail'));
      await flushMicrotasks();
    });
    expect((useRemoteStore.getState().queues['s-q'] ?? []).some((x) => x.id === 'local-arch')).toBe(false);
  });

  it('synced 队列项在 4005 fallback 发送失败时不造假本地副本，而是经 session.getQueued 对账', async () => {
    useRemoteStore.setState({
      sessions: [{ id: 's-sync', engine: 'codex', status: 'running', title: 'S', cwd: '/w', createdAt: 1, updatedAt: 1 } as never],
      queues: {
        's-sync': [{ id: 'sync-1', text: 'synced item', createdAt: 1, synced: true }],
      },
    });

    const sendDef = deferred<unknown>();
    callMock.mockImplementation((method: string) => {
      if (method === 'session.steerQueued') return Promise.reject(new RpcError(4005, 'idle'));
      if (method === 'session.send') return sendDef.promise;
      if (method === 'session.getQueued') return Promise.resolve({ sessionId: 's-sync', items: [] });
      return Promise.resolve({});
    });

    const { getApi } = mountQueueHarness('s-sync');
    const q: QueuedMessage = { id: 'sync-1', text: 'synced item', createdAt: 1, synced: true };
    await act(async () => {
      await getApi().steerQueuedItem(q);
    });
    await act(async () => {
      sendDef.reject(new RpcError(-32000, 'failed'));
      await flushMicrotasks();
    });

    expect(callMock).toHaveBeenCalledWith('session.getQueued', { sessionId: 's-sync' }, 20_000);
    expect(useRemoteStore.getState().queues['s-sync'] ?? []).toEqual([]);
  });
});

describe('F9 · 移动端回退切会话竞态隔离', () => {
  function mountActionsHarness(initialSessionId: string) {
    let api!: UseSessionActionsResult;
    const inputCalls: string[] = [];
    const docCalls: unknown[] = [];
    const windowCommits: string[] = [];

    function Harness({ sid }: { sid: string }) {
      const refs = useSessionSharedRefs(sid);
      refs.windowRef.current = {
        sessionId: sid,
        start: 0,
        total: 1,
        items: [{ id: `u-${sid}`, kind: 'user', text: 'hello', createdAt: 1 } as never],
      };
      const [goalMode, setGoalMode] = React.useState(false);
      const [, setXagentOpen] = React.useState(false);
      const [showEnginePicker, setShowEnginePicker] = React.useState(false);
      const [, setShowPlanTip] = React.useState(false);
      const [, setShowGoalTip] = React.useState(false);
      const cancelSkipRef = useRef(new Set<string>());
      const inputRef = useRef<HTMLTextAreaElement>(null);

      api = useSessionActions({
        sessionId: sid,
        isZh: true,
        isPlan: false,
        goalCapable: true,
        goalMode,
        setGoalMode,
        setXagentOpen,
        showEnginePicker,
        setShowEnginePicker,
        headerDshPresetId: 'default',
        setShowPlanTip,
        setShowGoalTip,
        busy: false,
        sending: false,
        canFlipStop: false,
        cancelSkipRef,
        refs,
        inputRef,
        setInput: (v) => inputCalls.push(`${sid}:${v}`),
        commitWindow: (w) => windowCommits.push(w.sessionId),
        syncForeground: async () => true,
        refreshQueuedSnapshot: async () => undefined,
        send: async () => undefined,
      });
      return null;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => {
      root.render(<Harness sid={initialSessionId} />);
    });

    return {
      getApi: () => api,
      switchTo: (nextSid: string) =>
        act(() => {
          root.render(<Harness sid={nextSid} />);
        }),
      inputCalls,
      docCalls,
      windowCommits,
    };
  }

  it('切到会话 B 后，旧会话 A 的 undoPreview / undo 成功回包与超时止损均不污染会话 B', async () => {
    const previewDef = deferred<{ files: never[]; unattributed: number } | null>();
    const undoDef = deferred<{ text: string; documents?: Array<{ name: string; mime: string; dataBase64: string }> }>();
    const timeoutUndoDef = deferred<{ text: string }>();
    let undoCall = 0;

    callMock.mockImplementation((method: string) => {
      if (method === 'session.undoPreview') return previewDef.promise;
      if (method === 'session.undo') {
        undoCall += 1;
        return undoCall === 1 ? undoDef.promise : timeoutUndoDef.promise;
      }
      return Promise.resolve({});
    });

    const h = mountActionsHarness('s-a');

    // 1) 在 A 打开 undo 并切走 → A 的迟到 preview 不污染 B
    act(() => {
      h.getApi().handleRequestUndo('u-s-a', 'orig-a');
    });
    expect(h.getApi().undoTarget).toEqual({ msgId: 'u-s-a', text: 'orig-a' });
    h.switchTo('s-b');
    expect(h.getApi().undoTarget).toBeNull();

    await act(async () => {
      previewDef.resolve({ files: [], unattributed: 0 });
      await flushMicrotasks();
    });
    expect(h.getApi().undoPreview).toBeUndefined();

    // 2) 切回 A，发起 confirmUndo 后再切到 B → undo 成功仅写 A draft + invalidate A
    h.switchTo('s-a');
    act(() => {
      h.getApi().handleRequestUndo('u-s-a', 'orig-a');
    });
    let confirmPromise!: Promise<void>;
    act(() => {
      confirmPromise = h.getApi().handleConfirmUndo();
    });
    h.switchTo('s-b');

    await act(async () => {
      undoDef.resolve({
        text: 'restored-for-a',
        documents: [{ name: 'doc.pdf', mime: 'application/pdf', dataBase64: 'QQ==' }],
      });
      await confirmPromise;
    });

    expect(h.inputCalls).toEqual([]);
    expect(h.docCalls).toEqual([]);
    expect(h.windowCommits).toEqual([]);
    expect(useRemoteStore.getState().drafts['s-a']).toBe('restored-for-a');
    expect(useRemoteStore.getState().messagesInvalidated['s-a']).toBeGreaterThanOrEqual(1);

    // 3) 超时分支切走同样只落 A draft + invalidate A，不触碰 B 的 setInput
    h.switchTo('s-a');
    act(() => {
      h.getApi().handleRequestUndo('u-s-a', 'fallback-a');
    });
    let timeoutPromise!: Promise<void>;
    act(() => {
      timeoutPromise = h.getApi().handleConfirmUndo();
    });
    h.switchTo('s-b');

    await act(async () => {
      timeoutUndoDef.reject(new RpcError(-32000, 'timeout'));
      await timeoutPromise;
    });

    expect(h.inputCalls).toEqual([]);
    expect(useRemoteStore.getState().drafts['s-a']).toBe('restored-for-a\n\nfallback-a');
  });
});

describe('移动端队列编辑草稿追加', () => {
  it('队列正文与图片追加到现有草稿，不覆盖用户已有内容', () => {
    const setInput = vi.fn();
    const host = {
      sessionId: 's-q',
      connState: 'ready',
      goalCapable: false,
      selLabelT: selectionChipLabeler('zh'),
      t: (key: string) => key,
      showToast: vi.fn(),
      setInput,
      setDocs: vi.fn(),
      setXagentOpen: vi.fn(),
      setGoalMode: vi.fn(),
      deleteQueuedItem: vi.fn(async () => undefined),
      inputRef: { current: null },
    } as unknown as SessionQueueActionsHost;
    useRemoteStore.setState({
      drafts: { 's-q': '正在编辑的草稿' },
      draftImages: {
        's-q': [{ mime: 'image/png', dataBase64: 'QQ==', previewUrl: 'data:image/png;base64,QQ==' }],
      },
    });
    const q: QueuedMessage = {
      id: 'q-edit',
      text: '队列里的提问',
      createdAt: 1,
      synced: false,
      imageDatas: [{ mime: 'image/jpeg', dataBase64: 'Qg==' }],
    };

    editQueuedItemAction(host, q);

    expect(setInput).toHaveBeenCalledWith('正在编辑的草稿\n\n队列里的提问');
    expect(useRemoteStore.getState().draftImages['s-q']?.map((image) => image.dataBase64)).toEqual(['QQ==', 'Qg==']);
  });
});
