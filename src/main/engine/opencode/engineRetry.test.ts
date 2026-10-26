import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { EngineRetryTracker } from './engineRetry';

function harness() {
  let turnId = 0;
  let now = 1_000;
  const events: EngineEvent[] = [];
  const tracker = new EngineRetryTracker({
    turnId: () => turnId,
    emit: (event) => events.push(event),
    now: () => now,
  });
  return {
    tracker,
    events,
    setTurnId: (value: number) => { turnId = value; },
    setNow: (value: number) => { now = value; },
  };
}

const retry = (assistantMessageID = 'm1') => ({
  assistantMessageID,
  attempt: 2,
  at: 31_000,
  error: { message: 'queued' },
});

describe('EngineRetryTracker', () => {
  it('晚绑定 host/emit，scheduled 使用当前回合并保留重试信息', () => {
    const h = harness();
    h.setTurnId(7);
    h.tracker.scheduled(retry());
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      type: 'turn.retry.scheduled',
      turnId: 7,
      retryId: 'opencode-retry-7',
      attempt: 2,
      maxAttempts: 11,
      delayMs: 30_000,
      nextAt: 31_000,
      message: 'queued',
    });
  });

  it('recovered 只接受当前链身份匹配的 step.started，且只发一次', () => {
    const h = harness();
    h.setTurnId(3);
    h.tracker.scheduled(retry('current'));
    h.tracker.stepStarted({ assistantMessageID: 'late-old-message' });
    expect(h.events.filter((e) => e.type === 'turn.retry.recovered')).toHaveLength(0);
    h.tracker.stepStarted({ assistantMessageID: 'current' });
    h.tracker.stepStarted({ assistantMessageID: 'current' });
    const recovered = h.events.filter((e) => e.type === 'turn.retry.recovered');
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ turnId: 3, retryId: 'opencode-retry-3', attempts: 2 });
  });

  it('新链身份替换后，旧 step.started 不得恢复；无身份字段保持兼容', () => {
    const h = harness();
    h.setTurnId(4);
    h.tracker.scheduled(retry('old'));
    h.tracker.scheduled({ ...retry('new'), attempt: 3 });
    h.tracker.stepStarted({ assistantMessageID: 'old' });
    expect(h.events.some((e) => e.type === 'turn.retry.recovered')).toBe(false);
    h.tracker.stepStarted({ assistantMessageID: 'new' });
    h.tracker.scheduled(retry('without-step-id'));
    h.tracker.stepStarted({});
    expect(h.events.filter((e) => e.type === 'turn.retry.recovered')).toHaveLength(2);
  });

  it('execution 结算覆盖 exhausted/cancelled；clear 后迟到帧零输出', () => {
    const h = harness();
    h.setTurnId(5);
    h.tracker.scheduled(retry());
    h.tracker.settle('exhausted');
    expect(h.events.at(-1)).toMatchObject({ type: 'turn.retry.exhausted', attempts: 2, message: 'queued' });
    h.tracker.scheduled(retry());
    h.tracker.settle('cancelled');
    expect(h.events.at(-1)).toMatchObject({ type: 'turn.retry.cancelled', retryId: 'opencode-retry-5' });
    h.tracker.scheduled(retry());
    h.tracker.clear();
    h.tracker.stepStarted({ assistantMessageID: 'm1' });
    h.tracker.settle('recovered');
    expect(h.events.filter((e) => e.type === 'turn.retry.recovered')).toHaveLength(0);
  });
});
