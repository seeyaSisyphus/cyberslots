// @vitest-environment jsdom
/**
 * SettingsRace · 桌面「设置 → 赛马」Pi 角色默认配置懒加载目录回归。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { resetPiCatalogLoaderForTest } from '../store/piCatalogLoader';
import { RacePane } from './SettingsRace';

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
let piCatalogGetMock: ReturnType<typeof vi.fn>;

async function flush(times = 6): Promise<void> {
  await act(async () => {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
  });
}

beforeEach(() => {
  resetPiCatalogLoaderForTest();
  piCatalogGetMock = vi.fn().mockResolvedValue({
    models: [PI_MODEL],
    cliIdentity: '/opt/pi',
    revision: 1,
  });
  const base: Record<string, unknown> = {
    engineConfigsGet: async () => ENGINE_SNAPSHOT,
    opencodeCatalogGet: async () => ({ models: [] }),
    ompCatalogGet: async () => ({ models: [] }),
    dshCatalogGet: async () => ({ models: [], presets: [] }),
    antigravityCatalogGet: async () => ({ models: [] }),
    piCatalogGet: piCatalogGetMock,
  };
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(base, {
    get: (target, key) => (key in target ? target[key as string] : async () => []),
  });
  useChatStore.setState({
    engineAvailability: { codex: true, pi: true } as never,
    piModels: [],
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  useChatStore.setState({ piModels: [] });
  resetPiCatalogLoaderForTest();
});

describe('SettingsRace · Pi 目录懒加载', () => {
  it('未选 Pi 角色时不触发 piCatalogGet 探针', async () => {
    const settings = {
      language: 'zh',
      engineOrder: ['codex', 'pi'],
      race: {
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        roles: {
          racerA: { engine: 'codex', modelId: '', effort: '' },
          racerB: { engine: 'codex', modelId: '', effort: '' },
          judge: { engine: 'codex', modelId: '', effort: '' },
          builder: { engine: 'codex', modelId: '', effort: '' },
          auditor: { engine: 'codex', modelId: '', effort: '' },
        },
      },
    } as unknown as AppSettings;

    await act(async () => {
      root.render(<RacePane settings={settings} commit={vi.fn()} />);
    });
    await flush();

    expect(piCatalogGetMock).not.toHaveBeenCalled();
  });

  it('任一赛马角色选用 Pi 时懒拉 Pi 模型目录并呈现模型选项', async () => {
    const settings = {
      language: 'zh',
      engineOrder: ['codex', 'pi'],
      race: {
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        roles: {
          racerA: { engine: 'codex', modelId: '', effort: '' },
          racerB: { engine: 'pi', modelId: '', effort: '' },
          judge: { engine: 'codex', modelId: '', effort: '' },
          builder: { engine: 'codex', modelId: '', effort: '' },
          auditor: { engine: 'codex', modelId: '', effort: '' },
        },
      },
    } as unknown as AppSettings;

    await act(async () => {
      root.render(<RacePane settings={settings} commit={vi.fn()} />);
    });
    await flush();

    expect(piCatalogGetMock).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().piModels.map((m) => m.slug)).toEqual([PI_MODEL.slug]);
  });

  it('默认 AI 初审分段胶囊挂载 seg-track / seg-pill，选中项带 data-active + font-semibold 占位', async () => {
    const settings = {
      language: 'zh',
      engineOrder: ['codex', 'pi'],
      race: {
        enableRacerC: false,
        defaultPreJudgeMode: 'suggest',
        roles: {
          racerA: { engine: 'codex', modelId: '', effort: '' },
          racerB: { engine: 'codex', modelId: '', effort: '' },
          judge: { engine: 'codex', modelId: '', effort: '' },
          builder: { engine: 'codex', modelId: '', effort: '' },
          auditor: { engine: 'codex', modelId: '', effort: '' },
        },
      },
    } as unknown as AppSettings;

    await act(async () => {
      root.render(<RacePane settings={settings} commit={vi.fn()} />);
    });
    await flush();

    const track = container.querySelector('.seg-track');
    expect(track).toBeTruthy();
    const pill = track!.querySelector('.seg-pill');
    expect(pill).toBeTruthy();
    expect(pill!.className).toContain('ease-spring');

    const suggestBtn = [...track!.querySelectorAll('button')].find((b) => b.textContent?.includes('仅建议'));
    const offBtn = [...track!.querySelectorAll('button')].find((b) => b.textContent?.includes('关闭'));
    expect(suggestBtn?.getAttribute('data-active')).toBe('true');
    expect(suggestBtn?.className).toContain('font-semibold');
    expect(suggestBtn?.querySelector('span[aria-hidden]')?.className).toContain('font-semibold');
    expect(offBtn?.getAttribute('data-active')).toBe('false');
  });
});
