import { describe, expect, it } from 'vitest';
import type { FacetedEngineAdapter } from '../EngineAdapter';
import { SessionHandshakeMachine } from './sessionHandshakeMachine';
import { captureDeferredStartEvent, type LiveSession } from './sessionTypes';
import {
  createTestLiveSession,
  makeTestSessionMeta,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

function makeLive(id: string, engine: 'antigravity' | 'codex' = 'antigravity'): LiveSession {
  return createTestLiveSession(makeTestSessionMeta(id, engine, { cwd: '/tmp', modelId: 'm1' }), {
    adapterLastUsedAt: 0,
    runtimeGen: 1,
    adapterEpoch: 2,
  });
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('SessionHandshakeMachine (P3.3)', () => {
  it('follows unstarted -> starting(buffering) -> ready -> closed and enforces BP-ENG-021 startup buffer isolation', () => {
    const sm = new SessionHandshakeMachine();
    const s = makeLive('s-buf');
    expect(sm.stateOf('s-buf').phase).toBe('unstarted');

    sm.beginStartup(s, 1, 2);
    expect(sm.stateOf('s-buf')).toMatchObject({
      phase: 'starting',
      gen: 1,
      epoch: 2,
      bufferingEpoch: 2,
    });
    expect(sm.isStartingOrHandovering('s-buf')).toBe(true);

    // Captures matching epoch models.update & merges non-empty available list
    expect(
      captureDeferredStartEvent(s, { type: 'models.update', current: 'm1', available: ['m1', 'm2'] }, 2),
    ).toBe(true);
    expect(captureDeferredStartEvent(s, { type: 'models.update', current: 'm2', available: [] }, 2)).toBe(true);
    expect(captureDeferredStartEvent(s, { type: 'thinking.update', current: 'high', available: ['low', 'high'] }, 2)).toBe(
      true,
    );

    // Wrong-epoch event is ignored cleanly
    expect(captureDeferredStartEvent(s, { type: 'models.update', current: 'wrong', available: ['wrong'] }, 99)).toBe(
      false,
    );

    // Taking buffers for mismatched epoch discards instead of leaking
    expect(sm.takeStartupBuffers(s, 99)).toEqual({});
    // Matching epoch flushes merged result and clears deferral fields atomically
    const flushed = sm.takeStartupBuffers(s, 2);
    expect(flushed.modelsUpdate).toMatchObject({ current: 'm2', available: ['m1', 'm2'] });
    expect(flushed.thinkingUpdate).toMatchObject({ current: 'high' });
    expect(s.deferStartModelsEpoch).toBeUndefined();

    sm.markReady('s-buf', 1, 2);
    expect(sm.stateOf('s-buf')).toMatchObject({ phase: 'ready', gen: 1, epoch: 2 });
    expect(sm.isStartingOrHandovering('s-buf')).toBe(false);

    sm.markClosed('s-buf', s);
    expect(sm.stateOf('s-buf').phase).toBe('closed');
  });

  it('enforces BP-ENG-022 abort checks across closing/undoing/gen/epoch/adapter identity mutations', () => {
    const sm = new SessionHandshakeMachine();
    const s = makeLive('s-race');
    const adapter = { dispose: async () => undefined } as FacetedEngineAdapter;
    s.adapter = adapter;

    expect(
      sm.isStartupCurrent({ liveInMap: s, session: s, closing: false, undoing: false, shuttingDown: false }, 1, 2, adapter),
    ).toBe(true);
    expect(
      sm.isStartupCurrent({ liveInMap: s, session: s, closing: true, undoing: false, shuttingDown: false }, 1, 2, adapter),
    ).toBe(false);
    expect(
      sm.isStartupCurrent({ liveInMap: s, session: s, closing: false, undoing: true, shuttingDown: false }, 1, 2, adapter),
    ).toBe(false);
    expect(
      sm.isStartupCurrent({ liveInMap: undefined, session: s, closing: false, undoing: false, shuttingDown: false }, 1, 2),
    ).toBe(false);

    // Mutating epoch or adapter reference invalidates completion
    s.adapterEpoch = 3;
    expect(
      sm.isStartupCurrent({ liveInMap: s, session: s, closing: false, undoing: false, shuttingDown: false }, 1, 2, adapter),
    ).toBe(false);
  });

  it('enforces BP-ENG-023 capability gating and FIFO serialized handover with idle freeze', async () => {
    const sm = new SessionHandshakeMachine();

    // Unsupported engine fails capability gate before entering handovering state
    await expect(
      sm.serializeHandover('s-codex', 'account', 'codex', async () => 'never'),
    ).rejects.toThrow(/unsupported/i);
    expect(sm.isHandovering('s-codex')).toBe(false);

    // Concurrent handovers on the same session execute strictly FIFO without interleaving
    const order: string[] = [];
    const h1Entered = deferred<void>();
    const gate1 = deferred<void>();
    const h2Entered = deferred<void>();
    const gate2 = deferred<void>();

    const p1 = sm.serializeHandover('s-agy', 'account', 'antigravity', async () => {
      order.push('h1:start');
      h1Entered.resolve();
      expect(sm.isHandovering('s-agy')).toBe(true);
      expect(sm.isStartingOrHandovering('s-agy')).toBe(true);
      expect(sm.stateOf('s-agy')).toMatchObject({ phase: 'handovering', handoverKind: 'account' });
      await gate1.promise;
      order.push('h1:end');
      return 'first';
    });

    const p2 = sm.serializeHandover('s-agy', 'cwd', 'antigravity', async () => {
      order.push('h2:start');
      h2Entered.resolve();
      expect(sm.stateOf('s-agy')).toMatchObject({ phase: 'handovering', handoverKind: 'cwd' });
      await gate2.promise;
      order.push('h2:end');
      return 'second';
    });

    await h1Entered.promise;
    expect(order).toEqual(['h1:start']);
    expect(sm.hasPendingHandoverChain('s-agy')).toBe(true);

    gate1.resolve();
    expect(await p1).toBe('first');
    await h2Entered.promise;
    expect(order).toEqual(['h1:start', 'h1:end', 'h2:start']);
    expect(sm.hasPendingHandoverChain('s-agy')).toBe(true);

    gate2.resolve();
    expect(await p2).toBe('second');
    expect(order).toEqual(['h1:start', 'h1:end', 'h2:start', 'h2:end']);
    expect(sm.isHandovering('s-agy')).toBe(false);
    expect(sm.hasPendingHandoverChain('s-agy')).toBe(false);
    expect(sm.stateOf('s-agy').phase).toBe('unstarted');
  });

  it('releases handover chain cleanly even when a queued handover throws', async () => {
    const sm = new SessionHandshakeMachine();
    await expect(
      sm.serializeHandover('s-err', 'cwd', 'codex', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(sm.isHandovering('s-err')).toBe(false);
    expect(sm.hasPendingHandoverChain('s-err')).toBe(false);

    const res = await sm.serializeHandover('s-err', 'cwd', 'codex', async () => 42);
    expect(res).toBe(42);
    expect(sm.hasPendingHandoverChain('s-err')).toBe(false);
  });
});
