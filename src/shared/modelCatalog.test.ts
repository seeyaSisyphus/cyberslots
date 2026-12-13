/**
 * modelCatalog — 模型目录纯逻辑的「能红」单测（契约 203：每个分支出口一条，
 * 且实际改坏实现必红）。
 *
 * 钉住的六类判断：
 *  ① provider 分组键（权威表优先 / 前缀兜底 / **不改大小写**）；
 *  ② 展示名解析链（claude 正名 → labels → 别名守卫 → 去前缀 → 静态表）；
 *  ③ 分组归并与渲染序（首次出现序，键盘序与渲染序同源）；
 *  ④ 搜索匹配与阈值（阈值按**查询前**基数）；
 *  ⑤ 当前值兜底（哨兵恒在首位、已在列表时返回同一引用）；
 *  ⑥ 隐藏黑名单（引擎字段表 + 「当前值即使被隐藏也保留」）。
 */
import { describe, expect, it } from 'vitest';

import {
  HIDDEN_MODEL_FIELDS,
  MODEL_SEARCH_THRESHOLD,
  PROVIDER_DISPLAY_NAMES,
  applyHiddenModels,
  collectProviderNames,
  filterHiddenSlugs,
  filterModelOptions,
  flattenModelGroups,
  formatModelHeadingWithProvider,
  groupModelOptions,
  hiddenModelSlugs,
  modelDisplayLabel,
  modelOptionsFromWire,
  modelProviderLabel,
  modelProviderOf,
  modelVisibilitySpec,
  shouldShowModelSearch,
  stripProviderPrefix,
  withCurrent,
  type ModelOption,
} from './modelCatalog';
import type { AppSettings } from './types';

describe('modelProviderOf', () => {
  it('权威 provider 表优先于 id 前缀（kimi 别名可无 `/`）', () => {
    expect(modelProviderOf('GLM 5.3', { 'GLM 5.3': 'wb' })).toBe('wb');
    expect(modelProviderOf('kimi/k3.1-pro', { 'kimi/k3.1-pro': 'moonshot' })).toBe('moonshot');
  });

  it('缺表项回落首个 `/` 之前；无斜杠 / 空 provider 不分组', () => {
    expect(modelProviderOf('wb/g:deepseek-flash')).toBe('wb');
    expect(modelProviderOf('google-antigravity/claude-opus-4-6')).toBe('google-antigravity');
    expect(modelProviderOf('sonnet')).toBe('');
    expect(modelProviderOf('/leading')).toBe('');
    expect(modelProviderOf('trailing/')).toBe('trailing');
  });

  it('★ 不改大小写（目录原值即真值，两端必须同形）', () => {
    expect(modelProviderOf('WB/x')).toBe('WB');
  });
});

describe('modelProviderLabel', () => {
  it('★ 静态品牌表 → 注入表 → 原值 三级回落（品牌名优先于引擎原始 providerName）', () => {
    expect(modelProviderLabel('google', { google: 'Google AI Studio' })).toBe('Google AI Studio');
    expect(modelProviderLabel('trae')).toBe('Trae');
    // omp 实测：目录 providerName 是 `TRAEWORK`，人工收敛的品牌名必须优先。
    expect(modelProviderLabel('trae', { trae: 'TRAEWORK' })).toBe('Trae');
    // 静态表未收录 → 用注入表（opencode 的 providerName）
    expect(modelProviderLabel('qoder', { qoder: 'QODER' })).toBe('QODER');
    expect(modelProviderLabel('wb')).toBe('wb');
    expect(modelProviderLabel('')).toBe('');
    expect(PROVIDER_DISPLAY_NAMES.trae).toBe('Trae');
  });
});

