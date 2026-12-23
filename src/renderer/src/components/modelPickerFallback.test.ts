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

  it('默认模型被隐藏时采用可见 isDefault，目录缺少当前模型时保留幽灵行', () => {
    const res = modelPickerFallback({
      engine: 'codex',
      current: 'removed-model',
      runtimeAvailable: [],
      codexSlugs: ['pm1', 'pm2', 'top'],
      codexCatalog: [{ slug: 'pm1' }, { slug: 'pm2' }, { slug: 'top', isDefault: true }],
      codexDefaultModel: 'pm1',
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: ['pm1'],
    });
    expect(res.available).toEqual(['removed-model', 'pm2', 'top']);
    expect(res.active).toBe('removed-model');
    const emptyCurrent = modelPickerFallback({
      engine: 'codex', current: '', runtimeAvailable: [], codexSlugs: ['pm1', 'pm2', 'top'],
      codexCatalog: [{ slug: 'pm1' }, { slug: 'pm2' }, { slug: 'top', isDefault: true }], codexDefaultModel: 'pm1',
      ompCatalog: null, opencodeCatalog: null, piModels: [], antigravityModels: [], hidden: ['pm1'],
    });
    expect(emptyCurrent.active).toBe('top');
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

describe('modelPickerFallback — currentFallbackOnly 来源判定', () => {
  it('Claude 只有 current 兜底时才为 true', () => {
    const res = modelPickerFallback({
      engine: 'claude',
      current: 'sonnet',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(res.available).toEqual(['sonnet']);
    expect(res.currentFallbackOnly).toBe(true);
  });

  it('Pi 真实静态目录即使只有一项也不是 current 兜底', () => {
    const res = modelPickerFallback({
      engine: 'pi',
      current: 'anthropic/faux-chat',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [{ slug: 'anthropic/faux-chat', provider: 'anthropic', modelID: 'faux-chat', efforts: [] }],
      antigravityModels: [],
      hidden: [],
    });
    expect(res.available).toEqual(['anthropic/faux-chat']);
    expect(res.currentFallbackOnly).toBe(false);
  });

  it('静态目录经隐藏过滤只剩 current 一项仍不冒充启动兜底', () => {
    const res = modelPickerFallback({
      engine: 'codex',
      current: 'gpt-5.3-codex',
      runtimeAvailable: [],
      codexSlugs: ['gpt-5.3-codex', 'gpt-5.4'],
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: ['gpt-5.4'],
    });
    expect(res.available).toEqual(['gpt-5.3-codex']);
    expect(res.currentFallbackOnly).toBe(false);
  });

  it('OMP 静态目录不冒充会话运行时候选，仍等待 models.update', () => {
    const res = modelPickerFallback({
      engine: 'omp',
      current: 'trae/glm-5.3',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: { models: [{ slug: 'trae/glm-5.3', provider: 'trae', modelID: 'glm-5.3' }] },
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(res.currentFallbackOnly).toBe(true);
  });

  it('DSH 静态目录与 OpenCode 同口径：空目录时为 currentFallbackOnly，有目录时作为候选兜底', () => {
    const empty = modelPickerFallback({
      engine: 'dsh',
      current: 'deepseek/chat',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      dshCatalog: { models: [], presets: [] },
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(empty.available).toEqual(['deepseek/chat']);
    expect(empty.currentFallbackOnly).toBe(true);

    const loaded = modelPickerFallback({
      engine: 'dsh',
      current: '',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      dshCatalog: {
        models: [
          { slug: 'deepseek/chat', provider: 'deepseek', model: 'chat' },
          { slug: 'deepseek/reasoner', provider: 'deepseek', model: 'reasoner' },
        ],
        presets: [],
        defaultSelection: { provider: 'deepseek', model: 'reasoner' },
      },
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(loaded.available).toEqual(['deepseek/chat', 'deepseek/reasoner']);
    expect(loaded.active).toBe('deepseek/reasoner');
    expect(loaded.currentFallbackOnly).toBe(false);
  });

  it('DSH 空目录且 current 为空时不合成兜底候选，非空目录未包含 current 时仍保留 current', () => {
    const empty = modelPickerFallback({
      engine: 'dsh',
      current: '',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      dshCatalog: { models: [], presets: [] },
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(empty.available).toEqual([]);
    expect(empty.currentFallbackOnly).toBe(true);

    const unlisted = modelPickerFallback({
      engine: 'dsh',
      current: 'custom/model',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      dshCatalog: {
        models: [{ slug: 'deepseek/chat', provider: 'deepseek', model: 'chat' }],
        presets: [],
      },
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(unlisted.available).toEqual(['custom/model', 'deepseek/chat']);
    expect(unlisted.currentFallbackOnly).toBe(false);
  });

  it('Claude / OpenCode / Antigravity / Kimi 空目录与已加载目录的 currentFallbackOnly 判定', () => {
    const claudeEmpty = modelPickerFallback({
      engine: 'claude',
      current: '',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(claudeEmpty.available).toEqual([]);
    expect(claudeEmpty.currentFallbackOnly).toBe(true);

    const ocEmpty = modelPickerFallback({
      engine: 'opencode',
      current: 'zen/glm-5',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(ocEmpty.currentFallbackOnly).toBe(true);

    const ocLoaded = modelPickerFallback({
      engine: 'opencode',
      current: 'zen/glm-5',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: {
        models: [{ slug: 'zen/glm-5', providerID: 'zen', providerName: 'Zen', modelID: 'glm-5' }],
        defaults: {},
      },
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(ocLoaded.currentFallbackOnly).toBe(false);

    const agyEmpty = modelPickerFallback({
      engine: 'antigravity',
      current: 'gemini-3-pro',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(agyEmpty.currentFallbackOnly).toBe(true);

    const agyLoaded = modelPickerFallback({
      engine: 'antigravity',
      current: 'gemini-3-pro',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [{ slug: 'gemini-3-pro', displayName: 'Gemini 3 Pro', efforts: [] }],
      hidden: [],
    });
    expect(agyLoaded.currentFallbackOnly).toBe(false);

    const kimiEmpty = modelPickerFallback({
      engine: 'kimi',
      current: 'kimi-k2',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(kimiEmpty.currentFallbackOnly).toBe(true);

    const kimiRuntime = modelPickerFallback({
      engine: 'kimi',
      current: 'kimi-k2',
      runtimeAvailable: ['kimi-k2'],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(kimiRuntime.currentFallbackOnly).toBe(false);
  });

  it('OMP 含运行时扩展 provider 时并入候选且 currentFallbackOnly 为 false', () => {
    const res = modelPickerFallback({
      engine: 'omp',
      current: 'trae/glm-5.3',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: {
        models: [
          { slug: 'trae/glm-5.3', provider: 'trae', modelID: 'glm-5.3' },
          { slug: 'codebuddy/m1', provider: 'codebuddy', modelID: 'm1' },
        ],
      },
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(res.available).toEqual(['trae/glm-5.3', 'codebuddy/m1']);
    expect(res.currentFallbackOnly).toBe(false);
  });
});
