import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ENGINE_IDS } from '@shared/engines';
import type { EngineConfigsSnapshot } from '@shared/types';
import { createFakeEngineConfigsSnapshot } from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import { createEngineProbeStore, engineConfigProbeKey, engineProbeStore } from './engineProbeStore';

function makeHealthySnap(tag: string): EngineConfigsSnapshot {
  return createFakeEngineConfigsSnapshot({
    kimi: { home: `/kimi/${tag}`, configPath: `/kimi/${tag}/config.toml`, exists: true, providers: [] },
    codex: {
      home: `/codex/${tag}`,
      configPath: `/codex/${tag}/config.toml`,
      exists: true,
      installed: true,
      version: `1.0.${tag}`,
      authMode: 'chatgpt',
      providers: [],
    },
    opencode: { installed: true, version: `2.0.${tag}` },
    omp: { installed: true, version: `3.0.${tag}` },
    antigravity: { installed: true, version: `4.0.${tag}` },
    claude: { installed: true, version: `5.0.${tag}`, authMethod: 'oauth' },
    dsh: { installed: true, home: `/dsh/${tag}`, version: `6.0.${tag}` },
    pi: { installed: true, version: `7.0.${tag}` },
  });
}

function makeSubsetSnapWithUnknownPlaceholders(codexVersion: string): EngineConfigsSnapshot {
  return createFakeEngineConfigsSnapshot({
    kimi: { home: '/u', configPath: '/u/config.toml', exists: false, probeState: 'unknown', providers: [] },
    codex: {
      home: '/codex/fresh',
      configPath: '/codex/fresh/config.toml',
      exists: true,
      installed: true,
      version: codexVersion,
      authMode: 'chatgpt',
      providers: [],
    },
    opencode: { installed: false, probeState: 'unknown' },
    omp: { installed: false, probeState: 'unknown' },
    antigravity: { installed: false, probeState: 'unknown' },
    claude: { installed: false, probeState: 'unknown', authMethod: 'unknown', authProbeState: 'unknown' },
    dsh: { installed: false, probeState: 'unknown', home: '/u' },
    pi: { installed: false, probeState: 'unknown' },
  });
}