describe('stripProviderPrefix', () => {
  it('多候选前缀、大小写不敏感；不匹配原样返回', () => {
    expect(stripProviderPrefix('Trae / X', ['trae'])).toBe('X');
    expect(stripProviderPrefix('Google AI Studio / X', ['google', 'Google AI Studio'])).toBe('X');
    expect(stripProviderPrefix('X', ['trae', undefined, null])).toBe('X');
    // 退化形态（provider / provider）不剥成空串
    expect(stripProviderPrefix('wb / ', ['wb'])).toBe('wb / ');
  });
});

describe('modelDisplayLabel', () => {
  it('claude 网关映射 + short（契约 171/260）', () => {
    const src = { claudeAliases: { sonnet: 'deepseek-chat' }, lang: 'zh' as const };
    expect(modelDisplayLabel('sonnet', src)).toBe('deepseek-chat（Sonnet）');
    expect(modelDisplayLabel('sonnet', src, { short: true })).toBe('deepseek-chat');
    // 无映射回落内置友好名；default 中英分流
    expect(modelDisplayLabel('sonnet', { claudeAliases: {}, lang: 'zh' })).toBe('Claude Sonnet');
    expect(modelDisplayLabel('default', { claudeAliases: {}, lang: 'en' })).toBe('Default (follows login)');
  });

  it('labels 优先；kimi 别名守卫（展示名 == 上游 id 时用别名）', () => {
    expect(modelDisplayLabel('x', { labels: { x: 'Nice Name' }, lang: 'zh' })).toBe('Nice Name');
    expect(
      modelDisplayLabel('GLM 5.3', {
        labels: { 'GLM 5.3': 'glm-5.3' },
        aliasGuard: { 'GLM 5.3': 'glm-5.3' },
        lang: 'zh',
      }),
    ).toBe('GLM 5.3');
  });

  it('去前缀兜底；stripPrefix=false 时不剥；静态表命中；缺省原 id', () => {
    expect(modelDisplayLabel('wb/x', { labels: {}, lang: 'zh' })).toBe('x');
    expect(modelDisplayLabel('kimi/k3', { labels: {}, stripPrefix: false, lang: 'zh' })).toBe('kimi/k3');
    expect(
      modelDisplayLabel('claude-sonnet-4-6', {
        labels: {},
        staticLabels: { 'claude-sonnet-4-6': 'Claude Sonnet 4.6 (Thinking)' },
        lang: 'zh',
      }),
    ).toBe('Claude Sonnet 4.6 (Thinking)');
    expect(modelDisplayLabel('', { lang: 'zh' })).toBe('');
  });
});

describe('groupModelOptions / flattenModelGroups', () => {
  const items: ModelOption[] = [
    { value: 'b/1', label: 'B1', group: 'b', groupLabel: 'Bee' },
    { value: 'a/1', label: 'A1', group: 'a' },
    { value: 'b/2', label: 'B2', group: 'b' },
    { value: 'inherit', label: '不覆盖' },
  ];

  it('★ 首次出现序（不排序）；groupLabel 缺省回落 group；空 group 保留为不分组块', () => {
    const groups = groupModelOptions(items);
    expect(groups.map((g) => g.group)).toEqual(['b', 'a', '']);
    expect(groups[0]?.groupLabel).toBe('Bee');
    expect(groups[1]?.groupLabel).toBe('a');
    expect(groups[0]?.items.map((i) => i.value)).toEqual(['b/1', 'b/2']);
  });

  it('★ flatten == 渲染序（键盘下标必须与渲染同源，分组会重排）', () => {
    expect(flattenModelGroups(groupModelOptions(items)).map((i) => i.value)).toEqual([
      'b/1',
      'b/2',
      'a/1',
      'inherit',
    ]);
  });
});

