// @vitest-environment jsdom
/**
 * `modelDisplayLabel` 的 **kimi 分支**（KAP 目录展示名）。
 *
 * 引擎 wire 的 `display_name` 语义是 `displayName ?? name ?? id`（catalog.ts 核实，
 * displayName 来自 config.toml 的同名字段）。所以：
 *   · 用户写了 `display_name = "K3"` 的条目 → 直接用它（`kimi/k3` → 「K3」）；
 *   · 用户没写、引擎回落到**上游模型 id** 的条目（`Kimi K3` → `kimi-k3-1`）→
 *     别名才是用户选定的名字，必须挡住回落值，否则界面会把用户亲手写的
 *     「Kimi K3」改显示成「kimi-k3-1」。
 * 判据 = 展示名与该别名的上游模型 id（config `model` 键）相同。
 */

import { describe, expect, it } from 'vitest';

import type { KimiCatalogModel, KimiConfigModel } from '@shared/types';

import { modelDisplayLabel } from './modelCatalogs';

const catalog: KimiCatalogModel[] = [
  { model: 'kimi/k3', displayName: 'K3' },
  { model: 'Kimi K3', displayName: 'kimi-k3-1' },
  { model: 'MiniMax-M3', displayName: 'MiniMax-M3' },
];

const configs: KimiConfigModel[] = [
  // 用户写了 display_name → 目录值与上游 id 不同。
  { alias: 'kimi/k3', model: 'k3' },
  // 用户没写 display_name → 目录值回落到上游 id。
  { alias: 'Kimi K3', model: 'kimi-k3-1' },
];

const label = (id: string): string =>
  modelDisplayLabel('kimi', id, { kimiCatalog: catalog, kimiModels: configs, lang: 'zh' });

describe('modelDisplayLabel · kimi 目录展示名', () => {
  it('目录有展示名且非回落态 → 用引擎展示名（kimi/k3 → K3）', () => {
    expect(label('kimi/k3')).toBe('K3');
  });

  it('目录值是「回落成上游模型 id」→ 保留用户别名（Kimi K3，不被改成 kimi-k3-1）', () => {
    expect(label('Kimi K3')).toBe('Kimi K3');
  });

  it('config 无该条目（provider 原生模型）→ 用引擎展示名', () => {
    expect(label('MiniMax-M3')).toBe('MiniMax-M3');
  });

  it('目录缺条目 → 原样返回 id，不做去前缀（kimi 的 id 是真实模型键）', () => {
    expect(label('wb/g:deepseek-flash')).toBe('wb/g:deepseek-flash');
  });
});

describe('modelDisplayLabel · pi 目录展示名', () => {
  it('目录命中显示 displayName；缺条目去 provider 前缀（与 omp/opencode 同款兜底）', () => {
    const piModels = [
      { slug: 'anthropic/claude-sonnet-4', provider: 'anthropic', modelID: 'claude-sonnet-4', displayName: 'Claude Sonnet 4', efforts: ['off', 'max'], defaultEffort: 'max' },
    ];
    expect(modelDisplayLabel('pi', 'anthropic/claude-sonnet-4', { piModels, lang: 'zh' })).toBe('Claude Sonnet 4');
    expect(modelDisplayLabel('pi', 'anthropic/unknown', { piModels, lang: 'zh' })).toBe('unknown');
    expect(modelDisplayLabel('pi', 'anthropic/claude-sonnet-4', { lang: 'zh' })).toBe('claude-sonnet-4');
  });

  it('同 slug 冲突：按引擎先分派，Pi 展示名不被 Codex 目录抢先命中', () => {
    const codexCatalog = [{ slug: 'codex/gpt-5', displayName: 'Codex GPT-5', contextWindow: 128_000 }];
    const piModels = [
      { slug: 'codex/gpt-5', provider: 'codex', modelID: 'gpt-5', displayName: 'Pi GPT-5', efforts: ['off', 'max'], defaultEffort: 'max' },
    ];
    expect(modelDisplayLabel('pi', 'codex/gpt-5', { piModels, codexCatalog, lang: 'zh' })).toBe('Pi GPT-5');
    // codex 自己仍走 codex 目录。
    expect(modelDisplayLabel('codex', 'codex/gpt-5', { codexCatalog, lang: 'zh' })).toBe('Codex GPT-5');
    // Pi 目录缺条目时才去前缀，不落 codex 展示名。
    expect(modelDisplayLabel('pi', 'codex/gpt-5', { codexCatalog, lang: 'zh' })).toBe('gpt-5');
  });
});
