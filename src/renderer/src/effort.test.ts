/**
 * effort.ts resolveEffectiveEffort — omp 运行时 thinking 快照的「模型作用域」契约。
 *
 * 背景：omp 的思考档位依赖当前激活模型（切模型后档位值域会变），而引擎不保证
 * 切模型后重新推送 thinking 配置。渲染层若无条件信任运行时快照，就会显示旧模型的
 * 档位。约定：快照只在「无 model 标签（旧仓兼容）或 model === activeModel」时生效，
 * 否则回退静态目录（omp models --json），目录也不全时宁可不猜（返回 undefined 隐藏控件）。
 */

import { describe, expect, it } from 'vitest';

import type { OmpCatalog } from '@shared/types';

import type { EffortResolveContext } from './effort';
import { OMP_BASE_EFFORTS, resolveEffectiveEffort, resolvePickedModelEfforts } from './effort';

/** omp 场景最小 ctx：除 omp 相关字段外全空。 */
function ompCtx(over: Partial<EffortResolveContext>): EffortResolveContext {
  return {
    engine: 'omp',
    override: undefined,
    activeModel: undefined,
    kimiModels: [],
    codexCatalog: [],
    codexDefaultEffort: undefined,
    opencodeCatalog: null,
    ompCatalog: null,
    dshCatalog: null,
    ...over,
  };
}

describe('resolveEffectiveEffort — omp 运行时 thinking 快照的模型作用域', () => {
  it('快照 model 与 activeModel 一致：采用快照值域与 current', () => {
    const r = resolveEffectiveEffort(
      ompCtx({
        activeModel: 'p/a',
        ompThinking: { current: 'high', available: ['off', 'auto', 'low', 'high', 'max'], model: 'p/a' },
      }),
    );
    expect(r?.options).toEqual(['off', 'auto', 'low', 'high', 'max']);
    expect(r?.value).toBe('high');
    expect(r?.index).toBe(3);
  });

  it('快照命名为另一个模型（切模型后引擎未重推）：忽略快照，回退目录末档', () => {
    const catalog: OmpCatalog = {
      models: [{ slug: 'p/b', provider: 'p', modelID: 'b', reasoning: true, efforts: ['minimal', 'low'] }],
    };
    const r = resolveEffectiveEffort(
      ompCtx({
        activeModel: 'p/b',
        ompCatalog: catalog,
        // 陈旧快照：模型作用域是 p/a，值域与 p/b 完全不同。
        ompThinking: { current: 'high', available: ['off', 'auto', 'low', 'high', 'max'], model: 'p/a' },
      }),
    );
    expect(OMP_BASE_EFFORTS).toEqual(['off', 'auto']); // 目录兜底值域的前缀
    expect(r?.options).toEqual([...OMP_BASE_EFFORTS, 'minimal', 'low']);
    expect(r?.value).toBe('low'); // 目录末档为默认，而非陈旧快照的 high
    expect(r?.index).toBe(3);
  });

  it('陈旧快照的 current 在其自身值域内：仍不得借用，回退目录末档', () => {
    const catalog: OmpCatalog = {
      models: [{ slug: 'p/b', provider: 'p', modelID: 'b', reasoning: true, efforts: ['minimal', 'low'] }],
    };
    const r = resolveEffectiveEffort(
      ompCtx({
        activeModel: 'p/b',
        ompCatalog: catalog,
        // current 存在于快照自己的 available 中，且不在新模型目录值域里 —— 误用即现形。
        ompThinking: { current: 'max', available: ['off', 'auto', 'max'], model: 'p/a' },
      }),
    );
    expect(r?.options).toEqual(['off', 'auto', 'minimal', 'low']);
    expect(r?.value).toBe('low');
    expect(r?.index).toBe(3);
  });

  it('快照无 model 标签（旧仓形态）：依然信任，快照优先于目录', () => {
    const catalog: OmpCatalog = {
      models: [{ slug: 'p/b', provider: 'p', modelID: 'b', reasoning: true, efforts: ['minimal', 'low'] }],
    };
    const r = resolveEffectiveEffort(
      ompCtx({
        activeModel: 'p/b',
        ompCatalog: catalog,
        ompThinking: { current: 'high', available: ['off', 'auto', 'low', 'high', 'max'] },
      }),
    );
    expect(r?.options).toEqual(['off', 'auto', 'low', 'high', 'max']);
    expect(r?.value).toBe('high');
    expect(r?.index).toBe(3);
  });

  it('陈旧快照且目录未就绪（ompCatalog === null）：不猜，返回 undefined 隐藏控件', () => {
    const r = resolveEffectiveEffort(
      ompCtx({
        activeModel: 'p/b',
        ompCatalog: null,
        ompThinking: { current: 'high', available: ['off', 'auto', 'high'], model: 'p/a' },
      }),
    );
    expect(r).toBeUndefined();
  });

  it('无运行时快照且目录标记 reasoning:false：非思考模型无档位面', () => {
    const catalog: OmpCatalog = {
      models: [{ slug: 'p/c', provider: 'p', modelID: 'c', reasoning: false }],
    };
    const r = resolveEffectiveEffort(ompCtx({ activeModel: 'p/c', ompCatalog: catalog }));
    expect(r).toBeUndefined();
  });
});

