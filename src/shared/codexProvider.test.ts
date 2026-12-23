import { describe, expect, it } from 'vitest';
import {
  CONFIRM_REBUILD_ERROR_TAG,
  CONFIRM_REBUILD_REQUIRED_CODE,
  buildCodexSessionProviderScope,
  codexHostMatchesAny,
  codexProviderDisplayLabel,
  extractCodexHost,
  isConfirmRebuildError,
  mergeCodexCatalogModels,
  resolveCodexCatalogForSession,
  resolveCodexEffectiveProviderId,
  resolveSessionProviderDisplayParts,
  shouldDisableCodexWebSearch,
} from './codexProvider';

describe('codexProvider shared helpers', () => {
  it('tolerates an older snapshot without a providers array', () => {
    const snapshot = { activeProvider: 'openai', authMode: 'none' } as Parameters<typeof buildCodexSessionProviderScope>[0]['snapshot'];
    expect(buildCodexSessionProviderScope({ snapshot })?.current).toBe('openai');
  });

  it('resolves effective provider id with session pin priority', () => {
    expect(resolveCodexEffectiveProviderId('deepseek', 'custom')).toBe('deepseek');
    expect(resolveCodexEffectiveProviderId('  kimi  ', 'custom')).toBe('kimi');
    expect(resolveCodexEffectiveProviderId(undefined, 'custom')).toBe('custom');
    expect(resolveCodexEffectiveProviderId('', undefined)).toBe('openai');
  });

  it('keeps Scene A single-provider snapshot as effectiveMultiProvider=false', () => {
    const scope = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'custom',
        authMode: 'none',
        model: 'wb/g:deepseek-flash',
        providers: [
          {
            id: 'custom',
            name: 'custom',
            baseUrl: 'https://gateway.example/v1',
            wireApi: 'responses',
            hasKey: true,
            authKind: 'bearer',
            ready: true,
          },
        ],
      },
    });
    expect(scope).toBeDefined();
    expect(scope?.current).toBe('custom');
    expect(scope?.currentBaseUrl).toBe('https://gateway.example');
    expect(scope?.effectiveMultiProvider).toBe(false);
    expect(scope?.providers.map((p) => p.id)).toEqual(['custom']);
    expect(scope?.providers[0]?.baseUrl).toBe('https://gateway.example');

    const withBuiltinProfile = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'custom',
        authMode: 'none',
        providers: [
          { id: 'custom', name: 'Custom', baseUrl: 'https://gateway.example/v1', wireApi: 'responses', hasKey: true, ready: true },
          { id: 'openai', baseUrl: '', wireApi: 'responses', hasKey: false, ready: false, authKind: 'openai-auth', profileModel: 'gpt-test', profileModels: ['gpt-test'] },
        ],
      },
    });
    expect(withBuiltinProfile?.providers.map((provider) => provider.id)).toEqual(['custom']);
    expect(withBuiltinProfile?.effectiveMultiProvider).toBe(false);

    // 官方 api.openai.com（含尾随点）不视作自定义中转站，不暴露 baseUrl/currentBaseUrl
    const officialScope = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'official-alias',
        authMode: 'none',
        providers: [
          {
            id: 'official-alias',
            name: 'Official',
            baseUrl: 'https://api.openai.com./v1/sk-secret',
            wireApi: 'responses',
            hasKey: true,
            ready: true,
          },
        ],
      },
    });
    expect(officialScope?.currentBaseUrl).toBeUndefined();
    expect(officialScope?.providers[0]?.baseUrl).toBeUndefined();
  });

  it('keeps builtin non-OpenAI profiles as ready provider choices', () => {
    const scope = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'ollama', authMode: 'none',
        providers: [
          { id: 'ollama', isBuiltin: true, baseUrl: '', wireApi: 'responses', hasKey: true, ready: true, authKind: 'builtin-local', profileModel: 'qwen3', profileModels: ['qwen3'] },
          { id: 'custom', name: 'Custom', baseUrl: 'https://c.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        ],
      },
      sessionProviderId: 'custom',
    });
    expect(scope?.effectiveMultiProvider).toBe(true);
    expect(scope?.providers.map((provider) => provider.id)).toEqual(['ollama', 'custom']);
    expect(scope?.providers[0]).toMatchObject({ id: 'ollama', isDefault: true, defaultModel: 'qwen3', isBuiltin: true, ready: true });

    const withoutProfileEntry = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'ollama', authMode: 'none', model: 'qwen3',
        providers: [{ id: 'custom', name: 'Custom', baseUrl: 'https://c.example/v1', wireApi: 'responses', hasKey: true, ready: true }],
      },
      sessionProviderId: 'custom',
    });
    expect(withoutProfileEntry?.effectiveMultiProvider).toBe(true);
    expect(withoutProfileEntry?.providers.map((provider) => provider.id)).toEqual(['ollama', 'custom']);
    expect(withoutProfileEntry?.providers[0]?.defaultModel).toBe('qwen3');

    const openAiProfile = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'custom', authMode: 'chatgpt', model: 'custom-model',
        providers: [
          { id: 'custom', name: 'Custom', baseUrl: 'https://c.example/v1', wireApi: 'responses', hasKey: true, ready: true },
          { id: 'openai', isBuiltin: true, baseUrl: '', wireApi: 'responses', hasKey: true, ready: true, authKind: 'openai-auth', profileModel: 'gpt-x', profileModels: ['gpt-x'] },
        ],
      },
      sessionProviderId: 'openai',
    });
    expect(openAiProfile?.providers.find((provider) => provider.id === 'openai')?.defaultModel).toBe('gpt-x');
    const openAiWithoutProfile = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'custom', authMode: 'chatgpt', model: 'custom-model',
        providers: [
          { id: 'custom', name: 'Custom', baseUrl: 'https://c.example/v1', wireApi: 'responses', hasKey: true, ready: true },
          { id: 'openai', isBuiltin: true, baseUrl: '', wireApi: 'responses', hasKey: true, ready: true, authKind: 'openai-auth' },
        ],
      },
    });
    expect(openAiWithoutProfile?.providers.find((provider) => provider.id === 'openai')?.defaultModel).toBeUndefined();
  });

  it('activates effectiveMultiProvider when >= 2 [model_providers.*] exist and preserves ghost missing pin', () => {
    const scope = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'custom',
        authMode: 'none',
        model: 'wb/g:deepseek-flash',
        providers: [
          { id: 'custom', name: 'Custom Gateway', baseUrl: 'https://gw.example/v1', wireApi: 'responses', hasKey: true, ready: true },
          { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', wireApi: 'responses', hasKey: true, ready: true, profileModel: 'deepseek-chat' },
          { id: 'minimax', name: 'MiniMax', baseUrl: 'https://api.minimaxi.com/v1', wireApi: 'responses', hasKey: true, ready: true },
        ],
      },
      sessionProviderId: 'deleted-provider',
    });
    expect(scope?.effectiveMultiProvider).toBe(true);
    expect(scope?.current).toBe('deleted-provider');
    expect(scope?.providers[0]).toMatchObject({
      id: 'deleted-provider',
      ready: false,
      unavailableReason: 'provider-not-found',
    });
    expect(scope?.providers.find((p) => p.id === 'deepseek')?.defaultModel).toBe('deepseek-chat');

    // 单真实 Provider + 1 个已删幽灵 pin：effectiveMultiProvider 必须保持 false，避免把场景 A 误翻成多 Provider
    const singlePlusGhost = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'custom',
        authMode: 'none',
        providers: [
          { id: 'custom', name: 'Custom', baseUrl: 'https://gw.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        ],
      },
      sessionProviderId: 'deleted-provider',
    });
    expect(singlePlusGhost?.effectiveMultiProvider).toBe(false);
    expect(singlePlusGhost?.providers.map((p) => p.id)).toEqual(['deleted-provider', 'custom']);
  });

  it('includes built-in openai when authenticated alongside a custom provider', () => {
    const scope = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'custom',
        authMode: 'chatgpt',
        providers: [
          { id: 'custom', name: 'Custom', baseUrl: 'https://gw.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        ],
      },
    });
    expect(scope?.effectiveMultiProvider).toBe(true);
    expect(scope?.providers.map((p) => p.id)).toEqual(['openai', 'custom']);
    expect(scope?.providers[0]?.ready).toBe(true);
  });

  it('formats session-scoped provider pill WITHOUT stripping slash prefixes like wb/', () => {
    const scope = { effectiveMultiProvider: true, currentLabel: 'wb' };
    expect(resolveSessionProviderDisplayParts('wb/g:deepseek-flash', scope)).toEqual({
      provider: 'wb',
      model: 'wb/g:deepseek-flash',
      combined: 'wb / wb/g:deepseek-flash',
      alreadyPrefixed: false,
    });
    expect(resolveSessionProviderDisplayParts('wb/g:deepseek-flash', { effectiveMultiProvider: false, currentLabel: 'custom' })).toEqual({
      model: 'wb/g:deepseek-flash',
      combined: 'wb/g:deepseek-flash',
      alreadyPrefixed: false,
    });
  });

  it('matches web_search reject hosts on DNS label boundaries without substring false positives', () => {
    expect(extractCodexHost('https://api.minimaxi.com/v1')).toBe('api.minimaxi.com');
    expect(codexHostMatchesAny('https://api.z.ai/v1', ['z.ai'])).toBe(true);
    expect(codexHostMatchesAny('https://api.xyz.ai/v1', ['z.ai'])).toBe(false);
    expect(shouldDisableCodexWebSearch('https://api.minimaxi.com/v1', 'MiniMax-M4')).toBe(true);
    expect(shouldDisableCodexWebSearch('https://api.deepseek.com', 'deepseek-chat')).toBe(false);
    expect(shouldDisableCodexWebSearch('https://relay.example/v1', 'MiniMaxAI/MiniMax-M4')).toBe(true);
    expect(shouldDisableCodexWebSearch('https://api.openai.com/v1', 'gpt-5.4')).toBe(false);
  });

  it('resolves friendly display labels for known and custom providers', () => {
    expect(codexProviderDisplayLabel('openai')).toBe('OpenAI');
    expect(codexProviderDisplayLabel('deepseek')).toBe('DeepSeek');
    expect(codexProviderDisplayLabel('custom', [{ id: 'custom', name: 'My Relay' }])).toBe('My Relay');
  });

  it('recognizes CONFIRM_REBUILD_REQUIRED across object code, rpc data, and IPC tag', () => {
    expect(isConfirmRebuildError({ code: CONFIRM_REBUILD_REQUIRED_CODE })).toBe(true);
    expect(isConfirmRebuildError({ data: { code: CONFIRM_REBUILD_REQUIRED_CODE } })).toBe(true);
    expect(isConfirmRebuildError(new Error(`Error invoking remote method: ${CONFIRM_REBUILD_ERROR_TAG} confirm`))).toBe(true);
    expect(isConfirmRebuildError(new Error('network error'))).toBe(false);
  });

  it('keeps scene A single-provider when default openai is unauthenticated alongside one custom provider', () => {
    const baseSnap = {
      activeProvider: 'openai',
      authMode: 'none' as const,
      providers: [{ id: 'wb', name: 'WB', baseUrl: 'https://wb.example/v1', wireApi: 'responses', hasKey: true, ready: true }],
    };
    const scopeUnauthed = buildCodexSessionProviderScope({ snapshot: baseSnap });
    expect(scopeUnauthed?.effectiveMultiProvider).toBe(false);
    expect(scopeUnauthed?.providers.find((p) => p.id === 'openai')?.unavailableReason).toBe('openai-auth-missing');

    const scopeAuthed = buildCodexSessionProviderScope({ snapshot: { ...baseSnap, authMode: 'chatgpt' } });
    expect(scopeAuthed?.effectiveMultiProvider).toBe(true);

    const scopeNoAuthNeeded = buildCodexSessionProviderScope({
      snapshot: { ...baseSnap, requiresOpenaiAuth: false },
    });
    expect(scopeNoAuthNeeded?.effectiveMultiProvider).toBe(true);
  });

  it('selects pinned non-default provider catalog without falling back to global default efforts', () => {
    const snap = {
      activeProvider: 'custom',
      authMode: 'none' as const,
      providers: [
        { id: 'custom', name: 'Custom', baseUrl: 'https://c.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://d.example/v1', wireApi: 'responses', hasKey: true, ready: true },
      ],
    };
    const globalCatalog = [{ slug: 'global-model', efforts: ['low', 'max'], defaultEffort: 'max' }];
    const dsCatalog = [{ slug: 'ds-model', efforts: ['low', 'medium'], defaultEffort: 'medium' }];

    expect(
      resolveCodexCatalogForSession({
        engine: 'codex',
        sessionProviderId: 'deepseek',
        codexSnap: snap,
        codexProviderCatalogs: {
          deepseek: { providerId: 'deepseek', providerLabel: 'DeepSeek', models: dsCatalog, defaultEffort: 'medium', source: 'endpoint', ready: true },
        },
        globalCatalog,
        globalDefaultEffort: 'max',
        globalDefaultModel: 'global-model',
      }),
    ).toEqual({ catalog: dsCatalog, defaultEffort: 'medium', defaultModel: undefined, catalogReady: true });

    expect(
      resolveCodexCatalogForSession({
        engine: 'codex',
        sessionProviderId: 'deepseek',
        codexSnap: snap,
        codexProviderCatalogs: {},
        globalCatalog,
        globalDefaultEffort: 'max',
        globalDefaultModel: 'global-model',
      }),
    ).toEqual({ catalog: [], defaultEffort: undefined, defaultModel: undefined, catalogReady: false });

    expect(
      resolveCodexCatalogForSession({
        engine: 'codex',
        sessionProviderId: 'custom',
        codexSnap: snap,
        codexProviderCatalogs: {},
        globalCatalog,
        globalDefaultEffort: 'max',
        globalDefaultModel: 'global-model',
      }),
    ).toEqual({ catalog: globalCatalog, defaultEffort: 'max', defaultModel: 'global-model', catalogReady: true });
  });

  it('combines active profile models with the global catalog and an entry default fallback', () => {
    const snap = {
      activeProvider: 'custom',
      authMode: 'none' as const,
      providers: [{ id: 'custom', baseUrl: '', hasKey: true, ready: true, wireApi: 'responses', profileModel: 'profile-default', profileModels: ['profile-default', 'profile-other'] }],
    };
    expect(resolveCodexCatalogForSession({
      engine: 'codex',
      codexSnap: snap,
      codexProviderCatalogs: {},
      globalCatalog: [{ slug: 'global-model' }],
    })).toMatchObject({
      catalog: [{ slug: 'profile-default' }, { slug: 'profile-other' }, { slug: 'global-model' }],
      defaultModel: 'profile-default',
      catalogReady: true,
    });
    expect(resolveCodexCatalogForSession({
      engine: 'codex',
      codexSnap: snap,
      codexProviderCatalogs: {
        custom: { providerId: 'custom', providerLabel: 'Custom', models: [{ slug: 'endpoint-model' }], source: 'endpoint', ready: true },
      },
      globalCatalog: [],
      globalDefaultModel: 'top-model',
    })).toMatchObject({
      catalog: [{ slug: 'profile-default' }, { slug: 'profile-other' }, { slug: 'endpoint-model' }],
      defaultModel: 'profile-default',
      catalogReady: true,
    });
  });

  it('pin 指向已删除 Provider 时按实际运行回落 active 目录', () => {
    const snap = {
      activeProvider: 'openai',
      authMode: 'none' as const,
      providers: [],
    };
    const globalCatalog = [{ slug: 'active-model', efforts: ['low'], defaultEffort: 'low' }];
    expect(resolveCodexCatalogForSession({
      engine: 'codex',
      sessionProviderId: 'deleted-provider',
      codexSnap: snap,
      codexProviderCatalogs: {},
      globalCatalog,
      globalDefaultEffort: 'low',
      globalDefaultModel: 'active-model',
    })).toEqual({ catalog: globalCatalog, defaultEffort: 'low', defaultModel: 'active-model', catalogReady: true });
  });

  it('active Provider 也优先使用其专属 profile 目录，非默认 Provider 无目录不回落到全局目录', () => {
    const snap = {
      activeProvider: 'custom',
      authMode: 'none' as const,
      providers: [
        { id: 'custom', name: 'Custom', baseUrl: 'https://c.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://d.example/v1', wireApi: 'responses', hasKey: true, ready: true },
      ],
    };
    const profileCatalog = [{ slug: 'profile-model', efforts: ['low', 'high'], defaultEffort: 'high' }];
    expect(
      resolveCodexCatalogForSession({
        engine: 'codex',
        sessionProviderId: undefined,
        codexSnap: snap,
        codexProviderCatalogs: {
          custom: { providerId: 'custom', providerLabel: 'Custom', models: profileCatalog, source: 'catalog-json', ready: true },
        },
        globalCatalog: [{ slug: 'global-model', efforts: ['low', 'max'], defaultEffort: 'max' }],
        globalDefaultEffort: 'max',
        globalDefaultModel: 'global-model',
      }),
    ).toEqual({ catalog: [{ slug: 'global-model', efforts: ['low', 'max'], defaultEffort: 'max' }, ...profileCatalog], defaultEffort: 'max', defaultModel: 'global-model', catalogReady: true });

    expect(
      resolveCodexCatalogForSession({
        engine: 'codex',
        sessionProviderId: 'deepseek',
        codexSnap: snap,
        codexProviderCatalogs: {},
        globalCatalog: [{ slug: 'global-model', efforts: ['low', 'max'], defaultEffort: 'max' }],
        globalDefaultEffort: 'max',
        globalDefaultModel: 'global-model',
      }),
    ).toEqual({ catalog: [], defaultEffort: undefined, defaultModel: undefined, catalogReady: false });
  });
});


