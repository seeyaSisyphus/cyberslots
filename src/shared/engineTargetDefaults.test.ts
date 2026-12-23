import { describe, expect, it } from 'vitest';

import {
  clampEffortToSupported,
  matchCatalogModelEntry,
  materializeTargetOverride,
  normalizeLinkedOverride,
  resolveEngineTargetDefaults,
} from './engineTargetDefaults';

describe('resolveEngineTargetDefaults', () => {
  it('prioritizes explicit target overrides over engineDefaults and catalog defaults', () => {
    const resolved = resolveEngineTargetDefaults({
      target: { modelId: 'model-explicit', effort: 'low', agentPreset: 'minimal' },
      engineDefaults: { modelId: 'model-configured', effort: 'medium', agentPreset: 'ptc' },
      catalogDefaultModelId: 'model-catalog',
      effortsForModel: () => ['low', 'medium', 'high'],
      catalogDefaultEffortForModel: () => 'high',
      dshPresets: [{ id: 'standard', isDefault: true }, { id: 'ptc' }, { id: 'minimal' }],
      catalogKnown: true,
    });

    expect(resolved).toEqual({
      defaultModelId: 'model-configured',
      effectiveModelId: 'model-explicit',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      effectiveEffort: 'low',
      defaultAgentPreset: 'ptc',
      effectiveAgentPreset: 'minimal',
    });
  });

  it('canonicalizes target and configured defaults before resolving effort metadata', () => {
    const ids: string[] = [];
    const resolved = resolveEngineTargetDefaults({
      target: { modelId: 'legacy-high' },
      engineDefaults: { modelId: 'legacy-low', effort: 'low' },
      canonicalizeModelId: (id) => {
        ids.push(id);
        return id.startsWith('legacy-') ? 'canonical' : id;
      },
      catalogDefaultModelId: 'catalog',
      effortsForModel: (id) => id === 'canonical' ? ['low', 'high'] : [],
    });
    expect(ids).toEqual(['legacy-low', 'legacy-high']);
    expect(resolved).toMatchObject({ defaultModelId: 'canonical', effectiveModelId: 'canonical', efforts: ['low', 'high'] });
  });

  it('falls back from engineDefaults to catalog defaults and last effort when target is unset', () => {
    const fromEngineDefaults = resolveEngineTargetDefaults({
      engineDefaults: { modelId: 'm-cfg', effort: 'xhigh', agentPreset: 'ptc' },
      catalogDefaultModelId: 'm-cat',
      effortsForModel: () => ['low', 'medium', 'high'],
      catalogDefaultEffortForModel: () => 'low',
      dshPresets: [{ id: 'standard', isDefault: true }, { id: 'ptc' }],
      catalogKnown: true,
    });
    expect(fromEngineDefaults).toEqual({
      defaultModelId: 'm-cfg',
      effectiveModelId: 'm-cfg',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      effectiveEffort: 'high',
      defaultAgentPreset: 'ptc',
      effectiveAgentPreset: 'ptc',
    });

    const fromCatalog = resolveEngineTargetDefaults({
      catalogDefaultModelId: 'm-cat',
      effortsForModel: () => ['low', 'medium', 'high'],
      catalogKnown: true,
    });
    expect(fromCatalog).toEqual({
      defaultModelId: 'm-cat',
      effectiveModelId: 'm-cat',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      effectiveEffort: 'high',
    });
  });

  it('handles unknown/unsupported target.effort differently based on unknownEffortPolicy & catalogKnown', () => {
    const laxClamped = resolveEngineTargetDefaults({
      target: { modelId: 'm1', effort: 'xhigh' },
      effortsForModel: () => ['low', 'medium'],
      catalogDefaultEffortForModel: () => 'low',
      catalogKnown: true,
    });
    expect(laxClamped.effectiveEffort).toBe('medium');

    const laxUnknownName = resolveEngineTargetDefaults({
      target: { modelId: 'm1', effort: 'archived-max' },
      effortsForModel: () => ['off', 'auto'],
      catalogDefaultEffortForModel: () => 'auto',
      catalogKnown: true,
    });
    expect(laxUnknownName.effectiveEffort).toBe('archived-max');

    const strict = resolveEngineTargetDefaults({
      target: { modelId: 'm1', effort: 'archived-max' },
      effortsForModel: () => ['off', 'auto'],
      catalogDefaultEffortForModel: () => 'auto',
      catalogKnown: true,
      unknownEffortPolicy: 'fallback',
    });
    expect(strict.effectiveEffort).toBe('auto');

    const strictEmpty = resolveEngineTargetDefaults({
      target: { modelId: 'm1', effort: 'archived-max' },
      effortsForModel: () => [],
      catalogKnown: true,
      unknownEffortPolicy: 'fallback',
    });
    expect(strictEmpty.effectiveEffort).toBeUndefined();

    // Unloaded catalog preserves explicit saved effort even under fallback policy
    const unloadingExplicit = resolveEngineTargetDefaults({
      target: { modelId: 'pending-model', effort: 'low' },
      engineDefaults: { modelId: 'pending-model', effort: 'high' },
      effortsForModel: () => [],
      catalogKnown: false,
      unknownEffortPolicy: 'fallback',
    });
    expect(unloadingExplicit.effectiveEffort).toBe('low');

    // Runtime XAgent mode: do not auto-fill last effort unless configured/catalog default exists; preserve custom model effort
    const noAutoMax = resolveEngineTargetDefaults({
      target: { modelId: 'm1' },
      effortsForModel: () => ['low', 'medium', 'high'],
      fallbackToMaxEffort: false,
      unknownEffortPolicy: 'fallback-when-supported',
    });
    expect(noAutoMax.defaultEffort).toBeUndefined();
    expect(noAutoMax.effectiveEffort).toBeUndefined();

    const customModelKeepEffort = resolveEngineTargetDefaults({
      target: { modelId: 'custom', effort: 'high' },
      effortsForModel: () => [],
      catalogKnown: false,
      fallbackToMaxEffort: false,
      unknownEffortPolicy: 'fallback-when-supported',
    });
    expect(customModelKeepEffort.effectiveEffort).toBe('high');
    // clear-when-no-efforts (Cron): retains ghost effort when efforts[] non-empty or catalog unloaded, clears when known non-reasoning
    expect(
      resolveEngineTargetDefaults({
        target: { modelId: 'm-auto', effort: 'max' },
        effortsForModel: () => ['off', 'auto'],
        catalogKnown: true,
        unknownEffortPolicy: 'clear-when-no-efforts',
      }).effectiveEffort,
    ).toBe('max');
    expect(
      resolveEngineTargetDefaults({
        target: { modelId: 'm-none', effort: 'max' },
        effortsForModel: () => [],
        catalogKnown: true,
        unknownEffortPolicy: 'clear-when-no-efforts',
      }).effectiveEffort,
    ).toBeUndefined();
    expect(
      resolveEngineTargetDefaults({
        target: { modelId: 'pending', effort: 'max' },
        effortsForModel: () => [],
        catalogKnown: false,
        unknownEffortPolicy: 'clear-when-no-efforts',
      }).effectiveEffort,
    ).toBe('max');
    // Out-of-catalog/hidden model (catalog loaded, model absent -> effortsForModel=undefined or modelEffortsKnown=false) preserves saved effort
    expect(
      resolveEngineTargetDefaults({
        target: { modelId: 'hidden-model', effort: 'high' },
        effortsForModel: () => undefined,
        catalogKnown: true,
        unknownEffortPolicy: 'clear-when-no-efforts',
      }).effectiveEffort,
    ).toBe('high');
    expect(
      resolveEngineTargetDefaults({
        target: { modelId: 'hidden-model', effort: 'high' },
        effortsForModel: () => [],
        catalogKnown: true,
        modelEffortsKnown: () => false,
        unknownEffortPolicy: 'fallback',
      }).effectiveEffort,
    ).toBe('high');
  });

  it('preserves configured/catalog defaultEffort when catalogKnown=false', () => {
    const resolved = resolveEngineTargetDefaults({
      engineDefaults: { modelId: 'pending-model', effort: 'medium' },
      effortsForModel: () => [],
      catalogKnown: false,
    });
    expect(resolved.defaultEffort).toBe('medium');
    expect(resolved.effectiveEffort).toBe('medium');
    expect(clampEffortToSupported('xhigh', ['low', 'high'])).toBe('high');
  });
});

