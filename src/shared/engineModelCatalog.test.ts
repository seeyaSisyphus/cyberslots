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
  engineHasModelProvider,
  engineModelCatalogKnown,
  engineModelDefault,
  engineModelDefaultEffort,
  engineModelEfforts,
  engineModelProviderPrefixFallback,
  enumerateEngineModelOptions,
  modelDisplayLabel,
  resolveWireModelGroup,
  wireActiveModelHeading,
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

  it('pi 列表按 piHiddenModels 过滤，隐藏首项后默认到下一可见项', () => {
    const src = source({
      settings: { piHiddenModels: ['anthropic/claude-sonnet-4'] } as never,
      piModels: [
        { slug: 'anthropic/claude-sonnet-4', provider: 'anthropic', modelID: 'claude-sonnet-4', displayName: 'Claude Sonnet 4', efforts: ['off', 'max'] },
        { slug: 'deepseek/deepseek-reasoner', provider: 'deepseek', modelID: 'deepseek-reasoner', displayName: 'DeepSeek R1', efforts: ['off', 'high'] },
      ],
    });
    expect(enumerateEngineModelOptions('pi', src).map((o) => o.value)).toEqual(['deepseek/deepseek-reasoner']);
    expect(engineModelDefault('pi', src)).toBe('deepseek/deepseek-reasoner');
  });

  it('claude 默认槽位恒为 default', () => {
    expect(engineModelDefault('claude', source())).toBe('default');
  });

  it('codex 无 config.toml model 时优先目录 isDefault 条目，有显式 model 时以配置为准', () => {
    const officialSrc = source({
      snap: {
        codex: {
          catalogModels: [
            { slug: 'gpt-5.3-codex' },
            { slug: 'gpt-5.4', isDefault: true },
          ],
        },
      } as unknown as EngineConfigsSnapshot,
    });
    expect(engineModelDefault('codex', officialSrc)).toBe('gpt-5.4');

    const pinnedSrc = source({
      snap: {
        codex: {
          model: 'gpt-5.3-codex',
          catalogModels: [
            { slug: 'gpt-5.3-codex' },
            { slug: 'gpt-5.4', isDefault: true },
          ],
        },
      } as unknown as EngineConfigsSnapshot,
    });
    expect(engineModelDefault('codex', pinnedSrc)).toBe('gpt-5.3-codex');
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

  it('opencode 优先采纳 catalog.defaultModel（来自 opencode.json / /api/model/default），除非被隐藏过滤', () => {
    const ocCatalog = {
      models: [
        { slug: 'openrouter/stepfun/step-5', providerID: 'openrouter', providerName: 'OpenRouter', modelID: 'stepfun/step-5' },
        { slug: 'deepseek/deepseek-flash', providerID: 'deepseek', providerName: 'DeepSeek', modelID: 'deepseek-flash' },
      ],
      defaults: { deepseek: 'deepseek-flash' },
      defaultModel: 'deepseek/deepseek-flash',
    } as never;
    expect(engineModelDefault('opencode', source({ ocCatalog }))).toBe('deepseek/deepseek-flash');
    expect(
      engineModelDefault('opencode', source({ ocCatalog, settings: { opencodeHiddenModels: ['deepseek/deepseek-flash'] } as never })),
    ).toBe('openrouter/stepfun/step-5');
  });

  it('dsh 优先取 defaultSelection 对应 slug，不在目录时回退首项', () => {
    const dshCatalog = {
      models: [
        { slug: 'p/first', provider: 'p', model: 'first', efforts: ['off', 'high'] },
        { slug: 'deepseek-official/deepseek-chat', provider: 'deepseek-official', model: 'deepseek-chat', efforts: ['off', 'high', 'max'] },
      ],
      presets: [],
      defaultSelection: { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'high' },
    };
    expect(engineModelDefault('dsh', source({ dshCatalog }))).toBe('deepseek-official/deepseek-chat');
    expect(engineModelDefault('dsh', source({
      dshCatalog: { ...dshCatalog, defaultSelection: { provider: 'missing', model: 'x' } },
    }))).toBe('p/first');
  });
});

