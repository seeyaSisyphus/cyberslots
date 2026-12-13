/**
 * F3 客户端排序守卫回归：
 *  1) 带 `(producerEpoch, runtimeSeq)` 的迟到 `session.getRuntime` 被 `acceptRuntimeSnapshot` 拒绝；
 *  2) 同序全量 hydration（`runtimeSeq === cur.seq`）放行；
 *  3) `foldMobileUsagePush` 后自身写入不因 `runtimeSeq` 未带入被自拒；
 *  4) 旧/无序号服务端响应在推送已推进 `runtimePushGen` 时被 `expectedPushGen` 拒绝。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import type { SessionRuntimeView } from '../rpc/protocol';
import {
  acceptRuntimeSnapshot,
  foldMobileRuntimePush,
  foldMobileUsagePush,
  getRuntimePushGen,
  resetMobileRuntimeCursors,
} from './remoteRuntimePush';
import { useRemoteStore } from './remoteStore';

function rtView(patch: Partial<SessionRuntimeView> = {}): SessionRuntimeView {
  return {
    models: { current: 'm1', available: ['m1', 'm2'] },
    modes: { current: 'default', available: ['default'], planMode: false },
    usage: { used: 100, size: 1000 },
    ...patch,
  };
}

describe('remoteRuntimePush F3 · getRuntime 与 live push 单调定序', () => {
  beforeEach(() => {
    resetMobileRuntimeCursors();
    useRemoteStore.setState({ runtimeBySession: {}, ctxOverflowDismissed: {} });
  });

  it('带序推送推进游标后，迟到低序号 getRuntime 被拒、同序号 hydration 放行', () => {
    const s1Push = foldMobileRuntimePush(
      {
        sessionId: 's1',
        producerEpoch: 1,
        runtimeSeq: 5,
        partial: false,
        runtime: rtView({ models: { current: 'm2', available: ['m1', 'm2'] } }),
      },
      undefined,
    );
    expect(s1Push).toBeDefined();

    // 迟到的 seq=4（即使携带旧模型 m1）必须被拒
    expect(
      acceptRuntimeSnapshot('s1', rtView({ producerEpoch: 1, runtimeSeq: 4, models: { current: 'm1', available: ['m1', 'm2'] } })),
    ).toBe(false);

    // 跨 epoch 迟到一样被拒
    expect(
      acceptRuntimeSnapshot('s1', rtView({ producerEpoch: 0, runtimeSeq: 99 })),
    ).toBe(false);

    // 同序 seq=5（同版本全量 hydration）允许写入
    expect(
      acceptRuntimeSnapshot('s1', rtView({ producerEpoch: 1, runtimeSeq: 5, models: { current: 'm2', available: ['m1', 'm2'] } })),
    ).toBe(true);
  });

  it('usage.update 经 remoteStore.handleEvent 消费自身 runtimeSeq 后不被 setRuntime 自拒，且能挡住旧 getRuntime', () => {
    const store = useRemoteStore.getState();
    const initialGen = getRuntimePushGen('s1');
    store.setRuntime('s1', rtView({ producerEpoch: 1, runtimeSeq: 4 }), { expectedPushGen: initialGen });

    // 在途 getRuntime 发起于推送前（预期拿到旧 snapshot）
    const inflightPushGen = getRuntimePushGen('s1');
    const staleRpcSnap = rtView({
      producerEpoch: 1,
      runtimeSeq: 4,
      models: { current: 'stale-model', available: ['stale-model'] },
      usage: { used: 50, size: 1000 },
    });

    // usage.update 推送先到（seq=5）
    store.handleEvent('usage.update', {
      sessionId: 's1',
      producerEpoch: 1,
      runtimeSeq: 5,
      used: 888,
      size: 2000,
    });
    expect(useRemoteStore.getState().runtimeBySession.s1?.usage).toEqual({ used: 888, size: 2000 });
    expect(useRemoteStore.getState().runtimeBySession.s1?.runtimeSeq).toBe(5);

    // 迟到的 seq=4 getRuntime 抵达，不得把 888 覆盖回 50
    store.setRuntime('s1', staleRpcSnap, { expectedPushGen: inflightPushGen });
    expect(useRemoteStore.getState().runtimeBySession.s1?.usage).toEqual({ used: 888, size: 2000 });
    expect(useRemoteStore.getState().runtimeBySession.s1?.models?.current).toBe('m1');
  });

  it('无序号 mock/旧服务端 getRuntime 在推送推进 runtimePushGen 后被 expectedPushGen 拦截', () => {
    const store = useRemoteStore.getState();
    store.setRuntime('s1', rtView({ models: { current: 'init', available: ['init', 'live'] } }));
    const genBeforeRpc = getRuntimePushGen('s1');

    // 无 seq 推送把 model 切到 live（推进 runtimePushGen）
    const pushed = foldMobileRuntimePush(
      { sessionId: 's1', runtime: rtView({ models: { current: 'live', available: ['init', 'live'] } }) },
      useRemoteStore.getState().runtimeBySession.s1,
    );
    expect(pushed).toBeDefined();
    store.setRuntime('s1', pushed!.merged);

    // 发起于推送前的无 seq getRuntime 迟到返回 init：必须被拒绝
    store.setRuntime('s1', rtView({ models: { current: 'init', available: ['init', 'live'] } }), {
      expectedPushGen: genBeforeRpc,
    });
    expect(useRemoteStore.getState().runtimeBySession.s1?.models?.current).toBe('live');

    // foldMobileUsagePush（有 prevView、无 seq）也会推进 pushGen
    const gen2 = getRuntimePushGen('s1');
    const u = foldMobileUsagePush({ sessionId: 's1', used: 300, size: 1000 }, useRemoteStore.getState().runtimeBySession.s1);
    expect(u).toBeDefined();
    expect(getRuntimePushGen('s1')).toBeGreaterThan(gen2);
  });

  it('foldMobileRuntimePush 把 remainingMs 重锚到本地 nextAt 并清掉 remainingMs 防止重挂载回跳', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
      const pushed = foldMobileRuntimePush(
        {
          sessionId: 's1',
          runtime: rtView({
            retry: {
              turnId: 2,
              attempt: 1,
              maxAttempts: 3,
              phase: 'waiting',
              nextAt: 999,
              remainingMs: 45_000,
              reason: 'rate-limit',
              canRetryNow: true,
            },
          }),
        },
        undefined,
      );
      expect(pushed?.merged.retry).toEqual({
        turnId: 2,
        attempt: 1,
        maxAttempts: 3,
        phase: 'waiting',
        nextAt: Date.now() + 45_000,
        reason: 'rate-limit',
        canRetryNow: true,
      });
      expect(pushed?.merged.retry && 'remainingMs' in pushed.merged.retry).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
