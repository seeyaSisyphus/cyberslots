import type { DomainEventBus, MainDomainEvent } from '../app/domainEventBus';

export interface HarnessRingEvent {
  id: string;
  bootId: string;
  seq: number;
  at: string;
  type: string;
  summary: Record<string, string | number | boolean | null | string[]>;
}

function scalar(value: unknown): string | number | boolean | null | undefined {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null
    ? value
    : undefined;
}

function idsOf(value: Record<string, unknown>): Record<string, string | number | boolean | null | string[]> {
  const out: Record<string, string | number | boolean | null | string[]> = {};
  for (const key of ['sessionId', 'parentSessionId', 'raceId', 'messageId', 'requestId', 'turnId', 'toolCallId', 'engine', 'status', 'stopReason', 'resolvedModel']) {
    const item = scalar(value[key]);
    if (item !== undefined) out[key] = item;
  }
  return out;
}

function projectDomainEvent(event: MainDomainEvent): Array<{ type: string; summary: HarnessRingEvent['summary']; dropped?: number }> {
  if (event.type === 'session.eventsBatch') {
    return event.batch.flatMap((envelope) => {
      const source: Record<string, unknown> = envelope.event;
      if (source.type === 'text.delta') return [{ type: '', summary: {}, dropped: 1 }];
      return [{ type: `engine.${String(source.type ?? 'unknown')}`, summary: { sessionId: envelope.sessionId, ...idsOf(source) }, dropped: 0 }];
    });
  }
  if (event.type === 'settings.changed') {
    return [{ type: event.type, summary: { changedKeys: Object.keys(event.next).sort() } }];
  }
  const source: Record<string, unknown> = event;
  const summary = idsOf(source);
  if (event.type === 'outbox.snapshot') summary.queued = event.items.length;
  if (event.type === 'notification.updated') summary.count = event.items.length;
  if (event.type === 'xagent.changed' || event.type === 'xagent.askReady') summary.count = event.tasks.length;
  if (event.type === 'prompts.changed') summary.count = event.items.length;
  return [{ type: event.type, summary }];
}

export class HarnessEventRing {
  private readonly events: HarnessRingEvent[] = [];
  private readonly listeners = new Set<(event: HarnessRingEvent) => void>();
  private seq = 0;
  private dropped = 0;

  constructor(
    private readonly bootId: string,
    private readonly capacity = 2000,
    private readonly runContext: () => { runId: string; generation: number } = () => ({ runId: 'boot', generation: 0 }),
  ) {}

  record(type: string, summary: HarnessRingEvent['summary'] = {}): HarnessRingEvent {
    const event: HarnessRingEvent = {
      id: `${this.bootId}:${++this.seq}`,
      bootId: this.bootId,
      seq: this.seq,
      at: new Date().toISOString(),
      type,
      summary: { runId: this.runContext().runId, runGeneration: this.runContext().generation, ...summary },
    };
    this.events.push(event);
    if (this.events.length > this.capacity) {
      const overflow = this.events.length - this.capacity;
      this.events.splice(0, overflow);
      this.dropped += overflow;
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        /* 单个事件消费者不得影响主链路 */
      }
    }
    return event;
  }

  attachDomainBus(bus: DomainEventBus): () => void {
    return bus.subscribe((event) => {
      for (const projected of projectDomainEvent(event)) {
        this.dropped += projected.dropped ?? 0;
        if (projected.type) this.record(projected.type, projected.summary);
      }
    });
  }

  subscribe(listener: (event: HarnessRingEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  currentSeq(): number {
    return this.seq;
  }

  since(cursor?: string): { events: HarnessRingEvent[]; oldestSeq: number; latestSeq: number; gap: boolean; reset: boolean; dropped: number } {
    const oldestSeq = this.events[0]?.seq ?? this.seq + 1;
    if (!cursor) return { events: [...this.events], oldestSeq, latestSeq: this.seq, gap: oldestSeq > 1, reset: false, dropped: this.dropped };
    const match = /^([^:]+):(\d+)$/.exec(cursor);
    if (!match) return { events: [], oldestSeq, latestSeq: this.seq, gap: true, reset: true, dropped: this.dropped };
    if (match[1] !== this.bootId) return { events: [], oldestSeq, latestSeq: this.seq, gap: true, reset: true, dropped: this.dropped };
    const after = Number(match[2]);
    return {
      events: this.events.filter((event) => event.seq > after),
      oldestSeq,
      latestSeq: this.seq,
      gap: after < oldestSeq - 1 || after > this.seq,
      reset: false,
      dropped: this.dropped,
    };
  }
}
