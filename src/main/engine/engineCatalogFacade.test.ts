import {
  createFakeDshCatalogService,
  createFakeEngineConfigsSnapshot,
  createFakeSettingsStore,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, DshCatalog, EngineConfigsSnapshot, EngineId } from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';
import type { SettingsStore } from '../config/settings';

const mockReadEngineConfigs = vi.fn();
const mockFetchOmpCatalogCached = vi.fn();
const mockWarmPiCatalog = vi.fn();
const mockPiCatalogSnapshotFromProbe = vi.fn();

vi.mock('../config/engineConfigs', () => ({
  readEngineConfigs: (...args: unknown[]) => mockReadEngineConfigs(...args),
}));

vi.mock('./ompShared/resolveOmp', () => ({
  fetchOmpCatalogCached: (...args: unknown[]) => mockFetchOmpCatalogCached(...args),
}));

vi.mock('./pi/piCatalogProbe', () => ({
  warmPiCatalog: (...args: unknown[]) => mockWarmPiCatalog(...args),
  piCatalogSnapshotFromProbe: (...args: unknown[]) => mockPiCatalogSnapshotFromProbe(...args),
}));


function makeSettingsStore(overrides: Partial<AppSettings> = {}): SettingsStore {
  return createFakeSettingsStore({
    language: 'zh',
    engineOrder: Object.keys(ENGINE_LABELS) as EngineId[],
    opencodeHiddenModels: [],
    ompHiddenModels: [],
    piHiddenModels: [],
    ...overrides,
  });
}

function makeSnapshot(): EngineConfigsSnapshot {
  return createFakeEngineConfigsSnapshot({
    codex: {
      home: '',
      configPath: '',
      exists: true,
      authMode: 'none',
      providers: [],
      catalogModels: [{ slug: 'gpt-5', displayName: 'GPT-5', efforts: ['low', 'high'] }],
    },
    claude: {
      installed: true,
    },
    kimi: {
      home: '',
      configPath: '',
      exists: false,
      providers: [{ id: 'moonshot', type: 'openai', baseUrl: '', hasKey: false, models: [{ alias: 'kimi-k2', model: 'kimi-k2', efforts: ['medium', 'high'] }] }],
    },
    opencode: { installed: true },
    omp: { installed: true },
    pi: { installed: true },
    antigravity: { installed: false },
    dsh: { installed: true },
  });
}

