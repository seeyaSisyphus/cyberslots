/**
 * @vitest-environment jsdom
 *
 * modelPickerFallback — Codex 官方订阅无 config.toml 懒启动时遵循目录 `isDefault`（P2-1）。
 */
import { describe, expect, it } from 'vitest';

import { modelPickerFallback } from './modelPickerFallback';

describe('modelPickerFallback — Codex 默认模型回落', () => {
  it('未启动会话（current 为空）优先采用 codexDefaultModel（config.toml model 或目录 isDefault），而非盲取 available[0]', () => {
    const res = modelPickerFallback({
      engine: 'codex',
      current: '',
      runtimeAvailable: [],
      codexSlugs: ['gpt-5.3-codex', 'gpt-5.4'],
      codexDefaultModel: 'gpt-5.4',
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(res.available).toEqual(['gpt-5.3-codex', 'gpt-5.4']);
    expect(res.active).toBe('gpt-5.4');
  });

  it('已显式选定 current 时优先返回 current，不被 codexDefaultModel 覆盖', () => {
    const res = modelPickerFallback({
      engine: 'codex',
      current: 'gpt-5.3-codex',
      runtimeAvailable: [],
      codexSlugs: ['gpt-5.3-codex', 'gpt-5.4'],
      codexDefaultModel: 'gpt-5.4',
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(res.active).toBe('gpt-5.3-codex');
  });
});
