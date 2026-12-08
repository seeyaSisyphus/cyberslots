// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { isHistoryPinned, useChatStore } from './chatStore';
import { historyTouchedAt, pinnedHistories, resetQueueDispatchForTest } from './chatStoreRuntime';

const meta = (id: string, status: SessionMeta['status'] = 'idle'): SessionMeta => ({
  id,
  engine: 'kimi',
  title: id,
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status,
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

const userMessage = (id: string): UnifiedMessage => ({
  kind: 'user',
  id: `m-${id}`,
  turnId: -1,
  text: id,
  createdAt: 0,
});

let messagesGet: ReturnType<typeof vi.fn>;

describe('history eviction', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetQueueDispatchForTest();
    historyTouchedAt.clear();
    pinnedHistories.clear();
    messagesGet = vi.fn(async (sessionId: string) => [userMessage(sessionId)]);
    // 桥里刻意不放消息写通道：淘汰若仍尝试落盘会直接抛错（纯内存语义的金丝雀）。
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessagesGet: messagesGet,
      // 影子 git 判拒是只读补拉（hydrateSession 的第一步），不属写通道 —— 金丝雀口径不变。
      sessionShadowRefusal: async () => null,
    };
    useChatStore.setState({
      sessions: [],
      ui: {},
      activeSessionId: null,
      sending: {},
      dispatching: {},
      cancelling: {},
      undoing: {},
      queues: {},
      drafts: {},
      draftAttachments: {},
    });
  });

  afterEach(() => {
    resetQueueDispatchForTest();
    historyTouchedAt.clear();
    pinnedHistories.clear();
    vi.useRealTimers();
  });

  it('drops the oldest inactive hydrated history above the residency cap after debounce', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `s${i + 1}`);
    useChatStore.setState({ sessions: ids.map((id) => meta(id)) });

    for (const id of ids) {
      useChatStore.getState().hydrateSession(id);
      await vi.advanceTimersByTimeAsync(10);
      expect(useChatStore.getState().ui[id]?.hydrated).toBe(true);
    }

    // 2s 防抖窗口内不立即同步扫描淘汰，避免水合突发卡顿主线程。
    expect(useChatStore.getState().ui[ids[0]!]?.hydrated).toBe(true);

    await vi.advanceTimersByTimeAsync(2_000);

    const state = useChatStore.getState();
    expect(state.ui[ids[0]!]?.hydrated).toBe(false);
    expect(state.ui[ids[0]!]?.messages).toEqual([]);
    // 淘汰是纯内存卸下（消息权威在主进程 messageStore，不再写盘）；
    // 重新水合必须能从主进程完整取回。
    useChatStore.getState().hydrateSession(ids[0]!);
    await vi.advanceTimersByTimeAsync(10);
    expect(useChatStore.getState().ui[ids[0]!]?.hydrated).toBe(true);
    expect(useChatStore.getState().ui[ids[0]!]?.messages).toEqual([userMessage(ids[0]!)]);
    expect(messagesGet.mock.calls.filter(([id]) => id === ids[0]!)).toHaveLength(2);
    // 触发新一轮防抖淘汰后，刚重新触碰的 s1 应保住，最旧的 s2 被淘汰。
    await vi.advanceTimersByTimeAsync(2_000);
    const afterRehydrate = useChatStore.getState();
    expect(afterRehydrate.ui[ids[0]!]?.hydrated).toBe(true);
    expect(afterRehydrate.ui[ids[1]!]?.hydrated).toBe(false);
    for (const id of ids.slice(2)) {
      expect(afterRehydrate.ui[id]?.hydrated).toBe(true);
      expect(afterRehydrate.ui[id]?.messages).toHaveLength(1);
    }
  });

  it('does not evict pinned histories (MissionControl cards stay loaded)', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `p${i + 1}`);
    useChatStore.setState({ sessions: ids.map((id) => meta(id)) });
    const st = useChatStore.getState();
    for (const id of ids) st.pinHistory(id);

    for (const id of ids) {
      st.hydrateSession(id);
      await vi.advanceTimersByTimeAsync(10);
      expect(useChatStore.getState().ui[id]?.hydrated).toBe(true);
    }

    await vi.advanceTimersByTimeAsync(2_500);

    // 全部 pin 住时，即使超过常驻上限也不淘汰 —— 看板卡片正在消费这些消息。
    const after = useChatStore.getState();
    for (const id of ids) {
      expect(after.ui[id]?.hydrated).toBe(true);
      expect(after.ui[id]?.messages).toHaveLength(1);
    }
  });

  it('keeps history pinned across ref-counted unpins until count reaches zero, then debounces eviction', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `r${i + 1}`);
    useChatStore.setState({ sessions: ids.map((id) => meta(id)) });
    const st = useChatStore.getState();

    // r1 被双处（卡片 + QuickZoom）同时 pin 两次；r2..r9 为 8 个可淘汰历史。
    st.pinHistory(ids[0]!);
    st.pinHistory(ids[0]!);
    expect(isHistoryPinned(ids[0]!)).toBe(true);

    for (const id of ids) {
      st.hydrateSession(id);
      await vi.advanceTimersByTimeAsync(10);
    }
    await vi.advanceTimersByTimeAsync(2_000);

    // 8 个可淘汰 + 1 个 pinned：全部保住（r1 未计入可淘汰配额）。
    expect(useChatStore.getState().ui[ids[0]!]?.hydrated).toBe(true);
    expect(useChatStore.getState().ui[ids[1]!]?.hydrated).toBe(true);

    // 第一次 unpin 不解除保护（refcount 2 → 1），防抖推进后仍不被淘汰。
    st.unpinHistory(ids[0]!);
    expect(isHistoryPinned(ids[0]!)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(useChatStore.getState().ui[ids[0]!]?.hydrated).toBe(true);

    // 第二次 unpin 归零后，r1 成为第 9 个可淘汰历史，经防抖淘汰将最旧的 r1 卸下。
    st.unpinHistory(ids[0]!);
    expect(isHistoryPinned(ids[0]!)).toBe(false);
    expect(useChatStore.getState().ui[ids[0]!]?.hydrated).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(useChatStore.getState().ui[ids[0]!]?.hydrated).toBe(false);
    expect(useChatStore.getState().ui[ids[0]!]?.messages).toEqual([]);
  });
});
