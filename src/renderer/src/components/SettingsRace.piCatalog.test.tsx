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

  it('结构顺序对齐执行流水线：规划竞速 → 初审与定稿 → 执行与审计', async () => {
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
    expect(titles).toEqual(['规划竞速', '初审与定稿', '执行与审计']);

    const enableCRow = [...container.querySelectorAll('[data-settings-row]')].find((el) =>
      el.textContent?.includes('默认第三选手'),
    );
    const racerARow = container.querySelector('[data-race-role="racerA"]');
    const preJudgeModeRow = [...container.querySelectorAll('[data-settings-row]')].find((el) =>
      el.textContent?.includes('AI 初审默认模式'),
    );
    const preJudgeRoleRow = container.querySelector('[data-race-role="preJudge"]');
    const judgeRow = container.querySelector('[data-race-role="judge"]');
    const builderRow = container.querySelector('[data-race-role="builder"]');
    const auditorRow = container.querySelector('[data-race-role="auditor"]');
    expect(follows(enableCRow, racerARow)).toBe(true);
    expect(follows(racerARow, preJudgeModeRow)).toBe(true);
    expect(follows(preJudgeModeRow, preJudgeRoleRow)).toBe(true);
    expect(follows(preJudgeRoleRow, judgeRow)).toBe(true);
    expect(follows(judgeRow, builderRow)).toBe(true);
    expect(follows(builderRow, auditorRow)).toBe(true);

    await renderMode('designate');
    const designateBtn = container.querySelector('button[aria-label="预置采纳策略"]');
    expect(designateBtn).not.toBeNull();
    expect(follows(designateBtn, container.querySelector('[data-race-role="judge"]'))).toBe(true);
  });

  it('默认最大修复轮次以步进器预填 5 轮，2–10 点击与键盘切换立即 commit', async () => {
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

    const roller = container.querySelector<HTMLElement>('[role="spinbutton"][aria-label="默认最大修复轮次"]');
    expect(roller?.getAttribute('aria-valuenow')).toBe('5');
    expect(roller?.getAttribute('aria-valuemin')).toBe('2');
    expect(roller?.getAttribute('aria-valuemax')).toBe('10');
    expect(roller?.querySelector('[data-stepper-value]')?.textContent).toBe('5 轮');

    await act(async () => {
      (roller?.querySelector('[data-stepper-dec]') as HTMLButtonElement | null)?.click();
    });
    expect(commit).toHaveBeenLastCalledWith({
      race: expect.objectContaining({ defaultMaxRepairRounds: 4 }),
    });
    await act(async () => {
      roller?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    });
    expect(commit).toHaveBeenLastCalledWith({
      race: expect.objectContaining({ defaultMaxRepairRounds: 10 }),
    });

    useChatStore.setState({
      settings: {
        ...(useChatStore.getState().settings as unknown as Record<string, unknown>),
        language: 'en',
      } as never,
    });
    await act(async () => {
      root.render(<RacePane settings={{ ...settings, language: 'en' }} commit={commit} />);
    });
    await flush();
    const englishStepper = container.querySelector<HTMLElement>('[data-race-repair-stepper]')!;
    expect(englishStepper.getAttribute('aria-valuetext')).toBe('5 rounds');
  });

  it('综合审计选中等于引擎默认配置的模型后，提交并回显新默认模型与思考档，不得反弹回 roles.auditor 旧模型或显示跟随默认', async () => {
    const codexSnapshot = {
      ...ENGINE_SNAPSHOT,
      codex: {
        ...ENGINE_SNAPSHOT.codex,
        model: 'gpt-5-default',
        reasoningEffort: 'medium',
        catalogModels: [
          { slug: 'gpt-5-default', displayName: 'GPT-5 Default', efforts: ['low', 'medium', 'max'], defaultEffort: 'medium' },
          { slug: 'old-legacy', displayName: 'Old Legacy', efforts: ['low', 'medium', 'max'], defaultEffort: 'max' },
        ],
      },
    };
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      ...(window as unknown as { cyberslots: Record<string, unknown> }).cyberslots,
      engineConfigsGet: async () => codexSnapshot,
    };
    useChatStore.setState({
      engineAvailability: { codex: true, pi: true } as never,
      settings: {
        language: 'zh',
        engineOrder: ['codex', 'pi'],
        engineDefaults: { codex: { modelId: 'gpt-5-default', effort: 'medium' } },
      } as never,
    });

    const commit = vi.fn();
    const initialSettings = {
      language: 'zh',
      engineOrder: ['codex', 'pi'],
      engineDefaults: { codex: { modelId: 'gpt-5-default', effort: 'medium' } },
      race: {
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        defaultAuditorPresetIds: ['builtin:general'],
        auditRolePresets: [
          { id: 'builtin:general', builtin: true, defaultEngine: 'codex', defaultModelId: 'old-legacy', defaultEffort: 'max' },
        ],
        roles: {
          racerA: { engine: 'codex', modelId: '', effort: '' },
          racerB: { engine: 'codex', modelId: '', effort: '' },
          judge: { engine: 'codex', modelId: '', effort: '' },
          builder: { engine: 'codex', modelId: '', effort: '' },
          auditor: { engine: 'codex', modelId: 'old-legacy', effort: 'max' },
        },
      },
    } as unknown as AppSettings;

    await act(async () => {
      root.render(<RacePane settings={initialSettings} commit={commit} />);
    });
    await flush(10);

    const auditorRow = container.querySelector('[data-race-role="auditor"]')!;
    expect(auditorRow.textContent).toContain('Old Legacy');

    // 在下拉框里选择恰好等于 engineDefaults.codex.modelId 的 gpt-5-default
    const combos = auditorRow.querySelectorAll<HTMLButtonElement>('button[role="combobox"]');
    const modelCombo = Array.from(combos).find((b) => b.textContent?.includes('Old Legacy'))!;
    expect(modelCombo).toBeDefined();
    await act(async () => {
      modelCombo.click();
    });
    const targetOpt = Array.from(document.querySelectorAll('[role="option"]')).find(
      (el) => el.getAttribute('data-value') === 'gpt-5-default',
    ) as HTMLElement;
    expect(targetOpt).toBeDefined();
    await act(async () => {
      targetOpt.click();
    });

    expect(commit).toHaveBeenCalledTimes(1);
    const committedRace = commit.mock.calls[0]![0].race as AppSettings['race'];
    const committedPreset = committedRace.auditRolePresets![0]!;
    expect(committedPreset).toEqual({
      id: 'builtin:general',
      builtin: true,
      defaultEngine: 'codex',
    });

    // 以落盘后的 preset 重新渲染：必须显示 GPT-5 Default 与 Medium，而非反弹回 Old Legacy / Max，也不得出现「跟随默认/跟随引擎默认」
    await act(async () => {
      root.render(<RacePane settings={{ ...initialSettings, race: committedRace }} commit={commit} />);
    });
    await flush(6);

    const refreshedRow = container.querySelector('[data-race-role="auditor"]')!;
    expect(refreshedRow.textContent).toContain('GPT-5 Default');
    expect(refreshedRow.textContent).toContain('Medium');
    expect(refreshedRow.textContent).not.toContain('Old Legacy');
    expect(refreshedRow.textContent).not.toContain('Max');
    expect(refreshedRow.textContent).not.toContain('跟随默认');
    expect(refreshedRow.textContent).not.toContain('跟随引擎默认');
  });
});
