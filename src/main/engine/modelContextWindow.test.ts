import { FakeDshCatalogService, FakeDshHost, FakeOpencodeHost } from '../../../test/helpers/engineCompatibility/adapterTestSeams';
/**
 * modelContextWindow 单测：目录 slug 与「用户实际选定的 model 值」不同形时的兜底。
 *
 * 事故背景（2026-09-24 手机端实测）：cc-switch 生成的 codex 目录里 9 条 slug **全带
 * 供应商前缀**（`wb:global:deepseek-v4.1-flash` / `deepseek:deepseek-flash`），而
 * `settings.engineDefaults.codex.modelId` 存的是短名 `deepseek-flash` → 精确匹配落空 →
 * 窗口 undefined → 切引擎预检判不了 tier（分母没了）、「正文全留」档静默消失（它的预算
 * 也是窗口的函数）。用户看到的正是「对话框里目标窗口显示 ——，且没有第三档」。
 */

import { describe, expect, it, vi } from 'vitest';
import type { CodexProviderCatalog } from '@shared/codexProvider';

const mocks = vi.hoisted(() => ({
  readKimiConfigAsync: vi.fn(),
  readCodexConfigAsync: vi.fn(),
  cachedCodexProviderCatalogs: vi.fn((): CodexProviderCatalog[] => []),
  fetchOmpCatalogCached: vi.fn(),
  getPiCatalog: vi.fn(),
  readClaudeAliasModelMap: vi.fn(),
  claudeWindowLookup: vi.fn(),
}));

vi.mock('../config/engineConfigs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/engineConfigs')>();
  return {
    ...actual,
    readKimiConfigAsync: mocks.readKimiConfigAsync,
    readCodexConfigAsync: mocks.readCodexConfigAsync,
  };
});
vi.mock('../config/codexProviders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/codexProviders')>();
  return { ...actual, cachedCodexProviderCatalogs: mocks.cachedCodexProviderCatalogs };
});
vi.mock('./ompShared/resolveOmp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ompShared/resolveOmp')>();
  return { ...actual, fetchOmpCatalogCached: mocks.fetchOmpCatalogCached };
});
vi.mock('./pi/piCatalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./pi/piCatalog')>();
  return { ...actual, getPiCatalog: mocks.getPiCatalog };
});
vi.mock('./claude/resolveClaude', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./claude/resolveClaude')>();
  return { ...actual, readClaudeAliasModelMap: mocks.readClaudeAliasModelMap };
});
vi.mock('./claude/modelWindows', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./claude/modelWindows')>();
  return {
    ...actual,
    claudeModelWindows: () => ({ lookup: mocks.claudeWindowLookup }),
  };
});

import {
  catalogEntryBySlug,
  codexEffectiveProviderForSession,
  resolveMaxEngineContextWindow,
  resolveModelContextWindow,
  windowByCatalogSlug,
  type ModelContextWindowDeps,
} from './modelContextWindow';

interface M {
  slug: string;
  contextWindow?: number;
}
const slugOf = (m: M): string => m.slug;
const windowOf = (m: M): number | undefined => m.contextWindow;

describe('windowByCatalogSlug（精确优先 + 唯一后缀兜底）', () => {
  const catalog: M[] = [
    { slug: 'wb:global:deepseek-v4.1-flash', contextWindow: 1_000_000 },
    { slug: 'deepseek:deepseek-flash', contextWindow: 1_000_000 },
    { slug: 'deepseek:deepseek-v4-pro', contextWindow: 1_000_000 },
    { slug: 'wb:global:glm-5.3', contextWindow: 1_000_000 },
  ];

  it('精确命中优先（目录里就是全名时行为不变）', () => {
    expect(windowByCatalogSlug(catalog, 'wb:global:deepseek-v4.1-flash', slugOf, windowOf)).toBe(1_000_000);
    expect(windowByCatalogSlug(catalog, 'deepseek:deepseek-v4-pro', slugOf, windowOf)).toBe(1_000_000);
  });

  it('★ 短名未精确命中 → 唯一后缀命中（本次事故的修法）', () => {
    expect(windowByCatalogSlug(catalog, 'deepseek-flash', slugOf, windowOf)).toBe(1_000_000);
    expect(windowByCatalogSlug(catalog, 'glm-5.3', slugOf, windowOf)).toBe(1_000_000);
  });

  it('多义（同一短名有多个前缀）→ 不猜，维持 undefined', () => {
    const ambiguous: M[] = [
      { slug: 'a:x', contextWindow: 100 },
      { slug: 'b:x', contextWindow: 200 },
    ];
    expect(windowByCatalogSlug(ambiguous, 'x', slugOf, windowOf)).toBeUndefined();
    // 全名仍然精确命中（歧义只影响兜底那一支）
    expect(windowByCatalogSlug(ambiguous, 'b:x', slugOf, windowOf)).toBe(200);
  });

  it('目录里没有 → undefined（绝不编值）', () => {
    expect(windowByCatalogSlug(catalog, '不存在的模型', slugOf, windowOf)).toBeUndefined();
    expect(windowByCatalogSlug([], 'deepseek-flash', slugOf, windowOf)).toBeUndefined();
  });

  it('命中了条目但该条没报窗口 → undefined（不拿别人的窗口顶上）', () => {
    const noWin: M[] = [{ slug: 'wb:global:deepseek-flash' }];
    expect(windowByCatalogSlug(noWin, 'deepseek-flash', slugOf, windowOf)).toBeUndefined();
  });

  it('catalogEntryBySlug 与窗口判定共用同一匹配口径（精确优先、唯一后缀）', () => {
    expect(catalogEntryBySlug(catalog, 'deepseek-flash', slugOf)).toEqual({
      entry: catalog[1],
      how: 'suffix',
    });
    expect(catalogEntryBySlug(catalog, 'deepseek:deepseek-flash', slugOf)).toEqual({
      entry: catalog[1],
      how: 'exact',
    });
    expect(catalogEntryBySlug([{ slug: 'a:x' }, { slug: 'b:x' }], 'x', slugOf)).toBeUndefined();
  });
});

