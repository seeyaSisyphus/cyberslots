// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';

import type { MessageOp } from '@shared/messageOps';
import type { EngineEventEnvelope } from '@shared/types';

import { coalesceEngineEventEnvelopes } from './chatStore';

const env = (
  sessionId: string,
  event: EngineEventEnvelope['event'],
  ts = 0,
  extra?: Pick<EngineEventEnvelope, 'ops' | 'digest' | 'resync'>,
): EngineEventEnvelope => ({
  sessionId,
  event,
  ts,
  ...extra,
});

describe('coalesceEngineEventEnvelopes', () => {
  it('merges consecutive same-session/same-turn text deltas', () => {
    const out = coalesceEngineEventEnvelopes([
      env('s1', { type: 'text.delta', turnId: 1, text: '你' }),
      env('s1', { type: 'text.delta', turnId: 1, text: '好' }),
      env('s1', { type: 'text.delta', turnId: 1, text: '！' }),
    ]);

    expect(out).toHaveLength(1);
    expect(out[0]!.event).toEqual({ type: 'text.delta', turnId: 1, text: '你好！' });
  });

  it('merges thinking deltas and keeps the last durationMs', () => {
    const out = coalesceEngineEventEnvelopes([
      env('s1', { type: 'thinking.delta', turnId: 2, text: 'a', durationMs: 10 }),
      env('s1', { type: 'thinking.delta', turnId: 2, text: 'b' }),
      env('s1', { type: 'thinking.delta', turnId: 2, text: 'c', durationMs: 30 }),
    ]);

    expect(out).toHaveLength(1);
    expect(out[0]!.event).toEqual({ type: 'thinking.delta', turnId: 2, text: 'abc', durationMs: 30 });
  });

  it('does not merge across sessions, turn ids, or event types', () => {
    const out = coalesceEngineEventEnvelopes([
      env('s1', { type: 'text.delta', turnId: 1, text: 'a' }),
      env('s2', { type: 'text.delta', turnId: 1, text: 'b' }),
      env('s1', { type: 'text.delta', turnId: 2, text: 'c' }),
      env('s1', { type: 'thinking.delta', turnId: 2, text: 'd' }),
      env('s1', { type: 'text.delta', turnId: 2, text: 'e' }),
    ]);

    expect(out).toHaveLength(5);
    expect(out.map((x) => x.event)).toEqual([
      { type: 'text.delta', turnId: 1, text: 'a' },
      { type: 'text.delta', turnId: 1, text: 'b' },
      { type: 'text.delta', turnId: 2, text: 'c' },
      { type: 'thinking.delta', turnId: 2, text: 'd' },
      { type: 'text.delta', turnId: 2, text: 'e' },
    ]);
  });

  it('合并的信封拼接 ops、digest 取后到者（否则视图丢增量）', () => {
    const op1: MessageOp = { op: 'appendText', id: 'm1', text: '你' };
    const op2: MessageOp = { op: 'appendText', id: 'm1', text: '好' };
    const out = coalesceEngineEventEnvelopes([
      env('s1', { type: 'text.delta', turnId: 1, text: '你' }, 0, { ops: [op1], digest: '1:m1:1' }),
      env('s1', { type: 'text.delta', turnId: 1, text: '好' }, 0, { ops: [op2], digest: '1:m1:2' }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.ops).toEqual([op1, op2]);
    expect(out[0]!.digest).toBe('1:m1:2');
  });

  it('合并两侧都无 ops/digest 时不产多余字段', () => {
    const out = coalesceEngineEventEnvelopes([
      env('s1', { type: 'text.delta', turnId: 1, text: 'a' }),
      env('s1', { type: 'text.delta', turnId: 1, text: 'b' }),
    ]);
    expect(out[0]).not.toHaveProperty('ops');
    expect(out[0]).not.toHaveProperty('digest');
    expect(out[0]).not.toHaveProperty('resync');
  });

  it('合并的信封任一侧带 resync: true 时必须保留 resync 标记', () => {
    const out = coalesceEngineEventEnvelopes([
      env('s1', { type: 'text.delta', turnId: 1, text: 'a' }, 0, { resync: true }),
      env('s1', { type: 'text.delta', turnId: 1, text: 'b' }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.resync).toBe(true);
  });

  it('有序流式 delta 仅在严格相邻 seq 时合并并保留 seqStart..seq 区间，跳号或混排不合并', () => {
    const contiguous = coalesceEngineEventEnvelopes([
      { sessionId: 's1', ts: 1, lane: 'session', producerEpoch: 1, seq: 1, event: { type: 'text.delta', turnId: 1, text: 'a' } },
      { sessionId: 's1', ts: 2, lane: 'session', producerEpoch: 1, seq: 2, event: { type: 'text.delta', turnId: 1, text: 'b' } },
      { sessionId: 's1', ts: 3, lane: 'session', producerEpoch: 1, seq: 3, event: { type: 'text.delta', turnId: 1, text: 'c' } },
    ]);
    expect(contiguous).toHaveLength(1);
    expect(contiguous[0]).toMatchObject({
      lane: 'session',
      producerEpoch: 1,
      seqStart: 1,
      seq: 3,
      event: { type: 'text.delta', turnId: 1, text: 'abc' },
    });

    // 真实缺口（缺 seq=2）不得被合批吞掉。
    const withGap = coalesceEngineEventEnvelopes([
      { sessionId: 's1', ts: 1, lane: 'session', producerEpoch: 1, seq: 1, event: { type: 'text.delta', turnId: 1, text: 'a' } },
      { sessionId: 's1', ts: 3, lane: 'session', producerEpoch: 1, seq: 3, event: { type: 'text.delta', turnId: 1, text: 'c' } },
    ]);
    expect(withGap).toHaveLength(2);
    expect(withGap[0]!.seq).toBe(1);
    expect(withGap[1]!.seq).toBe(3);

    // 有序帧与无序帧混排不得合并。
    const mixed = coalesceEngineEventEnvelopes([
      { sessionId: 's1', ts: 1, lane: 'session', producerEpoch: 1, seq: 1, event: { type: 'text.delta', turnId: 1, text: 'a' } },
      { sessionId: 's1', ts: 2, lane: 'session', producerEpoch: 1, event: { type: 'text.delta', turnId: 1, text: 'b' } },
    ]);
    expect(mixed).toHaveLength(2);
  });
});
