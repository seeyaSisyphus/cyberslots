// @vitest-environment jsdom
/**
 * 回归验证：桌面端打开历史对话且持久化消息仍在异步加载（!hydrated）时，
 * 必须持续展示机器人拉霸 BrandHero + loading 文本，严禁提前闪现「发送第一条消息开始对话」
 * 或在无消息未水合态底部叠出 Working…；水合完成后再按真实消息状态切换视图。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import ChatView from './ChatView';

const roots: Root[] = [];

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const makeMeta = (id: string, status: SessionMeta['status'] = 'idle'): SessionMeta => ({
  id,
  engine: 'dsh',
  title: `Session ${id}`,
  cwd: '/tmp/test',
  chatMode: 'work',
  modelId: 'm',
  permissionMode: 'default',
  planMode: false,
  status,
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

const makeUserMessage = (id: string, text: string): UnifiedMessage => ({
  kind: 'user',
  id,
  turnId: 1,
  text,
  createdAt: 1,
});

async function renderChatView(sessionId: string): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<ChatView sessionId={sessionId} />);
  });
  return host;
}

describe('ChatView hydration loading hero', () => {
  beforeEach(() => {
    const prevSettings = useChatStore.getState().settings;
    useChatStore.setState({
      sessions: [],
      ui: {},
      activeSessionId: null,
      settings: {
        ...(prevSettings ?? {}),
        workspaces: prevSettings?.workspaces ?? [],
        browserUse: prevSettings?.browserUse ?? { enabled: false },
        language: 'zh',
      } as never,
      efforts: {},
      queues: {},
      sending: {},
      dispatching: {},
      cancelling: {},
      undoing: {},
      drafts: {},
      draftAttachments: {},
    });
  });

  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
    }
    document.body.innerHTML = '';
  });

  it('shows BrandHero + loading instead of chatFirstMessage or Working while slow history loads', async () => {
    const sid = 'hist-slow';
    const d = deferred<UnifiedMessage[]>();
    window.cyberslots = {
      ...window.cyberslots,
      sessionMessagesGet: vi.fn().mockReturnValue(d.promise),
      sessionShadowRefusal: vi.fn().mockResolvedValue(null),
      sessionChangesList: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
      sessionUsageCost: vi.fn().mockResolvedValue(null),
      sessionMarkRead: vi.fn().mockResolvedValue(undefined),
    } as unknown as typeof window.cyberslots;

    useChatStore.setState({
      // Deliberately mark status='running' to verify ActivityIndicator ("Working…") is also suppressed before hydration.
      sessions: [makeMeta(sid, 'running')],
    });
    useChatStore.getState().selectSession(sid);

    const host = await renderChatView(sid);
    expect(host.querySelector('svg')).not.toBeNull();
    expect(host.textContent).toContain('加载中…');
    expect(host.textContent).not.toContain('发送第一条消息开始对话');
    expect(host.textContent).not.toContain('Working…');

    await act(async () => {
      d.resolve([makeUserMessage('m-1', 'Historical prompt text')]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.textContent).toContain('Historical prompt text');
    expect(host.textContent).not.toContain('加载中…');
    expect(host.textContent).not.toContain('发送第一条消息开始对话');
  });

  it('preserves BrandHero DOM instance when a truly empty historical session finishes loading', async () => {
    const sid = 'hist-empty';
    const d = deferred<UnifiedMessage[]>();
    window.cyberslots = {
      ...window.cyberslots,
      sessionMessagesGet: vi.fn().mockReturnValue(d.promise),
      sessionShadowRefusal: vi.fn().mockResolvedValue(null),
      sessionChangesList: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
      sessionUsageCost: vi.fn().mockResolvedValue(null),
      sessionMarkRead: vi.fn().mockResolvedValue(undefined),
    } as unknown as typeof window.cyberslots;

    useChatStore.setState({ sessions: [makeMeta(sid, 'idle')] });
    useChatStore.getState().selectSession(sid);

    const host = await renderChatView(sid);
    const heroSvgDuringLoad = host.querySelector('svg');
    expect(heroSvgDuringLoad).not.toBeNull();
    expect(host.textContent).toContain('加载中…');
    expect(host.textContent).not.toContain('发送第一条消息开始对话');

    await act(async () => {
      d.resolve([]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.textContent).toContain('发送第一条消息开始对话');
    expect(host.textContent).not.toContain('加载中…');
    expect(host.querySelector('svg')).toBe(heroSvgDuringLoad);
  });

  it('immediately shows chatFirstMessage or chatStartingBanner for already-hydrated new sessions', async () => {
    const sid = 'new-hydrated';
    window.cyberslots = {
      ...window.cyberslots,
      sessionChangesList: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
      sessionUsageCost: vi.fn().mockResolvedValue(null),
    } as unknown as typeof window.cyberslots;

    useChatStore.setState({
      sessions: [makeMeta(sid, 'starting')],
      ui: {
        [sid]: {
          messages: [],
          models: { current: '', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
          hydrated: true,
        },
      },
    });

    const host = await renderChatView(sid);
    expect(host.textContent).toContain('引擎后台启动中，可直接发送消息');
    expect(host.textContent).not.toContain('加载中…');
  });

  it('shows BrandHero + loading again when returning to an evicted (hydrated: false) session', async () => {
    const sid = 'evicted-hist';
    const d = deferred<UnifiedMessage[]>();
    const messagesGet = vi.fn().mockReturnValue(d.promise);
    window.cyberslots = {
      ...window.cyberslots,
      sessionMessagesGet: messagesGet,
      sessionShadowRefusal: vi.fn().mockResolvedValue(null),
      sessionChangesList: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
      sessionUsageCost: vi.fn().mockResolvedValue(null),
      sessionMarkRead: vi.fn().mockResolvedValue(undefined),
    } as unknown as typeof window.cyberslots;

    useChatStore.setState({
      sessions: [makeMeta(sid, 'idle')],
      ui: {
        [sid]: {
          messages: [],
          models: { current: '', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
          hydrated: false,
        },
      },
    });
    useChatStore.getState().selectSession(sid);

    const host = await renderChatView(sid);
    expect(messagesGet).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('加载中…');
    expect(host.textContent).not.toContain('发送第一条消息开始对话');

    await act(async () => {
      d.resolve([makeUserMessage('m-evicted', 'Reloaded after eviction')]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.textContent).toContain('Reloaded after eviction');
  });

  it('shows error state and retry button on hydration failure and recovers when retried', async () => {
    const sid = 'hist-retry';
    const first = deferred<UnifiedMessage[]>();
    const second = deferred<UnifiedMessage[]>();
    const messagesGet = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    window.cyberslots = {
      ...window.cyberslots,
      sessionMessagesGet: messagesGet,
      sessionShadowRefusal: vi.fn().mockResolvedValue(null),
      sessionChangesList: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
      sessionUsageCost: vi.fn().mockResolvedValue(null),
      sessionMarkRead: vi.fn().mockResolvedValue(undefined),
    } as unknown as typeof window.cyberslots;

    useChatStore.setState({ sessions: [makeMeta(sid, 'idle')] });
    useChatStore.getState().selectSession(sid);

    const host = await renderChatView(sid);
    expect(host.textContent).toContain('加载中…');

    await act(async () => {
      first.reject(new Error('IPC timeout'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.textContent).toContain('IPC timeout');
    expect(host.textContent).not.toContain('发送第一条消息开始对话');
    expect(host.textContent).not.toContain('加载中…');

    const retryBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试'),
    );
    expect(retryBtn).toBeTruthy();

    await act(async () => {
      retryBtn?.click();
      await Promise.resolve();
    });

    expect(messagesGet).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('加载中…');

    await act(async () => {
      second.resolve([makeUserMessage('m-recovered', 'Loaded on retry')]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.textContent).toContain('Loaded on retry');
  });
});