describe('resolveModelContextWindow：dsh / opencode 的唯一后缀兜底', () => {
  it('dsh：短名经唯一后缀命中目录条目（目录本身不声明窗口时仍返回 undefined）', async () => {
    // 测试缝：只用到 get() 的目录面；DshCatalogService 的其余成员与本用例无关。
    const dshCatalog = new FakeDshCatalogService(new FakeDshHost());
    vi.spyOn(dshCatalog, 'get').mockResolvedValue({
      models: [{ slug: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash', contextWindow: 1_000_000 }],
      presets: [],
    });
    const deps: ModelContextWindowDeps = { dshCatalog };
    const window = await resolveModelContextWindow('dsh', 'deepseek-flash', deps);
    expect(window).toBe(1_000_000);
  });

  it('opencode：短名经唯一后缀命中目录条目', async () => {
    // 测试缝：只用到 getCatalog() 的宿主面；其余成员与本用例无关。
    const opencodeHost = new FakeOpencodeHost();
    opencodeHost.setCatalog({
      models: [{ slug: 'opencode/exists', providerID: 'opencode', providerName: 'OpenCode', modelID: 'exists', contextWindow: 200_000 }],
      defaults: {},
      settled: true,
    });
    const deps: ModelContextWindowDeps = { opencodeHost };
    const window = await resolveModelContextWindow('opencode', 'exists', deps);
    expect(window).toBe(200_000);
  });
});

describe('resolveMaxEngineContextWindow：目录最大可用窗口（排除隐藏模型）', () => {
  it('opencode：取未隐藏模型中的最大 contextWindow；隐藏大模型后自动降回剩余最大值', async () => {
    const opencodeHost = new FakeOpencodeHost();
    opencodeHost.setCatalog({
      models: [
        { slug: 'opencode/small', providerID: 'opencode', providerName: 'OpenCode', modelID: 'small', contextWindow: 200_000 },
        { slug: 'opencode/large', providerID: 'opencode', providerName: 'OpenCode', modelID: 'large', contextWindow: 1_000_000 },
      ],
      defaults: {},
      settled: true,
    });
    const deps: ModelContextWindowDeps = { opencodeHost };

    expect(await resolveMaxEngineContextWindow('opencode', deps)).toBe(1_000_000);
    expect(await resolveMaxEngineContextWindow('opencode', deps, new Set(['opencode/large']))).toBe(200_000);
    expect(await resolveMaxEngineContextWindow('opencode', deps, new Set(['opencode/small', 'opencode/large']))).toBeUndefined();
  });

  it('dsh：目录未声明窗口时返回 undefined；声明时取最大未隐藏窗口', async () => {
    const dshCatalog = new FakeDshCatalogService(new FakeDshHost());
    const spy = vi.spyOn(dshCatalog, 'get').mockResolvedValue({
      models: [{ slug: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash' }],
      presets: [],
    });
    const deps: ModelContextWindowDeps = { dshCatalog };
    expect(await resolveMaxEngineContextWindow('dsh', deps)).toBeUndefined();

    spy.mockResolvedValue({
      models: [
        { slug: 'a/m1', provider: 'a', model: 'm1', contextWindow: 128_000 },
        { slug: 'a/m2', provider: 'a', model: 'm2', contextWindow: 1_000_000 },
      ],
      presets: [],
    });
    expect(await resolveMaxEngineContextWindow('dsh', deps)).toBe(1_000_000);
    expect(await resolveMaxEngineContextWindow('dsh', deps, new Set(['a/m2']))).toBe(128_000);
  });

  it('无目录窗口来源（antigravity）与 undefined 引擎返回 undefined', async () => {
    expect(await resolveMaxEngineContextWindow('antigravity', {})).toBeUndefined();
    expect(await resolveMaxEngineContextWindow(undefined, {})).toBeUndefined();
  });

  it('覆盖 kimi-catalog / codex-config / omp-catalog / pi-probe / claude-aliases 及非法值/异常过滤', async () => {
    mocks.readKimiConfigAsync.mockResolvedValue({
      providers: [
        { models: [{ alias: 'kimi-k2', maxContextSize: 128_000 }, { alias: 'kimi-huge', maxContextSize: 256_000 }] },
        { models: [{ alias: 'kimi-bad', maxContextSize: Number.NaN }, { alias: 'kimi-zero', maxContextSize: 0 }] },
      ],
    });
    expect(await resolveMaxEngineContextWindow('kimi', {})).toBe(256_000);
    expect(await resolveMaxEngineContextWindow('kimi', {}, new Set(['kimi-huge']))).toBe(128_000);

    mocks.readCodexConfigAsync.mockResolvedValue({
      providers: [], catalogModels: [
        { slug: 'codex-272k', contextWindow: 272_000 },
        { slug: 'codex-inf', contextWindow: Number.POSITIVE_INFINITY },
        { slug: 'codex-neg', contextWindow: -100 },
      ],
    });
    expect(await resolveMaxEngineContextWindow('codex', {})).toBe(272_000);

    mocks.fetchOmpCatalogCached.mockResolvedValue({
      models: [
        { slug: 'omp/s', contextWindow: 200_000 },
        { slug: 'omp/l', contextWindow: 1_000_000 },
      ],
    });
    expect(await resolveMaxEngineContextWindow('omp', {})).toBe(1_000_000);
    expect(await resolveMaxEngineContextWindow('omp', {}, new Set(['omp/l']))).toBe(200_000);

    mocks.getPiCatalog.mockReturnValue({
      models: [
        { slug: 'pi/a', contextWindow: 128_000 },
        { slug: 'pi/b', contextWindow: 400_000 },
      ],
    });
    expect(await resolveMaxEngineContextWindow('pi', {})).toBe(400_000);
    mocks.getPiCatalog.mockReturnValue(undefined);
    expect(await resolveMaxEngineContextWindow('pi', {})).toBeUndefined();

    mocks.readClaudeAliasModelMap.mockReturnValue({
      sonnet: { actualId: 'claude-sonnet' },
      opus: { actualId: 'claude-opus-1m' },
    });
    mocks.claudeWindowLookup.mockImplementation((id: string) => (id === 'claude-opus-1m' ? 1_000_000 : 200_000));
    expect(await resolveMaxEngineContextWindow('claude', {})).toBe(1_000_000);
    expect(await resolveMaxEngineContextWindow('claude', {}, new Set(['opus']))).toBe(200_000);

    mocks.readCodexConfigAsync.mockRejectedValue(new Error('disk boom'));
    expect(await resolveMaxEngineContextWindow('codex', {})).toBeUndefined();
  });

  it('Codex 单模型与最大窗口只读取会话 Provider，按 hidden 排除且不借用同尾目录', async () => {
    mocks.readCodexConfigAsync.mockResolvedValue({
      activeProvider: 'openai',
      providers: [{ id: 'other', hasKey: true, ready: true, wireApi: 'responses' }], catalogModels: [
        { slug: 'shared', contextWindow: 128_000 },
        { slug: 'a:deepseek-flash', contextWindow: 64_000 },
      ],
    });
    mocks.cachedCodexProviderCatalogs.mockReturnValue([
      {
        providerId: 'other',
        providerLabel: 'Other',
        source: 'probe',
        ready: true,
        models: [
          { slug: 'shared', contextWindow: 1_000_000, displayName: 'Large' },
          { slug: 'other/large', contextWindow: 800_000 },
        ],
      },
    ]);
    expect(await resolveModelContextWindow('codex', 'shared', {})).toBe(128_000);
    expect(await resolveModelContextWindow('codex', 'shared', { codexProviderId: 'other' })).toBe(1_000_000);
    expect(await resolveModelContextWindow('codex', 'deepseek-flash', { codexProviderId: 'missing' })).toBe(64_000);
    mocks.readCodexConfigAsync.mockResolvedValue({
      activeProvider: 'openai',
      authMode: 'chatgpt',
      providers: [{ id: 'other', hasKey: true, ready: true, wireApi: 'responses' }],
      catalogModels: [
        { slug: 'shared', contextWindow: 128_000 },
        { slug: 'a:deepseek-flash', contextWindow: 64_000 },
      ],
    });
    expect(await resolveModelContextWindow('codex', 'deepseek-flash', { codexProviderId: 'missing' })).toBeUndefined();
    expect(await resolveMaxEngineContextWindow('codex', {})).toBe(128_000);
    expect(await resolveMaxEngineContextWindow('codex', { codexProviderId: 'other' })).toBe(1_000_000);
    expect(await resolveMaxEngineContextWindow('codex', { codexProviderId: 'other' }, new Set(['shared']))).toBe(800_000);
  });
});


describe('Codex effective provider and profile catalogs', () => {
  it('keeps top catalog windows when a failed active discovery is cached', async () => {
    mocks.cachedCodexProviderCatalogs.mockReturnValue([{
      providerId: 'custom', providerLabel: 'Custom', models: [], source: 'endpoint', ready: false, error: 'HTTP 500',
    }]);
    mocks.readCodexConfigAsync.mockResolvedValue({
      activeProvider: 'custom',
      model: 'top-model',
      catalogModels: [{ slug: 'top-model', contextWindow: 128_000 }],
      providers: [{ id: 'custom', hasKey: true, ready: true, wireApi: 'responses', baseUrl: '' }],
    });
    expect(await resolveModelContextWindow('codex', 'top-model', {})).toBe(128_000);
    expect(await resolveMaxEngineContextWindow('codex', {})).toBe(128_000);
    mocks.cachedCodexProviderCatalogs.mockReturnValue([{
      providerId: 'custom', providerLabel: 'Custom', models: [{ slug: 'endpoint-model', contextWindow: 32_000 }], source: 'endpoint', ready: true,
    }]);
    expect(await resolveModelContextWindow('codex', 'endpoint-model', {})).toBe(32_000);
  });

  it('falls back to active only for a missing single provider and never borrows profile-global windows', async () => {
    expect(codexEffectiveProviderForSession({
      activeProvider: 'openai',
      home: '/tmp/codex-test',
      configPath: '/tmp/codex-test/config.toml',
      exists: true,
      authMode: 'none',
      providers: [],
    }, 'deleted')).toBe('openai');
    expect(codexEffectiveProviderForSession({
      activeProvider: 'openai',
      home: '/tmp/codex-test',
      configPath: '/tmp/codex-test/config.toml',
      exists: true,
      authMode: 'none',
      providers: [
        { id: 'one', baseUrl: '', hasKey: true, ready: true, wireApi: 'responses' },
        { id: 'two', baseUrl: '', hasKey: true, ready: true, wireApi: 'responses' },
      ],
    }, 'deleted')).toBe('deleted');

    mocks.cachedCodexProviderCatalogs.mockReturnValue([]);
    mocks.readCodexConfigAsync.mockResolvedValue({
      activeProvider: 'custom',
      model: 'top-model',
      reasoningEffort: 'high',
      catalogModels: [{ slug: 'top-model', contextWindow: 128_000 }],
      providers: [{ id: 'custom', profileModel: 'profile-model', profileCatalogRef: 'missing.json', profileModels: ['profile-model'] }],
    });
    expect(await resolveModelContextWindow('codex', 'profile-model', {})).toBeUndefined();

    mocks.readCodexConfigAsync.mockResolvedValue({
      activeProvider: 'openai',
      providers: [],
      catalogModels: [{ slug: 'active-model', contextWindow: 128_000 }],
    });
    expect(await resolveModelContextWindow('codex', 'active-model', { codexProviderId: 'deleted' })).toBe(128_000);
  });
});


import { codexProviderScopeMatches } from './modelContextWindow';
import type { SessionMeta } from '@shared/types';

describe('codexProviderScopeMatches', () => {
  const meta = (pin?: string): SessionMeta => ({ engine: 'codex', codexProviderId: pin } as SessionMeta);
  it('compares effective providers rather than raw pin presence', () => {
    expect(codexProviderScopeMatches(meta(), {
      providerId: 'deepseek', activeProvider: 'custom', providerIds: ['deepseek'], effectiveMultiProvider: true,
    })).toBe(false);
    expect(codexProviderScopeMatches(meta(), {
      providerId: 'custom', activeProvider: 'custom', providerIds: ['deepseek'], effectiveMultiProvider: true,
    })).toBe(true);
    expect(codexProviderScopeMatches(meta('deleted'), {
      providerId: 'custom', activeProvider: 'custom', providerIds: [], effectiveMultiProvider: false,
    })).toBe(true);
    expect(codexProviderScopeMatches(meta('other'), {
      providerId: 'deepseek', activeProvider: 'custom', providerIds: ['deepseek'], effectiveMultiProvider: true,
    })).toBe(false);
  });
});