describe('resolveEffectiveEffort — kimi 目录（KAP /models）优先于 config 别名表', () => {
  it('config 无该模型、目录有声明 → 用目录档位（未在 config.toml 声明过的模型也有档位面）', () => {
    const r = resolveEffectiveEffort(
      ompCtx({
        engine: 'kimi',
        activeModel: 'kimi/k3',
        kimiModels: [],
        kimiCatalog: [{ model: 'kimi/k3', efforts: ['off', 'low', 'high'], defaultEffort: 'high' }],
      }),
    );
    expect(r).toMatchObject({ value: 'high', options: ['off', 'low', 'high'], explicit: true });
  });

  it('目录与 config 都命中同一 id → 目录优先（引擎权威面）', () => {
    const r = resolveEffectiveEffort(
      ompCtx({
        engine: 'kimi',
        activeModel: 'm3',
        kimiModels: [{ alias: 'm3', model: 'm3', efforts: ['off', 'low'], defaultEffort: 'low' }],
        kimiCatalog: [{ model: 'm3', efforts: ['off', 'high'], defaultEffort: 'high' }],
      }),
    );
    expect(r).toMatchObject({ value: 'high', options: ['off', 'high'] });
  });

  it('目录缺该 id（用户自建别名）→ 回落 config 别名表', () => {
    const r = resolveEffectiveEffort(
      ompCtx({
        engine: 'kimi',
        activeModel: 'GLM 5.3',
        kimiModels: [{ alias: 'GLM 5.3', model: 'glm/5.3', efforts: ['off', 'low', 'high'], defaultEffort: 'low' }],
        kimiCatalog: [{ model: 'glm/5.3', efforts: ['off', 'high'], defaultEffort: 'high' }],
      }),
    );
    expect(r).toMatchObject({ value: 'low', options: ['off', 'low', 'high'] });
  });
});

describe('resolveEffectiveEffort — pi 档位面（运行时快照 + 目录投影）', () => {
  const piCtx = (over: Partial<EffortResolveContext>): EffortResolveContext => ({
    engine: 'pi',
    override: undefined,
    activeModel: 'anthropic/claude-sonnet-4',
    kimiModels: [],
    codexCatalog: [],
    codexDefaultEffort: undefined,
    opencodeCatalog: null,
    ompCatalog: null,
    dshCatalog: null,
    piModels: [],
    ...over,
  });

  it('运行时 thinking.update（model 匹配）优先：值域与当前档来自引擎', () => {
    const r = resolveEffectiveEffort(
      piCtx({
        ompThinking: { current: 'max', available: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], model: 'anthropic/claude-sonnet-4' },
      }),
    );
    expect(r?.options).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(r?.value).toBe('max');
  });

  it('旧模型的运行时快照被丢弃，回退目录投影（defaultEffort=max）', () => {
    const r = resolveEffectiveEffort(
      piCtx({
        ompThinking: { current: 'high', available: ['off', 'high'], model: 'anthropic/other' },
        piModels: [
          {
            slug: 'anthropic/claude-sonnet-4',
            provider: 'anthropic',
            modelID: 'claude-sonnet-4',
            efforts: ['off', 'low', 'high', 'max'],
            defaultEffort: 'max',
          },
        ],
      }),
    );
    expect(r?.options).toEqual(['off', 'low', 'high', 'max']);
    expect(r?.value).toBe('max');
  });

  it('目录未知（无运行时快照、无投影）→ 隐藏控件（不猜、不落别家值域）', () => {
    expect(resolveEffectiveEffort(piCtx({}))).toBeUndefined();
  });

  it('非思考模型（目录 efforts 只有 off）→ 隐藏控件', () => {
    const r = resolveEffectiveEffort(
      piCtx({
        piModels: [
          { slug: 'anthropic/claude-sonnet-4', provider: 'anthropic', modelID: 'claude-sonnet-4', efforts: ['off'], defaultEffort: 'off' },
        ],
      }),
    );
    expect(r).toBeUndefined();
  });
});


