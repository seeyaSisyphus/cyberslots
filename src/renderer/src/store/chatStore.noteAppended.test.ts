// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// session.noteAppended 折叠测试（主进程直写磁盘的系统公告 → 渲染层内存同步）：
//  - 公告消息追加进 ui.messages（合流提交/回源等落账 note 实时可见）；
//  - 同 id 重投去重（合批/重连重投不双份）；
//  - 绝不触发落盘（磁盘已由主进程写入，渲染层再写会互相覆盖）。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import { applyEnvelope, useChatStore } from './chatStore';

const SID = 's-note';

const note: UnifiedMessage = {
  kind: 'system',
  id: 'note-1',
  turnId: -1,
  text: '📌 已在隔离区提交「x」（b@deadbeef）。',
  createdAt: 123,
};

let saves: unknown[][];

beforeEach(() => {
  saves = [];
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionMessagesGet: async () => [],
    sessionMessagesSave: vi.fn(async (sessionId: string, messages: unknown[]) => {
      saves.push([sessionId, messages]);
    }),
  };
  useChatStore.setState({ ui: {} });
});

function feed() {
  applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
    sessionId: SID,
    event: { type: 'session.noteAppended', message: note },
    ts: Date.now(),
  });
}

describe('session.noteAppended 折叠', () => {
  it('公告消息追加进 ui.messages', () => {
    feed();
    const msgs = useChatStore.getState().ui[SID]?.messages ?? [];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ kind: 'system', id: 'note-1', text: note.text });
  });

  it('同 id 重投去重，不双份', () => {
    feed();
    feed();
    expect(useChatStore.getState().ui[SID]?.messages).toHaveLength(1);
  });

  it('不触发落盘（磁盘已由主进程写入）', async () => {
    feed();
    // schedulePersist 有防抖窗口，等一拍确认无任何 save 调用。
    await new Promise((r) => setTimeout(r, 50));
    expect(saves).toHaveLength(0);
  });
});
