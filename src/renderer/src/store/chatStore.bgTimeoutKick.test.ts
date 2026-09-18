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

import { applyEnvelope, useChatStore } from './chatStore';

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

let sendPromptTo: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  sendPromptTo = vi.fn(async () => undefined);
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionMessagesGet: async () => [],
    sessionMessagesSave: async () => undefined,
    outboxSave: async () => undefined,
  };
});

afterEach(() => {
  vi.useRealTimers();
});

function seed(status: SessionMeta['status']) {
  useChatStore.setState({
    sessions: [meta(status)],
    // 超时事件到达前的账本残影：尚有待接续结果未认领。
    ui: { [SID]: { bgPending: { alive: 0, pending: 1 } } },
    queues: { [SID]: [{ id: 'q1', text: 'queued msg' }] },
    sendPromptTo: sendPromptTo as never,
  } as never);
}

function feedBackgroundStatus(change: 'started' | 'terminated' | 'timeout' | 'reset', alive: number, pending: number) {
  applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
    sessionId: SID,
    event: { type: 'background.status', change, alive, pending },
    ts: Date.now(),
  });
}

describe('background.status 超时收账踢出队', () => {
  it('timeout 且双归零且空闲 → 排队消息出队派发', async () => {
    seed('idle');
    feedBackgroundStatus('timeout', 0, 0);
    expect(useChatStore.getState().queues[SID]).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(600);
    expect(sendPromptTo).toHaveBeenCalledWith(SID, 'queued msg', undefined, undefined, undefined, undefined, 'user');
  });

  it('reset（接续回合认领账本）→ 不踢', async () => {
    seed('idle');
    feedBackgroundStatus('reset', 0, 0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sendPromptTo).not.toHaveBeenCalled();
    expect(useChatStore.getState().queues[SID]).toHaveLength(1);
  });

  it('timeout 但 alive>0（仍有存活后台任务）→ 不踢', async () => {
    seed('idle');
    feedBackgroundStatus('timeout', 1, 0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sendPromptTo).not.toHaveBeenCalled();
    expect(useChatStore.getState().queues[SID]).toHaveLength(1);
  });

  it('timeout 时会话仍 running → 不派发（在途回合收尾兜底）', async () => {
    seed('running');
    feedBackgroundStatus('timeout', 0, 0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sendPromptTo).not.toHaveBeenCalled();
    expect(useChatStore.getState().queues[SID]).toHaveLength(1);
  });
});
