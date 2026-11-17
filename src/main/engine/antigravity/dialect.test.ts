import { describe, expect, it } from 'vitest';
import { DialectCensusTracker } from '../ir';
import {
  ANTIGRAVITY_ACP_METHOD_CATALOG,
  ANTIGRAVITY_SESSION_UPDATE_CATALOG,
  ANTIGRAVITY_STOP_REASON_CATALOG,
  decodeAntigravityInboundUpdate,
} from './dialect';
import { decodeAntigravityWireResult } from './antigravityWireDecoder';

describe('antigravity dialect catalogs and wire classification', () => {
  it('defines disjoint handled and ignored sets across session updates, ACP methods, and stop reasons', () => {
    for (const cat of [
      ANTIGRAVITY_SESSION_UPDATE_CATALOG,
      ANTIGRAVITY_ACP_METHOD_CATALOG,
      ANTIGRAVITY_STOP_REASON_CATALOG,
    ]) {
      const known = cat.listKnownTypes();
      for (const h of known.handled) {
        expect(cat.isIgnored(h)).toBe(false);
      }
    }
    expect(ANTIGRAVITY_SESSION_UPDATE_CATALOG.isHandled('tool_call_update')).toBe(true);
    expect(ANTIGRAVITY_SESSION_UPDATE_CATALOG.isIgnored('usage_info')).toBe(true);
    expect(ANTIGRAVITY_STOP_REASON_CATALOG.isHandled('end_turn')).toBe(true);
  });

  it('surfaces safe-ignore, unknown, and parse-fail issues from decodeAntigravityWireResult', () => {
    const safe = decodeAntigravityWireResult(
      { method: 'session/update', params: { update: { sessionUpdate: 'usage_info' } } },
      { turnId: 1 },
    );
    expect(safe.intents).toEqual([]);
    expect(safe.issues).toMatchObject([
      { kind: 'safe-ignore', engine: 'antigravity', detail: 'session-update:usage_info', severity: 'info' },
    ]);

    const unknownUpdate = decodeAntigravityWireResult(
      { method: 'session/update', params: { update: { sessionUpdate: 'future_update_kind' } } },
      { turnId: 1 },
    );
    expect(unknownUpdate.issues).toMatchObject([
      { kind: 'unknown', engine: 'antigravity', detail: 'session-update:future_update_kind' },
    ]);

    const unknownMethod = decodeAntigravityWireResult(
      { method: 'future/acpMethod', params: {} },
      { turnId: 1 },
    );
    expect(unknownMethod.issues).toMatchObject([
      { kind: 'unknown', engine: 'antigravity', detail: 'acp-method:future/acpMethod' },
    ]);

    const parseFail = decodeAntigravityWireResult('bad', { turnId: 1 });
    expect(parseFail.issues).toMatchObject([
      { kind: 'parse-fail', engine: 'antigravity', detail: 'invalid-antigravity-wire-envelope' },
    ]);
  });

  it('records census for handled, ignored, and unknown session/update frames', () => {
    const census = new DialectCensusTracker('antigravity');
    const msg = decodeAntigravityInboundUpdate(
      { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } },
      census,
    );
    expect(msg.decoded).toEqual({ kind: 'agent_message_chunk', text: 'hi' });
    expect(msg.result.issues).toEqual([]);

    const unk = decodeAntigravityInboundUpdate(
      { sessionId: 's1', update: { sessionUpdate: 'future_update', payload: 1 } },
      census,
    );
    expect(unk.decoded).toEqual({ kind: 'unknown', updateKind: 'future_update' });
    expect(unk.result.issues).toMatchObject([{ kind: 'unknown', engine: 'antigravity', detail: 'session-update:future_update' }]);

    const snap = census.snapshot();
    expect(snap.frames['session/update']?.count).toBe(2);
    expect(snap.frames.agent_message_chunk?.classification).toBe('handled');
    expect(snap.frames.future_update?.classification).toBe('unknown');
  });
});
