/**
 * @vitest-environment jsdom
 *
 * F10 回归：Main-owned outbox bridge (`bridgeEnqueue` / `bridgeRemoveQueued` /
 * `bridgeMoveQueued`) 在 IPC 拒绝时必须回滚乐观写入并触发 `outboxLoad` 重同步；
 * 若在途中已收到更新的权威快照（`snapshotSeq` 已推进），不得用旧状态覆盖新快照。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  rlog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { QueuedMessage } from '@shared/types';
import {
  applyOutboxSnapshot,
  bridgeEnqueue,
  bridgeMoveQueued,
  bridgeRemoveQueued,
  resetOutboxBridgeForTest,
  type OutboxBridgeState,
} from './outboxBridge';

function createStore(initialQueues: Record<string, QueuedMessage[]> = {}) {
  let state: OutboxBridgeState = { sessions: [], queues: initialQueues };
  const set = (updater: (s: OutboxBridgeState) => Partial<OutboxBridgeState>) => {
    state = { ...state, ...updater(state) };
  };
  const get = () => state;
  return { set, get };
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe('outboxBridge F10 · IPC 失败回滚与权威重同步', () => {
  beforeEach(() => {
    resetOutboxBridgeForTest();
  });

  it('bridgeEnqueue IPC reject → 回滚乐观项并经 outboxLoad 追齐主进程', async () => {
    const outboxEnqueue = vi.fn().mockRejectedValue(new Error('ipc lost'));
    const outboxLoad = vi.fn().mockResolvedValue({});
    Object.assign(window, { cyberslots: { mainOwnedOutbox: true, outboxEnqueue, outboxLoad } });

    const st = createStore({});
    bridgeEnqueue(st.set, 's1', 'optimistic-msg', undefined, undefined, { id: 'q1' });
    expect(st.get().queues.s1?.map((q) => q.id)).toEqual(['q1']);

    await flushMicrotasks();
    expect(st.get().queues.s1).toBeUndefined();
    expect(outboxLoad).toHaveBeenCalledTimes(1);
  });

  it('bridgeRemoveQueued / bridgeMoveQueued IPC reject → 先回滚再吸收 outboxLoad 权威状态', async () => {
    const q1: QueuedMessage = { id: 'q1', text: 'first', createdAt: 1 };
    const q2: QueuedMessage = { id: 'q2', text: 'second', createdAt: 2 };
    const authItem: QueuedMessage = { id: 'q-auth', text: 'authoritative', createdAt: 3 };

    const outboxRemove = vi.fn().mockRejectedValue(new Error('remove fail'));
    const outboxMove = vi.fn().mockRejectedValue(new Error('move fail'));
    const outboxLoad = vi.fn().mockResolvedValueOnce({ s1: [q1, q2] }).mockResolvedValueOnce({ s1: [authItem] });
    Object.assign(window, {
      cyberslots: { mainOwnedOutbox: true, outboxRemove, outboxMove, outboxLoad },
    });

    const st = createStore({ s1: [q1, q2] });
    bridgeRemoveQueued(st.set, 's1', 'q1');
    expect(st.get().queues.s1?.map((q) => q.id)).toEqual(['q2']);
    await flushMicrotasks();
    expect(st.get().queues.s1?.map((q) => q.id)).toEqual(['q1', 'q2']);

    bridgeMoveQueued(st.set, st.get, 's1', 0, 1);
    expect(st.get().queues.s1?.map((q) => q.id)).toEqual(['q2', 'q1']);
    await flushMicrotasks();
    expect(st.get().queues.s1?.map((q) => q.id)).toEqual(['q-auth']);
  });

  it('在途期间若已有更新权威快照抵达（snapshotSeq 变化），迟到 reject 与旧 outboxLoad 不覆盖新快照', async () => {
    const enqDef = deferred<{ items: QueuedMessage[] }>();
    const loadDef = deferred<Record<string, QueuedMessage[]>>();
    Object.assign(window, {
      cyberslots: {
        mainOwnedOutbox: true,
        outboxEnqueue: vi.fn(() => enqDef.promise),
        outboxLoad: vi.fn(() => loadDef.promise),
      },
    });

    const st = createStore({});
    bridgeEnqueue(st.set, 's1', 'optimistic', undefined, undefined, { id: 'q-opt' });
    const pushed: QueuedMessage = { id: 'q-newer', text: 'from-push', createdAt: 10 };
    applyOutboxSnapshot(st.set, 's1', [pushed]);

    enqDef.reject(new Error('late error'));
    await flushMicrotasks();
    expect(st.get().queues.s1?.map((q) => q.id)).toEqual(['q-newer']);

    loadDef.resolve({ s1: [{ id: 'q-stale', text: 'stale', createdAt: 1 }] });
    await flushMicrotasks();
    expect(st.get().queues.s1?.map((q) => q.id)).toEqual(['q-newer']);
  });
});
