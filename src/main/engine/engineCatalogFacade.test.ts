import {
  createFakeDshCatalogService,
  createFakeEngineConfigsSnapshot,
  createFakeSettingsStore,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, DshCatalog, EngineConfigsSnapshot, EngineId } from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';
import { isCustomAcpEngine } from '@shared/engines';
import type { SettingsStore } from '../config/settings';

const mockReadEngineConfigs = vi.fn();
const mockFetchOmpCatalogCached = vi.fn();
const mockPeekOmpCatalogCached = vi.fn();
const mockWarmPiCatalog = vi.fn();
const mockPiCatalogSnapshotFromProbe = vi.fn();

vi.mock('../config/engineConfigs', () => ({
  readEngineConfigs: (...args: unknown[]) => mockReadEngineConfigs(...args),
}));

vi.mock('./ompShared/resolveOmp', () => ({
  fetchOmpCatalogCached: (...args: unknown[]) => mockFetchOmpCatalogCached(...args),
  peekOmpCatalogCached: (...args: unknown[]) => mockPeekOmpCatalogCached(...args),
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
    mockPeekOmpCatalogCached.mockReturnValue(undefined);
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
    expect(avail.map((a) => a.id)).toEqual(
      settings.get().engineOrder.filter((id) => !isCustomAcpEngine(id)),
    );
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

  it('scoped catalog-only invalidation preserves 8-engine config cache and unrelated segment caches', async () => {
    const {
      getEngineSettingsCatalog,
      invalidateEngineSettingsCatalog,
      invalidateKimiCatalogCaches,
      listAvailableEngines,
    } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    mockReadEngineConfigs.mockResolvedValue(
      createFakeEngineConfigsSnapshot({
        ...makeSnapshot(),
        antigravity: { installed: true },
      }),
    );
    const dshCatalog = createFakeDshCatalogService();
    const dshGetSpy = vi.spyOn(dshCatalog, 'get').mockResolvedValue({
      models: [{ slug: 'ds/r1', provider: 'ds', model: 'r1', displayName: 'R1' }],
      presets: [{ id: 'standard', isDefault: true }],
    });
    let agyVer = 0;
    const warmAntigravity = vi.fn(() => {
      agyVer += 1;
      const seg = Promise.resolve({
        models: [{ slug: `gemini-v${agyVer}`, displayName: `Gemini v${agyVer}`, efforts: ['high'] }],
      });
      return { raw: seg, settled: seg };
    });

    // 1) 预热 8 引擎配置快照与两个子集段缓存（antigravity 与 dsh）
    await listAvailableEngines(false, settings);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1);
    const agyFirst = await getEngineSettingsCatalog({ settings, warmAntigravity }, { engines: ['antigravity'] });
    expect(agyFirst.antigravity?.models.map((m) => m.value)).toEqual(['gemini-v1']);
    await getEngineSettingsCatalog({ settings, dshCatalog }, { engines: ['dsh'] });
    expect(dshGetSpy).toHaveBeenCalledTimes(1);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1);

    // 2) 纯目录作废（invalidateConfigSnap: false）绝不触发 readEngineConfigs，且保留无关 dsh 段缓存
    invalidateEngineSettingsCatalog({ engines: ['antigravity'], invalidateConfigSnap: false });
    const avail = await listAvailableEngines(false, settings);
    expect(avail.find((e) => e.id === 'antigravity')?.available).toBe(true);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1);

    const dshDiag: Array<Record<string, unknown>> = [];
    await getEngineSettingsCatalog({ settings, dshCatalog }, { engines: ['dsh'], onDiag: (d) => dshDiag.push(d) });
    expect(dshDiag[0]?.cache).toBe('segment-hit');
    expect(dshGetSpy).toHaveBeenCalledTimes(1);

    // antigravity 段已重建但依然复用 engineProbeStore 内的配置槽位（零额外 readEngineConfigs）
    const agySecond = await getEngineSettingsCatalog({ settings, warmAntigravity }, { engines: ['antigravity'] });
    expect(agySecond.antigravity?.models.map((m) => m.value)).toEqual(['gemini-v2']);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1);

    // 3) Kimi 纯目录作废（invalidateConfigSnap: false）同样保留 8 引擎配置快照
    invalidateKimiCatalogCaches({ invalidateConfigSnap: false });
    await listAvailableEngines(false, settings);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1);
  });

  it('scoped config invalidation gap-fills ONLY invalidated engines in engineProbeStore without re-probing the other 7', async () => {
    const { invalidateEngineSettingsCatalog, loadEngineConfigsSnap } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const initialSnap = createFakeEngineConfigsSnapshot({
      ...makeSnapshot(),
      codex: { ...makeSnapshot().codex, home: '/cached-codex' },
      kimi: { ...makeSnapshot().kimi, home: '/kimi-v1', exists: false },
    });
    const gapFillSnap = createFakeEngineConfigsSnapshot({
      ...makeSnapshot(),
      // 若误用全量覆盖，codex 会被改成 /should-not-overwrite；gap-fill 只应采纳 kimi
      codex: { ...makeSnapshot().codex, home: '/should-not-overwrite', probeState: 'unknown' },
      kimi: { ...makeSnapshot().kimi, home: '/kimi-v2', exists: true },
    });
    mockReadEngineConfigs
      .mockResolvedValueOnce(initialSnap)
      .mockResolvedValueOnce(gapFillSnap);

    // 1) 首次全量探测写入 8 个槽位
    const first = await loadEngineConfigsSnap(false, settings);
    expect(first.codex.home).toBe('/cached-codex');
    expect(first.kimi.home).toBe('/kimi-v1');
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1);

    // 2) 仅作废 kimi 配置槽位 → 下次 loadEngineConfigsSnap 只 gap-fill ['kimi']，不重探其余 7 引擎
    invalidateEngineSettingsCatalog({ engines: ['kimi'], invalidateConfigSnap: true });
    const afterGapFill = await loadEngineConfigsSnap(false, settings);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(2);
    expect(mockReadEngineConfigs).toHaveBeenLastCalledWith(expect.objectContaining({ engines: ['kimi'] }));
    expect(afterGapFill.kimi.home).toBe('/kimi-v2');
    expect(afterGapFill.kimi.exists).toBe(true);
    expect(afterGapFill.codex.home).toBe('/cached-codex');

    // 3) gap-fill 落地后 8 槽齐全 → 再次读取直接命中缓存（零 readEngineConfigs 调用）
    const cached = await loadEngineConfigsSnap(false, settings);
    expect(cached.kimi.home).toBe('/kimi-v2');
    expect(cached.codex.home).toBe('/cached-codex');
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(2);
  });

  it('enforces OMP_CATALOG_BUDGET_MS on omp segment without blocking settingsCatalog and self-heals on late settle', async () => {
    vi.useFakeTimers();
    const { getEngineSettingsCatalog, OMP_CATALOG_BUDGET_MS } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const ompDeferred = Promise.withResolvers<{
      models: Array<{ slug: string; provider: string; modelID: string; displayName: string }>;
    }>();
    mockFetchOmpCatalogCached.mockImplementationOnce(() => ompDeferred.promise);

    // 1) omp 挂起超 OMP_CATALOG_BUDGET_MS → 整包准时返回，省略 omp 段，其余段完整
    const pending = getEngineSettingsCatalog({ settings });
    await vi.advanceTimersByTimeAsync(OMP_CATALOG_BUDGET_MS + 10);
    const first = await pending;
    expect(first.omp).toBeUndefined();
    expect(first.codex?.models.map((m) => m.value)).toEqual(['gpt-5']);

    // 2) 迟到落地后自愈，下次请求补齐 omp 段
    ompDeferred.resolve({
      models: [{ slug: 'anthropic/claude-opus', provider: 'anthropic', modelID: 'claude-opus', displayName: 'Claude Opus' }],
    });
    await vi.advanceTimersByTimeAsync(0);

    mockFetchOmpCatalogCached.mockResolvedValueOnce({
      models: [{ slug: 'anthropic/claude-opus', provider: 'anthropic', modelID: 'claude-opus', displayName: 'Claude Opus' }],
    });
    const recovered = await getEngineSettingsCatalog({ settings });
    expect(recovered.omp?.models.map((m) => m.value)).toEqual(['anthropic/claude-opus']);
  });

  it('gap-fill encountering concurrent full invalidation never leaks unknown placeholders for the other 7 engines', async () => {
    const { invalidateEngineSettingsCatalog, loadEngineConfigsSnap } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const initialSnap = createFakeEngineConfigsSnapshot({
      ...makeSnapshot(),
      codex: { ...makeSnapshot().codex, home: '/good-codex', installed: true },
      claude: { ...makeSnapshot().claude, cliPath: '/good-claude', installed: true },
      kimi: { ...makeSnapshot().kimi, home: '/kimi-v1', exists: false },
    });
    const partialGapFill = Promise.withResolvers<EngineConfigsSnapshot>();
    mockReadEngineConfigs
      .mockResolvedValueOnce(initialSnap)
      .mockReturnValueOnce(partialGapFill.promise);

    await loadEngineConfigsSnap(false, settings);
    invalidateEngineSettingsCatalog({ engines: ['kimi'], invalidateConfigSnap: true });

    const gapPromise = loadEngineConfigsSnap(false, settings);
    await vi.waitFor(() => expect(mockReadEngineConfigs).toHaveBeenCalledTimes(2));

    // 在途期间发生全局作废：gap-fill 探测仅含 kimi，其余 7 引擎在回包中是 unknown/installed:false 占位
    invalidateEngineSettingsCatalog();
    partialGapFill.resolve(
      createFakeEngineConfigsSnapshot({
        ...makeSnapshot(),
        codex: { ...makeSnapshot().codex, home: '/placeholder', installed: false, probeState: 'unknown' },
        claude: { ...makeSnapshot().claude, cliPath: '/placeholder', installed: false, probeState: 'unknown' },
        kimi: { ...makeSnapshot().kimi, home: '/kimi-v2', exists: true },
      }),
    );

    const res = await gapPromise;
    expect(res.kimi.home).toBe('/kimi-v2');
    expect(res.codex.home).toBe('/good-codex');
    expect(res.codex.installed).toBe(true);
    expect(res.claude.cliPath).toBe('/good-claude');
    expect(res.claude.installed).toBe(true);
  });

  it('gap-fill with partial overlap on in-flight loadSingleEngineConfigSnap awaits both without dropping either engine', async () => {
    const { invalidateEngineSettingsCatalog, loadEngineConfigsSnap, loadSingleEngineConfigSnap } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const initialSnap = createFakeEngineConfigsSnapshot({
      ...makeSnapshot(),
      codex: { ...makeSnapshot().codex, home: '/codex-v1' },
      kimi: { ...makeSnapshot().kimi, home: '/kimi-v1' },
      dsh: { ...makeSnapshot().dsh, home: '/dsh-v1' },
    });
    const singleKimiDeferred = Promise.withResolvers<EngineConfigsSnapshot>();
    const gapDshDeferred = Promise.withResolvers<EngineConfigsSnapshot>();
    mockReadEngineConfigs
      .mockResolvedValueOnce(initialSnap)
      .mockReturnValueOnce(singleKimiDeferred.promise)
      .mockReturnValueOnce(gapDshDeferred.promise);

    await loadEngineConfigsSnap(false, settings);
    invalidateEngineSettingsCatalog({ engines: ['kimi', 'dsh'], invalidateConfigSnap: true });

    // 先启动 kimi 单引擎读取，再启动全量 gap-fill（缺失 kimi + dsh）
    const singleP = loadSingleEngineConfigSnap('kimi', false, settings);
    await vi.waitFor(() => expect(mockReadEngineConfigs).toHaveBeenCalledTimes(2));
    const fullP = loadEngineConfigsSnap(false, settings);
    await vi.waitFor(() => expect(mockReadEngineConfigs).toHaveBeenCalledTimes(3));
    expect(mockReadEngineConfigs).toHaveBeenLastCalledWith(expect.objectContaining({ engines: ['dsh'] }));

    singleKimiDeferred.resolve(
      createFakeEngineConfigsSnapshot({
        ...makeSnapshot(),
        kimi: { ...makeSnapshot().kimi, home: '/kimi-v2', exists: true },
      }),
    );
    gapDshDeferred.resolve(
      createFakeEngineConfigsSnapshot({
        ...makeSnapshot(),
        dsh: { ...makeSnapshot().dsh, home: '/dsh-v2', installed: true },
      }),
    );

    const [, fullRes] = await Promise.all([singleP, fullP]);
    expect(fullRes.codex.home).toBe('/codex-v1');
    expect(fullRes.kimi.home).toBe('/kimi-v2');
    expect(fullRes.dsh.home).toBe('/dsh-v2');
  });

  it('invalidateKimiCatalogCaches({ invalidateConfigSnap: true }) blocks coalescing onto an in-flight catalog build', async () => {
    const { getEngineSettingsCatalog, invalidateKimiCatalogCaches } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const snap = makeSnapshot();
    snap.kimi.kap = { installed: true, running: true };
    mockReadEngineConfigs.mockResolvedValue(snap);
    const slowOmp = Promise.withResolvers<{ models: []; presets: [] }>();
    mockFetchOmpCatalogCached
      .mockReturnValueOnce(slowOmp.promise)
      .mockResolvedValueOnce({ models: [], presets: [] });
    const snapshot = vi.fn(async () => ({
      models: [{ model: 'kimi/k3', provider: 'kimi', displayName: 'K3', efforts: ['high'] }],
      revision: 0,
    }));
    const deps = { settings, kimiCatalogSnapshot: snapshot, kimiCatalogRevision: () => 0 };

    const first = getEngineSettingsCatalog(deps);
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(1));
    invalidateKimiCatalogCaches({ invalidateConfigSnap: true });

    const diags: Array<Record<string, unknown>> = [];
    const second = getEngineSettingsCatalog(deps, { onDiag: (d) => diags.push(d) });
    slowOmp.resolve({ models: [], presets: [] });
    await Promise.all([first, second]);

    expect(diags.some((d) => d.cache === 'coalesced')).toBe(false);
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it('coalesced loadSingleEngineConfigSnap respects LatestWinsGate invalidation and never pairs stale snap with a newer revision', async () => {
    const { engineProbeStore } = await import('../config/engineProbeStore');
    const { loadEngineConfigsSnap, loadSingleEngineConfigSnap } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const slowFull = Promise.withResolvers<EngineConfigsSnapshot>();
    const freshCodex = createFakeEngineConfigsSnapshot({
      ...makeSnapshot(),
      codex: { ...makeSnapshot().codex, home: '/codex-fresh-v2' },
    });
    mockReadEngineConfigs
      .mockReturnValueOnce(slowFull.promise)
      .mockResolvedValueOnce(freshCodex);

    // 1) 全量探测在途，单引擎非 force 探测合流到同一 engineProbeStore in-flight
    const fullP = loadEngineConfigsSnap(false, settings);
    await vi.waitFor(() => expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1));
    const coalescedSingleP = loadSingleEngineConfigSnap('codex', false, settings);

    // 2) 模拟外部作废单引擎并提交新版本（如 cliUpdateDeps.readCurrent / engine.ipc）
    engineProbeStore.invalidateEngine('codex');
    const newerRes = await loadSingleEngineConfigSnap('codex', true, settings, false);
    expect(newerRes.snap.codex.home).toBe('/codex-fresh-v2');

    // 3) 旧全量晚落地：合流的单引擎读取必须返回 invalidated: true，绝不拿旧 snap 错配新 revision
    slowFull.resolve(
      createFakeEngineConfigsSnapshot({
        ...makeSnapshot(),
        codex: { ...makeSnapshot().codex, home: '/codex-stale-v1' },
      }),
    );
    await fullP;
    const coalescedRes = await coalescedSingleP;
    expect(coalescedRes.invalidated).toBe(true);
    expect(coalescedRes.revision).not.toBe(newerRes.revision);
  });

  it('coalesced loadEngineConfigsSnap(true) does not bump enginesSnapGen or degrade an in-flight force catalog build', async () => {
    const { getEngineSettingsCatalog, loadEngineConfigsSnap } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const pendingSnap = Promise.withResolvers<EngineConfigsSnapshot>();
    mockReadEngineConfigs.mockReturnValueOnce(pendingSnap.promise);
    const snap = makeSnapshot();

    const catalogP = getEngineSettingsCatalog({ settings }, { force: true });
    await vi.waitFor(() => expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1));

    // 并发触发第二次 loadEngineConfigsSnap(true) 合流，不得误推 enginesSnapGen 破坏领航方目录写缓存
    const concurrentForceP = loadEngineConfigsSnap(true, settings);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1);

    pendingSnap.resolve(snap);
    const [catalog1] = await Promise.all([catalogP, concurrentForceP]);
    const catalog2 = await getEngineSettingsCatalog({ settings });
    expect(catalog2).toBe(catalog1);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1);
  });

  it('uncommitted unknown single-engine probe returns revision -1 so remote clients never stamp it up-to-date', async () => {
    const { engineConfigsRevision, loadEngineConfigsSnap, loadSingleEngineConfigSnap } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const slowFull = Promise.withResolvers<EngineConfigsSnapshot>();
    mockReadEngineConfigs.mockReturnValueOnce(slowFull.promise);

    // 全量探测在途，codex 非 force 单引擎合流；codex 返回 unknown 未落盘而其余 7 引擎落盘推进了 storeRevision
    const fullP = loadEngineConfigsSnap(false, settings);
    await vi.waitFor(() => expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1));
    const singleP = loadSingleEngineConfigSnap('codex', false, settings);

    slowFull.resolve(
      createFakeEngineConfigsSnapshot({
        ...makeSnapshot(),
        codex: { ...makeSnapshot().codex, probeState: 'unknown', authProbeState: 'unknown', catalogProbeState: 'unknown' },
      }),
    );
    await fullP;
    const singleRes = await singleP;
    expect(singleRes.invalidated).toBeUndefined();
    expect(singleRes.revision).toBe(-1);
    expect(singleRes.revision).not.toBe(engineConfigsRevision());
  });

  it('forced subset getEngineSettingsCatalog invalidates full cache, overlapping segments, and concurrent full builds', async () => {
    const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    mockReadEngineConfigs.mockResolvedValue(makeSnapshot());

    const dshCatalog = createFakeDshCatalogService();
    let dshVer = 0;
    vi.spyOn(dshCatalog, 'get').mockImplementation(async () => {
      dshVer += 1;
      return {
        models: [{ slug: `ds/v${dshVer}`, provider: 'ds', model: `v${dshVer}`, displayName: `V${dshVer}` }],
        presets: [{ id: 'standard', isDefault: true }],
      };
    });

    // 1) 预热全量聚合缓存（dsh=v1）和重叠子集缓存 ['codex', 'dsh']
    const fullV1 = await getEngineSettingsCatalog({ settings, dshCatalog });
    expect(fullV1.dsh?.models.map((m) => m.value)).toEqual(['ds/v1']);

    // 2) 显式子集强刷 ['dsh'] -> 产出 v2，同时作废 full 缓存
    const forcedSubset = await getEngineSettingsCatalog({ settings, dshCatalog }, { force: true, engines: ['dsh'] });
    expect(forcedSubset.dsh?.models.map((m) => m.value)).toEqual(['ds/v2']);

    // 3) 紧接着非 force 读取 ['dsh'] 不得回退到旧 full 缓存里的 v1
    const afterSubset = await getEngineSettingsCatalog({ settings, dshCatalog }, { engines: ['dsh'] });
    expect(afterSubset.dsh?.models.map((m) => m.value)).toEqual(['ds/v2']);

    // 4) 并发竞态：在途全量读取启动于强刷之前、晚于强刷落地，不得把旧 dsh 回灌进 engineCatalogCache
    const slowOmp = Promise.withResolvers<{ models: []; presets: [] }>();
    mockFetchOmpCatalogCached
      .mockReturnValueOnce(slowOmp.promise)
      .mockResolvedValue({ models: [], presets: [] });
    const racingFull = getEngineSettingsCatalog({ settings, dshCatalog });
    await vi.waitFor(() => expect(dshVer).toBe(3));
    const forcedV4 = await getEngineSettingsCatalog({ settings, dshCatalog }, { force: true, engines: ['dsh'] });
    expect(forcedV4.dsh?.models.map((m) => m.value)).toEqual(['ds/v4']);
    slowOmp.resolve({ models: [], presets: [] });
    await racingFull;

    const afterRace = await getEngineSettingsCatalog({ settings, dshCatalog }, { engines: ['dsh'] });
    expect(afterRace.dsh?.models.map((m) => m.value)).toEqual(['ds/v4']);
  });

  it('external engineProbeStore.invalidateEngine prevents post-invalidation single/gap-fill from coalescing onto doomed single probe', async () => {
    const { engineProbeStore } = await import('../config/engineProbeStore');
    const { loadSingleEngineConfigSnap } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const doomed = Promise.withResolvers<EngineConfigsSnapshot>();
    const freshSnap = createFakeEngineConfigsSnapshot({
      ...makeSnapshot(),
      codex: { ...makeSnapshot().codex, home: '/codex-post-invalidation' },
    });
    mockReadEngineConfigs
      .mockReturnValueOnce(doomed.promise)
      .mockResolvedValueOnce(freshSnap);

    // Call A 启动并挂入 singleEngineSnapLoading
    const callA = loadSingleEngineConfigSnap('codex', false, settings);
    await vi.waitFor(() => expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1));

    // 外部直接作废单引擎（模拟 cliUpdateDeps.readCurrent）
    engineProbeStore.invalidateEngine('codex');

    // Call B 必须另起新探测，绝不搭车 Call A 导致静默返回 invalidated: true
    const callBRes = await loadSingleEngineConfigSnap('codex', false, settings);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(2);
    expect(callBRes.invalidated).toBeUndefined();
    expect(callBRes.snap.codex.home).toBe('/codex-post-invalidation');

    doomed.resolve(
      createFakeEngineConfigsSnapshot({
        ...makeSnapshot(),
        codex: { ...makeSnapshot().codex, home: '/codex-doomed' },
      }),
    );
    const callARes = await callA;
    expect(callARes.invalidated).toBe(true);
  });

  it('external Kimi config invalidation during kimiCatalogSnapshot without revision bump is never swallowed by self-invalidation exemption', async () => {
    const { getEngineSettingsCatalog, invalidateKimiCatalogCaches } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();
    const snap = makeSnapshot();
    snap.kimi.kap = { installed: true, running: true };
    mockReadEngineConfigs.mockResolvedValue(snap);

    const kimiPending = Promise.withResolvers<{
      models: Array<{ model: string; provider: string; displayName: string; efforts: string[] }>;
      revision: number;
    }>();
    const slowOmp = Promise.withResolvers<{ models: []; presets: [] }>();
    mockFetchOmpCatalogCached
      .mockReturnValueOnce(slowOmp.promise)
      .mockResolvedValue({ models: [], presets: [] });
    const snapshot = vi
      .fn()
      .mockImplementationOnce(() => kimiPending.promise)
      .mockResolvedValueOnce({
        models: [{ model: 'kimi/fresh', provider: 'kimi', displayName: 'Fresh', efforts: ['high'] }],
        revision: 1,
      });
    const deps = { settings, kimiCatalogSnapshot: snapshot, kimiCatalogRevision: () => 1 };

    const first = getEngineSettingsCatalog(deps);
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(1));

    // 外部 config 作废（revision 维持 1 不变）发生在 kimiCatalogSnapshot 在途期间
    invalidateKimiCatalogCaches({ invalidateConfigSnap: true });
    kimiPending.resolve({
      models: [{ model: 'kimi/stale', provider: 'kimi', displayName: 'Stale', efforts: ['high'] }],
      revision: 1,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    // 后续请求不得搭车已被外部作废的 first，且 first 迟到落地后不得覆盖 60s 缓存
    const diags: Array<Record<string, unknown>> = [];
    const secondRes = await getEngineSettingsCatalog(deps, { onDiag: (d) => diags.push(d) });
    slowOmp.resolve({ models: [], presets: [] });
    await first;
    const thirdRes = await getEngineSettingsCatalog(deps);

    expect(diags.some((d) => d.cache === 'coalesced')).toBe(false);
    expect(secondRes.kimi?.models.map((m) => m.value)).toEqual(['kimi-k2', 'kimi/fresh']);
    expect(thirdRes.kimi?.models.map((m) => m.value)).toEqual(['kimi-k2', 'kimi/fresh']);
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it('isAntigravitySlotValidForCommit / assertAntigravitySlotValidForHandover / assertAntigravityPreStartSlotValid：交接期被标为 skipAutoSwitch 时阻断自动提交', async () => {
    const {
      isAntigravitySlotValidForCommit,
      assertAntigravitySlotValidForHandover,
      assertAntigravityPreStartSlotValid,
    } = await import('./engineCatalogFacade');
    const excluded = new Set<number>([2]);
    const restricted = { value: false };
    const recovery = {
      hasRestrictedSlot: () => restricted.value,
      isSlotUsable: () => true,
      isAutoSwitchExcluded: (slot: number) => excluded.has(slot),
      isSlotModelUnavailable: () => false,
    };

    expect(isAntigravitySlotValidForCommit(recovery, 2)).toBe(false);
    expect(isAntigravitySlotValidForCommit(recovery, 3)).toBe(true);
    expect(assertAntigravitySlotValidForHandover(recovery, 2, true)).toBe(false);
    expect(() => assertAntigravitySlotValidForHandover(recovery, 2, false)).toThrow(/仅手动|manual-only/);
    expect(() => assertAntigravityPreStartSlotValid(recovery, 2, '#1')).toThrow(/没有其他可用账号|no other usable account/);

    // 若同时触发 403 熔断，报错文案优先表达受限/不可用
    restricted.value = true;
    expect(() => assertAntigravitySlotValidForHandover(recovery, 2, false)).toThrow(/403|restricted/);
  });

  it('peekCachedModelDisplayLabel：复用共享 modelDisplayLabel 覆盖全 9 类 modelCatalogSource', async () => {
    const { loadEngineConfigsSnap, peekCachedModelDisplayLabel } = await import('./engineCatalogFacade');
    const { rememberPiCatalog, clearPiCatalog } = await import('./pi/piCatalog');
    const { rememberAntigravityCatalog, setAntigravityCatalogAuthority, forgetAntigravityCatalog } = await import('./antigravity/antigravityCatalog');
    try {
      mockReadEngineConfigs.mockResolvedValueOnce(
        createFakeEngineConfigsSnapshot({
          ...makeSnapshot(),
          codex: {
            home: '',
            configPath: '',
            exists: true,
            authMode: 'none',
            providers: [],
            catalogModels: [{ slug: 'codex-custom', displayName: 'Codex Alias', efforts: ['high'] }],
          },
          kimi: {
            home: '',
            configPath: '',
            exists: true,
            providers: [
              {
                id: 'moonshot',
                type: 'openai',
                baseUrl: '',
                hasKey: false,
                models: [{ alias: 'kimi-user-alias', model: 'k2-raw', efforts: ['high'] }],
              },
            ],
          },
        }),
      );
      await loadEngineConfigsSnap(true, makeSettingsStore());
      mockPeekOmpCatalogCached.mockReturnValue({
        data: { models: [{ slug: 'omp/raw-id', provider: 'omp', modelID: 'raw-id', displayName: 'OMP Pretty' }] },
        stale: false,
      });
      rememberPiCatalog(
        [{ id: 'pi-raw', provider: 'pi-prov', name: 'Pi Pretty', reasoning: true }],
        'pi-test-cli',
      );
      rememberAntigravityCatalog(
        [{ slug: 'agy-raw', displayName: 'AGY Pretty', efforts: ['high'] }],
        'agy-test-cli',
      );
      setAntigravityCatalogAuthority('agy-test-cli');
      const hosts = {
        opencodeHost: {
          peekCatalog: () => ({
            models: [{ slug: 'oc/raw-id', providerID: 'oc', providerName: 'OC', modelID: 'raw-id', displayName: 'OpenCode Pretty', efforts: [] }],
            defaults: {},
          }),
        },
        dshCatalog: {
          peekCatalog: () => ({
            models: [{ slug: 'common-agent', provider: 'deepseek', model: 'common-agent', displayName: 'deepseek-v4.1-flash', efforts: [] }],
            presets: [],
          }),
        },
        kapHost: {
          catalogEntries: [{ model: 'k2-raw', displayName: 'Kimi KAP Pretty' }],
        },
        claudeLabels: { sonnet: 'Claude Gateway 4.5' },
        customAcpModelLabels: { 'acp-raw': 'Custom ACP Pretty' },
        lang: 'en' as const,
      };

      expect(peekCachedModelDisplayLabel('claude', 'sonnet', hosts)).toBe('Claude Gateway 4.5');
      expect(peekCachedModelDisplayLabel('codex', 'codex-custom', hosts)).toBe('Codex Alias');
      expect(peekCachedModelDisplayLabel('kimi', 'k2-raw', hosts)).toBe('Kimi KAP Pretty');
      expect(peekCachedModelDisplayLabel('opencode', 'oc/raw-id', hosts)).toBe('OpenCode Pretty');
      expect(peekCachedModelDisplayLabel('omp', 'omp/raw-id', hosts)).toBe('OMP Pretty');
      expect(peekCachedModelDisplayLabel('pi', 'pi-prov/pi-raw', hosts)).toBe('Pi Pretty');
      expect(peekCachedModelDisplayLabel('dsh', 'common-agent', hosts)).toBe('deepseek-v4.1-flash');
      expect(peekCachedModelDisplayLabel('antigravity', 'agy-raw', hosts)).toBe('AGY Pretty');
      expect(peekCachedModelDisplayLabel('acp', 'acp-raw', hosts)).toBe('Custom ACP Pretty');

      // 无 authority 时仍可在纯内存多槽位中命中 Antigravity 展示名（如仅槽 2+ 预热）
      setAntigravityCatalogAuthority('');
      rememberAntigravityCatalog(
        [{ slug: 'slot2-model', displayName: 'Slot 2 Model', efforts: ['high'] }],
        'agy-test-cli#account-2',
      );
      expect(peekCachedModelDisplayLabel('antigravity', 'slot2-model')).toBe('Slot 2 Model');

      // 填充陈旧远端聚合缓存：验证 Kimi aliasGuard 与真实 displayName===stripSlugPrefix 不会被陈旧缓存覆盖，
      // 以及缺 hosts.claudeLabels 时仍可读取远端 claude.modelLabels。
      mockReadEngineConfigs.mockResolvedValueOnce(
        createFakeEngineConfigsSnapshot({
          ...makeSnapshot(),
          claude: {
            installed: true,
            modelLabels: { sonnet: 'Remote Gateway Claude' },
          },
          kimi: {
            home: '',
            configPath: '',
            exists: true,
            providers: [
              {
                id: 'moonshot',
                type: 'openai',
                baseUrl: '',
                hasKey: false,
                models: [{ alias: 'kimi-user-alias', model: 'k2-raw', efforts: ['high'] }],
              },
            ],
          },
        }),
      );
      const { getEngineSettingsCatalog } = await import('./engineCatalogFacade');
      const fakeDsh = createFakeDshCatalogService();
      vi.spyOn(fakeDsh, 'get').mockResolvedValueOnce({
        models: [{ slug: 'deepseek/deepseek-v4.1-flash', provider: 'deepseek', model: 'deepseek-v4.1-flash', displayName: 'STALE DSH' }],
        presets: [],
      });
      await getEngineSettingsCatalog(
        {
          settings: makeSettingsStore(),
          opencodeHost: { getCatalog: vi.fn(async () => ({ models: [], defaults: {} })) },
          dshCatalog: fakeDsh,
          kimiCatalogSnapshot: vi.fn(async () => ({
            models: [{ model: 'kimi-user-alias', displayName: 'STALE KIMI UPSTREAM' }],
            revision: 1,
          })),
          kimiCatalogRevision: () => 1,
        },
        { force: true },
      );
      // Kimi aliasGuard 命中（displayName === alias）：保留 modelId，不得被陈旧远端缓存覆盖
      expect(
        peekCachedModelDisplayLabel('kimi', 'kimi-user-alias', {
          kapHost: { catalogEntries: [{ model: 'kimi-user-alias', displayName: 'kimi-user-alias' }] },
        }),
      ).toBe('kimi-user-alias');
      // DSH 活目录真实 displayName 恰好等于 stripSlugPrefix(modelId)：不得被陈旧远端缓存覆盖
      expect(
        peekCachedModelDisplayLabel('dsh', 'deepseek/deepseek-v4.1-flash', {
          dshCatalog: {
            peekCatalog: () => ({
              models: [{ slug: 'deepseek/deepseek-v4.1-flash', provider: 'deepseek', model: 'deepseek-v4.1-flash', displayName: 'deepseek-v4.1-flash' }],
              presets: [],
            }),
          },
        }),
      ).toBe('deepseek-v4.1-flash');
      // 省略 hosts.claudeLabels 时命中远端缓存 claude.modelLabels
      expect(peekCachedModelDisplayLabel('claude', 'sonnet')).toBe('Remote Gateway Claude');
    } finally {
      clearPiCatalog();
      setAntigravityCatalogAuthority('');
      forgetAntigravityCatalog('agy-test-cli');
      forgetAntigravityCatalog('agy-test-cli#account-2');
    }
  });
});