describe('engineCatalogFacade', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useRealTimers();
    mockReadEngineConfigs.mockResolvedValue(makeSnapshot());
    mockFetchOmpCatalogCached.mockResolvedValue({
      models: [{ slug: 'anthropic/claude-sonnet', provider: 'anthropic', modelID: 'claude-sonnet', displayName: 'Claude Sonnet' }],
    });
    mockWarmPiCatalog.mockResolvedValue({ ok: true, models: 0 });
    mockPiCatalogSnapshotFromProbe.mockImplementation((r: { ok?: boolean; error?: string }) => ({
      models: [],
      ...(r.ok ? {} : { error: r.error }),
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('caches engine config snapshot for 60s, coalesces non-force reads, lets force bypass in-flight non-force without stale overwrite, and forwards refresh', async () => {
    const { loadEngineConfigsSnap, listAvailableEngines, getEngineSettingsCatalog, invalidateEngineSettingsCatalog } =
      await import('./engineCatalogFacade');
    const settings = makeSettingsStore();

    // 1) 同阶并发 non-force 读取单飞合流
    const firstDeferred = Promise.withResolvers<EngineConfigsSnapshot>();
    mockReadEngineConfigs.mockImplementationOnce(() => firstDeferred.promise);

    const p1a = loadEngineConfigsSnap(false, settings);
    const p1b = loadEngineConfigsSnap(false, settings);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1);

    // 2) 在途 non-force 时到来 force=true 不得被旧读取吞掉，且先落地后旧请求迟到不得倒灌缓存
    const forcedSnap = createFakeEngineConfigsSnapshot({
      ...makeSnapshot(),
      codex: {
        ...makeSnapshot().codex,
        authMode: 'chatgpt',
        catalogModels: [{ slug: 'gpt-5.5', displayName: 'GPT-5.5', efforts: ['high'], isDefault: true }],
      },
    });
    mockReadEngineConfigs.mockResolvedValueOnce(forcedSnap);
    const pForce = loadEngineConfigsSnap(true, settings);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(2);
    expect(mockReadEngineConfigs).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }));
    expect(await pForce).toBe(forcedSnap);

    // 旧 non-force 迟到落地，不得覆盖刚刚写入的 forcedSnap
    firstDeferred.resolve(makeSnapshot());
    await Promise.all([p1a, p1b]);
    expect(await loadEngineConfigsSnap(false, settings)).toBe(forcedSnap);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(2);

    // 3) 契约 173：refresh=true 只绕过聚合缓存，不向底层 readEngineConfigs 传播 force: true（复用新鲜 SWR 快照）
    await getEngineSettingsCatalog({ settings }, { refresh: true });
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(2);

    // 4) invalidateEngineSettingsCatalog 同时作废 enginesCache
    invalidateEngineSettingsCatalog();
    await loadEngineConfigsSnap(false, settings);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(3);

    const avail = await listAvailableEngines(false, settings);
    expect(avail.map((a) => a.id)).toEqual(settings.get().engineOrder);
  });

  it('caches settings catalog for 60s and coalesces concurrent misses', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const diags: Array<Record<string, unknown>> = [];

    const [a, b] = await Promise.all([
      getEngineSettingsCatalog(
        {
          settings,
          onOcProviderNames: vi.fn(),
        },
        { onDiag: (d) => diags.push(d) },
      ),
      getEngineSettingsCatalog(
        {
          settings,
        },
        { onDiag: (d) => diags.push(d) },
      ),
    ]);

    expect(a.codex?.models[0]?.value).toBe('gpt-5');
    expect(b).toEqual(a);
    expect(diags.some((d) => d.cache === 'coalesced')).toBe(true);
    expect(diags.some((d) => d.cache === 'miss')).toBe(true);

    const cached = await getEngineSettingsCatalog({ settings }, { onDiag: (d) => diags.push(d) });
    expect(cached).toBe(a);
    expect(diags.some((d) => d.cache === 'hit')).toBe(true);
  });

  it('prevents stale in-flight build from populating cache after invalidateEngineSettingsCatalog()', async () => {
    const { getEngineSettingsCatalog, invalidateEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();

    let resolveOmp!: (v: unknown) => void;
    mockFetchOmpCatalogCached.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveOmp = r;
        }),
    );

    const inflight = getEngineSettingsCatalog({ settings });
    await vi.waitFor(() => expect(resolveOmp).toBeTypeOf('function'));

    invalidateEngineSettingsCatalog();
    resolveOmp({ models: [{ slug: 'stale/model', provider: 'stale', modelID: 'model' }] });
    const staleResult = await inflight;
    expect(staleResult.omp?.models[0]?.value).toBe('stale/model');

    mockFetchOmpCatalogCached.mockResolvedValueOnce({
      models: [{ slug: 'fresh/model', provider: 'fresh', modelID: 'model' }],
    });
    const freshResult = await getEngineSettingsCatalog({ settings });
    expect(freshResult.omp?.models[0]?.value).toBe('fresh/model');
  });

  it('self-heals cache when a timed-out segment later resolves with usable models, degrades failed segments, and does not cache fatal read errors', async () => {
    vi.useFakeTimers();
    const { getEngineSettingsCatalog, DSH_CATALOG_BUDGET_MS } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();

    const dshDeferred = Promise.withResolvers<{
      models: Array<{ slug: string; provider: string; model: string; displayName: string }>;
      presets: Array<{ id: string }>;
      error?: string;
    }>();
    const dshCatalog = createFakeDshCatalogService();
    const getSpy = vi.spyOn(dshCatalog, 'get').mockImplementationOnce(() => dshDeferred.promise);

    const p1 = getEngineSettingsCatalog({
      settings,
      dshCatalog,
    });
    await vi.advanceTimersByTimeAsync(DSH_CATALOG_BUDGET_MS + 10);
    const first = await p1;
    expect(first.dsh).toBeUndefined();

    // 段超时属于降级，不写入 60s 缓存；下一次读取重新拉取，不被旧缺段结果卡住。
    const retryBeforeResolve = await getEngineSettingsCatalog({
      settings,
      dshCatalog,
    });
    expect(retryBeforeResolve).not.toBe(first);
    expect(getSpy).toHaveBeenCalledTimes(2);

    // Late resolution with usable models invalidates cached partial catalog
    dshDeferred.resolve({
      models: [{ slug: 'openai/o4-mini', provider: 'openai', model: 'o4-mini', displayName: 'o4-mini' }],
      presets: [{ id: 'default' }],
    });
    await vi.advanceTimersByTimeAsync(0);

    getSpy.mockResolvedValueOnce({
      models: [{ slug: 'openai/o4-mini', provider: 'openai', model: 'o4-mini', displayName: 'o4-mini' }],
      presets: [{ id: 'default' }],
    });
    const second = await getEngineSettingsCatalog({
      settings,
      dshCatalog,
    }, { force: true });
    expect(second.dsh?.models[0]?.value).toBe('openai/o4-mini');

    // Individual rejected segment degrades cleanly without failing the whole catalog
    mockFetchOmpCatalogCached.mockRejectedValueOnce(new Error('omp crashed'));
    const degraded = await getEngineSettingsCatalog({ settings }, { force: true });
    expect(degraded.omp).toBeUndefined();
    expect(degraded.codex?.models.length).toBeGreaterThan(0);

    // Fatal engine config snapshot read failure rejects and does not corrupt subsequent reads
    mockReadEngineConfigs.mockRejectedValueOnce(new Error('snap failed'));
    await expect(getEngineSettingsCatalog({ settings }, { force: true })).rejects.toThrow('snap failed');
  });

  it('warms Pi catalog when installed, omits Pi on probe error, skips when uninstalled, and self-heals after budget timeout', async () => {
    vi.useFakeTimers();
    const { getEngineSettingsCatalog, PI_CATALOG_BUDGET_MS } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore({ piCliPath: '/opt/pi/bin/pi' });

    const piDeferred = Promise.withResolvers<{ ok: boolean; models: number; cliIdentity?: string; error?: string }>();
    const piModel = {
      slug: 'anthropic/claude-sonnet-4',
      provider: 'anthropic',
      modelID: 'claude-sonnet-4',
      displayName: 'Claude Sonnet 4',
      efforts: ['off', 'low', 'high', 'max'],
      defaultEffort: 'max',
    };
    mockWarmPiCatalog.mockImplementationOnce(() => piDeferred.promise);
    mockPiCatalogSnapshotFromProbe.mockImplementation((res: { ok?: boolean; cliIdentity?: string; error?: string }) =>
      res.ok
        ? { models: [piModel], cliIdentity: res.cliIdentity ?? '/opt/pi/bin/pi', revision: 1 }
        : { models: [], ...(res.error ? { error: res.error } : {}) },
    );

    // 1) Over PI_CATALOG_BUDGET_MS -> omitted cleanly without blocking other engines
    const p1 = getEngineSettingsCatalog({ settings });
    await vi.advanceTimersByTimeAsync(PI_CATALOG_BUDGET_MS + 10);
    const first = await p1;
    expect(mockWarmPiCatalog).toHaveBeenCalledWith({ explicitPath: '/opt/pi/bin/pi', force: false });
    expect(first.pi).toBeUndefined();
    expect(first.codex?.models.length).toBeGreaterThan(0);

    // 2) Late resolution with usable models invalidates cache so next call gets Pi models
    piDeferred.resolve({ ok: true, models: 1, cliIdentity: '/opt/pi/bin/pi' });
    await vi.advanceTimersByTimeAsync(0);

    mockWarmPiCatalog.mockResolvedValueOnce({ ok: true, models: 1, cliIdentity: '/opt/pi/bin/pi' });
    const second = await getEngineSettingsCatalog({ settings });
    expect(second.pi?.models).toEqual([
      {
        value: 'anthropic/claude-sonnet-4',
        label: 'anthropic / Claude Sonnet 4',
        efforts: ['off', 'low', 'high', 'max'],
        defaultEffort: 'max',
        provider: 'anthropic',
        providerLabel: 'anthropic',
      },
    ]);

    // 3) Probe failure omits Pi segment, and refresh=true does NOT upgrade force to true (Contract 173)
    mockWarmPiCatalog.mockResolvedValueOnce({ ok: false, models: 0, error: 'cooling down' });
    const failed = await getEngineSettingsCatalog({ settings }, { refresh: true });
    expect(mockWarmPiCatalog).toHaveBeenLastCalledWith({ explicitPath: '/opt/pi/bin/pi', force: false });
    expect(failed.pi).toBeUndefined();

    // 4) Uninstalled Pi does not spawn probe
    mockWarmPiCatalog.mockClear();
    mockReadEngineConfigs.mockResolvedValueOnce(
      createFakeEngineConfigsSnapshot({
        ...makeSnapshot(),
        pi: { installed: false },
      }),
    );
    const uninstalled = await getEngineSettingsCatalog({ settings }, { force: true });
    expect(mockWarmPiCatalog).not.toHaveBeenCalled();
    expect(uninstalled.pi).toBeUndefined();
  });

  it('filters pi selection models by piHiddenModels while keeping full visibility.rows', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore({
      piCliPath: '/opt/pi/bin/pi',
      piHiddenModels: ['anthropic/claude-sonnet-4'],
    });
    const piModels = [
      {
        slug: 'anthropic/claude-sonnet-4',
        provider: 'anthropic',
        modelID: 'claude-sonnet-4',
        displayName: 'Claude Sonnet 4',
        contextWindow: 200_000,
        efforts: ['off', 'high'],
        defaultEffort: 'high',
      },
      {
        slug: 'deepseek/deepseek-chat',
        provider: 'deepseek',
        modelID: 'deepseek-chat',
        displayName: 'DeepSeek Chat',
        efforts: ['off'],
        defaultEffort: 'off',
      },
    ];
    mockWarmPiCatalog.mockResolvedValueOnce({ ok: true, models: 2, cliIdentity: '/opt/pi/bin/pi' });
    mockPiCatalogSnapshotFromProbe.mockImplementationOnce((res: { ok?: boolean; cliIdentity?: string }) => ({
      models: res.ok ? piModels : [],
      cliIdentity: res.cliIdentity ?? '/opt/pi/bin/pi',
      revision: 1,
    }));

    const catalog = await getEngineSettingsCatalog({ settings }, { force: true });
    expect(catalog.pi?.models.map((m) => m.value)).toEqual(['deepseek/deepseek-chat']);
    expect(catalog.pi?.visibility?.rows).toEqual([
      {
        slug: 'anthropic/claude-sonnet-4',
        providerID: 'anthropic',
        providerName: 'anthropic',
        label: 'Claude Sonnet 4',
        contextWindow: 200_000,
        efforts: ['off', 'high'],
        defaultEffort: 'high',
      },
      {
        slug: 'deepseek/deepseek-chat',
        providerID: 'deepseek',
        providerName: 'DeepSeek',
        label: 'DeepSeek Chat',
        efforts: ['off'],
        defaultEffort: 'off',
      },
    ]);
  });

  it('filters codex and kimi selection models while projecting full visibility rows', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const snap = makeSnapshot();
    snap.codex.catalogModels = [
      { slug: 'gpt-hidden', displayName: 'Hidden Codex', contextWindow: 128_000 },
      { slug: 'gpt-visible', displayName: 'Visible Codex', isDefault: true },
    ];
    snap.kimi.defaultModel = 'alias-hidden';
    snap.kimi.kap = { installed: true, running: false };
    snap.kimi.providers = [{
      ...snap.kimi.providers[0]!,
      models: [
        { alias: 'alias-hidden', model: 'upstream-hidden', maxContextSize: 64_000 },
        { alias: 'alias-visible', model: 'upstream-visible' },
      ],
    }];
    mockReadEngineConfigs.mockResolvedValueOnce(snap);
    const settings = makeSettingsStore({
      codexHiddenModels: ['gpt-hidden'],
      kimiHiddenModels: ['alias-hidden'],
    });

    const kimiCatalog = vi.fn(async () => [
      { model: 'alias-hidden', displayName: 'Runtime Alias', provider: 'runtime-provider', maxContextSize: 96_000 },
      { model: 'kap-only', displayName: 'KAP Only', provider: 'kap-provider', efforts: ['off', 'max'], defaultEffort: 'max', maxContextSize: 128_000 },
    ]);
    const catalog = await getEngineSettingsCatalog({ settings, kimiCatalog }, { force: true });
    expect(kimiCatalog).toHaveBeenCalledWith(true, false);
    expect(catalog.codex?.models.map((m) => m.value)).toEqual(['gpt-visible']);
    expect(catalog.codex?.visibility?.rows.map((r) => r.slug)).toEqual(['gpt-hidden', 'gpt-visible']);
    expect(catalog.codex?.visibility?.rows[0]?.contextWindow).toBe(128_000);
    expect(catalog.kimi?.models.map((m) => m.value)).toEqual(['alias-visible', 'kap-only']);
    expect(catalog.kimi?.visibility?.rows.map((r) => r.slug)).toEqual(['alias-hidden', 'alias-visible', 'kap-only']);
    expect(catalog.kimi?.visibility?.rows[0]).toMatchObject({ label: 'alias-hidden', contextWindow: 96_000 });
    expect(catalog.kimi?.visibility?.rows[2]).toMatchObject({ label: 'KAP Only', contextWindow: 128_000 });
    expect(catalog.kimi?.models[1]).toMatchObject({ value: 'kap-only', defaultEffort: 'max' });
    expect(catalog.kimi?.defaultModelId).toBe('alias-visible');
  });

  it('filters dsh selection models while preserving its presets and full visibility rows', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore({ dshHiddenModels: ['p/hidden'] });
    const dshCatalog = createFakeDshCatalogService();
    vi.spyOn(dshCatalog, 'get').mockResolvedValueOnce({
      models: [
        { slug: 'p/hidden', provider: 'p', model: 'hidden', contextWindow: 32_000 },
        { slug: 'p/visible', provider: 'p', model: 'visible' },
      ],
      presets: [{ id: 'standard', isDefault: true }],
      defaultSelection: { provider: 'p', model: 'hidden' },
    });

    const catalog = await getEngineSettingsCatalog({ settings, dshCatalog }, { force: true });
    expect(catalog.dsh?.models.map((m) => m.value)).toEqual(['p/visible']);
    expect(catalog.dsh?.visibility?.rows.map((r) => r.slug)).toEqual(['p/hidden', 'p/visible']);
    expect(catalog.dsh?.presets).toEqual([{ id: 'standard', isDefault: true }]);
    expect(catalog.dsh?.defaultModelId).toBe('p/visible');
  });

  it('omits unknown codex/kimi segments and dsh visibility on catalog error while retaining presets', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const snap = makeSnapshot();
    snap.codex.probeState = 'unknown';
    snap.kimi.probeState = 'unknown';
    mockReadEngineConfigs.mockResolvedValueOnce(snap);
    const dshCatalog = createFakeDshCatalogService();
    vi.spyOn(dshCatalog, 'get').mockResolvedValueOnce({
      models: [{ slug: 'p/stale', provider: 'p', model: 'stale' }],
      presets: [{ id: 'standard', isDefault: true }],
      error: 'catalog timeout',
    });

    const catalog = await getEngineSettingsCatalog({ settings: makeSettingsStore(), dshCatalog }, { force: true });
    expect(catalog.codex).toBeUndefined();
    expect(catalog.kimi).toBeUndefined();
    expect(catalog.dsh?.presets).toEqual([{ id: 'standard', isDefault: true }]);
    expect(catalog.dsh?.visibility).toBeUndefined();
    expect(catalog.dsh?.modelsDegraded).toBe(true);

    const parseFailed = makeSnapshot();
    parseFailed.codex.error = 'invalid config';
    parseFailed.kimi.error = 'invalid config';
    mockReadEngineConfigs.mockResolvedValueOnce(parseFailed);
    const failed = await getEngineSettingsCatalog({ settings: makeSettingsStore() }, { force: true });
    expect(failed.codex).toBeUndefined();
    expect(failed.kimi).toBeUndefined();

    const kapSnap = makeSnapshot();
    kapSnap.kimi.kap = { installed: true, running: false };
    mockReadEngineConfigs.mockResolvedValueOnce(kapSnap);
    const degraded = await getEngineSettingsCatalog({
      settings: makeSettingsStore(),
      kimiCatalog: async () => { throw new Error('kap unavailable'); },
    }, { force: true });
    expect(degraded.kimi?.models.map((m) => m.value)).toEqual(['kimi-k2']);
    expect(degraded.kimi?.visibility).toBeUndefined();
    expect(degraded.kimi?.modelsDegraded).toBe(true);
    expect(degraded.codex?.visibility).toBeDefined();
    expect(degraded.codex?.modelsDegraded).toBeUndefined();
  });

  it('仅普通 CLI version 不算 KAP 可用：不调用 kimiCatalog 且保留 config 模型', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const snap = makeSnapshot();
    snap.kimi.version = '1.2.3';
    delete snap.kimi.kap;
    mockReadEngineConfigs.mockResolvedValueOnce(snap);
    const kimiCatalog = vi.fn(async () => []);
    const catalog = await getEngineSettingsCatalog({ settings: makeSettingsStore(), kimiCatalog }, { force: true });
    expect(kimiCatalog).not.toHaveBeenCalled();
    expect(catalog.kimi?.models.map((m) => m.value)).toEqual(['kimi-k2']);
    expect(catalog.kimi?.modelsDegraded).toBeUndefined();
  });

  it('Pi 探针失败但保留旧模型时标记 modelsDegraded', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    mockReadEngineConfigs.mockResolvedValueOnce(
      createFakeEngineConfigsSnapshot({ ...makeSnapshot(), pi: { installed: true } }),
    );
    mockWarmPiCatalog.mockResolvedValueOnce({ ok: true, models: 1 });
    mockPiCatalogSnapshotFromProbe.mockReturnValueOnce({
      models: [{ slug: 'pi/old', provider: 'pi', modelID: 'old', displayName: 'Old', efforts: ['low'] }],
      error: 'probe failed',
    });
    const catalog = await getEngineSettingsCatalog({ settings: makeSettingsStore() }, { force: true });
    expect(catalog.pi?.models.map((m) => m.value)).toEqual(['pi/old']);
    expect(catalog.pi?.modelsDegraded).toBe(true);
    expect(catalog.pi?.visibility).toBeUndefined();
  });

  it('marks KAP budget timeout as unavailable without hiding other engines visibility', async () => {
    vi.useFakeTimers();
    const { getEngineSettingsCatalog, KIMI_CATALOG_BUDGET_MS } = await import('./engineCatalogFacade');
    const snap = makeSnapshot();
    snap.kimi.kap = { installed: true, running: false };
    snap.kimi.providers = [];
    mockReadEngineConfigs.mockResolvedValueOnce(snap);
    const deferred = Promise.withResolvers<never[]>();

    const pending = getEngineSettingsCatalog({
      settings: makeSettingsStore(),
      kimiCatalog: () => deferred.promise,
    });
    await vi.advanceTimersByTimeAsync(KIMI_CATALOG_BUDGET_MS);
    const catalog = await pending;
    expect(catalog.kimi?.models).toEqual([]);
    expect(catalog.kimi?.visibility).toBeUndefined();
    expect(catalog.kimi?.modelsDegraded).toBe(true);
    expect(catalog.codex?.visibility).toBeDefined();
  });

  it('filters antigravity selection models while keeping full visibility rows and context metadata', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const snap = createFakeEngineConfigsSnapshot({ ...makeSnapshot(), antigravity: { installed: true } });
    mockReadEngineConfigs.mockResolvedValueOnce(snap);
    const settings = makeSettingsStore({ antigravityHiddenModels: ['gemini-hidden'] });
    const agyCatalog = {
      models: [
        { slug: 'gemini-hidden', displayName: 'Hidden Gemini', efforts: [], contextWindow: 1_000_000 },
        { slug: 'gemini-visible', displayName: 'Visible Gemini', efforts: [] },
      ],
    };
    const warmAntigravity = vi.fn(() => ({
      raw: Promise.resolve(agyCatalog),
      settled: Promise.resolve(agyCatalog),
    }));

    const catalog = await getEngineSettingsCatalog({ settings, warmAntigravity }, { force: true });
    expect(catalog.antigravity?.models.map((m) => m.value)).toEqual(['gemini-visible']);
    expect(catalog.antigravity?.visibility?.rows.map((r) => r.slug)).toEqual(['gemini-hidden', 'gemini-visible']);
    expect(catalog.antigravity?.visibility?.rows[0]?.contextWindow).toBe(1_000_000);
    expect(catalog.antigravity?.defaultModelId).toBe('gemini-visible');
  });

  it('isolates in-flight engine snapshot loads across invalidateEngineSettingsCatalog so post-invalidation reads never join stale snaps', async () => {
    const { invalidateEngineSettingsCatalog, loadEngineConfigsSnap } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();

    const staleSnap = createFakeEngineConfigsSnapshot({
      ...makeSnapshot(),
      codex: { ...makeSnapshot().codex, authMode: 'none' },
    });
    const freshSnap = createFakeEngineConfigsSnapshot({
      ...makeSnapshot(),
      codex: { ...makeSnapshot().codex, authMode: 'chatgpt' },
    });
    const staleDeferred = Promise.withResolvers<EngineConfigsSnapshot>();
    mockReadEngineConfigs.mockImplementationOnce(() => staleDeferred.promise);
    mockReadEngineConfigs.mockResolvedValueOnce(freshSnap);

    // 即使在途请求本身是 force=true，作废后也必须被隔离，不得被新请求合流
    const oldLoad = loadEngineConfigsSnap(true, settings);
    invalidateEngineSettingsCatalog();

    const freshLoad = await loadEngineConfigsSnap(false, settings);
    expect(freshLoad.codex.authMode).toBe('chatgpt');
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(2);

    // 旧在途迟到落地不得覆写新缓存
    staleDeferred.resolve(staleSnap);
    await oldLoad;
    const cachedAfter = await loadEngineConfigsSnap(false, settings);
    expect(cachedAfter.codex.authMode).toBe('chatgpt');
  });

  it('skips dsh, omp, and opencode catalog probes when snapshot marks them uninstalled', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const dshCatalog = createFakeDshCatalogService();
    const dshGetSpy = vi.spyOn(dshCatalog, 'get');
    const opencodeGetSpy = vi.fn();

    mockReadEngineConfigs.mockResolvedValueOnce(
      createFakeEngineConfigsSnapshot({
        ...makeSnapshot(),
        dsh: { installed: false },
        omp: { installed: false },
        opencode: { installed: false },
        pi: { installed: false },
      }),
    );

    const catalog = await getEngineSettingsCatalog(
      {
        settings,
        dshCatalog,
        opencodeHost: { getCatalog: opencodeGetSpy },
      },
      { force: true },
    );

    expect(dshGetSpy).not.toHaveBeenCalled();
    expect(mockFetchOmpCatalogCached).not.toHaveBeenCalled();
    expect(opencodeGetSpy).not.toHaveBeenCalled();
    expect(catalog.dsh).toBeUndefined();
    expect(catalog.omp).toBeUndefined();
    expect(catalog.opencode).toBeUndefined();
  });

  it('coldAntigravityPopulate 在冷槽探测内部触发时不打断本次构建写缓存，但会作废此前已落地的旧缓存', async () => {
    const { getEngineSettingsCatalog, invalidateEngineSettingsCatalog } = await import('./engineCatalogFacade');
    mockReadEngineConfigs.mockResolvedValue(
      createFakeEngineConfigsSnapshot({
        ...makeSnapshot(),
        antigravity: { installed: true },
      }),
    );
    const settings = makeSettingsStore();
    let warmCalls = 0;
    const warmAntigravity = vi.fn((_cliPath: string | undefined, _force: boolean) => {
      warmCalls += 1;
      const p = Promise.resolve().then(() => {
        // 模拟冷槽首次探测完成 → rememberAntigravityCatalog → onAntigravityCatalogChanged({ hadPrevious: false })
        invalidateEngineSettingsCatalog({ coldAntigravityPopulate: true });
        return { models: [{ slug: `gemini-cold-${warmCalls}`, displayName: 'Gemini Cold', efforts: ['low', 'high'] }] };
      });
      return { raw: p, settled: p };
    });

    const first = await getEngineSettingsCatalog({ settings, warmAntigravity });
    expect(first.antigravity?.models.map((m) => m.value)).toEqual(['gemini-cold-1']);
    expect(warmCalls).toBe(1);

    // 紧接着第二次请求命中缓存（说明冷槽首次回填未把本次构建自杀）
    const cached = await getEngineSettingsCatalog({ settings, warmAntigravity });
    expect(cached).toBe(first);
    expect(warmCalls).toBe(1);

    // 之后另一冷槽首次落盘 → 应清空既有旧缓存，下次请求重新聚合
    invalidateEngineSettingsCatalog({ coldAntigravityPopulate: true });
    const rebuilt = await getEngineSettingsCatalog({ settings, warmAntigravity });
    expect(rebuilt.antigravity?.models.map((m) => m.value)).toEqual(['gemini-cold-2']);
    expect(warmCalls).toBe(2);
  });

  it('coldAntigravityPopulate 在 agy.settled 已落定但慢引擎段仍在途时，后续请求不得合流旧在途构建', async () => {
    const { getEngineSettingsCatalog, invalidateEngineSettingsCatalog } = await import('./engineCatalogFacade');
    mockReadEngineConfigs.mockResolvedValue(
      createFakeEngineConfigsSnapshot({
        ...makeSnapshot(),
        antigravity: { installed: true },
        dsh: { installed: true },
      }),
    );
    const settings = makeSettingsStore();
    const slowDsh = Promise.withResolvers<DshCatalog>();
    let dshCalls = 0;
    const dshCatalog = createFakeDshCatalogService();
    vi.spyOn(dshCatalog, 'get').mockImplementation(async () => {
      dshCalls += 1;
      if (dshCalls === 1) return slowDsh.promise;
      return { models: [], presets: [] };
    });

    let agyCalls = 0;
    const warmAntigravity = vi.fn(() => {
      agyCalls += 1;
      const models =
        agyCalls === 1
          ? [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low'] }]
          : [
              { slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low'] },
              { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] },
            ];
      const p = Promise.resolve({ models });
      return { raw: p, settled: p };
    });

    // Caller A 启动构建：agy.settled 迅速落定（仅 Slot 1），但 dsh 段仍在途挂起
    const callerA = getEngineSettingsCatalog({ settings, dshCatalog, warmAntigravity });
    await vi.waitFor(() => expect(agyCalls).toBe(1));
    await Promise.resolve();
    await Promise.resolve();

    // 此时 Slot 2 冷槽探测落地触发 coldAntigravityPopulate
    invalidateEngineSettingsCatalog({ coldAntigravityPopulate: true });

    // Caller B 在 Caller A 仍在途时发起请求：不得合流 Caller A 的旧 agy 结果，应独立重拉拿到 Pro 模型
    const callerBRes = await getEngineSettingsCatalog({ settings, dshCatalog, warmAntigravity });
    expect(agyCalls).toBe(2);
    expect(callerBRes.antigravity?.models.map((m) => m.value)).toEqual(['gemini-3-flash', 'claude-opus-4-6']);

    // 放行 Caller A 的慢 dsh 段，确保不会覆盖 Caller B 写入的新缓存
    slowDsh.resolve({ models: [], presets: [] });
    await callerA;
    const afterA = await getEngineSettingsCatalog({ settings, dshCatalog, warmAntigravity });
    expect(afterA.antigravity?.models.map((m) => m.value)).toEqual(['gemini-3-flash', 'claude-opus-4-6']);
    expect(agyCalls).toBe(2);
  });

  it('commitBuiltAdapterAntigravityMeta 仅回写合法解析字段并保留用户并发修改的 effort', async () => {
    const { commitBuiltAdapterAntigravityMeta } = await import('./engineCatalogFacade');
    const base = {
      id: 's-commit',
      engine: 'antigravity',
      cwd: '/tmp',
      title: 't',
      createdAt: 1,
      updatedAt: 1,
      modelId: 'gemini-4-neon',
      effort: 'xhigh',
      permissionMode: 'default',
      status: 'starting',
    } as Parameters<typeof commitBuiltAdapterAntigravityMeta>[0];

    // 1) 正常启动：未发生并发修改时提交解析槽位与插件收敛的 effort
    const live1 = { ...base };
    const patch1 = commitBuiltAdapterAntigravityMeta(
      live1,
      { antigravityAccountSlot: 2, effort: 'high' },
      undefined,
      'xhigh',
    );
    expect(patch1).toEqual({ antigravityAccountSlot: 2, effort: 'high' });
    expect(live1.antigravityAccountSlot).toBe(2);
    expect(live1.effort).toBe('high');

    // 2) 在途期间用户并发改了 effort：保留用户值并按新槽位目录收敛，不被旧 builtMeta.effort 覆盖
    const live2 = { ...base, effort: 'max' };
    const clamp = vi.fn(() => 'high');
    const patch2 = commitBuiltAdapterAntigravityMeta(
      live2,
      { antigravityAccountSlot: 3, effort: 'low' },
      undefined,
      'xhigh',
      clamp,
    );
    expect(clamp).toHaveBeenCalledWith(3, 'gemini-4-neon', 'max');
    expect(patch2).toEqual({ antigravityAccountSlot: 3, effort: 'high' });
    expect(live2.antigravityAccountSlot).toBe(3);
    expect(live2.effort).toBe('high');

    // 3) 若活 meta 的槽位已先被别处改写，不得被过时的 builtMeta.antigravityAccountSlot 覆盖
    const live3 = { ...base, antigravityAccountSlot: 4 };
    const patch3 = commitBuiltAdapterAntigravityMeta(
      live3,
      { antigravityAccountSlot: 2, effort: 'xhigh' },
      1,
      'xhigh',
    );
    expect(patch3).toEqual({});
    expect(live3.antigravityAccountSlot).toBe(4);

    // 4) 从 Antigravity 切走的非 Antigravity 会话（保留历史 antigravityAccountSlot）绝不触发 Antigravity 目录收敛
    const liveClaude = { ...base, engine: 'claude' as const, antigravityAccountSlot: 2, effort: 'max' };
    const clampNonAgy = vi.fn(() => 'high');
    const patch4 = commitBuiltAdapterAntigravityMeta(
      liveClaude,
      { antigravityAccountSlot: 2, effort: 'xhigh' },
      2,
      'xhigh',
      clampNonAgy,
    );
    expect(patch4).toEqual({});
    expect(clampNonAgy).not.toHaveBeenCalled();
    expect(liveClaude.effort).toBe('max');
  });

  it('omp 模型投影带 providerLabel 且 opencode 同 provider 取首条友好名', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    mockFetchOmpCatalogCached.mockResolvedValueOnce({
      models: [
        { slug: 'trae/minimax-m4', provider: 'trae', providerName: 'TRAEWORK', modelID: 'minimax-m4', displayName: 'MiniMax M4' },
        { slug: 'wb/glm-5.3', provider: 'wb', providerName: 'WorkBuddy', modelID: 'glm-5.3', displayName: 'GLM 5.3' },
      ],
    });
    const opencodeHost = {
      getCatalog: async () => ({
        models: [
          { slug: 'wb/a', providerID: 'wb', providerName: 'WB Studio', modelID: 'a', displayName: 'GPT-5' },
          { slug: 'wb/b', providerID: 'wb', providerName: 'WB Alt', modelID: 'b', displayName: 'Claude' },
        ],
        defaults: {},
      }),
    };
    const onOcProviderNames = vi.fn();
    const res = await getEngineSettingsCatalog({ settings, opencodeHost, onOcProviderNames }, { force: true });
    expect(res.omp?.models.map((m) => m.providerLabel)).toEqual(['Trae', 'WorkBuddy']);
    expect(res.omp?.models.map((m) => m.label)).toEqual(['Trae / MiniMax M4', 'WorkBuddy / GLM 5.3']);
    expect(res.opencode?.models.map((m) => m.providerLabel)).toEqual(['WB Studio', 'WB Studio']);
    expect(onOcProviderNames).toHaveBeenCalledWith({ wb: 'WB Studio' });

    // 空 displayName 必须回落 modelID，不得生成 'Trae / '
    mockFetchOmpCatalogCached.mockResolvedValueOnce({
      models: [
        { slug: 'trae/m2', provider: 'trae', providerName: 'TRAEWORK', modelID: 'm2', displayName: '' },
      ],
    });
    const emptyName = await getEngineSettingsCatalog({ settings }, { force: true });
    expect(emptyName.omp?.models[0]?.label).toBe('Trae / m2');
  });

  it('isolates concurrent engine subset requests via per-key segmentLoadSeq and prunes unrequested segments', async () => {
    const { getEngineSettingsCatalog, invalidateEngineSettingsCatalog } = await import('./engineCatalogFacade');
    invalidateEngineSettingsCatalog();
    mockReadEngineConfigs.mockClear();
    mockFetchOmpCatalogCached.mockClear();
    const settings = makeSettingsStore();
    const warmAntigravity = vi.fn(() => {
      const seg = Promise.resolve({ models: [{ slug: 'g', displayName: 'Gemini', efforts: ['high'] }] });
      return { raw: seg, settled: seg };
    });

    let resolveOmp!: (v: { models: Array<{ slug: string; provider: string; modelID: string; displayName?: string }> }) => void;
    mockFetchOmpCatalogCached.mockImplementationOnce(
      () => new Promise((r) => {
        resolveOmp = r;
      }),
    );
    const dshCatalog = {
      get: vi.fn(async () => ({
        models: [{ slug: 'ds/flash', provider: 'ds', model: 'flash', displayName: 'Flash' }],
        presets: [],
      })),
    };

    // 并发请求两个不同子集（omp 与 dsh）：后发起的 dsh 绝不能让先发起的 omp 丢弃段缓存写入，且不触发 AGY 预热。
    const deps = { settings, dshCatalog, warmAntigravity };
    const ompP = getEngineSettingsCatalog(deps, { engines: ['omp'] });
    const dshP = getEngineSettingsCatalog(deps, { engines: ['dsh'] });
    const dshRes = await dshP;
    expect(dshRes.dsh?.models.length).toBe(1);
    expect(dshRes.omp).toBeUndefined();
    expect(warmAntigravity).not.toHaveBeenCalled();

    resolveOmp({ models: [{ slug: 'p/m', provider: 'p', modelID: 'm', displayName: 'M' }] });
    const ompRes = await ompP;
    expect(ompRes.omp?.models.length).toBe(1);

    // 再次请求 omp 与 dsh 均应命中段缓存（不再重复调用底层探针）
    const diagOmp: Array<Record<string, unknown>> = [];
    await getEngineSettingsCatalog(deps, { engines: ['omp'], onDiag: (d) => diagOmp.push(d) });
    expect(diagOmp[0]?.cache).toBe('segment-hit');

    const diagDsh: Array<Record<string, unknown>> = [];
    await getEngineSettingsCatalog(deps, { engines: ['dsh'], onDiag: (d) => diagDsh.push(d) });
    expect(diagDsh[0]?.cache).toBe('segment-hit');
    expect(dshCatalog.get).toHaveBeenCalledTimes(1);
  });

  it('coalesces ordinary and refresh requests into a force build and preserves its fresh cache', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const slow = Promise.withResolvers<{ models: Array<{ slug: string; provider: string; modelID: string }> }>();
    mockFetchOmpCatalogCached.mockImplementationOnce(() => slow.promise);
    const force = getEngineSettingsCatalog({ settings }, { force: true });
    const ordinary = getEngineSettingsCatalog({ settings });
    const refresh = getEngineSettingsCatalog({ settings }, { refresh: true });
    slow.resolve({ models: [{ slug: 'fresh/model', provider: 'fresh', modelID: 'model' }] });
    const [a, b, c] = await Promise.all([force, ordinary, refresh]);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(mockFetchOmpCatalogCached).toHaveBeenCalledTimes(1);
    expect(await getEngineSettingsCatalog({ settings })).toBe(a);
  });

  it('coalesces subset refresh requests without caching degraded omitted segments', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const dshCatalog = createFakeDshCatalogService();
    const pending = Promise.withResolvers<DshCatalog>();
    const getSpy = vi.spyOn(dshCatalog, 'get').mockImplementationOnce(() => pending.promise);
    const diags: Array<Record<string, unknown>> = [];
    const opts = { refresh: true, engines: ['dsh'] as const, onDiag: (d: Record<string, unknown>) => diags.push(d) };
    const first = getEngineSettingsCatalog({ settings, dshCatalog }, opts);
    const second = getEngineSettingsCatalog({ settings, dshCatalog }, opts);
    pending.resolve({ models: [], presets: [] });
    await Promise.all([first, second]);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(diags.some((d) => d.cache === 'segment-coalesced')).toBe(true);

    mockFetchOmpCatalogCached.mockRejectedValueOnce(new Error('omp offline'));
    const degraded = await getEngineSettingsCatalog({ settings });
    expect(degraded.omp).toBeUndefined();
    mockFetchOmpCatalogCached.mockResolvedValueOnce({ models: [{ slug: 'fresh/model', provider: 'fresh', modelID: 'model' }] });
    const recovered = await getEngineSettingsCatalog({ settings });
    expect(recovered.omp?.models[0]?.value).toBe('fresh/model');
    expect(mockFetchOmpCatalogCached).toHaveBeenCalledTimes(2);
  });

  it('does not cache a config-only Kimi result under a revision reached during the build', async () => {
    const { getEngineSettingsCatalog, invalidateKimiCatalogCaches, engineConfigsGeneration } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const snap = makeSnapshot();
    snap.kimi.kap = { installed: false, running: false };
    const pending = Promise.withResolvers<EngineConfigsSnapshot>();
    const slowOmp = Promise.withResolvers<{ models: []; presets: [] }>();
    mockReadEngineConfigs.mockReturnValueOnce(pending.promise);
    mockFetchOmpCatalogCached.mockReturnValueOnce(slowOmp.promise);
    const snapshot = vi.fn(async () => ({
      models: [{ model: 'kimi/k3', provider: 'kimi', displayName: 'K3', efforts: ['high'] }],
      revision: 1,
    }));
    let revision = 0;
    const deps = { settings, kimiCatalogSnapshot: snapshot, kimiCatalogRevision: () => revision };
    const first = getEngineSettingsCatalog(deps);
    const generation = engineConfigsGeneration();
    pending.resolve(snap);
    await vi.waitFor(() => expect(mockFetchOmpCatalogCached).toHaveBeenCalledTimes(1));
    revision = 1;
    invalidateKimiCatalogCaches();
    slowOmp.resolve({ models: [], presets: [] });
    expect(engineConfigsGeneration()).toBe(generation);
    await first;
    snap.kimi.kap = { installed: true, running: true };
    mockReadEngineConfigs.mockResolvedValue(snap);
    const fresh = await getEngineSettingsCatalog(deps);
    expect(fresh.kimi?.models.some((model) => model.value === 'kimi/k3')).toBe(true);
    expect(await getEngineSettingsCatalog(deps)).toBe(fresh);
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it('does not cache a stale SWR snapshot when Kimi invalidation follows an epoch increment', async () => {
    const { getEngineSettingsCatalog, invalidateKimiCatalogCaches, loadEngineConfigsSnap } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const snap = makeSnapshot();
    snap.kimi.kap = { installed: false, running: false };
    mockReadEngineConfigs.mockResolvedValue(snap);
    await loadEngineConfigsSnap(false, settings);
    let revision = 1;
    const snapshot = vi.fn(async () => ({
      models: [{ model: 'kimi/k3', provider: 'kimi', displayName: 'K3', efforts: ['high'] }],
      revision: 1,
    }));
    const slowOmp = Promise.withResolvers<{ models: []; presets: [] }>();
    mockFetchOmpCatalogCached.mockReturnValueOnce(slowOmp.promise);
    const deps = { settings, kimiCatalogSnapshot: snapshot, kimiCatalogRevision: () => revision };
    const first = getEngineSettingsCatalog(deps);
    await vi.waitFor(() => expect(mockFetchOmpCatalogCached).toHaveBeenCalledTimes(1));
    invalidateKimiCatalogCaches();
    slowOmp.resolve({ models: [], presets: [] });
    await first;
    snap.kimi.kap = { installed: true, running: true };
    const fresh = await getEngineSettingsCatalog(deps);
    expect(fresh.kimi?.models.some((model) => model.value === 'kimi/k3')).toBe(true);
    expect(await getEngineSettingsCatalog(deps)).toBe(fresh);
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it('does not serve cached or in-flight catalogs after a force config snapshot refresh', async () => {
    const { getEngineSettingsCatalog, loadEngineConfigsSnap } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const snap = makeSnapshot();
    snap.kimi.kap = { installed: true, running: true };
    mockReadEngineConfigs.mockResolvedValue(snap);
    const snapshot = vi.fn(async () => ({ models: [{ model: 'kimi/k3', provider: 'kimi', displayName: 'K3', efforts: ['high'] }], revision: 0 }));
    const deps = { settings, kimiCatalogSnapshot: snapshot, kimiCatalogRevision: () => 0 };
    const cached = await getEngineSettingsCatalog(deps);
    await loadEngineConfigsSnap(true, settings);
    expect(await getEngineSettingsCatalog(deps)).not.toBe(cached);
    expect(snapshot).toHaveBeenCalledTimes(2);

    const slowOmp = Promise.withResolvers<{ models: []; presets: [] }>();
    mockFetchOmpCatalogCached.mockReturnValueOnce(slowOmp.promise);
    const diags: Array<Record<string, unknown>> = [];
    const first = getEngineSettingsCatalog(deps, { refresh: true, onDiag: (diag) => diags.push(diag) });
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(3));
    await loadEngineConfigsSnap(true, settings);
    const second = getEngineSettingsCatalog(deps, { onDiag: (diag) => diags.push(diag) });
    slowOmp.resolve({ models: [], presets: [] });
    await Promise.all([first, second]);
    expect(diags.some((diag) => diag.cache === 'coalesced')).toBe(false);
    expect(snapshot).toHaveBeenCalledTimes(4);
  });

  it('publishes a current Kimi revision for coalescing while another segment is still pending', async () => {
    const { getEngineSettingsCatalog, invalidateKimiCatalogCaches } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const snap = makeSnapshot();
    snap.kimi.kap = { installed: true, running: true };
    mockReadEngineConfigs.mockResolvedValue(snap);
    const slowOmp = Promise.withResolvers<{ models: []; presets: [] }>();
    mockFetchOmpCatalogCached.mockReturnValueOnce(slowOmp.promise);
    let revision = 0;
    const snapshot = vi.fn(async () => {
      revision = 1;
      invalidateKimiCatalogCaches();
      return { models: [{ model: 'kimi/k3', provider: 'kimi', displayName: 'K3', efforts: ['high'] }], revision: 1 };
    });
    const deps = { settings, kimiCatalogSnapshot: snapshot, kimiCatalogRevision: () => revision };
    const first = getEngineSettingsCatalog(deps);
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(1));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const diags: Array<Record<string, unknown>> = [];
    const second = getEngineSettingsCatalog(deps, { onDiag: (diag) => diags.push(diag) });
    slowOmp.resolve({ models: [], presets: [] });
    const [a, b] = await Promise.all([first, second]);
    expect(b).toBe(a);
    expect(diags.some((diag) => diag.cache === 'coalesced')).toBe(true);
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it('does not let an invalidated subset publish its revision into a reused request slot', async () => {
    const { getEngineSettingsCatalog, invalidateEngineSettingsCatalog, invalidateKimiCatalogCaches } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const snap = makeSnapshot();
    snap.kimi.kap = { installed: true, running: true };
    mockReadEngineConfigs.mockResolvedValue(snap);
    const firstSnapshot = Promise.withResolvers<{ models: []; revision: number }>();
    const secondSnapshot = Promise.withResolvers<{ models: []; revision: number }>();
    const thirdSnapshot = Promise.withResolvers<{ models: Array<{ model: string; provider: string; displayName: string; efforts: string[] }>; revision: number }>();
    const snapshot = vi.fn()
      .mockImplementationOnce(() => firstSnapshot.promise)
      .mockImplementationOnce(() => secondSnapshot.promise)
      .mockImplementationOnce(() => thirdSnapshot.promise);
    let revision = 0;
    const deps = { settings, kimiCatalogSnapshot: snapshot, kimiCatalogRevision: () => revision };
    const first = getEngineSettingsCatalog(deps, { engines: ['kimi'] });
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(1));
    invalidateEngineSettingsCatalog();
    const second = getEngineSettingsCatalog(deps, { engines: ['kimi'] });
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(2));
    revision = 1;
    invalidateKimiCatalogCaches();
    firstSnapshot.resolve({ models: [], revision: 1 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const third = getEngineSettingsCatalog(deps, { engines: ['kimi'] });
    secondSnapshot.resolve({ models: [], revision: 0 });
    thirdSnapshot.resolve({ models: [{ model: 'kimi/k3', provider: 'kimi', displayName: 'K3', efforts: ['high'] }], revision: 1 });
    await Promise.all([first, second, third]);
    expect(snapshot).toHaveBeenCalledTimes(3);
  });

  it('does not cache a subset build when a concurrent force snapshot refresh invalidates its config', async () => {
    const { getEngineSettingsCatalog, loadEngineConfigsSnap } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const snap = makeSnapshot();
    snap.kimi.kap = { installed: true, running: true };
    const pending = Promise.withResolvers<EngineConfigsSnapshot>();
    mockReadEngineConfigs.mockReturnValueOnce(pending.promise);
    mockReadEngineConfigs.mockResolvedValue(snap);
    const snapshot = vi.fn(async () => ({ models: [{ model: 'kimi/k3', provider: 'kimi', displayName: 'K3', efforts: ['high'] }], revision: 0 }));
    const deps = { settings, kimiCatalogSnapshot: snapshot, kimiCatalogRevision: () => 0 };
    const first = getEngineSettingsCatalog(deps, { engines: ['kimi'] });
    await loadEngineConfigsSnap(true, settings);
    pending.resolve(snap);
    await first;
    await getEngineSettingsCatalog(deps, { engines: ['kimi'] });
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it('caches the build that fetched the current Kimi revision through its own invalidation notification', async () => {
    const { getEngineSettingsCatalog, invalidateKimiCatalogCaches } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const snap = makeSnapshot();
    snap.kimi.kap = { installed: true, running: true };
    mockReadEngineConfigs.mockResolvedValue(snap);
    let revision = 0;
    const snapshot = vi.fn(async () => {
      revision = 1;
      invalidateKimiCatalogCaches();
      return { models: [{ model: 'kimi/k3', provider: 'kimi', displayName: 'K3', efforts: ['high'] }], revision: 1 };
    });
    const deps = { settings, kimiCatalogSnapshot: snapshot, kimiCatalogRevision: () => revision };
    const fresh = await getEngineSettingsCatalog(deps);
    expect(fresh.kimi?.models.some((model) => model.value === 'kimi/k3')).toBe(true);
    expect(await getEngineSettingsCatalog(deps)).toBe(fresh);
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it('drops stale Kimi builds by revision but caches the snapshot that fetched the current revision', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const snap = makeSnapshot();
    snap.kimi.kap = { installed: true, running: true };
    mockReadEngineConfigs.mockResolvedValue(snap);
    let revision = 0;
    const snapshot = vi.fn(async () => ({
      models: [{ model: 'kimi/k3', provider: 'kimi', displayName: 'K3', efforts: ['off', 'high'] }],
      revision,
    }));
    const dshCatalog = createFakeDshCatalogService();
    const slow = Promise.withResolvers<DshCatalog>();
    vi.spyOn(dshCatalog, 'get').mockImplementationOnce(() => slow.promise);
    const deps = { settings, dshCatalog, kimiCatalogSnapshot: snapshot, kimiCatalogRevision: () => revision };
    const firstPromise = getEngineSettingsCatalog(deps);
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(1));
    revision = 1;
    slow.resolve({ models: [], presets: [] });
    const stale = await firstPromise;
    expect(stale.kimi).toBeUndefined();

    const fresh = await getEngineSettingsCatalog(deps);
    expect(fresh.kimi?.models.some((model) => model.value === 'kimi/k3')).toBe(true);
    expect(await getEngineSettingsCatalog(deps)).toBe(fresh);
    expect(snapshot).toHaveBeenCalledTimes(2);
  });
});
