/**
 * RemoteQueueAckTracker 单测 —— 远程队列回执台账（ack = 渲染层已应用）。
 *
 * 行为不变量（与抽取前 SessionManager 内联实现逐字一致）：
 * - 每次 forward 恰好一次 settle：ack / 超时 / 合批丢弃三者互斥；
 * - 未知 opId 的 ack 静默 no-op；
 * - 渲染帧不可用立即 reject('renderer unavailable')，且不发送、不登记定时器；
 * - 合批丢弃仅对 remote.enqueue/steer/remove/move 且 opId 在册的项立即 settle(false)；
 * - 默认 5s 超时 reject('renderer ack timeout')；
 * - 发出的事件 = 原事件字段 + 注入 opId。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineEventEnvelope } from '@shared/types';
import { REMOTE_QUEUE_ACK_TIMEOUT_MS, RemoteQueueAckTimeoutError, RemoteQueueAckTracker, type RemoteQueueEvent } from './remoteQueueAckTracker';

function envelope(sessionId: string, event: EngineEvent): EngineEventEnvelope {
  return { sessionId, event, ts: 0 };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RemoteQueueAckTracker', () => {
  it('ack(true) 让 forward resolve；发出的 event 带注入 opId 且原字段逐字保留', async () => {
    const send = vi.fn();
    const tracker = new RemoteQueueAckTracker({ isTargetUsable: () => true, send, newId: () => 'op-1' });
    const event: RemoteQueueEvent = {
      type: 'remote.enqueue',
      text: 'hello',
      attachments: ['/tmp/a.png'],
      clientId: 'cid-1',
      goal: true,
    };

    const p = tracker.forward('s1', event);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('s1', {
      type: 'remote.enqueue',
      text: 'hello',
      attachments: ['/tmp/a.png'],
      clientId: 'cid-1',
      goal: true,
      opId: 'op-1',
    });
    expect(vi.getTimerCount()).toBe(1);

    tracker.ack('op-1', true);
    await expect(p).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('四种 remote.* 事件均原样转发（仅追加 opId）', () => {
    const send = vi.fn();
    let seq = 0;
    const tracker = new RemoteQueueAckTracker({ isTargetUsable: () => true, send, newId: () => `op-${++seq}` });

    // 本用例只验证事件原样转发；Promise 由后续 ack/超时路径结算，这里显式丢弃。
    void tracker.forward('s1', { type: 'remote.enqueue', text: 'a', clientId: 'c1' });
    void tracker.forward('s2', { type: 'remote.steer', id: 'q1', text: 'b' });
    void tracker.forward('s3', { type: 'remote.remove', id: 'q2' });
    void tracker.forward('s4', { type: 'remote.move', id: 'q3', to: 2 });

    expect(send.mock.calls).toEqual([
      ['s1', { type: 'remote.enqueue', text: 'a', clientId: 'c1', opId: 'op-1' }],
      ['s2', { type: 'remote.steer', id: 'q1', text: 'b', opId: 'op-2' }],
      ['s3', { type: 'remote.remove', id: 'q2', opId: 'op-3' }],
      ['s4', { type: 'remote.move', id: 'q3', to: 2, opId: 'op-4' }],
    ]);
    expect(vi.getTimerCount()).toBe(4);
  });

  it('ack(false) reject renderer rejected', async () => {
    const tracker = new RemoteQueueAckTracker({ isTargetUsable: () => true, send: vi.fn(), newId: () => 'op-1' });
    const p = tracker.forward('s1', { type: 'remote.steer', id: 'missing', text: 't' });
    const assertion = expect(p).rejects.toThrow('renderer rejected');
    tracker.ack('op-1', false);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('未知 opId 的 ack 静默 no-op（幂等，不抛）', async () => {
    const tracker = new RemoteQueueAckTracker({ isTargetUsable: () => true, send: vi.fn(), newId: () => 'op-1' });
    expect(() => tracker.ack('no-such-op', true)).not.toThrow();

    let settled: boolean | undefined;
    const p = tracker.forward('s1', { type: 'remote.remove', id: 'q1' }).then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBeUndefined();
    tracker.ack('op-1', true);
    await p;
    expect(settled).toBe(true);
  });

  it('渲染帧不可用：立即 reject renderer unavailable，send 零调用且不登记定时器', async () => {
    const send = vi.fn();
    const tracker = new RemoteQueueAckTracker({ isTargetUsable: () => false, send, newId: () => 'op-1' });
    await expect(tracker.forward('s1', { type: 'remote.enqueue', text: 'x' })).rejects.toThrow('renderer unavailable');
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('合批丢弃：四种 remote.* 在册项立即 settle(false)', async () => {
    let seq = 0;
    const tracker = new RemoteQueueAckTracker({ isTargetUsable: () => true, send: vi.fn(), newId: () => `op-${++seq}` });
    const p1 = tracker.forward('s1', { type: 'remote.enqueue', text: 'a' });
    const p2 = tracker.forward('s1', { type: 'remote.steer', id: 'q1', text: 'b' });
    const p3 = tracker.forward('s1', { type: 'remote.remove', id: 'q2' });
    const p4 = tracker.forward('s1', { type: 'remote.move', id: 'q3', to: 1 });
    const assertions = [
      expect(p1).rejects.toThrow('renderer rejected'),
      expect(p2).rejects.toThrow('renderer rejected'),
      expect(p3).rejects.toThrow('renderer rejected'),
      expect(p4).rejects.toThrow('renderer rejected'),
    ];
    expect(vi.getTimerCount()).toBe(4);

    tracker.failDropped([
      envelope('s1', { type: 'remote.enqueue', text: 'a', opId: 'op-1' }),
      envelope('s1', { type: 'remote.steer', id: 'q1', text: 'b', opId: 'op-2' }),
      envelope('s1', { type: 'remote.remove', id: 'q2', opId: 'op-3' }),
      envelope('s1', { type: 'remote.move', id: 'q3', to: 1, opId: 'op-4' }),
    ]);
    await Promise.all(assertions);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('合批丢弃：非 remote.* 事件与未知 opId 不 settle', async () => {
    const tracker = new RemoteQueueAckTracker({ isTargetUsable: () => true, send: vi.fn(), newId: () => 'op-1' });
    let settled: 'resolved' | 'rejected' | undefined;
    const p = tracker.forward('s1', { type: 'remote.enqueue', text: 'a' }).then(
      () => (settled = 'resolved'),
      () => (settled = 'rejected'),
    );

    // 非 remote.* 事件即便带同名 opId 也不得结算（类型闸门）。
    tracker.failDropped([envelope('s1', { type: 'session.meta', patch: {}, opId: 'op-1' } as unknown as EngineEvent)]);
    // 未知 opId 不结算、不抛。
    expect(() => tracker.failDropped([envelope('s1', { type: 'remote.enqueue', text: 'a', opId: 'nope' })])).not.toThrow();
    await Promise.resolve();
    expect(settled).toBeUndefined();
    expect(vi.getTimerCount()).toBe(1);

    tracker.ack('op-1', true);
    await p;
    expect(settled).toBe('resolved');
  });

  it('默认 5s 超时 reject renderer ack timeout 并清登记', async () => {
    expect(REMOTE_QUEUE_ACK_TIMEOUT_MS).toBe(5_000);
    const tracker = new RemoteQueueAckTracker({ isTargetUsable: () => true, send: vi.fn(), newId: () => 'op-1' });
    const p = tracker.forward('s1', { type: 'remote.move', id: 'q1', to: 0 });
    const assertions = [
      expect(p).rejects.toBeInstanceOf(RemoteQueueAckTimeoutError),
      expect(p).rejects.toThrow('renderer ack timeout'),
    ];

    await vi.advanceTimersByTimeAsync(REMOTE_QUEUE_ACK_TIMEOUT_MS - 1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(assertions);
    expect(vi.getTimerCount()).toBe(0);
    // 超时后迟到的 ack 是 no-op（不会二次 settle）。
    expect(() => tracker.ack('op-1', true)).not.toThrow();
  });

  it('ackTimeoutMs 可覆盖默认超时', async () => {
    const tracker = new RemoteQueueAckTracker({ isTargetUsable: () => true, send: vi.fn(), newId: () => 'op-1', ackTimeoutMs: 1_234 });
    const p = tracker.forward('s1', { type: 'remote.enqueue', text: 'x' });
    const assertion = expect(p).rejects.toThrow('renderer ack timeout');
    await vi.advanceTimersByTimeAsync(1_234);
    await assertion;
  });

  it('每次 forward 恰好一次 settle：ack 之后合批丢弃不再改变结果', async () => {
    const tracker = new RemoteQueueAckTracker({ isTargetUsable: () => true, send: vi.fn(), newId: () => 'op-1' });
    const p = tracker.forward('s1', { type: 'remote.enqueue', text: 'a' });
    tracker.ack('op-1', true);
    tracker.failDropped([envelope('s1', { type: 'remote.enqueue', text: 'a', opId: 'op-1' })]);
    tracker.ack('op-1', false);
    await expect(p).resolves.toBe(true);
  });
});
