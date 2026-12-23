import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cachedCodexProviderCatalogs,
  discoverCodexProviderCatalog,
  codexProviderCatalogsWithActiveProfile,
  invalidateCodexProviderCatalogCache,
  parseCodexProvidersFromDoc,
  parseRemoteModelsResponse,
  readCodexProvidersSummary,
  resolveCodexProviderLaunchPlan,
  sanitizePublicBaseUrl,
  sanitizeTomlError,
} from './codexProviders';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-codex-providers-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  invalidateCodexProviderCatalogCache();
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('codexProviders config parser & discovery', () => {
  it('classifies authKind/ready across bearer, env_key, headers, openai-auth, and correlates [profiles.*]', () => {
    const home = makeTempHome();
    const parsed = parseCodexProvidersFromDoc(
      {
        model_provider: 'custom',
        model: 'wb/g:deepseek-flash',
        model_providers: {
          custom: {
            name: 'Custom GW',
            base_url: 'https://gw.example/v1',
            wire_api: 'responses',
            experimental_bearer_token: 'placeholder-token',
          },
          deepseek: {
            name: 'DeepSeek',
            base_url: 'https://api.deepseek.com',
            wire_api: 'responses',
            env_key: 'DS_TEST_KEY',
          },
          kimi: {
            name: 'Kimi',
            base_url: 'https://api.kimi.com/coding/v1',
            wire_api: 'responses',
            http_headers: { 'x-api-key': 'placeholder-header' },
          },
          need_openai: {
            name: 'Needs OpenAI',
            base_url: 'https://proxy.example/v1',
            wire_api: 'responses',
            requires_openai_auth: true,
          },
        },
        profiles: {
          ds: {
            model_provider: 'deepseek',
            model: 'deepseek-chat',
            model_reasoning_effort: 'high',
          },
          ds_reasoner: {
            model_provider: 'deepseek',
            model: 'deepseek-reasoner',
          },
        },
      },
      { home, authMode: 'none', env: { DS_TEST_KEY: 'present' } },
    );

    expect(parsed.providerConfigIssue).toBeUndefined();
    const byId = Object.fromEntries(parsed.providers.map((p) => [p.id, p]));
    expect(byId.custom).toMatchObject({ authKind: 'bearer', ready: true, hasKey: true });
    expect(byId.deepseek).toMatchObject({
      authKind: 'env-key',
      ready: true,
      profileModel: 'deepseek-chat',
      profileEffort: 'high',
      profileModels: ['deepseek-chat', 'deepseek-reasoner'],
    });
    expect(byId.kimi).toMatchObject({ authKind: 'headers', ready: true });
    expect(byId.need_openai).toMatchObject({ authKind: 'openai-auth', ready: false, hasKey: false });
  });

  it('flags invalid [model_providers.*] entries that make Codex CLI drop config.toml', () => {
    const home = makeTempHome();
    const parsed = parseCodexProvidersFromDoc(
      {
        model_provider: 'custom',
        model_providers: {
          openai: { name: 'Bad Override', base_url: 'https://evil.example/v1' },
          legacy_chat: { name: 'Legacy', base_url: 'https://chat.example/v1', wire_api: 'chat' },
          nameless: { base_url: 'https://noname.example/v1', wire_api: 'responses' },
        },
      },
      { home, authMode: 'none', env: {} },
    );
    expect(parsed.providerConfigIssue).toMatch(/reserved provider id "openai"/i);
    const byId = Object.fromEntries(parsed.providers.map((p) => [p.id, p]));
    expect(byId.openai?.ready).toBe(false);
    expect(byId.openai?.invalidReason).toMatch(/reserved/);
    expect(byId.legacy_chat?.invalidReason).toMatch(/wire_api="chat"/);
    expect(byId.nameless?.invalidReason).toMatch(/missing required "name"/);
  });

  it('prevents top-level active catalogRef and model from leaking to a different pinned provider in launch plan', () => {
    const home = makeTempHome();
    const plan = resolveCodexProviderLaunchPlan({
      home,
      sessionProviderId: 'minimax',
      modelId: 'MiniMax-M4',
      codexCfg: {
        home,
        configPath: join(home, 'config.toml'),
        exists: true,
        authMode: 'none',
        activeProvider: 'custom',
        model: 'wb/g:deepseek-flash',
        catalogRef: 'custom-catalog.json',
        catalogModels: [{ slug: 'wb/g:deepseek-flash' }],
        providers: [
          { id: 'custom', name: 'Custom', baseUrl: 'https://gw.example/v1', wireApi: 'responses', hasKey: true, ready: true },
          { id: 'minimax', name: 'MiniMax', baseUrl: 'https://api.minimaxi.com/v1', wireApi: 'responses', hasKey: true, ready: true },
        ],
      },
    });
    expect(plan.effectiveProviderId).toBe('minimax');
    expect(plan.explicitPin).toBe(true);
    expect(plan.catalogRef).toBeUndefined();
    expect(plan.catalogModels).toEqual([]);
    expect(plan.defaultModel).toBeUndefined();
    expect(plan.disableWebSearch).toBe(true);
  });

  it('discovers active provider via top catalog json and custom provider via /models endpoint without leaking tokens', async () => {
    const home = makeTempHome();
    writeFileSync(
      join(home, 'models.json'),
      JSON.stringify({ models: [{ slug: 'wb/g:deepseek-flash', display_name: 'DeepSeek Flash' }] }),
    );
    writeFileSync(
      join(home, 'config.toml'),
      [
        'model_provider = "custom"',
        'model = "wb/g:deepseek-flash"',
        'model_catalog_json = "models.json"',
        '',
        '[model_providers.custom]',
        'name = "Custom"',
        'base_url = "https://gw.example/v1"',
        'wire_api = "responses"',
        'experimental_bearer_token = "placeholder-custom"',
        '',
        '[model_providers.deepseek]',
        'name = "DeepSeek"',
        'base_url = "https://api.deepseek.com"',
        'wire_api = "responses"',
        'experimental_bearer_token = "placeholder-ds"',
      ].join('\n'),
    );

    const activeCat = await discoverCodexProviderCatalog('custom', { home });
    expect(activeCat.source).toBe('catalog-json');
    expect(activeCat.models.map((m) => m.slug)).toEqual(['wb/g:deepseek-flash']);

    writeFileSync(
      join(home, 'config.toml'),
      `${readFileSync(join(home, 'config.toml'), 'utf8')}\n[profiles.extra]\nmodel = "profile-only"\n`,
    );
    const withProfiles = await discoverCodexProviderCatalog('custom', { home, force: true });
    expect(withProfiles.models.map((m) => m.slug)).toEqual(['profile-only', 'wb/g:deepseek-flash']);

    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }),
    })) as unknown as typeof fetch;

    const dsCat = await discoverCodexProviderCatalog('deepseek', { home, fetchImpl: mockFetch });
    expect(dsCat.source).toBe('endpoint');
    expect(dsCat.models.map((m) => m.slug)).toEqual(['deepseek-chat', 'deepseek-reasoner']);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.deepseek.com/models',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer placeholder-ds' }),
      }),
    );
  });

  it('keeps configured builtin defaults in probe results and replaces partial active profile caches', async () => {
    const home = makeTempHome();
    writeFileSync(
      join(home, 'config.toml'),
      [
        'model = "configured-default"',
        'requires_openai_auth = false',
        '[profiles.fast]',
        'model = "configured-default"',
        '[profiles.alt]',
        'model = "profile-only"',
      ].join('\n'),
    );
    const catalog = await discoverCodexProviderCatalog('openai', {
      home,
      probeRuntime: async () => ({ models: [{ slug: 'probe-model' }], authMode: 'none' }),
    });
    expect(catalog.models.map((model) => model.slug)).toEqual(['configured-default', 'profile-only', 'probe-model']);
    const { parsed } = readCodexProvidersSummary(home);
    expect(parsed.providers.find((provider) => provider.id === 'openai')).toMatchObject({
      isBuiltin: true,
      profileModel: 'configured-default', profileModels: ['configured-default', 'profile-only'],
    });

    const homeCustom = makeTempHome();
    writeFileSync(join(homeCustom, 'profile.json'), JSON.stringify({ models: [{ slug: 'file-model' }] }));
    writeFileSync(join(homeCustom, 'config.toml'), [
      'model_provider = "custom"',
      'model = "top-model"',
      '[model_providers.custom]',
      'name = "Custom"',
      'base_url = "https://custom.example/v1"',
      'experimental_bearer_token = "placeholder"',
      '[profiles.work]',
      'model_provider = "custom"',
      'model = "profile-model"',
    ].join('\n'));
    const partial = await discoverCodexProviderCatalog('custom', { home: homeCustom, fetchImpl: vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => '{"data":[{"id":"endpoint-model"}]}',
    })) as unknown as typeof fetch });
    expect(partial.models.map((model) => model.slug)).toEqual(['profile-model', 'endpoint-model']);
    const merged = codexProviderCatalogsWithActiveProfile({
      home: homeCustom,
      configPath: join(homeCustom, 'config.toml'),
      exists: true,
      authMode: 'none',
      activeProvider: 'custom',
      model: 'top-model',
      catalogModels: [{ slug: 'top-model' }],
      providers: [{ id: 'custom', baseUrl: 'https://custom.example/v1', profileModel: 'profile-model', profileModels: ['profile-model'], profileCatalogRef: 'profile.json', hasKey: true, ready: true, wireApi: 'responses' }],
    }, [partial]);
    expect(merged.find((item) => item.providerId === 'custom')).toMatchObject({
      source: 'endpoint',
      models: [{ slug: 'profile-model' }, { slug: 'endpoint-model' }],
    });
  });

  it('keeps builtin profile fallback ready only when real profile models exist', async () => {
    const home = makeTempHome();
    writeFileSync(join(home, 'config.toml'), [
      'model = "gpt-test"',
      '[profiles.fast]',
      'model = "gpt-test"',
      'model_catalog_json = "missing.json"',
    ].join('\n'));
    const probeRuntime = async () => ({ models: [], authMode: 'none' as const, error: 'probe timeout' });
    const profiles = await discoverCodexProviderCatalog('openai', { home, probeRuntime });
    expect(profiles).toMatchObject({ models: [{ slug: 'gpt-test' }], catalogReady: true });
    expect(profiles.error).toBeUndefined();

    writeFileSync(join(home, 'config.toml'), 'model = "gpt-test"\n');
    const placeholder = await discoverCodexProviderCatalog('openai', { home, probeRuntime });
    expect(placeholder).toMatchObject({
      models: [{ slug: 'gpt-test' }], catalogReady: false, error: 'probe timeout',
    });
  });

  it('merges all profile models into a dedicated profile catalog and its launch plan', async () => {
    const home = makeTempHome();
    writeFileSync(join(home, 'profile.json'), JSON.stringify({ models: [{ slug: 'file-model', context_window: 128_000 }] }));
    writeFileSync(join(home, 'config.toml'), [
      'model_provider = "custom"',
      '[model_providers.custom]',
      'name = "Custom"',
      'base_url = "https://custom.example/v1"',
      'experimental_bearer_token = "placeholder"',
      '[profiles.first]',
      'model_provider = "custom"',
      'model = "profile-default"',
      'model_catalog_json = "profile.json"',
      '[profiles.second]',
      'model_provider = "custom"',
      'model = "profile-other"',
    ].join('\n'));
    const catalog = await discoverCodexProviderCatalog('custom', { home });
    expect(catalog.models.map((model) => model.slug)).toEqual(['profile-default', 'profile-other', 'file-model']);
    const { parsed } = readCodexProvidersSummary(home);
    const plan = resolveCodexProviderLaunchPlan({ codexCfg: {
      home, configPath: join(home, 'config.toml'), exists: true, authMode: 'none',
      activeProvider: parsed.activeProvider, model: parsed.topModel, catalogModels: [], providers: parsed.providers,
    } });
    expect(plan.catalogModels.map((model) => model.slug)).toEqual(['profile-default', 'profile-other', 'file-model']);
  });

  it('distinguishes default placeholders from real catalog models and keeps discovered fallback entries', async () => {
    const home = makeTempHome();
    writeFileSync(join(home, 'config.toml'), [
      'model_provider = "custom"',
      'model = "top-model"',
      '[model_providers.custom]',
      'name = "Custom"',
      'base_url = "https://custom.example/v1"',
      'experimental_bearer_token = "placeholder"',
      '[profiles.work]',
      'model_provider = "custom"',
      'model_catalog_json = "missing.json"',
    ].join('\n'));
    const { parsed } = readCodexProvidersSummary(home);
    const codexCfg = {
      home, configPath: join(home, 'config.toml'), exists: true, authMode: 'none' as const,
      activeProvider: parsed.activeProvider, model: parsed.topModel, catalogModels: [], providers: parsed.providers,
    };
    const plan = resolveCodexProviderLaunchPlan({ codexCfg });
    expect(plan.hasCatalogModels).toBe(false);
    expect(plan.catalogModels).toEqual([{ slug: 'top-model' }]);
    const discovered = await discoverCodexProviderCatalog('custom', { home, fetchImpl: vi.fn(async () => ({
      ok: true, status: 200, text: async () => '{"data":[{"id":"endpoint-model"}]}',
    })) as unknown as typeof fetch });
    expect(codexProviderCatalogsWithActiveProfile(codexCfg, [discovered])).toEqual([discovered]);
    expect(codexProviderCatalogsWithActiveProfile(codexCfg, [])[0]).toMatchObject({
      catalogReady: false,
      models: [{ slug: 'top-model' }],
    });
    const failed = await discoverCodexProviderCatalog('custom', { home, fetchImpl: vi.fn(async () => ({
      ok: false, status: 500, text: async () => '',
    })) as unknown as typeof fetch });
    expect(failed).toMatchObject({ source: 'fallback', catalogReady: false, error: 'HTTP 500' });
    expect(codexProviderCatalogsWithActiveProfile(codexCfg, [failed])[0]?.error).toBe('HTTP 500');
    expect(parseCodexProvidersFromDoc({
      profiles: { fast: { model: 'gpt-test', model_catalog_json: 'missing.json' } },
    }, { home, authMode: 'none' }).providerConfigIssue).toContain('provider "openai" model_catalog_json not found');
  });

  it('cachedCodexProviderCatalogs 只返回当前配置版本 TTL 内的缓存，不触发探测', async () => {
    const home = makeTempHome();
    writeFileSync(
      join(home, 'models.json'),
      JSON.stringify({ models: [{ slug: 'wb/g:deepseek-flash', display_name: 'DeepSeek Flash' }] }),
    );
    writeFileSync(
      join(home, 'config.toml'),
      [
        'model_provider = "custom"',
        'model = "wb/g:deepseek-flash"',
        'model_catalog_json = "models.json"',
        '',
        '[model_providers.custom]',
        'name = "Custom"',
        'base_url = "https://gw.example/v1"',
        'wire_api = "responses"',
        'experimental_bearer_token = "placeholder-custom"',
      ].join('\n'),
    );

    expect(cachedCodexProviderCatalogs(home)).toEqual([]);
    await discoverCodexProviderCatalog('custom', { home });
    await Promise.resolve();
    expect(cachedCodexProviderCatalogs(home).map((c) => c.providerId)).toEqual(['custom']);
    expect(cachedCodexProviderCatalogs(home)[0]?.models.map((m) => m.slug)).toEqual(['wb/g:deepseek-flash']);

    // 配置版本变化后旧缓存立即失效。
    writeFileSync(join(home, 'config.toml'), `${'model_provider = "custom"\n'}# churn\n`);
    expect(cachedCodexProviderCatalogs(home)).toEqual([]);

    // 恢复原内容并重新发现，TTL 过期后返回空。
    writeFileSync(
      join(home, 'config.toml'),
      [
        'model_provider = "custom"',
        'model = "wb/g:deepseek-flash"',
        'model_catalog_json = "models.json"',
        '',
        '[model_providers.custom]',
        'name = "Custom"',
        'base_url = "https://gw.example/v1"',
        'wire_api = "responses"',
        'experimental_bearer_token = "placeholder-custom"',
      ].join('\n'),
    );
    await discoverCodexProviderCatalog('custom', { home });
    await Promise.resolve();
    const after = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(after + 5 * 60_000 + 1);
    try {
      expect(cachedCodexProviderCatalogs(home)).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('profile 裸 slug 与 endpoint 同 slug 时保留 endpoint 的展示名与上下文窗口', async () => {
    const home = makeTempHome();
    writeFileSync(
      join(home, 'config.toml'),
      [
        'model_provider = "custom"',
        'model = "deepseek-chat"',
        '',
        '[model_providers.custom]',
        'name = "Custom"',
        'base_url = "https://gw.example/v1"',
        'wire_api = "responses"',
        'experimental_bearer_token = "placeholder-custom"',
        '',
        '[profiles.work]',
        'model = "deepseek-chat"',
      ].join('\n'),
    );
    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ id: 'deepseek-chat', display_name: 'DeepSeek Chat', context_length: 65_536 }] }),
    })) as unknown as typeof fetch;

    const cat = await discoverCodexProviderCatalog('custom', { home, fetchImpl: mockFetch });
    expect(cat.models).toEqual([
      { slug: 'deepseek-chat', displayName: 'DeepSeek Chat', contextWindow: 65_536 },
    ]);
  });

  it('parses both OpenAI data[] and Codex models[] remote payloads', () => {
    expect(parseRemoteModelsResponse({ data: [{ id: 'm1' }, { id: 'm2', context_length: 128000 }] })).toEqual([
      { slug: 'm1' },
      { slug: 'm2', contextWindow: 128000 },
    ]);
    expect(parseRemoteModelsResponse({ models: [{ slug: 'x1', visibility: 'list' }, { slug: 'x2', visibility: 'hide' }] })).toEqual([
      { slug: 'x1' },
    ]);
  });

  it('sanitizes TOML parse errors without leaking secret source snippets and blocks plaintext HTTP auth / redirects', async () => {
    const rawErr = Object.assign(
      new Error('Invalid TOML document: invalid value\n\n1: bearer_token = "SECRET_SHOULD_NOT_LEAK"\n2: bad = ['),
      { line: 2, column: 7 },
    );
    const sanitized = sanitizeTomlError(rawErr);
    expect(sanitized).toBe('Invalid TOML syntax at line 2, column 7');
    expect(sanitized).not.toContain('SECRET_SHOULD_NOT_LEAK');

    const home = makeTempHome();
    writeFileSync(
      join(home, 'config.toml'),
      [
        'model_provider = "httpprov"',
        '[model_providers.httpprov]',
        'name = "HTTP"',
        'base_url = "http://insecure.example/v1"',
        'wire_api = "responses"',
        'experimental_bearer_token = "placeholder-http"',
        '',
        '[model_providers.redir]',
        'name = "Redir"',
        'base_url = "https://redir.example/v1"',
        'wire_api = "responses"',
        'experimental_bearer_token = "placeholder-redir"',
      ].join('\n'),
    );
    const neverFetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => '{"data":[]}' })) as unknown as typeof fetch;
    const httpCat = await discoverCodexProviderCatalog('httpprov', { home, fetchImpl: neverFetch });
    expect(neverFetch).not.toHaveBeenCalled();
    expect(httpCat.error).toContain('plaintext http');

    const redirFetch = vi.fn(async () => ({ ok: false, status: 302, text: async () => '' })) as unknown as typeof fetch;
    const redirCat = await discoverCodexProviderCatalog('redir', { home, fetchImpl: redirFetch });
    expect(redirFetch).toHaveBeenCalledWith(
      'https://redir.example/v1/models',
      expect.objectContaining({ redirect: 'manual' }),
    );
    expect(redirCat.error).toContain('redirect');

    // profile 级 model_catalog_json 缺失必须纳入 providerConfigIssue 体检
    const missingProf = parseCodexProvidersFromDoc(
      {
        model_provider: 'custom',
        model_providers: {
          custom: { name: 'Custom', base_url: 'https://gw.example/v1', wire_api: 'responses', env_key: 'K' },
          ds: { name: 'DS', base_url: 'https://api.deepseek.com', wire_api: 'responses', env_key: 'K2' },
        },
        profiles: {
          ds: { model_provider: 'ds', model_catalog_json: 'non-existent-ds.json' },
        },
      },
      { home, authMode: 'none', env: { K: '1', K2: '2' } },
    );
    expect(missingProf.providerConfigIssue).toContain('non-existent-ds.json');
  });

  it('blocks custom http_headers/env_http_headers on plaintext http and strips credentials from public baseUrl', async () => {
    const home = makeTempHome();
    writeFileSync(
      join(home, 'config.toml'),
      [
        'model_provider = "customhdr"',
        '[model_providers.customhdr]',
        'name = "CustomHdr"',
        'base_url = "http://insecure.example/v1"',
        'wire_api = "responses"',
        'http_headers = { "X-Custom-Key" = "placeholder-custom" }',
        '',
        '[model_providers.envhdr]',
        'name = "EnvHdr"',
        'base_url = "http://insecure-env.example/v1"',
        'wire_api = "responses"',
        'env_http_headers = { "X-Env-Secret" = "TEST_ENV_HDR" }',
        '',
        '[model_providers.credurl]',
        'name = "CredUrl"',
        'base_url = "https://user:pass@gw.example/v1?api_key=secret#frag"',
        'wire_api = "responses"',
        'experimental_bearer_token = "placeholder-credurl"',
      ].join('\n'),
    );
    const neverFetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => '{"data":[]}' })) as unknown as typeof fetch;
    const customCat = await discoverCodexProviderCatalog('customhdr', { home, fetchImpl: neverFetch });
    expect(neverFetch).not.toHaveBeenCalled();
    expect(customCat.error).toContain('plaintext http');

    const envCat = await discoverCodexProviderCatalog('envhdr', {
      home,
      env: { TEST_ENV_HDR: 'placeholder-env-secret' },
      fetchImpl: neverFetch,
    });
    expect(neverFetch).not.toHaveBeenCalled();
    expect(envCat.error).toContain('plaintext http');

    const doc = parseCodexProvidersFromDoc(
      {
        model_provider: 'credurl',
        model_providers: {
          credurl: {
            name: 'CredUrl',
            base_url: 'https://user:pass@gw.example/v1?api_key=secret#frag',
            wire_api: 'responses',
            experimental_bearer_token: 'placeholder-credurl',
          },
        },
      },
      { home, authMode: 'none' },
    );
    expect(doc.providers[0]?.baseUrl).toBe('https://gw.example/v1');
    expect(doc.providers[0]?.baseUrl).not.toContain('pass');
    expect(doc.providers[0]?.baseUrl).not.toContain('secret');
    expect(doc.internal.get('credurl')?.rawBaseUrl).toBe('https://user:pass@gw.example/v1?api_key=secret#frag');

    // URL 内嵌 userinfo / query 的明文 HTTP 请求同样拒绝（即使未配置额外 header/token）
    writeFileSync(
      join(home, 'config.toml'),
      [
        'model_provider = "urlquery"',
        '[model_providers.urlquery]',
        'name = "UrlQuery"',
        'base_url = "http://insecure.example/v1?api_key=placeholder-secret"',
        'wire_api = "responses"',
        'requires_openai_auth = false',
        '',
        '[model_providers.urluserinfo]',
        'name = "UrlUserinfo"',
        'base_url = "http://user:placeholder-pass@insecure.example/v1"',
        'wire_api = "responses"',
        'requires_openai_auth = false',
      ].join('\n'),
    );
    const queryCat = await discoverCodexProviderCatalog('urlquery', { home, fetchImpl: neverFetch });
    const userinfoCat = await discoverCodexProviderCatalog('urluserinfo', { home, fetchImpl: neverFetch });
    expect(neverFetch).not.toHaveBeenCalled();
    expect(queryCat.error).toContain('plaintext http');
    expect(userinfoCat.error).toContain('plaintext http');

    // 畸形 / 协议相对 URL 无法可靠解析时返回空串，绝不泄漏 userinfo
    expect(sanitizePublicBaseUrl('//user:placeholder-pass@evil.example/v1')).toBe('');
    expect(sanitizePublicBaseUrl('user:placeholder-pass@evil.example/v1')).toBe('');
  });
});
