import { describe, expect, it } from 'vitest';
import {
  classifyInboundFrame,
  defineDialectCatalog,
  DialectCensusTracker,
  diffDialectCensus,
} from './dialectCatalog';

describe('dialectCatalog & DialectCensusTracker', () => {
  it('classifies handled, ignored (with reason), and unknown frames with census tracking', () => {
    const catalog = defineDialectCatalog({
      engine: 'codex',
      detailPrefix: 'notification:',
      handled: ['item/agentMessage/delta', 'turn/completed'],
      ignored: {
        'thread/started': 'session creation ack has no UI surface',
      },
    });

    const census = new DialectCensusTracker('codex');

    const handled = classifyInboundFrame(
      catalog,
      'item/agentMessage/delta',
      { method: 'item/agentMessage/delta', params: { delta: 'hi', itemId: 'i1' } },
      { census },
    );
    expect(handled.status).toBe('handled');
    expect(handled.result.issues).toEqual([]);

    const ignored = classifyInboundFrame(
      catalog,
      'thread/started',
      { method: 'thread/started', params: { thread: { id: 't1' } } },
      { census },
    );
    expect(ignored.status).toBe('ignored');
    if (ignored.status === 'ignored') {
      expect(ignored.reason).toBe('session creation ack has no UI surface');
      expect(ignored.result.issues).toEqual([
        {
          kind: 'safe-ignore',
          engine: 'codex',
          detail: 'notification:thread/started',
          severity: 'info',
        },
      ]);
    }

    const unknown = classifyInboundFrame(
      catalog,
      'future/brandNewEvent',
      { method: 'future/brandNewEvent', params: { newField: 42 } },
      { census },
    );
    expect(unknown.status).toBe('unknown');
    if (unknown.status === 'unknown') {
      expect(unknown.result.issues).toMatchObject([
        {
          kind: 'unknown',
          engine: 'codex',
          detail: 'notification:future/brandNewEvent',
          severity: 'warn',
        },
      ]);
    }

    const snap = census.snapshot();
    expect(snap.engine).toBe('codex');
    expect(snap.totalFrames).toBe(3);
    expect(snap.frames['item/agentMessage/delta']).toEqual({
      classification: 'handled',
      count: 1,
      fields: ['method', 'params', 'params.delta', 'params.itemId'],
    });
    expect(snap.frames['future/brandNewEvent']?.classification).toBe('unknown');
  });

  it('rejects duplicate frame types defined in both handled and ignored', () => {
    expect(() =>
      defineDialectCatalog({
        engine: 'claude',
        handled: ['assistant'],
        ignored: { assistant: 'duplicate' },
      }),
    ).toThrow(/cannot be both handled and ignored/);
  });

  it('diffs baseline vs candidate census and flags new fields & unclassified frames', () => {
    const catalog = defineDialectCatalog({
      engine: 'opencode',
      handled: ['session.text.delta'],
      ignored: { 'model.updated': 'hub catalog event' },
    });

    const base = new DialectCensusTracker('opencode');
    classifyInboundFrame(catalog, 'session.text.delta', { type: 'session.text.delta', data: { delta: 'a' } }, { census: base });
    classifyInboundFrame(catalog, 'model.updated', { type: 'model.updated' }, { census: base });

    const cand = new DialectCensusTracker('opencode');
    classifyInboundFrame(
      catalog,
      'session.text.delta',
      { type: 'session.text.delta', data: { delta: 'a', partId: 'p1' } },
      { census: cand },
    );
    classifyInboundFrame(catalog, 'session.new.signal', { type: 'session.new.signal', data: { foo: 1 } }, { census: cand });

    const diff = diffDialectCensus(base.snapshot(), cand.snapshot(), catalog);
    expect(diff.addedFrames).toEqual(['session.new.signal']);
    expect(diff.removedFrames).toEqual(['model.updated']);
    expect(diff.addedFields).toEqual({
      'session.new.signal': ['data', 'data.foo', 'type'],
      'session.text.delta': ['data.partId'],
    });
    expect(diff.unclassifiedFrames).toEqual(['session.new.signal']);
  });
});
