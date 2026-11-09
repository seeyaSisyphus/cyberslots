/**
 * `engineModelCatalog` 的纯函数口径（引擎枚举 / claude 别名槽位 / 思考档）。
 *
 * 重点钉住 2026-11-05 的回归面：**claude 的 value 必须是别名槽位**
 * （default/sonnet/opus/haiku/fable/custom），实际模型名只进 label ——
 * CLI 的 `--model` 收别名，实际 id 带 `[1M]` 窗口标记，当 value 会破坏路由。
 */

import { describe, expect, it } from 'vitest';

import type { EngineConfigsSnapshot, KimiCatalogModel, KimiConfigModel } from './types';
import {
  claudeModelOptions,
  engineDefaultEfforts,
  engineModelDefault,
  engineModelEfforts,
  enumerateEngineModelOptions,
  modelDisplayLabel,
  type EngineModelSource,
} from './engineModelCatalog';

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

const source = (over: Partial<EngineModelSource> = {}): EngineModelSource => ({
  snap: null,
  ocCatalog: null,
  ompCatalog: null,
  dshCatalog: null,
  piModels: [],
  antigravityModels: [],
  qoderModels: [],
  settings: null,
  lang: 'zh',
  ...over,
});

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

describe('claudeModelOptions · 别名槽位 + 网关实际模型名', () => {
  const labels = {
    sonnet: 'wb/g:deepseek-flash',
    opus: 'k3.1-pro',
    haiku: 'wb/g:deepseek-flash',
    fable: 'k3.1-pro',
    custom: 'qoder/Ultimate',
  };

  it('配置了网关映射：value 仍是别名，label 显示实际模型名（含别名后缀）', () => {
    const opts = claudeModelOptions({ installed: true, modelLabels: labels }, 'zh');
    expect(opts.map((o) => o.value)).toEqual(['default', 'sonnet', 'opus', 'haiku', 'fable', 'custom']);
    expect(opts.find((o) => o.value === 'sonnet')?.label).toBe('wb/g:deepseek-flash（Sonnet）');
    expect(opts.find((o) => o.value === 'opus')?.label).toBe('k3.1-pro（Opus）');
    expect(opts.find((o) => o.value === 'custom')?.label).toBe('qoder/Ultimate（Custom）');
  });

  it('未配置映射：内置别名列表，不追加 custom', () => {
    const opts = claudeModelOptions({ installed: true }, 'zh');
    expect(opts.map((o) => o.value)).toEqual(['default', 'sonnet', 'opus', 'haiku', 'fable']);
    expect(opts[0]?.label).toBe('Default（跟随登录）');
    expect(opts[1]?.label).toBe('Claude Sonnet');
  });

  it('只有 custom 槽位映射（其余未映射）也追加 custom', () => {
    const opts = claudeModelOptions({ installed: true, modelLabels: { custom: 'qoder/Ultimate' } }, 'zh');
    expect(opts.at(-1)).toEqual({ value: 'custom', label: 'qoder/Ultimate（Custom）' });
  });

  it('英文界面走英文内置标签', () => {
    const opts = claudeModelOptions({ installed: true }, 'en');
    expect(opts[0]?.label).toBe('Default (follows login)');
    expect(opts[1]?.label).toBe('Claude Sonnet');
  });
});

describe('enumerateEngineModelOptions · claude 分支', () => {
  it('claude 列表走 claudeModelOptions（value=别名，label=实际模型名）', () => {
    const snap = {
      claude: { installed: true, modelLabels: { sonnet: 'wb/g:deepseek-flash' } },
    } as unknown as EngineConfigsSnapshot;
    const opts = enumerateEngineModelOptions('claude', source({ snap }));
    expect(opts.map((o) => o.value)).toEqual(['default', 'sonnet', 'opus', 'haiku', 'fable']);
    expect(opts.find((o) => o.value === 'sonnet')?.label).toBe('wb/g:deepseek-flash（Sonnet）');
  });
});

