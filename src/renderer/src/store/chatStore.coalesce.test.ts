// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';

import type { EngineEventEnvelope } from '@shared/types';

import { coalesceEngineEventEnvelopes } from './chatStore';

const env = (sessionId: string, event: EngineEventEnvelope['event'], ts = 0): EngineEventEnvelope => ({
  sessionId,
  event,
  ts,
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
});
