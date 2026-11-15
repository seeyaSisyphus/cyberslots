import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, EngineConfigsSnapshot, EngineId } from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';
import type { SettingsStore } from '../config/settings';

const mockReadEngineConfigs = vi.fn();
const mockFetchOmpCatalogCached = vi.fn();
const mockGetPiCatalog = vi.fn();
const mockWarmQoderCatalog = vi.fn();
const mockQoderSnapshotFromProbe = vi.fn();

vi.mock('../config/engineConfigs', () => ({
  readEngineConfigs: (...args: unknown[]) => mockReadEngineConfigs(...args),
}));

vi.mock('./ompShared/resolveOmp', () => ({
  fetchOmpCatalogCached: (...args: unknown[]) => mockFetchOmpCatalogCached(...args),
}));

vi.mock('./pi/piCatalog', () => ({
  getPiCatalog: (...args: unknown[]) => mockGetPiCatalog(...args),
}));

vi.mock('./qoder/qoderCatalogProbe', () => ({
  warmQoderCatalog: (...args: unknown[]) => mockWarmQoderCatalog(...args),
  qoderCatalogSnapshotFromProbe: (...args: unknown[]) => mockQoderSnapshotFromProbe(...args),
}));

function makeSettingsStore(overrides: Partial<AppSettings> = {}): SettingsStore {
  const settings = {
    language: 'zh',
    engineOrder: Object.keys(ENGINE_LABELS) as EngineId[],
    opencodeHiddenModels: [],
    ompHiddenModels: [],
    ...overrides,
  } as AppSettings;
  return {
    get: () => settings,
  } as unknown as SettingsStore;
}

function makeSnapshot(): EngineConfigsSnapshot {
  return {
    codex: {
      installed: true,
      catalogModels: [{ slug: 'gpt-5', displayName: 'GPT-5', efforts: ['low', 'high'] }],
    },
    claude: {
      installed: true,
      hasCustomConfig: false,
    },
    kimi: {
      installed: false,
      providers: [{ id: 'moonshot', models: [{ alias: 'kimi-k2', efforts: ['medium', 'high'] }] }],
    },
    opencode: { installed: true },
    omp: { installed: true },
    pi: { installed: true },
    qoder: { installed: false },
    antigravity: { installed: false },
    dsh: { installed: true },
  } as unknown as EngineConfigsSnapshot;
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
    mockGetPiCatalog.mockReturnValue(null);
    mockWarmQoderCatalog.mockResolvedValue({ models: [], error: 'unavailable' });
    mockQoderSnapshotFromProbe.mockReturnValue({ models: [], error: 'unavailable' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('caches engine config snapshot for 60s, coalesces concurrent reads, and respects force', async () => {
    const { loadEngineConfigsSnap, listAvailableEngines } = await import('./engineCatalogFacade');
    const settings = makeSettingsStore();

    let resolveFirst!: (v: EngineConfigsSnapshot) => void;
    mockReadEngineConfigs.mockImplementationOnce(
      () =>
        new Promise<EngineConfigsSnapshot>((r) => {
          resolveFirst = r;
        }),
    );

    const p1 = loadEngineConfigsSnap(false, settings);
    const p2 = loadEngineConfigsSnap(true, settings);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1);
    resolveFirst(makeSnapshot());
    await Promise.all([p1, p2]);

    await loadEngineConfigsSnap(false, settings);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(1);

    await loadEngineConfigsSnap(true, settings);
    expect(mockReadEngineConfigs).toHaveBeenCalledTimes(2);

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

    let resolveDsh!: (v: { models: Array<{ slug: string; provider: string; model: string }>; presets: Array<{ id: string }>; error?: string }) => void;
    const dshCatalog = {
      get: vi.fn().mockImplementation(
        () =>
          new Promise((r) => {
            resolveDsh = r;
          }),
      ),
    };

    const p1 = getEngineSettingsCatalog({
      settings,
      dshCatalog: dshCatalog as never,
    });
    await vi.advanceTimersByTimeAsync(DSH_CATALOG_BUDGET_MS + 10);
    const first = await p1;
    expect(first.dsh).toBeUndefined();

    // Still cached before slow segment finishes
    const hitBeforeResolve = await getEngineSettingsCatalog({
      settings,
      dshCatalog: dshCatalog as never,
    });
    expect(hitBeforeResolve).toBe(first);

    // Late resolution with usable models invalidates cached partial catalog
    resolveDsh({
      models: [{ slug: 'openai/o4-mini', provider: 'openai', model: 'o4-mini' }],
      presets: [{ id: 'default' }],
    });
    await vi.advanceTimersByTimeAsync(0);

    dshCatalog.get.mockResolvedValueOnce({
      models: [{ slug: 'openai/o4-mini', provider: 'openai', model: 'o4-mini' }],
      presets: [{ id: 'default' }],
    });
    const second = await getEngineSettingsCatalog({
      settings,
      dshCatalog: dshCatalog as never,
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
});
