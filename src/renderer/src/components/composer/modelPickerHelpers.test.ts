/**
 * modelPickerHelpers — slug → provider 分组解析与选择器「当前模型」标题的纯函数契约。
 *
 * 钉住四条用户可见口径：
 *  ① 多 provider 引擎（目录自带 provider 维度）标题恒为 `<provider 友好名>/<短名>`，
 *     不随可见集 / 隐藏黑名单抖动；无 provider 维度引擎（codex / claude / antigravity）不加；
 *  ② 短名已带 provider 前缀（大小写不敏感，认技术 id 与友好名两个候选）或与友好名同字符串时不重复拼；
 *  ③ 组头按 provider 统一（首条为准），同 provider 多条目 `providerName` 不一致也不分裂；
 *  ④ 目录缺当前 slug 时回落 slug 首段（仅 omp / opencode / dsh / pi，kimi 不回落）。
 */
import { describe, expect, it } from 'vitest';

import type { KimiCatalogModel, OmpCatalog, OpencodeCatalog } from '@shared/types';

import { activeModelHeading, buildModelChoices, createModelGroupResolver, type ModelGroupSource } from './modelPickerHelpers';

const src = (over: Partial<ModelGroupSource> = {}): ModelGroupSource => ({
  engine: undefined,
  piCatalogEngine: false,
  codexCatalog: [],
  ompCatalog: null,
  opencodeCatalog: null,
  dshCatalog: null,
  piModels: [],
  kimiCatalog: undefined,
  ...over,
});

const OMP: OmpCatalog = {
  models: [
    { slug: 'trae/minimax-m4', provider: 'trae', providerName: 'TRAEWORK', modelID: 'minimax-m4', displayName: 'MiniMax M4' },
    { slug: 'qoder/ultimate', provider: 'qoder', providerName: 'QODER', modelID: 'ultimate', displayName: 'Ultimate' },
  ],
};
const OC: OpencodeCatalog = {
  models: [
    // 友好名与技术 id **实质不同**（非大小写变体）：去重必须同时认两个候选，否则拼出 `WB Studio/WB Studio/…`。
    { slug: 'wb/a', providerID: 'wb', providerName: 'WB Studio', modelID: 'a', displayName: 'WB Studio/gpt-5' },
    { slug: 'wb/b', providerID: 'wb', providerName: 'WB Alt', modelID: 'b', displayName: 'Claude' },
    // 短名带的是技术 id 前缀，友好名另一回事：去重同样要拦住，否则拼出 `Qoder Cloud/qoder/ultimate`。
    { slug: 'qoder/two', providerID: 'qoder', providerName: 'Qoder Cloud', modelID: 'two', displayName: 'qoder/ultimate' },
    { slug: 'zen/one', providerID: 'zen', providerName: 'Zen', modelID: 'one', displayName: 'Zen' },
  ],
  defaults: {},
};

describe('activeModelHeading — 前缀口径', () => {
  it('★ omp：静态品牌表优先于目录 providerName（trae → Trae）', () => {
    expect(activeModelHeading(src({ engine: 'omp', ompCatalog: OMP }), 'trae/minimax-m4', 'MiniMax M4')).toBe(
      'Trae/MiniMax M4',
    );
  });

  it('★ 短名已带 provider 前缀：技术 id 与友好名两个候选都认，且大小写不敏感', () => {
    const s = src({ engine: 'opencode', opencodeCatalog: OC });
    // 友好名前缀（与技术 id 实质不同）+ 大小写变体。
    expect(activeModelHeading(s, 'wb/a', 'WB Studio/gpt-5')).toBe('WB Studio/gpt-5');
    expect(activeModelHeading(s, 'wb/a', 'wb studio/gpt-5')).toBe('wb studio/gpt-5');
    // 技术 id 前缀（与友好名实质不同）。
    expect(activeModelHeading(s, 'qoder/two', 'qoder/ultimate')).toBe('qoder/ultimate');
    // 只认其中一个候选就会拼出 `Trae/trae/foo` / `Trae/Trae/foo`。
    expect(activeModelHeading(src({ engine: 'omp', ompCatalog: OMP }), 'trae/minimax-m4', 'trae/minimax-m4')).toBe(
      'trae/minimax-m4',
    );
    expect(activeModelHeading(src({ engine: 'omp', ompCatalog: OMP }), 'trae/minimax-m4', 'Trae/minimax-m4')).toBe(
      'Trae/minimax-m4',
    );
  });

  it('★ 短名与 provider 友好名同字符串（含大小写不同）→ 不拼 `Zen/Zen`', () => {
    const s = src({ engine: 'opencode', opencodeCatalog: OC });
    expect(activeModelHeading(s, 'zen/one', 'Zen')).toBe('Zen');
    expect(activeModelHeading(s, 'zen/one', 'zen')).toBe('zen');
  });

  it('★ 目录缺当前 slug：omp 回落 slug 首段；kimi 不回落（model 键本身即真值）', () => {
    expect(activeModelHeading(src({ engine: 'omp', ompCatalog: OMP }), 'codebuddy/new-model', 'New Model')).toBe(
      'CodeBuddy/New Model',
    );
    const kimiCatalog: KimiCatalogModel[] = [{ model: 'kimi-k3', provider: 'kimi' }] as KimiCatalogModel[];
    const kimi = src({ engine: 'kimi', kimiCatalog });
    expect(activeModelHeading(kimi, 'kimi-k3', 'kimi-k3')).toBe('Kimi/kimi-k3');
    expect(activeModelHeading(kimi, 'p2/ghost', 'Ghost')).toBe('Ghost');
  });

  it('★ 无 provider 维度引擎（codex / claude / antigravity）：带 `/` 的 slug 不加前缀', () => {
    for (const engine of ['codex', 'claude', 'antigravity'] as const) {
      expect(activeModelHeading(src({ engine }), 'vendor/model-x', 'Model X')).toBe('Model X');
    }
    expect(activeModelHeading(src({ engine: 'claude' }), 'sonnet', 'wb/g:deepseek-flash（Sonnet）')).toBe(
      'wb/g:deepseek-flash（Sonnet）',
    );
  });

  it('activeId 或 label 为空 → 原样返回', () => {
    const s = src({ engine: 'omp', ompCatalog: OMP });
    expect(activeModelHeading(s, '', 'MiniMax M4')).toBe('MiniMax M4');
    expect(activeModelHeading(s, 'trae/minimax-m4', '')).toBe('');
  });
});

