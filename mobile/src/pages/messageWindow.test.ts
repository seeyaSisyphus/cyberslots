import { describe, expect, it } from 'vitest';

import type { RemoteMessage } from '../rpc/protocol';
import {
  emptyWindow,
  hasOlderMessages,
  raceSeedHistory,
  mergeGapWindow,
  mergeOlderWindow,
  mergeTailWindow,
  windowFromTail,
} from './messageWindow';

function msg(id: string, turnId = 1): RemoteMessage {
  return { kind: 'user', id, turnId, text: `m-${id}`, createdAt: Number(id) };
}

function range(start: number, end: number): RemoteMessage[] {
  const out: RemoteMessage[] = [];
  for (let i = start; i < end; i++) out.push(msg(String(i)));
  return out;
}

function tail(total: number, count: number): RemoteMessage[] {
  return range(total - count, total);
}

describe('messageWindow', () => {
  it('builds the first tail window', () => {
    const w = windowFromTail('s', 100, tail(100, 20));
    expect(w).toEqual({ sessionId: 's', total: 100, start: 80, items: tail(100, 20) });
  });

  it('mergeTail keeps old prefix and stays contiguous when tail overlaps', () => {
    const w = windowFromTail('s', 100, tail(100, 20));
    const next = mergeTailWindow(w, 120, tail(120, 40));
    expect(next.start).toBe(80);
    expect(next.gap).toBeUndefined();
    expect(next.items[0]!.id).toBe('80');
    expect(next.items.at(-1)!.id).toBe('119');
    expect(next.items.length).toBe(40);
  });

  it('mergeTail records a gap when new messages exceed the refresh window', () => {
    const w = windowFromTail('s', 100, tail(100, 20));
    const next = mergeTailWindow(w, 500, tail(500, 20));
    expect(next.start).toBe(80);
    expect(next.gap).toEqual({ start: 100, end: 480 });
    expect(next.items.map((m) => m.id)).toEqual([...range(80, 100).map((m) => m.id), ...range(480, 500).map((m) => m.id)]);
  });

  it('mergeGap fills the gap from its right edge and keeps prefix/tail order', () => {
    const w = mergeTailWindow(windowFromTail('s', 100, tail(100, 20)), 500, tail(500, 20));
    const first = mergeGapWindow(w, 440, range(440, 480), 500);
    expect(first.gap).toEqual({ start: 100, end: 440 });
    expect(first.items[0]!.id).toBe('80');
    expect(first.items.at(-1)!.id).toBe('499');
    const second = mergeGapWindow(first, 100, range(100, 440), 500);
    expect(second.gap).toBeUndefined();
    expect(second.items.length).toBe(420);
    expect(second.items[0]!.id).toBe('80');
    expect(second.items.at(-1)!.id).toBe('499');
  });

  it('raceSeedHistory keeps gap index and completeness in one window-derived contract', () => {
    const initial = mergeTailWindow(windowFromTail('s', 100, tail(100, 20)), 500, tail(500, 20));
    expect(raceSeedHistory(initial)).toEqual({ messages: initial.items, incomplete: true, gapIndex: 20 });
    const filled = mergeGapWindow(mergeGapWindow(initial, 440, range(440, 480), 500), 100, range(100, 440), 500);
    expect(raceSeedHistory(filled)).toEqual({ messages: filled.items, incomplete: true, gapIndex: undefined });
    expect(raceSeedHistory(emptyWindow('s'))).toEqual({ messages: [], incomplete: false, gapIndex: undefined });
  });

  it('mergeOlder prepends before a contiguous window', () => {
    const w = windowFromTail('s', 100, tail(100, 20));
    const next = mergeOlderWindow(w, 40, range(40, 80), 100);
    expect(next.start).toBe(40);
    expect(next.items[0]!.id).toBe('40');
    expect(next.items.at(-1)!.id).toBe('99');
  });

  it('mergeTail replaces only the tail side when a gap already exists', () => {
    const gapped = mergeTailWindow(windowFromTail('s', 100, tail(100, 20)), 500, tail(500, 20));
    const next = mergeTailWindow(gapped, 520, tail(520, 20));
    expect(next.start).toBe(80);
    expect(next.gap).toEqual({ start: 100, end: 500 });
    expect(next.items.map((m) => m.id)).toEqual([...range(80, 100).map((m) => m.id), ...range(500, 520).map((m) => m.id)]);
  });

  it('hasOlderMessages reflects both start and gap', () => {
    expect(hasOlderMessages(emptyWindow('s'))).toBe(false);
    expect(hasOlderMessages(windowFromTail('s', 10, tail(10, 10)))).toBe(false);
    expect(hasOlderMessages(windowFromTail('s', 20, tail(20, 10)))).toBe(true);
    const gapped = mergeTailWindow(windowFromTail('s', 100, tail(100, 20)), 500, tail(500, 20));
    expect(hasOlderMessages(gapped)).toBe(true);
  });
});
