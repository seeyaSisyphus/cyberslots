import { describe, expect, it } from 'vitest';

import type { DshCatalog, OpencodeCatalog } from '@shared/types';
import {
  dshCatalogFailure,
  mergeDshCatalogUpdate,
  opencodeCatalogFailure,
  preserveCatalogModelsOnError,
  preserveDshCatalogResult,
  preserveOpencodeCatalogResult,
} from './catalogResultFallback';

const previousDsh: DshCatalog = {
  models: [{ slug: 'deepseek/chat', provider: 'deepseek', model: 'chat' }],
  presets: [{ id: 'planner' }],
  presetsDegraded: 'stale presets',
  defaultSelection: { provider: 'deepseek', model: 'chat', reasoningEffort: 'high' },
};

const previousOpencode: OpencodeCatalog = {
  models: [{ slug: 'openai/gpt-5', providerID: 'openai', providerName: 'OpenAI', modelID: 'gpt-5' }],
  defaults: { openai: 'gpt-5' },
  defaultModel: 'openai/gpt-5',
};

describe('catalogResultFallback', () => {
  it('keeps DSH presets and default routing for resolved errors and rejected requests', () => {
    const expected = {
      models: previousDsh.models,
      presets: previousDsh.presets,
      presetsDegraded: previousDsh.presetsDegraded,
      defaultSelection: previousDsh.defaultSelection,
    };
    expect(preserveDshCatalogResult({ models: [], presets: [], error: 'offline' }, previousDsh)).toMatchObject(expected);
    expect(dshCatalogFailure('offline', previousDsh)).toMatchObject(expected);
  });

  it('keeps fallback DSH presets when previous cache has missing or empty presets', () => {
    const missingPresets = { models: previousDsh.models } as unknown as DshCatalog;
    const emptyPresets: DshCatalog = {
      models: previousDsh.models,
      presets: [],
      presetsDegraded: 'stale degraded',
    };
    const fallback = [{ id: 'standard' }, { id: 'minimal' }];

    const fromMissing = dshCatalogFailure('offline', missingPresets);
    expect(fromMissing.models).toEqual(previousDsh.models);
    expect(fromMissing.presets).toEqual(fallback);
    expect(fromMissing.presetsDegraded).toBeUndefined();
    expect(fromMissing.presetsSource).toBe('fallback');

    const fromEmpty = dshCatalogFailure('offline', emptyPresets);
    expect(fromEmpty.models).toEqual(previousDsh.models);
    expect(fromEmpty.presets).toEqual(fallback);
    expect(fromEmpty.presetsDegraded).toBeUndefined();
    expect(fromEmpty.presetsSource).toBe('fallback');
  });

  it('fills static DSH preset fallback when previous is null or both previous and incoming presets are missing or empty', () => {
    const emptyPrev: DshCatalog = { models: previousDsh.models, presets: [] };
    const missingIncoming = { models: [], error: 'offline' } as unknown as DshCatalog;
    const result = preserveDshCatalogResult(missingIncoming, emptyPrev);
    expect(result.presets).toEqual([{ id: 'standard' }, { id: 'minimal' }]);
    expect(result.presetsSource).toBe('fallback');

    const fromNull = preserveDshCatalogResult(missingIncoming, null);
    expect(fromNull.models).toEqual([]);
    expect(fromNull.presets).toEqual([{ id: 'standard' }, { id: 'minimal' }]);
    expect(fromNull.presetsSource).toBe('fallback');
  });

  it('keeps new DSH presetsDegraded when previous presets are empty and drops it when keeping healthy presets', () => {
    const emptyPresets: DshCatalog = { models: previousDsh.models, presets: [] };
    const degradedIncoming: DshCatalog = {
      models: [],
      presets: [{ id: 'standard' }, { id: 'minimal' }],
      presetsDegraded: 'incoming degraded',
      presetsSource: 'fallback',
      error: 'offline',
    };
    expect(preserveDshCatalogResult(degradedIncoming, emptyPresets)).toMatchObject({
      models: previousDsh.models,
      presets: degradedIncoming.presets,
      presetsDegraded: 'incoming degraded',
      presetsSource: 'fallback',
    });

    const healthyPrev: DshCatalog = { models: previousDsh.models, presets: [{ id: 'planner' }], presetsSource: 'live' };
    const fromHealthy = preserveDshCatalogResult(degradedIncoming, healthyPrev);
    expect(fromHealthy.presets).toEqual(healthyPrev.presets);
    expect(fromHealthy.presetsDegraded).toBeUndefined();
    expect(fromHealthy.presetsSource).toBe('live');

    // 新旧双方都带非空 presets 与不同 presetsDegraded 时沿用旧值。
    const degradedPrev: DshCatalog = {
      models: previousDsh.models,
      presets: [{ id: 'planner' }],
      presetsDegraded: 'prev degraded',
      presetsSource: 'fallback',
    };
    const fromBothDegraded = preserveDshCatalogResult(degradedIncoming, degradedPrev);
    expect(fromBothDegraded.presets).toEqual(degradedPrev.presets);
    expect(fromBothDegraded.presetsDegraded).toBe('prev degraded');
    expect(fromBothDegraded.presetsSource).toBe('fallback');

    // 健康 live previous 遇新 live（带 error）仍保留旧清单避免抖动。
    const liveIncoming: DshCatalog = {
      models: [],
      presets: [{ id: 'other' }],
      presetsSource: 'live',
      error: 'models/catalog HTTP 500',
    };
    const keptHealthyLive = preserveDshCatalogResult(liveIncoming, healthyPrev);
    expect(keptHealthyLive.presets).toEqual(healthyPrev.presets);
    expect(keptHealthyLive.presetsSource).toBe('live');
    expect(keptHealthyLive.presetsDegraded).toBeUndefined();
  });

  it('adopts incoming live DSH presets over degraded or fallback previous presets, but rejects incoming fallback/degraded/untagged', () => {
    const degradedPrev: DshCatalog = {
      models: previousDsh.models,
      presets: [{ id: 'standard' }, { id: 'minimal' }],
      presetsDegraded: 'old preset rpc failed',
      presetsSource: 'fallback',
    };
    const degradedUntaggedPrev: DshCatalog = {
      models: previousDsh.models,
      presets: [{ id: 'standard' }, { id: 'minimal' }],
      presetsDegraded: 'old preset rpc failed',
    };
    const fallbackOnlyPrev: DshCatalog = {
      models: [],
      presets: [{ id: 'standard' }, { id: 'minimal' }],
      presetsSource: 'fallback',
    };
    const livePresetsIncoming: DshCatalog = {
      models: [],
      presets: [{ id: 'standard', isDefault: true }, { id: 'ptc' }],
      presetsSource: 'live',
      error: 'models/catalog HTTP 500',
    };

    const recoveredFromDegraded = preserveDshCatalogResult(livePresetsIncoming, degradedPrev);
    expect(recoveredFromDegraded.presets).toEqual(livePresetsIncoming.presets);
    expect(recoveredFromDegraded.presetsSource).toBe('live');
    expect(recoveredFromDegraded.presetsDegraded).toBeUndefined();

    const recoveredFromUntaggedDegraded = preserveDshCatalogResult(livePresetsIncoming, degradedUntaggedPrev);
    expect(recoveredFromUntaggedDegraded.presets).toEqual(livePresetsIncoming.presets);
    expect(recoveredFromUntaggedDegraded.presetsSource).toBe('live');
    expect(recoveredFromUntaggedDegraded.presetsDegraded).toBeUndefined();

    const recoveredFromFallback = preserveDshCatalogResult(livePresetsIncoming, fallbackOnlyPrev);
    expect(recoveredFromFallback.presets).toEqual(livePresetsIncoming.presets);
    expect(recoveredFromFallback.presetsSource).toBe('live');
    expect(recoveredFromFallback.presetsDegraded).toBeUndefined();

    const liveButDegradedIncoming: DshCatalog = {
      models: [],
      presets: [{ id: 'other' }],
      presetsSource: 'live',
      presetsDegraded: 'partial degraded',
      error: 'models/catalog HTTP 500',
    };
    const rejectedLiveDegraded = preserveDshCatalogResult(liveButDegradedIncoming, fallbackOnlyPrev);
    expect(rejectedLiveDegraded.presets).toEqual(fallbackOnlyPrev.presets);
    expect(rejectedLiveDegraded.presetsSource).toBe('fallback');
    expect(rejectedLiveDegraded.presetsDegraded).toBeUndefined();

    const untaggedIncoming: DshCatalog = {
      models: [],
      presets: [{ id: 'other' }],
      error: 'unknown source',
    };
    const rejectedUntagged = preserveDshCatalogResult(untaggedIncoming, fallbackOnlyPrev);
    expect(rejectedUntagged.presets).toEqual(fallbackOnlyPrev.presets);
    expect(rejectedUntagged.presetsSource).toBe('fallback');

    const incomingFallback: DshCatalog = {
      models: [],
      presets: [{ id: 'standard' }, { id: 'minimal' }],
      presetsSource: 'fallback',
      error: 'dsh server not ready',
    };
    const prevCustomDegraded: DshCatalog = {
      models: previousDsh.models,
      presets: [{ id: 'planner' }],
      presetsDegraded: 'stale presets',
      presetsSource: 'live',
    };
    const keptCustom = preserveDshCatalogResult(incomingFallback, prevCustomDegraded);
    expect(keptCustom.presets).toEqual([{ id: 'planner' }]);
    expect(keptCustom.presetsDegraded).toBe('stale presets');
  });

  it('binds DSH defaultSelection strictly to keepModels and preserves non-empty incoming models', () => {
    const prevEmptyModels: DshCatalog = {
      models: [],
      presets: [{ id: 'planner' }],
      defaultSelection: { provider: 'old', model: 'stale' },
    };
    const incomingModels: DshCatalog = {
      models: [{ slug: 'new/m', provider: 'new', model: 'm' }],
      presets: [{ id: 'standard' }],
      defaultSelection: { provider: 'new', model: 'm' },
      error: 'partial',
    };
    const fromEmptyModels = preserveDshCatalogResult(incomingModels, prevEmptyModels);
    expect(fromEmptyModels.models).toEqual(incomingModels.models);
    expect(fromEmptyModels.defaultSelection).toEqual({ provider: 'new', model: 'm' });

    const incomingNoDefault: DshCatalog = {
      models: incomingModels.models,
      presets: incomingModels.presets,
      error: 'partial',
    };
    expect(preserveDshCatalogResult(incomingNoDefault, prevEmptyModels).defaultSelection).toBeUndefined();

    const missingModels = {
      presets: [{ id: 'planner' }],
      defaultSelection: { provider: 'old', model: 'stale' },
    } as unknown as DshCatalog;
    const fromMissingModels = dshCatalogFailure('offline', missingModels);
    expect(fromMissingModels.models).toEqual([]);
    expect(fromMissingModels.presets).toEqual([{ id: 'planner' }]);
    expect(fromMissingModels.defaultSelection).toBeUndefined();

    const prevModelsNoDefault: DshCatalog = {
      models: previousDsh.models,
      presets: previousDsh.presets,
    };
    const incomingWithDefault: DshCatalog = {
      models: incomingModels.models,
      presets: incomingModels.presets,
      defaultSelection: { provider: 'new', model: 'm' },
      error: 'partial',
    };
    const keptModels = preserveDshCatalogResult(incomingWithDefault, prevModelsNoDefault);
    expect(keptModels.models).toEqual(previousDsh.models);
    expect(keptModels.defaultSelection).toBeUndefined();
  });

  it('keeps the OpenCode default model when a refresh fails and avoids empty cache overwrite', () => {
    expect(preserveOpencodeCatalogResult({ models: [], defaults: {}, error: 'offline' }, previousOpencode)).toMatchObject(previousOpencode);
    expect(opencodeCatalogFailure('offline', previousOpencode)).toMatchObject(previousOpencode);

    const emptyPrev: OpencodeCatalog = { models: [], defaults: {}, defaultModel: 'stale/model' };
    const incoming: OpencodeCatalog = {
      models: previousOpencode.models,
      defaults: previousOpencode.defaults,
      defaultModel: 'openai/gpt-5',
      error: 'partial',
    };
    expect(preserveOpencodeCatalogResult(incoming, emptyPrev)).toMatchObject({
      models: previousOpencode.models,
      defaults: previousOpencode.defaults,
      defaultModel: 'openai/gpt-5',
    });

    const prevNoDefault: OpencodeCatalog = { models: previousOpencode.models, defaults: previousOpencode.defaults };
    const kept = preserveOpencodeCatalogResult({ models: [], defaults: {}, defaultModel: 'other/m', error: 'partial' }, prevNoDefault);
    expect(kept.models).toEqual(previousOpencode.models);
    expect(kept.defaultModel).toBeUndefined();

    const prevEmptyModelsWithStaleDefaults: OpencodeCatalog = {
      models: [],
      defaults: { stale: 'm' },
      defaultModel: 'stale/m',
    };
    const fromStale = preserveOpencodeCatalogResult(incoming, prevEmptyModelsWithStaleDefaults);
    expect(fromStale.defaults).toEqual(previousOpencode.defaults);
    expect(fromStale.defaultModel).toBe('openai/gpt-5');

    const prevModelsEmptyDefaults: OpencodeCatalog = { models: previousOpencode.models, defaults: {} };
    const fromEmptyDefaults = preserveOpencodeCatalogResult(
      { models: [], defaults: { anthropic: 'claude' }, error: 'partial' },
      prevModelsEmptyDefaults,
    );
    expect(fromEmptyDefaults.defaults).toEqual({});

    const malformedPrev = {} as unknown as OpencodeCatalog;
    expect(opencodeCatalogFailure('offline', malformedPrev)).toEqual({
      models: [],
      defaults: {},
      error: 'offline',
    });
  });

  it('does not overwrite non-empty incoming models when previous models array is empty', () => {
    const incoming = { models: [{ slug: 'omp/a' }], error: 'partial' };
    const emptyModels: Array<{ slug: string }> = [];
    expect(preserveCatalogModelsOnError(incoming, emptyModels)).toEqual(incoming);
    expect(preserveCatalogModelsOnError(incoming, [{ slug: 'omp/prev' }])).toEqual({
      models: [{ slug: 'omp/prev' }],
      error: 'partial',
    });
  });

  it('preserves healthy live DSH presets when a push update carries fallback or degraded presets', () => {
    const healthyLive: DshCatalog = {
      models: previousDsh.models,
      presets: [{ id: 'standard', isDefault: true }, { id: 'ptc' }],
      presetsSource: 'live',
    };
    const nextModels = [{ slug: 'deepseek/v4', provider: 'deepseek', model: 'v4' }];
    const weakPush: DshCatalog = {
      models: nextModels,
      presets: [{ id: 'standard' }, { id: 'minimal' }],
      presetsSource: 'fallback',
      presetsDegraded: 'HTTP 500',
    };
    expect(mergeDshCatalogUpdate(weakPush, healthyLive)).toEqual({
      models: nextModels,
      presets: healthyLive.presets,
      presetsSource: 'live',
    });
    expect(mergeDshCatalogUpdate(weakPush, null)).toEqual(weakPush);
  });
});
