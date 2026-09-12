// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// session.dispatching 结束踢出队测试：
//  - 占用结束（active:false）且会话空闲 → 排队消息立即出队派发（worktree 合流/
//  迁移占用不产 turn.ended，防滞留）；
//  - 会话仍在跑（running）→ 不派发且不武装重试循环（noRetry）——turn.ended 的
//  userStopped 扣留语义不被 500ms 重试覆盖。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { applyEnvelope, useChatStore } from './chatStore';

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
    ui: {},
    queues: { [SID]: [{ id: 'q1', text: 'queued msg' }] },
    dispatching: { [SID]: true },
    // 出队派发走 store 的 sendPromptTo —— 替换为间谍，隔离发送链路。
    sendPromptTo: sendPromptTo as never,
  });
}

function feedDispatchingEnd() {
  applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
    sessionId: SID,
    event: { type: 'session.dispatching', active: false },
    ts: Date.now(),
  });
}

describe('session.dispatching 结束踢出队', () => {
  it('占用结束且空闲 → 排队消息出队派发', async () => {
    seed('idle');
    feedDispatchingEnd();
    // 摘队立即发生（dispatching 标志同帧清除）。
    expect(useChatStore.getState().dispatching[SID]).toBeUndefined();
    expect(useChatStore.getState().queues[SID]).toHaveLength(0);
    // 派发本体在 500ms 延迟后发出。
    await vi.advanceTimersByTimeAsync(600);
    expect(sendPromptTo).toHaveBeenCalledWith(SID, 'queued msg', undefined, undefined, undefined, undefined, 'user');
  });

  it('会话仍在 running → 不派发、不武装重试循环（userStopped 语义不被覆盖）', async () => {
    seed('running');
    feedDispatchingEnd();
    expect(useChatStore.getState().queues[SID]).toHaveLength(1);
    // 推进远超 500ms 重试周期的时间：无任何派发 = 重试循环未武装。
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sendPromptTo).not.toHaveBeenCalled();
    expect(useChatStore.getState().queues[SID]).toHaveLength(1);
  });
});
