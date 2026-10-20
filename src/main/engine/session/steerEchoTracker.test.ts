/**
 * SteerEchoTracker 单测（Phase 1 从 SessionManager 抽出的 steer 待回显台账）。
 *
 * 钉住语义：
 *  ① 引擎真确认（flush confirmed=true）只发 user.echo，不写协议审计；
 *  ② 60s 超时兜底发 user.echo + 恰好一次 `steer-unconfirmed` 审计（文案秒数
 *     按实际 timeoutMs 计算），并清登记；
 *  ③ cancel / clear / 会话已删三条路径都不补发、不审计；
 *  ④ 同 messageId 重复 track 只保留一个定时器；hasPending 与登记同生共死。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineId } from '@shared/types';

import { STEER_CONFIRM_TIMEOUT_MS, SteerEchoTracker } from './steerEchoTracker';

vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

interface Forwarded {
  sessionId: string;
  event: EngineEvent;
}

interface Audit {
  engine: EngineId;
  kind: string;
  detail: string;
  raw: string;
}

interface Harness {
  tracker: SteerEchoTracker;
  events: Forwarded[];
  audits: Audit[];
  sessions: Set<string>;
}

function makeTracker(opts: { timeoutMs?: number; engines?: Record<string, EngineId> } = {}): Harness {
  const sessions = new Set<string>(['s1']);
  const events: Forwarded[] = [];
  const audits: Audit[] = [];
  const tracker = new SteerEchoTracker({
    hasSession: (id) => sessions.has(id),
    engineOf: (id) => opts.engines?.[id],
    forward: (sessionId, event) => events.push({ sessionId, event }),
    recordAudit: (engine, kind, detail, raw) => audits.push({ engine, kind, detail, raw }),
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  });
  return { tracker, events, audits, sessions };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('SteerEchoTracker', () => {
  it('confirmed flush 只发 user.echo（保留 text/attachments/messageId/turnId），不写审计', () => {
    const { tracker, events, audits } = makeTracker({ engines: { s1: 'claude' } });
    tracker.track('s1', 'm1', '补一句', ['C:/tmp/a.png']);
    expect(tracker.hasPending('s1')).toBe(true);

    tracker.flush('s1', 'm1', 7, true);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      sessionId: 's1',
      event: { type: 'user.echo', turnId: 7, text: '补一句', attachments: ['C:/tmp/a.png'], messageId: 'm1' },
    });
    expect(audits).toHaveLength(0);
    expect(tracker.hasPending('s1')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('超时兜底：发 user.echo + 恰好一次 steer-unconfirmed 审计并清登记', async () => {
    const { tracker, events, audits } = makeTracker({ engines: { s1: 'claude' } });
    tracker.track('s1', 'm1', '补一句');

    await vi.advanceTimersByTimeAsync(STEER_CONFIRM_TIMEOUT_MS);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      sessionId: 's1',
      event: { type: 'user.echo', turnId: 0, text: '补一句', attachments: undefined, messageId: 'm1' },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ engine: 'claude', kind: 'steer-unconfirmed', detail: 'steer' });
    expect(audits[0]!.raw).toContain('60s');
    expect(tracker.hasPending('s1')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('会话引擎未知时审计回落 opencode，秒数按注入 timeoutMs 计算', async () => {
    const { tracker, audits } = makeTracker({ timeoutMs: 5_000 });
    tracker.track('s1', 'm1', '补一句');

    await vi.advanceTimersByTimeAsync(5_000);

    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ engine: 'opencode', kind: 'steer-unconfirmed' });
    expect(audits[0]!.raw).toContain('5s');
  });

  it('cancel 后定时器不补发、不审计', async () => {
    const { tracker, events, audits } = makeTracker({ engines: { s1: 'claude' } });
    tracker.track('s1', 'm1', '补一句');
    tracker.cancel('s1', 'm1');

    expect(tracker.hasPending('s1')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(STEER_CONFIRM_TIMEOUT_MS);
    expect(events).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('clear 只清该会话全部定时器，其他会话照常兜底', async () => {
    const { tracker, events, audits, sessions } = makeTracker({ engines: { s1: 'claude', s2: 'claude' } });
    sessions.add('s2');
    tracker.track('s1', 'm1', '一');
    tracker.track('s1', 'm2', '二');
    tracker.track('s2', 'm3', '三');
    expect(vi.getTimerCount()).toBe(3);

    tracker.clear('s1');

    expect(tracker.hasPending('s1')).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(STEER_CONFIRM_TIMEOUT_MS);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ sessionId: 's2', event: { type: 'user.echo', messageId: 'm3' } });
    expect(audits).toHaveLength(1);
  });

  it('会话已删除：到点只清登记，不回显不审计', async () => {
    const { tracker, events, audits, sessions } = makeTracker({ engines: { s1: 'claude' } });
    tracker.track('s1', 'm1', '补一句');
    sessions.delete('s1');

    await vi.advanceTimersByTimeAsync(STEER_CONFIRM_TIMEOUT_MS);

    expect(events).toHaveLength(0);
    expect(audits).toHaveLength(0);
    expect(tracker.hasPending('s1')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('同 messageId 重复 track 只保留一个定时器，回显取最后一次文本', async () => {
    const { tracker, events } = makeTracker({ engines: { s1: 'claude' } });
    tracker.track('s1', 'm1', '旧文本');
    tracker.track('s1', 'm1', '新文本');

    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(STEER_CONFIRM_TIMEOUT_MS);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: { text: '新文本', messageId: 'm1' } });
  });

  it('hasPending：track 后 true，flush/cancel 后 false', () => {
    const { tracker } = makeTracker({ engines: { s1: 'claude' } });
    expect(tracker.hasPending('s1')).toBe(false);
    tracker.track('s1', 'm1', '补一句');
    expect(tracker.hasPending('s1')).toBe(true);
    tracker.flush('s1', 'm1', 0, true);
    expect(tracker.hasPending('s1')).toBe(false);

    tracker.track('s1', 'm2', '补一句');
    expect(tracker.hasPending('s1')).toBe(true);
    tracker.cancel('s1', 'm2');
    expect(tracker.hasPending('s1')).toBe(false);
  });
});