describe('resolveCodexCatalogForSession profile fallbacks', () => {
  it('uses profile models without borrowing the top catalog, preserves top defaults, and does not fall back for multi-provider deletion', () => {
    const profileSnap = {
      activeProvider: 'custom',
      authMode: 'none' as const,
      providers: [{ id: 'custom', baseUrl: 'https://c.example/v1', wireApi: 'responses', hasKey: true, profileModel: 'pm', profileEffort: 'max', profileCatalogRef: 'profile.json', profileModels: ['pm'] }],
    };
    expect(resolveCodexCatalogForSession({
      engine: 'codex',
      codexSnap: profileSnap,
      codexProviderCatalogs: {},
      globalCatalog: [{ slug: 'top', contextWindow: 128_000 }],
      globalDefaultEffort: 'high',
      globalDefaultModel: 'top',
    })).toEqual({
      catalog: [{ slug: 'pm' }],
      defaultEffort: 'max',
      defaultModel: 'pm',
      catalogReady: false,
    });

    expect(resolveCodexCatalogForSession({
      engine: 'codex',
      codexSnap: {
        activeProvider: 'custom', authMode: 'none',
        providers: [{ id: 'custom', baseUrl: '', wireApi: 'responses', hasKey: true, profileCatalogRef: 'missing.json' }],
      },
      codexProviderCatalogs: {},
      globalCatalog: [{ slug: 'top-default', isDefault: true }],
      globalDefaultModel: 'top-default',
    })).toEqual({ catalog: [], defaultEffort: undefined, defaultModel: undefined, catalogReady: false });

    expect(resolveCodexCatalogForSession({
      engine: 'codex',
      codexSnap: profileSnap,
      codexProviderCatalogs: {
        custom: { providerId: 'custom', providerLabel: 'Custom', models: [{ slug: 'pm' }], source: 'profiles', ready: true },
      },
      globalCatalog: [{ slug: 'top' }],
      globalDefaultModel: 'top',
    })).toEqual({ catalog: [{ slug: 'pm' }], defaultEffort: 'max', defaultModel: 'pm', catalogReady: true });

    const multiSnap = {
      activeProvider: 'openai',
      authMode: 'none' as const,
      providers: [
        { id: 'one', name: 'One', baseUrl: 'https://one.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        { id: 'two', name: 'Two', baseUrl: 'https://two.example/v1', wireApi: 'responses', hasKey: true, ready: true },
      ],
    };
    expect(resolveCodexCatalogForSession({
      engine: 'codex',
      sessionProviderId: 'deleted',
      codexSnap: multiSnap,
      codexProviderCatalogs: {},
      globalCatalog: [{ slug: 'top' }],
    })).toMatchObject({ catalog: [], catalogReady: false });
  });
});


describe('mergeCodexCatalogModels', () => {
  it('keeps rich catalog metadata when a profile repeats the same slug', () => {
    expect(mergeCodexCatalogModels(
      [{ slug: 'm' }],
      [{ slug: 'm', displayName: 'Friendly', contextWindow: 128_000, efforts: ['low', 'max'], inputModalities: ['image'], multiAgentVersion: 'v2', isDefault: true }],
    )[0]).toMatchObject({
      slug: 'm',
      displayName: 'Friendly',
      contextWindow: 128_000,
      efforts: ['low', 'max'],
      inputModalities: ['image'],
      multiAgentVersion: 'v2',
      isDefault: true,
    });
  });
});