describe('engineModelDefaultEffort · 默认思考档位', () => {
  it('覆盖 codex / claude / omp / opencode / dsh / antigravity 各引擎策略', () => {
    const src = source({
      snap: {
        codex: {
          reasoningEffort: 'xhigh',
          catalogModels: [
            { slug: 'gpt-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
            { slug: 'o3', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
          ],
        },
        kimi: { providers: [] },
      } as unknown as EngineConfigsSnapshot,
      ompCatalog: {
        models: [
          { slug: 'p/nr', provider: 'p', modelID: 'nr', reasoning: false },
          { slug: 'p/r', provider: 'p', modelID: 'r', reasoning: true, efforts: ['low', 'high'] },
        ],
      },
      ocCatalog: {
        models: [
          { slug: 'prov/x', providerID: 'prov', providerName: 'Prov', modelID: 'x', efforts: ['low', 'high'], defaultEffort: 'high' },
          { slug: 'prov/no', providerID: 'prov', providerName: 'Prov', modelID: 'no' },
        ],
        defaults: {},
      },
      dshCatalog: {
        models: [
          { slug: 'deepseek-official/deepseek-chat', provider: 'deepseek-official', model: 'deepseek-chat', efforts: ['off', 'high', 'max'], defaultEffort: 'max' },
        ],
        presets: [],
        defaultSelection: { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'high' },
      },
      antigravityModels: [
        { slug: 'gemini-4-hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'xhigh' },
        { slug: 'gemini-plain', efforts: [] },
      ],
    });

    expect(engineModelDefaultEffort('codex', 'gpt-5.4', src)).toBe('xhigh');
    // codex reasoningEffort ('xhigh') 不在 o3 支持集内 → 回落 entry.defaultEffort ('high')
    expect(engineModelDefaultEffort('codex', 'o3', src)).toBe('high');
    expect(engineModelDefaultEffort('claude', 'default', src)).toBe('high');
    expect(engineModelDefaultEffort('omp', 'p/nr', src)).toBeUndefined();
    expect(engineModelDefaultEffort('omp', 'p/r', src)).toBe('high');
    expect(engineModelDefaultEffort('opencode', 'prov/x', src)).toBe('high');
    expect(engineModelDefaultEffort('opencode', 'prov/no', src)).toBeUndefined();
    expect(engineModelDefaultEffort('dsh', 'deepseek-official/deepseek-chat', src)).toBe('high');
    expect(engineModelDefaultEffort('antigravity', 'gemini-4-hydrogen-low', src)).toBe('xhigh');
    expect(engineModelDefaultEffort('antigravity', 'gemini-plain', src)).toBeUndefined();
  });
});

describe('engineModelCatalogKnown · 目录就绪判断', () => {
  it('claude 静态已知，其余引擎随各源就绪状态精确切换', () => {
    const empty = source();
    expect(engineModelCatalogKnown('claude', empty)).toBe(true);
    expect(engineModelCatalogKnown('codex', empty)).toBe(false);
    expect(engineModelCatalogKnown('kimi', empty)).toBe(false);
    expect(engineModelCatalogKnown('opencode', empty)).toBe(false);
    expect(engineModelCatalogKnown('omp', empty)).toBe(false);
    expect(engineModelCatalogKnown('dsh', empty)).toBe(false);
    expect(engineModelCatalogKnown('pi', empty)).toBe(false);
    expect(engineModelCatalogKnown('antigravity', empty)).toBe(false);

    const populated = source({
      snap: {
        codex: { catalogModels: [{ slug: 'gpt-5' }] },
        kimi: { providers: [{ id: 'p', models: [{ alias: 'k3', model: 'k3' }] }] },
      } as unknown as EngineConfigsSnapshot,
      ocCatalog: { models: [{ slug: 'p/m', providerID: 'p', providerName: 'P', modelID: 'm' }], defaults: {} },
      ompCatalog: { models: [{ slug: 'p/m', provider: 'p', modelID: 'm' }] },
      dshCatalog: { models: [{ slug: 'p/m', provider: 'p', model: 'm', efforts: [] }], presets: [] },
      piModels: [{ slug: 'p/m', provider: 'p', displayName: 'M' }] as never,
      antigravityModels: [{ slug: 'gemini', efforts: [] }],
    });
    expect(engineModelCatalogKnown('codex', populated)).toBe(true);
    expect(engineModelCatalogKnown('kimi', populated)).toBe(true);
    expect(engineModelCatalogKnown('opencode', populated)).toBe(true);
    expect(engineModelCatalogKnown('omp', populated)).toBe(true);
    expect(engineModelCatalogKnown('dsh', populated)).toBe(true);
    expect(engineModelCatalogKnown('pi', populated)).toBe(true);
    expect(engineModelCatalogKnown('antigravity', populated)).toBe(true);
  });
});

describe('engineHasModelProvider / engineModelProviderPrefixFallback', () => {
  it('★ 五大带 provider 维度的引擎判定准确；仅 kimi 不回落 slug 首段', () => {
    for (const engine of ['omp', 'opencode', 'dsh', 'pi'] as const) {
      expect(engineHasModelProvider(engine), engine).toBe(true);
      expect(engineModelProviderPrefixFallback(engine), engine).toBe(true);
    }
    expect(engineHasModelProvider('kimi')).toBe(true);
    expect(engineModelProviderPrefixFallback('kimi')).toBe(false);

    for (const engine of ['codex', 'claude', 'antigravity', undefined] as const) {
      expect(engineHasModelProvider(engine), String(engine)).toBe(false);
      expect(engineModelProviderPrefixFallback(engine), String(engine)).toBe(false);
    }
  });
});

describe('resolveWireModelGroup / wireActiveModelHeading', () => {
  it('★ omp / opencode / dsh / pi：优先静态品牌表，其次 wire providerNames，再回落 slug 首段', () => {
    expect(
      wireActiveModelHeading(
        'omp',
        'trae/minimax-m4',
        'MiniMax M4',
        { 'trae/minimax-m4': 'trae' },
        { trae: 'TRAEWORK' },
      ),
    ).toBe('Trae/MiniMax M4');
    expect(
      wireActiveModelHeading(
        'omp',
        'wb/glm-5.3',
        'GLM 5.3',
        { 'wb/glm-5.3': 'wb' },
        { wb: 'WorkBuddy' },
      ),
    ).toBe('WorkBuddy/GLM 5.3');
    expect(wireActiveModelHeading('omp', 'codebuddy/new-model', 'New Model')).toBe('CodeBuddy/New Model');
    expect(
      wireActiveModelHeading(
        'opencode',
        'wb/b',
        'Claude',
        { 'wb/b': 'wb' },
        { wb: 'WB Studio' },
      ),
    ).toBe('WB Studio/Claude');
    expect(wireActiveModelHeading('dsh', 'deepseek/deepseek-r1', 'DeepSeek R1')).toBe('DeepSeek/DeepSeek R1');
    expect(
      wireActiveModelHeading('pi', 'google-antigravity/claude-opus-4-6', 'Claude Opus 4.6'),
    ).toBe('Antigravity/Claude Opus 4.6');
  });

  it('★ 短名已带前缀（技术 id 或友好名，大小写不敏感）或与友好名同串时不重复拼', () => {
    expect(
      wireActiveModelHeading(
        'opencode',
        'wb/a',
        'WB Studio/gpt-5',
        { 'wb/a': 'wb' },
        { wb: 'WB Studio' },
      ),
    ).toBe('WB Studio/gpt-5');
    expect(
      wireActiveModelHeading(
        'opencode',
        'qoder/two',
        'qoder/ultimate',
        { 'qoder/two': 'qoder' },
        { qoder: 'Qoder Cloud' },
      ),
    ).toBe('qoder/ultimate');
    expect(
      wireActiveModelHeading('opencode', 'zen/one', 'Zen', { 'zen/one': 'zen' }, { zen: 'Zen' }),
    ).toBe('Zen');
  });

  it('★ kimi：providers 命中即补前缀；未知 `p2/ghost` 不回落 slug 首段', () => {
    expect(wireActiveModelHeading('kimi', 'kimi-k3', 'kimi-k3', { 'kimi-k3': 'kimi' })).toBe('Kimi/kimi-k3');
    expect(wireActiveModelHeading('kimi', 'GLM 5.3', 'GLM 5.3', { 'GLM 5.3': 'wb' }, { wb: 'WorkBuddy' })).toBe(
      'WorkBuddy/GLM 5.3',
    );
    expect(wireActiveModelHeading('kimi', 'p2/ghost', 'Ghost', { 'kimi-k3': 'kimi' })).toBe('Ghost');
    expect(resolveWireModelGroup('kimi', 'p2/ghost', { 'kimi-k3': 'kimi' })).toEqual({ group: '', groupLabel: '' });
  });

  it('★ 无 provider 维度引擎（codex / claude / antigravity）：带 `/` 也不分组不加前缀', () => {
    for (const engine of ['codex', 'claude', 'antigravity'] as const) {
      expect(resolveWireModelGroup(engine, 'vendor/model-x')).toEqual({ group: '', groupLabel: '' });
      expect(wireActiveModelHeading(engine, 'vendor/model-x', 'Model X')).toBe('Model X');
    }
    expect(wireActiveModelHeading('claude', 'sonnet', 'wb/g:deepseek-flash（Sonnet）')).toBe(
      'wb/g:deepseek-flash（Sonnet）',
    );
  });
});