describe('createModelGroupResolver — 组头口径', () => {
  it('★ opencode：组头按 provider 统一（首条为准），同 provider 多条目 providerName 不一致也不分裂', () => {
    const groupOf = createModelGroupResolver(src({ engine: 'opencode', opencodeCatalog: OC }));
    expect(groupOf('wb/a')).toEqual({ group: 'wb', groupLabel: 'WB Studio' });
    expect(groupOf('wb/b')).toEqual({ group: 'wb', groupLabel: 'WB Studio' });
    expect(groupOf('zen/one')).toEqual({ group: 'zen', groupLabel: 'Zen' });
  });

  it('★ 同 slug 重复条目：provider 取首条为准', () => {
    const groupOf = createModelGroupResolver(
      src({
        engine: 'omp',
        ompCatalog: {
          models: [
            { slug: 'dup/x', provider: 'alpha', modelID: 'x' },
            { slug: 'dup/x', provider: 'beta', modelID: 'x' },
          ],
        },
      }),
    );
    expect(groupOf('dup/x').group).toBe('alpha');
  });

  it('★ 条目 provider 为空串：不误触发 slug 首段回落（上游正规化保证 omp/opencode 不可达）', () => {
    const groupOf = createModelGroupResolver(
      src({ engine: 'omp', ompCatalog: { models: [{ slug: 'x/y', provider: '', modelID: 'y' }] } }),
    );
    expect(groupOf('x/y')).toEqual({ group: '', groupLabel: '' });
  });

  it('无 provider 维度引擎恒返回空组', () => {
    const groupOf = createModelGroupResolver(src({ engine: 'codex' }));
    expect(groupOf('openai/gpt-5')).toEqual({ group: '', groupLabel: '' });
  });
});

describe('buildModelChoices — 列表行口径', () => {
  it('★ 二级列表 `label` 恒为短名（契约 102）：前缀只进仪表盘标题行，不得污染列表行', () => {
    const shortNames: Record<string, string> = { 'wb/a': 'GPT-5', 'wb/b': 'Claude', 'zen/one': 'Zen' };
    const choices = buildModelChoices({
      ...src({ engine: 'opencode', opencodeCatalog: OC }),
      available: ['wb/a', 'wb/b', 'zen/one'],
      labelFor: (slug) => shortNames[slug] ?? slug,
    });
    // label 与 labelFor 逐字一致（不拼 provider 前缀）；provider 只由 group/groupLabel 表达。
    expect(choices.map((o) => o.label)).toEqual(['GPT-5', 'Claude', 'Zen']);
    expect(choices.map((o) => o.value)).toEqual(['wb/a', 'wb/b', 'zen/one']);
    expect(choices.map((o) => o.group)).toEqual(['wb', 'wb', 'zen']);
    // 同 provider 多条目组头统一（首条为准），不随条目 providerName 分裂。
    expect(choices.map((o) => o.groupLabel)).toEqual(['WB Studio', 'WB Studio', 'Zen']);
  });
});
