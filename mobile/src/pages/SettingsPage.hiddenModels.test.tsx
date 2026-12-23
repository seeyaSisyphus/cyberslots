/**
 * @vitest-environment jsdom
 *
 * 手机端「模型展示管理」跨端同步回归。
 *
 * 三条不可回退的性质：
 *  ① **写入是增量**（`*Delta`），不是整表 —— 整表会替用户没看过的 slug 做断言，
 *     把另一端在此期间改的动静静默抹掉（契约 46 的机器化守卫就在这条）。
 *  ② **隐藏的模型仍在管理列表里**（点得回来）—— 用选择面的 `models` 渲染管理列表
 *     会让刚隐藏的模型当场消失，一次点击就是单向门。
 *  ③ **两端实时对齐**：桌面写 → `settings.updated` 推送 → 本机行态翻转（无需重挂载）。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { __BUILD_AT__: string }).__BUILD_AT__ = '2026-09-10T00:00:00.000Z';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);
vi.mock('../hooks/useAutoUpdate', () => ({ useAutoUpdate: () => ({ checking: false, checkNow: vi.fn() }) }));
vi.mock('../components/PushSettings', () => ({ PushSettings: () => null }));
vi.mock('../components/PushDeviceManager', () => ({ PushDeviceManager: () => null }));

import SettingsPage, { resetSettingsBrowseStateForTest } from './SettingsPage';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { zh as mobileZh } from '../i18n/zh';
import { mergeHiddenModelsDelta } from '@shared/remote';

/** opencode 目录：两个模型，`prov/x` 被隐藏。
 *  `efforts` 必须给（引擎默认区的思考深度行读 `selectedModel.efforts`；
 *  未选模型时回落 `defaultEfforts`，两者都缺会读到 undefined）。
 *
 *  注意两套形状**不同源**：`models` 是选择面（`{value,label,efforts}`，label 为
 *  主进程拼的「provider / 展示名」）；`visibility.rows` 是管理面（`slug/providerID/
 *  providerName/label`，label 是裸展示名）。混用会让设置页读到 undefined。 */
const OC_MODELS = [
  { value: 'prov/x', label: 'Prov / Model X', efforts: ['low', 'high'] },
  { value: 'prov/y', label: 'Prov / Model Y', efforts: ['low', 'high'] },
];
const OC_ROWS = [
  { slug: 'prov/x', providerID: 'prov', providerName: 'Prov', label: 'Model X', efforts: ['low', 'high'] },
  { slug: 'prov/y', providerID: 'prov', providerName: 'Prov', label: 'Model Y', efforts: ['low', 'high'] },
];

function baseSettings(over: Record<string, unknown> = {}): never {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['opencode'],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    engineTurnTimeoutMin: 0,
    engineDefaults: {},
    displayCurrency: 'usd',
    cnyRate: 7.2,
    mobileTheme: 'dark',
    mobileLanguage: 'zh',
    codeCollapseThreshold: 20,
    htmlPreviewEnabled: true,
    htmlPreviewExternalResources: false,
    fullLoadRttMs: 200,
    errorRetry: { enabled: false, maxAttempts: 3 },
    workspaceAutoTrust: false,
    opencodeHiddenModels: [],
    ompHiddenModels: [],
    piHiddenModels: [],
    screencast: { browserEnabled: false, computerEnabled: false, inputEnabled: true, pinSet: false },
    ...over,
  } as never;
}

/** 目录响应：opencode 段带 `visibility.rows`（管理面，未过滤）。 */
function catalogResponse(rows = OC_ROWS): unknown {
  return { opencode: { models: OC_MODELS, defaultEfforts: ['low', 'high'], visibility: { rows } } };
}

