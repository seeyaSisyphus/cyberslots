// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// session.dispatching 结束踢出队测试：
//  - 占用结束（active:false）且会话空闲 → 排队消息立即出队派发（worktree 合流/
// 迁移占用不产 turn.ended，防滞留）；
//  - 会话仍在跑（running）→ 不派发且不武装重试循环（noRetry）——turn.ended 的
//  userStopped 扣留语义不被 500ms 重试覆盖。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { OutboxIpcTestDouble } from '../../../../test/helpers/outboxIpcTestDouble';
import { applyEnvelope, resetQueueDispatchForTest, useChatStore } from './chatStore';
import { bindOutboxSnapshotListener } from './outboxBridge';

const SID = 's-kick';

const meta = (status: SessionMeta['status']): SessionMeta =>
  ({
    id: SID,
    engine: 'codex',
    title: 't',
    cwd: '',
    chatMode: 'chat',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status,
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
  }) as SessionMeta;

let dbl: OutboxIpcTestDouble;

beforeEach(() => {
  vi.useFakeTimers();
  resetQueueDispatchForTest();
  dbl = new OutboxIpcTestDouble({
    readSessionGate: (sessionId) => {
      const st = useChatStore.getState();
      const m = st.sessions.find((s) => s.id === sessionId);
      if (!m) return { exists: false };
      return {
        exists: true,
        status: m.status,
        archived: m.archived === true,
        isDispatching: !!st.dispatching[sessionId],
      };
    },
  });
  dbl.installOnWindow({ sessionMessagesGet: async () => [] });
  bindOutboxSnapshotListener(useChatStore.setState);
});

afterEach(() => {
  dbl.dispose();
  resetQueueDispatchForTest();
  vi.useRealTimers();
});

function seed(status: SessionMeta['status']) {
  const item = { id: 'q1', text: 'queued msg' };
  dbl.seed(SID, [item]);
  useChatStore.setState({
    sessions: [meta(status)],
    ui: {},
    queues: { [SID]: [item] },
    dispatching: { [SID]: true },
  });
}

function feedDispatchingEnd() {
  const event = { type: 'session.dispatching', active: false } as const;
  applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
    sessionId: SID,
    event,
    ts: Date.now(),
  });
  dbl.applyEngineEvent(SID, event);
}

describe('session.dispatching 结束踢出队', () => {
  it('占用结束且空闲 → 排队消息出队派发', async () => {
    seed('idle');
    feedDispatchingEnd();
    expect(useChatStore.getState().dispatching[SID]).toBeUndefined();
    // 派发本体在 500ms 延迟后发出并同步消费快照。
    await vi.advanceTimersByTimeAsync(600);
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
    expect(dbl.promptMock.mock.calls[0]![1]).toBe('queued msg');
    expect(dbl.promptMock.mock.calls[0]![5]).toBe('user');
    expect(useChatStore.getState().queues[SID]).toBeUndefined();
  });

  it('会话仍在 running → 不派发、不武装重试循环（userStopped 语义不被覆盖）', async () => {
    seed('running');
    feedDispatchingEnd();
    expect(useChatStore.getState().queues[SID]).toHaveLength(1);
    // 推进远超 500ms 重试周期的时间：无任何派发 = 重试循环未武装。
    await vi.advanceTimersByTimeAsync(5_000);
    expect(dbl.promptMock).not.toHaveBeenCalled();
    expect(useChatStore.getState().queues[SID]).toHaveLength(1);
  });
});
