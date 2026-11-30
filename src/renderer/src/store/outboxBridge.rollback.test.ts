/**
 * @vitest-environment jsdom
 *
 * F10 回归：Main-owned outbox bridge (`bridgeEnqueue` / `bridgeRemoveQueued` /
 * `bridgeMoveQueued`) 在 IPC 拒绝时必须回滚乐观写入并触发 `outboxLoad` 重同步；
 * 若在途中已收到更新的权威快照（`snapshotSeq` 已推进），不得用旧状态覆盖新快照。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  rlog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { OutboxMutationResult } from '@shared/ipc';
import type { QueuedMessage } from '@shared/types';
import { OutboxIpcTestDouble } from '../../../../test/helpers/outboxIpcTestDouble';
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

let dbl: OutboxIpcTestDouble;

describe('outboxBridge F10 · IPC 失败回滚与权威重同步', () => {
  beforeEach(() => {
    resetOutboxBridgeForTest();
    dbl = new OutboxIpcTestDouble();
    dbl.installOnWindow();
  });

  afterEach(() => {
    dbl.dispose();
  });

  it('bridgeEnqueue IPC reject → 回滚乐观项、返回 false 并经 outboxLoad 追齐主进程', async () => {
    dbl.api.outboxEnqueue.mockRejectedValueOnce(new Error('ipc lost'));

    const st = createStore({});
    const p = bridgeEnqueue(st.set, 's1', 'optimistic-msg', undefined, undefined, { id: 'q1' });
    expect(st.get().queues.s1?.map((q) => q.id)).toEqual(['q1']);

    expect(await p).toBe(false);
    await flushMicrotasks();
    expect(st.get().queues.s1).toBeUndefined();
    expect(dbl.api.outboxLoad).toHaveBeenCalledTimes(1);
  });

  it('bridgeEnqueue 权威成功返回 true，主进程返回 error 时返回 false 并对齐权威快照', async () => {
    const st = createStore({});
    expect(await bridgeEnqueue(st.set, 's1', 'accepted-msg', undefined, undefined, { id: 'q-ok', resumeHeldQueue: true })).toBe(true);
    expect(dbl.api.outboxEnqueue).toHaveBeenCalledWith(expect.objectContaining({ id: 'q-ok', resumeHeldQueue: true }));
    expect(st.get().queues.s1?.map((q) => q.id)).toEqual(['q-ok']);

    dbl.api.outboxEnqueue.mockResolvedValueOnce({
      sessionId: 's1',
      items: st.get().queues.s1 ?? [],
      error: 'queue rejected',
    });
    expect(await bridgeEnqueue(st.set, 's1', 'rejected-msg', undefined, undefined, { id: 'q-bad' })).toBe(false);
    expect(st.get().queues.s1?.map((q) => q.id)).toEqual(['q-ok']);
  });

  it('bridgeRemoveQueued / bridgeMoveQueued IPC reject → 先回滚再吸收 outboxLoad 权威状态', async () => {
    const q1: QueuedMessage = { id: 'q1', text: 'first', createdAt: 1 };
    const q2: QueuedMessage = { id: 'q2', text: 'second', createdAt: 2 };
    const authItem: QueuedMessage = { id: 'q-auth', text: 'authoritative', createdAt: 3 };

    dbl.seed('s1', [q1, q2]);
    dbl.api.outboxRemove.mockRejectedValueOnce(new Error('remove fail'));
    dbl.api.outboxMove.mockRejectedValueOnce(new Error('move fail'));
    dbl.api.outboxLoad
      .mockResolvedValueOnce({ s1: [q1, q2] })
      .mockResolvedValueOnce({ s1: [authItem] });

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
    const enqDef = deferred<OutboxMutationResult>();
    const loadDef = deferred<Record<string, QueuedMessage[]>>();
    dbl.api.outboxEnqueue.mockImplementationOnce(() => enqDef.promise);
    dbl.api.outboxLoad.mockImplementationOnce(() => loadDef.promise);

    const st = createStore({});
    const enqPromise = bridgeEnqueue(st.set, 's1', 'optimistic', undefined, undefined, { id: 'q-opt' });
    const pushed: QueuedMessage = { id: 'q-newer', text: 'from-push', createdAt: 10 };
    applyOutboxSnapshot(st.set, 's1', [pushed]);

    enqDef.reject(new Error('late error'));
    expect(await enqPromise).toBe(false);
    await flushMicrotasks();
    expect(st.get().queues.s1?.map((q) => q.id)).toEqual(['q-newer']);

    loadDef.resolve({ s1: [{ id: 'q-stale', text: 'stale', createdAt: 1 }] });
    await flushMicrotasks();
    expect(st.get().queues.s1?.map((q) => q.id)).toEqual(['q-newer']);
  });
});
