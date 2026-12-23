import { describe, expect, it } from 'vitest';
import type { RemoteEngineSettingsCatalog } from '../rpc/protocol';
import { mergeWireVisibilityModels, modelOptionsFromWire } from '@shared/modelCatalog';
import { deriveEngineTargetModel } from './engineTargetModel';

describe('engineTargetModel · visibility 元数据', () => {
  const catalog: RemoteEngineSettingsCatalog = {
    kimi: {
      models: [],
      defaultEfforts: [],
      visibility: {
        rows: [
          {
            slug: 'kimi/k3',
            providerID: 'kimi',
            providerName: 'Kimi',
            label: 'k3',
            efforts: ['off', 'high'],
            defaultEffort: 'high',
          },
        ],
      },
    },
  };

  it('隐藏当前模型不在 models 时仍从 visibility.rows 恢复档位；modelKnown 与桌面同口径为未知', () => {
    const state = deriveEngineTargetModel({
      engine: 'kimi',
      target: { modelId: 'kimi/k3', effort: 'high' },
      catalog,
      locale: 'zh',
    });
    expect(state.resolved.effectiveModelId).toBe('kimi/k3');
    expect(state.resolved.effectiveEffort).toBe('high');
    expect(state.resolved.efforts).toEqual(['off', 'high']);
    expect(state.resolved.defaultEffort).toBe('high');
    expect(state.efforts.map((option) => option.value)).toEqual(['off', 'high']);
    expect(state.modelKnown).toBe(false);
    expect(state.catalogKnown).toBe(true);
  });

  it('隐藏且无档位模型在 clear-when-no-efforts 下不清掉已存档位（与桌面一致）', () => {
    const hiddenNoEffortCatalog: RemoteEngineSettingsCatalog = {
      kimi: {
        models: [],
        defaultEfforts: [],
        visibility: {
          rows: [{ slug: 'kimi/no-effort', providerID: 'kimi', providerName: 'Kimi', label: 'no-effort' }],
        },
      },
    };
    const state = deriveEngineTargetModel({
      engine: 'kimi',
      target: { modelId: 'kimi/no-effort', effort: 'high' },
      catalog: hiddenNoEffortCatalog,
      locale: 'zh',
      unknownEffortPolicy: 'clear-when-no-efforts',
    });
    expect(state.modelKnown).toBe(false);
    expect(state.resolved.effectiveEffort).toBe('high');
  });

  it('合并 visibility.rows 后恢复隐藏模型的 efforts/defaultEffort/provider', () => {
    expect(mergeWireVisibilityModels([], catalog.kimi?.visibility?.rows)).toEqual([
      {
        value: 'kimi/k3',
        label: 'Kimi / k3',
        efforts: ['off', 'high'],
        defaultEffort: 'high',
        provider: 'kimi',
        providerLabel: 'Kimi',
      },
    ]);
  });

  it('合并保持 models 元数据优先，并保留 rows 未列出的 models', () => {
    const models = [
      { value: 'kimi/k3', label: 'Kimi / k3', efforts: [], defaultEffort: 'low', provider: 'kimi' },
      { value: 'kimi/extra', label: 'Kimi / extra', efforts: ['high'] },
    ];
    const merged = mergeWireVisibilityModels(models, catalog.kimi?.visibility?.rows);
    expect(merged[0]).toMatchObject({
      value: 'kimi/k3',
      label: 'Kimi / k3',
      efforts: [],
      defaultEffort: 'low',
    });
    expect(merged.some((option) => option.value === 'kimi/extra')).toBe(true);
  });

  it('合并后的隐藏行保留 wire 长名，modelOptionsFromWire 不重复截断 provider 前缀', () => {
    const merged = mergeWireVisibilityModels([], [
      { slug: 'kimi/k3', providerID: 'kimi', providerName: 'Kimi', label: 'Kimi / k3', efforts: ['high'] },
    ]);
    expect(merged[0]?.label).toBe('Kimi / Kimi / k3');
    expect(modelOptionsFromWire(merged)[0]?.label).toBe('Kimi / k3');
  });

  it('Antigravity 旧 variant 的当前值与引擎默认值归一为 canonical ID', () => {
    const state = deriveEngineTargetModel({
      engine: 'antigravity',
      target: { modelId: 'gemini-4-argon-high', effort: 'high' },
      catalog: {
        antigravity: {
          models: [{ value: 'gemini-4-argon', label: 'Gemini Argon', efforts: ['low', 'high'], defaultEffort: 'low' }],
          visibility: { rows: [{ slug: 'gemini-4-argon', providerID: '', providerName: '', label: 'Gemini Argon' }] },
        },
      },
      engineDefaults: { antigravity: { modelId: 'gemini-4-argon-low', effort: 'low' } },
      locale: 'zh',
    });
    expect(state.resolved.effectiveModelId).toBe('gemini-4-argon');
    expect(state.resolved.defaultModelId).toBe('gemini-4-argon');
    expect(state.models.map((model) => model.value)).toEqual(['gemini-4-argon']);
    expect(state.modelShortText).toBe('Gemini Argon');
    expect(state.resolved.effectiveEffort).toBe('high');
  });

  it('真实空目录段视为已就绪，降级段视为未就绪', () => {
    const emptyCatalog: RemoteEngineSettingsCatalog = {
      kimi: { models: [], defaultEfforts: [], visibility: { rows: [] } },
    };
    expect(deriveEngineTargetModel({ engine: 'kimi', catalog: emptyCatalog, locale: 'zh' }).catalogKnown).toBe(true);
    const degradedCatalog: RemoteEngineSettingsCatalog = {
      kimi: { models: [], defaultEfforts: [], modelsDegraded: true },
    };
    expect(deriveEngineTargetModel({ engine: 'kimi', catalog: degradedCatalog, locale: 'zh' }).catalogKnown).toBe(false);
  });
});
