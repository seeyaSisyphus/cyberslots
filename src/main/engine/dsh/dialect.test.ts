import { describe, expect, it } from 'vitest';
import {
  DSH_CHUNK_CATALOG,
  DSH_EMIT_CATALOG,
  DSH_SESSION_EVENT_CATALOG,
  DSH_TURN_END_REASON_CATALOG,
} from './dialect';
import { normalizeEventsItem, normalizeFollowItem } from './dshNormalize';
import { decodeDshWireResult } from './dshWireDecoder';

describe('dsh dialect catalogs and wire classification', () => {
  it('defines disjoint handled and ignored sets and routes safe-ignored frames cleanly', () => {
    for (const cat of [DSH_SESSION_EVENT_CATALOG, DSH_EMIT_CATALOG, DSH_CHUNK_CATALOG]) {
      const known = cat.listKnownTypes();
      for (const h of known.handled) {
        expect(cat.isIgnored(h)).toBe(false);
      }
    }
    expect(DSH_TURN_END_REASON_CATALOG.isHandled('forked')).toBe(true);
    expect(normalizeFollowItem('s1', { type: 'event', event: { type: 'step/start', data: {} } })).toBeNull();
    expect(normalizeEventsItem({ type: 'emit', event: 'permission-presets/catalog-changed' })).toBeNull();
  });

  it('surfaces unknown and parse-fail issues from decodeDshWireResult', () => {
    const unknown = decodeDshWireResult(
      { type: 'event', event: { type: 'future/dsh-event', data: {} } },
      { turnId: 1 },
    );
    expect(unknown.intents).toEqual([]);
    expect(unknown.issues).toMatchObject([
      { kind: 'unknown', engine: 'dsh', detail: 'event:future/dsh-event' },
    ]);

    const parseFail = decodeDshWireResult('bad-frame', { turnId: 1 });
    expect(parseFail.issues).toMatchObject([
      { kind: 'parse-fail', engine: 'dsh', detail: 'invalid-dsh-wire-record' },
    ]);
  });
});