describe('resolveEffectiveEffort — ACP 引擎档位', () => {
  it('Antigravity 运行时 thinking 优先，界面与下发共用生效档', () => {
    const r = resolveEffectiveEffort(ompCtx({
      engine: 'antigravity', activeModel: 'gemini-3.8-flash-low', override: 'medium',
      ompThinking: { current: 'low', available: ['low', 'medium'], model: 'gemini-3.8-flash-low' },
      antigravityModels: [{ slug: 'gemini-3.8-flash-low', efforts: ['low'], defaultEffort: 'low' }],
    }));
    expect(r).toMatchObject({ value: 'medium', options: ['low', 'medium'], explicit: true });
  });

  it('Antigravity 目录兜底使用本模型 defaultEffort；少于两档隐藏', () => {
    const r = resolveEffectiveEffort(ompCtx({
      engine: 'antigravity', activeModel: 'gemini-3.8-flash-low',
      antigravityModels: [{ slug: 'gemini-3.8-flash-low', efforts: ['low', 'medium'], defaultEffort: 'low' }],
    }));
    expect(r?.value).toBe('low');
    expect(resolveEffectiveEffort(ompCtx({ engine: 'antigravity', activeModel: 'unknown', antigravityModels: [] }))).toBeUndefined();
  });
});

describe('resolveEffectiveEffort — Codex 当前 Provider 目录未就绪', () => {
  it('不借用全局四档猜测目标 Provider 的档位', () => {
    expect(resolveEffectiveEffort(ompCtx({
      engine: 'codex',
      activeModel: 'provider-only',
      codexCatalog: [],
      codexDefaultEffort: 'high',
      codexCatalogReady: false,
    }))).toBeUndefined();
  });
});

describe('resolveEffectiveEffort — claude-static 官方订阅默认档位', () => {
  it('未显选时跟随 CLI 默认（explicit=false，预览展示 high），避免官方订阅默认强拉 max', () => {
    const r = resolveEffectiveEffort(ompCtx({ engine: 'claude', activeModel: 'default' }));
    expect(r).toMatchObject({
      value: 'high',
      options: ['low', 'medium', 'high', 'xhigh', 'max'],
      explicit: false,
    });
  });

  it('用户显式选档（如 max / low）时精确生效（explicit=true）；非法值回退跟随默认', () => {
    const pinned = resolveEffectiveEffort(ompCtx({ engine: 'claude', activeModel: 'opus', override: 'max' }));
    expect(pinned).toMatchObject({ value: 'max', explicit: true });

    const invalid = resolveEffectiveEffort(ompCtx({ engine: 'claude', activeModel: 'sonnet', override: 'bogus' }));
    expect(invalid).toMatchObject({ value: 'high', explicit: false });
  });
});

describe('DSH Effort 往返恢复与运行时展示', () => {
  const dshCatalog = {
    models: [
      { slug: 'p/default', provider: 'p', model: 'default', efforts: ['off', 'high', 'max'], defaultEffort: 'high' },
      { slug: 'p/single', provider: 'p', model: 'single', efforts: ['high'], defaultEffort: 'high' },
    ],
    presets: [],
  };

  it('模型匹配的 thinking.update 提供 current=max 时，展示与下发均解析为 Max', () => {
    const resolved = resolveEffectiveEffort(ompCtx({
      engine: 'dsh',
      activeModel: 'p/default',
      dshCatalog,
      ompThinking: { model: 'p/default', current: 'max', available: ['off', 'high', 'max'] },
    }));

    expect(resolved).toMatchObject({ value: 'max', options: ['off', 'high', 'max'], explicit: true });
  });

  it('其他模型的 thinking.update 整份作废，回退当前模型目录默认档', () => {
    const resolved = resolveEffectiveEffort(ompCtx({
      engine: 'dsh',
      activeModel: 'p/default',
      dshCatalog,
      ompThinking: { model: 'p/other', current: 'max', available: ['off', 'max'] },
    }));

    expect(resolved).toMatchObject({ value: 'high', options: ['off', 'high', 'max'], explicit: true });
  });

  it('切回模型时 settings.engineDefaults.dsh.effort 优先于目录默认，并允许空 override 恢复写盘', () => {
    const picked = resolvePickedModelEfforts({
      engine: 'dsh',
      modelId: 'p/default',
      codexCatalog: [],
      ompCatalog: null,
      opencodeCatalog: null,
      dshCatalog,
      dshDefaultEffort: 'max',
      piModels: [],
      antigravityModels: [],
      kimiModels: [],
    });

    expect(picked).toMatchObject({
      newOptions: ['off', 'high', 'max'],
      defaultEffort: 'max',
      restoreDefaultWhenEmpty: true,
      domainKnown: true,
    });
  });

  it('Codex 切模型默认档优先采用配置档，再回退目录默认档', () => {
    const picked = resolvePickedModelEfforts({
      engine: 'codex',
      modelId: 'm2',
      codexCatalog: [{ slug: 'm2', efforts: ['low', 'max'], defaultEffort: 'low' }],
      codexDefaultEffort: 'max',
      ompCatalog: null,
      opencodeCatalog: null,
      dshCatalog: null,
      dshDefaultEffort: undefined,
      piModels: [],
      antigravityModels: [],
      kimiModels: [],
    });
    expect(picked).toMatchObject({ newOptions: ['low', 'max'], defaultEffort: 'max', domainKnown: true });
  });
});
