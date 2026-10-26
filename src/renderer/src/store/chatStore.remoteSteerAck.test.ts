// @vitest-environment jsdom
// 需要 jsdom：chatStore 依赖链（logger.ts 等）模块级访问 window。
//
// remote.steer 回执：真实受理才成功；同一队列项的重试共享一次调用，每个 opId
// 独立 ack；已见证成功后被消费的条目按幂等成功处理，未知的 none 仍失败。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEventEnvelope } from '@shared/types';

import { applyEnvelope, useChatStore } from './chatStore';
import { resetRemoteSteerAckForTest } from './remoteSteerAck';

const initialState = useChatStore.getState();
type SteerResult = 'steering' | 'moved' | 'head' | 'sent' | 'none';

function queueItem(id: string, text: string) {
  return { id, text, steering: false, steerAcked: false } as never;
}

function envelope(opId = 'op-1', id = 'q1'): EngineEventEnvelope {
  return {
    sessionId: 's1',
    ts: 1,
    event: { type: 'remote.steer', id, text: 'hello', opId } as never,
  };
}

function install(steerQueued: () => Promise<SteerResult>) {
  const ack = vi.fn().mockResolvedValue(undefined);
  (window as unknown as { cyberslots?: unknown }).cyberslots = { remoteQueueOpAck: ack };
  useChatStore.setState({
    queues: { s1: [queueItem('q1', 'hello')] },
    steerQueued: steerQueued as never,
  });
  return ack;
}

function apply(event: EngineEventEnvelope): void {
  applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, event);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

beforeEach(() => {
  resetRemoteSteerAckForTest();
  useChatStore.setState(initialState, true);
});

afterEach(() => {
  resetRemoteSteerAckForTest();
  useChatStore.setState(initialState, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('chatStore.applyEnvelope · remote.steer ack 必须等真实受理', () => {
  it('steerQueued 未完成前不 ack；steering 完成才 ack true', async () => {
    let resolveSteer!: (v: SteerResult) => void;
    const steerPromise = new Promise<SteerResult>((resolve) => {
      resolveSteer = resolve;
    });
    const ack = install(() => steerPromise);

    apply(envelope());
    await flush();
    expect(ack).not.toHaveBeenCalled();

    resolveSteer('steering');
    await steerPromise;
    await flush();
    expect(ack).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledWith('op-1', true);
  });

  it('moved/head/none（未受理）→ ack false', async () => {
    for (const result of ['moved', 'head', 'none'] as const) {
      const ack = install(async () => result);
      apply(envelope());
      await flush();
      expect(ack).toHaveBeenCalledWith('op-1', false);
    }
  });

  it('steerQueued 抛错 → ack false，不假报已受理', async () => {
    const ack = install(async () => {
      throw new Error('engine rejected');
    });
    apply(envelope());
    await flush();
    expect(ack).toHaveBeenCalledWith('op-1', false);
  });

  it('延迟超过 5s、两个 opId：只调用一次，两个回执分别结算', async () => {
    vi.useFakeTimers();
    let resolveSteer!: (v: SteerResult) => void;
    const steerPromise = new Promise<SteerResult>((resolve) => {
      resolveSteer = resolve;
    });
    const steerQueued = vi.fn(() => steerPromise);
    const ack = install(steerQueued);

    apply(envelope('op-1'));
    apply(envelope('op-2'));
    await vi.advanceTimersByTimeAsync(6_001);
    expect(steerQueued).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();

    resolveSteer('steering');
    await vi.advanceTimersByTimeAsync(0);
    expect(steerQueued).toHaveBeenCalledTimes(1);
    expect(ack.mock.calls).toEqual([
      ['op-1', true],
      ['op-2', true],
    ]);
  });

  it('成功后队列项已消费：重试幂等 ack true，不再次注入', async () => {
    const steerQueued = vi.fn(async (): Promise<SteerResult> => 'steering');
    const ack = install(steerQueued);
    apply(envelope('op-1'));
    await flush();
    expect(ack).toHaveBeenCalledWith('op-1', true);
    expect(steerQueued).toHaveBeenCalledTimes(1);

    useChatStore.setState({ queues: { s1: [] } });
    apply(envelope('op-2'));
    await flush();
    expect(ack).toHaveBeenCalledWith('op-2', true);
    expect(steerQueued).toHaveBeenCalledTimes(1);
  });

  it('未知缺失项不是「已消费」：ack false 且不调用 steerQueued', async () => {
    const steerQueued = vi.fn(async (): Promise<SteerResult> => 'steering');
    const ack = install(steerQueued);
    apply(envelope('op-missing', 'never-seen'));
    await flush();
    expect(ack).toHaveBeenCalledWith('op-missing', false);
    expect(steerQueued).not.toHaveBeenCalled();
  });

  it('已经 steering 且受理：不重复注入，直接按当前事实 ack true', async () => {
    const steerQueued = vi.fn(async (): Promise<SteerResult> => 'none');
    const ack = install(steerQueued);
    useChatStore.setState({
      queues: { s1: [Object.assign({}, queueItem('q1', 'hello'), { steering: true, steerAcked: true })] },
    });
    apply(envelope());
    await flush();
    expect(steerQueued).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledWith('op-1', true);
  });
});
