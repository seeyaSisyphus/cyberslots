import { describe, expect, it, vi } from 'vitest';
import type { RemoteEngineSettingsCatalog } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import type { listAvailableEngines } from '../engine/engineCatalogFacade';

type EngineAvailability = Awaited<ReturnType<typeof listAvailableEngines>>[number];

const mockedCatalog = vi.hoisted(() => ({
  avail: [] as EngineAvailability[],
  catalog: undefined as RemoteEngineSettingsCatalog | undefined,
}));

vi.mock('../engine/engineCatalogFacade', () => ({
  listAvailableEngines: vi.fn(async () => mockedCatalog.avail),
  getEngineSettingsCatalog: vi.fn(async () => mockedCatalog.catalog),
}));

import { createXAgentCatalogPort, createXAgentSessionPort } from './sessionPortImpl';

function makeSettings(engineDefaults: Record<string, { modelId?: string; effort?: string }> = {}): SettingsStore {
  return {
    get: () => ({ engineDefaults }),
  } as unknown as SettingsStore;
}

describe('createXAgentCatalogPort', () => {
  it('propagates per-model defaultEffort, prioritizes engineDefaults, clamps narrow models, and obeys fallbackToMaxEffort=false', async () => {
    mockedCatalog.avail = [
      { id: 'codex', available: true },
      { id: 'kimi', available: true },
      { id: 'claude', available: true },
    ] as unknown as EngineAvailability[];
    mockedCatalog.catalog = {
      codex: {
        models: [
          { value: 'gpt-5.4', label: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
          { value: 'o3', label: 'o3', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
          { value: 'plain', label: 'Plain', efforts: [] },
        ],
        defaultEfforts: ['low', 'medium', 'high'],
        defaultModelId: 'gpt-5.4',
        defaultEffort: 'medium',
      },
      kimi: {
        models: [
          { value: 'kimi/k3', label: 'K3', efforts: ['off', 'low', 'high', 'max'] },
        ],
        defaultEfforts: ['off', 'low', 'high', 'max'],
        defaultModelId: 'kimi/k3',
      },
      claude: {
        models: [
          { value: 'haiku', label: 'Claude Haiku', efforts: [] },
        ],
        defaultEfforts: [],
        defaultModelId: 'haiku',
      },
    };

    const port = createXAgentCatalogPort(
      makeSettings({
        // Narrow model o3 clamps xhigh -> high
        codex: { modelId: 'o3', effort: 'xhigh' },
        // Claude Haiku is in catalog with efforts:[] -> stale configured effort is cleared
        claude: { modelId: 'haiku', effort: 'max' },
        // Kimi has no engineDefaults & no catalog defaultEffort -> fallbackToMaxEffort=false keeps defaultEffort undefined
      }),
    );

    const snapshot = await port.getCatalog();
    const byId = Object.fromEntries(snapshot.map((entry) => [entry.id, entry]));

    expect(byId.codex).toMatchObject({
      id: 'codex',
      available: true,
      defaultModelId: 'o3',
      defaultEffort: 'high',
    });
    expect(byId.codex!.models).toEqual([
      { id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
      { id: 'o3', label: 'o3', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { id: 'plain', label: 'Plain', efforts: [] },
    ]);

    expect(byId.kimi).toMatchObject({
      id: 'kimi',
      defaultModelId: 'kimi/k3',
    });
    expect(byId.kimi!.defaultEffort).toBeUndefined();

    expect(byId.claude).toMatchObject({
      id: 'claude',
      defaultModelId: 'haiku',
    });
    expect(byId.claude!.defaultEffort).toBeUndefined();
  });

  it('preserves configured engineDefaults when catalog is unavailable or configured model is absent', async () => {
    mockedCatalog.avail = [{ id: 'codex', available: true }] as unknown as EngineAvailability[];
    mockedCatalog.catalog = undefined;

    const port = createXAgentCatalogPort(makeSettings({ codex: { modelId: 'custom-slug', effort: 'medium' } }));
    const [codex] = await port.getCatalog();
    expect(codex).toEqual({
      id: 'codex',
      available: true,
      defaultModelId: 'custom-slug',
      defaultEffort: 'medium',
      models: undefined,
    });
  });

  it('createDerivedSession passes effort=null when resolved effort is undefined to avoid engineDefaults re-injection', async () => {
    const createMock = vi.fn(async () => ({ id: 'child-1' }));
    const port = createXAgentSessionPort(
      { create: createMock } as never,
      makeSettings({ codex: { modelId: 'plain', effort: 'high' } }),
      (x) => x,
      () => 0,
    );
    await port.createDerivedSession({
      engine: 'codex',
      cwd: '/repo',
      modelId: 'plain',
      effort: undefined,
      permissionMode: 'default',
      planMode: false,
      title: 'Subagent',
      parentSessionId: 'p-1',
      derivedKind: 'xagent',
    });
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'plain', effort: null }));
  });

  it('configureDerivedForReuse rehomes Antigravity slot before setModel and clamps effort to target slot', async () => {
    const order: string[] = [];
    const rehome = vi.fn(async () => {
      order.push('rehome');
      return true;
    });
    const setModel = vi.fn(async () => {
      order.push('setModel');
    });
    const clamp = vi.fn((_sid: string, _effort: string | undefined) => {
      order.push('clamp');
      return 'high';
    });
    const setEffort = vi.fn((_sid: string, effort: string | null) => {
      order.push(`setEffort:${effort}`);
    });
    const port = createXAgentSessionPort(
      {
        metaOf: () => ({ id: 'child-agy', engine: 'antigravity', modelId: 'gemini-3-flash', permissionMode: 'default' }),
        rehomeAntigravitySlotForModel: rehome,
        setModel,
        setMode: vi.fn(),
        clampAntigravityEffortForSession: clamp,
        setEffort,
      } as never,
      makeSettings({}),
      (x) => x,
      () => 0,
    );
    await port.configureDerivedForReuse('child-agy', {
      modelId: 'claude-opus-4-6',
      effort: 'xhigh',
      permissionMode: 'default',
    });
    expect(rehome).toHaveBeenCalledWith('child-agy', 'claude-opus-4-6', 'xhigh');
    expect(setModel).toHaveBeenCalledWith('child-agy', 'claude-opus-4-6');
    expect(clamp).toHaveBeenCalledWith('child-agy', 'xhigh', 'claude-opus-4-6');
    expect(setEffort).toHaveBeenCalledWith('child-agy', 'high');
    expect(order).toEqual(['rehome', 'setModel', 'clamp', 'setEffort:high']);
  });
});
