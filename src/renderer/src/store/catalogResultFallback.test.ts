import { describe, expect, it } from 'vitest';

import type { DshCatalog, OpencodeCatalog } from '@shared/types';
import {
  dshCatalogFailure,
  opencodeCatalogFailure,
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

  it('keeps the OpenCode default model when a refresh fails', () => {
    expect(preserveOpencodeCatalogResult({ models: [], defaults: {}, error: 'offline' }, previousOpencode)).toMatchObject(previousOpencode);
    expect(opencodeCatalogFailure('offline', previousOpencode)).toMatchObject(previousOpencode);
  });
});