describe('filterModelOptions', () => {
  it('value / label / groupLabel 三字段命中；空 query 全返回', () => {
    const items: ModelOption[] = [
      { value: 'wb/deepseek', label: 'DeepSeek Flash', group: 'wb', groupLabel: 'WB Studio' },
      { value: 'trae/x', label: 'X', group: 'trae', groupLabel: 'Trae' },
    ];
    expect(filterModelOptions(items, 'deep').map((i) => i.value)).toEqual(['wb/deepseek']);
    expect(filterModelOptions(items, 'studio').map((i) => i.value)).toEqual(['wb/deepseek']);
    expect(filterModelOptions(items, 'TRAE').map((i) => i.value)).toEqual(['trae/x']);
    expect(filterModelOptions(items, '   ')).toHaveLength(2);
  });
});

describe('shouldShowModelSearch', () => {
  it('阈值 8：8 不显示、9 显示', () => {
    expect(MODEL_SEARCH_THRESHOLD).toBe(8);
    expect(shouldShowModelSearch(8)).toBe(false);
    expect(shouldShowModelSearch(9)).toBe(true);
  });
});

describe('withCurrent', () => {
  const make = (v: string): ModelOption => ({ value: v, label: `当前 ${v}` });

  it('★ 首项是哨兵 → 插在下标 1；否则插下标 0', () => {
    const withSentinel: ModelOption[] = [{ value: '', label: '跟随引擎默认' }, { value: 'a', label: 'A' }];
    expect(withCurrent(withSentinel, 'ghost', make).map((o) => o.value)).toEqual(['', 'ghost', 'a']);
    const noSentinel: ModelOption[] = [{ value: 'a', label: 'A' }];
    expect(withCurrent(noSentinel, 'ghost', make).map((o) => o.value)).toEqual(['ghost', 'a']);
  });

  it('已在列表 / 空 current → 同一引用（不新建数组）', () => {
    const opts: ModelOption[] = [{ value: 'a', label: 'A' }];
    expect(withCurrent(opts, 'a', make)).toBe(opts);
    expect(withCurrent(opts, undefined, make)).toBe(opts);
    expect(withCurrent(opts, '', make)).toBe(opts);
  });
});

describe('隐藏黑名单', () => {
  const settings = {
    opencodeHiddenModels: ['oc/hidden'],
    ompHiddenModels: ['omp/hidden'],
    piHiddenModels: ['pi/hidden'],
  } as unknown as AppSettings;

  it('引擎 → 字段表命中；未知/缺设置 → []', () => {
    expect(HIDDEN_MODEL_FIELDS.opencode).toBe('opencodeHiddenModels');
    expect(HIDDEN_MODEL_FIELDS.pi).toBe('piHiddenModels');
    expect(hiddenModelSlugs(settings, 'opencode')).toEqual(['oc/hidden']);
    expect(hiddenModelSlugs(settings, 'omp')).toEqual(['omp/hidden']);
    expect(hiddenModelSlugs(settings, 'pi')).toEqual(['pi/hidden']);
    expect(modelVisibilitySpec('pi')).toEqual({
      field: 'piHiddenModels',
      deltaField: 'piHiddenModelsDelta',
      hintKey: 'piHideHint',
    });
    expect(hiddenModelSlugs(settings, 'codex')).toEqual([]);
    expect(hiddenModelSlugs(null, 'omp')).toEqual([]);
    expect(hiddenModelSlugs(settings, undefined)).toEqual([]);
  });

  it('★ 当前值即使被隐藏也保留（否则用户改不回去）', () => {
    expect(filterHiddenSlugs(['a', 'b'], ['a'])).toEqual(['b']);
    expect(filterHiddenSlugs(['a', 'b'], ['a'], 'a')).toEqual(['a', 'b']);
    expect(filterHiddenSlugs(['a'], [])).toEqual(['a']);
    const opts: ModelOption[] = [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
    ];
    expect(applyHiddenModels(opts, ['a']).map((o) => o.value)).toEqual(['b']);
    expect(applyHiddenModels(opts, ['a'], 'a').map((o) => o.value)).toEqual(['a', 'b']);
    expect(applyHiddenModels(opts, [])).toBe(opts);
  });
});

