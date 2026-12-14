import { describe, expect, it } from 'vitest';
import { OMP_FRAME_CATALOG, OMP_UI_REQUEST_CATALOG } from './dialect';
import { DEFERRED_FRAMES, IGNORED_UI_METHODS } from './ompWire';
import { decodeOmpWireResult } from './ompWireDecoder';

describe('omp dialect catalog and wire classification', () => {
  it('derives DEFERRED_FRAMES and IGNORED_UI_METHODS from dialect catalogs', () => {
    expect(DEFERRED_FRAMES).toEqual(new Set(OMP_FRAME_CATALOG.listKnownTypes().ignored));
    expect(IGNORED_UI_METHODS).toEqual(new Set(OMP_UI_REQUEST_CATALOG.listKnownTypes().ignored));
    expect(OMP_FRAME_CATALOG.isHandled('prompt_result')).toBe(true);
    expect(OMP_UI_REQUEST_CATALOG.isHandled('ask')).toBe(true);
  });

  it('surfaces safe-ignore, unknown, and parse-fail issues from decodeOmpWireResult', () => {
    const ignored = decodeOmpWireResult({ type: 'advisor_cost_changed' }, { turnId: 1 });
    expect(ignored.intents).toEqual([]);
    expect(ignored.issues).toMatchObject([
      { kind: 'safe-ignore', engine: 'omp', detail: 'frame:advisor_cost_changed', severity: 'info' },
    ]);

    const unknown = decodeOmpWireResult({ type: 'future_omp_frame' }, { turnId: 1 });
    expect(unknown.issues).toMatchObject([
      { kind: 'unknown', engine: 'omp', detail: 'frame:future_omp_frame' },
    ]);

    const parseFail = decodeOmpWireResult('not-an-object', { turnId: 1 });
    expect(parseFail.issues).toMatchObject([
      { kind: 'parse-fail', engine: 'omp', detail: 'invalid-omp-wire-record' },
    ]);

    const handled = decodeOmpWireResult({ type: 'agent_start' }, { turnId: 1 });
    expect(handled.issues).toEqual([]);
    expect(handled.intents.length).toBeGreaterThan(0);

    for (const type of ['advisor_catchup_start', 'advisor_catchup_end'] as const) {
      const catchup = decodeOmpWireResult({ type, advisors: ['default'] }, { turnId: 1 });
      expect(catchup.intents).toEqual([]);
      expect(catchup.issues).toMatchObject([
        { kind: 'safe-ignore', engine: 'omp', detail: `frame:${type}`, severity: 'info' },
      ]);
    }
  });
});
