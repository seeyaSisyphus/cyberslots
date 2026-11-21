/**
 * 宿主同步版本追踪器（`src/main/remote/remoteSyncVersions.ts`）单测。
 *
 * 追踪器是每条同步车道的单调计数器，`producerEpoch` 绑定当前宿主 epoch：
 * 重连/epoch 重置必须让旧帧自动失效，事件打戳必须与契约表的 lane/key/authoritative
 * 完全一致（否则手机端按 key 对账会错位）。用例覆盖打戳、按车道独立计数、
 * epoch 切换自动清零与手动 reset。
 */
import { describe, expect, it } from 'vitest';

import { RemoteSyncVersionTracker } from './remoteSyncVersions';

function trackerWithEpoch(initial = 'epoch-1'): { tracker: RemoteSyncVersionTracker; setEpoch: (next: string) => void } {
  let epoch = initial;
  const tracker = new RemoteSyncVersionTracker(() => epoch);
  return { tracker, setEpoch: (next) => { epoch = next; } };
}

describe('RemoteSyncVersionTracker · 单调计数与打戳', () => {
  it('每条车道独立递增；peek 读取当前值', () => {
    const { tracker } = trackerWithEpoch();
    expect(tracker.peek('sessions')).toBe(0);
    expect(tracker.peek('approvals')).toBe(0);

    const s1 = tracker.next('sessions');
    expect(s1).toEqual({ lane: 'sessions', producerEpoch: 'epoch-1', revision: 1, key: '*' });
    const a1 = tracker.next('approvals', '*', true);
    expect(a1).toEqual({
      lane: 'approvals',
      producerEpoch: 'epoch-1',
      revision: 1,
      key: '*',
      authoritative: true,
    });

    expect(tracker.next('sessions', 's1').revision).toBe(2);
    expect(tracker.next('sessions', 's2').revision).toBe(3);
    expect(tracker.peek('sessions')).toBe(3);
    expect(tracker.peek('approvals')).toBe(1);
    expect(tracker.peek('toolActivity')).toBe(0);
  });

  it('next 仅在有 authoritative 时携带该字段（false 不打字段）', () => {
    const { tracker } = trackerWithEpoch();
    expect('authoritative' in tracker.next('settings')).toBe(false);
    expect(tracker.next('settings', '*', false)).not.toHaveProperty('authoritative');
    expect(tracker.next('settings', '*', true)).toMatchObject({ authoritative: true });
  });

  it('stampAuthoritative 默认 key="*" / authoritative=true，可显式覆盖', () => {
    const { tracker } = trackerWithEpoch();
    expect(tracker.stampAuthoritative('settings')).toEqual({
      lane: 'settings',
      producerEpoch: 'epoch-1',
      revision: 1,
      key: '*',
      authoritative: true,
    });
    expect(tracker.stampAuthoritative('settings', 'k', false)).toEqual({
      lane: 'settings',
      producerEpoch: 'epoch-1',
      revision: 2,
      key: 'k',
    });
  });

  it('stampEvent：契约内的同步事件按 lane/key 打戳，整表事件带 authoritative', () => {
    const { tracker } = trackerWithEpoch();

    expect(tracker.stampEvent('approval.new', { sessionId: 's1', requestId: 'r1' })).toEqual({
      lane: 'approvals',
      producerEpoch: 'epoch-1',
      revision: 1,
      key: 's1\nr1',
    });
    expect(tracker.stampEvent('session.queued', { sessionId: 's1' })).toEqual({
      lane: 'queues',
      producerEpoch: 'epoch-1',
      revision: 1,
      key: 's1',
    });
    expect(tracker.stampEvent('session.toolActivity', { sessionId: 's1', kind: 'browser' })).toEqual({
      lane: 'toolActivity',
      producerEpoch: 'epoch-1',
      revision: 1,
      key: 's1\nbrowser',
    });
    expect(tracker.stampEvent('xagent.tasksChanged', { parentSessionId: 'p1' })).toEqual({
      lane: 'xagent',
      producerEpoch: 'epoch-1',
      revision: 1,
      key: 'p1',
    });
    expect(tracker.stampEvent('antigravity.warmup', {})).toEqual({
      lane: 'antigravityWarmup',
      producerEpoch: 'epoch-1',
      revision: 1,
      key: '*',
      authoritative: true,
    });
    expect(tracker.stampEvent('cron.updated', { items: [] })).toMatchObject({
      lane: 'crons',
      key: '*',
      authoritative: true,
    });
    // 同一车道计数连续递增。
    expect(tracker.stampEvent('approval.resolved', { sessionId: 's1', requestId: 'r1' })).toMatchObject({
      lane: 'approvals',
      revision: 2,
    });
  });

  it('stampEvent：非同步事件 / 缺 key 字段的事件返回 undefined 且不消耗计数', () => {
    const { tracker } = trackerWithEpoch();
    expect(tracker.stampEvent('session.stream', { sessionId: 's1', turnId: 1, append: 'x' })).toBeUndefined();
    expect(tracker.stampEvent('device.metrics', { cpu: 1 })).toBeUndefined();
    expect(tracker.stampEvent('usage.update', { sessionId: 's1' })).toBeUndefined();
    expect(tracker.stampEvent('unknown.method', {})).toBeUndefined();
    expect(tracker.stampEvent('approval.new', { sessionId: 's1' })).toBeUndefined();

    // 未产生有效目标 → 没有任何车道被推进。
    expect(tracker.peek('approvals')).toBe(0);
    expect(tracker.peek('sessions')).toBe(0);
    expect(tracker.next('approvals').revision).toBe(1);
  });

  it('getEpoch() 变化后自动清零：peek/next 都先感知新 epoch', () => {
    const { tracker, setEpoch } = trackerWithEpoch('epoch-1');
    tracker.next('sessions');
    tracker.next('sessions');
    expect(tracker.peek('sessions')).toBe(2);

    setEpoch('epoch-2');
    // peek 触发 ensureCurrentEpoch：计数清零，无需显式 reset。
    expect(tracker.peek('sessions')).toBe(0);
    expect(tracker.next('sessions')).toEqual({
      lane: 'sessions',
      producerEpoch: 'epoch-2',
      revision: 1,
      key: '*',
    });
    expect(tracker.next('approvals').revision).toBe(1);
  });

  it('reset() 清零所有车道并把 epoch 快照对齐到当前 getEpoch()', () => {
    const { tracker, setEpoch } = trackerWithEpoch('epoch-1');
    tracker.next('sessions');
    tracker.next('approvals');
    tracker.next('settings');

    setEpoch('epoch-3');
    tracker.reset();

    expect(tracker.peek('sessions')).toBe(0);
    expect(tracker.peek('approvals')).toBe(0);
    expect(tracker.peek('settings')).toBe(0);
    expect(tracker.next('sessions')).toMatchObject({ producerEpoch: 'epoch-3', revision: 1 });
  });
});
