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


// Vite define 注入的构建时间戳（vitest 下需自备）
(globalThis as unknown as { __BUILD_AT__: string }).__BUILD_AT__ = '2026-09-10T00:00:00.000Z';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);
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
    models: [
      { value: 'gpt-5', label: 'GPT-5', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
      { value: 'o3', label: 'O3', efforts: ['low', 'high'], defaultEffort: 'high' },
    ],
    defaultModelId: 'gpt-5',
    defaultEffort: 'medium',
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
  /** 整张抽屉的文本（含分组头）：与 sheetButtons 同一取卡口径。 */
  const sheetText = (title: string): string => {
    const head = Array.from(document.body.querySelectorAll('h3'))
      .filter((h) => (h.textContent ?? '').trim() === title)
      .pop();
    return head?.parentElement?.parentElement?.textContent ?? '';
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

  it('未选默认模型时直接显示引擎实际默认模型与思考档；选回默认发空串清空，且只提交被改引擎', async () => {
    callSpy.mockResolvedValue(CATALOG);
    await openEngines();

    expect(host.textContent).not.toContain('跟随引擎默认');
    const modelTrigger = buttonsIn(host, 'GPT-5')[0];
    const effortTrigger = buttonsIn(host, 'medium')[0];
    expect(modelTrigger).toBeTruthy();
    expect(effortTrigger).toBeTruthy();
    expect(effortTrigger?.disabled).toBe(false);

    await click(effortTrigger);
    await click(sheetButtons('思考深度', 'xhigh')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({ engineDefaults: { codex: { effort: 'xhigh' } } });

    await click(buttonsIn(host, 'GPT-5')[0]);
    await click(sheetButtons('默认模型', 'O3')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({
      engineDefaults: { codex: { modelId: 'o3', effort: '' } },
    });

    // 当前已覆写为 O3 → 选回引擎自身默认 GPT-5：写空串显式清空（不是 undefined）
    await act(async () => {
      useRemoteStore.setState({
        settings: baseSettings({ engineDefaults: { codex: { modelId: 'o3', effort: 'high' } } }),
      });
    });
    await flush();
    await click(buttonsIn(host, 'O3')[0]);
    await click(sheetButtons('默认模型', 'GPT-5')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({ engineDefaults: { codex: { modelId: '', effort: '' } } });
    // 选回 GPT-5 后思考档已回落至其默认档位 medium（且已是无覆写态），再点选 medium 属幂等无写
    updateSettings.mockClear();
    await click(buttonsIn(host, 'medium')[0]);
    await click(sheetButtons('思考深度', 'medium')[0]);
    expect(updateSettings).not.toHaveBeenCalled();

    // 显式冗余覆写恰好等于默认模型 + 陈旧不支持 effort='max'：
    // 1) gpt-5 值域为 low/medium/high/xhigh，effort 按契约 734 钳位显示为 xhigh（不显示 max）；
    // 2) 再选 GPT-5 仍可清回 modelId=''，不会被同值 guard 拦截。
    updateSettings.mockClear();
    await act(async () => {
      useRemoteStore.setState({
        settings: baseSettings({ engineDefaults: { codex: { modelId: 'gpt-5', effort: 'max' } } }),
      });
    });
    await flush();
    expect(buttonsIn(host, 'xhigh')[0]).toBeTruthy();
    expect(buttonsIn(host, 'max')).toHaveLength(0);
    await click(buttonsIn(host, 'GPT-5')[0]);
    await click(sheetButtons('默认模型', 'GPT-5')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({ engineDefaults: { codex: { modelId: '', effort: '' } } });

    // 旧桌面宿主缺 defaultModelId 且已有旧覆写时，必须保留 '' → '—' 清除入口
    callSpy.mockResolvedValue({
      codex: {
        models: [{ value: 'gpt-5', label: 'GPT-5', efforts: ['low', 'high'] }],
        defaultEfforts: ['low', 'high'],
      },
    });
    await act(async () => {
      root.unmount();
      root = createRoot(host);
      useRemoteStore.setState({
        settings: baseSettings({ engineDefaults: { codex: { modelId: 'legacy-old' } } }),
      });
    });
    await openEngines();
    await click(buttonsIn(host, 'legacy-old')[0]);
    expect(sheetButtons('默认模型', '—')[0]).toBeTruthy();
  });

  it('引擎默认模型：wire provider 分组 + 短名 + 无「跟随引擎默认」哨兵（kimi 无 `/` 别名也归组）', async () => {
    // kimi 的模型 id 是 config.toml 别名键（`GLM 5.3` 可无 `/`）：只靠 slug 前缀分组
    // 会拆出一个无组头的中间块，权威分组键必须来自 wire 的 `provider`。
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['kimi'], engineDefaults: { kimi: { modelId: 'GLM 5.3', effort: '' } } }),
    });
    callSpy.mockResolvedValue({
      kimi: {
        models: [
          { value: 'wb/deepseek-flash', label: 'wb / deepseek-flash', efforts: [], provider: 'wb', providerLabel: 'WorkBuddy' },
          { value: 'GLM 5.3', label: 'GLM 5.3', efforts: [], provider: 'wb', providerLabel: 'WorkBuddy' },
          { value: 'Kimi K3', label: 'Kimi K3', efforts: [], provider: 'kimi', providerLabel: 'Kimi' },
        ],
        defaultModelId: 'Kimi K3',
        defaultEfforts: [],
      },
    });
    await openEngines();
    // 有效候选跨 wb / kimi 两个 provider，触发器按新 3A 口径显示 `WorkBuddy/GLM 5.3`。
    await click(buttonsIn(host, 'WorkBuddy/GLM 5.3')[0]);

    const list = document.body.querySelector('[data-model-list]');
    expect(list).toBeTruthy();
    expect(list!.textContent).not.toContain('跟随引擎默认');
    // 直接按 wire provider 分组，无空哨兵容器。
    const groups = Array.from(list!.querySelectorAll('[data-model-group]'));
    expect(groups.map((g) => g.getAttribute('data-provider'))).toEqual(['wb', 'kimi']);
    expect(groups.map((g) => g.getAttribute('data-group-count'))).toEqual(['2', '1']);
    expect(groups[0]!.textContent).toContain('WorkBuddy');
    expect(groups[1]!.textContent).toContain('Kimi');

    // 行内只留短名（组头已表达 provider）
    const labels = Array.from(list!.querySelectorAll('[data-model-option]')).map((el) => (el.textContent ?? '').trim());
    expect(labels).toContain('deepseek-flash');
    expect(labels).not.toContain('wb / deepseek-flash');

    // 无空串哨兵；当前值恰一行且勾在 GLM 5.3 上。
    const values = Array.from(list!.querySelectorAll('[data-model-option]')).map((el) => el.getAttribute('data-value'));
    expect(values).not.toContain('');
    const currentRows = Array.from(list!.querySelectorAll('[data-model-option][data-current]'));
    expect(currentRows).toHaveLength(1);
    expect(currentRows[0]!.getAttribute('data-value')).toBe('GLM 5.3');
  });

  it('Pi：默认模型/思考档消费主进程目录投影，子代理区按能力表整体隐藏', async () => {
    useRemoteStore.setState({
      settings: baseSettings({
        engineOrder: ['pi'],
        engineDefaults: { pi: { modelId: 'anthropic/claude-sonnet', effort: 'high' } },
        // 故意残留一行 Pi 角色：能力表 none 时也不得出入口（防「空表才隐藏」的假门禁）
        subagentRoles: {
          pi: [{ slug: 'legacy-role', displayName: '遗留角色', description: '', prompt: '', model: 'inherit' }],
        },
      }),
    });
    callSpy.mockResolvedValue({
      pi: {
        models: [
          {
            value: 'anthropic/claude-sonnet',
            label: 'anthropic / Claude Sonnet',
            efforts: ['low', 'high', 'max'],
            // 主进程投影的加法字段（分组键 + 组头友好名）：短名由消费侧剥前缀派生。
            provider: 'anthropic',
            providerLabel: 'Anthropic',
          },
        ],
        defaultEfforts: [],
      },
    });
    await openEngines();

    // 模型行显示主进程投影的展示名（去掉与组头重复的 provider 前缀）
    expect(buttonsIn(host, 'Claude Sonnet')[0]).toBeTruthy();
    expect(host.textContent).not.toContain('anthropic / Claude Sonnet');

    // 思考档来自所选模型的目录声明（不本地编造值域）
    const effortLabelEl = Array.from(host.querySelectorAll('div')).find(
      (d) => d.children.length === 0 && (d.textContent ?? '').trim() === '思考深度',
    );
    const effortTrigger = effortLabelEl?.parentElement?.parentElement?.querySelector('button') as HTMLButtonElement | undefined;
    expect(effortTrigger).toBeTruthy();
    await click(effortTrigger);
    expect(sheetButtons('思考深度', 'max')[0]).toBeTruthy();

    // 能力表 none → 即使 settings.subagentRoles.pi 有行也不渲染子代理区
    expect(host.textContent).not.toContain('子代理角色');
    expect(host.textContent).not.toContain('遗留角色');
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
      return (row?.parentElement?.textContent ?? '').includes('Explorer') && (b.textContent ?? '').includes('引擎默认');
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

  it('子代理模型选择器与对话内同口径：按 provider 分组，行内不再重复 provider', async () => {
    // 手机端子代理角色模型过去是平铺列表（无 provider 分类、每行重复「provider / 名称」），
    // 与对话内模型选择器（SessionToolbar 按权威 provider 分组）不一致。
    // 现在两端共用 `modelOptionsFromWire`：wire 的 provider/providerLabel 是分组与组头真源。
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['omp'] }) });
    callSpy.mockResolvedValue({
      'omp': {
        models: [
          { value: 'google-antigravity/claude-opus-4-6', label: 'google-antigravity / Claude Opus 4.6', efforts: ['low'], provider: 'google-antigravity', providerLabel: 'Antigravity' },
          { value: 'wb/g:deepseek-flash', label: 'wb / DeepSeek Flash', efforts: ['low'], provider: 'wb', providerLabel: 'WorkBuddy' },
          { value: 'wb/glm-5.3', label: 'wb / GLM 5.3', efforts: ['low'], provider: 'wb', providerLabel: 'WorkBuddy' },
        ],
        defaultEfforts: [],
      },
    });
    await openEngines();
    await click(roleTrigger('Reviewer'));

    const text = sheetText('Reviewer');
    expect(text).toContain('Claude Opus 4.6'); // 行内只留展示名
    expect(text).toContain('DeepSeek Flash');
    expect(text).not.toContain('google-antigravity / Claude Opus 4.6');
    expect(text).not.toContain('wb / DeepSeek Flash');
    // ★ 用的是**共享渲染件**（不是各写一份）：对话内模型抽屉与设置页同源。
    expect(document.body.querySelector('[data-model-list]')).toBeTruthy();

    // 组头 = provider 友好名（providerLabel），分组键仍是权威 provider id（首次出现序）。
    // 首个分组容器是无 provider 的「不覆盖」哨兵（无组头）。
    const groups = Array.from(document.body.querySelectorAll('[data-model-list] [data-model-group]'));
    expect(groups.map((g) => g.getAttribute('data-provider'))).toEqual(['', 'google-antigravity', 'wb']);
    expect(groups.map((g) => g.getAttribute('data-group-count'))).toEqual(['1', '1', '2']);
    expect(groups[1]!.textContent).toContain('Antigravity');
    const groupHead = document.body.querySelector('[data-model-list] [data-model-group-header="google-antigravity"]');
    expect(groupHead, '组头必须是等宽小字（模型列表 idiom）').toBeTruthy();
    expect(groupHead!.className).toContain('font-mono');

    // 当前值恰一行（未覆盖角色 = 「不覆盖」哨兵，且它必须留在首位）。
    const currentRows = Array.from(document.body.querySelectorAll('[data-model-list] [data-model-option][data-current]'));
    expect(currentRows).toHaveLength(1);
    expect(currentRows[0]!.getAttribute('data-value')).toBe('inherit');
    const values = Array.from(document.body.querySelectorAll('[data-model-list] [data-model-option]')).map((el) =>
      el.getAttribute('data-value'),
    );
    expect(values[0], '「不覆盖」哨兵恒在首位（withCurrent 位置规则）').toBe('inherit');
  });

  it('★ 子代理角色当前模型被隐藏（不在服务端目录里）→ 仍保留可选，不静默回落', async () => {
    // 服务端 `engine.settingsCatalog.models` 已按展示黑名单过滤：隐藏的当前模型不在目录里。
    // 若选择器只铺目录，值会变成「找不到」→ 用户既看不到原模型也无法改回。
    useRemoteStore.setState({
      settings: baseSettings({
        engineOrder: ['omp'],
        subagentRoles: {
          'omp': [
            { slug: 'reviewer', displayName: 'Reviewer', description: 'x', prompt: '', model: 'wb/g:glm-5.3' },
          ],
        },
      }),
    });
    callSpy.mockResolvedValue({
      'omp': {
        models: [{ value: 'wb/g:deepseek-flash', label: 'wb / DeepSeek Flash', efforts: ['low'] }],
        defaultEfforts: [],
      },
    });
    await openEngines();
    await click(roleTrigger('Reviewer'));
    const text = sheetText('Reviewer');
    expect(text).toContain('wb/g:glm-5.3'); // 当前隐藏模型保留（选项 = slug 兜底标签）
    expect(text).toContain('DeepSeek Flash'); // 可见项照常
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
    await click(sheetButtons('子代理模型', '引擎默认')[0]);
    expect(callSpy).toHaveBeenLastCalledWith('settings.update', { kimiSubagentModel: { model: 'inherit', force: false } });
    expect(roleTrigger('强制覆盖')?.disabled).toBe(true);
    expect(roleTrigger('强制覆盖')?.getAttribute('aria-pressed')).toBe('false');
  });

  it('kimi 目录里的真别名（含空格/斜杠）必须可选且能保存 —— 2026-10-04「设置保存失败」回归', async () => {
    // 事故形态：下拉把目录别名原样铺出（`wb/deepseek-flash`），用户一点就被主进程
    // 的别名正则判非法 → RPC -32602 →「设置保存失败」。这里锁死「铺得出的就能存下」。
    const REAL_ALIASES = ['wb/deepseek-flash', 'wb/g:deepseek-flash', 'GLM 5.3', 'Kimi K3'];
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['kimi'], kimiSubagentModel: { model: 'inherit', force: false } }), updateSettings: realUpdateSettings });
    callSpy.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'engine.settingsCatalog') {
        return { kimi: { models: REAL_ALIASES.map((a) => ({ value: a, label: a })), defaultEfforts: [] } };
      }
      if (method === 'settings.update') return { ...useRemoteStore.getState().settings, ...params };
      return {};
    });
    await openEngines();
    for (const alias of REAL_ALIASES) {
      await click(roleTrigger('子代理模型'));
      const opt = sheetButtons('子代理模型', alias)[0];
      expect(opt, `alias ${JSON.stringify(alias)} must be offered in the picker`).toBeTruthy();
      await click(opt);
      expect(callSpy).toHaveBeenLastCalledWith('settings.update', { kimiSubagentModel: { model: alias, force: false } });
    }
  });

  it('★ kimi 统一子代理模型按 wire provider 分组（与引擎默认/赛马共用同一份派生）', async () => {
    // 2026-10-28 用户实测：设置 → 引擎 → kimi code → 统一子代理模型，列表是平铺长名
    // （`kimi/k3.1-pro`、`wb/deepseek-flash`、`GLM 5.3`），没有 provider 组头 —— 与对话内
    // 模型列表、引擎默认模型分叉。本用例锁死「同一份 wire 目录必须出组头」。
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['kimi'], kimiSubagentModel: { model: 'inherit', force: false } }), updateSettings: realUpdateSettings });
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'engine.settingsCatalog') {
        return {
          kimi: {
            models: [
              { value: 'kimi/k3', label: 'kimi/k3', provider: 'kimi', providerLabel: 'Kimi' },
              { value: 'GLM 5.3', label: 'GLM 5.3', provider: 'wb' },
              { value: 'wb/deepseek-flash', label: 'wb/deepseek-flash', provider: 'wb' },
            ],
            defaultEfforts: [],
          },
        };
      }
      return {};
    });
    await openEngines();
    await click(roleTrigger('子代理模型'));

    // ① 组头出现：provider 友好名（`Kimi`）与 provider 原值（`wb`）各一个分组
    const headers = Array.from(document.querySelectorAll('[data-model-group-header]')).map(
      (h) => (h.textContent ?? '').trim(),
    );
    expect(headers.some((h) => h.startsWith('Kimi'))).toBe(true);
    expect(headers.some((h) => h.startsWith('wb'))).toBe(true);
    // ② 行仍是可选的别名（哨兵 + 3 个别名），当前值恰好 1 行勾选
    expect(sheetButtons('子代理模型', 'kimi/k3')).toHaveLength(1);
    expect(sheetButtons('子代理模型', 'GLM 5.3')).toHaveLength(1);
    expect(sheetButtons('子代理模型', 'wb/deepseek-flash')).toHaveLength(1);
    expect(document.querySelectorAll('[data-model-option][data-current]')).toHaveLength(1);
    // ③ 哨兵「跟随引擎默认」恒在首位
    const values = Array.from(document.querySelectorAll('[data-model-option]')).map((el) =>
      el.getAttribute('data-model-option'),
    );
    expect(values[0]).toBe('inherit');
  });

  it('kimi 候选项与写入准入同源：存不下的值不许出现在下拉里（防「点得出、存不下」）', async () => {
    // 候选项过滤与主进程准入共用 @shared/subagentCapabilities：控制字符这类**确实存不下**
    // 的目录脏值必须在下拉阶段就被挡掉 —— 否则用户点它必然又吃一次「设置保存失败」。
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['kimi'], kimiSubagentModel: { model: 'inherit', force: false } }), updateSettings: realUpdateSettings });
    callSpy.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'engine.settingsCatalog') {
        return { kimi: { models: [{ value: 'ok-alias', label: 'ok-alias' }, { value: 'bad\talias', label: 'bad\talias' }], defaultEfforts: [] } };
      }
      if (method === 'settings.update') return { ...useRemoteStore.getState().settings, ...params };
      return {};
    });
    await openEngines();
    await click(roleTrigger('子代理模型'));
    expect(sheetButtons('子代理模型', 'ok-alias')[0]).toBeTruthy();
    expect(sheetButtons('子代理模型', 'bad\talias')).toHaveLength(0);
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

  it('claude 引擎内置代理台账：Explore 固定 opus 槽位、Plan 跟随主模型，模型策略不可编辑', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['claude'] }) });
    callSpy.mockResolvedValue(CLAUDE_CATALOG);
    await openEngines();

    // 标题与只读标记（区别于下方可改的角色行），且角色尚未配置（空表）时也在 ——
    // 这正是修掉「设置页显示跟随主模型、引擎实际钉 opus 槽位」静默谎言的那一行。
    const title = Array.from(host.querySelectorAll('span')).find((s) => (s.textContent ?? '').trim() === '引擎内置代理（模型由引擎决定）');
    expect(title).toBeTruthy();
    expect(host.textContent).toContain('只读');
    expect(host.textContent).toContain('Explore');
    expect(host.textContent).toContain('固定 opus 槽位');
    expect(host.textContent).toContain('跟随主模型');
    // escapeEnv（引擎侧开关）名如实展示：模型策略只读，但开关受控可改 ——
    // 提示文案不再带 {env}，该变量名只出现在勾选行标签里（插值渲染）。
    expect(host.textContent).toContain('改为跟随主模型（注入 CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP）');

    // 模型策略只读：块内没有模型下拉/按钮；唯一可交互控件是引擎侧 env 勾选行。
    const block = title?.closest('div[class*="overflow-hidden"]');
    expect(block).toBeTruthy();
    expect(block?.querySelectorAll('button, select, [role="button"]')).toHaveLength(0);
    // 两行勾选：引擎侧 env 开关（可用）+ 同名接管（本用例无来源角色 → 禁用）。
    const boxes = Array.from(block?.querySelectorAll('input[type="checkbox"]') ?? []) as HTMLInputElement[];
    expect(boxes).toHaveLength(2);
    expect(boxes.every((b) => !b.checked)).toBe(true);
  });

  /** 引擎内置代理的引擎侧 env 勾选行（按标签文案定位，不依赖顺序）。 */
  const escapeBox = (): HTMLInputElement => {
    const found = Array.from(host.querySelectorAll('input[type="checkbox"]')).find((el) =>
      (el.closest('label')?.textContent ?? '').includes('改为跟随主模型'),
    );
    expect(found).toBeTruthy();
    return found as HTMLInputElement;
  };

  it('claude 内置代理开关：勾选写入 builtinAgentSwitches，取消回落空集（进程级 env 唯一入口）', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['claude'] }) });
    callSpy.mockResolvedValue(CLAUDE_CATALOG);
    await openEngines();

    await click(escapeBox());
    // 键 = claude:Explore（env 名永远取自代码台账，用户值只做选择 —— 防任意 env 注入）
    expect(updateSettings).toHaveBeenLastCalledWith({ builtinAgentSwitches: ['claude:Explore'] });
    expect(useRemoteStore.getState().settings?.builtinAgentSwitches).toEqual(['claude:Explore']);
    expect(escapeBox().checked).toBe(true);

    // 取消 = 空集（桌面 sanitize 收敛回 undefined = 不注入任何变量）
    await click(escapeBox());
    expect(updateSettings).toHaveBeenLastCalledWith({ builtinAgentSwitches: [] });
    expect(escapeBox().checked).toBe(false);
  });

  it('claude 内置代理开关：settings 已含该键时勾选态回显，且打开页面不写回', async () => {
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['claude'], builtinAgentSwitches: ['claude:Explore'] }),
    });
    callSpy.mockResolvedValue(CLAUDE_CATALOG);
    await openEngines();

    expect(escapeBox().checked).toBe(true);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  /** 同名接管勾选行（按标签文案定位；角色缺失时该行禁用，块内仍有 env 开关行）。 */
  const takeoverBox = (): HTMLInputElement => {
    const found = Array.from(host.querySelectorAll('input[type="checkbox"]')).find((el) =>
      (el.closest('label')?.textContent ?? '').includes('接管为原生'),
    );
    expect(found).toBeTruthy();
    return found as HTMLInputElement;
  };

  it('claude 同名接管：勾选写入 builtinAgentTakeovers，取消回落空集（键用台账 switch key）', async () => {
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['claude'], subagentRoles: { claude: CLAUDE_ROLES } }),
    });
    callSpy.mockResolvedValue(CLAUDE_CATALOG);
    await openEngines();

    // 来源角色在 → 行可点；{agent}/{role} 与桌面同口径（原生名 Explore + 来源角色 slug explorer）
    expect(takeoverBox().disabled).toBe(false);
    expect(takeoverBox().closest('label')?.textContent).toContain('接管为原生 Explore');
    expect(takeoverBox().closest('label')?.textContent).toContain('深度探索');
    // 代价提示常驻（手机端没有悬停，不藏进 tooltip）
    expect(host.textContent).toContain('引擎原只读护栏与 CLAUDE.md 隔离不再生效');

    await click(takeoverBox());
    expect(updateSettings).toHaveBeenLastCalledWith({ builtinAgentTakeovers: ['claude:Explore'] });
    expect(useRemoteStore.getState().settings?.builtinAgentTakeovers).toEqual(['claude:Explore']);
    expect(takeoverBox().checked).toBe(true);

    // 取消 = 空集（桌面 sanitize 收敛回 undefined = 不接管）
    await click(takeoverBox());
    expect(updateSettings).toHaveBeenLastCalledWith({ builtinAgentTakeovers: [] });
    expect(takeoverBox().checked).toBe(false);
  });

  it('claude 同名接管：settings 已含该键时勾选态回显 + 角色行挂「已接管」徽标，且打开页面不写回', async () => {
    useRemoteStore.setState({
      settings: baseSettings({
        engineOrder: ['claude'],
        subagentRoles: { claude: CLAUDE_ROLES },
        builtinAgentTakeovers: ['claude:Explore'],
      }),
    });
    callSpy.mockResolvedValue(CLAUDE_CATALOG);
    await openEngines();

    expect(takeoverBox().checked).toBe(true);
    expect(takeoverBox().disabled).toBe(false);
    expect(host.textContent).toContain('已接管为原生 Explore');
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('claude 同名接管：接管关闭时角色行不挂徽标（不虚报）', async () => {
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['claude'], subagentRoles: { claude: CLAUDE_ROLES } }),
    });
    callSpy.mockResolvedValue(CLAUDE_CATALOG);
    await openEngines();

    expect(host.textContent).not.toContain('已接管为原生');
  });

  it('claude 同名接管：来源角色不存在时禁用并点名缺谁（点也不写入）', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['claude'] }) });
    callSpy.mockResolvedValue(CLAUDE_CATALOG);
    await openEngines();

    expect(takeoverBox().disabled).toBe(true);
    expect(takeoverBox().checked).toBe(false);
    expect(host.textContent).toContain('需要先存在「explorer」角色');

    await click(takeoverBox());
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('claude 同名接管：角色被删但接管仍开着时，开态照实回显且仍可关掉（关掉不需要来源角色）', async () => {
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['claude'], builtinAgentTakeovers: ['claude:Explore'] }),
    });
    callSpy.mockResolvedValue(CLAUDE_CATALOG);
    await openEngines();

    // 不静默收敛成关态：开态照实回显 + 点名缺角色；但**关得掉**（关不需要角色）。
    expect(takeoverBox().checked).toBe(true);
    expect(takeoverBox().disabled).toBe(false);
    expect(host.textContent).toContain('需要先存在「explorer」角色');
    await click(takeoverBox());
    expect(updateSettings).toHaveBeenCalled();
  });
  it('非 claude 引擎不渲染引擎内置代理块（台账为空即整块不出现）', async () => {
    callSpy.mockResolvedValue(CATALOG);
    await openEngines();
    expect(host.textContent).toContain('子代理角色');
    expect(host.textContent).not.toContain('引擎内置代理');
  });

  it('内置代理文案用别名映射显示真实模型名（与桌面同源：固定 opus 槽位 → k3-256k）', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['claude'], subagentRoles: { claude: CLAUDE_ROLES } }) });
    callSpy.mockResolvedValue({
      claude: { models: CLAUDE_CATALOG.claude.models, defaultEfforts: ['low', 'medium'], modelLabels: { opus: 'k3-256k' } },
    });
    await openEngines();
    expect(host.textContent).toContain('固定 opus 槽位 → k3-256k');
  });

  // dsh 模式（agent preset）：手机端设置页的「默认模式」行。
  const DSH_CATALOG = {
    dsh: {
      models: [{ value: 'deepseek-official/deepseek-flash', label: 'deepseek-official / deepseek-flash', efforts: ['off', 'high', 'max'] }],
      presets: [
        { id: 'standard', isDefault: true },
        { id: 'minimal', label: '极简模式' },
      ],
    },
  };

  it('dsh：渲染「默认模式」行，直接显示实际生效的模式名（无「跟随引擎默认」哨兵）', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['dsh'] }) });
    callSpy.mockResolvedValue(DSH_CATALOG);
    await openEngines();
    expect(host.textContent).toContain('模式');
    expect(host.textContent).not.toContain('跟随引擎默认');
    expect(buttonsIn(host, '标准模式').length).toBeGreaterThan(0);
  });

  it('dsh：选中具体模式提交该引擎条目（选回默认发空串显式清空，不是 undefined）', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['dsh'] }) });
    callSpy.mockResolvedValue(DSH_CATALOG);
    await openEngines();

    await click(buttonsIn(host, '标准模式')[0]);
    expect(sheetText('模式')).not.toContain('跟随引擎默认');
    await click(sheetButtons('模式', '极简模式')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({ engineDefaults: { dsh: { agentPreset: 'minimal' } } });

    // 选回默认模式「标准模式」：空串（undefined 会 JSON 丢键 → 服务端保留旧值 = 回弹）
    useRemoteStore.setState({
      settings: baseSettings({ engineOrder: ['dsh'], engineDefaults: { dsh: { agentPreset: 'minimal' } } }),
    });
    await flush();
    await click(buttonsIn(host, '极简模式')[0]);
    await click(sheetButtons('模式', '标准模式')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({ engineDefaults: { dsh: { agentPreset: '' } } });
  });

  it('非 dsh 引擎不渲染「默认模式」行（preset 是 dsh 独有概念）', async () => {
    callSpy.mockResolvedValue(CATALOG);
    await openEngines();
    expect(buttonsIn(host, 'GPT-5').length).toBeGreaterThan(0);
    expect(host.textContent).not.toContain('跟随引擎默认');
    expect(host.textContent).not.toContain('模式');
  });
  it('下发证据档：有档位才渲染，ack → 「引擎已回执」/ assumed → 「未回执」（主进程 SSOT）', async () => {
    useRemoteStore.setState({ settings: baseSettings({ engineOrder: ['claude'], subagentRoles: { claude: CLAUDE_ROLES } }), subagentApplyEvidence: {} });
    callSpy.mockResolvedValue(CLAUDE_CATALOG);
    await openEngines();
    expect(host.textContent).not.toContain('最近一次下发');
    await act(async () => {
      useRemoteStore.setState({ subagentApplyEvidence: { claude: 'ack' } });
    });
    expect(host.textContent).toContain('引擎已回执');
    await act(async () => {
      useRemoteStore.setState({ subagentApplyEvidence: { claude: 'assumed' } });
    });
    expect(host.textContent).toContain('引擎未回执');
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

