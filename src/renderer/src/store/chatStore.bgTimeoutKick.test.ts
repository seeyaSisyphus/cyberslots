// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// background.status 超时收账踢出队测试（2026-09-17 实证：回合收尾带
// backgroundPending 扣留队列，172ms 后台账超时归零、接续回合永不自起，
// 无任何事件再触发补发，排队消息滞留整夜）：
//  - change=timeout 且 alive/pending 双归零且会话空闲 → 立即踢出队；
//  - change=reset（引擎自愈/接续回合认领账本）→ 不踢（接续回合收尾会补发）；
//  - timeout 但 alive>0（仍有存活后台任务）→ 不踢；
//  - timeout 时会话仍 running → 不派发（在途回合自己的收尾兜底）。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { OutboxIpcTestDouble } from '../../../../test/helpers/outboxIpcTestDouble';
import { applyEnvelope, resetQueueDispatchForTest, useChatStore } from './chatStore';
import { bindOutboxSnapshotListener } from './outboxBridge';

const SID = 's-bgtimeout';

const meta = (status: SessionMeta['status']): SessionMeta =>
  ({
    id: SID,
    engine: 'claude',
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
      const bg = st.ui[sessionId]?.bgPending;
      return {
        exists: true,
        status: m.status,
        archived: m.archived === true,
        bgAlive: bg?.alive ?? 0,
        bgPending: bg?.pending ?? 0,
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
    // 超时事件到达前的账本残影：尚有待接续结果未认领。
    ui: { [SID]: { bgPending: { alive: 0, pending: 1 } } },
    queues: { [SID]: [item] },
  } as never);
}

function feedBackgroundStatus(change: 'started' | 'terminated' | 'timeout' | 'reset', alive: number, pending: number) {
  const event = { type: 'background.status', change, alive, pending } as const;
  applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
    sessionId: SID,
    event,
    ts: Date.now(),
  });
  dbl.applyEngineEvent(SID, event);
}

describe('background.status 超时收账踢出队', () => {
  it('timeout 且双归零且空闲 → 排队消息出队派发', async () => {
    seed('idle');
    feedBackgroundStatus('timeout', 0, 0);
    await vi.advanceTimersByTimeAsync(600);
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
    expect(dbl.promptMock.mock.calls[0]![1]).toBe('queued msg');
    expect(dbl.promptMock.mock.calls[0]![5]).toBe('user');
    expect(useChatStore.getState().queues[SID]).toBeUndefined();
  });

  it('reset（接续回合认领账本）→ 不踢', async () => {
    seed('idle');
    feedBackgroundStatus('reset', 0, 0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(dbl.promptMock).not.toHaveBeenCalled();
    expect(useChatStore.getState().queues[SID]).toHaveLength(1);
  });

  it('timeout 但 alive>0（仍有存活后台任务）→ 不踢', async () => {
    seed('idle');
    feedBackgroundStatus('timeout', 1, 0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(dbl.promptMock).not.toHaveBeenCalled();
    expect(useChatStore.getState().queues[SID]).toHaveLength(1);
  });

  it('timeout 时会话仍 running → 不派发（在途回合收尾兜底）', async () => {
    seed('running');
    feedBackgroundStatus('timeout', 0, 0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(dbl.promptMock).not.toHaveBeenCalled();
    expect(useChatStore.getState().queues[SID]).toHaveLength(1);
  });
});
