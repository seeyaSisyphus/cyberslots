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

  it('结构顺序对齐发起赛马：各角色默认 + 启用选手 C 在上，AI 初审与展开项在下', async () => {
    const baseRace = {
      enableRacerC: false,
      roles: {
        racerA: { engine: 'codex', modelId: '', effort: '' },
        racerB: { engine: 'codex', modelId: '', effort: '' },
        judge: { engine: 'codex', modelId: '', effort: '' },
        builder: { engine: 'codex', modelId: '', effort: '' },
        auditor: { engine: 'codex', modelId: '', effort: '' },
      },
    };
    const renderMode = async (defaultPreJudgeMode: 'suggest' | 'designate'): Promise<void> => {
      await act(async () => {
        root.render(
          <RacePane
            settings={{ language: 'zh', engineOrder: ['codex', 'pi'], race: { ...baseRace, defaultPreJudgeMode } } as unknown as AppSettings}
            commit={vi.fn()}
          />,
        );
      });
      await flush();
    };
    const follows = (a: Element | null | undefined, b: Element | null | undefined): boolean =>
      Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));

    await renderMode('suggest');
    const titles = [...container.querySelectorAll('[data-settings-section-title]')].map((el) => el.textContent?.trim());
    expect(titles).toEqual(['各角色默认（引擎 / 模型 / 思考深度）', 'AI 初审']);

    const auditorRow = container.querySelector('[data-race-role="auditor"]');
    const enableCRow = [...container.querySelectorAll('[data-settings-row]')].find((el) =>
      el.textContent?.includes('默认启用第三选手（选手 C）'),
    );
    const preJudgeModeRow = [...container.querySelectorAll('[data-settings-row]')].find((el) =>
      el.textContent?.includes('AI 初审默认模式'),
    );
    const preJudgeRoleRow = container.querySelector('[data-race-role="preJudge"]');
    expect(follows(auditorRow, enableCRow)).toBe(true);
    expect(follows(enableCRow, preJudgeModeRow)).toBe(true);
    expect(follows(preJudgeModeRow, preJudgeRoleRow)).toBe(true);
    expect(preJudgeModeRow?.contains(preJudgeRoleRow ?? null)).toBe(true);

    await renderMode('designate');
    const designateHeader = [...container.querySelectorAll('div')].find((el) => el.textContent?.trim() === '预置采纳策略');
    const enableCRow2 = [...container.querySelectorAll('[data-settings-row]')].find((el) =>
      el.textContent?.includes('默认启用第三选手（选手 C）'),
    );
    expect(follows(enableCRow2, designateHeader)).toBe(true);
  });

  it('默认最大修复轮次默认高亮 5 轮，切换 2/3/5/8 轮立即 commit', async () => {
    const commit = vi.fn();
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
      root.render(<RacePane settings={settings} commit={commit} />);
    });
    await flush();

    const btn5 = container.querySelector('[data-race-repair-default="5"]') as HTMLButtonElement | null;
    const btn8 = container.querySelector('[data-race-repair-default="8"]') as HTMLButtonElement | null;
    expect(btn5?.getAttribute('aria-checked')).toBe('true');
    expect(btn8?.getAttribute('aria-checked')).toBe('false');

    await act(async () => {
      btn8?.click();
    });
    expect(commit).toHaveBeenCalledWith({
      race: expect.objectContaining({ defaultMaxRepairRounds: 8 }),
    });
  });
});
