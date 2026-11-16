/**
 * 手机端 `session.runtime` 半帧合并回归（2026-11-11）。
 *
 * 背景：会话销毁（close / undo / 换引擎）时，主进程只推一帧「清掉 retry」的
 * **半帧**（不重建完整 runtime，避免刚 evict 就经 usageSnapshotFor 重新驻留）。
 * 客户端若整帧替换，会把该会话缓存的 `models` / `usage` 一并抹空，直到下次
 * 懒唤醒才有新投影补回 —— 用户表现为「切回来时模型名和用量短暂空白」。
 *
 * 契约：`partial: true` 的半帧**只并字段**；完整投影仍整帧替换（保留既有的
 * 「缺键即清空」语义）。两条都必须钉住，不能只手改其一。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { useRemoteStore } from './remoteStore';
import { resetMobileRuntimeCursors } from './remoteRuntimePush';
import type { SessionRuntimeView } from '../rpc/protocol';

function runtime(over: Partial<SessionRuntimeView>): SessionRuntimeView {
  return over as SessionRuntimeView;
}

beforeEach(() => {
  resetMobileRuntimeCursors();
  useRemoteStore.setState({
    runtimeBySession: {
      s1: runtime({
        models: { current: 'k3', available: ['k3'] },
        usage: { used: 120, size: 1000 },
        retry: { attempt: 1, maxAttempts: 3, phase: 'running' },
      }),
    },
  });
});

describe('手机端 session.runtime 半帧合并', () => {
  it('partial 半帧只清 retry，保留 models / usage', () => {
    useRemoteStore.getState().handleEvent('session.runtime', {
      sessionId: 's1',
      runtime: { retry: undefined },
      partial: true,
    });

    const view = useRemoteStore.getState().runtimeBySession.s1;
    expect(view.retry).toBeUndefined();
    expect(view.models).toEqual({ current: 'k3', available: ['k3'] });
    expect(view.usage).toEqual({ used: 120, size: 1000 });
  });

  it('完整投影仍整帧替换（缺键即清空，不被合并语义偷偷保留）', () => {
    useRemoteStore.getState().handleEvent('session.runtime', {
      sessionId: 's1',
      runtime: { retry: undefined },
    });

    const view = useRemoteStore.getState().runtimeBySession.s1;
    expect(view.retry).toBeUndefined();
    expect(view.models).toBeUndefined();
    expect(view.usage).toBeUndefined();
  });

  it('丢弃过时 (producerEpoch, runtimeSeq) 的 session.runtime 并接收更大 epoch', () => {
    useRemoteStore.getState().handleEvent('session.runtime', {
      sessionId: 's1',
      producerEpoch: 10,
      runtimeSeq: 3,
      runtime: {
        models: { current: 'k3', available: ['k3'] },
        usage: { used: 300, size: 1000 },
      },
    });
    expect(useRemoteStore.getState().runtimeBySession.s1.usage).toEqual({ used: 300, size: 1000 });

    // 迟到旧帧（同 epoch 更小 seq / 更小 epoch）必须丢弃
    useRemoteStore.getState().handleEvent('session.runtime', {
      sessionId: 's1',
      producerEpoch: 10,
      runtimeSeq: 2,
      runtime: {
        models: { current: 'k2', available: ['k2'] },
        usage: { used: 100, size: 1000 },
      },
    });
    expect(useRemoteStore.getState().runtimeBySession.s1.models.current).toBe('k3');

    // 新 epoch 从 seq=1 起恢复接收
    useRemoteStore.getState().handleEvent('session.runtime', {
      sessionId: 's1',
      producerEpoch: 11,
      runtimeSeq: 1,
      runtime: {
        models: { current: 'k4', available: ['k4'] },
        usage: { used: 400, size: 1000 },
      },
    });
    expect(useRemoteStore.getState().runtimeBySession.s1.models.current).toBe('k4');
  });

  it('partial 半帧经 JSON 序列化往返后仍能用 retry: null 清掉旧 retry', () => {
    const wirePayload = JSON.parse(
      JSON.stringify({
        sessionId: 's1',
        producerEpoch: 10,
        runtimeSeq: 4,
        runtime: { retry: null },
        partial: true,
      }),
    ) as Record<string, unknown>;
    useRemoteStore.getState().handleEvent('session.runtime', wirePayload);

    const view = useRemoteStore.getState().runtimeBySession.s1;
    expect(view.retry).toBeUndefined();
    expect('retry' in view).toBe(false);
    expect(view.models).toEqual({ current: 'k3', available: ['k3'] });
    expect(view.usage).toEqual({ used: 120, size: 1000 });
  });
});
