import { describe, expect, it } from 'vitest';
import {
  PI_EVENT_CATALOG,
  PI_STATELESS_NOOP_TELEMETRY,
  PI_UI_METHOD_CATALOG,
} from './dialect';
import { decodePiWireResult } from './piWireDecoder';

describe('pi dialect catalogs and wire classification', () => {
  it('defines disjoint handled and ignored sets and shares noop telemetry list', () => {
    for (const cat of [PI_EVENT_CATALOG, PI_UI_METHOD_CATALOG]) {
      const known = cat.listKnownTypes();
      for (const h of known.handled) {
        expect(cat.isIgnored(h)).toBe(false);
      }
    }
    expect(PI_EVENT_CATALOG.isIgnored('entry_appended')).toBe(true);
    expect(PI_UI_METHOD_CATALOG.isIgnored('setStatus')).toBe(true);
    expect(PI_STATELESS_NOOP_TELEMETRY.has('entry_appended')).toBe(true);
  });

  it('routes safe-ignore, unknown, and parse-fail consistently through decodePiWireResult', () => {
    const safe = decodePiWireResult({ type: 'entry_appended', id: 'e1' }, { turnId: 1 });
    expect(safe.issues).toMatchObject([{ kind: 'safe-ignore', engine: 'pi', detail: 'event:entry_appended' }]);

    const unknown = decodePiWireResult({ type: 'future_pi_event' }, { turnId: 1 });
    expect(unknown.issues).toMatchObject([{ kind: 'unknown', engine: 'pi', detail: 'event:future_pi_event' }]);

    const parseFail = decodePiWireResult('bad-frame', { turnId: 1 });
    expect(parseFail.issues).toMatchObject([{ kind: 'parse-fail', engine: 'pi', detail: 'invalid-pi-wire-record' }]);
  });
});