describe('modelOptionsFromWire', () => {
  const wire = [
    { value: 'qoder/cantus-400k', label: 'qoder / Cantus 400K', provider: 'qoder', providerLabel: 'qoder' },
    { value: 'wb/g:deepseek-flash', label: 'wb / wb/g:deepseek-flash', provider: 'wb', providerLabel: 'WB' },
  ];

  it('★ 长名剥成短名 + 组头友好名（图一 → 图二的机械修复）', () => {
    const out = modelOptionsFromWire(wire);
    expect(out.map((o) => o.label)).toEqual(['Cantus 400K', 'wb/g:deepseek-flash']);
    expect(out.map((o) => o.group)).toEqual(['qoder', 'wb']);
    expect(out.map((o) => o.groupLabel)).toEqual(['qoder', 'WB']);
  });

  it('无 provider 字段时回落 slug 前缀；隐藏过滤 + 当前值兜底', () => {
    const out = modelOptionsFromWire(
      [
        { value: 'a/one', label: 'a / One' },
        { value: 'a/two', label: 'a / Two' },
      ],
      { hidden: ['a/one'], current: 'a/one', labelFor: (v) => `隐藏的 ${v}` },
    );
    expect(out.map((o) => o.value)).toEqual(['a/one', 'a/two']);
    expect(out[0]?.group).toBe('a');
  });

  it('★ 哨兵在首位时当前值落到其后；无哨兵时落到首位', () => {
    const withSentinel = modelOptionsFromWire(
      [
        { value: '', label: '跟随引擎默认' },
        { value: 'a/one', label: 'a / One' },
      ],
      { current: 'ghost', labelFor: (v) => v },
    );
    expect(withSentinel.map((o) => o.value)).toEqual(['', 'ghost', 'a/one']);
    const noSentinel = modelOptionsFromWire([{ value: 'a/one', label: 'a / One' }], {
      current: 'ghost',
      labelFor: (v) => v,
    });
    expect(noSentinel.map((o) => o.value)).toEqual(['ghost', 'a/one']);
  });
});

describe('collectProviderNames / formatModelHeadingWithProvider', () => {
  it('★ 同 provider 多条目 providerName 不一致时取首条；缺 providerName 回落 providerID', () => {
    expect(
      collectProviderNames([
        { providerID: 'wb', providerName: 'WB Studio' },
        { providerID: 'wb', providerName: 'WB Alt' },
        { providerID: 'plain' },
      ]),
    ).toEqual({ wb: 'WB Studio', plain: 'plain' });
  });

  it('★ formatModelHeadingWithProvider：按双端同一口径补前缀并去重', () => {
    expect(formatModelHeadingWithProvider('MiniMax M4', 'trae', 'Trae')).toBe('Trae/MiniMax M4');
    expect(formatModelHeadingWithProvider('MiniMax M4', 'trae')).toBe('trae/MiniMax M4');
    expect(formatModelHeadingWithProvider('WB Studio/gpt-5', 'wb', 'WB Studio')).toBe('WB Studio/gpt-5');
    expect(formatModelHeadingWithProvider('wb studio/gpt-5', 'wb', 'WB Studio')).toBe('wb studio/gpt-5');
    expect(formatModelHeadingWithProvider('qoder/ultimate', 'qoder', 'Qoder Cloud')).toBe('qoder/ultimate');
    expect(formatModelHeadingWithProvider('Zen', 'zen', 'Zen')).toBe('Zen');
    expect(formatModelHeadingWithProvider('zen', 'zen', 'Zen')).toBe('zen');
    expect(formatModelHeadingWithProvider('Model X', '', 'Ignored')).toBe('Model X');
    expect(formatModelHeadingWithProvider('Model X', undefined, 'Ignored')).toBe('Model X');
    expect(formatModelHeadingWithProvider('', 'trae', 'Trae')).toBe('');
  });
});
