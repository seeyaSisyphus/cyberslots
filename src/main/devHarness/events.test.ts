import { describe, expect, it } from 'vitest';

import { createDomainEventBus } from '../app/domainEventBus';
import { HarnessEventRing } from './events';

describe('HarnessEventRing', () => {
  it('容量溢出与无游标读取都显式标记 gap，非法游标 reset', () => {
    const ring = new HarnessEventRing('boot-test', 2);
    ring.record('a');
    ring.record('b');
    ring.record('c');
    expect(ring.since()).toMatchObject({ gap: true, reset: false, dropped: 1, oldestSeq: 2, latestSeq: 3 });
    expect(ring.since('boot-test:0')).toMatchObject({ gap: true, reset: false, dropped: 1 });
    expect(ring.since('malformed')).toMatchObject({ gap: true, reset: true, dropped: 1 });
  });

  it('text.delta 不挤掉关键状态，事件带 runId 与溢出计数', () => {
    const bus = createDomainEventBus();
    const ring = new HarnessEventRing('boot-test', 2);
    ring.attachDomainBus(bus);
    bus.emit({
      type: 'session.eventsBatch',
      batch: [
        { sessionId: 's-1', ts: Date.now(), event: { type: 'text.delta', turnId: 1, text: 'noisy' } },
        { sessionId: 's-1', ts: Date.now(), event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' } },
      ],
    });
    const snapshot = ring.since();
    expect(snapshot.events.map((event) => event.type)).toEqual(['engine.turn.ended']);
    expect(snapshot.events[0]?.summary).toMatchObject({ runId: 'boot', runGeneration: 0, sessionId: 's-1' });
    expect(snapshot.dropped).toBe(1);
  });
});
