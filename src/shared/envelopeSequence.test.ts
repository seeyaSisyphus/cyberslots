import { describe, expect, it } from 'vitest';

import {
  MainEnvelopeSequencer,
  advanceEnvelopeCursor,
  classifyEnvelopeSequence,
  envelopeCursorKey,
  isSequenceStale,
  type EnvelopeCursor,
} from './envelopeSequence';

describe('envelopeSequence', () => {
  it('assigns strictly increasing seq per (sessionId, lane) and isolates lanes', () => {
    const seq = new MainEnvelopeSequencer(100);
    expect(seq.currentEpoch).toBe(100);

    expect(seq.next('s1', 'session')).toEqual({ lane: 'session', producerEpoch: 100, seq: 1 });
    expect(seq.next('s1', 'session')).toEqual({ lane: 'session', producerEpoch: 100, seq: 2 });
    expect(seq.next('s1', 'tool-approval')).toEqual({ lane: 'tool-approval', producerEpoch: 100, seq: 1 });
    expect(seq.next('s2', 'session')).toEqual({ lane: 'session', producerEpoch: 100, seq: 1 });
    expect(seq.peekSeq('s1', 'session')).toBe(2);
    expect(seq.peekSeq('s1', 'tool-approval')).toBe(1);
    expect(seq.peekSeq('s1', 'system')).toBe(0);
  });

  it('bumps epoch and resets per-session counters on bumpEpoch/forgetSession', () => {
    const seq = new MainEnvelopeSequencer(500);
    seq.next('s1', 'session');
    seq.next('s1', 'tool-approval');
    seq.next('s2', 'session');

    seq.forgetSession('s1');
    expect(seq.peekSeq('s1', 'session')).toBe(0);
    expect(seq.peekSeq('s1', 'tool-approval')).toBe(0);
    expect(seq.peekSeq('s2', 'session')).toBe(1);

    const nextEpoch = seq.bumpEpoch();
    expect(nextEpoch).toBeGreaterThan(500);
    expect(seq.next('s2', 'session')).toEqual({ lane: 'session', producerEpoch: nextEpoch, seq: 1 });
  });

  it('detects stale/duplicate sequences while allowing epoch bumps and unsequenced frames', () => {
    const cursors = new Map<string, EnvelopeCursor>();
    const kSession = envelopeCursorKey('s1', 'session');
    const kApproval = envelopeCursorKey('s1', 'tool-approval');

    // Unsequenced frames always pass without poisoning cursor.
    expect(advanceEnvelopeCursor(cursors, kSession, undefined, undefined)).toBe(true);
    expect(cursors.has(kSession)).toBe(false);

    // Sequenced frames advance monotonically per lane.
    expect(advanceEnvelopeCursor(cursors, kSession, 10, 1)).toBe(true);
    expect(advanceEnvelopeCursor(cursors, kSession, 10, 1)).toBe(false); // duplicate
    expect(advanceEnvelopeCursor(cursors, kSession, 10, 0)).toBe(false); // older
    expect(advanceEnvelopeCursor(cursors, kSession, 9, 99)).toBe(false); // older epoch

    // Separate lane stays independent.
    expect(advanceEnvelopeCursor(cursors, kApproval, 10, 1)).toBe(true);

    // Newer epoch allows seq=1 again.
    expect(isSequenceStale(cursors.get(kSession), 11, 1)).toBe(false);
    expect(advanceEnvelopeCursor(cursors, kSession, 11, 1)).toBe(true);
    expect(cursors.get(kSession)).toEqual({ producerEpoch: 11, seq: 1 });
  });

  it('classifies unsequenced, stale, contiguous, and gap frames relative to cursor', () => {
    const cur: EnvelopeCursor = { producerEpoch: 2, seq: 5 };
    expect(classifyEnvelopeSequence(cur, undefined, 1)).toBe('unsequenced');
    expect(classifyEnvelopeSequence(cur, 2, undefined)).toBe('unsequenced');
    expect(classifyEnvelopeSequence(undefined, 2, 10)).toBe('contiguous');
    expect(classifyEnvelopeSequence(cur, 1, 99)).toBe('stale');
    expect(classifyEnvelopeSequence(cur, 2, 5)).toBe('stale');
    expect(classifyEnvelopeSequence(cur, 2, 4)).toBe('stale');
    expect(classifyEnvelopeSequence(cur, 2, 6)).toBe('contiguous');
    expect(classifyEnvelopeSequence(cur, 2, 7)).toBe('gap');
    expect(classifyEnvelopeSequence(cur, 3, 1)).toBe('contiguous');

    // Coalesced contiguous ranges [seqStart, seq]:
    expect(classifyEnvelopeSequence(undefined, 2, 12, 10)).toBe('contiguous');
    expect(classifyEnvelopeSequence(cur, 2, 8, 6)).toBe('contiguous');
    expect(classifyEnvelopeSequence(cur, 2, 8, 7)).toBe('gap');
    expect(classifyEnvelopeSequence(cur, 2, 5, 3)).toBe('stale');
    expect(classifyEnvelopeSequence(cur, 2, 7, 4)).toBe('gap');
    expect(classifyEnvelopeSequence(cur, 3, 4, 1)).toBe('contiguous');

    // Malformed non-integer or reversed [seqStart, seq] treated as unsequenced without poisoning cursor:
    expect(classifyEnvelopeSequence(cur, Number.NaN, 6)).toBe('unsequenced');
    expect(classifyEnvelopeSequence(cur, 2, Number.POSITIVE_INFINITY)).toBe('unsequenced');
    expect(classifyEnvelopeSequence(cur, 2, 6, 8)).toBe('unsequenced');
  });
});
