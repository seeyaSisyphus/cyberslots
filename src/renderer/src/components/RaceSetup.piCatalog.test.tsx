// @vitest-environment jsdom
/**
 * RaceSetup · Pi 冷目录到达后的默认模型/档位补齐。
 *
 * 回归点：「目录到达后补默认」effect 的依赖必须含 `piModels`；否则冷启动时
 * 已选 Pi 的角色不会在一次性探针返回后补上默认模型与最大思考档。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import RaceSetup from './race/RaceSetup';

const ENGINE_SNAPSHOT = {
  kimi: { exists: true, providers: [] },
  codex: { exists: true, catalogModels: [], model: '', reasoningEffort: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
  opencode: { installed: true },
  omp: { installed: true },
  claude: { installed: true },
  dsh: { installed: true },
  pi: { installed: true, models: [] },
};

const PI_MODEL = {
  slug: 'anthropic/faux-chat',
  provider: 'anthropic',
  modelID: 'faux-chat',
  displayName: 'Faux Chat',
  efforts: ['off', 'low', 'high', 'max'],
  defaultEffort: 'max',
};

let container: HTMLDivElement;
let root: Root;

async function flush(times = 8): Promise<void> {
  await act(async () => {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
  });
}

beforeEach(async () => {
  const base: Record<string, unknown> = {
    engineConfigsGet: async () => ENGINE_SNAPSHOT,
    opencodeCatalogGet: async () => ({ models: [] }),
    ompCatalogGet: async () => ({ models: [] }),
    dshCatalogGet: async () => ({ models: [], presets: [] }),
    piCatalogGet: async () => ({ models: [] }),
    trustCheck: async () => ({ trusted: true }),
    raceCreate: async () => ({ id: 'r1' }),
  };
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(base, {
    get: (target, key) => (key in target ? target[key as string] : async () => []),
  });
  useRaceStore.setState({ setupOpen: true, races: {} });
  useChatStore.setState({
    sessions: [{ id: 's1', title: '测试会话', engine: 'codex', cwd: '/test' } as never],
    activeSessionId: 's1',
    ui: {},
    settings: {
      language: 'zh',
      engineOrder: ['pi'],
      race: {
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        roles: {
          racerA: { engine: 'pi', modelId: '', effort: '' },
          racerB: { engine: 'pi', modelId: '', effort: '' },
          judge: { engine: 'pi', modelId: '', effort: '' },
          builder: { engine: 'pi', modelId: '', effort: '' },
          auditor: { engine: 'pi', modelId: '', effort: '' },
        },
      },
    } as never,
    engineAvailability: { pi: true } as never,
    piModels: [],
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<RaceSetup />);
  });
  await flush();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  useRaceStore.setState({ setupOpen: false, races: {} });
  useChatStore.setState({ piModels: [] });
});

describe('RaceSetup · Pi 冷目录到达', () => {
  it('★ piModels 到达后补默认模型与默认思考档（不显示「引擎默认」哨兵）', async () => {
    const racerA = Array.from(document.querySelectorAll('span')).find((s) => s.textContent?.trim() === '选手 A')!;
    const row = racerA.closest('.grid') as HTMLElement;
    const comboboxes = Array.from(row.querySelectorAll('button[role="combobox"]')) as HTMLButtonElement[];
    // 引擎 / 模型 / 思考档
    expect(comboboxes.length).toBeGreaterThanOrEqual(3);
    expect(comboboxes[1]!.textContent).toContain('—');
    expect(comboboxes[1]!.textContent).not.toContain('引擎默认');

    await act(async () => {
      useChatStore.setState({ piModels: [PI_MODEL] as never });
    });
    await flush();

    expect(comboboxes[1]!.textContent).toContain('Faux Chat');
    expect(comboboxes[2]!.textContent).toContain('Max');
  });

  it('优先直接加载 settings.engineDefaults 中为 Pi 配置的默认模型与思考深度', async () => {
    act(() => root.unmount());
    container.innerHTML = '';
    useChatStore.setState({
      piModels: [PI_MODEL] as never,
      settings: {
        ...useChatStore.getState().settings,
        engineDefaults: { pi: { modelId: PI_MODEL.slug, effort: 'low' } },
      } as never,
    });
    root = createRoot(container);
    await act(async () => {
      root.render(<RaceSetup />);
    });
    await flush();

    const racerA = Array.from(document.querySelectorAll('span')).find((s) => s.textContent?.trim() === '选手 A')!;
    const row = racerA.closest('.grid') as HTMLElement;
    const comboboxes = Array.from(row.querySelectorAll('button[role="combobox"]')) as HTMLButtonElement[];
    expect(comboboxes[1]!.textContent).toContain('Faux Chat');
    expect(comboboxes[2]!.textContent).toContain('Low');
  });
});