describe('engineDefaultEfforts · 手机端默认档位', () => {
  it('codex/omp/claude 有引擎级兜底；pi 与目录型引擎返回空', () => {
    expect(engineDefaultEfforts('codex')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(engineDefaultEfforts('omp')).toEqual(['off', 'auto']);
    expect(engineDefaultEfforts('claude')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(engineDefaultEfforts('pi')).toEqual([]);
    expect(engineDefaultEfforts('kimi')).toEqual([]);
    expect(engineDefaultEfforts('opencode')).toEqual([]);
    expect(engineDefaultEfforts('dsh')).toEqual([]);
  });
});

describe('engineModelEfforts · 模型级档位', () => {
  it('omp 非 reasoning 模型禁用档位；reasoning 模型 = off/auto + 目录档', () => {
    const src = source({
      ompCatalog: {
        models: [
          { slug: 'p/nr', provider: 'p', modelID: 'nr', reasoning: false },
          { slug: 'p/r', provider: 'p', modelID: 'r', reasoning: true, efforts: ['low', 'high'] },
        ],
      },
    });
    expect(engineModelEfforts('omp', 'p/nr', src)).toEqual([]);
    expect(engineModelEfforts('omp', 'p/r', src)).toEqual(['off', 'auto', 'low', 'high']);
    expect(engineModelEfforts('omp', 'p/missing', src)).toEqual(['off', 'auto']);
  });

  it('codex 目录缺条目回落引擎级档位', () => {
    const src = source({
      snap: { codex: { catalogModels: [] } } as unknown as EngineConfigsSnapshot,
    });
    expect(engineModelEfforts('codex', 'gpt-5', src)).toEqual(['low', 'medium', 'high', 'xhigh']);
  });
});

describe('engineModelDefault · 默认模型', () => {
  it('omp 隐藏首项后默认到下一可见项', () => {
    const src = source({
      settings: { ompHiddenModels: ['p/x'] } as never,
      ompCatalog: {
        models: [
          { slug: 'p/x', provider: 'p', modelID: 'x' },
          { slug: 'p/y', provider: 'p', modelID: 'y' },
        ],
      },
    });
    expect(engineModelDefault('omp', src)).toBe('p/y');
  });

  it('claude 默认槽位恒为 default', () => {
    expect(engineModelDefault('claude', source())).toBe('default');
  });

  it('未知引擎不落 opencode 目录（defaultModel 与 modelOptions 同口径返回空）', () => {
    const src = source({
      ocCatalog: {
        models: [{ slug: 'prov/x', providerID: 'prov', providerName: 'Prov', modelID: 'x' }],
        defaults: {},
      } as never,
    });
    // 目录非空时 opencode 自己仍取首项（证明上面的空不是假通过）。
    expect(engineModelDefault('opencode', src)).toBe('prov/x');
    expect(engineModelDefault('antigravity' as never, src)).toBe('');
  });
});

describe('qoder · 目录型引擎（ACP 探针）', () => {
  const qoderModels = [
    { slug: 'qoder/ultimate', displayName: 'Qoder Ultimate', efforts: ['low', 'high'], defaultEffort: 'high' },
    { slug: 'qoder/flash', displayName: 'Qoder Flash', efforts: [] },
  ];

  it('模型列表：短名取 displayName，无 provider 分组', () => {
    const opts = enumerateEngineModelOptions('qoder', source({ qoderModels }));
    expect(opts).toEqual([
      { value: 'qoder/ultimate', label: 'Qoder Ultimate' },
      { value: 'qoder/flash', label: 'Qoder Flash' },
    ]);
  });

  it('默认模型取目录首项；档位取模型声明；引擎级兜底为空（ACP 无 thought_level）', () => {
    const src = source({ qoderModels });
    expect(engineModelDefault('qoder', src)).toBe('qoder/ultimate');
    expect(engineModelEfforts('qoder', 'qoder/ultimate', src)).toEqual(['low', 'high']);
    expect(engineModelEfforts('qoder', 'qoder/flash', src)).toEqual([]);
    expect(engineDefaultEfforts('qoder')).toEqual([]);
  });

  it('展示名：目录命中用 displayName，缺条目去 provider 前缀', () => {
    expect(modelDisplayLabel('qoder', 'qoder/ultimate', { qoderModels, lang: 'zh' })).toBe('Qoder Ultimate');
    expect(modelDisplayLabel('qoder', 'qoder/unknown', { qoderModels, lang: 'zh' })).toBe('unknown');
  });
});
