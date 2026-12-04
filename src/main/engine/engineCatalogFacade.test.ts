import {
  createFakeDshCatalogService,
  createFakeEngineConfigsSnapshot,
  createFakeSettingsStore,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, EngineConfigsSnapshot, EngineId } from '@shared/types';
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
    mockWarmPiCatalog.mockResolvedValue({ ok: false, models: 0, error: 'not probed in default fixture' });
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

    // 3) 手机端显式 { refresh: true } 必须透传 force: true 刷新 Codex 快照
    await getEngineSettingsCatalog({ settings }, { refresh: true });
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(3);
    expect(mockReadEngineConfigs).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }));

    // 4) invalidateEngineSettingsCatalog 同时作废 enginesCache
    invalidateEngineSettingsCatalog();
    await loadEngineConfigsSnap(false, settings);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(4);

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

    // Still cached before slow segment finishes
    const hitBeforeResolve = await getEngineSettingsCatalog({
      settings,
      dshCatalog,
    });
    expect(hitBeforeResolve).toBe(first);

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
    });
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
        providerLabel: undefined,
      },
    ]);

    // 3) Probe failure omits Pi segment, and refresh=true forwards force=true to bypass cooldown
    mockWarmPiCatalog.mockResolvedValueOnce({ ok: false, models: 0, error: 'cooling down' });
    const failed = await getEngineSettingsCatalog({ settings }, { refresh: true });
    expect(mockWarmPiCatalog).toHaveBeenLastCalledWith({ explicitPath: '/opt/pi/bin/pi', force: true });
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
      },
      {
        slug: 'deepseek/deepseek-chat',
        providerID: 'deepseek',
        providerName: 'DeepSeek',
        label: 'DeepSeek Chat',
      },
    ]);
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
        opencodeHost: { getCatalog: opencodeGetSpy } as never,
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
});