describe('SettingsPage 模型展示管理', () => {
  let host: HTMLDivElement;
  let root: Root;
  let callSpy: ReturnType<typeof vi.fn>;
  let updateSettings: ReturnType<typeof vi.fn>;

  const flush = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const buttonsIn = (text: string): HTMLButtonElement[] =>
    Array.from(host.querySelectorAll('button')).filter((b) => (b.textContent ?? '').trim() === text);
  const click = async (el: Element | undefined | null): Promise<void> => {
    expect(el).toBeTruthy();
    await act(async () => {
      (el as HTMLElement).click();
    });
    await flush();
  };
  /** 抽屉走 portal 挂在 document.body 之外；按标题取最新一张。
   *  **找不到就返回 undefined**（不回退 document.body）—— 回退会让选择器静默扩大范围，
   *  在「抽屉没打开」时也可能匹配到页面上的同名元素而假绿。 */
  const sheet = (): HTMLElement | undefined =>
    Array.from(document.body.querySelectorAll<HTMLElement>('h3'))
      .filter((h) => (h.textContent ?? '').trim() === '模型展示')
      .pop()?.closest('div[class*="h-[88vh]"]') as HTMLElement | undefined;
  const rowButtons = (): HTMLButtonElement[] =>
    Array.from(sheet()?.querySelectorAll<HTMLButtonElement>('button[aria-pressed]') ?? []);
  /** 抽屉内的按钮（portal 挂在 document.body，不在 host 里）。 */
  const sheetButtonsIn = (text: string): HTMLButtonElement[] =>
    Array.from(sheet()?.querySelectorAll('button') ?? []).filter(
      (b) => (b.textContent ?? '').trim() === text,
    );

  const openEngines = async (): Promise<void> => {
    await act(async () => {
      root.render(<SettingsPage />);
    });
    await flush();
    await act(async () => {
      buttonsIn('引擎')[0]?.click();
    });
    await flush();
  };
  /** 打开抽屉：点入口行（整行可点，不是只有 chevron）。 */
  const openSheet = async (): Promise<void> => {
    const entry = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('管理展示的模型'),
    );
    await click(entry);
  };

  beforeEach(() => {
    resetSettingsBrowseStateForTest();
    useI18nStore.setState({ locale: 'zh' });
    localStorage.clear();
    updateSettings = vi.fn().mockResolvedValue(undefined);
    callSpy = client.call as unknown as ReturnType<typeof vi.fn>;
    callSpy.mockReset();
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'engine.settingsCatalog') return catalogResponse();
      return {};
    });
    useRemoteStore.setState({
      connState: 'ready',
      settings: baseSettings(),
      updateSettings: updateSettings as never,
      deviceName: 'Mi14Ultra',
      deviceId: 'dev-1',
      relayUrl: 'wss://relay.example',
      relayCandidates: [],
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
    // 必须 unmount：挂载态下清空 document.body 会让 vitest 记 unhandled error，
    // 用例全绿也把退出码打成 1。
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('引擎分类（opencode）出现入口行，计数取自已投影的黑名单', async () => {
    useRemoteStore.setState({ settings: baseSettings({ opencodeHiddenModels: ['prov/x'] }) });
    await openEngines();
    expect(host.textContent).toContain('管理展示的模型');
    // 2 个模型、隐藏 1 个 → 显示 1 / 2。
    expect(host.textContent).toContain('显示 1 / 2');
  });

  it('★ 点一行发出**增量** patch（不是整表）—— 契约 46 的机器化守卫', async () => {
    useRemoteStore.setState({ settings: baseSettings({ opencodeHiddenModels: ['prov/x'] }) });
    await openEngines();
    await openSheet();

    // 点 Model Y（当前未隐藏）→ 应发 add:['prov/y']，且**绝不**带整表字段。
    const rowY = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model Y'));
    await click(rowY);
    expect(updateSettings).toHaveBeenLastCalledWith({ opencodeHiddenModelsDelta: { add: ['prov/y'] } });
    const last = updateSettings.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(last.opencodeHiddenModels, '整表字段是禁止的（会抹掉另一端的改动）').toBeUndefined();
  });

  it('★ 取消隐藏也走增量 remove', async () => {
    useRemoteStore.setState({ settings: baseSettings({ opencodeHiddenModels: ['prov/x'] }) });
    await openEngines();
    await openSheet();
    const rowX = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model X'));
    await click(rowX);
    expect(updateSettings).toHaveBeenLastCalledWith({ opencodeHiddenModelsDelta: { remove: ['prov/x'] } });
  });

  it('★ 隐藏的模型仍在管理列表里（否则用户永远点不回来）', async () => {
    useRemoteStore.setState({ settings: baseSettings({ opencodeHiddenModels: ['prov/x'] }) });
    await openEngines();
    await openSheet();
    // prov/x 被隐藏 → 行必须在，且呈「已隐藏」态（aria-pressed=true）。
    const rowX = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model X'));
    expect(rowX, '隐藏项必须仍可点').toBeTruthy();
    expect(rowX?.getAttribute('aria-pressed')).toBe('true');
  });

  it('★ 本地乐观投影：命令字段不落进本地 settings，且与服务端同口径合并', async () => {
    useRemoteStore.setState({ settings: baseSettings({ opencodeHiddenModels: ['prov/x'] }) });
    await openEngines();
    await openSheet();
    const rowY = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model Y'));
    await click(rowY);
    // 乐观投影已生效：prov/x 保留（此前隐藏的）、prov/y 新增 —— 与服务端合并口径一致。
    const local = useRemoteStore.getState().settings as unknown as Record<string, unknown>;
    expect(local.opencodeHiddenModels).toEqual(['prov/x', 'prov/y']);
    // 命令字段是**写形态**，绝不能挂进本地设置快照（否则污染下游对 settings 的解读）。
    expect('opencodeHiddenModelsDelta' in local).toBe(false);
    expect('ompHiddenModelsDelta' in local).toBe(false);
  });

  it('★ 桌面写 → settings.updated 推送 → 行态实时翻转（无需重挂载）', async () => {
    useRemoteStore.setState({ settings: baseSettings({ opencodeHiddenModels: [] }) });
    await openEngines();
    await openSheet();
    const before = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model X'));
    expect(before?.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      useRemoteStore.getState().handleEvent('settings.updated', baseSettings({ opencodeHiddenModels: ['prov/x'] }));
    });
    await flush();
    const after = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model X'));
    expect(after?.getAttribute('aria-pressed')).toBe('true');
  });

  it('★ 搜索期间不重置用户展开态（打字不该把展开的组自己收起来）', async () => {
    // 两个 provider：P 与 Q。默认都折叠。
    const rows = [
      { slug: 'p/x', providerID: 'p', providerName: 'P', label: 'PX', efforts: ['low'] },
      { slug: 'q/y', providerID: 'q', providerName: 'Q', label: 'QY', efforts: ['low'] },
    ];
    callSpy.mockImplementation(async (method: string) =>
      method === 'engine.settingsCatalog'
        ? {
            opencode: {
              // 选择面形状（value/label）与管理面（visibility.rows）不同源，不能复用同一数组。
              models: rows.map((r) => ({ value: r.slug, label: r.label, efforts: r.efforts })),
              defaultEfforts: ['low'],
              visibility: { rows },
            },
          }
        : {},
    );
    useRemoteStore.setState({ settings: baseSettings({ opencodeHiddenModels: [] }) });
    await openEngines();
    await openSheet();

    const groupHead = (name: string): HTMLButtonElement | undefined =>
      Array.from((sheet() ?? document.body).querySelectorAll<HTMLButtonElement>('button[aria-expanded]')).find(
        (b) => (b.textContent ?? '').trim().startsWith(name),
      );
    // 展开 P。
    await click(groupHead('P'));
    expect(groupHead('P')?.getAttribute('aria-expanded')).toBe('true');

    // 输入一个只命中 Q 的搜索词（分组数从 2 → 1，旧实现会在此重置 expanded）。
    const input = (sheet() ?? document.body).querySelector('input') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, 'QY');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    // 搜索态强制全展开（命中项必须可见）——这是搜索分支的既定行为。
    expect(groupHead('Q')?.getAttribute('aria-expanded')).toBe('true');

    // 清空搜索：回到非搜索态，**P 必须仍是展开的**（用户此前的展开态没被清掉）。
    await act(async () => {
      setter?.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expect(groupHead('P')?.getAttribute('aria-expanded'), '清空搜索后 P 应保持展开').toBe('true');
  });

  it('组级批量：全部隐藏只报**本组**的 slug', async () => {
    useRemoteStore.setState({ settings: baseSettings({ opencodeHiddenModels: [] }) });
    await openEngines();
    await openSheet();
    await click(sheetButtonsIn('全部隐藏')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({ opencodeHiddenModelsDelta: { add: ['prov/x', 'prov/y'] } });
  });

  it('★ 页面级：组头**同时**有「全部隐藏」与「全部显示」两个按钮，且点「全部显示」走 remove', async () => {
    // 用户反馈「全部显示和全部隐藏是两个按钮吧？怎么少一个？」—— 原先按状态切换的单按钮
    // 在这一层也必须被钉住：只存在一个按钮时，另一个动作既不可见也不可达。
    useRemoteStore.setState({ settings: baseSettings({ opencodeHiddenModels: [] }) });
    await openEngines();
    await openSheet();
    expect(sheetButtonsIn('全部隐藏').length, '全可见时两个按钮都要在').toBe(1);
    expect(sheetButtonsIn('全部显示').length, '★ 「全部显示」此刻也必须在场').toBe(1);
    await click(sheetButtonsIn('全部显示')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({ opencodeHiddenModelsDelta: { remove: ['prov/x', 'prov/y'] } });
  });

  it('★ 页面级：两个批量按钮尺寸收敛为紧凑胶囊（用户反馈「按钮太大」）', async () => {
    useRemoteStore.setState({ settings: baseSettings({ opencodeHiddenModels: [] }) });
    await openEngines();
    await openSheet();
    const bulk = [...sheetButtonsIn('全部隐藏'), ...sheetButtonsIn('全部显示')];
    expect(bulk).toHaveLength(2);
    for (const b of bulk) {
      expect(b.className, '紧凑高度 h-7').toContain('h-7');
      expect(b.className, '紧凑字号').toContain('text-[11.5px]');
    }
  });

  it('搜索命中 slug / 展示名 / provider 名；无命中给空态', async () => {
    await openEngines();
    await openSheet();
    const input = (sheet() ?? document.body).querySelector('input') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, 'Model Y');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expect(rowButtons()).toHaveLength(1);
    await act(async () => {
      setter?.call(input, 'zzz-no-match');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expect(rowButtons()).toHaveLength(0);
    expect(document.body.textContent).toContain('无匹配模型');
  });

  it('电脑端未投影该字段（旧版本）→ 入口禁用且提示只读', async () => {
    const s = baseSettings() as unknown as Record<string, unknown>;
    delete s.opencodeHiddenModels;
    useRemoteStore.setState({ settings: s as never });
    await openEngines();
    const entry = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('管理展示的模型'),
    );
    expect(entry?.disabled).toBe(true);
    expect(host.textContent).toContain('电脑端版本较旧');
    // 入口禁用 → 抽屉打不开，本层无法再验证行级守卫；
    // **行级只读守卫由 `ModelVisibilitySheet.test.tsx` 直接挂组件覆盖**（那里剥掉
    // `disabled` 后仍断言 onPersist 不被调用，才能证明守卫本身而非 `disabled` 在起作用）。
    expect(document.body.textContent).not.toContain('正在使用的模型即使被隐藏');
  });

  it('★ 目录段缺失（「段不可得 → 不下发该键」）→ 报失败+可重试，**不谎报**「没有可管理的模型」', async () => {
    // 桌面按载荷契约「段不可得 → 不下发该键」投影：`catalog[engine]` 缺席**不等于**
    // 该引擎没有模型。若走空态分支，抽屉会说一句假话且**不给重试**，还和身后页面上的
    // 「目录加载失败 + 重试」互相矛盾 —— 用户被困在抽屉里只能关掉再去找页面按钮。
    callSpy.mockImplementation(async (method: string) => (method === 'engine.settingsCatalog' ? {} : {}));
    await openEngines();
    await openSheet();
    const body = document.body.textContent ?? '';
    expect(body).toContain('模型目录加载失败');
    expect(body, '段缺失不得谎报空目录').not.toContain('该引擎目录里没有可管理的模型');
    // 抽屉内必须有重试入口（不必关掉抽屉再去找页面按钮）。
    expect(sheetButtonsIn('重试').length, '段缺失必须在抽屉内可重试').toBeGreaterThan(0);
  });

  it('★ 段在但管理面缺失（目录降级）→ 失败可重试，不显示真实空目录', async () => {
    callSpy.mockImplementation(async (method: string) =>
      method === 'engine.settingsCatalog'
        ? { opencode: { models: OC_MODELS, defaultEfforts: [] } }
        : {},
    );
    await openEngines();
    await openSheet();
    expect(document.body.textContent).toContain('模型目录加载失败');
    expect(document.body.textContent).not.toContain('该引擎目录里没有可管理的模型');
    expect(sheetButtonsIn('重试').length).toBeGreaterThan(0);
  });

  it('★ 目录降级（modelsDegraded）在选择面显示失败横幅与重试', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['dsh'] }) });
    callSpy.mockImplementation(async (method: string) =>
      method === 'engine.settingsCatalog'
        ? { dsh: { models: [], defaultEfforts: [], presets: [], modelsDegraded: true } }
        : {},
    );
    await openEngines();
    expect(host.textContent).toContain('模型目录加载失败');
    const retry = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.trim() === '重试');
    expect(retry).toBeTruthy();
    const before = callSpy.mock.calls.filter((call) => call[0] === 'engine.settingsCatalog').length;
    await click(retry);
    const catalogCalls = callSpy.mock.calls.filter((call) => call[0] === 'engine.settingsCatalog');
    expect(catalogCalls.length).toBeGreaterThan(before);
    expect(catalogCalls.at(-1)?.[1]).toEqual({ refresh: true });
  });

  it('★ 真实空目录（段在、models 为空）才走空态且不给重试', async () => {
    callSpy.mockImplementation(async (method: string) =>
      method === 'engine.settingsCatalog'
        ? { opencode: { models: [], defaultEfforts: [], visibility: { rows: [] } } }
        : {},
    );
    await openEngines();
    await openSheet();
    const body = document.body.textContent ?? '';
    expect(body).toContain('该引擎目录里没有可管理的模型');
    expect(sheetButtonsIn('重试').length, '空目录不是失败，不该给重试').toBe(0);
  });

  // ── omp（「Oh My Pi」）—— 计数/写入/提示/乐观投影四处都必须落到
  //    `omp*`，任一处串到已移除的 omp 键就是静默丢配置。

  /** omp 目录段（管理面 `visibility.rows` 未过滤黑名单）。 */
  const ompCatalog = (): void => {
    callSpy.mockImplementation(async (method: string) =>
      method === 'engine.settingsCatalog'
        ? { 'omp': { models: OC_MODELS, defaultEfforts: ['low', 'high'], visibility: { rows: OC_ROWS } } }
        : {},
    );
  };

  it('★ omp 引擎分类下出现入口行且计数取 ompHiddenModels（单一黑名单）', async () => {
    // omp 黑名单隐藏 1 个。读错键会显示 2 / 2。
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['omp'], ompHiddenModels: ['prov/x'] }),
    });
    ompCatalog();
    await openEngines();
    expect(host.textContent).toContain('管理展示的模型');
    expect(host.textContent).toContain('显示 1 / 2');
  });

  it('★ omp 点一行发出 ompHiddenModelsDelta 增量（绝不夹带旧 ACP 键）', async () => {
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['omp'], ompHiddenModels: ['prov/x'] }),
    });
    ompCatalog();
    await openEngines();
    await openSheet();
    const rowY = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model Y'));
    await click(rowY);
    expect(updateSettings).toHaveBeenLastCalledWith({ ompHiddenModelsDelta: { add: ['prov/y'] } });
  });

  it('★ omp 本地乐观投影：命令键不落进 settings，且与服务端 mergeHiddenModelsDelta 同口径', async () => {
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['omp'], ompHiddenModels: ['prov/x'] }),
    });
    ompCatalog();
    await openEngines();
    await openSheet();
    const rowY = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model Y'));
    await click(rowY);
    const local = useRemoteStore.getState().settings as unknown as Record<string, unknown>;
    // 口径必须与主进程同一把尺（不是本机另算一套）。
    expect(local.ompHiddenModels).toEqual(mergeHiddenModelsDelta(['prov/x'], { add: ['prov/y'] }));
    expect(local.ompHiddenModels).toEqual(['prov/x', 'prov/y']);
    // 命令字段是**写形态**，绝不能挂进本地设置快照。
    expect('ompHiddenModelsDelta' in local).toBe(false);
  });

  it('★ omp 抽屉使用全引擎共享 hint', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['omp'], ompHiddenModels: [] }) });
    ompCatalog();
    await openEngines();
    await openSheet();
    const body = sheet()?.textContent ?? '';
    expect(body).toContain(mobileZh.mvHint);
  });

  it('★ omp 桌面推送 settings.updated → 行态实时翻转（无需重挂载）', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['omp'], ompHiddenModels: [] }) });
    ompCatalog();
    await openEngines();
    await openSheet();
    const before = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model X'));
    expect(before?.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      useRemoteStore.getState().handleEvent(
        'settings.updated',
        baseSettings({ engineOrder: ['omp'], ompHiddenModels: ['prov/x'] }),
      );
    });
    await flush();
    const after = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model X'));
    expect(after?.getAttribute('aria-pressed')).toBe('true');
  });

  // ── pi ──────────────────────────────────────────────────────────────────

  const piCatalog = (): void => {
    callSpy.mockImplementation(async (method: string) =>
      method === 'engine.settingsCatalog'
        ? { pi: { models: OC_MODELS, defaultEfforts: [], visibility: { rows: OC_ROWS } } }
        : {},
    );
  };

  it('★ pi 引擎分类下出现入口行且计数取 piHiddenModels', async () => {
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['pi'], piHiddenModels: ['prov/x'] }),
    });
    piCatalog();
    await openEngines();
    expect(host.textContent).toContain('管理展示的模型');
    expect(host.textContent).toContain('显示 1 / 2');
  });

  it('★ pi 点一行发出 piHiddenModelsDelta 增量，乐观投影剥离命令键且与服务端同口径', async () => {
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['pi'], piHiddenModels: ['prov/x'] }),
    });
    piCatalog();
    await openEngines();
    await openSheet();
    const rowY = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model Y'));
    await click(rowY);
    expect(updateSettings).toHaveBeenLastCalledWith({ piHiddenModelsDelta: { add: ['prov/y'] } });
    const local = useRemoteStore.getState().settings as unknown as Record<string, unknown>;
    expect(local.piHiddenModels).toEqual(mergeHiddenModelsDelta(['prov/x'], { add: ['prov/y'] }));
    expect(local.piHiddenModels).toEqual(['prov/x', 'prov/y']);
    expect('piHiddenModelsDelta' in local).toBe(false);

    const rowX = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model X'));
    await click(rowX);
    expect(updateSettings).toHaveBeenLastCalledWith({ piHiddenModelsDelta: { remove: ['prov/x'] } });
  });

  it('★ pi 抽屉使用共享 hint；settings.updated 推送实时翻转行态', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['pi'], piHiddenModels: [] }) });
    piCatalog();
    await openEngines();
    await openSheet();
    expect(sheet()?.textContent ?? '').toContain(mobileZh.mvHint);

    const before = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model X'));
    expect(before?.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      useRemoteStore.getState().handleEvent(
        'settings.updated',
        baseSettings({ engineOrder: ['pi'], piHiddenModels: ['prov/x'] }),
      );
    });
    await flush();
    const after = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model X'));
    expect(after?.getAttribute('aria-pressed')).toBe('true');
  });

  it('★ 跨端 settings.updated 取消隐藏后重拉目录并恢复非当前模型', async () => {
    let serverHidden = ['prov/x'];
    useRemoteStore.setState({
      settings: baseSettings({
        engineOrder: ['codex'],
        codexHiddenModels: ['prov/x'],
        engineDefaults: { codex: { modelId: 'outside/current' } },
      }),
    });
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'engine.settingsCatalog') {
        return {
          codex: {
            models: OC_MODELS.filter((model) => !serverHidden.includes(model.value)),
            defaultEfforts: [],
            visibility: { rows: OC_ROWS },
          },
        };
      }
      return {};
    });
    await openEngines();
    const initialCalls = callSpy.mock.calls.filter((call) => call[0] === 'engine.settingsCatalog').length;
    serverHidden = [];
    await act(async () => {
      useRemoteStore.getState().handleEvent(
        'settings.updated',
        baseSettings({
          engineOrder: ['codex'],
          codexHiddenModels: [],
          engineDefaults: { codex: { modelId: 'outside/current' } },
        }),
      );
    });
    await flush();
    await vi.waitFor(() => {
      const catalogCalls = callSpy.mock.calls.filter((call) => call[0] === 'engine.settingsCatalog').length;
      expect(catalogCalls).toBeGreaterThan(initialCalls);
    });
    await flush();

    const modelTrigger = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('outside/current'));
    await click(modelTrigger);
    const optionValues = Array.from(document.body.querySelectorAll('[data-model-option]'))
      .map((element) => element.getAttribute('data-value'));
    expect(optionValues).toEqual(['', 'outside/current', 'prov/x', 'prov/y']);
  });

  const NEW_ENGINES = [
    { engine: 'kimi', group: 'Kimi Code', field: 'kimiHiddenModels', deltaField: 'kimiHiddenModelsDelta' },
    { engine: 'dsh', group: 'Prov', field: 'dshHiddenModels', deltaField: 'dshHiddenModelsDelta' },
    { engine: 'codex', group: 'Codex', field: 'codexHiddenModels', deltaField: 'codexHiddenModelsDelta' },
    { engine: 'antigravity', group: 'Antigravity', field: 'antigravityHiddenModels', deltaField: 'antigravityHiddenModelsDelta' },
  ] as const;

  it.each(NEW_ENGINES)('★ $engine：入口、完整管理行、增量写与本地乐观投影全链同源', async ({ engine, group, field, deltaField }) => {
    useRemoteStore.setState({
      settings: baseSettings({
        engineOrder: [engine],
        engineDefaults: { [engine]: { modelId: 'outside/current' } },
        [field]: ['prov/x'],
      }),
    });
    const rows = engine === 'codex' || engine === 'antigravity'
      ? OC_ROWS.map((row) => ({ ...row, providerID: '', providerName: '' }))
      : OC_ROWS;
    let serverHidden = ['prov/x'];
    updateSettings.mockImplementation(async (patch: Record<string, unknown>) => {
      const delta = patch[deltaField] as { add?: string[]; remove?: string[] };
      serverHidden = mergeHiddenModelsDelta(serverHidden, delta);
    });
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'engine.settingsCatalog') {
        const models = OC_MODELS.filter((model) => !serverHidden.includes(model.value));
        return { [engine]: { models, defaultEfforts: [], visibility: { rows } } };
      }
      if (method === 'antigravity.accounts') return { activeSlot: 1, accounts: [], queriedAt: Date.now() };
      return {};
    });
    await openEngines();
    expect(host.textContent).toContain('显示 1 / 2');
    await openSheet();
    expect(sheet()?.textContent ?? '').toContain(mobileZh.mvHint);
    expect(sheet()?.textContent ?? '').toContain(group);

    const rowY = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model Y'));
    await click(rowY);
    expect(updateSettings).toHaveBeenLastCalledWith({ [deltaField]: { add: ['prov/y'] } });
    const local = useRemoteStore.getState().settings as unknown as Record<string, unknown>;
    expect(local[field]).toEqual(mergeHiddenModelsDelta(['prov/x'], { add: ['prov/y'] }));
    expect(deltaField in local).toBe(false);

    const rowX = rowButtons().find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Model X'));
    expect(rowX).toBeTruthy();
    await click(rowX);
    expect(updateSettings).toHaveBeenLastCalledWith({ [deltaField]: { remove: ['prov/x'] } });

    await vi.waitFor(() => {
      const catalogCalls = callSpy.mock.calls.filter((call) => call[0] === 'engine.settingsCatalog');
      expect(catalogCalls.length).toBeGreaterThanOrEqual(3);
    });
    await click(sheet()?.querySelector('button[aria-label="关闭"]'));
    const modelTrigger = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('outside/current'));
    await click(modelTrigger);
    const optionValues = Array.from(document.body.querySelectorAll('[data-model-option]'))
      .map((el) => el.getAttribute('data-value'));
    expect(optionValues).toEqual(['', 'outside/current', 'prov/x']);
    expect(optionValues).not.toContain('prov/y');
  });

  it('Antigravity 旧 variant 当前值不生成双行，同 canonical 重选保留配置', async () => {
    updateSettings.mockClear();
    useRemoteStore.setState({
      settings: baseSettings({
        engineOrder: ['antigravity'],
        engineDefaults: { antigravity: { modelId: 'gemini-4-argon-high', effort: 'high' } },
        antigravityHiddenModels: [],
      }),
    });
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'engine.settingsCatalog') {
        return {
          antigravity: {
            models: [{ value: 'gemini-4-argon', label: 'Gemini Argon', efforts: ['low', 'high'], defaultEffort: 'low' }],
            visibility: { rows: [{ slug: 'gemini-4-argon', providerID: '', providerName: '', label: 'Gemini Argon' }] },
          },
        };
      }
      if (method === 'antigravity.accounts') return { activeSlot: 1, accounts: [], queriedAt: Date.now() };
      return {};
    });
    await openEngines();
    const trigger = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('Gemini Argon'));
    await click(trigger);
    const options = Array.from(document.body.querySelectorAll('[data-model-option]'));
    expect(options.map((option) => option.getAttribute('data-value'))).toEqual(['', 'gemini-4-argon']);
    updateSettings.mockClear();
    await click(options[1]);
    expect(updateSettings).not.toHaveBeenCalled();
  });

});
