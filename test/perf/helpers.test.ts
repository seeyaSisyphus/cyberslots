import { describe, expect, it } from 'vitest';

import {
  assertLinear,
  createInterleavedEnvelopes,
  largePayload,
  runExposeGcProbe,
  SeamWorkCounter,
  textMessage,
} from './helpers';

describe('performance test helpers', () => {
  it('creates deterministic interleaved streams with stable ordering', () => {
    const make = () => createInterleavedEnvelopes(['a', 'b'], 2, (sessionId, frame) => ({
      event: { type: 'text.delta', turnId: 1, text: `${sessionId}:${frame}` },
    }));
    expect(make()).toEqual(make());
    expect(make().map((entry) => entry.sessionId)).toEqual(['a', 'b', 'a', 'b']);
    expect(textMessage('m', 'ok')).toMatchObject({ id: 'm', text: 'ok' });
    expect(largePayload(3)).toBe('xxx');
  });

  it('counts stable seams and enforces linear work without absolute timing', () => {
    const counter = new SeamWorkCounter();
    counter.increment('set');
    counter.increment('set');
    counter.increment('ipc');
    expect(counter.snapshot()).toEqual({ set: 2, ipc: 1 });
    counter.assertAtMost({ set: 2, ipc: 1 });
    expect(() => counter.assertAtMost({ set: 1 })).toThrow();
    assertLinear((size) => size * 2, 10, 20, 2.5);
    expect(() => assertLinear((size) => size ** 2, 10, 20, 2.5)).toThrow();
  });

  it('runs heap probes in an independent expose-gc subprocess', () => {
    const result = runExposeGcProbe<{ before: number; after: number; leaked: number }>(`
      const kept = [];
      const before = process.memoryUsage().heapUsed;
      for (let i = 0; i < 4; i++) kept.push('x'.repeat(1024));
      global.gc(); global.gc();
      process.stdout.write(JSON.stringify({ before, after: process.memoryUsage().heapUsed, leaked: kept.length }));
    `);
    expect(result.leaked).toBe(4);
    expect(result.after).toBeGreaterThan(0);
  });
});