describe('engineProbeStore', () => {
  beforeEach(() => {
    engineProbeStore.resetForTest();
  });

  it('keeps fast and full tiers isolated across 16 fixed cells', () => {
    const store = createEngineProbeStore();
    const fastKey = engineConfigProbeKey('fast', { claudeCliPath: '/bin/c' });
    const fullKey = engineConfigProbeKey('full', { claudeCliPath: '/bin/c' });
    expect(fastKey).not.toBe(fullKey);

    store.commitSnapshot('fast', { configKey: fastKey, snap: makeHealthySnap('fast'), now: () => 100 });
    store.commitSnapshot('full', { configKey: fullKey, snap: makeHealthySnap('full'), now: () => 200 });

    expect(store.getCell('fast', 'codex')?.value.version).toBe('1.0.fast');
    expect(store.getCell('full', 'codex')?.value.version).toBe('1.0.full');
    expect(store.getFullSnapshot('fast', { configKey: fastKey })?.oldestStoredAt).toBe(100);
    expect(store.getFullSnapshot('full', { configKey: fullKey })?.oldestStoredAt).toBe(200);
    expect(store.getFullSnapshot('full', { configKey: fastKey })).toBeUndefined();

    store.invalidateTier('fast');
    for (const id of ENGINE_IDS) {
      expect(store.getCell('fast', id)).toBeUndefined();
      expect(store.getCell('full', id)).toBeDefined();
    }
  });

  it('subset commits never overwrite unrequested engine cells with unknown placeholders', () => {
    const store = createEngineProbeStore();
    const key = engineConfigProbeKey('full', {});
    store.commitSnapshot('full', { configKey: key, snap: makeHealthySnap('base'), now: () => 1000 });

    const subsetRes = store.commitSnapshot('full', {
      configKey: key,
      engines: ['codex'],
      snap: makeSubsetSnapWithUnknownPlaceholders('9.9.9'),
      now: () => 2000,
    });

    expect(subsetRes.committedEngines).toEqual(['codex']);
    expect(store.getCell('full', 'codex')?.value.version).toBe('9.9.9');
    expect(store.getCell('full', 'codex')?.storedAt).toBe(2000);
    expect(store.getCell('full', 'kimi')?.value.home).toBe('/kimi/base');
    expect(store.getCell('full', 'claude')?.value.version).toBe('5.0.base');
    expect(store.getCell('full', 'pi')?.value.version).toBe('7.0.base');

    const full = store.getFullSnapshot('full', { configKey: key });
    expect(full?.oldestStoredAt).toBe(1000);
    expect(full?.newestStoredAt).toBe(2000);
    expect(full?.snap.codex.version).toBe('9.9.9');
    expect(full?.snap.claude.installed).toBe(true);
  });

  it('latest-wins gate rejects stale commits after invalidation while still returning loader snapshot', async () => {
    const store = createEngineProbeStore();
    const key = engineConfigProbeKey('full', {});
    const staleDeferred = Promise.withResolvers<EngineConfigsSnapshot>();

    const pStale = store.load({ tier: 'full', configKey: key }, () => staleDeferred.promise);
    const startRev = store.revision();
    store.invalidate();
    const revAfterInvalidate = store.revision();
    expect(revAfterInvalidate).toBe(startRev + 1);

    staleDeferred.resolve(makeHealthySnap('stale'));
    const res = await pStale;

    expect(res.snap.codex.version).toBe('1.0.stale');
    expect(res.committedEngines).toEqual([]);
    expect(res.currentEngines).toEqual([]);
    // 过期结果不推进 revision，也不给旧快照盖上失效后的新 revision
    expect(store.revision()).toBe(revAfterInvalidate);
    expect(res.revision).toBe(startRev);
    expect(store.getCell('full', 'codex')).toBeUndefined();
    expect(store.inFlightCount()).toBe(0);
  });

  it('single-engine forced bypassInFlight supersedes only that engine in an overlapping batch load', async () => {
    const store = createEngineProbeStore();
    const key = engineConfigProbeKey('full', {});
    const batchDeferred = Promise.withResolvers<EngineConfigsSnapshot>();
    const freshDeferred = Promise.withResolvers<EngineConfigsSnapshot>();
    const onSettled = vi.fn();

    const pBatch = store.load({ tier: 'full', configKey: key, onSettled }, () => batchDeferred.promise);
    const pFresh = store.load(
      { tier: 'full', configKey: key, engines: ['codex'], force: true, bypassInFlight: true },
      () => freshDeferred.promise,
    );

    freshDeferred.resolve(makeSubsetSnapWithUnknownPlaceholders('2.0.new'));
    const freshRes = await pFresh;
    expect(freshRes.coalesced).toBe(false);
    expect(freshRes.committedEngines).toEqual(['codex']);
    expect(store.getCell('full', 'codex')?.value.version).toBe('2.0.new');

    batchDeferred.resolve(makeHealthySnap('old'));
    const batchRes = await pBatch;
    expect(batchRes.snap.codex.version).toBe('1.0.old');
    expect(batchRes.committedEngines).not.toContain('codex');
    expect(batchRes.committedEngines).toHaveLength(ENGINE_IDS.length - 1);
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled.mock.calls[0]![0].currentEngines).not.toContain('codex');

    // codex 保持 fresh 版本，其余 7 引擎正常落盘
    expect(store.getCell('full', 'codex')?.value.version).toBe('2.0.new');
    expect(store.getCell('full', 'claude')?.value.version).toBe('5.0.old');
  });

  it('coalesces non-force subset load onto covering batch in-flight and honors force separation', async () => {
    const store = createEngineProbeStore();
    const key = engineConfigProbeKey('full', {});
    const batchDeferred = Promise.withResolvers<EngineConfigsSnapshot>();
    const forceDeferred = Promise.withResolvers<EngineConfigsSnapshot>();
    const loader = vi.fn(() => batchDeferred.promise);
    const forceLoader = vi.fn(() => forceDeferred.promise);

    const pBatch = store.load({ tier: 'full', configKey: key }, loader);
    const pSub = store.load({ tier: 'full', configKey: key, engines: ['codex'] }, () => {
      throw new Error('should coalesce');
    });
    expect(store.hasInFlight('full', key, ['codex'])).toBe(true);
    expect(store.hasInFlight('full', key, ['codex'], { forceOnly: true })).toBe(false);

    const pForce = store.load({ tier: 'full', configKey: key, force: true }, forceLoader);
    expect(store.hasInFlight('full', key, undefined, { forceOnly: true })).toBe(true);
    expect(forceLoader).toHaveBeenCalledTimes(1);

    forceDeferred.resolve(makeHealthySnap('forced'));
    batchDeferred.resolve(makeHealthySnap('old'));

    const [batchRes, subRes, forceRes] = await Promise.all([pBatch, pSub, pForce]);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(batchRes.coalesced).toBe(false);
    expect(subRes.coalesced).toBe(true);
    expect(forceRes.coalesced).toBe(false);
    expect(store.getCell('full', 'codex')?.value.version).toBe('1.0.forced');
    expect(store.inFlightCount()).toBe(0);
  });

  it('applies consumer shouldCommitCell predicate without baking unknown rules into the store', async () => {
    const store = createEngineProbeStore();
    const key = engineConfigProbeKey('full', {});
    const snap = makeSubsetSnapWithUnknownPlaceholders('8.0.0');

    // 无 predicate 时允许原样写入（fast tier 策略即可如此使用）
    store.commitSnapshot('fast', { configKey: engineConfigProbeKey('fast', {}), snap, now: () => 10 });
    expect(store.getCell('fast', 'claude')?.value).toMatchObject({ probeState: 'unknown' });

    // 有 predicate 时由消费方决定拒收 unknown 单元，健康单元照常落盘
    const res = await store.load(
      {
        tier: 'full',
        configKey: key,
        shouldCommitCell: (_id, value) => (value as { probeState?: string }).probeState !== 'unknown',
      },
      async () => snap,
    );
    expect(res.committedEngines).toEqual(['codex']);
    expect(store.getCell('full', 'codex')?.value.version).toBe('8.0.0');
    expect(store.getCell('full', 'claude')).toBeUndefined();
    expect(store.getFullSnapshot('full', { configKey: key })).toBeUndefined();
  });

  it('cleans up in-flight tracking on loader rejection and resetForTest clears state safely', async () => {
    const store = createEngineProbeStore();
    const key = engineConfigProbeKey('full', {});
    await expect(
      store.load({ tier: 'full', configKey: key }, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(store.inFlightCount()).toBe(0);

    const pending = Promise.withResolvers<EngineConfigsSnapshot>();
    const dangling = store.load({ tier: 'full', configKey: key }, () => pending.promise);
    store.commitSnapshot('full', { configKey: key, engines: ['kimi'], snap: makeHealthySnap('before') });
    store.resetForTest();
    expect(store.generation()).toBe(0);
    expect(store.revision()).toBe(0);
    expect(store.inFlightCount()).toBe(0);
    expect(store.getCell('full', 'kimi')).toBeUndefined();

    pending.resolve(makeHealthySnap('after-reset'));
    const res = await dangling;
    expect(res.committedEngines).toEqual([]);
    expect(store.getCell('full', 'kimi')).toBeUndefined();
  });

  it('invalidateEngine clears both tiers and covering in-flights for that engine only', async () => {
    const store = createEngineProbeStore();
    const fastKey = engineConfigProbeKey('fast', { claudeCliPath: undefined });
    const fullKey = engineConfigProbeKey('full', { claudeCliPath: '' });
    expect(engineConfigProbeKey('full', {})).toBe(fullKey);

    store.commitSnapshot('fast', { configKey: fastKey, snap: makeHealthySnap('f1'), now: () => 100 });
    store.commitSnapshot('full', { configKey: fullKey, snap: makeHealthySnap('f2'), now: () => 200 });

    const deferred = Promise.withResolvers<EngineConfigsSnapshot>();
    const pBatch = store.load({ tier: 'full', configKey: fullKey }, () => deferred.promise);
    expect(store.hasInFlight('full', fullKey, ['codex'])).toBe(true);

    store.invalidateEngine('codex');
    expect(store.getCell('fast', 'codex')).toBeUndefined();
    expect(store.getCell('full', 'codex')).toBeUndefined();
    expect(store.getCell('fast', 'kimi')?.value.home).toBe('/kimi/f1');
    expect(store.getCell('full', 'kimi')?.value.home).toBe('/kimi/f2');
    expect(store.hasInFlight('full', fullKey, ['codex'])).toBe(false);

    deferred.resolve(makeHealthySnap('late'));
    const res = await pBatch;
    expect(res.snap.codex.version).toBe('1.0.late');
    expect(store.getCell('full', 'codex')).toBeUndefined();
    expect(store.getCell('full', 'kimi')?.value.home).toBe('/kimi/late');
    expect(store.inFlightCount()).toBe(0);
  });

  it('getFullSnapshot rejects mixed configKey cells', () => {
    const store = createEngineProbeStore();
    const keyA = engineConfigProbeKey('full', {});
    const keyB = engineConfigProbeKey('full', { claudeCliPath: '/alt' });
    store.commitSnapshot('full', { configKey: keyA, snap: makeHealthySnap('a'), now: () => 1 });
    store.commitSnapshot('full', { configKey: keyB, engines: ['codex'], snap: makeHealthySnap('b'), now: () => 2 });
    expect(store.getFullSnapshot('full')).toBeUndefined();
    expect(store.getFullSnapshot('full', { configKey: keyA })).toBeUndefined();
  });
});