describe('matchCatalogModelEntry, normalizeLinkedOverride, and materializeTargetOverride', () => {
  it('matches catalog entries by id, alias, label, or provider/colon suffix', () => {
    const entries = [
      { id: 'openai/gpt-5.4', label: 'GPT 5.4' },
      { id: 'anthropic:claude-sonnet-4', alias: 'sonnet' },
    ];
    expect(matchCatalogModelEntry('openai/gpt-5.4', entries)?.id).toBe('openai/gpt-5.4');
    expect(matchCatalogModelEntry('SONNET', entries)?.id).toBe('anthropic:claude-sonnet-4');
    expect(matchCatalogModelEntry('gpt 5.4', entries)?.id).toBe('openai/gpt-5.4');
    expect(matchCatalogModelEntry('gpt-5.4', entries)?.id).toBe('openai/gpt-5.4');
    expect(matchCatalogModelEntry('claude-sonnet-4', entries)?.id).toBe('anthropic:claude-sonnet-4');
    expect(matchCatalogModelEntry('   ', entries)).toBeUndefined();
  });

  it('normalizes linked overrides in undefined and empty-string modes', () => {
    expect(
      normalizeLinkedOverride(
        { engine: 'codex', modelId: 'm1', effort: 'high', agentPreset: 'minimal' },
        { modelId: 'm2' },
        'undefined',
      ),
    ).toEqual({ engine: 'codex', modelId: 'm2', effort: undefined, agentPreset: 'minimal' });

    expect(
      normalizeLinkedOverride(
        { engine: 'codex', modelId: 'm1', effort: 'high' },
        { modelId: '' },
        'empty-string',
      ),
    ).toEqual({ engine: 'codex', modelId: '', effort: '' });

    expect(
      normalizeLinkedOverride(
        { engine: 'codex', modelId: 'm1', effort: 'high' },
        { modelId: 'm2', effort: 'low' },
        'empty-string',
      ),
    ).toEqual({ engine: 'codex', modelId: 'm2', effort: 'low' });
  });

  it('materializes concrete snapshots turning blanks into undefined', () => {
    expect(
      materializeTargetOverride({
        effectiveModelId: ' gpt-5 ',
        effectiveEffort: '  ',
        effectiveAgentPreset: 'standard',
      }),
    ).toEqual({ modelId: 'gpt-5', effort: undefined, agentPreset: 'standard' });
    expect(materializeTargetOverride({ effectiveModelId: '' })).toEqual({
      modelId: undefined,
      effort: undefined,
      agentPreset: undefined,
    });
  });
});
