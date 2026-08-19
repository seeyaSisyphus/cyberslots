// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from './chatStore';

let messagesSave: ReturnType<typeof vi.fn>;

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

describe('history eviction', () => {
  beforeEach(() => {
    const messagesGet = vi.fn(async (sessionId: string) => [userMessage(sessionId)]);
    messagesSave = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessagesGet: messagesGet,
      sessionMessagesSave: messagesSave,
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
    // 淘汰前最后一次写盘必须是完整历史，绝不能是清空后的 []（截断历史）。
    const savesForFirst = messagesSave.mock.calls.filter(([id]) => id === ids[0]);
    expect(savesForFirst.at(-1)?.[1]).toEqual([userMessage(ids[0]!)]);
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
