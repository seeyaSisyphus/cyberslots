/**
 * @vitest-environment jsdom
 *
 * 设置页「引擎默认配置」回归 —— 手机端改引擎默认模型/思考深度「设置失败」：
 * - 目录 RPC 失败不能静默：旧实现 `.catch(() => undefined)` 吞掉后模型下拉只剩
 *   「跟随引擎默认」、思考深度整行禁用，用户侧就是「改了没反应」→ 现在必须可见 + 可重试；
 * - 未选具体模型时思考深度用引擎级兜底档位（codex/omp/claude 与桌面 modelCatalogs 同口径）；
 * - 清空必须发空串：`undefined` 会在 JSON 序列化时丢键，服务端按「未提供」保留旧值 → 回弹；
 * - 只提交被改引擎的条目，不整表写回（防跨端旧快照互相覆盖）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
// Vite define 注入的构建时间戳（vitest 下需自备）
(globalThis as unknown as { __BUILD_AT__: string }).__BUILD_AT__ = '2026-09-10T00:00:00.000Z';
Element.prototype.scrollTo = (): void => undefined;

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../rpc/client')>();
  class RpcClientMock {
    call = vi.fn(async () => ({}));
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});
vi.mock('../hooks/useAutoUpdate', () => ({ useAutoUpdate: () => ({ checking: false, checkNow: vi.fn() }) }));
vi.mock('../components/PushSettings', () => ({ PushSettings: () => null }));
vi.mock('../components/PushDeviceManager', () => ({ PushDeviceManager: () => null }));

import SettingsPage from './SettingsPage';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { CLAUDE_SUBAGENT_PRESETS } from '@shared/subagentPresets';

const realUpdateSettings = useRemoteStore.getState().updateSettings;

const CATALOG = {
  codex: {
    models: [{ value: 'gpt-5', label: 'GPT-5', efforts: ['low', 'high'] }],
    defaultEfforts: ['low', 'medium', 'high', 'xhigh'],
  },
};

/** claude 主模型目录：'default'（跟随登录）是主模型选择器专用槽位。 */
const CLAUDE_CATALOG = {
  claude: {
    models: [
      { value: 'default', label: 'Default（跟随登录）', efforts: ['low'] },
      { value: 'sonnet', label: 'Claude Sonnet', efforts: ['low'] },
      { value: 'opus', label: 'Claude Opus', efforts: ['low'] },
    ],
    defaultEfforts: ['low', 'medium'],
  },
};

/** claude 无内置角色表：表里 3 条全是用户自定义预设，默认 inherit 且带 prompt/tools。 */
const CLAUDE_ROLES = [
  { slug: 'explorer', displayName: '深度探索', icon: '🔍', description: '只读探索', prompt: '你是探索者', tools: ['Read', 'Grep'], model: 'inherit' },
  { slug: 'reviewer', displayName: '代码审查', icon: '👁', description: '审查 diff', prompt: '你是审查者', tools: [], model: 'inherit' },
  { slug: 'planner', displayName: '方案规划', icon: '📐', description: '分步方案', prompt: '你是规划者', tools: ['Read'], model: 'inherit' },
];

function baseSettings(over: Record<string, unknown> = {}): never {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['codex', 'kimi'],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    kimiPreferKap: false,
    dshEnabled: false,
    autoCompactRatio: 80,
    engineTurnTimeoutMin: 0,
    engineDefaults: {},
    displayCurrency: 'cny',
    cnyRate: 7,
    mobileTheme: 'dark',
    mobileLanguage: 'zh',
    codeCollapseThreshold: 20,
    fullLoadRttMs: 200,
    screencast: { browserEnabled: false, computerEnabled: false, inputEnabled: true, pinSet: false },
    // 覆盖项放最后：用例要能真的盖掉上面的默认值（引擎顺序、subagentRoles 等）。
    ...over,
  } as never;
}

