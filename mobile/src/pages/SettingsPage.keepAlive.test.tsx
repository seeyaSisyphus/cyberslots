/**
 * @vitest-environment jsdom
 *
 * 手机端设置页 soft keep-alive 回归（2026-09-25）。
 *
 * 手机端与桌面端的关键差异：设置页挂在 `App.tsx` 的 `<div key={route.page}>` 下，
 * 路由离开时**整组件卸载**（桌面端是常驻 App 树），useState 全丢 —— 所以「上次停在
 * 哪个分类、滚到哪」必须存在模块级。本用例用「卸载 → 重挂」模拟离开/返回设置页。
 *
 * 锁三件事：
 *   1) 返回设置页仍在离开前的分类（不再回「通用」）；
 *   2) 该分类的滚动位置被回贴（按分类分桶）；
 *   3) 深链 focusEngine 仍直达引擎页且从头看（不被 keep-alive 破坏）。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);
vi.mock('../hooks/useAutoUpdate', () => ({ useAutoUpdate: () => ({ checking: false, checkNow: vi.fn() }) }));
vi.mock('../components/PushSettings', () => ({ PushSettings: () => null }));
vi.mock('../components/PushDeviceManager', () => ({ PushDeviceManager: () => null }));

import SettingsPage, { resetSettingsBrowseStateForTest } from './SettingsPage';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

function baseSettings(): never {
  return {
    themeMode: 'dark',
    language: 'zh',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['codex'],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    computerUseMode: 'foreground',
    dshEnabled: false,
    autoCompactRatio: 80,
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
    terminalScrollback: false,
    contextFallbackRules: [],
    screencast: { browserEnabled: false, computerEnabled: false, inputEnabled: true, pinSet: false },
  } as never;
}

let host: HTMLDivElement;
let root: Root;

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

/** 挂载设置页（= 从别处返回设置页）。 */
const mount = async (focusEngine?: string): Promise<void> => {
  await act(async () => {
    root.render(<SettingsPage focusEngine={focusEngine} />);
  });
  await flush();
};

/** 卸载设置页（= 路由离开，App 换 key 卸载整棵子树）。 */
const unmount = async (): Promise<void> => {
  await act(async () => {
    root.unmount();
  });
  root = createRoot(host);
  await flush();
};

const categoryButton = (label: string): HTMLButtonElement | undefined =>
  Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').trim() === label);

const openCategory = async (label: string): Promise<void> => {
  await act(async () => {
    categoryButton(label)?.click();
  });
  await flush();
};

/** 设置页内容区滚动容器（Tab 条下方那个 overflow-y-auto）。 */
const scroller = (): HTMLDivElement => {
  const el = host.querySelector('.overflow-y-auto');
  if (!el) throw new Error('未找到设置页滚动容器');
  return el as HTMLDivElement;
};

/** 模拟用户滚动（jsdom 不派发原生 scroll，手动置位 + 派事件）。 */
const userScroll = async (top: number): Promise<void> => {
  await act(async () => {
    const el = scroller();
    el.scrollTop = top;
    el.dispatchEvent(new Event('scroll'));
  });
  await flush();
};

/** 当前选中的分类名 —— Tab 条上高亮那枚按钮（`background: var(--bg-active)`）。
 *  注意 `h1` 是页面标题「设置」，不是分类名。 */
const title = (): string =>
  Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
    .filter((b) => b.style.background.includes('bg-active'))
    .map((b) => (b.textContent ?? '').trim())[0] ?? '';

beforeEach(() => {
  resetSettingsBrowseStateForTest();
  useI18nStore.setState({ locale: 'zh' });
  (client.call as unknown as ReturnType<typeof vi.fn>).mockReset();
  (client.call as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({});
  useRemoteStore.setState({
    connState: 'ready',
    settings: baseSettings(),
    updateSettings: vi.fn().mockResolvedValue(undefined) as never,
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
  } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetSettingsBrowseStateForTest();
  vi.restoreAllMocks();
});

describe('手机端设置页 soft keep-alive：离开再返回保留位置', () => {
  it('返回设置页仍在离开前的分类（不再回「通用」）', async () => {
    await mount();
    await openCategory('通知');
    expect(title()).toBe('通知');

    await unmount();
    await mount();

    expect(title()).toBe('通知');
  });

  it('返回时回贴该分类的滚动位置（按分类分桶，互不串位）', async () => {
    await mount();
    await openCategory('通知');
    await userScroll(260);
    await openCategory('设备');
    await userScroll(90);

    await unmount();
    await mount();

    // 返回后停在「设备」→ 回贴 90，而非「通知」的 260。
    expect(title()).toBe('设备');
    expect(scroller().scrollTop).toBe(90);

    // 切回「通知」→ 回贴它自己的 260。
    await openCategory('通知');
    expect(scroller().scrollTop).toBe(260);
  });

  it('用户主动滚动会覆盖记忆位置（下次返回落在新位置）', async () => {
    await mount();
    await openCategory('设备');
    await userScroll(150);
    await userScroll(410);

    await unmount();
    await mount();

    expect(scroller().scrollTop).toBe(410);
  });

  it('深链 focusEngine 仍直达引擎页且从头看（不被 keep-alive 破坏）', async () => {
    await mount();
    await openCategory('设备');
    await userScroll(300);
    await unmount();

    // 模拟会话内「去引擎设置修改」。
    await mount('codex');

    expect(title()).toBe('引擎');
    // 深链是带着目的进来的 → 该页旧记忆位置作废、从头看。
    expect(scroller().scrollTop).toBe(0);
  });
});
