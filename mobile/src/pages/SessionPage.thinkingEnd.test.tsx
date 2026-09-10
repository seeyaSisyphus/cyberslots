/**
 * @vitest-environment jsdom
 *
 * 移动端「思考收尾时机」用户实测回归：思考结束后正文都已经实时写出几个字，思考行却
 * 还挂在 Thinking 流光上，直到下一次落盘 refetch 才翻成 Thought for Xs。
 *
 * 根因：思考卡的 streaming 标志只能来自落盘快照（invalidate → 节流 refetch，最长
 * 滞后数秒），而正文另有实时 stream 通道 —— 收尾时机与正文可见时机不同步。
 * 修复：mergeStreamEcho 以实时正文为收尾证据（桌面 foldMessage「新正文段开启 =
 * 上一段流式内容收尾」同契约），实时正文一到即就地收尾思考。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;
Element.prototype.scrollIntoView = vi.fn();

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
import type { RemoteMessage } from '../rpc/protocol';

const callMock = vi.spyOn(client, 'call');

const SID = 'sess-think-1';

/** 回合进行中：思考已结束（引擎侧），但落盘快照仍标 streaming —— 实时正文刚到。 */
const staleThinkingMsgs: RemoteMessage[] = [
  { id: 'm-1', turnId: 1, kind: 'user', text: '问题', createdAt: 1000 },
  { id: 'm-2', turnId: 1, kind: 'thinking', text: '推理正文', streaming: true, createdAt: 1010 },
];

/** 反向场景：正文在前、同回合后段思考在后（实时正文与落盘全等），不得误收尾。 */
const lateThinkingMsgs: RemoteMessage[] = [
  { id: 'm-1', turnId: 1, kind: 'user', text: '问题', createdAt: 1000 },
  { id: 'm-2', turnId: 1, kind: 'text', text: '已有正文', streaming: false, createdAt: 1010 },
  { id: 'm-3', turnId: 1, kind: 'thinking', text: '后段推理', streaming: true, createdAt: 1020 },
];

function seed(msgs: RemoteMessage[], streamText: string): void {
  useRemoteStore.setState({
    sessions: [
      {
        id: SID,
        engine: 'kimi',
        title: '思考收尾测试会话',
        cwd: '/test',
        status: 'running',
        chatMode: 'work',
        modelId: 'default',
        permissionMode: 'default',
        planMode: false,
        pinned: false,
        updatedAt: Date.now(),
      },
    ],
    sessionsLoaded: true,
    connState: 'ready',
    streamBySession: { [SID]: { turnId: 1, text: streamText } },
    dispatching: {},
    messagesInvalidated: {},
    queues: {},
    runtimeBySession: {},
  });
  callMock.mockImplementation(async (method: string): Promise<unknown> => {
    if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
      return { total: msgs.length, items: msgs };
    }
    if (method === 'session.getRuntime') {
      return {
        models: { current: 'gpt-5', available: ['gpt-5'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      };
    }
    if (method === 'session.getQueued') return { sessionId: SID, items: [] };
    return {};
  });
}

describe('SessionPage 思考收尾时机', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  it('实时正文一到，思考行立即收尾为 Thought for（不再等下一次 refetch）', async () => {
    seed(staleThinkingMsgs, '正文正文');
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 60)); });

    const text = host.textContent ?? '';
    expect(text).toContain('正文正文'); // 实时正文已可见
    expect(text).toContain('Thought for'); // 同一帧里思考行已收尾
    expect(text).not.toContain('Thinking');
    await act(async () => root.unmount());
  });

  it('同回合后段思考（实时正文与落盘全等）：保持 Thinking，不被误收尾', async () => {
    seed(lateThinkingMsgs, '已有正文');
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 60)); });

    const text = host.textContent ?? '';
    expect(text).toContain('Thinking');
    expect(text).not.toContain('Thought for');
    await act(async () => root.unmount());
  });
});