describe('SettingsPage 引擎默认配置（模型 / 思考深度）', () => {
  let host: HTMLDivElement;
  let root: Root;
  let callSpy: ReturnType<typeof vi.fn>;
  let updateSettings: ReturnType<typeof vi.fn>;

  const buttonsIn = (scope: HTMLElement, text: string): HTMLButtonElement[] =>
    Array.from(scope.querySelectorAll('button')).filter((b) => (b.textContent ?? '').trim() === text);
  /** 触发器在 host 内；SelectSheet 走 portal 挂在 document.body 之外。
   *  离场动画期间旧弹层仍在 DOM 里，故按标题（默认模型 / 思考深度）取最新一张。 */
  const sheetButtons = (title: string, text: string): HTMLButtonElement[] => {
    const head = Array.from(document.body.querySelectorAll('h3'))
      .filter((h) => (h.textContent ?? '').trim() === title)
      .pop();
    const card = head?.parentElement?.parentElement;
    if (!card) return [];
    return Array.from(card.querySelectorAll('button')).filter((b) => (b.textContent ?? '').trim() === text);
  };
  /** 角色行的选择器触发器：找到文本恰为角色显示名的标签节点 → 取同一行内的按钮。 */
  const roleTrigger = (displayName: string): HTMLButtonElement | undefined =>
    Array.from(host.querySelectorAll('div'))
      .filter((d) => d.children.length === 0 && (d.textContent ?? '').trim() === displayName)
      .map((d) => d.parentElement?.parentElement?.querySelector('button') ?? undefined)
      .find((b): b is HTMLButtonElement => b !== undefined);
  const flush = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const openEngines = async (): Promise<void> => {
    await act(async () => {
      root.render(<SettingsPage />);
    });
    await flush();
    const tab = buttonsIn(host, '引擎')[0] ?? Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').trim() === '引擎');
    await act(async () => {
      tab?.click();
    });
    await flush();
  };
  const click = async (el: HTMLElement | undefined): Promise<void> => {
    expect(el).toBeTruthy();
    await act(async () => {
      el?.click();
    });
    await flush();
  };

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    localStorage.clear();
    updateSettings = vi.fn().mockResolvedValue(undefined);
    callSpy = client.call as unknown as ReturnType<typeof vi.fn>;
    callSpy.mockReset();
    useRemoteStore.setState({
      connState: 'ready',
      settings: baseSettings(),
      updateSettings: updateSettings as never,
      deviceName: 'Mi14Ultra',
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
    vi.restoreAllMocks();
  });

  it('目录 RPC 失败显式提示并可重试（旧实现静默吞掉 → 下拉空、档位禁用）', async () => {
    callSpy.mockRejectedValueOnce(new Error('timeout'));
    await openEngines();
    expect(document.body.textContent).toContain('模型目录加载失败');

    callSpy.mockResolvedValue(CATALOG);
    await click(buttonsIn(host, '重试')[0]);
    expect(document.body.textContent).toContain('默认模型');
    expect(document.body.textContent).not.toContain('模型目录加载失败');
  });

  it('未选默认模型时思考深度走引擎级兜底；清空发空串，且只提交被改引擎', async () => {
    callSpy.mockResolvedValue(CATALOG);
    await openEngines();

    const [modelTrigger, effortTrigger] = buttonsIn(host, '跟随引擎默认');
    expect(modelTrigger).toBeTruthy();
    expect(effortTrigger).toBeTruthy();
    // 旧实现：selectedModel 未命中 → engineEfforts=[] → 整行 disabled，档位根本改不了
    expect(effortTrigger?.disabled).toBe(false);

    await click(effortTrigger);
    await click(sheetButtons('思考深度', 'xhigh')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({ engineDefaults: { codex: { effort: 'xhigh' } } });

    await click(buttonsIn(host, '跟随引擎默认')[0]);
    await click(sheetButtons('默认模型', 'GPT-5')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({
      engineDefaults: { codex: { modelId: 'gpt-5', effort: '' } },
    });

    // 改回「跟随引擎默认」：空串（不是 undefined —— 后者 JSON 丢键，服务端保留旧值 = 回弹）
    await click(buttonsIn(host, 'GPT-5')[0]);
    await click(sheetButtons('默认模型', '跟随引擎默认')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({ engineDefaults: { codex: { modelId: '', effort: '' } } });
  });

  it('子代理角色卡：列出内置角色，改模型只提交该引擎且过滤 inherit 行', async () => {
    callSpy.mockResolvedValue(CATALOG);
    await openEngines();

    // codex 内置 3 角色由 @shared/subagentPresets 直出，无需用户先手工建
    expect(document.body.textContent).toContain('子代理角色');
    expect(document.body.textContent).toContain('Explorer');
    expect(document.body.textContent).toContain('Worker');

    // 点 Explorer 的触发器（同屏多个角色行，取紧跟 Explorer 标签的那个）
    const trigger = Array.from(host.querySelectorAll('button')).find((b) => {
      const row = b.closest('div');
      return (row?.parentElement?.textContent ?? '').includes('Explorer') && (b.textContent ?? '').includes('跟随引擎默认');
    });
    expect(trigger).toBeTruthy();
    await click(trigger);
    await click(sheetButtons('Explorer', 'GPT-5')[0]);

    // 只提交 codex 一条，且 inherit 行被过滤掉（存储只留真覆盖）
    const patch = updateSettings.mock.calls.at(-1)?.[0] as { subagentRoles: Record<string, unknown[]> };
    expect(Object.keys(patch.subagentRoles)).toEqual(['codex']);
    const roles = patch.subagentRoles.codex as Array<{ slug: string; model: string }>;
    expect(roles.map((r) => r.slug)).toEqual(['explorer']);
    expect(roles[0]?.model).toBe('gpt-5');
  });

  it('kimi 提供统一子代理模型和强制覆盖，保存后回显并支持 inherit', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['kimi'], kimiSubagentModel: { model: 'inherit', force: false } }), updateSettings: realUpdateSettings });
    callSpy.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'engine.settingsCatalog') return { kimi: { models: [{ value: 'kimi-alias', label: 'Kimi Alias' }], defaultEfforts: [] } };
      if (method === 'settings.update') return { ...useRemoteStore.getState().settings, ...params };
      return {};
    });
    await openEngines();
    expect(host.textContent).toContain('统一子代理模型');
    expect(roleTrigger('强制覆盖')?.disabled).toBe(true);
    await click(roleTrigger('子代理模型'));
    await click(sheetButtons('子代理模型', 'Kimi Alias')[0]);
    expect(callSpy).toHaveBeenCalledWith('settings.update', { kimiSubagentModel: { model: 'kimi-alias', force: false } });
    await click(roleTrigger('强制覆盖'));
    expect(callSpy).toHaveBeenLastCalledWith('settings.update', { kimiSubagentModel: { model: 'kimi-alias', force: true } });
    await click(roleTrigger('子代理模型'));
    await click(sheetButtons('子代理模型', '跟随引擎默认')[0]);
    expect(callSpy).toHaveBeenLastCalledWith('settings.update', { kimiSubagentModel: { model: 'inherit', force: false } });
    expect(roleTrigger('强制覆盖')?.disabled).toBe(true);
    expect(roleTrigger('强制覆盖')?.getAttribute('aria-pressed')).toBe('false');
  });

  it('kimi 目录失败仍保留当前配置；保存失败不乐观覆盖且可重试', async () => {
    const initial = { model: 'offline-alias', force: true };
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['kimi'], kimiSubagentModel: initial }), updateSettings: realUpdateSettings });
    let rejectSave!: (error: Error) => void;
    callSpy.mockImplementation((method: string) => {
      if (method === 'settings.update') return new Promise((_resolve, reject) => { rejectSave = reject; });
      return Promise.reject(new Error('catalog unavailable'));
    });
    await openEngines();
    expect(host.textContent).toContain('统一子代理模型');
    expect(roleTrigger('子代理模型')?.textContent).toContain('offline-alias');
    await click(roleTrigger('强制覆盖'));
    expect(roleTrigger('强制覆盖')?.disabled).toBe(true);
    expect(useRemoteStore.getState().settings?.kimiSubagentModel).toEqual(initial);
    await click(roleTrigger('强制覆盖'));
    expect(callSpy.mock.calls.filter(([method]) => method === 'settings.update')).toHaveLength(1);
    await act(async () => { rejectSave(new Error('save failed')); });
    await flush();
    expect(useRemoteStore.getState().showToast).toHaveBeenCalled();
    expect(useRemoteStore.getState().settings?.kimiSubagentModel).toEqual(initial);
    expect(roleTrigger('强制覆盖')?.disabled).toBe(false);
  });

  it('旧桌面未投影 Kimi 字段时禁用控件，不产生假保存', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['kimi'] }) });
    callSpy.mockResolvedValue({});
    await openEngines();
    expect(host.textContent).toContain('请升级桌面端');
    expect(roleTrigger('子代理模型')?.disabled).toBe(true);
    expect(roleTrigger('强制覆盖')?.disabled).toBe(true);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('claude 空角色仍显示子代理设置与恢复入口，打开页面不自动启用', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['claude'] }) });
    callSpy.mockResolvedValue(CLAUDE_CATALOG);
    await openEngines();

    expect(host.textContent).toContain('默认模型');
    expect(host.textContent).toContain('子代理角色');
    expect(buttonsIn(host, '恢复出厂模板')).toHaveLength(1);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('claude 恢复模板等待权威回包，仅提交该引擎且在途防重', async () => {
    const otherRoles = [{ slug: 'worker', model: 'gpt-5' }];
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['claude'], subagentRoles: { codex: otherRoles } }),
      updateSettings: realUpdateSettings,
    });
    callSpy.mockResolvedValue(CLAUDE_CATALOG);
    await openEngines();
    let resolveSave!: (value: unknown) => void;
    callSpy.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
    const restore = buttonsIn(host, '恢复出厂模板')[0];
    await click(restore);
    await click(restore);

    expect(restore.disabled).toBe(true);
    expect(callSpy.mock.calls.filter(([method]) => method === 'settings.update')).toEqual([
      ['settings.update', { subagentRoles: { claude: CLAUDE_SUBAGENT_PRESETS } }],
    ]);
    expect(useRemoteStore.getState().settings?.subagentRoles?.claude).toBeUndefined();
    expect(roleTrigger('深度探索')).toBeUndefined();
    await act(async () => resolveSave(baseSettings({
      engineOrder: ['claude'],
      subagentRoles: { codex: otherRoles, claude: CLAUDE_SUBAGENT_PRESETS },
    })));
    await flush();

    expect(buttonsIn(host, '恢复出厂模板')).toHaveLength(0);
    for (const role of CLAUDE_SUBAGENT_PRESETS) expect(roleTrigger(role.displayName)).toBeTruthy();
    expect(useRemoteStore.getState().settings?.subagentRoles?.codex).toEqual(otherRoles);
    await click(roleTrigger('代码审查'));
    callSpy.mockResolvedValue(useRemoteStore.getState().settings);
    await click(sheetButtons('代码审查', 'Claude Sonnet')[0]);
    expect(callSpy).toHaveBeenLastCalledWith('settings.update', {
      subagentRoles: { claude: CLAUDE_SUBAGENT_PRESETS.map((r) => r.slug === 'reviewer' ? { ...r, model: 'sonnet' } : r) },
    });
  });

  it('claude 目录失败仍能恢复模板；保存失败不假显示且可重试', async () => {
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['claude'] }),
      updateSettings: realUpdateSettings,
    });
    callSpy.mockRejectedValueOnce(new Error('catalog timeout'));
    await openEngines();
    expect(host.textContent).toContain('模型目录加载失败');
    expect(buttonsIn(host, '恢复出厂模板')).toHaveLength(1);

    callSpy.mockRejectedValueOnce(new Error('save failed'));
    await click(buttonsIn(host, '恢复出厂模板')[0]);
    expect(useRemoteStore.getState().showToast).toHaveBeenCalled();
    expect(useRemoteStore.getState().refreshAll).toHaveBeenCalled();
    expect(buttonsIn(host, '恢复出厂模板')[0].disabled).toBe(false);
    expect(roleTrigger('深度探索')).toBeUndefined();

    callSpy.mockResolvedValueOnce(baseSettings({
      engineOrder: ['claude'], subagentRoles: { claude: CLAUDE_SUBAGENT_PRESETS },
    }));
    await click(buttonsIn(host, '恢复出厂模板')[0]);
    expect(buttonsIn(host, '恢复出厂模板')).toHaveLength(0);
    for (const role of CLAUDE_SUBAGENT_PRESETS) expect(roleTrigger(role.displayName)?.disabled).toBe(true);
    callSpy.mockResolvedValueOnce(CLAUDE_CATALOG);
    await click(buttonsIn(host, '重试')[0]);
    for (const role of CLAUDE_SUBAGENT_PRESETS) expect(roleTrigger(role.displayName)?.disabled).toBe(false);
  });

  it('claude 目录请求未完成时入口也可见', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['claude'] }) });
    let resolveCatalog!: (value: unknown) => void;
    callSpy.mockImplementationOnce(() => new Promise((resolve) => { resolveCatalog = resolve; }));
    await openEngines();
    expect(buttonsIn(host, '恢复出厂模板')).toHaveLength(1);
    expect(updateSettings).not.toHaveBeenCalled();
    await act(async () => resolveCatalog(CLAUDE_CATALOG));
  });

  it('claude 恢复前检查最新角色表，不能覆盖刚收到的跨端配置', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['claude'] }) });
    callSpy.mockResolvedValue(CLAUDE_CATALOG);
    await openEngines();
    const restore = buttonsIn(host, '恢复出厂模板')[0];
    act(() => {
      useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['claude'], subagentRoles: { claude: CLAUDE_ROLES } }) });
      restore.click();
    });
    expect(updateSettings).not.toHaveBeenCalled();
    expect(buttonsIn(host, '恢复出厂模板')).toHaveLength(0);
  });

  it('生效进度：排队中显示等待对话数，无待生效不占一行', async () => {
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['codex'] }),
      subagentApply: { codex: { engine: 'codex', pending: 2, degraded: false } },
    });
    callSpy.mockResolvedValue(CATALOG);
    await openEngines();
    expect(host.textContent).toContain('2 个对话执行结束后自动生效');

    // 归零（配置已落地）→ 状态行消失，不残留假排队
    await act(async () => {
      useRemoteStore.setState({ subagentApply: {} });
    });
    await flush();
    expect(host.textContent).not.toContain('个对话执行结束后自动生效');
  });

  it('kimi 生效进度：排队报在跑对话数；外部实例接管明示「未应用」而不是等人结束', async () => {
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['kimi'], kimiSubagentModel: { model: 'kimi-alias', force: true } }),
      subagentApply: { kimi: { engine: 'kimi', pending: 3, degraded: false } },
    });
    callSpy.mockResolvedValue({ kimi: { models: [{ value: 'kimi-alias', label: 'Kimi Alias' }], defaultEfforts: [] } });
    await openEngines();
    expect(host.textContent).toContain('3 个对话执行结束后自动生效');
    expect(host.textContent).not.toContain('由你自启的实例接管');

    // 外部实例接管：pending 已清零但配置根本没写进对方进程 → 必须明说，且不再报排队。
    await act(async () => {
      useRemoteStore.setState({ subagentApply: { kimi: { engine: 'kimi', pending: 0, degraded: true } } });
    });
    await flush();
    expect(host.textContent).not.toContain('个对话执行结束后自动生效');
    expect(host.textContent).toContain('由你自启的实例接管');
  });

  it('claude 自定义角色：改一条模型不得删掉仍 inherit 的其它角色（P1 数据丢失回归）', async () => {
    // 旧实现拿 mergedSubagentRoles 的合并行当基准再 filter(model !== 'inherit')：claude
    // 的预设默认 inherit，改一条会把另外两条连 prompt/tools 一起从表里永久删掉。
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['claude'], subagentRoles: { claude: CLAUDE_ROLES } }),
    });
    callSpy.mockResolvedValue(CLAUDE_CATALOG);
    await openEngines();

    await click(roleTrigger('代码审查'));
    // claude 的 'default' 只是主模型选择器槽位（写进 AgentDefinition 会被引擎拒绝）
    expect(sheetButtons('代码审查', 'Default（跟随登录）')).toHaveLength(0);
    expect(sheetButtons('代码审查', 'Claude Sonnet').length).toBeGreaterThan(0);
    await click(sheetButtons('代码审查', 'Claude Sonnet')[0]);

    expect(updateSettings).toHaveBeenLastCalledWith({
      subagentRoles: {
        claude: [
          CLAUDE_ROLES[0],
          { ...CLAUDE_ROLES[1], model: 'sonnet' },
          CLAUDE_ROLES[2],
        ],
      },
    });
  });
});
