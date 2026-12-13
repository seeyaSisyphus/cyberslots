import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';

import { EngineRetryTracker } from './engineRetry';

function harness() {
  let turnId = 0;
  let now = 1_000;
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'opencode-retry-test',
    engine: 'opencode',
    emit: (event) => events.push(event),
  });
  const tracker = new EngineRetryTracker({
    turnId: () => turnId,
    ingest: (frame) => kernel.ingest(frame),
    now: () => now,
  });
  return {
    tracker,
    events,
    setTurnId: (value: number) => { turnId = value; },
    setNow: (value: number) => { now = value; },
  };
}

const retry = (assistantMessageId = 'm1') => ({
  assistantMessageId,
  attempt: 2,
  nextAt: 31_000,
  message: 'queued',
});

describe('EngineRetryTracker', () => {
  it('晚绑定 host/emit，scheduled 使用当前回合并保留重试信息', () => {
    const h = harness();
    h.setTurnId(7);
    h.tracker.scheduled(retry());
    const scheduled = h.events.filter((e) => e.type === 'turn.retry.scheduled');
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toMatchObject({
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

  it('契约 425：每条重试链公告一次 system.notice（原因 + 第 n/m 次），逐次尝试不刷屏', () => {
    const h = harness();
    h.setTurnId(9);
    h.tracker.scheduled(retry('m9'));
    const notices = () => h.events.filter((e) => e.type === 'system.notice');
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({ turnId: 9 });
    expect((notices()[0] as { text: string }).text).toContain('queued');
    expect((notices()[0] as { text: string }).text).toContain('2/11');
    // 同一链的第 3 次尝试：只更新重试态，不再公告
    h.tracker.scheduled({ ...retry('m9'), attempt: 3, message: 'queued again' });
    expect(notices()).toHaveLength(1);
    // 结算后同回合再起一条新链：重新公告（新故障必须有新信号）
    h.tracker.stepStarted('m9');
    h.tracker.scheduled({ ...retry('m10'), attempt: 1, message: 'boom' });
    expect(notices()).toHaveLength(2);
    expect((notices()[1] as { text: string }).text).toContain('1/11');
  });

  it('契约 425：无失败原因时公告仍给出重试进度（不吞掉信号）', () => {
    const h = harness();
    h.setTurnId(11);
    h.tracker.scheduled({ attempt: 4, message: '' });
    const notices = h.events.filter((e) => e.type === 'system.notice') as Array<{ text: string }>;
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain('4/11');
  });

  it('recovered 只接受当前链身份匹配的 step.started，且只发一次', () => {
    const h = harness();
    h.setTurnId(3);
    h.tracker.scheduled(retry('current'));
    h.tracker.stepStarted('late-old-message');
    expect(h.events.filter((e) => e.type === 'turn.retry.recovered')).toHaveLength(0);
    h.tracker.stepStarted('current');
    h.tracker.stepStarted('current');
    const recovered = h.events.filter((e) => e.type === 'turn.retry.recovered');
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ turnId: 3, retryId: 'opencode-retry-3', attempts: 2 });
  });

  it('新链身份替换后，旧 step.started 不得恢复；无身份字段保持兼容', () => {
    const h = harness();
    h.setTurnId(4);
    h.tracker.scheduled(retry('old'));
    h.tracker.scheduled({ ...retry('new'), attempt: 3 });
    h.tracker.stepStarted('old');
    expect(h.events.some((e) => e.type === 'turn.retry.recovered')).toBe(false);
    h.tracker.stepStarted('new');
    h.tracker.scheduled(retry('without-step-id'));
    h.tracker.stepStarted();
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
    h.tracker.stepStarted('m1');
    expect(h.events.filter((e) => e.type === 'turn.retry.recovered')).toHaveLength(0);
  });

  it('硬配额 429 透传 turn.retry.scheduled 交由集中总闸取消并停发重试公告', () => {
    const h = harness();
    h.setTurnId(9);
    h.tracker.scheduled({
      attempt: 1,
      message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。(2056)',
    });
    expect(h.events.filter((e) => e.type === 'turn.retry.scheduled')).toHaveLength(1);
    expect(h.events.filter((e) => e.type === 'system.notice')).toHaveLength(0);
  });
});
