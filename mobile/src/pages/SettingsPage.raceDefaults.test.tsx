/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { __BUILD_AT__: string }).__BUILD_AT__ = '2026-10-26T00:00:00.000Z';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);
vi.mock('../hooks/useAutoUpdate', () => ({ useAutoUpdate: () => ({ checking: false, checkNow: vi.fn() }) }));
vi.mock('../components/PushSettings', () => ({ PushSettings: () => null }));
vi.mock('../components/PushDeviceManager', () => ({ PushDeviceManager: () => null }));

import SettingsPage, { resetSettingsBrowseStateForTest } from './SettingsPage';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const CATALOG = {
  codex: {
    models: [
      { value: 'gpt-old', label: 'GPT Old', efforts: ['low', 'high'] },
      { value: 'gpt-new', label: 'GPT New', efforts: ['low', 'high', 'xhigh'] },
    ],
    defaultEfforts: ['low', 'medium', 'high', 'xhigh'],
  },
  kimi: {
    models: [
      { value: 'kimi-a', label: 'Kimi A', efforts: ['medium', 'high'] },
      { value: 'kimi-b', label: 'Kimi B', efforts: ['medium', 'high'] },
    ],
    defaultEfforts: [],
  },
  opencode: {
    models: [{ value: 'open-c', label: 'Open C', efforts: ['high'] }],
    defaultEfforts: [],
  },
  claude: {
    models: [{ value: 'sonnet', label: 'Claude Sonnet', efforts: ['high', 'max'] }],
    defaultEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    modelLabels: {},
  },
  dsh: {
    models: [{ value: 'deepseek', label: 'DeepSeek', efforts: ['high', 'max'] }],
    defaultEfforts: [],
  },
  omp: {
    // wire 形态：label 是**预拼长名**，分组靠 provider/providerLabel（契约 102）。
    models: [
      { value: 'wb/one', label: 'wb / One', efforts: ['high'], provider: 'wb', providerLabel: 'WB Studio' },
      { value: 'wb/two', label: 'wb / Two', efforts: ['high'], provider: 'wb', providerLabel: 'WB Studio' },
      { value: 'openai/three', label: 'openai / Three', efforts: ['high'], provider: 'openai', providerLabel: 'OpenAI' },
    ],
    defaultEfforts: ['off', 'auto'],
  },
};

const ENGINES = [
  { id: 'codex', label: 'Codex', available: true },
  { id: 'opencode', label: 'opencode', available: true },
  { id: 'kimi', label: 'Kimi Code', available: true },
  { id: 'claude', label: 'Claude Code', available: true },
  { id: 'dsh', label: 'DeepSeek Harness', available: true },
  { id: 'omp', label: 'Oh My Pi', available: true },
];

function raceDefaults() {
  return {
    enableRacerC: false,
    defaultPreJudgeMode: 'off' as const,
    defaultDesignateStrategy: 'adoptA' as const,
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-old', effort: 'low' },
      racerB: { engine: 'kimi', modelId: 'kimi-b', effort: 'medium' },
      racerC: { engine: 'opencode', modelId: 'open-c', effort: 'high' },
      judge: { engine: 'claude', modelId: 'sonnet', effort: 'high' },
      builder: { engine: 'dsh', modelId: 'deepseek', effort: 'max' },
      auditor: { engine: 'codex', modelId: 'gpt-new', effort: 'xhigh' },
      preJudge: { engine: 'codex', modelId: 'gpt-new', effort: 'high' },
    },
  };
}

function baseSettings(over: Record<string, unknown> = {}): never {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ENGINES.map((engine) => engine.id),
    workspaces: [],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: false, mode: 'managed' },
    computerUse: false,
    computerUseMode: 'foreground',
    engineTurnTimeoutMin: 0,
    engineDefaults: {},
    displayCurrency: 'cny',
    cnyRate: 7,
    mobileTheme: 'dark',
    mobileLanguage: 'zh',
    codeCollapseThreshold: 20,
    fullLoadRttMs: 200,
    screencast: { browserEnabled: false, computerEnabled: false, inputEnabled: true, pinSet: false },
    race: raceDefaults(),
    ...over,
  } as never;
}

