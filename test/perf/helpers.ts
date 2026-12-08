import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect } from 'vitest';

import type { EngineEvent, EngineEventEnvelope, UnifiedMessage } from '@shared/types';

export function makePerfTempDir(prefix = 'cs-perf-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function textMessage(id: string, text: string, streaming = true): UnifiedMessage {
  return { id, kind: 'text', turnId: 1, text, streaming, createdAt: 1 } as UnifiedMessage;
}

export function largePayload(chars: number, fill = 'x'): string {
  if (!Number.isSafeInteger(chars) || chars < 0) throw new RangeError('payload size must be a non-negative integer');
  return fill.repeat(chars);
}

export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

export function createInterleavedEnvelopes(
  sessionIds: readonly string[],
  framesPerSession: number,
  eventFor: (sessionId: string, frame: number, random: () => number) => { event: EngineEvent; ops?: EngineEventEnvelope['ops'] },
): EngineEventEnvelope[] {
  const random = seededRandom(0xc0ffee);
  const envelopes: EngineEventEnvelope[] = [];
  for (let frame = 0; frame < framesPerSession; frame += 1) {
    for (const sessionId of sessionIds) {
      const { event, ops } = eventFor(sessionId, frame, random);
      envelopes.push({ sessionId, ts: frame, event, ...(ops ? { ops } : {}) });
    }
  }
  return envelopes;
}

export class SeamWorkCounter {
  private readonly counts = new Map<string, number>();

  increment(seam: string, amount = 1): void {
    this.counts.set(seam, (this.counts.get(seam) ?? 0) + amount);
  }

  get(seam: string): number {
    return this.counts.get(seam) ?? 0;
  }

  snapshot(): Record<string, number> {
    return Object.fromEntries(this.counts);
  }

  assertAtMost(limit: Readonly<Record<string, number>>): void {
    for (const [seam, value] of Object.entries(limit)) {
      expect(this.get(seam), `seam ${seam}`).toBeLessThanOrEqual(value);
    }
  }
}

export function assertLinear(fn: (size: number) => number, n: number, doubleN: number, factor = 2.5): void {
  expect(doubleN).toBe(n * 2);
  const small = fn(n);
  const large = fn(doubleN);
  expect(small).toBeGreaterThan(0);
  expect(large / small).toBeLessThanOrEqual(factor);
}

export function runExposeGcProbe<T>(source: string): T {
  const output = execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', source], { encoding: 'utf8' });
  return JSON.parse(output) as T;
}
