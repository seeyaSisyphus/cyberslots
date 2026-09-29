// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from './chatStore';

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
    messagesGet = vi.fn(async (sessionId: string) => [userMessage(sessionId)]);
    // 桥里刻意不放消息写通道：淘汰若仍尝试落盘会直接抛错（纯内存语义的金丝雀）。
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessagesGet: messagesGet,
      // 影子 git 判拒是只读补拉（hydrateSession 的第一步），不属写通道 —— 金丝雀口径不变。
      sessionShadowRefusal: async () => null,
    };
    // 清理上一用例留下的模块级 pin 集合（LRU 不随 setState 重置）。
    const st = useChatStore.getState();
    for (const m of st.sessions) st.unpinHistory(m.id);
    useChatStore.setState({
      sessions: [],
      ui: {},
      activeSessionId: null,
      sending: {},
      dispatching: {},
      cancelling: {},
      undoing: {},
      visionProgress: {},
      queues: {},
      drafts: {},
      draftAttachments: {},
    });
  });

  it('drops the oldest inactive hydrated history above the residency cap', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `s${i + 1}`);
    useChatStore.setState({ sessions: ids.map((id) => meta(id)) });

    for (const id of ids) {
      useChatStore.getState().hydrateSession(id);
      // 等 sessionMessagesGet 的异步水合与随后的 evict 完成。
      await vi.waitFor(() => {
        expect(useChatStore.getState().ui[id]?.hydrated).toBe(true);
      });
    }

    const state = useChatStore.getState();
    expect(state.ui[ids[0]!]?.hydrated).toBe(false);
    expect(state.ui[ids[0]!]?.messages).toEqual([]);
    // 淘汰是纯内存卸下（消息权威在主进程 messageStore，不再写盘）；
    // 重新水合必须能从主进程完整取回。
    useChatStore.getState().hydrateSession(ids[0]!);
    await vi.waitFor(() => {
      expect(useChatStore.getState().ui[ids[0]!]?.hydrated).toBe(true);
    });
    expect(useChatStore.getState().ui[ids[0]!]?.messages).toEqual([userMessage(ids[0]!)]);
    expect(messagesGet.mock.calls.filter(([id]) => id === ids[0]!)).toHaveLength(2);
    // 最近 8 个仍常驻。
    for (const id of ids.slice(1)) {
      expect(state.ui[id]?.hydrated).toBe(true);
      expect(state.ui[id]?.messages).toHaveLength(1);
    }
  });

  it('does not evict pinned histories (MissionControl cards stay loaded)', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `p${i + 1}`);
    useChatStore.setState({ sessions: ids.map((id) => meta(id)) });
    const st = useChatStore.getState();
    for (const id of ids) st.pinHistory(id);

    for (const id of ids) {
      st.hydrateSession(id);
      await vi.waitFor(() => {
        expect(useChatStore.getState().ui[id]?.hydrated).toBe(true);
      });
    }

    // 全部 pin 住时，即使超过常驻上限也不淘汰 —— 看板卡片正在消费这些消息。
    const after = useChatStore.getState();
    for (const id of ids) {
      expect(after.ui[id]?.hydrated).toBe(true);
      expect(after.ui[id]?.messages).toHaveLength(1);
    }
  });
});
