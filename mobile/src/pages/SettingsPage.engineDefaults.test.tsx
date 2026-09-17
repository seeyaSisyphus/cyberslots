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