describe('SettingsPage 赛马默认设置', () => {
  let host: HTMLDivElement;
  let root: Root;
  let callSpy: ReturnType<typeof vi.fn>;
  let updateSettings: ReturnType<typeof vi.fn>;

  const flush = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const click = async (element: HTMLElement | undefined): Promise<void> => {
    expect(element).toBeTruthy();
    await act(async () => {
      element?.click();
    });
    await flush();
  };
  const buttonsIn = (scope: HTMLElement, text: string): HTMLButtonElement[] =>
    Array.from(scope.querySelectorAll('button')).filter((button) => (button.textContent ?? '').trim() === text);
  const sheetButtons = (title: string, text: string): HTMLButtonElement[] => {
    const heading = Array.from(document.body.querySelectorAll('h3')).find((item) => (item.textContent ?? '').trim() === title);
    const card = heading?.parentElement?.parentElement;
    if (!card) return [];
    return Array.from(card.querySelectorAll('button')).filter((button) => (button.textContent ?? '').trim() === text);
  };
  const sheetText = (title: string): string => {
    const heading = Array.from(document.body.querySelectorAll('h3')).find((item) => (item.textContent ?? '').trim() === title);
    return heading?.parentElement?.parentElement?.textContent ?? '';
  };
  const roleRow = (role: string): HTMLElement => {
    const row = host.querySelector(`[data-race-role="${role}"]`);
    if (!(row instanceof HTMLElement)) throw new Error(`missing role row ${role}`);
    return row;
  };
  const roleTriggers = (role: string): HTMLButtonElement[] => Array.from(roleRow(role).querySelectorAll('button'));
  const openRace = async (): Promise<void> => {
    await act(async () => {
      root.render(<SettingsPage />);
    });
    await flush();
    await click(buttonsIn(host, '赛马')[0]);
  };
  const mockCatalogSuccess = (): void => {
    callSpy.mockImplementation((method: string) => {
      if (method === 'engine.settingsCatalog') return Promise.resolve(CATALOG);
      if (method === 'engine.listAvailable') return Promise.resolve(ENGINES);
      return Promise.resolve({});
    });
  };

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    localStorage.clear();
    resetSettingsBrowseStateForTest();
    updateSettings = vi.fn().mockResolvedValue(undefined);
    callSpy = client.call as unknown as ReturnType<typeof vi.fn>;
    callSpy.mockReset();
    mockCatalogSuccess();
    useRemoteStore.setState({
      connState: 'ready',
      settings: baseSettings(),
      updateSettings: updateSettings as never,
      deviceName: 'Phone',
      deviceId: 'dev-1',
      relayUrl: 'wss://relay.example',
      relayCandidates: ['wss://relay.example'],
      switchRelay: vi.fn(),
      hostId: 'host-1',
      hostInfo: { hostName: 'PC', appVersion: '0.1.0' } as never,
      showToast: vi.fn(),
      unpair: vi.fn(),
      refreshAll: vi.fn(),
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('展示全部默认角色，并写入选手 C、初审模式、采纳策略和初审角色入口', async () => {
    await openRace();
    for (const role of ['racerA', 'racerB', 'racerC', 'judge', 'builder', 'auditor']) {
      expect(roleRow(role)).toBeTruthy();
    }
    expect(host.querySelector('[data-race-role="preJudge"]')).toBeNull();

    await click(buttonsIn(host, '指定选手')[0]);
    await click(roleTriggers('racerA')[0]);
    await click(sheetButtons('选手 A · 引擎', 'Kimi Code')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({
      race: { roles: { racerA: { engine: 'kimi', modelId: '', effort: '' } } },
    });

    await click(buttonsIn(host, '采纳 A')[0]);
    expect(sheetText('预置采纳策略')).not.toContain('采纳 C');
    expect(sheetText('预置采纳策略')).not.toContain('以 C 为准');
    await click(sheetButtons('预置采纳策略', '采纳 A')[0]);

    const toggle = host.querySelector('button[aria-label="默认启用第三选手（选手 C）"]') as HTMLButtonElement;
    await click(toggle);
    expect(updateSettings).toHaveBeenLastCalledWith({ race: { enableRacerC: true } });
    expect(useRemoteStore.getState().settings?.race?.enableRacerC).toBe(true);

    await click(buttonsIn(host, '采纳 A')[0]);
    expect(sheetText('预置采纳策略')).toContain('采纳 C');
    await click(sheetButtons('预置采纳策略', '以 B 为准，结合其余')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({ race: { defaultDesignateStrategy: 'preferB' } });

    await click(buttonsIn(host, '仅建议')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({ race: { defaultPreJudgeMode: 'suggest' } });
    expect(roleRow('preJudge')).toBeTruthy();
    expect(useRemoteStore.getState().settings?.race?.defaultPreJudgeMode).toBe('suggest');
  });

  it('默认最大修复轮次用触控滚轮预填新档位，点击与键盘写入设置载荷', async () => {
    updateSettings.mockImplementation((patch: { race?: { defaultMaxRepairRounds?: number } }) => {
      const current = useRemoteStore.getState().settings;
      const rounds = patch.race?.defaultMaxRepairRounds;
      if (current?.race && rounds !== undefined) {
        useRemoteStore.setState({
          settings: {
            ...current,
            race: { ...current.race, defaultMaxRepairRounds: rounds },
          } as never,
        });
      }
      return Promise.resolve(undefined);
    });
    useRemoteStore.setState({
      settings: baseSettings({ race: { ...raceDefaults(), defaultMaxRepairRounds: 6 } }),
    });
    await openRace();

    const roller = host.querySelector<HTMLElement>('[role="spinbutton"][aria-label="默认最大修复轮次"]')!;
    expect(roller.getAttribute('aria-valuenow')).toBe('6');
    expect(roller.getAttribute('aria-valuemin')).toBe('2');
    expect(roller.getAttribute('aria-valuemax')).toBe('10');
    expect(roller.querySelector('[data-stepper-value]')?.textContent).toBe('6 轮');

    await click(roller.querySelector('[data-stepper-inc]') as HTMLElement);
    expect(updateSettings).toHaveBeenLastCalledWith({ race: { defaultMaxRepairRounds: 7 } });
    expect(roller.getAttribute('aria-valuenow')).toBe('7');

    await act(async () => {
      roller.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    });
    await flush();
    expect(updateSettings).toHaveBeenLastCalledWith({ race: { defaultMaxRepairRounds: 2 } });
    expect(roller.getAttribute('aria-valuenow')).toBe('2');

    await act(async () => {
      roller.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    });
    await flush();
    expect(updateSettings).toHaveBeenLastCalledWith({ race: { defaultMaxRepairRounds: 10 } });
    expect(roller.getAttribute('aria-valuenow')).toBe('10');

    await act(async () => useI18nStore.setState({ locale: 'en' }));
    expect(roller.querySelector('[data-stepper-value]')?.textContent?.trim()).toBe('10 rounds');
    expect(roller.getAttribute('aria-valuetext')).toBe('10 rounds');
  });

  it('结构顺序对齐执行流水线：规划竞速 → 初审与定稿 → 执行与审计', async () => {
    const follows = (a: Element | null | undefined, b: Element | null | undefined): boolean =>
      Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));

    await openRace();
    const sections = Array.from(host.querySelectorAll('section'));
    expect(sections.map((s) => s.querySelector('div > div')?.textContent?.trim())).toEqual([
      '规划竞速',
      '初审与定稿',
      '执行与审计',
    ]);

    const toggle = host.querySelector('button[aria-label="默认启用第三选手（选手 C）"]') as HTMLButtonElement;
    const racerARow = roleRow('racerA');
    const judgeSection = sections[1]!;
    const judgeRow = roleRow('judge');
    const builderRow = roleRow('builder');
    const auditorRow = roleRow('auditor');
    expect(follows(toggle, racerARow)).toBe(true);
    expect(follows(racerARow, judgeSection)).toBe(true);
    expect(follows(judgeSection, builderRow)).toBe(true);
    expect(follows(builderRow, auditorRow)).toBe(true);

    await click(buttonsIn(host, '指定选手')[0]);
    const designateBtn = buttonsIn(host, '采纳 A')[0];
    expect(follows(designateBtn, judgeRow)).toBe(true);

    await click(buttonsIn(host, '仅建议')[0]);
    const preJudgeRoleRow = roleRow('preJudge');
    expect(follows(preJudgeRoleRow, judgeRow)).toBe(true);
    expect(judgeSection.contains(preJudgeRoleRow)).toBe(true);
  });

  it('单角色编辑只发最小 patch，不展示「跟随引擎默认 / 默认（最大档）」，选回默认自动归一且直接加载 engineDefaults', async () => {
    const before = raceDefaults();
    useRemoteStore.setState({
      settings: baseSettings({
        engineDefaults: { codex: { modelId: 'gpt-new', effort: 'low' } },
      }),
    });
    await openRace();
    expect(host.textContent).not.toContain('跟随引擎默认');
    expect(host.textContent).not.toContain('默认（最大档）');

    await click(roleTriggers('racerA')[0]);
    await click(sheetButtons('选手 A · 引擎', 'Kimi Code')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({
      race: { roles: { racerA: { engine: 'kimi', modelId: '', effort: '' } } },
    });
    let race = useRemoteStore.getState().settings?.race;
    expect(race?.roles.racerA).toEqual({ engine: 'kimi', modelId: '', effort: '' });
    expect(roleRow('racerA').textContent).toContain('Kimi A');
    expect(roleRow('racerA').textContent).toContain('High');
    expect(race?.roles.racerB).toEqual(before.roles.racerB);
    expect(race?.roles.judge).toEqual(before.roles.judge);

    await click(roleTriggers('racerA')[1]);
    await click(sheetButtons('选手 A · 模型', 'Kimi B')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({
      race: { roles: { racerA: { modelId: 'kimi-b', effort: '' } } },
    });

    await click(roleTriggers('racerA')[2]);
    await click(sheetButtons('选手 A · 思考深度', 'Medium')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({ race: { roles: { racerA: { effort: 'medium' } } } });

    await click(roleTriggers('racerA')[1]);
    await click(sheetButtons('选手 A · 模型', 'Kimi A')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({
      race: { roles: { racerA: { modelId: '', effort: '' } } },
    });
    race = useRemoteStore.getState().settings?.race;
    expect(race?.roles.racerA).toEqual({ engine: 'kimi', modelId: '', effort: '' });
    expect(race?.roles.racerB).toEqual(before.roles.racerB);
    for (const call of updateSettings.mock.calls) {
      expect(Object.keys(call[0].race.roles)).toEqual(['racerA']);
    }
  });

  it('★ 模型列表按 wire provider 分组、短名去前缀、目录外当前值置顶保留（与对话内列表同构）', async () => {
    // 当前模型不在目录里（引擎改版/被隐藏）→ 必须仍可见且不插入空哨兵。
    const race = raceDefaults();
    race.roles.racerA = { engine: 'omp', modelId: 'wb/gone', effort: '' };
    useRemoteStore.setState({ settings: baseSettings({ race }) });
    await openRace();

    await click(roleTriggers('racerA')[1]);
    const text = sheetText('选手 A · 模型');
    // ① 组头 = provider 友好名（此前平铺无组头）
    expect(text).toContain('WB Studio');
    // ② 行是短名（预拼的 `wb / ` 前缀已剥），不再重复 provider
    expect(text).toContain('One');
    expect(text).not.toContain('wb / One');
    // ③ 目录外的当前值直接位于首位，无空哨兵
    const heading = Array.from(document.body.querySelectorAll('h3')).find(
      (item) => (item.textContent ?? '').trim() === '选手 A · 模型',
    );
    const card = heading?.parentElement?.parentElement;
    const labels = Array.from(card?.querySelectorAll('[data-model-option]') ?? []).map(
      (el) => el.getAttribute('data-model-option'),
    );
    expect(labels[0]).toBe('wb/gone');
    expect(labels).not.toContain('');
    expect(labels).toContain('wb/one');
  });

  it('目录加载失败可见，重试后恢复角色编辑', async () => {
    callSpy.mockImplementation((method: string) => {
      if (method === 'engine.settingsCatalog') return Promise.reject(new Error('timeout'));
      if (method === 'engine.listAvailable') return Promise.resolve(ENGINES);
      return Promise.resolve({});
    });
    await openRace();
    expect(host.textContent).toContain('模型目录加载失败');
    expect(host.querySelector('[data-race-role="racerA"]')).toBeNull();

    mockCatalogSuccess();
    await click(buttonsIn(host, '重试')[0]);
    expect(roleRow('racerA')).toBeTruthy();
    expect(host.textContent).not.toContain('模型目录加载失败');
  });

  it('旧桌面未下发 race 时只读，不渲染可写控件', async () => {
    useRemoteStore.setState({ settings: baseSettings({ race: undefined }) });
    await openRace();
    expect(host.textContent).toContain('电脑端版本较旧，暂不支持在此修改');
    expect(host.querySelector('[data-race-role]')).toBeNull();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('复用 EnginePicker 三列图标网格（无搜索框），且支持设置 Builder 默认 DSH 模式与只读角色附翼同构', async () => {
    await openRace();

    // 1. Builder 为 DSH 时就地展示标准模式 / 极简模式切换，点击写入增量 patch
    const builderRow = roleRow('builder');
    expect(builderRow.textContent).toContain('模式');
    const minimalBtn = buttonsIn(builderRow, '极简模式')[0];
    expect(minimalBtn).toBeTruthy();
    await click(minimalBtn);
    expect(updateSettings).toHaveBeenLastCalledWith({
      race: { roles: { builder: { agentPreset: 'minimal' } } },
    });
    expect(useRemoteStore.getState().settings?.race?.roles.builder?.agentPreset).toBe('minimal');

    // 2. 点击选手 A 引擎打开 EnginePickerSheet：三列品牌网格带 SVG 图标、无搜索框
    await click(roleTriggers('racerA')[0]);
    const heading = Array.from(document.body.querySelectorAll('h3')).find(
      (item) => (item.textContent ?? '').trim() === '选手 A · 引擎',
    );
    const engineSheetCard = heading?.parentElement?.parentElement;
    expect(engineSheetCard).toBeTruthy();
    expect(engineSheetCard?.querySelector('input')).toBeNull();
    expect(engineSheetCard?.querySelector('.grid')).toBeTruthy();

    // 3. 选手 A 切到 DSH：只读角色不展示模式附翼，固定标准模式说明收进角色名提示（点击展开）
    await click(sheetButtons('选手 A · 引擎', 'DSH')[0]);
    const presetHint = roleRow('racerA').querySelector('[data-dsh-preset-hint="racerA"]') as HTMLElement | null;
    expect(presetHint).toBeTruthy();
    expect(presetHint!.getAttribute('title')).toContain('固定标准模式');
    await click(presetHint!);
    expect(roleRow('racerA').textContent).toContain('固定标准模式');
    expect(roleRow('racerA').querySelector('[data-preset-wing]')).toBeNull();
    expect(buttonsIn(roleRow('racerA'), '极简模式')).toHaveLength(0);

    // 4. Builder 切离 DSH 到 Codex：显式清空 agentPreset，乐观状态同步剥离残留字段
    await click(roleTriggers('builder')[0]);
    await click(sheetButtons('执行者 · 引擎', 'Codex')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({
      race: { roles: { builder: { engine: 'codex', modelId: '', effort: '', agentPreset: '' } } },
    });
    expect(useRemoteStore.getState().settings?.race?.roles.builder?.agentPreset).toBeUndefined();
  });

  it('角色未覆盖 modelId/effort 时直接显示 settings.engineDefaults 配置的默认值', async () => {
    const race = raceDefaults();
    race.roles.racerA = { engine: 'codex', modelId: '', effort: '' };
    useRemoteStore.setState({
      settings: baseSettings({
        race,
        engineDefaults: { codex: { modelId: 'gpt-new', effort: 'low' } },
      }),
    });
    await openRace();
    expect(roleRow('racerA').textContent).toContain('GPT New');
    expect(roleRow('racerA').textContent).toContain('Low');
    expect(host.textContent).not.toContain('跟随引擎默认');
    expect(host.textContent).not.toContain('默认（最大档）');
  });
});
