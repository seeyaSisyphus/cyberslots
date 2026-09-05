import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { TurnOutputDurationTracker } from './outputDuration';

function ended(turnId: number, outputDurationMs?: number): Extract<EngineEvent, { type: 'turn.ended' }> {
  return { type: 'turn.ended', turnId, stopReason: 'end_turn', ...(outputDurationMs === undefined ? {} : { outputDurationMs }) };
}

function observeEnded(t: TurnOutputDurationTracker, turnId = 1, outputDurationMs?: number): Extract<EngineEvent, { type: 'turn.ended' }> {
  return t.observe(ended(turnId, outputDurationMs)) as Extract<EngineEvent, { type: 'turn.ended' }>;
}

describe('TurnOutputDurationTracker', () => {
  it('纯文本回合：只算首 token 到末 token，不含首 token 等待和收尾间隙', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);

    now = 1_000;
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 3_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    now = 5_000;
    t.observe({ type: 'thinking.delta', turnId: 1, text: 'think' });
    now = 9_000;
    const ev = observeEnded(t);

    expect(ev.outputDurationMs).toBe(2_000);
  });

  it('工具循环：多段输出求和，工具执行时间不计入', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);

    now = 0;
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 1_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    now = 3_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'in_progress' });
    now = 5_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'completed' });
    now = 8_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'b' });
    now = 9_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 't2', status: 'in_progress' });
    now = 10_000;
    const ev = observeEnded(t);

    expect(ev.outputDurationMs).toBe(3_000);
  });

  it('既有工具卡的过程更新不会切断仍在流动的正文', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);

    now = 0;
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 1_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 'bg', status: 'in_progress' });
    now = 2_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    now = 3_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 'bg', content: { progress: { line: 'x' } } });
    now = 5_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'b' });
    const ev = observeEnded(t);

    expect(ev.outputDurationMs).toBe(3_000);
  });

  it('审批等待前后各成一段，等待时间不计入', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);

    now = 0;
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 1_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    now = 2_000;
    t.observe({
      type: 'permission.request',
      turnId: 1,
      requestId: 'p1',
      isQuestion: false,
      title: 'run tool',
      options: [],
    });
    now = 8_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'b' });
    now = 9_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'c' });
    const ev = observeEnded(t);

    expect(ev.outputDurationMs).toBe(2_000);
  });

  it('适配器已给 outputDurationMs 时保持原值', () => {
    const t = new TurnOutputDurationTracker(() => 0);
    t.observe({ type: 'turn.started', turnId: 1 });
    const ev = observeEnded(t, 1, 1234);
    expect(ev.outputDurationMs).toBe(1234);
  });
});

